export type MdBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'code'; lang: string; content: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'hr' }
  | { type: 'paragraph'; text: string }

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i++
      continue
    }
    if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += trimmed[i]
  }
  cells.push(current.trim())
  return cells
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('-')) return false
  const cells = splitTableRow(trimmed)
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

function isBlockStarter(lines: string[], index: number): boolean {
  const line = lines[index]
  const trimmed = line.trim()
  if (!trimmed) return true
  if (/^```/.test(trimmed)) return true
  if (/^#{1,6}\s+/.test(trimmed)) return true
  if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) return true
  if (/^>\s?/.test(trimmed)) return true
  if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) return true
  if (trimmed.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
    return true
  }
  return false
}

/** 将 Markdown 文本解析为结构化块，流式输出未闭合代码块也能稳定渲染。 */
export function parseMarkdownBlocks(source: string): MdBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let i = 0

  while (i < lines.length) {
    const raw = lines[i]
    const trimmed = raw.trim()

    if (!trimmed) {
      i++
      continue
    }

    const fence = /^```([\w.+-]*)\s*$/.exec(trimmed)
    if (fence) {
      const lang = fence[1] ?? ''
      const codeLines: string[] = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') })
      continue
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed)
    if (heading) {
      const level = Math.min(4, heading[1].length) as 1 | 2 | 3 | 4
      blocks.push({ type: 'heading', level, text: heading[2] })
      i++
      continue
    }

    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(raw)
      i += 2
      const rows: string[][] = []
      while (i < lines.length) {
        const rowLine = lines[i].trim()
        if (!rowLine || !rowLine.includes('|') || /^```/.test(rowLine)) break
        const cells = splitTableRow(rowLine)
        while (cells.length < headers.length) cells.push('')
        rows.push(cells.slice(0, headers.length))
        i++
      }
      blocks.push({ type: 'table', headers, rows })
      continue
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ type: 'blockquote', lines: quoteLines })
      continue
    }

    const listMatch = /^\s*(?:([-*+])|(\d+)\.)\s+(.*)$/.exec(raw)
    if (listMatch) {
      const ordered = Boolean(listMatch[2])
      const items: string[] = []
      while (i < lines.length) {
        const current = lines[i]
        const itemMatch = ordered
          ? /^\s*\d+\.\s+(.*)$/.exec(current)
          : /^\s*[-*+]\s+(.*)$/.exec(current)
        if (itemMatch) {
          items.push(itemMatch[1])
          i++
          continue
        }
        if (items.length > 0 && /^\s{2,}\S/.test(current) && !/^```/.test(current.trim())) {
          items[items.length - 1] += '\n' + current.trim()
          i++
          continue
        }
        break
      }
      blocks.push({ type: 'list', ordered, items })
      continue
    }

    const paraLines: string[] = [raw]
    i++
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i])
      i++
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') })
  }

  return blocks
}

export function safeHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}
