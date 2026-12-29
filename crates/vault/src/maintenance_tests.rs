use std::cell::Cell;

use super::*;

fn rename(f: &Fixture, note: &NoteSnapshot, name: &str) -> RenamePreview {
    f.app.preview_rename(&f.id, &note.info.id, name).unwrap()
}

fn apply(app: &Vault, p: &RenamePreview) -> BatchResult {
    assert!(p.blockers.is_empty(), "{:?}", p.blockers);
    app.confirm_rename(&p.id, &p.version, &model::new_id().unwrap())
        .unwrap()
}

#[test]
fn five_real_sources_and_self_links_rename_exactly_once_across_restart() {
    let f = Fixture::new();
    f.app.create_directory(&f.id, "day").unwrap();
    let target = f.note("Guide.md", "[self](Guide.md) [other](day/0.md)");
    let original = "[**alias**](../Guide.md \"Guide.md\") [alias][def]\r\n\r\n[def]: <../Guide.md> 'label'\r\n\r\nGuide.md and \x60[code](../Guide.md)\x60\n\n~~~\n[code](../Guide.md)\n~~~";
    for i in 0..5 {
        // Some references are outside the last catalog and search snapshot.
        fs::write(f.root.join(format!("day/{i}.md")), original).unwrap();
    }
    let lookalike = r"\[plain](Guide.md) Guide.md [outside](../Guide.md) [web](https://example.invalid/Guide.md)";
    f.note("examples.md", lookalike);
    let other = f.tmp.path().join("elsewhere");
    fs::create_dir(&other).unwrap();
    fs::write(other.join("other.md"), "[alias](Guide.md)").unwrap();
    f.app.register_root(&other).unwrap();

    let before = f.app.store().unwrap().db.total_changes();
    let p = rename(&f, &target, "New #1.md");
    assert_eq!(p.items.len(), 6);
    assert!(p.items[1..]
        .iter()
        .all(|item| item.changes == 2 && item.after.contains("New%20%231.md")));
    f.app.discard_preview(&p.id).unwrap();
    assert_eq!(
        code(f.app.confirm_rename(&p.id, &p.version, "cancelled")),
        "notFound"
    );
    assert_eq!(f.app.store().unwrap().db.total_changes(), before);
    assert_eq!(f.read("Guide.md"), target.content);
    let p = rename(&f, &target, "New #1.md");
    let batch = apply(&f.app, &p);
    assert_eq!(batch.status, "completed", "{batch:?}");
    assert_eq!(batch.items.len(), 6);
    assert_eq!(batch.items[0].note_id, target.info.id);
    assert_eq!(
        f.read("New #1.md"),
        "[self](New%20%231.md) [other](day/0.md)"
    );
    assert!(!f.root.join("Guide.md").exists());
    let expected = original.replacen("../Guide.md", "../New%20%231.md", 2);
    for i in 0..5 {
        assert_eq!(f.read(&format!("day/{i}.md")), expected);
    }
    assert_eq!(f.read("examples.md"), lookalike);
    assert_eq!(
        fs::read_to_string(other.join("other.md")).unwrap(),
        "[alias](Guide.md)"
    );
    assert!(f.app.recovery_items(&batch.id).unwrap().is_empty());
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    assert_eq!(apply(&app, &p), batch);
    let catalog = app.scan(&f.id).unwrap();
    assert!(catalog
        .notes
        .iter()
        .any(|n| n.id == target.info.id && n.path == "New #1.md"));
    assert_eq!(catalog.notes.len(), 7);
}

#[test]
fn disallow_moves_mixed_roots_collisions_and_unsupported_target_links() {
    let f = Fixture::new();
    let a = f.note("A.md", "source");
    for name in [
        "../B.md",
        "src/new.md",
        "../outside",
        "A.md",
        r"..\note.md",
        "x.txt",
        "CON.md",
        ".md",
        "",
    ] {
        assert!(f.app.preview_rename(&f.id, &a.info.id, name).is_err());
    }
    f.note("b.md", "same");
    f.app.create_directory(&f.id, "dir.md").unwrap();
    for name in ["b.md", "B.md", "dir.md"] {
        let p = rename(&f, &a, name);
        assert!(
            p.blockers.iter().any(|b| b.error.code == "alreadyExists"),
            "{p:?}"
        );
        assert!(f
            .app
            .confirm_rename(&p.id, &p.version, "collision")
            .is_err());
    }
    f.note("blocked.md", "[sec](A.md#section) [[A|x]]");
    let p = rename(&f, &a, "other.md");
    assert!(p.blockers.iter().any(|b| b.error.code == "uncertainLink"));
    assert_eq!(f.read("b.md"), "same");
    assert_eq!(f.read("A.md"), "source");
    let outside = f.tmp.path().join("other");
    fs::create_dir(&outside).unwrap();
    let id = f.app.register_root(outside).unwrap().id;
    assert_eq!(
        code(f.app.preview_rename(&id, &a.info.id, "B.md")),
        "notFound"
    );
}

