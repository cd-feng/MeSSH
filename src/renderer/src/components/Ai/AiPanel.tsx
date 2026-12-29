import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type CSSProperties
} from 'react'
import { App as AntApp, Dropdown, Tooltip, type MenuProps } from 'antd'
import {
  ArrowUpOutlined,
  CheckOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  CloseOutlined,
  CloseCircleOutlined,
  DeleteOutlined,
  FileOutlined,
  HistoryOutlined,
  LoadingOutlined,
  MessageOutlined,
  PauseOutlined,
  PictureOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  SettingOutlined,
  StopOutlined,
  WarningOutlined
} from '@ant-design/icons'
import {
  AI_IMAGE_TYPES,
  AI_REASONING,
  MAX_AI_IMAGES,
  type AiApproval,
  type AiControl,
  type AiMessage,
  type AiMode,
  type AiModelCapabilities,
  type AiQuickPatch,
  type AiReasoning,
  type AiRun,
  type AiStep
} from '../../../../shared/ai'
import { aiError, useAiStore } from '../../stores/aiStore'
import { useTerminalStore } from '../../stores/terminalStore'
import { AiTerminalActions } from '../Terminal/AiTerminalControl'
import { focusTerminalInput } from '../Terminal/terminal-observer'
import { Sparkle } from './AiButton'
import { AiMarkdown } from './AiMarkdown'
import { AiThoughtLine } from './AiThoughtLine'
import { AiTarget } from './AiTarget'
import { AiDraftImages } from './AiDraftImages'
import { addDraftImages } from './draft-images'
import { defaultQuickPromptDeck, type QuickPrompt } from './quick-prompts'
import { promptTarget } from './target'
import './AiPanel.css'

const MODES: Record<AiMode, string> = { readonly: '只读', full: '完全控制' }
const MODE_DESC: Record<AiMode, string> = {
  readonly: '允许查询、读屏和设置中选定的只读命令',
  full: '自主执行操作，受限命令需确认'
}
const REASONING_LABELS: Record<AiReasoning, string> = {
  default: '默认',
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高'
}
const REASONING_MENU_LABELS: Record<AiReasoning, string> = {
  default: '默认（跟随模型）',
  off: '关闭推理',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高'
}

function ChevronDownIcon(): JSX.Element {
  return (
    <svg
      className="ai-pill-chevron"
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 4.5 6 7.5 9 4.5" />
    </svg>
  )
}

function ReasoningIcon(): JSX.Element {
  return (
    <svg
      className="ai-reasoning-icon"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13 2 4 14h7l-1 8 10-12h-7l0-8Z" />
    </svg>
  )
}

function SendPlaneIcon(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21.2 3.4 10.6 14" />
      <path d="M21.2 3.4 14.3 20.6 10.6 14 3.4 10.3 21.2 3.4Z" />
    </svg>
  )
}
const statuses: Record<AiStep['status'], string> = {
  running: '进行中',
  ok: '完成',
  failed: '失败',
  denied: '未批准',
  partial: '部分完成',
  unknown: '结果未知',
  cancelled: '已取消'
}
const phases: Record<AiRun['phase'], string> = {
  thinking: '正在回复',
  working: '正在执行',
  waiting: '等待确认',
  paused: '已暂停',
  stopping: '正在停止'
}

function moveSpotlight(event: React.PointerEvent<HTMLButtonElement>): void {
  if (event.pointerType !== 'mouse') return
  const card = event.currentTarget
  const bounds = card.getBoundingClientRect()
  card.style.setProperty('--spot-x', `${event.clientX - bounds.left}px`)
  card.style.setProperty('--spot-y', `${event.clientY - bounds.top}px`)
}

function AiIconButton({
  label,
  icon,
  click,
  disabled
}: {
  label: string
  icon: ReactNode
  click: () => void
  disabled?: boolean
}): JSX.Element {
  return (
    <Tooltip title={label}>
      <button
        type="button"
        className="ai-icon-btn"
        aria-label={label}
        disabled={disabled}
        onClick={click}
      >
        {icon}
      </button>
    </Tooltip>
  )
}

function stepIcon(status: AiStep['status']): JSX.Element {
  return status === 'running' ? (
    <LoadingOutlined />
  ) : status === 'ok' ? (
    <CheckCircleOutlined />
  ) : status === 'failed' ? (
    <CloseCircleOutlined />
  ) : status === 'cancelled' ? (
    <StopOutlined />
  ) : (
    <WarningOutlined />
  )
}

