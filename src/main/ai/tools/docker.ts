import { randomUUID } from 'node:crypto'
import type { AiOutcome } from '../../../shared/ai'
import type { References } from '../references'
import {
  DockerEngine,
  DockerStop,
  dockerError,
  isRestartable,
  type Verification
} from './docker-engine'
import {
  dockerRestart,
  type DockerContainer,
  type DockerState,
  type DockerTarget
} from './docker-protocol'
import { bindTerminal, canWrite, type BoundTerminal, type TerminalAccess } from './terminal-target'
import {
  choice,
  denied,
  denyTarget,
  fail,
  flag,
  integer,
  list,
  ok,
  str,
  type ActionContext,
  type ActionResult,
  type Args,
  type ToolGroup
} from './registry'

const EXPIRY = 10 * 60_000
const MAX_TARGETS = 50
interface Item extends DockerContainer {
  ref: string
  before?: DockerState
  sent?: boolean
  result?: Verification
}
interface Snapshot {
  ref: string
  terminalRef: string
  owner: string
  target: DockerTarget
  items: Item[]
  created: number
  used: boolean
}
interface Row {
  containerRef: string
  name: string
  status: Verification['status'] | 'skipped'
  summary: string
  state?: string
  health?: string
}

function report(snap: Snapshot, rows: Row[], forced?: AiOutcome): ActionResult {
  const count = rows.filter((r) => r.status === 'ok').length
  const unknown = rows.filter((r) => r.status === 'unknown').length
  const failed = rows.filter((r) => r.status === 'failed').length
  const skipped = rows.filter((r) => r.status === 'skipped').length
  const status: AiOutcome =
    forced ?? (failed + unknown === 0 ? 'ok' : count ? 'partial' : unknown ? 'unknown' : 'failed')
  const summary = `核对通过 ${count}，失败 ${failed}，未确认 ${unknown}，跳过 ${skipped}`
  return {
    status,
    summary,
    data: { snapshotRef: snap.ref, results: rows },
    detail: rows.map((r) => r.name + '　' + r.summary).join('\n')
  }
}
function issue(error: unknown): ActionResult {
  const failure = dockerError(error)
  if (failure.code === 'CANCELLED') return { status: 'cancelled', summary: failure.message }
  if (
    ['DOCKER_CHANGED', 'DOCKER_NOT_FOUND', 'DOCKER_REMOTE', 'TERMINAL_BUSY'].includes(failure.code)
  )
    return { ...denied(failure.message), errorCode: failure.code }
  return fail(failure.message, failure.code)
}
function row(item: Item, outcome: Verification): Row {
  return { containerRef: item.ref, name: item.name, ...outcome }
}
function skipped(item: Item, summary: string): Row {
  return { containerRef: item.ref, name: item.name, status: 'skipped', summary }
}
function targetName(service: TerminalAccess, term: BoundTerminal): string {
  const live = service.describeSession(term.tab.sessionId)
  if (!live?.shellReady) throw new DockerStop('DOCKER_CHANGED', '终端已变化')
  return JSON.stringify([live.connectionId, live.host, live.port, live.username])
}
async function authorizeRead(ctx: ActionContext, term: BoundTerminal): Promise<void> {
  if (ctx.isAuthorized('docker-read', term.tab.sessionId)) return
  const explicit =
    ctx.mode === 'auto' &&
    /docker|容器/i.test(ctx.prompt) &&
    (ctx.isAuthorized('terminal', term.tab.sessionId) || ctx.tabSessionId === term.tab.sessionId)
  if (!explicit)
    await ctx.ask({
      kind: 'approve',
      title: '读取 Docker 容器',
      description:
        term.label +
        '\n只查询本机 Docker 上下文、引擎与容器状态。会向模型分享容器名称和状态，不发送完整 inspect 内容。',
      confirmText: '允许盘点'
    })
  await ctx.checkpoint()
  ctx.authorize('docker-read', term.tab.sessionId)
}

