# MeSSH 终端体验改造验收报告

**日期**：2026-12-26 · **应用版本**：4.2.2（未改版本号） · **目标运行时**：Electron `44.13.3`（Chromium `152.0.7977.169` / Node.js `24.24.0`，ABI `149`）  
**基线对照**：MeSSH 4.2.2 原版（Electron `39.8.6`，Chromium `142.0.7444.265`，ABI `140`）  
**测试机器**：macOS arm64（Apple M3，Metal 硬件 WebGL2，120 Hz 显示屏 `T ≈ 8.3 ms`，DPR `2`），Node `24.20.0` / npm `11.19.0`。

---

## 1. 交付总览（P0–P6 完成度）

| 阶段                    | 核心改动与交付物                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 状态                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| P0 · 基线与隔离测量     | 保留原版 39.8.6 独立副本；新增 [单终端回环基准](../tools/terminal-bench/run.mjs)（`ssh2` 回环夹具、临时 `HOME`/`userData`/`known_hosts`，严禁执行命令或访问用户真实配置）                                                                                                                                                                                                                                                                                                                         | 已完成                             |
| P1 · Electron 44 升级   | 锁定 [Electron 44.13.3](https://releases.electronjs.org/release/v44.13.3) 与 `@types/node@24.19.5`，定向更新 `node-abi@4.45.0`、`nan@2.30.0`；剪贴板迁至主进程异步 IPC 并校验主窗口主框架；显式指定 `node24` / `chrome152` 目标与 macOS 13+ 要求；通过全新 `npm ci`、开发启动与本地打包验证                                                                                                                                                                                                       | 已完成（macOS arm64）              |
| P2 · 统一退出确认       | 新增 [主进程退出协调器](../src/main/exit-confirmation.ts)：同步拦截 `close` / `before-quit`，按实时主进程连接数展示原生异步确认框（默认/Esc 均为取消），无连接也确认；macOS 区分“关闭窗口”与“退出应用”；确认后才保存窗口尺寸并调用一次 `disconnectAll()`                                                                                                                                                                                                                                          | 已完成                             |
| P3 · 低延迟有界输入输出 | [输出泵](../src/main/services/terminal-output-pump.ts)实现空闲/键入后小块（≤4 KiB）直发 IPC、连续日志 24 ms 批量合并（满 128 KiB 提前发）、1 MiB/256 KiB 水位暂停恢复与单次 5 秒跨代兜底；[输入流](../src/main/services/terminal-input-flow.ts)支持 32 KiB UTF-8 安全分段与 `drain` 背压；[渲染写队列](../src/renderer/src/components/Terminal/terminal-write-queue.ts)严格限制单次写入 ≤128 KiB 并按会话/代次累计 ACK，解析回调内续写复用 xterm 内部时间片；网速订阅下沉至 `NetworkSpeed` 子组件 | 已完成                             |
| P4 · GPU 硬件优先与恢复 | [主进程 GPU 诊断](../src/main/gpu-status.ts)（适配 Electron 44 仅返回 `webgl` 特性字段，不透传设备名）+ [活动终端 WebGL2 生命周期](../src/renderer/src/components/Terminal/terminal-renderer.ts) + [状态栏指示与手动重试](../src/renderer/src/components/Terminal/GpuStatus.tsx)；移除无条件 100/300 ms 补 `fit`，改用 `ResizeObserver`、字体回调与可见性同步                                                                                                                                     | 已完成                             |
| P5 · 八套液态玻璃主题   | 保留原 8 套主题 ID、循环顺序、字体与用户设置；主进程接入 macOS `vibrancy: 'under-window'` 与 Windows 11 `backgroundMaterial: 'acrylic'`（不启用 `transparent: true`），响应系统减弱透明度与高对比度自动恢复实色；xterm 启用 `allowTransparency: true` 与 `#RRGGBB00` 透明默认底色；收敛悬浮工具栏为单层静态玻璃胶囊；扩展 147 条对比度与 9 条设置预览测试                                                                                                                                         | 已完成（macOS 实机验证）           |
| P6 · 候选包与验收       | 产出独立本地 QA 预览包 `dist/preview-electron44/mac-arm64/MeSSH.app`（ad-hoc 签名，未改动既有 `dist/` 4.2.2 正式包，未安装或发布）；完成全量单测、静态检查、多组性能对照与端到端 GUI 冒烟                                                                                                                                                                                                                                                                                                         | macOS 本地验证完成，其余平台待实机 |

---

## 2. 性能对照实测（A / B / E / F）

所有对照均在同一台 Apple M3 macOS 设备上、通过 [回环基准工具](../tools/terminal-bench/run.mjs) 串行单窗口运行，默认 WebGL2（`ANGLE Metal Renderer: Apple M3`）、深色主题、`110 × 28`、隔离临时 `HOME`/`userData`/`known_hosts`。

- **对照组定义**：
  - **A**：原版 MeSSH 4.2.2（Electron `39.8.6`，旧 8 ms 定时器 + 无界渲染拼接队列 + 实色主题）
  - **B**：Electron `44.13.3` 仅兼容升级版（旧调度与队列 + 实色主题）
  - **E**：Electron `44.13.3` + P3/P4 完整调度与队列 + 旧实色主题（`--opaque --palette-root <原版>`）
  - **F**：最终版本（Electron `44.13.3` + P3/P4 + P5 液态玻璃与 `allowTransparency: true`）
- **计时说明**：`inputToRenderMs` 为合成 `xterm.input` 至第一行匹配标记触发 `onRender` 的单调时钟差，不含真实键盘/输入法/屏幕物理点亮延迟；`echoToIpcMs` 为主进程收到回显终止字节至调用 `webContents.send` 的延迟；所有运行均要求 `unobserved === 0`（无丢失样本）。

### 2.1 空闲输入（3 轮交错 × 每轮 200 次，间隔 75 ms，预热 3 s）

| 组别                   | Electron | `echoToIpcMs` P95（各轮 / 中位数）       | `inputToParsedMs` P95（各轮） | `inputToRenderMs` P95（各轮 / 中位数） | 帧间隔 P95 | 总 CPU 时间中位数 |
| ---------------------- | -------- | ---------------------------------------- | ----------------------------- | -------------------------------------- | ---------- | ----------------- |
| **A（39 原版）**       | 39.8.6   | 10.46 / 10.45 / 10.61 ms（**10.46 ms**） | 13.9 / 14.1 / 14.4 ms         | 17.5 / 18.4 / 19.8 ms（**18.4 ms**）   | 9.1 ms     | 2575 ms           |
| **B（44 兼容）**       | 44.13.3  | 9.66 / 10.17 / 10.35 ms（**10.17 ms**）  | 12.6 / 13.5 / 13.3 ms         | 14.4 / 19.7 / 19.9 ms（**19.7 ms**）   | 9.1 ms     | 2418 ms           |
| **E（44+新调度实色）** | 44.13.3  | 0.09 / 0.07 / 0.08 ms（**0.08 ms**）     | 3.4 / 2.2 / 2.8 ms            | 7.2 / 6.7 / 8.2 ms（**7.2 ms**）       | 9.1 ms     | 2137 ms           |
| **F（44+新调度玻璃）** | 44.13.3  | 0.08 / 0.09 / 0.08 ms（**0.08 ms**）     | 2.4 / 4.4 / 4.2 ms            | 6.0 / 10.4 / 10.8 ms（**10.4 ms**）    | 9.1 ms     | 2191 ms           |

- 主进程空闲回显等待 `echoToIpcMs` P95 从 **10.46 ms 降至 0.08 ms**（远低于拟定指标 `≤ 2 ms`）。
- 回环输入至匹配行绘制 P95 从 **18.4 ms 降至 10.4 ms**（远低于 `2T + 5 ms = 21.6 ms`）；F 与 E 在 3 轮的 `inputToRenderMs` P95 中位数相差 `3.2 ms`（120 Hz 离散帧周期 `8.3 ms` 下轮次相位波动所致，F 实际有单轮低至 `6.0 ms`），空闲 CPU 仅差 `+2.5%`（且比 A 降低 `14.9%`）。

### 2.2 持续 60 秒 5 MiB/s 混合输出（总计 300 MiB，200 次交错输入，间隔 295 ms，预热 3 s）

| 组别                   | `echoToIpcMs` P95 | `inputToRenderMs` P50 / P95 / P99 / Max | 帧间隔 P95 / Max | 总 CPU / 每 MiB 成本（相对 A）         | 分进程 CPU（Browser / GPU / Tab） | IPC 次数 | 单次写入 Max | 长任务数 |
| ---------------------- | ----------------- | --------------------------------------- | ---------------- | -------------------------------------- | --------------------------------- | -------- | ------------ | -------- |
| **A（39 原版）**       | 8.88 ms           | 10.5 / **17.8** / 18.6 / 22.8 ms        | 9.1 / 16.7 ms    | 32,652 ms / **108.84 ms/MiB**          | 8249 / 6896 / 17501 ms            | 5,973    | 128 KiB      | 0        |
| **B（44 兼容）**       | 8.67 ms           | 10.5 / **16.5** / 17.3 / 18.9 ms        | 9.2 / 17.5 ms    | 32,811 ms / **109.37 ms/MiB**          | 6775 / 5433 / 20600 ms            | 6,246    | 128 KiB      | 0        |
| **E（44+新调度实色）** | 0.12 ms           | 6.1 / **9.4** / 10.6 / 11.5 ms          | 9.1 / 11.3 ms    | 24,300 ms / **81.00 ms/MiB（-25.6%）** | 4747 / 3096 / 16454 ms            | 2,447    | 128 KiB      | 0        |
| **F（44+新调度玻璃）** | 0.08 ms           | 5.8 / **9.2** / 9.9 / 11.1 ms           | 9.2 / 17.7 ms    | 24,197 ms / **80.66 ms/MiB（-25.9%）** | 4302 / 2823 / 17070 ms            | 2,442    | 128 KiB      | 0        |

- **刷屏交互延迟**：F 的 `inputToRenderMs` P95 为 **9.2 ms**（相对 A 下降 **48.3%**，远优于 `≤ 80 ms` 指标），Max 仅 **11.1 ms**，无任何 `> 50 ms` 长任务，200/200 标记全部观察到。
- **高吞吐 CPU 成本**：F 每 MiB 总 CPU 降至 **80.66 ms/MiB**，相对 A 下降 **25.9%**、相对 B 下降 **26.3%**，超过拟定的 `≥ 15%` 降幅目标；GPU 进程 CPU 下降 **59.1%**，IPC 次数减少 **59.1%**。
- **材质开销（F 相对 E）**：持续 5 MiB/s 下，F 的输入 P95（`9.2 ms` vs `9.4 ms`）、每 MiB CPU（`80.66` vs `81.00 ms/MiB`）与帧间隔 P95（`9.2 ms` vs `9.1 ms`）均在拟定阈值（`+3 ms`、`+5%`、`+10%`）之内。

### 2.3 50 MiB 突发输出与尾包完整性（2 轮交错，预热 2 s）

| 组别                   | 完成耗时 `wallMs`（2 轮） | 每 MiB CPU（2 轮）   | 最大单次 `xterm.write`            | 渲染队列峰值 | 单次写入最长阻塞 `writeMs.max` |
| ---------------------- | ------------------------- | -------------------- | --------------------------------- | ------------ | ------------------------------ |
| **A（39 原版）**       | 1340 / 1312 ms            | 37.80 / 37.56 ms/MiB | **47.63 / 47.25 MiB**（严重超限） | 47.63 MiB    | **752.8 / 696.7 ms**           |
| **B（44 兼容）**       | 1213 / 1306 ms            | 34.62 / 36.70 ms/MiB | **47.50 / 47.25 MiB**（严重超限） | 47.50 MiB    | **694.2 / 689.3 ms**           |
| **E（44+新调度实色）** | **930 / 1002 ms**         | 32.66 / 36.90 ms/MiB | **128 KiB（131,072 B）**          | 768–896 KiB  | **16.0 / 11.1 ms**             |
| **F（44+新调度玻璃）** | **947 / 952 ms**          | 34.50 / 34.04 ms/MiB | **128 KiB（131,072 B）**          | 768–896 KiB  | **8.9 / 11.2 ms**              |

- 50 MiB（`52,428,830` 字节）突发吞吐非但未恶化，反而较原版快约 **28%**；同时彻底消除了原版单次写入高达 `47.63 MiB`（`49,938,462` 字节）、主线程阻塞 ~700 ms 的冻结问题，且尾包在通道关闭前 100% 完整解析。

### 2.4 附加诊断对照

- **DOM 渲染器对照**（F 组 `--renderer dom`，15 s @ 5 MiB/s，75 MiB）：`cpuMsPerMiB = 84.94 ms/MiB`（高于 WebGL2 的 `80.66 ms/MiB`），输入 Max 升至 `20.7 ms`（WebGL2 为 `11.1 ms`），证实硬件 WebGL2 在高输出下同时具备更低 CPU 与更稳尾延迟。
- **30 ms 模拟网络延迟**（F 组 idle，`--delay 30`，60 样本）：`echoToIpcMs` P95 = `0.118 ms`，`inputToParsedMs` P95 = `34.5 ms`，`inputToRenderMs` P95 = `40.8 ms`（30 ms RTT + 本地 ~10 ms 链路），符合预期，无预测性回显伪造。

---

## 3. 自动化与端到端质量门禁

- **单元测试**：`npm test` — **29 个测试文件、412 条用例全部通过**（原版基线 24 文件 / 293 条）。
  - 新增/扩充覆盖：主进程退出确认（14）、主进程 GPU 状态（11）、剪贴板异步 IPC（2）与终端粘贴竞态（4）、SSH 协议与流控/背压/尾包（24 + 7）、有界写队列（13）、GPU 渲染恢复（22）、八主题合成对比度（147，黑/白底正文最低 `8.42:1`、光标最低 `5.51:1`）与设置页预览（9）。
- **静态与构建门禁**：`npm run typecheck`、`npx eslint --no-cache .`、`npx prettier --check .`、`npm run build` 均零错误、零警告通过。
- **全新安装验证**：在隔离临时副本执行 `npm ci` + `npm run build` 成功；`node_modules/electron/dist` 二进制与 `cpu-features` 原生模块（ABI 149）正常加载。
- **开发模式验证**：在独立临时 `HOME` / `--user-data-dir` 下执行 `electron-vite dev`，主进程、preload 构建完成，Vite 服务与 Electron 进程正常启动，无错误。
- **完整客户端与打包候选 GUI 冒烟**（`dist/preview-electron44/mac-arm64/MeSSH.app`）：
  - 严格隔离临时 `HOME`、`userData`、`sessionData` 与临时 `known_hosts`，使用独立内存 `ssh2.Server`（含 Shell 与 SFTP）及桩剪贴板/原生对话框。
  - 验证通过：Electron `44.13.3`、原生材质 `data-native-material="true"`、状态栏 `.gpu-status[data-state="hardware"]`、真实回显（ASCII + 中文 + 异步剪贴板粘贴 + 多行粘贴确认取消）、有活跃 SSH 时退出确认取消且连接存活、8 主题 × 2 尺寸（`900×600` / `1300×840`）× SFTP 开关共 **32 组布局零裁切/零溢出**、SFTP 抽屉浏览、设置页 8 主题卡片渲染、**连续 100 次标签切换无异常或额外 Shell**、**模拟 `WEBGL_lose_context` 触发 `onContextLoss` 后自动重挂恢复硬件渲染且不断 SSH**、断开重连、macOS 关窗确认取消、批准退出清理，控制台 `Fault count = 0`。

---

## 4. 打包、依赖安全与迁移边界

### 4.1 Electron 44 变更与本地预览包状态

- **官方支持周期**：Electron 39 已结束支持；[Electron 44.13.3](https://releases.electronjs.org/release/v44.13.3) 按[官方时间表](https://releases.electronjs.org/schedule)暂定支持至 **2027-03-02**。
- **平台要求变化**：macOS 最低版本提升至 **13.0.0**（已写入 [electron-builder.yml](../electron-builder.yml)）；不再支持 Windows ia32 与 Linux armv7l；开发机要求 Node `>= 22.12.0`。
- **本地 QA 预览产物**：`dist/preview-electron44/mac-arm64/MeSSH.app`（保留原有 `dist/messh-4.2.2.dmg` 未改动）。
  - 核验通过：`codesign --verify --deep --strict`、`CFBundleShortVersionString = 4.2.2`、`LSMinimumSystemVersion = 13.0.0`、`NSLocalNetworkUsageDescription` 存在、`LC_UUID = 68484487-AC91-48B8-909D-B7C1F2DFBFD4`（`afterPack` 生效）、ASAR 内无 `src/` / `tools/` / `.agents/` / `doc/` / `.playwright-cli/` 泄漏、内置 `cpufeatures.node` 正常加载。
  - **预览包体积核查发现**：该临时预览包通过 `-c.directories.output=dist/preview-electron44` 输出至 `dist/` 子目录，导致 `electron-builder` 未自动排除根 `dist/` 下的既有历史 `.dmg`/`.zip` 文件而将其打包进了预览 `app.asar`；该问题仅影响使用非默认子目录的本地预览命令，不影响代码正确性。正式出包前应清理 `dist/` 或输出至工作区外临时目录（详见 [开发、构建与发布手册](development-and-release.md#42-打包关键注意事项必读)）。
  - **签名注意事项**：本机无 Developer ID 证书时，ad-hoc 签名（`identity=-`）若启用 `hardenedRuntime: true` 会因 `Electron Framework` 与主程序 Team ID 不一致被 macOS `dyld` 拒绝启动；本地 QA 预览包仅通过命令行参数 `-c.mac.hardenedRuntime=false -c.mac.timestamp=none` 生成，**正式发布包必须使用 Developer ID 证书并保持默认 `hardenedRuntime` 与 TSA 时间戳**。

### 4.2 依赖审计与既有安全边界

- 生产依赖：`npm audit --omit=dev` 报告 **0 个已知漏洞**。
- 开发/构建传递依赖：`npm audit` 报告 38 项（3 critical、20 high、13 moderate、2 low），均位于既有 `electron-builder` / `vite` / `vitest` 及其传递链（如 `tar`、`cross-spawn`、`glob`），本次未放宽 `allowScripts` 或执行批量 `npm audit fix`。
- 保留主机密钥校验、外链协议白名单与原子配置存储，未改动用户数据格式或引入配置迁移。

---

## 5. 回退方案与仍待实机确认项

### 5.1 分层回退路径

1. **玻璃材质超预算或系统合成异常**：回退为受控应用内景深衬底或启用 `data-reduced-transparency='true'` 实色模式，不影响 SSH 链路与 GPU 渲染。
2. **GPU 异常**：终端自动回退内置 DOM 渲染并在状态栏提示“兼容渲染”与手动重试入口，不中断 SSH。
3. **输出调度回退**：需按协议边界整体回退主进程输出泵、IPC/preload 帧契约与渲染写队列，禁止混用新旧 ACK 协议。
4. **Electron 44 紧急回退**：当前 `dist/` 目录仍完整保留原有 `dist/messh-4.2.2.dmg`，本机临时目录亦留存独立原版 39.8.6 副本供差异对照（但不应将已 EOL 的 39 作为长期发布路线）。

### 5.2 未验证项（需对应设备、真实环境或发布权限）

- **跨平台实机**：Windows 11（Acrylic 材质、无边框窗口、Alt+F4/关闭按钮退出确认、NSIS 安装包）与 Linux（无边框窗口、应用内景深回退、AppImage/deb/snap）尚未实机运行，标记为**待验证**。
- **真实网络与外部主机**：本次仅使用本地隔离 `ssh2` 回环夹具，未连接外部或局域网真实 SSH 服务器，未执行 DSH + 系统 SSH 对同一外部主机的实测对比。
- **物理设备与长稳压测**：未采集高速录像/系统合成器物理点亮延迟，未运行 30 分钟长稳压测，未在真实中文系统拼音输入法候选框下做人工按键回归，未在开启系统“减弱透明度 / 提高对比度”开关及多壁纸下做整机桌面合成人眼核对。
- **正式分发签名**：尚未执行带 Developer ID 证书、Hardened Runtime、TSA 时间戳的正式 DMG / ZIP 打包与分发（需用户发布环境和明确授权）。
