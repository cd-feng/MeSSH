import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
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
  CodeOutlined,
  CompressOutlined,
  CloseOutlined,
  DeleteOutlined,
  DesktopOutlined,
  FileOutlined,
  HistoryOutlined,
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
  AUTO_COMPACT_RATIO,
  MAX_AI_IMAGES,
  type AiApproval,
  type AiContextUsage,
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
import { useConnectionStore } from '../../stores/connectionStore'
import { useTerminalStore } from '../../stores/terminalStore'
import { sessionAddress } from '../Layout/recent-sessions'
import { AiTerminalActions } from '../Terminal/AiTerminalControl'
import { focusTerminalInput } from '../Terminal/terminal-observer'
import { Sparkle } from './AiButton'
import { AiMarkdown } from './AiMarkdown'
import { AiMentionMenu } from './AiMentionMenu'
import { AiModelPicker } from './AiModelPicker'
import { findMentionTrigger, type MentionOption, type MentionTrigger } from './mention'
import { AiProcessGroup } from './AiProcessGroup'
import { AiThoughtLine } from './AiThoughtLine'
import { AiDraftImages } from './AiDraftImages'
import { addDraftImages } from './draft-images'
import { groupFeedEntries } from './feed-groups'
import { defaultQuickPromptDeck, type QuickPrompt } from './quick-prompts'
import { identity, promptTarget } from './target'
import './AiPanel.css'

