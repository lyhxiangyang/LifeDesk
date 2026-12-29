//! All database faults and file changes here target disposable, locally generated data.
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

use lifedesk_search::{Document, SearchIndex, SearchQuery};
use lifedesk_vault::{
    BatchResult, Change, ConfirmRequest, Draft, ImageRef, NoteSnapshot, StateArea, Vault,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use tempfile::{tempdir, NamedTempFile};

const STATE: &str = "state.sqlite3";
const GIF: &[u8] =
    b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;";

fn records(batch: &BatchResult) -> [(StateArea, &'static str, Value); 3] {
    let id = &batch.items[0].vault_id;
    let targets: Vec<_> = batch
        .items
        .iter()
        .map(|item| {
            json!({
                "vaultId":id, "noteId":item.note_id, "path":item.path
            })
        })
        .collect();
    let entries: Vec<_> = batch
        .items
        .iter()
        .map(|item| {
            json!({
                "id":item.id, "vaultId":id, "noteId":item.note_id, "path":item.path,
                "baseVersion":item.before_version, "sourceVersion":item.source_version,
                "owners":[{"itemId":"m","version":"2"}]
            })
        })
        .collect();
    [
        (
            StateArea::Conversations,
            "sky",
            json!({
                "schema":1, "scope":{"conversationId":"sky","vaultId":id,"docId":null,"vaultIds":[id]},
                "draft":"带上星图", "cursor":{"start":4,"end":4,"direction":"none"},
                "noteVersion":null, "scroll":null, "references":[], "updatedAt":1893609000000_i64,
                "turns":[{
                    "question":{"requestId":"r1","role":"user","text":"今晚先观测木星。"},
                    "answer":{"requestId":"r1","role":"assistant","text":"可以记录木星条纹。"},
                    "serviceId":"demo","recipientId":"demo","serviceName":"演示",
                    "state":"complete","parents":[],"memories":[],"used":[],"local":[],
                    "partial":false,"omitted":false
                }]
            }),
        ),
        (
            StateArea::Memories,
            "sky",
            json!({
                "schema":1, "revision":"v2", "conversationId":"sky", "title":"观星",
                "vaultId":id, "docId":null, "vaultIds":[id], "enabled":true,
                "updatedAt":1893609000000_i64,
                "items":[{
                    "id":"m","version":"2","text":"先观测木星","quote":"先观测木星",
                    "kind":"fact","enabled":true,"requestId":"r2","recipientId":"demo",
                    "sourceVaults":[id],"targets":targets
                }],
                "attempts":[{
                    "operationId":batch.operation_id, "previewId":batch.preview_id,
                    "version":batch.version, "entries":entries
                }]
            }),
        ),
        (
            StateArea::Schedule,
            "agenda",
            json!({
                "version":2,
                "projects":[{"id":"p","title":"观星","description":"","start":"2030-01-02",
                    "end":"2030-01-03","startTime":"","endTime":""}],
                "plans":[
                    {"id":"a","title":"准备","description":"","projectId":"p","parentId":null,
                        "date":"2030-01-02","time":"","completedAt":null},
                    {"id":"b","title":"望远镜","description":"","projectId":"p","parentId":"a",
                        "date":"2030-01-02","time":"","completedAt":null},
                    {"id":"c","title":"校准","description":"","projectId":"p","parentId":"b",
                        "date":"2030-01-02","time":"18:30","completedAt":"2030-01-02T10:30:00.000Z"},
                    {"id":"d","title":"调焦","description":"","projectId":"p","parentId":"b",
                        "date":"2030-01-02","time":"18:40","completedAt":null}
                ]
            }),
        ),
    ]
}

fn change(note: &NoteSnapshot, id: &str, content: &str) -> Change {
    Change {
        id: id.into(),
        vault_id: note.info.vault_id.clone(),
        note_id: Some(note.info.id.clone()),
        path: note.info.path.clone(),
        base_version: Some(note.info.version.clone()),
        content: content.into(),
        depends_on: Vec::new(),
        source_version: Some("sky:m:2".into()),
    }
}

struct Sample {
    target: NoteSnapshot,
    source: NoteSnapshot,
    image: ImageRef,
    draft: Draft,
    partial: BatchResult,
}

impl Sample {
    fn create(state: &Path, root: &Path) -> Self {
        fs::create_dir(root).unwrap();
        let app = Vault::open(state).unwrap();
        let id = app.register_root(root).unwrap().id;
        app.create_directory(&id, "图册").unwrap();
        let first = app.create_note(&id, "图册/星图.md", "# 星图").unwrap();
        let image = app
            .paste_image(&id, &first.info.id, "image/gif", GIF)
            .unwrap();
        let source = app
            .create_note(&id, "目录.md", "[观测](图册/星图.md)\n")
            .unwrap();
        let body = format!("# 星图\n木星条纹\n![示意]({})\n", image.relative_path);
        let mut link = change(&source, "link", "[木星](图册/星图.md)\n");
        link.depends_on.push("map".into());
        let preview = app
            .preview(vec![change(&first, "map", &body), link])
            .unwrap();

        // Interrupt only the second publication. Keep the real journal, including
        // the completed receipt, the pending before-image and its dependency.
        let db = Connection::open(state.join(STATE)).unwrap();
        db.execute_batch(
            "CREATE TRIGGER stop_second BEFORE UPDATE OF recovery ON items
             WHEN NEW.position=1 AND NEW.recovery IS NOT NULL
             BEGIN SELECT RAISE(ABORT,'stop'); END;",
        )
        .unwrap();
        let partial = app
            .confirm(ConfirmRequest {
                preview_id: preview.id,
                version: preview.version,
                selected: vec!["map".into(), "link".into()],
                operation_id: "write-sky".into(),
            })
            .unwrap();
        db.execute_batch("DROP TRIGGER stop_second").unwrap();
        assert_eq!(partial.status, "partial");
        assert_eq!(partial.items[0].status, "completed");
        assert_eq!(partial.items[1].status, "pending");

        let target = app.read_note(&id, &first.info.id).unwrap();
        assert_eq!(target.content, body);
        let draft = Draft {
            vault_id: id,
            note_id: target.info.id.clone(),
            tab_id: "left".into(),
            content: "待核对的图注".into(),
            base_version: target.info.version.clone(),
            paused: true,
        };
        app.put_draft(draft.clone()).unwrap();
        for (area, key, value) in records(&partial) {
            app.put_json(area, key, &value).unwrap();
        }
        let sample = Self {
            target,
            source,
            image,
            draft,
            partial,
        };
        sample.verify(&app);
        sample
    }

    fn verify(&self, app: &Vault) {
        let id = &self.target.info.vault_id;
        assert_eq!(app.list_vaults().unwrap()[0].id, *id);
        for note in [&self.target, &self.source] {
            assert_eq!(app.read_note(id, &note.info.id).unwrap(), *note);
        }
        assert_eq!(
            app.read_note_image(id, &self.target.info.id, &self.image.relative_path)
                .unwrap(),
            GIF
        );
        assert_eq!(
            app.list_drafts(id).unwrap(),
            std::slice::from_ref(&self.draft)
        );
        for (area, key, value) in records(&self.partial) {
            assert_eq!(app.get_json(area, key).unwrap(), Some(value));
        }
        assert_eq!(app.batch(&self.partial.id).unwrap(), self.partial);
        let pending = app.recovery_items(&self.partial.id).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].before.as_ref(), Some(&self.source.content));
        let next = &pending[0].change;
        assert_eq!(next.note_id.as_ref(), Some(&self.source.info.id));
        assert_eq!(next.base_version.as_ref(), Some(&self.source.info.version));
        assert_eq!(next.content, "[木星](图册/星图.md)\n");
        assert_eq!(next.depends_on, ["map"]);
        assert_eq!(next.source_version.as_deref(), Some("sky:m:2"));
    }
}

