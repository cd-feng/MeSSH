# MeSSH 系统架构与设计说明

> 基准为 MeSSH `5.1.0`、Electron `44.13.3`（Chromium `152` / Node.js `24`，ABI `149`）。
>
> 本文档描述当前源码的架构、核心子系统契约与安全边界。变更记录见 [AI 验证报告](ai-validation.md)、[终端验收报告](terminal-experience-validation.md) 与 [架构决策记录](decisions/README.md)。

---

## 1. 产品定位与能力边界

MeSSH 是面向运维和开发者的跨平台 SSH 桌面客户端（macOS / Windows / Linux），聚焦 SSH 交互终端、连接与密钥托管、右侧停靠 SFTP 文件管理以及高对比度液态玻璃主题。

### 已实现能力

- **应用级 AI 助手**从主窗口进入，支持 8 种 Pi 协议、临时对话、目标绑定和可见操作。详见 [配置说明](ai-assistant.md) 与 [实际工具目录](ai-tools-catalog.md)。
- **连接与密钥**：密码认证、私钥认证及加密私钥 passphrase；连接与分组 CRUD、拖拽排序与分组移动；RSA（2048 位）/ ED25519 密钥生成与私钥导入。首页可单击最近会话卡片直接连接，工具栏的终端图标打开会话管理，文件夹图标打开独立的文件管理窗口。
- **SSH 终端**：多标签管理、拖拽排序、标签内断线重连；低延迟有界输出泵与输入背压流；微任务/解析回调有界写队列；终端内容搜索、中文与 Unicode 11 宽度对齐、异步剪贴板与多行粘贴确认。
- **GPU 硬件优先渲染**：仅活动且可见的终端挂载 WebGL2，主进程与渲染进程协同判定硬件状态，上下文丢失自动恢复与降级提示。
- **退出保护**：主进程统一拦截关窗与应用退出，按实时连接数弹出原生异步确认框，取消零断连，确认后单次清理。
- **SFTP 文件管理**：终端右侧停靠分栏、拖拽调宽、登录主目录定位、目录浏览、多文件上传、单文件下载、新建目录与删除确认。
- **四套液态玻璃主题**：`light`、`dark`、`cyberpunk`、`sakura`，支持系统原生材质、减弱透明度自动回退与三套内置等宽字体随主题切换。

### AI 的执行边界

1. 主窗口的 `AiPanel` 经独立的 `window.api.ai` 调用主进程。`ai.handler.ts` 检查窗口和主框架。辅助窗口只处理路由分配给本窗口的特定界面操作，回执须匹配当前请求。模型没有通用 IPC 转发、本机 Shell 或任意本机文件访问入口。
2. `AiRunService` 同时只允许一个活动任务。新对话持有独立的目标引用表。历史工具记录仅回传工具名、动作名和状态，原始参数和输出不随历史重发。每个任务最多 12 轮请求、30 次调用。用户修改服务配置时，旧任务和授权会取消。
3. `pi-adapter.ts` 延迟载入 Pi Agent、模型目录和协议实现。使用用户指定地址，严格限定出站路径、请求头和密钥作用域，拒绝重定向。`ToolSelection` 根据任务提供工具和字段。主进程仍校验每个动作的实际类型、范围、权限和绑定，按顺序执行。
4. 手动连接与助手使用同一登录协调器。只有助手请求的可见任务终端会尝试建立 Bash 命令边界。命令通过原终端写入通道发送。用户输入触发接管，丢失回执时保留结果未知，不自动重发。主机首次信任、重新信任、登录凭据和系统文件选择仍由本机处理。
5. Docker 使用一次性清单。确认前后都检查 SSH 连接、上下文、引擎、容器 ID、运行状态和启动时间。批量批准只覆盖用户勾选的目标。动作结束后复核，失败和结果未知均保留本地步骤供检查。
6. `AiStore` 独立管理公开配置、受系统密钥库保护的密钥与必要操作记录。数据库版本 3 的备份与回退流程见 [本地配置存储方案](sqlite-storage.md)。

