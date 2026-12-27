import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import type { ConnectionSummary, StoredGroup } from '../../../shared/store'
import type { ConnectionMetadata } from '../../services/store.service'
import {
  approve,
  catalog,
  choose,
  expired,
  groupName,
  invalid,
  label,
  localLabel,
  ref,
  sessionLabel,
  validLabel,
  type Catalog,
  type CatalogAccess
} from './catalog-common'
import { groupTools } from './catalog-groups'
import { excludesLogin, listTabs } from './tabs'
import {
  choice,
  fail,
  flag,
  integer,
  list,
  object,
  ok,
  str,
  type ActionContext,
  type ActionResult,
  type Args,
  type ToolGroups
} from './registry'

const host = { ...str(253), description: '主机 IP 或域名，不含用户名和端口。' }
const port = { ...integer(1, 65535), description: 'SSH 端口号。' }
const color = { type: 'string', pattern: '^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$' }
const afterSave = choice('stay', 'connect')
const metadata = {
  name: { ...label, description: '会话显示名称。用户指定名称时必须逐字填写，不能用地址替代。' },
  host,
  port,
  groupRef: ref,
  color
}
const detailFields = [
  'name',
  'host',
  'port',
  'user',
  'username',
  'groupRef',
  'color',
  'authType',
  'createdAt',
  'lastConnectedAt'
]