#[test]
fn case_only_rename_observes_disk_spelling_and_rejects_a_second_inode() {
    let f = Fixture::new();
    let a = f.note("Anchor.md", "body");
    f.note("source.md", "[alias](Anchor.md)");
    if !f.root.join("anchor.md").exists() {
        fs::write(f.root.join("anchor.md"), "unrelated").unwrap();
        assert!(!rename(&f, &a, "anchor.md").blockers.is_empty());
        fs::rename(f.root.join("anchor.md"), f.root.join("spare.txt")).unwrap();
    }
    let result = apply(&f.app, &rename(&f, &a, "anchor.md"));
    assert_eq!(result.status, "completed", "{result:?}");
    let catalog = f.app.scan(&f.id).unwrap();
    assert!(catalog
        .notes
        .iter()
        .any(|n| n.path == "anchor.md" && n.id == a.info.id));
    assert_eq!(f.read("source.md"), "[alias](anchor.md)");
    assert_eq!(f.read("anchor.md"), "body");
}

#[test]
fn drafts_before_and_after_preview_and_occupied_references_block_the_entire_set() {
    let f = Fixture::new();
    let a = f.note("a.md", "body");
    let b = f.note("b.md", "[see](a.md)");
    let c = f.note("c.md", "no ref");
    f.app.put_draft(draft(&c, "tab", "[draft](a.md)")).unwrap();
    f.app.put_draft(draft(&b, "other", "new text")).unwrap();
    let p = rename(&f, &a, "d.md");
    assert_eq!(p.items.iter().filter(|i| i.draft).count(), 2);
    assert!(p.blockers.iter().all(|b| b.error.code == "draftConflict"));
    assert!(f.app.confirm_rename(&p.id, &p.version, "cancel").is_err());
    f.app.discard_draft(&f.id, &c.info.id, "tab").unwrap();
    f.app.discard_draft(&f.id, &b.info.id, "other").unwrap();
    let p = rename(&f, &a, "d.md");
    f.app
        .put_draft(draft(&c, "new-tab", "[new](a.md)"))
        .unwrap();
    let batch = apply(&f.app, &p);
    assert_eq!(batch.status, "blocked");
    assert_eq!(batch.items[0].error.as_ref().unwrap().code, "draftConflict");
    f.app.discard_draft(&f.id, &c.info.id, "new-tab").unwrap();
    let p = rename(&f, &a, "d.md");
    let locked = File::options()
        .read(true)
        .write(true)
        .open(f.root.join("b.md"))
        .unwrap();
    locked.try_lock().unwrap();
    assert!(!rename(&f, &a, "d.md").blockers.is_empty());
    let result = apply(&f.app, &p);
    locked.unlock().unwrap();
    assert_ne!(result.status, "completed");
    assert_eq!(f.read("a.md"), a.content);
    assert_eq!(f.read("b.md"), b.content);
    assert!(!f.root.join("d.md").exists());
}

#[test]
fn replaced_identical_target_changed_or_new_reference_requires_new_confirmation() {
    for change in ["target", "reference", "new", "collision", "bad-encoding"] {
        let f = Fixture::new();
        let a = f.note("A.md", "original");
        f.note("b.md", "[B](A.md)");
        let p = rename(&f, &a, "C.md");
        match change {
            "target" => {
                fs::rename(f.root.join("A.md"), f.root.join("backup.txt")).unwrap();
                fs::write(f.root.join("A.md"), "original").unwrap();
            }
            "reference" => fs::write(f.root.join("b.md"), "[X](A.md)").unwrap(),
            "new" => fs::write(f.root.join("new.md"), "[x](A.md)").unwrap(),
            "collision" => fs::write(f.root.join("C.md"), "outsider").unwrap(),
            _ => fs::write(f.root.join("invalid.md"), [0xffu8]).unwrap(),
        }
        let result = apply(&f.app, &p);
        assert!(
            !result.items.iter().any(|i| i.status == "completed"),
            "{change} {result:?}"
        );
        assert_eq!(f.read("A.md"), "original");
        assert_eq!(
            f.read("b.md"),
            if change == "reference" {
                "[X](A.md)"
            } else {
                "[B](A.md)"
            }
        );
        if change == "collision" {
            assert_eq!(f.read("C.md"), "outsider");
        } else {
            assert!(!f.root.join("C.md").exists());
        }
        assert_eq!(apply(&f.app, &p), result);
    }
}

#[test]
fn late_collision_and_staging_failure_do_not_publish_over_another_file() {
    for point in ["race", "stage"] {
        let f = Fixture::new();
        let a = f.note("old.md", "original");
        let b = f.note("link.md", "[link](old.md)");
        let p = rename(&f, &a, "new.md");
        let name = f.root.join("new.md");
        f.inject(move |event, i| {
            if point == event {
                if event == "race" && i == 0 {
                    fs::write(&name, "competing")?;
                }
                if event == "stage" && i == 1 {
                    return Err(VaultError::space());
                }
            }
            Ok(())
        });
        let batch = apply(&f.app, &p);
        assert!(batch.items.iter().all(|item| item.status != "completed"));
        assert_eq!(f.read("old.md"), a.content);
        assert_eq!(f.read("link.md"), b.content);
        if point == "race" {
            assert_eq!(f.read("new.md"), "competing");
        }
    }
}

