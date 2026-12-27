import type { AiCatalogUiCommand } from '../../../../shared/ai'

type Listener = (command: AiCatalogUiCommand, signal: AbortSignal) => boolean | Promise<boolean>
let listener: Listener | undefined

export function registerCatalogView(handle: Listener): () => void {
  listener = handle
  return () => {
    if (listener === handle) listener = undefined
  }
}
export function catalogView(
  command: AiCatalogUiCommand,
  signal: AbortSignal
): boolean | Promise<boolean> {
  return listener?.(command, signal) ?? false
}
