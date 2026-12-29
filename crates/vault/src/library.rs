use std::{collections::HashSet, fs::File, path::Path};

use rusqlite::{params, Connection, OptionalExtension};

use crate::{
    model::{check_id, hash, new_id},
    paths::{
        check_size, component, folded, markdown, read_bytes, read_text, selected_directory, Kind,
        Root, MAX_DEPTH,
    },
    platform::{identity, Dir},
    Catalog, Draft, ImageRef, NoteInfo, NoteSnapshot, Store, Vault, VaultError, VaultInfo,
    VaultResult,
};

pub(crate) struct Binding {
    pub path: String,
    pub identity: String,
    pub version: String,
}

fn decode_root(row: &rusqlite::Row<'_>) -> rusqlite::Result<Root> {
    Ok(Root {
        info: VaultInfo {
            id: row.get(0)?,
            name: row.get(1)?,
            root: row.get(2)?,
        },
        identity: row.get(3)?,
    })
}

impl Store {
    pub fn roots(&self) -> VaultResult<Vec<Root>> {
        let mut query = self
            .db
            .prepare("SELECT id,name,root,identity FROM roots ORDER BY rowid")?;
        let rows = query.query_map([], decode_root)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn root(&self, id: &str) -> VaultResult<Root> {
        self.db
            .query_row(
                "SELECT id,name,root,identity FROM roots WHERE id=?1",
                [id],
                decode_root,
            )
            .optional()?
            .ok_or_else(VaultError::missing)
    }

    pub fn binding(&self, vault: &str, id: &str) -> VaultResult<Binding> {
        self.db
            .query_row(
                "SELECT path,identity,version FROM notes WHERE vault_id=?1 AND id=?2 AND active=1",
                [vault, id],
                |r| {
                    Ok(Binding {
                        path: r.get(0)?,
                        identity: r.get(1)?,
                        version: r.get(2)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(VaultError::missing)
    }

    pub fn snapshot(&self, vault_id: &str, note_id: &str) -> VaultResult<NoteSnapshot> {
        let binding = self.binding(vault_id, note_id)?;
        let path = binding.path;
        markdown(&path)?;
        let (dir, name) = self.root(vault_id)?.parent(&path)?;
        let mut file = dir.regular(name, false)?;
        let id = identity(&file)?;
        let snapshot = read_snapshot(vault_id, note_id, &path, &dir, &mut file)?;
        if snapshot.info.version != binding.version || id != binding.identity {
            self.check_interrupted(vault_id, &path)?;
            self.db.execute(
                "UPDATE notes SET version=?1,identity=?2 WHERE id=?3",
                params![snapshot.info.version, id, note_id],
            )?;
        }
        Ok(snapshot)
    }

    pub fn put_draft(&self, d: &Draft) -> VaultResult<()> {
        check_id(&d.tab_id)?;
        check_id(&d.base_version)?;
        // An already open tab can still have a draft after refresh observes
        // that its file was removed or moved outside the application.
        let known: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM notes WHERE vault_id=?1 AND id=?2)",
            [&d.vault_id, &d.note_id],
            |r| r.get(0),
        )?;
        if !known {
            return Err(VaultError::missing());
        }
        let count = self.db.execute(
            "INSERT INTO drafts(note_id,tab_id,base_version,content,paused) VALUES (?1,?2,?3,?4,?5)
             ON CONFLICT(note_id,tab_id) DO UPDATE SET content=excluded.content,
                 paused=drafts.paused OR excluded.paused
             WHERE drafts.base_version=excluded.base_version",
            params![d.note_id, d.tab_id, d.base_version, d.content, d.paused],
        )?;
        if count == 0 {
            return Err(VaultError::draft());
        }
        if let Ok(note) = self.binding(&d.vault_id, &d.note_id) {
            crate::cleanup::observe_pastes(&self.db, &d.vault_id, &note.path, &d.content)?;
        }
        Ok(())
    }

    pub fn check_drafts(&self, note: &str, tab: Option<&str>) -> VaultResult<()> {
        let conflict: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM drafts WHERE note_id=?1 AND (tab_id IS NOT ?2 OR paused=1))",
            params![note, tab], |r| r.get(0),
        )?;
        if conflict {
            return Err(VaultError::draft());
        }
        Ok(())
    }
}

fn read_snapshot(
    vault: &str,
    id: &str,
    path: &str,
    parent: &Dir,
    file: &mut File,
) -> VaultResult<NoteSnapshot> {
    let content = read_text(file)?;
    Ok(NoteSnapshot {
        info: NoteInfo {
            vault_id: vault.into(),
            id: id.into(),
            path: path.into(),
            version: hash(content.as_bytes()),
            read_only: file.metadata()?.permissions().readonly()
                || parent.handle.metadata()?.permissions().readonly(),
        },
        content,
    })
}

fn catalog_note(
    db: &Connection,
    vault: &str,
    path: &str,
    dir: &Dir,
    name: &str,
) -> VaultResult<NoteInfo> {
    let mut file = dir.regular(name, false)?;
    let old: Option<String> = db
        .query_row(
            "SELECT id FROM notes WHERE vault_id=?1 AND path=?2 AND active=1",
            [vault, path],
            |r| r.get(0),
        )
        .optional()?;
    let id = match old {
        Some(id) => id,
        None => new_id()?,
    };
    let info = read_snapshot(vault, &id, path, dir, &mut file)?.info;
    db.execute(
        "INSERT INTO notes(id,vault_id,path,version,identity) VALUES (?1,?2,?3,?4,?5)
         ON CONFLICT(id) DO UPDATE SET version=excluded.version, identity=excluded.identity
         WHERE notes.version<>excluded.version OR notes.identity<>excluded.identity",
        params![id, vault, path, info.version, identity(&file)?],
    )?;
    Ok(info)
}

fn catalog_dir(
    db: &Connection,
    vault: &str,
    dir: &Dir,
    prefix: &str,
    out: &mut Catalog,
    reserved: &HashSet<String>,
) -> VaultResult<()> {
    if prefix.matches('/').count() >= MAX_DEPTH {
        return Err(VaultError::path());
    }
    let mut entries = dir.entries()?;
    entries.sort();
    for entry in entries {
        let path = format!("{prefix}{}", entry.to_string_lossy());
        if reserved.contains(&path) {
            continue;
        }
        let Some(name) = entry.to_str().filter(|s| component(s).is_ok()) else {
            out.skipped.push(path);
            continue;
        };
        match dir.kind(name) {
            Ok(Some(Kind::Dir)) => {
                let child = dir.child(name);
                match child
                    .and_then(|c| catalog_dir(db, vault, &c, &format!("{path}/"), out, reserved))
                {
                    Ok(()) => out.directories.push(path),
                    Err(e) if e.code == "state" || e.code == "noSpace" => return Err(e),
                    Err(_) => out.skipped.push(path),
                }
            }
            Ok(Some(Kind::File)) => {
                if markdown(&path).is_ok() {
                    match catalog_note(db, vault, &path, dir, name) {
                        Ok(note) => out.notes.push(note),
                        Err(e) if e.code == "state" || e.code == "noSpace" => return Err(e),
                        Err(_) => out.skipped.push(path),
                    }
                }
            }
            _ => out.skipped.push(path),
        }
    }
    Ok(())
}

impl Vault {
    /// Register an existing directory selected by the trusted native picker.
    pub fn register_root(&self, root: impl AsRef<Path>) -> VaultResult<VaultInfo> {
        let root = selected_directory(root.as_ref())?;
        let store = self.store()?;
        if root.starts_with(&store.data_dir) || store.data_dir.starts_with(&root) {
            return Err(VaultError::path());
        }
        let id = identity(&Dir::root(&root)?.handle)?;
        for registered in store.roots()? {
            let path = Path::new(&registered.info.root);
            if path == root && registered.identity == id {
                return Ok(registered.info);
            }
            if root.starts_with(path) || path.starts_with(&root) || registered.identity == id {
                return Err(VaultError::path());
            }
        }
        let info = VaultInfo {
            name: root
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(VaultError::path)?
                .to_owned(),
            root: root.to_str().ok_or_else(VaultError::path)?.to_owned(),
            id: new_id()?,
        };
        store.db.execute(
            "INSERT INTO roots(id,name,root,identity) VALUES (?1,?2,?3,?4)",
            params![info.id, info.name, info.root, id],
        )?;
        Ok(info)
    }

