use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::Path,
    sync::Mutex,
};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, MAIN_DB};
use serde_json::Value;
use tempfile::NamedTempFile;

use crate::{
    model::check_id, FileLock, StateArea, StateEntry, Store, Vault, VaultError, VaultResult,
};

const APPLICATION_ID: i32 = 0x4c445653;
const VERSION: i32 = 2;

fn check_database(db: &Connection, expected: i32) -> VaultResult<()> {
    let application_id: i32 = db.pragma_query_value(None, "application_id", |row| row.get(0))?;
    let version: i32 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let check: String = db.pragma_query_value(None, "quick_check", |row| row.get(0))?;
    if application_id != APPLICATION_ID || version != expected || check != "ok" {
        return Err(VaultError::state());
    }
    Ok(())
}

fn backup(db: &Connection, dir: &Path, destination: &Path, version: i32) -> VaultResult<()> {
    let tmp = NamedTempFile::new_in(dir)?;
    db.backup(MAIN_DB, tmp.path(), None)?;
    check_database(
        &Connection::open_with_flags(tmp.path(), OpenFlags::SQLITE_OPEN_READ_ONLY)?,
        version,
    )?;
    tmp.as_file().sync_all()?;
    tmp.persist_noclobber(destination).map_err(|e| e.error)?;
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    Ok(())
}

fn open_state(directory: &Path, marker: &mut File) -> VaultResult<Connection> {
    let path = directory.join("state.sqlite3");
    let exists = path.try_exists()?;
    if !exists && marker.metadata()?.len() != 0 {
        // A previously initialized state directory is never silently reset.
        return Err(VaultError::state());
    }
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    if !exists {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let mut db = Connection::open_with_flags(path, flags)?;
    db.execute_batch(
        "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;
                      PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF;",
    )?;
    if !exists {
        let tx = db.transaction()?;
        tx.execute_batch(include_str!("schema.sql"))?;
        tx.execute_batch(include_str!("maintenance.sql"))?;
        tx.pragma_update(None, "application_id", APPLICATION_ID)?;
        tx.pragma_update(None, "user_version", VERSION)?;
        tx.commit()?;
    } else if db.pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))? == 1 {
        check_database(&db, 1)?;
        let pages: u64 = db.pragma_query_value(None, "page_count", |r| r.get(0))?;
        let size: u64 = db.pragma_query_value(None, "page_size", |r| r.get(0))?;
        let space = pages
            .saturating_mul(size)
            .saturating_mul(2)
            .saturating_add(1024 * 1024);
        if fs2::available_space(directory)? < space {
            return Err(VaultError::space());
        }
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| VaultError::state())?
            .as_millis();
        let destination = directory.join(format!(
            "state-v1-{stamp}-{}.sqlite3",
            crate::model::new_id()?
        ));
        backup(&db, directory, &destination, 1)?;
        let tx = db.transaction()?;
        tx.execute_batch(include_str!("maintenance.sql"))?;
        tx.pragma_update(None, "user_version", VERSION)?;
        check_database(&tx, VERSION)?;
        tx.commit()?;
    }
    check_database(&db, VERSION)?;
    if marker.metadata()?.len() == 0 {
        marker.write_all(b"LDVS")?;
        marker.sync_all()?;
    }
    Ok(db)
}

impl Vault {
    /// Opens the durable state store and reconciles interrupted operations.
    /// A second writer to the same application directory fails immediately.
    pub fn open(data_dir: impl AsRef<Path>) -> VaultResult<Self> {
        fs::create_dir_all(&data_dir)?;
        let data_dir = data_dir.as_ref().canonicalize()?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(data_dir.join("vault.lock"))?;
        let mut instance = FileLock::try_acquire(file)?;
        let db = open_state(&data_dir, &mut instance.file)?;
        let mut store = Store {
            db,
            previews: Default::default(),
            renames: Default::default(),
            cleanups: Default::default(),
            data_dir,
            #[cfg(test)]
            fault: None,
            _instance: instance,
        };
        store.reconcile_interrupted()?;
        Ok(Self(Mutex::new(store)))
    }

    /// Native destination only. The backup includes drafts and the write journal,
    /// but not Markdown, attachments, credentials or disposable search indexes.
    pub fn backup_state(&self, destination: impl AsRef<Path>) -> VaultResult<()> {
        let store = self.store()?;
        let destination = destination.as_ref();
        if destination.try_exists()? {
            return Err(VaultError::exists());
        }
        let dir = destination
            .parent()
            .ok_or_else(VaultError::path)?
            .canonicalize()?;
        if store.roots()?.iter().any(|r| dir.starts_with(&r.info.root)) {
            return Err(VaultError::path());
        }
        backup(&store.db, &dir, destination, VERSION)
    }

    /// Use credential references only. This is not a secret store.
    pub fn put_json(&self, area: StateArea, key: &str, value: &Value) -> VaultResult<()> {
        check_id(key)?;
        if sensitive_key(key) || contains_credential(value) {
            return Err(VaultError::new(
                "invalidInput",
                "请通过系统凭据服务保存密钥",
            ));
        }
        self.store()?.db.execute(
            "INSERT INTO local_state(area,key,value) VALUES (?1,?2,?3)
             ON CONFLICT(area,key) DO UPDATE SET value=excluded.value",
            params![area.name()?, key, serde_json::to_string(value)?],
        )?;
        Ok(())
    }

    pub fn get_json(&self, area: StateArea, key: &str) -> VaultResult<Option<Value>> {
        check_id(key)?;
        let value: Option<String> = self
            .store()?
            .db
            .query_row(
                "SELECT value FROM local_state WHERE area=?1 AND key=?2",
                params![area.name()?, key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(value.map(|s| serde_json::from_str(&s)).transpose()?)
    }

    pub fn delete_json(&self, area: StateArea, key: &str) -> VaultResult<()> {
        check_id(key)?;
        self.store()?.db.execute(
            "DELETE FROM local_state WHERE area=?1 AND key=?2",
            params![area.name()?, key],
        )?;
        Ok(())
    }

    pub fn list_json(&self, area: StateArea) -> VaultResult<Vec<StateEntry>> {
        let store = self.store()?;
        let mut query = store
            .db
            .prepare("SELECT key,value FROM local_state WHERE area=?1 ORDER BY key")?;
        let mut rows = query.query([area.name()?])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            result.push(StateEntry {
                key: row.get(0)?,
                value: serde_json::from_str(&row.get::<_, String>(1)?)?,
            });
        }
        Ok(result)
    }
}

impl StateArea {
    fn name(self) -> VaultResult<String> {
        serde_json::to_value(self)?
            .as_str()
            .map(str::to_owned)
            .ok_or_else(VaultError::state)
    }
}

// Guard against accidentally storing connection forms. Native callers still
// own their data schemas and must never pass credentials in opaque text.
fn sensitive_key(key: &str) -> bool {
    let name: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    [
        "apikey",
        "password",
        "secret",
        "accesstoken",
        "refreshtoken",
        "authorization",
        "privatekey",
        "bearertoken",
        "authtoken",
        "credential",
        "accesskey",
        "token",
    ]
    .iter()
    .any(|suffix| name.ends_with(suffix))
}

fn contains_credential(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(contains_credential),
        Value::Object(map) => map
            .iter()
            .any(|(key, item)| sensitive_key(key) || contains_credential(item)),
        Value::String(s) => s.trim_start().to_ascii_lowercase().starts_with("bearer "),
        _ => false,
    }
}
