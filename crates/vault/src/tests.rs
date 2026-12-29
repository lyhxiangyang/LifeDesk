use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    sync::Arc,
};

use serde_json::json;
use tempfile::{tempdir, TempDir};

use crate::*;

pub(crate) type Fault = Box<dyn Fn(&str, usize) -> VaultResult<()> + Send>;

struct Fixture {
    app: Vault,
    id: String,
    root: PathBuf,
    state: PathBuf,
    tmp: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempdir().unwrap();
        let state = tmp.path().join("app");
        let root = tmp.path().join("notes");
        fs::create_dir(&root).unwrap();
        let app = Vault::open(&state).unwrap();
        let id = app.register_root(&root).unwrap().id;
        Self {
            app,
            id,
            root,
            state,
            tmp,
        }
    }

    fn note(&self, path: &str, content: &str) -> NoteSnapshot {
        self.app.create_note(&self.id, path, content).unwrap()
    }

    fn read(&self, path: &str) -> String {
        fs::read_to_string(self.root.join(path)).unwrap()
    }

    fn inject(&self, fault: impl Fn(&str, usize) -> VaultResult<()> + Send + 'static) {
        self.app.store().unwrap().fault = Some(Box::new(fault));
    }

    fn create(&self, path: &str, text: &str) -> Change {
        Change {
            id: path.into(),
            vault_id: self.id.clone(),
            note_id: None,
            path: path.into(),
            base_version: None,
            content: text.into(),
            depends_on: Vec::new(),
            source_version: None,
        }
    }
}

fn save(note: &NoteSnapshot, text: &str) -> SaveRequest {
    SaveRequest {
        vault_id: note.info.vault_id.clone(),
        note_id: note.info.id.clone(),
        tab_id: "first".into(),
        base_version: note.info.version.clone(),
        content: text.into(),
        operation_id: model::new_id().unwrap(),
    }
}

fn draft(note: &NoteSnapshot, tab: &str, text: &str) -> Draft {
    Draft {
        vault_id: note.info.vault_id.clone(),
        note_id: note.info.id.clone(),
        tab_id: tab.into(),
        base_version: note.info.version.clone(),
        content: text.into(),
        paused: false,
    }
}

fn update(note: &NoteSnapshot, text: &str) -> Change {
    Change {
        id: note.info.path.clone(),
        vault_id: note.info.vault_id.clone(),
        note_id: Some(note.info.id.clone()),
        path: note.info.path.clone(),
        base_version: Some(note.info.version.clone()),
        content: text.into(),
        depends_on: Vec::new(),
        source_version: None,
    }
}

fn confirm(preview: &Preview) -> ConfirmRequest {
    ConfirmRequest {
        preview_id: preview.id.clone(),
        version: preview.version.clone(),
        selected: preview.items.iter().map(|p| p.change.id.clone()).collect(),
        operation_id: model::new_id().unwrap(),
    }
}

fn code<T: std::fmt::Debug>(value: VaultResult<T>) -> String {
    value.unwrap_err().code
}

#[test]
fn multi_root_catalog_survives_restart_and_index_loss() {
    let f = Fixture::new();
    let second = f.tmp.path().join("other");
    fs::create_dir(&second).unwrap();
    let other = f.app.register_root(&second).unwrap();
    assert_eq!(f.app.register_root(&f.root).unwrap().id, f.id);
    f.app.create_directory(&f.id, "资料").unwrap();
    let note = f.note("资料/计划.md", "\u{feff}# 初稿\r\n");
    let external = second.join("计划.md");
    fs::write(&external, "another").unwrap();
    let catalog = f.app.scan(&f.id).unwrap();
    assert_eq!(catalog.directories, ["资料"]);
    assert_eq!(catalog.notes, std::slice::from_ref(&note.info));
    assert_eq!(f.app.scan(&other.id).unwrap().notes.len(), 1);
    assert_eq!(code(f.app.read_note(&other.id, &note.info.id)), "notFound");
    f.app.put_draft(draft(&note, "first", "待续")).unwrap();
    f.app
        .put_json(
            StateArea::Schedule,
            "task",
            &json!({"name":"Plan","done":false}),
        )
        .unwrap();
    let index = f.state.join("index.sqlite3");
    fs::write(&index, b"independent disposable index").unwrap();
    drop(f.app);
    fs::remove_file(index).unwrap();
    let app = Vault::open(&f.state).unwrap();
    assert_eq!(app.list_vaults().unwrap().len(), 2);
    assert_eq!(
        app.scan(&f.id).unwrap().notes,
        std::slice::from_ref(&note.info)
    );
    assert_eq!(app.read_note(&f.id, &note.info.id).unwrap(), note);
    assert_eq!(app.list_drafts(&f.id).unwrap()[0].content, "待续");
    assert_eq!(
        app.get_json(StateArea::Schedule, "task").unwrap().unwrap()["name"],
        "Plan"
    );
}

