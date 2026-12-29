//! Exercise the production host with picker replies from a temporary project.
//! Only test doubles ever receive a recyclable file.
use super::*;
use lifedesk_importer::{ImportError, ImportPhase};
use lifedesk_vault::{RecycleBin, RecycleTarget, StateArea};
use std::{path::Path, sync::atomic::Ordering};

const GIF: &[u8] = b"GIF89a\x01\0\x01\0\0\0\0;";

struct NoRecycle;
impl RecycleBin for NoRecycle {
    fn recycle(&self, _: &RecycleTarget<'_>) -> VaultResult<()> {
        panic!("unconfirmed image reached a recycle service");
    }
}

struct TemporaryBin(PathBuf);
impl RecycleBin for TemporaryBin {
    fn recycle(&self, target: &RecycleTarget<'_>) -> VaultResult<()> {
        target.verify()?;
        let dest = self.0.join(target.path().file_name().unwrap());
        assert!(!dest.exists());
        fs::rename(target.path(), dest)?;
        Ok(())
    }
}

fn operation(app: &Desktop, command: Value) -> VaultResult<Value> {
    Ok(app.operation(command, &NoRecycle)?.deserialize()?)
}

fn run(app: &Desktop, command: Value) -> Value {
    operation(app, command).unwrap()
}

fn plan(name: &str) -> Value {
    json!({"action":"planImport", "folderName":name})
}

fn copy(preview: &Value) -> Value {
    json!({"action":"executeImport", "planId":preview["id"]})
}

fn import(app: &Desktop, command: Value, choices: &[&Path]) -> Result<Value, ImportError> {
    let mut choices = choices.iter();
    app.run_import(
        command,
        &AtomicBool::new(false),
        |_| Ok(choices.next().map(|p| p.to_path_buf())),
        |_| {},
    )
    .map(|r| json!(r))
}

fn rename(vault: &Value, note: &Value, name: &str) -> Value {
    json!({"action":"previewRename","vaultId":vault,"noteId":note,"newName":name})
}

fn rename_selected(preview: &Value, op: &str) -> Value {
    json!({"action":"confirmRename","previewId":preview["id"],"version":preview["version"],"operationId":op})
}

fn cleanup(vault: &Value) -> Value {
    json!({"action":"previewImageCleanup","vaultId":vault})
}

fn selected(preview: &Value, images: &[&str], op: &str) -> Value {
    json!({"action":"confirmImageCleanup","previewId":preview["id"],"version":preview["version"],
           "operationId":op,"selected":images})
}

fn discard(app: &Desktop, preview: &Value) {
    ok(
        app,
        json!({"action":"discardPreview","previewId":preview["id"]}),
    );
}

fn reports(app: &Desktop) -> Value {
    run(app, json!({"action":"importReports"}))
}

