use lifedesk_search::*;
use serde_json::json;
use std::sync::atomic::AtomicBool;
use tempfile::{tempdir, TempDir};

fn doc(vault: &str, id: &str, path: &str, text: &str) -> Document {
    Document {
        vault_id: vault.into(),
        doc_id: id.into(),
        revision: "r1".into(),
        path: path.into(),
        text: text.into(),
    }
}

fn index(docs: &[Document]) -> (TempDir, SearchIndex) {
    let dir = tempdir().unwrap();
    let mut db = SearchIndex::open(dir.path().join("index.db")).unwrap();
    db.rebuild(docs).unwrap();
    (dir, db)
}

fn search(db: &SearchIndex, query: &str) -> Vec<SearchHit> {
    db.search(&SearchQuery::new(query, ["a"])).unwrap()
}

#[test]
fn chunks_are_atomic_and_scoped_including_removal_and_path_reuse() {
    let (_dir, mut db) = index(&[
        doc("a", "one", "正文.md", "原文"),
        doc("a", "two", "其他.md", "保留"),
        doc("b", "one", "正文.md", "另一库"),
    ]);
    let before = db.inventory("a").unwrap();
    let replacements = [
        doc("a", "new", "正文.md", "更新"),
        doc("a", "bad", "../x", "失败"),
    ];
    assert!(matches!(
        db.apply("a", &["one".into()], &replacements),
        Err(Error::InvalidDocument)
    ));
    assert!(matches!(
        db.apply("b", &["one".into()], &replacements[..1]),
        Err(Error::WrongVault)
    ));
    assert_eq!(db.inventory("a").unwrap(), before);
    assert_eq!(search(&db, "原文").len(), 1);
    db.apply("a", &["one".into()], &replacements[..1]).unwrap();
    assert!(search(&db, "原文").is_empty());
    assert_eq!(
        db.inventory("a").unwrap()[0],
        IndexedNote {
            doc_id: "new".into(),
            path: "正文.md".into(),
            revision: "r1".into(),
        }
    );
    assert_eq!(db.document_count().unwrap(), 3);
    db.apply("a", &["new".into(), "two".into()], &[]).unwrap();
    assert_eq!(db.document_count().unwrap(), 1);
    assert_eq!(db.inventory("b").unwrap()[0].doc_id, "one");
    db.check_integrity().unwrap();
}

fn slice(text: &str, range: TextRange) -> &str {
    assert_eq!(
        text[..range.start].encode_utf16().count(),
        range.start_utf16
    );
    assert_eq!(text[..range.end].encode_utf16().count(), range.end_utf16);
    &text[range.start..range.end]
}

#[test]
fn chinese_bigrams_latin_numbers_and_source_offsets_after_width_and_space_folding() {
    let body="\u{feff}---\r\nid: 不参与检索\r\n---\r\n# 操作 🪂\r\n\r\n## 付款 **核对**\r\n\r\n先作📦记录。退款ＡＰＩ７　 \t ２４０９，完成。\r\n同段连续行。\r\n";
    let (_dir, db) = index(&[doc("a", "one", "流程/收款.md", body)]);
    for (query, expected) in [
        ("退款", "退款"),
        ("退", "退"),
        ("退款api7 2409", "退款ＡＰＩ７　 \t ２４０９"),
        ("ＡＰＩ７", "ＡＰＩ７"),
        ("2409", "２４０９"),
        ("完成。 同段", "完成。\r\n同段"),
    ] {
        let hits = search(&db, query);
        assert_eq!(hits.len(), 1, "{query:?} -> {hits:?}");
        let hit = &hits[0];
        assert_eq!(hit.section.as_deref(), Some("付款 核对"));
        assert_eq!(hit.field, MatchField::Body);
        assert_eq!(slice(body, hit.range), expected);
        assert_eq!(slice(body, hit.snippet_range), hit.snippet);
        assert_eq!(hit.revision, "r1");
        assert!(hit.block_id.is_some());
    }
    for miss in ["API", "PI7", "240", "不参与检索", " ", "尽早"] {
        assert!(search(&db, miss).is_empty(), "{miss}");
    }
}