### 当前未纳入范围

- 连接配置导入/导出、系统托盘与逐次登录历史。
- SFTP 目录递归上传/下载、文件重命名、持久化传输队列与传输历史。
- 旧配置自动迁移、跨系统账户迁移凭据和整库加密。

---

## 2. 技术栈与进程边界

### 2.1 核心技术栈

| 层级       | 技术                                            | 版本（`package.json`） | 用途                                                                                            |
| ---------- | ----------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------- |
| 桌面运行时 | Electron                                        | `44.13.3`              | 跨平台桌面窗口、原生菜单/材质/对话框、Node 24 + Chromium 152                                    |
| 前端框架   | React / React DOM                               | `^19.2.1`              | 渲染进程 UI（配合 `@ant-design/v5-patch-for-react-19`）                                         |
| 类型系统   | TypeScript                                      | `^5.9.3`               | `tsconfig.node.json` 与 `tsconfig.web.json` 分离检查                                            |
| 构建工具   | `electron-vite` / Vite                          | `^5.0.0` / `^7.2.6`    | 三进程构建与开发热更新（显式目标 `node24` / `chrome152`）                                       |
| UI 组件库  | Ant Design                                      | `^5.22.0`              | 表单、弹窗、树、表格与主题算法（Modal/Drawer 均用 `destroyOnHidden`）                           |
| 终端引擎   | `@xterm/xterm`                                  | `^6.0.0`               | 终端模拟，配套 `addon-webgl`、`addon-fit`、`addon-search`、`addon-unicode11`、`addon-web-links` |
| SSH / SFTP | `ssh2`                                          | `^1.17.0`              | SSH2 协议、PTY Shell 与 SFTP 子系统（构建保持 external）                                        |
| 状态管理   | Zustand                                         | `^5.0.0`               | 终端标签、连接、密钥、设置、主题、网速与 GPU 状态                                               |
| 本地存储   | Node.js `node:sqlite` 与 Electron `safeStorage` | 内置                   | `messh.sqlite3` 存储应用配置，凭据字段加密                                                      |
| 测试与打包 | Vitest / `electron-builder`                     | `^4.1.10` / `^26.18.0` | 单元测试与三平台安装包构建                                                                      |

### 2.2 进程与通信架构

```text
React UI / xterm.js (Renderer)
  │  window.api（命名白名单，含独立事件 disposer）
  ▼
Preload (contextBridge, src/preload/index.ts)
  │  ipcRenderer.invoke / send / on（共享契约 src/shared/*.ts）
  ▼
Main Process (src/main/)
  ├── index.ts                窗口生命周期、原生材质 (vibrancy/acrylic)、外链拦截
  ├── exit-confirmation.ts    统一关窗与退出原生确认协调器
  ├── gpu-status.ts           主进程 GPU 特性状态诊断与推送
  ├── menu.ts / menu-template macOS 显式中文应用菜单
  ├── ipc/                    window / ssh / sftp / store / clipboard 处理器
  └── services/               SSHService、OutputPump、InputFlow、KnownHosts、StoreService
```

- **主进程**：独占网络、文件系统、原生对话框、系统剪贴板读写与 SSH/SFTP 资源生命周期。
- **Preload**：通过 `contextBridge` 暴露按域划分的 `window.api`（`window`、`theme`、`gpu`、`app`、`clipboard`、`ssh`、`store`、`dialog`、`sftp`）；所有监听注册返回精准单 listener `disposer`，禁止业务代码调用 `removeAllListeners`；内部订阅主进程 `theme:material` 同步根节点 `data-native-material` 与 `data-reduced-transparency`。
- **共享契约（`src/shared/`）**：`terminal.ts` 定义终端输出帧 `{ generation, seq, bytes, data }` 与单次粘贴上限 `1 MiB`；`gpu.ts` 定义 `GpuStatus` 枚举（刻意不跨进程传递显卡型号或驱动细节）。
- **渲染进程**：维护视图与交互状态；标签 `tabId` 稳定，重连仅替换 `sessionId`。

