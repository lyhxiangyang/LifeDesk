//! Conflict receipts and the first search after an external edit.
use super::*;

fn rewrite_preserving_metadata(path: PathBuf, content: &str) {
    let before = path.metadata().unwrap();
    assert_eq!(before.len(), content.len() as u64);
    fs::write(&path, content).unwrap();
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(before.modified().unwrap())
        .unwrap();
    assert_eq!(
        path.metadata().unwrap().modified().unwrap(),
        before.modified().unwrap()
    );
}

#[test]
fn save_conflict_indexes_only_the_disk_revision_before_the_first_search() {
    let (f, app) = Fixture::open();
    let note = f.create(&app, "候鸟.md", "云雀起飞。");
    let other = f.create(&app, "湿地.md", "芦苇摇曳。");
    assert_eq!(f.search(&app, "云雀")[0]["docId"], note["info"]["id"]);
    rewrite_preserving_metadata(f.file("候鸟.md"), "雪雁归来。");
    fs::write(f.file("新建.md"), "林间步道").unwrap();

    let issue = failed(&app, save(&note, "云雀起飞。风筝", "manual"));
    assert_eq!(issue.code, "conflict");
    // The first query is for a term the old index cannot possibly match.
    let hits = f.search(&app, "雪雁");
    assert_eq!(hits[0]["docId"], note["info"]["id"]);
    assert_ne!(hits[0]["revision"], note["info"]["version"]);
    assert_eq!(f.search(&app, "云雀"), json!([]));
    assert_eq!(f.search(&app, "风筝"), json!([]));
    assert_eq!(
        f.search(&app, "芦苇")[0]["revision"],
        other["info"]["version"]
    );
    assert_eq!(f.search(&app, "步道"), json!([]));
    assert_eq!(fs::read_to_string(f.file("候鸟.md")).unwrap(), "雪雁归来。");
    let draft = &ok(&app, json!({"action":"listDrafts","vaultId":f.vault}))[0];
    assert_eq!(draft["paused"], true);
    assert_eq!(draft["content"], "云雀起飞。风筝");
    assert_eq!(draft["baseVersion"], note["info"]["version"]);
    let batch = app
        .storage
        .vault
        .batch(issue.batch_id.as_ref().unwrap())
        .unwrap();
    assert_eq!(batch.status, "review");
    assert_eq!(
        batch.items[0].error.as_ref().unwrap().message,
        issue.message
    );
}

