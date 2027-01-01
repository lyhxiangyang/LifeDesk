# 桌面构建与验证

## 环境

| 目标           | 本机依赖                                                                                | Rust 主机                |
| -------------- | --------------------------------------------------------------------------------------- | ------------------------ |
| Apple 芯片 Mac | Xcode 命令行工具                                                                        | `aarch64-apple-darwin`   |
| Windows x64    | Microsoft C++ Build Tools 的「使用 C++ 的桌面开发」工作负载、Windows SDK、Edge WebView2 | `x86_64-pc-windows-msvc` |

详细安装流程见 [Tauri 平台要求](https://v2.tauri.app/start/prerequisites/)。Windows 采用 Tauri 的默认 [WebView2 下载引导方式](https://v2.tauri.app/distribute/windows-installer/)。如果电脑缺少 WebView2 运行时，首次安装需要联网。

Node.js 使用 24 系列，最低 24.13.0，CI 读取 `.node-version`。根 `package.json` 固定 pnpm 10.28.1。`rust-toolchain.toml` 指定 Rust 1.98.0、rustfmt 和 Clippy。安装该[项目工具链](https://rust-lang.github.io/rustup/overrides.html#the-toolchain-file)会保留系统默认版本。

## 从干净目录验证

使用新检出的源码，在仓库根目录依次运行。首次安装和构建需下载公开依赖。

```sh
rustup toolchain install --no-self-update
rustc -vV
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
node scripts/smoke-client.mjs
pnpm package
```

- 若机器上的 npm 镜像尚未同步，可单次使用 `pnpm install --frozen-lockfile --registry=https://registry.npmjs.org`。请保留 `pnpm-lock.yaml` 和 `Cargo.lock`，将本机镜像设置留在仓库外。
- `pnpm check` 和 `pnpm test` 可以在没有前端构建产物时运行。Clippy 会检查工作区所有目标，并将警告视为错误。
- `pnpm build` 将界面打入 `target/release/lifedesk` 或 `target/release/lifedesk.exe`。启动检查在临时目录启动客户端，五秒后结束进程。用 `pnpm dev` 或打开构建产物另行核对窗口、输入法和键盘交互。
- 桌面开发服务器只监听 `127.0.0.1:1420`。端口占用时先结束该项目的另一个开发实例。正式构建不需要 Vite 服务。

## 工程入口

pnpm 工作区包含 `apps/*` 和 `packages/*`。Nx 目标定义在 `apps/desktop/project.json`，可以用 `pnpm exec nx show project desktop` 查看。React 从 `apps/desktop/src/main.tsx` 加载 `App.tsx`，原生入口在 `apps/desktop/src-tauri/src/lib.rs`。应用依赖由桌面项目声明，新增 Rust 成员时在根 `Cargo.toml` 注册实际路径。

主窗口的[权限](https://v2.tauri.app/security/capabilities/)由 `apps/desktop/src-tauri/capabilities/main.json` 限定。文件选择对话框由 Rust 处理。生产环境的[内容安全策略](https://v2.tauri.app/security/csp/)只允许本地脚本和 Tauri IPC 连接，图片可使用本地资源、Data URL 和 Blob URL。

## 构建产物

`pnpm package` 在当前平台写入 `target/release/bundle/`。表中路径相对于这个目录。

| 平台        | 本机构建结果                                            | Actions 下载内容                          |
| ----------- | ------------------------------------------------------- | ----------------------------------------- |
| macOS arm64 | `macos/LifeDesk.app`、`dmg/LifeDesk_<版本>_aarch64.dmg` | DMG 和保留应用目录与执行权限的 `.app.zip` |
| Windows x64 | `nsis/LifeDesk_<版本>_x64-setup.exe`                    | NSIS 安装程序                             |

在 [GitHub Releases](https://github.com/lyhxiangyang/LifeDesk/releases) 中选择所需版本，0.x 试用版标有 Pre-release。Windows 的 `-setup.exe` 是安装程序，运行后按向导为当前用户安装。[向导语言](https://v2.tauri.app/reference/config/#nsisconfig)自动匹配系统的简体中文或英语，未匹配时使用简体中文，无需额外选择语言。Apple 芯片 Mac 可打开 DMG 或解压应用 ZIP。

macOS 使用[临时签名](https://v2.tauri.app/distribute/sign/macos/)，未做开发者身份签名或公证。Windows 没有配置发布证书。系统可能提示来源未经验证。摘要可用于检查下载文件是否完整，不能证明发布者身份。

## GitHub Actions

[Desktop CI](../.github/workflows/ci.yml) 在拉取请求、推送到 `master` 和推送大版本标签时，分别在 [GitHub 托管的标准运行器](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) `macos-26` 和 `windows-2025` 上执行检查、测试、构建和进程启动检查。

### 手动验收

打开 Actions → [Package desktop](../.github/workflows/package.yml) → Run workflow，选择分支或标签。手动运行按选定提交打包，执行安装检查和万篇样本验收，只向本次 Actions 运行上传产物。即使选择 `master` 或正式标签，也不会公开发布或创建标签。

### 验收一批后发布

1. 确定本批版本 `X.Y.0`。前两段均为无前导零的非负整数，不能同时为零。比如 `0.1.0`、`1.0.0`、`1.2.0` 可用，`0.0.0`、`01.2.0`、`1.02.0`、`1.2.1` 和带后缀的版本不可用。0.x 自动标为 Pre-release，1.0 起正常发布。
2. 在收尾 PR 中统一根 `package.json`、`apps/desktop/package.json`、`apps/desktop/src-tauri/tauri.conf.json` 和 `apps/desktop/src-tauri/Cargo.toml` 的版本。版本变化时同步更新并检查锁文件，包括 `Cargo.lock` 中的 `lifedesk`。运行前述冻结安装、检查和测试。
3. 一批需求验收通过并确认公开后，首次加入对应的 `releases/vX.Y.0.md`。每批仅新增一份，用非空 UTF-8 Markdown 正文说明变化、限制和升级提示。下载链接、安装与签名说明、提交 SHA 由工作流附上。首版清单已是 `0.1.0`，只需首次加入 `releases/v0.1.0.md`。确认内容可以公开后合入 `master` 即触发，无需另推标签或点击发布。

**大版本另有标签入口。** 仅在明确授权后，在已合入 `master` 且四处版本一致的提交上创建并推送同名 `vN.0.0` 标签，`N` 为无前导零的正整数。例如 `v12.0.0` 对应 `12.0.0`。此入口允许没有批次说明。小版本标签、标签移动或删除、普通合并、修改已有说明、其他分支和拉取请求都不触发发布。

### 自动检查与公开范围

仅官方仓库 `lyhxiangyang/LifeDesk` 的发布请求会在同一提交的双端 CI 通过后调用只读的 Package desktop。两端都会核对四处清单版本。缺文件、空文件、DMG 校验、应用还原或安装检查失败都会阻止发布。每个平台上传的 Actions 产物包含记录版本、提交和平台的 `build.json` 和对应的 `SHA256SUMS`。

只有最后的 `publish` 任务有仓库内容写权限，使用内置令牌，同版本串行。它分别下载本次运行的 Windows 和 macOS 产物，核对版本、提交、平台、架构及文件摘要，向未公开的草稿添加 EXE、DMG、应用 ZIP 和只涵盖这三个包的 `SHA256SUMS`。再次核对 GitHub 上的四份附件、提交与标签后才公开，若批次标签尚不存在则由 GitHub 在发布时创建。构建记录、测试日志和验收报告留在 Actions。

### 失败重试

- 临时故障优先回到原来的 **Desktop CI** 运行，选择 **Re-run failed jobs**。它仍使用原提交。若只有发布失败，可复用原构建，补传缺少的附件。工作流只接续同版本、同提交、由 GitHub Actions 创建且归属标记、说明和已有附件全部匹配的唯一草稿。已发行版本不会被覆盖。
- **Re-run all jobs** 会重新构建，即使同一提交也可能产生不同字节。摘要不一致、上传中断留下损坏附件、草稿被编辑或存在同名冲突时，工作流会停止。由维护者核实来源和提交，确认属于本次失败运行且未公开后，按需清理该自动草稿再重跑。不要移动标签、删除他人草稿或替换已发布附件。
- 若必须修改源码，重新验收后使用新版本和新的说明文件发起收尾 PR。普通修复提交不会自动补发，删除再添加旧说明也不能重复触发。

本机可用 Node.js 24 执行 `node --test scripts/package.test.mjs scripts/release.test.mjs scripts/verify-install.test.mjs`，使用临时样本和模拟 API，不会联网发布或安装软件。

### 上传前的安装检查

打包任务在 GitHub 托管的临时运行器上核对提交、平台和产物摘要，再在 `RUNNER_TEMP` 的新目录中检查安装。日志记录系统、文件字节数和窗口探测结果。检查失败会阻止该平台上传。本机只运行模拟测试 `node --test scripts/verify-install.test.mjs`。

- Windows 先检查已有安装、注册项和 [WebView2 版本](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution)。缺少运行时就停止。[Tauri 默认的 NSIS 外壳](https://v2.tauri.app/reference/config/#installertarget)为 x86 Unicode。脚本按当前用户静默安装到中文路径，不请求提权。[Tauri 打包时](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.13.1/crates/tauri-bundler/src/bundle.rs#L37-L95)会把主程序的包类型标记从 `UNK` 改成 `NSS`，随后还原构建文件。脚本核对 NSIS 的源文件路径，在内存中重现这三字节变化，启动前和卸载前均逐字节比对 x64 主程序。检查主窗口响应并退出后，仅卸载本次安装，再检查安装目录外预置的虚构笔记是否原样保留。
- macOS 只读挂载 DMG，复制应用到临时目录，核对签名、arm64 和 ZIP 还原后的文件内容。启动副本，按 PID 检查屏幕上的窗口尺寸，随后结束进程并卸载镜像。

检查不覆盖界面内容、输入法、真实笔记读写、升级回退或公证。Windows 使用运行器现有权限，标准用户环境仍需单独验证。

### 手动验收的万篇样本

仅手动运行 Package desktop 时，macOS 和 Windows 在安装检查通过后、上传前各执行两项发布模式验收。每项使用两个编译任务，测试串行执行。测量使用合成内容和独立临时目录，无需指定知识库。

1. 搜索基线构造分布在三个库中的一万篇笔记，记录建索引耗时、索引大小、预热后 100 次检索、10 次单字查询和 20 次失效更新到重新命中的耗时。原始样本见 `search-baseline.csv`，单位为微秒。平台、SQLite 版本和毫秒级 P95 等汇总见 `search-baseline.stderr.log`。这些数据反映本地索引性能，不含界面渲染。
2. 核对默认跳过的测试清单后运行五项专项，覆盖万篇目录扫描与增量读取、桌面增量索引、万篇导入、挂载项目导入后的检索与反链及报告、超过 32 MiB 的笔记流式复制。输出见 `large-sample-tests.log`。清单变化或测试失败会停止本次手动验收，耗时仅作记录。

这三份文件随手动构建产物上传，摘要追加到 `SHA256SUMS`。在完成冻结安装的仓库根目录中，可用 Bash（Windows 使用 Git Bash）手动复跑。先核对清单，确认仍只有上述五项再执行最后一条命令。

```bash
export CARGO_BUILD_JOBS=2
cargo run --release --locked -p lifedesk-search --example baseline
cargo test --release --workspace --locked -- --ignored --list
cargo test --release --workspace --locked -- --ignored --test-threads=1 --nocapture
```

macOS 上另有两项依赖已安装 Codex 的手动检查，只有显式启用 `lifedesk-assistant` 的 `manual-codex-tests` 特性才会列入忽略清单。其中一项会查询当前账号和模型信息。上面的五项合成测试无需启用该特性。

## 下载后校验

从 Releases 下载所选安装文件及同版本 `SHA256SUMS`。在下载目录中计算该文件的 SHA-256，与清单中同名文件的值逐位核对。以下示例使用 0.1.0，其他版本请替换文件名。若不一致，请停止安装。

- Windows PowerShell 运行 `Get-FileHash -Algorithm SHA256 .\LifeDesk_0.1.0_x64-setup.exe`。
- macOS 终端运行 `shasum -a 256 LifeDesk_0.1.0_aarch64.dmg`，选择 ZIP 时替换成对应的文件名。

### 校验 Actions 构建产物

解开 Actions 下载的外层压缩包，在包含 `SHA256SUMS` 的目录内操作。先确认 `build.json` 的提交与预期构建一致。

在 macOS 上核验校验值并还原应用。以下示例使用 0.1.0，其他版本请替换压缩包文件名。

```sh
shasum -a 256 -c SHA256SUMS
ditto -x -k LifeDesk_0.1.0_aarch64.app.zip restored
codesign --verify --strict restored/LifeDesk.app
```

在 Windows PowerShell 中计算安装包与构建记录的摘要，逐项与校验文件对照。

```powershell
Get-FileHash -Algorithm SHA256 -Path .\*.exe, .\build.json
Get-Content .\SHA256SUMS
```