function stepDetail({ tool, action, detail }: AiStep): ReactNode {
  if (!detail || tool !== 'web' || (action !== 'read' && action !== 'browse')) return detail
  const source = /^来源：(https:\/\/[^\s\\]+)(?=\n|$)/.exec(detail)
  if (!source) return detail
  const url = URL.parse(source[1])
  if (!url || url.protocol !== 'https:' || url.username || url.password) return detail
  return (
    <>
      来源：
      <a href={url.href} target="_blank" rel="noreferrer" className="ai-md-link">
        {url.href}
      </a>
      {detail.slice(source[0].length)}
    </>
  )
}

function StepGroup({ steps, run }: { steps: AiStep[]; run?: AiRun }): JSX.Element {
  const running = [...steps].reverse().find((s) => s.status === 'running')
  const waiting =
    running &&
    run?.phase === 'working' &&
    running.runId === run.id &&
    run.terminalInput?.stage === 'waiting'
  const failed = steps.filter((s) => s.status === 'failed').length
  const warned = steps.filter((s) => ['denied', 'partial', 'unknown'].includes(s.status)).length
  // 主动接管会取消命令等待，不代表远端执行失败。
  const cancelled = steps.filter((s) => s.status === 'cancelled').length
  const overall: AiStep['status'] = running
    ? 'running'
    : failed
      ? 'failed'
      : warned
        ? 'unknown'
        : cancelled
          ? 'cancelled'
          : 'ok'
  const label = running
    ? `${running.title}${steps.length > 1 ? `（共 ${steps.length} 步）` : ''}`
    : steps.length === 1
      ? steps[0].title
      : `已调用 ${steps.length} 个工具`
  const badge = waiting
    ? '等待输入'
    : running
      ? '进行中'
      : failed + warned > 0
        ? `${failed + warned} 项异常`
        : cancelled && steps.length > 1
          ? `${cancelled} 项取消`
          : statuses[overall]
  return (
    <details className="ai-step-group" data-status={overall}>
      <summary>
        <span className="ai-step-icon">
          {waiting ? <ClockCircleOutlined /> : stepIcon(overall)}
        </span>
        <span className="ai-step-title">{label}</span>
        <small>{badge}</small>
        <RightOutlined className="ai-step-chevron" />
      </summary>
      <div className="ai-step-list">
        {steps.map((entry) => (
          <div className="ai-step" data-status={entry.status} key={entry.operationId}>
            <div className="ai-step-head">
              <span className="ai-step-icon">{stepIcon(entry.status)}</span>
              <span>{entry.title}</span>
              <code>
                {entry.tool}.{entry.action}
              </code>
              <small>{statuses[entry.status]}</small>
            </div>
            <div className="ai-step-body">
              <div>{entry.summary}</div>
              {entry.detail && <pre>{stepDetail(entry)}</pre>}
              {entry.exitCode !== undefined && <small>退出码 {entry.exitCode}</small>}
            </div>
          </div>
        ))}
      </div>
    </details>
  )
}

type FeedBlock =
  | { kind: 'message'; entry: AiMessage }
  | { kind: 'thinking'; entry: AiMessage }
  | { kind: 'steps'; key: string; steps: AiStep[] }

function groupEntries(entries: Array<AiMessage | AiStep>): FeedBlock[] {
  const blocks: FeedBlock[] = []
  for (const entry of entries) {
    if (entry.kind === 'message') {
      blocks.push({ kind: entry.role === 'thinking' ? 'thinking' : 'message', entry })
      continue
    }
    const last = blocks.at(-1)
    if (last?.kind === 'steps') last.steps.push(entry)
    else blocks.push({ kind: 'steps', key: entry.operationId, steps: [entry] })
  }
  return blocks
}

function CommandPreview({ command }: { command: NonNullable<AiApproval['command']> }): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="ai-command-preview">
      <div className="ai-command-source" data-expanded={expanded}>
        <CodeOutlined aria-hidden="true" />
        <code dir="ltr">{command.text}</code>
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? '收起完整命令' : '展开完整命令'}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起' : '展开'} <RightOutlined />
        </button>
      </div>
      <div className="ai-command-purpose">
        <strong>{command.fromModel ? 'AI 说明' : '命令用途'}</strong>
        <p>{command.purpose}</p>
      </div>
      <div className="ai-command-matches">
        <WarningOutlined /> 命中受限命令
        {command.restricted.map((name) => (
          <code key={name}>{name}</code>
        ))}
      </div>
    </div>
  )
}

