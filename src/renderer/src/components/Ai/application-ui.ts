import type { AiApplicationUiCommand, ApplicationSurface } from '../../../../shared/ai-application'
import { useThemeStore } from '../../stores/themeStore'
import {
  applySaved,
  dismissPreview,
  startPreview,
  usePreferencePreview
} from '../Settings/application-preview'

const identities = new WeakMap<HTMLElement, string>()
function idOf(node: HTMLElement): string {
  let id = identities.get(node)
  if (!id) {
    id = crypto.randomUUID()
    identities.set(node, id)
  }
  return id
}

function inspect(): {
  summary: ApplicationSurface
  settings?: HTMLElement
  input?: HTMLInputElement
} {
  const role = window.api.window.role
  const modals = [...document.querySelectorAll<HTMLElement>('.ant-modal')].filter(
    (node) => node.getClientRects().length
  )
  const summary: ApplicationSurface = {
    blocked: modals.length > 0,
    transfer: !!document.querySelector('.sftp-progress')
  }
  if (modals.length) {
    const settings = modals[0]
    const access =
      settings.querySelector<HTMLElement>('.settings-modal-title')?.dataset.assistantSettings
    if (
      role === 'main' &&
      modals.length === 1 &&
      settings.matches('.settings-modal') &&
      (access === 'clean' || access === 'dirty')
    ) {
      summary.blocked = false
      summary.dialog = { id: idOf(settings), dirty: access === 'dirty' }
      return { summary, settings }
    }
    return { summary }
  }
  // 不接收模型提供的 DOM 选择器，只登记非敏感名称和筛选字段。
  const selector =
    role === 'editor'
      ? '.session-editor .connection-form input#name'
      : role === 'manager' || role === 'files'
        ? '.session-manager .manager-search input'
        : undefined
  const input = selector ? document.querySelector<HTMLInputElement>(selector) : undefined
  if (
    input &&
    input.type === 'text' &&
    !input.readOnly &&
    !input.disabled &&
    input.getClientRects().length
  ) {
    summary.field = { id: idOf(input), kind: role === 'editor' ? 'sessionName' : 'sessionSearch' }
    return { summary, input }
  }
  return { summary }
}

/** 剪贴板操作需由用户在明确聚焦的字段中亲自触发。不访问 event.clipboardData。 */
function waitForClipboard(
  field: HTMLInputElement,
  operation: 'cut' | 'copy' | 'paste',
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => finish(false), 30000)
    const stop = (): void => finish(false)
    const onEvent = (event: Event): void => {
      if (
        event.isTrusted &&
        event.target === field &&
        document.activeElement === field &&
        inspect().input === field
      )
        finish(true)
    }
    const finish = (value: boolean): void => {
      window.clearTimeout(timer)
      field.removeEventListener(operation, onEvent)
      field.removeEventListener('blur', stop)
      signal?.removeEventListener('abort', stop)
      resolve(value)
    }
    field.addEventListener(operation, onEvent)
    field.addEventListener('blur', stop, { once: true })
    signal?.addEventListener('abort', stop, { once: true })
  })
}

export async function executeApplicationUi(
  command: AiApplicationUiCommand,
  signal?: AbortSignal
): Promise<unknown> {
  if (signal?.aborted) return false
  if (command.action === 'inspect') {
    // React 刚接到 app.open 时，Portal 可能尚未挂载。
    if (command.waitForSettings && window.api.window.role === 'main') {
      for (
        let i = 0;
        i < 20 && !signal?.aborted && !document.querySelector('.settings-modal');
        i++
      ) {
        await new Promise((resolve) => window.setTimeout(resolve, 20))
      }
    }
    return inspect().summary
  }
  if (command.action === 'edit') {
    const { summary, input } = inspect()
    if (!input || summary.field?.id !== command.id) return false
    input.focus()
    if (document.activeElement !== input) return false
    switch (command.operation) {
      case 'select_all':
        input.select()
        return true
      case 'undo':
      case 'redo':
        return document.execCommand(command.operation)
      case 'copy':
      case 'cut':
      case 'paste':
        return waitForClipboard(input, command.operation, signal)
    }
    return false
  }
  if (window.api.window.role !== 'main') return false
  if (command.action === 'dialog') {
    const { summary, settings } = inspect()
    if (!settings || summary.dialog?.id !== command.id) return false
    if (command.operation === 'cancel') {
      if (summary.dialog.dirty) return false
      const cancel = settings.querySelector<HTMLButtonElement>(
        '.settings-modal-footer-actions .ant-btn-default'
      )
      if (!cancel || cancel.disabled) return false
      cancel.click()
      return true
    }
    if (command.operation === 'focus') {
      const tab = settings.querySelector<HTMLButtonElement>('.settings-nav-item-active')
      tab?.focus()
      return !!tab && document.activeElement === tab
    }
    const surface = settings.querySelector('.movable-modal')
    if (!surface || !command.position) return false
    return !surface.dispatchEvent(
      new CustomEvent('messh-move-settings', { detail: command.position, cancelable: true })
    )
  }
  const { summary } = inspect()
  const busy = summary.blocked || !!summary.dialog
  switch (command.action) {
    case 'preferences':
      return {
        mode: useThemeStore.getState().mode,
        busy,
        draft: usePreferencePreview.getState().current?.id
      }
    case 'preview':
      return !busy && startPreview(command.draft, command.patch)
    case 'cancel':
      return dismissPreview(command.draft)
    case 'saved':
      return !busy && applySaved(command.patch, command.draft)
    default:
      return false
  }
}
