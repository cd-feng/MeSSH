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
      colorPrimary: '#00664b',
      primaryColor: '#ffffff',
      colorSuccess: '#14643c',
      colorError: '#af253a',
      colorWarning: '#805000',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBgLayout: '#f4f4f4',
      colorBorder: '#dedede',
      colorText: '#202020',
      colorTextSecondary: '#585858'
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
      foreground: '#202020',
      cursor: '#00664b',
      cursorAccent: '#ffffff',
      selectionBackground: '#16845f38',
      black: '#171717',
      red: '#ae293b',
      green: '#136441',
      yellow: '#805000',
      blue: '#215497',
      magenta: '#863b7c',
      cyan: '#006069',
      white: '#454545',
      brightBlack: '#606060',
      brightRed: '#bc1b30',
      brightGreen: '#126c3c',
      brightYellow: '#8a4f09',
      brightBlue: '#1d59ac',
      brightMagenta: '#78369a',
      brightCyan: '#056475',
      brightWhite: '#585858'
    }
  },

  /** 深色：中性炭黑与石墨灰，薄荷绿色强调。 */
  dark: {
    label: '深色模式',
    antd: {
      algorithm: 'dark',
      colorPrimary: '#75deb3',
      primaryColor: '#101010',
      colorSuccess: '#86d9a5',
      colorError: '#ff9b9b',
      colorWarning: '#f4c778',
      colorBgContainer: '#2c2c2c',
      colorBgElevated: '#2c2c2c',
      colorBgLayout: '#141414',
      colorBorder: '#393939',
      colorText: '#eeeeee',
      colorTextSecondary: '#b5b5b5'
    },
    terminalTypography: {
      fontFamily: "'MeSSH JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 450,
      fontWeightBold: 700,
      lineHeight: 1.1,
      letterSpacing: 0
    },
    xterm: {
      background: '#1c1c1c',
      foreground: '#eeeeee',
      cursor: '#75deb3',
      cursorAccent: '#1c1c1c',
      selectionBackground: '#68d5a74d',
      black: '#101010',
      red: '#ff9191',
      green: '#89d49e',
      yellow: '#efca81',
      blue: '#89baff',
      magenta: '#d5a6eb',
      cyan: '#78d5d5',
      white: '#cdcdcd',
      brightBlack: '#a3a3a3',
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
      colorError: '#ff90b3',
      colorWarning: '#ffe184',
      colorBgContainer: '#2a1d48',
      colorBgElevated: '#2a1d48',
      colorBgLayout: '#070411',
      colorBorder: '#49396d',
      colorText: '#f5f2ff',
      colorTextSecondary: '#d7c9f9'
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
      red: '#ff90b3',
      green: '#3cf7c8',
      yellow: '#ffe184',
      blue: '#82c9ff',
      magenta: '#ff85da',
      cyan: '#4bffe5',
      white: '#e1dcff',
      brightBlack: '#baaee8',
      brightRed: '#ffadc7',
      brightGreen: '#89ffcf',
      brightYellow: '#fff08a',
      brightBlue: '#a7dbff',
      brightMagenta: '#ffaeec',
      brightCyan: '#7dffe8',
      brightWhite: '#ffffff'
    }
  },

  /** 暖瓷与玫瑰粉 */
  'rose-pine-dawn': {
    label: '晨曦玫瑰',
    antd: {
      algorithm: 'default',
      colorPrimary: '#802142',
      primaryColor: '#ffffff',
      colorSuccess: '#114c3e',
      colorError: '#951f34',
      colorWarning: '#733c14',
      colorBgContainer: '#fff8f6',
      colorBgElevated: '#fff8f6',
      colorBgLayout: '#f3dce0',
      colorBorder: '#e1bac4',
      colorText: '#32223e',
      colorTextSecondary: '#534050'
    },
    terminalTypography: {
      fontFamily: "'MeSSH IBM Plex Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 400,
      fontWeightBold: 700,
      lineHeight: 1.25,
      letterSpacing: 0
    },
    xterm: {
      background: '#fff0eb',
      foreground: '#32223e',
      cursor: '#802142',
      cursorAccent: '#fff0eb',
      selectionBackground: '#d25d9152',
      black: '#393552',
      red: '#951f34',
      green: '#114c3e',
      yellow: '#733c14',
      blue: '#245571',
      magenta: '#703973',
      cyan: '#225561',
      white: '#544960',
      brightBlack: '#534050',
      brightRed: '#99213f',
      brightGreen: '#13503c',
      brightYellow: '#804001',
      brightBlue: '#214f84',
      brightMagenta: '#853072',
      brightCyan: '#00585a',
      brightWhite: '#584b67'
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
