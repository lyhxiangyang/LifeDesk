use std::{
    fs,
    path::PathBuf,
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};

use lifedesk_search::SearchQuery;
use lifedesk_vault::{VaultError, VaultResult};
use rusqlite::Connection;
use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    test::{get_ipc_response, mock_builder, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewWindowBuilder,
};
use tempfile::{tempdir, TempDir};

use super::{handlers, local_page, Desktop, Host};

struct Fixture {
    _tmp: TempDir,
    root: PathBuf,
    data: PathBuf,
    vault: String,
}

impl Fixture {
    fn open() -> (Self, Desktop) {
        let tmp = tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let data = root.join("data");
        let app = Desktop::open(data.clone()).unwrap();
        let vault = app.register(&root, Some("音符")).unwrap().id;
        (
            Self {
                _tmp: tmp,
                root,
                data,
                vault,
            },
            app,
        )
    }

    fn file(&self, name: &str) -> PathBuf {
        self.root.join("音符").join(name)
    }

    fn create(&self, app: &Desktop, path: &str, content: &str) -> Value {
        ok(
            app,
            json!({"action":"createNote","vaultId":self.vault,"path":path,"content":content}),
        )
    }

    fn search(&self, app: &Desktop, query: &str) -> Value {
        let hits = app
            .index
            .search(
                &SearchQuery::new(query, [&self.vault]),
                &AtomicBool::new(false),
            )
            .unwrap();
        json!(hits)
    }

    fn scan(&self, app: &Desktop) -> Value {
        ok(app, json!({"action":"scan","vaultId":self.vault}))
    }
}

fn execute(app: &Desktop, command: Value) -> VaultResult<Value> {
    Ok(app.execute(command)?.deserialize()?)
}

fn ok(app: &Desktop, command: Value) -> Value {
    execute(app, command).unwrap()
}

fn failed(app: &Desktop, command: Value) -> VaultError {
    execute(app, command).unwrap_err()
}

fn save(note: &Value, body: &str, op: &str) -> Value {
    let info = &note["info"];
    json!({"action":"saveNote","request":{"vaultId":info["vaultId"],"noteId":info["id"],
        "tabId":"t1","baseVersion":info["version"],"content":body,"operationId":op}})
}

fn change(note: &Value, id: &str, body: &str) -> Value {
    let info = &note["info"];
    json!({"vaultId":info["vaultId"],"noteId":info["id"],"path":info["path"],"id":id,
        "baseVersion":info["version"],"content":body,"dependsOn":[],"sourceVersion":"revision-1"})
}

fn confirm(preview: &Value, selected: &[&str], operation: &str) -> Value {
    json!({"action":"confirm","request":{"previewId":preview["id"],"version":preview["version"],
        "selected":selected,"operationId":operation}})
}