function Approval({ approval, runId }: { approval: AiApproval; runId: string }): JSX.Element {
  const { message } = AntApp.useApp()
  const [selected, setSelected] = useState(() =>
    approval.kind === 'batch' ? (approval.items?.map((i) => i.id) ?? []) : []
  )
  const [sent, setSent] = useState(false)
  const reply = async (accept: boolean): Promise<void> => {
    if (sent) return
    setSent(true)
    try {
      await window.api.ai.decide({ runId, approvalId: approval.id, accept, selected })
    } catch (error) {
      setSent(false)
      message.error(aiError(error))
    }
  }
  return (
    <section className="ai-approval" aria-label="操作确认">
      <h4>{approval.title}</h4>
      <div className="ai-approval-info">
        <p>{approval.description}</p>
        {approval.command && <CommandPreview command={approval.command} />}
        {approval.items?.map((item) => (
          <label key={item.id}>
            <input
              type={approval.kind === 'select' ? 'radio' : 'checkbox'}
              checked={selected.includes(item.id)}
              onChange={(e) => {
                if (approval.kind === 'select') setSelected([item.id])
                else
                  setSelected(
                    e.target.checked
                      ? [...selected, item.id]
                      : selected.filter((id) => id !== item.id)
                  )
              }}
            />
            <span>
              {item.label}
              {item.description && <small>{item.description}</small>}
            </span>
          </label>
        ))}
        {approval.items?.some((item) => item.command) && (
          <details className="ai-command-list">
            <summary>查看已选目标的执行命令</summary>
            {approval.items
              .filter((item) => item.command && selected.includes(item.id))
              .map((item) => (
                <pre key={item.id}>{item.command}</pre>
              ))}
          </details>
        )}
        {approval.detail && <pre>{approval.detail}</pre>}
      </div>
      <div className="ai-buttons">
        <button disabled={sent} onClick={() => void reply(false)}>
          取消
        </button>
        <button
          className="ai-primary"
          disabled={sent || (approval.kind !== 'approve' && !selected.length)}
          onClick={() => void reply(true)}
        >
          {approval.confirmText ?? '确认执行'}
          {approval.kind === 'batch' ? ' ' + selected.length + ' 项' : ''}
        </button>
      </div>
    </section>
  )
}

function History({ close }: { close: () => void }): JSX.Element {
  const { message } = AntApp.useApp()
  const { state, select } = useAiStore()
  const [confirmClear, setConfirmClear] = useState(false)
  const hasThreads = state.conversations.length > 0
  const clearAll = async (): Promise<void> => {
    try {
      await window.api.ai.forgetAll()
      setConfirmClear(false)
    } catch (e) {
      message.error(aiError(e))
    }
  }
  return (
    <section className="ai-history">
      <div className="ai-history-head">
        <h4>对话记录</h4>
        <div className="ai-history-actions">
          {hasThreads &&
            (confirmClear ? (
              <>
                <button
                  type="button"
                  className="ai-history-danger"
                  disabled={!!state.run}
                  onClick={() => void clearAll()}
                >
                  确认清空
                </button>
                <button type="button" onClick={() => setConfirmClear(false)}>
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className="ai-history-danger"
                disabled={!!state.run}
                onClick={() => setConfirmClear(true)}
              >
                清空全部
              </button>
            ))}
          <button type="button" onClick={close}>
            返回
          </button>
        </div>
      </div>
      {!state.conversations.length && <p>暂无对话</p>}
      {state.conversations.map((thread) => (
        <div className="ai-thread" key={thread.id}>
          <button
            className="ai-thread-item"
            onClick={() => {
              select(thread.id)
              close()
            }}
          >
            <MessageOutlined />
            <span>{thread.title}</span>
          </button>
          <AiIconButton
            label="删除对话"
            icon={<DeleteOutlined />}
            disabled={thread.id === state.run?.conversationId}
            click={() =>
              void window.api.ai.forget(thread.id).catch((e) => message.error(aiError(e)))
            }
          />
        </div>
      ))}
    </section>
  )
}

