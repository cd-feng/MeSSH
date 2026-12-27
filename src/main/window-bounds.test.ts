import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../shared/store'
import { centeredBounds, restoreMainBounds } from './window-bounds'

const primary = { x: 0, y: 0, width: 1920, height: 1040 }
const saved = {
  ...DEFAULT_SETTINGS,
  windowX: 117,
  windowY: 53,
  windowWidth: 970,
  windowHeight: 643
}
describe('多屏窗口位置与尺寸', () => {
  it('按上次保存的位置和尺寸打开，含坐标为零的情况', () => {
    expect(restoreMainBounds({ ...saved, windowX: 0 }, primary, () => primary)).toEqual({
      x: 0,
      y: 53,
      width: 970,
      height: 643
    })
  })
  it('首启或关闭记忆时按默认尺寸在主屏居中', () => {
    for (const settings of [null, { ...saved, rememberWindowSize: false }]) {
      expect(restoreMainBounds(settings, primary, () => primary)).toEqual({
        x: 360,
        y: 120,
        width: 1200,
        height: 800
      })
    }
  })
  it('保留副屏负坐标，在外接屏拔出后回到主屏', () => {
    const secondary = { x: -1600, y: -80, width: 1600, height: 940 }
    const moved = { ...saved, windowX: -1520 }
    expect(restoreMainBounds(moved, primary, () => secondary).x).toBe(-1520)
    expect(restoreMainBounds(moved, primary, () => primary)).toEqual({
      x: 475,
      y: 199,
      width: 970,
      height: 643
    })
  })
  it('分辨率变小时不能把窗口或标题栏留在工作区外', () => {
    const small = { x: 0, y: 30, width: 840, height: 560 }
    expect(restoreMainBounds(saved, small, () => small)).toEqual(small)
  })
  it('会话管理窗口以主窗口为中心，移动后重新打开时采用当前大小', () => {
    const owner = { x: 40, y: 60, width: 1200, height: 810 }
    expect(centeredBounds(owner, primary)).toEqual({ x: 280, y: 195, width: 720, height: 540 })
    expect(centeredBounds(owner, primary, { width: 920, height: 620 })).toEqual({
      x: 180,
      y: 155,
      width: 920,
      height: 620
    })
  })
})
