# MeSSH AI 工具目录与手动操作对照表

> [实施方案](ai-assistant-plan.md) · [验收记录](ai-validation.md) · [动作注册入口](../src/main/ai/tools/index.ts)

MeSSH 将手动操作归为 **9 个应用工具、69 个动作**，另有 **1 个 Docker 工具、3 个动作**。以下 72 个动作均已注册。按钮、右键菜单、快捷键和拖拽如果具有相同效果，共用一个动作。登录验证、主机信任、系统文件选择等环节保留本机交互。

例如，查找生产组的会话使用 `sessions.find`。将其中三台按指定顺序移到归档组，使用 `sessions.move` 并传入有序的 `sessionRefs`、目标 `groupRef` 和 `position="end"`。两次调用使用同一个工具 `sessions`。

## 如何看这份清单

| 工具             | 功能                  | 动作数 | 可选动作                                                                                                                    |
| ---------------- | --------------------- | -----: | --------------------------------------------------------------------------------------------------------------------------- |
| `app`            | 应用、导航与窗口      |      8 | `state`、`open`、`window`、`dialog`、`edit`、`open_link`、`quit`、`help`                                                    |
| `sessions`       | 已保存的会话          |      9 | `find`、`get`、`select`、`refresh`、`create`、`update`、`login_options`、`move`、`delete`                                   |
| `groups`         | 会话分组              |      6 | `list`、`create`、`rename`、`move`、`expand`、`delete`                                                                      |
| `tabs`           | 登录、连接与标签      |      8 | `list`、`new`、`open`、`activate`、`move`、`reconnect`、`cancel_open`、`close`                                              |
| `terminal_view`  | 终端内容、检索和显示  |      9 | `status`、`read`、`search`、`wait`、`scroll`、`select`、`copy`、`clear`、`retry`                                            |
| `terminal_input` | 终端键入和命令执行    |      5 | `run`、`type`、`key`、`paste`、`interrupt`                                                                                  |
| `sftp`           | 文件管理和传输        |     12 | `open`、`switch`、`cancel_open`、`list`、`navigate`、`resize`、`mkdir`、`upload`、`download`、`progress`、`delete`、`close` |
| `keys`           | 密钥管理器            |      6 | `list`、`generate`、`import`、`rename`、`public_key`、`delete`                                                              |
| `settings`       | 应用偏好与 AI 配置    |      6 | `read`、`preview`、`save`、`cancel`、`cycle_theme`、`test_ai`                                                               |
| `docker`         | Docker 容器盘点与重启 |      3 | `list`、`restart`、`verify`                                                                                                 |

### 每个工具分几步交付

阶段 0–4 交付了 33 个动作，包含基本导航、会话、分组、登录、终端读写和 Docker。阶段 5 补齐了另外 39 个动作，覆盖窗口、选择器、文件传输、密钥、偏好和终端交互。完整动作表用于查阅，模型每轮收到的工具会随任务和模式变化。

### 调用规则

- `sessions.find` 表示工具名为 `sessions`，可传入 `{"action":"find","query":"杭州测试机"}`。下表只列 `action` 以外的参数。`?` 表示可选，`/` 表示枚举值，`[]` 表示非空、无重复的数组，默认最多 50 项。说明栏列出特定条件下必须提供的参数。未知字段、错误类型和跨动作参数会被拒绝。
- `sessionRef` 是保存的配置，`tabRef` 是稳定标签，`terminalRef` 绑定一次就绪的 SSH 连接。引用由应用返回，不能用显示名、数据库 ID 或窗口编号代替。对话可以沿用仍然有效的引用，操作授权按任务核对。重连后要重新获取终端引用。
- 主进程返回 `status`、`summary`，按需附带 `data`、`errorCode` 和 `exitCode`。本机操作详情 `detail` 不发送给模型。`ok` 可能只表示已受理，例如 `wait=false` 或已请求退出。必须检查实际状态。`partial`、`unknown`、`denied` 或 `cancelled` 会阻止本轮继续执行，不能把已经提交的操作再做一遍。
- 每次任务最多 12 轮、30 次工具调用。助手确认卡有效期为 120 秒，登录、主机信任和系统对话框各走原有流程。AI 无法设置 `approved`、`force` 或代替用户批准。
- [任务执行器](../src/main/ai/run-service.ts)只为“连、改、审、交”四类动作持久化操作记录，记录操作标识、任务标识、工具、动作、状态、时间和可用的退出码。保留最近 7 天内最多 1,000 条，不保存对话正文、命令和终端输出。

### 权限标记

每行的单个标记对应[动作注册表](../src/main/ai/tools/registry.ts)中的 `access`。它决定可用模式，额外的确认和条件检查由具体动作负责。

