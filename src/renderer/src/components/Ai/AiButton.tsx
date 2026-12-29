import type { JSX } from 'react'
import { Tooltip } from 'antd'
import { StopOutlined } from '@ant-design/icons'
import { useAiStore } from '../../stores/aiStore'
import { useTerminalStore } from '../../stores/terminalStore'

export function Sparkle({ size = 15 }: { size?: number }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10 4c.94 5.73 2.55 7.55 8 9-5.5 1.2-7.06 3.11-8 9-1.26-5.85-2.83-7.58-8-9 5.42-1.35 6.86-3.28 8-9Z" />
      <path d="M18.5 1.8v6.4m-3.2-3.2h6.4M20 16v4m-2-2h4" />
    </svg>
  )
}

export function TerminalAiButton({
  tabId,
  sessionId
}: {
  tabId: string
  sessionId: string
}): JSX.Element {
  const busy = useAiStore((s) => s.sending || !!s.state.run)
  const selected = useAiStore(
    (s) =>
      s.open && !s.history && s.target?.key === 'tab:' + tabId && s.target.binding === sessionId
  )
  const open = (): void => {
    const ai = useAiStore.getState()
    const { tabs, activeTabId } = useTerminalStore.getState()
    const index = tabs.findIndex((tab) => tab.id === tabId && tab.sessionId === sessionId)
    const tab = tabs[index]
    // 按下按钮到 click 之间可能发生重连或任务启动，不能覆盖当前任务的目标。
    if (ai.sending || ai.state.run || activeTabId !== tabId || tab?.status !== 'connected') return
    useAiStore.setState({
      open: true,
      history: false,
      target: { key: 'tab:' + tabId, binding: sessionId, label: `终端 ${index + 1} · ${tab.title}` }
    })
  }
  return (
    <Tooltip
      title={busy ? 'AI 任务进行中，结束后可切换终端' : '在当前终端使用 AI 助手'}
      placement="bottomRight"
    >
      <span className="terminal-ai-entry">
        <button
          type="button"
          className="terminal-toolbar-btn"
          aria-label="在当前终端使用 AI 助手"
          aria-pressed={selected}
          disabled={busy}
          onClick={open}
        >
          <Sparkle size={16} />
        </button>
      </span>
    </Tooltip>
  )
}

export function AiButton(): JSX.Element {
  const open = useAiStore((s) => s.open)
  const phase = useAiStore((s) => s.state.run?.phase)
  const waiting = useAiStore(
    (s) => s.state.run?.phase === 'working' && s.state.run.terminalInput?.stage === 'waiting'
  )
  const show = useAiStore((s) => s.show)
  const status = waiting
    ? '等待终端输入'
    : phase === 'waiting'
      ? '等待确认'
      : phase === 'paused'
        ? '已暂停'
        : phase
          ? '执行中'
          : ''
  return (
    <>
      <Tooltip title={status ? 'AI 助手 · ' + status : 'AI 助手'}>
        <button
          type="button"
          className="header-btn ai-trigger"
          aria-label="AI 助手"
          aria-expanded={open}
          data-phase={waiting ? 'waiting' : phase}
          onClick={() => show(!open)}
        >
          <Sparkle />
          {phase && <i aria-hidden="true" />}
        </button>
      </Tooltip>
      {!open && phase && (
        <Tooltip title="停止任务">
          <button
            className="header-btn"
            aria-label="停止任务"
            onClick={() => {
              const run = useAiStore.getState().state.run
              if (run) void window.api.ai.control(run.id, 'cancel')
            }}
          >
            <StopOutlined />
          </button>
        </Tooltip>
      )}
    </>
  )
}
