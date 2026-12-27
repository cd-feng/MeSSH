import {
  app,
  ipcMain,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import type { AiConfigChange, AiControl, AiDecision, AiPrompt } from '../../shared/ai'
import { isAiProtocol } from '../../shared/ai-protocol'
import type { StoreService } from '../services/store.service'
import { listPiModels, testPi } from '../ai/pi-adapter'
import { AiRunService } from '../ai/run-service'
import { connectionBinding } from '../ai/tools/tabs'
import { sshService } from '../services/ssh.service'
import { desktopTools, type AiDesktop } from '../ai/tools'
import { AiViewRouter } from './ai-view'

type Owner = () => BrowserWindow | null
type RequestEvent = IpcMainEvent | IpcMainInvokeEvent

/** 只允许当前主窗口的主框架，辅助窗口及旧页面都不能操作助手。 */
function owns(event: RequestEvent, owner: Owner): boolean {
  const win = owner()
  return (
    !!win &&
    !win.isDestroyed() &&
    win.webContents === event.sender &&
    !!event.senderFrame &&
    event.senderFrame === win.webContents.mainFrame
  )
}

export function registerAiHandlers(
  store: StoreService,
  owner: Owner,
  desktop: AiDesktop
): () => void {
  let test: AbortController | undefined
  const router = new AiViewRouter(desktop.window)
  const send = (channel: string, data: unknown): boolean => {
    const win = owner()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
    win.webContents.send(channel, data)
    return true
  }
  const registry = desktopTools(store, desktop)
  let prompted: string | undefined
  const runs = new AiRunService({
    releaseTerminal: (id) => sshService.commandsFor(id)?.takeOver(),
    config: () => store.resolveAiConfig(),
    revision: (kind, id) =>
      kind === 'session' ? connectionBinding(store.getConnectionSummary(id)) : undefined,
    tools: registry,
    publish: (state) => {
      const approval = state.run?.approval?.id
      const win = owner()
      if (approval && approval !== prompted && win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
      prompted = approval
      send('ai:state', state)
    },
    ui: router.request.bind(router),
    audit: (item) => store.saveAiOperation(item)
  })
  const detach = sshService.onTaskTakeOver((id) => runs.manualInput(id))
  app.once('will-quit', detach)
  function handle<T extends unknown[]>(channel: string, execute: (...args: T) => unknown): void {
    ipcMain.handle('ai:' + channel, (event, ...args: T) => {
      if (!owns(event, owner)) throw new Error('仅主窗口可以使用助手')
      return execute(...args)
    })
  }
  async function probe(input: AiConfigChange, models: boolean): Promise<unknown> {
    test?.abort()
    const current = new AbortController()
    test = current
    try {
      const config = store.resolveAiConfig(input)
      return await (models ? listPiModels(config, current.signal) : testPi(config, current.signal))
    } finally {
      if (test === current) test = undefined
    }
  }

  const reset = (): void => {
    test?.abort()
    test = undefined
    runs.reset()
    router.clear()
  }
  handle('getConfig', () => store.getAiConfig())
  handle('reasoningLevels', async (protocol: unknown, model: unknown) => {
    if (!isAiProtocol(protocol) || typeof model !== 'string' || !model.trim() || model.length > 256)
      return undefined
    const { getModelCapabilities } = await import('../ai/pi-capabilities')
    return getModelCapabilities(protocol, model)?.levels
  })
  handle('saveConfig', (input: AiConfigChange) => {
    const before = store.getAiConfig()
    const saved = store.saveAiConfig(input)
    // 不将旧服务的对话静默发给新服务。撤销未完成的跨配置授权。
    if (
      !saved.enabled ||
      saved.protocol !== before.protocol ||
      saved.baseUrl !== before.baseUrl ||
      saved.auth !== before.auth ||
      input.apiKey !== undefined
    )
      reset()
    else {
      const run = runs.state().run
      if (run) runs.control(run.id, 'cancel')
    }
    send('ai:configChanged', saved)
    return saved
  })
  handle('listModels', (input: AiConfigChange) => probe(input, true))
  handle('testConfig', (input: AiConfigChange) => probe(input, false))
  handle('cancelTest', () => test?.abort())
  handle('getState', () => runs.state())
  handle('start', (input: AiPrompt) => runs.start(input))
  handle('control', (id: string, command: AiControl) => runs.control(id, command))
  handle('decide', (input: AiDecision) => runs.decide(input))
  handle('forget', (id: string) => runs.forget(id))
  handle('operations', () => store.listAiOperations(80))
  ipcMain.on('ai:reply', (event, id: string, value: unknown) => router.reply(event, id, value))
  ipcMain.on('ai:uiReady', (event) => router.mounted(event))
  return reset
}