// The base schema is the v1 schema. Project the common rows into a fresh
// database so the regression suite works offline, including in shallow clones.
// Compatibility with the original executable is checked separately.
fn v1_fixture(state: &Path, seed: &Path) {
    fs::create_dir(state).unwrap();
    let db = Connection::open(state.join(STATE)).unwrap();
    db.execute_batch(include_str!("../src/schema.sql")).unwrap();
    db.pragma_update(None, "application_id", 0x4c445653)
        .unwrap();
    db.pragma_update(None, "user_version", 1).unwrap();
    db.execute(
        "ATTACH DATABASE ?1 AS seed",
        [seed.join(STATE).to_str().unwrap()],
    )
    .unwrap();
    for table in [
        "roots",
        "notes",
        "drafts",
        "batches",
        "items",
        "operations",
        "applied",
        "local_state",
    ] {
        db.execute(
            &format!("INSERT INTO main.{table} SELECT * FROM seed.{table}"),
            [],
        )
        .unwrap();
    }
    db.execute(
        "INSERT INTO main.images SELECT vault_id,path,note_id,version,origin FROM seed.images",
        [],
    )
    .unwrap();
}

fn checked(path: &Path, version: i32) -> Connection {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let number = |key| {
        db.pragma_query_value(None, key, |r| r.get::<_, i32>(0))
            .unwrap()
    };
    assert_eq!(number("application_id"), 0x4c445653);
    assert_eq!(number("user_version"), version);
    assert_eq!(
        db.pragma_query_value(None, "integrity_check", |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert!(!db
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .exists([])
        .unwrap());
    assert!(!db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'search_*'")
        .unwrap()
        .exists([])
        .unwrap());
    db
}

fn v1_snapshots(state: &Path) -> Vec<PathBuf> {
    fs::read_dir(state)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("state-v1-")
        })
        .collect()
}

