//! The management ledger records provenance, not liveness. Recompute liveness
//! from the complete root, drafts and recovery text before releasing any file.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use lifedesk_search::{parse_references, IssueKind};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{
    library::image_bytes,
    maintenance::{bitmap, leaf, sibling, spellings, DiskNote, Inventory},
    model::{check_id, fingerprint, hash, new_id},
    paths::{component, folded, markdown, Root},
    platform::{identity, Dir},
    ConfirmRequest, MaintenanceIssue, RecycleBin, RecycleTarget, Store, Vault, VaultError,
    VaultResult,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImageRegistration {
    pub registered: Vec<String>,
    pub skipped: Vec<MaintenanceIssue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagedImage {
    pub path: String,
    pub origin: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupPreview {
    pub id: String,
    pub version: String,
    pub vault_id: String,
    pub candidates: Vec<ManagedImage>,
    pub retained: Vec<MaintenanceIssue>,
    pub blockers: Vec<MaintenanceIssue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    pub id: String,
    pub vault_id: String,
    pub operation_id: String,
    pub items: Vec<CleanupItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupItem {
    pub path: String,
    pub status: String,
    pub error: Option<VaultError>,
    /// The name handed to the system service. The OS may disambiguate it.
    pub recycle_name: Option<String>,
}

struct Image {
    path: String,
    origin: String,
    version: String,
    identity: Option<String>,
    parent: Option<String>,
    pending: bool,
    review: bool,
}

fn in_use() -> VaultError {
    VaultError::new("inUse", "图片仍被笔记、草稿或待核对的内容引用")
}
fn unknown() -> VaultError {
    VaultError::new("uncertainReference", "无法确认图片的引用范围，请先核对")
}
fn interrupted() -> VaultError {
    VaultError::new(
        "interruptedCleanup",
        "上次回收未能确认，请先核对原图和回收站",
    )
}

// The editor can crash between returning the pasted URL and reporting a
// draft. Keep the image protected until a real link has been observed.
pub(crate) fn observe_pastes(
    db: &Connection,
    vault: &str,
    path: &str,
    text: &str,
) -> VaultResult<()> {
    let waiting:bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM images WHERE vault_id=?1 AND pending=1 AND identity IS NOT NULL)",
        [vault], |r|r.get(0))?;
    if waiting {
        for reference in parse_references(path, text).references {
            if let Some(target) = reference.resolved_path.filter(|p| bitmap(p)) {
                db.execute("UPDATE images SET pending=0 WHERE vault_id=?1 AND path=?2 AND pending=1 AND identity IS NOT NULL",
                     [vault,&target])?;
            }
        }
    }
    Ok(())
}

impl Image {
    fn read(db: &Connection, vault: &str, path: &str) -> VaultResult<Self> {
        db.query_row(
            "SELECT origin,version,identity,parent_id,pending,EXISTS(
                SELECT 1 FROM cleanup_items i JOIN cleanups c ON i.cleanup_id=c.id
                WHERE c.vault_id=?1 AND i.path=?2 AND i.status='review')
             FROM images WHERE vault_id=?1 AND path=?2 AND recycled=0",
            [vault, path],
            |r| {
                Ok(Self {
                    path: path.into(),
                    origin: r.get(0)?,
                    version: r.get(1)?,
                    identity: r.get(2)?,
                    parent: r.get(3)?,
                    pending: r.get(4)?,
                    review: r.get(5)?,
                })
            },
        )
        .optional()?
        .ok_or_else(VaultError::missing)
    }

    fn id(&self) -> VaultResult<&str> {
        self.identity.as_deref().ok_or_else(VaultError::conflict)
    }

    fn dir(&self, root: &Root) -> VaultResult<Dir> {
        if !bitmap(&self.path) || !matches!(self.origin.as_str(), "paste" | "import") {
            return Err(VaultError::path());
        }
        let (dir, _) = root.new_parent(&self.path)?;
        if self.parent.as_ref() != Some(&identity(&dir.handle)?) {
            return Err(VaultError::conflict());
        }
        Ok(dir)
    }

    fn eligible(&self, root: &Root, usage: &Usage) -> VaultResult<ManagedImage> {
        if self.review {
            return Err(interrupted());
        }
        let id = self.id()?;
        usage.check(&self.path)?;
        if self.pending {
            return Err(VaultError::new(
                "draftImage",
                "刚粘贴的图片仍在等待编辑器保存引用",
            ));
        }
        let dir = self.dir(root)?;
        let name = leaf(&self.path);
        let file = dir.regular(name, false)?;
        if identity(&file)? != id {
            return Err(VaultError::conflict());
        }
        if dir.handle.metadata()?.permissions().readonly()
            || file.metadata()?.permissions().readonly()
        {
            return Err(VaultError::readonly());
        }
        let bytes = image_bytes(root, &self.path)?;
        if hash(&bytes) != self.version {
            return Err(VaultError::conflict());
        }
        dir.verify(name, id, &self.version)?;
        Ok(ManagedImage {
            path: self.path.clone(),
            origin: self.origin.clone(),
            bytes: bytes.len() as u64,
        })
    }
}

