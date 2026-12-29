use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Barrier,
    },
    thread,
    time::{Instant, SystemTime},
};

use lifedesk_importer::*;
use lifedesk_search::{parse_references, ReferenceKind};
use tempfile::TempDir;

// A single white pixel.
const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;";

struct Library {
    home: TempDir,
    source: PathBuf,
    parent: PathBuf,
}

impl Library {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().canonicalize().unwrap();
        let source = base.join("旧档");
        let parent = base.join("copies");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&parent).unwrap();
        Self {
            home,
            source,
            parent,
        }
    }

    fn write(&self, name: &str, bytes: impl AsRef<[u8]>) {
        let path = self.source.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn request(&self, name: &str) -> ImportRequest {
        ImportRequest {
            source: self.source.clone(),
            destination_parent: self.parent.clone(),
            folder_name: name.into(),
            registered_roots: Vec::new(),
        }
    }

    fn plan(&self) -> ImportPlan {
        preview(self.request("新库")).unwrap()
    }

    fn partial(&self) -> PathBuf {
        fs::read_dir(&self.parent)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .ends_with(".partial")
            })
            .unwrap()
    }

    fn isolated(&self, err: &ImportError) {
        assert!(!self.parent.join("新库").try_exists().unwrap());
        let name = err.partial_dir.as_deref().unwrap();
        assert!(name.starts_with(".lifedesk-import-") && name.ends_with(".partial"));
        assert_eq!(Path::new(name).components().count(), 1);
        assert!(self.parent.join(name).is_dir());
    }
}

fn preview(request: ImportRequest) -> Result<ImportPlan, ImportError> {
    plan_import(request, &AtomicBool::new(false), |_| {})
}

fn execute(plan: ImportPlan) -> Result<ImportedVault, ImportError> {
    execute_import(plan, &AtomicBool::new(false), |_| {})
}

#[derive(Debug, PartialEq)]
struct Snapshot {
    modified: SystemTime,
    data: Option<Vec<u8>>,
    #[cfg(unix)]
    inode: u64,
}

fn snapshot(base: &Path) -> BTreeMap<PathBuf, Snapshot> {
    let mut paths = vec![base.to_owned()];
    let mut map = BTreeMap::new();
    while let Some(path) = paths.pop() {
        let metadata = fs::symlink_metadata(&path).unwrap();
        if metadata.is_dir() {
            paths.extend(
                fs::read_dir(&path)
                    .unwrap()
                    .map(|entry| entry.unwrap().path()),
            );
        }
        map.insert(
            path.strip_prefix(base).unwrap().to_owned(),
            Snapshot {
                modified: metadata.modified().unwrap(),
                data: metadata.is_file().then(|| fs::read(&path).unwrap()),
                #[cfg(unix)]
                inode: std::os::unix::fs::MetadataExt::ino(&metadata),
            },
        );
    }
    map
}

