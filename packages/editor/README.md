# @lifedesk/editor

React 19 的受控 Markdown 编辑器。包入口是 ESM 源码，宿主需要编译 TypeScript、JSX 和 CSS。组件自带局部样式，外层提供高度。默认进入正文，源码视图编辑完整字符串。

```tsx
import { MarkdownEditor } from '@lifedesk/editor';

<MarkdownEditor
  documentId={note.id}
  value={draft}
  readOnly={note.locked}
  onChange={(next) => setDraft(next)}
  onSave={(next, id) => saveDraft(id, next)}
  onCompositionChange={(active, id) => pauseAutosave(id, active)}
  onPasteImage={(file, id) => writeAttachment(id, file)}
  onResolveImage={(path, id) => readAttachment(id, path)}
  onOpenLink={(href, id) => openNote(id, href)}
/>;
```

- 每个标签使用稳定且包含库身份的文档 ID。保留已打开实例，隐藏非活动标签。切换 ID 会创建独立会话。只有确认替换草稿后才能传入与当前内容不同的外部版本，这会清空本地撤销记录。
- 用 `onChange(value, documentId)` 同步回写草稿。`onSave` 由保存按钮和 Ctrl/Cmd + S 触发。自动保存计时、版本校验、冲突处理和写入由宿主负责。组词时暂停定时保存，最终值在组词结束时发布。
- 只有 `onPasteImage` 成功后才插入引用。返回相对于当前笔记的正斜杠路径，使用原始文件名，组件处理 URL 转义。若其间正文发生变化且无法确认原选区，已写入图片保留为草稿资源，提示用户未插入引用。
- `onResolveImage` 接收解码后的相对路径，宿主返回受管图片 Blob 或 null。只显示 PNG、JPEG、GIF、WebP。`onOpenLink` 接收原始的相对 Markdown 目标，可包含锚点。宿主须以当前文档目录为基准解析路径，检查库边界、符号链接、读写权限和文件类型。组件没有文件系统权限，不打开浏览器链接。
- 拖动正文左侧手柄可以移动顶层块，也可按 Alt + ↑ 或 ↓。点击表格显示行、列和对齐操作，保留表头及至少一条数据行。图片独占一段时可作为单独的块移动。代码块可直接编辑，语言标记可在源码修改。

## 保真边界

原始字符串是保存和撤销的依据。CodeMirror 的行位置转换回原始偏移，新增换行沿用首个换行符。正文编辑先尝试经解析验证的文本替换，必要时重新生成受影响的顶层块。表格的列宽空格、列表标记等可能随所在块的结构编辑变化。模式切换不调用变更或保存回调。选区按可见内容与源码位置映射，落在 Markdown 标记或空白中的位置靠近可编辑字符。每个挂载实例保留最近 100 个编辑步骤。

扩展语法、引用式链接、脚注、非常规表格和原始 HTML 会在识别后转入源码。HTML 注释按不可执行文本显示。无法安全重建结构时拒绝该次操作并保留上次草稿。纯文本无法穷举所有私有方言，精确修改请使用源码。富文本剪贴板只接受纯文本部分或支持的图片文件。

## 本地验证

在包目录运行 `pnpm typecheck` 和 `pnpm test`。用 `pnpm test:browser` 启动仅监听回环地址的 Vite 实例，打开其 `/tests/` 查看虚构样本，`/tests/?run` 运行界面回归。生产构建先运行 `pnpm test:browser:build`，再用 `pnpm test:browser:preview` 打开 `/?run`。完成后 `output[data-complete]` 标示结果。

长文用例在中段插入 100 次中文，默认在下一个任务读取 DOM 布局。用 `?run&frames` 在可见页面测到下一次 `requestAnimationFrame` 回调，并检查编辑段落在视口内。`window.editTimes` 保留原始毫秒值。合成的组词、按键与粘贴事件只验证编辑器对事件的处理，系统中文输入法、实际按键和剪贴板仍需两端人工核对。

### 原生 WebView 回归

在仓库根目录安装锁定依赖后执行以下命令。若已运行 `pnpm test`，可以直接复用它生成的示例程序，省略 `cargo build`。

```sh
node --test scripts/editor-webview.test.mjs
pnpm --dir packages/editor test:browser:build
cargo build --locked -p lifedesk --example editor_webview
node scripts/editor-webview.mjs
```

独立的 Cargo 示例通过内存中的自定义协议加载打包测试页。脚本在临时目录中启动隐藏的 WKWebView 或 WebView2，120 秒超时，退出后清理。后台可能暂停动画帧，本地只报告 DOM 布局耗时，不判定显示性能。

[Desktop CI](../../.github/workflows/ci.yml) 在两个托管运行器上给最后一条命令添加 `--frames`，显示测试窗口。日志包含系统和引擎版本、16 组结果、100 个样本及 P95。页面隐藏、帧等待超时、报告缺失、场景失败或可见帧 P95 超过 50 毫秒都会使步骤失败。回调发生在绘制前，只能近似反映可见反馈延迟。