fn restore_copy(backup: &Path, empty: &Path) -> Vault {
    fs::create_dir(empty).unwrap();
    fs::copy(backup, empty.join(STATE)).unwrap();
    Vault::open(empty).unwrap()
}

#[test]
fn v1_snapshot_precedes_upgrade_and_v2_restore_keeps_pending_work() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let seed = dir.join("seed");
    let root = dir.join("笔记");
    let state = dir.join("library");
    let sample = Sample::create(&seed, &root);
    v1_fixture(&state, &seed);
    checked(&state.join(STATE), 1);
    assert!(v1_snapshots(&state).is_empty());

    let app = Vault::open(&state).unwrap();
    sample.verify(&app);
    checked(&state.join(STATE), 2);
    let snapshots = v1_snapshots(&state);
    assert_eq!(snapshots.len(), 1);
    let old = &snapshots[0];
    checked(old, 1);
    // A post-upgrade record must appear only in the new backup.
    let position = json!({"noteId":sample.target.info.id,"line":2});
    app.put_json(StateArea::Workspace, "position", &position)
        .unwrap();
    let backup = dir.join("after.sqlite3");
    app.backup_state(&backup).unwrap();
    let newer = json!({"noteId":sample.source.info.id,"line":1});
    app.put_json(StateArea::Workspace, "position", &newer)
        .unwrap();
    assert_eq!(app.backup_state(&backup).unwrap_err().code, "alreadyExists");
    checked(&backup, 2);
    drop(app);

    // Re-migrate a copy. Opening the actual snapshot here would upgrade it.
    let remigrated = restore_copy(old, &dir.join("before"));
    sample.verify(&remigrated);
    assert_eq!(
        remigrated
            .get_json(StateArea::Workspace, "position")
            .unwrap(),
        None
    );
    drop(remigrated);

    let restored = restore_copy(&backup, &dir.join("after"));
    sample.verify(&restored);
    assert_eq!(
        restored.get_json(StateArea::Workspace, "position").unwrap(),
        Some(position)
    );
    assert_eq!(
        restored
            .confirm(ConfirmRequest {
                preview_id: sample.partial.preview_id.clone(),
                version: sample.partial.version.clone(),
                selected: vec!["link".into(), "map".into()],
                operation_id: sample.partial.operation_id.clone(),
            })
            .unwrap(),
        sample.partial
    );
    sample.verify(&restored);
    drop(restored);
    let current = Vault::open(&state).unwrap();
    sample.verify(&current);
    assert_eq!(
        current.get_json(StateArea::Workspace, "position").unwrap(),
        Some(newer)
    );
    assert_eq!(v1_snapshots(&state), snapshots);
    checked(old, 1);
}

fn rebuild(path: &Path, app: &Vault, sample: &Sample) {
    let id = &sample.target.info.vault_id;
    let mut index = SearchIndex::open(path).unwrap();
    let docs: Vec<_> = app
        .scan(id)
        .unwrap()
        .notes
        .into_iter()
        .map(|info| Document {
            text: app.read_note(id, &info.id).unwrap().content,
            vault_id: info.vault_id,
            doc_id: info.id,
            path: info.path,
            revision: info.version,
        })
        .collect();
    index.rebuild(&docs).unwrap();
    index.check_integrity().unwrap();
}

fn verify_index(path: &Path, sample: &Sample) {
    let id = &sample.target.info.vault_id;
    let index = SearchIndex::open(path).unwrap();
    assert_eq!(index.document_count().unwrap(), 2);
    let query = SearchQuery::new("木星条纹", [id]);
    assert!(matches!(
        index.search_cancellable(&query, &AtomicBool::new(true)),
        Err(lifedesk_search::Error::Cancelled)
    ));
    let hits = index.search(&query).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].doc_id, sample.target.info.id);
    assert_eq!(hits[0].revision, sample.target.info.version);
    let links = index.backlinks(id, &sample.target.info.path).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].doc_id, sample.source.info.id);
    assert_eq!(links[0].revision, sample.source.info.version);
}

