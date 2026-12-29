use std::collections::{BTreeMap, HashSet};

use rusqlite::{params, OptionalExtension};

use crate::{
    journal::{Plan, Step},
    model::{check_id, fingerprint, hash, new_id},
    paths::{check_size, folded, markdown, read_text},
    platform::{identity, Dir, ReservedFile},
    BatchResult, Change, ConfirmRequest, Draft, NoteSnapshot, Preview, PreviewItem, SaveRequest,
    Store, Vault, VaultError, VaultResult,
};

pub(crate) struct Proposal {
    version: String,
    pub(crate) plans: Vec<Plan>,
}

fn validate(change: &Change) -> VaultResult<()> {
    check_id(&change.id)?;
    markdown(&change.path)?;
    check_size(change.content.len() as u64)?;
    if change.content.contains('\0') || change.base_version.is_some() != change.note_id.is_some() {
        return Err(VaultError::invalid());
    }
    if let Some(source) = &change.source_version {
        check_id(source)?;
    }
    Ok(())
}

fn dependency_error() -> VaultError {
    VaultError::new(
        "dependency",
        "缺少被引用的目标或存在循环依赖，请调整选择并重新预览",
    )
}

impl Proposal {
    /// A stable topological order. Never expand the selection on the user's behalf.
    fn select(&self, request: &ConfirmRequest) -> VaultResult<Vec<Step>> {
        let selected: HashSet<_> = request.selected.iter().collect();
        if selected.is_empty()
            || selected.len() != request.selected.len()
            || request.version != self.version
        {
            return Err(VaultError::invalid());
        }
        let mut pending = BTreeMap::new();
        for plan in &self.plans {
            let c = &plan.preview.change;
            if selected.contains(&c.id) {
                let key = (&c.vault_id, c.note_id.as_ref().unwrap_or(&c.path), &c.id);
                pending.insert(key, plan);
            }
        }
        if pending.len() != selected.len() {
            return Err(VaultError::invalid());
        }
        let mut steps = Vec::new();
        let mut done = HashSet::new();
        while !pending.is_empty() {
            let key = pending
                .iter()
                .find_map(|(key, plan)| {
                    plan.preview
                        .change
                        .depends_on
                        .iter()
                        .all(|id| done.contains(id))
                        .then_some(*key)
                })
                .ok_or_else(dependency_error)?;
            let plan = pending.remove(&key).ok_or_else(dependency_error)?;
            done.insert(&plan.preview.change.id);
            steps.push(Step::new(plan.clone())?);
        }
        Ok(steps)
    }
}

impl Vault {
    /// Unconfirmed content lives only in memory. Confirmation always uses this
    /// frozen copy, never a new body supplied alongside the selection.
    pub fn preview(&self, changes: Vec<Change>) -> VaultResult<Preview> {
        if changes.is_empty() {
            return Err(VaultError::invalid());
        }
        let mut store = self.store()?;
        let mut ids = HashSet::new();
        let mut targets = HashSet::new();
        let mut plans = Vec::with_capacity(changes.len());
        for change in changes {
            validate(&change)?;
            if !ids.insert(change.id.clone())
                || !targets.insert((change.vault_id.clone(), folded(&change.path)))
            {
                return Err(VaultError::invalid());
            }
            let root = store.root(&change.vault_id)?;
            let (dir, name) = if change.note_id.is_some() {
                root.parent(&change.path)?
            } else {
                root.new_parent(&change.path)?
            };
            let (before, original_id) = if let Some(id) = &change.note_id {
                let binding = store.binding(&change.vault_id, id)?;
                if binding.path != change.path {
                    return Err(VaultError::path());
                }
                let mut file = dir.regular(name, false)?;
                let content = read_text(&mut file)?;
                if change.base_version.as_ref() != Some(&hash(content.as_bytes()))
                    || identity(&file)? != binding.identity
                {
                    return Err(VaultError::conflict());
                }
                (Some(content), Some(binding.identity))
            } else {
                dir.vacant(name)?;
                (None, None)
            };
            plans.push(Plan {
                preview: PreviewItem { change, before },
                original_id,
                parent_id: identity(&dir.handle)?,
                tab_id: None,
                tmp: format!(".lifedesk-{}.tmp", new_id()?),
                staged_id: None,
                issued: false,
                rename: None,
            });
        }
        let id = new_id()?;
        let items: Vec<_> = plans.iter().map(|p| p.preview.clone()).collect();
        let version = fingerprint(&(&id, &items))?;
        store.previews.insert(
            id.clone(),
            Proposal {
                version: version.clone(),
                plans,
            },
        );
        Ok(Preview { id, version, items })
    }