#[derive(Default)]
struct Usage {
    referenced: BTreeSet<String>,
    uncertain: BTreeSet<String>,
    blockers: Vec<MaintenanceIssue>,
    files: BTreeMap<String, Vec<String>>,
}

impl Usage {
    fn collect(store: &Store, root: &Root, scope: &[String]) -> VaultResult<Self> {
        let inventory = Inventory::load(root)?;
        let mut usage = Self {
            blockers: inventory.blockers,
            ..Self::default()
        };
        for path in inventory.files {
            if markdown(&path).is_ok() {
                let read = root
                    .parent(&path)
                    .and_then(|(dir, name)| DiskNote::read(&dir, name));
                match read {
                    Ok(note) => usage.inspect(&path, &note.text, scope),
                    Err(error) => usage.blockers.push(MaintenanceIssue::new(&path, error)),
                }
            } else if bitmap(&path) {
                usage.files.entry(folded(&path)).or_default().push(path);
            }
        }
        store.visit_drafts(&root.info.id, |_, path, text| {
            usage.inspect(path, text, scope)
        })?;
        if let Err(error) =
            store.visit_pending(&root.info.id, |path, text| usage.inspect(path, text, scope))
        {
            usage.blockers.push(MaintenanceIssue::new("", error));
        }
        root.dir()?;
        Ok(usage)
    }

    fn inspect(&mut self, path: &str, text: &str, scope: &[String]) {
        let report = parse_references(path, text);
        // Markdown ignores front matter, but old vaults can use it for
        // cover images. Scope uncertainty to the basenames mentioned there.
        let mut lines = text.trim_start_matches('\u{feff}').lines();
        if let Some(delimiter @ ("---" | "+++")) = lines.next().map(str::trim_end) {
            for line in lines.take_while(|line| {
                line.trim_end() != delimiter && !(delimiter == "---" && line.trim_end() == "...")
            }) {
                self.retain_mentions(&spellings(line), scope);
            }
        }
        for link in report.references {
            if let Some(p) = link.resolved_path {
                self.referenced.insert(folded(&p));
            } else if bitmap(&link.target) {
                self.uncertain.insert(folded(leaf(&link.target)));
            }
        }
        // Unsupported embeddings and malformed addresses cannot establish
        // ownership. Keep all matching basenames, never follow a best guess.
        for issue in report.issues {
            if matches!(issue.kind, IssueKind::Fragment) && !issue.original.contains("[[") {
                continue;
            }
            if issue.kind == IssueKind::External && !issue.original.to_lowercase().contains("file:")
            {
                continue;
            }
            let raw = spellings(&issue.original);
            let scoped = self.retain_mentions(&raw, scope);
            if !scoped
                && issue.kind == IssueKind::Unsupported
                && (raw.contains("![") || raw.contains("<img") || raw.contains("src="))
                && ![".png", ".jpg", ".jpeg", ".gif", ".webp"]
                    .iter()
                    .any(|e| raw.contains(e))
            {
                self.blockers.push(MaintenanceIssue::new(path, unknown()));
            }
        }
    }

    fn retain_mentions(&mut self, raw: &str, scope: &[String]) -> bool {
        let mut scoped = false;
        for candidate in scope {
            let name = folded(leaf(candidate));
            if raw.contains(&name) {
                self.uncertain.insert(name);
                scoped = true;
            }
        }
        scoped
    }

    fn check_references(&self, path: &str) -> VaultResult<()> {
        if !self.blockers.is_empty() {
            return Err(unknown());
        }
        let key = folded(path);
        if self.referenced.contains(&key) {
            return Err(in_use());
        }
        if self.uncertain.contains(&folded(leaf(path))) {
            return Err(unknown());
        }
        Ok(())
    }

