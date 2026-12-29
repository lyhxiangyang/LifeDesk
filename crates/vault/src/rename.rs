//! A rename is one journaled move followed by a set of dependent, ordinary
//! replacements. The first step also owns any changes to self references.

use std::collections::{BTreeMap, BTreeSet};

use lifedesk_search::{parse_references, rewrite_links_on_rename, IssueKind, VaultPaths};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::{
    journal::{Plan, Step},
    maintenance::{leaf, sibling, spellings, DiskNote, Inventory},
    model::{check_id, fingerprint, hash, new_id},
    paths::{check_size, component, folded, markdown},
    platform::{identity, Dir},
    BatchResult, Change, MaintenanceIssue, PreviewItem, Store, Vault, VaultError, VaultResult,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RenamePreview {
    pub id: String,
    pub version: String,
    pub vault_id: String,
    pub note_id: String,
    pub old_path: String,
    pub new_path: String,
    pub items: Vec<RenameImpact>,
    pub blockers: Vec<MaintenanceIssue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RenameImpact {
    pub path: String,
    pub note_id: String,
    pub changes: usize,
    pub draft: bool,
    pub before: String,
    pub after: String,
}

pub(crate) struct RenameProposal {
    preview: RenamePreview,
    pub plans: Vec<Plan>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Location {
    Original,
    Temporary,
    Destination,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Move {
    pub old_path: String,
    transfer: String,
    pub from: Location,
    pub previous: Option<String>,
    unaffected: String,
}

impl Move {
    pub fn temporary_text(&self, dir: &Dir, new_path: &str) -> VaultResult<Option<String>> {
        self.check(new_path)?;
        if dir.kind(&self.transfer)?.is_some() {
            return crate::paths::read_text(&mut dir.regular(&self.transfer, false)?).map(Some);
        }
        Ok(None)
    }

    /// A reference may appear in a newly created or previously unrelated
    /// document while we stage the dependent writes. Check those documents
    /// too, without retaining their contents in the recovery log.
    pub fn verify_scope(&self, store: &Store, batch: &BatchResult) -> VaultResult<()> {
        let first = batch.items.first().ok_or_else(VaultError::state)?;
        let root = store.root(&first.vault_id)?;
        let inventory = Inventory::load(&root)?;
        if let Some(issue) = inventory.blockers.into_iter().next() {
            return Err(issue.error);
        }
        let mut writing: BTreeSet<_> = batch.items.iter().map(|i| i.path.as_str()).collect();
        writing.insert(&self.old_path);
        let mut other = Vec::new();
        for path in inventory.files {
            if markdown(&path).is_err() || writing.contains(path.as_str()) {
                continue;
            }
            let (dir, name) = root.parent(&path)?;
            let disk = DiskNote::read(&dir, name)?;
            other.push((path, disk.version, disk.file_id, disk.parent_id));
        }
        if fingerprint(&other)? != self.unaffected {
            return Err(VaultError::conflict());
        }
        Ok(())
    }

    fn check(&self, new_path: &str) -> VaultResult<()> {
        markdown(&self.old_path)?;
        markdown(new_path)?;
        let valid = self
            .transfer
            .strip_prefix(".lifedesk-")
            .and_then(|s| s.strip_suffix(".move"))
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()));
        if !valid
            || sibling(&self.old_path, leaf(new_path)) != new_path
            || self.old_path == new_path
        {
            return Err(VaultError::path());
        }
        Ok(())
    }

    fn name<'a>(&'a self, new_path: &'a str, location: Location) -> &'a str {
        match location {
            Location::Original => leaf(&self.old_path),
            Location::Temporary => &self.transfer,
            Location::Destination => leaf(new_path),
        }
    }

    /// Use directory entries to distinguish the actual spelling from aliases
    /// on a case-insensitive volume. Never infer identity from folding.
    pub fn locate(&self, dir: &Dir, new_path: &str) -> VaultResult<Location> {
        self.check(new_path)?;
        let old = leaf(&self.old_path);
        let new = leaf(new_path);
        let keys = [folded(old), folded(new), folded(&self.transfer)];
        let mut location = None;
        for entry in dir.entries()? {
            let Some(name) = entry.to_str() else {
                return Err(VaultError::path());
            };
            let found = if name == old {
                Location::Original
            } else if name == new {
                Location::Destination
            } else if name == self.transfer {
                Location::Temporary
            } else if keys.contains(&folded(name)) {
                return Err(VaultError::exists());
            } else {
                continue;
            };
            if location.replace(found).is_some() {
                return Err(VaultError::exists());
            }
        }
        let found = location.ok_or_else(VaultError::missing)?;
        let actual = identity(&dir.regular(self.name(new_path, found), false)?)?;
        for alias in [old, new] {
            if alias != self.name(new_path, found)
                && dir.kind(alias)?.is_some()
                && (keys[0] != keys[1] || identity(&dir.regular(alias, false)?)? != actual)
            {
                return Err(VaultError::exists());
            }
        }
        Ok(found)
    }

    pub fn source<'a>(&'a self, dir: &Dir, new_path: &'a str) -> VaultResult<&'a str> {
        if self.locate(dir, new_path)? != self.from {
            return Err(VaultError::conflict());
        }
        Ok(self.name(new_path, self.from))
    }

    pub fn publish(&self, store: &Store, step: &Step, dir: &Dir) -> VaultResult<()> {
        let path = &step.item.path;
        let original = step
            .plan
            .original_id
            .as_deref()
            .ok_or_else(VaultError::state)?;
        let version = step
            .item
            .before_version
            .as_deref()
            .ok_or_else(VaultError::state)?;
        let mut source = self.source(dir, path)?;
        dir.verify(source, original, version)?;
        if self.from == Location::Original && folded(&self.old_path) == folded(path) {
            dir.publish(source, &self.transfer, false)?;
            #[cfg(test)]
            store.inject("temporary", 0)?;
            if self.locate(dir, path)? != Location::Temporary {
                return Err(VaultError::conflict());
            }
            source = &self.transfer;
            dir.verify(source, original, version)?;
        }
        if self.from != Location::Destination {
            step.parent(store)?;
            dir.publish(source, leaf(path), false)?;
            #[cfg(test)]
            store.inject("moved", 0)?;
        }
        if self.locate(dir, path)? != Location::Destination {
            return Err(VaultError::conflict());
        }
        dir.verify(leaf(path), original, version)
    }
}

impl Vault {
    /// A user-initiated, single-note rename. The parent cannot be supplied by
    /// the caller. No notes or bindings are modified during preview.
    pub fn preview_rename(
        &self,
        vault_id: &str,
        note_id: &str,
        new_name: &str,
    ) -> VaultResult<RenamePreview> {
        component(new_name)?;
        markdown(new_name)?;
        let mut store = self.store()?;
        let binding = store.binding(vault_id, note_id)?;
        let new_path = sibling(&binding.path, new_name);
        if new_path == binding.path {
            return Err(VaultError::invalid());
        }
        let movement = Move {
            old_path: binding.path,
            transfer: format!(".lifedesk-{}.move", new_id()?),
            from: Location::Original,
            previous: None,
            unaffected: String::new(),
        };
        store.offer_rename(vault_id, note_id, &new_path, movement)
    }

    /// Replan from disk after an interruption. Refuse to adopt a replacement
    /// or a new file merely because it has the expected name or content.
    pub fn preview_rename_recovery(&self, batch_id: &str) -> VaultResult<RenamePreview> {
        let mut store = self.store()?;
        store.reconcile_interrupted()?;
        let (_, step) = store
            .unfinished(batch_id)?
            .into_iter()
            .next()
            .ok_or_else(VaultError::missing)?;
        let mut movement = step.plan.rename.clone().ok_or_else(VaultError::invalid)?;
        let (dir, _) = step.parent(&store)?;
        let item = &step.item;
        let location = movement.locate(&dir, &item.path)?;
        let source = movement.name(&item.path, location);
        let disk = DiskNote::read(&dir, source)?;
        let before = step.plan.original_id.as_ref() == Some(&disk.file_id)
            && item.before_version.as_ref() == Some(&disk.version);
        let published = location == Location::Destination
            && step.plan.issued
            && step.plan.staged_id.as_ref() == Some(&disk.file_id)
            && item.target_version == disk.version;
        if !before && !published {
            return Err(VaultError::conflict());
        }
        movement.from = location;
        movement.previous = Some(batch_id.into());
        store.offer_rename(&item.vault_id, &item.note_id, &item.path, movement)
    }

    pub fn confirm_rename(
        &self,
        preview_id: &str,
        version: &str,
        operation_id: &str,
    ) -> VaultResult<BatchResult> {
        check_id(operation_id)?;
        let mut store = self.store()?;
        store.reconcile_interrupted()?;
        let digest = fingerprint(&("rename", preview_id, version))?;
        if let Some(result) = store.previous(operation_id, Some(preview_id), &digest)? {
            return Ok(result);
        }
        let proposal = store
            .renames
            .get(preview_id)
            .ok_or_else(VaultError::missing)?;
        let p = &proposal.preview;
        if version != p.version || !p.blockers.is_empty() {
            return Err(VaultError::invalid());
        }
        let first = proposal.plans.first().ok_or_else(VaultError::state)?;
        let movement = first.rename.clone().ok_or_else(VaultError::state)?;
        let checked = store.plan_rename(preview_id, &p.vault_id, &p.note_id, &p.new_path, movement);
        let issue = match checked {
            Err(error) => Some(error),
            Ok(current) if !current.preview.blockers.is_empty() => {
                Some(current.preview.blockers[0].error.clone())
            }
            Ok(current) if current.preview.version != p.version => Some(VaultError::conflict()),
            Ok(_) => None,
        };
        let mut steps = proposal
            .plans
            .iter()
            .cloned()
            .map(Step::new)
            .collect::<VaultResult<Vec<_>>>()?;
        let id = store.begin_batch(preview_id, version, operation_id, &digest, &steps)?;
        store.renames.remove(preview_id);
        if let Some(error) = issue {
            return store
                .reconcile(&id, BTreeMap::from([(0, error)]))
                .map_err(|e| e.batch(&id));
        }
        store.execute(&id, &mut steps)
    }
}

impl Store {
    fn offer_rename(
        &mut self,
        vault_id: &str,
        note_id: &str,
        new_path: &str,
        movement: Move,
    ) -> VaultResult<RenamePreview> {
        let id = format!("rename-{}", new_id()?);
        let proposal = self.plan_rename(&id, vault_id, note_id, new_path, movement)?;
        let preview = proposal.preview.clone();
        self.renames.insert(id, proposal);
        Ok(preview)
    }

    fn plan_rename(
        &self,
        id: &str,
        vault: &str,
        note: &str,
        new_path: &str,
        mut movement: Move,
    ) -> VaultResult<RenameProposal> {
        movement.check(new_path)?;
        let binding = self.binding(vault, note)?;
        // A published move can still have outstanding incoming links. Moving
        // the same target again would invalidate the recovery namespace.
        if movement.previous.is_none() {
            let pending: Option<String> = self
                .db
                .query_row(
                    "SELECT batch_id FROM items JOIN batches ON batches.id=items.batch_id
                     WHERE position=0 AND recovery IS NOT NULL
                       AND batches.status IN ('partial','review','running')
                       AND json_extract(recovery,'$.rename') IS NOT NULL
                       AND json_extract(recovery,'$.issued')=1
                       AND json_extract(result,'$.noteId')=?1
                     ORDER BY batches.rowid DESC LIMIT 1",
                    [note],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(batch) = pending {
                return Err(VaultError::new(
                    "interruptedMove",
                    "这篇笔记的上次改名尚未完成，请先在恢复记录中重新核对。",
                )
                .batch(&batch));
            }
        }
        let old = &movement.old_path;
        let root = self.root(vault)?;
        let mut inventory = Inventory::load(&root)?;
        let mut blockers = inventory.blockers;
        if binding.path != *old
            && !(movement.from == Location::Destination && binding.path == new_path)
        {
            return Err(VaultError::conflict());
        }
        if self.note_at(vault, new_path)?.is_some_and(|id| id != note) {
            blockers.push(MaintenanceIssue::new(new_path, VaultError::exists()));
        }
        // Recreate the original namespace for a partial move. The source and
        // destination have the same parent, so rewritten links stay untouched.
        inventory.files.remove(new_path);
        inventory.files.insert(old.clone());
        let catalog = VaultPaths::new(inventory.files.iter().cloned());
        let mut preview = RenamePreview {
            id: id.into(),
            version: String::new(),
            vault_id: vault.into(),
            note_id: note.into(),
            old_path: old.clone(),
            new_path: new_path.into(),
            items: Vec::new(),
            blockers,
        };
        let mut plans = Vec::new();
        let mut versions = Vec::new();
        let mut other = Vec::new();
        let mut affected = BTreeSet::new();
        for path in inventory.files.iter().filter(|p| markdown(p).is_ok()) {
            let is_target = path == old;
            let read = (|| {
                let (dir, name) = if is_target {
                    root.new_parent(path)?
                } else {
                    root.parent(path)?
                };
                let source = if is_target {
                    if let Err(error) = movement.source(&dir, new_path) {
                        preview
                            .blockers
                            .push(MaintenanceIssue::new(new_path, error));
                    }
                    movement.name(new_path, movement.from)
                } else {
                    name
                };
                let disk = DiskNote::read(&dir, source)?;
                let known = if is_target {
                    Some(note.to_owned())
                } else {
                    self.note_at(vault, path)?
                };
                versions.push((
                    path,
                    disk.version.clone(),
                    disk.file_id.clone(),
                    disk.parent_id.clone(),
                    known.clone(),
                ));
                let impact = preview.rewrite(path, &disk.text, &catalog);
                if !is_target && impact.is_none() {
                    other.push((path, disk.version, disk.file_id, disk.parent_id));
                    return Ok(());
                }
                // External notes first seen during a preview get a provisional
                // ID. Only a confirmed batch can register that ID.
                let note_id = match known {
                    Some(id) => {
                        let bound = self.binding(vault, &id)?;
                        if bound.identity != disk.file_id || bound.version != disk.version {
                            preview
                                .blockers
                                .push(MaintenanceIssue::new(path, VaultError::conflict()));
                        }
                        id
                    }
                    None => fingerprint(&(id, path))?[..32].into(),
                };
                let (changes, content) = impact.unwrap_or_else(|| (0, disk.text.clone()));
                if let Err(error) = writable(&dir, source, &disk, &content) {
                    preview.blockers.push(MaintenanceIssue::new(path, error));
                }
                affected.insert(note_id.clone());
                preview
                    .items
                    .push(example(path, &note_id, changes, &disk.text, &content));
                let change = Change {
                    id: note_id.clone(),
                    vault_id: vault.into(),
                    note_id: Some(note_id),
                    path: if is_target {
                        new_path.into()
                    } else {
                        path.clone()
                    },
                    base_version: Some(disk.version),
                    content,
                    source_version: None,
                    depends_on: if is_target { vec![] } else { vec![note.into()] },
                };
                plans.push(Plan {
                    preview: PreviewItem {
                        change,
                        before: Some(disk.text),
                    },
                    original_id: Some(disk.file_id),
                    parent_id: disk.parent_id,
                    tab_id: None,
                    tmp: format!(".lifedesk-{}.tmp", new_id()?),
                    staged_id: None,
                    issued: false,
                    rename: is_target.then(|| movement.clone()),
                });
                Ok(())
            })();
            if let Err(error) = read {
                preview.blockers.push(MaintenanceIssue::new(path, error));
            }
        }
        let mut drafts = Vec::new();
        self.visit_drafts(vault, |note_id, path, content| {
            drafts.push((
                note_id.to_owned(),
                path.to_owned(),
                hash(content.as_bytes()),
            ));
            let impact = preview.rewrite(path, content, &catalog);
            if affected.contains(note_id) || note_id == note || impact.is_some() {
                preview
                    .blockers
                    .push(MaintenanceIssue::new(path, VaultError::draft()));
                if let Some(item) = preview
                    .items
                    .iter_mut()
                    .find(|item| item.note_id == note_id)
                {
                    item.draft = true;
                } else if let Some((changes, after)) = impact {
                    let mut item = example(path, note_id, changes, content, &after);
                    item.draft = true;
                    preview.items.push(item);
                }
            }
        })?;
        // An ordinary, unconfirmed proposal can contain a new incoming
        // link. Its eventual confirmation would resurrect the old address.
        for proposal in self.previews.values() {
            for plan in &proposal.plans {
                let change = &plan.preview.change;
                if change.vault_id == vault
                    && preview
                        .rewrite(&change.path, &change.content, &catalog)
                        .is_some()
                {
                    preview.blockers.push(MaintenanceIssue::new(
                        &change.path,
                        VaultError::new(
                            "pendingPreview",
                            "尚未确认的修改仍引用此笔记，请先核对或取消该预览",
                        ),
                    ));
                }
            }
        }
        plans.sort_by_key(|plan| (plan.rename.is_none(), plan.preview.change.id.clone()));
        movement.unaffected = fingerprint(&other)?;
        if let Some(first) = plans.first_mut().filter(|p| p.rename.is_some()) {
            first.rename = Some(movement.clone());
        }
        preview
            .items
            .sort_by_key(|item| (item.note_id != note, item.path.clone()));
        preview.version = fingerprint(&(&preview, &movement, &versions, drafts))?;
        Ok(RenameProposal { preview, plans })
    }
}

impl RenamePreview {
    fn rewrite(&mut self, path: &str, text: &str, paths: &VaultPaths) -> Option<(usize, String)> {
        let old = &self.old_path;
        let report = rewrite_links_on_rename(path, text, old, &self.new_path, paths);
        let title = folded(leaf(old));
        let stem = title.strip_suffix(".md").unwrap_or(&title);
        let uncertain = report.issues.iter().any(|issue| {
            if matches!(issue.kind, IssueKind::External | IssueKind::UnsafePath)
                || (issue.kind == IssueKind::Missing && !issue.original.contains("[["))
            {
                return false;
            }
            let raw = spellings(&issue.original);
            raw.contains(&title) || (raw.contains("[[") && raw.contains(stem))
        });
        // Also catch a shared definition, an entity or a case alias whose
        // source spelling was not visible in the reported issue.
        let left = parse_references(path, &report.text)
            .references
            .iter()
            .any(|reference| {
                reference
                    .resolved_path
                    .as_deref()
                    .is_some_and(|p| p != self.new_path && folded(p) == folded(old))
            });
        if uncertain || left {
            self.blockers.push(MaintenanceIssue::new(
                path,
                VaultError::new("uncertainLink", "有指向原笔记的链接无法安全改写，请先核对"),
            ));
        }
        (report.changed != 0 || uncertain || left).then_some((report.changed, report.text))
    }
}

fn example(path: &str, id: &str, changes: usize, before: &str, after: &str) -> RenameImpact {
    let start = before
        .chars()
        .zip(after.chars())
        .take_while(|(a, b)| a == b)
        .count();
    let short = |s: &str| {
        s.chars()
            .skip(if changes == 0 {
                0
            } else {
                start.saturating_sub(48)
            })
            .take(144)
            .collect()
    };
    RenameImpact {
        path: path.into(),
        note_id: id.into(),
        changes,
        draft: false,
        before: short(before),
        after: short(after),
    }
}

fn writable(dir: &Dir, name: &str, disk: &DiskNote, content: &str) -> VaultResult<()> {
    check_size(content.len() as u64)?;
    let file = dir.regular(name, true)?;
    if dir.handle.metadata()?.permissions().readonly() || file.metadata()?.permissions().readonly()
    {
        return Err(VaultError::readonly());
    }
    file.try_lock().map_err(|_| VaultError::busy())?;
    file.unlock()?;
    if identity(&file)? != disk.file_id {
        return Err(VaultError::conflict());
    }
    Ok(())
}

impl Store {
    // A scan during a case-only interruption must not retire the ID of the
    // note under its temporary name or adopt an interloper as that note.
    pub(crate) fn interrupted_paths(
        &self,
        vault: &str,
    ) -> VaultResult<std::collections::HashSet<String>> {
        let mut paths = std::collections::HashSet::new();
        let mut stmt = self.db.prepare(
            "SELECT result,recovery FROM items WHERE position=0 AND recovery IS NOT NULL
             AND json_extract(result,'$.vaultId')=?1 AND json_extract(recovery,'$.rename') IS NOT NULL"
        )?;
        let mut rows = stmt.query([vault])?;
        while let Some(row) = rows.next()? {
            let step = Step {
                item: serde_json::from_str(&row.get::<_, String>(0)?)?,
                plan: serde_json::from_str(&row.get::<_, String>(1)?)?,
            };
            let Some(movement) = &step.plan.rename else {
                continue;
            };
            if !step.plan.issued || step.item.status == "completed" {
                continue;
            }
            movement.check(&step.item.path)?;
            let uncertain = step
                .parent(self)
                .and_then(|(dir, _)| {
                    if dir.kind(&movement.transfer)?.is_some() {
                        return Ok(true);
                    }
                    // A failed no-replace operation may leave both the old
                    // note and an unrelated destination in place. Keep both
                    // visible if the current binding is still verifiable.
                    let binding = self.binding(vault, &step.item.note_id)?;
                    let bound_name = leaf(&binding.path);
                    if dir.entries()?.iter().any(|n| n == bound_name)
                        && identity(&dir.regular(bound_name, false)?)? == binding.identity
                    {
                        return Ok(false);
                    }
                    let at = movement.locate(&dir, &step.item.path)?;
                    let name = movement.name(&step.item.path, at);
                    let file_id = identity(&dir.regular(name, false)?)?;
                    Ok(at == Location::Temporary
                        || (step.plan.original_id.as_ref() != Some(&file_id)
                            && step.plan.staged_id.as_ref() != Some(&file_id)))
                })
                .unwrap_or(true);
            if uncertain {
                paths.insert(movement.old_path.clone());
                paths.insert(step.item.path);
            }
        }
        Ok(paths)
    }

    pub(crate) fn check_interrupted(&self, vault: &str, path: &str) -> VaultResult<()> {
        if self
            .interrupted_paths(vault)?
            .iter()
            .any(|p| folded(p) == folded(path))
        {
            return Err(VaultError::new(
                "interruptedMove",
                "有未核对的改名，请先检查恢复记录",
            ));
        }
        Ok(())
    }
}
