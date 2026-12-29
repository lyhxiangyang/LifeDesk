use std::sync::{atomic::AtomicBool, Mutex};

use crate::{
    check_cancel,
    content::{Content, Stream},
    inventory::Inventory,
    paths::{Id, Kind, Selection},
    platform::{stamp, sync_file, Dir, Stamp},
    ImportError, ImportPhase, ImportProgress, ImportReport, ImportRequest, ImportedVault, Progress,
    Result,
};

/// A native, single-use snapshot. Dropping it cancels the preview without I/O.
#[derive(Debug)]
pub struct ImportPlan {
    selection: Selection,
    tree: Inventory,
    content: Content,
    report: ImportReport,
}

impl ImportPlan {
    pub fn report(&self) -> &ImportReport {
        &self.report
    }
}

/// Read-only preflight. Estimated space includes transformed bytes rounded
/// per file, directories and headroom for metadata. A quota can still change.
pub fn plan_import(
    request: ImportRequest,
    cancel: &AtomicBool,
    mut progress: impl FnMut(ImportProgress),
) -> Result<ImportPlan> {
    let mut progress = Progress {
        cancel,
        notify: &mut progress,
    };
    progress.emit(ImportPhase::Scan, 0, None)?;
    let selection = Selection::new(request)?;
    let source = selection.source.open("sourceChanged")?;
    let space = selection.vacant_parent()?.space()?;
    let tree = Inventory::scan(&source, &selection, cancel, |count| {
        progress.emit(ImportPhase::Scan, count, None)
    })?;
    let mut report = ImportReport::default();
    let summary = &mut report.summary;
    report.diagnostics.clone_from(&tree.skipped);
    summary.skipped = tree.skipped.len();
    for (_, state) in tree.files() {
        summary.source_files += 1;
        summary.source_bytes = summary.source_bytes.saturating_add(state.len);
    }
    summary.available_bytes = space.available;
    let directories = (tree.entries.len() - summary.source_files + 1) as u64;
    summary.required_bytes = space
        .allocation(1)
        .saturating_mul(directories)
        .saturating_add(1024 * 1024);
    space.require(summary.required_bytes.saturating_add(summary.source_bytes))?;
    let content = Content::analyze(&source, &tree, &space, &mut report, &mut progress)?;
    tree.verify_tree(
        &selection.source.open("sourceChanged")?,
        &selection,
        cancel,
        "sourceChanged",
    )?;
    let space = selection.vacant_parent()?.space()?;
    report.summary.available_bytes = space.available;
    space.require(report.summary.required_bytes)?;
    check_cancel(cancel)?;
    Ok(ImportPlan {
        selection,
        tree,
        content,
        report,
    })
}

/// Recheck the approved snapshot, build a private sibling and publish by one
/// exclusive directory rename. There is no copy fallback and no cleanup on
/// error. Reusing a previously abandoned directory would risk overwriting data.
pub fn execute_import(
    plan: ImportPlan,
    cancel: &AtomicBool,
    mut progress: impl FnMut(ImportProgress),
) -> Result<ImportedVault> {
    check_cancel(cancel)?;
    let mut progress = Progress {
        cancel,
        notify: &mut progress,
    };
    let selection = &plan.selection;
    let source = selection.source.open("sourceChanged")?;
    let parent = selection.vacant_parent()?;
    parent
        .space()?
        .require(plan.report.summary.required_bytes)?;
    check_cancel(cancel)?;
    parent.mkdir(&selection.partial)?;
    let (copied_files, id) = plan
        .stage(&source, &parent, &mut progress)
        .map_err(|mut e| {
            e.partial_dir = Some(selection.partial.clone());
            e
        })?;

    // Publication is the commit point. Never roll back or try to remove the
    // name after success. Refuse registration if that name no longer binds
    // the directory we verified.
    parent.barrier()?;
    let published = selection.parent.open("verificationFailed")?;
    if published.inspect(&selection.name)? != Some(Kind::Dir(id)) {
        return Err(ImportError::new("verificationFailed"));
    }
    let mut report = plan.report;
    report.summary.copied_files = copied_files;
    Ok(ImportedVault {
        root: selection.parent.path.join(&selection.name),
        report,
        images: plan.content.images,
    })
}