| 标记 | 注册值    | 实际处理                                                         |
| ---- | --------- | ---------------------------------------------------------------- |
| 查   | `query`   | 查状态或元数据。选择重名目标、分享地址和用户名等仍需本机交互     |
| 显   | `ui`      | 导航或调整界面。关闭窗口等操作另有保护                           |
| 连   | `connect` | 核对连接目标，必要时由用户完成身份验证和主机信任                 |
| 读   | `read`    | 限定终端、命令、目录或容器范围，按动作获取读取授权               |
| 改   | `change`  | 展示拟写入的偏好或目录变更，确认后复核并保存                     |
| 审   | `confirm` | 涉及命令、删除、断开等影响，按具体条件确认目标和范围             |
| 交   | `local`   | 使用本机控件、系统对话框、剪贴板或当前服务，敏感数据留在本机处理 |

**仅预览**（`preview`）只允许“查”。**确认执行**（`confirm`）与**任务授权**（`auto`）都保留具体动作的确认要求。任务授权在满足条件时可以省去 Docker 盘点提示，重启清单仍需确认。识别为“只分析”时仅开放查询与读取，并排除 Docker。识别为 Docker 重启时不提供自由终端输入。查询工具用法不会提升权限。

## 1. 应用、导航与窗口 `app`

以 [application.ts](../src/main/ai/tools/application.ts) 和 [application-windows.ts](../src/main/ai/tools/application-windows.ts) 为准。先用 `state` 获取引用，再定向操作主窗口、会话管理、会话编辑或独立文件窗口。

| 动作        | 对应操作                       | 参数                                                                                                                                             | 权限 | 行为和返回值                                                                                                                                   |
| ----------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `state`     | 查看版本、平台和工作区         | `include?[]`                                                                                                                                     | 查   | 默认取 `version`、`platform`。还可选 `windows`、`activeTab`、`panels`、`dialogs`、`fields`。活动标签只给连接状态，弹窗和文本框只给可操作的引用 |
| `open`      | 打开或聚焦功能入口             | `page=home / manager / editor / keys / files / settings / about / ai`、`section?`、`sessionRef?`、`groupRef?`                                    | 显   | `settings` 可指定第 9 节的分区。`editor` 可指定编辑会话或新建所属分组，两者互斥。有标签时 `home` 打开会话管理器，保留连接                      |
| `window`    | 系统窗口按钮、移动、缩放、置前 | `windowRef`、`operation=focus / minimize / maximize / restore / fullscreen / move / resize / hide / show / front / close`、`enabled?`、`bounds?` | 显   | 全屏仅主窗口并须传 `enabled`。移动传 `bounds={x,y}`，调整大小传 `bounds={width,height}`，先还原再调整。关闭辅助窗口需确认，主窗口走原生确认    |
| `dialog`    | 定位、移动或取消普通设置弹窗   | `dialogRef`、`operation=focus / move / cancel`、`position?`                                                                                      | 显   | 仅操作本任务打开的普通设置弹窗。移动须传 `position={x,y}`。保留未保存的编辑，不能代点认证或授权                                                |
| `edit`      | 普通文本框的编辑快捷键         | `fieldRef`、`operation=undo / redo / cut / copy / paste / select_all`                                                                            | 交   | 仅会话名称或选择器搜索框。剪切、复制和粘贴先确认，再由用户在 30 秒内亲自按系统快捷键。不会返回文本框或剪贴板内容                               |
| `open_link` | 从终端选区打开网页             | `linkRef`                                                                                                                                        | 交   | 使用 `terminal_view.select` 返回的链接引用。展示实际 HTTP(S) 地址，用户批准后复核选区，再交系统浏览器                                          |
| `quit`      | 退出应用                       | 无                                                                                                                                               | 交   | 返回 `requested=true` 表示已请求退出。最终由原生对话框决定，取消时保留连接                                                                     |
| `help`      | 查询工具和参数                 | `tool?`、`verb?`                                                                                                                                 | 查   | 不指定工具时返回动作标题。指定工具后可按 `verb` 筛选，返回必填字段、参数定义及权限，并请求加载该工具                                           |

移动窗口时坐标范围为 −100,000 至 100,000，调整大小时宽高范围为 1–16,384，实际边界受可用屏幕和最小尺寸限制。在 Windows 和 Linux 上，主窗口的 `hide` 会最小化窗口，保留任务栏恢复入口。

## 2. 已保存的会话 `sessions`

[会话目录](../src/main/ai/tools/catalog.ts)负责保存和查找，[选择器与登录设置](../src/main/ai/tools/catalog-views.ts)负责本机交互。默认只保存，`afterSave="connect"` 才会接续登录。用户明确要求只保存时，不接受附带连接的调用。

