import { describe, expect, it } from 'vitest'
import {
  TERMINAL_OUTPUT_HIGH_WATER_BYTES,
  TERMINAL_OUTPUT_LOW_WATER_BYTES,
  TERMINAL_OUTPUT_MAX_BATCH_BYTES,
  shouldPauseOutput,
  shouldResumeOutput,
  takeUtf8Prefix
} from './terminal-output-flow'

describe('终端输出按字节预算切分', () => {
  it('预算充足时整段返回，不产生尾部', () => {
    const { head, tail } = takeUtf8Prefix('hello 中文', 1024)

    expect(head).toBe('hello 中文')
    expect(tail).toBe('')
  })

  it('空字符串返回空且不进入死循环', () => {
    expect(takeUtf8Prefix('', 1024)).toEqual({ head: '', tail: '' })
    expect(takeUtf8Prefix('abc', 0)).toEqual({ head: 'a', tail: 'bc' })
  })

  it('切分结果按 UTF-8 字节计算不超过预算（ASCII / 中文 / emoji）', () => {
    const samples = ['a'.repeat(500), '中'.repeat(500), '🙂'.repeat(500), 'a中🙂b'.repeat(200)]

    for (const sample of samples) {
      for (const budget of [1, 2, 3, 4, 7, 64, 1000, TERMINAL_OUTPUT_MAX_BATCH_BYTES]) {
        const { head, tail } = takeUtf8Prefix(sample, budget)
        if (tail !== '') {
          // 正常情况下不超过预算；唯一例外是单个码点本身就超过预算，
          // 此时必须取走该码点以保证调用方能够前进（否则会死循环）。
          const headBytes = Buffer.byteLength(head, 'utf8')
          if (headBytes > budget) {
            expect([...head]).toHaveLength(1)
          }
        }
        expect(head + tail).toBe(sample)
      }
    }
  })

  it('绝不切断代理对，且首段预算不足时仍会前进', () => {
    const text = '🙂🙂🙂'

    // 预算 1 字节放不下一个 4 字节 emoji，仍必须取走完整的一个码点。
    const { head, tail } = takeUtf8Prefix(text, 1)

    expect(head).toBe('🙂')
    expect(tail).toBe('🙂🙂')
    expect([...head]).toHaveLength(1)
  })

  it('反复切分可以无损还原原文', () => {
    const text = '中🙂a文b🙂c'.repeat(50)
    let rest = text
    const parts: string[] = []

    while (rest !== '') {
      const { head, tail } = takeUtf8Prefix(rest, 16)
      expect(head).not.toBe('')
      parts.push(head)
      rest = tail
    }

    expect(parts.join('')).toBe(text)
    expect(parts.length).toBeGreaterThan(1)
  })
})

describe('终端输出流控水位', () => {
  it('达到高水位触发暂停，低于高水位不暂停', () => {
    expect(shouldPauseOutput(TERMINAL_OUTPUT_HIGH_WATER_BYTES)).toBe(true)
    expect(shouldPauseOutput(TERMINAL_OUTPUT_HIGH_WATER_BYTES + 1)).toBe(true)
    expect(shouldPauseOutput(TERMINAL_OUTPUT_HIGH_WATER_BYTES - 1)).toBe(false)
    expect(shouldPauseOutput(0)).toBe(false)
  })

  it('降到低水位才恢复，阈值之间保持迟滞', () => {
    expect(shouldResumeOutput(TERMINAL_OUTPUT_LOW_WATER_BYTES)).toBe(true)
    expect(shouldResumeOutput(0)).toBe(true)

    const between = TERMINAL_OUTPUT_LOW_WATER_BYTES + 1
    expect(shouldResumeOutput(between)).toBe(false)
    expect(shouldPauseOutput(between)).toBe(false)
  })
})
