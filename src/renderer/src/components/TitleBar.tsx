import React from 'react'
import type { UsageLimit } from '@shared/types'
import { PanelToggle, Search } from './Icons'
import { Flyout } from './Flyout'
import { Logo } from './Logo'
import { useStore } from '../state/store'
import { chipSummary } from '../claude'
import { MONO } from '../theme'
import { ArrowUUpLeft } from '@phosphor-icons/react/dist/csr/ArrowUUpLeft'
import { SquaresFour } from '@phosphor-icons/react/dist/csr/SquaresFour'

// Frameless custom title bar (mockup lines 308-322). The bar is draggable via
// -webkit-app-region; buttons opt out so they stay clickable.
const drag: React.CSSProperties = { WebkitAppRegion: 'drag' } as React.CSSProperties
const noDrag: React.CSSProperties = { WebkitAppRegion: 'no-drag' } as React.CSSProperties

function WinButton({
  onClick,
  label,
  hoverBg,
  hoverColor,
  children
}: {
  onClick: () => void
  label: string
  hoverBg: string
  hoverColor?: string
  children: React.ReactNode
}): React.ReactElement {
  const [hover, setHover] = React.useState(false)
  return (
    <button
      aria-label={label}
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        // 42 wide and full-height: the whole strip is the hit area, so the
        // three of them tile the corner with no dead pixel between them.
        width: 42,
        height: '100%',
        border: 0,
        borderRadius: 0,
        background: hover ? hoverBg : 'transparent',
        color: hover && hoverColor ? hoverColor : 'var(--muted)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: 'default',
        ...noDrag
      }}
    >
      {children}
    </button>
  )
}

function limitTitle(l: UsageLimit): string {
  const what = l.kind === 'session' ? 'Session (5h) limit' : 'Weekly (7d) limit, all models'
  const reset = l.resetsAt
    ? ` — resets ${new Date(l.resetsAt).toLocaleString(undefined, {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      })}`
    : ''
  const sev = l.severity !== 'normal' ? ` (${l.severity})` : ''
  return `${what}: ${Math.round(l.percent)}% used${sev}${reset}`
}