#[test]
fn batch_conflict_indexes_only_the_selected_changed_note_before_the_first_search() {
    let (f, app) = Fixture::open();
    let a = f.create(&app, "a.md", "绿茶");
    let b = f.create(&app, "b.md", "苹果");
    let c = f.create(&app, "c.md", "花生");
    let preview = ok(
        &app,
        json!({"action":"preview","changes":[
            change(&a,"a","茶壶"),change(&b,"b","果汁"),change(&c,"c","点心")
        ]}),
    );
    wait_index(&app);
    rewrite_preserving_metadata(f.file("b.md"), "黄梨");
    rewrite_preserving_metadata(f.file("c.md"), "核桃");
    let request = confirm(&preview, &["a", "b"], "batch");
    let batch = ok(&app, request.clone());
    assert_eq!(batch["status"], "review");
    let items = batch["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    let conflict = items.iter().find(|item| item["id"] == "b").unwrap();
    assert_eq!(conflict["error"]["code"], "conflict");
    assert_eq!(f.search(&app, "黄梨")[0]["docId"], b["info"]["id"]);
    for absent in ["苹果", "果汁", "茶壶", "核桃", "点心"] {
        assert_eq!(f.search(&app, absent), json!([]));
    }
    assert_eq!(f.search(&app, "绿茶")[0]["revision"], a["info"]["version"]);
    assert_eq!(fs::read_to_string(f.file("c.md")).unwrap(), "核桃");
    rewrite_preserving_metadata(f.file("b.md"), "山竹");
    assert_eq!(ok(&app, request), batch);
    assert_eq!(f.search(&app, "山竹"), json!([]));
}

#[test]
fn replaying_a_save_conflict_cannot_index_a_retired_id_or_a_different_vault() {
    let (f, app) = Fixture::open();
    let note = f.create(&app, "行程.md", "山路");
    let request = save(&note, "海岸", "autosave");
    wait_index(&app);
    rewrite_preserving_metadata(f.file("行程.md"), "河流");
    let original = failed(&app, request.clone());
    assert_eq!(original.code, "conflict");
    wait_index(&app);
    fs::remove_file(f.file("行程.md")).unwrap();
    assert_eq!(
        failed(&app, save(&note, "海岸", "missing")).code,
        "notFound"
    );
    #[cfg(unix)]
    {
        let outside = f.root.join("outside.md");
        fs::write(&outside, "界外").unwrap();
        std::os::unix::fs::symlink(outside, f.file("行程.md")).unwrap();
        assert_eq!(
            failed(&app, save(&note, "海岸", "linked")).code,
            "unsafePath"
        );
        assert_eq!(failed(&app, request.clone()), original);
        let query = SearchQuery::new("界外", [&f.vault]);
        let error = app
            .index
            .search(&query, &AtomicBool::new(false))
            .unwrap_err();
        assert_eq!(error.code, "staleNote");
        fs::remove_file(f.file("行程.md")).unwrap();
    }
    f.scan(&app);
    let replacement = f.create(&app, "行程.md", "平原");
    assert_ne!(replacement["info"]["id"], note["info"]["id"]);
    assert_eq!(failed(&app, request), original);
    assert_eq!(
        failed(&app, save(&note, "海岸", "retired")).code,
        "notFound"
    );
    let mut foreign = save(&replacement, "海岸", "foreign");
    foreign["request"]["vaultId"] = json!(app.register(&f.root, Some("远山")).unwrap().id);
    assert_eq!(failed(&app, foreign).code, "notFound");
    assert_eq!(
        f.search(&app, "平原")[0]["docId"],
        replacement["info"]["id"]
    );
    assert_eq!(f.search(&app, "海岸"), json!([]));
    assert_eq!(f.search(&app, "河流"), json!([]));
    assert!(app.index.status().error.is_none());
}

#[test]
fn save_conflicts_keep_their_receipts_with_an_empty_or_broken_index() {
    let (f, app) = Fixture::open();
    let a = f.create(&app, "a.md", "原稿");
    let b = f.create(&app, "b.md", "旧曲");
    wait_index(&app);
    drop(app);

    let index = f.data.join("search.sqlite3");
    fs::remove_file(&index).unwrap();
    let app = Desktop::open(f.data.clone()).unwrap();
    assert_eq!(app.index.status().count, 0);
    rewrite_preserving_metadata(f.file("a.md"), "新篇");
    let issue = failed(&app, save(&a, "草案", "empty"));
    assert_eq!(issue.code, "conflict");
    assert!(issue.batch_id.is_some());
    assert_eq!(f.search(&app, "新篇")[0]["docId"], a["info"]["id"]);
    assert_eq!(app.index.status().count, 1);
    wait_index(&app);
    drop(app);

    fs::write(index, "broken index").unwrap();
    let app = Desktop::open(f.data.clone()).unwrap();
    rewrite_preserving_metadata(f.file("b.md"), "新调");
    let request = save(&b, "草案", "broken");
    let issue = failed(&app, request.clone());
    assert_eq!(issue.code, "conflict");
    assert!(issue.batch_id.is_some());
    assert_eq!(failed(&app, request), issue);
    let query = SearchQuery::new("新调", [&f.vault]);
    let error = app
        .index
        .search(&query, &AtomicBool::new(false))
        .unwrap_err();
    assert_eq!(error.code, "indexUnavailable");
    assert_eq!(fs::read_to_string(f.file("b.md")).unwrap(), "新调");
}

#[test]
fn unreadable_conflict_preserves_verified_hits_and_backlinks_until_repaired() {
    let (f, app) = Fixture::open();
    let target = f.create(&app, "安排.md", "日历");
    let note = f.create(&app, "活动.md", "跑步 [日历](安排.md)");
    let other = f.create(&app, "展览.md", "水彩 [日历](安排.md)");
    let second = app.register(&f.root, Some("画室")).unwrap().id;
    let foreign = ok(
        &app,
        json!({"action":"createNote","vaultId":second,"path":"写生.md","content":"水彩"}),
    );
    let backlinks = || {
        ok(
            &app,
            json!({"action":"backlinks","vaultId":f.vault,"noteId":target["info"]["id"]}),
        )
    };
    let links = || {
        Connection::open(f.data.join("search.sqlite3"))
            .unwrap()
            .query_row("SELECT count(*) FROM search_links", [], |r| {
                r.get::<_, usize>(0)
            })
            .unwrap()
    };
    assert_eq!(backlinks().as_array().unwrap().len(), 2);
    assert_eq!(links(), 2);
    let preview = ok(
        &app,
        json!({"action":"preview","changes":[change(&note,"a","举重")]}),
    );
    wait_index(&app);
    // The batch verifies bytes, but the search worker must only index valid Markdown.
    fs::write(f.file("活动.md"), [0xff]).unwrap();
    let receipt = ok(&app, confirm(&preview, &["a"], "unreadable"));
    assert_eq!(receipt["items"][0]["error"]["code"], "conflict");
    let search = |q: &SearchQuery| app.index.search(q, &AtomicBool::new(false));
    let query = SearchQuery::new("游泳", [&f.vault]);
    assert_eq!(search(&query).unwrap_err().code, "staleNote");
    assert_eq!(app.index.status().count, 3);
    assert!(app.index.status().error.unwrap().contains("刷新"));
    assert_eq!(links(), 1);
    let mut scoped = SearchQuery::new("水彩", [&f.vault]);
    scoped.doc_id = Some(note["info"]["id"].as_str().unwrap().into());
    assert_eq!(search(&scoped).unwrap_err().code, "staleNote");
    scoped.doc_id = Some(other["info"]["id"].as_str().unwrap().into());
    assert_eq!(search(&scoped).unwrap().len(), 1);
    assert_eq!(f.search(&app, "水彩")[0]["docId"], other["info"]["id"]);
    assert_eq!(backlinks(), json!([other["info"]]));
    let both = search(&SearchQuery::new("水彩", [&f.vault, &second])).unwrap();
    assert_eq!(both.len(), 2);
    for expected in [&other, &foreign] {
        assert!(both.iter().any(|hit| hit.doc_id == expected["info"]["id"]));
    }
    assert_eq!(
        search(&SearchQuery::new("跑步", [&f.vault, &second]))
            .unwrap_err()
            .code,
        "staleNote"
    );
    assert!(search(&SearchQuery::new("跑步", [&second]))
        .unwrap()
        .is_empty());
    fs::write(f.file("活动.md"), "游泳").unwrap();
    ok(
        &app,
        json!({"action":"readNote","vaultId":f.vault,"noteId":note["info"]["id"]}),
    );
    assert_eq!(f.search(&app, "游泳")[0]["docId"], note["info"]["id"]);
    assert!(app.index.status().error.is_none());
    assert_eq!(f.search(&app, "跑步"), json!([]));
    assert_eq!(f.search(&app, "举重"), json!([]));
}
