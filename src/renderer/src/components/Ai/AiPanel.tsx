import { useEffect, useRef, useState, type JSX, type ReactNode, type CSSProperties } from 'react'
import { App as AntApp, Tooltip } from 'antd'
import {
  ArrowUpOutlined,
  CheckCircleOutlined,
  CloseOutlined,
  CloseCircleOutlined,
  DeleteOutlined,
  HistoryOutlined,
  LoadingOutlined,
  MessageOutlined,
  PauseOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SettingOutlined,
  StopOutlined,
  WarningOutlined
} from '@ant-design/icons'
import type {
  AiApproval,
  AiAuditEntry,
  AiControl,
  AiMode,
  AiRun,
  AiStep
} from '../../../../shared/ai'
import { aiError, useAiStore } from '../../stores/aiStore'
import { useTerminalStore } from '../../stores/terminalStore'
import { Sparkle } from './AiButton'
import { AiTarget } from './AiTarget'
import { promptTarget } from './target'
import './AiPanel.css'

const modes: Record<AiMode, string> = { preview: '仅预览', confirm: '确认执行', auto: '任务授权' }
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

export function AiIconButton({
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

function Step({ entry }: { entry: AiStep }): JSX.Element {
  const icon =
    entry.status === 'running' ? (
      <LoadingOutlined />
    ) : entry.status === 'ok' ? (
      <CheckCircleOutlined />
    ) : entry.status === 'failed' ? (
      <CloseCircleOutlined />
    ) : (
      <WarningOutlined />
    )
  return (
    <details
      className="ai-step"
      data-status={entry.status}
      open={
        entry.tool === 'docker' ||
        entry.status === 'unknown' ||
        entry.status === 'partial' ||
        entry.status === 'failed'
      }
    >
      <summary>
        <span>{icon}</span>
        <span>{entry.title}</span>
        <small>{statuses[entry.status]}</small>
      </summary>
      <div className="ai-step-body">
        <code>
          {entry.tool}.{entry.action}
        </code>
        <div>{entry.summary}</div>
        {entry.detail && <pre>{entry.detail}</pre>}
        {entry.exitCode !== undefined && <small>退出码 {entry.exitCode}</small>}
      </div>
    </details>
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
  const [audit, setAudit] = useState<AiAuditEntry[]>()
  useEffect(() => {
    let live = true
    void window.api.ai
      .operations()
      .then((rows) => {
        if (live) setAudit(rows)
      })
      .catch(() => {
        if (live) setAudit([])
      })
    return () => {
      live = false
    }
  }, [])
  return (
    <section className="ai-history">
      <div className="ai-history-head">
        <h4>本次会话的对话</h4>
        <button onClick={close}>返回</button>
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
      <h4>本机操作记录 · 最近 7 天</h4>
      {audit?.length === 0 && <p>暂无操作记录</p>}
      {audit?.map((item) => (
        <div className="ai-audit" key={item.operationId}>
          <span>
            <code>
              {item.tool}.{item.action}
            </code>
            <small>{new Date(item.at).toLocaleString()}</small>
          </span>
          <span>{statuses[item.status]}</span>
        </div>
      ))}
    </section>
  )
}

function Assistant({ configure }: { configure: () => void }): JSX.Element {
  const { state, thread, draft, config, select, show, width } = useAiStore()
  const { message, modal } = AntApp.useApp()
  const [history, setHistory] = useState(false)
  const [mode, setMode] = useState(config.mode)
  const [sending, setSending] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const current = state.conversations.find((c) => c.id === thread)
  const run = state.run
  const log = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const follow = useRef(true)
  const enabled = config.enabled && !!config.baseUrl && !!config.model
  const send = async (): Promise<void> => {
    if (!draft.trim() || !enabled || run || sending) return
    setSending(true)
    follow.current = true
    try {
      const id = await window.api.ai.start({
        conversationId: thread,
        text: draft.trim(),
        mode,
        ...promptTarget(draft)
      })
      useAiStore.setState({ thread: id, draft: '' })
    } catch (error) {
      message.error(aiError(error))
    } finally {
      setSending(false)
    }
  }
  const control = (cmd: AiControl): void => {
    if (run) void window.api.ai.control(run.id, cmd).catch((error) => message.error(aiError(error)))
  }
  useEffect(() => {
    follow.current = true
  }, [thread])
  useEffect(() => {
    const el = log.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [current, history])
  useEffect(() => {
    const el = log.current
    if (!el) return
    const resize = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight
    })
    resize.observe(el)
    return () => resize.disconnect()
  }, [enabled, history])
  const examples = ['列出最近使用的 5 个会话', '整理我的会话分组', '查看已打开的终端']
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
        onKeyDown={(e) => e.stopPropagation()}
      >
        <header className="ai-panel-header">
          <h3>
            <Sparkle />
            AI 助手
          </h3>
          <AiIconButton
            label="新对话"
            icon={<PlusOutlined />}
            disabled={!!run}
            click={() => {
              setHistory(false)
              select()
              input.current?.focus()
            }}
          />
          <AiIconButton
            label="对话记录"
            icon={<HistoryOutlined />}
            click={() => setHistory(!history)}
          />
          <AiIconButton label="AI 设置" icon={<SettingOutlined />} click={configure} />
          <AiIconButton label="收起 AI 助手" icon={<CloseOutlined />} click={() => show(false)} />
        </header>
        {history && !run?.approval ? (
          <History close={() => setHistory(false)} />
        ) : !enabled ? (
          <div className="ai-empty">
            <div className="ai-emblem">
              <Sparkle size={30} />
            </div>
            <h3>{config.baseUrl ? 'AI 助手未启用' : '连接你的模型'}</h3>
            <p>在设置中填写接口地址并选择模型。启用后，可在这里管理会话和查看终端。</p>
            <button className="ai-primary" onClick={configure}>
              配置 AI
            </button>
          </div>
        ) : (
          <>
            <div className="ai-context">
              {run ? (
                <span title={run.target}>
                  {run.target ?? useAiStore.getState().target?.label ?? '应用 · MeSSH'}
                </span>
              ) : (
                <AiTarget open={choosing} onOpen={setChoosing} />
              )}
              <button type="button" className="ai-show-files" onClick={() => show(false)}>
                查看文件
              </button>
            </div>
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
              {!current?.entries.length && (
                <section className="ai-start">
                  <div className="ai-emblem">
                    <Sparkle size={26} />
                  </div>
                  <h3>想完成什么任务？</h3>
                  {examples.map((text) => (
                    <button
                      type="button"
                      key={text}
                      onClick={() => {
                        useAiStore.setState({ draft: text })
                        input.current?.focus()
                      }}
                    >
                      {text}
                      <ArrowUpOutlined rotate={45} />
                    </button>
                  ))}
                </section>
              )}
              {current?.entries.map((entry) =>
                entry.kind === 'message' ? (
                  <div key={entry.id} className={'ai-message ai-message-' + entry.role}>
                    {entry.text}
                  </div>
                ) : (
                  <Step key={entry.operationId} entry={entry} />
                )
              )}
            </div>
            {run?.approval && (
              <Approval key={run.approval.id} runId={run.id} approval={run.approval} />
            )}
            {run && (
              <div className="ai-running">
                <span role="status">{phases[run.phase]}</span>
                {run.tabId && (
                  <button
                    onClick={() => {
                      const { tabs, setActiveTab } = useTerminalStore.getState()
                      if (run.tabId && tabs.some((t) => t.id === run.tabId)) setActiveTab(run.tabId)
                    }}
                  >
                    目标终端
                  </button>
                )}
                {run.tabId && <button onClick={() => control('takeOver')}>接管</button>}
                {run.canInterrupt && (
                  <button
                    onClick={() =>
                      modal.confirm({
                        title: '尝试中断当前命令？',
                        content: '向 ' + run.target + ' 发送一次 Ctrl+C。远端进程可能仍会继续。',
                        okText: '发送中断',
                        cancelText: '取消',
                        autoFocusButton: 'cancel',
                        onOk: () => control('interrupt')
                      })
                    }
                  >
                    中断
                  </button>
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
            <div className="ai-compose">
              <textarea
                aria-label="发给 AI 助手"
                placeholder="描述任务，输入 @ 选择目标…"
                maxLength={8000}
                value={draft}
                ref={input}
                rows={3}
                readOnly={sending}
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
                <select
                  aria-label="本次执行模式"
                  value={run?.mode ?? mode}
                  disabled={!!run}
                  onChange={(e) => setMode(e.target.value as AiMode)}
                >
                  {Object.entries(modes).map(([id, text]) => (
                    <option key={id} value={id}>
                      {text}
                    </option>
                  ))}
                </select>
                <button className="ai-model" title={config.model} onClick={configure}>
                  {config.model}
                </button>
                <button
                  type="button"
                  aria-label="发送"
                  className="ai-send ai-primary"
                  disabled={!draft.trim() || sending || !!run}
                  onClick={() => void send()}
                >
                  <ArrowUpOutlined />
                </button>
              </div>
            </div>
            <div className="ai-privacy">请勿在对话中填写密码或密钥</div>
          </>
        )}
      </aside>
    </>
  )
}

export function AiPanel({ configure }: { configure: () => void }): JSX.Element | null {
  const open = useAiStore((s) => s.open)
  const version = useAiStore((s) => s.config.revision)
  return open ? <Assistant key={version} configure={configure} /> : null
}
