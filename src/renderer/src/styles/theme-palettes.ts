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
  /** 珍珠白与冰蓝 */
  light: {
    label: '浅色模式',
    antd: {
      algorithm: 'default',
      colorPrimary: '#10499e',
      primaryColor: '#ffffff',
      colorSuccess: '#10503d',
      colorError: '#a01b3c',
      colorWarning: '#704300',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBgLayout: '#e2ebf8',
      colorBorder: '#c2cfe3',
      colorText: '#172337',
      colorTextSecondary: '#35465c'
    },
    terminalTypography: {
      fontFamily: "'MeSSH JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 400,
      fontWeightBold: 700,
      lineHeight: 1.1,
      letterSpacing: 0
    },
    xterm: {
      background: '#f8faff',
      foreground: '#172337',
      cursor: '#10499e',
      cursorAccent: '#f8faff',
      selectionBackground: '#3779ef52',
      black: '#0e1626',
      red: '#a01b3c',
      green: '#10503d',
      yellow: '#704300',
      blue: '#10499e',
      magenta: '#6c2e77',
      cyan: '#0f525f',
      white: '#44526b',
      brightBlack: '#35465c',
      brightRed: '#aa192e',
      brightGreen: '#125b44',
      brightYellow: '#844507',
      brightBlue: '#094cb1',
      brightMagenta: '#67349e',
      brightCyan: '#005673',
      brightWhite: '#50596b'
    }
  },

  /** 墨蓝与星辉 */
  dark: {
    label: '深色模式',
    antd: {
      algorithm: 'dark',
      colorPrimary: '#91c4ff',
      primaryColor: '#070d1c',
      colorSuccess: '#81e1b3',
      colorError: '#ffa9ae',
      colorWarning: '#ffd38a',
      colorBgContainer: '#203458',
      colorBgElevated: '#203458',
      colorBgLayout: '#070d1c',
      colorBorder: '#344c72',
      colorText: '#eef5ff',
      colorTextSecondary: '#c0d3eb'
    },
    terminalTypography: {
      fontFamily: "'MeSSH JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 450,
      fontWeightBold: 700,
      lineHeight: 1.1,
      letterSpacing: 0
    },
    xterm: {
      background: '#0c1528',
      foreground: '#eef5ff',
      cursor: '#91c4ff',
      cursorAccent: '#0c1528',
      selectionBackground: '#75acff59',
      black: '#070d1c',
      red: '#ffa9ae',
      green: '#95ddb2',
      yellow: '#ffd38a',
      blue: '#91c4ff',
      magenta: '#d4afff',
      cyan: '#86dedf',
      white: '#cad9ef',
      brightBlack: '#a3b5d3',
      brightRed: '#ffbbc6',
      brightGreen: '#bcf7b9',
      brightYellow: '#ffdfab',
      brightBlue: '#bbdeff',
      brightMagenta: '#dfc7ff',
      brightCyan: '#a2edfc',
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

  /** 霜蓝与极光 */
  nord: {
    label: '北欧极地',
    antd: {
      algorithm: 'dark',
      colorPrimary: '#9feaf2',
      primaryColor: '#0d1f32',
      colorSuccess: '#b4e5bd',
      colorError: '#ffbbbf',
      colorWarning: '#ffda98',
      colorBgContainer: '#2e485f',
      colorBgElevated: '#2e485f',
      colorBgLayout: '#0d1f32',
      colorBorder: '#45637e',
      colorText: '#f2faff',
      colorTextSecondary: '#c7ddea'
    },
    terminalTypography: {
      fontFamily: "'MeSSH JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 400,
      fontWeightBold: 700,
      lineHeight: 1.2,
      letterSpacing: 0
    },
    xterm: {
      background: '#182f44',
      foreground: '#f2faff',
      cursor: '#9feaf2',
      cursorAccent: '#182f44',
      selectionBackground: '#92dcf052',
      black: '#0d1f32',
      red: '#ffbbbf',
      green: '#b4e5bd',
      yellow: '#ffda98',
      blue: '#9bccff',
      magenta: '#d8bce8',
      cyan: '#9feaf2',
      white: '#dce8fa',
      brightBlack: '#a6c2d6',
      brightRed: '#ffc8cd',
      brightGreen: '#ceffda',
      brightYellow: '#ffebbd',
      brightBlue: '#bedcff',
      brightMagenta: '#edd3fc',
      brightCyan: '#c1f7ff',
      brightWhite: '#ffffff'
    }
  },

  /** 夜紫与兰花 */
  dracula: {
    label: '德古拉',
    antd: {
      algorithm: 'dark',
      colorPrimary: '#d7b1ff',
      primaryColor: '#150b20',
      colorSuccess: '#86f3b0',
      colorError: '#ffacb5',
      colorWarning: '#f8f797',
      colorBgContainer: '#402d56',
      colorBgElevated: '#402d56',
      colorBgLayout: '#150b20',
      colorBorder: '#584171',
      colorText: '#fff6ff',
      colorTextSecondary: '#decbf2'
    },
    terminalTypography: {
      fontFamily: "'MeSSH Fira Code', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 400,
      fontWeightBold: 700,
      lineHeight: 1.15,
      letterSpacing: 0
    },
    xterm: {
      background: '#21132f',
      foreground: '#fff6ff',
      cursor: '#d7b1ff',
      cursorAccent: '#21132f',
      selectionBackground: '#cc94ff5e',
      black: '#150b20',
      red: '#ffacb5',
      green: '#6efbaf',
      yellow: '#f8f797',
      blue: '#d7b1ff',
      magenta: '#ff95d5',
      cyan: '#8be9fd',
      white: '#f8f8f2',
      brightBlack: '#baaeda',
      brightRed: '#ffb6b6',
      brightGreen: '#92ffbb',
      brightYellow: '#ffffa5',
      brightBlue: '#e8ceff',
      brightMagenta: '#ffbaeb',
      brightCyan: '#a4ffff',
      brightWhite: '#ffffff'
    }
  },

  /** 烟茶与琥珀 */
  gruvbox: {
    label: '复古暖棕',
    antd: {
      algorithm: 'dark',
      colorPrimary: '#ffce72',
      primaryColor: '#1b100b',
      colorSuccess: '#cae391',
      colorError: '#ffab95',
      colorWarning: '#ffcf79',
      colorBgContainer: '#50382b',
      colorBgElevated: '#50382b',
      colorBgLayout: '#1b100b',
      colorBorder: '#745341',
      colorText: '#fff0d7',
      colorTextSecondary: '#e7d0b2'
    },
    terminalTypography: {
      fontFamily: "'MeSSH IBM Plex Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 500,
      fontWeightBold: 700,
      lineHeight: 1.1,
      letterSpacing: 0
    },
    xterm: {
      background: '#301d12',
      foreground: '#fff0d7',
      cursor: '#ffce72',
      cursorAccent: '#301d12',
      selectionBackground: '#ffbe5852',
      black: '#1b100b',
      red: '#ffab95',
      green: '#cfd979',
      yellow: '#ffce72',
      blue: '#a7d5d4',
      magenta: '#eca3ba',
      cyan: '#a3da98',
      white: '#ebdbb2',
      brightBlack: '#d2b88e',
      brightRed: '#ffc1a0',
      brightGreen: '#e4ef92',
      brightYellow: '#ffe09e',
      brightBlue: '#c1eeef',
      brightMagenta: '#ffc5d9',
      brightCyan: '#c0f5a9',
      brightWhite: '#fff9e1'
    }
  },

  /** 麦色与海盐青 */
  'solarized-light': {
    label: '日光',
    antd: {
      algorithm: 'default',
      colorPrimary: '#004b60',
      primaryColor: '#ffffff',
      colorSuccess: '#384c00',
      colorError: '#96232e',
      colorWarning: '#704000',
      colorBgContainer: '#fff9e6',
      colorBgElevated: '#fff9e6',
      colorBgLayout: '#f0e2bc',
      colorBorder: '#d3c492',
      colorText: '#1a3038',
      colorTextSecondary: '#3f4a42'
    },
    terminalTypography: {
      fontFamily: "'MeSSH IBM Plex Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      fontWeight: 400,
      fontWeightBold: 700,
      lineHeight: 1.15,
      letterSpacing: 0
    },
    xterm: {
      background: '#fff3d1',
      foreground: '#1a3038',
      cursor: '#004b60',
      cursorAccent: '#fff3d1',
      selectionBackground: '#00889947',
      black: '#073642',
      red: '#96232e',
      green: '#384c00',
      yellow: '#704000',
      blue: '#004b60',
      magenta: '#843063',
      cyan: '#00565b',
      white: '#415058',
      brightBlack: '#3f4a42',
      brightRed: '#a1232c',
      brightGreen: '#455600',
      brightYellow: '#794700',
      brightBlue: '#145482',
      brightMagenta: '#8f305e',
      brightCyan: '#005b5e',
      brightWhite: '#485460'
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
