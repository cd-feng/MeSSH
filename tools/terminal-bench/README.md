# 单终端回环基准

从项目根目录运行。`--root` 指向已备好本地依赖和 Electron 二进制的可信源码副本，默认当前项目；下例 `$A` 是原版目录。工具不安装依赖。Node 夹具仅监听 `127.0.0.1` 随机端口，生成一次性口令、主机密钥与临时信任记录，不执行命令。Electron 的 HOME、userData 和 sessionData 均指向本轮临时目录；路径验证不通过即退出。

```sh
# 原版短测；正式对照各轮统一 --warmup 30 --samples 200
node tools/terminal-bench/run.mjs --root "$A" --protocol legacy --scenario idle --samples 20
# 新数据通路、旧实色界面；不需要旧版导出 getTerminalTheme
node tools/terminal-bench/run.mjs --protocol frames --opaque --palette-root "$A" --scenario idle --samples 200 --warmup 30
# 新版玻璃；按需改 --rate 1、--delay 30 或 --delay 100
node tools/terminal-bench/run.mjs --protocol frames --scenario mixed --rate 5 --seconds 60 --samples 200 --interval 295 --warmup 30
node tools/terminal-bench/run.mjs --protocol frames --scenario burst --mib 50 --warmup 30
```

一次只跑一个可见窗口。默认 WebGL、深色、110 × 28，`--renderer dom` 仅供诊断；`--pin` 可选置顶，避免系统遮挡节流。不关闭后台节流。`--warmup` 是窗口和字体就绪后的静置秒数，不计入负载。混合负载每块 16 KiB，含中文与 ANSI；突发模式不采输入，发送完即结束通道并等待解析完毕。

报告为单轮 JSON。使用 esbuild 压缩目标源码的 SSHService、xterm 与实际写队列，并通过基准专用 IPC 桥接；不是完整 React 客户端或系统材质测试。`inputToRenderMs` 从合成 `xterm.input` 到第一行内容与序号匹配的 `onRender`，不包含真实键盘、输入法或屏幕呈现。`unobserved` 为绘制前已被覆盖等未观察数，非零不能当作全样本通过。`sshWriteToEchoMs`、`echoToIpcMs` 按标记终止字节关联，`sshToIpcMs` 则按所有 SSH 分片首字节关联。各进程只计算自身单调时钟差值。

`cpuMs` 是 Electron 各类进程累计 CPU 时间增量（不含 Node 夹具），进程变化或指标缺失返回 `null`。GPU 进程 CPU 不等于显卡利用率。`maxPendingBytes` 和 `maxQueueBytes` 分别是已到达主进程未发出、已到达渲染进程未解析的峰值；除检查总字节数、日志块与标记顺序，还对比 SSH 夹具发送的数据与主进程转发的 IPC 数据的 SHA-256 摘要。

## 完整应用与 AI 面板

先生成正式 `out/`，再从项目根目录执行。Windows 下使用可见、解锁且能容纳 920 px 终端、侧栏和 AI 面板的桌面，测试时请勿操作窗口。每组新建独立 HOME、Chromium 配置、SSH 回环和模型回环。只传输合成输入、光标应答和日志，模型在本机模拟 SSE 输出。

```powershell
node tools/ai-smoke/performance.mjs --smoke
node tools/ai-smoke/performance.mjs --rounds 3 --output "$env:TEMP/MeSSH-perf"
```

默认按关闭 AI、面板打开、流式回答的顺序运行一轮，增加轮数会轮换首测状态。`--mode disabled|open|stream` 可单独运行。`--executable` 指向已解包的 MeSSH 可执行文件。`--output` 指定本轮独用目录，保留各场景 JSON 和流式面板截图。`--diagnostic-unthrottled` 仅用于定位后台节流问题，不能计入正式前台结果。

每种状态依次进行空闲 80 次输入、5 MiB/s 混合 12 秒 80 次输入、50 MiB 突发。回环先写入回显并请求光标报告，收到 xterm 的真实光标回复才计入完成。主进程核对发送序号、代次、字节摘要和累计 ACK，单帧上限 128 KiB，未确认上限 1 MiB。窗口被隐藏、终端尺寸或 GPU 状态不一致时整轮失败。

- `driverToLoopbackMs` 从调用 Playwright 输入到回环收到该标记，包含自动化驱动成本。`driverToCursorReplyMs` 包括 xterm 解析光标请求及 SSH 应答回程。
- `inputIpcToAckMs` 从主进程接到输入至收到对应输出的解析确认。此时屏幕可能还未绘制，不能与组件的 `inputToRenderMs` 直接对比。
- `logMiBps` 按纯日志字节与主进程开始测量至末帧确认的时间计算。`peakWorkingSetMiB` 每 500 ms 及首尾各采一次，汇总 Electron 各进程的工作集，可能重复统计共享页。`cpuMs` 为同一批进程的累计 CPU 时间增量。
