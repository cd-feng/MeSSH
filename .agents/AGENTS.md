# MeSSH - AI 协作入口与项目约束

> 最后核对：2026-12-26 · MeSSH `5.0.0` 起 · Electron `44.13.3`（Chromium `152` / Node `24`，ABI `149`）
>
> 本文件只保留日常开发必看的项目事实、强约束与高频避坑；完整架构、视觉规范、打包步骤与历史决策下沉至 `doc/`，按需读取即可。

## 1. 基本事实与文档索引

- **Git 仓库**：[cd-feng/MeSSH](https://github.com/cd-feng/MeSSH)，默认分支为 `main`。
- **技术栈**：Electron `44.13.3`、React `19`、TypeScript `5.9`、`electron-vite` `5`（显式目标 `node24` / `chrome152`）、Vite `7`、Ant Design `5`（保留 `@ant-design/v5-patch-for-react-19` 与 `destroyOnHidden`）、Zustand `5`、`@xterm/xterm` `6`、`ssh2` `1.17`（保持 external）、Vitest `4`、`electron-builder` `26`。本地持久化用 `node:sqlite` 与 `safeStorage`，禁用 `electron-store`。
- **常用命令**：`npm run dev` / `npm test` / `npm run typecheck` / `npx eslint --no-cache .` / `npx prettier --check .` / `npm run build` / `npm run dist`。获授权推送 `main` 时用 `npm run push`，自动递增补丁版本。手动指定版本用 `npm version <v> --no-git-tag-version`。
- **核心文档（按需读取）**：
  - 总索引：[doc/README.md](../doc/README.md)
  - [SQLite 配置存储方案](../doc/sqlite-storage.md)
  - 架构与安全模型：[doc/design.md](../doc/design.md)
  - 四套主题与字体：[doc/theme-system.md](../doc/theme-system.md)
  - 构建、基准、打包与排障：[doc/development-and-release.md](../doc/development-and-release.md)
  - 架构决策记录（ADR）：[doc/decisions/README.md](../doc/decisions/README.md)
  - 最新验收数据：[doc/terminal-experience-validation.md](../doc/terminal-experience-validation.md)

## 2. 源码边界速查

```text
src/shared/                               terminal.ts（帧契约与 1 MiB 粘贴上限）、gpu.ts（脱敏 GPU 状态）
src/main/index.ts                         主进程入口、窗口原生材质（vibrancy/acrylic）与外链拦截
src/main/exit-confirmation.ts             原生退出/关窗确认协调器（默认取消、确认后单次清理）
src/main/gpu-status.ts                    主进程 GPU 特性诊断与主框架校验
src/main/menu-template.ts                 macOS 显式中文应用菜单（禁用冲突快捷键 role）
src/main/ipc/                             ssh / sftp / store / clipboard（主窗口主框架受限异步）
src/main/services/                        ssh.service、terminal-output-pump、terminal-output-flow、
                                          terminal-input-flow、known-hosts、host-key-verification、
                                          local-network-privacy、store-database、store.service
src/preload/index.ts & index.d.ts         window.api 白名单桥接（每订阅返回精准 disposer）
src/renderer/src/components/Terminal/     TerminalView、GpuStatus、use-terminal-gpu、terminal-renderer、
                                          terminal-write-queue、terminal-paste、terminal-options、
                                          terminal-typography、terminal-shortcuts、terminal-tab-actions
src/renderer/src/components/Sftp/         右侧停靠 SFTP 分栏与 sftp-panel-geometry
src/renderer/src/styles/                  theme.css（纯样式唯一源）、theme-palettes.ts（JS 唯一源）
tools/terminal-bench/                     隔离回环 SSH 基准（打包已排除）
```

## 3. 不可违背的工程约束

### 会话、终端与数据通路

1. **标签与会话解耦**：`tabId` 稳定，重连仅替换 `sessionId`；`MainContent` 传给 `TerminalView` 的回调不得依赖整个 `tabs`/`connections` 数组（执行时用 `store.getState()`），避免重建 xterm 丢滚屏。
2. **主进程守住生命周期**：`openShell` 保持幂等（防 StrictMode 重复开 Shell）；pending TCP/SSH/Shell/SFTP 均须校验 attempt/session/requestId 所有权；Shell 就绪前缓存最新尺寸并在建立后立即 `setWindow`。
3. **流式解码与 PTY 换行**：`stdout`/`stderr` 各自使用独立 `StringDecoder('utf8')` 并在关闭时排空尾包；换行仅由远端 PTY（`OPOST: 1, ONLCR: 1`）处理，**禁止开启 xterm `convertEol`**。
4. **有界非 rAF 写入与续写**：输出采用代次帧协议 `{ generation, seq, bytes, data }`，单批严格 `≤128 KiB`，`1 MiB` 暂停 / `256 KiB` 恢复，单次 5 秒跨代兜底；渲染写队列严禁改用 `requestAnimationFrame`，且在**异步**解析回调内直接续写下一批以复用 xterm `12 ms` 时间片（同步回调退回微任务防递归）。
5. **仅活动且可见终端持有 WebGL2**：失活或隐藏立即释放上下文；`WebglAddon` 构造须包 `try/catch`；Electron 44 `getGPUFeatureStatus()` 无 `webgl2` 键，必须结合终端实际 WebGL2 画布首帧及非软件后端判定；IPC 不传显卡型号或驱动明细。
6. **Proposed API 保护**：`terminal-options.ts` 仅为 Unicode 11 开启 `allowProposedApi: true`，挂载须包 `try/catch` 并由 `TerminalErrorBoundary` 兜底，防止初始化 Effect 抛错导致整树黑屏。
7. **订阅精准清理**：preload 所有监听必须返回单 listener `disposer`，禁止业务代码调用 `removeAllListeners`；网速统计保持模块级累加 + 每秒提交，订阅隔离在 `NetworkSpeed`。

### 界面、主题与 SFTP

8. **双源语义令牌**：所有样式颜色消费 `theme.css` 的 `var(--*)`（唯一硬编码例外为 Windows 关闭红 `#e81123`），JS 侧消费 `theme-palettes.ts` 与 `getTerminalTheme(mode)`（稳定引用、`#RRGGBB00` 透明底）；`--text-tertiary` 仅作装饰；深色主题保持 `app < tab-bar < content < sidebar < input` 明度阶梯；按钮深字只设 `components.Button.primaryColor`，禁止覆盖全局 `colorTextLightSolid`。
9. **终端留白归属**：留白必须写在 `.terminal-container .xterm`（`padding: 6px 8px 2px`），不得放在 `.terminal-container`，否则最大化或高分屏会裁切底行。左右底栏统一使用 `--statusbar-height: 26px`。
10. **SFTP 右侧停靠分栏**：与终端同级 flex，展开让出宽度并由终端 `ResizeObserver` 自动 `fit`（禁止手工补测或改回浮层）；宽度收敛由 `sftp-panel-geometry.ts` 管理，非激活标签不参与收敛；上传文件名必须跨平台取 basename。

### 安全、Electron 44 与打包

11. **主机密钥校验不可降级**：`verifyHostKey` 必须注入 `knownHostsPath` 供测试用临时文件，**测试绝不接触真实 `~/.ssh/known_hosts`**；未知/变更必须确认，变更默认聚焦拒绝，读取失败按未知处理，`@revoked` 与 90 秒超时默认拒绝，原子写回。
12. **外链与剪贴板边界**：阻止 renderer 导航，仅 `http:`/`https:` 允许 `shell.openExternal`；剪贴板仅主进程异步读写并校验主窗口 `mainFrame`。配置保存在主进程的 `messh.sqlite3`。批量排序使用事务，凭据经 `safeStorage` 加密，旧版 `messh-config.enc` 保持原样。
13. **Electron 44 构建与签名坑**：
    - `ssh2` 保持 external；`postinstall` 必须串联 `install-electron && electron-builder install-app-deps`（`node-abi@4.45.0` / `nan@2.30.0` 支撑 ABI 149）；镜像只经环境变量传入。
    - macOS 显式中文菜单禁止包含 `close`/`reload`/`forceReload`/`zoomIn`/`zoomOut`/`resetZoom`（由 `menu-template.test.ts` 守门）。
    - macOS 打包必须保留 `build/entitlements.mac.plist`（含 `network.client`）、`mac.extendInfo` 对象映射（`NSLocalNetworkUsageDescription`）与 `afterPack`（写入 MeSSH 专属 `LC_UUID`）。
    - 正式包保持默认 `hardenedRuntime` 与 TSA 时间戳；无证书本地 ad-hoc 验证时才经命令行临时传 `-c.mac.hardenedRuntime=false -c.mac.timestamp=none`（否则 `dyld` 报 Team ID 不一致 `SIGABRT`），且**禁止**将 `-c.directories.output` 指向根 `dist/` 的子目录而留存旧安装包（会导致旧 `.dmg`/`.zip` 被打进新 `app.asar`）。
    - 切勿以 DSH 沙箱 shell 或 dev 模式 `Electron.app` 的 `EHOSTUNREACH` 判定局域网不通（macOS 按宿主 App Bundle ID/UUID 归因本地网络权限）。

## 4. 安全边界与质量门禁

- **现存债务**：数据库中的主机和用户名等元数据明文可读。连接查询和编辑时密码与口令进入 renderer。`sandbox: false`；IPC 尚未全通道统一 schema 校验；SFTP 单 session 共享进度；`npm audit --omit=dev` 为 **0 漏洞**（全量开发依赖审计 38 项，均属构建/测试链，勿用宽泛 `npm audit fix`）。
- **最近全量验收（2026-12-26，macOS arm64）**：`npm test` **29 文件 / 412 条通过**（含 147 条对比度与 9 条预览测试）；`typecheck`、`eslint --no-cache`、`prettier --check`、`npm run build`、隔离 `npm ci`、`electron-vite dev` 与预览包 Playwright 端到端冒烟（32 组布局、100 次切标签、模拟 WebGL 上下文丢失恢复）全部通过。Windows / Linux、真实外部 SSH 主机与 Developer ID 正式签名分发包待验证。
