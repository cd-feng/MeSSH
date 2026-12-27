# AI 助手分阶段验证

基线为 `8c03aef`（5.0.2）。[实施方案](ai-assistant-plan.md) 与 [工具目录](ai-tools-catalog.md) 为设计目标，实际验证以本文记录为准。所有模型协议、SSH、凭据和容器测试只使用受控测试数据。

## 阶段 0 · 技术验证

- Windows 11 x64、Node 24.20.0、Electron 44.13.3、Pi 1.12.0。开发 Node 最低版本改为 22.19.0。Pi 的 ESM 入口和使用到的协议由 electron-vite 分块，冷启动不加载模型 SDK。构建目录包含依赖许可证，Pi MIT 文本另随应用分发。
- `npm run verify` 通过。Vitest 40 个文件、420 条通过，1 条 POSIX 文件权限断言在 Windows 跳过。类型检查、生产构建、全仓 ESLint 零警告和 Prettier 均通过。仓库新增 LF 检出规则，使 Windows 下检查与编辑器格式一致。
- `npm run test:desktop` 验证隔离配置、临时 SSH 服务器、首次信任、密码登录、xterm 回显、标签取消和确认关闭、取消及确认退出。`npm run test:pi` 验证模型列表、流式回答和分片工具调用。两个入口都在生产构建及 Windows 解包应用内通过。
- 终端回环测试在 Git Bash 5.2 和 WSL Ubuntu Bash 5.3 通过。后者设置 `MESSH_TEST_WSL=Ubuntu`，使用真实 PTY 验证首条命令、中文、无输出、失败、Ctrl+C 中断和命令未完成时失联。连续操作限于可靠识别边界的专用 Bash 4.4+ 终端。用户已有 Shell 无需修改配置。
- Windows 解包应用单次冷启动样本为 685 ms，初始工作集合计 441.5 MiB。相同机器原版样本为 794 ms、446.5 MiB。单次测量用于排查明显回退，不作为快慢结论。app.asar 从 83,537,356 增至 84,850,572 字节。
