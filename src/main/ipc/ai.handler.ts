import {
  app,
  ipcMain,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import { randomUUID } from 'node:crypto'
import type {
  AiConfigChange,
  AiControl,
  AiDecision,
  AiPrompt,
  AiUiCommand,
  AiUiRequest
} from '../../shared/ai'
import { DEFAULT_SETTINGS } from '../../shared/store'
import type { StoreService } from '../services/store.service'
import { listPiModels, testPi } from '../ai/pi-adapter'
import { AiRunService } from '../ai/run-service'
import { applicationTools } from '../ai/tools/application'
import { ToolRegistry } from '../ai/tools/registry'
import { catalogTools } from '../ai/tools/catalog'
import { tabTools, connectionBinding } from '../ai/tools/tabs'
import { connectStored } from '../services/connection-coordinator'
import { sshService } from '../services/ssh.service'
import { terminalTools } from '../ai/tools/terminal'
import { dockerTools } from '../ai/tools/docker'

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
  notify: () => void = () => {}
): () => void {
  let test: AbortController | undefined
  const pending = new Map<string, (value?: unknown) => void>()
  const send = (channel: string, data: unknown): boolean => {
    const win = owner()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
    win.webContents.send(channel, data)
    return true
  }
  const ui = (command: AiUiCommand, signal: AbortSignal): Promise<unknown> => {
    signal.throwIfAborted()
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const cancel = (): void => finish()
      const timer = setTimeout(
        cancel,
        command.type === 'terminal' && command.action === 'wait' ? command.timeoutMs + 3000 : 15_000
      )
      const finish = (value?: unknown): void => {
        if (!pending.delete(id)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        if (value === undefined) reject(new Error('应用界面暂时不可用'))
        else resolve(value)
      }
      pending.set(id, finish)
      signal.addEventListener('abort', cancel, { once: true })
      if (!send('ai:ui', { id, command } satisfies AiUiRequest)) cancel()
    })
  }
  const { tabs, connect } = tabTools({
    service: sshService,
    prepare: (id) => sshService.prepareTaskShell(id),
    reusable: (id) => sshService.commandsFor(id)?.state === 'ready',
    ready: async (id, signal) => (await sshService.commandsFor(id)?.waitReady({ signal })) ?? false,
    get: (id) => store.getConnectionSummary(id),
    all: () => store.getConnections(),
    login: (expected, sessionId, signal, onStage) => {
      const win = owner()
      if (!win || win.isDestroyed()) return Promise.resolve({ success: false, cancelled: true })
      const { connectionTimeout, keepaliveInterval } = store.getSettings() ?? DEFAULT_SETTINGS
      return connectStored({
        store,
        service: sshService,
        sender: win.webContents,
        expected,
        signal,
        onStage,
        notify,
        request: {
          connectionId: expected.id,
          sessionId,
          timeout: connectionTimeout,
          keepaliveInterval
        }
      })
    }
  })
  const registry: ToolRegistry = new ToolRegistry({
    ...applicationTools({
      platform: process.platform,
      version: app.getVersion(),
      config: () => store.getAiConfig(),
      settings: () => store.getSettings() ?? DEFAULT_SETTINGS,
      test: (signal) => testPi(store.resolveAiConfig(), signal),
      describe: (name, action) => registry.describe(name, action)
    }),
    ...catalogTools({ store, notify, connect }),
    ...terminalTools(sshService),
    docker: dockerTools(sshService),
    tabs
  })
  const runs = new AiRunService({
    releaseTerminal: (id) => sshService.commandsFor(id)?.takeOver(),
    config: () => store.resolveAiConfig(),
    revision: (kind, id) =>
      kind === 'session' ? connectionBinding(store.getConnectionSummary(id)) : undefined,
    tools: registry,
    publish: (state) => {
      send('ai:state', state)
    },
    ui,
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
    for (const cancel of pending.values()) cancel()
  }
  handle('getConfig', () => store.getAiConfig())
  handle('saveConfig', (input: AiConfigChange) => {
    const before = store.getAiConfig()
    const saved = store.saveAiConfig(input)
    // 不将旧服务的对话静默发给新服务。撤销未完成的跨配置授权。
    if (
      !saved.enabled ||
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
  ipcMain.on('ai:reply', (event, id: string, value: unknown) => {
    if (owns(event, owner) && typeof id === 'string') pending.get(id)?.(value)
  })
  return reset
}
