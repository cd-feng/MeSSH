# MeSSH

MeSSH 是一款跨平台 SSH 客户端桌面应用，基于 Electron 44、React 19、TypeScript、Ant Design 5、xterm.js 6 与 ssh2 构建，面向日常终端运维与轻量 SFTP 文件管理。

## 核心能力

- **SSH 终端与低延迟收发**：支持密码、私钥及加密私钥口令认证；多标签拖拽排序、标签内断线重连、终端内容搜索；空闲/键入后小块（≤4 KiB）直发 IPC、连续日志批量合并、128 KiB 有界写入队列与 1 MiB / 256 KiB 背压流控。
- **GPU 硬件优先渲染**：仅活动且可见的终端挂载 `@xterm/addon-webgl`（WebGL2），结合主进程加速状态与实际画布首帧在状态栏实时展示 `GPU / 检测中 / 兼容渲染 / 未确认`；上下文丢失先由插件自恢复，失败后回退 DOM 保住会话并按 1 / 4 / 15 秒限次重挂，支持手动重试。
- **四套液态玻璃主题**包括浅色、深色、赛博朋克和樱花粉。Windows 11 和 macOS 支持系统透明材质，开启高对比度或减弱透明度后使用实色。内置 JetBrains Mono、Fira Code、IBM Plex Mono 三套等宽字体。
- **右侧停靠 SFTP 文件管理**：与终端同级分栏、拖拽调宽、首次自动定位登录用户主目录（`realpath('.')`），支持目录浏览、多文件上传、单文件下载、新建目录与删除确认。
- **安全与防误触保护**：SSH 握手校验服务端主机公钥并与系统 `~/.ssh/known_hosts` 互通（未知与变更密钥经用户确认，超时和 `@revoked` 默认拒绝）；正常关窗与退出应用前由主进程统一弹出原生确认框；多行粘贴（≥3 行）触发确认并按 UTF-8 限制单次 ≤1 MiB。
- **最近会话**按连接成功的时间倒序排列，单击卡片即可登录。关闭标签前会询问是否断开，取消会保留连接。
- **顶部工具栏**从左到右为新建会话、打开会话管理、密钥管理器、文件管理、全屏或退出全屏。会话管理按分组展示名称、地址、端口与协议，双击会话即可在主窗口打开终端。默认分组可重命名，始终位于首行。
- **主窗口**默认记住位置、大小及最大化状态，可在设置中关闭。

## 会话与认证

- **新建和编辑会话**使用可以拖动、调整大小的独立窗口。新建时只需要主机地址。端口默认 22，名称、分组和标识色可选。保存并连接时先输入用户名，再根据服务器声明的方式输入密码或选择密钥。
- **服务器重装后重新连接**时，如果同一地址和端口的主机密钥变了，窗口会同时显示本地和新指纹。通过服务器控制台或管理员核对新指纹后，选择「重新信任并连接」。无法确认时请选择「拒绝」，原记录会保留。
- **记住登录信息**仅在认证成功后生效。记住密码或密钥选择会同时记住用户名，加密私钥的口令可单独选择记住。在会话管理中编辑已有会话可修改登录凭据，选择“连接时询问”可清除已存密码或密钥引用。
- **密钥管理器**生成密钥后自动提示选择 OpenSSH 公钥的保存位置。私钥由本机密钥库保护。取消导出后，仍可通过密钥列表里的下载图标保存公钥。可通过铅笔图标修改名称，已关联的会话继续使用原密钥。
- **文件管理**在独立窗口选择会话，用单独的 SSH 连接打开 SFTP。可以浏览目录、上传、下载、新建目录、删除文件与空目录。切换会话或关闭文件窗口会断开该文件连接，终端保持在线。

## 技术栈与运行要求

- **运行时**：Electron `44.13.3`（Chromium `152` / Node.js `24`，ABI `149`）
- **前端与终端**：React `19`、TypeScript `5.9`、Ant Design `5`、Zustand `5`、`@xterm/xterm` `6`
- **网络与构建**：`ssh2` `1.17`、`electron-vite` `5`、Vite `7`、Vitest `4`、`electron-builder` `26`
- **环境要求**：
  - 开发环境：Node.js `>= 22.19.0`（Pi SDK 要求，推荐 Node 24）
  - 运行系统：macOS `13.0+`；Windows x64 / arm64（不再支持 Win32 ia32）；Linux x64 / arm64（不再支持 Linux armv7l）

## 快速开始

```bash
# 1. 安装依赖（自动执行 postinstall：准备 Electron 44 二进制并编译原生模块）
npm install

# 2. 启动本地开发模式
npm run dev

# 3. 运行质量门禁（单测 / 类型检查 / 规范 / 格式 / 生产构建）
npm test
npm run typecheck
npm run lint
npx prettier --check .
npm run build
```

## 常用命令

