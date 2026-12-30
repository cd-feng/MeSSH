import { memo, useMemo, useState, type JSX, type ReactNode } from 'react'
import { CheckOutlined, CopyOutlined } from '@ant-design/icons'
import { parseMarkdownBlocks, safeHttpUrl } from './ai-markdown'

const INLINE_SOURCE =
  '(`[^`\\n]+`|\\*\\*[^*\\n]+?\\*\\*|__[^_\\n]+?__|~~[^~\\n]+?~~|\\*(?!\\s)[^*\\n]+?(?<!\\s)\\*|\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\))'

function renderInlineLine(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  let part = 0
  // 每次调用使用独立 RegExp 实例，避免递归解析加粗/斜体时共享 lastIndex 触发死循环。
  const re = new RegExp(INLINE_SOURCE, 'g')

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    const key = `${keyPrefix}-${part++}`

    if (token.startsWith('`')) {
      nodes.push(
        <code key={key} className="ai-md-inline-code">
          {token.slice(1, -1)}
        </code>
      )
    } else if (token.startsWith('**') || token.startsWith('__')) {
      nodes.push(<strong key={key}>{renderInlineLine(token.slice(2, -2), key)}</strong>)
    } else if (token.startsWith('~~')) {
      nodes.push(<del key={key}>{renderInlineLine(token.slice(2, -2), key)}</del>)
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key}>{renderInlineLine(token.slice(1, -1), key)}</em>)
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const href = safeHttpUrl(match[3])
      if (href) {
        nodes.push(
          <a key={key} href={href} target="_blank" rel="noreferrer" className="ai-md-link">
            {match[2]}
          </a>
        )
      } else {
        nodes.push(match[2])
      }
    }
    lastIndex = match.index + token.length
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

function renderInlineMultiline(text: string, keyPrefix: string): ReactNode[] {
  const lines = text.split('\n')
  const out: ReactNode[] = []
  lines.forEach((line, idx) => {
    if (idx > 0) out.push(<br key={`${keyPrefix}-br-${idx}`} />)
    out.push(...renderInlineLine(line, `${keyPrefix}-l${idx}`))
  })
  return out
}

function CodeBlock({ lang, content }: { lang: string; content: string }): JSX.Element {
  const [copied, setCopied] = useState(false)
  const copy = (): void => {
    void window.api?.clipboard
      .writeText(content)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch(() => {})
  }
  return (
    <div className="ai-md-codeblock">
      <div className="ai-md-codehead">
        <span className="ai-md-codelang">{lang || 'text'}</span>
        <button type="button" className="ai-md-copy" onClick={copy} aria-label="复制代码">
          {copied ? <CheckOutlined /> : <CopyOutlined />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre>
        <code>{content}</code>
      </pre>
    </div>
  )
}

export const AiMarkdown = memo(function AiMarkdown({ text }: { text: string }): JSX.Element {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text])
  return (
    <div className="ai-md">
      {blocks.map((block, index) => {
        const key = `b-${index}`
        switch (block.type) {
          case 'heading': {
            const content = renderInlineLine(block.text, key)
            if (block.level === 1) return <h1 key={key}>{content}</h1>
            if (block.level === 2) return <h2 key={key}>{content}</h2>
            if (block.level === 3) return <h3 key={key}>{content}</h3>
            return <h4 key={key}>{content}</h4>
          }
          case 'code':
            return <CodeBlock key={key} lang={block.lang} content={block.content} />
          case 'hr':
            return <hr key={key} />
          case 'blockquote':
            return (
              <blockquote key={key}>
                {renderInlineMultiline(block.lines.join('\n'), key)}
              </blockquote>
            )
          case 'list': {
            const Tag = block.ordered ? 'ol' : 'ul'
            return (
              <Tag key={key}>
                {block.items.map((item, idx) => (
                  <li key={`${key}-i${idx}`}>{renderInlineMultiline(item, `${key}-i${idx}`)}</li>
                ))}
              </Tag>
            )
          }
          case 'table':
            return (
              <div key={key} className="ai-md-table-wrap">
                <table>
                  <thead>
                    <tr>
                      {block.headers.map((head, hIdx) => (
                        <th key={`${key}-h${hIdx}`}>{renderInlineLine(head, `${key}-h${hIdx}`)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={`${key}-r${rIdx}`}>
                        {row.map((cell, cIdx) => (
                          <td key={`${key}-c${rIdx}-${cIdx}`}>
                            {renderInlineLine(cell, `${key}-c${rIdx}-${cIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          case 'paragraph':
            return <p key={key}>{renderInlineMultiline(block.text, key)}</p>
        }
      })}
    </div>
  )
})