#[test]
fn heading_path_body_precedence_and_repeated_fragments() {
    let body = "有退款。\n\n有退款。\n\n退款完成。\n\n退款检查。";
    let (_dir, db) = index(&[
        doc("a", "body", "流程/收款.md", body),
        doc("a", "path", "退款/例外.md", "记录"),
        doc("a", "title2", "规则/退款规则.md", "操作"),
        doc("a", "title", "规则/退款.md", "操作"),
        doc("b", "title", "规则/退款.md", "不可带出"),
    ]);
    let hits = search(&db, "退款");
    let order: Vec<_> = hits.iter().map(|h| (h.doc_id.as_str(), h.field)).collect();
    assert_eq!(
        order,
        [
            ("title", MatchField::Title),
            ("title2", MatchField::Title),
            ("path", MatchField::Path),
            ("body", MatchField::Body),
            ("body", MatchField::Body)
        ]
    );
    assert_ne!(hits[3].snippet, hits[4].snippet);
    assert_eq!(slice(&hits[0].title, hits[0].range), "退款");
    assert_eq!(slice(&hits[2].path, hits[2].range), "退款");
    assert_eq!(hits[0].snippet, "操作");
    let mut q = SearchQuery::new("退款", ["a"]);
    q.per_document = 1;
    q.limit = 3;
    assert_eq!(db.search(&q).unwrap().len(), 3);
    q.char_budget = 3;
    assert_eq!(
        db.search(&q)
            .unwrap()
            .iter()
            .map(|h| h.snippet.chars().count())
            .sum::<usize>(),
        3
    );
    q.char_budget = 0;
    assert!(db.search(&q).unwrap().is_empty());
}

#[test]
fn complete_question_recalls_both_business_topics_without_an_all_words_gate() {
    let (_dir, db) = index(&[
        doc(
            "a",
            "rule",
            "订单退款规则.md",
            "## 拒收\n\n已经发货的订单，待退件签收后退款。",
        ),
        doc(
            "a",
            "ledger",
            "库存台账.md",
            "## 入库\n\n仓库验收后恢复库存。",
        ),
        doc("a", "other", "色板.md", "选择红色。"),
        doc("b", "outside", "库存台账.md", "客户中途拒收禁止外发。"),
    ]);
    let hits = search(&db, "已发货订单如果客户中途拒收，退款和库存怎么处理？");
    assert!(hits
        .iter()
        .any(|h| h.doc_id == "rule" && h.title == "订单退款规则"));
    assert!(hits
        .iter()
        .any(|h| h.doc_id == "ledger" && h.title == "库存台账"));
    assert!(hits
        .iter()
        .all(|h| h.vault_id == "a" && h.doc_id != "other"));
    assert!(search(&db, "库存API2025").is_empty());
    assert!(search(&db, "客户退款").is_empty());
}

#[test]
fn scoped_query_never_widens_when_preferred_or_locked() {
    let (_dir, db) = index(&[
        doc("a", "same", "退款.md", "甲方"),
        doc("b", "same", "物流.md", "乙方退款规则"),
        doc("b", "other", "杂项.md", "其他退款"),
        doc("other", "same", "退款.md", "绝不外发"),
    ]);
    let mut q = SearchQuery::new("退款", ["a", "b"]);
    q.preferred_vault_id = Some("b".into());
    let hits = db.search(&q).unwrap();
    assert_eq!(hits[0].vault_id, "b");
    assert_eq!(hits.last().unwrap().vault_id, "a");
    q.preferred_vault_id = Some("other".into());
    assert!(db.search(&q).unwrap().iter().all(|h| h.vault_id != "other"));
    q.doc_id = Some("same".into());
    assert!(matches!(db.search(&q), Err(Error::InvalidScope)));
    q.vault_ids = vec!["b".into()];
    let hits = db.search(&q).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].doc_id, "same");
    assert_eq!(hits[0].vault_id, "b");
    q.vault_ids.clear();
    assert!(db.search(&q).unwrap().is_empty());
}

#[test]
fn single_character_fallback_crosses_batches_and_can_stop() {
    let mut docs: Vec<_> = (0..600)
        .map(|n| doc("a", &n.to_string(), &format!("测试/{n}.md"), "资料"))
        .collect();
    docs.extend([
        doc("a", "late", "其他.md", "珀"),
        doc("a", "folder", "珀/提示.md", ""),
        doc("a", "heading", "琥珀.md", ""),
        doc("b", "hidden", "珀.md", "珀"),
    ]);
    let (_dir, db) = index(&docs);
    let hits = search(&db, "珀");
    assert_eq!(
        hits.iter().map(|h| h.doc_id.as_str()).collect::<Vec<_>>(),
        ["heading", "folder", "late"]
    );
    let stop = AtomicBool::new(true);
    assert!(matches!(
        db.search_cancellable(&SearchQuery::new("珀", ["a"]), &stop),
        Err(Error::Cancelled)
    ));
    assert!(search(&db, "锟").is_empty());
}

