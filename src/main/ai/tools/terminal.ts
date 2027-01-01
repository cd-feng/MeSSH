import { randomUUID } from 'node:crypto'
import type { AiApproval, AiTab } from '../../../shared/ai'
import type { AiTerminalUiCommand, AiTerminalUiResult } from '../../../shared/ai-terminal'
import { reviewTerminalCommand } from '../../../shared/ai-commands'
import type { ConnectionSummary, ConnectResult } from '../../../shared/store'
import type { SSHService } from '../../services/ssh.service'
import { isTerminalCommand, TERMINAL_KEY_SEQUENCES } from '../../services/terminal-commands'
import {
  cleanText,
  MAX_SHARED_BYTES,
  redactSecrets,
  referencesCredentialFile,
  shareText
} from '../privacy'
import { readOnlyCommandIssue } from '../read-only-command'
import {
  choice,
  denied,
  fail,
  flag,
  integer,
  ok,
  str,
  type ActionContext,
  type ActionResult,
  type Args,
  type ToolGroup
} from './registry'

const KEY_NAMES = Object.keys(TERMINAL_KEY_SEQUENCES)

function separateCommand(matched: string[]): ActionResult {
  const reason = matched.length ? '涉及受限命令 ' + matched.join('、') : '无法可靠核对脚本中的操作'
  return {
    status: 'denied',
    errorCode: 'SEPARATE_COMMAND_REQUIRED',
    summary:
      reason +
      '，整条输入未发送。请拆开查询与操作，受限命令必须使用 terminal.run 单独提交，使用明确的参数并逐条等待用户确认。'
  }
}

const purposeField = {
  ...str(240),
  description: '用用户的语言简述整条命令的目的、操作对象和可能的影响。不要复述命令或要求用户批准。'
}

const timeoutMsField = {
  ...integer(1000, 120_000),
  description:
    '等待超时毫秒数（1000–120000）。run 默认 15000，wait 默认 30000，interrupt 默认 5000。'
}

function commandValidationError(
  command: string
): { summary: string; errorCode: string } | undefined {
  if (!command) return { summary: '命令不能为空。', errorCode: 'INVALID_ARGUMENT' }
  if (/[\r\n]/.test(command)) {
    return {
      summary:
        '命令包含换行符。terminal.run 每次仅支持单行命令，请拆分为单行命令依次执行，不要使用多行脚本或 heredoc（<<EOF）。',
      errorCode: 'INVALID_ARGUMENT'
    }
  }
  if (command.length > 4096) {
    return {
      summary: '单条命令长度超过 4096 字符上限，请精简或拆分执行。',
      errorCode: 'INVALID_ARGUMENT'
    }
  }
  if (!isTerminalCommand(command)) {
    return {
      summary: '命令包含非法控制字符，请移除控制字符后重试。',
      errorCode: 'INVALID_ARGUMENT'
    }
  }
  if (redactSecrets(command) !== command || referencesCredentialFile(command)) {
    return {
      summary: '命令包含敏感凭据或引用了受保护凭据文件（如 .env / 私钥等），已拒绝执行。',
      errorCode: 'CREDENTIAL_BLOCKED'
    }
  }
  return undefined
}

const commandEffects = new Map([
  ['sudo', '以其他用户的权限运行命令，通常为管理员'],
  ['mkdir', '创建目录'],
  ['rmdir', '移除空目录'],
  ['rm', '删除文件或目录，可能无法恢复'],
  ['dd', '按块复制数据，可能覆盖目标文件或设备'],
  ['mkfs', '创建文件系统，可能清除原有数据'],
  ['reboot', '重启主机，会中断当前连接'],
  ['shutdown', '安排关机或重启，可能中断服务']
])

/** 解释用字段只参与展示，实际命令和命中规则始终由主进程独立提供。 */
function commandPreview(
  text: string,
  restricted: string[],
  purpose: unknown
): AiApproval['command'] {
  const explanation =
    typeof purpose === 'string' ? cleanText(purpose).replace(/\s+/gu, ' ').trim() : ''
  const fromModel =
    !!explanation && explanation !== text && redactSecrets(explanation) === explanation
  const fallback = restricted
    .map((name) => commandEffects.get(name) ?? `调用受限命令 ${name}，请核对参数和影响范围`)
    .join('。')
  return { text, restricted, fromModel, purpose: fromModel ? explanation : fallback + '。' }
}

interface TerminalToolAccess {
  service: Pick<
    SSHService,
    | 'describeSession'
    | 'disconnect'
    | 'waitForShell'
    | 'canRunVisibleCommand'
    | 'hasForegroundCommand'
    | 'runVisibleCommand'
    | 'waitVisibleCommand'
    | 'interruptVisibleCommand'
    | 'sendTerminalKey'
    | 'sendTerminalText'
  >
  getConnection: (id: string) => ConnectionSummary | undefined
  login: (
    target: ConnectionSummary,
    sessionId: string,
    signal: AbortSignal,
    progress: (status: string) => void,
    suggestedKeyId?: string
  ) => Promise<ConnectResult>
}

