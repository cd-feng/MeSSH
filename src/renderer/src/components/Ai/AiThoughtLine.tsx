import { memo, useEffect, useState, type JSX } from 'react'
import { BulbOutlined, RightOutlined } from '@ant-design/icons'
import type { AiMessage } from '../../../../shared/ai'
import { AiMarkdown } from './AiMarkdown'

export function ThoughtClock({ start }: { start: number }): JSX.Element {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.floor((now - start) / 1000))
  return <small aria-hidden="true">{seconds} 秒</small>
}

export const AiThoughtLine = memo(function AiThoughtLine({
  entry,
  active
}: {
  entry: AiMessage
  active: boolean
}): JSX.Element {
  // 手动选择只作用于当前阶段。自动折叠时保留按钮节点和键盘焦点。
  const [choice, setChoice] = useState<{ active: boolean; expanded: boolean }>()
  const expanded = choice?.active === active ? choice.expanded : active
  return (
    <div className="ai-thought" data-active={active}>
      <button
        type="button"
        className="ai-thought-toggle"
        aria-expanded={expanded}
        onClick={() => setChoice({ active, expanded: !expanded })}
      >
        <BulbOutlined className="ai-thought-icon" />
        <span>{active ? '正在思考' : '思考摘要'}</span>
        {active && <ThoughtClock start={entry.at} />}
        <RightOutlined className="ai-thought-chevron" />
      </button>
      {expanded && (
        <div className="ai-thought-body" aria-live="off">
          <AiMarkdown text={entry.text} />
        </div>
      )}
    </div>
  )
})