#[test]
fn copied_vault_is_independent_and_original_is_unchanged() {
    let lib = Library::new();
    let note = concat!(
        "\u{feff}---\r\nsample: '[[一 览]]'\r\n---\r\n",
        "🍀 [[一 览|本季]] [[./计划]] [[分组/重名]]\r\n",
        "[[重名]] [[遗失]] [[一 览#摘要]] [[一 览#^段]] ![[一 览]] ![[图 片.gif|64]]\r\n",
        "![图](../assets/图%20片.gif) ![同图][pic]\r\n\r\n",
        "[pic]: <../assets/图 片.gif>\r\n\r\n",
        "[越界](../../z.md) [网络](https://example.invalid/private) [[坏|别|名]]\r\n",
        "`[[一 览]]` %% [[一 览]] %%\r\n\r\n~~~md\r\n[[一 览]]\r\n~~~\r\n"
    );
    lib.write("笔记/总表.md", note);
    lib.write("笔记/计划.MD", "[查看](../assets/图%20片.gif)");
    lib.write("一 览.md", "# 春");
    lib.write("分组/重名.md", "a");
    lib.write("另一组/重名.md", "b");
    lib.write("assets/图 片.gif", GIF);
    lib.write("assets/unused.gif", GIF);
    lib.write("资料/原样.bin", [0, 1, 2, 255]);
    lib.write("资料/空", []);
    fs::create_dir(lib.source.join("空目录")).unwrap();
    for path in [
        ".obsidian/config",
        ".git/HEAD",
        "笔记/.trash/x",
        ".cache/temp",
        "资料/Cache/tmp",
        "$RECYCLE.BIN/x",
    ] {
        lib.write(path, "private");
    }
    let before = snapshot(&lib.source);
    let parent_before = snapshot(&lib.parent);
    let mut progress = Vec::new();
    let cancel = AtomicBool::new(false);
    let plan = plan_import(lib.request("新库"), &cancel, |p| progress.push(p)).unwrap();
    assert_eq!(snapshot(&lib.parent), parent_before);
    assert_eq!(snapshot(&lib.source), before);
    let report = plan.report().clone();
    assert_eq!(report.summary.source_files, 9);
    assert_eq!(report.summary.copied_files, 0);
    assert_eq!(report.summary.notes, 5);
    assert_eq!(report.summary.skipped, 6);
    assert_eq!(report.summary.converted_links, 3);
    assert!(report.summary.required_bytes > report.summary.source_bytes);
    assert!(report.summary.available_bytes >= report.summary.required_bytes);
    let json = serde_json::to_string(&report).unwrap();
    assert!(json.contains("convertedLinks"));
    assert!(!json.contains("example.invalid") && !json.contains("遗失"));
    assert!(!json.contains(lib.source.to_str().unwrap()));
    assert_eq!(serde_json::from_str::<ImportReport>(&json).unwrap(), report);
    for (reason, spelling) in [
        ("missing", "[[遗失]]"),
        ("ambiguous", "[[重名]]"),
        ("fragment", "[[一 览#摘要]]"),
        ("embedded", "![[图 片.gif|64]]"),
        ("unsafePath", "[越界](../../z.md)"),
        ("external", "[网络](https://example.invalid/private)"),
        ("unsupported", "[[坏|别|名]]"),
    ] {
        assert!(
            report.diagnostics.iter().any(|d| {
                d.reason == reason
                    && d.path == "笔记/总表.md"
                    && d.range.is_some_and(|r| {
                        &note[r.start..r.end] == spelling
                            && note[..r.start].encode_utf16().count() == r.start_utf16
                            && note[..r.end].encode_utf16().count() == r.end_utf16
                    })
            }),
            "{reason} {spelling} {report:?}"
        );
    }

    let imported = execute_import(plan, &cancel, |p| progress.push(p)).unwrap();
    assert_eq!(imported.report.diagnostics, report.diagnostics);
    assert_eq!(
        imported.report.summary.copied_files,
        report.summary.source_files
    );
    assert_eq!(snapshot(&lib.source), before);
    assert_eq!(fs::read_dir(&lib.parent).unwrap().count(), 1);
    for phase in [
        ImportPhase::Scan,
        ImportPhase::Analyze,
        ImportPhase::Copy,
        ImportPhase::Verify,
        ImportPhase::Publish,
    ] {
        assert!(progress.iter().any(|p| p.phase == phase));
    }
    for p in progress {
        assert!(p.total.is_none_or(|n| p.completed <= n));
    }

    fs::rename(&lib.source, lib.home.path().join("offline")).unwrap();
    let root = imported.root;
    let expected = note
        .replace("[[一 览|本季]]", "[本季](../一%20览.md)")
        .replace("[[./计划]]", "[./计划](计划.MD)")
        .replace("[[分组/重名]]", "[分组/重名](../分组/重名.md)");
    assert_eq!(
        fs::read_to_string(root.join("笔记/总表.md")).unwrap(),
        expected
    );
    assert!(root.join("空目录").is_dir());
    assert!(!root.join(".git").exists() && !root.join("笔记/.trash").exists());
    assert_eq!(
        fs::read(root.join("资料/原样.bin")).unwrap(),
        [0, 1, 2, 255]
    );
    assert!(fs::read(root.join("资料/空")).unwrap().is_empty());
    assert_eq!(fs::read(root.join("assets/unused.gif")).unwrap(), GIF);
    let refs = parse_references("笔记/总表.md", &expected);
    let image = refs
        .references
        .iter()
        .find(|r| r.kind == ReferenceKind::Image)
        .unwrap();
    assert_eq!(
        fs::read(root.join(image.resolved_path.as_ref().unwrap())).unwrap(),
        GIF
    );
    assert_eq!(imported.images.len(), 2);
    for note in ["笔记/计划.MD", "笔记/总表.md"] {
        assert!(imported.images.contains(&ImportedImage {
            image_path: "assets/图 片.gif".into(),
            note_path: note.into()
        }));
    }
}

