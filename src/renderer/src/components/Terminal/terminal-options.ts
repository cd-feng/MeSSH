import type { ITheme, ITerminalOptions } from '@xterm/xterm'

interface TerminalOptionsInput {
  fontSize: number
  cursorBlink: boolean
  scrollback: number
  theme: ITheme
}

export function createTerminalOptions(options: TerminalOptionsInput): ITerminalOptions {
  return {
    fontSize: options.fontSize,
    fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, Monaco, monospace",
    cursorBlink: options.cursorBlink,
    cursorStyle: 'bar',
    scrollback: options.scrollback,
    // 动态保证前景色与实际背景色满足 WCAG AA 对比度（4.5:1），解决 ls 777 目录（34;42 蓝字绿底）
    // 等彩色背景组合在深/浅主题下几乎不可读的问题，且不影响默认背景上的常规主题配色。
    minimumContrastRatio: 4.5,
    // xterm 必须在 open 前启用透明画布，后续换肤只需更新衬底和色板。
    allowTransparency: true,
    // xterm 的 `terminal.unicode`（以及 addon-unicode11 的注册流程）属于 proposed API，
    // 未开启时访问会直接抛 "You must set the allowProposedApi option to true to use proposed API"。
    // 我们只用它来启用 Unicode 11 宽度规则以修正 CJK / emoji 列宽，其余 proposed 能力（markers、
    // decorations、link provider、character joiner、parser）均未使用。
    // 注意：升级 @xterm/xterm 时必须重新确认这些 unstable API 的兼容性。
    allowProposedApi: true,
    // 让重叠字形（Powerline、部分 CJK/emoji）缩放到单元格内，避免相邻字符互相覆盖。
    // 该选项对内置 DOM 渲染器无效，需要 WebGL 渲染器（见 TerminalView 的 GPU 渲染器挂载）。
    rescaleOverlappingGlyphs: true,
    // macOS：按住 Option 拖动可在 tmux/vim 等开启鼠标模式的程序里强制文本选择。
    // 仅对 macOS 生效，其他平台无副作用。
    macOptionClickForcesSelection: true,
    smoothScrollDuration: 120,
    logLevel: 'off',
    // SSH Shell 使用 PTY，换行由服务端 termios 的 ONLCR 处理。
    // 强制 xterm 转换会干扰 Bash/readline 依赖回车和清行序列的交互式重绘。
    theme: options.theme
  }
}