// Time until reset. Derived from the last API response's resets_at against the
// local clock, so it ticks between polls and re-syncs whenever a fresh snapshot
// lands. Clamped at zero — the next poll brings the new window. The session (5h)
// window reads "XXh XXm"; the weekly window can be days out, so `days` switches
// it to "XXd XXh".
function countdown(resetsAt: string | null, now: number, days = false): string | null {
  if (!resetsAt) return null
  const ms = Date.parse(resetsAt) - now
  if (!Number.isFinite(ms)) return null
  const mins = Math.max(0, Math.floor(ms / 60_000))
  if (days) {
    const hrs = Math.floor(mins / 60)
    return `${Math.floor(hrs / 24)}d ${String(hrs % 24).padStart(2, '0')}h`
  }
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`
}

function quotaColor(pct: number, session: boolean): string {
  if (pct >= 90) return 'var(--danger)'
  if (pct >= 70) return 'var(--warn)'
  return session ? 'var(--ok)' : 'var(--role-you)'
}

function QuotaRing({ limit }: { limit: UsageLimit }): React.ReactElement {
  const pct = Math.max(0, Math.min(100, limit.percent))
  return (
    <svg viewBox="0 0 32 32" width="23" height="23" fill="none" aria-hidden="true">
      <circle cx="16" cy="16" r="13" stroke="var(--track)" strokeWidth="4" />
      <circle
        cx="16"
        cy="16"
        r="13"
        stroke={quotaColor(pct, limit.kind === 'session')}
        strokeWidth="4"
        transform="rotate(-90 16 16)"
        strokeLinecap={pct ? 'round' : 'butt'}
        pathLength="100"
        strokeDasharray={pct + ' 100'}
      />
    </svg>
  )
}

export function UsageChips(): React.ReactElement | null {
  const usage = useStore((s) => s.usage)
  const [anchor, setAnchor] = React.useState<HTMLButtonElement | null>(null)
  // Local 30s tick: between polls the countdown interpolates off the app
  // clock; the values re-sync whenever refreshUsage lands a fresh snapshot.
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  if (!usage) return null // first poll not landed yet
  const shown = usage.limits.filter((l) => l.kind === 'session' || l.kind === 'weekly_all')
  if (!usage.ok || shown.length === 0) {
    const title =
      usage.error === 'no-credentials'
        ? 'No Claude credentials found (host ~/.claude or the claude-box-creds volume)'
        : usage.error === 'auth-expired'
          ? 'Claude sign-in expired — run any agent so claude refreshes the token'
          : usage.error === 'rate-limited'
            ? 'Usage endpoint rate-limited — backing off, retrying automatically'
            : `Could not fetch Claude usage (${usage.error ?? 'empty response'})`
    return (
      <span style={{ fontSize: 11.5, color: 'var(--dim)' }} title={title}>
        usage n/a
      </span>
    )
  }
  // The store keeps the last good snapshot through failed polls — flag it once
  // it's older than 1.5 poll intervals (a sync was missed), with the chips
  // dimmed and the age in the tooltip. The countdown stays live regardless.
  const ageMin = Math.round((now - usage.fetchedAt) / 60_000)
  const staleNote = now - usage.fetchedAt > 270_000 ? ` — last synced ${ageMin}m ago` : ''
  return (
    <>
      <button
        className="quota"
        onClick={(e) => setAnchor(e.currentTarget)}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        title={shown.map(limitTitle).join('\n') + staleNote}
        style={{ opacity: staleNote ? 0.65 : 1 }}
      >
        {shown.map((l) => (
          <span className="quota-item" key={l.kind}>
            <QuotaRing limit={l} />
            <span>{l.kind === 'session' ? '5h' : '7d'}</span>
            <b>{Math.round(l.percent)}%</b>
          </span>
        ))}
      </button>
      {anchor && (
        <Flyout label="Plan usage" anchor={anchor} close={() => setAnchor(null)}>
          <h3>Plan usage</h3>
          {usage.limits.map((l, i) => {
            const session = l.kind === 'session'
            const reset = countdown(
              l.resetsAt,
              now,
              !session && !!l.resetsAt && Date.parse(l.resetsAt) - now >= 86400000
            )
            return (
              <div className="limit-row" key={i}>
                <div>
                  <strong>
                    {session
                      ? 'Session · 5 hours'
                      : l.kind === 'weekly_all'
                        ? 'All models · 7 days'
                        : l.modelName || l.kind.replaceAll('_', ' ')}
                  </strong>
                  <b>{Math.round(l.percent)}% used</b>
                </div>
                <div className="limit-track">
                  <i
                    style={{
                      width: Math.min(100, Math.max(0, l.percent)) + '%',
                      background: quotaColor(l.percent, session)
                    }}
                  />
                </div>
                <small title={l.resetsAt ? new Date(l.resetsAt).toLocaleString() : undefined}>
                  {reset ? 'Resets in ' + reset : 'Reset time unavailable'}{' '}
                  {l.severity !== 'normal' ? ' · ' + l.severity : ''}
                </small>
              </div>
            )
          })}
          <p>
            {staleNote
              ? 'Last synced ' + ageMin + ' minutes ago · waiting for update'
              : 'Updated ' + new Date(usage.fetchedAt).toLocaleTimeString()}
          </p>
        </Flyout>
      )}
    </>
  )
}

// Which build this is. The app ships as an installer and updates by reinstalling,
// so there was previously no way to tell one build from another — including in a
// bug report. The runtime versions ride along in the tooltip for the same reason.
function AppVersion(): React.ReactElement | null {
  const info = useStore((s) => s.appInfo)
  if (!info) return null
  return (
    <span
      className={info.instance > 0 ? undefined : 'version'}
      title={`Vivarium ${info.version}\nElectron ${info.electron} · Chromium ${info.chrome} · Node ${info.node}`}
      style={{
        fontSize: 11.5,
        color: 'var(--muted)',
        fontFamily: MONO
      }}
    >
      <span className="version">v{info.version}</span>
      {/* Which window this is, when there is more than one to mix up: the same
          app beside the same app, down to the theme. Silent on the first. */}
      {info.instance > 0 && <span aria-label={`Window ${info.instance + 1}`}> #{info.instance + 1}</span>}
    </span>
  )
}

// Claude Code version chip and shortcut to the manual-update dialog.
// Updates are rare (months apart), so this stays deliberately quiet: muted grey
// text while every container is current, and it only earns colour + a dot when
// something is actually behind npm's latest. No badge, no toast, no nagging —
// glance at it or don't.
function ClaudeChip(): React.ReactElement | null {
  const status = useStore((s) => s.claude)
  const checking = useStore((s) => s.claudeChecking)
  const openClaudeUpdate = useStore((s) => s.openClaudeUpdate)
  // The list itself, and the names built from it here: a selector building the
  // map would return a new object on every store change and re-render the chip
  // for each streamed frame of any chat.
  const projects = useStore((s) => s.config.projects)
  const names: Record<string, string> = {}
  for (const p of projects) names[p.id] = p.name
  const [hover, setHover] = React.useState(false)

  const chip = chipSummary(status, names)
  if (!chip) return null // first check hasn't landed / nothing to say
  const behind = chip.behind > 0

  return (
    <>
      {/* same thin rule the usage windows use, so the two groups read apart */}
      <span style={{ width: 1, height: 14, background: 'var(--border)', flex: 'none' }} />
      <button
        title={chip.tooltip}
        onClick={openClaudeUpdate}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          height: 24,
          padding: '0 8px',
          border: 0,
          borderRadius: 'var(--radius-sm)',
          background: hover ? 'var(--sel)' : 'transparent',
          color: behind ? 'var(--fg)' : 'var(--dim)',
          fontSize: 11.5,
          cursor: 'pointer',
          flex: 'none',
          opacity: checking ? 0.6 : 1,
          ...noDrag
        }}
      >
        {behind && (
          <span
            style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--warn)', flex: 'none' }}
          />
        )}
        {/* The product's own name for itself, in the warm accent — the one word
            in this bar that is a brand rather than a reading. */}
        <span className="title-extra" style={{ color: 'var(--accent2)' }}>
          claude
        </span>
        <span style={{ fontFamily: MONO, fontSize: 11.5 }}>
          {chip.label}
          {/* mixed versions across containers: the chip shows the oldest, the
              tooltip lists them all — the marker stops it reading as the truth */}
          {chip.mixed && '+'}
        </span>
        {behind && status?.latest && (
          <span
            className="title-upgrade"
            style={{
              color: 'var(--str)',
              fontFamily: MONO,
              fontSize: 11.5
            }}
          >
            → {status.latest}
          </span>
        )}
      </button>
    </>
  )
}

export function TitleBar({ autoHide }: { autoHide: boolean }): React.ReactElement {
  const v = window.vivarium
  const collapsed = useStore((s) => s.sidebarCollapsed)
  const toggleSidebar = useStore((s) => s.toggleSidebar)
  const closeOutput = useStore((s) => s.closeOutputPanel)
  const sidebarTitle = autoHide
    ? 'Close Output and show sidebar'
    : collapsed
      ? 'Show sidebar'
      : 'Hide sidebar'
  const openLauncher = useStore((s) => s.openLauncher)
  const home = useStore((s) => s.showOverview)
  const previous = useStore((s) => s.previousSession)
  const canGoBack = useStore((s) =>
    s.recentSessions.some(
      (id) => id !== s.selectedSessionId && s.config.projects.some((p) => p.sessions.some((x) => x.id === id))
    )
  )
  return (
    <div
      style={{
        height: 'var(--section)',
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        background: 'var(--panel)',
        borderBottom: '1px solid var(--border)',
        userSelect: 'none',
        paddingLeft: 10,
        ...drag
      }}
    >
      <div className="identity">
        <button
          className="title-icon"
          title={sidebarTitle}
          onClick={() => {
            if (autoHide) closeOutput()
            if (!autoHide || collapsed) toggleSidebar()
          }}
        >
          <PanelToggle size={18} />
        </button>
        <button className="wordmark" onClick={home} title="Workspace overview (Ctrl+Shift+H)">
          <Logo size={23} />
          <strong>Vivarium</strong>
        </button>
        <AppVersion />
      </div>
      <div className="title-tools">
        {(collapsed || autoHide) && (
          <button className="title-icon" title="Overview" onClick={home}>
            <SquaresFour size={16} />
          </button>
        )}
        <button
          className="title-icon"
          title="Previous session (Ctrl+Tab)"
          disabled={!canGoBack}
          onClick={previous}
        >
          <ArrowUUpLeft size={16} />
        </button>
        <button
          className="quick-open"
          title="Jump to a session, output file or action (Ctrl+Shift+P)"
          aria-label="Quick open"
          aria-keyshortcuts="Control+Shift+P"
          onMouseDown={(e) => e.preventDefault()}
          onClick={openLauncher}
        >
          <Search size={13} />
          <span>Quick open</span>
          <kbd>Ctrl Shift P</kbd>
        </button>
      </div>
      <div style={{ display: 'flex', alignItems: 'stretch', alignSelf: 'stretch', whiteSpace: 'nowrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginRight: 12 }}>
          {/* usage chips first so their position doesn't shift when the version
              chip appears or disappears — they're the ones read at a glance */}
          <UsageChips />
          <ClaudeChip />
        </div>
        <div style={{ display: 'flex', alignItems: 'stretch' }}>
          <WinButton label="Minimize" onClick={() => v.windowMinimize()} hoverBg="var(--sel)">
            <svg width="10" height="10" viewBox="0 0 10 10">
              <path d="M0 5h10" stroke="currentColor" strokeWidth="1" />
            </svg>
          </WinButton>
          <WinButton label="Maximize or restore" onClick={() => v.windowMaximize()} hoverBg="var(--sel)">
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" />
            </svg>
          </WinButton>
          {/* The one control in the app that is red before you have done
              anything wrong — it closes the window, and the convention is worth
              more than the consistency.

              **The one literal colour left in the app**, and deliberately so:
              this red is Windows' close-button red, not Vivarium's. It is the
              same on cream as it is on carbon because the thing it belongs to —
              the window frame — is the same on both. Every other colour here is
              a token; this one is a quotation. */}
          <WinButton
            label="Close Vivarium"
            onClick={() => v.windowClose()}
            hoverBg="#c2352a"
            hoverColor="var(--danger-fg)"
          >
            <svg width="10" height="10" viewBox="0 0 10 10">
              <path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" />
            </svg>
          </WinButton>
        </div>
      </div>
    </div>
  )
}
