import React from 'react'
import { MONO } from '../theme'

// Shared dialog and panel controls.

export const overlayStyle: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  background: 'var(--overlay)',
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'center',
  paddingTop: 64,
  zIndex: 40,
  animation: 'vover .12s ease'
}

export function Overlay({
  onClose,
  children,
  center
}: {
  onClose: () => void
  children: React.ReactNode
  center?: boolean
}): React.ReactElement {
  const root = React.useRef<HTMLDivElement>(null)
  const [previous] = React.useState(() => document.activeElement)
  React.useLayoutEffect(() => {
    const el = root.current!
    // Keep an explicit autoFocus. Otherwise focus the surface itself: pressing
    // Enter after opening a confirmation must never default to Delete or Quit.
    if (!el.contains(document.activeElement)) el.focus({ preventScroll: true })
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [previous])

  return (
    <div
      ref={root}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          // Otherwise this reaches ChatView after the dialog is already gone.
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
        if (e.key !== 'Tab') return
        const fields = Array.from(
          e.currentTarget.querySelectorAll<HTMLElement>('button,input,textarea,select,a[href],[tabindex]')
        ).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length)
        const next = e.shiftKey ? fields.at(-1) : fields[0]
        if (!next || e.target === e.currentTarget || e.target === (e.shiftKey ? fields[0] : fields.at(-1))) {
          e.preventDefault()
          next?.focus()
        }
      }}
      onClick={onClose}
      style={{
        ...overlayStyle,
        alignItems: center ? 'center' : 'flex-start',
        paddingTop: center ? 0 : 64
      }}
    >
      {children}
    </div>
  )
}

export function Panel({
  width = 560,
  children,
  inset = 48
}: {
  width?: number
  inset?: number
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div
      onClick={(e) => e.stopPropagation()}
      style={{
        width,
        maxWidth: 'calc(100vw - 40px)',
        background: 'var(--panel)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius-panel)',
        overflow: 'auto',
        boxShadow: '0 24px 60px -20px var(--shadow)',
        animation: 'vdlg .16s ease',
        display: 'flex',
        flexDirection: 'column',
        maxHeight: `calc(100vh - ${inset}px)`
      }}
    >
      {children}
    </div>
  )
}

export const labelStyle: React.CSSProperties = { fontSize: 11.5, color: 'var(--muted)' }

// Paths use the terminal face. Other inputs follow the chosen density.
export function fieldStyle(mono?: boolean): React.CSSProperties {
  return {
    height: 38,
    background: 'var(--input)',
    border: '1px solid var(--border-strong)',
    borderRadius: 'var(--radius-sm)',
    color: 'var(--fg)',
    fontFamily: mono ? MONO : 'var(--ui)',
    fontSize: mono ? 11.5 : 13,
    padding: '0 10px',
    outline: 'none'
  }
}

/** Why a form cannot be sent, beside the field or the button it is about. */
export function FieldError({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div
      role="alert"
      style={{ flex: 1, minWidth: 0, fontSize: 11.5, lineHeight: 1.5, color: 'var(--danger)', overflowWrap: 'anywhere' }}
    >
      {children}
    </div>
  )
}

export function FooterButton({
  primary,
  danger,
  disabled,
  onClick,
  children,
  height
}: {
  primary?: boolean
  danger?: boolean
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
  height?: number
}): React.ReactElement {
  return (
    <button
      className="control-button"
      data-tone={danger ? 'danger' : primary ? 'primary' : undefined}
      onClick={onClick}
      disabled={disabled}
      style={{ minHeight: height }}
    >
      {children}
    </button>
  )
}

export function ImageToggle({
  value,
  onChange
}: {
  value: 'slim' | 'full'
  onChange: (v: 'slim' | 'full') => void
}): React.ReactElement {
  return (
    <div role="group" aria-label="Image variant" className="image-toggle">
      <button aria-pressed={value === 'slim'} onClick={() => onChange('slim')}>
        Slim
      </button>
      <button aria-pressed={value === 'full'} onClick={() => onChange('full')}>
        Full
      </button>
    </div>
  )
}

/** The small icon button on the Output panel's headers. */
export function PanelBtn({
  title,
  onClick,
  children
}: {
  title: string
  onClick: (e: React.MouseEvent) => void
  children: React.ReactNode
}): React.ReactElement {
  return (
    <button title={title} aria-label={title} onClick={onClick} className="panel-icon">
      {children}
    </button>
  )
}
