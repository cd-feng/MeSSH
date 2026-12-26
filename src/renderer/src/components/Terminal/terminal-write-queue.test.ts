import { describe, expect, it, vi } from 'vitest'
import type { TerminalOutputFrame } from '../../../../shared/terminal'
import { createTerminalWriteQueue } from './terminal-write-queue'

function frame(seq: number, data: string, generation = 1): TerminalOutputFrame {
  return { generation, seq, bytes: Buffer.byteLength(data), data }
}

function setup(maxBatchBytes?: number): {
  queue: ReturnType<typeof createTerminalWriteQueue>
  writes: Array<{ data: string; done: () => void }>
  acknowledge: ReturnType<typeof vi.fn>
} {
  const writes: Array<{ data: string; done: () => void }> = []
  const acknowledge = vi.fn()
  const queue = createTerminalWriteQueue(
    (data, done) => {
      writes.push({ data, done })
    },
    acknowledge,
    maxBatchBytes
  )
  queue.bindSession('s')
  return { queue, writes, acknowledge }
}

describe('终端输出写入队列', () => {
  it('在微任务中开始写入，不依赖绘制帧，本地提示不触发确认', async () => {
    const writes: string[] = []
    const acknowledge = vi.fn()
    const queue = createTerminalWriteQueue((data, done) => {
      writes.push(data)
      done()
    }, acknowledge)

    queue.write('')
    queue.write('后台输出')

    expect(writes).toEqual([])
    await Promise.resolve()
    expect(writes).toEqual(['后台输出'])
    expect(acknowledge).not.toHaveBeenCalled()
  })

  it('串行合并后续数据和提示，同一批只确认最后一个连续解析完的远端序号', async () => {
    const { queue, writes, acknowledge } = setup()

    queue.writeFrame('s', frame(1, 'first'))
    await Promise.resolve()
    queue.writeFrame('s', frame(2, 'second'))
    queue.write('提示')
    queue.bindSession('s')
    queue.writeFrame('s', frame(3, 'third'))
    queue.write('末尾')
    await Promise.resolve()

    expect(writes.map((item) => item.data)).toEqual(['first'])
    expect(acknowledge).not.toHaveBeenCalled()
    writes[0].done()
    // 在解析回调返回前交给 xterm，复用其内部有时间预算的处理循环。
    expect(writes).toHaveLength(2)
    expect(writes[1].data).toBe('second提示third末尾')
    expect(acknowledge.mock.calls).toEqual([['s', 1, 1]])
    writes[1].done()
    expect(acknowledge.mock.calls).toEqual([
      ['s', 1, 1],
      ['s', 1, 3]
    ])
  })

  it('输入触发同步解析时不会递归提交下一片', async () => {
    const writes: string[] = []
    const acknowledge = vi.fn()
    const queue = createTerminalWriteQueue(
      (text, done) => {
        writes.push(text)
        done()
      },
      acknowledge,
      4
    )
    queue.bindSession('s')
    queue.writeFrame('s', frame(1, '12345678'))
    await Promise.resolve()
    expect(writes).toEqual(['1234'])
    expect(acknowledge).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(writes).toEqual(['1234', '5678'])
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith('s', 1, 1)
  })

  it('首个回调延迟时，8 × 128 KiB 仍逐批写入，重复回调不会提前推进', async () => {
    const { queue, writes, acknowledge } = setup()
    const size = 128 * 1024
    const chunks = Array.from({ length: 8 }, (_, index) => String(index).repeat(size))
    queue.writeFrame('s', frame(1, chunks[0]))
    await Promise.resolve()
    for (let i = 1; i < chunks.length; i++) queue.writeFrame('s', frame(i + 1, chunks[i]))

    for (let i = 0; i < chunks.length; i++) {
      await Promise.resolve()
      expect(writes).toHaveLength(i + 1)
      expect(Buffer.byteLength(writes[i].data)).toBe(size)
      expect(writes[i].data).toBe(chunks[i])
      expect(acknowledge).toHaveBeenCalledTimes(i)
      writes[i].done()
      writes[i].done()
      expect(acknowledge).toHaveBeenLastCalledWith('s', 1, i + 1)
    }
    await Promise.resolve()
    expect(writes).toHaveLength(8)
    expect(acknowledge).toHaveBeenCalledTimes(8)
  })

  it('按 UTF-8 字节拆分，保护代理对和 ANSI 顺序，末片解析完才确认', async () => {
    const { queue, writes, acknowledge } = setup(7)
    const text = '\x1b[31m中\u{20bb7}é\x1b[0mZ'
    queue.writeFrame('s', frame(1, text))

    for (const piece of ['\x1b[31m', '中\u{20bb7}', 'é\x1b[0mZ']) {
      await Promise.resolve()
      const current = writes[writes.length - 1]
      expect(current.data).toBe(piece)
      expect(acknowledge).not.toHaveBeenCalled()
      current.done()
    }
    expect(writes.map(({ data }) => data).join('')).toBe(text)
    expect(acknowledge.mock.calls).toEqual([['s', 1, 1]])
  })

  it('本地提示也遵守批上限，远端帧末片可和后续完整帧合并', async () => {
    const { queue, writes, acknowledge } = setup(5)
    queue.write('提示')
    queue.writeFrame('s', frame(1, 'abcdefg'))
    queue.writeFrame('s', frame(2, 'XYZ'))

    for (const [index, expected] of ['提', '示', 'abcde', 'fgXYZ'].entries()) {
      await Promise.resolve()
      expect(writes[index].data).toBe(expected)
      expect(acknowledge).not.toHaveBeenCalled()
      writes[index].done()
    }
    expect(acknowledge.mock.calls).toEqual([['s', 1, 2]])
  })

  it('同一会话切代时保留积压和提示，旧代迟到回调不扣新账', async () => {
    const { queue, writes, acknowledge } = setup()
    queue.writeFrame('s', frame(1, '已提交'))
    await Promise.resolve()
    queue.writeFrame('s', frame(2, '旧代待写'))
    queue.write('提示')
    queue.writeFrame('s', frame(1, '新代', 5))
    writes[0].done()
    await Promise.resolve()
    expect(writes[1].data).toBe('旧代待写提示新代')
    expect(acknowledge).not.toHaveBeenCalled()
    writes[1].done()
    expect(acknowledge.mock.calls).toEqual([['s', 5, 1]])
  })

  it('重连清除未提交内容并拒绝旧会话后续帧，但仍等在途解析完成', async () => {
    const { queue, writes, acknowledge } = setup(5)
    queue.writeFrame('s', frame(1, 'first分片'))
    await Promise.resolve()
    queue.write('旧提示')
    queue.writeFrame('s', frame(2, '旧输出'))
    queue.bindSession('next')
    queue.writeFrame('s', frame(3, '迟到'))
    queue.writeFrame('next', frame(1, 'new'))
    await Promise.resolve()
    expect(writes).toHaveLength(1)
    writes[0].done()
    await Promise.resolve()
    expect(writes.map(({ data }) => data)).toEqual(['first', 'new'])
    expect(acknowledge).not.toHaveBeenCalled()
    writes[1].done()
    expect(acknowledge.mock.calls).toEqual([['next', 1, 1]])
  })

  it('会话标识再次复用也不能确认原先的在途写入', async () => {
    const { queue, writes, acknowledge } = setup()
    queue.writeFrame('s', frame(1, 'old'))
    await Promise.resolve()
    queue.bindSession('next')
    queue.bindSession('s')
    queue.writeFrame('s', frame(1, 'new'))
    writes[0].done()
    await Promise.resolve()
    expect(acknowledge).not.toHaveBeenCalled()
    writes[1].done()
    expect(acknowledge.mock.calls).toEqual([['s', 1, 1]])
  })

  it('累计确认不能越过缺失的远端帧', async () => {
    const { queue, writes, acknowledge } = setup()
    queue.writeFrame('s', frame(1, 'A'))
    queue.writeFrame('s', frame(3, 'C'))
    await Promise.resolve()
    writes[0].done()
    expect(acknowledge.mock.calls).toEqual([['s', 1, 1]])
  })

  it.each([false, true])('销毁使排队任务和迟到回调失效：已提交 = %s', async (started) => {
    const { queue, writes, acknowledge } = setup()
    queue.writeFrame('s', frame(1, 'old'))
    if (started) await Promise.resolve()
    queue.writeFrame('s', frame(2, 'queued'))
    queue.dispose()
    queue.bindSession('new')
    queue.write('local')
    queue.writeFrame('new', frame(1, 'remote'))
    writes[0]?.done()
    await Promise.resolve()
    expect(writes).toHaveLength(started ? 1 : 0)
    expect(acknowledge).not.toHaveBeenCalled()
  })

  it('预算至少应能容纳一个完整的 UTF-8 码点', () => {
    expect(() => setup(3)).toThrow(RangeError)
  })
})
