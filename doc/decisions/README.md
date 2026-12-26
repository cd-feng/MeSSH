# MeSSH 架构决策记录（ADR）

本文件集中记录 MeSSH 中成本高、容易被误改或反直觉的关键架构决策，说明背景、选型理由、被否决方案与长期约束。新增重大变更时按顺序追加，不静默删除历史决策。

---

## ADR-001：保留 xterm.js 6 与原生 `fs` + `crypto`，不更换终端引擎或引入 `electron-store`

> 其中的配置存储决策已由 ADR-007 取代。终端引擎决策继续生效。

- **状态**：已采纳（2026-09-16 确认，2026-12-26 复核）
- **背景**：终端流畅度排查曾讨论是否替换 xterm.js；持久化层曾评估 `electron-store` v10+。
- **决策**：
  1. 保留 `@xterm/xterm@6` 及官方 addon 体系，在集成层解决渲染器、流控与写入队列问题。
  2. 本地持久化使用 Node.js 原生 `fs` + `crypto`（临时文件写盘 + 原子 `rename`），不重新引入 `electron-store`。
- **被否决方案**：
  - 更换终端模拟库：卡顿根因在数据通路与 DOM 渲染器，换库仍会卡且需重写多标签、拖拽、重连所有权、搜索、SFTP 联动与快捷键；本地 `node-pty` 不适用于远端 SSH PTY。
  - 升级 `electron-store` v10+：其为纯 ESM，与主进程 CJS 构建链路不兼容。
- **后果**：后续只需专注集成层优化；`messh-config.enc` 向系统 `safeStorage` 迁移列为独立安全决策，不在常规迭代中静默切换格式。

---

## ADR-002：终端数据通路采用代次帧协议、有界批上限与非 rAF 解析回调续写

- **状态**：已采纳（2026-09-16 确立流控与非 rAF 约束；2026-12-26 升级为代次帧协议与双模式合并）
- **背景**：
  - 旧版固定 `8 ms` 合并定时器拖慢空闲敲字回显（`echoToIpcMs` P95 达 `10.46 ms`）；
  - 旧版渲染队列将延迟回调期间积压的全部数据一次性 `join('')` 写入（50 MiB 突发时单次写入达 `~47.6 MiB`，阻塞主线程 `~700 ms`）；
  - 改造初期若每批解析回调后再排 `queueMicrotask`，会令 xterm `WriteBuffer` 在写空后频繁落入浏览器 `4 ms` 嵌套定时器钳位，使 50 MiB 突发反而恶化至 `~3.1 s`。
- **决策**：
  1. 输出统一采用帧契约 `{ generation, seq, bytes, data }`，主进程按 `(generation, seq)` 账本累计核销 ACK，双水位 `1 MiB` 暂停 / `256 KiB` 恢复，单次 `5 秒` 跨代兜底。
  2. 主进程 `TerminalOutputPump` 在空闲或键入后 `150 ms` 内对 `≤4 KiB` 小块同步直发 IPC，连续日志按 `24 ms` 批量合并（满 `128 KiB` 提前发）；`stdout` / `stderr` 保持各自独立的 `StringDecoder('utf8')`。
  3. 渲染写队列严格按 `≤128 KiB` 分片提交，首批由 `queueMicrotask` 启动，后续在**异步**解析回调内直接续写下一批（同步回调分支仍退回微任务防递归），复用 xterm 内部 `12 ms` 时间片让出；严禁改用 `requestAnimationFrame` 驱动写入或 ACK。
  4. PTY 换行仅由远端 `OPOST: 1` / `ONLCR: 1` 处理，禁止启用 xterm `convertEol`。
- **被否决方案**：
  - `requestAnimationFrame` 写入：窗口遮挡或后台节流时会停发 ACK，导致流控误判并暂停远端输出。
  - 对后台标签单独暂停 SSH stream：会中断后台运行中的长任务（构建、部署、日志）。
  - 预测性本地回显：会掩盖真实网络 RTT 并破坏密码输入与全屏交互程序（vim / tmux）。
