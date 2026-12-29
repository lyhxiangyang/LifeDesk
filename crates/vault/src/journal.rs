//! File publication and SQLite commits are deliberately separate checkpoints.
//! A crash after publication is resolved by observation, never by re-execution.

use std::collections::BTreeMap;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{
    model::{hash, new_id},
    paths::{markdown, read_bytes, read_text},
    platform::{identity, Dir},
    BatchResult, ItemResult, PreviewItem, Store, Vault, VaultError, VaultResult,
};

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Plan {
    pub preview: PreviewItem,
    pub original_id: Option<String>,
    pub parent_id: String,
    pub tab_id: Option<String>,
    pub tmp: String,
    pub staged_id: Option<String>,
    pub issued: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rename: Option<crate::rename::Move>,
}

pub(crate) struct Step {
    pub item: ItemResult,
    pub plan: Plan,
}

impl Step {
    pub fn source<'a>(&'a self, dir: &Dir, name: &'a str) -> VaultResult<&'a str> {
        match &self.plan.rename {
            Some(movement) => movement.source(dir, &self.item.path),
            None => Ok(name),
        }
    }
    pub fn new(plan: Plan) -> VaultResult<Self> {
        let c = &plan.preview.change;
        let item = ItemResult {
            id: c.id.clone(),
            vault_id: c.vault_id.clone(),
            note_id: match &c.note_id {
                Some(id) => id.clone(),
                None => new_id()?,
            },
            path: c.path.clone(),
            before_version: c.base_version.clone(),
            target_version: hash(c.content.as_bytes()),
            status: "pending".into(),
            error: None,
            source_version: c.source_version.clone(),
        };
        Ok(Self { item, plan })
    }

    pub fn unchanged(&self) -> bool {
        self.item.before_version.as_ref() == Some(&self.item.target_version)
    }

    pub fn parent<'a>(&'a self, store: &Store) -> VaultResult<(Dir, &'a str)> {
        markdown(&self.item.path)?;
        // Only ephemeral, generated file names can be used for recovery.
        let suffix = self
            .plan
            .tmp
            .strip_prefix(".lifedesk-")
            .and_then(|s| s.strip_suffix(".tmp"))
            .ok_or_else(VaultError::state)?;
        if suffix.len() != 32 || !suffix.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(VaultError::state());
        }
        let (dir, name) = store.root(&self.item.vault_id)?.parent(&self.item.path)?;
        if identity(&dir.handle)? != self.plan.parent_id {
            return Err(VaultError::path());
        }
        Ok((dir, name))
    }
}

enum Observed {
    Completed(String),
    Pending,
}

fn observe(store: &Store, step: &Step) -> VaultResult<Observed> {
    let (dir, name) = step.parent(store)?;
    let item = &step.item;
    let plan = &step.plan;
    if let Some(movement) = &plan.rename {
        use crate::rename::Location;
        match movement.locate(&dir, &item.path)? {
            Location::Original => {
                let old = crate::maintenance::leaf(&movement.old_path);
                dir.verify(
                    old,
                    plan.original_id.as_deref().ok_or_else(VaultError::state)?,
                    item.before_version
                        .as_deref()
                        .ok_or_else(VaultError::state)?,
                )?;
                return Ok(Observed::Pending);
            }
            Location::Temporary => {
                return Err(VaultError::new(
                    "interruptedMove",
                    "笔记仍在改名临时位置，请核对后恢复",
                ))
            }
            Location::Destination => {}
        }
    }
    if dir.kind(name)?.is_none() && item.before_version.is_none() {
        return Ok(Observed::Pending);
    }
    let mut file = dir.regular(name, false)?;
    let id = identity(&file)?;
    let version = hash(&read_bytes(&mut file)?);
    if let Some(movement) = &plan.rename {
        // The name may have been published just before a crash, while a
        // staged self-reference update has not. Preserve the note binding
        // even when the content step still needs a new confirmation.
        if plan.issued
            && (plan.original_id.as_ref() == Some(&id) || plan.staged_id.as_ref() == Some(&id))
        {
            store.db.execute(
                "UPDATE notes SET path=?1 WHERE id=?2 AND vault_id=?3 AND path=?4 AND identity=?5 AND active=1",
                params![item.path, item.note_id, item.vault_id, movement.old_path, plan.original_id],
            )?;
        }
    }
    if plan.issued && version == item.target_version && plan.staged_id.as_ref() == Some(&id) {
        if let (Some(original), Some(before)) = (&plan.original_id, &item.before_version) {
            if !step.unchanged() {
                // A competing writer may have changed the old inode between
                // recheck and exchange. Keep that copy intact on any discrepancy.
                let backup = Dir::backup_name(&plan.tmp);
                if item.status != "completed" || dir.kind(&backup)?.is_some() {
                    dir.verify(&backup, original, before)?;
                }
            }
        }
        return Ok(Observed::Completed(id));
    }
    if item.before_version.as_ref() == Some(&version) && plan.original_id.as_ref() == Some(&id) {
        return Ok(Observed::Pending);
    }
    Err(VaultError::conflict())
}