    /// Includes temporarily unavailable roots. Reading still checks root identity.
    pub fn list_vaults(&self) -> VaultResult<Vec<VaultInfo>> {
        Ok(self.store()?.roots()?.into_iter().map(|r| r.info).collect())
    }

    pub fn scan(&self, vault_id: &str) -> VaultResult<Catalog> {
        self.store()?.scan(vault_id)
    }
}

impl Store {
    pub(crate) fn scan(&mut self, vault_id: &str) -> VaultResult<Catalog> {
        let root = self.root(vault_id)?;
        let dir = root.dir()?;
        let mut catalog = Catalog::default();
        let reserved = self.interrupted_paths(vault_id)?;
        catalog.skipped.extend(reserved.iter().cloned());
        let tx = self.db.transaction()?;
        catalog_dir(&tx, vault_id, &dir, "", &mut catalog, &reserved)?;
        catalog.directories.sort();
        // Only retire confirmed absences. An inaccessible branch is not a deletion.
        let seen: HashSet<&str> = catalog.notes.iter().map(|n| n.id.as_str()).collect();
        {
            let mut query =
                tx.prepare("SELECT id,path FROM notes WHERE vault_id=?1 AND active=1")?;
            let mut rows = query.query([vault_id])?;
            let mut missing = Vec::new();
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                if seen.contains(id.as_str()) {
                    continue;
                }
                let path: String = row.get(1)?;
                if catalog
                    .skipped
                    .iter()
                    .any(|p| p == &path || path.starts_with(&format!("{p}/")))
                {
                    continue;
                }
                let absent = match root.parent(&path).and_then(|(d, n)| d.kind(n)) {
                    Ok(None) => true,
                    Err(err) => err.code == "notFound",
                    // A case-only rename can leave the old spelling readable
                    // on a case-insensitive volume. Do not keep two live IDs.
                    Ok(Some(Kind::File)) => {
                        let key = folded(&path);
                        catalog.notes.iter().any(|note| folded(&note.path) == key)
                    }
                    _ => false,
                };
                if absent {
                    missing.push(id);
                }
            }
            drop(rows);
            for id in missing {
                tx.execute("UPDATE notes SET active=0 WHERE id=?1", [id])?;
            }
        }
        root.dir()?;
        tx.commit()?;
        Ok(catalog)
    }
}

