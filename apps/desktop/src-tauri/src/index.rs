//! The disposable database never participates in a vault commit. The queue
//! holds IDs only. A new scan or save supersedes any older in-flight reads.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, MutexGuard,
    },
    time::Duration,
};

use lifedesk_search::{Document, Error, SearchHit, SearchIndex, SearchQuery};
use lifedesk_vault::{NoteInfo, Vault, VaultError, VaultResult};
use serde::Serialize;
use tempfile::NamedTempFile;

use crate::{error, storage::check_file};

const CHUNK_DOCS: usize = 128;
const CHUNK_BYTES: usize = 2 * 1024 * 1024;
const UNAVAILABLE: &str = "本机检索索引不可用，请在设置中重建索引。笔记和历史记录仍可使用。";
const INCOMPLETE: &str = "部分笔记在索引期间发生变化或无法读取，请刷新知识库。";

pub fn cancelled() -> VaultError {
    error("cancelled", "已取消检索")
}

fn check_cancelled(stop: &AtomicBool) -> VaultResult<()> {
    if stop.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    Ok(())
}

fn unavailable() -> VaultError {
    error("indexUnavailable", UNAVAILABLE)
}

fn stale() -> VaultError {
    error("staleNote", "原文已变更或无法读取，请刷新知识库后重试。")
}

#[derive(Serialize)]
pub struct IndexStatus {
    pub pending: bool,
    pub error: Option<String>,
    pub count: usize,
}

pub struct Index {
    path: PathBuf,
    vault: Arc<Vault>,
    state: Mutex<State>,
    wake: Condvar,
}

#[derive(Default)]
struct State {
    db: Option<SearchIndex>,
    queue: BTreeMap<String, BTreeMap<String, u64>>,
    epoch: u64,
    running: bool,
    rebuilding: bool,
    incomplete: HashSet<String>,
    unreadable: HashMap<String, HashSet<String>>,
    rebuild_error: Option<String>,
}

impl State {
    fn database<T>(
        &mut self,
        op: impl FnOnce(&mut SearchIndex) -> lifedesk_search::Result<T>,
    ) -> VaultResult<T> {
        match op(self.db.as_mut().ok_or_else(unavailable)?) {
            Ok(value) => Ok(value),
            Err(Error::Cancelled) => Err(cancelled()),
            Err(Error::InvalidScope) => Err(error("invalidScope", "单篇检索需要且仅限一个知识库")),
            Err(_) => {
                self.db = None;
                self.queue.clear();
                Err(unavailable())
            }
        }
    }
}

