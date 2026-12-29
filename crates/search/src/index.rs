use crate::links::scan;
use crate::paths::{title, valid_path, VaultPaths};
use crate::text::{blocks, fold, index_terms};
use crate::{
    Backlink, Document, DocumentReferences, Error, IssueKind, LinkIssue, Reference,
    ReferenceReport, Result, SearchHit,
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use std::collections::HashMap;
use std::path::Path;

const SEARCH_ID: i32 = 0x4c445346;
const VERSION: i32 = 1;

pub struct SearchIndex {
    pub(crate) db: Connection,
}

/// Lightweight metadata for comparing a scan with one vault's indexed notes.
#[derive(Debug, PartialEq, Eq)]
pub struct IndexedNote {
    pub doc_id: String,
    pub path: String,
    pub revision: String,
}

impl SearchIndex {
    /// Open a dedicated index file. Reject other SQLite files and unknown
    /// versions without resetting them. For recovery build a new file and
    /// let the host switch over after verifying it.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        // Resolve the selected directory first (including macOS temp directory
        // aliases), but never follow a link in place of the database itself.
        let path = path.as_ref();
        let path = match (path.parent(), path.file_name()) {
            (Some(dir), Some(name)) if !dir.as_os_str().is_empty() => dir
                .canonicalize()
                .map_err(|_| Error::InvalidIndex)?
                .join(name),
            _ => path.to_owned(),
        };
        let mut db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NOFOLLOW
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.pragma_update(None, "foreign_keys", true)?;
        let tx = db.transaction()?;
        let id: i32 = tx.pragma_query_value(None, "application_id", |r| r.get(0))?;
        let version: i32 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        match (id, version) {
            (0, 0) if !tx.prepare("SELECT 1 FROM sqlite_schema")?.exists([])? => {
                tx.execute_batch(include_str!("schema.sql"))?;
                tx.pragma_update(None, "application_id", SEARCH_ID)?;
                tx.pragma_update(None, "user_version", VERSION)?;
            }
            (SEARCH_ID, VERSION) => {
                tx.prepare("SELECT d.id, b.id, f.rowid, l.ordinal FROM search_docs d, search_blocks b, search_terms f, search_links l LIMIT 0")?;
            }
            _ => return Err(Error::InvalidIndex),
        }
        tx.commit()?;
        Ok(Self { db })
    }

    /// Replace all derived state for one document in a transaction. Revisions
    /// are opaque. The caller serializes updates in live snapshot order.
    pub fn upsert(&mut self, document: &Document) -> Result<()> {
        self.apply(&document.vault_id, &[], std::slice::from_ref(document))
    }

    pub fn inventory(&self, vault_id: &str) -> Result<Vec<IndexedNote>> {
        let mut stmt = self.db.prepare_cached(
            "SELECT doc_id,path,revision FROM search_docs WHERE vault_id=?1 ORDER BY doc_id",
        )?;
        let rows = stmt.query_map([vault_id], |row| {
            Ok(IndexedNote {
                doc_id: row.get(0)?,
                path: row.get(1)?,
                revision: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn document_count(&self) -> Result<usize> {
        Ok(self
            .db
            .query_row("SELECT count(*) FROM search_docs", [], |r| r.get(0))?)
    }

    pub fn check_integrity(&self) -> Result<()> {
        let result: String = self
            .db
            .pragma_query_value(None, "quick_check", |r| r.get(0))?;
        if result != "ok" {
            return Err(Error::InvalidIndex);
        }
        Ok(())
    }

    /// Apply a bounded chunk without disturbing other documents. Delete old
    /// rows first so a path can be reassigned within this transaction.
    pub fn apply(&mut self, vault_id: &str, removed: &[String], docs: &[Document]) -> Result<()> {
        if docs.iter().any(|doc| doc.vault_id != vault_id) {
            return Err(Error::WrongVault);
        }
        if removed.is_empty() && docs.is_empty() {
            return Ok(());
        }
        let tx = self.db.transaction()?;
        {
            let mut delete = tx.prepare_cached(DELETE_DOC)?;
            for id in removed.iter().chain(docs.iter().map(|doc| &doc.doc_id)) {
                delete.execute([vault_id, id])?;
            }
        }
        for doc in docs {
            insert(&tx, doc)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Invalidate immediately after saving, before queueing deferred indexing.
    pub fn remove(&mut self, vault_id: &str, doc_id: &str) -> Result<bool> {
        Ok(self.db.execute(DELETE_DOC, [vault_id, doc_id])? != 0)
    }

    pub fn rebuild_vault(&mut self, vault_id: &str, docs: &[Document]) -> Result<()> {
        if docs.iter().any(|doc| doc.vault_id != vault_id) {
            return Err(Error::WrongVault);
        }
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM search_docs WHERE vault_id = ?1", [vault_id])?;
        for doc in docs {
            insert(&tx, doc)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn rebuild(&mut self, docs: &[Document]) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM search_docs", [])?;
        for doc in docs {
            insert(&tx, doc)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Compare to the indexed snapshot only. The host still needs to check
    /// the current file before navigation, editing or sharing.
    pub fn is_current(&self, vault_id: &str, doc_id: &str, revision: &str) -> Result<bool> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT 1 FROM search_docs WHERE vault_id=?1 AND doc_id=?2 AND revision=?3",
            )?
            .exists([vault_id, doc_id, revision])?)
    }

    /// Also detects path-only moves with an unchanged content revision.
    pub fn is_hit_current(&self, hit: &SearchHit) -> Result<bool> {
        Ok(self.db.prepare_cached(
            "SELECT 1 FROM search_docs WHERE vault_id=?1 AND doc_id=?2 AND revision=?3 AND path=?4",
        )?.exists(
            params![hit.vault_id, hit.doc_id, hit.revision, hit.path],
        )?)
    }

    pub fn references(&self, vault_id: &str, doc_id: &str) -> Result<Option<DocumentReferences>> {
        let tx = self.db.unchecked_transaction()?;
        let doc = tx.query_row(
            "SELECT id, path, revision, issues FROM search_docs WHERE vault_id=?1 AND doc_id=?2",
            [vault_id,doc_id],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)),
        ).optional()?;
        let Some((key, path, revision, json)) = doc else {
            return Ok(None);
        };
        let mut report = ReferenceReport {
            references: vec![],
            issues: serde_json::from_str(&json)?,
        };
        let mut stmt = tx.prepare(
            "SELECT reference, wiki_source FROM search_links WHERE document=?1 ORDER BY ordinal",
        )?;
        let mut rows = stmt.query([key])?;
        let mut paths = None;
        while let Some(row) = rows.next()? {
            let mut reference: Reference = serde_json::from_str(&row.get::<_, String>(0)?)?;
            if let Some(kind) = resolve_wiki(&tx, &mut paths, vault_id, &path, &mut reference)? {
                report.issues.push(LinkIssue {
                    kind,
                    original: row.get(1)?,
                    range: reference.range,
                });
            }
            report.references.push(reference);
        }
        report.issues.sort_by_key(|issue| issue.range.start);
        Ok(Some(DocumentReferences {
            vault_id: vault_id.into(),
            doc_id: doc_id.into(),
            revision,
            path,
            report,
        }))
    }

    /// Resolve wiki targets against the current same-vault catalog at read time.
    /// Adding or deleting a duplicate name changes ambiguity without reindexing its sources.
    pub fn backlinks(&self, vault_id: &str, target_path: &str) -> Result<Vec<Backlink>> {
        if !valid_path(target_path) {
            return Ok(vec![]);
        }
        let tx = self.db.unchecked_transaction()?;
        let mut stmt = tx.prepare(
            "SELECT d.doc_id, d.path, d.revision, l.reference
             FROM search_links l JOIN search_docs d ON d.id=l.document
             WHERE d.vault_id=?1 AND (l.resolved_path=?2 OR l.resolved_path IS NULL)
             ORDER BY d.path, l.ordinal",
        )?;
        let mut rows = stmt.query([vault_id, target_path])?;
        let mut found = Vec::new();
        let mut paths = None;
        while let Some(row) = rows.next()? {
            let path: String = row.get(1)?;
            let mut reference: Reference = serde_json::from_str(&row.get::<_, String>(3)?)?;
            resolve_wiki(&tx, &mut paths, vault_id, &path, &mut reference)?;
            if reference.resolved_path.as_deref() == Some(target_path) {
                found.push(Backlink {
                    vault_id: vault_id.into(),
                    doc_id: row.get(0)?,
                    path,
                    revision: row.get(2)?,
                    reference,
                });
            }
        }
        Ok(found)
    }
}

fn resolve_wiki(
    tx: &Transaction<'_>,
    catalog: &mut Option<VaultPaths>,
    vault: &str,
    source: &str,
    reference: &mut Reference,
) -> Result<Option<IssueKind>> {
    if reference.resolved_path.is_some() {
        return Ok(None);
    }
    if catalog.is_none() {
        let mut stmt = tx.prepare("SELECT path FROM search_docs WHERE vault_id=?1")?;
        let paths = stmt
            .query_map([vault], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        *catalog = Some(VaultPaths::new(paths));
    }
    let paths = catalog.as_ref().ok_or(Error::InvalidIndex)?;
    match paths.wiki(source, &reference.target) {
        Ok(path) => {
            reference.resolved_path = Some(path.into());
            Ok(None)
        }
        Err(reason) => Ok(Some(reason)),
    }
}

const DELETE_DOC: &str = "DELETE FROM search_docs WHERE vault_id=?1 AND doc_id=?2";

fn insert(tx: &Transaction<'_>, doc: &Document) -> Result<()> {
    if !valid_path(&doc.path)
        || [&doc.vault_id, &doc.doc_id, &doc.revision]
            .iter()
            .any(|s| s.trim().is_empty())
    {
        return Err(Error::InvalidDocument);
    }
    let parsed = scan(&doc.path, &doc.text);
    let title = title(&doc.path);
    let key = tx.prepare_cached(
        "INSERT INTO search_docs(vault_id,doc_id,revision,path,title,issues) VALUES(?1,?2,?3,?4,?5,?6)"
    )?.insert(params![doc.vault_id, doc.doc_id, doc.revision, doc.path, title, serde_json::to_string(&parsed.issues)?])?;
    let mut add = tx.prepare_cached(
        "INSERT INTO search_blocks(document,field,value,folded,start,start16,section,anchor,heading)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)"
    )?;
    let mut fts = tx.prepare_cached("INSERT INTO search_terms(rowid,terms) VALUES(?1,?2)")?;
    let mut write = |field: i32,
                     value: &str,
                     start: usize,
                     section: Option<&str>,
                     anchor: Option<String>,
                     heading: bool|
     -> Result<()> {
        let folded = fold(value);
        let id = add.insert(params![
            key,
            field,
            value,
            folded,
            start,
            parsed.offsets.utf16(start),
            section,
            anchor,
            heading
        ])?;
        fts.execute(params![id, index_terms(&folded)])?;
        Ok(())
    };
    write(0, title, 0, None, None, false)?;
    write(1, &doc.path, 0, None, None, false)?;
    let mut occurrences = HashMap::new();
    for block in blocks(&doc.text, parsed.content_start, &parsed.headings) {
        // FNV-1a is only a repeatable block label. Revisions are checked separately.
        let label = block.value.bytes().fold(0xcbf29ce484222325u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
        });
        let ordinal = occurrences.entry(label).or_insert(0usize);
        *ordinal += 1;
        let anchor = format!("{label:016x}-{ordinal}");
        write(
            2,
            block.value,
            block.start,
            block.section,
            Some(anchor),
            block.is_heading,
        )?;
    }
    let mut link = tx.prepare_cached(
        "INSERT INTO search_links(document,ordinal,resolved_path,reference,wiki_source) VALUES(?1,?2,?3,?4,?5)",
    )?;
    for (i, reference) in parsed.report().references.into_iter().enumerate() {
        link.execute(params![
            key,
            i,
            reference.resolved_path,
            serde_json::to_string(&reference)?,
            reference
                .resolved_path
                .is_none()
                .then(|| &doc.text[reference.range.start..reference.range.end])
        ])?;
    }
    Ok(())
}