#[test]
fn upsert_remove_reopen_rebuild_and_stale_hit_recheck() {
    let mut first = doc("a", "same", "日历.md", "上月记录。\n\n不变段落。");
    let second = doc("b", "same", "日历.md", "上月记录。");
    let (dir, mut db) = index(&[first.clone(), second.clone()]);
    let unchanged = search(&db, "不变段落").remove(0);
    let old = search(&db, "上月").remove(0);
    assert!(db.is_hit_current(&old).unwrap());
    first.text = "增加一段。\n\n本月记录。\n\n不变段落。".into();
    first.revision = "r2".into();
    db.upsert(&first).unwrap();
    assert!(search(&db, "上月").is_empty());
    assert!(!db.is_hit_current(&old).unwrap());
    let new = search(&db, "本月").remove(0);
    let shifted = search(&db, "不变段落").remove(0);
    assert_eq!(shifted.block_id, unchanged.block_id);
    assert_ne!(shifted.range, unchanged.range);
    assert_eq!(slice(&first.text, shifted.range), "不变段落");
    first.path = "记录/月历.md".into();
    db.upsert(&first).unwrap();
    assert!(!db.is_hit_current(&new).unwrap());
    drop(db);
    let mut db = SearchIndex::open(dir.path().join("index.db")).unwrap();
    assert_eq!(search(&db, "月历")[0].path, "记录/月历.md");
    assert!(db.remove("a", "same").unwrap());
    assert!(!db.remove("a", "same").unwrap());
    assert!(search(&db, "本月").is_empty());
    assert!(!db.is_current("a", "same", "r2").unwrap());
    assert!(db.is_current("b", "same", "r1").unwrap());
    db.rebuild_vault("a", &[first]).unwrap();
    assert_eq!(search(&db, "本月").len(), 1);
    db.rebuild_vault("a", &[]).unwrap();
    assert!(search(&db, "本月").is_empty());
    assert!(db.is_current("b", "same", "r1").unwrap());
    db.rebuild(&[]).unwrap();
    assert!(!db.is_current("b", "same", "r1").unwrap());
}

#[test]
fn failed_refresh_rolls_back_all_derived_tables() {
    let d = doc("a", "a", "一.md", "旧文 [注](二.md)");
    let other = doc("a", "b", "二.md", "另一篇");
    let (_dir, mut db) = index(&[d.clone(), other.clone()]);
    assert!(db.upsert(&doc("a", "a", "二.md", "路径冲突")).is_err());
    assert!(db.rebuild(&[other.clone(), other]).is_err());
    assert!(matches!(
        db.upsert(&doc("a", "a", "../out.md", "无效")),
        Err(Error::InvalidDocument)
    ));
    assert!(matches!(
        db.rebuild_vault("b", &[d]),
        Err(Error::WrongVault)
    ));
    assert_eq!(search(&db, "旧文").len(), 1);
    assert_eq!(db.backlinks("a", "二.md").unwrap().len(), 1);
    assert_eq!(search(&db, "另一篇").len(), 1);
}

#[test]
fn unrelated_sqlite_database_is_never_reinitialized() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("state.sqlite");
    let state = rusqlite::Connection::open(&file).unwrap();
    state
        .execute_batch("CREATE TABLE marker(value INTEGER); INSERT INTO marker VALUES (17);")
        .unwrap();
    assert!(matches!(SearchIndex::open(&file), Err(Error::InvalidIndex)));
    assert_eq!(
        state
            .query_row("SELECT value FROM marker", [], |r| r.get::<_, i32>(0))
            .unwrap(),
        17
    );
    assert_eq!(
        state
            .query_row("SELECT count(*) FROM sqlite_schema", [], |r| r
                .get::<_, i32>(0))
            .unwrap(),
        1
    );
}

#[test]
fn links_and_attachments_follow_single_document_updates_with_same_vault_backlinks() {
    let mut source=doc("a","source","今天/周记.md","[一](../归档.md) [[归档|旧事]] ![粘贴](../attachments/A%20B.png) ![原图](../assets/本地.png)");
    let same = doc(
        "b",
        "source",
        "今天/周记.md",
        "[二](../归档.md) ![粘贴](../attachments/A%20B.png)",
    );
    let target = doc("a", "target", "归档.md", "");
    let (_dir, mut db) = index(&[source.clone(), same, target]);
    let refs = db.references("a", "source").unwrap().unwrap();
    assert_eq!(refs.report.references.len(), 4);
    assert_eq!(
        refs.report.references[1].resolved_path.as_deref(),
        Some("归档.md")
    );
    assert_eq!(refs.report.references[1].label, "旧事");
    assert_eq!(db.backlinks("a", "归档.md").unwrap().len(), 2);
    assert_eq!(db.backlinks("b", "归档.md").unwrap().len(), 1);
    assert_eq!(db.backlinks("a", "attachments/A B.png").unwrap().len(), 1);
    assert_eq!(
        db.backlinks("a", "assets/本地.png").unwrap()[0].revision,
        "r1"
    );
    db.upsert(&doc("a", "other", "另一个/归档.md", "")).unwrap();
    assert_eq!(db.backlinks("a", "归档.md").unwrap().len(), 1);
    assert_eq!(db.backlinks("a", "另一个/归档.md").unwrap().len(), 0);
    assert_eq!(
        db.references("a", "source")
            .unwrap()
            .unwrap()
            .report
            .references[1]
            .resolved_path,
        None
    );
    db.remove("a", "other").unwrap();
    assert_eq!(db.backlinks("a", "归档.md").unwrap().len(), 2);
    source.revision = "r2".into();
    source.text = "仅[新址](../其他.md)".into();
    db.upsert(&source).unwrap();
    assert!(db.backlinks("a", "归档.md").unwrap().is_empty());
    assert!(db.backlinks("a", "attachments/A B.png").unwrap().is_empty());
    assert_eq!(db.backlinks("a", "其他.md").unwrap()[0].revision, "r2");
    assert_eq!(db.backlinks("b", "attachments/A B.png").unwrap().len(), 1);
    db.remove("a", "source").unwrap();
    assert!(db.references("a", "source").unwrap().is_none());
    assert!(db.backlinks("a", "其他.md").unwrap().is_empty());
}

