# MeSSH 文档导航

本目录按「当前生效参考 → 架构决策 → 验收与历史归档」分层维护，所有现行说明均以当前源码为准，版本见 `package.json` 的 `version` 字段。

## 当前生效文档（优先阅读）

| 文档                                                                 | 适用读者            | 说明                                                                        |
| -------------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------- |
| [README.md](../README.md)                                            | 所有人              | 项目概览、快速开始、常用命令、快捷键与安全边界摘要                          |
| [ai-assistant.md](ai-assistant.md)                                   | 使用者              | 模型配置、8 种接口协议、选择目标、授权与停止、Docker 示例                   |
| [ai-tools-catalog.md](ai-tools-catalog.md)                           | 使用者 / 开发者     | 10 个工具、72 个动作的字段、权限、手动入口与交互限制                        |
| [ai-validation.md](ai-validation.md)                                 | 开发者 / 发布负责人 | 分阶段交付记录、回环数据、平台与实测边界                                    |
| [design.md](design.md)                                               | 开发者 / 维护者     | 进程边界、目录结构、SSH/SFTP/退出确认/GPU/主题设计与安全模型（权威基准）    |
| [sqlite-storage.md](sqlite-storage.md)                               | 开发者 / 运维人员   | SQLite 配置表、凭据保护、备份边界与验证步骤                                 |
| [theme-system.md](theme-system.md)                                   | 开发者 / 设计师     | 四套主题、跨窗口同步与系统原生材质、三套内置字体、令牌分层与对比度守门      |
| [development-and-release.md](development-and-release.md)             | 开发者 / 发布负责人 | 环境要求、Electron 44 升级注意事项、性能基准运行、三平台打包与排障手册      |
| [decisions/README.md](decisions/README.md)                           | 开发者 / AI 助手    | 关键架构与工程决策记录（ADR），说明“为什么这么做”及被否决的替代方案         |
| [tools/terminal-bench/README.md](../tools/terminal-bench/README.md)  | 性能验证者          | 隔离回环 SSH 基准工具参数、指标口径与运行纪律                               |
| [assets/fonts/README.md](../src/renderer/src/assets/fonts/README.md) | 维护者 / 合规核查   | 内置 JetBrains Mono / Fira Code / IBM Plex Mono 字体来源与 SIL OFL 1.1 许可 |

## 验收报告与历史归档

| 文档                                                                   | 日期       | 状态           | 说明                                                                                 |
| ---------------------------------------------------------------------- | ---------- | -------------- | ------------------------------------------------------------------------------------ |
| [ai-assistant-plan.md](ai-assistant-plan.md)                           | 2026-12-27 | 原始方案       | 需求与阶段划分，使用方法与实际边界见上方现行说明                                     |
| [terminal-experience-validation.md](terminal-experience-validation.md) | 2026-12-26 | 基线验收记录   | Electron 44 升级、A/B/E/F 回环性能对照、412 条单测、端到端冒烟、打包校验与待验证边界 |
| [terminal-experience-plan.md](terminal-experience-plan.md)             | 2026-12-26 | 已实施（归档） | 终端体验改造 P0–P6 实施方案与拟定指标（实际结果以验收报告为准）                      |
| [terminal-glass-concepts.png](terminal-glass-concepts.png)             | 2026-12-26 | 设计参考图     | 八套液态玻璃主题静态材质方向参考图                                                   |
| [terminal-performance-analysis.md](terminal-performance-analysis.md)   | 2026-09-16 | 历史归档       | 首轮终端流畅度根因分析（R1–R9）；后续升级见 2026-12-26 方案与验收报告                |

## AI 协作规则

- [.agents/AGENTS.md](../.agents/AGENTS.md)：面向 AI 助手的精简项目入口、不可违背的工程约束与质量门禁摘要（详细原理与长篇记录下沉至 `doc/`）。