#[test]
fn uncertain_images_and_invalid_notes_are_preserved_without_registration() {
    let lib = Library::new();
    let data = [0xff, 0xfe, 1, 0, 2, 0];
    lib.write("损坏.md", data);
    lib.write("零字节.md", b"[[target]]\0");
    lib.write("target.md", "x");
    lib.write("损坏.png", b"not a bitmap");
    lib.write("错名.jpg", GIF);
    lib.write("图.gif", GIF);
    lib.write("图二.gif", GIF);
    lib.write(
        "例子.md",
        concat!(
            "![坏](损坏.png) ![错](错名.jpg) ![问](图.gif?v=2) ![缺](没有.gif) ",
            "![[图.gif]] ![章](图.gif#1) ![远](//example.invalid/图.gif) ",
            "![越界](%2e%2e/图.gif) ![非图](target.md)\n\n~~~\n![隐藏](图二.gif)\n~~~"
        ),
    );
    let before = snapshot(&lib.source);
    let result = execute(lib.plan()).unwrap();
    assert!(result.images.is_empty());
    assert_eq!(result.report.summary.converted_links, 0);
    for reason in ["encoding", "invalidImage"] {
        assert_eq!(
            result
                .report
                .diagnostics
                .iter()
                .filter(|d| d.reason == reason)
                .count(),
            2
        );
    }
    for (p, s) in &before {
        if let Some(data) = &s.data {
            assert_eq!(&fs::read(result.root.join(p)).unwrap(), data);
        }
    }
    assert_eq!(before, snapshot(&lib.source));
}

#[test]
fn repetition_requires_a_fresh_target() {
    let lib = Library::new();
    lib.write("n.md", "one");
    let one = execute(lib.plan()).unwrap();
    fs::write(one.root.join("n.md"), "edited").unwrap();
    let before = snapshot(&one.root);
    assert_eq!(
        preview(lib.request("新库")).unwrap_err().code,
        "alreadyExists"
    );
    let mut req = lib.request("另一份");
    req.registered_roots.push(one.root.clone());
    let two = execute(preview(req).unwrap()).unwrap();
    assert_eq!(fs::read_to_string(two.root.join("n.md")).unwrap(), "one");
    assert_eq!(snapshot(&one.root), before);
}

#[test]
fn input_is_one_portable_name_and_roots_are_disjoint() {
    let lib = Library::new();
    for bad in [
        "", "..", ".", " ", "./x", "a/b", "a\\b", "a:", "x ", "x.", ".git", "con.md", "LPT²",
        "x\0", "x|y",
    ] {
        assert_eq!(
            preview(lib.request(bad)).unwrap_err().code,
            "invalidInput",
            "{bad:?}"
        );
    }
    assert_eq!(
        preview(lib.request(&"z".repeat(256))).unwrap_err().code,
        "pathTooLong"
    );

    let mut req = lib.request("x");
    req.source = PathBuf::from("relative");
    assert_eq!(preview(req).unwrap_err().code, "unsafePath");
    let mut req = lib.request("x");
    req.destination_parent = lib.source.clone();
    assert_eq!(preview(req).unwrap_err().code, "nestedRoot");
    lib.write("nested/one.md", "one");
    let mut req = lib.request("x");
    req.source = lib.source.join("nested/.obsidian");
    fs::create_dir(&req.source).unwrap();
    assert_eq!(preview(req).unwrap_err().code, "unsafePath");
    let mut req = lib.request("x");
    req.destination_parent = lib.source.join("nested");
    assert_eq!(preview(req).unwrap_err().code, "nestedRoot");
    let mut req = lib.request("旧档");
    req.destination_parent = lib.home.path().to_owned();
    assert_eq!(preview(req).unwrap_err().code, "nestedRoot");
    for denied in [
        lib.parent.clone(),
        lib.parent.join("X/closed"),
        lib.source.join("nested"),
    ] {
        let mut req = lib.request("x");
        req.registered_roots.push(denied);
        assert_eq!(preview(req).unwrap_err().code, "nestedRoot");
    }
    fs::create_dir(lib.parent.join("Copy")).unwrap();
    assert_eq!(
        preview(lib.request("copy")).unwrap_err().code,
        "alreadyExists"
    );
    fs::write(lib.parent.join("other"), b"keep").unwrap();
    assert_eq!(
        preview(lib.request("other")).unwrap_err().code,
        "alreadyExists"
    );
    assert_eq!(fs::read_dir(&lib.source).unwrap().count(), 1);
}

