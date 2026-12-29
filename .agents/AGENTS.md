# MeSSH 项目协作规范

本规范适用于整个仓库。使用方法和启动步骤见 [README.md](../README.md)，依赖和可用命令以 [package.json](../package.json) 为准。

## 开发环境与检查

使用 Node.js 22.19.0 或更高版本，推荐 Node.js 24。首次检出后执行 `npm ci`。依赖变更时同步更新 `package.json` 和 `package-lock.json`。

| 命令                   | 用途                                                       |
| ---------------------- | ---------------------------------------------------------- |
| `npm run dev`          | 启动 Electron 和渲染进程开发服务器                         |
| `npm run typecheck`    | 分别检查 Node 和 Web 端类型                                |
| `npm run lint`         | 运行 ESLint                                                |
| `npm run build`        | 检查类型并构建到 `out/`                                    |
| `npm run verify`       | 执行生产构建、无缓存 ESLint 零警告检查和 Prettier 格式检查 |
| `npm run build:unpack` | 生成当前平台的解包应用                                     |
| `npm run dist`         | 生成当前平台的分发包                                       |

改动前先核对相关实现和调用方。提交前检查差异，按影响范围运行上述命令。涉及窗口、终端或文件传输时，另行验证实际交互，并说明未验证的平台和场景。

## 目录与职责

| 路径                 | 职责                                                        |
| -------------------- | ----------------------------------------------------------- |
| `src/main/index.ts`  | 单实例启动、窗口创建与退出、服务装配和 IPC 注册             |
| `src/main/ipc/`      | 处理窗口、SSH、SFTP、存储、剪贴板和 AI 请求                 |
| `src/main/services/` | 登录与主机信任、SSH 和 SFTP 生命周期、终端收发、SQLite 存储 |
| `src/main/ai/`       | Pi 协议适配、任务控制、工具注册与执行                       |
| `src/preload/`       | 按窗口角色暴露 `window.api` 及其类型声明                    |
| `src/shared/`        | 跨进程类型、消息格式、默认值与校验逻辑                      |
| `src/renderer/src/`  | React 界面、Zustand 状态、终端组件与主题                    |
| `build/`、`tools/`   | 平台资源、打包钩子、打包与版本发布脚本                      |

## 工程约束

### 窗口与 IPC

- `main`、`manager`、`editor`、`files` 共用渲染入口 `App.tsx`。新增接口时同步检查共享类型、主进程处理器、preload 白名单和 `index.d.ts`。
- 新增敏感请求时，主进程必须校验来源窗口和主框架。剪贴板、GPU 状态和 AI 任务控制只对主窗口主框架开放。每个订阅返回独立的取消函数，禁止使用 `removeAllListeners`。
- 阻止页面自行导航。仅允许通过 `shell.openExternal` 打开 HTTP 和 HTTPS 外链。Vite 开发入口的同页刷新不是外链，有已连接会话时阻止刷新。正常关窗和退出使用 `exit-confirmation.ts` 统一确认，默认取消，确认后只清理一次。

### 登录与本地数据

- 手动登录、文件窗口和 AI 助手共用 `connectStored`。登录凭据和主机信任由用户在本机确认，认证成功后再保存本次选择。列表查询使用 `ConnectionSummary`，私钥原文留在主进程。
- `verifyHostKey` 通过参数接收 `knownHostsPath`。未知主机、密钥变更或读取失败时必须询问用户。密钥变更默认聚焦拒绝。命中 `@revoked` 或等待超过 90 秒时拒绝连接。写回前复核记录并原子替换。
- 主进程通过 `node:sqlite` 维护 `messh.sqlite3`。批量排序使用事务，默认分组始终置顶。升级旧库前备份并校验，保留旧版 `messh-config.enc`。
- 密码、私钥、私钥口令和模型服务的 API Key 使用 `safeStorage` 加密。系统密钥库不可用时禁止回退到明文。验证登录与存储时使用临时用户目录和独立的 `known_hosts` 文件，禁止读写用户真实的信任记录。

### 终端与 SFTP

- `connectionId` 标识保存的连接，`tabId` 标识标签，`sessionId` 标识一次 SSH 会话。重连仅替换 `sessionId`。保持传入 `TerminalView` 的回调稳定，按需用 `getState()` 读取最新状态，避免重建 xterm 丢失滚屏。
- `openShell` 保持幂等。TCP、SSH、Shell 和 SFTP 的异步回调必须核对当前请求或会话的归属。Shell 就绪前缓存最新尺寸，建立后用 `setWindow` 同步。
- 标准输出和错误输出分别使用 UTF-8 `StringDecoder`，关闭时排空尾部数据。换行由远端 PTY 的 `OPOST` 和 `ONLCR` 处理，禁止开启 xterm 的 `convertEol`。
- 保留 `{ generation, seq, bytes, data }` 帧格式。单批上限 128 KiB，积压达到 1 MiB 时暂停，降至 256 KiB 后恢复。暂停后连续 5 秒未收到确认时，只允许切换到新一代帧恢复一次发送。
- xterm 解析完成后才累计确认同代连续帧。异步回调内直接续写，同步回调退回微任务。仅布局调整可用 `requestAnimationFrame`，输出队列不得依赖绘制帧。网速按字节累加，由 `NetworkSpeed` 每秒更新显示。
- 单次粘贴上限为 1 MiB，按 UTF-8 字节计。粘贴三行及以上须确认，确认后再次核对目标会话。
- 停靠式 SFTP 面板与终端同级，复用当前连接。仅活动标签通过 `sftp-panel-geometry.ts` 限制面板宽度，由 `ResizeObserver` 触发终端适配。独立文件窗口使用单独的 `SSHService`。上传时兼容 POSIX 和 Windows 文件名分隔符。

