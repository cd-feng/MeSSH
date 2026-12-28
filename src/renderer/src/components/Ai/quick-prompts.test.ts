import { describe, expect, it } from 'vitest'
import { QUICK_PROMPTS, QuickPromptDeck } from './quick-prompts'

describe('QuickPromptDeck 快捷提示词不重复抽取', () => {
  it('提示词池覆盖充足，连续开启新会话在池用尽前绝不重复', () => {
    expect(QUICK_PROMPTS.length).toBeGreaterThanOrEqual(20)
    const deck = new QuickPromptDeck(QUICK_PROMPTS, () => 0.37)
    const seen = new Set<string>()
    const rounds = Math.floor(QUICK_PROMPTS.length / 5)
    for (let i = 0; i < rounds; i++) {
      const batch = deck.next(5)
      expect(batch).toHaveLength(5)
      for (const item of batch) {
        expect(seen.has(item.text)).toBe(false)
        seen.add(item.text)
      }
    }
    // 跨轮衔接也不与上一批重复
    const lastRound = deck.next(5)
    const nextRound = deck.next(5)
    const lastSet = new Set(lastRound.map((x) => x.text))
    for (const item of nextRound) {
      expect(lastSet.has(item.text)).toBe(false)
    }
  })
})