- **后果**：实测空闲 `echoToIpcMs` P95 降至 `0.08 ms`，60 秒 `5 MiB/s` 混合输出下输入 P95 降至 `9.2 ms`、每 MiB 总 CPU 下降 `25.9%`，50 MiB 突发最快 `~947 ms` 且单次阻塞峰值仅 `~11 ms`。

---

## ADR-003：Electron 44 升级、主进程受限异步剪贴板与统一原生退出确认

- **状态**：已采纳（2026-12-26）
- **背景**：Electron 39 已停止支持；Electron 44 移除渲染/preload 同步剪贴板访问，并提升 macOS 最低版本至 13.0；此前应用缺少正常关窗/退出前的误触保护。
- **决策**：
  1. 锁定 `electron@44.13.3` 与 `@types/node@24.19.5`，升级 `node-abi@4.45.0` / `nan@2.30.0` 支撑 ABI 149 原生模块；`postinstall` 显式执行 `install-electron && electron-builder install-app-deps`；`electron.vite.config.ts` 显式声明 `node24` 与 `chrome152`。
  2. 剪贴板读写迁至主进程 `clipboard.handler.ts`，严格校验调用来自当前主窗口 `mainFrame`，preload 仅暴露两个 Promise；前端在异步读取与 `≥3 行` 多行确认前后均复核标签、会话、焦点与操作代次。
  3. 由主进程 `exit-confirmation.ts` 同步拦截 `close` / `before-quit`，按主进程实时连接数弹出原生异步确认框（默认/Esc 均为取消，无连接也确认；macOS 区分关窗与退出应用），仅在用户确认后保存尺寸并单次调用 `disconnectAll()`。
- **被否决方案**：
  - 仅在前端标题栏按钮做退出弹窗：无法覆盖 `Cmd+Q`、Dock 退出、系统菜单或 `Alt+F4`，且渲染进程繁忙时可能失效。
  - 在 `electron-builder.yml` 中关闭 macOS `hardenedRuntime`：仅允许在无证书本机临时 ad-hoc 验证时经命令行覆盖，绝不放宽正式分发安全配置。
- **后果**：Electron 支持窗口延至 2027-03-02（暂定）；剪贴板与退出链路具备完整异步竞态防护与单测覆盖。

---

## ADR-004：仅活动且可见的终端挂载 WebGL2，结合真实画布首帧判定硬件路径

- **状态**：已采纳（2026-09-16 引入单活跃上下文；2026-12-26 增强硬件验证与退避恢复）
- **背景**：浏览器同时存在的 WebGL 上下文有上限（约 16 个），而 MeSSH 为保留滚屏历史常驻挂载全部标签；同时 Electron 44 实机 `getGPUFeatureStatus()` 不返回 `webgl2` 键，仅凭插件构造成功无法排除软件模拟渲染器。
- **决策**：
  1. 仅当 `active && !document.hidden` 时挂载 `WebglAddon`，失活或隐藏立即释放。
  2. 主进程监听 `gpu-info-update` 并只向主窗口 `mainFrame` 推送脱敏状态枚举（不传设备名）；渲染进程在终端实际 WebGL2 画布首帧绘制后，本地校验渲染后端，剔除软件模拟（SwiftShader/llvmpipe/WARP 等）并明确区分 `hardware` / `compatibility` / `unknown`。
  3. 上下文丢失先等待插件内置 3 秒恢复，最终失败时切换 DOM 保住 SSH 会话，按 `1 s / 4 s / 15 s` 限次退避重挂并在状态栏提供手动重试。
- **被否决方案**：
  - 所有标签常驻 WebGL 上下文：多标签会挤掉当前可见标签的上下文。
  - 强开绕过黑名单标志或默认关闭 GPU：违反安全与性能目标。
