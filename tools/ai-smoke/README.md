# MeSSH 桌面回环验收

在支持图形桌面的环境中从项目根目录运行。Playwright 直接使用项目依赖中的 Electron，无需额外安装浏览器。

```sh
npm run build
npm run test:desktop
node tools/ai-smoke/chat.mjs
npm run test:catalog
node tools/ai-smoke/terminal.mjs
node tools/ai-smoke/docker.mjs
```

验证打包产物时，将参数指向解包目录中的可执行文件。安装向导无需运行。

```sh
npm run test:desktop -- --executable dist/win-unpacked/MeSSH.exe
node tools/ai-smoke/chat.mjs --executable dist/win-unpacked/MeSSH.exe
npm run test:catalog -- --executable dist/win-unpacked/MeSSH.exe
node tools/ai-smoke/terminal.mjs --executable dist/win-unpacked/MeSSH.exe
node tools/ai-smoke/docker.mjs --executable dist/win-unpacked/MeSSH.exe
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

## 会话、分组与终端标签

`catalog.mjs` 通过回环网关按脚本依次请求 18 个动作。两台临时 SSH 服务使用不同端口和主机密钥。每个步骤只使用应用真实返回的引用，确认和选择都在主窗口操作。模型响应由测试脚本生成，不用于评价外部模型的语言理解能力。

- 测试拒绝与确认保存并登录、主机信任、凭据记忆可用时的改名后重连、取消待登录尝试、同名解析和目标选择。
- 验证标签激活、排序、关闭和本地配置删除互不混淆。删除配置后通过真实终端收发确认原有连接仍可使用。
- 在保存成功但用户取消登录后重复请求，必须保持一份配置。等待确认期间由另一个窗口手动更新，旧请求不能覆盖该变更。新对话也不能沿用前一对话的引用。

可以附加 `--screenshots <目录>` 保存创建、同名选择和删除确认界面。各场景使用 `scenario.mjs` 中的 `withAssistant` 和 `call`，检查网关收到的工具声明及实际返回状态。

## 可见终端输入和读屏

`terminal.mjs` 从两个隔离的 SSH 服务取得独立的终端引用，覆盖状态、读取、查找、等待、执行、仅填入和中断。验证实际 xterm 显示、仅分享获准输出、无输出成功、非零退出、拒绝执行、焦点变化、接管、停止、重连和超时不重复提交。可选的 `--screenshots <目录>` 保存命令、读屏和中断确认画面。

Windows 默认使用模拟终端。安装了 WSL Ubuntu 并具备 `/usr/bin/script` 时，可在 PowerShell 使用真实 PTY。

```powershell
$env:MESSH_TEST_WSL = 'Ubuntu'
node tools/ai-smoke/terminal.mjs
```

Linux 检测到 `/usr/bin/script` 时默认使用真实 PTY，其它环境使用模拟协议。真实 PTY 使用临时 HOME、空环境和项目固定启动模板。服务端验证 SSH 请求与本机构造的模板完全一致，只向本机 Bash 发送预先声明的固定测试输入。普通桌面与会话测试继续拒绝 exec，并检查任务终端可回退普通 Shell。

## Docker 模拟验收

`docker.mjs` 使用真实 SSH 连接和终端界面，容器、引擎和重启操作全部由 `docker-fixture.mjs` 在内存中模拟。它只匹配根据固定协议与合成标识生成的命令，不调用本机 Docker，不需要安装容器运行时。

- 核对可见命令、默认排除已停止容器、用户取消、取消部分勾选、串行验证和失败后停止。
- 确认后复核整个清单。若上下文、引擎或同名容器已变化，第一条重启也不能发出。
- 模拟执行中停止、断开并重连，再按原清单复核。检查只查询已发目标且不重启，模型不可见完整标识、端点和登录凭据。

使用 `--screenshots <目录>` 可保存批量确认、窄窗口和复核结果。

## 输出与复用

- `readyMs` 从 Playwright 开始启动 Electron 计时，到新用户首页可见且隔离检查通过。包含自动化开销。
- `workingSetSumMiB` 在首页就绪一秒后采样，并在终端收发成功后再次采样。它对 Electron 各进程工作集求和，共享页可能重复统计。比较时使用相同平台、包类型及启动条件。
- `outBytes` 为生产构建目录中的文件总字节数。解包程序单独报告 `asarBytes` 和 `resourcesBytes`，后者包含前者。
- `desktop.mjs` 的 `withDesktop(executable, test)` 复用启动、隔离检查和退出流程。回调参数包括 `app`、`page`、`root`、`userData` 和 `knownHosts`。不要在回调外保留测试窗口或写入用户目录。
- `model.mjs` 的 `startModel(reply)` 提供临时回环接口，支持读取模型列表、流式文本和分片工具调用。回调接收请求体、从零开始的请求序号和取消信号，返回文本、异步文本片段或 `{ tool, args }`。只使用合成输入，测试完成后在 `finally` 中等待 `close()`，确保模拟服务中的断言失败也会报告。

## 可选的真实 Docker 验收

在 Windows x64 且已配置 WSL Ubuntu 的开发机上运行。这个额外测试需要下载 Docker 官方静态程序，校验固定 SHA-256，并在 WSL 的临时命名空间内以 Linux root 启动独立引擎。客户端、测试终端和 Docker 配置使用独立路径，测试容器无外网或主机挂载。不会使用日常 Docker Desktop 引擎。脚本结束时关闭临时进程并清理测试目录。

```powershell
$env:MESSH_TEST_DOCKER_SANDBOX = '1'
npm run test:docker:isolated
```

模型回复来自脚本化本机网关，命令通过 Electron 中真实 SSH 终端发送。测试夹具限定为两台临时运行容器的已知命令，另核对已停止的第三个容器未被启动。使用 `-- --executable <解包程序>` 可复测打包应用。