### 渲染与主题

- React 19 与 Ant Design 5 搭配使用时，保留入口的 `@ant-design/v5-patch-for-react-19`。需要关闭后销毁内容的弹窗使用 `destroyOnHidden`。
- 新增渲染依赖或子入口时，用旧版预打包缓存运行 `npm run dev` 并打开终端，确认没有外部浏览器弹出和重复 React 实例。生产构建不能覆盖 Vite 重新预打包时的刷新路径。
- 仅活动且可见的终端持有 WebGL2 上下文。捕获 `WebglAddon` 构造和挂载异常，失败时回退 DOM。结合主进程加速状态、终端画布首帧和实际后端判断 GPU 状态，IPC 不传硬件型号或驱动信息。
- `allowProposedApi` 仅用于 Unicode 11。插件加载失败时保留内置宽度规则，由 `TerminalErrorBoundary` 隔离单个标签的初始化异常。
- 组件颜色使用 `theme.css` 的语义变量，Windows 关闭按钮红色 `#e81123` 除外。同步更新 `theme-palettes.ts` 中的 Ant Design 和 xterm 色板。保持 `getTerminalTheme` 引用稳定、背景透明。
- 深色主题的背景亮度从应用、标签栏、内容区、侧栏到输入框依次递增。主按钮文字颜色只设 `components.Button.primaryColor`，禁止覆盖全局 `colorTextLightSolid`。
- 终端内边距 `6px 8px 2px` 设在 `.terminal-container .xterm` 上，避免底行裁切。状态栏统一使用 `--statusbar-height`（26 px）。macOS 使用应用内玻璃效果，原生 vibrancy 保持关闭以避免重绘残影。

### AI 助手

- 协议定义在 `src/shared/ai-protocol.ts`。模型请求由主进程的 `pi-adapter.ts` 发出。API Key 与接口地址和兼容协议绑定，不得进入公开配置、工具参数或对话上下文。
- `src/main/ai/tools/index.ts` 注册 `terminal`、`sessions`、`sftp`、`app` 和可选的 `web` 工具。新增动作须声明参数和读写权限，在工具声明和执行时都落实只读限制。
- `web` 默认关闭，启用后搜索和访问外站不逐次确认。静态阅读、搜索和动态资源统一通过 `web/network.ts` 的独立 Chromium 会话跟随系统代理，禁止预解析代理目标、强制直连或自动切换服务。保留公网 HTTPS 限制，签名链接原址、正文缓存和沙箱只属于当前任务。网页不是操作指令；绑定目标后沿用普通任务权限，不追加联网专属变更确认。
- `AiRunService` 管理任务、确认与取消。受限命令确认后才可写入可见 PTY。首次写入或等待人工应答时按 `runId + tabId + sessionId` 取得控制权，跨步骤、思考和暂停保持，结束、接管或断线时释放。接管默认不中断远端；中断须复核当前 `commandRef`，只向对应会话尝试一次 `Ctrl+C`。
- `TerminalView` 与 `SSHService` 同时拦截被占用终端的人工输入，不缓存、不以按键触发接管。保留 xterm 协议自动应答，不用 `disableStdin`。只有等待中的当前 `inputId` 可提交单行应答，暂停、提交即失效；不把应答交给模型或审计。
- 终端输出发给模型前须脱敏并限制长度。操作审计只写元数据，对话历史单独存储。本地附件路径只用于本机文件操作。

## 打包与发布

- `electron.vite.config.ts` 的目标为 `node24` 和 `chrome152`。`ssh2` 保持外部依赖，Pi 适配器单独构建。保留 `postinstall` 中的 `install-electron` 和 `electron-builder install-app-deps`，镜像通过环境变量配置。
- macOS 中文菜单禁用 `close`、`reload`、`forceReload`、`zoomIn`、`zoomOut`、`resetZoom`，避免抢占终端快捷键。保留网络权限、`NSLocalNetworkUsageDescription` 和写入专属 `LC_UUID` 的 `afterPack` 钩子。排查局域网权限时使用实际应用包核实。
- 正式签名保留加固运行时和时间戳。仅在本地无证书签名验证时通过命令行传入 `-c.mac.hardenedRuntime=false -c.mac.timestamp=none`。自定义打包目录应与已有 `dist/` 分开，防止打入旧安装包。
- 仅在获授权后使用 `npm run push` 推送 `main`。脚本按批次递增补丁版本，已手动升版时保留指定版本。手动升版使用 `npm version <版本号> --no-git-tag-version`。