#[test]
fn manual_save_deduplicates_and_never_replays_over_a_later_edit() {
    let f = Fixture::new();
    let note = f.note("A.md", "one");
    let request = save(&note, "one two");
    let result = f.app.save_note(request.clone()).unwrap();
    assert_eq!(result.info.id, note.info.id);
    assert_ne!(result.info.version, note.info.version);
    assert!(f.app.list_drafts(&f.id).unwrap().is_empty());
    f.app.put_draft(draft(&result, "first", "three")).unwrap();
    assert_eq!(f.app.save_note(request.clone()).unwrap(), result);
    assert_eq!(f.app.list_drafts(&f.id).unwrap()[0].content, "three");
    fs::write(f.root.join("A.md"), "outside").unwrap();
    assert_eq!(code(f.app.save_note(request.clone())), "conflict");
    let changed = SaveRequest {
        content: "other".into(),
        ..request
    };
    assert_eq!(code(f.app.save_note(changed)), "operationConflict");
    assert_eq!(f.read("A.md"), "outside");
}

#[test]
fn equal_length_with_restored_timestamp_pauses_draft_until_explicit_review() {
    let f = Fixture::new();
    let note = f.note("A.md", "原始");
    let path = f.root.join("A.md");
    let when = path.metadata().unwrap().modified().unwrap();
    fs::write(&path, "外部").unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(when)
        .unwrap();
    assert_eq!(code(f.app.save_note(save(&note, "我的"))), "conflict");
    f.app.put_draft(draft(&note, "first", "我的新稿")).unwrap();
    assert_eq!(f.read("A.md"), "外部");
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    let drafts = app.list_drafts(&f.id).unwrap();
    assert_eq!(drafts.len(), 1);
    assert!(drafts[0].paused);
    assert_eq!(drafts[0].content, "我的新稿");
    assert_eq!(
        code(app.resume_draft(&f.id, &note.info.id, "first", &note.info.version)),
        "conflict"
    );
    let disk = app.read_note(&f.id, &note.info.id).unwrap();
    app.resume_draft(&f.id, &note.info.id, "first", &disk.info.version)
        .unwrap();
    app.save_note(save(&disk, "外部 + 我的新稿")).unwrap();
    assert!(app.list_drafts(&f.id).unwrap().is_empty());
}

#[test]
fn shared_service_rejects_other_tab_drafts() {
    fn shareable<T: Send + Sync>() {}
    shareable::<Arc<Vault>>();
    let f = Fixture::new();
    let a = f.note("A.md", "old");
    let b = f.note("B.md", "old");
    let preview = f
        .app
        .preview(vec![update(&a, "changed"), update(&b, "changed")])
        .unwrap();
    f.app.put_draft(draft(&b, "second", "draft")).unwrap();
    let result = f.app.confirm(confirm(&preview)).unwrap();
    assert_eq!(result.status, "blocked");
    assert!(result
        .items
        .iter()
        .any(|i| i.error.as_ref().is_some_and(|e| e.code == "draftConflict")));
    assert_eq!(code(f.app.save_note(save(&b, "mine"))), "draftConflict");
    assert_eq!(f.app.list_drafts(&f.id).unwrap().len(), 2);
    assert_eq!(f.read("A.md"), "old");
    assert_eq!(f.read("B.md"), "old");
}

#[test]
fn serde_contract_is_camel_case() {
    let f = Fixture::new();
    let note = f.note("one.md", "hello");
    let json = serde_json::to_value(&note).unwrap();
    assert_eq!(json["info"]["vaultId"], f.id);
    assert_eq!(json["info"]["readOnly"], false);
    let preview = f.app.preview(vec![update(&note, "edited")]).unwrap();
    let json = serde_json::to_value(&preview).unwrap();
    assert_eq!(json["items"][0]["change"]["baseVersion"], note.info.version);
    let result = f.app.confirm(confirm(&preview)).unwrap();
    let json = serde_json::to_value(result).unwrap();
    assert_eq!(json["items"][0]["status"], "completed");
    assert_eq!(json["items"][0]["noteId"], note.info.id);
    assert_eq!(json["previewId"], preview.id);
}
#[test]
fn selected_only_dependency_order_and_preview_consumption() {
    let f = Fixture::new();
    let note = f.note("parent.md", "old");
    let mut parent = update(&note, "[target](target.md)");
    parent.depends_on = vec!["target.md".into()];
    let preview = f
        .app
        .preview(vec![
            parent,
            f.create("target.md", "target"),
            f.create("other.md", "not selected"),
        ])
        .unwrap();
    let mut request = confirm(&preview);
    request.selected.clear();
    assert_eq!(code(f.app.confirm(request.clone())), "invalidInput");
    request.selected.push("parent.md".into());
    assert_eq!(code(f.app.confirm(request.clone())), "dependency");
    assert!(!f.root.join("target.md").exists());
    assert_eq!(f.read("parent.md"), "old");
    request.selected.push("target.md".into());
    let bad = ConfirmRequest {
        version: "older".into(),
        ..request.clone()
    };
    assert_eq!(code(f.app.confirm(bad)), "invalidInput");
    let batch = f.app.confirm(request.clone()).unwrap();
    assert_eq!(batch.status, "completed");
    assert_eq!(batch.items[0].path, "target.md");
    assert_eq!(batch.items[1].path, "parent.md");
    assert!(!f.root.join("other.md").exists());
    assert!(f.app.recovery_items(&batch.id).unwrap().is_empty());
    assert_eq!(f.app.confirm(request.clone()).unwrap(), batch);
    request.selected.reverse();
    request.operation_id = model::new_id().unwrap();
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    assert_eq!(app.confirm(request.clone()).unwrap(), batch);
    request.selected.push("other.md".into());
    assert_eq!(code(app.confirm(request)), "operationConflict");
    assert!(!f.root.join("other.md").exists());
}