#[test]
fn excessive_depth_is_rejected_without_creating_a_copy() {
    let lib = Library::new();
    lib.write(&format!("{}x.md", "d/".repeat(64)), "x");
    assert_eq!(preview(lib.request("x")).unwrap_err().code, "pathTooLong");
    assert_eq!(fs::read_dir(&lib.parent).unwrap().count(), 0);
}

#[test]
fn cancel_preview_or_execution_then_start_fresh() {
    let lib = Library::new();
    lib.write("a.md", "[[b]]");
    lib.write("b.md", "b");
    let source = snapshot(&lib.source);
    for phase in [ImportPhase::Scan, ImportPhase::Analyze] {
        let cancel = AtomicBool::new(false);
        let err = plan_import(lib.request("新库"), &cancel, |p| {
            if p.phase == phase && p.completed == 1 {
                cancel.store(true, Ordering::Relaxed);
            }
        })
        .unwrap_err();
        assert_eq!(err.code, "cancelled");
        assert!(err.partial_dir.is_none());
    }
    let plan = lib.plan();
    let err = execute_import(plan, &AtomicBool::new(true), |_| unreachable!()).unwrap_err();
    assert_eq!(err.code, "cancelled");
    assert_eq!(fs::read_dir(&lib.parent).unwrap().count(), 0);
    let mut partials = Vec::new();
    for phase in [ImportPhase::Copy, ImportPhase::Verify, ImportPhase::Publish] {
        let cancel = AtomicBool::new(false);
        let err = execute_import(lib.plan(), &cancel, |p| {
            if p.phase == phase && (p.completed == 1 || phase == ImportPhase::Publish) {
                cancel.store(true, Ordering::Relaxed);
            }
        })
        .unwrap_err();
        assert_eq!(err.code, "cancelled");
        lib.isolated(&err);
        let partial = lib.parent.join(err.partial_dir.unwrap());
        partials.push((partial.clone(), snapshot(&partial)));
    }
    assert_eq!(fs::read_dir(&lib.parent).unwrap().count(), 3);
    let mut retry = lib.request("manual");
    retry.source = partials[0].0.clone();
    assert_eq!(preview(retry).unwrap_err().code, "unsafePath");
    assert_eq!(execute(lib.plan()).unwrap().report.summary.copied_files, 2);
    for (path, expected) in partials {
        assert_eq!(snapshot(&path), expected);
    }
    assert_eq!(snapshot(&lib.source), source);
}

#[test]
fn external_source_edits_including_equal_length_and_new_entries_abort() {
    for change in [
        "overwrite",
        "replace",
        "removed",
        "new file",
        "new directory",
    ] {
        let lib = Library::new();
        lib.write("a.md", "old");
        lib.write("b.md", "[[a]]");
        let approved = lib.plan();
        let path = lib.source.join("a.md");
        match change {
            "overwrite" => lib.write("a.md", "new"),
            "replace" => {
                fs::rename(&path, lib.home.path().join("moved")).unwrap();
                lib.write("a.md", "old");
            }
            "removed" => fs::remove_file(path).unwrap(),
            "new file" => lib.write("new.md", "late"),
            _ => fs::create_dir(lib.source.join("after")).unwrap(),
        }
        let changed = snapshot(&lib.source);
        let err = execute(approved).unwrap_err();
        assert_eq!(err.code, "sourceChanged", "{change}");
        lib.isolated(&err);
        assert_eq!(snapshot(&lib.source), changed);
    }
}