| 动作            | 对应操作                           | 参数                                                                                                      | 权限 | 行为和返回值                                                                                                            |
| --------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------- |
| `find`          | 最近会话、全部会话、搜索和分组过滤 | `query?`、`host?`、`port?`、`user?`、`groupRef?`、`order?=recent / saved`、`limit?`、`cursor?`、`choose?` | 查   | 默认按保存顺序。`recent` 只列成功连接过的会话。返回名称、会话与分组引用、总数及下一页游标。多项精确匹配时默认请用户选择 |
| `get`           | 查看会话详情                       | `sessionRef`、`fields?[]`                                                                                 | 查   | 默认返回名称、分组、认证类型和最近连接时间。请求 `host`、`username` 或 `user` 时先确认分享。永不返回凭据                |
| `select`        | 搜索或选中会话行                   | `windowRef?`、`sessionRef?`、`query?`                                                                     | 显   | 默认打开会话管理器，也可定位文件窗口的会话选择器。会话与搜索词互斥，选中不登录                                          |
| `refresh`       | 首页或列表重新加载                 | `windowRef?`                                                                                              | 显   | 默认刷新主窗口，也支持会话管理和独立文件窗口                                                                            |
| `create`        | 工具栏或组内新建、保存并连接       | `host`、`port?`、`name?`、`groupRef?`、`color?`、`afterSave?=stay / connect`                              | 改   | 地址只填主机名或 IP，端口 1–65535，默认 22。名称默认取地址，默认组可省略。同组同名会明确提示是否额外新建                |
| `update`        | 编辑名称、地址、端口、分组和颜色   | `sessionRef`、`patch`、`afterSave?=stay / connect`                                                        | 改   | 只更新提供的字段。主机或端口改变时清除用户名、密码、密钥关联和口令，密钥管理器中的密钥保留                              |
| `login_options` | 连接时询问、编辑密码或关联密钥     | `sessionRef`、`mode=ask / password_form / key`、`user?`、`keyRef?`                                        | 交   | `ask` 经确认清除已存凭据。其余模式先确认打开本机编辑器，用户填写并保存，最多等待 180 秒。只有 `key` 可指定密钥          |
| `move`          | 拖动排序、跨分组移动               | `sessionRefs[]`、`position=before / after / end`、`groupRef?`、`anchorRef?`                               | 改   | 按数组顺序移动。前后插入须给同目标组的锚点，移到末尾省略锚点，跨组移到末尾须指定目标组                                  |
| `delete`        | 删除一个或多个保存项               | `sessionRefs[]`                                                                                           | 审   | 展示各项及已打开标签数，多项可取消勾选。删除配置和登录信息，已连接终端及托管密钥保留，原标签无法再依赖已删除配置重连    |

- `get.fields` 可选 `name`、`host`、`port`、`user`、`username`、`groupRef`、`color`、`authType`、`createdAt`、`lastConnectedAt`，始终返回 `sessionRef`。
- `update.patch` 至少传一项，可用 `name`、`host`、`port`、`groupRef`、`color`。颜色为带 `#` 的 3、6 或 8 位十六进制，更新时 `null` 可清除。名称最多 128 字符。
- 保存与登录分别结算。若已保存但登录失败或取消，返回 `partial` 和 `saved=true`。避免再次新建。确认后若目录被其他窗口改动，应用会复核版本并阻止用旧预览覆盖新内容。

## 3. 会话分组 `groups`

[分组动作](../src/main/ai/tools/catalog-groups.ts)和会话目录共用确认及事务校验。`groups.list` 与 `sessions.find` 每页默认 20 项，`limit` 为 1–50，`cursor` 为 0–1,000,000 的偏移量。`choose=true` 在多项匹配时只分享本机选择的一项，候选超过 50 项须先缩小范围。

| 动作     | 对应操作                     | 参数                                                       | 权限 | 行为和返回值                                                                            |
| -------- | ---------------------------- | ---------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------- |
| `list`   | 查看分组顺序、会话数和默认组 | `query?`、`includeCounts?`、`limit?`、`cursor?`、`choose?` | 查   | 按名称过滤，返回 `groupRef`、名称和 `isDefault`。按需附带会话数，精确重名时默认提示选择 |
| `create` | 新建分组                     | `name`                                                     | 改   | 在末尾创建，返回分组引用。同名时返回已有候选并停止创建                                  |
| `rename` | 重命名分组或默认组           | `groupRef`、`name`                                         | 改   | 保留原关联。与其他组重名时拒绝，名称最多 128 字符                                       |
| `move`   | 拖动分组到另一组前后         | `groupRef`、`anchorRef`、`position=before / after`         | 改   | 默认组固定在首位，不允许移动到自身                                                      |
| `expand` | 展开或折叠多组               | `groupRefs[]`、`expanded`、`windowRef?`                    | 显   | 默认打开会话管理器，也可作用于文件窗口的会话选择器                                      |
| `delete` | 删除分组                     | `groupRef`                                                 | 审   | 确认受影响的会话数后移回默认组，保留全部会话。默认组不能删除                            |

## 4. 登录、连接与标签 `tabs`

[标签动作](../src/main/ai/tools/tabs.ts)复用[连接协调器](../src/main/services/connection-coordinator.ts)。当前任务已选定或确认目标，或用户明确要求连接且唯一点名目标时，可以直接发起登录。其他情况先核对目标，明确禁止连接时不会登录。身份、密码、密钥选择和主机信任仍由原界面处理。