#[test]
fn imports_a_mounted_project_then_resolves_searches_and_renames_only_the_independent_copy() {
    let (f, app) = Fixture::open();
    let project = f.file("");
    let original = "导航 [[Guide|入口]] · [[未收录样例甲]]\n![图](assets/图%20片.gif)\n[外链](https://example.invalid/private)";
    fs::create_dir(f.file("assets")).unwrap();
    fs::write(f.file("assets/图 片.gif"), GIF).unwrap();
    fs::write(f.file("assets/unused.gif"), GIF).unwrap();
    fs::write(f.file("Guide.md"), "星河样本").unwrap();
    fs::write(f.file("Index.md"), original).unwrap();
    fs::create_dir(f.file(".cache")).unwrap();
    fs::write(f.file(".cache/private"), "忽略内容").unwrap();
    for i in 1..=4 {
        fs::write(f.file(&format!("ref{i}.md")), "[别名](Guide.md)").unwrap();
    }
    f.scan(&app);
    let source_version = fs::metadata(&project).unwrap().modified().unwrap();
    let dest = f.root.join("工作副本");
    let preview = import(&app, plan("工作副本"), &[&project, &f.root]).unwrap();
    assert_eq!(preview["sourceName"], "音符");
    assert_eq!(preview["folderName"], "工作副本");
    assert_eq!(preview["report"]["summary"]["copiedFiles"], 0);
    assert_eq!(preview["report"]["summary"]["convertedLinks"], 1);
    assert_eq!(preview["report"]["summary"]["skipped"], 1);
    assert!(!dest.exists());
    assert_eq!(reports(&app), json!([]));

    let mut phases = Vec::new();
    let reply = app
        .run_import(
            copy(&preview),
            &AtomicBool::new(false),
            |_| unreachable!(),
            |event| {
                if phases.last() != Some(&event.phase) {
                    phases.push(event.phase);
                    assert_eq!(
                        app.register(&f.root, Some("竞争")).unwrap_err().code,
                        "busy"
                    );
                }
            },
        )
        .unwrap();
    assert_eq!(
        phases,
        [ImportPhase::Copy, ImportPhase::Verify, ImportPhase::Publish]
    );
    let result = json!(reply);
    assert_eq!(result["report"]["summary"]["copiedFiles"], 8);
    assert_eq!(result["report"]["summary"]["notes"], 6);
    assert_eq!(result["warnings"], json!([]));
    assert_eq!(result["destination"], preview["destination"]);
    assert_eq!(
        result["report"]["diagnostics"],
        preview["report"]["diagnostics"]
    );
    let diagnostics = result["report"]["diagnostics"].as_array().unwrap();
    assert!(diagnostics
        .iter()
        .all(|d| !Path::new(d["path"].as_str().unwrap()).is_absolute()));
    for reason in ["private", "missing", "external"] {
        assert!(diagnostics.iter().any(|item| item["reason"] == reason));
    }
    assert_eq!(result["destination"], result["vault"]["root"]);
    let vault = &result["vault"]["id"];
    assert_ne!(vault, &f.vault);
    assert_eq!(
        ok(&app, json!({"action":"listVaults"}))
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        import(&app, copy(&preview), &[]).unwrap_err().code,
        "alreadyImported"
    );
    assert_eq!(
        import(&app, plan("工作副本"), &[&project, &f.root])
            .unwrap_err()
            .code,
        "alreadyExists"
    );
    assert_eq!(reports(&app), json!([result]));
    let stored = json!(app.storage.vault.list_json(StateArea::Imports).unwrap()).to_string();
    for sensitive in [
        "音符",
        "未收录样例甲",
        "星河样本",
        "example.invalid",
        "忽略内容",
    ] {
        assert!(!stored.contains(sensitive));
    }
    assert_eq!(
        failed(&app, json!({"action":"list","area":"imports"})).code,
        "permissionDenied"
    );
    assert!(!dest.join(".cache").exists());
    assert_eq!(
        fs::metadata(&project).unwrap().modified().unwrap(),
        source_version
    );
    assert_eq!(fs::read_to_string(f.file("Index.md")).unwrap(), original);
    assert!(!f.root.join("竞争").exists());

    // Disconnect the synthetic source before resolving a single link or image.
    let offline = f.root.join("离线");
    fs::rename(&project, &offline).unwrap();
    let hits = |q: &str| {
        json!(app
            .index
            .search(
                &SearchQuery::new(q, [vault.as_str().unwrap()]),
                &AtomicBool::new(false)
            )
            .unwrap())
    };
    let target = hits("星河样本")[0]["docId"].clone();
    let index = hits("导航")[0]["docId"].clone();
    assert!(target.is_string() && index.is_string());
    let resolve = |href: &str| {
        ok(
            &app,
            json!({"action":"resolveLink","vaultId":vault,"noteId":index,"href":href}),
        )
    };
    let backlinks = || {
        ok(
            &app,
            json!({"action":"backlinks","vaultId":vault,"noteId":target}),
        )
    };
    assert_eq!(resolve("Guide.md")["id"], target);
    assert_eq!(backlinks().as_array().unwrap().len(), 5);
    let image = app.execute(json!({"action":"resolveImage","vaultId":vault,"noteId":index,"relativePath":"assets/图 片.gif"})).unwrap();
    assert!(matches!(image, InvokeResponseBody::Raw(bytes) if bytes == GIF));
    let retained = run(&app, cleanup(vault));
    assert_eq!(retained["candidates"], json!([]));
    assert_eq!(retained["retained"].as_array().unwrap().len(), 1);
    assert_eq!(retained["retained"][0]["path"], "assets/图 片.gif");
    assert_eq!(retained["retained"][0]["error"]["code"], "inUse");
    discard(&app, &retained);

    let request = rename(vault, &target, "guide.md");
    let removed = run(&app, request.clone());
    discard(&app, &removed);
    assert!(operation(&app, rename_selected(&removed, "no")).is_err());
    assert_eq!(hits("星河样本")[0]["path"], "Guide.md");
    let review = run(&app, request);
    assert_eq!(review["blockers"], json!([]));
    assert_eq!(review["items"].as_array().unwrap().len(), 6);
    assert_eq!(
        failed(&app, confirm(&review, &["x"], "bad")).code,
        "invalidInput"
    );
    let accept = rename_selected(&review, "case-change");
    let batch = run(&app, accept.clone());
    assert_eq!(batch["status"], "completed", "{batch}");
    assert_eq!(run(&app, accept), batch);
    assert_eq!(hits("星河样本")[0]["path"], "guide.md");
    assert_eq!(hits("星河样本")[0]["docId"], target);
    assert!(resolve("Guide.md").is_null());
    assert_eq!(resolve("guide.md")["id"], target);
    assert_eq!(backlinks().as_array().unwrap().len(), 5);
    assert!(fs::read_to_string(dest.join("Index.md"))
        .unwrap()
        .contains("[入口](guide.md)"));
    for i in 1..=4 {
        let p = format!("ref{i}.md");
        assert_eq!(
            fs::read_to_string(dest.join(&p)).unwrap(),
            "[别名](guide.md)"
        );
        assert_eq!(
            fs::read_to_string(offline.join(&p)).unwrap(),
            "[别名](Guide.md)"
        );
    }
    assert_eq!(
        fs::read_to_string(offline.join("Index.md")).unwrap(),
        original
    );
    assert_eq!(fs::read(offline.join("assets/图 片.gif")).unwrap(), GIF);
    wait_index(&app);
    drop(app);
    let reopened = Desktop::open(f.data.clone()).unwrap();
    assert_eq!(reports(&reopened), json!([result]));
    assert_eq!(
        import(&reopened, copy(&preview), &[]).unwrap_err().code,
        "alreadyImported"
    );
    assert_eq!(
        run(&reopened, rename_selected(&review, "case-change")),
        batch
    );
    let note = ok(
        &reopened,
        json!({"action":"readNote","vaultId":vault,"noteId":target}),
    );
    assert_eq!(note["info"]["path"], "guide.md");
}

