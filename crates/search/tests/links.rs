use lifedesk_search::*;

const OLD: &str = include_str!("fixtures/old-note.md");
const EXPECTED: &str = include_str!("fixtures/converted-note.md");
const NOTE: &str = "工作/移交.md";

fn catalog() -> VaultPaths {
    VaultPaths::new([
        NOTE,
        "归档.md",
        "参考/费率 表 (旧).md",
        "工作/当日.md",
        "工作/月报.md",
        "历史/月报.md",
        "attachments/新 图.png",
        "assets/原图.png",
        "旧名.md",
    ])
}

#[test]
fn import_fixture_converts_only_unique_ordinary_links() {
    let result = convert_wiki_links(NOTE, OLD, &catalog());
    assert_eq!(result.text, EXPECTED);
    assert_eq!(result.changed, 3);
    let issues: Vec<_> = result
        .issues
        .iter()
        .map(|i| (i.kind, i.original.as_str()))
        .collect();
    use IssueKind::*;
    assert_eq!(
        issues,
        vec![
            (Ambiguous, "[[月报]]"),
            (Missing, "[[缺页]]"),
            (Fragment, "[[归档#索引]]"),
            (Fragment, "[[归档#^条目]]"),
            (Embedded, "![[归档]]"),
            (Embedded, "![[相片.png|100]]")
        ]
    );
    for issue in result.issues {
        assert_eq!(&OLD[issue.range.start..issue.range.end], issue.original);
        assert_eq!(
            OLD[..issue.range.start].encode_utf16().count(),
            issue.range.start_utf16
        );
    }
    assert_eq!(convert_wiki_links(NOTE, EXPECTED, &catalog()).changed, 0);
    let parsed = parse_references(NOTE, EXPECTED);
    let destinations: Vec<_> = parsed
        .references
        .iter()
        .filter_map(|r| r.resolved_path.as_deref())
        .collect();
    assert_eq!(
        destinations,
        [
            "归档.md",
            "参考/费率 表 (旧).md",
            "工作/当日.md",
            "归档.md",
            "attachments/新 图.png"
        ]
    );
}

#[test]
fn rename_five_sources_and_preserve_aliases_titles_and_examples() {
    for (source, rel) in [
        ("移交.md", ""),
        ("历史/移交.md", "../"),
        ("历史/九月/移交.md", "../../"),
        ("人员/甲.md", "../"),
        ("人员/乙.md", "../"),
    ] {
        let text = format!(
            "📚 [我的 **原名**]({rel}旧名.md \"旧名.md\") 和 旧名.md\r\n\r\n`[原](旧名.md)`"
        );
        let expected = text.replacen(
            &format!("({rel}旧名.md"),
            &format!("({rel}参考/新%20名%23A.md"),
            1,
        );
        let report =
            rewrite_links_on_rename(source, &text, "旧名.md", "参考/新 名#A.md", &catalog());
        assert_eq!(report.text, expected);
        assert_eq!(report.changed, 1);
        assert!(report.issues.is_empty());
    }

    let report = rewrite_links_on_rename(NOTE, OLD, "归档.md", "完成.md", &catalog());
    assert_eq!(
        report.text,
        OLD.replacen("[自定义文字](../归档.md", "[自定义文字](../完成.md", 1)
    );
}

#[test]
fn moving_the_source_rebases_images_self_links_and_outgoing_links() {
    let text = "[自身](./移交.md) ![图](<../attachments/新 图.png> \"图题\") [伙伴](当日.md) [原图](../assets/原图.png)";
    let moved = rewrite_links_on_rename(NOTE, text, NOTE, "备份/冬季/复核.md", &catalog());
    assert_eq!(moved.text, "[自身](复核.md) ![图](<../../attachments/新%20图.png> \"图题\") [伙伴](../../工作/当日.md) [原图](../../assets/原图.png)");
    assert_eq!(moved.changed, 4);
}

#[test]
fn shared_definition_is_replaced_once_and_reference_images_survive() {
    let text = "![图一][image] ![图二][IMAGE]\n\n[image]: <../assets/原图.png> '标题'\n";
    let parsed = parse_references(NOTE, text);
    assert_eq!(parsed.references.len(), 2);
    assert!(parsed
        .references
        .iter()
        .all(|r| r.kind == ReferenceKind::Image
            && r.resolved_path.as_deref() == Some("assets/原图.png")));
    let result = rewrite_links_on_rename(
        NOTE,
        text,
        "assets/原图.png",
        "assets/二 (2).png",
        &catalog(),
    );
    assert_eq!(result.changed, 1);
    assert_eq!(result.text, text.replace("原图.png", "二%20%282%29.png"));
}