    pub fn discard_preview(&self, preview_id: &str) -> VaultResult<()> {
        let mut store = self.store()?;
        store.previews.remove(preview_id);
        store.renames.remove(preview_id);
        store.cleanups.remove(preview_id);
        Ok(())
    }

    pub fn confirm(&self, mut request: ConfirmRequest) -> VaultResult<BatchResult> {
        check_id(&request.operation_id)?;
        request.selected.sort();
        let digest = fingerprint(&(
            "confirm",
            &request.preview_id,
            &request.version,
            &request.selected,
        ))?;
        let mut store = self.store()?;
        store.reconcile_interrupted()?;
        if let Some(previous) =
            store.previous(&request.operation_id, Some(&request.preview_id), &digest)?
        {
            return Ok(previous);
        }
        let proposal = store
            .previews
            .get(&request.preview_id)
            .ok_or_else(VaultError::missing)?;
        let mut steps = proposal.select(&request)?;
        let id = store.begin_batch(
            &request.preview_id,
            &request.version,
            &request.operation_id,
            &digest,
            &steps,
        )?;
        store.previews.remove(&request.preview_id);
        store.execute(&id, &mut steps)
    }

    pub fn create_note(
        &self,
        vault_id: &str,
        path: &str,
        content: &str,
    ) -> VaultResult<NoteSnapshot> {
        let change = Change {
            id: new_id()?,
            vault_id: vault_id.into(),
            note_id: None,
            path: path.into(),
            base_version: None,
            content: content.into(),
            depends_on: Vec::new(),
            source_version: None,
        };
        let selected = vec![change.id.clone()];
        let preview = self.preview(vec![change])?;
        let result = self.confirm(ConfirmRequest {
            preview_id: preview.id,
            version: preview.version,
            operation_id: new_id()?,
            selected,
        })?;
        self.store()?.saved(&result)
    }

    /// Writes a draft first. Replaying the same operation never writes twice or
    /// clears a draft created after the previous save.
    pub fn save_note(&self, request: SaveRequest) -> VaultResult<NoteSnapshot> {
        check_id(&request.operation_id)?;
        let digest = fingerprint(&("save", &request))?;
        let mut store = self.store()?;
        store.reconcile_interrupted()?;
        if let Some(previous) = store.previous(&request.operation_id, None, &digest)? {
            return store.saved(&previous);
        }
        let draft = Draft {
            vault_id: request.vault_id,
            note_id: request.note_id,
            tab_id: request.tab_id,
            base_version: request.base_version,
            content: request.content,
            paused: false,
        };
        store.put_draft(&draft)?;
        let mut steps = match store.manual_plan(&draft) {
            Ok(step) => [step],
            Err(error) => {
                store.db.execute(
                    "UPDATE drafts SET paused=1 WHERE note_id=?1 AND tab_id=?2",
                    params![draft.note_id, draft.tab_id],
                )?;
                return Err(error);
            }
        };
        let id = store.begin_batch(&new_id()?, &digest, &request.operation_id, &digest, &steps)?;
        let result = store.execute(&id, &mut steps)?;
        let saved = store.saved(&result);
        if saved.is_err() && result.status == "completed" {
            store.put_draft(&Draft {
                paused: true,
                ..draft
            })?;
        }
        saved
    }

    /// Explicit user action after comparing the draft against this disk version.
    /// This changes the draft base; it does not write the note.
    pub fn resume_draft(
        &self,
        vault_id: &str,
        note_id: &str,
        tab_id: &str,
        disk_version: &str,
    ) -> VaultResult<()> {
        let store = self.store()?;
        if store.snapshot(vault_id, note_id)?.info.version != disk_version {
            return Err(VaultError::conflict());
        }
        let count = store.db.execute(
            "UPDATE drafts SET paused=0,base_version=?1 WHERE note_id=?2 AND tab_id=?3",
            [disk_version, note_id, tab_id],
        )?;
        if count == 0 {
            return Err(VaultError::missing());
        }
        Ok(())
    }
}

struct Target {
    dir: Dir,
    original: Option<ReservedFile>,
}

impl Store {
    fn saved(&self, result: &BatchResult) -> VaultResult<NoteSnapshot> {
        let item = result.items.first().ok_or_else(VaultError::state)?;
        if item.status != "completed" {
            return Err(item
                .error
                .clone()
                .unwrap_or_else(VaultError::conflict)
                .batch(&result.id));
        }
        let snapshot = self
            .snapshot(&item.vault_id, &item.note_id)
            .map_err(|e| e.batch(&result.id))?;
        if item.target_version != snapshot.info.version {
            return Err(VaultError::conflict().batch(&result.id));
        }
        Ok(snapshot)
    }

