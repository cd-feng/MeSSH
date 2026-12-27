import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { THEME_CYCLE, THEME_LABELS, type ThemeMode } from '../stores/themeStore'
import { getTerminalTheme, THEME_PALETTES } from './theme-palettes'

/**
 * 主题配色的可访问性守门。
 *
 * 这里**直接解析 `theme.css`**（纯样式侧的唯一来源），而不是信任 TS 里的副本，
 * 因此任何把文字调暗、把底色调亮的改动都会被挡下来。
 */

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/theme.css'), 'utf8')

/** 解析一个 CSS 块里的 `--var: value;` 声明，兼容跨行值（如多行字体栈） */
function parseVariables(body: string): Record<string, string> {
  const variables: Record<string, string> = {}
  const lines = body.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const start = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]*)/i.exec(lines[i])
    if (!start) continue
    let value = start[2]
    while (!lines[i].includes(';') && i + 1 < lines.length) {
      i += 1
      value += ` ${lines[i].trim()}`
    }
    variables[start[1]] = value.replace(/;\s*$/, '').trim()
  }
  return variables
}

function readThemeVariables(mode: ThemeMode): Record<string, string> {
  const common = /\[data-theme\]\s*\{([\s\S]*?)\n\}/.exec(css)
  const block = new RegExp(`\\[data-theme='${mode}'\\]\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css)
  if (!common || !block) throw new Error(`theme.css 中找不到主题块: ${mode}`)
  return { ...parseVariables(common[1]), ...parseVariables(block[1]) }
}

const reducedTransparency = parseVariables(
  /:root\[data-reduced-transparency='true'\]\s*\{([^}]+)\}/.exec(css)?.[1] ?? ''
)

function toLinear(channel: number): number {
  const srgb = channel / 255
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
}

function parseHex(hex: string): [number, number, number] {
  const normalized = hex.trim().replace(/^#/, '')
  const full =
    normalized.length === 3
      ? normalized
          .split('')
          .map((char) => char + char)
          .join('')
      : normalized

  if (!/^[0-9a-f]{6}$/i.test(full)) throw new Error(`不是合法的十六进制颜色: ${hex}`)
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16)
  ]
}

/** Chromium 以 sRGB 通道叠色，合成完再转线性亮度。 */
function composite(tint: string, opacity: number, backdrop: string): string {
  const base = parseHex(backdrop)
  return `#${parseHex(tint)
    .map((value, i) => Math.round(value * opacity + base[i] * (1 - opacity)))
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('')}`
}

/** WCAG 相对亮度 */
function luminance(hex: string): number {
  const [r, g, b] = parseHex(hex)
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

function contrastRatio(foreground: string, background: string): number {
  const first = luminance(foreground)
  const second = luminance(background)
  const [lighter, darker] = first > second ? [first, second] : [second, first]
  return (lighter + 0.05) / (darker + 0.05)
}

function requireColor(value: string | undefined, label: string): string {
  if (!value) throw new Error(`缺少颜色定义: ${label}`)
  return value
}

describe.each(THEME_CYCLE)('主题 %s 的对比度', (mode) => {
  const variables = readThemeVariables(mode)
  const surface = requireColor(variables['--content-bg'], `${mode} --content-bg`)

  const token = (name: string): string =>
    requireColor(variables[name], `${mode} ${name}（theme.css）`)

  // 从实际的 color-mix 读取颜色与透明度，避免测试中再维护一套容易过期的数值。
  function glass(name: string, backdrop: string, reduced = false): string {
    const mix = token(name)
      .replace(/\s/g, '')
      .replace('var(--glass-density)', token('--glass-density'))
      .replace('var(--glass-canvas-density)', token('--glass-canvas-density'))
    const match =
      /^color-mix\(insrgb,var\((--[a-z-]+)\)var\(--glass-solid,(\d+)%\),transparent\)$/.exec(mix)
    if (!match) throw new Error(`无法解析材质: ${name} ${mix}`)
    const opacity = reduced ? parseFloat(reducedTransparency['--glass-solid']) : Number(match[2])
    return composite(token(match[1]), opacity / 100, backdrop)
  }

  function highlight(backdrop: string): string {
    const matches = token('--glass-highlight')
      .match(/[\d.]+/g)
      ?.map(Number)
    if (matches?.length !== 4) throw new Error(`无法解析高光: ${mode}`)
    const [r, g, b, percentage] = matches
    const rgb = [r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('')
    return composite(rgb, percentage / 100, backdrop)
  }

  it('正文文字达到 AAA（≥ 7:1）', () => {
    expect(contrastRatio(token('--text-primary'), surface)).toBeGreaterThanOrEqual(7)
  })

  it('次要文字达到 AA（≥ 4.5:1）', () => {
    expect(contrastRatio(token('--text-secondary'), surface)).toBeGreaterThanOrEqual(4.5)
  })

  it('正文与次要文字在各级面板上保持可读', () => {
    for (const name of ['--app-bg', '--sidebar-bg', '--tab-bar-bg', '--input-bg']) {
      expect(contrastRatio(token('--text-primary'), token(name)), name).toBeGreaterThanOrEqual(7)
      expect(contrastRatio(token('--text-secondary'), token(name)), name).toBeGreaterThanOrEqual(
        4.5
      )
    }
  })

  it('强调色与三个语义状态色达到 AA（≥ 4.5:1）', () => {
    for (const name of [
      '--accent-color',
      '--accent-color-strong',
      '--success-color',
      '--danger-color',
      '--warning-color'
    ]) {
      expect(contrastRatio(token(name), surface), name).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('终端前景色在终端背景上达到 AAA（≥ 7:1）', () => {
    const { foreground, background } = THEME_PALETTES[mode].xterm

    expect(
      contrastRatio(
        requireColor(foreground, `${mode} xterm.foreground`),
        requireColor(background, `${mode} xterm.background`)
      )
    ).toBeGreaterThanOrEqual(7)
  })

  it('AntD token 的文字与主色对比度达标', () => {
    const { colorText, colorTextSecondary, colorPrimary, colorBgContainer } =
      THEME_PALETTES[mode].antd

    expect(contrastRatio(colorText, colorBgContainer)).toBeGreaterThanOrEqual(7)
    expect(contrastRatio(colorTextSecondary, colorBgContainer)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(colorPrimary, colorBgContainer)).toBeGreaterThanOrEqual(4.5)
  })

  it('AntD 强调按钮文字与 CSS 保持一致且对比度达标', () => {
    const { colorPrimary, primaryColor } = THEME_PALETTES[mode].antd
    expect(primaryColor).toBe(token('--text-on-accent'))
    expect(contrastRatio(primaryColor, colorPrimary)).toBeGreaterThanOrEqual(4.5)
  })

  it('AntD 状态色与 CSS 保持一致且在控件背景上达到 AA', () => {
    const { antd } = THEME_PALETTES[mode]
    for (const [name, cssName] of [
      ['colorSuccess', '--success-color'],
      ['colorError', '--danger-color'],
      ['colorWarning', '--warning-color']
    ] as const) {
      expect(antd[name]).toBe(token(cssName))
      expect(contrastRatio(antd[name], antd.colorBgContainer), name).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('终端、预览使用的实色与 CSS、AntD 保持同步', () => {
    const { xterm, antd, label } = THEME_PALETTES[mode]
    expect(xterm.background).toBe(surface)
    expect(xterm.foreground).toBe(token('--text-primary'))
    expect(xterm.cursor).toBe(token('--accent-color'))
    expect(xterm.cursorAccent).toBe(surface)
    expect(antd.colorPrimary).toBe(token('--accent-color'))
    expect(antd.colorBgContainer).toBe(token('--input-bg'))
    expect(antd.colorBgLayout).toBe(token('--app-bg'))
    expect(antd.colorBorder).toBe(token('--border-color'))
    expect(antd.colorText).toBe(token('--text-primary'))
    expect(antd.colorTextSecondary).toBe(token('--text-secondary'))
    expect(label).toBe(THEME_LABELS[mode])
  })

  it('xterm 仅让默认背景完全透明，保留反色 RGB 和稳定的主题引用', () => {
    const theme = getTerminalTheme(mode)
    expect(getTerminalTheme(mode)).toBe(theme)
    expect(theme).toEqual({ ...THEME_PALETTES[mode].xterm, background: `${surface}00` })
  })

  it('底图变化能透过终端，减少透明度时恢复实色并关闭滤镜', () => {
    const black = parseHex(glass('--glass-bed', '#000'))
    const white = parseHex(glass('--glass-bed', '#fff'))
    expect(white.every((component, i) => component - black[i] >= 56)).toBe(true)
    expect(token('--glass-scene')).toContain('radial-gradient')
    expect(glass('--glass-bed', '#000', true)).toBe(surface)
    expect(glass('--glass-bed', '#fff', true)).toBe(surface)
    expect(reducedTransparency['--glass-effects']).toBe('none')
  })

  // 逐通道线性叠色时纯黑、纯白包围任意底图像素的亮度范围，包括高频图案的两个极值。
  it.each(['#000000', '#ffffff'])('叠在 %s 上的文字、光标和控件达标', (backdrop) => {
    const bed = glass('--glass-bed', backdrop)
    const header = glass('--glass-header', bed)
    const sidebar = glass('--glass-sidebar', bed)
    const tabs = glass('--glass-tabs', bed)
    const status = glass('--glass-status', bed)
    const popup = glass('--glass-popup', backdrop)
    const surfaces = {
      bed,
      header,
      sidebar,
      tabs,
      status,
      popup,
      homeCard: highlight(glass('--glass-card', glass('--glass-canvas', backdrop))),
      titlebar: highlight(bed),
      toolbar: highlight(glass('--glass-control', highlight(bed))),
      headerHighlight: highlight(header),
      popupHighlight: highlight(popup),
      headerControl: highlight(glass('--glass-control', highlight(header))),
      settingsControl: highlight(glass('--glass-control', highlight(popup))),
      activeTab: highlight(glass('--glass-control', tabs)),
      statusChip: glass('--glass-control', status)
    }
    for (const [panel, bg] of Object.entries(surfaces)) {
      expect(contrastRatio(token('--text-primary'), bg), panel).toBeGreaterThanOrEqual(7)
      for (const name of [
        '--text-secondary',
        '--accent-color',
        '--accent-color-strong',
        '--success-color',
        '--danger-color',
        '--warning-color'
      ]) {
        expect(contrastRatio(token(name), bg), `${panel}: ${name} on ${bg}`).toBeGreaterThanOrEqual(
          4.5
        )
      }
    }
    const theme = getTerminalTheme(mode)
    expect(contrastRatio(requireColor(theme.foreground, 'foreground'), bed)).toBeGreaterThanOrEqual(
      7
    )
    expect(contrastRatio(requireColor(theme.cursor, 'cursor'), bed)).toBeGreaterThanOrEqual(4.5)
    for (const name of [
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'brightBlack'
    ] as const) {
      expect(contrastRatio(requireColor(theme[name], name), bed), name).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('选区按 xterm 的实色基准合成后，默认字与反色光标仍清晰', () => {
    const theme = getTerminalTheme(mode)
    const selection = requireColor(theme.selectionBackground, 'selectionBackground')
    expect(selection).toMatch(/^#[a-f\d]{8}$/i)
    const selected = composite(
      selection.slice(0, 7),
      parseInt(selection.slice(7), 16) / 255,
      surface
    )
    expect(
      contrastRatio(requireColor(theme.foreground, 'foreground'), selected)
    ).toBeGreaterThanOrEqual(4.5)
    expect(
      contrastRatio(
        requireColor(theme.cursorAccent, 'cursorAccent'),
        requireColor(theme.cursor, 'cursor')
      )
    ).toBeGreaterThanOrEqual(4.5)
  })

  it('终端提供完整的 16 色 ANSI、光标和选区色', () => {
    const { xterm } = THEME_PALETTES[mode]
    for (const name of [
      'black',
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'white',
      'brightBlack',
      'brightRed',
      'brightGreen',
      'brightYellow',
      'brightBlue',
      'brightMagenta',
      'brightCyan',
      'brightWhite',
      'cursor',
      'cursorAccent'
    ] as const) {
      expect(parseHex(requireColor(xterm[name], `${mode} xterm.${name}`))).toHaveLength(3)
    }
    expect(xterm.selectionBackground).toBeTruthy()
    expect(
      contrastRatio(requireColor(xterm.cursor, `${mode} xterm.cursor`), surface)
    ).toBeGreaterThanOrEqual(4.5)
  })

  it('深色主题的活动标签与面板明度逐级抬升', () => {
    if (THEME_PALETTES[mode].antd.algorithm !== 'dark') return
    const names = ['--app-bg', '--tab-bar-bg', '--content-bg', '--sidebar-bg', '--input-bg']
    for (let index = 1; index < names.length; index += 1) {
      expect(luminance(token(names[index])), names[index]).toBeGreaterThan(
        luminance(token(names[index - 1]))
      )
    }
  })

  it('品牌渐变和主机密钥变更确认按钮的文字达到 AA（≥ 4.5:1）', () => {
    // 渐变两端分别是 --accent-color 与 --accent-color-2，文字色必须同时压得住两端
    for (const name of ['--accent-color', '--accent-color-2', '--danger-color']) {
      expect(
        contrastRatio(token('--text-on-accent'), token(name)),
        `--text-on-accent on ${name}`
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('主题块定义了新旧全部必需变量', () => {
    for (const name of [
      '--glass-density',
      '--glass-sky',
      '--glass-light',
      '--glass-flare',
      '--glass-reflection',
      '--glass-highlight',
      '--glass-scene',
      '--glass-bed',
      '--glass-sheen',
      '--glass-polish',
      '--app-bg',
      '--header-bg',
      '--sidebar-bg',
      '--content-bg',
      '--tab-bar-bg',
      '--statusbar-bg',
      '--input-bg',
      '--kbd-bg',
      '--text-primary',
      '--text-secondary',
      '--text-tertiary',
      '--accent-color',
      '--accent-color-strong',
      '--accent-color-dim',
      '--accent-color-2',
      '--brand-gradient',
      '--text-on-accent',
      '--hover-bg',
      '--active-bg',
      '--border-color',
      '--border-color-strong',
      '--scrollbar-thumb',
      '--scrollbar-thumb-hover',
      '--shadow-sm',
      '--shadow-md',
      '--shadow-lg',
      '--success-color',
      '--danger-color',
      '--warning-color'
    ]) {
      expect(token(name), name).toBeTruthy()
    }
  })
})

describe('结构性字体令牌', () => {
  function readRootVariables(): Record<string, string> {
    const block = /:root\s*\{([\s\S]*?)\n\}/.exec(css)
    if (!block) throw new Error('theme.css 中找不到 :root 结构性令牌块')
    return parseVariables(block[1])
  }

  it(':root 提供展示型文字的默认令牌（浅色/深色沿用 UI 字体）', () => {
    const root = readRootVariables()
    expect(root['--font-display']).toBeTruthy()
    expect(root['--tracking-display']).toBeTruthy()
  })

  it('赛博朋克把 --font-display 覆盖为等宽字体（科技感标题）', () => {
    const cyber = readThemeVariables('cyberpunk')
    expect(cyber['--font-display']).toMatch(/Mono|Menlo|Monaco|Fira|JetBrains|monospace/)
  })

  it('赛博朋克以外的主题沿用默认展示字体与字距', () => {
    for (const mode of THEME_CYCLE.filter((item) => item !== 'cyberpunk')) {
      expect(readThemeVariables(mode)['--font-display']).toBeUndefined()
      expect(readThemeVariables(mode)['--tracking-display']).toBeUndefined()
    }
  })
})

describe.each(['light', 'dark'] as const)('标准主题 %s', (mode) => {
  it('灰阶背景、框线和文字均无偏色，终端与界面一致', () => {
    const variables = readThemeVariables(mode)
    for (const name of [
      '--glass-sky',
      '--header-bg',
      '--app-bg',
      '--sidebar-bg',
      '--content-bg',
      '--tab-bar-bg',
      '--statusbar-bg',
      '--input-bg',
      '--border-color',
      '--text-primary',
      '--text-secondary'
    ]) {
      expect(new Set(parseHex(variables[name])).size, name).toBe(1)
    }
  })
})
