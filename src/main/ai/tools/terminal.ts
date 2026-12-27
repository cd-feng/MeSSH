import type { AiTerminalUiResult } from '../../../shared/ai-terminal'
import { isTerminalCommand, type TerminalCommandResult } from '../../services/terminal-commands'
import { cleanText, MAX_SHARED_BYTES, redactSecrets, shareText } from '../privacy'
import { bindTerminal, canWrite, type BoundTerminal, type TerminalAccess } from './terminal-target'
import { selectionRefs, terminalExtensions } from './terminal-extra'
import {
  choice,
  denyTarget,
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

type TerminalAction = (
  ctx: ActionContext,
  target: BoundTerminal,
  args: Args
) => Promise<ActionResult>
interface Observation {
  sessionId: string
  original: string
  done: Promise<TerminalCommandResult>
  result?: TerminalCommandResult
  share: boolean
}
const ref = str(64)
const limit = integer(1, MAX_SHARED_BYTES)
const timeoutMs = integer(1, 60_000)
const targetField = { terminalRef: ref }
const busy = (): ActionResult =>
  fail('终端尚未就绪、已由用户接管或正在交互。请使用新建的 Bash 任务终端。', 'TERMINAL_BUSY')
const viewErrors: Record<string, string> = {
  INVALID_ARGUMENT: '请检查终端操作的范围与参数。',
  CURSOR_EXPIRED: '内容已滚出缓冲区，请重新选择范围。',
  TERMINAL_BUSY: '当前有交互提示或全屏应用，已暂停读取。',
  NO_SELECTION: '请先选中要分享的终端内容。',
  SELECTION_TOO_LARGE: '选区超出本次读取上限，请缩小范围。',
  NO_DATA: '本次连接还没有可读内容。',
  INACTIVE_TAB: '请先激活对应的终端标签。',
  TIMEOUT: '等待终端输出超时。',
  OUTPUT_LIMIT: '新增内容超出读取范围，请重新选择。'
}
function unavailable(view?: AiTerminalUiResult): ActionResult {
  const code = view?.sensitive ? 'TERMINAL_BUSY' : view?.errorCode
  if (code === 'BINDING_EXPIRED') return denyTarget()
  if (code === 'CANCELLED') return { status: 'cancelled', errorCode: code, summary: '读取已取消' }
  if (code && Object.hasOwn(viewErrors, code)) return fail(viewErrors[code], code)
  return fail('无法安全读取当前终端，请检查目标、交互提示和读取范围。', 'VIEW_UNAVAILABLE')
}
const invalid = (): ActionResult => fail('请检查工具参数及内容范围。', 'INVALID_ARGUMENT')

function commandResult(
  result: TerminalCommandResult,
  commandRef: string,
  share: boolean,
  command?: string
): ActionResult {
  const summary =
    result.status === 'ok'
      ? '命令已完成'
      : result.status === 'unknown'
        ? '命令结果未知，请手动核对，不能自动重试'
        : result.errorCode === 'INTERRUPTED'
          ? '已中断命令'
          : result.status === 'cancelled'
            ? '已取消'
            : result.exitCode !== undefined
              ? '命令退出码 ' + result.exitCode
              : '命令未能执行'
  const output = share && result.exitCode !== undefined ? shareText(result.output) : undefined
  return {
    status: result.status,
    summary,
    exitCode: result.exitCode,
    errorCode: result.errorCode,
    data: {
      commandRef,
      state: result.status === 'unknown' ? 'unknown' : 'finished',
      exitCode: result.exitCode,
      truncated: result.truncated || !!output?.truncated,
      ...(output ? { output: output.text } : {})
    },
    detail: command
  }
}

/** 用户先看到具体要分享的本机快照，批准后发送这一份，不能再追加新输出。 */
async function shareSnapshot(
  ctx: ActionContext,
  target: BoundTerminal,
  view: AiTerminalUiResult,
  cap: number
): Promise<ActionResult> {
  if (!view.ok || view.sensitive || typeof view.text !== 'string') return unavailable(view)
  const filtered = shareText(view.text, cap)
  const truncated = view.truncated || filtered.truncated
  if (filtered.text) {
    await ctx.ask({
      kind: 'approve',
      title: '分享终端内容',
      description:
        target.label +
        '\n只把下方内容发送给当前模型。请确认没有敏感信息。' +
        (truncated ? ' 内容已截断。' : ''),
      detail: filtered.text,
      confirmText: '分享本次内容'
    })
    await ctx.checkpoint()
  }
  if (!target.current()) return denyTarget()
  return ok(filtered.text ? '已分享经过核对的内容' : '选定范围没有内容', {
    source: view.source,
    start: view.start,
    end: view.end,
    cursor: view.cursor,
    text: filtered.text,
    truncated: !!truncated
  })
}

function waitWithin(
  entry: Observation,
  signal: AbortSignal,
  ms: number
): Promise<TerminalCommandResult | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const stop = (): void => finish()
    const timer = setTimeout(stop, ms)
    const finish = (value?: TerminalCommandResult): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      resolve(value)
    }
    signal.addEventListener('abort', stop, { once: true })
    void entry.done.then(finish, stop)
  })
}