async function restart(
  ctx: ActionContext,
  engine: DockerEngine,
  snap: Snapshot,
  items: Item[],
  stopOnFailure: boolean
): Promise<ActionResult> {
  if (snap.used || Date.now() - snap.created > EXPIRY)
    return denied('清单已使用或过期，请重新盘点。')
  if (items.some((i) => i.state !== 'running' || ctx.isAuthorized('docker-sent', i.id)))
    return denied('清单包含未运行或已处理的容器，已拒绝重复操作。')
  const { target } = snap
  try {
    await engine.target(target)
    for (const item of items) {
      const state = await engine.inspect(target, item.id)
      if (!isRestartable(state) || state.name !== item.name)
        return denied('容器身份或状态已改变，请重新盘点。')
      item.before = state
    }
  } catch (error) {
    return issue(error)
  }
  const others = snap.items.filter((i) => i.state !== 'running').map((i) => i.name)
  const picked = await ctx.ask({
    kind: 'batch',
    title: '重启 Docker 容器',
    description: [
      engine.terminal.label,
      '上下文 ' + target.name + ' · ' + target.endpoint,
      '将按清单顺序逐个重启，服务可能短暂中断。' +
        (stopOnFailure
          ? '遇到失败时暂停后续操作。'
          : '若单个容器明确失败则继续。结果未知时仍会停止。'),
      others.length ? '跳过未运行的容器 ' + others.join('、') : ''
    ]
      .filter(Boolean)
      .join('\n'),
    items: items.map((item) => ({
      id: item.ref,
      label: item.name,
      description: item.id + ' · ' + item.before!.startedAt,
      command: dockerRestart(target, item.id)
    })),
    confirmText: '确认重启'
  })
  await ctx.checkpoint()
  const selected = items.filter((i) => picked.includes(i.ref))
  if (
    !selected.length ||
    selected.length !== picked.length ||
    snap.used ||
    Date.now() - snap.created > EXPIRY
  )
    return denied('选择已失效，请重新盘点。')
  snap.used = true
  // 首个变更前核对整批，之后每次重启独立复核。同名替换不能继承旧容器的授权。
  try {
    await engine.target(target)
    for (const item of selected) await engine.unchanged(target, item.before!)
  } catch (error) {
    return issue(error)
  }
  const results: Row[] = []
  let halt = false
  let index = 0
  for (const item of items) {
    if (!selected.includes(item)) {
      results.push(skipped(item, '未勾选，已跳过'))
      continue
    }
    if (halt || ctx.signal.aborted) {
      results.push(skipped(item, '已停止，未执行'))
      continue
    }
    ctx.progress(`正在重启 ${++index}/${selected.length} · ${item.name}`)
    try {
      await engine.target(target)
      await engine.unchanged(target, item.before!)
      await ctx.checkpoint()
      ctx.signal.throwIfAborted()
      if (ctx.isAuthorized('docker-sent', item.id))
        throw new DockerStop('DOCKER_CHANGED', '已处理该容器')
      ctx.authorize('docker-sent', item.id)
      item.sent = true
      await engine.restart(target, item.id)
      ctx.progress(`核对状态 ${index}/${selected.length} · ${item.name}`)
      item.result = await engine.verify(target, item.before!, 30_000)
    } catch (error) {
      const reason = dockerError(error)
      if (!item.sent && !results.some((r) => r.status !== 'skipped')) return issue(reason)
      const unknown =
        ctx.signal.aborted ||
        [
          'DOCKER_UNKNOWN',
          'CANCELLED',
          'TERMINAL_BUSY',
          'DOCKER_CHANGED',
          'DOCKER_NOT_FOUND'
        ].includes(reason.code)
      item.result = { status: unknown ? 'unknown' : 'failed', summary: reason.message }
    }
    results.push(row(item, item.result))
    halt = item.result.status === 'unknown' || (stopOnFailure && item.result.status === 'failed')
    ctx.progress(`${item.name} · ${item.result.summary}`)
  }
  return report(snap, results)
}

async function verify(
  engine: DockerEngine,
  snap: Snapshot,
  items: Item[],
  timeout: number
): Promise<ActionResult> {
  const rows: Row[] = []
  for (const item of items) {
    if (!item.sent || !item.before) {
      rows.push(skipped(item, '未执行重启'))
      continue
    }
    try {
      item.result = await engine.verify(snap.target, item.before, timeout)
      rows.push(row(item, item.result))
    } catch (error) {
      rows.push(row(item, { status: 'unknown', summary: dockerError(error).message }))
      for (const rest of items.slice(rows.length)) rows.push(skipped(rest, '停止检查'))
      break
    }
  }
  return report(snap, rows)
}

