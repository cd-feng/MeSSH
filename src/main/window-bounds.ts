import type { Rectangle } from 'electron'
import type { AppSettings } from '../shared/store'

export const mainMinimum = { width: 900, height: 600 }
export const managerMinimum = { width: 560, height: 420 }

function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value))
}

function fit(rect: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(rect.width, area.width)
  const height = Math.min(rect.height, area.height)
  return {
    x: clamp(rect.x, area.x, area.x + area.width - width),
    y: clamp(rect.y, area.y, area.y + area.height - height),
    width,
    height
  }
}

/** 坐标均为 Electron 的逻辑像素。先相对调用窗口居中，必要时再收进屏幕工作区。 */
export function centeredBounds(
  owner: Rectangle,
  area: Rectangle,
  size = { width: 720, height: 540 }
): Rectangle {
  return fit(
    {
      x: owner.x + Math.round((owner.width - size.width) / 2),
      y: owner.y + Math.round((owner.height - size.height) / 2),
      width: size.width,
      height: size.height
    },
    area
  )
}

export function restoreMainBounds(
  settings: AppSettings | null,
  primary: Rectangle,
  matchingWorkArea: (bounds: Rectangle) => Rectangle
): Rectangle {
  const saved = settings?.rememberWindowSize ? settings : null
  const width = Math.max(mainMinimum.width, saved?.windowWidth || 1200)
  const height = Math.max(mainMinimum.height, saved?.windowHeight || 800)
  if (saved?.windowX !== undefined && saved.windowY !== undefined) {
    const rect = { x: saved.windowX, y: saved.windowY, width, height }
    const area = matchingWorkArea(rect)
    // 外接屏被移除时，回到主屏中央。副屏坐标可能为负数。
    if (
      rect.x < area.x + area.width &&
      rect.x + width > area.x &&
      rect.y < area.y + area.height &&
      rect.y + height > area.y
    ) {
      return fit(rect, area)
    }
  }
  return centeredBounds(primary, primary, { width, height })
}