#[test]
fn cyclic_dependency_and_mismatched_targets_do_not_write() {
    let f = Fixture::new();
    let mut a = f.create("a.md", "a");
    let mut b = f.create("b.md", "b");
    a.depends_on = vec!["b.md".into()];
    b.depends_on = vec!["a.md".into()];
    let p = f.app.preview(vec![a, b]).unwrap();
    assert_eq!(code(f.app.confirm(confirm(&p))), "dependency");
    assert!(!f.root.join("a.md").exists());
    let a = f.note("a.md", "a");
    let _b = f.note("b.md", "b");
    let mut wrong = update(&a, "wrong");
    wrong.path = "b.md".into();
    assert_eq!(code(f.app.preview(vec![wrong])), "unsafePath");
    assert_eq!(f.read("b.md"), "b");
}

#[test]
fn one_source_revision_is_applied_once_per_target() {
    let f = Fixture::new();
    let a = f.note("a.md", "a");
    let b = f.note("b.md", "b");
    let propose = |note: &NoteSnapshot| {
        let mut c = update(note, &format!("{} + supplement", note.content));
        c.source_version = Some("decision-1:v2".into());
        f.app.preview(vec![c]).unwrap()
    };
    let p = propose(&a);
    assert_eq!(f.app.confirm(confirm(&p)).unwrap().status, "completed");
    let a = f.app.read_note(&f.id, &a.info.id).unwrap();
    let duplicate = f.app.confirm(confirm(&propose(&a))).unwrap();
    assert_eq!(duplicate.status, "blocked");
    assert_eq!(
        duplicate.items[0].error.as_ref().unwrap().code,
        "alreadyApplied"
    );
    assert_eq!(f.read("a.md"), "a + supplement");
    assert_eq!(
        f.app.confirm(confirm(&propose(&b))).unwrap().status,
        "completed"
    );
    assert_eq!(f.read("b.md"), "b + supplement");
}

#[test]
fn stale_target_during_preview_holds_entire_batch_and_retains_proposals() {
    let f = Fixture::new();
    let a = f.note("first.md", "old");
    let b = f.note("second.md", "old");
    let p = f
        .app
        .preview(vec![update(&a, "new"), update(&b, "new")])
        .unwrap();
    fs::write(f.root.join("second.md"), "ext").unwrap();
    let batch = f.app.confirm(confirm(&p)).unwrap();
    assert_eq!(batch.status, "review");
    assert_eq!(f.read("first.md"), "old");
    assert_eq!(f.read("second.md"), "ext");
    let recovery = f.app.recovery_items(&batch.id).unwrap();
    assert_eq!(recovery.len(), 2);
    assert_eq!(recovery[0].before.as_deref(), Some("old"));
    assert_eq!(recovery[0].change.content, "new");
}

#[test]
fn space_exhaustion_precedes_any_publication() {
    let f = Fixture::new();
    let a = f.note("first.md", "old");
    let b = f.note("second.md", "old");
    f.inject(|event, i| {
        if event == "stage" && i == 1 {
            return Err(std::io::Error::from(std::io::ErrorKind::StorageFull).into());
        }
        Ok(())
    });
    let p = f
        .app
        .preview(vec![update(&a, "new"), update(&b, "new")])
        .unwrap();
    let req = confirm(&p);
    let batch = f.app.confirm(req.clone()).unwrap();
    assert_eq!(batch.status, "blocked");
    assert_eq!(batch.items[1].error.as_ref().unwrap().code, "noSpace");
    assert_eq!(f.read("first.md"), "old");
    assert_eq!(f.read("second.md"), "old");
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    assert_eq!(app.confirm(req).unwrap(), batch);
    assert_eq!(fs::read_to_string(f.root.join("second.md")).unwrap(), "old");
}