#[test]
fn restart_after_case_transfer_self_move_and_partial_publication_never_replays() {
    const POINT: &str = "LIFEDESK_MAINTENANCE_CHILD";
    if let Ok(stop) = std::env::var(POINT) {
        let app = Vault::open("app").unwrap();
        let vault = app.list_vaults().unwrap().remove(0);
        let note = app
            .scan(&vault.id)
            .unwrap()
            .notes
            .into_iter()
            .find(|n| n.path == "Note.md")
            .unwrap();
        let p = app.preview_rename(&vault.id, &note.id, "note.md").unwrap();
        app.store().unwrap().fault = Some(Box::new(move |event, i| {
            if event == stop && (event != "after" || i == 1) {
                std::process::exit(73);
            }
            Ok(())
        }));
        apply(&app, &p);
        panic!("expected to exit before journal checkpoint");
    }
    for point in ["temporary", "moved", "after"] {
        let f = Fixture::new();
        let a = f.note("Note.md", "[self](Note.md)");
        f.note("one.md", "[one](Note.md)");
        f.note("two.md", "[two](Note.md)");
        drop(f.app);
        let output=std::process::Command::new(std::env::current_exe().unwrap())
            .current_dir(f.tmp.path()).env(POINT,point)
            .args(["--exact","tests::maintenance_tests::restart_after_case_transfer_self_move_and_partial_publication_never_replays"])
            .output().unwrap();
        assert_eq!(output.status.code(), Some(73), "{output:?}");
        let app = Vault::open(&f.state).unwrap();
        let batch = app.batches().unwrap().remove(0);
        assert_ne!(batch.status, "completed", "{point}");
        app.scan(&f.id).unwrap();
        let recovery = app.recovery_items(&batch.id).unwrap();
        assert_eq!(recovery.len(), 3);
        assert_eq!(recovery[0].before.as_ref().unwrap(), &a.content);
        let read = |name: &str| fs::read_to_string(f.root.join(name)).unwrap();
        let old_count = ["one.md", "two.md"]
            .iter()
            .filter(|n| read(n).contains("Note.md"))
            .count();
        assert_eq!(old_count, if point == "after" { 1 } else { 2 });
        let p = app.preview_rename_recovery(&batch.id).unwrap();
        assert_eq!(p.items.len(), old_count + 1);
        app.discard_preview(&p.id).unwrap();
        drop(app);
        let app = Vault::open(&f.state).unwrap();
        assert_eq!(app.batch(&batch.id).unwrap(), batch);
        let p = app.preview_rename_recovery(&batch.id).unwrap();
        let repaired = apply(&app, &p);
        assert_eq!(repaired.status, "completed", "{point} {repaired:?}");
        assert_eq!(read("one.md"), "[one](note.md)");
        assert_eq!(read("two.md"), "[two](note.md)");
        let result = app.read_note(&f.id, &a.info.id).unwrap();
        assert_eq!(result.info.path, "note.md");
        assert_eq!(result.content, "[self](note.md)");
        assert_eq!(app.scan(&f.id).unwrap().notes.len(), 3);
    }
}

const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x00\x00\x00;";

struct FakeBin {
    root: PathBuf,
    trash: PathBuf,
    calls: Cell<usize>,
    fail: bool,
}
impl FakeBin {
    fn new(f: &Fixture) -> Self {
        let trash = f.tmp.path().join("fake-bin");
        fs::create_dir(&trash).unwrap();
        Self {
            root: f.root.canonicalize().unwrap(),
            trash,
            calls: Cell::new(0),
            fail: false,
        }
    }
}
impl RecycleBin for FakeBin {
    fn recycle(&self, target: &RecycleTarget<'_>) -> VaultResult<()> {
        assert!(target.path().starts_with(&self.root));
        target.verify()?;
        self.calls.set(self.calls.get() + 1);
        if self.fail {
            return Err(VaultError::new("unavailable", "没有回收站"));
        }
        fs::rename(target.path(), self.trash.join(self.calls.get().to_string()))?;
        Ok(())
    }
}

fn cleanup(app: &Vault, vault: &str) -> CleanupPreview {
    app.preview_image_cleanup(vault).unwrap()
}

fn paths(p: &CleanupPreview) -> Vec<&str> {
    p.candidates.iter().map(|i| i.path.as_str()).collect()
}

fn selection(p: &CleanupPreview, paths: &[&str]) -> ConfirmRequest {
    ConfirmRequest {
        preview_id: p.id.clone(),
        version: p.version.clone(),
        operation_id: model::new_id().unwrap(),
        selected: paths.iter().map(|p| p.to_string()).collect(),
    }
}

fn orphan(f: &Fixture) -> (NoteSnapshot, ImageRef) {
    let a = f.note("pasted.md", "blank");
    let img = f
        .app
        .paste_image(&f.id, &a.info.id, "image/gif", GIF)
        .unwrap();
    let used = f
        .app
        .save_note(save(&a, &format!("![]({})", img.relative_path)))
        .unwrap();
    (f.app.save_note(save(&used, "removed")).unwrap(), img)
}

