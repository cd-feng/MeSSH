import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { DEFAULT_AI_CONFIG } from '../../shared/ai'
import type { StoreService } from '../services/store.service'
import type { AiDesktop } from '../ai/tools'

type Listener = (event: unknown, ...args: unknown[]) => unknown
const ipc = vi.hoisted(() => new Map<string, Listener>())
vi.mock('electron', () => ({
  app: { getVersion: () => '5.0.2', once: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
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
  store: Record<string, (...args: never[]) => unknown>
  event: object
} {
  const send = vi.fn()
  const frame = {}
  const sender = { mainFrame: frame, isDestroyed: () => false, send }
  const window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow
  const store = {
    getAiConfig: vi.fn(() => DEFAULT_AI_CONFIG),
    saveAiConfig: vi.fn(() => ({ ...DEFAULT_AI_CONFIG, revision: 1 })),
    saveAiMode: vi.fn((mode: 'readonly' | 'full') => ({
      ...DEFAULT_AI_CONFIG,
      mode,
      revision: 2
    })),
    saveAiQuick: vi.fn((patch: Record<string, unknown>) => ({
      ...DEFAULT_AI_CONFIG,
      ...patch,
      revision: 3
    })),
    resolveAiConfig: vi.fn(() => ({ ...DEFAULT_AI_CONFIG, enabled: false })),
    listAiOperations: vi.fn(() => []),
    listAiConversations: vi.fn(() => []),
    saveAiConversation: vi.fn(),
    deleteAiConversation: vi.fn(),
    clearAiConversations: vi.fn()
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
  it('保存后只发布白名单视图，禁用时不能发起模型请求并支持删除持久化对话', async () => {
    const { event, send, store } = setup()
    const saved = ipc.get('ai:saveConfig')!(event, { apiKey: 'synthetic-secret' })
    expect(saved).toEqual({ ...DEFAULT_AI_CONFIG, revision: 1 })
    expect(JSON.stringify(send.mock.calls)).not.toContain('synthetic-secret')
    expect(send).toHaveBeenCalledWith('ai:configChanged', saved)
    expect(ipc.get('ai:getState')!(event)).toMatchObject({ conversations: [] })
    expect(() => ipc.get('ai:start')!(event, { text: 'hello' })).toThrow(/启用/)
    const switched = ipc.get('ai:setMode')!(event, 'full')
    expect(switched).toMatchObject({ mode: 'full', revision: 2 })
    expect(send).toHaveBeenCalledWith('ai:configChanged', switched)
    const quick = await ipc.get('ai:updateQuick')!(event, { model: 'gpt-5', reasoning: 'high' })
    expect(quick).toMatchObject({ model: 'gpt-5', reasoning: 'high', revision: 3 })
    expect(send).toHaveBeenCalledWith('ai:configChanged', quick)
    ipc.get('ai:forget')!(event, 'conv-1')
    expect(store.deleteAiConversation).toHaveBeenCalledWith('conv-1')
    ipc.get('ai:forgetAll')!(event)
    expect(store.clearAiConversations).toHaveBeenCalledTimes(1)
  })
})
