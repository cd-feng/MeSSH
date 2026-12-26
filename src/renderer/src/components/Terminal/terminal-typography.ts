import type { ITerminalOptions, Terminal } from '@xterm/xterm'

export type TerminalTypography = Required<
  Pick<
    ITerminalOptions,
    'fontFamily' | 'fontWeight' | 'fontWeightBold' | 'lineHeight' | 'letterSpacing'
  >
>

/** 等字体真正可用后再交给 xterm 测量，取消函数防止快速切换时旧字体覆盖新主题。 */
export function applyTerminalTypography(
  terminal: Terminal,
  typography: TerminalTypography,
  onApplied: () => void,
  fonts: Pick<FontFaceSet, 'load'> = document.fonts
): () => void {
  let cancelled = false
  const apply = (): void => {
    if (cancelled) return
    terminal.options = typography
    onApplied()
  }
  void Promise.all(
    [typography.fontWeight, typography.fontWeightBold].map((weight) =>
      fonts.load(`${weight} 14px ${typography.fontFamily}`)
    )
  ).then(apply, (error) => {
    if (cancelled) return
    console.warn('[MeSSH] 终端字体加载失败，使用系统等宽字体回退:', error)
    apply()
  })
  return () => {
    cancelled = true
  }
}