| 命令                                              | 说明                                                        |
| ------------------------------------------------- | ----------------------------------------------------------- |
| `npm run dev`                                     | 启动主进程、preload 与 Vite 渲染进程热更新开发环境          |
| `npm start`                                       | 重新构建生产产物并启动 Electron 预览                        |
| `npm test`                                        | 运行全量 Vitest 回归测试（包含临时 SQLite 数据库测试）      |
| `npm run typecheck`                               | 运行 `tsconfig.node.json` 与 `tsconfig.web.json` 类型检查   |
| `npm run lint`                                    | 运行 ESLint（带缓存；完整复核用 `npx eslint --no-cache .`） |
| `npm run format`                                  | 使用 Prettier 格式化全项目文件                              |
| `npm run build`                                   | 执行类型检查并构建生产产物至 `out/`                         |
| `npm run dist`                                    | 构建并按当前平台生成安装包至 `dist/`                        |
| `npm run build:mac` / `build:win` / `build:linux` | 面向单个目标平台打包                                        |

### Windows 安装

运行 `npm run dist` 后，双击 `dist/messh-<版本>-setup.exe`。安装向导默认仅为当前用户安装。也可以选择为所有用户安装，Windows 会请求管理员授权。随后可浏览或输入安装目录，确认后再安装。请选择专用于 MeSSH 的目录。

如果安装程序提示无法写入，请检查目标目录权限。项目目录受限时，也可将安装包复制到个人下载目录再打开。详见 [Windows 打包与验收](doc/development-and-release.md#44-windows-打包与验收)。

### 版本与升级

提交代码后使用 `npm run push` 推送到 `origin/main`。每批新增提交递增一个补丁号，已手动升版时保留指定版本。普通 Git 推送由 GitHub Actions 补交版本，详见 [版本号管理](doc/development-and-release.md#42-打包关键注意事项必读)。

同一 Windows 账户正常覆盖安装会沿用 `%APPDATA%\MeSSH\messh.sqlite3`。升级前可退出程序并备份整个 MeSSH 用户数据目录。跨机器或更换账户时，系统密钥库保护的凭据可能需要重新设置。

## 快捷键速查

| 动作                  | macOS                         | Windows / Linux                                                                      |
| --------------------- | ----------------------------- | ------------------------------------------------------------------------------------ |
| 新建标签页            | `Cmd+T`                       | `Ctrl+Shift+T`                                                                       |
| 关闭当前标签页        | `Cmd+W`                       | `Ctrl+Shift+W`                                                                       |
| 终端内容搜索          | `Cmd+Shift+F`                 | `Ctrl+Shift+F`                                                                       |
| 复制 / 粘贴（终端内） | `Cmd+C` / `Cmd+V`             | `Ctrl+Shift+C` / `Ctrl+Shift+V`（`Ctrl+C` 有选区复制，否则发 SIGINT；`Ctrl+V` 粘贴） |
| 全选 / 清屏           | `Cmd+A` / `Cmd+K`             | 右键菜单或终端指令（`Ctrl+A` 保留给远端行首）                                        |
| 远端历史反向搜索      | `Ctrl+R`                      | `Ctrl+R`（生产环境保留，不触发页面刷新）                                             |
| 关闭文件管理面板      | `Esc`（仅焦点在面板内时生效） | `Esc`（仅焦点在面板内时生效）                                                        |

## 已知安全边界

- **本地配置**保存在 Electron 用户数据目录的 `messh.sqlite3` 中。首次启动使用空库和默认分组，旧版 `messh-config.enc` 和浏览器主题值原样保留，不导入。密码、私钥、私钥口令经系统 `safeStorage` 加密后写入。主机名、用户名等元数据明文存储。详见 [SQLite 存储方案](doc/sqlite-storage.md)。
- **SSH 主机密钥验证**：已接入握手流程并与 `~/.ssh/known_hosts` 互通，未知与变更密钥必须经用户确认，超时（90 秒）和 `@revoked` 默认拒绝。
- **渲染进程边界**：首页和会话管理列表只查询元数据，编辑单条会话时密码与私钥口令仍会进入渲染进程，BrowserWindow 当前为 `sandbox: false`，IPC 尚未统一接入运行时 schema 校验。详情见 [系统架构与设计](doc/design.md#5-安全设计与已知边界)。

## 文档导航

完整索引请看 [doc/README.md](doc/README.md)：

- **架构与功能**：[系统架构与当前设计](doc/design.md)
- **视觉与主题**：[主题系统与液态玻璃设计](doc/theme-system.md) · [内置等宽字体说明](src/renderer/src/assets/fonts/README.md)
- **开发与发布**：[开发、构建、基准与发布手册](doc/development-and-release.md) · [单终端回环基准工具](tools/terminal-bench/README.md)
- **决策与验收**：[架构决策记录（ADR）](doc/decisions/README.md) · [2026-12-26 终端体验改造验收报告](doc/terminal-experience-validation.md)