| 动作          | 对应操作                 | 参数                                                                                         | 权限 | 行为和返回值                                                                                                                         |
| ------------- | ------------------------ | -------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `list`        | 列出活动、后台和断线标签 | `sessionRef?`、`status?=connected / connecting / reconnecting / disconnected`、`activeOnly?` | 查   | 返回总数及最多 50 个标签。包含 `tabRef`、标题、状态和激活标记，按实际绑定提供 `sessionRef` 和就绪的 `terminalRef`                    |
| `new`         | 点击加号或新建标签快捷键 | 无                                                                                           | 显   | 有保存项时打开会话管理器，否则打开新建会话窗口                                                                                       |
| `open`        | 登录指定服务器并显示终端 | `sessionRef`、`mode?=new / reuse_idle`、`focus?`、`wait?`                                    | 连   | 默认新建、聚焦并等待就绪。`reuse_idle` 只复用唯一空闲的任务终端。异步新建传 `wait=false`，用返回的 `attemptRef` 取消或用 `list` 核对 |
| `activate`    | 切换标签                 | `tabRef`                                                                                     | 显   | 改变可见标签，已绑定的任务不会因此改投其他连接                                                                                       |
| `move`        | 拖动标签调整顺序         | `tabRef`、`anchorRef`、`position=before / after`                                             | 显   | 使用两个不同的标签引用，保留终端与滚屏                                                                                               |
| `reconnect`   | 重连断线标签             | `tabRef`                                                                                     | 连   | 仅适用于已断开的标签。保留标签，成功后换发终端引用，旧连接授权不转移                                                                 |
| `cancel_open` | 取消异步登录             | `attemptRef`                                                                                 | 显   | 只能取消当前任务仍待完成的登录。任务结束也会取消未完成的异步连接                                                                     |
| `close`       | 断开并关闭标签           | `tabRefs[]`                                                                                  | 审   | 只接受已连接或已断开的标签。整批核对后断开相关 SSH 和文件传输，丢弃滚屏，保留会话配置                                                |

新建连接完成后检查 `automated`。若为 `false`，说明已经进入普通终端，可继续人工操作。自动提交命令和 Docker 操作要求就绪的 Bash 任务终端。

## 5. 终端内容、检索和显示 `terminal_view`

[终端工具](../src/main/ai/tools/terminal.ts)将读取、搜索和等待分开。[选区与显示动作](../src/main/ai/tools/terminal-extra.ts)操作本机 xterm。每个任务只能绑定一个运行中的终端，目标取自真实连接和标签，不能靠当前焦点或标题猜测。敏感提示、全屏交互程序或失效游标会限制读屏。

| 动作     | 对应操作                                           | 参数                                                                                                                                   | 权限 | 行为和返回值                                                                                                                          |
| -------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `status` | 查看连接、网速、GPU、选区及输入状态                | `terminalRef`、`include?[]`                                                                                                            | 查   | `canInput` 表示当前可接受任务输入。`network` 为应用汇总速率。有效选区可附引用，不返回选区文本                                         |
| `read`   | 读取当前屏、末尾、选区、指定行、新增内容或命令输出 | `terminalRef`、`source=screen / tail / selection / range / since / command`、`lines?`、`range?`、`cursor?`、`commandRef?`、`maxBytes?` | 读   | 非空快照先在本机过滤、预览，批准后只分享这一份。返回文本、来源、截断标记，适用时附起止行和游标                                        |
| `search` | 打开或关闭搜索、上一个、下一个                     | `terminalRef`、`query?`、`direction?=first / next / previous / close`、`limit?`、`reveal?`                                             | 读   | 除关闭外须传搜索词并确认。只回传数量、索引与位置。`limit` 默认 10，范围 1–50。默认定位匹配行，`reveal=false` 只检索                   |
| `wait`   | 等待命令结束、新输出或目标文字                     | `terminalRef`、`until=command_end / new_output / text`、`commandRef?`、`cursor?`、`text?`、`timeoutMs?`                                | 读   | `command_end` 要求命令引用，沿用该命令的分享决定。另两种需确认，只返回是否匹配和游标，`text` 须传文字。默认 15 秒，可设 1–60,000 毫秒 |
| `scroll` | 滚动到顶部、底部、行号或相对位置                   | `terminalRef`、`to=top / bottom / line / relative`、`value?`                                                                           | 显   | 只有行号或相对滚动传 `value`，绝对值最多 1,000,000。返回实际视窗行，不向服务器发键                                                    |
| `select` | 引用当前选区、选中行、全选或取消选择               | `terminalRef`、`mode=current / range / all / clear`、`range?`                                                                          | 显   | 仅 `range` 模式需要起止行。返回 `selectionRef`、`textRef`，有效网页选区还有 `linkRef`。只给引用，改变选区后需重新获取                 |
| `copy`   | 复制终端选区                                       | `terminalRef`、`selectionRef`                                                                                                          | 交   | 本机预览确认并复核选区后写入剪贴板，模型仅获知处理结果                                                                                |
| `clear`  | 清除本地滚屏                                       | `terminalRef`                                                                                                                          | 审   | 确认后保留当前行，清除历史、选区、旧游标与检索状态。不会运行远端命令                                                                  |
| `retry`  | 重试 GPU 或终端渲染                                | `tabRef`、`component=gpu / renderer`                                                                                                   | 显   | 用标签引用定位当前已连接的活动标签，仅在相应恢复入口可用时重试                                                                        |