---

## 3. 代码目录结构

```text
MeSSH/
├── .agents/AGENTS.md                         AI 协作入口与强约束索引
├── build/
│   ├── entitlements.mac.plist                macOS 权限（含 network.client）
│   ├── macos-main-executable-uuid.cjs        afterPack：写入 MeSSH 专属 Mach-O LC_UUID
│   └── macos-main-executable-uuid.test.ts
├── doc/                                      项目文档（索引见 doc/README.md）
├── resources/icon.png                        运行时图标资源
├── src/
│   ├── shared/
│   │   ├── gpu.ts                            GPU 状态契约
│   │   ├── store.ts                          连接、分组、密钥公开信息、主题与偏好契约
│   │   └── terminal.ts                       终端帧结构与 1 MiB 粘贴上限
│   ├── main/
│   │   ├── index.ts                          主进程入口、窗口材质与安全策略
│   │   ├── window-bounds.ts                  主屏与副屏位置恢复、管理窗口居中
│   │   ├── exit-confirmation.ts              退出/关窗确认协调器（+ .test.ts）
│   │   ├── gpu-status.ts                     GPU 加速诊断 IPC（+ .test.ts）
│   │   ├── menu.ts / menu-template.ts        macOS 中文菜单（+ .test.ts）
│   │   ├── ipc/
│   │   │   ├── window.handler.ts             主窗口与管理窗口控制、会话 ID 转发
│   │   │   ├── clipboard.handler.ts          受限于主窗口主框架的异步剪贴板 IPC（+ .test.ts）
│   │   │   ├── ssh.handler.ts                SSH IPC 与帧确认参数校验（+ .test.ts）
│   │   │   ├── sftp.handler.ts               SFTP IPC、跨平台路径与主目录规整（+ sftp-path/sftp-home 及测试）
│   │   │   └── store.handler.ts              配置与密钥 CRUD / 密钥生成导入
│   │   └── services/
│   │       ├── ssh.service.ts                SSH 连接、Shell、SFTP 生命周期（+ ssh.service/ssh.connect 测试）
│   │       ├── terminal-output-pump.ts       低延迟直发、批量合并与水位流控输出泵
│   │       ├── terminal-output-flow.ts       UTF-8 安全前缀切分、队列与水位常量（+ .test.ts）
│   │       ├── terminal-input-flow.ts        32 KiB 分段与 drain 背压输入流
│   │       ├── known-hosts.ts                OpenSSH known_hosts 解析/匹配/原子写回（+ .test.ts）
│   │       ├── host-key-verification.ts      主机密钥决策编排（+ verification/handshake 测试）
│   │       ├── local-network-privacy.ts      macOS 本地网络隐私 UDP 预检（+ .test.ts）
│   │       ├── store-database.ts             SQLite 建表、版本检查与事务
│   │       └── store.service.ts              配置读写与系统凭据保护（+ .test.ts）
│   ├── preload/
│   │   ├── index.ts                          window.api 白名单桥接
│   │   └── index.d.ts                        渲染进程全局类型声明
│   └── renderer/
│       ├── public/licenses/fonts/            内置字体 SIL OFL 1.1 许可证
│       └── src/
│           ├── App.tsx                       窗口视图选择、主题、会话同步与连接编排
│           ├── assets/fonts/                 JetBrains Mono / Fira Code / IBM Plex Mono
│           ├── components/
│           │   ├── Connection/               ConnectionForm、HostKeyPromptModal
│           │   ├── Layout/                   AppHeader、SessionHome、SessionManager、MainContent
│           │   ├── Settings/                 SettingsModal、KeyManagerModal、settings-diff（+ 测试）
│           │   ├── Sftp/                     SftpPanel、sftp-panel-geometry（+ 测试）
│           │   └── Terminal/                 TerminalView、TerminalErrorBoundary、GpuStatus、
│           │                                 use-terminal-gpu、terminal-renderer、terminal-write-queue、
│           │                                 terminal-paste、terminal-options、terminal-typography、
│           │                                 terminal-shortcuts、terminal-tab-actions（各含 .test.ts）
│           ├── stores/                       terminal / connection / key / settings / theme / network
│           ├── styles/                       theme.css、theme-palettes.ts、index.css、terminal-fonts.css
│           │                                 （+ theme-contrast.test.ts、theme-preview.test.ts）
│           └── utils/                        utf8ByteLength（含 .test.ts）
├── tools/terminal-bench/                     隔离回环 SSH 性能基准工具（打包已排除）
├── electron.vite.config.ts                   主进程/preload(node24) 与 renderer(chrome152) 构建配置
├── electron-builder.yml                      三平台打包配置（排除 src/doc/tools/.agents）
└── package.json / package-lock.json
```