interface DraftAttachment {
  path: string
  name: string
  size: number
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function Assistant({ configure }: { configure: () => void }): JSX.Element {
  const {
    state,
    thread,
    draft,
    draftImages,
    config,
    select,
    show,
    width,
    history,
    setHistory,
    sending,
    target
  } = useAiStore()
  const { message } = AntApp.useApp()
  const [choosing, setChoosing] = useState(false)
  const [attachmentMenuOpen, setAttachmentMenuOpen] = useState(false)
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const [capabilities, setCapabilities] = useState<AiModelCapabilities>()
  const [examples, setExamples] = useState<QuickPrompt[]>(() => defaultQuickPromptDeck.next(5))
  const current = state.conversations.find((c) => c.id === thread)
  const run = state.run
  const currentRun = run?.conversationId === thread ? run : undefined
  const thinkingId = currentRun?.thinkingId
  const hasMessages = !!current?.entries.length
  const showingHistory = history && !run?.approval && !run?.terminalInput
  const waitingForInput = run?.terminalInput?.stage === 'waiting'
  const terminalControl =
    run?.terminalControls?.find((control) => control.tabId === run.tabId) ??
    run?.terminalControls?.at(-1)
  const log = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const imagePicker = useRef<HTMLInputElement>(null)
  const follow = useRef(true)
  const enabled = config.enabled && !!config.baseUrl && !!config.model

  useEffect(() => {
    if (target && !useAiStore.getState().state.run) input.current?.focus()
  }, [target])

  // 只查询本地目录；未登记的兼容网关可尝试直接发送图片。
  useEffect(() => {
    if (!enabled) return
    let alive = true
    void window.api.ai
      .modelCapabilities(config.protocol, config.model)
      .then((res) => {
        if (alive) setCapabilities(res)
      })
      .catch(() => {
        if (alive) setCapabilities(undefined)
      })
    return () => {
      alive = false
    }
  }, [enabled, config.protocol, config.model])

  // 自动根据输入内容平滑撑高输入框。
  useEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(136, Math.max(40, el.scrollHeight))}px`
  }, [draft, enabled, history])

  const reasoningOptions: readonly AiReasoning[] = capabilities?.levels ?? AI_REASONING
  const activeReasoning: AiReasoning = reasoningOptions.includes(config.reasoning)
    ? config.reasoning
    : 'default'
  const activeMode: AiMode = run?.mode ?? config.mode
  const refreshExamples = (): void => setExamples(defaultQuickPromptDeck.next(5))

  const appendAttachments = (incoming: DraftAttachment[]): void => {
    if (!incoming.length) return
    setAttachments((prev) => {
      const merged = [...prev]
      for (const item of incoming) {
        if (merged.some((x) => x.path === item.path)) continue
        if (merged.length >= 10) {
          message.warning('单次最多附加 10 个文件')
          break
        }
        merged.push(item)
      }
      return merged
    })
    input.current?.focus()
  }

  const pickLocalFiles = async (): Promise<void> => {
    if (!enabled || run || sending) return
    try {
      const picked = await window.api.ai.selectFiles()
      appendAttachments(picked)
    } catch (error) {
      message.error(aiError(error))
    }
  }

  const addImages = (files: File[]): void => {
    void addDraftImages(files, (error) => message.error(error))
    input.current?.focus()
  }

  const pasteImages = (event: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    const clipboard = event.clipboardData
    const files = Array.from(clipboard.files).filter((file) => file.type.startsWith('image/'))
    if (!files.length) {
      for (const item of clipboard.items) {
        if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (!files.length) return
    event.preventDefault()
    addImages(files)
  }

  const attachmentMenu: MenuProps = {
    items: [
      {
        key: 'file',
        icon: <FileOutlined />,
        label: '上传文件',
        title: '添加本地文件，供 SFTP 上传',
        onClick: () => void pickLocalFiles()
      },
      {
        key: 'image',
        icon: <PictureOutlined />,
        label: '上传图片',
        title: `添加图片给 AI 分析，也可直接粘贴（最多 ${MAX_AI_IMAGES} 张）`,
        onClick: () => imagePicker.current?.click()
      }
    ]
  }

  const reasoningMenu: MenuProps = {
    selectable: true,
    selectedKeys: [activeReasoning],
    items: reasoningOptions.map((level) => ({
      key: level,
      label: (
        <span className="ai-menu-row">
          <span className="ai-menu-label">{REASONING_MENU_LABELS[level]}</span>
          {level === activeReasoning && <CheckOutlined className="ai-menu-check" />}
        </span>
      )
    })),
    onClick: ({ key }) => {
      const next = key as AiReasoning
      if (next !== config.reasoning) void applyQuick({ reasoning: next })
    }
  }

  const modeMenu: MenuProps = {
    selectable: true,
    selectedKeys: [activeMode],
    items: (Object.keys(MODES) as AiMode[]).map((id) => ({
      key: id,
      label: (
        <span className="ai-menu-mode-item">
          <span className="ai-menu-row">
            <span className="ai-menu-label">{MODES[id]}</span>
            {id === activeMode && <CheckOutlined className="ai-menu-check" />}
          </span>
          <small className="ai-menu-desc">{MODE_DESC[id]}</small>
        </span>
      )
    })),
    onClick: ({ key }) => {
      const next = key as AiMode
      if (next !== config.mode) void applyQuick({ mode: next })
    }
  }
  const preparingImages = draftImages.some((item) => !item.image)
  const unsupportedImages = draftImages.length > 0 && capabilities?.supportsImages === false
  const canSend =
    enabled &&
    !run &&
    !sending &&
    !preparingImages &&
    !unsupportedImages &&
    (!!draft.trim() || attachments.length > 0 || draftImages.length > 0)
  const send = async (): Promise<void> => {
    if (!canSend) return
    const assistant = useAiStore.getState()
    if (assistant.sending || assistant.state.run || assistant.draftImages !== draftImages) return
    const images = draftImages.flatMap((item) => item.image ?? [])
    useAiStore.setState({ sending: true })
    follow.current = true
    try {
      const id = await window.api.ai.start({
        conversationId: thread,
        text: draft.trim(),
        mode: config.mode,
        ...(images.length ? { images } : {}),
        ...(attachments.length
          ? { attachments: attachments.map(({ path, name }) => ({ path, name })) }
          : {}),
        ...promptTarget(draft)
      })
      useAiStore.setState({ thread: id, draft: '', draftImages: [] })
      setAttachments([])
    } catch (error) {
      message.error(aiError(error))
    } finally {
      useAiStore.setState({ sending: false })
    }
  }
  const hasFiles = (e: React.DragEvent): boolean =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files')
  const handleDragEnter = (e: React.DragEvent): void => {
    if (!enabled || !hasFiles(e)) return
    e.preventDefault()
    dragDepth.current++
    setDragging(true)
  }
  const handleDragOver = (e: React.DragEvent): void => {
    if (!enabled || !hasFiles(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }
  const handleDragLeave = (e: React.DragEvent): void => {
    if (!enabled || !hasFiles(e)) return
    e.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragging(false)
  }
  const handleDrop = (e: React.DragEvent): void => {
    if (!enabled || !hasFiles(e)) return
    e.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    const dropped = Array.from(e.dataTransfer.files ?? [])
    if (!dropped.length || showingHistory || sending || run?.approval || run?.terminalInput) return
    const images = dropped.filter((file) => file.type.startsWith('image/'))
    if (images.length) addImages(images)
    if (images.length === dropped.length) return
    const incoming: DraftAttachment[] = []
    for (const file of dropped) {
      if (file.type.startsWith('image/')) continue
      let filePath = ''
      try {
        filePath = window.api.ai.getFilePath(file)
      } catch {
        filePath = ''
      }
      if (!filePath) continue
      incoming.push({
        path: filePath,
        name: file.name || filePath.replace(/^.*[/\\]/, ''),
        size: file.size
      })
    }
    if (!incoming.length) {
      message.warning('无法读取拖入的本地文件路径')
      return
    }
    appendAttachments(incoming)
  }
  const applyQuick = async (patch: AiQuickPatch): Promise<void> => {
    if (run) return
    useAiStore.setState((old) => ({ config: { ...old.config, ...patch } }))
    try {
      const saved = await window.api.ai.updateQuick(patch)
      useAiStore.setState({ config: saved })
    } catch (error) {
      message.error(aiError(error))
      try {
        const latest = await window.api.ai.getConfig()
        useAiStore.setState({ config: latest })
      } catch {
        // 忽略二次拉取异常
      }
    }
  }
  const control = (cmd: AiControl): void => {
    if (run) void window.api.ai.control(run.id, cmd).catch((error) => message.error(aiError(error)))
  }
  // 允许用户在流式输出时向上阅读。摘要折叠和本轮结束后，在绘制前定位到最新回复。
  useLayoutEffect(() => {
    follow.current = true
  }, [thread, showingHistory, currentRun?.id, thinkingId])
  useLayoutEffect(() => {
    const el = log.current
    if (el && follow.current) el.scrollTop = hasMessages ? el.scrollHeight : 0
  }, [current, hasMessages, showingHistory, enabled, currentRun?.id, thinkingId])
  useEffect(() => {
    const el = log.current
    if (!el || !hasMessages) return
    const resize = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight
    })
    resize.observe(el)
    return () => resize.disconnect()
  }, [enabled, showingHistory, hasMessages])
  const setWidth = (value: number): void =>
    useAiStore.setState({ width: Math.min(660, Math.max(320, value)) })
  return (
    <>
      <div
        role="separator"
        aria-label="调整 AI 侧栏宽度"
        aria-orientation="vertical"
        aria-valuenow={width}
        aria-valuemin={320}
        aria-valuemax={660}
        tabIndex={0}
        className="ai-resizer"
        onPointerDown={(e) => {
          if (!e.button) e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            setWidth(Math.min(window.innerWidth - 330, window.innerWidth - e.clientX))
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault()
            setWidth(width + (e.key === 'ArrowLeft' ? 16 : -16))
          }
        }}
      />
      <aside
        className="ai-panel"
        aria-label="AI 助手面板"
        style={{ '--ai-width': width + 'px' } as CSSProperties}
        onKeyDown={(e) => {
          // Dropdown 在 window 上处理收起菜单和归还焦点，其余按键仍与终端快捷键隔离。
          if (attachmentMenuOpen && (e.key === 'Escape' || e.key === 'Tab')) return
          e.stopPropagation()
        }}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="ai-aurora" aria-hidden="true" />
        <header className="ai-panel-header">
          <h3>
            <Sparkle />
            <span className="ai-gradient-text">AI 助手</span>
          </h3>
          <div className="ai-target-slot">
            {enabled && !showingHistory && (
              <AiTarget open={choosing} onOpen={setChoosing} run={run} sending={sending} />
            )}
          </div>
          <div className="ai-header-actions">
            <AiIconButton
              label="新对话"
              icon={<PlusOutlined />}
              disabled={!!run || sending}
              click={() => {
                setHistory(false)
                select()
                refreshExamples()
                input.current?.focus()
              }}
            />
            <AiIconButton
              label="对话记录"
              icon={<HistoryOutlined />}
              disabled={!!run?.terminalInput || !!run?.approval}
              click={() => setHistory(!history)}
            />
            <AiIconButton label="收起 AI 助手" icon={<CloseOutlined />} click={() => show(false)} />
          </div>
        </header>
        {showingHistory ? (
          <History close={() => setHistory(false)} />
        ) : !enabled ? (
          <div className="ai-empty">
            <div className="ai-emblem">
              <Sparkle size={30} />
            </div>
            <h3>{config.baseUrl ? 'AI 助手未启用' : '连接你的 AI 模型'}</h3>
            <p>配置模型后，即可在这里查询会话、查看终端输出或处理远端文件。</p>
            <button type="button" className="ai-primary" onClick={configure}>
              <SettingOutlined />
              {config.baseUrl ? '前往设置' : '配置 AI'}
            </button>
          </div>
        ) : (
          <>
            <button type="button" className="ai-show-files" onClick={() => show(false)}>
              查看文件
            </button>
            <div
              className="ai-feed"
              ref={log}
              role="log"
              aria-label="对话内容"
              onScroll={(e) => {
                const el = e.currentTarget
                follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 45
              }}
            >
              {!hasMessages && (
                <section className="ai-start">
                  <div className="ai-start-hero">
                    <div className="ai-emblem">
                      <Sparkle size={24} />
                    </div>
                    <div className="ai-start-heading">
                      <h3>想完成什么任务？</h3>
                      <button
                        type="button"
                        className="ai-start-refresh"
                        onClick={refreshExamples}
                        title="换一批推荐提示词"
                      >
                        <ReloadOutlined />
                        换一批
                      </button>
                    </div>
                  </div>
                  <div className="ai-start-list">
                    {examples.map((item) => (
                      <button
                        type="button"
                        key={item.text}
                        className="ai-start-item"
                        onPointerMove={moveSpotlight}
                        onClick={() => {
                          useAiStore.setState({ draft: item.text })
                          input.current?.focus()
                        }}
                      >
                        <span className="ai-start-tag">{item.tag}</span>
                        <span className="ai-start-text">{item.text}</span>
                        <ArrowUpOutlined className="ai-start-arrow" rotate={45} />
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {groupEntries(current?.entries ?? []).map((block) => {
                if (block.kind === 'steps')
                  return <StepGroup key={block.key} steps={block.steps} run={currentRun} />
                if (block.kind === 'thinking') {
                  return (
                    <AiThoughtLine
                      key={block.entry.id}
                      entry={block.entry}
                      active={block.entry.id === thinkingId}
                    />
                  )
                }
                return (
                  <div key={block.entry.id} className={'ai-message ai-message-' + block.entry.role}>
                    {block.entry.attachments?.length || block.entry.imageCount ? (
                      <div className="ai-message-files">
                        {block.entry.imageCount && (
                          <span
                            className="ai-file-badge"
                            title="历史记录不保存图片，如需重新分析请再添加一次"
                          >
                            <PictureOutlined />
                            {block.entry.imageCount} 张图片
                          </span>
                        )}
                        {block.entry.attachments?.map((file) => (
                          <span key={file.id} className="ai-file-badge" title={file.name}>
                            <FileOutlined />
                            <span className="ai-file-name">{file.name}</span>
                            <small>{formatSize(file.size)}</small>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {block.entry.role === 'assistant' ? (
                      <AiMarkdown text={block.entry.text} />
                    ) : (
                      block.entry.text
                    )}
                  </div>
                )
              })}
            </div>
            {run?.approval && (
              <Approval key={run.approval.id} runId={run.id} approval={run.approval} />
            )}
            {run?.phase === 'working' && run.terminalInput && (
              <div className="ai-terminal-input" role="status">
                <strong>{waitingForInput ? '等待终端输入' : '已提交，等待终端响应'}</strong>
                <span>
                  {waitingForInput
                    ? '请直接在终端输入，无需接管。按回车后，AI 会自动继续。'
                    : '若终端再次提示，请在终端中重试。'}
                </span>
              </div>
            )}
            {run && (
              <div className="ai-running">
                <span role="status">
                  {run.phase === 'thinking' && run.retry
                    ? `连接中断，正在重试 ${run.retry.attempt}/${run.retry.limit}`
                    : run.phase === 'working' && run.terminalInput
                      ? null
                      : run.phase === 'thinking' && run.thinkingId
                        ? '正在思考'
                        : phases[run.phase]}
                </span>
                {run.tabId && (
                  <button
                    onClick={() => {
                      const { tabs, setActiveTab } = useTerminalStore.getState()
                      const tab = tabs.find((item) => item.id === run.tabId)
                      if (
                        !tab ||
                        (terminalControl && tab.sessionId !== terminalControl.sessionId) ||
                        (run.terminalInput && tab.sessionId !== run.terminalInput.sessionId)
                      )
                        return
                      setActiveTab(tab.id)
                      requestAnimationFrame(() => focusTerminalInput(tab.id, tab.sessionId))
                    }}
                  >
                    {run.terminalInput ? '前往终端' : '目标终端'}
                  </button>
                )}
                {terminalControl && run.phase !== 'stopping' && (
                  <AiTerminalActions runId={run.id} control={terminalControl} panel />
                )}
                {run.phase !== 'waiting' && run.phase !== 'stopping' && (
                  <AiIconButton
                    label={run.phase === 'paused' ? '继续' : '暂停'}
                    icon={run.phase === 'paused' ? <PlayCircleOutlined /> : <PauseOutlined />}
                    click={() => control(run.phase === 'paused' ? 'resume' : 'pause')}
                  />
                )}
                <AiIconButton
                  label="停止"
                  icon={<StopOutlined />}
                  click={() => control('cancel')}
                />
              </div>
            )}
            {attachments.length > 0 && (
              <div className="ai-attachments" aria-label="已附加文件">
                {attachments.map((file) => (
                  <div key={file.path} className="ai-attachment-chip" title={file.path}>
                    <FileOutlined className="ai-attachment-icon" />
                    <span className="ai-attachment-name">{file.name}</span>
                    <small className="ai-attachment-size">{formatSize(file.size)}</small>
                    <button
                      type="button"
                      className="ai-attachment-remove"
                      aria-label={`移除 ${file.name}`}
                      onClick={() =>
                        setAttachments((prev) => prev.filter((item) => item.path !== file.path))
                      }
                    >
                      <CloseOutlined />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="ai-compose" data-dragging={dragging || undefined}>
              {dragging && <div className="ai-drop-hint">图片供 AI 分析，其他文件供 SFTP 上传</div>}
              <AiDraftImages unsupported={unsupportedImages} />
              <textarea
                aria-label="发给 AI 助手"
                placeholder={
                  config.webEnabled
                    ? '输入指令、粘贴图片或链接，@ 选择目标…'
                    : '输入指令、粘贴图片或用 @ 选择目标…'
                }
                maxLength={100000}
                value={draft}
                ref={input}
                rows={1}
                readOnly={sending || !!run?.terminalInput}
                onPaste={pasteImages}
                onChange={(e) => {
                  if (!run && e.target.value === draft + '@' && (!draft || /\s$/.test(draft))) {
                    setChoosing(true)
                    return
                  }
                  useAiStore.setState({ draft: e.target.value })
                }}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229
                  ) {
                    e.preventDefault()
                    void send()
                  }
                }}
              />
              <div className="ai-controls">
                <div className="ai-controls-left">
                  <Dropdown
                    menu={attachmentMenu}
                    trigger={['click']}
                    placement="topLeft"
                    overlayClassName="ai-composer-dropdown"
                    autoFocus
                    disabled={!!run || sending}
                    onOpenChange={setAttachmentMenuOpen}
                  >
                    <button
                      type="button"
                      aria-label="添加附件"
                      aria-haspopup="menu"
                      aria-expanded={attachmentMenuOpen}
                      title="上传文件或图片"
                      className="ai-attach-btn"
                      disabled={!!run || sending}
                    >
                      <PlusOutlined />
                    </button>
                  </Dropdown>
                  <input
                    hidden
                    type="file"
                    ref={imagePicker}
                    accept={AI_IMAGE_TYPES.join(',')}
                    multiple
                    onChange={(event) => {
                      addImages(Array.from(event.currentTarget.files ?? []))
                      event.currentTarget.value = ''
                    }}
                  />
                  <Dropdown
                    menu={reasoningMenu}
                    trigger={['click']}
                    placement="topLeft"
                    disabled={!!run || reasoningOptions.length <= 1}
                    overlayClassName="ai-composer-dropdown"
                  >
                    <button
                      type="button"
                      aria-label="推理等级"
                      title={`推理等级：${REASONING_MENU_LABELS[activeReasoning]}`}
                      className="ai-select-pill ai-ghost-pill ai-reasoning-pill"
                      disabled={!!run || reasoningOptions.length <= 1}
                    >
                      <ReasoningIcon />
                      <span className="ai-pill-label">{REASONING_LABELS[activeReasoning]}</span>
                      <ChevronDownIcon />
                    </button>
                  </Dropdown>
                </div>
                <div className="ai-controls-right">
                  <Dropdown
                    menu={modeMenu}
                    trigger={['click']}
                    placement="topRight"
                    disabled={!!run}
                    overlayClassName="ai-composer-dropdown ai-mode-dropdown"
                  >
                    <button
                      type="button"
                      aria-label="执行模式"
                      className="ai-select-pill ai-mode-pill"
                      data-mode={activeMode}
                      disabled={!!run}
                    >
                      <span className="ai-pill-label">{MODES[activeMode]}</span>
                      <ChevronDownIcon />
                    </button>
                  </Dropdown>
                  <button
                    type="button"
                    aria-label="发送"
                    className="ai-send"
                    disabled={!canSend}
                    onClick={() => void send()}
                  >
                    <SendPlaneIcon />
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </aside>
    </>
  )
}

export function AiPanel({ configure }: { configure: () => void }): JSX.Element | null {
  const open = useAiStore((s) => s.open)
  return open ? <Assistant configure={configure} /> : null
}
