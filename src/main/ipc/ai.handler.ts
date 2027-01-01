import { statSync } from 'node:fs'
import { basename } from 'node:path'
import {
  dialog,
  ipcMain,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import type {
  AiConfigChange,
  AiControl,
  AiDecision,
  AiPrompt,
  AiQuickPatch,
  AiSelectedFile,
  AiTerminalControl
} from '../../shared/ai'
import { isAiProtocol, type AiProtocol } from '../../shared/ai-protocol'
import type { StoreService } from '../services/store.service'
import { listPiModels, testPi } from '../ai/pi-adapter'
import { AiRunService } from '../ai/run-service'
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
  const router = new AiViewRouter(owner)
  const send = (channel: string, data: unknown): boolean => {
    const win = owner()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
    win.webContents.send(channel, data)
    return true
  }
  const registry = desktopTools(store, owner, desktop)
  let prompted: string | undefined
  const modelWindows = new Map<string, number | undefined>()
  const modelWindowKey = (protocol: AiProtocol, model: string): string =>
    `${protocol}\0${model.trim()}`
  const warmModelWindow = (protocol: AiProtocol, model: string): void => {
    const trimmed = model.trim()
    if (!trimmed) return
    const key = modelWindowKey(protocol, trimmed)
    if (modelWindows.has(key)) return
    void import('../ai/pi-capabilities')
      .then(({ getModelLimits }) => {
        const limits = getModelLimits(protocol, trimmed)
        const next = limits?.contextWindow
        const had = modelWindows.has(key)
        const prev = modelWindows.get(key)
        modelWindows.set(key, next)
        if (!had || prev !== next) runs.refreshState()
      })
      .catch(() => {})
  }
  const runs = new AiRunService({
    terminals: sshService,
    config: () => store.resolveAiConfig(),
    publicConfig: () => store.getAiConfig(),
    modelWindow: (protocol, model) => {
      const key = modelWindowKey(protocol, model)
      if (!modelWindows.has(key)) warmModelWindow(protocol, model)
      return modelWindows.get(key)
    },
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
    publishDelta: (delta) => {
      send('ai:state', delta)
    },
    ui: router.request.bind(router),
    audit: (item) => store.saveAiOperation(item),
    loadConversations: () => store.listAiConversations(),
    loadConversationContexts: () => store.listAiConversationContexts(),
    saveConversation: (conversation, context) => store.saveAiConversation(conversation, context),
    deleteConversation: (id) => store.deleteAiConversation(id),
    clearConversations: () => store.clearAiConversations()
  })
  function handle<T extends unknown[]>(channel: string, execute: (...args: T) => unknown): void {
    ipcMain.handle('ai:' + channel, (event, ...args: T) => {
      if (!owns(event, owner)) throw new Error('仅主窗口可以使用助手')
      return execute(...args)
    })
  }

  async function probe(input: AiConfigChange | undefined, models: boolean): Promise<unknown> {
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

  handle('getConfig', () => {
    const cfg = store.getAiConfig()
    warmModelWindow(cfg.protocol, cfg.model)
    return cfg
  })
  handle('modelCapabilities', async (protocol: unknown, model: unknown) => {
    if (!isAiProtocol(protocol) || typeof model !== 'string' || !model.trim() || model.length > 256)
      return undefined
    const { getModelCapabilities } = await import('../ai/pi-capabilities')
    const caps = getModelCapabilities(protocol, model)
    return (
      caps && {
        levels: caps.levels,
        supportsImages: caps.supportsImages,
        contextWindow: caps.contextWindow
      }
    )
  })
  handle('saveConfig', (input: AiConfigChange) => {
    const before = store.getAiConfig()
    const saved = store.saveAiConfig(input)
    if (
      !saved.enabled ||
      saved.protocol !== before.protocol ||
      saved.baseUrl !== before.baseUrl ||
      saved.auth !== before.auth ||
      input.apiKey !== undefined
    ) {
      reset()
    } else {
      const run = runs.state().run
      if (run) runs.control(run.id, 'cancel')
    }
    send('ai:configChanged', saved)
    warmModelWindow(saved.protocol, saved.model)
    runs.refreshState()
    return saved
  })
  handle('updateQuick', async (patch: AiQuickPatch) => {
    const nextPatch: AiQuickPatch = { ...patch }
    if (nextPatch.model !== undefined && nextPatch.reasoning === undefined) {
      const current = store.getAiConfig()
      const { getModelCapabilities } = await import('../ai/pi-capabilities')
      const caps = getModelCapabilities(current.protocol, nextPatch.model)
      if (caps && !caps.levels.includes(current.reasoning)) {
        nextPatch.reasoning = 'default'
      }
    }
    const saved = store.saveAiQuick(nextPatch)
    send('ai:configChanged', saved)
    warmModelWindow(saved.protocol, saved.model)
    runs.refreshState()
    return saved
  })
  handle('selectFiles', async (): Promise<AiSelectedFile[]> => {
    const win = owner()
    if (!win || win.isDestroyed()) return []
    const result = await dialog.showOpenDialog(win, {
      title: '选择要附加的本地文件',
      properties: ['openFile', 'multiSelections']
    })
    if (result.canceled || !result.filePaths.length) return []
    const files: AiSelectedFile[] = []
    for (const filePath of result.filePaths.slice(0, 10)) {
      try {
        const stat = statSync(filePath)
        if (!stat.isFile()) continue
        files.push({ path: filePath, name: basename(filePath), size: stat.size })
      } catch {
        // 跳过不可读项
      }
    }
    return files
  })
  handle('listModels', (input?: AiConfigChange) => probe(input, true))
  handle('testConfig', (input: AiConfigChange) => probe(input, false))
  handle('cancelTest', () => test?.abort())
  handle('getState', () => runs.state())
  handle('start', (input: AiPrompt) => runs.start(input))
  handle('compact', (conversationId: string) => runs.compact(conversationId))
  handle('control', (id: string, command: AiControl, target?: AiTerminalControl) =>
    runs.control(id, command, target)
  )
  handle('decide', (input: AiDecision) => runs.decide(input))
  handle('forget', (id: string) => runs.forget(id))
  handle('forgetAll', () => runs.forgetAll())
  ipcMain.on('ai:reply', (event, id: string, value: unknown) => router.reply(event, id, value))
  ipcMain.on('ai:uiReady', (event) => router.mounted(event))
  return reset
}