#[test]
fn edits_after_copy_or_during_verification_are_caught() {
    for (phase, completed) in [
        (ImportPhase::Copy, 1),
        (ImportPhase::Verify, 1),
        (ImportPhase::Publish, 0),
    ] {
        let lib = Library::new();
        lib.write("a.md", "old");
        lib.write("z.md", "last");
        let err = execute_import(lib.plan(), &AtomicBool::new(false), |p| {
            if p.phase == phase && p.completed == completed {
                lib.write("a.md", "new");
            }
        })
        .unwrap_err();
        assert_eq!(err.code, "sourceChanged");
        assert_eq!(err.path.as_deref(), Some("a.md"));
        lib.isolated(&err);
        assert_eq!(fs::read_to_string(lib.source.join("a.md")).unwrap(), "new");
    }
}

#[test]
fn corrupted_or_extra_staged_files_cannot_be_published() {
    for change in ["corrupt", "extra", "missing", "late"] {
        let lib = Library::new();
        lib.write("a.md", "old");
        let before = snapshot(&lib.source);
        let err = execute_import(lib.plan(), &AtomicBool::new(false), |p| {
            if p.phase == ImportPhase::Verify && p.completed == 0 {
                let partial = lib.partial();
                match change {
                    "corrupt" => fs::write(partial.join("a.md"), "bad").unwrap(),
                    "extra" => fs::write(partial.join(".extra"), "extra").unwrap(),
                    "missing" => fs::remove_file(partial.join("a.md")).unwrap(),
                    _ => (),
                }
            }
            if p.phase == ImportPhase::Publish && change == "late" {
                fs::write(lib.partial().join("a.md"), "bad").unwrap();
            }
        })
        .unwrap_err();
        assert_eq!(err.code, "verificationFailed", "{change}");
        lib.isolated(&err);
        assert_eq!(before, snapshot(&lib.source));
    }
}

#[test]
fn exclusive_file_creation_does_not_replace_concurrent_writes() {
    let lib = Library::new();
    lib.write("a.md", "first");
    lib.write("b.md", "second");
    let err = execute_import(lib.plan(), &AtomicBool::new(false), |p| {
        if p.phase == ImportPhase::Copy && p.completed == 1 {
            fs::write(lib.partial().join("b.md"), "other writer").unwrap();
        }
    })
    .unwrap_err();
    lib.isolated(&err);
    assert_eq!(err.code, "alreadyExists");
    assert_eq!(
        fs::read_to_string(lib.partial().join("b.md")).unwrap(),
        "other writer"
    );
}

#[test]
fn two_workers_competing_for_one_name_have_one_winner() {
    compete("new", "new");
    compete("New", "new");
}

fn compete(left: &str, right: &str) {
    let lib = Library::new();
    lib.write("n.md", "intact");
    let first = preview(lib.request(left)).unwrap();
    let second = preview(lib.request(right)).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let workers = [first, second].map(|plan| {
        let barrier = barrier.clone();
        thread::spawn(move || {
            execute_import(plan, &AtomicBool::new(false), |p| {
                if p.phase == ImportPhase::Publish {
                    barrier.wait();
                }
            })
        })
    });
    let results = workers.map(|worker| worker.join().unwrap());
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    let winner = results.iter().find_map(|r| r.as_ref().ok()).unwrap();
    assert_eq!(
        fs::read_to_string(winner.root.join("n.md")).unwrap(),
        "intact"
    );
    let err = results.into_iter().find_map(Result::err).unwrap();
    assert_eq!(err.code, "alreadyExists");
    assert!(lib.parent.join(err.partial_dir.unwrap()).is_dir());
}

#[test]
fn even_an_empty_directory_created_just_before_commit_blocks_publication() {
    let lib = Library::new();
    lib.write("n.md", "a");
    let target = lib.parent.join("新库");
    let err = execute_import(lib.plan(), &AtomicBool::new(false), |p| {
        if p.phase == ImportPhase::Publish {
            fs::create_dir(&target).unwrap();
        }
    })
    .unwrap_err();
    assert_eq!(err.code, "alreadyExists");
    assert_eq!(fs::read_dir(target).unwrap().count(), 0);
    assert!(lib
        .parent
        .join(err.partial_dir.unwrap())
        .join("n.md")
        .exists());
}

