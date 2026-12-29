# lifedesk-importer

将用户选定的旧目录复制到一个新库。两个同步入口都可以在后台线程运行。调用方保管原生路径和一次性计划，只把报告、进度与错误传给界面。

```rust
use lifedesk_importer::{execute_import, plan_import, ImportError, ImportRequest, ImportedVault};
use std::sync::atomic::AtomicBool;

fn import(request: ImportRequest, cancel: &AtomicBool) -> Result<ImportedVault, ImportError> {
    let plan = plan_import(request, cancel, |_| {})?;
    let _preview = plan.report();
    // 实际宿主在这里展示预览，确认后按本机标识取回计划。
    execute_import(plan, cancel, |_| {})
}
```

- 从原生目录选择器获取 `source` 和已存在的 `destination_parent`。另收单个新目录名 `folder_name`。把已注册库的规范绝对路径放进 `registered_roots`，没有可传空列表。宿主需保护应用状态目录，确认前复查注册范围。
- 预检不创建文件。扫描目录、检查重名与空间，使用同库清单和 `lifedesk-search` 预演链接转换。报告的 `sourceFiles` 按可复制普通文件计数，跳过的子树只计一次。预览时 `copiedFiles` 为零，`convertedLinks` 是预计转换数。
- 进度按 `scan`、`analyze`、`copy`、`verify`、`publish` 依次通知。扫描按目录项计数，分析、复制和复核按文件计数。宿主可以节流转发。将共享的 `AtomicBool` 设为 true 即可请求取消。单次系统调用或单篇语法分析结束后才能响应取消。
- 执行时在目标父目录中排他创建 `.lifedesk-import-<随机值>.partial`。普通附件流式读写，文件逐一同步。对照预检时的 SHA-256 重新读取源文件与副本，核验目录项、文件身份、数量和内容，最后用同卷排他改名发布。文件系统不支持排他改名时停止。
- 只在 `Ok` 后使用 `root` 注册、扫描新库。发布改名是提交点。进程退出或存储设备故障时，发布前的副本留在隔离目录，提交后也可能有已经核验但未登记的新库。遇到错误或重启时不要自动登记、覆盖、续写或删除。错误中的 `partialDir` 只用于提示用户人工核对。重试需要重新扫描。
- 核验覆盖导入期间的多次读取和最终目录复查。文件系统没有跨目录快照保证。导入时应暂停会改写原库的同步工具。注册前以及今后使用图片时还要重新核验实际文件。

## 报告

路径是带正斜杠的库相对路径。链接位置对应转换前的原文，采用零起点、左闭右开区间，同时提供 UTF-8 字节和 UTF-16 码元。诊断不保存段落或外部地址。

| 原因                                                                                    | 处理                                                                                                                   |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `private`、`invalidName`                                                                | 跳过点开头的项目、缓存和回收等私有目录、系统元数据，以及无法在库中安全使用的名称。                                     |
| `link`、`special`、`outsideRoot`                                                        | 跳过符号链接、重解析点、多硬链接文件、特殊设备及跨卷项目。                                                             |
| `encoding`、`tooLarge`、`invalidImage`                                                  | 原样复制非 UTF-8 或含 NUL 的笔记、超出 32 MiB 编辑或读图限制的文件、签名与格式不符的位图。保留普通附件，不转码或截断。 |
| `missing`、`ambiguous`、`unsafePath`、`external`、`fragment`、`embedded`、`unsupported` | 保留对应原文，供逐条核对。仅转换能唯一解析的普通同库双括号笔记链接。                                                   |

不可读取的文件会中止导入，错误会尽可能指明相对路径。目标存在、规范化或大小写折叠后重名、路径超过 64 段或平台长度限制时也会停止。空间估计计入分配单元和目录开销，实际配额仍可能在复制时变化。

`images` 按图片与来源笔记的路径对去重。只返回能确定引用目标且扩展名与签名匹配的 PNG、JPEG、GIF、WebP。旧图保留原位。未列入清单的文件也可能仍在使用，清理前需单独复核磁盘、草稿和待恢复内容。

## 测试

```sh
cargo test -p lifedesk-importer
cargo test --release -p lifedesk-importer --test import -- --ignored --test-threads=1 --nocapture
```

第二条命令在独立临时目录中复制超限笔记和一万篇相互链接的虚构笔记。