impl Vault {
    pub fn create_directory(&self, vault_id: &str, path: &str) -> VaultResult<()> {
        let store = self.store()?;
        let (dir, name) = store.root(vault_id)?.new_parent(path)?;
        dir.vacant(name)?;
        dir.mkdir(name)
    }

    pub fn read_note(&self, vault_id: &str, note_id: &str) -> VaultResult<NoteSnapshot> {
        self.store()?.snapshot(vault_id, note_id)
    }

    pub fn put_draft(&self, draft: Draft) -> VaultResult<()> {
        self.store()?.put_draft(&draft)
    }

    pub fn list_drafts(&self, vault_id: &str) -> VaultResult<Vec<Draft>> {
        let store = self.store()?;
        store.root(vault_id)?;
        let mut query = store.db.prepare(
            "SELECT d.note_id,d.tab_id,d.base_version,d.content,d.paused
             FROM drafts d JOIN notes n ON n.id=d.note_id WHERE n.vault_id=?1 ORDER BY d.rowid",
        )?;
        let items = query.query_map([vault_id], |r| {
            Ok(Draft {
                vault_id: vault_id.into(),
                note_id: r.get(0)?,
                tab_id: r.get(1)?,
                base_version: r.get(2)?,
                content: r.get(3)?,
                paused: r.get(4)?,
            })
        })?;
        Ok(items.collect::<rusqlite::Result<_>>()?)
    }

    pub fn discard_draft(&self, vault_id: &str, note_id: &str, tab_id: &str) -> VaultResult<()> {
        self.store()?.db.execute(
            "DELETE FROM drafts WHERE note_id=?1 AND tab_id=?2
                AND EXISTS(SELECT 1 FROM notes WHERE id=?1 AND vault_id=?3)",
            [note_id, tab_id, vault_id],
        )?;
        Ok(())
    }
}
fn image_extension(bytes: &[u8]) -> VaultResult<&'static str> {
    if bytes.len() >= 45
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        && bytes.ends_with(b"IEND\xaeB\x60\x82")
    {
        return Ok("png");
    }
    if bytes.len() >= 16 && bytes.starts_with(b"\xff\xd8\xff") && bytes.ends_with(b"\xff\xd9") {
        return Ok("jpg");
    }
    if bytes.len() >= 14
        && (bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a"))
        && bytes.ends_with(b";")
    {
        return Ok("gif");
    }
    if bytes.len() >= 20 && bytes.starts_with(b"RIFF") && &bytes[8..15] == b"WEBPVP8" {
        return Ok("webp");
    }
    Err(VaultError::new(
        "invalidInput",
        "仅支持 PNG、JPEG、GIF 和 WebP 图片",
    ))
}

