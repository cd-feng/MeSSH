import type { AiTab } from '../../../../shared/ai'

export interface MentionTrigger {
  start: number
  end: number
  query: string
}

export interface MentionOption {
  key: string
  kind: 'tab' | 'session'
  name: string
  label: string
  detail?: string
  binding: string
  status?: AiTab['status']
  active?: boolean
}

/** 检测光标前的 @ 触发段（要求 @ 位于行首或空白之后，且不含空格）。 */
export function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const pos = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, pos)
  const at = before.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && !/\s/.test(before[at - 1])) return null
  const query = before.slice(at + 1)
  if (/\s/.test(query)) return null
  return { start: at, end: pos, query }
}