#[test]
fn picker_cancellation_discard_and_windows_names_never_start_a_transfer() {
    let (f, app) = Fixture::open();
    let source = f.file("");
    fs::write(f.file("a.md"), "合成数据").unwrap();
    assert!(import(&app, plan("copy"), &[]).unwrap().is_null());
    assert!(import(&app, plan("copy"), &[&source]).unwrap().is_null());
    let aborted = AtomicBool::new(false);
    let cancelled = app
        .run_import(
            plan("copy"),
            &aborted,
            |_| {
                aborted.store(true, Ordering::Relaxed);
                Ok(Some(source.clone()))
            },
            |_| unreachable!(),
        )
        .err()
        .unwrap();
    assert_eq!(cancelled.code, "cancelled");

    let note = f.scan(&app)["notes"][0]["id"].clone();
    for invalid in [
        "..",
        "../a.md",
        "a.md:stream",
        r"sub\child.md",
        "NUL.md",
        "conout$.md",
        "LPT¹.md",
        "COM0.md",
        "CON .md",
        "a. ",
        "test.",
        "a\n.md",
        ".hidden.md",
        r"C:\temp\file.md",
        r"\\host\share\file.md",
        r"\\?\C:\test.md",
        r"\\.\NUL",
    ] {
        let rejected = app.run_import(
            plan(invalid),
            &AtomicBool::new(false),
            |_| unreachable!(),
            |_| unreachable!(),
        );
        assert_eq!(rejected.err().unwrap().code, "invalidInput");
        assert_eq!(
            operation(&app, rename(&json!(f.vault), &note, invalid))
                .unwrap_err()
                .code,
            "invalidInput"
        );
    }
    let mut forged = plan("copy");
    forged["source"] = json!(source);
    assert_eq!(import(&app, forged, &[]).unwrap_err().code, "invalidInput");
    let outside = f.root.join("outside");
    fs::create_dir(&outside).unwrap();
    for roots in [[&f.data, &outside], [&source, &f.data], [&source, &source]] {
        assert!(import(&app, plan("copy"), &roots.map(PathBuf::as_path)).is_err());
    }
    #[cfg(unix)]
    {
        let link = f.root.join("alias");
        std::os::unix::fs::symlink(&source, &link).unwrap();
        assert_eq!(
            import(&app, plan("copy"), &[&link, &outside])
                .unwrap_err()
                .code,
            "unsafePath"
        );
    }
    let p = import(&app, plan("copy"), &[&source, &outside]).unwrap();
    let mut forged = copy(&p);
    forged["destination"] = json!(f.root);
    assert_eq!(import(&app, forged, &[]).unwrap_err().code, "invalidInput");
    run(&app, json!({"action":"discardImport","planId":p["id"]}));
    assert_eq!(import(&app, copy(&p), &[]).unwrap_err().code, "stalePlan");
    let p = import(&app, plan("copy"), &[&source, &outside]).unwrap();
    app.register(&f.root, Some("另一库")).unwrap();
    assert_eq!(import(&app, copy(&p), &[]).unwrap_err().code, "stalePlan");
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    assert_eq!(reports(&app), json!([]));
    wait_index(&app);
}

