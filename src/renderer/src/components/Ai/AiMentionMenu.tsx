import type { JSX } from 'react'
import { CodeOutlined, DesktopOutlined } from '@ant-design/icons'
import type { AiTab } from '../../../../shared/ai'
import type { MentionOption } from './mention'

const STATUS_TEXT: Record<AiTab['status'], string> = {
  connected: '已连接',
  connecting: '连接中',
  reconnecting: '重连中',
  disconnected: '已断开'
}

export function AiMentionMenu({
  options,
  activeIndex,
  onHover,
  onSelect
}: {
  options: MentionOption[]
  activeIndex: number
  onHover: (index: number) => void
  onSelect: (option: MentionOption) => void
}): JSX.Element {
  const tabCount = options.filter((o) => o.kind === 'tab').length
  const sessionStart = tabCount
  return (
    <div className="ai-mention-menu" role="listbox" aria-label="选择要交给 AI 操作的终端标签页">
      {options.length === 0 ? (
        <div className="ai-mention-empty">没有匹配的终端标签页或会话</div>
      ) : (
        options.map((item, index) => {
          const showTabHeader = index === 0 && item.kind === 'tab'
          const showSessionHeader = index === sessionStart && item.kind === 'session'
          return (
            <div key={item.key}>
              {showTabHeader && <div className="ai-mention-group">已打开的终端标签页</div>}
              {showSessionHeader && <div className="ai-mention-group">保存的会话</div>}
              <button
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className="ai-mention-item"
                data-highlighted={index === activeIndex || undefined}
                onMouseEnter={() => onHover(index)}
                onMouseDown={(e) => {
                  // 保持输入框焦点，避免触发失焦关闭浮层
                  e.preventDefault()
                  onSelect(item)
                }}
              >
                <span className="ai-mention-icon">
                  {item.kind === 'tab' ? <CodeOutlined /> : <DesktopOutlined />}
                </span>
                <span className="ai-mention-main">
                  <span className="ai-mention-name">{item.name}</span>
                  {item.detail && <small className="ai-mention-detail">{item.detail}</small>}
                </span>
                {item.kind === 'tab' && item.status && (
                  <span className="ai-mention-meta">
                    {item.active && <span className="ai-mention-active">当前</span>}
                    <span className="ai-mention-status" data-status={item.status}>
                      <i aria-hidden="true" />
                      {STATUS_TEXT[item.status]}
                    </span>
                  </span>
                )}
              </button>
            </div>
          )
        })
      )}
    </div>
  )
}