fn wait_index(app: &Desktop) {
    let start = Instant::now();
    while app.index.status().pending {
        assert!(start.elapsed() < Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn ipc(cmd: &str, payload: Value) -> InvokeRequest {
    InvokeRequest {
        cmd: cmd.to_owned(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .unwrap(),
        body: InvokeBody::Json(payload),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.into(),
    }
}

#[test]
fn main_webview_invokes_typed_commands_and_cancellation_without_path_or_plugin_access() {
    let (f, desktop) = Fixture::open();
    let note = f.create(&desktop, "一.md", "本机检索");
    let host = Host::default();
    assert!(host.ready.set(Ok(desktop)).is_ok());
    let app = handlers(mock_builder())
        .manage(host)
        .build(super::context())
        .unwrap();
    let view = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let list = || ipc("desktop", json!({"command":{"action":"listVaults"}}));
    let vaults: Value = get_ipc_response(&view, list())
        .unwrap()
        .deserialize()
        .unwrap();
    assert_eq!(vaults[0]["id"], f.vault);
    let other = WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .unwrap();
    assert!(get_ipc_response(&other, list()).is_err());
    let mut external = list();
    external.url = "https://example.invalid".parse().unwrap();
    assert!(!local_page(&external.url));
    assert!(get_ipc_response(&view, external).is_err());
    for name in ["register_root", "plugin:fs|read_file", "plugin:dialog|open"] {
        assert!(get_ipc_response(&view, ipc(name, json!({}))).is_err());
    }

    let search = |id: &str| {
        ipc(
            "search_notes",
            json!({"requestId":id,
        "query":{"query":"检索","vaultIds":[f.vault],"docId":note["info"]["id"]}}),
        )
    };
    get_ipc_response(&view, ipc("cancel_search", json!({"requestId":"first"}))).unwrap();
    assert_eq!(
        get_ipc_response(&view, search("first")).unwrap_err()["code"],
        "cancelled"
    );
    let hits: Value = get_ipc_response(&view, search("second"))
        .unwrap()
        .deserialize()
        .unwrap();
    assert_eq!(hits[0]["docId"], note["info"]["id"]);
    assert_eq!(hits[0]["snippetRange"]["endUtf16"], 4);
    assert_eq!(hits[0]["snippetRange"]["end"], 12);

    let bytes = b"GIF89a\x01\0\x01\0\0\0\0;".to_vec();
    let mut paste = ipc("paste_image", Value::Null);
    paste.body = InvokeBody::Raw(bytes.clone());
    paste.headers.insert("x-vault-id", f.vault.parse().unwrap());
    paste.headers.insert(
        "x-note-id",
        note["info"]["id"].as_str().unwrap().parse().unwrap(),
    );
    paste
        .headers
        .insert("x-image-type", "image/gif".parse().unwrap());
    let path: String = get_ipc_response(&view, paste)
        .unwrap()
        .deserialize()
        .unwrap();
    assert!(path.starts_with("attachments/"));
    let image = get_ipc_response(&view, ipc("desktop",json!({"command":{
        "action":"resolveImage", "vaultId":f.vault, "noteId":note["info"]["id"], "relativePath":path
    }}))).unwrap();
    assert!(matches!(image, InvokeResponseBody::Raw(data) if data == bytes));
}

#[test]
fn picker_boundaries_are_exclusive_and_backup_cannot_target_application_or_library() {
    let (f, app) = Fixture::open();
    assert_eq!(app.register(&f.file(""), None).unwrap().id, f.vault);
    for child in [
        "../outside",
        "X:/docs",
        ".hidden",
        "CON.md",
        "a\\b",
        "a/b",
        "NUL",
        "a ",
        "",
    ] {
        assert!(app.register(&f.root, Some(child)).is_err());
    }
    assert!(app.register(&f.root, Some("音符")).is_err());
    assert!(app.register(&f.file(""), Some("内层")).is_err());
    assert!(!f.file("内层").exists());
    assert!(app.register(&f.data, None).is_err());
    assert!(app.register(&f.root, None).is_err());
    assert!(app.backup(&f.file("backup.sqlite3")).is_err());
    assert!(app.backup(&f.data.join("backup.sqlite3")).is_err());
    for request in [
        json!({"action":"registerRoot","path":"outside"}),
        json!({"action":"listVaults","root":"outside"}),
        json!({"action":"backupState","destination":"outside"}),
        json!({"action":"recoveryCopy","batchId":"b","itemId":"i","path":"outside"}),
    ] {
        assert_eq!(failed(&app, request).code, "invalidInput");
    }
    for path in [
        "../other.md",
        "sub/../../other.md",
        "C:/other.md",
        "\\\\remote\\a.md",
        "a.txt",
    ] {
        assert!(execute(
            &app,
            json!({"action":"createNote","vaultId":f.vault,"path":path,"content":"不落盘"})
        )
        .is_err());
    }
    assert!(!f.root.join("other.md").exists());
    #[cfg(unix)]
    {
        let alias = f.root.join("alias");
        std::os::unix::fs::symlink(f.file(""), &alias).unwrap();
        assert!(app.register(&alias, Some("越界")).is_err());
        assert!(app.backup(&alias.join("backup.sqlite3")).is_err());
        assert!(!f.file("越界").exists());
    }
}

#[test]
fn exactly_five_areas_are_visible_with_separate_keys_and_no_connection_credentials() {
    let (_f, app) = Fixture::open();
    for area in [
        "workspace",
        "schedule",
        "projects",
        "conversations",
        "memories",
    ] {
        ok(
            &app,
            json!({"action":"put","area":area,"key":"entry","value":{"value":area}}),
        );
        assert_eq!(
            ok(&app, json!({"action":"list","area":area}))[0]["value"]["value"],
            area
        );
    }
    for area in ["preferences", "usage", "imports", "credentials", "other"] {
        for command in [
            json!({"action":"list","area":area}),
            json!({"action":"get","area":area,"key":"a"}),
            json!({"action":"put","area":area,"key":"a","value":true}),
            json!({"action":"remove","area":area,"key":"a"}),
        ] {
            assert_eq!(failed(&app, command).code, "permissionDenied");
        }
    }
    for key in ["", "a\nb", &"x".repeat(513)] {
        assert_eq!(
            failed(&app, json!({"action":"get","area":"projects","key":key})).code,
            "invalidInput"
        );
    }
    let issue = failed(
        &app,
        json!({"action":"put","area":"workspace","key":"form","value":[{"apiKey":"fictional-value"}]}),
    );
    assert_eq!(issue.code, "invalidInput");
    assert!(!issue.message.contains("fictional-value"));
    ok(
        &app,
        json!({"action":"remove","area":"memories","key":"entry"}),
    );
    assert!(ok(
        &app,
        json!({"action":"get","area":"memories","key":"entry"})
    )
    .is_null());
    assert_eq!(
        ok(
            &app,
            json!({"action":"get","area":"projects","key":"entry"})
        )["value"],
        "projects"
    );
}

#[test]
fn stale_snapshots_pause_drafts_and_only_explicit_resume_releases_them() {
    let (f, app) = Fixture::open();
    let before = f.create(&app, "一.md", "旧稿");
    wait_index(&app);
    fs::write(f.file("一.md"), "外稿").unwrap();
    let issue = failed(&app, save(&before, "草稿", "attempt"));
    assert_eq!(issue.code, "conflict");
    let list = json!({"action":"listDrafts","vaultId":f.vault});
    let draft = ok(&app, list.clone())[0].clone();
    assert_eq!(draft["paused"], true);
    assert_eq!(draft["content"], "草稿");
    let mut modified = draft.clone();
    modified["paused"] = json!(false);
    ok(&app, json!({"action":"putDraft","draft":modified}));
    assert_eq!(ok(&app, list.clone())[0]["paused"], true);
    let resume = |version: &Value| {
        json!({"action":"resumeDraft","vaultId":f.vault,
        "noteId":draft["noteId"],"tabId":"t1","diskVersion":version})
    };
    assert_eq!(failed(&app, resume(&draft["baseVersion"])).code, "conflict");
    let live = ok(
        &app,
        json!({"action":"readNote","vaultId":f.vault,"noteId":draft["noteId"]}),
    );
    ok(&app, resume(&live["info"]["version"]));
    let request = save(&live, "草稿", "manual");
    let saved = ok(&app, request.clone());
    assert_eq!(ok(&app, request), saved);
    assert_eq!(ok(&app, list), json!([]));
    assert_eq!(fs::read_to_string(f.file("一.md")).unwrap(), "草稿");
    assert_eq!(
        f.search(&app, "草稿")[0]["revision"],
        saved["info"]["version"]
    );
}

#[test]
fn explicit_scope_disk_revalidation_and_incremental_links_follow_live_notes() {
    let (f, app) = Fixture::open();
    let b = app.register(&f.root, Some("色调")).unwrap().id;
    let foreign = ok(
        &app,
        json!({"action":"createNote","vaultId":b,"path":"采购 单.md","content":"纸张 橙色"}),
    );
    let local = f.create(&app, "采购 单.md", "纸张 蓝色");
    let local_id = &local["info"]["id"];
    ok(
        &app,
        json!({"action":"createDirectory","vaultId":f.vault,"path":"资料"}),
    );
    let src = f.create(
        &app,
        "资料/草图.md",
        "[领用](../采购%20单.md) 和 [同一篇](../采购%20单.md)",
    );
    f.scan(&app);
    let src_id = &src["info"]["id"];
    let href = |target: &str| json!({"action":"resolveLink","vaultId":f.vault,"noteId":src_id,"href":target});
    assert_eq!(ok(&app, href("../采购%20单.md#规格"))["id"], *local_id);
    for path in [
        "../../采购%20单.md",
        "%2e%2e/采购%20单.md",
        "https://example.invalid/foo.md",
        "C:/采购.md",
        "../missing.md",
    ] {
        assert!(ok(&app, href(path)).is_null());
        assert!(ok(
            &app,
            json!({"action":"resolveImage","vaultId":f.vault,"noteId":src_id,"relativePath":path})
        )
        .is_null());
    }
    let backlinks =
        |id: &str, note: &Value| json!({"action":"backlinks","vaultId":id,"noteId":note});
    assert_eq!(
        ok(&app, backlinks(&f.vault, local_id)),
        json!([src["info"]])
    );
    assert_eq!(ok(&app, backlinks(&b, &foreign["info"]["id"])), json!([]));
    assert_eq!(
        failed(
            &app,
            json!({"action":"readNote","vaultId":f.vault,"noteId":foreign["info"]["id"]})
        )
        .code,
        "notFound"
    );

    let search = |q: &SearchQuery| app.index.search(q, &AtomicBool::new(false));
    let mut q = SearchQuery::new("纸张", [&f.vault]);
    q.preferred_vault_id = Some(b.clone());
    assert_eq!(search(&q).unwrap().len(), 1);
    assert_eq!(search(&q).unwrap()[0].doc_id, local_id.as_str().unwrap());
    q.vault_ids.clear();
    assert!(search(&q).unwrap().is_empty());
    q.vault_ids = vec![f.vault.clone(), b.clone()];
    assert_eq!(search(&q).unwrap()[0].vault_id, b);
    q.doc_id = Some(local_id.as_str().unwrap().into());
    assert_eq!(search(&q).unwrap_err().code, "invalidScope");
    q.vault_ids = vec!["unknown".into()];
    assert_eq!(search(&q).unwrap_err().code, "invalidScope");
    q.vault_ids = vec![f.vault.clone()];
    assert_eq!(
        app.index
            .search(&q, &AtomicBool::new(true))
            .unwrap_err()
            .code,
        "cancelled"
    );

    fs::write(f.file("采购 单.md"), "纸张 青色").unwrap();
    assert_eq!(search(&q).unwrap_err().code, "staleNote");
    f.scan(&app);
    assert_eq!(f.search(&app, "青色")[0]["docId"], *local_id);
    assert_eq!(f.search(&app, "蓝色"), json!([]));
    fs::write(f.file("外部.md"), "新文档").unwrap();
    let after = ok(&app, save(&src, "去掉链接", "no-link"));
    assert_eq!(
        f.search(&app, "去掉链接")[0]["revision"],
        after["info"]["version"]
    );
    assert_eq!(ok(&app, backlinks(&f.vault, local_id)), json!([]));
    assert_eq!(f.search(&app, "新文档"), json!([]));
    fs::remove_file(f.file("采购 单.md")).unwrap();
    f.scan(&app);
    assert_eq!(f.search(&app, "纸张"), json!([]));
    assert_eq!(f.search(&app, "新文档").as_array().unwrap().len(), 1);
    assert!(ok(&app, href("../采购%20单.md")).is_null());
    assert_eq!(app.index.status().count, 3);
}

#[test]
fn selections_preflight_only_their_targets_and_preserve_an_unselected_draft() {
    let (f, app) = Fixture::open();
    let a = f.create(&app, "a.md", "甲");
    let b = f.create(&app, "b.md", "乙");
    let c = f.create(&app, "c.md", "丙");
    let changes = json!([
        change(&a, "a", "甲修订"),
        change(&b, "b", "乙修订"),
        change(&c, "c", "丙修订")
    ]);
    let preview = || ok(&app, json!({"action":"preview","changes":changes}));
    let cancelled = preview();
    ok(
        &app,
        json!({"action":"discardPreview","previewId":cancelled["id"]}),
    );
    assert_eq!(
        failed(&app, confirm(&cancelled, &["a"], "discarded")).code,
        "notFound"
    );

    let frozen = preview();
    ok(
        &app,
        json!({"action":"putDraft","draft":{"vaultId":f.vault,"noteId":b["info"]["id"],
        "tabId":"other","baseVersion":b["info"]["version"],"content":"乙草稿","paused":false}}),
    );
    let request = confirm(&frozen, &["a", "b"], "block");
    let blocked = ok(&app, request.clone());
    assert_eq!(blocked["status"], "blocked");
    assert!(blocked["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["error"]["code"] == "draftConflict"));
    assert_eq!(fs::read_to_string(f.file("a.md")).unwrap(), "甲");
    assert_eq!(ok(&app, request), blocked);
    assert_eq!(
        ok(
            &app,
            json!({"action":"recoveryItems","batchId":blocked["id"]})
        )
        .as_array()
        .unwrap()
        .len(),
        2
    );
    assert!(ok(
        &app,
        json!({"action":"recoveryCopy","batchId":blocked["id"],"itemId":"b"})
    )
    .is_null());

    let good = preview();
    let mut stale = confirm(&good, &["a"], "bad-version");
    stale["request"]["version"] = json!("earlier");
    assert_eq!(failed(&app, stale).code, "invalidInput");
    let completed = ok(&app, confirm(&good, &["a"], "just-a"));
    assert_eq!(completed["status"], "completed");
    assert_eq!(completed["items"].as_array().unwrap().len(), 1);
    assert_eq!(fs::read_to_string(f.file("a.md")).unwrap(), "甲修订");
    assert_eq!(fs::read_to_string(f.file("b.md")).unwrap(), "乙");
    assert_eq!(fs::read_to_string(f.file("c.md")).unwrap(), "丙");
    assert_eq!(f.search(&app, "甲修订")[0]["docId"], a["info"]["id"]);
    assert_eq!(
        ok(&app, json!({"action":"listDrafts","vaultId":f.vault}))[0]["content"],
        "乙草稿"
    );
    ok(
        &app,
        json!({"action":"discardDraft","vaultId":f.vault,"noteId":b["info"]["id"],"tabId":"other"}),
    );

    let mut depends = change(&b, "b", "[丙](c.md)");
    depends["dependsOn"] = json!(["c"]);
    let pair = ok(
        &app,
        json!({"action":"preview","changes":[depends, change(&c,"c","丙改动")]}),
    );
    assert_eq!(
        failed(&app, confirm(&pair, &["b"], "missing")).code,
        "dependency"
    );
    fs::write(f.file("c.md"), "外部").unwrap();
    let hold = ok(&app, confirm(&pair, &["b", "c"], "changed"));
    assert_eq!(hold["status"], "review");
    assert_eq!(fs::read_to_string(f.file("b.md")).unwrap(), "乙");
    assert_eq!(fs::read_to_string(f.file("c.md")).unwrap(), "外部");
}

#[test]
fn restart_preserves_partial_batch_and_only_unfinished_work_is_previewed_again() {
    let (f, app) = Fixture::open();
    let new = |id: &str| {
        json!({"id":id,"vaultId":f.vault,"noteId":null,"path":format!("{id}.md"),
        "baseVersion":null,"content":format!("{id}正文"),"dependsOn":[],"sourceVersion":"v1"})
    };
    let preview = ok(
        &app,
        json!({"action":"preview","changes":[new("a"),new("b")]}),
    );
    // A deterministic failure before the second publication, on a disposable
    // database. The same production command and journal paths run throughout.
    let db = Connection::open(f.data.join("state.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER stop_second BEFORE UPDATE OF recovery ON items
        WHEN NEW.position=1 AND NEW.recovery IS NOT NULL BEGIN SELECT RAISE(ABORT,'stop'); END;",
    )
    .unwrap();
    let request = confirm(&preview, &["a", "b"], "two");
    let batch = ok(&app, request.clone());
    db.execute_batch("DROP TRIGGER stop_second").unwrap();
    drop(db);
    assert_eq!(batch["status"], "partial");
    assert_eq!(batch["items"][0]["status"], "completed");
    assert_eq!(batch["items"][1]["status"], "pending");
    wait_index(&app);
    drop(app);
    fs::write(f.file("a.md"), "手动保留").unwrap();
    let app = Desktop::open(f.data.clone()).unwrap();
    assert_eq!(ok(&app, request), batch);
    assert!(!f.file("b.md").exists());
    let pending = ok(
        &app,
        json!({"action":"recoveryItems","batchId":batch["id"]}),
    );
    assert_eq!(pending.as_array().unwrap().len(), 1);
    assert_eq!(pending[0]["change"]["id"], "b");
    let retry = ok(
        &app,
        json!({"action":"preview","changes":[pending[0]["change"]]}),
    );
    assert_eq!(
        ok(&app, confirm(&retry, &["b"], "finish"))["status"],
        "completed"
    );
    assert_eq!(fs::read_to_string(f.file("a.md")).unwrap(), "手动保留");
    assert_eq!(fs::read_to_string(f.file("b.md")).unwrap(), "b正文");
    // Replaying a receipt must not silently reindex the externally edited
    // first item. The old hit is rejected until a refresh or explicit open.
    let query = SearchQuery::new("正文", [&f.vault]);
    assert_eq!(
        app.index
            .search(&query, &AtomicBool::new(false))
            .unwrap_err()
            .code,
        "staleNote"
    );
    let read = ok(
        &app,
        json!({"action":"readNote","vaultId":f.vault,"noteId":batch["items"][0]["noteId"]}),
    );
    assert_eq!(read["content"], "手动保留");
    assert_eq!(f.search(&app, "正文")[0]["path"], "b.md");
}

#[test]
fn recovery_copy_only_reads_the_displaced_file_for_its_journal_entry() {
    let (f, app) = Fixture::open();
    let note = f.create(&app, "一.md", "旧稿");
    wait_index(&app);
    let preview = ok(
        &app,
        json!({"action":"preview","changes":[change(&note,"one","新稿")]}),
    );
    let db = Connection::open(f.data.join("state.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER interrupt BEFORE UPDATE OF result ON items
        BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
    )
    .unwrap();
    let batch_id = failed(&app, confirm(&preview, &["one"], "race"))
        .batch_id
        .unwrap();
    db.execute_batch("DROP TRIGGER interrupt").unwrap();
    drop(db);
    drop(app);
    assert_eq!(fs::read_to_string(f.file("一.md")).unwrap(), "新稿");
    let backup = fs::read_dir(f.file(""))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".lifedesk-")
        })
        .unwrap();
    fs::write(backup, "竞争版本").unwrap();
    let app = Desktop::open(f.data.clone()).unwrap();
    assert_eq!(ok(&app, json!({"action":"batches"}))[0]["status"], "review");
    let copy = |item: &str| json!({"action":"recoveryCopy","batchId":batch_id,"itemId":item});
    assert_eq!(ok(&app, copy("one")), "竞争版本");
    assert_eq!(failed(&app, copy("../一.md")).code, "notFound");
    assert_eq!(fs::read_to_string(f.file("一.md")).unwrap(), "新稿");
}

#[test]
fn broken_index_is_repairable_and_the_state_backup_is_independently_restorable() {
    let (f, app) = Fixture::open();
    let first = f.create(&app, "消息.md", "旧消息");
    ok(
        &app,
        json!({"action":"put","area":"schedule","key":"today","value":["核对清单"]}),
    );
    let b = app.register(&f.root, Some("书库")).unwrap().id;
    ok(
        &app,
        json!({"action":"createNote","vaultId":b,"path":"消息.md","content":"旧消息"}),
    );
    wait_index(&app);
    drop(app);

    let index = f.data.join("search.sqlite3");
    fs::write(&index, "broken index").unwrap();
    let app = Desktop::open(f.data.clone()).unwrap();
    assert!(app.index.status().error.is_some());
    assert_eq!(fs::read_to_string(&index).unwrap(), "broken index");
    let saved = ok(&app, save(&first, "白纸记录", "save-without-index"));
    assert_eq!(f.scan(&app)["notes"][0], saved["info"]);
    let query = SearchQuery::new("白纸", [&f.vault]);
    assert_eq!(
        app.index
            .search(&query, &AtomicBool::new(false))
            .unwrap_err()
            .code,
        "indexUnavailable"
    );
    assert_eq!(
        ok(
            &app,
            json!({"action":"get","area":"schedule","key":"today"})
        ),
        json!(["核对清单"])
    );
    let history = ok(&app, json!({"action":"batches"}));
    ok(&app, json!({"action":"rebuildIndex"}));
    assert_eq!(
        ok(&app, json!({"action":"indexStatus"})),
        json!({"pending":false,"count":2,"error":null})
    );
    assert_eq!(
        f.search(&app, "白纸")[0]["revision"],
        saved["info"]["version"]
    );
    assert_eq!(ok(&app, json!({"action":"batches"})), history);
    assert_eq!(fs::read_to_string(f.file("消息.md")).unwrap(), "白纸记录");

    let backup = f.root.join("copy.sqlite3");
    app.backup(&backup).unwrap();
    assert_eq!(app.backup(&backup).unwrap_err().code, "alreadyExists");
    let db = Connection::open(&backup).unwrap();
    let indexed: usize = db
        .query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name LIKE 'search_%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(indexed, 0);
    drop(db);
    let restore = f.root.join("restore");
    fs::create_dir(&restore).unwrap();
    fs::copy(backup, restore.join("state.sqlite3")).unwrap();
    drop(app);
    let restored = Desktop::open(restore).unwrap();
    assert_eq!(restored.index.status().count, 0);
    assert_eq!(ok(&restored, json!({"action":"batches"})), history);
    assert_eq!(
        ok(&restored, json!({"action":"list","area":"schedule"}))[0]["value"],
        json!(["核对清单"])
    );
    assert_eq!(
        ok(
            &restored,
            json!({"action":"readNote","vaultId":f.vault,"noteId":first["info"]["id"]})
        ),
        saved
    );
    f.scan(&restored);
    assert_eq!(f.search(&restored, "白纸")[0]["docId"], first["info"]["id"]);
}

#[test]
fn unavailable_busy_or_damaged_state_never_resets_or_accepts_writes() {
    let (f, app) = Fixture::open();
    let issue = Desktop::open(f.data.clone()).err().unwrap();
    assert_eq!(issue.code, "busy");
    assert!(issue.message.contains("停止写入"));
    drop(app);
    let state = f.data.join("state.sqlite3");
    fs::remove_file(&state).unwrap();
    assert_eq!(Desktop::open(f.data.clone()).err().unwrap().code, "state");
    assert!(!state.exists());
    fs::write(&state, "damaged").unwrap();
    let broken = Desktop::open(f.data.clone());
    assert!(broken.as_ref().err().unwrap().message.contains("备份"));
    let host = Host::default();
    assert!(host.ready.set(broken).is_ok());
    let app = handlers(mock_builder())
        .manage(host)
        .build(super::context())
        .unwrap();
    let view = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let deny = get_ipc_response(
        &view,
        ipc(
            "desktop",
            json!({"command":{"action":"put","area":"workspace","key":"a","value":1}}),
        ),
    )
    .unwrap_err();
    assert_eq!(deny["code"], "state");
    assert_eq!(fs::read_to_string(&state).unwrap(), "damaged");
}

#[cfg(unix)]
#[test]
fn linked_database_targets_are_never_opened_or_replaced_by_rebuild() {
    use std::os::unix::fs::symlink;
    let (f, app) = Fixture::open();
    drop(app);
    let path = f.data.join("search.sqlite3");
    fs::remove_file(&path).unwrap();
    let unrelated = f.root.join("unrelated");
    fs::write(&unrelated, "untouched").unwrap();
    symlink(&unrelated, &path).unwrap();
    let app = Desktop::open(f.data.clone()).unwrap();
    assert!(app.index.status().error.is_some());
    assert!(app.index.rebuild().is_err());
    assert_eq!(fs::read_to_string(path).unwrap(), "untouched");
    drop(app);
    let state = f.data.join("state.sqlite3");
    fs::remove_file(&state).unwrap();
    symlink(&unrelated, &state).unwrap();
    assert!(Desktop::open(f.data.clone()).is_err());
    assert_eq!(fs::read_to_string(&unrelated).unwrap(), "untouched");
}

#[test]
#[ignore = "Explicit desktop performance check with ten thousand independent temporary notes"]
fn ten_thousand_notes_index_incrementally() {
    let (f, app) = Fixture::open();
    for folder in 0..100 {
        let dir = f.file(&format!("d{folder}"));
        fs::create_dir(&dir).unwrap();
        for row in 0..100 {
            fs::write(
                dir.join(format!("note-{row}.md")),
                format!("# 记录 {folder} / {row}\n\n温度测量与整理。"),
            )
            .unwrap();
        }
    }
    let start = Instant::now();
    let catalog = f.scan(&app);
    let scan = start.elapsed();
    wait_index(&app);
    assert_eq!(app.index.status().count, 10_000);
    let initial = start.elapsed();
    let db = Connection::open(f.data.join("search.sqlite3")).unwrap();
    let version = || {
        db.pragma_query_value(None, "data_version", |r| r.get::<_, i64>(0))
            .unwrap()
    };
    let prior = version();
    let start = Instant::now();
    f.scan(&app);
    wait_index(&app);
    let unchanged = start.elapsed();
    assert_eq!(prior, version());
    let info = &catalog["notes"][0];
    let start = Instant::now();
    ok(&app, save(&json!({"info":info}), "新单篇样本", "manual"));
    assert_eq!(f.search(&app, "新单篇样本")[0]["docId"], info["id"]);
    let update = start.elapsed();
    assert_eq!(app.index.status().count, 10_000);
    eprintln!("10k notes, scan {scan:?}, scan with index {initial:?}, unchanged scan {unchanged:?}, single save to verified hit {update:?}");
}

#[test]
fn assistant_commands_share_startup_state_and_require_the_main_local_window() {
    use std::sync::{mpsc, Arc};
    use tauri::{ipc::InvokeResponse, Manager};

    let (_f, desktop) = Fixture::open();
    let host = Host::default();
    let ready = host.ready.clone();
    let app = handlers(mock_builder())
        .manage(host)
        .build(super::context())
        .unwrap();
    let view = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let other = WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .unwrap();
    let local = ipc("assistant_settings", json!({})).url;
    view.navigate(local.clone()).unwrap();
    other.navigate(local).unwrap();
    let (tx, rx) = mpsc::channel();
    let webview: &tauri::Webview<_> = view.as_ref();
    webview.clone().on_message(
        ipc("assistant_settings", json!({})),
        Box::new(move |_, _, result, _, _| tx.send(result).unwrap()),
    );
    assert!(rx.try_recv().is_err());
    super::manage_services(app.handle(), &desktop);
    assert!(Arc::ptr_eq(
        &desktop.storage.vault,
        &app.state::<Arc<lifedesk_vault::Vault>>()
    ));
    assert!(ready.set(Ok(desktop)).is_ok());
    assert!(matches!(
        rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        InvokeResponse::Ok(_)
    ));

    // Invalid inputs stop before discovery, dialogs, credentials or generation.
    let request = json!({"requestId":"chat","purpose":"answer","serviceId":"absent","recipientId":"none",
        "scope":{"conversationId":"c","vaultId":null,"docId":null,"vaultIds":[]},
        "input":"查询","notes":[],"history":[],"memories":[]});
    let mut selected = request.clone();
    selected["requestId"] = json!("selected");
    selected["modelChoice"] = json!({"model":"fixture","effort":null});
    let commands = [
        (
            "assistant_settings",
            json!({}),
            Ok(json!({"services":[],"defaultServiceId":null,"bindings":[],"revision":"initial"})),
        ),
        (
            "assistant_save_service",
            json!({"service":{"id":null,"name":"本机测试","endpoint":"invalid","account":"sample",
            "model":"text","stream":false,"price":null,"recipientId":null,"apiKey":null}}),
            Err("invalidEndpoint"),
        ),
        (
            "assistant_save_service",
            json!({"service":{"name":"虚构助手","endpoint":"assistant://codex/extra",
            "account":"sample","model":"default","stream":false,"price":null,"apiKey":null}}),
            Err("invalidEndpoint"),
        ),
        (
            "assistant_save_service",
            json!({"service":{"name":"虚构助手","endpoint":"assistant://codex",
            "account":"sample","model":"default","stream":true,"price":null,"apiKey":null}}),
            Err("invalidInput"),
        ),
        (
            "assistant_remove_service",
            json!({"serviceId":"absent","recipientId":"none"}),
            Err("unconfigured"),
        ),
        (
            "assistant_set_routing",
            json!({"routing":{"defaultServiceId":null,"bindings":[]},"revision":"stale"}),
            Err("recipientChanged"),
        ),
        ("assistant_usage", json!({}), Ok(json!([]))),
        (
            "assistant_test",
            json!({"serviceId":"absent","recipientId":"none","requestId":"probe"}),
            Err("unconfigured"),
        ),
        (
            "assistant_cancel",
            json!({"requestId":"chat"}),
            Ok(json!(false)),
        ),
        (
            "assistant_send",
            json!({"request":request,"channel":"__CHANNEL__:22"}),
            Err("cancelled"),
        ),
        (
            "assistant_send",
            json!({"request":selected,"channel":"__CHANNEL__:23"}),
            Err("unconfigured"),
        ),
    ];
    for (name, args, expected) in commands {
        let invoke = || ipc(name, args.clone());
        assert!(
            get_ipc_response(&other, invoke()).unwrap_err().is_string(),
            "{name}"
        );
        let mut remote = invoke();
        remote.url = "https://example.invalid".parse().unwrap();
        assert!(
            get_ipc_response(&view, remote).unwrap_err().is_string(),
            "{name}"
        );
        let actual = get_ipc_response(&view, invoke());
        match expected {
            Ok(value) => assert_eq!(
                actual.unwrap().deserialize::<Value>().unwrap(),
                value,
                "{name}"
            ),
            Err(code) => assert_eq!(actual.unwrap_err()["code"], code, "{name}"),
        }
    }
    for field in ["endpoint", "account", "recipientId", "apiKey"] {
        let mut forged = selected.clone();
        forged["modelChoice"][field] = json!("untrusted");
        let invalid = ipc(
            "assistant_send",
            json!({"request":forged,"channel":"__CHANNEL__:24"}),
        );
        assert!(get_ipc_response(&view, invalid).unwrap_err().is_string());
    }
    // Exercise the metadata ACL and native check without probing an installed CLI.
    for command in ["assistant_discover", "assistant_codex_limits"] {
        let metadata = || ipc(command, json!({}));
        assert!(get_ipc_response(&other, metadata())
            .unwrap_err()
            .is_string());
        let mut remote = metadata();
        remote.url = "https://example.invalid".parse().unwrap();
        assert!(get_ipc_response(&view, remote).unwrap_err().is_string());
    }
    // Protect against a navigation that happened after IPC dispatch, too.
    view.navigate("https://example.invalid".parse().unwrap())
        .unwrap();
    for command in [
        "assistant_settings",
        "assistant_discover",
        "assistant_codex_limits",
    ] {
        let denied = get_ipc_response(&view, ipc(command, json!({}))).unwrap_err();
        assert_eq!(denied["code"], "permissionDenied");
    }
}

#[test]
fn assistant_cannot_start_when_durable_state_failed() {
    let host = Host::default();
    assert!(host
        .ready
        .set(Err(super::error("busy", "只读保护")))
        .is_ok());
    let app = handlers(mock_builder())
        .manage(host)
        .build(super::context())
        .unwrap();
    let view = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    assert_eq!(
        get_ipc_response(&view, ipc("assistant_settings", json!({}))).unwrap_err()["code"],
        "state"
    );
}

mod conflicts;
mod operations;