#[test]
fn cancel_each_phase_quarantines_partial_copies_and_retry_requires_a_new_plan() {
    let (f, app) = Fixture::open();
    let source = f.file("");
    fs::write(f.file("笔记.md"), "原始资料").unwrap();
    let first = || import(&app, plan("new"), &[&source, &f.root]).unwrap();
    for phase in [
        ImportPhase::Scan,
        ImportPhase::Analyze,
        ImportPhase::Copy,
        ImportPhase::Verify,
        ImportPhase::Publish,
    ] {
        let cancel = AtomicBool::new(false);
        let preflight = matches!(phase, ImportPhase::Scan | ImportPhase::Analyze);
        let req = if preflight {
            plan("new")
        } else {
            copy(&first())
        };
        let mut pick = [source.clone(), f.root.clone()].into_iter();
        let issue = app
            .run_import(
                req.clone(),
                &cancel,
                |_| Ok(pick.next()),
                |event| {
                    if event.phase == phase {
                        cancel.store(true, Ordering::Relaxed);
                    }
                },
            )
            .err()
            .unwrap();
        assert_eq!(issue.code, "cancelled");
        assert!(!f.root.join("new").exists());
        assert_eq!(app.storage.vault.list_vaults().unwrap().len(), 1);
        assert_eq!(reports(&app), json!([]));
        if preflight {
            assert_eq!(issue.partial_dir, None);
        } else {
            let name = issue.partial_dir.unwrap();
            assert!(name.starts_with(".lifedesk-import-") && name.ends_with(".partial"));
            let partial = f.root.join(name);
            assert!(partial.is_dir());
            assert!(app.register(&partial, None).is_err());
            assert!(import(&app, plan("bad"), &[&partial, &f.root]).is_err());
            assert_eq!(import(&app, req, &[]).unwrap_err().code, "stalePlan");
        }
    }
    let p = first();
    fs::write(f.file("笔记.md"), "外部变化").unwrap();
    let stale = import(&app, copy(&p), &[]).unwrap_err();
    assert_eq!(stale.code, "sourceChanged");
    assert_eq!(stale.path.as_deref(), Some("笔记.md"));
    assert!(!f.root.join("new").exists());
    let completed = import(&app, copy(&first()), &[]).unwrap();
    assert!(completed["vault"]["id"].is_string());
    assert_eq!(
        fs::read_to_string(f.root.join("new/笔记.md")).unwrap(),
        "外部变化"
    );
    assert_eq!(reports(&app).as_array().unwrap().len(), 1);
    wait_index(&app);
}

