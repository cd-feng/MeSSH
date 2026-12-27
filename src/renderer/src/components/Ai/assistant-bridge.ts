import type { AiSection, AiUiCommand, AiCatalogUiCommand } from '../../../../shared/ai'
import { useTerminalStore } from '../../stores/terminalStore'
import { refreshConnections, useConnectionStore } from '../../stores/connectionStore'
import { listenForAssistant, useAiStore } from '../../stores/aiStore'
import { executeApplicationUi } from './application-ui'
import { executeTerminalUi, cancelTerminalUi } from '../Terminal/terminal-observer'
import { executeSftpUi } from '../Sftp/ai-sftp'
import { tabAction } from './tab-actions'
import { catalogView } from './catalog-view'

export interface AssistantControls {
  openNew: () => void
  openManager: () => void
  openKeys: () => void
  settings: (section: AiSection) => void
}

async function catalog(command: AiCatalogUiCommand, signal: AbortSignal): Promise<unknown> {
  if (command.action === 'refresh') {
    await refreshConnections()
    return useConnectionStore.getState().loadState === 'ready'
  }
  return catalogView(command, signal)
}

async function execute(
  command: AiUiCommand,
  controls: AssistantControls,
  signal: AbortSignal
): Promise<unknown> {
  const role = window.api.window.role
  if (command.type === 'application') return executeApplicationUi(command, signal)
  if (command.type === 'catalog') return catalog(command, signal)
  if (command.type === 'sftp' && (role === 'main' || role === 'files'))
    return executeSftpUi(command, signal)
  if (role !== 'main') return false
  const { tabs, activeTabId } = useTerminalStore.getState()
  switch (command.type) {
    case 'state': {
      const active = tabs.find((tab) => tab.id === activeTabId)
      return {
        windows: { role, tabs: tabs.length },
        activeTab: active ? { status: active.status } : null,
        panels: {
          ai: useAiStore.getState().open,
          sftp: !!document.querySelector('.terminal-view-active .sftp-dock')
        },
        dialogs: document.querySelectorAll('.ant-modal').length
      }
    }
    case 'open':
      switch (command.page) {
        case 'home':
          if (tabs.length) controls.openManager()
          break
        case 'manager':
          controls.openManager()
          break
        case 'editor':
          controls.openNew()
          break
        case 'keys':
          controls.openKeys()
          break
        case 'files':
          window.api.window.openFiles()
          break
        case 'settings':
          controls.settings(command.section ?? 'appearance')
          break
        case 'about':
          controls.settings('about')
          break
        case 'ai':
          useAiStore.getState().show(true)
          break
      }
      return true
    case 'terminal':
      return executeTerminalUi(command)
    case 'sftp':
      return false
    default:
      return tabAction(command)
  }
}

/** 仅主窗口订阅任务和审批，附属视图只应答由主进程定向分配的受限操作。 */
export function connectAssistantView(controls: AssistantControls): () => void {
  const main = window.api.window.role === 'main'
  const api = window.api.window.aiView
  const running = new Map<string, AbortController>()
  const listeners = [
    api.onCancel((id) => running.get(id)?.abort()),
    api.onUi(({ id, command }) => {
      const request = new AbortController()
      running.set(id, request)
      const reply = (value: unknown): void => {
        running.delete(id)
        if (!request.signal.aborted) api.reply(id, value)
      }
      void execute(command, controls, request.signal).then(reply, () => reply(undefined))
    })
  ]
  if (main) {
    listeners.push(
      listenForAssistant(),
      useAiStore.subscribe((state, previous) => {
        const old = previous.state.run
        if (old && (state.state.run?.id !== old.id || state.state.run.phase === 'stopping'))
          cancelTerminalUi(old.id)
      })
    )
  }
  api.ready()
  return () => {
    listeners.forEach((dispose) => dispose())
    for (const request of running.values()) request.abort()
    running.clear()
  }
}