#[test]
fn file_lock_is_a_visible_hold_and_release_does_not_retry() {
    let f = Fixture::new();
    let a = f.note("held.md", "old");
    let preview = f.app.preview(vec![update(&a, "new")]).unwrap();
    let file = File::options()
        .read(true)
        .write(true)
        .open(f.root.join("held.md"))
        .unwrap();
    let lock = FileLock::try_acquire(file).unwrap();
    #[cfg(unix)]
    let _duplicate = lock.file.try_clone().unwrap();
    let req = confirm(&preview);
    let batch = f.app.confirm(req.clone()).unwrap();
    assert_ne!(batch.status, "completed");
    assert_eq!(batch.items[0].error.as_ref().unwrap().code, "busy");
    drop(lock);
    assert_eq!(f.app.confirm(req).unwrap(), batch);
    assert_eq!(f.read("held.md"), "old");
    let new_preview = f.app.preview(vec![update(&a, "new")]).unwrap();
    assert_eq!(
        f.app.confirm(confirm(&new_preview)).unwrap().status,
        "completed"
    );
    assert_eq!(f.read("held.md"), "new");
}

#[test]
fn dropping_vault_releases_the_instance_lock_even_with_a_duplicate_handle() {
    let f = Fixture::new();
    // Model a child temporarily sharing the open file during process creation.
    let duplicate = f.app.store().unwrap()._instance.file.try_clone().unwrap();
    assert_eq!(Vault::open(&f.state).err().unwrap().code, "busy");

    drop(f.app);
    let reopened = Vault::open(&f.state).unwrap();
    drop(duplicate);
    assert_eq!(Vault::open(&f.state).err().unwrap().code, "busy");
    drop(reopened);
    Vault::open(&f.state).unwrap();
}

#[test]
fn partial_failure_stops_before_remaining_items_and_restart_does_not_retry() {
    let f = Fixture::new();
    f.inject(|event, i| {
        if event == "before" && i == 1 {
            return Err(VaultError::busy());
        }
        Ok(())
    });
    let p = f
        .app
        .preview(vec![
            f.create("a.md", "a"),
            f.create("b.md", "b"),
            f.create("c.md", "c"),
        ])
        .unwrap();
    let request = confirm(&p);
    let batch = f.app.confirm(request.clone()).unwrap();
    assert_eq!(batch.status, "partial");
    assert_eq!(
        batch
            .items
            .iter()
            .map(|i| i.status.as_str())
            .collect::<Vec<_>>(),
        ["completed", "pending", "pending"]
    );
    assert_eq!(f.read("a.md"), "a");
    let published = f.root.join("a.md");
    let modified = published.metadata().unwrap().modified().unwrap();
    assert!(!f.root.join("b.md").exists());
    assert!(!f.root.join("c.md").exists());
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    assert_eq!(app.confirm(request).unwrap(), batch);
    assert_eq!(app.batch(&batch.id).unwrap(), batch);
    assert_eq!(app.recovery_items(&batch.id).unwrap().len(), 2);
    assert_eq!(fs::read_to_string(&published).unwrap(), "a");
    assert_eq!(published.metadata().unwrap().modified().unwrap(), modified);
    assert!(!f.root.join("b.md").exists());
    assert!(!f.root.join("c.md").exists());
}

#[test]
fn collision_after_last_check_does_not_replace_unexpected_new_file() {
    let f = Fixture::new();
    let path = f.root.join("target.md");
    f.inject(move |event, _| {
        if event == "race" {
            fs::write(&path, "rival")?;
        }
        Ok(())
    });
    let p = f
        .app
        .preview(vec![f.create("target.md", "proposed")])
        .unwrap();
    let batch = f.app.confirm(confirm(&p)).unwrap();
    assert_eq!(batch.status, "review");
    assert_eq!(batch.items[0].error.as_ref().unwrap().code, "alreadyExists");
    assert_eq!(f.read("target.md"), "rival");
}

#[cfg(unix)]
#[test]
fn external_edit_between_recheck_and_exchange_preserves_conflicting_inode() {
    let f = Fixture::new();
    let a = f.note("a.md", "old");
    let path = f.root.join("a.md");
    f.inject(move |event, _| {
        if event == "race" {
            fs::write(&path, "outside")?;
        }
        Ok(())
    });
    let error = f.app.save_note(save(&a, "new")).unwrap_err();
    let batch = f.app.batch(&error.batch_id.unwrap()).unwrap();
    assert_eq!(batch.status, "review");
    assert_eq!(
        f.app
            .recovery_copy(&batch.id, &batch.items[0].id)
            .unwrap()
            .as_deref(),
        Some("outside")
    );
    assert!(fs::read_dir(&f.root)
        .unwrap()
        .flatten()
        .any(|e| fs::read_to_string(e.path()).unwrap() == "outside"));
    assert_eq!(f.app.list_drafts(&f.id).unwrap()[0].content, "new");
}