function formatDestination(target: Pick<ConnectionSummary, 'host' | 'username' | 'port'>): string {
  const host = target.host.includes(':') ? `[${target.host}]` : target.host
  return `${target.username ? target.username + '@' : ''}${host}:${target.port}`
}

export async function listUiTabs(ctx: ActionContext): Promise<AiTab[]> {
  const tabs = await ctx.ui({ type: 'tabs' })
  if (!Array.isArray(tabs)) throw new Error('无法获取当前终端标签列表')
  return tabs.filter(
    (t): t is AiTab =>
      !!t &&
      typeof t === 'object' &&
      typeof (t as AiTab).id === 'string' &&
      typeof (t as AiTab).sessionId === 'string' &&
      typeof (t as AiTab).connectionId === 'string' &&
      typeof (t as AiTab).title === 'string' &&
      typeof (t as AiTab).active === 'boolean'
  )
}

/** 已选目标不可切换；未预选时绑定首次使用的终端，后续步骤不能转向其他服务器。 */
export function lockWebTarget(
  ctx: ActionContext,
  tab: AiTab,
  service: Pick<SSHService, 'describeSession'>
): ActionResult | undefined {
  if (!ctx.webContext) return
  if (
    (ctx.tabId && ctx.tabId !== tab.id) ||
    (ctx.connectionId && ctx.connectionId !== tab.connectionId)
  ) {
    return denied('联网任务不能切换到其他服务器，请重新选择目标后再发送')
  }
  if (ctx.tabSessionId) return
  const session = service.describeSession(tab.sessionId)
  if (!session?.connected) return fail('目标连接已断开', 'BINDING_EXPIRED')
  ctx.bindWebTarget?.(tab)
  return undefined
}

async function chooseTab(
  ctx: ActionContext,
  service: Pick<SSHService, 'describeSession'>,
  candidates: AiTab[],
  reason?: string
): Promise<{ tab: AiTab } | { error: ActionResult }> {
  const items = candidates.map((item) => {
    const live = service.describeSession(item.sessionId)
    const dest = live ? formatDestination(live) : ''
    const suffix = item.active ? (dest ? `${dest} · 当前活动` : '当前活动') : dest
    return {
      id: item.id,
      label: cleanText(item.title),
      ...(suffix ? { description: suffix } : {})
    }
  })
  const [pickedId] = await ctx.ask(
    {
      kind: 'select',
      title: '选择要操作的终端标签页',
      description: reason?.trim() || '当前有多个已打开的终端，请选择要交给 AI 处理的目标标签页。',
      items,
      confirmText: '确认选择'
    },
    { forceConfirm: true }
  )
  const latestTabs = await listUiTabs(ctx)
  const picked = latestTabs.find((t) => t.id === pickedId)
  if (!picked || picked.status !== 'connected') {
    return { error: fail('所选终端已关闭或断开连接，请重新选择。', 'TERMINAL_NOT_READY') }
  }
  ctx.bindTarget?.(picked)
  return { tab: picked }
}

async function resolveTab(
  ctx: ActionContext,
  service: TerminalToolAccess['service'],
  tabIdArg?: unknown,
  requireConnected = true
): Promise<{ tab: AiTab } | { error: ActionResult }> {
  const tabs = await listUiTabs(ctx)
  const wantedId = typeof tabIdArg === 'string' ? tabIdArg : ctx.tabId
  let tab: AiTab | undefined
  if (wantedId) {
    tab = tabs.find((t) => t.id === wantedId)
    if (!tab)
      return { error: fail('未找到指定的终端标签，请先调用 terminal.list 查看。', 'TAB_NOT_FOUND') }
  } else {
    const candidates = requireConnected ? tabs.filter((t) => t.status === 'connected') : tabs
    tab = candidates.find((t) => t.active) ?? (candidates.length === 1 ? candidates[0] : undefined)
    if (!tab) {
      if (candidates.length > 1 && requireConnected) {
        const chosen = await chooseTab(ctx, service, candidates)
        if ('error' in chosen) return chosen
        tab = chosen.tab
      } else {
        return {
          error: fail(
            candidates.length === 0
              ? '当前没有已连接的终端，请先打开或连接一个会话。'
              : '存在多个终端标签，请传入 tabId 指定目标标签。',
            candidates.length === 0 ? 'NO_CONNECTED_TERMINAL' : 'AMBIGUOUS_TERMINAL'
          )
        }
      }
    }
  }
  if (tab.id === ctx.tabId && ctx.tabSessionId && tab.sessionId !== ctx.tabSessionId) {
    return { error: fail('目标终端已重连，请重新选择目标。', 'BINDING_EXPIRED') }
  }
  if (requireConnected && tab.status !== 'connected') {
    return {
      error: fail(
        `终端「${cleanText(tab.title)}」当前状态为 ${tab.status}，尚未连接就绪。`,
        'TERMINAL_NOT_READY'
      )
    }
  }
  const blocked = lockWebTarget(ctx, tab, service)
  if (blocked) return { error: blocked }
  return { tab }
}

type TerminalUiPayload<C = AiTerminalUiCommand> = C extends AiTerminalUiCommand
  ? Omit<C, 'type' | 'tabId' | 'sessionId' | 'runId'>
  : never