/** 快照和容器真实 ID 只在本机保存，模型只拿到本对话的引用。 */
export function dockerTools(service: TerminalAccess): ToolGroup {
  const snapshots = new WeakMap<References, Map<string, Snapshot>>()
  const refs = list(str(64), MAX_TARGETS)
  const resolve = (ctx: ActionContext, args: Args): Snapshot | undefined =>
    snapshots.get(ctx.refs)?.get(String(args.snapshotRef))
  const targets = (snapshot: Snapshot, args: Args): Item[] => {
    const requested = args.containerRefs as string[] | undefined
    return requested
      ? snapshot.items.filter((i) => requested.includes(i.ref))
      : snapshot.items.filter((i) => i.sent)
  }
  const operate = async (ctx: ActionContext, args: Args): Promise<ActionResult> => {
    const snap = resolve(ctx, args)
    if (!snap) return denyTarget()
    const items = targets(snap, args)
    if (
      !items.length ||
      (Array.isArray(args.containerRefs) && items.length !== args.containerRefs.length)
    )
      return denied('需要使用同一份盘点清单内的容器引用。')
    const bound = await bindTerminal(
      ctx,
      service,
      args.action === 'verify' && args.terminalRef ? args.terminalRef : snap.terminalRef
    )
    if (!('tab' in bound)) return bound
    if (targetName(service, bound) !== snap.owner || !(await canWrite(ctx, bound, true)))
      return denyTarget()
    const engine = new DockerEngine(ctx, bound)
    if (args.action === 'restart')
      return restart(ctx, engine, snap, items, args.stopOnFailure !== false)
    await authorizeRead(ctx, bound)
    return verify(engine, snap, items, Number(args.timeoutMs ?? 30_000))
  }
  return {
    description:
      '在目标可见任务终端操作 Docker。先 list，restart 只用同一清单运行中的 containerRefs。仅核查已执行的操作用 verify。失败或结果未知时不要重新提交。',
    actions: {
      list: {
        title: '盘点 Docker 容器',
        access: 'read',
        fields: {
          terminalRef: str(64),
          scope: choice('running', 'all'),
          names: list(str(255), MAX_TARGETS)
        },
        required: ['terminalRef'],
        async run(ctx, args) {
          const bound = await bindTerminal(ctx, service, args.terminalRef)
          if (!('tab' in bound)) return bound
          if (!(await canWrite(ctx, bound, true)))
            return fail('需要一个空闲的 Bash 任务终端。', 'TERMINAL_BUSY')
          await authorizeRead(ctx, bound)
          const engine = new DockerEngine(ctx, bound)
          try {
            const target = await engine.target()
            const names = args.names as string[] | undefined
            const containers = (await engine.list(target)).filter(
              (c) => !names || names.includes(c.name)
            )
            if (containers.length > MAX_TARGETS)
              return fail('容器超过 50 个，请按名称分批选择。', 'LIMIT')
            const items = containers.map((item) => ({
              ...item,
              ref: 'c_' + randomUUID().slice(0, 12)
            }))
            const ref = ctx.refs.bind('snapshot', randomUUID())
            const cache = snapshots.get(ctx.refs) ?? new Map<string, Snapshot>()
            if (cache.size >= 8) cache.delete(cache.keys().next().value!)
            cache.set(ref, {
              ref,
              target,
              terminalRef: bound.ref,
              owner: targetName(service, bound),
              created: Date.now(),
              items,
              used: false
            })
            snapshots.set(ctx.refs, cache)
            const running = items.filter((i) => i.state === 'running')
            const skipped = items
              .filter((i) => i.state !== 'running')
              .map(({ name, state }) => ({ name, state }))
            return {
              ...ok(`${running.length} 个运行中，${skipped.length} 个跳过`, {
                snapshotRef: ref,
                containers: (args.scope === 'all' ? items : running).map((i) => ({
                  containerRef: i.ref,
                  name: i.name,
                  state: i.state
                })),
                skipped,
                notFound: names?.filter((n) => !items.some((i) => i.name === n))
              }),
              detail: items.map((i) => i.name + '　' + i.state).join('\n')
            }
          } catch (error) {
            return issue(error)
          }
        }
      },
      restart: {
        title: '逐个重启并核对 Docker 容器',
        access: 'confirm',
        fields: {
          snapshotRef: str(64),
          containerRefs: refs,
          strategy: choice('serial'),
          stopOnFailure: flag
        },
        required: ['snapshotRef', 'containerRefs'],
        run: operate
      },
      verify: {
        title: '复核 Docker 容器',
        access: 'read',
        fields: {
          snapshotRef: str(64),
          terminalRef: str(64),
          containerRefs: refs,
          timeoutMs: integer(1, 60_000)
        },
        required: ['snapshotRef'],
        run: operate
      }
    }
  }
}
