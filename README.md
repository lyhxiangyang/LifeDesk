# LifeDesk · 知行空间

LifeDesk 的桌面客户端使用 Tauri 2、React、TypeScript 和 Motion。当前版本 0.1.0 提供可以独立启动的桌面窗口和双平台构建流程。

## 启动桌面客户端

安装 [Tauri 平台依赖](https://v2.tauri.app/start/prerequisites/)、Node.js 24、pnpm 10.28.1 和 rustup。在仓库根目录执行以下命令。

```sh
rustup toolchain install --no-self-update
pnpm install --frozen-lockfile
pnpm dev
```

窗口会显示产品标识、名称和版本号。只调试界面时可以运行 `pnpm --dir apps/desktop dev:web`，用浏览器访问 `http://127.0.0.1:1420`。浏览器预览没有原生调用环境。

## 常用命令

| 命令           | Nx 目标           | 用途                                          |
| -------------- | ----------------- | --------------------------------------------- |
| `pnpm dev`     | `desktop:dev`     | 启动 Vite 和 Tauri 开发窗口                   |
| `pnpm check`   | `desktop:check`   | 检查格式、TypeScript 类型、rustfmt 和 Clippy  |
| `pnpm test`    | `desktop:test`    | 运行界面、打包脚本和 Rust 测试                |
| `pnpm build`   | `desktop:build`   | 编译当前平台可执行文件                        |
| `pnpm package` | `desktop:package` | 构建 macOS 应用和 DMG，或 Windows NSIS 安装包 |

[构建指南](docs/build.md)列出了平台要求、锁文件用法、CI 触发条件、产物路径和校验步骤。