#[test]
fn snippets_center_on_match_in_long_paragraph_and_respect_unicode_budget() {
    let text = format!("{}🔎退货规则{}", "甲方".repeat(5000), "乙".repeat(200));
    let (_dir, db) = index(&[doc("a", "id", "正文.md", &text)]);
    let mut q = SearchQuery::new("退货规则", ["a"]);
    q.char_budget = 15;
    let hit = db.search(&q).unwrap().remove(0);
    assert_eq!(hit.snippet.chars().count(), 15);
    assert_eq!(slice(&text, hit.snippet_range), hit.snippet);
    assert_eq!(slice(&text, hit.range), "退货规则");
    assert!(hit.snippet.contains("🔎退货规则"));
}

#[test]
fn camel_case_contract_and_literal_query_syntax() {
    let d = doc("a", "id", "样本.md", "说明");
    assert_eq!(
        serde_json::to_value(&d).unwrap(),
        json!({"vaultId":"a","docId":"id","path":"样本.md","revision":"r1","text":"说明"})
    );
    let (_dir, db) = index(&[d]);
    let q: SearchQuery = serde_json::from_value(json!({"query":"说明","vaultIds":["a"]})).unwrap();
    assert_eq!(q.per_document, 2);
    let h = db.search(&q).unwrap().remove(0);
    let v = serde_json::to_value(&h).unwrap();
    assert_eq!(v["docId"], "id");
    assert_eq!(v["field"], "body");
    assert_eq!(v["snippetRange"]["endUtf16"], 2);
    assert_eq!(serde_json::from_value::<SearchHit>(v).unwrap(), h);
    for expression in ["*", "\" OR -", "END) NOT *", "a:b", "NEAR()", "( OR )"] {
        assert!(search(&db, expression).is_empty());
    }
}

#[test]
fn exact_mixed_query_rejects_a_longer_identifier_at_the_first_position() {
    let body = "退款API1234 后面有退款API12，检查完成。";
    let (_dir, db) = index(&[doc("a", "one", "工单.md", body)]);
    let result = search(&db, "退款api12");
    assert_eq!(slice(body, result[0].range), "退款API12");
    assert_eq!(result[0].range.start, body.rfind("退款API12").unwrap());
    let (_dir, db) = index(&[doc("a", "one", "工单.md", "订单　API22")]);
    let hits = search(&db, "订单api22");
    assert_eq!(slice("订单　API22", hits[0].range), "订单　API22");
}

#[test]
fn a_tiny_budget_never_returns_the_same_block_twice() {
    let (_dir, db) = index(&[doc("a", "one", "审批.md", "审批中")]);
    let mut q = SearchQuery::new("审批", ["a"]);
    q.char_budget = 4;
    let hits = db.search(&q).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].snippet, "审批中");
}

#[test]
fn ambiguous_wiki_reports_track_catalog_changes_with_original_spelling() {
    let source = doc("a", "one", "说明.md", "要看 [[ 旧名 |另一个名字]]");
    let (_dir, mut db) = index(&[source]);
    let issues = |db: &SearchIndex| db.references("a", "one").unwrap().unwrap().report.issues;
    assert_eq!(issues(&db)[0].kind, IssueKind::Missing);
    db.upsert(&doc("a", "x", "X/旧名.md", "")).unwrap();
    assert!(issues(&db).is_empty());
    db.upsert(&doc("a", "y", "Y/旧名.md", "")).unwrap();
    assert_eq!(issues(&db)[0].kind, IssueKind::Ambiguous);
    assert_eq!(issues(&db)[0].original, "[[ 旧名 |另一个名字]]");
}
