# lifedesk-search

本地 Markdown 检索、引用定位和链接转换。库只打开宿主提供的独立 SQLite 索引文件。正文、路径清单和修订号由宿主传入，转换函数只返回预览和疑点，不访问知识库目录。

## 接入

```rust
use lifedesk_search::{Document, SearchIndex, SearchQuery};

fn lookup(index: &mut SearchIndex, document: &Document) -> lifedesk_search::Result<()> {
    index.upsert(document)?;
    let query = SearchQuery::new("退款 API12", [&document.vault_id]);
    for hit in index.search(&query)? {
        if index.is_hit_current(&hit)? {
            // 在宿主核对实际文件、版本和接收方权限后再使用片段。
        }
    }
    Ok(())
}
```

- `SearchIndex::open` 接收独立文件路径，父目录须已存在。索引含正文片段和引用，应按笔记内容保护。未知数据库或格式会报错。恢复时可另建文件、调用 `rebuild` 并验证后再切换。
- `Document` 的 `vault_id / doc_id / path / revision / text` 均为字符串。路径使用库内相对路径和正斜杠。JSON 字段与枚举值按 camelCase 序列化。文档按 `(vaultId, docId)` 区分，标题取文件名去掉末尾的 `.md`。
- 单连接同步调用。按最新快照顺序提交更新，修订号只判断相等。保存后需要延迟建索引时，先 `remove` 使旧结果失效，再排队 `upsert`。手动刷新可用 `rebuild_vault` 替换一个库。单次替换在事务中更新搜索块、词项和引用。
- `is_current` 只检查索引中的版本，`is_hit_current` 还检查路径。文档被外部修改后，宿主须重读并核对版本。块标识由段落内容和相同内容的出现次序生成，只作辅助定位。

## 检索约定

`SearchQuery::new(query, vault_ids)` 的空白名单返回空结果。`preferred_vault_id` 只在白名单内优先。锁定 `doc_id` 时要求恰好一个库。默认最多 6 个结果，每篇最多 2 段，摘录合计最多 4096 个 Unicode 标量值。令牌开销、授权和发送决策由宿主另行检查。

检索会折叠全角 ASCII、大小写和连续空白。连续英文和数字按完整标识符匹配，中文按相邻二字索引。在每个优先级内先查完整词组，再为长问题补充部分词命中。标题、路径、正文依次排序，结合字面命中和 FTS5 BM25。单个汉字按标题、路径、正文顺序分批精确查找，可通过 `search_cancellable` 的原子标志取消。取消是协作式的，正在执行的 SQLite 排序可能先完成。

`field` 决定 `range` 所属原串，分别为标题、相对路径或正文。`snippetRange` 始终对应正文，元数据命中优先展示首个普通段落。多词分散命中时定位首个匹配片段。范围均为从零开始的左闭右开区间，`start/end` 按 UTF-8 字节计，`startUtf16/endUtf16` 按 UTF-16 码元计。`section` 取最近的 Markdown 标题。

## 链接

`parse_references` 解析单篇 Markdown 相对链接、图片和普通双括号链接。`references` 和 `backlinks` 在当前索引的同库路径中核对双括号目标。新增同名笔记后，无法唯一确定的反链会消失，原链接和原因仍可查。

`VaultPaths::new` 应接收操作前同一库的完整文件清单，包含附件。`convert_wiki_links` 只转换普通、唯一的笔记引用。`rewrite_links_on_rename` 使用移动前的来源路径，更新标准 Markdown 的目标地址，移动来源时也会重算指向其他文件的相对路径。共享引用定义只改一处。两者均保留别名和未改区域的原始字节。

遇到无法判定的语法、越界、重名、嵌入、锚点或查询字符串时，保留原文并返回 `issues`。不自动改写 HTML 和特殊插件语法。索引可能不完整，引用报告也不覆盖所有扩展语法。执行改名或清理附件前，宿主仍要核对文件身份、卷规则、草稿、恢复内容及未完成的操作。

## 本地复测

从本目录运行下列命令。样本仅在独立临时目录建库，进程退出后由测试清理。

```sh
cargo +1.98.0 fmt --all -- --check
cargo +1.98.0 clippy --all-targets -- -D warnings
cargo +1.98.0 test --release
cargo +1.98.0 run --release --example baseline
```

[固定数据生成器](examples/baseline.rs) 使用三个虚构库、10,000 篇笔记，共 9,140,000 字节正文。一次 `rebuild` 后，100 个查询各预热一次，再按相同顺序各计时一次。50 个中文短词与 50 个中英数字混排查询交替执行。每次检查 6 条结果、来源、命中内容和摘录偏移。单字另测 10 次，其中 4 次无命中需要扫完全库。更新另测 20 次，从索引失效到新版本首次命中。P95 取升序第 `ceil(0.95 × n)` 个样本。

实测环境为 macOS 26.7.3、Apple M3 Pro、18 GiB、aarch64、Rust 1.98.0、rusqlite 0.37.0 bundled、SQLite 3.50.2。以下单位均为毫秒。原始 CSV 中耗时单位为微秒，向下取整。

| 测量项               | [初测](benchmarks/macos-aarch64-initial.csv) | [复测](benchmarks/macos-aarch64.csv) | 复测减初测 |
| -------------------- | -------------------------------------------: | -----------------------------------: | ---------: |
| 首次全量建索引       |                                      714.609 |                             1321.166 |   +606.557 |
| 热查询 P95           |                                       19.315 |                               21.426 |     +2.111 |
| 中文短词 P95         |                                       20.137 |                               26.877 |     +6.740 |
| 混排 P95             |                                        0.939 |                                1.375 |     +0.436 |
| 单字 P95             |                                       45.546 |                               46.886 |     +1.340 |
| 增量更新到命中 P95   |                                        6.481 |                                6.600 |     +0.119 |
| 增量更新到命中最大值 |                                       19.620 |                               18.165 |     −1.455 |

复测包含更严格的混排词界检查、片段去重与引用疑点记录。复测数据库为 63,942,656 字节。两轮均为同机独立运行，无法由此区分系统负载和实现变化的影响。耗时仅覆盖本地 Rust 库，不含目录扫描、文件保存、界面渲染、队列等待或模型调用。未在 Windows 或真实资料上验证。
