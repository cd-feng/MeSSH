import type { AiSection, AiUiCommand } from '../../../../shared/ai'
import { useTerminalStore } from '../../stores/terminalStore'
import { listenForAssistant, useAiStore } from '../../stores/aiStore'
import { executeTerminalUi } from '../Terminal/terminal-observer'
import { executeSftpUi } from '../Sftp/ai-sftp'
import { tabAction } from './tab-actions'

interface AssistantControls {
  openNew: () => void
  openManager: () => void
  openKeys: () => void
  settings: (section: AiSection) => void
}

async function execute(
  command: AiUiCommand,
  controls: AssistantControls,
  signal: AbortSignal
): Promise<unknown> {
  const { tabs } = useTerminalStore.getState()
  switch (command.type) {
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
      return executeSftpUi(command, signal)
    default:
      return tabAction(command)
  }
}

/** 仅主窗口订阅任务、审批和主进程分配的界面动作。 */
export function connectAssistantView(controls: AssistantControls): () => void {
  const api = window.api.window.aiView
  if (!api) return () => {}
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
    }),
    listenForAssistant()
  ]
  api.ready()
  return () => {
    listeners.forEach((dispose) => dispose())
    for (const request of running.values()) request.abort()
    running.clear()
  }
}
