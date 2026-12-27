import { randomUUID } from 'node:crypto'
import type { AiTab } from '../../../shared/ai'
import type { ConnectionSummary, ConnectResult } from '../../../shared/store'
import type { SSHService } from '../../services/ssh.service'
import {
  choice,
  fail,
  flag,
  list,
  ok,
  str,
  type ActionContext,
  type ActionResult,
  type ToolGroup
} from './registry'

export interface TabsAccess {
  get: (id: string) => ConnectionSummary | undefined
  all: () => ConnectionSummary[]
  service: Pick<SSHService, 'describeSession' | 'disconnect' | 'waitForShell'>
  prepare?: (sessionId: string) => boolean
  ready?: (sessionId: string, signal: AbortSignal) => Promise<boolean>
  login: (
    target: ConnectionSummary,
    sessionId: string,
    signal: AbortSignal,
    progress: (status: string) => void
  ) => Promise<ConnectResult>
  reusable?: (sessionId: string) => boolean
}
const stale = (): ActionResult => fail('目标已变化或不存在，请重新选择。', 'BINDING_EXPIRED')
const cancelled = (): ActionResult => ({ status: 'cancelled', summary: '已取消连接' })
const ref = str(64)

export function connectionBinding(connection?: ConnectionSummary): string | undefined {
  if (!connection) return
  const { host, port, username, authType, keyId, createdAt } = connection
  return JSON.stringify([host, port, username, authType, keyId, createdAt])
}

export function destination(target: Pick<ConnectionSummary, 'host' | 'username' | 'port'>): string {
  const host = target.host.includes(':') ? '[' + target.host + ']' : target.host
  return (target.username ? target.username + '@' : '') + host + ':' + target.port
}

export async function listTabs(ctx: ActionContext): Promise<AiTab[]> {
  const tabs = await ctx.ui({ type: 'tabs' })
  if (
    !Array.isArray(tabs) ||
    !tabs.every(
      (t) =>
        t &&
        typeof t.id === 'string' &&
        typeof t.sessionId === 'string' &&
        typeof t.connectionId === 'string' &&
        typeof t.title === 'string' &&
        typeof t.active === 'boolean' &&
        ['connecting', 'connected', 'disconnected', 'reconnecting'].includes(t.status)
    )
  )
    throw new Error('无法读取标签')
  return tabs
}