#[cfg(unix)]
#[test]
fn second_check_prevents_overwrite_even_after_staging() {
    let f = Fixture::new();
    let a = f.note("a.md", "old");
    let path = f.root.join("a.md");
    f.inject(move |event, _| {
        if event == "before" {
            fs::write(&path, "ext")?;
        }
        Ok(())
    });
    assert_eq!(code(f.app.save_note(save(&a, "new"))), "conflict");
    assert_eq!(f.read("a.md"), "ext");
}
#[test]
fn interrupted_process_reconciles_old_new_and_unknown_versions() {
    const EVENT: &str = "LIFEDESK_VAULT_TEST_CRASH_POINT";
    if let Ok(stop) = std::env::var(EVENT) {
        let app = Vault::open("app").unwrap();
        let vault = app.list_vaults().unwrap().remove(0);
        let note = app.scan(&vault.id).unwrap().notes.remove(0);
        let disk = app.read_note(&vault.id, &note.id).unwrap();
        app.store().unwrap().fault = Some(Box::new(move |event, _| {
            if event == stop {
                // Terminate the child without running destructors or committing
                // the next journal checkpoint.
                std::process::exit(77);
            }
            Ok(())
        }));
        app.save_note(save(&disk, "published")).unwrap();
        panic!("fault point not reached");
    }
    for (stop, external, expected) in [
        ("before", false, "pending"),
        ("after", false, "completed"),
        ("after", true, "review"),
    ] {
        let f = Fixture::new();
        let original = f.note("a.md", "original");
        drop(f.app);
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .current_dir(f.tmp.path())
            .env(EVENT, stop)
            .args([
                "--exact",
                "tests::interrupted_process_reconciles_old_new_and_unknown_versions",
            ])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(77), "{output:?}");
        if external {
            fs::write(f.root.join("a.md"), "external").unwrap();
        }
        let app = Vault::open(&f.state).unwrap();
        let batch = app.batches().unwrap().remove(0);
        assert_eq!(batch.items[0].status, expected);
        let disk = app.read_note(&f.id, &original.info.id).unwrap();
        let expected_disk = if external {
            "external"
        } else if stop == "after" {
            "published"
        } else {
            "original"
        };
        assert_eq!(disk.content, expected_disk);
        assert_eq!(
            app.list_drafts(&f.id).unwrap().is_empty(),
            expected == "completed"
        );
        assert_eq!(
            app.recovery_items(&batch.id).unwrap().is_empty(),
            expected == "completed"
        );
        drop(app);
        let app = Vault::open(&f.state).unwrap();
        assert_eq!(app.batch(&batch.id).unwrap(), batch);
        assert_eq!(
            app.read_note(&f.id, &original.info.id).unwrap().content,
            expected_disk
        );
    }
}

#[test]
fn paths_are_relative_portable_and_existing_names_never_overwrite() {
    let f = Fixture::new();
    let _note = f.note("Doc.md", "kept");
    for path in [
        "../evil.md",
        "/escape.md",
        "C:/drive.md",
        "a\\b.md",
        "a:b.md",
        "a//b.md",
        ".hidden.md",
        "sub/./bad.md",
        "bad?name.md",
        "NUL.md",
        "lpt1.md",
        "COM¹.md",
        "bad. /bad.md",
        "doc.txt",
        "name.md:stream",
        "..",
        "a\0b.md",
    ] {
        assert_eq!(
            code(f.app.create_note(&f.id, path, "invalid")),
            "unsafePath",
            "{path:?}"
        );
    }
    for duplicate in ["Doc.md", "doc.md"] {
        assert_eq!(
            code(f.app.create_note(&f.id, duplicate, "overwritten")),
            "alreadyExists"
        );
    }
    assert_eq!(
        code(f.app.create_note(&f.id, "missing/leaf.md", "new")),
        "notFound"
    );
    assert_eq!(f.read("Doc.md"), "kept");
    assert_eq!(code(f.app.create_directory(&f.id, "a/..")), "unsafePath");
    f.app.create_directory(&f.id, "a").unwrap();
    assert_eq!(code(f.app.register_root(f.root.join("a"))), "unsafePath");
    assert_eq!(code(f.app.register_root(Path::new("."))), "unsafePath");
}

#[test]
fn replaced_root_or_recreated_document_never_inherits_retired_id() {
    let f = Fixture::new();
    let note = f.note("doc.md", "before");
    fs::rename(f.root.join("doc.md"), f.root.join("renamed.md")).unwrap();
    let renamed = f.app.scan(&f.id).unwrap().notes.remove(0);
    assert_ne!(note.info.id, renamed.id);
    fs::write(f.root.join("doc.md"), "new work").unwrap();
    let catalog = f.app.scan(&f.id).unwrap();
    assert!(!catalog.notes.iter().any(|i| i.id == note.info.id));
    assert!(f.app.save_note(save(&note, "wrong")).is_err());
    let drafts = f.app.list_drafts(&f.id).unwrap();
    assert_eq!(drafts[0].note_id, note.info.id);
    assert!(drafts[0].paused);
    assert_eq!(f.read("doc.md"), "new work");
    fs::rename(&f.root, f.tmp.path().join("relocated")).unwrap();
    fs::create_dir(&f.root).unwrap();
    fs::write(f.root.join("renamed.md"), "other").unwrap();
    assert_eq!(code(f.app.read_note(&f.id, &renamed.id)), "unsafePath");
    assert_eq!(code(f.app.register_root(&f.root)), "unsafePath");
    assert_eq!(f.read("renamed.md"), "other");
}

