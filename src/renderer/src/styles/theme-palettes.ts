/**
 * 各套主题的配色单一来源（需要 JS 消费的部分）。
 *
 * 分工：
 * - `theme.css` 是纯样式侧的唯一来源（每套主题各一个 CSS 变量块）；
 * - 本模块提供给必须用 JS 的消费方：AntD `ConfigProvider` token、xterm 终端色板、设置页主题预览卡。
 *
 * **两边的取值必须保持一致**：改主题时同时改 `theme.css` 与这里。
 * `theme-contrast.test.ts` 会解析 `theme.css` 并对这里的 xterm 色板做 WCAG 对比度校验，防止出现"好看但看不清"。
 */
import type { ITheme } from '@xterm/xterm'
import type { TerminalTypography } from '../components/Terminal/terminal-typography'
import type { ThemeMode } from '../stores/themeStore'

export interface ThemeAntdToken {
  /** AntD 算法：浅色主题用 default，深色主题用 dark */
  algorithm: 'default' | 'dark'
  colorPrimary: string
  /** 与 CSS 的 --text-on-accent 同步，亮色按钮背景上必须使用深字 */
  primaryColor: string
  colorSuccess: string
  colorError: string
  colorWarning: string
  colorBgContainer: string
  colorBgElevated: string
  colorBgLayout: string
  colorBorder: string
  colorText: string
  colorTextSecondary: string
}

export interface ThemePalette {
  label: string
  antd: ThemeAntdToken
  xterm: ITheme & { background: string }
  terminalTypography: TerminalTypography
}

