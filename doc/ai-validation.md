# AI 助手分阶段验证

基线为 `8c03aef`（5.0.2）。[实施方案](ai-assistant-plan.md) 与 [工具目录](ai-tools-catalog.md) 为设计目标，实际验证以本文记录为准。所有模型协议、SSH、凭据和容器测试只使用受控测试数据。

## 阶段 0 · 技术验证

- Windows 11 x64、Node 24.20.0、Electron 44.13.3、Pi 1.12.0。开发 Node 最低版本改为 22.19.0。Pi 的 ESM 入口和使用到的协议由 electron-vite 分块，冷启动不加载模型 SDK。构建目录包含依赖许可证，Pi MIT 文本另随应用分发。
- `npm run verify` 通过。Vitest 40 个文件、420 条通过，1 条 POSIX 文件权限断言在 Windows 跳过。类型检查、生产构建、全仓 ESLint 零警告和 Prettier 均通过。仓库新增 LF 检出规则，使 Windows 下检查与编辑器格式一致。
- `npm run test:desktop` 验证隔离配置、临时 SSH 服务器、首次信任、密码登录、xterm 回显、标签取消和确认关闭、取消及确认退出。`npm run test:pi` 验证模型列表、流式回答和分片工具调用。两个入口都在生产构建及 Windows 解包应用内通过。
- 终端回环测试在 Git Bash 5.2 和 WSL Ubuntu Bash 5.3 通过。后者设置 `MESSH_TEST_WSL=Ubuntu`，使用真实 PTY 验证首条命令、中文、无输出、失败、Ctrl+C 中断和命令未完成时失联。连续操作限于可靠识别边界的专用 Bash 4.4+ 终端。用户已有 Shell 无需修改配置。
- Windows 解包应用单次冷启动样本为 685 ms，初始工作集合计 441.5 MiB。相同机器原版样本为 794 ms、446.5 MiB。单次测量用于排查明显回退，不作为快慢结论。app.asar 从 83,537,356 增至 84,850,572 字节。

## 阶段 1 · 全局助手

- 工具栏入口、侧栏、临时对话、模型列表、保存与清除密钥、连接测试、取消、暂停、收起、恢复、审批和本地操作记录均进入桌面回归。支持 5 个动作，分别为 app.state、app.open、app.help、settings.read、settings.test_ai。
- SQLite v3 使用事务升级，旧库先创建一致快照，备份文件位于用户数据目录下，名称以 messh.sqlite3-before-v3 开头。验证 v1、v2 升级、WAL 快照、故障回退、密钥与地址绑定及日志上限。降级前退出程序，保留新库并将对应旧快照复制为 messh.sqlite3，不能同时保留不匹配的 WAL 和 SHM 文件。
- 全量验证 44 个测试文件、468 条通过、1 条 Windows 平台跳过，生产构建、类型、ESLint、Prettier 通过。test:desktop、test:pi、test:assistant 在生产构建和 Windows 解包应用内通过，另测本机无密钥接口。四套主题各验证 900 × 600 与 1300 × 840 两种尺寸。停靠 SFTP 和 AI 在宽窗口并排，在窄窗口切换后保留目录及连接。
- 测试期间修正了 Windows 外框与内容区尺寸差异、缩放后的对话滚动和服务器未提供文件修改时间的情况。

## 阶段 2 · 应用操作

- 新增 18 个动作，累计 23 个。会话和分组按对话引用操作，服务地址、端口、用户、认证方式或密钥引用改变时原引用失效。主进程在执行前再次检查，所有写入展示确认清单。应用手动登录与助手通过同一协调器认证，收到终端挂载应答后还要等待真实 Shell。
- 全量 47 个测试文件，534 条通过，1 条 POSIX 权限断言在 Windows 跳过。类型、生产构建、ESLint、Prettier 通过。四套桌面测试均在生产构建和 Windows 解包程序通过。
- `npm run test:catalog` 覆盖 18 项本阶段操作。两台回环服务使用相同会话名称、不同端口。验证拒绝不写入、保存并登录、改名保留登录、原标签重连、取消登录和迟到应答、排序、删除分组归默认和删除保存配置后终端继续工作。另测跨窗口变更冲突、对话引用隔离。测试端未接收到登录密码和终端回显。

## 阶段 3 · 可见终端

- 增加 terminal_view 的 status、read、search、wait 与 terminal_input 的 run、type、interrupt，累计 30 个动作。任务侧栏显示目标、命令和手工接管入口。首条命令要等待真实 Shell 和边界标记就绪。普通手动终端不会注入启动脚本，专用 exec 被拒时恢复普通 Shell。
- 全量 50 个测试文件、588 条通过，1 条 Windows 平台跳过。类型、生产构建、ESLint、Prettier 通过。生产构建与 Windows 解包程序均通过 5 套桌面回归。解包程序另接 WSL Ubuntu 真实 Bash PTY 验证所有 7 项操作。
- 桌面测试核对了退出码 0、1、130，拒绝不写入、仅填入不回车、输出默认不分享、授权快照、目标锁定、人工接管、取消不代发中断、超时不重放和重连原引用失效。终端观察器另测宽字符、折行、选区、游标、旧缓冲和敏感提示。

## 阶段 4 · Docker

- docker.list、restart、verify 已接入，累计 33 个动作。先确认读取范围，按正在运行的容器生成清单。批准后检查上下文、引擎、容器 ID、状态和启动时间，逐个重启并检查实际结果。只接受本机 Unix socket。清单最多 50 项且一次有效，超过时按名称分批。已停止的项不启动。
- 全量 52 个测试文件、664 条通过，1 条 Windows 平台跳过。类型、生产构建、ESLint、Prettier 通过。6 套桌面验收均在生产构建和 Windows 解包程序通过。场景包括取消、排除单项、上下文改变、同名替换、重复申请、部分失败、停止及重连只核查。
- 另用 `MESSH_TEST_DOCKER_SANDBOX=1` 单独运行 test:docker:isolated。Windows 生产构建和解包程序均经脚本化模型网关、真实回环 SSH、WSL Ubuntu 交互 Bash PTY 操作独立 Docker 29.10.2 引擎。外部检查确认 demo-api 和 demo-worker 均改变启动时间，前者健康，后者没有健康检查。demo-stopped 仍停止且启动时间未变。无日常 Docker Desktop 服务或真实业务容器参与。