---

## 4. 核心子系统设计

### 4.1 连接管理、密钥库与本地持久化

- **新建与编辑**分开处理。新建只收集目标主机、端口及显示信息。会话管理使用可折叠分组表格，显示名称、地址、端口和协议，支持搜索、拖动、双击连接与编辑登录凭据。
- **登录**由 `session-login.ts` 和 `LoginModal.tsx` 协作。缺少用户名时先询问，主机密钥验证通过后使用 ssh2 的 `authHandler` 读取该用户可用的方式。支持 `password` 和 `publickey`，两者兼有时允许切换。已保存凭据只自动提交一次。交互时勾选的登录信息在认证成功后才持久化。每次提示绑定来源窗口与请求 ID，窗口关闭、取消、超时均清理待处理请求。
- **公钥导出**在生成后调用系统保存对话框。新密钥使用 OpenSSH 单行公钥，默认扩展名为 `.pub`。旧版 SPKI 公钥保留 PEM 格式。取消或导出失败时仍可从密钥管理器下载。重命名操作只修改密钥名称。

- **连接模型**：使用 `keyId` 引用主进程托管密钥，不再持久化本地私钥路径；建立密钥连接时仅在主进程通过 `storeService.getKeyWithPrivate(keyId)` 解出原文交给 `ssh2`。`store:getKeys` 仅返回脱敏 `KeyInfo`，不包含 `privateKeyRaw`。
- **配置持久化**由主进程的 `StoreService` 负责。SQLite 使用参数绑定、外键和排序事务。首次启动创建空库与默认分组，旧文件保持原样。详见 [SQLite 存储方案](sqlite-storage.md)。
- **窗口与会话**由主进程管理。主窗口默认记住普通窗口的位置、尺寸和最大化状态，恢复时适配显示器工作区。新建和编辑会话使用独立的非模态窗口，相对发起操作的窗口居中，同一编辑目标复用窗口。设置、登录等应用内弹窗可拖动标题。重复打开复用同一个管理窗口，关闭它不会断开终端。默认分组可重命名，固定 ID、首位排序与删除保护保持不变。
- **最近会话**来自已保存配置的 `last_connected_at`，按最近成功连接时间降序排列。连接和重连时传递配置 ID、会话 ID 与超时参数，主进程读取当前凭据，成功后按配置 ID 更新时间。管理窗口将待连接的配置 ID 发给主窗口，终端和主机密钥确认仍由主窗口负责。
- **跨窗口同步**通过 `store:changed` 通知已提交的变更。所有窗口重新读取分组和会话摘要，辅助窗口同步主题及公开密钥列表。会话管理及编辑窗口不暴露终端、文件传输或剪贴板接口。
- **关闭标签页**时，标签关闭按钮与快捷键共用确认框，默认聚焦取消。确认后通过稳定的标签 ID 读取当前会话，关闭 SFTP、SSH 并移除标签。
- **连接可靠性**：
  - 从 TCP 建连阶段登记 pending attempt；同 ID 新连接立即取消旧尝试，握手前 `error`/`end`/`close` 明确结算不挂起。
  - TCP 层开启 `setKeepAlive(true, 10000)` 与 `setNoDelay(true)`，对 `EHOSTUNREACH` / `ENETUNREACH` / `EADDRNOTAVAIL` 做短重试以应对局域网 ARP 抖动。
  - macOS 连接私网/局域网或 `.local` 地址前，由 `local-network-privacy.ts` 向 UDP discard 端口发送单字节报文触发系统本地网络权限流程（详见 [ADR-005](decisions/README.md#adr-005-macos-本地网络权限与显式中文菜单)）。

### 4.2 低延迟有界 SSH 输入输出链路

```text
用户输入 ─→ xterm.onData ─→ IPC(ssh:sendData) ─→ TerminalInputFlow (32 KiB UTF-8 分段 + drain) ─→ ssh2.write
                                                                                                      │
                                                                                              远端 PTY (OPOST/ONLCR)
                                                                                                      │
屏幕绘制 ←─ WebGL2 / DOM ←─ xterm.write (≤128 KiB) ←─ WriteQueue ←─ IPC 帧 ←─ TerminalOutputPump ←─ stdout/stderr
                                  │                                                   ▲
                                  └────── 累计 ACK(sessionId, generation, seq) ───────┘
```

- **输出调度（`TerminalOutputPump` + `terminal-output-flow.ts`）**：
  - `stdout` 与 `stderr` 使用独立 `StringDecoder('utf8')`，防止多字节中文或 emoji 跨 Buffer 乱码。
  - **空闲或键入后快速通道**：队列空闲且距上次发送 `≥2 ms`，或刚发送用户输入（`150 ms` 响应窗口内）且收到 `≤4 KiB` 小块时，同步直发 IPC，不等待批量合并定时器，且不打乱字节顺序。
  - **高吞吐批量合并**：连续大输出按 `24 ms` 窗口合并，单帧达到 `128 KiB` 时通过 `setImmediate` 提前发出；所有切分均按 UTF-8 码点边界进行，不切断代理对。
  - **双水位背压与跨代兜底**：主进程用账本按 `(generation, seq)` 核销未确认字节，未确认或待发达 `1 MiB`（或待发块达 `4096` / 在途帧达 `1024`）时同时 `pause` stdout 与 stderr；两者均回落至 `≤256 KiB`（且块数/帧数减半）后 `resume`。暂停后 `5 秒`无任何有效确认则切换 `generation` 恢复一次发送额度；若持续无响应则向渲染进程告警且不再无限堆积。
  - **尾包排空**：远端正常关闭后立即减少活跃连接数并释放网络资源，同时按 `128 KiB` 上限从两个可读流排空尾包，末帧发出后才发送 `ssh:closed:${sessionId}`；用户主动关闭或窗口销毁则直接 `dispose()` 取消所有待发任务。
- **渲染写入队列（`terminal-write-queue.ts`）**：
  - 首批通过 `queueMicrotask` 启动，严禁依赖 `requestAnimationFrame`（避免后台/遮挡帧节流导致流控停摆）。
  - 单次 `xterm.write` 严格 `≤128 KiB`，彻底消除积压合并成数十 MB 导致主线程冻结的问题。
  - 在异步解析回调内直接续写下一批（复用 xterm `WriteBuffer` 自身的 `12 ms` 时间片让出，避免每批重排微任务撞上嵌套 `setTimeout` 4 ms 钳位）；同步回调分支退回微任务防递归。
  - 本地状态提示参与排队但不计入远端 ACK；重连调用 `bindSession` 隔离旧会话迟到帧与回调。
- **输入背压与粘贴保护（`TerminalInputFlow` + `terminal-paste.ts` + `clipboard.handler.ts`）**：
  - Electron 44 起剪贴板仅主进程异步可用，由 `clipboard.handler.ts` 校验请求来自主窗口 `mainFrame` 后执行；preload 只暴露 Promise 方法。
  - 捕获终端容器原生 `paste` 事件，在读取剪贴板与 `≥3 行` 多行确认前后均核验标签、会话、焦点与操作代次；单次粘贴按 UTF-8 上限 `1 MiB`（允许额外 `12 B` bracketed paste 标记）。
  - 主进程 `TerminalInputFlow` 对普通按键同步提交，对大粘贴按 `32 KiB` UTF-8 边界分段并在 `stream.write() === false` 时等待 `drain`，不重发当前块、断连不重放。
- **渲染隔离与适配**：
  - `MainContent` 将网速订阅下沉至独立 `NetworkSpeed` 组件，热路径 `addRx/addTx` 写模块累加变量、每秒提交一次，避免终端与 SFTP 面板高频重渲染。
  - `fit()` 移除无条件 100/300 ms 定时补测，仅在 `ResizeObserver`、内置字体加载完成与标签激活时按 rAF 合并执行一次；用户向上翻阅历史时不强制滚底。
  - 保留 `openShell` 幂等（抵御 StrictMode）、`pendingTerminalSizes` 尺寸缓存（Channel 就绪后立刻 `setWindow`）、`allowProposedApi: true`（供 Unicode 11 使用并包 `try/catch` + `TerminalErrorBoundary`）、PTY 端 `OPOST: 1 / ONLCR: 1`（禁止开启 xterm `convertEol`）。

### 4.3 GPU 硬件优先与恢复机制

- **主进程诊断（`gpu-status.ts`）**：在 `app.whenReady()` 前注册监听 `gpu-info-update`，读取 `app.isHardwareAccelerationEnabled()` 与 `app.getGPUFeatureStatus()`。Electron 44 实机仅报告 `webgl` 与 `gpu_compositing`（无 `webgl2` 键），状态枚举经主窗口 `mainFrame` 校验后推送给渲染进程，不透传硬件型号或驱动字符串。
- **活动终端 WebGL2 生命周期（`terminal-renderer.ts` + `use-terminal-gpu.ts`）**：
  - 仅在活跃且页面可见（`active && !document.hidden`）的终端上挂载 `WebglAddon`，失活或隐藏即释放上下文，防止多标签耗尽浏览器 WebGL 上下文上限。
  - 挂载后校验终端实际 WebGL2 画布首帧（`drawingBufferWidth/Height > 0`）与渲染后端：识别出软件模拟后端（如 SwiftShader / llvmpipe / WARP）时立即卸载插件退回 DOM 并标记 `compatibility`；未知后端不误判为硬件也不卸载正常插件，标记 `unknown`。
  - **恢复链路**：收到 `webglcontextlost` 先等待插件内置 3 秒自恢复；若最终触发 `onContextLoss`，自动回退 DOM 保持 SSH 不断，并按 `1 s → 4 s → 15 s` 限次退避重挂，达上限后在状态栏（`GpuStatus.tsx`）提供手动重试按钮。切标签、隐藏或卸载立即终止旧重试链。

### 4.4 统一退出与关窗确认（`exit-confirmation.ts`）

- 仅由取得单实例锁的进程在 `app.whenReady()` 后调用 `registerApp()`，每次创建主窗口调用 `guardWindow(win)`（覆盖 macOS Dock 重新打开窗口）。
- 同步拦截窗口 `close` 与应用 `before-quit`，从主进程实时读取 `sshService.getConnectionCount()` 弹出原生异步确认框（默认按钮与 Esc 均为“取消”）：
  - 有活跃连接时明确提示断开数量及文件传输可能中断；无连接时同样确认退出。
  - macOS 区分“关闭窗口”（保留应用进程）与 `Cmd+Q`/菜单“退出应用”；若已弹出关窗确认框，不会因重复触发扩大授权为整应用退出。
  - 取消、Esc 或异常时零断连并恢复窗口焦点；移动或缩放时防抖保存窗口位置与尺寸，确认退出后再次保存并单次调用 `sshService.disconnectAll()`。系统关机/注销事件（macOS/Linux `powerMonitor.shutdown`、Windows `session-end`）跳过弹框尽力清理。

### 4.5 独立文件窗口与终端停靠面板

- 顶部文件按钮打开独立的非模态窗口，先选会话再登录。它使用独立的 `SSHService`，有自己的握手提示、传输进度和连接生命周期，不创建 Shell。文件选择器归属发起窗口。切换会话、关闭文件窗口时释放其连接。退出主应用时统计并清理两边的连接。
- 主窗口和辅助窗口共用一个 SQLite 数据库。文件窗口仅暴露文件管理所需的登录、会话摘要、公开密钥、窗口与 SFTP 接口。

- `SftpPanel` 与终端容器同为 `.terminal-view` 行方向 flex 子项，展开/收起由终端 `ResizeObserver` 自动重新 `fit`，无需手工补测。
- 宽度由 `TerminalView` 持有并通过 `sftp-panel-geometry.ts` 守住「最小 `400px`、最大占容器 `60%`、至少给终端留 `280px`、非激活标签（`clientWidth === 0`）不参与收敛」四条约束。
- 首次打开经主进程 `realpath('.')` 与 `sftp-home.ts` 落至登录用户主目录（异常回退 `/`），会话内再次打开恢复上次路径，主动关闭清除缓存并单独断开 SFTP 子系统。
- `sftp:list` 使用请求序号拒绝过期响应；`getSftp` 复用 pending Promise 并在 session 失效时关闭迟到 Channel；上传文件名经 `sftp-path.ts` 跨平台取 basename。

### 4.6 四套液态玻璃主题

- 主题选择保存在 `settings.theme`。四套主题共用三套内置等宽字体（详见 [主题系统文档](theme-system.md)）。
- **系统层**：`src/main/index.ts` 的 `configureWindowMaterial` 在 macOS 启用 `setVibrancy('under-window')`、Windows 11（Build `>= 22621`）启用 `setBackgroundMaterial('acrylic')` 并将窗口底色设为 `#00000000`，不全平台强开 `transparent: true`；监听 `nativeTheme` 在开启“减弱透明度”或“高对比度”时即时撤除系统材质并通知渲染进程切回实色。
- **渲染层**：四套主题共用透明窗口、静态景深和分区玻璃衬底（`theme.css`）。首页的折射滤镜只采样卡片背后的图像。`getTerminalTheme(mode)` 返回稳定引用的透明背景色板（`${background}00`）供 `allowTransparency: true` 下的 xterm 使用，避免 DOM 与 WebGL 重复染色；反色、选区、ANSI 16 色与字形保持实色清晰。

---

## 5. 安全设计与已知边界

### 5.1 已落实防护

- `contextIsolation: true`、`nodeIntegration: false`，preload 仅暴露白名单方法。
- `clipboard:readText/writeText` 与 `gpu:getStatus` 校验调用来源为当前主窗口 `mainFrame`。
- 阻止 renderer 自行导航（`will-navigate`）；仅允许 `http:` / `https:` 外链通过 `shell.openExternal` 打开。
- **SSH 主机密钥验证（`known-hosts.ts` + `host-key-verification.ts` + `HostKeyPromptModal`）**：
  - 兼容标准 `~/.ssh/known_hosts`（明文、`[host]:port`、`|1|salt|hmac` 哈希条目、通配符 `*`/`?`/`!`、`@revoked` 与 `@cert-authority`）。
  - 已匹配时直接连接。遇到 `@revoked` 或等待用户确认超过 90 秒时拒绝连接。读取失败时按未知主机询问。首次连接默认聚焦「信任并连接」，同地址密钥变更或新增类型时显示两份指纹并默认聚焦「拒绝」。
  - 确认后只替换同地址、端口及算法的旧记录。新类型单独保存，多主机行和通配符保留其它主机的信任。终端和文件窗口依次写入，写入前重新检查吊销和冲突，最后用临时文件原子替换。如果无法落盘，本次连接仍遵循用户的决定，并告知下次需要重新确认。
  - 用户核对指纹期间，远端关闭连接不会撤销确认。用户确认且保存成功后，主进程最多重新握手一次，并按最新记录重新验证密钥。主动取消、拒绝或超时均不会触发重试。
- 密钥列表只查询公开信息。密码、私钥和私钥口令由系统 `safeStorage` 加密后写入。新建 SQLite 文件时在支持 POSIX 权限的平台请求 `0o600`。

### 5.2 已知安全边界与技术债务

| 项目                | 当前事实                                                                                                                        | 后续方向                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 本地配置加密        | SQLite 中主机、用户名等元数据可读。跨系统账户复制数据库后，凭据可能无法解密                                                     | 备份时保护数据库和原始私钥                       |
| renderer 凭据可见性 | 登录时在渲染进程输入密码和口令，编辑会话会回填已保存的凭据。列表和连接请求只用元数据及 ID                                       | 评估编辑时保留已存凭据且不回填明文               |
| BrowserWindow 沙箱  | 当前为 `sandbox: false`                                                                                                         | 评估 preload 与依赖兼容后启用 `sandbox: true`    |
| IPC 参数校验        | 已有 TypeScript 契约，剪贴板/GPU/帧确认已做边界校验，但尚未全通道统一 schema 校验                                               | 在主进程 IPC 边界引入集中校验                    |
| 输出流控确认点      | 确认点是“xterm 已解析”而非“屏幕物理点亮”                                                                                        | 极端场景绘制可能略滞后于解析，当前不阻塞         |
| SFTP 并发进度       | 每个 session 共享单个进度展示状态                                                                                               | 后续如需并行传输可引入 `transferId` 与任务列表   |
| 开发工具依赖审计    | 生产依赖 `npm audit --omit=dev` 为 **0 漏洞**；全量开发依赖审计报告 38 项（位于 `electron-builder` / `vite` / `vitest` 传递链） | 按可达性分批评估，不盲目运行宽泛 `npm audit fix` |

---

## 6. 验证门禁现状

当前 AI 功能、Windows 与 Linux 桌面测试和 macOS 验证范围见 [分阶段验证](ai-validation.md)。下列数据是 2026-12-26 在 macOS arm64 / Apple M3 上完成的 [终端改造基线](terminal-experience-validation.md)。

- **自动化门禁**：`npm test` **29 个测试文件、412 条用例全部通过**；`npm run typecheck`、`npx eslint --no-cache .`、`npx prettier --check .`、`npm run build` 零错误零警告。
- **安装与运行**：独立副本 `npm ci` + 构建、`electron-vite dev` 隔离启动、本地预览包 Playwright 端到端冒烟（含 32 组主题布局、100 次切标签、模拟 WebGL 上下文丢失恢复、退出确认与断线重连）全部通过。
- **性能对照**：相对 Electron 39 原版，空闲 `echoToIpcMs` P95 从 `10.46 ms` 降至 `0.08 ms`；60 秒 `5 MiB/s` 持续混合输出下输入 P95 从 `17.8 ms` 降至 `9.2 ms`（`-48.3%`），每 MiB 总 CPU 从 `108.84` 降至 `80.66 ms/MiB`（`-25.9%`）；`50 MiB` 突发最大单次写入从 `~47.6 MiB` 收敛至 `128 KiB`，最长阻塞从 `~753 ms` 降至 `~11 ms`。
- **待实机验证项**：Windows 11、Linux 实机、真实外部 SSH 服务器与带 Developer ID 证书的正式签名分发包。
