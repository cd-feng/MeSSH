# 开发、构建、基准与发布手册

> 生效基准为 MeSSH `5.1.0`、Electron `44.13.3` 和 Node.js `>= 22.19.0`。

---

## 1. 环境准备与依赖安装

### 1.1 运行与开发要求

- **开发机 Node.js**：`>= 22.19.0`（Pi SDK 要求，本机验证版本 Node `24.20.0` / npm `11.19.0`）。
- **目标桌面系统**：
  - macOS `13.0+`（Electron 44 最低要求，已写入 `electron-builder.yml` 的 `mac.minimumSystemVersion`）；
  - Windows x64 / arm64（不再支持 Win32 ia32）；
  - Linux x64 / arm64（不再支持 Linux armv7l）。
- **生命周期提醒**：Electron 39 已停止支持；当前锁定的 [Electron 44.13.3](https://releases.electronjs.org/release/v44.13.3) 按 [官方时间表](https://releases.electronjs.org/schedule) 暂定支持至 **2027-03-02**。

### 1.2 安装与原生模块（Electron 44 要点）

```bash
npm install
# 或干净环境复现
npm ci
```

Electron 42+ 不再依赖旧版依赖包 `postinstall` 自动下载二进制。项目根 `package.json` 的 `postinstall` 已配置为：

```text
install-electron && electron-builder install-app-deps
```

- 锁文件已定向锁定 `electron@44.13.3`、`@types/node@24.19.5`，并升级 `node-abi@4.45.0`、`nan@2.30.0` 以匹配 Electron 44（ABI `149`）并顺利编译 `ssh2` 的可选原生依赖 `cpu-features`。
- 如因网络需要镜像下载 Electron，只通过环境变量传入（例如 `ELECTRON_MIRROR=...`），**不要**把镜像地址写入项目配置。
- 若需核验锁定的 Electron 二进制与原生模块加载（不触发运行时自动下载）：

```bash
ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron \
  -e 'const ssh=require("ssh2"); console.log(process.versions.electron, process.versions.modules, typeof ssh.Client); console.log(Object.keys(require.cache).filter(p=>p.endsWith(".node"))); require("cpu-features")()'
```

---

## 2. 开发、测试与质量门禁

```bash
# 本地开发（主进程 + preload + Vite 渲染进程热更新）
npm run dev

# 重新构建生产产物并启动 Electron 预览
npm start

# 全套质量门禁（改代码或文档后按需执行）
npm test
npm run typecheck
npx eslint --no-cache .
npx prettier --check .
npm run build

# 包括上述检查、全仓 ESLint 零警告和隔离桌面测试
npm run verify
```

### 助手验收

可用 `npm test -- src/main/ai/pi-capabilities.test.ts` 对照 Pi 内置目录并逐项验证请求参数。使用本地网关，不调用厂商服务。

`npm run test:ui` 运行 12 套生产桌面测试，需要可用的图形环境。每套创建临时 HOME 和用户数据目录。`test:protocols` 使用真实 Pi SDK 和本地协议网关。`test:upgrade` 用合成登录信息演练 v2 快照、v3 迁移、停用与恢复。Linux 验证已加密凭据需要可用且独立的 Secret Service。指定 `--executable` 可改测解包程序，例如 `npm run test:protocols -- --executable "E:/preview/win-unpacked/MeSSH.exe"`。

真实推理、WSL、Docker 和性能测试单独运行。下例适用于 Windows PowerShell 和已经启动的本机无密钥测试模型。请按服务实际配置修改端口和模型 ID。

```powershell
$env:MESSH_TEST_MODEL_PORT = '8080'
$env:MESSH_TEST_MODEL_ID = 'local-model'
$env:MESSH_TEST_MODEL_PROTOCOL = 'openai-completions'
npm run test:local

$env:MESSH_TEST_WSL = 'Ubuntu'
npm run test:terminal

$env:MESSH_TEST_DOCKER_SANDBOX = '1'
npm run test:docker:isolated
npm run test:docker:isolated -- --live

npm run test:performance -- --smoke
```

- `test:local` 只访问指定的 `127.0.0.1` 测试端口，不读取云端密钥。要求模型能从中文任务中自主选择工具。支持 Chat Completions、Responses 和 Anthropic Messages 三种本机测试入口。使用应用版本和临时会话的实际内容断言结果。
- Docker 真实演练使用 Windows 和 WSL Ubuntu x64，需要允许在 WSL 内创建私有命名空间、临时 cgroup 和测试引擎。脚本下载固定摘要的 Docker 29.10.2 官方静态包，或读取 `MESSH_TEST_DOCKER_ARCHIVE` 指向的相同归档并校验。SSH 测试端只接受本次临时引擎的查询和指定容器操作。默认采用脚本化模型，`--live` 改用上述本地推理服务。
- 单终端与完整应用的三组对照方法见 [性能基准](../tools/terminal-bench/README.md)。macOS 两种架构的交叉检查与原生验收分别见 [macOS 说明](../tools/ai-smoke/macos.md)。历次数据见 [分阶段验证](ai-validation.md)。
- 打包时检查 `app.asar` 顶层仅有 `node_modules`、`out`、`package.json` 和 `resources`。对照当前构建中的协议模块、许可证、字体与应用版本。测试源码、报告、旧安装包和临时数据库均不应进入分发物。
- 如有 5.0.2 的原始解包程序，运行 `npm run test:upgrade -- --previous "D:/old/win-unpacked/MeSSH.exe" --executable "D:/preview/win-unpacked/MeSSH.exe"`。两个程序只使用同一份临时测试数据。脚本核对旧版包身份，恢复升级前快照后才启动旧版，随后验证再次升级。

### 门禁约定

- **行为修改**：至少运行相关定向 Vitest、`npm run typecheck` 与 `npm run lint`。
- **涉及 IPC、主进程生命周期、preload 或构建配置**：必须运行 `npm run build` 并做生产产物冒烟。
- **构建目标说明**：`electron-vite` 5 内置的版本映射止于 Electron 39，因此 `electron.vite.config.ts` 已显式固定 `main`/`preload` 目标为 `node24`、`renderer` 目标为 `chrome152`，且保持 `ssh2` 为 `external`。
- **安全边界**：单元测试与自动化脚本**绝不能**读取或改写用户真实的 `~/.ssh/known_hosts`、连接配置或系统剪贴板；必须注入临时目录与临时 `HOME`/`--user-data-dir`。

---

## 3. 隔离回环性能基准

项目内置单终端回环基准工具 [tools/terminal-bench/run.mjs](../tools/terminal-bench/run.mjs)（已通过 `electron-builder.yml` 从安装包排除）。它启动本地 `127.0.0.1` 随机端口的 `ssh2.Server` 夹具、生成一次性随机口令与临时 `known_hosts`、强制校验临时 `HOME`/`userData`/`sessionData` 隔离且不执行任何 Shell 命令。

常用对照命令（详细参数见 [tools/terminal-bench/README.md](../tools/terminal-bench/README.md)）：

```bash
# 空闲输入延迟（F：当前完整版）
node tools/terminal-bench/run.mjs --protocol frames --scenario idle --samples 200 --interval 75 --warmup 3

# 实色单变量对照（E：当前调度 + 旧版实色主题，需传入原版目录 $ORIG）
node tools/terminal-bench/run.mjs --protocol frames --opaque --palette-root "$ORIG" --scenario idle --samples 200 --interval 75 --warmup 3

# 持续 60 秒 5 MiB/s 混合输出 + 交错输入
node tools/terminal-bench/run.mjs --protocol frames --scenario mixed --rate 5 --seconds 60 --samples 200 --interval 295 --warmup 3

# 50 MiB 突发吞吐与尾包完整性
node tools/terminal-bench/run.mjs --protocol frames --scenario burst --mib 50 --warmup 2

# DOM 渲染器诊断对照（仅用于与 WebGL2 对比）
node tools/terminal-bench/run.mjs --protocol frames --renderer dom --scenario mixed --rate 5 --seconds 15 --samples 100 --interval 140 --warmup 2
```

运行纪律：一次只跑一个可见窗口，避免遮挡触发系统后台帧节流（脚本检测到 `document.hidden` 会直接中止并给出诊断，不把遮挡样本记作正常数据）。

---

## 4. 打包与发布

### 4.1 正式打包命令

```bash
# 打包前确认 dist/ 中无残留旧安装包或临时目录（见 4.2 避坑说明）
npm run build

# 按当前平台打包（macOS 生成 .dmg 与 .zip）
npm run dist

# 分平台单独打包
npm run build:mac
npm run build:win
npm run build:linux
```

### 4.2 打包关键注意事项（必读）

1. **排除历史打包产物**。保留 `electron-builder.yml` 中的 `!dist/**`。使用暂存目录时，打包器仅自动排除当前输出目录，需显式排除项目内的历史安装包。发布前检查 `app.asar`，确认不含 `dist/` 及临时安装包。
2. **macOS 签名、UUID 与网络权限**：
   - `build/macos-main-executable-uuid.cjs` 作为 `afterPack` 钩子，会在签名前将主可执行文件的 Mach-O `LC_UUID` 替换为 MeSSH 专属值（`68484487-AC91-48B8-909D-B7C1F2DFBFD4`），以支持 macOS 15 本地网络隐私授权。
   - `build/entitlements.mac.plist` 必须保留 `com.apple.security.network.client`，`electron-builder.yml` 的 `mac.extendInfo` 必须保持对象映射以写入 `NSLocalNetworkUsageDescription`。
   - **正式分发包**必须使用 Developer ID 证书并保持默认 `hardenedRuntime` 与 TSA 时间戳（逐资源签名耗时可能达数分钟，属正常现象）。
   - **无证书本机临时 QA 验证**：若在本机使用 ad-hoc 签名（`-c.mac.identity=-`）验证启动，**必须**通过命令行临时附加 `-c.mac.hardenedRuntime=false -c.mac.timestamp=none`（严禁写入 `electron-builder.yml`）。否则 macOS `dyld` 会因主程序（ad-hoc）与 `Electron Framework` 的 Team ID 不一致直接 `SIGABRT`。
3. **受限环境缓存复用**：
   - 若构建环境限制写入 `~/Library/Caches/electron`，可附加 `-c.electronDist="$PWD/node_modules/electron/dist"` 复用本地已安装的 Electron（须先核对版本与架构一致）。
4. **版本号管理**：
   - 提交业务改动后，在 `main` 执行 `npm run push`。脚本先获取 `origin/main`，核对远端与本地两份版本清单。多个待推送提交合计只升一个补丁号，例如 `5.0.0 → 5.0.1`。版本提交只包含 `package.json` 和 `package-lock.json`，不创建标签。没有新提交时不升号。
   - 指定主版本或次版本时，先运行 `npm version <x.y.z> --no-git-tag-version`，将两份清单一起提交。只要当前版本已高于远端，脚本就直接推送，包括重试上次失败的推送。
   - 直接通过 Git 或图形工具推送到 `main` 时，GitHub Actions 在推送后检查版本差异。未递增时由机器人补交版本，需要启用 Actions 并允许其写入该分支。随后使用 `git pull --ff-only` 同步机器人提交，再从本地构建。其他分支与标签不触发版本更新。
   - 版本号与用户数据目录无关。保留 `productName: MeSSH`、`appId: com.funenc.messh` 和 `app.getPath('userData')` 的约定，使用同一操作系统账户覆盖安装。Windows 安装包明确设置 `deleteAppDataOnUninstall: false`。勿在升级中传递 `--delete-app-data`。数据库结构变更需提供兼容迁移，参见 [SQLite 存储方案](sqlite-storage.md)。

### 4.3 发布前验收清单（macOS 示例）

```bash
# 1. 验证整体签名与 Designated Requirement
codesign --verify --deep --strict --verbose=1 <MeSSH.app>

# 2. 核对产物 Info.plist 版本、最低系统版本与本地网络说明
plutil -extract CFBundleShortVersionString raw <MeSSH.app>/Contents/Info.plist
plutil -extract LSMinimumSystemVersion raw <MeSSH.app>/Contents/Info.plist
plutil -extract NSLocalNetworkUsageDescription raw <MeSSH.app>/Contents/Info.plist

# 3. 核对专属 LC_UUID（不可仍是 Electron 公共 UUID）
dwarfdump --uuid <MeSSH.app>/Contents/MacOS/MeSSH

# 4. 核对 app.asar 无源码、文档、基准工具或旧产物泄漏
node -e 'const asar=require("@electron/asar"); const l=asar.listPackage(process.argv[1]); console.log({entries:l.length, top:[...new Set(l.map(s=>s.split("/")[1]))], leak:l.filter(s=>/^\/(?:src|doc|tools|\.agents|\.playwright-cli|dist)\//.test(s)).length})' <MeSSH.app>/Contents/Resources/app.asar
```

---

### 4.4 Windows 打包与验收

Windows 的 `npm run dist`、`npm run build:win` 和 `npm run build:unpack` 通过 `tools/package.mjs` 调用 electron-builder。默认输出目录与用户临时目录同卷时，先在临时目录构建，再用同卷改名将产物放入 `dist/`。这样安装器和主程序不会继承项目目录的低完整性标记。跨卷或显式指定其他输出目录时直接使用打包器的输出路径，请选普通用户可写且无低完整性标记的位置。macOS 与 Linux 使用原有打包流程。

1. 从 `dist/` 直接打开安装器，确认显示欢迎页、安装范围、目标文件夹，以及安装和完成页面。默认选项为仅当前用户安装，所有用户安装需要管理员权限。
2. 首装和升级均检查目标目录中的主程序、`resources/app.asar`、卸载程序及系统卸载登记。用隔离的用户数据目录确认应用可启动，升级后仍能读取原有数据。验收静默安装时也应检查这些结果。
3. 验收独立测试包时设置独立的包名、应用 ID 和卸载标识，关闭创建桌面及开始菜单快捷方式。覆盖升级与卸载均使用测试目录。不要用生产包的 `/D=` 参数代替隔离注册信息。

## 5. 常见排障速查

Windows 上执行 `npm run dist` 时，如果下载 Electron 写入 `.zip.part*` 被拒绝，或解压 `winCodeSign` 时提示无法创建 macOS 符号链接，请先用 `npm ls electron-builder` 核对打包器。项目已锁定 `26.18.0`，用 `npm ci` 恢复锁文件对应的依赖即可。新版直接编辑 Windows 可执行文件的图标和版本资源。无需开启开发者模式或关闭签名、资源编辑。

旧版安装器可能在复制文件失败后显示“MeSSH 无法关闭”，重试后再提示无法写入卸载程序。检查是否有正在运行的 MeSSH、目标目录是否可写，以及安装程序是否从受限目录运行。新版向导在替换旧文件前检查目标目录，无法写入时会提示路径并返回错误码 5。不要选择忽略文件写入错误。

Windows 上若在 `[vite:esbuild-transpile]` 阶段遇到 `remove ...\Temp\esbuild-...: Access is denied`，请检查项目的 `node_modules/.vite/esbuild` 目录是否可写。渲染进程构建期间，Vite 使用该目录暂存大块代码，避免 esbuild 无法删除 Node 在系统临时目录创建的文件。构建结束后恢复原有的 `TEMP`，无需更改系统权限。

| 现象                                                                     | 根因与处理                                                                                                                                               |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev` 报 `spawn .../Electron ENOENT`                             | `node_modules/electron/dist` 缺少可执行文件（常见于安装脚本被跳过）；运行 `./node_modules/.bin/install-electron` 并核对 `postinstall`                    |
| 本地 ad-hoc 打包启动立刻 `SIGABRT`（`different Team IDs`）               | ad-hoc 签名叠开了 Hardened Runtime；本地验证加 `-c.mac.hardenedRuntime=false`，正式包使用 Developer ID 签名                                              |
| 打包重命名 `Electron` 报 `ENOENT` 或 `Bad magic number`                  | `~/Library/Caches/electron` 缓存 ZIP 损坏或被残留 `app-builder` 占用；核对 SHA-256 并替换损坏缓存                                                        |
| 代理/自动化终端里连局域网全报 `EHOSTUNREACH`                             | macOS 本地网络权限按宿主 App Bundle ID 归因（如 DSH 或 dev 模式的通用 Electron UUID）；应在 `Terminal.app` 或已写入专属 UUID 的打包版 `MeSSH.app` 中复核 |
| 启动 stderr 出现 `representedObject ...` 或 `IMKCFRunLoopWakeUpReliable` | macOS 原生菜单模型与中文输入法框架的已知无害日志，不代表应用故障                                                                                         |
| macOS 状态栏显示“兼容渲染”或“未确认”                                     | 点击状态栏重试按钮或查看悬停提示；确认未禁用硬件加速且当前窗口可见，排除软件 WebGL 模拟驱动                                                              |