#[test]
fn published_copy_survives_registration_and_receipt_storage_failures() {
    let (f, app) = Fixture::open();
    fs::write(f.file("a.md"), "登记检查").unwrap();
    let db = Connection::open(f.data.join("state.sqlite3")).unwrap();
    let publish = |name: &str| {
        let p = import(&app, plan(name), &[&f.file(""), &f.root]).unwrap();
        import(&app, copy(&p), &[]).unwrap()
    };
    db.execute_batch("CREATE TRIGGER refuse_root BEFORE INSERT ON roots BEGIN SELECT RAISE(ABORT,'internal failure'); END;").unwrap();
    let copy = publish("副本");
    assert!(copy["vault"].is_null());
    assert!(copy["warnings"][0].as_str().unwrap().contains("直接打开"));
    assert!(!copy.to_string().contains("internal"));
    assert_eq!(reports(&app), json!([copy]));
    assert_eq!(
        fs::read_to_string(f.root.join("副本/a.md")).unwrap(),
        "登记检查"
    );
    db.execute_batch("DROP TRIGGER refuse_root;
        CREATE TRIGGER refuse_report BEFORE INSERT ON local_state BEGIN SELECT RAISE(ABORT,'internal failure'); END;").unwrap();
    let opened = app.register(&f.root.join("副本"), None).unwrap();
    assert_eq!(opened.name, "副本");
    let second = publish("另一份");
    assert_eq!(second["vault"]["name"], "另一份");
    assert!(second["warnings"][0].as_str().unwrap().contains("报告"));
    assert_eq!(reports(&app), json!([copy]));
    assert_eq!(app.storage.vault.list_vaults().unwrap().len(), 3);
    wait_index(&app);
}

fn draft(app: &Desktop, info: &Value, text: &str) {
    ok(
        app,
        json!({"action":"putDraft","draft":{
            "vaultId":info["vaultId"],"noteId":info["id"],"tabId":"other-tab",
            "baseVersion":info["version"],"content":text,"paused":false
        }}),
    );
}

fn release(app: &Desktop, info: &Value) {
    ok(
        app,
        json!({"action":"discardDraft","vaultId":info["vaultId"],"noteId":info["id"],"tabId":"other-tab"}),
    );
}

#[test]
fn rename_rechecks_all_drafts_and_disk_and_recovers_only_by_new_confirmation() {
    let (f, app) = Fixture::open();
    let a = f.create(&app, "a.md", "正文");
    let b = f.create(&app, "b.md", "[原文](a.md)");
    let req = rename(&json!(f.vault), &a["info"]["id"], "c.md");
    let p = run(&app, req.clone());
    let mut injected = rename_selected(&p, "op");
    injected["items"] = json!([]);
    assert_eq!(operation(&app, injected).unwrap_err().code, "invalidInput");
    let mut wrong = rename_selected(&p, "op");
    wrong["version"] = json!("0".repeat(64));
    assert!(operation(&app, wrong).is_err());
    draft(&app, &b["info"], "保留我的新草稿");
    let blocked = run(&app, req.clone());
    assert_eq!(blocked["items"][1]["draft"], true);
    assert_eq!(blocked["blockers"][0]["error"]["code"], "draftConflict");
    assert!(operation(&app, rename_selected(&blocked, "no")).is_err());
    discard(&app, &blocked);
    let action = rename_selected(&p, "rename-1");
    let batch = run(&app, action.clone());
    assert_eq!(batch["status"], "blocked");
    assert_eq!(batch["items"][0]["error"]["code"], "draftConflict");
    assert_eq!(run(&app, action.clone()), batch);
    assert!(!f.file("c.md").exists());
    let review = json!({"action":"previewRenameRecovery","batchId":batch["id"]});
    let blocked_again = run(&app, review.clone());
    assert!(!blocked_again["blockers"].as_array().unwrap().is_empty());
    discard(&app, &blocked_again);
    release(&app, &b["info"]);
    wait_index(&app);
    drop(app);

    // Simulate restart before the last journal status checkpoint.
    let db = Connection::open(f.data.join("state.sqlite3")).unwrap();
    assert_eq!(
        db.execute(
            "UPDATE batches SET status='running' WHERE id=?1",
            [batch["id"].as_str().unwrap()]
        )
        .unwrap(),
        1
    );
    drop(db);
    let app = Desktop::open(f.data.clone()).unwrap();
    assert!(f.file("a.md").exists());
    assert!(!f.file("c.md").exists());
    let recovered = run(&app, review.clone());
    assert_ne!(p["id"], recovered["id"]);
    assert!(operation(&app, rename_selected(&recovered, "rename-1")).is_err());
    assert!(execute(&app, confirm(&recovered, &["x"], "ordinary")).is_err());
    assert!(!f.file("c.md").exists());
    fs::write(f.file("late.md"), "[后来](a.md)").unwrap();
    let conflict = run(&app, rename_selected(&recovered, "rename-2"));
    assert_eq!(conflict["status"], "blocked");
    assert_eq!(conflict["items"][0]["error"]["code"], "conflict");
    assert!(!f.file("c.md").exists());
    let latest = run(
        &app,
        json!({"action":"previewRenameRecovery","batchId":conflict["id"]}),
    );
    assert_eq!(latest["items"].as_array().unwrap().len(), 3);
    assert_eq!(
        run(&app, rename_selected(&latest, "rename-3"))["status"],
        "completed"
    );
    assert!(operation(&app, review).is_err());
    assert_eq!(
        fs::read_to_string(f.file("late.md")).unwrap(),
        "[后来](c.md)"
    );
    assert_eq!(fs::read_to_string(f.file("b.md")).unwrap(), "[原文](c.md)");
    assert_eq!(f.search(&app, "正文")[0]["path"], "c.md");
    assert_eq!(run(&app, action)["status"], "blocked");
    assert!(!f.file("a.md").exists());
}

#[test]
fn cleanup_rechecks_live_references_and_only_moves_the_reviewed_selection() {
    let (f, app) = Fixture::open();
    fs::write(f.file("a.gif"), GIF).unwrap();
    fs::write(f.file("b.gif"), GIF).unwrap();
    fs::write(f.file("untouched.gif"), GIF).unwrap();
    let text = "![](a.gif)\n![](b.gif)";
    fs::write(f.file("index.md"), text).unwrap();
    let plan = import(&app, plan("copy"), &[&f.file(""), &f.root]).unwrap();
    let result = import(&app, copy(&plan), &[]).unwrap();
    let vault = &result["vault"]["id"];
    let root = f.root.join("copy");
    let info = &ok(&app, json!({"action":"scan","vaultId":vault}))["notes"][0];
    let saved = ok(&app, save(&json!({"info":info}), "新正文", "remove-refs"));
    let preview = || run(&app, cleanup(vault));
    let p = preview();
    assert_eq!(p["candidates"].as_array().unwrap().len(), 2);
    assert_eq!(p["candidates"][0]["origin"], "import");
    for selection in [
        vec![],
        vec!["a.gif", "a.gif"],
        vec!["untouched.gif"],
        vec!["../a.gif"],
        vec![r"C:\a.gif"],
        vec!["index.md"],
        vec!["a.gif:stream"],
        vec!["./a.gif"],
    ] {
        assert!(operation(&app, selected(&p, &selection, "no")).is_err());
    }
    let mut changed = selected(&p, &["a.gif"], "invalid");
    changed["version"] = json!("0".repeat(64));
    assert!(operation(&app, changed).is_err());
    discard(&app, &p);
    assert!(operation(&app, selected(&p, &["a.gif"], "discarded")).is_err());
    let p = preview();
    draft(&app, &saved["info"], "![](a.gif)");
    let pinned = run(&app, selected(&p, &["a.gif"], "draft"));
    assert_eq!(pinned["items"][0]["status"], "retained");
    assert_eq!(pinned["items"][0]["error"]["code"], "inUse");
    release(&app, &saved["info"]);
    let p = preview();
    fs::write(root.join("later.md"), "![](b.gif)").unwrap();
    let protected = run(&app, selected(&p, &["b.gif"], "disk"));
    assert_eq!(protected["items"][0]["status"], "retained");
    assert_eq!(protected["items"][0]["error"]["code"], "inUse");
    fs::write(root.join("later.md"), "已核对").unwrap();
    let p = preview();
    let bin = TemporaryBin(f.root.join("bin"));
    fs::create_dir(&bin.0).unwrap();
    let req = selected(&p, &["a.gif"], "recycle");
    let result = app
        .operation(req.clone(), &bin)
        .unwrap()
        .deserialize::<Value>()
        .unwrap();
    assert_eq!(result["items"][0]["status"], "recycled", "{result}");
    assert_eq!(run(&app, req), result);
    assert!(operation(&app, selected(&p, &["b.gif"], "recycle")).is_err());
    assert!(!root.join("a.gif").exists());
    let name = result["items"][0]["recycleName"].as_str().unwrap();
    assert_eq!(fs::read(bin.0.join(name)).unwrap(), GIF);
    assert_eq!(fs::read(root.join("b.gif")).unwrap(), GIF);
    assert_eq!(fs::read(root.join("untouched.gif")).unwrap(), GIF);
    assert_eq!(fs::read(f.file("a.gif")).unwrap(), GIF);
    assert_eq!(fs::read_to_string(f.file("index.md")).unwrap(), text);
    assert_eq!(
        run(&app, json!({"action":"cleanupHistory","vaultId":vault})),
        json!([result, protected, pinned])
    );
    wait_index(&app);
}

#[test]
fn interrupted_recycle_survives_restart_and_restore_never_overwrites_a_replacement() {
    struct Race(PathBuf);
    impl RecycleBin for Race {
        fn recycle(&self, target: &RecycleTarget<'_>) -> VaultResult<()> {
            target.verify()?;
            // The original location acquires an unrelated file after staging.
            fs::write(&self.0, "其他文件")?;
            Err(crate::error("busy", "占用"))
        }
    }
    let (f, app) = Fixture::open();
    let note = f.create(&app, "a.md", "草稿样例");
    let info = &note["info"];
    let image = app
        .storage
        .vault
        .paste_image(&f.vault, info["id"].as_str().unwrap(), "image/gif", GIF)
        .unwrap();
    let original = f.file(&image.path);
    draft(&app, info, &format!("![]({})", image.relative_path));
    release(&app, info);
    let vault = json!(f.vault);
    let p = run(&app, cleanup(&vault));
    let req = selected(&p, &[&image.path], "interrupted");
    let result: Value = app
        .operation(req.clone(), &Race(original.clone()))
        .unwrap()
        .deserialize()
        .unwrap();
    assert_eq!(result["items"][0]["status"], "review", "{result}");
    wait_index(&app);
    drop(app);
    let app = Desktop::open(f.data.clone()).unwrap();
    let history = || run(&app, json!({"action":"cleanupHistory","vaultId":vault}));
    assert_eq!(history()[0], result);
    assert_eq!(run(&app, req), result);
    assert_eq!(run(&app, cleanup(&vault))["candidates"], json!([]));
    let restore = |path: &str| json!({"action":"restoreInterruptedImage","cleanupId":result["id"],"path":path});
    assert!(operation(&app, restore("not-reviewed.gif")).is_err());
    assert!(operation(&app, restore("../a.gif")).is_err());
    assert!(operation(&app, restore(&image.path)).is_err());
    assert_eq!(fs::read_to_string(&original).unwrap(), "其他文件");
    fs::rename(&original, f.root.join("replacement")).unwrap();
    run(&app, restore(&image.path));
    assert_eq!(history()[0]["items"][0]["status"], "retained");
    assert_eq!(fs::read(&original).unwrap(), GIF);
    assert!(operation(&app, restore(&image.path)).is_err());
    let retry = run(&app, cleanup(&vault));
    assert_eq!(retry["candidates"][0]["origin"], "paste");
    assert_eq!(retry["candidates"][0]["path"], image.path);
}

#[test]
fn ipc_requires_a_local_main_window_and_never_accepts_an_import_root_from_js() {
    let (f, desktop) = Fixture::open();
    let note = f.create(&desktop, "entry.md", "词条");
    let plan = import(&desktop, plan("new"), &[&f.file(""), &f.root]).unwrap();
    let host = Host::default();
    let ready = host.ready.clone();
    assert!(host.ready.set(Ok(desktop)).is_ok());
    let app = handlers(mock_builder())
        .manage(host)
        .build(crate::context())
        .unwrap();
    let main = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let other = WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .unwrap();
    let local = ipc("operations", json!({})).url;
    main.navigate(local.clone()).unwrap();
    other.navigate(local).unwrap();
    let request = |command: Value| ipc("operations", json!({"command":command}));
    let run_import = |id: &str, command: Value| {
        ipc(
            "run_import",
            json!({
                "requestId":id,"command":command,"channel":"__CHANNEL__:42"
            }),
        )
    };
    for mut req in [
        request(json!({"action":"importReports"})),
        run_import("copy", copy(&plan)),
        ipc("cancel_import", json!({"requestId":"copy"})),
    ] {
        assert!(get_ipc_response(
            &other,
            ipc(
                &req.cmd,
                match &req.body {
                    InvokeBody::Json(v) => v.clone(),
                    _ => unreachable!(),
                }
            )
        )
        .unwrap_err()
        .is_string());
        req.url = "https://example.invalid".parse().unwrap();
        assert!(get_ipc_response(&main, req).unwrap_err().is_string());
    }
    for cmd in [
        "register_imported_images",
        "execute_import",
        "register_root",
        "plugin:dialog|open",
    ] {
        assert!(get_ipc_response(&main, ipc(cmd, json!({}))).is_err());
    }
    let forged = run_import(
        "forged",
        json!({"action":"planImport","folderName":"new","source":f.root}),
    );
    assert_eq!(
        get_ipc_response(&main, forged).unwrap_err()["code"],
        "invalidInput"
    );
    get_ipc_response(&main, ipc("cancel_import", json!({"requestId":"early"}))).unwrap();
    let early = run_import("early", json!({"action":"planImport","folderName":"new"}));
    assert_eq!(
        get_ipc_response(&main, early).unwrap_err()["code"],
        "cancelled"
    );
    let published: Value = get_ipc_response(&main, run_import("copy", copy(&plan)))
        .unwrap()
        .deserialize()
        .unwrap();
    assert_eq!(published["vault"]["name"], "new");
    let call = |c: Value| {
        get_ipc_response(&main, request(c))
            .unwrap()
            .deserialize::<Value>()
            .unwrap()
    };
    assert_eq!(call(json!({"action":"importReports"})), json!([published]));
    let preview = call(rename(&json!(f.vault), &note["info"]["id"], "updated.md"));
    assert_eq!(
        call(rename_selected(&preview, "rename"))["status"],
        "completed"
    );
    let receipt = call(json!({"action":"cleanupHistory","vaultId":f.vault}));
    assert_eq!(receipt, json!([]));
    let preview = call(cleanup(&json!(f.vault)));
    assert_eq!(preview["candidates"], json!([]));
    let attempted = request(selected(&preview, &["unregistered.gif"], "no-image"));
    assert_eq!(
        get_ipc_response(&main, attempted).unwrap_err()["code"],
        "invalidInput"
    );
    main.navigate("https://example.invalid".parse().unwrap())
        .unwrap();
    let denied = get_ipc_response(&main, request(json!({"action":"importReports"}))).unwrap_err();
    assert_eq!(denied["code"], "permissionDenied");
    wait_index(ready.get().unwrap().as_ref().unwrap());
}

#[test]
fn active_import_has_independent_early_and_in_flight_cancellation() {
    let host = Host::default();
    let mut jobs = host.imports.lock().unwrap();
    let flag = jobs.start("request-1", 1, "已有任务").unwrap();
    assert_eq!(
        jobs.start("request-2", 1, "已有任务").unwrap_err().code,
        "busy"
    );
    jobs.cancel("request-2".into()).unwrap();
    assert!(!flag.load(Ordering::Relaxed));
    jobs.cancel("request-1".into()).unwrap();
    assert!(flag.load(Ordering::Relaxed));
    jobs.finish("request-1");
    let early = jobs.start("request-2", 1, "已有任务").unwrap();
    assert!(early.load(Ordering::Relaxed));
    jobs.finish("request-2");
    assert!(jobs.cancel("../invalid".into()).is_err());
}

#[test]
fn inoperable_state_prevents_any_picker_or_maintenance_operation() {
    let host = Host::default();
    assert!(host
        .ready
        .set(Err(crate::error("state", "本机状态不可用")))
        .is_ok());
    let app = handlers(mock_builder())
        .manage(host)
        .build(crate::context())
        .unwrap();
    let view = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    view.navigate(ipc("operations", json!({})).url).unwrap();
    let requests = [
        ipc("operations", json!({"command":{"action":"importReports"}})),
        ipc(
            "run_import",
            json!({"requestId":"id","command":plan("copy"),"channel":"__CHANNEL__:42"}),
        ),
    ];
    for req in requests {
        let issue = get_ipc_response(&view, req).unwrap_err();
        assert_eq!(issue["code"], "state");
        assert_eq!(issue["message"], "本机状态不可用");
    }
}

#[test]
fn a_partial_rename_cannot_be_replaced_by_an_unrelated_move_after_restart() {
    let (f, app) = Fixture::open();
    let target = f.create(&app, "old.md", "待核对");
    f.create(&app, "link.md", "[说明](old.md)");
    let id = &target["info"]["id"];
    let vault = json!(f.vault);
    let p = run(&app, rename(&vault, id, "new.md"));
    let db = Connection::open(f.data.join("state.sqlite3")).unwrap();
    // The target has moved, but the first incoming link is still staged.
    db.execute_batch(
        "CREATE TRIGGER interrupt_link BEFORE UPDATE OF recovery ON items
        WHEN NEW.position=1 AND json_extract(NEW.recovery,'$.issued')=1
        BEGIN SELECT RAISE(ABORT,'stop'); END;",
    )
    .unwrap();
    let receipt = run(&app, rename_selected(&p, "move"));
    assert_eq!(receipt["status"], "partial", "{receipt}");
    db.execute_batch("DROP TRIGGER interrupt_link").unwrap();
    drop(db);
    wait_index(&app);
    drop(app);
    let app = Desktop::open(f.data.clone()).unwrap();
    assert_eq!(
        fs::read_to_string(f.file("link.md")).unwrap(),
        "[说明](old.md)"
    );
    assert!(f.file("new.md").exists());
    let other = rename(&vault, id, "other.md");
    let blocked = operation(&app, other.clone()).unwrap_err();
    assert_eq!(blocked.code, "interruptedMove");
    assert_eq!(blocked.batch_id.as_deref(), receipt["id"].as_str());
    let recovery = run(
        &app,
        json!({"action":"previewRenameRecovery","batchId":receipt["id"]}),
    );
    assert_eq!(recovery["newPath"], "new.md");
    assert_eq!(
        run(&app, rename_selected(&recovery, "finish"))["status"],
        "completed"
    );
    assert_eq!(
        fs::read_to_string(f.file("link.md")).unwrap(),
        "[说明](new.md)"
    );
    assert_eq!(f.search(&app, "待核对")[0]["docId"], *id);
    let next = run(&app, other);
    assert_eq!(next["oldPath"], "new.md");
    discard(&app, &next);
}

#[test]
#[ignore = "Explicit release workload using a temporary mounted project"]
fn ten_thousand_imported_notes_are_searchable_with_links_and_a_durable_report() {
    let (f, app) = Fixture::open();
    for i in 0..10_000 {
        if i % 100 == 0 {
            fs::create_dir(f.file(&format!("组{}", i / 100))).unwrap();
        }
        let body = format!("测试记录 {i}\n[[资料{}|下一条]]", (i + 1) % 10_000);
        fs::write(f.file(&format!("组{}/资料{i}.md", i / 100)), body).unwrap();
    }
    let start = Instant::now();
    let p = import(&app, plan("副本"), &[&f.file(""), &f.root]).unwrap();
    let planned = start.elapsed();
    let result = import(&app, copy(&p), &[]).unwrap();
    let published = start.elapsed();
    let vault = result["vault"]["id"].as_str().unwrap();
    let hits = app
        .index
        .search(
            &SearchQuery::new("测试记录", [vault]),
            &AtomicBool::new(false),
        )
        .unwrap();
    let indexed = start.elapsed();
    assert!(!hits.is_empty());
    assert_eq!(app.index.status().count, 10_000);
    let back = app
        .index
        .backlinks(vault.to_string(), &hits[0].doc_id)
        .unwrap();
    assert_eq!(back.len(), 1);
    assert_eq!(
        reports(&app)[0]["report"]["summary"]["convertedLinks"],
        10_000
    );
    assert!(result["warnings"].as_array().unwrap().is_empty());
    eprintln!("10k import, preflight {planned:?}, copy and register {:?}, through first verified hit {indexed:?}", published - planned);
}
