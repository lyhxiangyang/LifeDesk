# 原生桌面走查

在 macOS 或 Windows 上安装工作区依赖并备好 Cargo 缓存后，从仓库根目录执行。

```sh
node scripts/native-journey.mjs
```

脚本离线编译调试示例，在新的临时目录构建正式 Vite 页面。两个进程分别使用私有 WebView 配置，只有测试库和本机状态跨重启保留。默认隐藏窗口，退出后清理。输入和快捷键由 WebView 内的 DOM 事件驱动，不操作系统键盘、输入法或剪贴板。样例没有模型服务。

首轮在首页输入草稿，按 Cmd/Ctrl+K 搜索，编辑并保存正文和 Markdown 源码，对照两篇笔记，再创建项目和计划。未提交的计划须拦截原生关窗，继续使用后能提交并勾选。第二次关窗选择保留笔记草稿。重启后检查对话草稿、笔记格式、项目及计划，核对草稿和原文后保存。两轮都要收到原生窗口销毁事件并检查 Markdown 文件。每个进程限时 120 秒，失败时退出码非零。

每次走查交替选中两个已开标签 100 次，逐次检查选中状态、正文和布局，输出样本与 P95。默认计时到布局可读。仅 GitHub 托管的桌面 runner 可用 `node scripts/native-journey.mjs --frames` 计时到下一次真实动画帧回调。耗时仅供观察。

用 `node --test scripts/native-journey.test.mjs` 检查结果校验逻辑。执行 `pnpm build` 后可用 `node scripts/native-journey.mjs --check-release` 检查发行程序和网页有无测试标记。