#[cfg(unix)]
#[test]
fn symlinks_hardlinks_and_parent_swap_do_not_escape() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    let outside = f.tmp.path().join("external");
    fs::create_dir(&outside).unwrap();
    let target = outside.join("n.md");
    fs::write(&target, "external").unwrap();
    symlink(&outside, f.root.join("portal")).unwrap();
    symlink(&target, f.root.join("link.md")).unwrap();
    fs::hard_link(&target, f.root.join("hard.md")).unwrap();
    assert_eq!(
        code(f.app.register_root(f.root.join("portal"))),
        "unsafePath"
    );
    assert_eq!(
        code(f.app.create_note(&f.id, "portal/e.md", "bad")),
        "unsafePath"
    );
    let scan = f.app.scan(&f.id).unwrap();
    assert!(scan.notes.is_empty());
    assert_eq!(scan.skipped.len(), 3);
    f.app.create_directory(&f.id, "safe").unwrap();
    let a = f.note("safe/n.md", "old");
    let p = f.app.preview(vec![update(&a, "bad")]).unwrap();
    fs::rename(f.root.join("safe"), f.root.join("moved")).unwrap();
    symlink(&outside, f.root.join("safe")).unwrap();
    assert_ne!(f.app.confirm(confirm(&p)).unwrap().status, "completed");
    assert_eq!(fs::read_to_string(target).unwrap(), "external");
    assert_eq!(f.read("moved/n.md"), "old");
    assert!(!outside.join("e.md").exists());
}

#[cfg(windows)]
#[test]
fn rejects_windows_junctions() {
    let f = Fixture::new();
    fs::create_dir(f.tmp.path().join("outside")).unwrap();
    let result = std::process::Command::new("cmd.exe")
        .current_dir(f.tmp.path())
        .args(["/C", "mklink", "/J", r"notes\portal", "outside"])
        .status()
        .unwrap();
    assert!(result.success());
    assert_eq!(
        code(f.app.create_note(&f.id, "portal/escape.md", "bad")),
        "unsafePath"
    );
    assert!(!f.tmp.path().join("outside").join("escape.md").exists());
}

#[test]
fn oversized_files_and_unknown_encoding_are_skipped_without_truncation() {
    let f = Fixture::new();
    let note = f.note("a.md", "small");
    let len = paths::MAX_BYTES as u64 + 1;
    File::options()
        .write(true)
        .open(f.root.join("a.md"))
        .unwrap()
        .set_len(len)
        .unwrap();
    File::create(f.root.join("fake.png"))
        .unwrap()
        .set_len(len)
        .unwrap();
    fs::write(f.root.join("binary.md"), [0xff, 0x00, 0xfe]).unwrap();
    let mut dir = f.root.clone();
    for _ in 0..paths::MAX_DEPTH {
        dir.push("x");
    }
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("deep.md"), "deep").unwrap();
    let catalog = f.app.scan(&f.id).unwrap();
    assert!(catalog.notes.is_empty());
    assert_eq!(catalog.skipped.len(), 3);
    assert_eq!(code(f.app.read_note(&f.id, &note.info.id)), "tooLarge");
    assert_eq!(code(f.app.read_image(&f.id, "fake.png")), "tooLarge");
    assert_eq!(code(f.app.save_note(save(&note, "replace"))), "tooLarge");
    assert_eq!(f.root.join("a.md").metadata().unwrap().len(), len);
}

