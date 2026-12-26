import { describe, expect, it } from 'vitest'
import {
  SFTP_PANEL_DEFAULT_WIDTH,
  SFTP_PANEL_MAX_RATIO,
  SFTP_PANEL_MIN_TERMINAL_WIDTH,
  SFTP_PANEL_MIN_WIDTH,
  clampSftpPanelWidth
} from './sftp-panel-geometry'

describe('SFTP 面板宽度几何（终端右侧停靠分栏）', () => {
  it('容器足够宽时保留期望宽度', () => {
    expect(clampSftpPanelWidth(SFTP_PANEL_DEFAULT_WIDTH, 1400)).toBe(SFTP_PANEL_DEFAULT_WIDTH)
    expect(clampSftpPanelWidth(600, 1600)).toBe(600)
  })

  it('展开后终端仍保有可用宽度', () => {
    const container = 1400
    const width = clampSftpPanelWidth(SFTP_PANEL_DEFAULT_WIDTH, container)

    expect(container - width).toBeGreaterThanOrEqual(SFTP_PANEL_MIN_TERMINAL_WIDTH)
  })

  it('低于最小宽度时抬到下限', () => {
    expect(clampSftpPanelWidth(120, 1400)).toBe(SFTP_PANEL_MIN_WIDTH)
    expect(clampSftpPanelWidth(-50, 1400)).toBe(SFTP_PANEL_MIN_WIDTH)
  })

  it('过宽时收敛到"比例上限"与"终端留白"中更严的那个', () => {
    const container = 1400
    const width = clampSftpPanelWidth(5000, container)

    expect(width).toBe(
      Math.min(container * SFTP_PANEL_MAX_RATIO, container - SFTP_PANEL_MIN_TERMINAL_WIDTH)
    )
    expect(width).toBeGreaterThanOrEqual(SFTP_PANEL_MIN_WIDTH)
  })

  it('任何输入都不溢出容器', () => {
    for (const container of [320, 480, 760, 1024, 1920, 2560]) {
      for (const desired of [0, 200, 520, 900, 4000]) {
        expect(
          clampSftpPanelWidth(desired, container),
          `container=${container}`
        ).toBeLessThanOrEqual(container)
      }
    }
  })

  it('返回整数宽度（避免亚像素导致的 1px 抖动）', () => {
    const width = clampSftpPanelWidth(501.7, 1400)

    expect(Number.isInteger(width)).toBe(true)
  })

  it('非法输入回退到安全默认值', () => {
    expect(clampSftpPanelWidth(Number.NaN, 1400)).toBe(SFTP_PANEL_DEFAULT_WIDTH)
    expect(clampSftpPanelWidth(500, 0)).toBe(SFTP_PANEL_MIN_WIDTH)
    expect(clampSftpPanelWidth(500, Number.NaN)).toBe(SFTP_PANEL_MIN_WIDTH)
  })
})
