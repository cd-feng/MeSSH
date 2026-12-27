import type { JSX } from 'react'
import { Tooltip } from 'antd'
import { StopOutlined } from '@ant-design/icons'
import { useAiStore } from '../../stores/aiStore'

export function Sparkle({ size = 17 }: { size?: number }): JSX.Element {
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

export function AiButton(): JSX.Element {
  const open = useAiStore((s) => s.open)
  const phase = useAiStore((s) => s.state.run?.phase)
  const show = useAiStore((s) => s.show)
  const status =
    phase === 'waiting' ? '等待确认' : phase === 'paused' ? '已暂停' : phase ? '执行中' : ''
  return (
    <>
      <Tooltip title={status ? 'AI 助手 · ' + status : 'AI 助手'}>
        <button
          type="button"
          className="header-btn ai-trigger"
          aria-label="AI 助手"
          aria-expanded={open}
          data-phase={phase}
          onClick={() => show(!open)}
        >
          <Sparkle />
          <span>AI</span>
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
