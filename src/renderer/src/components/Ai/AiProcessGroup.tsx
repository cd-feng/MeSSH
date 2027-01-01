import { memo, useState, type JSX, type ReactNode } from 'react'
import {
  BulbOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  LoadingOutlined,
  RightOutlined,
  StopOutlined,
  WarningOutlined
} from '@ant-design/icons'
import type { AiMessage, AiStep } from '../../../../shared/ai'
import { AiMarkdown } from './AiMarkdown'
import { ThoughtClock } from './AiThoughtLine'
import type { FeedProcessItem } from './feed-groups'

const STATUS_LABELS: Record<AiStep['status'], string> = {
  running: '进行中',
  ok: '完成',
  failed: '失败',
  denied: '未批准',
  partial: '部分完成',
  unknown: '结果未知',
  cancelled: '已取消'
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

export const AiProcessGroup = memo(
  function AiProcessGroup({
    items,
    waitingRunId,
    thinkingId
  }: {
    items: FeedProcessItem[]
    waitingRunId?: string
    thinkingId?: string
  }): JSX.Element {
    const [expanded, setExpanded] = useState(false)
    const steps = items.filter((item): item is AiStep => item.kind === 'step')
    const thoughts = items.filter(
      (item): item is AiMessage & { role: 'thinking' } =>
        item.kind === 'message' && item.role === 'thinking'
    )
    const activeThought = thinkingId ? thoughts.find((t) => t.id === thinkingId) : undefined
    const runningStep = [...steps].reverse().find((s) => s.status === 'running')
    const waiting = !!runningStep && !!waitingRunId && runningStep.runId === waitingRunId
    const failed = steps.filter((s) => s.status === 'failed').length
    const warned = steps.filter((s) => ['denied', 'partial', 'unknown'].includes(s.status)).length
    const cancelled = steps.filter((s) => s.status === 'cancelled').length

    const overall: AiStep['status'] =
      runningStep || activeThought
        ? 'running'
        : failed
          ? 'failed'
          : warned
            ? 'unknown'
            : cancelled
              ? 'cancelled'
              : 'ok'

    let label: string
    if (activeThought) {
      label = steps.length ? `正在思考 · 已调用 ${steps.length} 个工具` : '正在思考'
    } else if (runningStep) {
      label = `${runningStep.title}${steps.length > 1 ? `（共 ${steps.length} 步）` : ''}`
    } else if (thoughts.length > 0 && steps.length > 0) {
      label = `思考 ${thoughts.length} 次 · 调用 ${steps.length} 个工具`
    } else if (steps.length === 1) {
      label = steps[0].title
    } else if (steps.length > 1) {
      label = `已调用 ${steps.length} 个工具`
    } else {
      label = `思考 ${thoughts.length} 次`
    }

    const badge: ReactNode = activeThought ? (
      <ThoughtClock start={activeThought.at} />
    ) : waiting ? (
      <small>等待输入</small>
    ) : runningStep ? (
      <small>进行中</small>
    ) : failed + warned > 0 ? (
      <small>{failed + warned} 项异常</small>
    ) : cancelled && steps.length > 1 ? (
      <small>{cancelled} 项取消</small>
    ) : steps.length > 0 ? (
      <small>{STATUS_LABELS[overall]}</small>
    ) : (
      <small>已完成</small>
    )

    return (
      <div
        className="ai-step-group ai-process-group"
        data-status={overall}
        data-expanded={expanded || undefined}
        data-thinking={activeThought ? 'true' : undefined}
      >
        <button
          type="button"
          className="ai-process-summary"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="ai-step-icon">
            {activeThought ? (
              <BulbOutlined className="ai-process-pulse" />
            ) : waiting ? (
              <ClockCircleOutlined />
            ) : steps.length > 0 ? (
              stepIcon(overall)
            ) : (
              <BulbOutlined />
            )}
          </span>
          <span className="ai-step-title">{label}</span>
          {badge}
          <RightOutlined className="ai-step-chevron" />
        </button>

        {!expanded && activeThought && activeThought.text.trim() && (
          <div className="ai-process-live-thought" aria-live="off">
            <AiMarkdown text={activeThought.text} />
          </div>
        )}

        {expanded && (
          <div className="ai-step-list">
            {items.map((item) => {
              if (item.kind === 'message') {
                const isLive = item.id === thinkingId
                return (
                  <div
                    className="ai-step ai-process-thought"
                    data-active={isLive || undefined}
                    key={item.id}
                  >
                    <div className="ai-step-head">
                      <span className="ai-step-icon ai-process-thought-icon">
                        <BulbOutlined />
                      </span>
                      <span>{isLive ? '正在思考' : '思考内容'}</span>
                      {isLive && <ThoughtClock start={item.at} />}
                    </div>
                    <div className="ai-process-thought-body">
                      {item.text.trim() ? (
                        <AiMarkdown text={item.text} />
                      ) : (
                        <span className="ai-process-empty">思考中…</span>
                      )}
                    </div>
                  </div>
                )
              }
              return (
                <div className="ai-step" data-status={item.status} key={item.operationId}>
                  <div className="ai-step-head">
                    <span className="ai-step-icon">{stepIcon(item.status)}</span>
                    <span>{item.title}</span>
                    <code>
                      {item.tool}.{item.action}
                    </code>
                    <small>{STATUS_LABELS[item.status]}</small>
                  </div>
                  <div className="ai-step-body">
                    <div>{item.summary}</div>
                    {item.detail && <pre>{stepDetail(item)}</pre>}
                    {item.output && (
                      <details className="ai-step-output">
                        <summary>查看执行输出</summary>
                        <pre>{item.output}</pre>
                      </details>
                    )}
                    {item.exitCode !== undefined && <small>退出码 {item.exitCode}</small>}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  },
  (prev, next) =>
    prev.waitingRunId === next.waitingRunId &&
    prev.thinkingId === next.thinkingId &&
    prev.items.length === next.items.length &&
    prev.items.every((item, index) => item === next.items[index])
)