    fn manual_plan(&self, d: &Draft) -> VaultResult<Step> {
        let binding = self.binding(&d.vault_id, &d.note_id)?;
        let change = Change {
            id: new_id()?,
            vault_id: d.vault_id.clone(),
            note_id: Some(d.note_id.clone()),
            path: binding.path,
            base_version: Some(d.base_version.clone()),
            content: d.content.clone(),
            depends_on: Vec::new(),
            source_version: None,
        };
        validate(&change)?;
        let (dir, name) = self.root(&d.vault_id)?.parent(&change.path)?;
        let mut file = dir.regular(name, false)?;
        let text = read_text(&mut file)?;
        let before = (hash(text.as_bytes()) == d.base_version).then_some(text);
        Step::new(Plan {
            preview: PreviewItem { change, before },
            original_id: Some(binding.identity),
            parent_id: identity(&dir.handle)?,
            tab_id: Some(d.tab_id.clone()),
            tmp: format!(".lifedesk-{}.tmp", new_id()?),
            staged_id: None,
            issued: false,
            rename: None,
        })
    }

    fn preflight(&self, step: &Step, renaming: bool) -> VaultResult<Target> {
        let item = &step.item;
        if !renaming {
            self.check_interrupted(&item.vault_id, &item.path)?;
        }
        let (dir, name) = step.parent(self)?;
        if dir.handle.metadata()?.permissions().readonly() {
            return Err(VaultError::readonly());
        }
        self.check_drafts(&item.note_id, step.plan.tab_id.as_deref())?;
        if let Some(version) = &item.source_version {
            let existing: Option<String> = self
                .db
                .query_row(
                    "SELECT batch_id FROM applied WHERE note_id=?1 AND source_version=?2",
                    params![item.note_id, version],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(id) = existing {
                return Err(VaultError::new("alreadyApplied", "这份内容已写入该笔记").batch(&id));
            }
        }
        let original =
            match &item.before_version {
                Some(version) => {
                    let original = step
                        .plan
                        .original_id
                        .as_deref()
                        .ok_or_else(VaultError::state)?;
                    let name = step.source(&dir, name)?;
                    let binding = match self.binding(&item.vault_id, &item.note_id) {
                        Ok(binding)
                            if binding.identity == original
                                && (binding.path == item.path
                                    || step
                                        .plan
                                        .rename
                                        .as_ref()
                                        .is_some_and(|m| m.old_path == binding.path)) =>
                        {
                            binding
                        }
                        // A newly discovered reference has no live binding yet.
                        Err(e)
                            if renaming
                                && e.code == "notFound"
                                && step.plan.rename.is_none()
                                && self.note_at(&item.vault_id, &item.path)?.is_none() =>
                        {
                            crate::library::Binding {
                                identity: original.into(),
                                path: item.path.clone(),
                                version: version.clone(),
                            }
                        }
                        _ => return Err(VaultError::conflict()),
                    };
                    let file = dir.regular(name, true)?;
                    if file.metadata()?.permissions().readonly() {
                        return Err(VaultError::readonly());
                    }
                    let file = ReservedFile::try_acquire(file)?;
                    dir.verify(name, &binding.identity, version)?;
                    Some(file)
                }
                None => {
                    dir.vacant(name)?;
                    let active: bool = self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM notes WHERE vault_id=?1 AND path=?2 AND active=1)",
                    params![item.vault_id,item.path], |r| r.get(0))?;
                    if active {
                        return Err(VaultError::conflict());
                    }
                    None
                }
            };
        if !step.unchanged()
            && fs2::available_space(self.root(&item.vault_id)?.info.root)?
                < step.plan.preview.change.content.len() as u64
        {
            return Err(VaultError::space());
        }
        Ok(Target { dir, original })
    }
}
impl Store {
    fn recheck(&self, step: &Step, dependencies: &[Step]) -> VaultResult<()> {
        self.check_drafts(&step.item.note_id, step.plan.tab_id.as_deref())?;
        for id in &step.plan.preview.change.depends_on {
            let dep = dependencies
                .iter()
                .find(|s| s.item.id == *id)
                .ok_or_else(dependency_error)?;
            let (dir, name) = dep.parent(self)?;
            dir.verify(
                name,
                dep.plan.staged_id.as_deref().ok_or_else(dependency_error)?,
                &dep.item.target_version,
            )?;
        }
        self.recheck_file(step)
    }

