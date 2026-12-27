# MeSSH 桌面回环验收

在支持图形桌面的环境中从项目根目录运行。Playwright 直接使用项目依赖中的 Electron，无需额外安装浏览器。

```sh
npm run build
npm run test:desktop
node tools/ai-smoke/chat.mjs
```

验证打包产物时，将参数指向解包目录中的可执行文件。安装向导无需运行。

```sh
npm run test:desktop -- --executable dist/win-unpacked/MeSSH.exe
node tools/ai-smoke/chat.mjs --executable dist/win-unpacked/MeSSH.exe
```

## 验收范围

1. 为每次测试创建新的临时主目录和浏览器配置目录。主进程的 `os.homedir()` 和 `app.getPath('userData')` 必须与预期的真实路径一致。若不一致，立即停止。
2. 在新建会话窗口填写测试服务绑定的 IPv4 回环地址和随机端口。进入登录界面，核对地址、主机指纹和临时 known_hosts 路径，接受后再输入本次测试生成的随机密码。
3. 在可见终端输入固定的 `ping` 标记。测试端只返回本次生成的随机文本，拒绝远程 exec 请求。使用 xterm 搜索确认文本实际进入终端缓冲，检查只发生了一次认证、PTY 申请和 Shell 打开。
4. 验证取消关闭标签后连接保持，确认关闭后服务端收到断开事件，最近会话出现在首页。模拟一次原生退出取消和一次确认，检查程序正常退出。仅用测试替身提供系统对话框的选项，保留主进程的退出与清理流程。

不连接外部 SSH 主机，不使用系统剪贴板。测试只操作自己的临时数据，结束后清理。

## 全局 AI 助手

`chat.mjs` 使用真实界面与本地模型协议服务，验证未配置入口、模型列表、推理参数、测试连接、取消、存储隔离、对话切换、暂停继续、中断流式响应和五个应用工具动作。它还会使用一次性 SSH 会话确认关闭 AI 后仍能键入，检查四套主题的宽窄窗口、终端尺寸，以及 SFTP 侧栏切换后目录和通道是否保留。

在有可用系统密钥库的平台，会自动生成一次性测试密钥并检查数据库和公开配置中没有明文。无可用密钥库时，使用无密钥回环模式，也可以加 `--keyless` 单独验证该模式。两个模式都不读取任何用户提供的模型凭据。可用 `--screenshots <目录>` 将界面截图保存在指定的测试输出目录，默认不保存截图。

## 输出与复用

- `readyMs` 从 Playwright 开始启动 Electron 计时，到新用户首页可见且隔离检查通过。包含自动化开销。
- `workingSetSumMiB` 在首页就绪一秒后采样，并在终端收发成功后再次采样。它对 Electron 各进程工作集求和，共享页可能重复统计。比较时使用相同平台、包类型及启动条件。
- `outBytes` 为生产构建目录中的文件总字节数。解包程序单独报告 `asarBytes` 和 `resourcesBytes`，后者包含前者。
- `desktop.mjs` 的 `withDesktop(executable, test)` 复用启动、隔离检查和退出流程。回调参数包括 `app`、`page`、`root`、`userData` 和 `knownHosts`。不要在回调外保留测试窗口或写入用户目录。
- `model.mjs` 的 `startModel(reply)` 提供临时回环接口，支持读取模型列表、流式文本和分片工具调用。回调接收请求体、从零开始的请求序号和取消信号，返回文本、异步文本片段或 `{ tool, args }`。只使用合成输入，测试完成后在 `finally` 中等待 `close()`，确保模拟服务中的断言失败也会报告。