impl Index {
    pub fn open(vault: Arc<Vault>, path: PathBuf) -> Arc<Self> {
        let db = check_file(&path)
            .ok()
            .and_then(|()| SearchIndex::open(&path).ok());
        Arc::new(Self {
            vault,
            path,
            state: Mutex::new(State {
                db,
                ..State::default()
            }),
            wake: Condvar::new(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poison| {
            let mut state = poison.into_inner();
            *state = State::default();
            self.state.clear_poison();
            state
        })
    }

    pub fn status(&self) -> IndexStatus {
        let mut s = self.lock();
        let count = s.database(|db| db.document_count()).unwrap_or(0);
        let error = if s.db.is_none() {
            Some(UNAVAILABLE.into())
        } else if let Some(message) = &s.rebuild_error {
            Some(message.clone())
        } else {
            (!s.incomplete.is_empty() || !s.unreadable.is_empty()).then(|| INCOMPLETE.into())
        };
        IndexStatus {
            pending: s.running || s.rebuilding,
            count,
            error,
        }
    }

    // A committed operation must keep its receipt even if refreshing fails.
    pub fn scan_failed(&self, vault: &str) {
        let mut state = self.lock();
        state.epoch += 1;
        state.incomplete.insert(vault.to_owned());
    }

    pub fn scan(self: &Arc<Self>, vault: &str, notes: &[NoteInfo]) {
        let mut s = self.lock();
        s.epoch += 1;
        let Ok(previous) = s.database(|db| db.inventory(vault)) else {
            return;
        };
        let mut old: HashMap<_, _> = previous
            .iter()
            .map(|entry| (entry.doc_id.as_str(), entry))
            .collect();
        let mut deleted = Vec::new();
        let mut changed = BTreeMap::new();
        for note in notes {
            if let Some(entry) = old.remove(note.id.as_str()) {
                if note.version == entry.revision && note.path == entry.path {
                    continue;
                }
                deleted.push(note.id.clone());
            }
            changed.insert(note.id.clone(), s.epoch);
        }
        deleted.extend(old.into_keys().map(String::from));
        if s.database(|db| db.apply(vault, &deleted, &[])).is_err() {
            return;
        }
        s.incomplete.remove(vault);
        s.unreadable.remove(vault);
        s.queue.remove(vault);
        if !changed.is_empty() {
            s.queue.insert(vault.into(), changed);
        }
        self.schedule(&mut s);
    }

    // Remove old blocks and links before returning the original vault result.
    pub fn changed(self: &Arc<Self>, vault: &str, ids: &[String]) {
        let mut s = self.lock();
        s.epoch += 1;
        if s.database(|db| db.apply(vault, ids, &[])).is_err() {
            return;
        }
        self.enqueue(&mut s, vault, ids.iter().cloned());
    }

    pub fn conflicted(self: &Arc<Self>, vault: &str, id: &str) {
        let mut s = self.lock();
        s.epoch += 1;
        let Ok(removed) = s.database(|db| db.remove(vault, id)) else {
            return;
        };
        if removed || s.queue.get(vault).is_some_and(|q| q.contains_key(id)) {
            // Supersede any in-flight read. Only the worker reads the new body.
            self.enqueue(&mut s, vault, [id.to_owned()]);
        } else {
            // A replay can refer to a retired ID. Check the live binding before
            // scheduling a note that has neither an index entry nor a pending read.
            drop(s);
            match self.vault.read_note(vault, id) {
                Ok(note) => self.observed(&note.info),
                Err(issue) if issue.code == "notFound" => {}
                Err(_) => {
                    self.lock()
                        .unreadable
                        .entry(vault.into())
                        .or_default()
                        .insert(id.into());
                }
            }
        }
    }

    fn enqueue(
        self: &Arc<Self>,
        s: &mut State,
        vault: &str,
        ids: impl IntoIterator<Item = String>,
    ) {
        let epoch = s.epoch;
        let pending = s.queue.entry(vault.into()).or_default();
        pending.extend(ids.into_iter().map(|id| (id, epoch)));
        self.schedule(s);
    }

    pub fn observed(self: &Arc<Self>, note: &NoteInfo) {
        let current = self
            .lock()
            .database(|db| db.is_current(&note.vault_id, &note.id, &note.version));
        if matches!(current, Ok(false)) {
            self.changed(&note.vault_id, std::slice::from_ref(&note.id));
        }
    }

    fn schedule(self: &Arc<Self>, s: &mut State) {
        self.wake.notify_all();
        if !s.running && !s.queue.is_empty() {
            s.running = true;
            let index = Arc::clone(self);
            tauri::async_runtime::spawn_blocking(move || index.drain());
        }
    }

    fn drain(&self) {
        loop {
            let (vault, chunk) = {
                let mut s = self.lock();
                let Some((vault, pending)) = s.queue.first_key_value() else {
                    s.running = false;
                    self.wake.notify_all();
                    return;
                };
                (
                    vault.clone(),
                    pending
                        .iter()
                        .take(CHUNK_DOCS)
                        .map(|(id, epoch)| (id.clone(), *epoch))
                        .collect::<Vec<_>>(),
                )
            };

            let mut bytes = 0;
            let mut read = Vec::with_capacity(chunk.len());
            for (id, epoch) in chunk {
                let doc = self.document(&vault, &id);
                if let Ok(doc) = &doc {
                    bytes += doc.text.len();
                }
                read.push((id, epoch, doc));
                if bytes >= CHUNK_BYTES {
                    break;
                }
            }

            let mut s = self.lock();
            let State {
                queue, unreadable, ..
            } = &mut *s;
            let Some(pending) = queue.get_mut(&vault) else {
                continue;
            };
            let failed = unreadable.entry(vault.clone()).or_default();
            let mut docs = Vec::with_capacity(read.len());
            for (id, epoch, doc) in read {
                if pending.get(&id) == Some(&epoch) {
                    pending.remove(&id);
                    match doc {
                        Ok(doc) => {
                            failed.remove(&id);
                            docs.push(doc);
                        }
                        Err(_) => {
                            failed.insert(id);
                        }
                    }
                }
            }
            if pending.is_empty() {
                queue.remove(&vault);
            }
            if failed.is_empty() {
                unreadable.remove(&vault);
            }
            let _ = s.database(|db| db.apply(&vault, &[], &docs));
            self.wake.notify_all();
        }
    }

    fn document(&self, vault: &str, id: &str) -> VaultResult<Document> {
        let note = self.vault.read_note(vault, id)?;
        Ok(Document {
            vault_id: note.info.vault_id,
            doc_id: note.info.id,
            path: note.info.path,
            revision: note.info.version,
            text: note.content,
        })
    }

    // A request for one vault never waits for work scheduled solely in another.
    fn ready(&self, scope: &[String], stop: &AtomicBool) -> VaultResult<MutexGuard<'_, State>> {
        let mut s = self.lock();
        while scope.iter().any(|vault| s.queue.contains_key(vault)) {
            check_cancelled(stop)?;
            s = self
                .wake
                .wait_timeout(s, Duration::from_millis(40))
                .map_err(|_| unavailable())?
                .0;
        }
        check_cancelled(stop)?;
        Ok(s)
    }

    pub fn search(&self, query: &SearchQuery, stop: &AtomicBool) -> VaultResult<Vec<SearchHit>> {
        check_cancelled(stop)?;
        if query.vault_ids.is_empty() {
            return Ok(Vec::new());
        }
        if query.vault_ids.len() > 256
            || query.query.len() > 65536
            || query.limit > 200
            || query.char_budget > 131072
            || query.per_document > 200
        {
            return Err(error(
                "invalidInput",
                "检索内容、范围或结果数量过大，请缩小范围",
            ));
        }
        let allowed = self.vault.list_vaults()?;
        if query
            .vault_ids
            .iter()
            .any(|id| !allowed.iter().any(|v| &v.id == id))
            || (query.doc_id.is_some() && query.vault_ids.len() != 1)
        {
            return Err(error("invalidScope", "请选择有效的知识库和笔记范围"));
        }
        let hits = {
            let mut s = self.ready(&query.vault_ids, stop)?;
            let hits = s.database(|db| db.search_cancellable(query, stop))?;
            // An incomplete scope cannot prove absence. Other hits can still
            // be checked against their own disk revisions below.
            if hits.is_empty()
                && query.vault_ids.iter().any(|vault| {
                    s.unreadable
                        .get(vault)
                        .is_some_and(|ids| query.doc_id.as_ref().is_none_or(|id| ids.contains(id)))
                })
            {
                return Err(stale());
            }
            hits
        };
        for hit in &hits {
            check_cancelled(stop)?;
            if !query.vault_ids.contains(&hit.vault_id)
                || query.doc_id.as_ref().is_some_and(|id| id != &hit.doc_id)
            {
                return Err(unavailable());
            }
            let note = self
                .vault
                .read_note(&hit.vault_id, &hit.doc_id)
                .map_err(|_| stale())?;
            if note.info.version != hit.revision
                || note.info.path != hit.path
                || note
                    .content
                    .get(hit.snippet_range.start..hit.snippet_range.end)
                    != Some(hit.snippet.as_str())
            {
                return Err(stale());
            }
        }
        check_cancelled(stop)?;
        Ok(hits)
    }

    pub fn backlinks(&self, vault: String, id: &str) -> VaultResult<Vec<NoteInfo>> {
        let path = self.vault.read_note(&vault, id)?.info.path;
        let links = self
            .ready(std::slice::from_ref(&vault), &AtomicBool::new(false))?
            .database(|db| db.backlinks(&vault, &path))?;
        let mut notes = Vec::new();
        let mut seen = HashSet::new();
        for link in links {
            if !seen.insert(link.doc_id.clone()) {
                continue;
            }
            let note = self
                .vault
                .read_note(&vault, &link.doc_id)
                .map_err(|_| stale())?
                .info;
            if note.path != link.path || note.version != link.revision {
                return Err(stale());
            }
            notes.push(note);
        }
        Ok(notes)
    }

    // Build and verify off to the side. A concurrent mutation invalidates
    // the candidate, never a save. Keep a working old index until cutover.
    pub fn rebuild(&self) -> VaultResult<()> {
        let epoch = {
            let mut s = self.lock();
            if s.rebuilding {
                return Err(error("busy", "索引正在重建"));
            }
            s.rebuilding = true;
            s.epoch
        };
        let candidate = self.build_candidate();
        let mut s = self.lock();
        let result = candidate.and_then(|temp| {
            if s.epoch != epoch {
                return Err(error(
                    "indexChanged",
                    "重建期间知识库发生变化，请稍后重新构建。",
                ));
            }
            check_file(&self.path).map_err(|_| unavailable())?;
            for suffix in ["-wal", "-shm", "-journal"] {
                let mut name = self.path.as_os_str().to_owned();
                name.push(suffix);
                if PathBuf::from(name)
                    .try_exists()
                    .map_err(|_| unavailable())?
                {
                    return Err(unavailable());
                }
            }
            s.db.take();
            temp.persist(&self.path).map_err(|_| unavailable())?;
            s.db = Some(SearchIndex::open(&self.path).map_err(|_| unavailable())?);
            s.queue.clear();
            s.incomplete.clear();
            s.unreadable.clear();
            Ok(())
        });
        s.rebuilding = false;
        s.rebuild_error = result.as_ref().err().map(|e| e.message.clone());
        self.wake.notify_all();
        result
    }

    fn build_candidate(&self) -> VaultResult<NamedTempFile> {
        let temp = NamedTempFile::new_in(self.path.parent().ok_or_else(unavailable)?)
            .map_err(|_| unavailable())?;
        let mut db = SearchIndex::open(temp.path()).map_err(|_| unavailable())?;
        let mut expected = 0;
        for vault in self.vault.list_vaults()? {
            let catalog = self.vault.scan(&vault.id)?;
            expected += catalog.notes.len();
            let mut docs = Vec::new();
            let mut bytes = 0;
            for entry in catalog.notes {
                let doc = self.document(&vault.id, &entry.id).map_err(|_| stale())?;
                bytes += doc.text.len();
                docs.push(doc);
                if docs.len() == CHUNK_DOCS || bytes >= CHUNK_BYTES {
                    db.apply(&vault.id, &[], &docs).map_err(|_| unavailable())?;
                    docs.clear();
                    bytes = 0;
                }
            }
            db.apply(&vault.id, &[], &docs).map_err(|_| unavailable())?;
        }
        db.check_integrity().map_err(|_| unavailable())?;
        if db.document_count().map_err(|_| unavailable())? != expected {
            return Err(unavailable());
        }
        drop(db);
        temp.as_file().sync_all().map_err(|_| unavailable())?;
        Ok(temp)
    }
}