fn copy_notes<'a>(sample: &'a Sample, from: &Path, to: &Path) -> [&'a str; 3] {
    for name in ["图册", "attachments"] {
        fs::create_dir(to.join(name)).unwrap();
    }
    let paths = [
        sample.target.info.path.as_str(),
        sample.source.info.path.as_str(),
        sample.image.path.as_str(),
    ];
    for path in paths {
        assert!(!to.join(path).exists());
        fs::copy(from.join(path), to.join(path)).unwrap();
    }
    paths
}

#[test]
fn loss_of_index_does_not_change_restored_files_or_durable_state() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let root = dir.join("笔记");
    let state = dir.join("library");
    let sample = Sample::create(&state, &root);
    let backup = dir.join("backup.sqlite3");
    Vault::open(state).unwrap().backup_state(&backup).unwrap();

    // Keep the registered directory itself. Move this sample's files aside
    // and use separate copies for recovery. Never overwrite any file.
    let originals = dir.join("originals");
    fs::create_dir(&originals).unwrap();
    for name in ["图册", "attachments", "目录.md"] {
        fs::rename(root.join(name), originals.join(name)).unwrap();
    }
    let paths = copy_notes(&sample, &originals, &root);
    let restored = dir.join("restored");
    let app = restore_copy(&backup, &restored);
    let index = restored.join("search.sqlite3");
    assert!(!index.exists());
    rebuild(&index, &app, &sample);
    verify_index(&index, &sample);
    sample.verify(&app);
    drop(app);

    let before = fs::read(restored.join(STATE)).unwrap();
    fs::write(&index, b"damaged test index").unwrap();
    assert!(SearchIndex::open(&index).is_err());
    let app = Vault::open(&restored).unwrap();
    sample.verify(&app);
    let candidate = NamedTempFile::new_in(&restored).unwrap();
    rebuild(candidate.path(), &app, &sample);
    verify_index(candidate.path(), &sample);
    candidate.persist(&index).unwrap();
    verify_index(&index, &sample);
    sample.verify(&app);
    drop(app);
    assert_eq!(fs::read(restored.join(STATE)).unwrap(), before);
    for path in paths {
        assert_eq!(
            fs::read(root.join(path)).unwrap(),
            fs::read(originals.join(path)).unwrap()
        );
    }
}

#[test]
fn interrupted_restore_and_cancel_never_replace_an_external_edit() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let root = dir.join("笔记");
    let state = dir.join("library");
    fs::create_dir(&root).unwrap();
    let app = Vault::open(&state).unwrap();
    let id = app.register_root(&root).unwrap().id;
    let note = app.create_note(&id, "记录.md", "原文").unwrap();
    let preview = app.preview(vec![change(&note, "entry", "拟稿")]).unwrap();
    let request = |p: lifedesk_vault::Preview, op: &str| ConfirmRequest {
        preview_id: p.id,
        version: p.version,
        selected: vec!["entry".into()],
        operation_id: op.into(),
    };
    // Prevent the publication checkpoint and its error receipt from committing.
    // The stored batch is genuinely running when we take the backup.
    let db = Connection::open(state.join(STATE)).unwrap();
    db.execute_batch(
        "CREATE TRIGGER interrupt BEFORE UPDATE ON items
        BEGIN SELECT RAISE(ABORT,'interrupt'); END;",
    )
    .unwrap();
    let original = request(preview, "interrupted");
    let error = app.confirm(original.clone()).unwrap_err();
    db.execute_batch("DROP TRIGGER interrupt").unwrap();
    drop(db);
    let batch = error.batch_id.unwrap();
    assert_eq!(app.batch(&batch).unwrap().status, "running");
    let backup = dir.join("interrupted.sqlite3");
    app.backup_state(&backup).unwrap();
    drop(app);

    let path = root.join(&note.info.path);
    assert_eq!(fs::read_to_string(&path).unwrap(), "原文");
    fs::write(&path, "外部修订").unwrap();
    let restored = restore_copy(&backup, &dir.join("restored"));
    let review = restored.batch(&batch).unwrap();
    assert_eq!(review.status, "review");
    assert_eq!(restored.confirm(original).unwrap(), review);
    let pending = restored.recovery_items(&batch).unwrap();
    assert_eq!(pending[0].before.as_deref(), Some("原文"));
    assert_eq!(pending[0].change.content, "拟稿");
    assert_eq!(
        restored
            .preview(vec![pending[0].change.clone()])
            .unwrap_err()
            .code,
        "conflict"
    );
    let disk = restored.read_note(&id, &note.info.id).unwrap();
    let revised = restored
        .preview(vec![change(&disk, "entry", "另一个拟稿")])
        .unwrap();
    restored.discard_preview(&revised.id).unwrap();
    assert_eq!(
        restored
            .confirm(request(revised, "cancelled"))
            .unwrap_err()
            .code,
        "notFound"
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "外部修订");
    assert_eq!(restored.batch(&batch).unwrap(), review);
}