#[test]
fn fresh_import_registers_referenced_bitmaps_only_and_never_retrofits_unknown_files() {
    let f = Fixture::new();
    let bin = FakeBin::new(&f);
    for dir in ["assets", "sub"] {
        fs::create_dir(f.root.join(dir)).unwrap();
    }
    for name in ["a one.gif", "b.gif", "old.gif", "example.gif", "wiki.gif"] {
        fs::write(f.root.join("assets").join(name), GIF).unwrap();
    }
    fs::write(f.root.join("assets/fake.png"), "not an image").unwrap();
    let text="![one](../assets/a%20one.gif) [download][b]\n\n[b]: ../assets/b.gif\n\n![bad](../assets/fake.png) ![out](../../x.gif) ![[wiki.gif]]\n\n\x60![example](../assets/example.gif)\x60";
    fs::write(f.root.join("sub/n.md"), text).unwrap();
    let report = f.app.register_imported_images(&f.id).unwrap();
    assert_eq!(report.registered, ["assets/a one.gif", "assets/b.gif"]);
    assert!(report.skipped.iter().any(|e| e.path == "assets/fake.png"));
    assert!(cleanup(&f.app, &f.id).candidates.is_empty());
    fs::write(f.root.join("sub/n.md"), "![old](../assets/old.gif)").unwrap();
    assert!(f
        .app
        .register_imported_images(&f.id)
        .unwrap()
        .registered
        .is_empty());
    fs::write(f.root.join("sub/n.md"), "none").unwrap();
    let p = cleanup(&f.app, &f.id);
    assert_eq!(paths(&p), ["assets/a one.gif", "assets/b.gif"]);
    assert!(p
        .candidates
        .iter()
        .all(|i| i.origin == "import" && i.bytes == GIF.len() as u64));
    let request = selection(&p, &["assets/b.gif"]);
    let result = f.app.confirm_image_cleanup(request.clone(), &bin).unwrap();
    assert_eq!(result.items.len(), 1);
    assert_eq!(result.items[0].status, "recycled", "{result:?}");
    assert!(!f.root.join("assets/b.gif").exists());
    for name in ["a one.gif", "old.gif", "example.gif", "wiki.gif"] {
        assert_eq!(fs::read(f.root.join("assets").join(name)).unwrap(), GIF);
    }
    assert_eq!(fs::read(bin.trash.join("1")).unwrap(), GIF);
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    assert_eq!(app.confirm_image_cleanup(request, &bin).unwrap(), result);
    assert_eq!(app.cleanup_history(&f.id).unwrap(), vec![result]);
    assert_eq!(bin.calls.get(), 1);
}

#[test]
fn paste_remains_guarded_until_editor_reports_it_and_other_drafts_release_it() {
    let f = Fixture::new();
    let a = f.note("p.md", "blank");
    let image = f
        .app
        .paste_image(&f.id, &a.info.id, "image/gif", GIF)
        .unwrap();
    let p = cleanup(&f.app, &f.id);
    assert_eq!(p.retained[0].error.code, "draftImage");
    let body = format!("![]({})", image.relative_path);
    f.app.put_draft(draft(&a, "first", &body)).unwrap();
    assert_eq!(cleanup(&f.app, &f.id).retained[0].error.code, "inUse");
    let saved = f.app.save_note(save(&a, &body)).unwrap();
    let removed = f.app.save_note(save(&saved, "")).unwrap();
    assert_eq!(paths(&cleanup(&f.app, &f.id)), [image.path.as_str()]);
    f.app.create_directory(&f.id, "sub").unwrap();
    let b = f.note("sub/b.md", "blank");
    let pending = format!("[copy](../{})", image.path);
    f.app.put_draft(draft(&b, "other", &pending)).unwrap();
    assert!(cleanup(&f.app, &f.id).candidates.is_empty());
    fs::rename(f.root.join("sub/b.md"), f.root.join("outside.txt")).unwrap();
    f.app.scan(&f.id).unwrap();
    assert!(cleanup(&f.app, &f.id).candidates.is_empty());
    f.app.discard_draft(&f.id, &b.info.id, "other").unwrap();
    let proposal = f.app.preview(vec![update(&removed, &body)]).unwrap();
    assert!(cleanup(&f.app, &f.id).candidates.is_empty());
    f.app.discard_preview(&proposal.id).unwrap();
    assert_eq!(paths(&cleanup(&f.app, &f.id)), [image.path.as_str()]);
}

#[test]
fn stale_selection_cancel_wrong_scope_and_empty_selection_never_reach_the_bin() {
    let f = Fixture::new();
    let bin = FakeBin::new(&f);
    let (_, image) = orphan(&f);
    let p = cleanup(&f.app, &f.id);
    for paths in [
        vec![],
        vec!["../../a.gif"],
        vec!["unmanaged.gif"],
        vec![&image.path, &image.path],
    ] {
        let request = selection(&p, &paths);
        assert_eq!(
            code(f.app.confirm_image_cleanup(request, &bin)),
            "invalidInput"
        );
    }
    let request = selection(&p, &[&image.path]);
    let mut stale = request.clone();
    stale.version = "invalid".into();
    assert_eq!(
        code(f.app.confirm_image_cleanup(stale, &bin)),
        "invalidInput"
    );
    f.app.discard_preview(&p.id).unwrap();
    assert!(f.app.confirm_image_cleanup(request, &bin).is_err());
    let p = cleanup(&f.app, &f.id);
    let request = selection(&p, &[&image.path]);
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    assert_eq!(code(app.confirm_image_cleanup(request, &bin)), "notFound");
    assert_eq!(bin.calls.get(), 0);
    assert_eq!(app.read_image(&f.id, &image.path).unwrap(), GIF);
}

