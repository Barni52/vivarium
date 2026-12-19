import React from 'react'
import { createPortal } from 'react-dom'

// Portal out of the zoomed chat column. Native modal focus keeps keystrokes
// away from the underlying terminal and restores focus on dismissal.
export function Flyout({
  anchor,
  label,
  close,
  children
}: {
  anchor: HTMLElement
  label: string
  close: () => void
  children: React.ReactNode
}): React.ReactElement {
  const ref = React.useRef<HTMLDialogElement>(null)
  React.useLayoutEffect(() => {
    const el = ref.current!
    const place = (): void => {
      const r = anchor.getBoundingClientRect()
      const above = r.top > window.innerHeight - r.bottom
      const space = above ? r.top : window.innerHeight - r.bottom
      el.style.maxHeight = Math.max(100, space - 20) + 'px'
      el.style.left = Math.max(10, Math.min(r.left, window.innerWidth - el.offsetWidth - 10)) + 'px'
      el.style.top = above ? 'auto' : r.bottom + 8 + 'px'
      el.style.bottom = above ? window.innerHeight - r.top + 8 + 'px' : 'auto'
    }
    el.showModal()
    place()
    window.addEventListener('resize', place)
    const observer = new ResizeObserver(place)
    observer.observe(anchor)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      el.close()
    }
  }, [anchor])
  return createPortal(
    <dialog
      className="flyout"
      aria-label={label}
      ref={ref}
      onCancel={close}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        }
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div>{children}</div>
    </dialog>,
    document.body
  )
}
