# MeSSH 本地配置存储方案

MeSSH 使用 Electron 主进程内置的 `node:sqlite` 读写一个本地数据库。无需另外安装数据库服务或编译 SQLite 驱动。Windows 默认位置为 `%APPDATA%\MeSSH\messh.sqlite3`。各平台均以 `app.getPath('userData')` 为准。

## 首次启动

应用取得单实例锁并就绪后打开数据库。首次建库时，在同一个事务内创建四张表、插入默认分组并将 `PRAGMA user_version` 设为 `1`。没有保存偏好时使用默认设置和系统深浅色。退出时在窗口尺寸保存后关闭数据库。

旧版 `messh-config.enc` 和 `localStorage` 中的主题不参与初始化，应用不会导入、改写或删除它们。旧连接和密钥需要重新添加。OpenSSH 的主机信任记录继续使用 `~/.ssh/known_hosts`。

## 数据表和写入规则

| 表                  | 保存内容                                                   | 关键行为                                                             |
| ------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------- |
| `connection_groups` | 分组 ID、名称、顺序                                        | 默认分组固定在首位。删除普通分组时，外键将其连接移入默认分组。       |
| `connections`       | 连接地址、账户、认证方式、密钥引用、分组、颜色、排序和时间 | 编辑保留创建时间、上次连接时间和排序。拖拽只提交 ID 与分组。         |
| `ssh_keys`          | 名称、算法、公钥、加密私钥、备注、创建时间                 | 列表仅查询公开字段。删除仍被引用的密钥前，需先修改关联连接。         |
| `settings`          | 终端、超时、保活、窗口尺寸和主题                           | 全局单行。主进程按字段合并修改，避免切换主题时覆盖刚保存的窗口尺寸。 |

所有用户输入通过参数绑定写入。批量排序在事务中执行，重复 ID、缺少记录、无效分组或写入失败都会回滚。遇到不支持的数据库版本时，应用停止打开数据库并提示用户，保留原文件。

## 凭据和备份

主进程使用 Electron `safeStorage` 对 `connections.password`、`connections.passphrase` 和 `ssh_keys.private_key` 进行字段加密，以 BLOB 保存。系统密钥库不可用或 Linux 后端为 `basic_text` 或 `unknown` 时，凭据读写会报错，应用不会降级保存明文。

主机、端口、用户名、连接名称、公钥、备注和偏好等普通字段可直接读取。查询连接和编辑表单沿用原有的密码与口令回填逻辑，私钥原文只在主进程中使用。数据库文件及其备份应限制访问权限。

备份前先正常退出 MeSSH，再复制数据库。跨设备、系统账户或密钥库环境恢复时，原有凭据可能无法解密。应另行妥善保管原始私钥，不能依赖单个数据库文件迁移凭据。

## 实现与验证

- [表结构和事务](../src/main/services/store-database.ts) 与 [数据读写](../src/main/services/store.service.ts) 由主进程管理。
- [共享类型](../src/shared/store.ts) 定义连接、分组、公开密钥、偏好和主题。渲染进程经 [预加载接口](../src/preload/index.ts) 调用 [配置处理器](../src/main/ipc/store.handler.ts)，无法提交任意 SQL。
- 用 `npm test -- src/main/services/store.service.test.ts src/main/ipc/ssh.handler.test.ts src/renderer/src/stores/themeStore.test.ts` 运行定向测试。数据库测试在临时目录中执行，使用模拟的凭据服务。
- 生产构建后，在独立的临时用户目录中创建测试连接、密钥和偏好。重启应用，确认排序、分组、凭据解密和主题恢复。检查 `PRAGMA integrity_check` 返回 `ok`，且 `PRAGMA foreign_key_check` 返回零行。
