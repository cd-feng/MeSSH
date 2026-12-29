import type { AiMessage, AiStep } from '../../../../shared/ai'

export type FeedProcessItem = AiStep | (AiMessage & { role: 'thinking' })

export type FeedBlock =
  | { kind: 'message'; entry: AiMessage }
  | { kind: 'thinking'; entry: AiMessage }
  | { kind: 'process'; key: string; items: FeedProcessItem[] }

function itemKey(item: FeedProcessItem): string {
  return item.kind === 'step' ? item.operationId : item.id
}

/**
 * 将对话条目分组渲染：
 * - 连续交替出现的思考摘要（thinking）与工具调用（step）合并为单一的 process 折叠组，
 *   避免多步推理时满屏交替出现「已调用工具 / 思考摘要」。
 * - 仅有单条思考且不含工具调用的简单问答保留轻量 thinking 块。
 * - 跳过纯空白 assistant 占位，避免意外切碎连续的过程记录。
 */
export function groupFeedEntries(entries: ReadonlyArray<AiMessage | AiStep>): FeedBlock[] {
  const blocks: FeedBlock[] = []
  let buffer: FeedProcessItem[] = []

  const flush = (): void => {
    if (!buffer.length) return
    if (buffer.length === 1 && buffer[0].kind === 'message') {
      blocks.push({ kind: 'thinking', entry: buffer[0] })
    } else {
      blocks.push({ kind: 'process', key: itemKey(buffer[0]), items: buffer })
    }
    buffer = []
  }

  for (const entry of entries) {
    if (entry.kind === 'step') {
      buffer.push(entry)
      continue
    }
    if (entry.role === 'thinking') {
      buffer.push(entry as AiMessage & { role: 'thinking' })
      continue
    }
    if (entry.role === 'assistant' && !entry.text.trim()) {
      continue
    }
    flush()
    blocks.push({ kind: 'message', entry })
  }
  flush()
  return blocks
}