    fn check(&self, path: &str) -> VaultResult<()> {
        self.check_references(path)?;
        let key = folded(path);
        if !self
            .files
            .get(&key)
            .is_some_and(|entries| entries.len() == 1 && entries[0] == path)
        {
            return Err(VaultError::conflict());
        }
        Ok(())
    }
}

impl Vault {
    /// Native importer hook. Call once for the newly registered copy, never
    /// for the source. The manifest is not accepted as evidence of a link.
    pub fn register_imported_images(&self, vault_id: &str) -> VaultResult<ImageRegistration> {
        let mut store = self.store()?;
        let root = store.root(vault_id)?;
        let done: bool = store.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM registered_imports WHERE vault_id=?1)",
            [vault_id],
            |r| r.get(0),
        )?;
        if done {
            return Ok(ImageRegistration::default());
        }
        let catalog = store.scan(vault_id)?;
        let inventory = Inventory::load(&root)?;
        let mut report = ImageRegistration {
            registered: Vec::new(),
            skipped: inventory.blockers,
        };
        let mut names = BTreeMap::new();
        for path in &inventory.files {
            if bitmap(path) {
                *names.entry(folded(path)).or_insert(0usize) += 1;
            }
        }
        let tx = store.db.unchecked_transaction()?;
        let mut seen = BTreeSet::new();
        for note in catalog.notes {
            let (parent, name) = root.new_parent(&note.path)?;
            let disk = DiskNote::read(&parent, name)?;
            if disk.version != note.version
                || store.binding(vault_id, &note.id)?.identity != disk.file_id
            {
                return Err(VaultError::conflict());
            }
            for link in parse_references(&note.path, &disk.text).references {
                let Some(path) = link.resolved_path.filter(|p| bitmap(p)) else {
                    continue;
                };
                if !seen.insert(path.clone()) {
                    continue;
                }
                let result: VaultResult<bool> = (|| {
                    if names.get(&folded(&path)) != Some(&1) || !inventory.files.contains(&path) {
                        return Err(VaultError::path());
                    }
                    let (dir, leaf) = root.new_parent(&path)?;
                    let file_id = identity(&dir.regular(leaf, false)?)?;
                    let version = hash(&image_bytes(&root, &path)?);
                    dir.verify(leaf, &file_id, &version)?;
                    parent.verify(name, &disk.file_id, &note.version)?;
                    Ok(tx.execute(
                        "INSERT INTO images(vault_id,path,note_id,version,origin,identity,parent_id,pending)
                         VALUES (?1,?2,?3,?4,'import',?5,?6,0) ON CONFLICT(vault_id,path) DO NOTHING",
                        params![vault_id,path,note.id,version,file_id,identity(&dir.handle)?])? == 1)
                })();
                match result {
                    Ok(true) => report.registered.push(path),
                    Ok(false) => (),
                    Err(e) if matches!(e.code.as_str(), "state" | "noSpace") => return Err(e),
                    Err(error) => report.skipped.push(MaintenanceIssue::new(&path, error)),
                }
            }
        }
        tx.execute(
            "INSERT INTO registered_imports(vault_id) VALUES (?1)",
            [vault_id],
        )?;
        tx.commit()?;
        report.registered.sort();
        Ok(report)
    }

    pub fn preview_image_cleanup(&self, vault_id: &str) -> VaultResult<CleanupPreview> {
        let mut store = self.store()?;
        let root = store.root(vault_id)?;
        let paths = {
            let mut stmt = store.db.prepare(
                "SELECT path FROM images WHERE vault_id=?1 AND recycled=0 ORDER BY path",
            )?;
            let rows = stmt.query_map([vault_id], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<String>>>()?
        };
        let usage = Usage::collect(&store, &root, &paths)?;
        let mut preview = CleanupPreview {
            id: format!("cleanup-{}", new_id()?),
            version: String::new(),
            vault_id: vault_id.into(),
            candidates: Vec::new(),
            retained: Vec::new(),
            blockers: usage.blockers.clone(),
        };
        for path in paths {
            let image = Image::read(&store.db, vault_id, &path)?;
            match image.eligible(&root, &usage) {
                Ok(image) => preview.candidates.push(image),
                Err(error) => preview.retained.push(MaintenanceIssue::new(&path, error)),
            }
        }
        preview.version = fingerprint(&preview)?;
        store.cleanups.insert(preview.id.clone(), preview.clone());
        Ok(preview)
    }

    /// Only the selected paths in this frozen preview can be considered. A
    /// retry observes the original result even if a file has since reappeared.
    pub fn confirm_image_cleanup(
        &self,
        mut request: ConfirmRequest,
        bin: &dyn RecycleBin,
    ) -> VaultResult<CleanupResult> {
        check_id(&request.operation_id)?;
        request.selected.sort();
        let digest = fingerprint(&(&request.preview_id, &request.version, &request.selected))?;
        let mut store = self.store()?;
        let previous:Option<(String,String)>=store.db.query_row(
            "SELECT id,fingerprint FROM cleanups WHERE operation_id=?1 OR preview_id=?2 ORDER BY operation_id=?1 DESC LIMIT 1",
            [&request.operation_id,&request.preview_id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((id, saved)) = previous {
            if digest != saved {
                return Err(VaultError::new(
                    "operationConflict",
                    "该操作号已用于其他清理",
                ));
            }
            return store.cleanup(&id);
        }
        let preview = store
            .cleanups
            .get(&request.preview_id)
            .ok_or_else(VaultError::missing)?;
        if request.selected.is_empty()
            || request.version != preview.version
            || !preview.blockers.is_empty()
            || request.selected.windows(2).any(|pair| pair[0] == pair[1])
            || request
                .selected
                .iter()
                .any(|path| !preview.candidates.iter().any(|c| c.path == *path))
        {
            return Err(VaultError::invalid());
        }
        let root = store.root(&preview.vault_id)?;
        let id = new_id()?;
        let tx = store.db.transaction()?;
        tx.execute("INSERT INTO cleanups(id,vault_id,preview_id,operation_id,fingerprint) VALUES (?1,?2,?3,?4,?5)",
            params![id,root.info.id,request.preview_id,request.operation_id,digest])?;
        for path in &request.selected {
            tx.execute("INSERT INTO cleanup_items(cleanup_id,path,tmp,status,error) VALUES (?1,?2,?3,'retained',?4)",
                params![id,path,staging_name(path)?,serde_json::to_string(&interrupted())?])?;
        }
        tx.commit()?;
        store.cleanups.remove(&request.preview_id);
        for path in &request.selected {
            let result = store.recycle_one(&root, &id, path, bin);
            if let Err(error) = result {
                let state = store.item_state(&id, path)?;
                if state.0 == "review" && store.restore_image(&root, &id, path).is_err() {
                    store.mark_image(&id, path, "review", Some(&error))?;
                } else {
                    store.mark_image(&id, path, "retained", Some(&error))?;
                }
            }
        }
        store.cleanup(&id)
    }

    pub fn cleanup_history(&self, vault_id: &str) -> VaultResult<Vec<CleanupResult>> {
        let store = self.store()?;
        store.root(vault_id)?;
        let mut stmt = store
            .db
            .prepare("SELECT id FROM cleanups WHERE vault_id=?1 ORDER BY rowid DESC")?;
        let rows = stmt.query_map([vault_id], |r| r.get::<_, String>(0))?;
        rows.map(|id| store.cleanup(&id?)).collect()
    }

    /// After a user has inspected the interrupted result, restore the
    /// escrowed image only if its exact original path is still vacant.
    pub fn restore_interrupted_image(&self, cleanup_id: &str, path: &str) -> VaultResult<()> {
        let store = self.store()?;
        let root = store.root(&store.cleanup(cleanup_id)?.vault_id)?;
        store.restore_image(&root, cleanup_id, path)?;
        store.mark_image(cleanup_id, path, "retained", None)
    }
}

fn staging_name(path: &str) -> VaultResult<String> {
    // A visible name in Trash, with the original basename where possible.
    let name = leaf(path);
    let suffix = if name.len() <= 180 {
        name
    } else {
        name.rsplit_once('.').ok_or_else(VaultError::path)?.1
    };
    Ok(format!("lifedesk-{}-{}", new_id()?, suffix))
}

impl Store {
    fn cleanup(&self, id: &str) -> VaultResult<CleanupResult> {
        let mut result = self
            .db
            .query_row(
                "SELECT vault_id,operation_id FROM cleanups WHERE id=?1",
                [id],
                |r| {
                    Ok(CleanupResult {
                        id: id.into(),
                        vault_id: r.get(0)?,
                        operation_id: r.get(1)?,
                        items: Vec::new(),
                    })
                },
            )
            .optional()?
            .ok_or_else(VaultError::missing)?;
        let mut query = self.db.prepare(
            "SELECT path,status,error,CASE WHEN status <> 'retained' THEN tmp END
             FROM cleanup_items WHERE cleanup_id=?1 ORDER BY path",
        )?;
        let mut rows = query.query([id])?;
        while let Some(row) = rows.next()? {
            let error: Option<String> = row.get(2)?;
            result.items.push(CleanupItem {
                path: row.get(0)?,
                status: row.get(1)?,
                recycle_name: row.get(3)?,
                error: error.map(|s| serde_json::from_str(&s)).transpose()?,
            });
        }
        Ok(result)
    }

    fn mark_image(
        &self,
        id: &str,
        path: &str,
        status: &str,
        error: Option<&VaultError>,
    ) -> VaultResult<()> {
        let count = self.db.execute(
            "UPDATE cleanup_items SET status=?3,error=?4 WHERE cleanup_id=?1 AND path=?2",
            params![
                id,
                path,
                status,
                error.map(serde_json::to_string).transpose()?
            ],
        )?;
        if count != 1 {
            return Err(VaultError::state());
        }
        Ok(())
    }

    fn item_state(&self, id: &str, path: &str) -> VaultResult<(String, String)> {
        let (status, tmp): (String, String) = self
            .db
            .query_row(
                "SELECT status,tmp FROM cleanup_items WHERE cleanup_id=?1 AND path=?2",
                [id, path],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(VaultError::missing)?;
        component(&tmp)?;
        if !tmp
            .strip_prefix("lifedesk-")
            .and_then(|s| s.split_once('-'))
            .is_some_and(|(token, _)| {
                token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit())
            })
        {
            return Err(VaultError::state());
        }
        Ok((status, tmp))
    }

    fn recycle_one(
        &self,
        root: &Root,
        id: &str,
        path: &str,
        bin: &dyn RecycleBin,
    ) -> VaultResult<()> {
        let image = Image::read(&self.db, &root.info.id, path)?;
        let scope = std::slice::from_ref(&image.path);
        image.eligible(root, &Usage::collect(self, root, scope)?)?;
        let dir = image.dir(root)?;
        let name = leaf(path);
        let file = dir.regular(name, true)?;
        file.try_lock().map_err(|_| VaultError::busy())?;
        #[cfg(windows)]
        file.unlock()?;
        let (_, tmp) = self.item_state(id, path)?;
        dir.vacant(&tmp)?;
        // From here until the success/restore commit, a process death leaves
        // a visible review item. Startup never invokes the recycle service.
        self.mark_image(id, path, "review", Some(&interrupted()))?;
        #[cfg(test)]
        self.inject("claim", 0)?;
        dir.verify(name, image.id()?, &image.version)?;
        image.dir(root)?;
        dir.publish(name, &tmp, false)?;
        #[cfg(test)]
        self.inject("claimed", 0)?;
        let usage = Usage::collect(self, root, scope)?;
        usage.check_references(path)?;
        if dir.kind(name)?.is_some() || usage.files.contains_key(&folded(path)) {
            return Err(VaultError::conflict());
        }
        let parent = image.dir(root)?;
        let staged = Path::new(&root.info.root).join(sibling(path, &tmp));
        let target = RecycleTarget {
            path: &staged,
            parent: &parent,
            identity: image.id()?,
            version: &image.version,
        };
        target.verify()?;
        bin.recycle(&target)?;
        if parent.kind(&tmp)?.is_some() || image.dir(root)?.kind(name)?.is_some() {
            return Err(VaultError::conflict());
        }
        if Usage::collect(self, root, scope)?
            .check_references(path)
            .is_err()
        {
            return Err(VaultError::new(
                "lateReference",
                "回收期间引用状态发生变化，请核对系统回收站并恢复原图",
            ));
        }
        let tx = self.db.unchecked_transaction()?;
        self.mark_image(id, path, "recycled", None)?;
        tx.execute(
            "UPDATE images SET recycled=1 WHERE vault_id=?1 AND path=?2",
            [&root.info.id, path],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn restore_image(&self, root: &Root, id: &str, path: &str) -> VaultResult<()> {
        let (status, tmp) = self.item_state(id, path)?;
        if status != "review" {
            return Err(VaultError::invalid());
        }
        let image = Image::read(&self.db, &root.info.id, path)?;
        let dir = image.dir(root)?;
        let name = leaf(path);
        if dir.kind(&tmp)?.is_some() {
            dir.verify(&tmp, image.id()?, &image.version)?;
            dir.vacant(name)?;
            dir.publish(&tmp, name, false)?;
        }
        image.dir(root)?.verify(name, image.id()?, &image.version)
    }
}