impl Vault {
    pub fn batch(&self, batch_id: &str) -> VaultResult<BatchResult> {
        self.store()?.batch(batch_id)
    }

    pub fn batches(&self) -> VaultResult<Vec<BatchResult>> {
        let store = self.store()?;
        let mut stmt = store
            .db
            .prepare("SELECT id FROM batches ORDER BY rowid DESC")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.map(|id| store.batch(&id?)).collect()
    }

    /// Unresolved changes retain their proposed text in the journal. An
    /// incomplete rename also retains the original text of its completed
    /// entries until its remaining links have been reviewed.
    pub fn recovery_items(&self, batch_id: &str) -> VaultResult<Vec<PreviewItem>> {
        let store = self.store()?;
        store.batch(batch_id)?;
        Ok(store
            .unfinished(batch_id)?
            .into_iter()
            .map(|(_, step)| step.plan.preview)
            .collect())
    }

    /// Reads the displaced original when a competing save was detected during
    /// replacement. No filesystem path is accepted from the caller.
    pub fn recovery_copy(&self, batch_id: &str, item_id: &str) -> VaultResult<Option<String>> {
        let store = self.store()?;
        let (_, step) = store
            .unfinished(batch_id)?
            .into_iter()
            .find(|(_, s)| s.item.id == item_id)
            .ok_or_else(VaultError::missing)?;
        if !step.plan.issued || step.unchanged() || step.plan.original_id.is_none() {
            return Ok(None);
        }
        let (dir, _) = step.parent(&store)?;
        let backup = Dir::backup_name(&step.plan.tmp);
        if dir.kind(&backup)?.is_none() {
            return Ok(None);
        }
        let mut file = dir.regular(&backup, false)?;
        if step.plan.staged_id.as_ref() == Some(&identity(&file)?) {
            return Ok(None);
        }
        Ok(Some(read_text(&mut file)?))
    }
}

impl Store {
    pub fn batch(&self, id: &str) -> VaultResult<BatchResult> {
        let mut batch = self
            .db
            .query_row(
                "SELECT preview_id,version,operation_id,status FROM batches WHERE id=?1",
                [id],
                |r| {
                    Ok(BatchResult {
                        id: id.into(),
                        preview_id: r.get(0)?,
                        version: r.get(1)?,
                        operation_id: r.get(2)?,
                        status: r.get(3)?,
                        items: Vec::new(),
                    })
                },
            )
            .optional()?
            .ok_or_else(VaultError::missing)?;
        let mut stmt = self
            .db
            .prepare("SELECT result FROM items WHERE batch_id=?1 ORDER BY position")?;
        let mut rows = stmt.query([id])?;
        while let Some(row) = rows.next()? {
            batch
                .items
                .push(serde_json::from_str(&row.get::<_, String>(0)?)?);
        }
        if batch.items.is_empty() {
            return Err(VaultError::state());
        }
        Ok(batch)
    }

    pub(crate) fn unfinished(&self, id: &str) -> VaultResult<Vec<(usize, Step)>> {
        let mut stmt = self.db.prepare(
            "SELECT position,result,recovery FROM items
            WHERE batch_id=?1 AND recovery IS NOT NULL ORDER BY position",
        )?;
        let mut rows = stmt.query([id])?;
        let mut items = Vec::new();
        while let Some(row) = rows.next()? {
            let step = Step {
                item: serde_json::from_str(&row.get::<_, String>(1)?)?,
                plan: serde_json::from_str(&row.get::<_, String>(2)?)?,
            };
            items.push((row.get(0)?, step));
        }
        Ok(items)
    }

    pub fn previous(
        &self,
        operation: &str,
        preview: Option<&str>,
        digest: &str,
    ) -> VaultResult<Option<BatchResult>> {
        let mut stmt = self.db.prepare(
            "SELECT id,fingerprint FROM batches
             WHERE id=(SELECT batch_id FROM operations WHERE operation_id=?1) OR preview_id=?2",
        )?;
        let mut rows = stmt.query(params![operation, preview])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let id: String = row.get(0)?;
        if row.get::<_, String>(1)? != digest || rows.next()?.is_some() {
            return Err(
                VaultError::new("operationConflict", "操作编号或预览已用于其他变更").batch(&id),
            );
        }
        self.bind_operation(operation, &id)?;
        Ok(Some(self.batch(&id)?))
    }