#[test]
fn replacing_a_directory_with_a_copy_does_not_transfer_its_identity() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let root = dir.join("笔记");
    let state = dir.join("library");
    let sample = Sample::create(&state, &root);
    let backup = dir.join("backup.sqlite3");
    Vault::open(state).unwrap().backup_state(&backup).unwrap();
    let original = dir.join("original");
    fs::rename(&root, &original).unwrap();
    fs::create_dir(&root).unwrap();
    let info = &sample.source.info;
    copy_notes(&sample, &original, &root);
    let app = restore_copy(&backup, &dir.join("restored"));
    assert_eq!(
        app.read_note(&info.vault_id, &info.id).unwrap_err().code,
        "unsafePath"
    );
    assert_eq!(app.register_root(&root).unwrap_err().code, "unsafePath");
    assert_eq!(app.list_drafts(&info.vault_id).unwrap(), [sample.draft]);
    assert_eq!(app.batch(&sample.partial.id).unwrap(), sample.partial);
    drop(app);

    let separate = Vault::open(dir.join("files-only")).unwrap();
    let new = separate.register_root(&root).unwrap();
    assert_ne!(new.id, info.vault_id);
    let catalog = separate.scan(&new.id).unwrap();
    assert_eq!(catalog.notes.len(), 2);
    for note in [sample.source, sample.target] {
        let copy = catalog
            .notes
            .iter()
            .find(|entry| entry.path == note.info.path)
            .unwrap();
        assert_ne!(copy.id, note.info.id);
        assert_eq!(
            separate.read_note(&new.id, &copy.id).unwrap().content,
            note.content
        );
    }
    assert_eq!(
        separate.read_image(&new.id, &sample.image.path).unwrap(),
        GIF
    );
    assert!(separate.list_drafts(&new.id).unwrap().is_empty());
    assert!(separate.batches().unwrap().is_empty());
}

#[test]
fn failed_schema_change_leaves_the_old_version_and_snapshot_intact() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let seed = dir.join("seed");
    let state = dir.join("library");
    let sample = Sample::create(&seed, &dir.join("笔记"));
    v1_fixture(&state, &seed);
    let path = state.join(STATE);
    // Force a failure after the first ALTER statements in the migration.
    Connection::open(&path)
        .unwrap()
        .execute_batch("CREATE INDEX pending_publications ON items(position);")
        .unwrap();
    assert_eq!(Vault::open(&state).err().unwrap().code, "state");
    let backups = v1_snapshots(&state);
    assert_eq!(backups.len(), 1);
    for db_path in [&path, &backups[0]] {
        let db = checked(db_path, 1);
        assert_eq!(
            db.prepare("SELECT * FROM images").unwrap().column_count(),
            5
        );
        let text: String = db
            .query_row(
                "SELECT content FROM drafts WHERE note_id=?1",
                [&sample.draft.note_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(text, sample.draft.content);
    }
}

#[test]
fn unrelated_or_newer_database_is_refused_before_migration() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let seed = dir.join("seed");
    let root = dir.join("笔记");
    let sample = Sample::create(&seed, &root);
    for (pragma, value) in [("application_id", 0), ("user_version", 99)] {
        let state = dir.join(pragma);
        v1_fixture(&state, &seed);
        let file = state.join(STATE);
        Connection::open(&file)
            .unwrap()
            .pragma_update(None, pragma, value)
            .unwrap();
        let before = fs::read(&file).unwrap();
        assert_eq!(Vault::open(&state).err().unwrap().code, "state");
        assert_eq!(fs::read(&file).unwrap(), before);
        assert!(v1_snapshots(&state).is_empty());
        sample.verify(&Vault::open(&seed).unwrap());
    }
}
