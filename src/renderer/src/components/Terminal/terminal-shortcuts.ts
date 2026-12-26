export type TerminalShortcutAction = 'newTab' | 'closeTab' | 'search'

interface TerminalShortcutInput {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  isMac: boolean
}

interface RendererReloadShortcutInput {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  isMac: boolean
  targetIsTerminal: boolean
}

export function getTerminalShortcutAction({
  key,
  metaKey,
  ctrlKey,
  shiftKey,
  isMac
}: TerminalShortcutInput): TerminalShortcutAction | null {
  const normalizedKey = key.toLowerCase()
  const primaryModifier = isMac ? metaKey : ctrlKey
  if (!primaryModifier) return null

  if (normalizedKey === 'f' && shiftKey) return 'search'
  if (normalizedKey === 't' && (isMac ? !shiftKey : shiftKey)) return 'newTab'
  if (normalizedKey === 'w' && (isMac ? !shiftKey : shiftKey)) return 'closeTab'
  return null
}

export function shouldPreventRendererReload({
  key,
  metaKey,
  ctrlKey,
  isMac,
  targetIsTerminal
}: RendererReloadShortcutInput): boolean {
  const normalizedKey = key.toLowerCase()
  if (normalizedKey === 'f5') return !targetIsTerminal
  if (normalizedKey !== 'r') return false

  // macOS 的 reverse-i-search 是 Ctrl+R；Cmd+R 只会刷新应用。
  if (isMac) return metaKey
  return ctrlKey && !targetIsTerminal
}