/** 对于明确的只保存请求，不能将“不连接”中的“连接”当成授权。 */
export function excludesLogin(prompt: string): boolean {
  return /(?:只|仅)(?:需|要)?保存(?!并)|(?:不|别|不要|无需|禁止)(?:自动|立即|直接|尝试)?(?:连接|登录|登陆)|\b(?:do not|don['’]t|without)\s+(?:connect(?:ing)?|log(?:ging)? in)\b/i.test(
    prompt
  )
}

/** 用户选择、已确认的「保存并连接」，或本轮明确点名的唯一目标。 */
export async function confirmTarget(
  ctx: ActionContext,
  target: ConnectionSummary,
  access: Pick<TabsAccess, 'get' | 'all'>
): Promise<boolean> {
  if (excludesLogin(ctx.prompt)) return false
  if (ctx.connectionId && ctx.connectionId !== target.id) return false
  const expected = connectionBinding(target)
  const named = (name: string): boolean =>
    !!name &&
    ctx.prompt.includes(name) &&
    access.all().filter((c) => c.name === name || c.host === name).length === 1
  // 不依据名称子串推断相似机器。例如选择 db-10 时不能自动连到 db-1。
  const exact = (name: string): boolean => {
    if (!named(name)) return false
    const index = ctx.prompt.indexOf(name)
    const left = ctx.prompt[index - 1] ?? ''
    const right = ctx.prompt[index + name.length] ?? ''
    return !/[\w.-]/.test(left + right)
  }
  if (
    ctx.connectionId !== target.id &&
    !ctx.isAuthorized('session', target.id) &&
    !(
      (exact(target.name) || exact(target.host)) &&
      /登录|登陆|连接|打开终端|\b(?:ssh|login|connect)\b/i.test(ctx.prompt)
    )
  ) {
    await ctx.ask({
      kind: 'approve',
      title: '确认连接目标',
      description: target.name + ' · ' + destination(target),
      confirmText: '连接'
    })
  }
  await ctx.checkpoint()
  if (connectionBinding(access.get(target.id)) !== expected) return false
  ctx.authorize('session', target.id)
  return true
}

interface Attempt {
  runId: string
  cancel: AbortController
}

export function tabTools(access: TabsAccess): {
  tabs: ToolGroup
  connect: (ctx: ActionContext, connectionId: string) => Promise<ActionResult>
} {
  const attempts = new Map<string, Attempt>()
  const { service } = access
  const describe = (ctx: ActionContext, tab: AiTab): Record<string, unknown> => {
    const current = service.describeSession(tab.sessionId)
    const stored = access.get(tab.connectionId)
    const related =
      !current ||
      (current.connectionId === tab.connectionId &&
        stored?.host === current.host &&
        stored.port === current.port &&
        (!stored.username || stored.username === current.username))
    return {
      tabRef: ctx.refs.bind('tab', tab.id),
      title: tab.title,
      status: tab.status,
      active: tab.active,
      ...(stored && related ? { sessionRef: ctx.refs.bind('session', tab.connectionId) } : {}),
      ...(current?.shellReady && current.connected && current.connectionId === tab.connectionId
        ? { terminalRef: ctx.refs.bind('terminal', tab.sessionId) }
        : {})
    }
  }

  async function attach(
    ctx: ActionContext,
    target: ConnectionSummary,
    focus: boolean,
    signal: AbortSignal,
    old?: AiTab
  ): Promise<ActionResult> {
    const sessionId = randomUUID()
    const tabId = old?.id ?? randomUUID()
    const caption = target.name + ' · ' + destination(target)
    const progress = (line: string): void => {
      if (!signal.aborted) ctx.progress(line, caption)
    }
    const result = await access.login(target, sessionId, signal, progress)
    if (!result.success)
      return result.cancelled
        ? cancelled()
        : {
            ...fail('SSH 登录未完成，请在本机查看错误。', 'LOGIN_FAILED'),
            detail: result.error
          }
    let attached = false
    try {
      await ctx.checkpoint()
      if (signal.aborted) return cancelled()
      access.prepare?.(sessionId)
      progress('已通过认证，正在打开终端')
      attached =
        (await ctx.ui({
          type: 'attach',
          tabId,
          sessionId,
          connectionId: target.id,
          title: target.name || target.host,
          previousSessionId: old?.sessionId,
          focus
        })) === true
      if (!attached) return stale()
      const ready = await service.waitForShell(sessionId, signal)
      if (!ready) {
        if (signal.aborted) return cancelled()
        service.disconnect(sessionId)
        return fail('终端未就绪，已停止后续步骤。', 'TERMINAL_NOT_READY')
      }
      const automated = access.ready ? await access.ready(sessionId, signal) : false
      if (signal.aborted) return cancelled()
      const now = service.describeSession(sessionId)
      const tab = (await listTabs(ctx)).find((t) => t.id === tabId && t.sessionId === sessionId)
      if (!tab || now?.connectionId !== target.id || !now.shellReady || !now.connected)
        return stale()
      if (old) ctx.refs.revoke('terminal', old.sessionId)
      ctx.authorize('terminal', sessionId)
      ctx.progress('终端已就绪', target.name + ' · ' + destination(now))
      return {
        ...ok(automated ? '任务终端已就绪' : '已连接普通终端，自动命令不可用', {
          ...describe(ctx, { ...tab, status: 'connected' }),
          automated
        }),
        detail: [result.warning, automated ? '' : '未检测到可用的 Bash 命令边界，保留手动操作。']
          .filter(Boolean)
          .join('\n')
      }
    } finally {
      // 只释放未交付的 AI 连接。人工接管或停止任务时已挂载的终端交还用户。
      if (!attached) service.disconnect(sessionId)
    }
  }

  async function open(
    ctx: ActionContext,
    connectionId: string,
    opts: {
      old?: AiTab
      focus?: boolean
      wait?: boolean
      reuse?: boolean
    } = {}
  ): Promise<ActionResult> {
    const target = access.get(connectionId)
    if (!target || !(await confirmTarget(ctx, target, access))) return stale()
    if (opts.reuse) {
      const idle = (await listTabs(ctx)).filter(
        (t) =>
          t.connectionId === connectionId &&
          t.status === 'connected' &&
          access.reusable?.(t.sessionId)
      )
      if (idle.length !== 1)
        return fail('未找到唯一可复用的空闲任务终端。请新建终端。', 'TERMINAL_BUSY')
      if (opts.focus !== false) await ctx.ui({ type: 'activate', tabId: idle[0].id })
      return ok('已定位空闲终端', describe(ctx, idle[0]))
    }
    if (opts.wait !== false) return attach(ctx, target, opts.focus !== false, ctx.signal, opts.old)
    const id = randomUUID()
    const cancel = new AbortController()
    const end = (): void => {
      attempts.delete(id)
      ctx.refs.revoke('attempt', id)
    }
    const attemptRef = ctx.refs.bind('attempt', id)
    attempts.set(id, { runId: ctx.runId, cancel })
    ctx.onFinish(() => {
      if (attempts.has(id)) {
        cancel.abort()
        end()
      }
    })
    const signal = AbortSignal.any([cancel.signal, ctx.signal])
    void attach(ctx, target, opts.focus !== false, signal)
      .catch(() => {})
      .finally(end)
    return ok('正在登录，稍后用 tabs.list 核对。任务结束会取消未完成的连接。', {
      attemptRef,
      status: 'connecting'
    })
  }

  const tabs: ToolGroup = {
    description:
      '登录或管理真实 SSH 标签。连接完成后使用返回的 terminalRef。关闭标签不会删除保存的会话。',
    actions: {
      new: {
        title: '新建标签页',
        access: 'ui',
        async run(ctx) {
          const saved = access.all().length > 0
          const shown = await ctx.ui({ type: 'open', page: saved ? 'manager' : 'editor' })
          return shown === true
            ? ok(saved ? '已打开会话选择器' : '已打开新建会话窗口')
            : fail('未能打开对应界面')
        }
      },
      list: {
        title: '查看终端标签',
        access: 'query',
        fields: {
          sessionRef: ref,
          status: choice('connected', 'connecting', 'reconnecting', 'disconnected'),
          activeOnly: flag
        },
        async run(ctx, args) {
          const id = ctx.refs.resolve('session', args.sessionRef)
          if (args.sessionRef && !id) return stale()
          const tabs = (await listTabs(ctx)).filter(
            (t) =>
              (!id || id === t.connectionId) &&
              (!args.status || t.status === args.status) &&
              (!args.activeOnly || t.active)
          )
          return ok(`找到 ${tabs.length} 个标签`, {
            tabs: tabs.slice(0, 50).map((t) => describe(ctx, t)),
            total: tabs.length
          })
        }
      },
      open: {
        title: '连接并打开终端',
        access: 'connect',
        fields: { sessionRef: ref, mode: choice('new', 'reuse_idle'), focus: flag, wait: flag },
        required: ['sessionRef'],
        async run(ctx, args) {
          const id = ctx.refs.resolve('session', args.sessionRef)
          if (!id) return stale()
          return open(ctx, id, {
            focus: args.focus !== false,
            wait: args.wait !== false,
            reuse: args.mode === 'reuse_idle'
          })
        }
      },
      reconnect: {
        title: '重连断线标签',
        access: 'connect',
        fields: { tabRef: ref },
        required: ['tabRef'],
        async run(ctx, args) {
          const id = ctx.refs.resolve('tab', args.tabRef)
          const old = (await listTabs(ctx)).find((t) => t.id === id)
          if (!old) return stale()
          if (old.status !== 'disconnected')
            return fail('只能重新连接已断开的标签。', 'TERMINAL_BUSY')
          return open(ctx, old.connectionId, { old })
        }
      },
      cancel_open: {
        title: '取消当前任务的登录',
        access: 'ui',
        fields: { attemptRef: ref },
        required: ['attemptRef'],
        run(ctx, args) {
          const id = ctx.refs.resolve('attempt', args.attemptRef)
          const pending = id ? attempts.get(id) : undefined
          if (!pending || pending.runId !== ctx.runId) return stale()
          pending.cancel.abort()
          return ok('已取消待连接请求')
        }
      },
      activate: {
        title: '切换终端标签',
        access: 'ui',
        fields: { tabRef: ref },
        required: ['tabRef'],
        async run(ctx, args) {
          const tabId = ctx.refs.resolve('tab', args.tabRef)
          if (!tabId || !(await ctx.ui({ type: 'activate', tabId }))) return stale()
          return ok('已切换标签')
        }
      },
      move: {
        title: '调整标签顺序',
        access: 'ui',
        fields: { tabRef: ref, anchorRef: ref, position: choice('before', 'after') },
        required: ['tabRef', 'anchorRef', 'position'],
        async run(ctx, args) {
          const tabId = ctx.refs.resolve('tab', args.tabRef)
          const anchorId = ctx.refs.resolve('tab', args.anchorRef)
          if (
            !tabId ||
            !anchorId ||
            tabId === anchorId ||
            !(await ctx.ui({
              type: 'move',
              tabId,
              anchorId,
              position: args.position as 'before' | 'after'
            }))
          )
            return stale()
          return ok('已调整标签顺序')
        }
      },
      close: {
        title: '断开并关闭标签',
        access: 'confirm',
        fields: { tabRefs: list(ref) },
        required: ['tabRefs'],
        async run(ctx, args) {
          const tabs = await listTabs(ctx)
          const targets: AiTab[] = []
          for (const key of args.tabRefs as string[]) {
            const tab = tabs.find((t) => t.id === ctx.refs.resolve('tab', key))
            if (!tab || !['connected', 'disconnected'].includes(tab.status)) return stale()
            targets.push(tab)
          }
          await ctx.ask({
            kind: 'approve',
            title: '关闭 ' + targets.length + ' 个标签？',
            description: '这会断开所选终端及其文件传输，并清除终端滚屏。保存的会话不会删除。',
            detail: targets
              .map((tab) => {
                const actual = service.describeSession(tab.sessionId)
                return tab.title + ' · ' + (actual ? destination(actual) : '已断开')
              })
              .join('\n'),
            confirmText: '关闭标签'
          })
          await ctx.checkpoint()
          if (
            !(await ctx.ui({
              type: 'close',
              targets: targets.map((t) => ({
                tabId: t.id,
                sessionId: t.sessionId,
                status: t.status
              }))
            }))
          )
            return stale()
          for (const t of targets) {
            ctx.refs.revoke('tab', t.id)
            ctx.refs.revoke('terminal', t.sessionId)
          }
          return ok('已关闭 ' + targets.length + ' 个标签')
        }
      }
    }
  }
  return { tabs, connect: (ctx, id) => open(ctx, id) }
}
