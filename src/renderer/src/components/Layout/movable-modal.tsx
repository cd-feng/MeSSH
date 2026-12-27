import { useLayoutEffect, useRef, type JSX, type ReactNode, type PointerEvent } from 'react'

/** 只移动弹窗内容，保留 AntD 遮罩、焦点管理及进出场动画。 */
function MovableSurface({ children }: { children: ReactNode }): JSX.Element {
  const surface = useRef<HTMLDivElement>(null)
  const offset = useRef({ x: 0, y: 0 })
  const pointer = useRef<{ id: number; x: number; y: number } | null>(null)

  function move(x: number, y: number): void {
    const el = surface.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const left = rect.left - offset.current.x
    const top = rect.top - offset.current.y
    const right = Math.max(0, window.innerWidth - rect.width)
    const bottom = Math.max(0, window.innerHeight - rect.height)
    const next = {
      x: Math.min(right, Math.max(0, left + x)) - left,
      y: Math.min(bottom, Math.max(0, top + y)) - top
    }
    el.style.translate = next.x + 'px ' + next.y + 'px'
    offset.current = next
  }

  useLayoutEffect(() => {
    const el = surface.current
    if (!el) return
    const fit = (): void => {
      if (el.getClientRects().length && (offset.current.x || offset.current.y))
        move(offset.current.x, offset.current.y)
    }
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    const relocate = (event: Event): void => {
      const { x, y } = (event as CustomEvent).detail ?? {}
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || pointer.current) return
      const rect = el.getBoundingClientRect()
      move(offset.current.x + x - rect.left, offset.current.y + y - rect.top)
      event.preventDefault()
    }
    el.addEventListener('messh-move-settings', relocate)
    window.addEventListener('resize', fit)
    return () => {
      observer.disconnect()
      el.removeEventListener('messh-move-settings', relocate)
      window.removeEventListener('resize', fit)
    }
  }, [])

  const start = (event: PointerEvent<HTMLDivElement>): void => {
    const target = event.target
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      !(target instanceof Element) ||
      !target.closest('.ant-modal-header,.ant-modal-confirm-title') ||
      target.closest('button,input,select,textarea,a')
    )
      return
    event.preventDefault()
    pointer.current = {
      id: event.pointerId,
      x: event.clientX - offset.current.x,
      y: event.clientY - offset.current.y
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  return (
    <div
      ref={surface}
      className="movable-modal"
      onPointerDown={start}
      onPointerMove={(event) => {
        const drag = pointer.current
        if (drag?.id === event.pointerId) move(event.clientX - drag.x, event.clientY - drag.y)
      }}
      onLostPointerCapture={() => {
        pointer.current = null
      }}
    >
      {children}
    </div>
  )
}

export function MovableModal(node: ReactNode): JSX.Element {
  return <MovableSurface>{node}</MovableSurface>
}