#[test]
fn references_decode_once_and_never_follow_unsafe_or_external_targets() {
    let text = r#"[有效](../参考/费率%20表%20\(旧\).md) [外](https://example.invalid/n.md) ![远](//example.invalid/a.png)
[越界](../../秘密.md) [绝对](/秘密.md) [文件](file:///outside.md) [盘符](C:/outside.md)
[编码](..%2F..%2F秘密.md) [斜杠](..%5C旧名.md) [点](%2e%2e/旧名.md) [异常](%zz)
[章节](../旧名.md#章节) [查询](../旧名.md?x=1) [未知](../没有.md) <img src="other.png"/>"#;
    let parsed = parse_references(NOTE, text);
    assert_eq!(parsed.references.len(), 4, "{parsed:?}");
    assert_eq!(
        parsed.references[0].resolved_path.as_deref(),
        Some("参考/费率 表 (旧).md")
    );
    let report = rewrite_links_on_rename(NOTE, text, "旧名.md", "新名.md", &catalog());
    assert_eq!(report.text, text);
    assert_eq!(report.issues.len(), 14, "{:?}", report.issues);
    for kind in [
        IssueKind::UnsafePath,
        IssueKind::Missing,
        IssueKind::Unsupported,
        IssueKind::External,
        IssueKind::Fragment,
    ] {
        assert!(report.issues.iter().any(|issue| issue.kind == kind));
    }
}

#[test]
fn uncertain_syntax_metadata_and_examples_cannot_become_changes() {
    let sources = [
        "\u{feff}---\r\ntitle: '[[归档]]'\r\nlink: '[例](../旧名.md)'\r\n---\r\n",
        "+++\nx = '[[归档]] [例](../旧名.md)'\n+++\n",
        "---\n[[归档]] [例](../旧名.md)\n",
        "~~~rust\n[[归档]] [例](../旧名.md)\n~~~",
        "> ```\n> [[归档]] [例](../旧名.md)\n> ```",
        "``example ` [[归档]] [例](../旧名.md)``",
        "行内 <code>[[归档]] [例](../旧名.md)</code>",
        "示例 $[[归档]] [例](../旧名.md)$",
        "示例 [[归档|多|别名]] [[归档|]] [[[归档]]] [[归档|[例](../旧名.md)]]",
        "[显示 [[归档]]](../归档.md) [[归档]](../归档.md)",
        r"\[[归档]] \[例](../旧名.md)",
        "[[../../旧名]] [[旧名#小节]] ![[旧名|外观]]",
    ];
    for text in sources {
        let converted = convert_wiki_links(NOTE, text, &catalog());
        assert_eq!(converted.text, text);
        let renamed = rewrite_links_on_rename(NOTE, text, "旧名.md", "替代.md", &catalog());
        assert_eq!(renamed.text, text);
    }
}

#[test]
fn prefer_unambiguous_paths_including_explicit_relative_links() {
    let result = convert_wiki_links(
        NOTE,
        "[[月报]] [[工作/月报|本月]] [[./月报]] [[../历史/月报.md]]",
        &catalog(),
    );
    assert_eq!(
        result.text,
        "[[月报]] [本月](月报.md) [./月报](月报.md) [../历史/月报.md](../历史/月报.md)"
    );
    assert_eq!(result.issues[0].kind, IssueKind::Ambiguous);
    let paths = VaultPaths::new(["Refund.md", "refund.md"]);
    let text = "[别名](Refund.md)";
    let refused = rewrite_links_on_rename("index.md", text, "Refund.md", "refund.md", &paths);
    assert_eq!(refused.changed, 0);
    assert_eq!(refused.issues[0].kind, IssueKind::Ambiguous);
    let safe = rewrite_links_on_rename(
        "index.md",
        text,
        "Refund.md",
        "refund.md",
        &VaultPaths::new(["Refund.md"]),
    );
    assert_eq!(safe.text, "[别名](refund.md)");
    let unsafe_path = rewrite_links_on_rename(NOTE, text, "旧名.md", "../out.md", &catalog());
    assert_eq!(unsafe_path.issues[0].kind, IssueKind::UnsafePath);
}

#[test]
fn only_parser_confirmed_destinations_change_even_with_lookalikes() {
    let text = r#"[`](旧名.md)`](旧名.md "标题 ](旧名.md)") [![插图](旧名.md)](旧名.md)"#;
    let paths = catalog();
    let result = rewrite_links_on_rename("目录.md", text, "旧名.md", "完成.md", &paths);
    assert_eq!(
        result.text,
        r#"[`](旧名.md)`](完成.md "标题 ](旧名.md)") [![插图](完成.md)](完成.md)"#
    );
    assert_eq!(result.changed, 3);
    let escaped = r#"[示例](旧名&#46;md "示例 ](旧名.md)")"#;
    let result = rewrite_links_on_rename("目录.md", escaped, "旧名.md", "完成.md", &paths);
    assert_eq!(result.text, escaped);
    assert_eq!(result.issues[0].kind, IssueKind::Unsupported);
}

#[test]
fn comments_preformatted_examples_and_malformed_constructs_are_conservative() {
    let text = "%% [[旧名]] [别名](旧名.md) %%\n\n<pre>[[旧名]]</pre>\n\n[[旧名]] [别名](旧名.md)";
    let paths = catalog();
    let report = convert_wiki_links("目录.md", text, &paths);
    assert_eq!(report.changed, 1);
    assert!(report.text.ends_with("[旧名](旧名.md) [别名](旧名.md)"));
    let moved = rewrite_links_on_rename("目录.md", text, "旧名.md", "新名.md", &paths);
    assert_eq!(moved.changed, 1);
    assert!(moved.text.ends_with("[[旧名]] [别名](新名.md)"));
    for unknown in [
        "![[图.png]]",
        "![图](无效 空格.png)",
        "[标记][missing]",
        "[[../目录]]",
        "<img src='图.png'/>",
        "[[未完成",
        "[[旧名|A|B]]",
    ] {
        let result = parse_references("目录.md", unknown);
        assert!(!result.issues.is_empty(), "{unknown} -> {result:?}");
    }
}

#[test]
fn generated_destinations_round_trip_escaped_punctuation_and_unicode() {
    let targets = [
        "图 片(a).png",
        "报价#1%.md",
        "问号?号.md",
        "x+y&z.jpg",
        "示意　图.png",
        "标记[1].md",
        "💡.md",
    ];
    for target in targets {
        let out = rewrite_links_on_rename(
            "index.md",
            "[原](old.md)",
            "old.md",
            target,
            &VaultPaths::new(["old.md"]),
        );
        assert_eq!(out.changed, 1);
        let references = parse_references("index.md", &out.text);
        assert_eq!(
            references.references[0].resolved_path.as_deref(),
            Some(target)
        );
        assert!(references.issues.is_empty());
    }
}