- `status.include` 可选 `status`、`encoding`、`protocol`、`canInput`、`rows`、`cols`、`active`、`gpu`、`buffer`、`network`、`sensitive`、`hasSelection`、`shellState`。选区引用仅在当前状态能提供时可取。
- `read` 的 `tail` 默认 80 行，`screen` 默认取当前视窗，`lines` 为 1–500。`range={start,end}` 按本次连接的物理行从 1 计数，包含两端，单次读区间最多 1,000 行。`since` 需要此前的 `cursor`，`command` 需要本任务内已有退出结果的 `commandRef`。`maxBytes` 为 1–16,384 字节。
- `search.query` 和 `wait.text` 最多 160 字符。文字匹配、收到新输出、等待超时均不能证明命令成功。判断执行结果需核对命令回执和退出码。

## 6. 终端键入和命令执行 `terminal_input`

[输入目标校验](../src/main/ai/tools/terminal-target.ts)会复核连接、标签、普通缓冲区与交互状态。`run` 和 `type` 要求非空单行，最多 4,095 个 UTF-8 字节，拒绝控制字符或识别出的敏感内容。审批时切换标签、人工接管或目标失效会阻止继续提交。

| 动作        | 对应操作                         | 参数                                                                | 权限 | 行为和返回值                                                                                                                                                           |
| ----------- | -------------------------------- | ------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`       | 在可见 Bash 任务终端提交一行命令 | `terminalRef`、`command`、`wait?`、`timeoutMs?`、`outputLimit?`     | 审   | 用户核对目标和命令后只提交一次。默认等待退出，只给状态，可勾选分享有限输出。`wait=false` 返回执行中的 `commandRef`，可在本任务内等待或中断                             |
| `type`      | 仅填入文字                       | `terminalRef`、`text`                                               | 审   | 确认后填入并交还用户，不发回车，返回 `submitted=false`                                                                                                                 |
| `key`       | 方向键、补全、退出、历史搜索     | `terminalRef`、`key`、`count?`                                      | 审   | 支持 `ArrowUp / ArrowDown / ArrowLeft / ArrowRight / Tab / Escape / Ctrl+R`。默认 1 次，只有方向键可重复，最多 10 次。`Enter` 虽在枚举中，执行器会拒绝，需用户手动提交 |
| `paste`     | 粘贴本机剪贴板或当前选区         | `terminalRef`、`source=local_clipboard / approved_text`、`textRef?` | 交   | 选区方式须传同终端的 `textRef`。剪贴板方式先获准读取。两种都在本机核对原文，最多 1 MiB，确认后粘贴并交还用户                                                           |
| `interrupt` | 请求中断正在执行的命令           | `terminalRef`、`commandRef`                                         | 审   | 确认命令仍在当前终端执行后发送一次 Ctrl+C。后续需再检查退出结果，不能据此报告命令已经终止                                                                              |

`run.timeoutMs` 默认 60,000，范围 100–600,000 毫秒。`outputLimit` 默认 16,384，范围 1–16,384 字节。停止助手、终端接管和向远端发送中断是不同操作。超时、断线或退出结果未知时不要自动重发。

## 7. 文件管理和传输 `sftp`

[文件窗口](../src/main/ai/tools/sftp-windows.ts)与[目录操作](../src/main/ai/tools/sftp.ts)共用 `fileRef`，绑定窗口、连接、SFTP 通道与文件视图。再次打开同一连接时使用最新引用。路径参数只指远端，支持当前目录相对路径、绝对路径和 `~`，最长 4,096 字符。返回上一级用 `navigate` 的 `parent`，不接受路径中的 `..`。模型不能指定任意本地路径。

| 动作          | 对应操作                         | 参数                                                                  | 权限 | 行为和返回值                                                                                                                                |
| ------------- | -------------------------------- | --------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`        | 打开停靠面板或独立文件窗口       | `mode=window / dock`、`sessionRef?`、`terminalRef?`、`path?`、`wait?` | 连   | `dock` 须传 `terminalRef`，不能传 `sessionRef` 或 `wait`。`window` 可传 `sessionRef` 单独登录，不开 Shell。就绪后返回 `fileRef`、模式与路径 |
| `switch`      | 独立窗口切换会话                 | `fileRef`、`sessionRef?`                                              | 审   | 确认后断开当前文件连接，提示传输中断风险。不给目标则返回会话选择器，保留 SSH 终端                                                           |
| `cancel_open` | 取消独立文件窗口的异步登录       | `attemptRef`                                                          | 显   | 仅撤销本任务未完成的文件登录                                                                                                                |
| `list`        | 浏览目录、刷新列表、查看条目属性 | `fileRef`、`path?`、`refresh?`、`limit?`、`cursor?`                   | 读   | 非空页逐页预览确认。返回 `entryRef`、名称、类型、大小、修改时间、总数和按需提供的下一页游标。不会读取文件正文                               |
| `navigate`    | 进入目录、上级、根目录或主目录   | `fileRef`、`to=path / parent / root / home`、`path?`                  | 读   | 仅 `to=path` 时传路径。返回实际路径和文件视图引用，切换目录后要重新获取条目引用                                                             |
| `resize`      | 拖动停靠分栏                     | `fileRef`、`width`                                                    | 显   | 仅适用于停靠面板。输入 1–8,192 像素，按实际可用空间调整，返回最终宽度                                                                       |
| `mkdir`       | 新建远端目录                     | `fileRef`、`parent`、`name`                                           | 审   | 名称为单个路径段，最多 255 字符。确认完整路径后复查，不覆盖已有项，成功后刷新                                                               |
| `upload`      | 选择并上传本地文件               | `fileRef`、`destination`、`selectionRef?`、`selectOnly?`、`wait?`     | 交   | 用户在系统选择器选取最多 50 个普通文件，确认新建或覆盖清单，可取消勾选。`selectOnly=true` 只选择，不能同时传 `selectionRef` 或 `wait`       |
| `download`    | 下载单个普通文件                 | `fileRef`、`entryRef`、`wait?`                                        | 交   | 用户选择保存位置并确认新建或覆盖。先下载到同目录临时文件，完成后复核再交付                                                                  |
| `progress`    | 查看传输进度                     | `fileRef`、`transferRef?`                                             | 查   | 查询该连接最近一次传输，返回方向、字节数、百分比、项数与状态。无记录时返回 `idle`，过期传输引用会被拒绝                                     |
| `delete`      | 删除远端普通文件或空目录         | `fileRef`、`entryRefs[]`                                              | 审   | 最多 20 项，可剔除目标。整批核验后再逐项检查，发生失败或不确定结果时停止并报告。不会递归删除                                                |
| `close`       | 临时收起或彻底关闭               | `fileRef`、`mode=hide / close`                                        | 审   | `hide` 直接收起，保留连接和目录。`close` 先确认再释放对应文件连接，可能中断传输，不关闭 SSH 终端                                            |