/** SSH 目标只接受单个主机名或 IP。端口、用户和密钥分开处理。 */
function hostName(value: string): string | undefined {
  let name = value.trim()
  if (name.startsWith('[') && name.endsWith(']') && isIP(name.slice(1, -1)) === 6)
    name = name.slice(1, -1)
  if (isIP(name)) return name
  if (!validLabel(name) || /[\s/:\\@?#,%*!|]/u.test(name)) return
  const ascii = domainToASCII(name).replace(/\.$/, '')
  return ascii.length <= 253 &&
    ascii
      .split('.')
      .every((part) => /^[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?$/.test(part))
    ? name
    : undefined
}

function summary(ctx: ActionContext, session: ConnectionSummary): Args {
  return {
    sessionRef: ctx.refs.bind('session', session.id),
    name: localLabel(session.name),
    groupRef: ctx.refs.bind('group', session.groupId ?? 'default')
  }
}

function resolveGroup(ctx: ActionContext, data: Catalog, ref: unknown): StoredGroup | undefined {
  const id = ctx.refs.resolve('group', ref)
  return data.groups.find((g) => g.id === id)
}

function resolveSession(
  ctx: ActionContext,
  data: Catalog,
  ref: unknown
): ConnectionSummary | undefined {
  const id = ctx.refs.resolve('session', ref)
  return data.sessions.find((s) => s.id === id)
}

function resolveList(
  ctx: ActionContext,
  data: Catalog,
  refs: unknown
): ConnectionSummary[] | undefined {
  if (!Array.isArray(refs) || !refs.length) return
  const found = refs.map((item) => resolveSession(ctx, data, item)).filter((s) => s !== undefined)
  if (new Set(found).size === refs.length) return found
  return
}

async function find(access: CatalogAccess, ctx: ActionContext, args: Args): Promise<ActionResult> {
  const data = catalog(access.store)
  const group = args.groupRef === undefined ? undefined : resolveGroup(ctx, data, args.groupRef)
  if (args.groupRef !== undefined && !group) return expired()
  const q = String(args.query ?? '')
    .trim()
    .toLowerCase()
  const address = String(args.host ?? '')
    .trim()
    .toLowerCase()
  const names = new Map(data.groups.map((g) => [g.id, g.name]))
  let sessions = data.sessions.filter(
    (s) =>
      (!group || s.groupId === group.id) &&
      (!address || s.host.toLowerCase() === address) &&
      (args.port === undefined || s.port === args.port) &&
      (args.user === undefined || s.username === args.user) &&
      (args.order !== 'recent' || s.lastConnectedAt !== undefined) &&
      (!q ||
        [s.name, s.host, s.username, String(s.port), names.get(s.groupId ?? 'default')].some((v) =>
          v?.toLowerCase().includes(q)
        ))
  )
  if (args.order === 'recent') sessions.sort((a, b) => b.lastConnectedAt! - a.lastConnectedAt!)
  const exact = sessions.filter(
    (s) => q && (s.name.toLowerCase() === q || s.host.toLowerCase() === q)
  )
  let offset = Number(args.cursor ?? 0)
  if (
    sessions.length > 1 &&
    (args.choose === true || (args.choose === undefined && (exact.length > 1 || address)))
  ) {
    const candidates = args.choose === true || exact.length < 2 ? sessions : exact
    if (candidates.length > 50)
      return fail('匹配到太多会话，请用分组、端口或用户名缩小范围', 'TARGET_AMBIGUOUS')
    const picked = await choose(
      ctx,
      '选择会话',
      candidates,
      (s) => sessionLabel(data, s),
      '匹配到多个会话，请核对地址和用户。选定后本次任务可以登录该会话。'
    )
    if (!picked || data.revision !== access.store.catalogRevision()) return expired()
    ctx.authorize('session', picked.id)
    sessions = [picked]
    offset = 0
  }
  const end = offset + Number(args.limit ?? 20)
  return ok('找到 ' + sessions.length + ' 个会话', {
    sessions: sessions.slice(offset, end).map((s) => summary(ctx, s)),
    total: sessions.length,
    ...(end < sessions.length ? { nextCursor: end } : {})
  })
}

async function get(access: CatalogAccess, ctx: ActionContext, args: Args): Promise<ActionResult> {
  const data = catalog(access.store)
  const session = resolveSession(ctx, data, args.sessionRef)
  if (!session) return expired()
  const fields = (args.fields ?? ['name', 'groupRef', 'authType', 'lastConnectedAt']) as string[]
  if (fields.some((field) => ['host', 'username', 'user'].includes(field))) {
    await ctx.ask({
      kind: 'approve',
      title: '分享会话信息',
      description: '允许将所选会话的以下字段发送给模型服务？',
      detail: sessionLabel(data, session) + '\n' + fields.join('、'),
      confirmText: '允许本次读取'
    })
    await ctx.checkpoint()
    ctx.signal.throwIfAborted()
    if (access.store.catalogRevision() !== data.revision) return expired()
  }
  const values: Args = {
    ...summary(ctx, session),
    host: session.host,
    port: session.port,
    user: session.username,
    username: session.username,
    color: session.color,
    authType: session.authType,
    createdAt: session.createdAt,
    lastConnectedAt: session.lastConnectedAt
  }
  return ok(
    '已读取会话信息',
    Object.fromEntries(['sessionRef', ...fields].map((field) => [field, values[field] ?? null]))
  )
}

/** 保存与登录是两步。登录取消、超时、认证失败都不能导致再次创建或改写配置。 */
async function saved(
  access: CatalogAccess,
  ctx: ActionContext,
  session: ConnectionSummary,
  shouldConnect: boolean
): Promise<ActionResult> {
  if (!shouldConnect) return ok('已保存会话', summary(ctx, session))
  let result: ActionResult
  try {
    ctx.signal.throwIfAborted()
    ctx.authorize('session', session.id)
    result = await access.connect(ctx, session.id)
  } catch {
    result = fail('未能完成连接')
  }
  // 登录时用户可能选择记住新的用户名。重新绑定，以实际保存的配置为准。
  const current = access.store.getConnectionSummary(session.id)
  return {
    ...result,
    status: result.status === 'ok' ? 'ok' : 'partial',
    summary: '会话已保存。' + result.summary,
    data: { ...(result.data as Args), saved: true, ...(current ? summary(ctx, current) : {}) }
  }
}

async function save(access: CatalogAccess, ctx: ActionContext, args: Args): Promise<ActionResult> {
  const data = catalog(access.store)
  const editing = args.action === 'update'
  const original = editing ? resolveSession(ctx, data, args.sessionRef) : undefined
  if (editing && !original) return expired()
  const patch = (editing ? args.patch : args) as Args
  const groupId =
    patch.groupRef === undefined
      ? (original?.groupId ?? 'default')
      : resolveGroup(ctx, data, patch.groupRef)?.id
  if (!groupId) return expired()
  const targetHost = patch.host === undefined ? original?.host : hostName(String(patch.host))
  if (!targetHost) return invalid('请提供单独的主机名或 IP 地址，用户名与端口需分开填写')
  const name = String(patch.name ?? original?.name ?? targetHost).trim()
  if (!validLabel(name)) return invalid('会话名称不能为空或含控制字符')
  const next: ConnectionMetadata = {
    host: targetHost,
    name,
    groupId,
    port: Number(patch.port ?? original?.port ?? 22),
    color:
      patch.color === null ? undefined : ((patch.color as string | undefined) ?? original?.color)
  }
  const reset =
    original &&
    (original.host.toLowerCase() !== next.host.toLowerCase() || original.port !== next.port)
  const changes: string[] = []
  for (const [field, label] of [
    ['name', '会话'],
    ['host', '地址'],
    ['port', '端口'],
    ['groupId', '分组'],
    ['color', '标识色']
  ] as const) {
    if (original?.[field] === next[field]) continue
    const show = (s: ConnectionMetadata): string =>
      field === 'groupId' ? groupName(data, s.groupId) : localLabel(String(s[field] ?? '无'))
    changes.push(label + '　' + (original ? show(original) + ' → ' : '') + show(next))
  }
  const connect = args.afterSave === 'connect'
  if (connect && excludesLogin(ctx.prompt))
    return invalid('用户要求只保存，未写入或连接。请省略 afterSave。')
  if (original && !changes.length && !connect) return ok('会话信息未变化', summary(ctx, original))
  const duplicate =
    !original && data.sessions.some((s) => s.name === name && s.groupId === next.groupId)
  const details = [
    original ? sessionLabel(data, original) : '',
    ...changes,
    duplicate ? '此分组已有同名会话。确认后将额外新建一条。' : '',
    reset
      ? '地址或端口已变化。清除已记住的用户名、密码、密钥关联与口令，新地址需重新登录。密钥管理器中的密钥保持不变。'
      : ''
  ].filter(Boolean)
  const id = original?.id ?? randomUUID()
  let savedRevision = ''
  const issue = await approve(
    access,
    ctx,
    data,
    {
      kind: 'approve',
      title: editing ? '编辑会话' : '新建会话',
      description: connect ? '保存后将立即连接所示服务器。' : '请确认以下会话信息。',
      detail: details.join('\n'),
      confirmText: connect ? '保存并连接' : '保存'
    },
    () => {
      if (original) {
        if (changes.length) access.store.updateConnectionMetadata(id, next)
      } else {
        access.store.saveConnection({
          ...next,
          id,
          username: '',
          authType: 'password',
          createdAt: Date.now()
        })
      }
      savedRevision = access.store.catalogRevision()
    }
  )
  if (issue) return issue
  if (reset) ctx.refs.revoke('session', id)
  // 广播保存结果后，被其它窗口改写的目标不能继承这次「保存并连接」的授权。
  if (access.store.catalogRevision() !== savedRevision) {
    return {
      status: 'partial',
      summary: '已保存，但目录随后发生变更。请重新核对目标。',
      data: { saved: true },
      errorCode: 'BINDING_EXPIRED'
    }
  }
  const updated = access.store.getConnectionSummary(id)
  if (!updated) return expired()
  return saved(access, ctx, updated, connect)
}

async function move(access: CatalogAccess, ctx: ActionContext, args: Args): Promise<ActionResult> {
  const data = catalog(access.store)
  const sessions = resolveList(ctx, data, args.sessionRefs)
  if (!sessions) return expired()
  const end = args.position === 'end'
  if (end !== (args.anchorRef === undefined))
    return invalid('移至末尾时省略锚点，前移或后移必须指定锚点')
  const anchor = end ? undefined : resolveSession(ctx, data, args.anchorRef)
  if (!end && !anchor) return expired()
  if (anchor && sessions.includes(anchor)) return invalid('移动列表不能包含锚点')
  const group = args.groupRef === undefined ? undefined : resolveGroup(ctx, data, args.groupRef)
  if (args.groupRef !== undefined && !group) return expired()
  if (group && anchor && group.id !== anchor.groupId) return invalid('锚点与目标分组不一致')
  if (!group && !anchor && new Set(sessions.map((s) => s.groupId)).size > 1)
    return invalid('跨组移动到末尾需指定目标分组')
  const groupId = group?.id ?? anchor?.groupId ?? sessions[0].groupId ?? 'default'
  const next = data.sessions.filter((s) => !sessions.includes(s))
  const last = next.findLastIndex((s) => s.groupId === groupId)
  const index = anchor
    ? next.indexOf(anchor) + Number(args.position === 'after')
    : last < 0
      ? next.length
      : last + 1
  next.splice(index, 0, ...sessions.map((s) => ({ ...s, groupId })))
  const result = { sessionRefs: args.sessionRefs, groupRef: ctx.refs.bind('group', groupId) }
  if (next.every((s, i) => s.id === data.sessions[i].id && s.groupId === data.sessions[i].groupId))
    return ok('会话顺序未变化', result)
  const position = anchor
    ? '「' + sessionLabel(data, anchor) + '」' + (args.position === 'before' ? '之前' : '之后')
    : '「' + groupName(data, groupId) + '」末尾'
  const issue = await approve(
    access,
    ctx,
    data,
    {
      kind: 'approve',
      title: '移动会话',
      description: '按下列顺序移动 ' + sessions.length + ' 个会话到' + position + '。',
      detail: sessions.map((s) => sessionLabel(data, s)).join('\n'),
      confirmText: '移动'
    },
    () => access.store.saveConnectionOrder(next.map(({ id, groupId }) => ({ id, groupId })))
  )
  return issue ?? ok('已调整会话顺序', result)
}

async function remove(
  access: CatalogAccess,
  ctx: ActionContext,
  args: Args
): Promise<ActionResult> {
  const data = catalog(access.store)
  const sessions = resolveList(ctx, data, args.sessionRefs)
  if (!sessions) return expired()
  const tabs = await listTabs(ctx)
  if (data.revision !== access.store.catalogRevision()) return expired()
  const labels = sessions.map((s) => {
    const count = tabs.filter((tab) => tab.connectionId === s.id).length
    return sessionLabel(data, s) + ' · ' + count + ' 个打开的标签'
  })
  const batch = sessions.length > 1
  let chosen = sessions
  const issue = await approve(
    access,
    ctx,
    data,
    {
      kind: batch ? 'batch' : 'approve',
      title: '删除已保存的会话',
      description:
        '将删除所选配置及其登录信息。保留已打开的终端和托管密钥，原标签将无法使用这些配置重连。',
      ...(batch
        ? { items: labels.map((label, i) => ({ id: String(i), label })) }
        : { detail: labels[0] }),
      confirmText: '删除会话'
    },
    (selected) => {
      if (batch) chosen = sessions.filter((_s, i) => selected.includes(String(i)))
      for (const session of chosen) access.store.deleteConnection(session.id)
    }
  )
  if (issue) return issue
  const deleted = (args.sessionRefs as string[]).filter((_ref, i) => chosen.includes(sessions[i]))
  for (const session of chosen) ctx.refs.revoke('session', session.id)
  return ok('已删除 ' + chosen.length + ' 个会话配置', {
    deleted,
    skipped: sessions.length - chosen.length
  })
}

export function catalogTools(access: CatalogAccess): ToolGroups {
  return {
    sessions: {
      description:
        '管理保存的 SSH 会话。每次只传一个动作的参数。新建格式 {"action":"create","name":"名称","host":"主机地址","port":22}，将示例值换为用户给出的值，默认分组无需 groupRef。保存并登录才加 afterSave="connect"。已有会话用 find 取得 sessionRef，choose=true 时请用户选择。改名用 {"action":"update","sessionRef":"引用","patch":{"name":"新名称"}}。删除用 {"action":"delete","sessionRefs":["引用"]}。更换地址或端口会清除旧登录信息。',
      actions: {
        find: {
          title: '查找会话',
          access: 'query',
          fields: {
            query: str(),
            host,
            port,
            user: str(),
            groupRef: ref,
            order: choice('recent', 'saved'),
            limit: integer(1, 50),
            cursor: integer(0, 1000000),
            choose: flag
          },
          run: (ctx, args) => find(access, ctx, args)
        },
        get: {
          title: '查看会话元数据',
          access: 'query',
          fields: { sessionRef: ref, fields: list(choice(...detailFields), detailFields.length) },
          required: ['sessionRef'],
          run: (ctx, args) => get(access, ctx, args)
        },
        create: {
          title: '新建会话',
          access: 'change',
          fields: { ...metadata, afterSave },
          required: ['host'],
          run: (ctx, args) => save(access, ctx, args)
        },
        update: {
          title: '编辑会话',
          access: 'change',
          fields: {
            sessionRef: ref,
            patch: {
              ...object({ ...metadata, color: { ...color, type: ['string', 'null'] } }),
              minProperties: 1
            },
            afterSave
          },
          required: ['sessionRef', 'patch'],
          run: (ctx, args) => save(access, ctx, args)
        },
        move: {
          title: '按指定顺序移动或跨组排列会话',
          access: 'change',
          fields: {
            sessionRefs: list(ref),
            groupRef: ref,
            anchorRef: ref,
            position: choice('before', 'after', 'end')
          },
          required: ['sessionRefs', 'position'],
          run: (ctx, args) => move(access, ctx, args)
        },
        delete: {
          title: '删除本地会话配置，保留活动终端',
          access: 'confirm',
          fields: { sessionRefs: list(ref) },
          required: ['sessionRefs'],
          run: (ctx, args) => remove(access, ctx, args)
        }
      }
    },
    groups: groupTools(access)
  }
}