#[test]
fn lost_worker_leaves_an_isolated_copy_and_retry_never_reuses_it() {
    let lib = Library::new();
    lib.write("a.md", "first");
    lib.write("b.md", "second");
    let original = snapshot(&lib.source);
    let job = lib.plan();
    let interrupted = thread::spawn(move || {
        execute_import(job, &AtomicBool::new(false), |p| {
            if p.phase == ImportPhase::Copy && p.completed == 1 {
                panic!("simulated interruption");
            }
        })
    })
    .join();
    assert!(interrupted.is_err());
    assert!(!lib.parent.join("新库").exists());
    let orphan = lib.partial();
    let before = snapshot(&orphan);
    assert_eq!(execute(lib.plan()).unwrap().report.summary.copied_files, 2);
    assert_eq!(snapshot(&orphan), before);
    assert_eq!(snapshot(&lib.source), original);
}

#[test]
fn multiple_chunks_and_an_empty_vault() {
    let lib = Library::new();
    let result = execute(lib.plan()).unwrap();
    assert_eq!(result.report.summary.copied_files, 0);
    assert!(result.root.is_dir());
    let bytes: Vec<_> = (0..350_001).map(|i| (i % 251) as u8).collect();
    lib.write("large.data", &bytes);
    let result = execute(preview(lib.request("b")).unwrap()).unwrap();
    assert_eq!(result.report.summary.source_bytes, bytes.len() as u64);
    assert_eq!(fs::read(result.root.join("large.data")).unwrap(), bytes);
}

#[test]
#[ignore = "on-disk release workload"]
fn ten_thousand_notes() {
    let lib = Library::new();
    for i in 0..10_000 {
        let next = (i + 1) % 10_000;
        lib.write(
            &format!("小组{:02}/记录{i}.md", i / 100),
            format!("# 小记 {i}\n[[记录{next}|下一条]]\n"),
        );
    }
    let start = Instant::now();
    let plan = lib.plan();
    let elapsed = start.elapsed();
    let copy = Instant::now();
    let result = execute(plan).unwrap();
    eprintln!(
        "10,000 notes: plan {elapsed:?}, execute {:?}",
        copy.elapsed()
    );
    assert_eq!(result.report.summary.converted_links, 10_000);
    assert_eq!(result.report.summary.copied_files, 10_000);
    assert_eq!(
        fs::read_to_string(lib.source.join("小组99/记录9999.md")).unwrap(),
        "# 小记 9999\n[[记录0|下一条]]\n"
    );
    assert_eq!(
        fs::read_to_string(result.root.join("小组99/记录9999.md")).unwrap(),
        "# 小记 9999\n[下一条](../小组00/记录0.md)\n"
    );
}

#[test]
fn hard_links_are_not_trusted_as_in_vault_files() {
    let lib = Library::new();
    let outside = lib.home.path().join("unselected.md");
    fs::write(&outside, "unselected").unwrap();
    fs::hard_link(&outside, lib.source.join("linked.md")).unwrap();
    let result = execute(lib.plan()).unwrap();
    assert_eq!(result.report.summary.skipped, 1);
    assert_eq!(result.report.diagnostics[0].reason, "special");
    assert!(!result.root.join("linked.md").exists());
    assert_eq!(fs::read_to_string(outside).unwrap(), "unselected");
}