- 独立窗口未指定会话时不能带 `path` 或 `wait`，会显示选择器或返回现有视图。指定新登录且 `wait=false` 时先返回 `attemptRef`。就绪后再对同一目标执行 `open` 获取文件引用。取消或任务结束会终止尚未完成的登录。
- `list` 默认每页 20 项，`limit` 为 1–50，`cursor` 为 0–1,000,000。单页还受约 12 KiB 的内容预算限制。`refresh=true` 可刷新当前目录的界面。分享范围以确认卡所列条目为准。
- [上传与下载](../src/main/ai/tools/sftp-transfers.ts)默认等待完成，`wait=false` 时返回 `transferRef`。同一文件连接一次只执行一项传输任务。预选的 `selectionRef` 仅限本任务、同一视图与同一目标目录使用一次，和终端选区不能通用。

## 8. 密钥管理器 `keys`

[登录密钥工具](../src/main/ai/tools/keys.ts)只处理用户的 SSH 登录密钥。主机密钥信任仍由连接验证流程负责。密钥名称最多 128 字符，模型不接收私钥、口令或本机文件路径。

| 动作         | 对应操作               | 参数                                     | 权限 | 行为和返回值                                                                                           |
| ------------ | ---------------------- | ---------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------ |
| `list`       | 查找密钥及引用情况     | `query?`、`keyRef?`、`includeUsage?`     | 查   | 返回总数和最多 50 项，包含 `keyRef`、名称、算法、时间、公钥能否导出，可附关联会话数                    |
| `generate`   | 生成密钥并提示导出公钥 | `name`、`algorithm=ED25519 / RSA`        | 审   | 确认后在本机生成并加密保存私钥，再选择公钥保存位置。取消导出仍保留已生成的密钥，导出失败返回 `partial` |
| `import`     | 从本机导入私钥         | `name?`                                  | 交   | 确认后打开系统文件选择器，未指定名称时使用“已导入的密钥”，不向模型披露文件名                           |
| `rename`     | 重命名密钥             | `keyRef`、`name`                         | 改   | 核对新旧名称，确认后保留现有会话关联                                                                   |
| `public_key` | 下载或复制公钥         | `keyRef`、`destination=file / clipboard` | 交   | 确认后另存为或替换本机剪贴板，工具仅报告操作结果                                                       |
| `delete`     | 删除一个或多个密钥     | `keyRefs[]`                              | 审   | 任一密钥仍被会话引用时拒绝整批。其余经清单勾选、复核后删除所选密钥及私钥                               |

## 9. 应用偏好与 AI 配置 `settings`

[偏好设置动作](../src/main/ai/tools/application-settings.ts)只保存普通偏好。AI 协议、服务地址、模型、推理等级、密钥和任务模式由用户在 `app.open` 的 `page=settings`、`section=ai` 页面管理。

