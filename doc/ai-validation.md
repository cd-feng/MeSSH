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
