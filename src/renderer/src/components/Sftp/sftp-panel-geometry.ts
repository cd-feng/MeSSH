/**
 * SFTP 文件面板的宽度几何（终端右侧的停靠分栏）。
 *
 * 面板是终端视图的**同级分栏**：展开时终端让出宽度并重新 fit，收起时恢复，
 * 因此宽度必须守住两条不变量：
 * 1. **不溢出容器**——窗口变窄或侧栏展开时右侧不能被裁掉；
 * 2. **给终端留下可用宽度**——终端是主工作区，不能被文件面板挤到几乎不可用。
 *
 * 这两条在拖拽调宽、窗口缩放、侧栏折叠时都要成立，因此抽成纯函数以便回归。
 */

/**
 * 面板可用最小宽度。
 * 依据：三列固定宽度（大小 72 + 时间 96 + 操作 62 = 230）加上左右内边距 28，
 * 再给"名称"列留出至少 140px，否则文件名会全被省略号吃掉。
 */
export const SFTP_PANEL_MIN_WIDTH = 400
/** 默认宽度：名称列能舒服显示常见文件名，同时终端仍保有充足宽度 */
export const SFTP_PANEL_DEFAULT_WIDTH = 520
/** 面板最多占容器宽度的比例（停靠分栏比浮层保守，终端是主工作区） */
export const SFTP_PANEL_MAX_RATIO = 0.6
/** 面板之外至少要留给终端的宽度 */
export const SFTP_PANEL_MIN_TERMINAL_WIDTH = 280

/**
 * 把期望宽度收敛到合法区间。
 *
 * 区间本身也依赖容器宽度，且必须保证 `lower <= upper`：
 * 容器极窄时（例如 < 400px）允许面板铺满容器——此时"给终端留白"已无法满足，
 * 优先保证面板自身可用且不溢出（用户可随时收起面板）。
 */
export function clampSftpPanelWidth(desired: number, containerWidth: number): number {
  if (!Number.isFinite(desired)) return SFTP_PANEL_DEFAULT_WIDTH
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return SFTP_PANEL_MIN_WIDTH

  const lower = Math.min(SFTP_PANEL_MIN_WIDTH, containerWidth)
  const upper = Math.max(
    lower,
    Math.min(containerWidth * SFTP_PANEL_MAX_RATIO, containerWidth - SFTP_PANEL_MIN_TERMINAL_WIDTH)
  )

  return Math.round(Math.min(Math.max(desired, lower), upper))
}