async function queryTerminalUi(
  ctx: ActionContext,
  tab: AiTab,
  payload: TerminalUiPayload
): Promise<AiTerminalUiResult> {
  const raw = await ctx.ui({
    ...payload,
    type: 'terminal',
    tabId: tab.id,
    sessionId: tab.sessionId,
    runId: ctx.runId
  } as AiTerminalUiCommand)
  if (!raw || typeof raw !== 'object' || !('ok' in raw)) {
    return { ok: false, errorCode: 'VIEW_UNAVAILABLE', error: '终端视图暂时不可用' }
  }
  return raw as AiTerminalUiResult
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function terminalTool(access: TerminalToolAccess): ToolGroup {
  const { service } = access

  const runCommand = async (
    ctx: ActionContext,
    tab: AiTab,
    label: string,
    command: string | null,
    timeoutMs = 15_000
  ): Promise<ActionResult> => {
    if (!service.canRunVisibleCommand(tab.sessionId)) {
      return fail('当前终端正有另一条命令在执行，请等待完成或发送中断。', 'TERMINAL_BUSY')
    }
    const runner = ctx.useTerminal(
      tab,
      label,
      () =>
        service.runVisibleCommand(tab.sessionId, command, {
          signal: ctx.signal,
          timeoutMs,
          onInputStage: ctx.setTerminalInput,
          runId: ctx.runId
        }),
      command === null
    )
    if (!runner) return denied('终端已有输入、通道忙碌或控制权已变化，本次命令未发送。')
    if (command) ctx.progress(`执行命令：${command}`, label)
    const result = await runner.done
    if (result.status === 'failed') {
      if (result.errorCode === 'INPUT_EXPIRED')
        return fail('终端已退出输入提示，未自动重试。', result.errorCode)
      if (result.errorCode === 'CONNECTION_CLOSED')
        return fail(
          '目标终端连接已断开（若刚执行 reboot/shutdown/exit 或重启 sshd 属预期断连；该终端控制权已释放，后续需重新连接后再检查）。',
          result.errorCode
        )
      return fail(
        result.errorCode === 'TERMINAL_BUSY'
          ? '当前终端正忙碌，请稍后再试。'
          : '命令未能成功发送到终端。',
        result.errorCode ?? 'COMMAND_FAILED'
      )
    }
    if (result.state === 'taken_over') {
      return {
        status: 'cancelled',
        summary: '已手动接管，远端命令状态未知',
        detail: command ?? undefined
      }
    }
    if (result.status === 'cancelled') {
      return { status: 'cancelled', summary: '已取消命令等待', detail: command ?? undefined }
    }
    if (result.state === 'interactive') {
      const screenView = await queryTerminalUi(ctx, tab, {
        action: 'read',
        source: 'screen',
        maxBytes: MAX_SHARED_BYTES
      })
      const screen =
        screenView.ok && !screenView.sensitive
          ? shareText(screenView.text ?? '', MAX_SHARED_BYTES)
          : undefined
      return {
        ...ok('已启动全屏交互程序', {
          tabId: tab.id,
          command,
          state: 'interactive',
          buffer: 'alternate',
          ...(screen ? { screen: screen.text, truncated: screen.truncated } : {})
        }),
        detail: command ?? undefined
      }
    }
    const filtered = shareText(result.output, MAX_SHARED_BYTES)
    if (command === null) {
      return ok('已等待终端中的人工输入，本次没有追加命令或按键。请依据返回状态和结果继续。', {
        tabId: tab.id,
        state: result.state,
        output: filtered.text,
        truncated: Boolean(result.truncated || filtered.truncated)
      })
    }
    const summaryMap = {
      completed: '命令执行完成',
      running: '命令仍在运行，已返回当前输出',
      interrupted: '命令已中断',
      closed: '终端连接已关闭',
      rejected: '命令未发送'
    }
    return {
      ...ok(summaryMap[result.state], {
        tabId: tab.id,
        title: cleanText(tab.title),
        command,
        state: result.state,
        atShellPrompt: result.state === 'completed' || result.state === 'interrupted',
        output: filtered.text,
        truncated: Boolean(result.truncated || filtered.truncated)
      }),
      detail: command
    }
  }

  const waitCommand = async (
    ctx: ActionContext,
    tab: AiTab,
    label: string,
    timeoutMs = 30_000
  ): Promise<ActionResult> => {
    if (!service.canRunVisibleCommand(tab.sessionId)) {
      return fail('当前终端正有另一条命令在观察中，请稍后再试。', 'TERMINAL_BUSY')
    }
    const runner = ctx.useTerminal(
      tab,
      label,
      () =>
        service.waitVisibleCommand(tab.sessionId, {
          signal: ctx.signal,
          timeoutMs,
          onInputStage: ctx.setTerminalInput,
          runId: ctx.runId
        }),
      true
    )
    if (!runner) return denied('终端通道忙碌或控制权已变化，无法继续等待。')
    ctx.progress(`等待命令完成（最多 ${Math.round(timeoutMs / 1000)} 秒）`, label)
    const result = await runner.done
    if (result.status === 'failed') {
      if (result.errorCode === 'INPUT_EXPIRED')
        return fail('终端已退出输入提示，未自动重试。', result.errorCode)
      if (result.errorCode === 'CONNECTION_CLOSED')
        return fail(
          '目标终端连接已断开（若正在执行重启或关机命令属预期断连；该终端控制权已释放，后续需重新连接后再检查）。',
          result.errorCode
        )
      return fail('等待终端输出失败。', result.errorCode ?? 'WAIT_FAILED')
    }
    if (result.state === 'taken_over') {
      return { status: 'cancelled', summary: '已手动接管，远端命令状态未知' }
    }
    if (result.status === 'cancelled') {
      return { status: 'cancelled', summary: '已取消命令等待' }
    }
    if (result.state === 'interactive') {
      const screenView = await queryTerminalUi(ctx, tab, {
        action: 'read',
        source: 'screen',
        maxBytes: MAX_SHARED_BYTES
      })
      const screen =
        screenView.ok && !screenView.sensitive
          ? shareText(screenView.text ?? '', MAX_SHARED_BYTES)
          : undefined
      return ok('终端已进入全屏交互程序', {
        tabId: tab.id,
        title: cleanText(tab.title),
        state: 'interactive',
        buffer: 'alternate',
        ...(screen ? { screen: screen.text, truncated: screen.truncated } : {})
      })
    }
    const filtered = shareText(result.output, MAX_SHARED_BYTES)
    const noNewOutput = result.state === 'running' && !result.hasNewOutput
    const summaryMap = {
      completed: '命令已执行完成',
      running: noNewOutput
        ? '命令仍在运行，等待期间无新输出（可能已卡住或速度极慢）'
        : '命令仍在运行，已获取最新输出',
      interrupted: '命令已中断并回到提示符',
      closed: '终端连接已关闭',
      rejected: '未能开始等待'
    }
    return ok(summaryMap[result.state], {
      tabId: tab.id,
      title: cleanText(tab.title),
      state: result.state,
      atShellPrompt: result.state === 'completed' || result.state === 'interrupted',
      noNewOutput,
      output: filtered.text,
      truncated: Boolean(result.truncated || filtered.truncated)
    })
  }

  const interruptCommand = async (
    ctx: ActionContext,
    tab: AiTab,
    label: string,
    timeoutMs = 5_000
  ): Promise<ActionResult> => {
    if (!service.canRunVisibleCommand(tab.sessionId)) {
      return fail('当前终端正忙碌，请稍后再试。', 'TERMINAL_BUSY')
    }
    const runner = ctx.useTerminal(
      tab,
      label,
      () =>
        service.interruptVisibleCommand(tab.sessionId, {
          signal: ctx.signal,
          timeoutMs,
          onInputStage: ctx.setTerminalInput,
          runId: ctx.runId
        }),
      true
    )
    if (!runner) return denied('终端通道忙碌或控制权已变化，未能发送中断。')
    ctx.progress('正在发送 Ctrl+C 中断当前命令', label)
    const result = await runner.done
    if (result.status === 'failed') {
      if (result.errorCode === 'CONNECTION_CLOSED')
        return fail('目标连接已断开，中断结果未知。', result.errorCode)
      return fail('发送中断信号失败。', result.errorCode ?? 'INTERRUPT_FAILED')
    }
    if (result.state === 'taken_over') {
      return { status: 'cancelled', summary: '已手动接管，远端命令状态未知' }
    }
    if (result.status === 'cancelled') {
      return { status: 'cancelled', summary: '已取消中断等待' }
    }
    const filtered = shareText(result.output, MAX_SHARED_BYTES)
    const atShellPrompt = result.state === 'interrupted' || result.state === 'completed'
    return {
      ...ok(
        atShellPrompt
          ? '已发送 Ctrl+C，当前命令已中断并回到提示符'
          : '已发送 Ctrl+C，但进程尚未退出回到提示符',
        {
          tabId: tab.id,
          title: cleanText(tab.title),
          state: result.state,
          atShellPrompt,
          output: filtered.text,
          truncated: Boolean(result.truncated || filtered.truncated)
        }
      ),
      detail: 'Ctrl+C'
    }
  }

  const describeTab = (tab: AiTab): Args => {
    const live = service.describeSession(tab.sessionId)
    return {
      tabId: tab.id,
      connectionId: tab.connectionId,
      title: cleanText(tab.title),
      status: tab.status,
      active: tab.active,
      ...(live
        ? {
            host: live.host,
            port: live.port,
            username: live.username,
            shellReady: live.shellReady
          }
        : {})
    }
  }

  return {
    description:
      '操作可见 SSH 终端（存在多个已连接终端且用户未明确指定目标时，必须先调用 select 弹出选择器由用户指定，严禁自行选定）。run 执行单行命令；wait 继续等待运行中的长命令完成并获取增量输出；interrupt 发送 Ctrl+C 中断当前前台命令并等待回到提示符；select 弹出终端选择器请用户指定目标；read 读屏（source=tail 看输出末尾，screen 看 htop/vim 等全屏界面）；send 发按键(key)或文本(text)；open 按 connectionId 建连。',
    actions: {
      list: {
        title: '查看终端标签',
        access: 'read',
        run: async (ctx) => {
          const tabs = await listUiTabs(ctx)
          return ok(`找到 ${tabs.length} 个终端标签`, {
            tabs: tabs.map(describeTab)
          })
        }
      },

      select: {
        title: '请用户选择目标终端',
        access: 'read',
        fields: {
          reason: {
            ...str(200),
            description: '简明说明需要用户选择终端的原因（如当前存在多个服务器终端，请指定目标）。'
          }
        },
        run: async (ctx, args) => {
          if (ctx.tabId) {
            const tabs = await listUiTabs(ctx)
            const bound = tabs.find((t) => t.id === ctx.tabId)
            if (bound) {
              return ok(`已绑定目标终端「${cleanText(bound.title)}」`, describeTab(bound))
            }
          }
          const tabs = await listUiTabs(ctx)
          const connected = tabs.filter((t) => t.status === 'connected')
          if (!connected.length) {
            return fail('当前没有已连接的终端，请先打开或连接一个会话。', 'NO_CONNECTED_TERMINAL')
          }
          if (connected.length === 1) {
            ctx.bindTarget?.(connected[0])
            return ok(
              `仅有一个已连接终端「${cleanText(connected[0].title)}」`,
              describeTab(connected[0])
            )
          }
          const reason = typeof args.reason === 'string' ? cleanText(args.reason).trim() : undefined
          const chosen = await chooseTab(ctx, service, connected, reason)
          if ('error' in chosen) return chosen.error
          return ok(`用户已选择终端「${cleanText(chosen.tab.title)}」`, describeTab(chosen.tab))
        }
      },

      read: {
        title: '读取终端内容',
        access: 'read',
        fields: {
          tabId: str(128),
          source: {
            ...choice('screen', 'tail'),
            description:
              'tail 读取滚动缓冲区末尾输出（默认）；screen 读取当前可见屏幕或全屏交互界面。'
          },
          lines: { ...integer(1, 500), description: '读取行数（1–500），默认 80。' }
        },
        run: async (ctx, args) => {
          const resolved = await resolveTab(ctx, service, args.tabId, true)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const source = (args.source as 'screen' | 'tail' | undefined) ?? 'tail'
          const lines = typeof args.lines === 'number' ? args.lines : 80
          const view = await queryTerminalUi(ctx, tab, {
            action: 'read',
            source,
            lines,
            maxBytes: MAX_SHARED_BYTES
          })
          if (!view.ok) {
            if (view.sensitive || view.errorCode === 'TERMINAL_BUSY') {
              return ok('当前终端正处于密码或敏感输入提示中，已跳过内容读取', {
                tabId: tab.id,
                sensitive: true
              })
            }
            return fail(view.error ?? '无法读取当前终端内容', view.errorCode ?? 'VIEW_UNAVAILABLE')
          }
          const filtered = shareText(view.text ?? '', MAX_SHARED_BYTES)
          return ok('已读取终端内容', {
            tabId: tab.id,
            title: cleanText(tab.title),
            buffer: view.buffer ?? 'normal',
            source: view.source ?? source,
            text: filtered.text,
            truncated: Boolean(view.truncated || filtered.truncated)
          })
        }
      },

      run: {
        title: '执行终端命令',
        access: 'query',
        fields: {
          tabId: str(128),
          command: {
            ...str(4096),
            description:
              '要执行的单行 Shell 命令（禁止包含换行符或 <<EOF heredoc；受限命令须单独提交，不与 &&/; /| 混写）。'
          },
          purpose: purposeField,
          timeoutMs: timeoutMsField
        },
        required: ['command'],
        run: async (ctx, args) => {
          const command = String(args.command)
          const issue = commandValidationError(command)
          if (issue) {
            return fail(issue.summary, issue.errorCode)
          }
          const readOnly = ctx.mode === 'readonly'
          if (
            ctx.webContext &&
            /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:[\w./-]+\/)?(?:ba|da|z|k)?sh\b/i.test(
              command
            )
          ) {
            return denied('联网任务不能把远程脚本直接交给 Shell 执行。请先核对内容，再分步操作。')
          }
          if (readOnly) {
            const issue = readOnlyCommandIssue(command, ctx.readOnlyCommands)
            if (issue) return denied(issue)
          }
          const review = reviewTerminalCommand(command, ctx.confirmCommands)
          if (review.decision === 'separate') return separateCommand(review.matched)
          const resolved = await resolveTab(ctx, service, args.tabId, true)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const live = service.describeSession(tab.sessionId)
          if (!live?.connected || !live.shellReady) {
            return fail('终端 Shell 尚未就绪，请稍后重试。', 'TERMINAL_NOT_READY')
          }
          const label = `${cleanText(tab.title)} · ${formatDestination(live)}`
          // 已独占的终端可以继续在原标签执行；首次操作和受限确认仍须让用户看到目标。
          const requireActive = review.decision === 'confirm' || !ctx.controlsTerminal(tab)
          if (requireActive && !tab.active) {
            await ctx.ui({ type: 'activate', tabId: tab.id })
          }
          let status = await queryTerminalUi(ctx, tab, { action: 'status' })
          if (!status.ok) return fail('无法确认终端状态，请重新选择目标。', 'BINDING_EXPIRED')
          if (
            (requireActive && !status.active) ||
            service.describeSession(tab.sessionId)?.inputRevision !== live.inputRevision
          )
            return denied('核对期间目标终端或输入已变化，请重新检查目标。')
          if (status.sensitive || status.inputRequired)
            return readOnly
              ? denied('终端正在等待人工输入，只读模式不会向此提示发送命令。')
              : runCommand(ctx, tab, label, null)
          if (status.buffer === 'alternate') {
            return fail(
              '当前终端正运行全屏交互程序（如 htop/vim/less）。请先用 terminal.read 查看画面，或用 terminal.send 发送退出键（如 q 或 Ctrl+C）。',
              'ALTERNATE_SCREEN',
              { tabId: tab.id, buffer: 'alternate' }
            )
          }
          const guarded = readOnly || ctx.webContext || ctx.confirmCommands.length > 0
          // 上一条命令刚完成时，渲染层 xterm 可能尚未刷完最后一帧提示符；短暂等待后复查一次。
          if (guarded && ctx.controlsTerminal(tab) && !live.pendingInput && !status.atShellPrompt) {
            await delay(150, ctx.signal)
            const recheck = await queryTerminalUi(ctx, tab, { action: 'status' })
            if (recheck.ok) status = recheck
          }
          if (guarded && (live.pendingInput || !status.atShellPrompt)) {
            return denied(
              '当前终端尚未回到空闲 Shell 提示符（可能有命令正在运行或已有未提交输入）。请先调用 terminal.wait 等待完成，或调用 terminal.interrupt 发送 Ctrl+C 中断。'
            )
          }
          if (review.decision === 'confirm') {
            await ctx.ask(
              {
                kind: 'approve',
                title: '受限命令确认',
                description: label,
                command: commandPreview(command, review.matched, args.purpose),
                confirmText: '确认执行'
              },
              { forceConfirm: true }
            )
            // 确认框打开期间用户可能在终端启动了交互程序，发送前重新核对原会话。
            status = await queryTerminalUi(ctx, tab, { action: 'status' })
            if (!status.ok || !status.active || status.buffer === 'alternate')
              return fail('终端状态已变化，请重新确认目标。', 'BINDING_EXPIRED')
          }
          await ctx.checkpoint()
          const latest = service.describeSession(tab.sessionId)
          if (
            !latest?.shellReady ||
            latest.inputRevision !== live.inputRevision ||
            status.sensitive ||
            status.inputRequired ||
            (guarded && (latest.pendingInput || !status.atShellPrompt))
          ) {
            return denied('核对期间目标终端或输入已变化，命令未发送。请重新检查目标。')
          }
          return runCommand(
            ctx,
            tab,
            label,
            command,
            typeof args.timeoutMs === 'number' ? args.timeoutMs : 15_000
          )
        }
      },

      wait: {
        title: '等待终端命令完成',
        access: 'read',
        fields: {
          tabId: str(128),
          timeoutMs: timeoutMsField
        },
        run: async (ctx, args) => {
          const resolved = await resolveTab(ctx, service, args.tabId, true)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const live = service.describeSession(tab.sessionId)
          if (!live?.connected || !live.shellReady) {
            return fail('终端 Shell 尚未就绪，请稍后重试。', 'TERMINAL_NOT_READY')
          }
          const label = `${cleanText(tab.title)} · ${formatDestination(live)}`
          const status = await queryTerminalUi(ctx, tab, { action: 'status' })
          if (!status.ok) return fail('无法确认终端状态，请重新选择目标。', 'BINDING_EXPIRED')
          if (status.buffer === 'alternate') {
            const screenView = await queryTerminalUi(ctx, tab, {
              action: 'read',
              source: 'screen',
              maxBytes: MAX_SHARED_BYTES
            })
            const screen =
              screenView.ok && !screenView.sensitive
                ? shareText(screenView.text ?? '', MAX_SHARED_BYTES)
                : undefined
            return ok('终端正处于全屏交互程序中', {
              tabId: tab.id,
              title: cleanText(tab.title),
              state: 'interactive',
              buffer: 'alternate',
              ...(screen ? { screen: screen.text, truncated: screen.truncated } : {})
            })
          }
          if (status.sensitive || status.inputRequired) {
            return ctx.mode === 'readonly'
              ? denied('终端正在等待人工输入，只读模式不会参与交互输入。')
              : runCommand(ctx, tab, label, null)
          }
          if (status.atShellPrompt && !live.pendingInput) {
            const tail = await queryTerminalUi(ctx, tab, {
              action: 'read',
              source: 'tail',
              lines: 80,
              maxBytes: MAX_SHARED_BYTES
            })
            const filtered =
              tail.ok && !tail.sensitive
                ? shareText(tail.text ?? '', MAX_SHARED_BYTES)
                : { text: '', truncated: false }
            return ok('命令已执行完成并回到提示符', {
              tabId: tab.id,
              title: cleanText(tab.title),
              state: 'completed',
              atShellPrompt: true,
              noNewOutput: false,
              output: filtered.text,
              truncated: Boolean((tail.ok && tail.truncated) || filtered.truncated)
            })
          }
          return waitCommand(
            ctx,
            tab,
            label,
            typeof args.timeoutMs === 'number' ? args.timeoutMs : 30_000
          )
        }
      },

      interrupt: {
        title: '中断当前终端命令 (Ctrl+C)',
        access: 'query',
        fields: {
          tabId: str(128),
          timeoutMs: timeoutMsField
        },
        run: async (ctx, args) => {
          const resolved = await resolveTab(ctx, service, args.tabId, true)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const live = service.describeSession(tab.sessionId)
          if (!live?.connected || !live.shellReady) {
            return fail('终端 Shell 尚未就绪。', 'TERMINAL_NOT_READY')
          }
          if (
            ctx.mode === 'readonly' &&
            (!ctx.controlsTerminal(tab) || !service.hasForegroundCommand(tab.sessionId, ctx.runId))
          ) {
            return denied('只读模式仅允许中断本次任务在当前终端启动的前台查询命令。')
          }
          const label = `${cleanText(tab.title)} · ${formatDestination(live)}`
          const requireActive = !ctx.controlsTerminal(tab)
          if (requireActive && !tab.active) {
            await ctx.ui({ type: 'activate', tabId: tab.id })
          }
          await ctx.checkpoint()
          return interruptCommand(
            ctx,
            tab,
            label,
            typeof args.timeoutMs === 'number' ? args.timeoutMs : 5_000
          )
        }
      },

      send: {
        title: '向终端发送按键或文本',
        access: 'write',
        fields: {
          tabId: str(128),
          key: {
            ...choice(...KEY_NAMES),
            description: '发送单个按键或控制键（如 q、Ctrl+C、Enter 等）；与 text 二选一。'
          },
          repeat: integer(1, 10),
          purpose: purposeField,
          text: {
            ...str(4096),
            description: '向终端填入单行文本（不自动回车）；与 key 二选一。'
          }
        },
        run: async (ctx, args) => {
          if (ctx.webContext)
            return denied('联网任务只能通过 terminal.run 提交完整命令，交互输入请在终端手动完成')
          const hasKey = typeof args.key === 'string'
          const hasText = typeof args.text === 'string'
          if (hasKey === hasText) {
            return fail('请只传 key 或 text 其中之一。', 'INVALID_ARGUMENT')
          }
          if (hasText) {
            const text = String(args.text)
            if (!isTerminalCommand(text)) {
              return fail('文本格式无效或包含换行/非法控制字符，已拒绝发送。', 'INVALID_ARGUMENT')
            }
            if (redactSecrets(text) !== text || referencesCredentialFile(text)) {
              return fail(
                '文本包含敏感凭据或引用了受保护凭据文件，已拒绝发送。',
                'CREDENTIAL_BLOCKED'
              )
            }
            const review = reviewTerminalCommand(text, ctx.confirmCommands)
            if (review.decision !== 'allow') return separateCommand(review.matched)
          }
          const resolved = await resolveTab(ctx, service, args.tabId, true)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const live = service.describeSession(tab.sessionId)
          if (!live?.connected || !live.shellReady) {
            return fail('终端 Shell 尚未就绪。', 'TERMINAL_NOT_READY')
          }
          const requireActive = !ctx.controlsTerminal(tab)
          if (requireActive && !tab.active) {
            await ctx.ui({ type: 'activate', tabId: tab.id })
          }
          const before = await queryTerminalUi(ctx, tab, { action: 'status' })
          if (!before.ok) return fail('无法确认终端状态，请重新选择目标。', 'BINDING_EXPIRED')
          const label = `${cleanText(tab.title)} · ${formatDestination(live)}`
          await ctx.checkpoint()
          const latest = service.describeSession(tab.sessionId)
          if (
            !latest?.shellReady ||
            (requireActive && !before.active) ||
            latest.inputRevision !== live.inputRevision
          )
            return denied('目标终端已变化，请重新检查。')
          if (before.sensitive || before.inputRequired) return runCommand(ctx, tab, label, null)
          if (ctx.confirmCommands.length) {
            // 分次填入和历史补全都可能改变最终提交的命令，不能只校验最后一段文本。
            if (hasText && (latest.pendingInput || !before.atShellPrompt))
              return denied(
                '不能在已有输入或交互程序中拼接命令，请将完整命令通过 terminal.run 单独提交。'
              )
            if (
              hasKey &&
              before.buffer !== 'alternate' &&
              ['Enter', 'Ctrl+D', 'Ctrl+R', 'Tab'].includes(String(args.key))
            )
              return denied(
                '不能通过按键提交或补全终端命令，请通过 terminal.run 单独提交完整命令。'
              )
          }
          const sent = ctx.useTerminal(tab, label, () =>
            hasKey
              ? service.sendTerminalKey(
                  tab.sessionId,
                  ctx.runId,
                  String(args.key),
                  typeof args.repeat === 'number' ? args.repeat : 1,
                  before.buffer === 'alternate'
                )
              : service.sendTerminalText(tab.sessionId, ctx.runId, String(args.text))
          )
          if (!sent) return fail('终端已有输入或通道忙碌，按键或文本未发送。', 'INPUT_REJECTED')
          await delay(250, ctx.signal)
          const after = await queryTerminalUi(ctx, tab, { action: 'status' })
          if (after.ok && (after.sensitive || after.inputRequired)) {
            return runCommand(ctx, tab, label, null)
          }
          return ok(hasKey ? `已发送按键 ${String(args.key)}` : '已向终端填入文本', {
            tabId: tab.id,
            ...(after.ok ? { buffer: after.buffer, sensitive: after.sensitive } : {})
          })
        }
      },

      open: {
        title: '连接并打开终端',
        access: 'write',
        fields: {
          connectionId: str(128),
          keyId: {
            ...str(128),
            description:
              '仅当用户指定密钥时填写 app.list_keys 返回的 ID，在本机登录框预选，需用户确认。'
          },
          focus: flag
        },
        required: ['connectionId'],
        run: async (ctx, args) => {
          const target = access.getConnection(String(args.connectionId))
          if (!target) return fail('未找到指定的保存会话，请先用 sessions.list 核对。', 'NOT_FOUND')
          const sessionId = randomUUID()
          const tabId = randomUUID()
          const label = `${cleanText(target.name || target.host)} · ${formatDestination(target)}`
          if (
            ctx.webContext &&
            (ctx.tabId || (ctx.connectionId && ctx.connectionId !== target.id))
          ) {
            return denied('联网任务不能另行连接其他服务器，请核对原始目标')
          }
          ctx.progress('正在建立 SSH 连接', label)
          const loginResult = await access.login(
            target,
            sessionId,
            ctx.signal,
            (line) => {
              if (!ctx.signal.aborted) ctx.progress(line, label)
            },
            typeof args.keyId === 'string' ? args.keyId : undefined
          )
          if (!loginResult.success) {
            return loginResult.cancelled
              ? { status: 'cancelled', summary: '已取消连接' }
              : fail('SSH 连接未完成，请检查网络或认证信息。', 'LOGIN_FAILED')
          }
          let attached = false
          try {
            await ctx.checkpoint()
            attached =
              (await ctx.ui({
                type: 'attach',
                tabId,
                sessionId,
                connectionId: target.id,
                title: target.name || target.host,
                focus: args.focus !== false
              })) === true
            if (!attached) return fail('无法在窗口中打开终端标签。', 'ATTACH_FAILED')
            const shellReady = await service.waitForShell(sessionId, ctx.signal)
            if (!shellReady) {
              service.disconnect(sessionId)
              return fail('终端 Shell 初始化超时。', 'TERMINAL_NOT_READY')
            }
            // 短暂等待欢迎语和首个提示符输出，避免首条命令撞上 MOTD
            await delay(300, ctx.signal)
            if (ctx.webContext) ctx.bindWebTarget?.({ id: tabId, sessionId })
            ctx.trackTerminal(sessionId, tabId, label)
            return ok('终端已连接就绪', {
              tabId,
              connectionId: target.id,
              title: cleanText(target.name || target.host),
              host: target.host,
              port: target.port,
              username: target.username,
              status: 'connected'
            })
          } finally {
            if (!attached) service.disconnect(sessionId)
          }
        }
      },

      activate: {
        title: '切换活动终端标签',
        access: 'write',
        fields: {
          tabId: str(128)
        },
        required: ['tabId'],
        run: async (ctx, args) => {
          const resolved = await resolveTab(ctx, service, args.tabId, false)
          if ('error' in resolved) return resolved.error
          const okSwitch = await ctx.ui({ type: 'activate', tabId: resolved.tab.id })
          if (!okSwitch) return fail('无法切换到指定终端标签。')
          return ok(`已切换到「${cleanText(resolved.tab.title)}」`, { tabId: resolved.tab.id })
        }
      },

      close: {
        title: '关闭终端标签',
        access: 'write',
        fields: {
          tabId: str(128)
        },
        required: ['tabId'],
        run: async (ctx, args) => {
          const resolved = await resolveTab(ctx, service, args.tabId, false)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          if (tab.status === 'connected') {
            await ctx.ask(
              {
                kind: 'approve',
                title: '确认关闭终端',
                description: `即将断开并关闭「${cleanText(tab.title)}」。`,
                confirmText: '关闭终端'
              },
              { forceConfirm: true }
            )
          }
          const closed = await ctx.ui({
            type: 'close',
            targets: [{ tabId: tab.id, sessionId: tab.sessionId, status: tab.status }]
          })
          if (!closed) {
            return fail('关闭终端失败，标签状态可能已变化。', 'CLOSE_FAILED')
          }
          return ok(`已关闭终端「${cleanText(tab.title)}」`, { tabId: tab.id })
        }
      }
    }
  }
}