export const THEME_PALETTES: Record<ThemeMode, ThemePalette> = {
  /** 浅色：中性白与浅灰，松绿色强调。 */
  light: {
    label: '浅色模式',
    antd: {
      algorithm: 'default',
      colorPrimary: '#004a39',
      primaryColor: '#ffffff',
      colorSuccess: '#0a4b30',
      colorError: '#90142a',
      colorWarning: '#623900',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBgLayout: '#f4f4f4',
      colorBorder: '#dedede',
      colorText: '#181818',
      colorTextSecondary: '#414141'
    },
    terminalTypography: {
      fontFamily: "'MeSSH JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 400,
      fontWeightBold: 700,
      lineHeight: 1.1,
      letterSpacing: 0
    },
    xterm: {
      background: '#ffffff',
      foreground: '#181818',
      cursor: '#004a39',
      cursorAccent: '#ffffff',
      selectionBackground: '#16845f38',
      black: '#171717',
      red: '#90142a',
      green: '#0a4b30',
      yellow: '#623900',
      blue: '#153c80',
      magenta: '#6b226c',
      cyan: '#00444f',
      white: '#454545',
      brightBlack: '#444444',
      brightRed: '#9a0d2b',
      brightGreen: '#00512f',
      brightYellow: '#6c3700',
      brightBlue: '#113f8c',
      brightMagenta: '#641889',
      brightCyan: '#004855',
      brightWhite: '#414141'
    }
  },

  /** 深色：中性炭黑与石墨灰，薄荷绿色强调。 */
  dark: {
    label: '深色模式',
    antd: {
      algorithm: 'dark',
      colorPrimary: '#85f4c5',
      primaryColor: '#101010',
      colorSuccess: '#96efba',
      colorError: '#ffbaba',
      colorWarning: '#ffdc97',
      colorBgContainer: '#2c2c2c',
      colorBgElevated: '#2c2c2c',
      colorBgLayout: '#090909',
      colorBorder: '#393939',
      colorText: '#fafafa',
      colorTextSecondary: '#dedede'
    },
    terminalTypography: {
      fontFamily: "'MeSSH JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 450,
      fontWeightBold: 700,
      lineHeight: 1.1,
      letterSpacing: 0
    },
    xterm: {
      background: '#151515',
      foreground: '#fafafa',
      cursor: '#85f4c5',
      cursorAccent: '#151515',
      selectionBackground: '#68d5a74d',
      black: '#101010',
      red: '#ffb5b5',
      green: '#90e9ae',
      yellow: '#ffdc97',
      blue: '#abd4ff',
      magenta: '#ebbeff',
      cyan: '#86efef',
      white: '#cdcdcd',
      brightBlack: '#cccccc',
      brightRed: '#ffb0ac',
      brightGreen: '#a8e8b5',
      brightYellow: '#ffe19b',
      brightBlue: '#adcfff',
      brightMagenta: '#e6c4ff',
      brightCyan: '#a8ecec',
      brightWhite: '#ffffff'
    }
  },

  /** 紫黑与电光青 */
  cyberpunk: {
    label: '赛博朋克',
    antd: {
      algorithm: 'dark',
      colorPrimary: '#4bffe5',
      primaryColor: '#070411',
      colorSuccess: '#4fffd4',
      colorError: '#ffb3cf',
      colorWarning: '#ffe184',
      colorBgContainer: '#2a1d48',
      colorBgElevated: '#2a1d48',
      colorBgLayout: '#070411',
      colorBorder: '#49396d',
      colorText: '#f5f2ff',
      colorTextSecondary: '#e0d5ff'
    },
    terminalTypography: {
      fontFamily: "'MeSSH Fira Code', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 500,
      fontWeightBold: 700,
      lineHeight: 1.1,
      letterSpacing: 0
    },
    xterm: {
      background: '#0e0822',
      foreground: '#f5f2ff',
      cursor: '#4bffe5',
      cursorAccent: '#0e0822',
      selectionBackground: '#24d9e44d',
      black: '#070411',
      red: '#ffb3cf',
      green: '#3cf7c8',
      yellow: '#ffe184',
      blue: '#99d3ff',
      magenta: '#ffa2e6',
      cyan: '#4bffe5',
      white: '#e1dcff',
      brightBlack: '#d0bfff',
      brightRed: '#ffadc7',
      brightGreen: '#89ffcf',
      brightYellow: '#fff08a',
      brightBlue: '#a7dbff',
      brightMagenta: '#ffaeec',
      brightCyan: '#7dffe8',
      brightWhite: '#ffffff'
    }
  },

  /** 樱花粉玻璃与莓红色光标 */
  sakura: {
    label: '樱花粉',
    antd: {
      algorithm: 'default',
      colorPrimary: '#920049',
      primaryColor: '#ffffff',
      colorSuccess: '#064431',
      colorError: '#920c2b',
      colorWarning: '#6b3008',
      colorBgContainer: '#fff6fc',
      colorBgElevated: '#fff6fc',
      colorBgLayout: '#ffd5eb',
      colorBorder: '#eab4d0',
      colorText: '#360d29',
      colorTextSecondary: '#5c2548'
    },
    terminalTypography: {
      fontFamily: "'MeSSH IBM Plex Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 400,
      fontWeightBold: 700,
      lineHeight: 1.25,
      letterSpacing: 0
    },
    xterm: {
      background: '#fff0f8',
      foreground: '#360d29',
      cursor: '#920049',
      cursorAccent: '#fff0f8',
      selectionBackground: '#ef4d9a47',
      black: '#290a23',
      red: '#920c2b',
      green: '#064431',
      yellow: '#6b3008',
      blue: '#253e88',
      magenta: '#762064',
      cyan: '#004450',
      white: '#58324d',
      brightBlack: '#5c2548',
      brightRed: '#a10031',
      brightGreen: '#024a3b',
      brightYellow: '#803200',
      brightBlue: '#333895',
      brightMagenta: '#8c1060',
      brightCyan: '#00505a',
      brightWhite: '#663550'
    }
  }
}

// 保留 RGB 给反色字形和选区合成；只有 CSS 衬底负责透光，避免 DOM 与 WebGL 重复染色。
const TERMINAL_THEMES = Object.fromEntries(
  Object.entries(THEME_PALETTES).map(([mode, { xterm }]) => [
    mode,
    { ...xterm, background: `${xterm.background}00` }
  ])
) as Record<ThemeMode, ITheme>

export function getTerminalTheme(mode: ThemeMode): ITheme {
  return TERMINAL_THEMES[mode]
}
