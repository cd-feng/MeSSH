import { describe, expect, it, vi, type Mocked } from 'vitest'
import { pasteTerminalText } from './terminal-paste'

function request(text: string): Mocked<Parameters<typeof pasteTerminalText>[0]> {
  return {
    read: vi.fn(async () => text),
    isCurrent: vi.fn(() => true),
    confirm: vi.fn(async () => true),
    paste: vi.fn()
  }
}

describe('终端异步粘贴', () => {
  it('已失效的粘贴不读剪贴板，读取完成后失效也不发送', async () => {
    const req = request('x')
    req.isCurrent.mockReturnValueOnce(false)
    expect(await pasteTerminalText(req)).toBe('stale')
    expect(req.read).not.toHaveBeenCalled()
    const pending = pasteTerminalText(req)
    req.isCurrent.mockReturnValue(false)
    expect(await pending).toBe('stale')
    expect(req.paste).not.toHaveBeenCalled()
  })

  it('确认期间切换标签或重连不会向新会话粘贴', async () => {
    const req = request('a\r\nb\rc')
    req.confirm.mockImplementation(async () => {
      req.isCurrent.mockReturnValue(false)
      return true
    })
    expect(await pasteTerminalText(req)).toBe('stale')
    expect(req.confirm).toHaveBeenCalledWith(3)
    expect(req.paste).not.toHaveBeenCalled()
  })

  it('多行取消、空文本和按 UTF-8 计超限都不发送', async () => {
    const req = request('a\nb\nc')
    req.confirm.mockResolvedValue(false)
    expect(await pasteTerminalText(req)).toBe('cancelled')
    req.read.mockResolvedValue('')
    expect(await pasteTerminalText(req)).toBe('empty')
    req.read.mockResolvedValue('中'.repeat(350000))
    expect(await pasteTerminalText(req)).toBe('too-large')
    expect(req.paste).not.toHaveBeenCalled()
  })

  it('保留文本给 xterm，复制权限失败由调用方提示', async () => {
    const req = request('中文\r\nabc')
    expect(await pasteTerminalText(req)).toBe('sent')
    expect(req.paste).toHaveBeenCalledWith('中文\r\nabc')
    expect(req.confirm).not.toHaveBeenCalled()
    req.read.mockRejectedValue(new Error('拒绝访问'))
    await expect(pasteTerminalText(req)).rejects.toThrow('拒绝访问')
  })
})
