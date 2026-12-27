import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { DEFAULT_AI_CONFIG } from '../../shared/ai'
import type { StoreService } from '../services/store.service'
import type { AiDesktop } from '../ai/tools'

type Listener = (event: unknown, ...args: unknown[]) => unknown
const ipc = vi.hoisted(() => new Map<string, Listener>())
vi.mock('electron', () => ({
  app: { getVersion: () => '5.0.2', once: vi.fn() },
  ipcMain: {
    on: (name: string, fn: Listener) => ipc.set(name, fn),
    handle: (name: string, fn: Listener) => ipc.set(name, fn)
  }
}))
import { registerAiHandlers } from './ai.handler'

function setup(): {
  frame: object
  sender: object
  send: ReturnType<typeof vi.fn>
  store: Record<string, () => unknown>
  event: object
} {
  const send = vi.fn()
  const frame = {}
  const sender = { mainFrame: frame, isDestroyed: () => false, send }
  const window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow
  const store = {
    getAiConfig: vi.fn(() => DEFAULT_AI_CONFIG),
    saveAiConfig: vi.fn(() => ({ ...DEFAULT_AI_CONFIG, revision: 1 })),
    resolveAiConfig: vi.fn(() => ({ ...DEFAULT_AI_CONFIG, enabled: false })),
    listAiOperations: vi.fn(() => [])
  }
  registerAiHandlers(store as unknown as StoreService, () => window, {
    window: () => window
  } as unknown as AiDesktop)
  return { frame, sender, send, store, event: { sender, senderFrame: frame } }
}
describe('AI IPC 仅属于当前主窗口', () => {
  beforeEach(() => ipc.clear())
  it('所有接口拒绝其它窗口、子框架和已过期的页面', () => {
    const { sender, frame, store } = setup()
    for (const [name, handler] of ipc) {
      for (const event of [
        { sender: { ...sender }, senderFrame: frame },
        { sender, senderFrame: {} },
        { sender, senderFrame: null }
      ]) {
        if (name === 'ai:reply' || name === 'ai:uiReady') expect(handler(event)).toBeUndefined()
        else expect(() => handler(event), name).toThrow('仅主窗口')
      }
    }
    expect(store.getAiConfig).not.toHaveBeenCalled()
    expect(store.resolveAiConfig).not.toHaveBeenCalled()
  })
  it('保存后只发布白名单视图，禁用时清理对话且不能发起模型请求', () => {
    const { event, send } = setup()
    const saved = ipc.get('ai:saveConfig')!(event, { apiKey: 'synthetic-secret' })
    expect(saved).toEqual({ ...DEFAULT_AI_CONFIG, revision: 1 })
    expect(JSON.stringify(send.mock.calls)).not.toContain('synthetic-secret')
    expect(send).toHaveBeenCalledWith('ai:configChanged', saved)
    expect(ipc.get('ai:getState')!(event)).toMatchObject({ conversations: [] })
    expect(() => ipc.get('ai:start')!(event, { text: 'hello' })).toThrow(/启用/)
  })
})