#[test]
fn read_only_preflight_retains_draft_and_note() {
    let f = Fixture::new();
    let a = f.note("a.md", "before");
    let path = f.root.join("a.md");
    let perms = path.metadata().unwrap().permissions();
    let mut readonly = perms.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&path, readonly).unwrap();
    assert!(f.app.read_note(&f.id, &a.info.id).unwrap().info.read_only);
    assert_eq!(code(f.app.save_note(save(&a, "after"))), "readOnly");
    assert_eq!(f.read("a.md"), "before");
    assert_eq!(f.app.list_drafts(&f.id).unwrap()[0].content, "after");
    fs::set_permissions(path, perms).unwrap();
}
#[test]
fn pasted_images_are_unique_stay_in_library_and_cannot_read_note_bytes() {
    // A 1 x 1 transparent PNG.
    let png: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 4,
        0, 0, 0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 100, 248, 15, 0, 1, 5,
        1, 1, 39, 24, 227, 102, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];
    let f = Fixture::new();
    f.app.create_directory(&f.id, "sub").unwrap();
    let a = f.note("sub/a.md", "before");
    let id = &a.info.id;
    let image = f.app.paste_image(&f.id, id, "image/png", png).unwrap();
    let another = f.app.paste_image(&f.id, id, "image/png", png).unwrap();
    assert_ne!(image.path, another.path);
    assert!(image.relative_path.starts_with("../attachments/"));
    assert_eq!(f.app.read_image(&f.id, &image.path).unwrap(), png);
    assert_eq!(
        f.app
            .read_note_image(&f.id, id, &image.relative_path)
            .unwrap(),
        png
    );
    assert_eq!(
        code(f.app.paste_image(&f.id, id, "image/png", b"not an image")),
        "invalidInput"
    );
    assert_eq!(
        code(f.app.paste_image(&f.id, id, "image/jpeg", png)),
        "invalidInput"
    );
    assert_eq!(code(f.app.read_image(&f.id, "sub/a.md")), "unsafePath");
    assert_eq!(
        code(f.app.read_note_image(&f.id, id, "../../outside.png")),
        "unsafePath"
    );
    assert_eq!(code(f.app.read_note_image(&f.id, id, "a.md")), "unsafePath");
    fs::write(f.root.join("fake.png"), b"# Markdown").unwrap();
    assert_eq!(code(f.app.read_image(&f.id, "fake.png")), "invalidInput");
    fs::write(f.root.join("bait.md"), png).unwrap();
    assert_eq!(code(f.app.read_image(&f.id, "bait.md")), "unsafePath");
    assert_eq!(f.read("sub/a.md"), "before");
    let with_image = f
        .app
        .save_note(save(&a, &format!("![]({})", image.relative_path)))
        .unwrap();
    f.app.save_note(save(&with_image, "removed")).unwrap();
    assert_eq!(f.app.read_image(&f.id, &image.path).unwrap(), png);
}

#[test]
fn backup_round_trip_and_missing_state_fail_closed() {
    let f = Fixture::new();
    let a = f.note("a.md", "before");
    f.app.put_draft(draft(&a, "first", "mine")).unwrap();
    f.app
        .put_json(StateArea::Schedule, "same", &json!(["plan"]))
        .unwrap();
    f.app
        .put_json(StateArea::Projects, "same", &json!({"title":"project"}))
        .unwrap();
    assert_eq!(
        f.app.list_json(StateArea::Projects).unwrap()[0].value["title"],
        "project"
    );
    assert_eq!(
        f.app
            .get_json(StateArea::Schedule, "same")
            .unwrap()
            .unwrap()[0],
        "plan"
    );
    for value in [
        json!([{"api_Key":"sample"}]),
        json!({"auth":{"password":"sample"}}),
        json!({"accessToken":"sample"}),
    ] {
        assert_eq!(
            code(f.app.put_json(StateArea::Preferences, "model", &value)),
            "invalidInput"
        );
    }
    assert!(f
        .app
        .get_json(StateArea::Preferences, "model")
        .unwrap()
        .is_none());
    f.app
        .put_json(
            StateArea::Preferences,
            "model",
            &json!({"credentialId":"ref"}),
        )
        .unwrap();
    let backup = f.tmp.path().join("copy.sqlite3");
    f.app.backup_state(&backup).unwrap();
    assert_eq!(code(f.app.backup_state(&backup)), "alreadyExists");
    assert_eq!(
        code(f.app.backup_state(f.root.join("outside.md"))),
        "unsafePath"
    );
    assert_eq!(Vault::open(&f.state).err().unwrap().code, "busy");
    f.app.delete_json(StateArea::Projects, "same").unwrap();
    assert!(f
        .app
        .get_json(StateArea::Projects, "same")
        .unwrap()
        .is_none());
    drop(f.app);
    fs::remove_file(f.state.join("state.sqlite3")).unwrap();
    assert_eq!(Vault::open(&f.state).err().unwrap().code, "state");
    assert!(!f.state.join("state.sqlite3").exists());
    let isolated = f.tmp.path().join("restore");
    fs::create_dir(&isolated).unwrap();
    fs::copy(backup, isolated.join("state.sqlite3")).unwrap();
    let restored = Vault::open(&isolated).unwrap();
    assert_eq!(restored.read_note(&f.id, &a.info.id).unwrap(), a);
    assert_eq!(restored.list_drafts(&f.id).unwrap()[0].content, "mine");
    assert_eq!(
        restored.list_json(StateArea::Projects).unwrap()[0].value["title"],
        "project"
    );
    assert_eq!(restored.batches().unwrap().len(), 1);
}

#[test]
fn corrupt_or_unsupported_database_is_not_reinitialized() {
    let f = Fixture::new();
    drop(f.app);
    let path = f.state.join("state.sqlite3");
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection.pragma_update(None, "user_version", 999).unwrap();
    drop(connection);
    assert!(Vault::open(&f.state).is_err());
    fs::write(&path, "corrupt").unwrap();
    assert!(Vault::open(&f.state).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "corrupt");
}