pub(crate) fn image_bytes(root: &Root, path: &str) -> VaultResult<Vec<u8>> {
    let ext = path
        .rsplit_once('.')
        .ok_or_else(VaultError::path)?
        .1
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "jpg" | "jpeg" | "gif" | "png" | "webp") {
        return Err(VaultError::path());
    }
    let (parent, name) = root.parent(path)?;
    let bytes = read_bytes(&mut parent.regular(name, false)?)?;
    let actual = image_extension(&bytes)?;
    if actual != ext && !(actual == "jpg" && ext == "jpeg") {
        return Err(VaultError::path());
    }
    Ok(bytes)
}

impl Vault {
    /// The returned relative_path is relative to this note. Removing an image
    /// reference or closing a tab does not unlink the underlying attachment.
    pub fn paste_image(
        &self,
        vault_id: &str,
        note_id: &str,
        mime: &str,
        bytes: &[u8],
    ) -> VaultResult<ImageRef> {
        check_size(bytes.len() as u64)?;
        let ext = image_extension(bytes)?;
        if !matches!(
            (mime, ext),
            ("image/png", "png")
                | ("image/jpeg", "jpg")
                | ("image/gif", "gif")
                | ("image/webp", "webp")
        ) {
            return Err(VaultError::invalid());
        }
        let mut store = self.store()?;
        let note = store.binding(vault_id, note_id)?;
        let root = store.root(vault_id)?;
        let (parent, name) = root.parent(&note.path)?;
        if identity(&parent.regular(name, false)?)? != note.identity {
            return Err(VaultError::conflict());
        }
        let base = root.dir()?;
        if base.kind("attachments")?.is_none() {
            base.vacant("attachments")?;
            base.mkdir("attachments")?;
        }
        let dir = base.checked_child("attachments")?;
        let name = format!("{}.{}", new_id()?, ext);
        let path = format!("attachments/{name}");
        let version = hash(bytes);
        let tmp = format!(".lifedesk-{}.tmp", new_id()?);
        let tx = store.db.transaction()?;
        let file_id = dir.stage(&tmp, bytes, None)?;
        tx.execute(
            "INSERT INTO images(vault_id,path,note_id,version,origin,identity,parent_id)
             VALUES (?1,?2,?3,?4,'paste',?5,?6)",
            params![
                vault_id,
                path,
                note_id,
                version,
                file_id,
                identity(&dir.handle)?
            ],
        )?;
        dir.verify(&tmp, &file_id, &version)?;
        if identity(&root.dir()?.checked_child("attachments")?.handle)? != identity(&dir.handle)? {
            return Err(VaultError::path());
        }
        dir.publish(&tmp, &name, false)?;
        dir.verify(&name, &file_id, &version)?;
        tx.commit()?;
        let relative_path = format!("{}{}", "../".repeat(note.path.matches('/').count()), path);
        Ok(ImageRef {
            path,
            relative_path,
        })
    }

    pub fn read_image(&self, vault_id: &str, path: &str) -> VaultResult<Vec<u8>> {
        image_bytes(&self.store()?.root(vault_id)?, path)
    }

    /// Resolves a decoded Markdown destination. Parent segments are allowed
    /// here only, normalized in memory, and never passed to the filesystem.
    pub fn read_note_image(
        &self,
        vault_id: &str,
        note_id: &str,
        relative_path: &str,
    ) -> VaultResult<Vec<u8>> {
        let store = self.store()?;
        let note = store.binding(vault_id, note_id)?;
        let mut parts: Vec<_> = note.path.split('/').collect();
        parts.pop();
        for part in relative_path.split('/') {
            match part {
                "." => (),
                ".." => {
                    parts.pop().ok_or_else(VaultError::path)?;
                }
                _ => {
                    component(part)?;
                    parts.push(part);
                }
            }
        }
        image_bytes(&store.root(vault_id)?, &parts.join("/"))
    }
}