#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::unix::{ffi::OsStringExt, fs::symlink, net::UnixListener};

    #[test]
    fn links_special_entries_private_and_unportable_names_are_diagnosed() {
        let lib = Library::new();
        let external = lib.home.path().join("external");
        fs::create_dir(&external).unwrap();
        fs::write(external.join("outside.md"), "external").unwrap();
        symlink(&external, lib.source.join("dir")).unwrap();
        symlink(external.join("outside.md"), lib.source.join("file.md")).unwrap();
        symlink(lib.source.join("absent"), lib.source.join("dangling")).unwrap();
        symlink(&lib.source, lib.source.join("cycle")).unwrap();
        let _socket = UnixListener::bind(lib.source.join("socket")).unwrap();
        lib.write("aux.txt", "device name");
        lib.write("a\\b.md", "unportable");
        lib.write("readme.md", "[[file]]");
        let odd = std::ffi::OsString::from_vec(vec![0xff, b'x']);
        // Some volumes require UTF-8 for all names.
        let invalid = fs::write(lib.source.join(odd), "odd").is_ok();
        let before = snapshot(&lib.source);
        let output = execute(lib.plan()).unwrap();
        assert_eq!(output.report.summary.copied_files, 1);
        assert_eq!(output.report.summary.skipped, 7 + usize::from(invalid));
        assert_eq!(
            output
                .report
                .diagnostics
                .iter()
                .filter(|d| d.reason == "link")
                .count(),
            4
        );
        for reason in ["special", "invalidName", "missing"] {
            assert!(output.report.diagnostics.iter().any(|d| d.reason == reason));
        }
        assert_eq!(fs::read_dir(&output.root).unwrap().count(), 1);
        assert_eq!(
            fs::read_to_string(output.root.join("readme.md")).unwrap(),
            "[[file]]"
        );
        assert_eq!(snapshot(&lib.source), before);
    }

    #[test]
    fn swapped_source_and_destination_ancestors_never_redirect_io() {
        let lib = Library::new();
        lib.write("n.md", "root");
        let outside = lib.home.path().join("other");
        fs::create_dir(&outside).unwrap();
        let alias = lib.home.path().join("alias");
        symlink(&lib.source, &alias).unwrap();
        let mut req = lib.request("x");
        req.source = alias;
        assert_eq!(preview(req).unwrap_err().code, "unsafePath");

        let approved = lib.plan();
        fs::rename(&lib.parent, lib.home.path().join("away")).unwrap();
        symlink(&outside, &lib.parent).unwrap();
        assert_eq!(execute(approved).unwrap_err().code, "unsafePath");
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    }

    #[test]
    fn source_directory_swapped_mid_copy_is_rejected() {
        let lib = Library::new();
        lib.write("a.md", "first");
        lib.write("b/doc.md", "keep");
        let outside = lib.home.path().join("other");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("doc.md"), "different").unwrap();
        let err = execute_import(lib.plan(), &AtomicBool::new(false), |p| {
            if p.phase == ImportPhase::Copy && p.completed == 1 {
                fs::rename(lib.source.join("b"), lib.source.join("old")).unwrap();
                symlink(&outside, lib.source.join("b")).unwrap();
            }
        })
        .unwrap_err();
        assert_eq!(err.code, "sourceChanged");
        lib.isolated(&err);
        assert!(!lib.partial().join("b/doc.md").exists());
        assert_eq!(
            fs::read_to_string(outside.join("doc.md")).unwrap(),
            "different"
        );
    }

    #[test]
    fn staged_child_symlink_cannot_redirect_the_next_file_to_the_original() {
        let lib = Library::new();
        lib.write("folder/a.md", "first");
        lib.write("folder/b.md", "next");
        let before = snapshot(&lib.source);
        let err = execute_import(lib.plan(), &AtomicBool::new(false), |p| {
            if p.phase == ImportPhase::Copy && p.completed == 1 {
                let partial = lib.partial();
                fs::rename(partial.join("folder"), partial.join("saved")).unwrap();
                symlink(&lib.source, partial.join("folder")).unwrap();
            }
        })
        .unwrap_err();
        assert_eq!(err.code, "verificationFailed");
        lib.isolated(&err);
        assert_eq!(snapshot(&lib.source), before);
        assert!(!lib.source.join("b.md").exists());
    }

    #[test]
    fn replaced_staging_root_is_never_published() {
        let lib = Library::new();
        lib.write("a.md", "first");
        let before = snapshot(&lib.source);
        let err = execute_import(lib.plan(), &AtomicBool::new(false), |p| {
            if p.phase == ImportPhase::Publish {
                let partial = lib.partial();
                fs::rename(&partial, lib.parent.join("moved")).unwrap();
                symlink(&lib.source, &partial).unwrap();
            }
        })
        .unwrap_err();
        assert_eq!(err.code, "verificationFailed");
        assert!(!lib.parent.join("新库").exists());
        assert_eq!(snapshot(&lib.source), before);
    }

    #[test]
    fn a_dangling_target_is_occupied_even_when_its_target_is_absent() {
        let lib = Library::new();
        lib.write("a.md", "first");
        let approved = lib.plan();
        let target = lib.parent.join("新库");
        let absent = lib.home.path().join("absent");
        symlink(&absent, &target).unwrap();
        assert_eq!(
            preview(lib.request("新库")).unwrap_err().code,
            "alreadyExists"
        );
        assert_eq!(execute(approved).unwrap_err().code, "alreadyExists");
        assert_eq!(fs::read_link(target).unwrap(), absent);
        assert!(!absent.exists());
    }
}