export function terminalTools(service: TerminalAccess): ToolGroups {
  const extra = terminalExtensions(service)
  // 命令输出只在本轮任务内可取，任务结束即释放。超时、断线和接管不会导致重发。
  const commands = new Map<string, Observation>()
  const onTerminal =
    (action: TerminalAction) =>
    async (ctx: ActionContext, args: Args): Promise<ActionResult> => {
      const target = await bindTerminal(ctx, service, args.terminalRef)
      if (!('tab' in target)) return target
      return action(ctx, target, args)
    }
  function prior(
    ctx: ActionContext,
    target: BoundTerminal,
    commandRef: unknown
  ): Observation | undefined {
    const original = ctx.refs.resolve('command', commandRef)
    const entry = original ? commands.get(original) : undefined
    return entry?.sessionId === target.tab.sessionId ? entry : undefined
  }
  const run: TerminalAction = async (ctx, target, args) => {
    const command = args.command
    if (!isTerminalCommand(command) || redactSecrets(command) !== command) return invalid()
    const shell = target.shell
    if (!shell || !(await canWrite(ctx, target, true))) return busy()
    const selected = await ctx.ask({
      kind: 'approve',
      title: '执行终端命令',
      description: target.label + '\n请核对将要提交的实际命令。默认只回传退出状态。',
      detail: command,
      confirmText: '执行一次',
      items: [
        {
          id: 'share',
          label: '分享本次命令输出',
          description: '运行结束后，向模型发送经本机过滤的有限输出。'
        }
      ]
    })
    if (!(await canWrite(ctx, target))) return busy()
    ctx.progress('命令已发出，等待远端回执', target.label)
    const share = selected.includes('share')
    const done = shell.run(command, {
      signal: ctx.signal,
      timeoutMs: Number(args.timeoutMs ?? 60_000),
      outputLimit: Number(args.outputLimit ?? MAX_SHARED_BYTES)
    })
    const original = shell.commandRef
    if (!original) {
      const result = await done
      return commandResult(result, ctx.refs.bind('command', result.commandRef), share, command)
    }
    const commandRef = ctx.refs.bind('command', original)
    const entry: Observation = { sessionId: target.tab.sessionId, original, done, share }
    commands.set(original, entry)
    ctx.onFinish(() => {
      commands.delete(original)
      ctx.refs.revoke('command', original)
    })
    ctx.interrupt?.(() => shell.interrupt(original))
    const completion = done.then((result) => {
      entry.result = result
      ctx.interrupt?.()
      return commandResult(result, commandRef, share, command)
    })
    if (args.wait === false)
      return { ...ok('命令已提交，尚未收到退出结果', { commandRef, state: 'running' }), completion }
    return completion
  }

  return {
    terminal_view: {
      description:
        '查询指定 terminalRef。read 按范围分享，search 只返回匹配位置。命令结果仅在本任务有效，等待不等于成功。',
      actions: {
        ...extra.view,
        status: {
          title: '查看终端状态',
          access: 'query',
          fields: { ...targetField, include: list(str(48)) },
          required: ['terminalRef'],
          run: onTerminal(async (ctx, target, args) => {
            const view = await target.view({
              action: 'status',
              include: args.include as string[] | undefined
            })
            if (!view.ok) return unavailable(view)
            const state: Args = {
              status: view.status,
              encoding: 'UTF-8',
              protocol: 'SSH2',
              canInput:
                target.shell?.state === 'ready' &&
                !!view.active &&
                view.buffer === 'normal' &&
                !view.sensitive,
              rows: view.rows,
              cols: view.cols,
              active: view.active,
              gpu: view.gpu,
              buffer: view.buffer,
              network: view.network,
              sensitive: view.sensitive,
              hasSelection: view.hasSelection,
              ...selectionRefs(ctx, target, view),
              shellState: target.shell?.state ?? 'manual'
            }
            const include = args.include as string[] | undefined
            if (include?.some((key) => !Object.hasOwn(state, key))) return invalid()
            return ok(
              '已读取终端状态',
              include ? Object.fromEntries(include.map((key) => [key, state[key]])) : state
            )
          })
        },
        read: {
          title: '读取终端内容',
          access: 'read',
          fields: {
            ...targetField,
            source: choice('screen', 'tail', 'selection', 'range', 'since', 'command'),
            lines: integer(1, 500),
            range: object({ start: integer(1, 1_000_000), end: integer(1, 1_000_000) }, [
              'start',
              'end'
            ]),
            cursor: str(),
            maxBytes: limit,
            commandRef: ref
          },
          required: ['terminalRef', 'source'],
          run: onTerminal(async (ctx, target, args) => {
            const cap = Number(args.maxBytes ?? MAX_SHARED_BYTES)
            if (args.source === 'command') {
              const entry = prior(ctx, target, args.commandRef)
              if (!entry?.result || entry.result.exitCode === undefined) return unavailable()
              return shareSnapshot(
                ctx,
                target,
                {
                  ok: true,
                  source: 'command',
                  text: entry.result.output,
                  truncated: entry.result.truncated
                },
                cap
              )
            }
            if (
              (args.source === 'range') !== !!args.range ||
              (args.source === 'since') !== !!args.cursor ||
              args.commandRef
            )
              return invalid()
            const view = await target.view({
              action: 'read',
              source: args.source as 'screen' | 'selection' | 'tail' | 'range' | 'since',
              cursor: args.cursor as string | undefined,
              lines: args.lines as number | undefined,
              range: args.range as { start: number; end: number } | undefined,
              maxBytes: cap
            })
            return shareSnapshot(ctx, target, view, cap)
          })
        },
        search: {
          title: '检索终端',
          access: 'read',
          fields: {
            ...targetField,
            query: str(160),
            direction: choice('first', 'next', 'previous', 'close'),
            reveal: flag,
            limit: integer(1, 50)
          },
          required: ['terminalRef'],
          run: onTerminal(async (ctx, target, args) => {
            if (args.direction !== 'close') {
              if (!args.query || cleanText(String(args.query)) !== args.query) return invalid()
              await ctx.ask({
                kind: 'approve',
                title: '允许查找终端内容？',
                description: target.label + '\n只返回匹配数量和位置。',
                detail: String(args.query),
                confirmText: '允许查找'
              })
            }
            const view = await target.view({
              action: 'search',
              query: args.query as string | undefined,
              direction: args.direction as 'first' | 'next' | 'previous' | 'close' | undefined,
              reveal: args.reveal !== false,
              limit: args.limit as number | undefined
            })
            if (!view.ok || view.sensitive) return unavailable(view)
            return ok('已完成终端检索', {
              count: view.count,
              index: view.index,
              matches: view.matches
            })
          })
        },
        wait: {
          title: '等待终端回执',
          access: 'read',
          fields: {
            ...targetField,
            until: choice('command_end', 'new_output', 'text'),
            cursor: str(),
            text: str(160),
            commandRef: ref,
            timeoutMs
          },
          required: ['terminalRef', 'until'],
          run: onTerminal(async (ctx, target, args) => {
            const ms = Number(args.timeoutMs ?? 15000)
            if (args.until === 'command_end') {
              const entry = prior(ctx, target, args.commandRef)
              if (!entry) return denyTarget()
              const result = await waitWithin(entry, ctx.signal, ms)
              if (!result) return fail('等待超时，不能据此重复提交命令。', 'WAIT_TIMEOUT')
              return commandResult(result, String(args.commandRef), entry.share)
            }
            if (args.until === 'text' && !args.text) return invalid()
            await ctx.ask({
              kind: 'approve',
              title: '等待终端输出？',
              description: target.label + '\n仅告知模型是否出现新输出或指定文字。',
              detail: args.text as string | undefined,
              confirmText: '开始等待'
            })
            const result = await target.view({
              action: 'wait',
              until: args.until as 'new_output' | 'text',
              text: args.text as string | undefined,
              cursor: args.cursor as string | undefined,
              timeoutMs: ms
            })
            if (!result.ok || result.sensitive) return unavailable(result)
            return ok('等待结束', { matched: result.matched, cursor: result.cursor })
          })
        }
      }
    },
    terminal_input: {
      description:
        '仅可操作已就绪的可见 Bash 任务终端。run 只执行一行，默认等待退出，wait=false 可再用 commandRef 查询或中断。type 仅填入并交给用户。',
      actions: {
        ...extra.input,
        run: {
          title: '执行终端命令',
          access: 'confirm',
          fields: {
            ...targetField,
            command: str(4095),
            wait: flag,
            timeoutMs: integer(100, 600000),
            outputLimit: limit
          },
          required: ['terminalRef', 'command'],
          run: onTerminal(run)
        },
        type: {
          title: '填入终端文字',
          access: 'confirm',
          fields: { ...targetField, text: str(4095) },
          required: ['terminalRef', 'text'],
          run: onTerminal(async (ctx, target, args) => {
            if (!isTerminalCommand(args.text) || redactSecrets(args.text) !== args.text)
              return invalid()
            if (!(await canWrite(ctx, target, true))) return busy()
            await ctx.ask({
              kind: 'approve',
              title: '仅填入，不运行',
              description: target.label + '\n输入后将控制权交给你，不发送回车。',
              detail: args.text,
              confirmText: '填入终端'
            })
            if (
              !(await canWrite(ctx, target)) ||
              !service.typeTaskText(target.tab.sessionId, args.text)
            )
              return busy()
            return ok('已填入，未提交，请手动核对', { submitted: false })
          })
        },
        interrupt: {
          title: '中断当前命令',
          access: 'confirm',
          fields: { ...targetField, commandRef: ref },
          required: ['terminalRef', 'commandRef'],
          run: onTerminal(async (ctx, target, args) => {
            const entry = prior(ctx, target, args.commandRef)
            if (!entry || target.shell?.commandRef !== entry.original) return denyTarget()
            await ctx.ask({
              kind: 'approve',
              title: '中断当前命令？',
              description: target.label + '\n发送一次 Ctrl+C，再检查远端状态。',
              confirmText: '中断命令'
            })
            await ctx.checkpoint()
            if (!target.current() || !target.shell.interrupt(entry.original))
              return fail('这条命令已经结束或无法中断')
            return ok('已发出中断请求，请等待实际退出状态', { commandRef: args.commandRef })
          })
        }
      }
    }
  }
}
