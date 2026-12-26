# MeSSH 终端流畅度问题分析

> **历史归档（2026-09-16）**：本文记录首轮终端流畅度根因分析（R1–R9）。当前终端调度、GPU 诊断与液态玻璃架构请以 [系统架构说明](design.md)、[ADR-002](decisions/README.md#adr-002终端数据通路采用代次帧协议有界批上限与非-raf-解析回调续写) 和 [2026-12-26 验收报告](terminal-experience-validation.md) 为准。
>
> 原状态：R1~R7 与 R9 的部分项已于 2026-09-16 实施并全量门禁通过；R8 经评估决定不单独限流，R9 其余项按风险延后。结论是**不更换终端框架**，慢在集成层而非 xterm.js。
>
> 本文所有行号基于 2026-09-16 的源码快照；`node_modules` 证据基于当时锁定的 `@xterm/xterm@6.0.0`。

## 1. 结论

用户报告的六类症状（高输出冻结、打字回声延迟、滚动生硬、中文/emoji 错位、多标签变慢、观感不如原生）**全部命中**，根因是终端数据通路与 xterm 集成层的多个缺陷叠加，而不是终端模拟库本身的能力上限。

- **不更换终端框架。** xterm.js 是 VS Code 集成终端所用的引擎，本身足够快；换库接同样的数据通路会同样卡，而且要重写已经过验证的多标签、拖拽、重连所有权、搜索、SFTP 联动、主题同步与快捷键逻辑。
- 最高优先级的三项是：**未启用 GPU 渲染器**（只跑了 DOM 渲染器）、**完全没有流控/背压**、**热路径上的 React 整树重渲染与 `new Blob` 分配**。

## 2. 验证方法与证据

本报告的结论来自对锁定版本的一手检查。本次会话 web 检索不可用（API 余额），因此未引用外部资料；以下证据均可复现。

| 验证项               | 命令 / 位置                                                           | 结果                                                                              |
| -------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 已安装的 xterm addon | `ls node_modules/@xterm/`                                             | 只有 `addon-fit`、`addon-search`、`addon-web-links`，**无 webgl / canvas**        |
| xterm 核心渲染器     | `grep -c "WebglRenderer" node_modules/@xterm/xterm/lib/xterm.js`      | `0`（`CanvasRenderer` 同样为 `0`，`DomRenderer` 存在）→ 当前运行的是纯 DOM 渲染器 |
| `rendererType` 选项  | `grep -n "rendererType" node_modules/@xterm/xterm/typings/xterm.d.ts` | 不存在；v5 起渲染器改为 addon 形式，核心只内置 DOM 渲染器                         |
| 官方注释旁证         | `typings/xterm.d.ts:231` `rescaleOverlappingGlyphs` 注释              | 明写 _"Note that this doesn't work with the DOM renderer"_，与当前运行渲染器一致  |
| 流控                 | `grep -rn "\.pause()\|\.resume()\|highWaterMark\|drain" src/`         | **零命中**                                                                        |
| 热路径分配           | `grep -rn "new Blob" src/`                                            | `TerminalView.tsx:490`、`TerminalView.tsx:672`，每个数据块/按键都新建 Blob        |
| store 订阅方式       | `MainContent.tsx:28`                                                  | `const { rxSpeed, txSpeed } = useNetworkStore()` —— 无 selector，订阅整个 store   |
| 渲染器相关源码       | `grep -rn "webgl\|canvas\|renderer" src/`                             | 除路径名外无任何命中，说明从未配置渲染器                                          |

## 3. 症状与根因映射

| 用户症状                        | 相关根因                            |
| ------------------------------- | ----------------------------------- |
| 大量输出时整片卡住/冻结         | R1、R2、R4、R8                      |
| 打字回声延迟、输入跟不上        | R2、R3、R4                          |
| 滚动/触控板生硬、跳跃           | R6、R1、R9                          |
| 中文/emoji 排版错位、光标对不齐 | R7、R1                              |
| 开多个标签后整体变慢            | R8、R3                              |
| 配色/字体/观感不如原生终端      | R6、R7、R9（外加字体链配置，见 R9） |

## 4. 根因详述

### R1 只使用 DOM 渲染器，未加载 WebGL addon（最高优先级）

**证据**：核心库只内置 `DomRenderer`；项目依赖中没有 `@xterm/addon-webgl`；源码从未配置渲染器。

**影响**：DOM 渲染器以真实 DOM 节点和大量 class/style 更新绘制终端，高吞吐输出与滚动时明显慢于 GPU 渲染。VS Code 集成终端使用 xterm.js + WebGL。它也连带压掉了一批能力：`rescaleOverlappingGlyphs` 在 DOM 渲染器下直接无效。

**修法**：引入 `@xterm/addon-webgl` 并 `loadAddon`。必须实现 context lost 回退（`WebglAddon.onContextLoss` → dispose addon，退回 DOM 渲染器），否则 GPU 驱动重置时终端会黑屏。落地前需确认与 xterm 6 匹配的 addon 版本。

**实施状态（2026-09-16）：已实现。** 采用 `@xterm/addon-webgl@0.19.0`（与 xterm 6.0.0 匹配）。回退契约抽到 `src/renderer/src/components/Terminal/terminal-renderer.ts` 并由 `terminal-renderer.test.ts` 覆盖（构造抛错、`loadAddon` 抛错、上下文丢失、释放幂等）。`TerminalView` 只在**活跃标签**挂载渲染器、失活即释放：浏览器对同时存在的 WebGL 上下文数量有上限（约 16 个），而本应用所有标签常驻挂载，全量挂载会互相挤掉上下文；隐藏标签容器为 `display:none`、尺寸为 0，也不适合建立渲染器。回退后该标签本次生命周期内不再重试，避免抖动。已验证 `npm test`（13 文件 / 73 条）、`npm run typecheck`、`npx eslint --no-cache .`、`npm run build` 全绿。GPU 路径无法在 Node 环境单元测试，改由 2026-09-16 的 `npm run dev` 实机确认：反馈为终端「顺畅多了」，且控制台未出现 GPU 回退警告，说明 WebGL 渲染器已接管。需注意这是主观确认，第 7 节的量化基线（完成时间、回声延迟、帧率、内存峰值）尚未采集；R2~R8 覆盖的症状（高输出冻结、打字延迟、滚动手感、CJK 对齐、多标签变慢）不在 R1 范围内，仍需按计划实施。

### R2 完全没有流控/背压（最高优先级）

**证据**：

- `ssh.service.ts:584-595` `queueShellOutput` 把输出无限追加进 `shellOutputBuffers`，`591` 用固定 `setTimeout(..., 8)` 触发 flush。
- `ssh.service.ts:597-609` `flushShellOutput` 把积压 `chunks.join('')` 成**没有大小上限**的单个字符串，`608` 一次 `webContents.send`。
- `terminal-write-queue.ts:25-37` 把渲染进程积压 `join('')` 后**一次性** `terminal.write()`。
- SSH stream 从不 `pause()`，xterm 写队列没有字节高水位。

**影响**：远端执行 `cat` 大文件、`yes`、`find /` 时，单批可达数 MB；结构化克隆加 xterm 同步解析会长时间占满渲染进程主线程，表现为界面冻结、键盘回声被堵住。系统终端与 IDE 终端都会在缓冲区达到水位时 pause PTY，这是它们不卡的关键机制。

### R3 热路径上的 React 整树重渲染与 Blob 分配

**证据**：

- `MainContent.tsx:28` `const { rxSpeed, txSpeed } = useNetworkStore()` 未使用 selector，zustand 下任何 `set()` 都会让它重渲染。
- `TerminalView.tsx:672` 每个数据块调用 `useNetworkStore.getState().addRx(new Blob([data]).size)`，`490` 对每次按键同样新建 Blob。
- `networkStore.ts:35-37` 已有 1 秒定时器结算速度。

**影响**：主进程约每 8ms 发一块，最多约 125 次/秒触发 `addRx`，进而让 `MainContent` 整棵子树（`276-287` 映射出的全部 `TerminalView`，且未用 `React.memo`）每秒重渲染上百次，与 xterm 渲染争抢主线程。这是"卡顿感"的放大器，同时放大了 R2 的输入延迟。

**修法**：把状态栏拆成独立组件并用 selector 只订阅 `rxSpeed/txSpeed`；字节累加写入非订阅字段，在既有 1 秒定时器里统一结算；字节数优先由主进程提供（那里已有精确的 Buffer 长度），避免渲染进程为统计而分配。

### R4 单批字节数无上限，回放不与渲染节奏对齐

**证据**：`ssh.service.ts:591` 固定 8ms `setTimeout` 触发 flush，且**批次字节数没有上限**；`terminal-write-queue.ts:21` 用 `queueMicrotask` 串行写入。

**影响**：延迟抖动 + 突发大块写入。远端瞬时输出极大时，单批可达数 MB，一次 `terminal.write()` 长时间占用主线程，输入回声被排在后面。IDE 终端会把写入切成小块并让输入回声优先于输出回放。

**重要约束（不要做错）**：渲染进程的写入队列**必须继续使用微任务串行队列，不得改为 `requestAnimationFrame`**。这是既有加固结论（`.agent/AGENTS.md` 历史经验 #13）：终端输出若依赖渲染帧，在窗口被遮挡或浏览器节流帧时会停摆，并导致 Bash/readline 的交互式重绘出现残留。因此本项的修法是**给单批设定字节上限并按上限拆分，再依靠 R2 的流控把批次整体压小**，而不是更换写入调度机制。

### R5 `fit()` 调用过于激进，引发布局抖动

**证据**：`TerminalView.tsx:216-242` `scheduleFit` 每次排 `requestAnimationFrame`（`237`）加 50/150/300ms 三个定时器（`238-241`），即单次调用最多 4 次 `fit()`。触发路径包括：初始化、`window` resize、容器 `ResizeObserver`、设置变化、`active` 切换、`openShell` 前后各一次、SFTP 开关后 100ms。另外 `scheduleFit(true)` 每次都调用 `scrollToBottom()`。

**影响**：拖动 SFTP 分隔条时 `ResizeObserver` 高频触发，每次都做 4 次全量重排重绘（DOM 渲染器下 `fit()` 即全量重排）；用户向上翻阅历史时会被 `scrollToBottom()` 拽回底部。

### R6 直接关闭了平滑滚动

**证据**：`terminal-options.ts:18` 写死 `smoothScrollDuration: 0`。官方定义（`typings/xterm.d.ts:275`）为"设 0 则关闭平滑滚动、瞬间跳转"。

**影响**：触控板与滚轮滚动手感生硬、跳跃，字面命中"不流畅"。建议给 100~150ms，可作为设置项。

### R7 缺少 CJK / emoji 宽度与字形处理

**证据**：未安装 `@xterm/addon-unicode11`（v6 亦可用 `unicode-graphemes`）；`rescaleOverlappingGlyphs` 未开启，且它在 DOM 渲染器下无效（见 R1）。

**影响**：CJK 歧义宽度字符与部分 emoji、组合字符的列宽计算错误，导致光标错位、`ls` 等对齐排版歪斜。对中文用户，这会直接被归入"体验不好"。

### R8 后台标签页仍在持续解析输出

**证据**：`MainContent.tsx:276-287` 让所有标签常驻挂载；`TerminalView.css:15-17` 用 `display: none` 隐藏非活跃标签。隐藏标签仍会收到 IPC 数据并在 `TerminalView.tsx:671-676` 执行 `write`。

**影响**：后台标签的解析开销与内存照付，只是不渲染；标签越多整体越慢，切回忙碌标签时堆积输出集中重绘会卡一下。切标签不丢滚屏是当初的有意设计（见设计约束），属取舍，需在不破坏该体验的前提下处理。

### R9 次要项

- `TerminalView.css:109-112` 用 `overflow-y: auto !important` 覆盖 `.xterm-viewport`，与 xterm 自身的 viewport 滚动管理冲突，滚动条显隐会引起 reflow。
- 未配置 macOS 习惯项（`macOptionIsMeta`、`rightClickSelectsWord`、`macOptionClickForcesSelection`），削弱"原生感"。
- 字体仅提供 fallback 链（`terminal-options.ts:13`），未设置 `lineHeight` / `letterSpacing`；观感问题需与渲染性能分开处理。
- `TerminalView.tsx:457-463` 每次渲染新建 `contextMenuItems` 数组（影响很小）。

## 5. 关于是否更换终端框架

**结论：不换。** 理由：

1. 造成卡顿的机制（未启用 GPU 渲染、无流控、热路径 React 开销、无帧对齐）与终端框架无关，任何终端模拟库接同样的数据通路都会卡。
2. 更换框架需要重写标签管理、拖拽排序、重连 attempt 所有权、搜索、SFTP 联动、主题同步与跨平台快捷键等已完成加固的逻辑，风险远大于收益。
3. 达到"接近 IDE 终端"体验的最小路径是 R1 + R2 + R3 + R4，全部属于集成层改动，不触碰框架选型。
4. 本应用是 SSH 客户端，远端 PTY 在服务器侧，`node-pty` 等本地伪终端方案不适用。

## 6. 修复计划

分三阶段，每阶段独立可验收、可回退。

### 阶段 A：收益最大且可回退

| 项  | 动作                                                          | 验收标准                                                                         |
| --- | ------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| R1  | 引入并加载 `@xterm/addon-webgl`，实现 context lost 回退       | 高输出基线任务的完成时间与滚动帧率有可测提升；强制 context lost 后终端可继续使用 |
| R3  | 状态栏独立组件 + selector；字节数改为非订阅累加或由主进程提供 | 高输出期间 `MainContent`/`TerminalView` 不再随数据块重渲染                       |
| R6  | `smoothScrollDuration` 设为 100~150ms（可做成设置项）         | 触控板滚动连续无跳跃                                                             |

### 阶段 B：核心稳定性

| 项  | 动作                                                                                             | 验收标准                                                   |
| --- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| R2  | 主进程按字节水位 `pause()`/`resume()` SSH stream；渲染进程用 write 回调或 `onWriteParsed` 做 ACK | 超大输出期间界面不冻结，输入回声延迟保持可接受             |
| R4  | 给单批设定最大字节数并按上限拆分；**保持微任务串行写入不变**（约束 #13）                         | 消除数 MB 级单批写入；输入回声不再被长解析阻塞             |
| R5  | `ResizeObserver` 路径做 rAF 合并、只 fit 一次；区分"保持用户滚动位置"与"跟到底部"                | 拖动 SFTP 分隔条与窗口 resize 无布局抖动；翻阅历史不被拽底 |

### 阶段 C：正确性与观感

| 项  | 动作                                                                      | 验收标准                                     |
| --- | ------------------------------------------------------------------------- | -------------------------------------------- |
| R7  | 引入 unicode 宽度/字形 addon，WebGL 生效后开启 `rescaleOverlappingGlyphs` | 中文与 emoji 混排、Powerline 字形对齐正确    |
| R8  | 后台标签限流或在积压时触发流控，保持"切标签不丢滚屏"                      | 多标签高输出下整体流畅度不再随标签数线性下降 |
| R9  | 调整 viewport CSS 覆盖；补 macOS 习惯项与字体度量配置                     | 滚动条不再引起 reflow；观感接近原生终端      |

**约束**：每阶段完成后必须运行相关定向测试、`npm run typecheck`、`npm run lint`；涉及会话生命周期或构建配置的改动还需 `npm run build`。R2 会改动 `ssh.service.ts` 的会话生命周期，属于高风险区，必须补回归测试。

## 7. 验收与基线测量

R1~R7、R9 实施后需要实机验收。**目前只有 R1 得到过主观确认（「顺畅多了」），量化基线仍未采集**；下面用于逐条核对，并可选地量化。

### 7.1 验收清单（`npm run dev` 后逐条核对）

| 症状              | 操作                                                        | 期望                                     |
| ----------------- | ----------------------------------------------------------- | ---------------------------------------- |
| 大量输出冻结      | 远端执行 `seq 1 200000`、`yes \| head -c 50M`、`cat` 大文件 | 界面全程可交互；渲染进程内存不再持续攀升 |
| 打字回声延迟      | 在输出**进行中**敲 `echo`                                   | 回声明显跟手，不再排在输出末尾           |
| 滚动 / 触控板生硬 | 触控板滚动长输出                                            | 连续、无跳跃                             |
| 中文 / emoji 错位 | `ls` 含中文文件名的目录、输出含 emoji                       | 列宽与光标位置对齐                       |
| 多标签变慢        | 开 5 个以上标签并同时输出                                   | 流畅度不明显随标签数下降                 |
| 翻阅历史被拽底    | 向上滚动后触发窗口 resize                                   | 视口保持不动                             |

### 7.2 需要留意的控制台信号

- `[MeSSH] GPU 渲染器不可用（...）`：该环境 WebGL 未生效，已回退内置 DOM 渲染器。
- `[MeSSH] 终端输出长时间未被确认，重置流控计数`：兜底路径被触发，属异常，需排查渲染进程为何停发 ACK。

### 7.3 可选量化

**负载脚本**（在远端 shell 执行）：`seq 1 200000`、`yes | head -c 50M`、`cat` 一个大文件、`ls -R /`。

**指标**：任务完成时间、输出期间 `echo` 的回声延迟、滚动帧率（DevTools Performance）、渲染进程内存峰值；多标签按 1 / 3 / 5 个标签分别测量。

**环境**：`npm run dev` 启动，DevTools 录制。量化结果尚未采集，需要时再补。

## 8. 本轮不做 / 待确认

- 不更换终端框架，也不引入本地伪终端方案。
- 不把终端写入队列改为 `requestAnimationFrame` 调度（违反既有约束，见 R4 说明）。
- 修复实施前需确认 `@xterm/addon-webgl` 与 xterm 6 的匹配版本，以及其与 Electron GPU 沙箱/`sandbox: false` 的兼容性。
- R6 是否暴露为用户设置项、默认值取多少，待产品决定。
- R8 的取舍（后台标签限流）已在第 9 节给出结论：不单独限流，理由见该节。

## 9. 实施进展（2026-09-16）

R1~R7 与 R9 的部分项已实施。全部门禁通过：`npm test` 15 文件 / 87 条、`npm run typecheck`、`npx eslint --no-cache .`、`npx prettier --check .`、`npm run build`。

| 项  | 状态       | 实施要点                                                                                                                                                                                                                                                                                          |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | 已完成     | `@xterm/addon-webgl@0.19.0`，仅活跃标签持有 GPU 上下文；构造失败、挂载失败与上下文丢失均回退 DOM。已实机确认「顺畅多了」。                                                                                                                                                                        |
| R2  | 已完成     | 主进程按「已发送未确认字节」驱动流控：达 1 MiB 暂停 SSH stream（含 stderr），降到 256 KiB 恢复；渲染进程在 xterm 写入回调里 ACK。暂停 5 秒无 ACK 兜底恢复并重置计数。                                                                                                                             |
| R3  | 已完成     | 网络统计改为热路径只累加、由既有 1 秒定时器统一提交；`MainContent` 改用 selector；`new Blob(...).size` 换成零分配 `utf8ByteLength`。                                                                                                                                                              |
| R4  | 已完成     | 单批上限 128 KiB，按 UTF-8 字节预算切分且绝不切断代理对；剩余数据留在缓冲区等待继续发送。                                                                                                                                                                                                         |
| R5  | 已完成     | `fit()` 由「rAF + 3 个定时器」收敛为「rAF + 2 次补 fit」，rAF 可取消；只有用户本来就在底部时才跟随滚动。                                                                                                                                                                                          |
| R6  | 已完成     | `smoothScrollDuration` 由 0 改为 120ms。                                                                                                                                                                                                                                                          |
| R7  | 已完成     | `@xterm/addon-unicode11@0.9.0` + `terminal.unicode.activeVersion = '11'`；开启 `rescaleOverlappingGlyphs`（需 WebGL 渲染器才生效）。依赖 `allowProposedApi: true`——首版漏开导致**建立连接后整个应用黑屏**，已修复并补回归测试与 `TerminalErrorBoundary`（详见 `.agent/AGENTS.md` 历史经验 #19）。 |
| R8  | 不单独限流 | 见下方决策说明。                                                                                                                                                                                                                                                                                  |
| R9  | 部分完成   | 已开启 `macOptionClickForcesSelection`（仅 macOS 生效）；其余项见下方延后说明。                                                                                                                                                                                                                   |

> 说明：R7 的候选中 `@xterm/addon-unicode-graphemes` 的 README 自述「experimental and may introduce unexpected and non-standard behavior」，因此选用稳定的 `addon-unicode11`。

### R8 决策：不对后台标签单独限流

后台标签确实仍在解析输出（所有标签常驻挂载以保留滚屏）。但用流控去「限流」后台标签意味着暂停它们的 SSH stream，会**让后台正在运行的长任务（构建、日志、部署）中途停住**，不符合用户对终端的预期。R2 已把在途字节限制在水位以内、R3 已消除每个数据块的 React 开销，多标签场景的 CPU 与内存增长已明显收敛，因此不再叠加会改变语义的限流。若将来仍需优化，方向应是按标签数提示用户或提供显式选项，而不是静默暂停输出。

### R9 延后项与理由

- **`macOptionIsMeta`**：会改变 Option 键的输入语义（从「输入特殊字符」变成 Meta 前缀），属于用户习惯选择，不应默认替用户决定；保持 xterm 默认 `false`，建议将来做成设置项。
- **`rightClickSelectsWord`**：xterm 的实现不区分平台，开启后会同时改变 Windows/Linux 的右键行为（那里通常期望右键粘贴或菜单），因此不在默认配置中开启。
- **`.xterm-viewport` 的 `overflow-y: auto !important` 覆盖**：与 xterm 自身的 viewport 滚动管理存在冲突，但改动会影响滚动条外观，需要实机目视确认后再动，避免「修性能引入视觉回归」。