- **后果**：实机验证连续 100 次切标签与强制 `WEBGL_lose_context` 后均能自动恢复硬件渲染且不断 SSH。

---

## ADR-005：八套液态玻璃采用系统原生材质 + 单层共享衬底 + 透明 xterm 底色

- **状态**：已采纳（2026-12-26）
- **背景**：需将全部八套主题升级为透明液态玻璃，同时保证文字 AAA 对比度、低 GPU 合成开销、窗口缩放阴影正常及系统辅助功能兼容。
- **决策**：
  1. macOS 使用 `setVibrancy('under-window')`，Windows 11（Build `>= 22621`）使用 `setBackgroundMaterial('acrylic')`，其余平台退回应用内静态渐变景深，**不全平台强开 `transparent: true`**。
  2. 窗口只铺一层景深与一层主衬底，悬浮工具栏收敛为静态玻璃胶囊，不在滚动文字上方叠加整屏实时模糊或持续动画。
  3. xterm 开启 `allowTransparency: true`，由 `getTerminalTheme(mode)` 提供稳定引用的 `#RRGGBB00` 透明默认底色，避免 DOM 与 WebGL 重复染色；监听系统减弱透明度与高对比度自动切回实色。
- **被否决方案**：
  - 整窗 `transparent: true` 或整窗 `opacity`：会破坏跨平台缩放边缘、最大化与阴影，或连带淡化字形降低可读性。
  - 逐按钮实时 `backdrop-filter` 与动态光效动画：增加合成开销并带来闪烁干扰。
- **后果**：在 60 秒 `5 MiB/s` 混合输出基准下，玻璃版（F）相对实色版（E）输入延迟与每 MiB CPU 均无劣化；纯黑/纯白合成试算正文最低 `8.42:1`、光标最低 `5.51:1`。

---

## ADR-006：SFTP 采用右侧停靠分栏、SSH 主机密钥验证严格失败关闭、macOS 显式中文菜单与专属 UUID

- **状态**：已采纳（2026-09-18 确立，持续生效）
- **决策要点**：
  1. **SFTP 右侧停靠分栏**：与终端容器同级 flex，展开让出宽度、由终端 `ResizeObserver` 自动 `fit`（不手工补测），`sftp-panel-geometry.ts` 保证不溢出且终端至少留 `280px`；首次打开按 `realpath('.')` 进入登录主目录。曾被否决的“浮层覆盖终端”方案不得回退。
  2. **SSH 主机密钥验证不可降级**：与 `~/.ssh/known_hosts` 互通，支持明文、哈希、通配符与 `@revoked`；未知/变更必须确认，变更默认聚焦“拒绝”；读取失败按未知处理，90 秒超时按拒绝处理，绝不静默放行。
  3. **macOS 显式中文菜单与本地网络隐私**：`menu-template.ts` 显式提供中文标签并由单测禁止 `close`/`reload`/`forceReload`/`zoomIn`/`zoomOut`/`resetZoom`（防止抢占 `Cmd+W`/`Cmd+R` 或破坏字符网格）；`afterPack` 写入专属 Mach-O `LC_UUID` 并保留 `NSLocalNetworkUsageDescription` 与 UDP discard 权限预检。

---

## ADR-007 使用 SQLite 存储配置，由系统保护凭据

2026-12-26 采纳，取代 ADR-001 中的文件持久化方案。

旧版在每次修改时重写整份文件，主题另存于浏览器。新版由 Electron 主进程统一使用 `node:sqlite` 和 `safeStorage`，支持按记录更新、批量排序回滚和关联约束。无需新增 SQLite 原生依赖。

新库从默认分组开始，旧版数据不导入，原文件保留。跨系统账户恢复时可能需要重新设置凭据。表结构、凭据边界和验证方法见 [SQLite 存储方案](../sqlite-storage.md)。
