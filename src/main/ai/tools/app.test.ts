import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI_CONFIG } from '../../../shared/ai'
import { DEFAULT_SETTINGS } from '../../../shared/store'
import { appTool } from './app'
import { ToolRegistry, type ActionContext, type ActionResult } from './registry'

interface AppTestFixture {
  registry: ToolRegistry
  saveSettings: ReturnType<typeof vi.fn>
  openManager: ReturnType<typeof vi.fn>
  openFiles: ReturnType<typeof vi.fn>
  ui: ReturnType<typeof vi.fn>
  call: (args: Record<string, unknown>) => ActionResult | Promise<ActionResult>
}

function setup(): AppTestFixture {
  let settings = { ...DEFAULT_SETTINGS }
  const saveSettings = vi.fn((patch) => {
    settings = { ...settings, ...patch }
  })
  const openManager = vi.fn()
  const openFiles = vi.fn()
  const registry = new ToolRegistry({
    app: appTool({
      platform: 'darwin',
      version: '5.1.0',
      config: () => ({ ...DEFAULT_AI_CONFIG, mode: 'full' }),
      settings: () => settings,
      saveSettings,
      keys: () => [
        {
          id: 'k1',
          name: 'prod-key',
          type: 'ED25519',
          publicKey: 'ssh-ed25519 AAAAC3Nza',
          createdAt: 100
        }
      ],
      openManager,
      openFiles
    })
  })
  const ui = vi.fn(async () => true)
  const ctx: ActionContext = {
    mode: 'full',
    confirmCommands: [],
    signal: new AbortController().signal,
    runId: 'r1',
    operationId: 'o1',
    prompt: 'test',
    checkpoint: async () => {},
    ask: vi.fn(async () => []),
    progress: vi.fn(),
    trackTerminal: vi.fn(),
    setInterrupt: vi.fn(),
    ui
  }
  const call = (args: Record<string, unknown>): ActionResult | Promise<ActionResult> =>
    registry.lookup('app', args)!.run(ctx, args)
  return { registry, saveSettings, openManager, openFiles, ui, call }
}

describe('app 工具', () => {
  it('只读模式仅暴露 info、get_settings、list_keys', () => {
    const { registry } = setup()
    const ro = registry.tools('readonly', async () => '')
    expect((ro[0].parameters.properties as Record<string, { enum: string[] }>).action.enum).toEqual(
      ['info', 'get_settings', 'list_keys']
    )
  })

  it('可查询元信息、更新偏好设置并打开对应页面', async () => {
    const { call, saveSettings, openManager, ui } = setup()
    expect(await call({ action: 'info' })).toMatchObject({
      status: 'ok',
      data: { version: '5.1.0', platform: 'darwin', aiMode: 'full' }
    })
    expect(await call({ action: 'list_keys' })).toMatchObject({
      status: 'ok',
      data: { keys: [{ id: 'k1', name: 'prod-key', type: 'ED25519' }] }
    })
    expect(
      await call({ action: 'update_settings', theme: 'cyberpunk', fontSize: 15 })
    ).toMatchObject({
      status: 'ok'
    })
    expect(saveSettings).toHaveBeenCalledWith({ theme: 'cyberpunk', fontSize: 15 })
    await call({ action: 'open_page', page: 'manager' })
    expect(openManager).toHaveBeenCalledOnce()
    await call({ action: 'open_page', page: 'settings', section: 'ai' })
    expect(ui).toHaveBeenCalledWith({ type: 'open', page: 'settings', section: 'ai' })
  })
})