#[test]
fn confirmation_rechecks_disk_drafts_replacement_and_read_failures() {
    for event in [
        "disk",
        "draft",
        "same-bytes",
        "changed",
        "unreadable",
        "late",
        "busy",
    ] {
        let f = Fixture::new();
        let (a, image) = orphan(&f);
        let bin = FakeBin::new(&f);
        let p = cleanup(&f.app, &f.id);
        let request = selection(&p, &[&image.path]);
        let body = format!("![]({})", image.path);
        let path = f.root.join(&image.path);
        let mut lock = None;
        match event {
            "disk" => fs::write(f.root.join("external.md"), body).unwrap(),
            "draft" => f.app.put_draft(draft(&a, "late", &body)).unwrap(),
            "same-bytes" => {
                fs::rename(&path, f.root.join("earlier.gif")).unwrap();
                fs::write(&path, GIF).unwrap();
            }
            "changed" => fs::write(&path, b"GIF87a123456789;").unwrap(),
            "unreadable" => fs::write(f.root.join("unknown.md"), [0xffu8]).unwrap(),
            "busy" => {
                let file = File::options().read(true).write(true).open(&path).unwrap();
                file.try_lock().unwrap();
                lock = Some(file);
            }
            _ => {
                let file = f.root.join("late.md");
                f.inject(move |e, _| {
                    if e == "claimed" {
                        fs::write(&file, &body)?;
                    }
                    Ok(())
                });
            }
        }
        let result = f.app.confirm_image_cleanup(request, &bin).unwrap();
        if let Some(file) = lock {
            file.unlock().unwrap();
        }
        assert_eq!(result.items[0].status, "retained", "{event} {result:?}");
        assert_eq!(bin.calls.get(), 0, "{event}");
        assert!(path.is_file(), "{event}");
    }
}

#[test]
fn ambiguous_names_protect_just_the_relevant_files_but_unreadable_notes_stop_this_root() {
    let f = Fixture::new();
    let bin = FakeBin::new(&f);
    fs::create_dir(f.root.join("a")).unwrap();
    fs::create_dir(f.root.join("b")).unwrap();
    let files = ["a/x.gif", "b/x.gif", "other.gif"];
    for p in files {
        fs::write(f.root.join(p), GIF).unwrap();
    }
    fs::write(
        f.root.join("src.md"),
        "![a](a/x.gif) ![b](b/x.gif) ![c](other.gif)",
    )
    .unwrap();
    assert_eq!(
        f.app.register_imported_images(&f.id).unwrap().registered,
        files
    );
    fs::write(f.root.join("src.md"), "![cut](bad x.gif) ![[x.gif|200]]").unwrap();
    let p = cleanup(&f.app, &f.id);
    assert_eq!(paths(&p), ["other.gif"]);
    assert_eq!(p.retained.len(), 2);
    fs::write(f.root.join("unknown.md"), [0xff]).unwrap();
    let blocked = cleanup(&f.app, &f.id);
    assert!(!blocked.blockers.is_empty());
    assert!(blocked.candidates.is_empty());
    fs::write(f.root.join("unknown.md"), "").unwrap();
    let result = f
        .app
        .confirm_image_cleanup(selection(&p, &["other.gif"]), &bin)
        .unwrap();
    assert_eq!(result.items[0].status, "recycled", "{result:?}");
    assert!(f.root.join("a/x.gif").is_file());
    assert!(f.root.join("b/x.gif").is_file());
}

#[test]
fn rejected_or_interrupted_writes_pin_both_before_and_proposed_images_after_reopen() {
    let f = Fixture::new();
    let (a, image) = orphan(&f);
    let second = f
        .app
        .paste_image(&f.id, &a.info.id, "image/gif", GIF)
        .unwrap();
    let a = f
        .app
        .save_note(save(&a, &format!("![]({})", second.path)))
        .unwrap();
    let p = f
        .app
        .preview(vec![update(&a, &format!("![]({})", image.path))])
        .unwrap();
    f.inject(|event, _| {
        if event == "before" {
            Err(VaultError::space())
        } else {
            Ok(())
        }
    });
    assert_eq!(f.app.confirm(confirm(&p)).unwrap().status, "blocked");
    fs::write(f.root.join("pasted.md"), "external").unwrap();
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    let p = cleanup(&app, &f.id);
    assert!(p.candidates.is_empty());
    assert_eq!(p.retained.len(), 2);
    assert!(p.retained.iter().all(|r| r.error.code == "inUse"));
}

#[test]
fn unavailable_bin_restores_exact_file_and_does_not_retry_on_replay() {
    let f = Fixture::new();
    let (_, image) = orphan(&f);
    let mut bin = FakeBin::new(&f);
    bin.fail = true;
    let path = f.root.join(&image.path);
    let original = platform::identity(&File::open(&path).unwrap()).unwrap();
    let p = cleanup(&f.app, &f.id);
    let request = selection(&p, &[&image.path]);
    let result = f.app.confirm_image_cleanup(request.clone(), &bin).unwrap();
    assert_eq!(result.items[0].status, "retained", "{result:?}");
    assert_eq!(
        platform::identity(&File::open(&path).unwrap()).unwrap(),
        original
    );
    assert_eq!(fs::read(&path).unwrap(), GIF);
    bin.fail = false;
    assert_eq!(f.app.confirm_image_cleanup(request, &bin).unwrap(), result);
    assert_eq!(bin.calls.get(), 1);
    assert!(path.exists());
}