impl ImportPlan {
    fn stage(
        &self,
        source: &Dir,
        parent: &Dir,
        progress: &mut Progress<'_>,
    ) -> Result<(usize, Id)> {
        let selection = &self.selection;
        let staged = parent.child(selection.partial.as_ref())?;
        let id = staged.id;
        if id == source.id || id.0 != parent.id.0 {
            return Err(ImportError::new("unsafePath"));
        }
        let copy = self.copy(source, &staged, progress)?;
        copy.sync_directories(&staged, progress.cancel)?;
        parent.barrier()?;
        let count = self.verify(source, &staged, &copy, progress)?;

        // The last callback runs *before* checking both live trees. A delayed
        // UI notification or a concurrent edit cannot invalidate an earlier
        // file unnoticed just because verification already passed that file.
        progress.emit(ImportPhase::Publish, 0, Some(1))?;
        self.tree.verify_tree(
            &selection.source.open("sourceChanged")?,
            selection,
            progress.cancel,
            "sourceChanged",
        )?;
        copy.verify_tree(&staged, selection, progress.cancel, "verificationFailed")?;
        // Serialize folded-name checks across workers even on case-sensitive
        // volumes. The OS still arbitrates the exact name against other apps.
        static PUBLISH: Mutex<()> = Mutex::new(());
        let _guard = PUBLISH.lock().unwrap_or_else(|e| e.into_inner());
        let parent = selection.vacant_parent()?;
        drop(staged); // A Windows directory handle denies rename while alive.
        if parent.inspect(&selection.partial)? != Some(Kind::Dir(id)) {
            return Err(ImportError::new("verificationFailed"));
        }
        check_cancel(progress.cancel)?;
        parent.publish(&selection.partial, &selection.name)?;
        Ok((count, id))
    }

    fn copy(&self, source: &Dir, staged: &Dir, progress: &mut Progress<'_>) -> Result<Inventory> {
        let total = Some(self.report.summary.source_files);
        progress.emit(ImportPhase::Copy, 0, total)?;
        let mut copy = Inventory::default();
        let mut stream = Stream::new(progress.cancel);
        let mut count = 0;
        for (path, entry) in &self.tree.entries {
            check_cancel(progress.cancel)?;
            let (dir, name) = copy.parent(staged, path, "verificationFailed")?;
            let kind = match entry {
                Kind::Dir(_) => {
                    dir.mkdir(name).map_err(|e| e.at(path))?;
                    let child = dir.child(name.as_ref()).map_err(|e| e.at(path))?;
                    Kind::Dir(child.id)
                }
                Kind::File(state) => {
                    let file = self.tree.open(source, path, *state, "sourceChanged")?;
                    let proof = &self.content.proofs[path];
                    let mut dest = dir.create(name).map_err(|e| e.at(path))?;
                    stream
                        .copy(file, &mut dest, path, *state, proof, &self.content.paths)
                        .map_err(|e| e.at(path))?;
                    sync_file(&dest).map_err(|e| e.at(path))?;
                    let actual = stamp(&dest).map_err(|e| e.at(path))?;
                    drop(dest);
                    // Windows may set the final timestamp on close.
                    let stored =
                        stored_file(&dir, name, actual, proof.bytes).map_err(|e| e.at(path))?;
                    count += 1;
                    progress.emit(ImportPhase::Copy, count, total)?;
                    Kind::File(stored)
                }
                _ => return Err(ImportError::new("unsafePath").at(path)),
            };
            copy.entries.insert(path.clone(), kind);
        }
        Ok(copy)
    }

    fn verify(
        &self,
        source: &Dir,
        staged: &Dir,
        copy: &Inventory,
        progress: &mut Progress<'_>,
    ) -> Result<usize> {
        let total = self.report.summary.source_files;
        progress.emit(ImportPhase::Verify, 0, Some(total))?;
        let mut count = 0;
        let mut stream = Stream::new(progress.cancel);
        for (path, state) in self.tree.files() {
            let proof = &self.content.proofs[path];
            let original = self.tree.open(source, path, state, "sourceChanged")?;
            stream
                .verify(original, state.len, proof.original, "sourceChanged")
                .map_err(|e| e.at(path))?;
            let Some(Kind::File(stored)) = copy.entries.get(path) else {
                return Err(ImportError::new("verificationFailed").at(path));
            };
            let file = copy.open(staged, path, *stored, "verificationFailed")?;
            stream
                .verify(file, proof.bytes, proof.expected, "verificationFailed")
                .map_err(|e| e.at(path))?;
            count += 1;
            progress.emit(ImportPhase::Verify, count, Some(total))?;
        }
        if count != total || copy.entries.len() != self.tree.entries.len() {
            return Err(ImportError::new("verificationFailed"));
        }
        Ok(count)
    }
}

fn stored_file(dir: &Dir, name: &str, written: Stamp, len: u64) -> Result<Stamp> {
    match dir.inspect(name)? {
        Some(Kind::File(state)) if state.id == written.id && state.len == len => Ok(state),
        _ => Err(ImportError::new("verificationFailed")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_space_shortfall_at_confirmation_does_not_start_a_copy() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("in");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("note.md"), "old").unwrap();
        let request = ImportRequest {
            source,
            destination_parent: temp.path().into(),
            folder_name: "new".into(),
            registered_roots: Vec::new(),
        };
        let cancel = AtomicBool::new(false);
        let mut plan = plan_import(request, &cancel, |_| {}).unwrap();
        // Simulate loss of all available space without filling a real disk.
        plan.report.summary.required_bytes = u64::MAX;
        let err = execute_import(plan, &cancel, |_| unreachable!()).unwrap_err();
        assert_eq!(err.code, "noSpace");
        assert!(err.partial_dir.is_none());
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    }
}