#[test]
fn recheck_root_identity_and_source_name_collisions() {
    let lib = Library::new();
    lib.write("First.md", "one");
    lib.write("Maße.md", "m");
    for alternative in ["first.md", "MASSE.MD"] {
        let path = lib.source.join(alternative);
        match fs::File::create_new(&path) {
            Ok(second) => {
                drop(second);
                let err = preview(lib.request("x")).unwrap_err();
                assert_eq!(err.code, "collision");
                assert!(err.path.is_some());
                fs::remove_file(path).unwrap();
            }
            Err(error) => assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists),
        }
    }
    assert_eq!(fs::read_dir(&lib.parent).unwrap().count(), 0);
    let approved = lib.plan();
    fs::rename(&lib.source, lib.home.path().join("old")).unwrap();
    lib.write("First.md", "one");
    let err = execute(approved).unwrap_err();
    assert_eq!(err.code, "sourceChanged");
    assert!(err.partial_dir.is_none());
    assert_eq!(fs::read_dir(&lib.parent).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn read_only_source_is_accepted_but_unreadable_data_stops_preflight() {
    use std::os::unix::fs::PermissionsExt;
    let lib = Library::new();
    lib.write("locked.md", "[[paper]]");
    lib.write("paper.md", "article");
    let note = lib.source.join("locked.md");
    fs::set_permissions(&note, fs::Permissions::from_mode(0o400)).unwrap();
    fs::set_permissions(&lib.source, fs::Permissions::from_mode(0o500)).unwrap();
    let source = snapshot(&lib.source);
    let copy = execute(lib.plan()).unwrap();
    assert_eq!(copy.report.summary.converted_links, 1);
    assert_eq!(snapshot(&lib.source), source);
    fs::set_permissions(&lib.source, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&note, fs::Permissions::from_mode(0o000)).unwrap();
    // A privileged test runner can bypass POSIX mode bits.
    if fs::File::open(&note).is_err() {
        let err = preview(lib.request("broken")).unwrap_err();
        assert_eq!(err.path.as_deref(), Some("locked.md"));
        assert_eq!(err.code, "io");
        assert_eq!(fs::read_dir(&lib.parent).unwrap().count(), 1);
    }
}

#[cfg(windows)]
#[test]
fn windows_reparse_points_are_skipped_and_cannot_be_selected() {
    use std::os::windows::fs::symlink_dir;
    let lib = Library::new();
    let outside = lib.home.path().join("separate");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("file.md"), "outside").unwrap();
    let link = lib.source.join("linked");
    if let Err(error) = symlink_dir(&outside, &link) {
        // Windows may require developer mode or the symbolic link privilege.
        assert_eq!(error.raw_os_error(), Some(1314));
        return;
    }
    let mut request = lib.request("unsafe");
    request.source = link;
    assert_eq!(preview(request).unwrap_err().code, "unsafePath");
    let result = execute(lib.plan()).unwrap();
    assert_eq!(result.report.summary.skipped, 1);
    assert_eq!(result.report.diagnostics[0].reason, "link");
    assert_eq!(fs::read_dir(result.root).unwrap().count(), 0);
}

#[test]
#[ignore = "large streaming copy"]
fn oversized_note_is_diagnosed_and_copied_without_truncation() {
    use std::io::{Read, Seek, SeekFrom, Write};
    let lib = Library::new();
    lib.write("target.md", "linked");
    let mut file = fs::File::create(lib.source.join("big.md")).unwrap();
    file.write_all(b"[[target]]").unwrap();
    file.seek(SeekFrom::Start(32 * 1024 * 1024)).unwrap();
    file.write_all(b"end").unwrap();
    drop(file);
    let result = execute(lib.plan()).unwrap();
    assert_eq!(result.report.summary.converted_links, 0);
    assert!(result
        .report
        .diagnostics
        .iter()
        .any(|item| item.reason == "tooLarge" && item.path == "big.md"));
    let mut copy = fs::File::open(result.root.join("big.md")).unwrap();
    let mut prefix = [0; 10];
    copy.read_exact(&mut prefix).unwrap();
    assert_eq!(&prefix, b"[[target]]");
    assert_eq!(copy.seek(SeekFrom::End(-3)).unwrap(), 32 * 1024 * 1024);
    let mut suffix = String::new();
    copy.read_to_string(&mut suffix).unwrap();
    assert_eq!(suffix, "end");
}