#[test]
fn failed_recycling_never_overwrites_a_new_original_and_recovery_requires_the_right_path() {
    let f = Fixture::new();
    let (_, image) = orphan(&f);
    let bin = FakeBin::new(&f);
    let p = cleanup(&f.app, &f.id);
    let dest = f.root.join(&image.path);
    let collision = dest.clone();
    f.inject(move |event, _| {
        if event == "claimed" {
            fs::write(&collision, "competing")?;
        }
        Ok(())
    });
    let result = f
        .app
        .confirm_image_cleanup(selection(&p, &[&image.path]), &bin)
        .unwrap();
    assert_eq!(result.items[0].status, "review");
    assert_eq!(bin.calls.get(), 0);
    drop(f.app);
    let app = Vault::open(&f.state).unwrap();
    assert_eq!(app.cleanup_history(&f.id).unwrap()[0], result);
    assert!(app
        .restore_interrupted_image(&result.id, "../wrong.gif")
        .is_err());
    assert!(app
        .restore_interrupted_image(&result.id, &image.path)
        .is_err());
    assert_eq!(fs::read(&dest).unwrap(), b"competing");
    fs::rename(&dest, f.root.join("competing.txt")).unwrap();
    app.restore_interrupted_image(&result.id, &image.path)
        .unwrap();
    assert_eq!(fs::read(&dest).unwrap(), GIF);
    assert_eq!(
        app.cleanup_history(&f.id).unwrap()[0].items[0].status,
        "retained"
    );
}

#[cfg(unix)]
#[test]
fn linked_image_or_swapped_parent_never_moves_an_external_file() {
    use std::os::unix::fs::symlink;
    for mode in ["image", "directory", "hardlink"] {
        let f = Fixture::new();
        let (_, image) = orphan(&f);
        let bin = FakeBin::new(&f);
        let p = cleanup(&f.app, &f.id);
        let outside = f.tmp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        let external = outside.join(maintenance::leaf(&image.path));
        fs::write(&external, GIF).unwrap();
        let path = f.root.join(&image.path);
        match mode {
            "image" => {
                fs::rename(&path, f.tmp.path().join("source.gif")).unwrap();
                symlink(&external, &path).unwrap();
            }
            "directory" => {
                fs::rename(path.parent().unwrap(), f.tmp.path().join("first")).unwrap();
                symlink(outside, path.parent().unwrap()).unwrap();
            }
            _ => fs::hard_link(&path, f.tmp.path().join("other-name.gif")).unwrap(),
        }
        let result = f
            .app
            .confirm_image_cleanup(selection(&p, &[&image.path]), &bin)
            .unwrap();
        assert_eq!(result.items[0].status, "retained");
        assert_eq!(bin.calls.get(), 0);
        assert_eq!(fs::read(&external).unwrap(), GIF);
    }
}

#[test]
fn v1_backup_can_be_opened_in_isolation_and_legacy_images_are_never_adopted() {
    use rusqlite::{params, Connection};
    let f = Fixture::new();
    let vault = f.id;
    let original = f.app.create_note(&vault, "a.md", "body").unwrap();
    f.app.put_draft(draft(&original, "tab", "held")).unwrap();
    f.app
        .put_json(StateArea::Projects, "first", &json!({"label":"example"}))
        .unwrap();
    let legacy = f.tmp.path().join("legacy");
    fs::create_dir(&legacy).unwrap();
    let db_path = legacy.join("state.sqlite3");
    let db = Connection::open(&db_path).unwrap();
    db.execute_batch(include_str!("schema.sql")).unwrap();
    db.pragma_update(None, "application_id", 0x4c445653)
        .unwrap();
    db.pragma_update(None, "user_version", 1).unwrap();
    // The v1 schema and real identities are populated from this test's
    // isolated root. No production state or credentials enter the fixture.
    db.execute(
        "ATTACH DATABASE ?1 AS src",
        [f.state.join("state.sqlite3").to_str().unwrap()],
    )
    .unwrap();
    for table in [
        "roots",
        "notes",
        "drafts",
        "local_state",
        "batches",
        "items",
        "operations",
    ] {
        db.execute(
            &format!("INSERT INTO {table} SELECT * FROM src.{table}"),
            [],
        )
        .unwrap();
    }
    fs::write(f.root.join("unknown.gif"), GIF).unwrap();
    db.execute("INSERT INTO images(vault_id,path,note_id,version,origin) VALUES (?1,'unknown.gif',?2,?3,'paste')",
        params![vault,original.info.id,model::hash(GIF)]).unwrap();
    drop(db);
    drop(f.app);
    let app = Vault::open(&legacy).unwrap();
    let backups = || {
        fs::read_dir(&legacy)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("state-v1-"))
            .map(|e| e.path())
            .collect::<Vec<_>>()
    };
    assert_eq!(backups().len(), 1);
    let backup = backups().remove(0);
    let version = |p: &Path| {
        Connection::open(p)
            .unwrap()
            .pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))
            .unwrap()
    };
    assert_eq!(version(&backup), 1);
    assert_eq!(version(&db_path), 2);
    assert_eq!(app.read_note(&vault, &original.info.id).unwrap(), original);
    assert_eq!(app.batches().unwrap().len(), 1);
    assert_eq!(app.list_drafts(&vault).unwrap()[0].content, "held");
    assert_eq!(
        app.get_json(StateArea::Projects, "first").unwrap().unwrap()["label"],
        "example"
    );
    assert!(app
        .register_imported_images(&vault)
        .unwrap()
        .registered
        .is_empty());
    assert!(cleanup(&app, &vault).candidates.is_empty());
    let copy = f.tmp.path().join("restore");
    fs::create_dir(&copy).unwrap();
    fs::copy(&backup, copy.join("state.sqlite3")).unwrap();
    drop(app);
    let restored = Vault::open(&copy).unwrap();
    assert_eq!(restored.list_drafts(&vault).unwrap()[0].content, "held");
    assert_eq!(restored.read_image(&vault, "unknown.gif").unwrap(), GIF);
    drop(restored);
    drop(Vault::open(&legacy).unwrap());
    assert_eq!(backups().len(), 1);
}

