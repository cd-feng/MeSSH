import { describe, expect, it } from 'vitest'
import { utf8ByteLength } from './utf8ByteLength'

describe('UTF-8 字节长度', () => {
  it('与 Buffer.byteLength 在各种混合内容上一致', () => {
    const samples = [
      '',
      'abc',
      '中文',
      'a中b',
      '🙂',
      '中🙂文',
      'café',
      'Ａ',
      '\u0000',
      '\ud800',
      'line\r\n中🙂'
    ]

    for (const sample of samples) {
      expect(utf8ByteLength(sample), `sample=${JSON.stringify(sample)}`).toBe(
        Buffer.byteLength(sample, 'utf8')
      )
    }
  })

  it('逐块累加的结果等于整串长度，可用于跨数据块统计', () => {
    const parts = ['中', '文', '🙂', 'abc', '🙂中']
    const total = parts.reduce((sum, part) => sum + utf8ByteLength(part), 0)

    expect(total).toBe(utf8ByteLength(parts.join('')))
  })
})