| 动作          | 对应操作               | 参数                                                                    | 权限 | 行为和返回值                                                                                                                                    |
| ------------- | ---------------------- | ----------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`        | 查看应用设置和版本     | `section?=appearance / terminal / connection / ai / about`、`fields?[]` | 查   | 默认合并所有分区，可取最多 16 个字段。AI 分区仅返回 `enabled`、`protocol`、`model`、`reasoning`、`mode`，不含端点和密钥。关于分区返回 `version` |
| `preview`     | 预览一组偏好           | `patch`                                                                 | 显   | 有变更时返回 `draftRef` 和 `changes`，仅主题、字号和光标闪烁即时预览。已有草稿或设置窗口忙时拒绝覆盖                                            |
| `save`        | 保存一个或多个偏好     | `draftRef?`、`patch?`                                                   | 改   | 两者必须且只能传一个。确认差异后复核被修改的字段，再写入设置。减少滚屏行数会提示可能丢失历史内容                                                |
| `cancel`      | 取消并还原预览         | `draftRef`                                                              | 显   | 仅还原与该引用匹配的活动草稿，不放弃用户的手动编辑                                                                                              |
| `cycle_theme` | 点击标题栏循环切换主题 | 无                                                                      | 改   | 确认后按 `light → dark → cyberpunk → sakura` 循环切换并保存                                                                                     |
| `test_ai`     | 测试当前模型连接       | 无                                                                      | 交   | 说明可能产生的费用，用户批准后向当前服务发送合成测试内容，最多三次请求，返回文本、工具和推理支持情况及可能的提示                                |

`patch` 至少包含一项。外观分区支持 `theme` 和 `rememberWindowSize`。终端分区支持 `fontSize`（10–24）、`scrollback`（1,000–100,000 行）和 `cursorBlink`。连接分区支持 `connectionTimeout`（5–60 秒）和 `keepaliveInterval`（10–120 秒），从下次连接生效。设置工具的 `preview` 会改变界面，需要允许界面操作的任务模式。

## 10. Docker 容器盘点、重启与复核 `docker`

[Docker 专项工具](../src/main/ai/tools/docker.ts)借助远端服务器上的可见 Bash 任务终端，通过 Docker CLI 查询该服务器的本地 Unix 套接字。上下文指向另一个远程端点、终端被接管、容器身份改变或结果无法核实时，会中止相应操作。用户能在终端看见实际命令。

| 动作      | 对应操作                 | 参数                                                                   | 权限 | 行为和返回值                                                                                                                                                          |
| --------- | ------------------------ | ---------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`    | 盘点容器并生成清单       | `terminalRef`、`scope?=running / all`、`names?[]`                      | 读   | 默认列运行中的容器，按名称精确过滤，过滤后最多 50 项。返回 `snapshotRef`、容器引用、名称、状态、跳过和未找到的项。完整 ID 和引擎端点保留在本机                        |
| `restart` | 确认清单后逐个重启       | `snapshotRef`、`containerRefs[]`、`strategy?=serial`、`stopOnFailure?` | 审   | 仅接受同一清单里正在运行的容器。用户核对命令并可取消勾选。按原清单顺序串行执行，每个容器都复核。默认遇失败即停，明确设为 `false` 可在确定失败时继续，结果未知始终停止 |
| `verify`  | 复核已提交容器的重启结果 | `snapshotRef`、`terminalRef?`、`containerRefs?[]`、`timeoutMs?`        | 读   | 默认检查本清单已提交项，指定未执行项时标记跳过。重新连接同一目标后可传新终端引用。单项健康检查默认等待 30 秒，范围 1–60,000 毫秒。绝不会重启容器                      |

1. **盘点授权。** 通常需确认本次读取。任务授权模式下，用户明确提及容器或 Docker，且终端已在本任务中获准使用或由用户指定时，可直接盘点。同任务同连接可复用盘点授权。
2. **清单确认。** 每个对话最多保留 8 份清单，每份在 10 分钟内只能用于一次重启。即使 `scope=all`，已停止、暂停和正在重启的容器也不可选作重启目标。确认后先复核整批，再逐项检查上下文、引擎、容器标识、名称和启动时间。
3. **报告结果。** [复核逻辑](../src/main/ai/tools/docker-engine.ts)检查新的启动时间、运行状态和健康检查。未配置健康检查时只能说明容器重新运行，不能推断业务健康。中断或断线后沿用原清单做 `verify`，不重复发送重启请求。

## 11. 容易遗漏的入口和边界

| 手动入口                                                           | 统一映射及结果                                                                                                                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 首页最近卡片、会话管理双击、回车、右键“连接”、选中后点连接         | `sessions.find` 获取引用，`sessions.select` 只定位界面，`tabs.open` 负责登录。最近会话按成功连接时间更新                                    |
| 分组右键新建、工具栏新建、编辑后保存并连接                         | `sessions.create` 或 `sessions.update`。选定分组并传 `afterSave="connect"`，保存和登录的结果分别报告                                        |
| 登录用户名、密码或密钥切换、记住用户名、密码、密钥或口令、认证重试 | `tabs.open / reconnect` 或 `sftp.open / switch` 暂停等待登录界面处理。预先编辑已存登录方式用 `sessions.login_options`                       |
| 首次信任、主机重装后指纹变化、不同密钥类型、拒绝、超时             | 沿用主进程验证和主机密钥弹窗，用户核对后决定。工具不能替用户接受或修改 `known_hosts`                                                        |
| 默认组改名、删除非空分组、跨组拖动、选择器折叠                     | `groups.rename / delete / expand` 和 `sessions.move`。删除非默认组后，已有会话回到默认组                                                    |
| 终端右键、Cmd/Ctrl 组合键、搜索框回车和 Esc                        | `terminal_view` 负责选区、检索、复制和清屏。`terminal_input` 负责粘贴、输入和命令中断。手动复制选区与请求中断分别处理，工具没有全局按键接口 |
| 窗口位置记忆、全屏、主题、字号和光标                               | `app.window` 操作当前窗口，`settings` 管理偏好。终端渲染设置保存后应用，连接超时和保活从下次连接生效                                        |
| 独立文件窗口切换会话、停靠面板关闭、Esc、拖动分栏                  | `sftp.switch / close / resize` 使用目标文件视图。切换 AI 与文件面板的可见性时保留文件连接                                                   |
| 密钥生成、导入、下载或复制公钥、重命名和删除                       | `keys` 调用本机密钥管理能力。私钥、口令、系统密钥库授权和文件选择留在本机                                                                   |
| 登录失败、设置取消、关标签、退出应用、系统弹窗                     | 处理各动作返回的失败、取消或已请求状态。系统权限提示、跨应用控制和开发者工具不开放给模型                                                    |
| 管理助手自身                                                       | 开始、暂停、继续、停止、接管、确认与任务模式由用户控制。工具不能批准自己、重定向模型服务、修改模型密钥或删除审计记录                        |