#[test]
fn interrupted_recycle_claim_is_recoverable_only_after_an_explicit_restore() {
    const CHILD: &str = "LIFEDESK_TEST_IMAGE_CLAIM";
    if std::env::var_os(CHILD).is_some() {
        let app = Vault::open("app").unwrap();
        let vault = app.list_vaults().unwrap().remove(0);
        let p = cleanup(&app, &vault.id);
        app.store().unwrap().fault = Some(Box::new(|event, _| {
            if event == "claimed" {
                std::process::exit(74);
            }
            Ok(())
        }));
        let bin = FakeBin {
            root: PathBuf::from(vault.root),
            trash: PathBuf::from("fake-bin"),
            calls: Cell::new(0),
            fail: true,
        };
        app.confirm_image_cleanup(selection(&p, &paths(&p)), &bin)
            .unwrap();
        panic!("expected termination while the claim was pending");
    }
    let f = Fixture::new();
    let (_, image) = orphan(&f);
    drop(f.app);
    let output=std::process::Command::new(std::env::current_exe().unwrap())
        .current_dir(f.tmp.path()).env(CHILD,"1")
        .args(["--exact","tests::maintenance_tests::interrupted_recycle_claim_is_recoverable_only_after_an_explicit_restore"])
        .output().unwrap();
    assert_eq!(output.status.code(), Some(74), "{output:?}");
    let app = Vault::open(&f.state).unwrap();
    let entry = app.cleanup_history(&f.id).unwrap().remove(0);
    assert_eq!(entry.items[0].status, "review");
    assert!(!f.root.join(&image.path).exists());
    assert!(cleanup(&app, &f.id).candidates.is_empty());
    app.restore_interrupted_image(&entry.id, &image.path)
        .unwrap();
    assert_eq!(app.read_image(&f.id, &image.path).unwrap(), GIF);
    assert_eq!(paths(&cleanup(&app, &f.id)), [image.path.as_str()]);
}

#[test]
fn new_inbound_during_staging_blocks_and_after_publication_requires_fresh_review() {
    for point in ["stage", "after"] {
        let f = Fixture::new();
        let a = f.note("origin.md", "body");
        f.note("one.md", "[one](origin.md)");
        let preview = rename(&f, &a, "new.md");
        let extra = f.root.join("extra.md");
        f.inject(move |event, pos| {
            if event == point && pos == 1 {
                fs::write(&extra, "[extra](origin.md)")?;
            }
            Ok(())
        });
        let result = apply(&f.app, &preview);
        assert_ne!(result.status, "completed", "{point} {result:?}");
        if point == "stage" {
            assert_eq!(f.read("origin.md"), "body");
            assert_eq!(f.read("one.md"), "[one](origin.md)");
        } else {
            assert_eq!(f.read("new.md"), "body");
            assert_eq!(f.read("one.md"), "[one](new.md)");
        }
        assert_eq!(f.read("extra.md"), "[extra](origin.md)");
        f.app.store().unwrap().fault = None;
        let retry = f.app.preview_rename_recovery(&result.id).unwrap();
        let batch = apply(&f.app, &retry);
        assert_eq!(batch.status, "completed", "{batch:?}");
        assert_eq!(f.read("extra.md"), "[extra](new.md)");
        assert_eq!(f.read("one.md"), "[one](new.md)");
        assert!(f.app.recovery_items(&result.id).unwrap().is_empty());
        assert!(!fs::read_dir(&f.root)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with(".lifedesk-")));
    }
}

#[cfg(unix)]
#[test]
fn displaced_external_reference_is_reviewable_and_its_image_is_pinned() {
    let f = Fixture::new();
    let (_, img) = orphan(&f);
    let a = f.note("origin.md", "body");
    f.note("link.md", "[old](origin.md)");
    let p = rename(&f, &a, "new.md");
    let path = f.root.join("link.md");
    let competing = format!("![kept]({})", img.path);
    let text = competing.clone();
    f.inject(move |event, pos| {
        if event == "race" && pos == 1 {
            fs::write(&path, &text)?;
        }
        Ok(())
    });
    let result = apply(&f.app, &p);
    assert_eq!(result.status, "partial", "{result:?}");
    let disputed = &result.items[1];
    assert_eq!(disputed.status, "review");
    assert_eq!(
        f.app.recovery_copy(&result.id, &disputed.id).unwrap(),
        Some(competing.clone())
    );
    assert!(cleanup(&f.app, &f.id).candidates.is_empty());
    let retry = f.app.preview_rename_recovery(&result.id).unwrap();
    let _ = apply(&f.app, &retry);
    assert_eq!(
        f.app.recovery_copy(&result.id, &disputed.id).unwrap(),
        Some(competing)
    );
    assert!(cleanup(&f.app, &f.id).candidates.is_empty());
}

