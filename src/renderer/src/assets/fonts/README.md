# 终端内置字体

从 Google Fonts 的官方仓库获取（2026-10-15），字体文件未经修改，仅将可变字体文件名的 `[wght]` 改为 `-Variable`。

| 字体           | 上游目录                                                      | 文件                  |
| -------------- | ------------------------------------------------------------- | --------------------- |
| JetBrains Mono | <https://github.com/google/fonts/tree/main/ofl/jetbrainsmono> | 正常体可变字重        |
| Fira Code      | <https://github.com/google/fonts/tree/main/ofl/firacode>      | 正常体可变字重        |
| IBM Plex Mono  | <https://github.com/google/fonts/tree/main/ofl/ibmplexmono>   | Regular、Medium、Bold |

三套字体均使用 SIL Open Font License 1.1。完整版权与许可证保存在 `src/renderer/public/licenses/fonts/`，构建时复制到 `out/renderer/licenses/fonts/` 并随应用分发。

CSS 使用 `MeSSH` 前缀作为应用内别名，避免误用系统中同名字体的其他版本；没有修改字体内部名称。字体从应用本地加载，无需运行时联网或用户安装。
中文与缺失字形由系统回退；终端继续用 Unicode 11 计算字符列宽，保留 ANSI 粗体及斜体语义。Fira Code 仅使用其字形，不额外启用编程连字。