## 12. 如何控制工具数量

1. **按对象合并参数。** 读取 20 行和 100 行共用 `terminal_view.read`。移动一个会话和按顺序移动一批会话都用 `sessions.move`。
2. **按任务提供工具。** [工具选择逻辑](../src/main/ai/tool-selection.ts)结合请求和前次引用调整每轮声明。以“登录后重启容器”为例，应用先提供查找会话的能力，取得目标后提供连接，再提供容器动作。缺少类别时用 `app.help` 并传 `tool` 查询。
3. **每次只提交一个动作。** 模型看到的是该工具当前动作的合并参数表，主进程再按单个动作严格校验。`INVALID_ARGUMENT` 表示参数不符，已知动作会附必填项和字段定义。`BINDING_EXPIRED` 表示目标已变更，应重新取得引用并核对。
4. **批量按实际影响确认。** 会话移动和标签关闭按整份列表确认。会话或文件删除、上传及容器重启可在批量清单中排除目标。新增目标必须重新核对。

### 三组调用示意

以下 JSON 用 `tool` 标注工具名，`args` 才是传给该工具的参数。数组表示按时间排列的调用记录，不可整批提交。示例引用是占位符，实际调用必须等上一步返回有效引用。

**登录指定服务器并重启运行中的容器。** 仅在唯一目标被确认、任务终端可用、容器清单已经核对时继续。`restart` 已逐项复核，结果明确时无需再调用 `verify`。

```json
[
  { "tool": "sessions", "args": { "action": "find", "query": "杭州测试机", "choose": true } },
  { "tool": "tabs", "args": { "action": "open", "sessionRef": "session_demo" } },
  {
    "tool": "docker",
    "args": { "action": "list", "terminalRef": "terminal_demo", "scope": "running" }
  },
  {
    "tool": "docker",
    "args": {
      "action": "restart",
      "snapshotRef": "snapshot_demo",
      "containerRefs": ["c_api", "c_web"],
      "strategy": "serial"
    }
  }
]
```

**只读分析当前终端。** 先获取活动标签中的终端引用，读屏前由用户确认分享内容。检索只返回匹配数量和位置。

```json
[
  { "tool": "tabs", "args": { "action": "list", "activeOnly": true, "status": "connected" } },
  {
    "tool": "terminal_view",
    "args": { "action": "read", "terminalRef": "terminal_demo", "source": "tail", "lines": 50 }
  },
  {
    "tool": "terminal_view",
    "args": {
      "action": "search",
      "terminalRef": "terminal_demo",
      "query": "error",
      "limit": 3,
      "reveal": false
    }
  }
]
```

**在指定组内创建会话并连接。** 名称和地址是新建动作的顶层参数，修改已有配置时才用 `patch`。

```json
[
  { "tool": "groups", "args": { "action": "list", "query": "测试组" } },
  {
    "tool": "sessions",
    "args": {
      "action": "create",
      "name": "杭州测试机",
      "host": "192.0.2.10",
      "port": 2222,
      "groupRef": "group_demo",
      "afterSave": "connect"
    }
  }
]
```

## 13. 如何维护目录

- 新增按钮、菜单、快捷键或拖拽动作时，先判断能否映射到已有业务动作。明确哪些步骤由用户在本机完成。
- 注册或修改动作时，同步维护顶部总表、分组详情、参数示例及相应执行器测试。工具名、动作名、权限和参数定义以[主进程注册表](../src/main/ai/tools/registry.ts)及各工具实现为准。
- 运行 `npm test -- src/main/ai/tools/coverage.test.ts`。[目录断言](../src/main/ai/tools/coverage.test.ts)会比对总表、注册表和模型声明的动作集合，并检查权限声明、额外字段、缺少必填项以及预览和受限任务的工具范围。参数组合、取消、目标变化和实际界面行为还要由对应工具测试和[桌面回环验收](../tools/ai-smoke/README.md)覆盖。