#[cfg(unix)]
#[test]
fn renamed_parent_or_linked_note_never_redirects_a_rename() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    f.app.create_directory(&f.id, "inside").unwrap();
    let a = f.note("inside/origin.md", "real");
    f.note("link.md", "[target](inside/origin.md)");
    let outside = f.tmp.path().join("elsewhere");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("origin.md"), "private").unwrap();
    let p = rename(&f, &a, "new.md");
    fs::rename(f.root.join("inside"), f.tmp.path().join("saved")).unwrap();
    symlink(&outside, f.root.join("inside")).unwrap();
    let result = apply(&f.app, &p);
    assert_ne!(result.status, "completed");
    assert_eq!(
        fs::read_to_string(outside.join("origin.md")).unwrap(),
        "private"
    );
    assert!(!outside.join("new.md").exists());
    assert_eq!(f.read("link.md"), "[target](inside/origin.md)");
}

#[test]
fn competing_ordinary_preview_cannot_publish_a_stale_reference_after_rename() {
    let f = Fixture::new();
    let a = f.note("a.md", "body");
    let p = rename(&f, &a, "b.md");
    let future = f
        .app
        .preview(vec![f.create("future.md", "[link](a.md)")])
        .unwrap();
    let result = apply(&f.app, &p);
    assert_eq!(result.status, "blocked");
    assert_eq!(
        result.items[0].error.as_ref().unwrap().code,
        "pendingPreview"
    );
    assert_eq!(f.read("a.md"), "body");
    f.app.discard_preview(&future.id).unwrap();
    let p = f.app.preview_rename_recovery(&result.id).unwrap();
    assert_eq!(apply(&f.app, &p).status, "completed");
}

#[test]
fn metadata_and_a_reference_appearing_inside_recycle_are_reported() {
    struct LateBin(FakeBin);
    impl RecycleBin for LateBin {
        fn recycle(&self, target: &RecycleTarget<'_>) -> VaultResult<()> {
            self.0.recycle(target)?;
            fs::write(self.0.root.join("external.md"), "![x](old.gif)")?;
            Ok(())
        }
    }
    let f = Fixture::new();
    let bin = LateBin(FakeBin::new(&f));
    fs::write(f.root.join("old.gif"), GIF).unwrap();
    fs::write(f.root.join("a.md"), "![x](old.gif)").unwrap();
    f.app.register_imported_images(&f.id).unwrap();
    fs::write(f.root.join("a.md"), "---\ncover: old.gif\n---\n").unwrap();
    assert!(cleanup(&f.app, &f.id).candidates.is_empty());
    fs::write(f.root.join("a.md"), "no cover").unwrap();
    let p = cleanup(&f.app, &f.id);
    let result = f
        .app
        .confirm_image_cleanup(selection(&p, &["old.gif"]), &bin)
        .unwrap();
    let item = &result.items[0];
    assert_eq!(item.status, "review");
    assert_eq!(item.error.as_ref().unwrap().code, "lateReference");
    assert!(item.recycle_name.as_ref().unwrap().ends_with("-old.gif"));
    assert_eq!(fs::read(bin.0.trash.join("1")).unwrap(), GIF);
    assert_eq!(bin.0.calls.get(), 1);
}

#[test]
fn cleanup_limits_changes_to_the_selected_root_and_rejects_duplicate_confirmations() {
    let f = Fixture::new();
    let other = f.tmp.path().join("other-root");
    fs::create_dir(&other).unwrap();
    let other_id = f.app.register_root(&other).unwrap().id;
    for (root, id) in [(&f.root, &f.id), (&other, &other_id)] {
        fs::write(root.join("a.gif"), GIF).unwrap();
        fs::write(root.join("n.md"), "![](a.gif)").unwrap();
        f.app.register_imported_images(id).unwrap();
        fs::write(root.join("n.md"), "none").unwrap();
    }
    let bin = FakeBin::new(&f);
    let p = cleanup(&f.app, &f.id);
    let mut request = selection(&p, &["a.gif"]);
    let mut duplicate = request.clone();
    duplicate.selected.push("a.gif".into());
    assert_eq!(
        code(f.app.confirm_image_cleanup(duplicate, &bin)),
        "invalidInput"
    );
    assert_eq!(
        f.app
            .confirm_image_cleanup(request.clone(), &bin)
            .unwrap()
            .items[0]
            .status,
        "recycled"
    );
    request.selected = vec!["other.gif".into()];
    assert_eq!(
        code(f.app.confirm_image_cleanup(request, &bin)),
        "operationConflict"
    );
    assert_eq!(bin.calls.get(), 1);
    assert_eq!(fs::read(other.join("a.gif")).unwrap(), GIF);
    assert!(f.app.cleanup_history(&other_id).unwrap().is_empty());
}