    fn recheck_file(&self, step: &Step) -> VaultResult<()> {
        let (dir, name) = step.parent(self)?;
        if dir.handle.metadata()?.permissions().readonly() {
            return Err(VaultError::readonly());
        }
        if !step.unchanged() {
            dir.verify(
                &step.plan.tmp,
                step.plan
                    .staged_id
                    .as_deref()
                    .ok_or_else(VaultError::state)?,
                &step.item.target_version,
            )?;
        }
        let name = step.source(&dir, name)?;
        match (&step.plan.original_id, &step.item.before_version) {
            (Some(id), Some(version)) => {
                if dir
                    .regular(name, false)?
                    .metadata()?
                    .permissions()
                    .readonly()
                {
                    return Err(VaultError::readonly());
                }
                dir.verify(name, id, version)
            }
            (None, None) => dir.vacant(name),
            _ => Err(VaultError::state()),
        }
    }

    fn stage_step(&self, step: &mut Step, target: &Target) -> VaultResult<()> {
        if step.unchanged() {
            step.plan.staged_id = step.plan.original_id.clone();
        } else {
            let id = target.dir.stage(
                &step.plan.tmp,
                step.plan.preview.change.content.as_bytes(),
                target.original.as_ref().map(|original| &original.file),
            )?;
            step.plan.staged_id = Some(id);
        }
        Ok(())
    }

    fn publish_step(
        &mut self,
        id: &str,
        position: usize,
        steps: &mut [Step],
        target: &Target,
    ) -> VaultResult<()> {
        let (dependencies, rest) = steps.split_at_mut(position);
        let (step, later) = rest.split_first_mut().ok_or_else(VaultError::state)?;
        step.plan.issued = true;
        self.checkpoint_step(id, position, step)?;
        #[cfg(test)]
        self.inject("before", position)?;
        self.recheck(step, dependencies)?;
        #[cfg(test)]
        self.inject("race", position)?;
        if let Some(movement) = &step.plan.rename {
            movement.verify_scope(self, &self.batch(id)?)?;
            // Staging and the full inventory check can be slow. Recheck
            // every reserved participant before publishing the move.
            for entry in later {
                self.recheck_file(entry)?;
            }
            self.recheck_file(step)?;
            movement.publish(self, step, &target.dir)?;
        }
        if !step.unchanged() {
            let name = step
                .item
                .path
                .rsplit('/')
                .next()
                .ok_or_else(VaultError::path)?;
            target
                .dir
                .publish(&step.plan.tmp, name, target.original.is_some())?;
        }
        #[cfg(test)]
        self.inject("after", position)?;
        self.complete_step(id, position, step)
    }

    pub(crate) fn execute(&mut self, id: &str, steps: &mut [Step]) -> VaultResult<BatchResult> {
        // Hold all original handles through staging and publication. Every
        // selected body must be written, synced and verified before the first
        // real note is changed. On error stop and report observed outcomes.
        let mut targets = Vec::with_capacity(steps.len());
        let renaming = steps.first().is_some_and(|s| s.plan.rename.is_some());
        let mut failed = BTreeMap::new();
        for (i, step) in steps.iter().enumerate() {
            match self.preflight(step, renaming) {
                Ok(target) => targets.push(target),
                Err(error) => {
                    failed.insert(i, error);
                }
            }
        }
        if !failed.is_empty() {
            drop(targets);
            return self.reconcile(id, failed).map_err(|e| e.batch(id));
        }
        let mut position = 0;
        let outcome: VaultResult<()> = (|| {
            for (i, (step, target)) in steps.iter_mut().zip(&targets).enumerate() {
                position = i;
                #[cfg(test)]
                self.inject("stage", i)?;
                self.stage_step(step, target)?;
                if renaming && !step.unchanged() {
                    // The journal must identify unissued staged copies too.
                    self.checkpoint_step(id, i, step)?;
                }
            }
            for (i, target) in targets.iter().enumerate() {
                position = i;
                self.publish_step(id, i, steps, target)?;
            }
            Ok(())
        })();
        drop(targets);
        match outcome {
            Ok(()) => self.finish_batch(id),
            Err(error) => self.reconcile(id, BTreeMap::from([(position, error)])),
        }
        .map_err(|e| e.batch(id))
    }

    #[cfg(test)]
    pub(crate) fn inject(&self, event: &str, position: usize) -> VaultResult<()> {
        if let Some(fault) = &self.fault {
            fault(event, position)?;
        }
        Ok(())
    }
}