#[test]
fn unchanged_reads_and_scans_do_not_rewrite_sqlite_or_markdown() {
    let f = Fixture::new();
    let a = f.note("a.md", "before");
    let prior = f.app.store().unwrap().db.total_changes();
    for _ in 0..3 {
        assert_eq!(f.app.read_note(&f.id, &a.info.id).unwrap(), a);
        assert_eq!(
            f.app.scan(&f.id).unwrap().notes,
            std::slice::from_ref(&a.info)
        );
    }
    assert_eq!(f.app.store().unwrap().db.total_changes(), prior);
    let modified = f.root.join("a.md").metadata().unwrap().modified().unwrap();
    f.app.save_note(save(&a, "before")).unwrap();
    assert_eq!(
        modified,
        f.root.join("a.md").metadata().unwrap().modified().unwrap()
    );
}
#[test]
#[ignore = "Creates ten thousand temporary files for an explicit performance check"]
fn ten_thousand_note_scan_and_incremental_reads() {
    let f = Fixture::new();
    for folder in 0..100 {
        let path = f.root.join(format!("folder-{folder:03}"));
        fs::create_dir(&path).unwrap();
        for i in 0..100 {
            fs::write(
                path.join(format!("note-{i:03}.md")),
                format!("# 计划 {folder} / {i}\n\n复核里程碑，核对资料。\n"),
            )
            .unwrap();
        }
    }
    let start = std::time::Instant::now();
    let first = f.app.scan(&f.id).unwrap();
    let initial = start.elapsed();
    assert_eq!(first.notes.len(), 10_000);
    let changes = f.app.store().unwrap().db.total_changes();
    let start = std::time::Instant::now();
    let second = f.app.scan(&f.id).unwrap();
    let rescan = start.elapsed();
    assert_eq!(first.notes, second.notes);
    let start = std::time::Instant::now();
    for note in second.notes {
        let snapshot = f.app.read_note(&f.id, &note.id).unwrap();
        assert_eq!(snapshot.info, note);
    }
    let read = start.elapsed();
    assert_eq!(f.app.store().unwrap().db.total_changes(), changes);
    eprintln!("10k notes, initial scan {initial:?}, unchanged scan {rescan:?}, reads {read:?}");
}
#[test]
fn earlier_completed_note_is_rechecked_when_a_later_step_fails() {
    let f = Fixture::new();
    let path = f.root.join("a.md");
    f.inject(move |event, position| {
        if event == "before" && position == 1 {
            fs::write(&path, "competing change")?;
            return Err(VaultError::busy());
        }
        Ok(())
    });
    let p = f
        .app
        .preview(vec![f.create("a.md", "a"), f.create("b.md", "b")])
        .unwrap();
    let batch = f.app.confirm(confirm(&p)).unwrap();
    assert_eq!(batch.items[0].status, "review");
    assert_eq!(batch.items[1].status, "pending");
    assert_eq!(
        f.app.recovery_items(&batch.id).unwrap()[0].change.content,
        "a"
    );
    assert_eq!(f.read("a.md"), "competing change");
    assert!(!f.root.join("b.md").exists());
}

#[test]
fn same_preview_confirmed_from_two_threads_reuses_the_persisted_batch() {
    let f = Fixture::new();
    let p = f.app.preview(vec![f.create("a.md", "one")]).unwrap();
    let shared = Arc::new(f.app);
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let app = shared.clone();
            let request = confirm(&p);
            std::thread::spawn(move || app.confirm(request).unwrap())
        })
        .collect();
    let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(results[0], results[1]);
    assert_eq!(shared.batches().unwrap().len(), 1);
    assert_eq!(fs::read_to_string(f.root.join("a.md")).unwrap(), "one");
}
#[test]
fn case_only_external_rename_retires_the_old_spelling() {
    let f = Fixture::new();
    let a = f.note("Entry.md", "same");
    fs::rename(f.root.join("Entry.md"), f.root.join("entry.md")).unwrap();
    let notes = f.app.scan(&f.id).unwrap().notes;
    assert_eq!(notes.len(), 1);
    assert_ne!(notes[0].id, a.info.id);
    assert_eq!(code(f.app.read_note(&f.id, &a.info.id)), "notFound");
}

#[test]
fn all_selected_conflicts_are_reported_before_staging() {
    let f = Fixture::new();
    let a = f.note("a.md", "old");
    let b = f.note("b.md", "old");
    let p = f
        .app
        .preview(vec![update(&a, "new"), update(&b, "new")])
        .unwrap();
    f.app.put_draft(draft(&a, "second", "draft")).unwrap();
    fs::write(f.root.join("b.md"), "ext").unwrap();
    let batch = f.app.confirm(confirm(&p)).unwrap();
    let errors: std::collections::HashSet<_> = batch
        .items
        .iter()
        .filter_map(|i| i.error.as_ref().map(|e| e.code.as_str()))
        .collect();
    assert_eq!(
        errors,
        std::collections::HashSet::from(["draftConflict", "conflict"])
    );
    assert_eq!(fs::read_dir(&f.root).unwrap().count(), 2);
    assert_eq!(f.read("a.md"), "old");
    assert_eq!(f.read("b.md"), "ext");
}

#[path = "maintenance_tests.rs"]
mod maintenance_tests;