    fn bind_operation(&self, operation: &str, batch: &str) -> VaultResult<()> {
        // Repeated clicks can use a fresh operation ID for an already consumed
        // preview. That ID must not later authorize a different write.
        self.db.execute(
            "INSERT INTO operations(operation_id,batch_id) VALUES (?1,?2)
             ON CONFLICT(operation_id) DO NOTHING",
            [operation, batch],
        )?;
        Ok(())
    }

    pub fn begin_batch(
        &mut self,
        preview: &str,
        version: &str,
        operation: &str,
        digest: &str,
        steps: &[Step],
    ) -> VaultResult<String> {
        let id = new_id()?;
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO batches(id,preview_id,version,operation_id,fingerprint,status)
                    VALUES (?1,?2,?3,?4,?5,'running')",
            params![id, preview, version, operation, digest],
        )?;
        self.bind_operation(operation, &id)?;
        for (position, step) in steps.iter().enumerate() {
            tx.execute(
                "INSERT INTO items(batch_id,position,result,recovery) VALUES (?1,?2,?3,?4)",
                params![
                    id,
                    position,
                    serde_json::to_string(&step.item)?,
                    serde_json::to_string(&step.plan)?
                ],
            )?;
        }
        tx.commit()?;
        Ok(id)
    }

    pub fn checkpoint_step(&self, id: &str, position: usize, step: &Step) -> VaultResult<()> {
        let updated = self.db.execute(
            "UPDATE items SET recovery=?1 WHERE batch_id=?2 AND position=?3 AND recovery IS NOT NULL",
            params![serde_json::to_string(&step.plan)?,id,position])?;
        if updated != 1 {
            return Err(VaultError::state());
        }
        Ok(())
    }

    fn record_success(
        &mut self,
        id: &str,
        position: usize,
        step: &Step,
        file_id: &str,
    ) -> VaultResult<()> {
        let mut item = step.item.clone();
        item.status = "completed".into();
        item.error = None;
        let tx = self.db.transaction()?;
        tx.execute("INSERT INTO notes(id,vault_id,path,version,identity) VALUES (?1,?2,?3,?4,?5)
                    ON CONFLICT(id) DO UPDATE SET path=excluded.path,version=excluded.version,identity=excluded.identity",
            params![item.note_id,item.vault_id,item.path,item.target_version,file_id])?;
        crate::cleanup::observe_pastes(
            &tx,
            &item.vault_id,
            &item.path,
            &step.plan.preview.change.content,
        )?;
        if let Some(source) = &item.source_version {
            tx.execute(
                "INSERT INTO applied(note_id,source_version,batch_id) VALUES (?1,?2,?3)",
                params![item.note_id, source, id],
            )?;
        }
        tx.execute(
            "UPDATE items SET result=?1 WHERE batch_id=?2 AND position=?3",
            params![serde_json::to_string(&item)?, id, position],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn complete_step(&mut self, id: &str, position: usize, step: &Step) -> VaultResult<()> {
        let Observed::Completed(file_id) = observe(self, step)? else {
            return Err(VaultError::conflict());
        };
        self.record_success(id, position, step, &file_id)
    }

    // A previous item may have changed while later items were being written.
    // Recheck against disk before releasing the draft and full recovery text.
    fn verify_published(&self, step: &Step) -> VaultResult<()> {
        if !matches!(observe(self, step)?, Observed::Completed(_)) {
            return Err(VaultError::conflict());
        }
        if !step.unchanged() {
            if let (Some(before), Some(original)) =
                (&step.item.before_version, &step.plan.original_id)
            {
                let (dir, _) = step.parent(self)?;
                let backup = Dir::backup_name(&step.plan.tmp);
                if dir.kind(&backup)?.is_some() {
                    dir.verify(&backup, original, before)?;
                    dir.remove(&backup)?;
                }
            }
        }
        Ok(())
    }

    pub fn reconcile(
        &mut self,
        id: &str,
        mut failed: BTreeMap<usize, VaultError>,
    ) -> VaultResult<BatchResult> {
        for (position, mut step) in self.unfinished(id)? {
            if step.item.status == "completed" {
                continue;
            }
            let issue = failed.remove(&position);
            match observe(self, &step) {
                Ok(Observed::Completed(_)) => {
                    self.complete_step(id, position, &step)?;
                    continue;
                }
                Ok(Observed::Pending) => step.item.status = "pending".into(),
                Err(error) => {
                    step.item.status = "review".into();
                    step.item.error = Some(error);
                }
            }
            if issue.is_some() {
                step.item.error = issue;
            }
            let tx = self.db.transaction()?;
            if let Some(tab) = &step.plan.tab_id {
                tx.execute(
                    "UPDATE drafts SET paused=1 WHERE note_id=?1 AND tab_id=?2",
                    params![step.item.note_id, tab],
                )?;
            }
            tx.execute(
                "UPDATE items SET result=?1 WHERE batch_id=?2 AND position=?3",
                params![serde_json::to_string(&step.item)?, id, position],
            )?;
            tx.commit()?;
        }
        self.finish_batch(id)
    }

    pub fn finish_batch(&self, id: &str) -> VaultResult<BatchResult> {
        let tx = self.db.unchecked_transaction()?;
        let steps = self.unfinished(id)?;
        let movement = steps.first().and_then(|(_, step)| step.plan.rename.clone());
        for (position, mut step) in steps {
            if step.item.status != "completed" {
                continue;
            }
            match self.verify_published(&step) {
                Ok(()) => {
                    if let Some(tab) = &step.plan.tab_id {
                        tx.execute("DELETE FROM drafts WHERE note_id=?1 AND tab_id=?2 AND base_version=?3 AND content=?4",
                            params![step.item.note_id,tab,step.item.before_version,step.plan.preview.change.content])?;
                    }
                    if movement.is_none() {
                        tx.execute(
                            "UPDATE items SET recovery=NULL WHERE batch_id=?1 AND position=?2",
                            params![id, position],
                        )?;
                    }
                }
                Err(error) => {
                    step.item.status = "review".into();
                    step.item.error = Some(error);
                    if let Some(tab) = &step.plan.tab_id {
                        tx.execute(
                            "UPDATE drafts SET paused=1 WHERE note_id=?1 AND tab_id=?2",
                            params![step.item.note_id, tab],
                        )?;
                    }
                    tx.execute(
                        "UPDATE items SET result=?1 WHERE batch_id=?2 AND position=?3",
                        params![serde_json::to_string(&step.item)?, id, position],
                    )?;
                }
            }
        }
        let mut batch = self.batch(id)?;
        if let Some(movement) = &movement {
            if batch.items.iter().all(|i| i.status == "completed") {
                if let Err(error) = movement.verify_scope(self, &batch) {
                    let item = &mut batch.items[0];
                    item.status = "review".into();
                    item.error = Some(error);
                    tx.execute(
                        "UPDATE items SET result=?1 WHERE batch_id=?2 AND position=0",
                        params![serde_json::to_string(item)?, id],
                    )?;
                }
            }
        }
        let finished = batch
            .items
            .iter()
            .filter(|i| i.status == "completed")
            .count();
        batch.status = if finished == batch.items.len() {
            "completed"
        } else if finished != 0 {
            "partial"
        } else if batch.items.iter().any(|i| i.status == "review") {
            "review"
        } else {
            "blocked"
        }
        .into();
        // A partial rename needs its original namespace and before-images,
        // including the already published steps, for a reviewed replan.
        if batch.status == "completed" {
            if let Some(movement) = movement {
                tx.execute("UPDATE items SET recovery=NULL WHERE batch_id=?1", [id])?;
                self.release_rename(movement.previous)?;
            }
        }
        tx.execute(
            "UPDATE batches SET status=?1 WHERE id=?2",
            params![batch.status, id],
        )?;
        tx.commit()?;
        Ok(batch)
    }

    fn release_rename(&self, mut previous: Option<String>) -> VaultResult<()> {
        let mut seen = std::collections::HashSet::new();
        while let Some(id) = previous.take() {
            if !seen.insert(id.clone()) {
                return Err(VaultError::state());
            }
            for (position, step) in self.unfinished(&id)? {
                if let Some(movement) = &step.plan.rename {
                    previous = movement.previous.clone();
                }
                if (step.item.status != "review" || position == 0)
                    && self.release_staged_copy(&step).is_ok()
                {
                    self.db.execute(
                        "UPDATE items SET recovery=NULL WHERE batch_id=?1 AND position=?2",
                        params![id, position],
                    )?;
                }
            }
        }
        Ok(())
    }

    // A disputed backup or an inaccessible old parent keeps the recovery
    // record. Neither should prevent a new, verified batch from committing.
    fn release_staged_copy(&self, step: &Step) -> VaultResult<()> {
        if step.unchanged() {
            return Ok(());
        }
        let Some(staged) = &step.plan.staged_id else {
            return Ok(());
        };
        let (dir, _) = step.parent(self)?;
        if dir.kind(&step.plan.tmp)?.is_some() {
            dir.verify(&step.plan.tmp, staged, &step.item.target_version)?;
            dir.remove(&step.plan.tmp)?;
        }
        if dir.kind(&Dir::backup_name(&step.plan.tmp))?.is_some() {
            return Err(VaultError::conflict());
        }
        Ok(())
    }

    pub fn reconcile_interrupted(&mut self) -> VaultResult<()> {
        let ids = {
            let mut stmt = self
                .db
                .prepare("SELECT id FROM batches WHERE status='running' ORDER BY rowid")?;
            let ids = stmt.query_map([], |r| r.get::<_, String>(0))?;
            ids.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for id in ids {
            self.reconcile(&id, BTreeMap::new())?;
        }
        Ok(())
    }
}