const MODES: Record<AiMode, string> = { readonly: '只读', full: '控制' }
const MODE_DESC: Record<AiMode, string> = {
  readonly: '允许查询、读屏和设置中选定的只读命令',
  full: '自主执行操作，受限命令需确认'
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

function ModeShieldIcon({ control }: { control: boolean }): JSX.Element {
  return (
    <svg
      className="ai-mode-icon"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3 5 6v6c0 4.6 3 8.1 7 9.5 4-1.4 7-4.9 7-9.5V6l-7-3Z" />
      {control ? (
        <>
          <path d="M12 8.5v4.2" />
          <circle cx="12" cy="15.8" r="0.8" fill="currentColor" stroke="none" />
        </>
      ) : (
        <path d="m9.5 12 1.8 1.8 3.6-3.8" />
      )}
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
  const [selected, setSelected] = useState<string[]>(() => {
    if (approval.kind === 'batch') return approval.items?.map((i) => i.id) ?? []
    if (approval.kind === 'select' && approval.items?.length) {
      const preferred =
        approval.items.find((i) => i.description?.includes('当前活动')) ?? approval.items[0]
      return [preferred.id]
    }
    return []
  })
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

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  if (tokens >= 10_000) return `${Math.round(tokens / 1000)}K`
  if (tokens >= 1_000) return `${(tokens / 1000).toFixed(1)}K`
  return String(Math.max(0, Math.round(tokens)))
}

const CONTEXT_RING_R = 7.5
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_R

function AiContextRing({
  usage,
  compacting
}: {
  usage: AiContextUsage
  compacting?: boolean
}): JSX.Element {
  const clamped = Math.max(0, Math.min(1, usage.ratio))
  const percent = Math.min(100, Math.round(usage.ratio * 100))
  const percentLabel = usage.usedTokens > 0 && percent === 0 ? '<1%' : `${percent}%`
  const visualRatio = usage.usedTokens > 0 ? Math.max(0.04, clamped) : 0
  const level =
    usage.ratio >= 0.9
      ? 'critical'
      : usage.ratio >= 0.75
        ? 'warning'
        : usage.usedTokens > 0
          ? 'active'
          : 'idle'
  const offset = CONTEXT_RING_CIRCUMFERENCE * (1 - visualRatio)
  const autoPercent = Math.round(AUTO_COMPACT_RATIO * 100)
  const tooltip = (
    <div className="ai-context-tooltip">
      <div className="ai-context-tooltip-title">
        上下文占用 {percentLabel}
        {compacting ? '（压缩中…）' : ''}
      </div>
      <div className="ai-context-tooltip-row">
        已用{usage.estimated ? '约 ' : ''}
        {formatTokens(usage.usedTokens)} / {formatTokens(usage.maxTokens)} tokens
      </div>
      {usage.modelWindow && usage.modelWindow === usage.maxTokens && (
        <div className="ai-context-tooltip-sub">
          按当前模型窗口上限（{formatTokens(usage.modelWindow)}）计算
        </div>
      )}
      <div className="ai-context-tooltip-sub">
        达到 {autoPercent}% 自动压缩，也可在左侧「+」手动压缩
      </div>
    </div>
  )
  return (
    <Tooltip title={tooltip} placement="top">
      <span
        className="ai-context-ring"
        data-level={level}
        data-compacting={compacting || undefined}
        aria-label={`上下文占用 ${percentLabel}`}
        role="img"
      >
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <circle
            className="ai-context-ring-track"
            cx="10"
            cy="10"
            r={CONTEXT_RING_R}
            fill="none"
            strokeWidth="2.1"
          />
          <circle
            className="ai-context-ring-fill"
            cx="10"
            cy="10"
            r={CONTEXT_RING_R}
            fill="none"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
            strokeDashoffset={offset}
          />
        </svg>
      </span>
    </Tooltip>
  )
}

function AiCompactDivider({ entry }: { entry: AiMessage }): JSX.Element {
  const [open, setOpen] = useState(false)
  const meta = entry.compact
  const title = meta?.automatic ? '已自动压缩会话上下文' : '已压缩会话上下文'
  const range =
    meta && meta.beforeTokens > 0
      ? `${formatTokens(meta.beforeTokens)} → ${formatTokens(meta.afterTokens)}`
      : undefined
  return (
    <div className="ai-compact-card" data-open={open || undefined}>
      <button
        type="button"
        className="ai-compact-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <CompressOutlined className="ai-compact-icon" />
        <span className="ai-compact-title">{title}</span>
        {range && <span className="ai-compact-stats">{range}</span>}
        <RightOutlined className="ai-compact-chevron" />
      </button>
      {open && (
        <div className="ai-compact-body">
          <AiMarkdown text={entry.text} />
        </div>
      )}
    </div>
  )
}

const EMPTY_ENTRIES: ReadonlyArray<AiMessage | AiStep> = []

const AiFeedEntries = memo(function AiFeedEntries({
  entries,
  waitingRunId,
  thinkingId
}: {
  entries: ReadonlyArray<AiMessage | AiStep>
  waitingRunId?: string
  thinkingId?: string
}): JSX.Element {
  const blocks = useMemo(() => groupFeedEntries(entries), [entries])
  return (
    <>
      {blocks.map((block) => {
        if (block.kind === 'process') {
          return (
            <AiProcessGroup
              key={block.key}
              items={block.items}
              waitingRunId={waitingRunId}
              thinkingId={thinkingId}
            />
          )
        }
        if (block.kind === 'thinking') {
          return (
            <AiThoughtLine
              key={block.entry.id}
              entry={block.entry}
              active={block.entry.id === thinkingId}
            />
          )
        }
        if (block.entry.role === 'compact') {
          return <AiCompactDivider key={block.entry.id} entry={block.entry} />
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
    </>
  )
})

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
  const tabs = useTerminalStore((s) => s.tabs)
  const activeTabId = useTerminalStore((s) => s.activeTabId)
  const { connections, groups } = useConnectionStore()
  const [mention, setMention] = useState<MentionTrigger | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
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

  const allMentionOptions = useMemo<MentionOption[]>(() => {
    const groupLabels = new Map(groups.map((g) => [g.id, g.name]))
    const tabItems: MentionOption[] = tabs.map((t, index) => ({
      key: 'tab:' + t.id,
      kind: 'tab',
      name: t.title,
      label: `终端 ${index + 1} · ${t.title}`,
      binding: t.sessionId,
      status: t.status,
      active: t.id === activeTabId
    }))
    const sessionItems: MentionOption[] = connections.map((c) => ({
      key: 'session:' + c.id,
      kind: 'session',
      name: c.name,
      label: `${groupLabels.get(c.groupId ?? 'default') ?? '会话'} / ${c.name} · ${sessionAddress(c)}`,
      detail: sessionAddress(c),
      binding: identity(c)
    }))
    return [...tabItems, ...sessionItems]
  }, [tabs, activeTabId, connections, groups])

  const filteredMentions = useMemo(() => {
    if (!mention) return []
    const q = mention.query.trim().toLowerCase()
    if (!q) return allMentionOptions
    return allMentionOptions.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q) ||
        (item.detail?.toLowerCase().includes(q) ?? false)
    )
  }, [allMentionOptions, mention])

  const selectedTarget = useMemo(
    () =>
      target
        ? allMentionOptions.find(
            (item) => item.key === target.key && item.binding === target.binding
          )
        : undefined,
    [allMentionOptions, target]
  )

  const runningTab = run?.tabId ? tabs.find((item) => item.id === run.tabId) : undefined
  const runningLabel = runningTab?.title ?? run?.target

  const selectMention = (option: MentionOption): void => {
    const trigger = mention
    setMention(null)
    setMentionIndex(0)
    useAiStore.setState({
      target: { key: option.key, label: option.label, binding: option.binding }
    })
    if (trigger) {
      const before = draft.slice(0, trigger.start)
      const after = draft.slice(trigger.end)
      const nextDraft =
        before.endsWith(' ') && after.startsWith(' ') ? before + after.slice(1) : before + after
      useAiStore.setState({ draft: nextDraft })
      requestAnimationFrame(() => {
        const el = input.current
        if (!el) return
        el.focus()
        const pos = Math.min(trigger.start, nextDraft.length)
        el.setSelectionRange(pos, pos)
      })
    } else {
      input.current?.focus()
    }
  }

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

  const lastMeaningfulEntry = current
    ? [...current.entries]
        .reverse()
        .find((item) => item.kind !== 'message' || item.role !== 'notice')
    : undefined
  const justCompacted =
    lastMeaningfulEntry?.kind === 'message' && lastMeaningfulEntry.role === 'compact'
  const canCompact =
    enabled &&
    !run &&
    !sending &&
    !!current &&
    !justCompacted &&
    current.entries.some((item) => item.kind === 'message' && item.role === 'assistant')
  const compactConversation = async (): Promise<void> => {
    if (!canCompact || !current) return
    try {
      await window.api.ai.compact(current.id)
    } catch (error) {
      message.error(aiError(error))
    }
  }
  const fallbackMaxTokens = capabilities?.contextWindow
    ? Math.min(config.maxContextTokens, capabilities.contextWindow)
    : config.maxContextTokens
  const contextUsage: AiContextUsage = current?.contextUsage ?? {
    usedTokens: 0,
    maxTokens: fallbackMaxTokens,
    ratio: 0,
    estimated: true,
    ...(capabilities?.contextWindow ? { modelWindow: capabilities.contextWindow } : {})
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
      },
      { type: 'divider' },
      {
        key: 'compact',
        icon: <CompressOutlined />,
        label: '压缩会话',
        disabled: !canCompact,
        title: justCompacted
          ? '当前会话刚刚完成压缩，暂无新内容需要压缩'
          : canCompact
            ? '将较早的对话记录压缩为精炼摘要，释放上下文空间'
            : '当前对话内容较少，暂无需压缩',
        onClick: () => void compactConversation()
      }
    ]
  }

  const modeMenu: MenuProps = {
    selectable: true,
    selectedKeys: [activeMode],
    items: (Object.keys(MODES) as AiMode[]).map((id) => ({
      key: id,
      label: (
        <span className="ai-menu-mode-item" data-mode={id}>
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
      useAiStore.setState({ thread: id, draft: '', draftImages: [], target: undefined })
      setMention(null)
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
            {enabled && !showingHistory && run && runningLabel && (
              <span className="ai-target-running" title={run.target ?? runningLabel}>
                <CodeOutlined />
                <span>{runningLabel}</span>
                <i aria-hidden="true" />
              </span>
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
              <AiFeedEntries
                entries={current?.entries ?? EMPTY_ENTRIES}
                waitingRunId={
                  currentRun?.phase === 'working' && currentRun.terminalInput?.stage === 'waiting'
                    ? currentRun.id
                    : undefined
                }
                thinkingId={thinkingId}
              />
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
                  {run.compacting
                    ? (run.activity ?? '正在压缩会话上下文')
                    : run.phase === 'thinking' && run.retry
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
                {run.phase !== 'waiting' && run.phase !== 'stopping' && !run.compacting && (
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
              {mention && !run && !sending && (
                <AiMentionMenu
                  options={filteredMentions}
                  activeIndex={Math.min(mentionIndex, Math.max(0, filteredMentions.length - 1))}
                  onHover={setMentionIndex}
                  onSelect={selectMention}
                />
              )}
              {dragging && <div className="ai-drop-hint">图片供 AI 分析，其他文件供 SFTP 上传</div>}
              {selectedTarget && !run && (
                <div className="ai-target-bar" aria-label="已指定目标终端">
                  <span className="ai-target-chip" title={selectedTarget.label}>
                    {selectedTarget.kind === 'tab' ? <CodeOutlined /> : <DesktopOutlined />}
                    <span className="ai-target-chip-name">@{selectedTarget.name}</span>
                    <button
                      type="button"
                      className="ai-target-chip-remove"
                      aria-label={`取消指定 ${selectedTarget.name}`}
                      onClick={() => useAiStore.setState({ target: undefined })}
                    >
                      <CloseOutlined />
                    </button>
                  </span>
                </div>
              )}
              <AiDraftImages unsupported={unsupportedImages} />
              <textarea
                aria-label="发给 AI 助手"
                placeholder={
                  config.webEnabled
                    ? '输入指令、粘贴图片或链接，输入 @ 指定终端标签…'
                    : '输入指令、粘贴图片，或输入 @ 指定终端标签…'
                }
                maxLength={100000}
                value={draft}
                ref={input}
                rows={1}
                readOnly={sending || !!run?.terminalInput}
                onPaste={pasteImages}
                onBlur={() => setMention(null)}
                onClick={(e) => {
                  if (run || sending) return
                  const next = findMentionTrigger(
                    e.currentTarget.value,
                    e.currentTarget.selectionStart ?? e.currentTarget.value.length
                  )
                  setMention(next)
                  setMentionIndex(0)
                }}
                onChange={(e) => {
                  const value = e.target.value
                  useAiStore.setState({ draft: value })
                  if (run || sending) {
                    setMention(null)
                    return
                  }
                  const next = findMentionTrigger(value, e.target.selectionStart ?? value.length)
                  setMention(next)
                  setMentionIndex(0)
                }}
                onKeyDown={(e) => {
                  if (mention && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setMention(null)
                      return
                    }
                    if (e.key === 'ArrowDown' && filteredMentions.length > 0) {
                      e.preventDefault()
                      setMentionIndex((i) => (i + 1) % filteredMentions.length)
                      return
                    }
                    if (e.key === 'ArrowUp' && filteredMentions.length > 0) {
                      e.preventDefault()
                      setMentionIndex(
                        (i) => (i - 1 + filteredMentions.length) % filteredMentions.length
                      )
                      return
                    }
                    if ((e.key === 'Enter' || e.key === 'Tab') && filteredMentions.length > 0) {
                      e.preventDefault()
                      const chosen =
                        filteredMentions[Math.min(mentionIndex, filteredMentions.length - 1)]
                      if (chosen) selectMention(chosen)
                      return
                    }
                  }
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
                  <AiModelPicker
                    config={config}
                    disabled={!!run || sending}
                    reasoningOptions={reasoningOptions}
                    activeReasoning={activeReasoning}
                    onApply={applyQuick}
                  />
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
                      <ModeShieldIcon control={activeMode === 'full'} />
                      <span className="ai-pill-label">{MODES[activeMode]}</span>
                      <ChevronDownIcon />
                    </button>
                  </Dropdown>
                  <AiContextRing usage={contextUsage} compacting={currentRun?.compacting} />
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
