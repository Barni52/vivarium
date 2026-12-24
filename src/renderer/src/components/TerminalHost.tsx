import React from 'react'
import type { Project, Session } from '@shared/types'
import { isHostProject } from '@shared/projects'
import { useStore } from '../state/store'
import { ACCENT, MONO, typeLabel } from '../theme'
import { Close, TypeIcon } from './Icons'
import { Workspace } from './Workspace'
import { Elapsed, formatElapsed } from './Elapsed'
import { HeldElsewhere } from './HeldElsewhere'
import { TerminalView } from './TerminalView'
import { ChatView } from './chat/ChatView'

// Agent turn state for the terminal header. This is the one part of the window
// you are actually looking at while an agent works, and until now the only thing
// it reported was the container's state — which the sidebar already shows.
function AgentStatus({ sessionId }: { sessionId: string }): React.ReactElement | null {
  const live = useStore((s) => !!s.live[sessionId])
  const activity = useStore((s) => s.activity[sessionId])
  const since = useStore((s) => s.agentSince[sessionId])
  const waitingSince = useStore((s) => s.agentWaitingSince[sessionId])
  if (!live) return null // nothing is running; the state would be a leftover
  const working = activity === 'working'
  // Blocked on the user: still mid-turn, but the duration stops at the point it
  // blocked — see agentWaitingSince in the store.
  const waiting = activity === 'waiting'
  const until = waiting ? waitingSince : undefined
  return (
    <>
      <span
        // Unlike the sidebar indicators this one is never swapped out on hover,
        // so its tooltip is reachable and can carry the long phrasing.
        title={
          waiting
            ? waitingSince
              ? `Waiting for your answer since ${formatElapsed(Date.now() - waitingSince)} ago — the turn clock is paused`
              : 'Agent is waiting for your answer — the turn clock is paused'
            : since
              ? working
                ? `This turn started ${formatElapsed(Date.now() - since)} ago`
                : `Last turn finished ${formatElapsed(Date.now() - since)} ago`
              : working
                ? 'Agent is working'
                : 'Agent is idle'
        }
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 5,
          fontSize: 11.5,
          fontFamily: MONO,
          // A waiting agent is mid-turn, so it keeps the agent hue rather than
          // dropping to the idle grey — the word is what distinguishes them.
          color: working || waiting ? ACCENT.agent : 'var(--dim)'
        }}
      >
        {waiting ? 'waiting' : working ? 'working' : 'idle'}
        {since && (
          <>
            {/* its own element, or it merges into the same anonymous flex item as
                the word before it and only gets a gap on one side */}
            <span style={{ opacity: 0.5 }}>·</span>
            <Elapsed since={since} until={until} />
          </>
        )}
      </span>
      {/* same thin rule the title-bar chips use, so the two readings group apart */}
      <span style={{ width: 1, height: 14, background: 'var(--border)', flex: 'none' }} />
    </>
  )
}

export function TerminalHost(): React.ReactElement {
  const projects = useStore((s) => s.config.projects)
  const selected = useStore((s) => s.selectedSessionId)
  const states = useStore((s) => s.states)
  // Which sessions still have a pty. Read here because unmounting a terminal
  // destroys its scrollback, so the container probe alone must not decide it
  // (see the third clause of `liveViews` below).
  const live = useStore((s) => s.live)

  const allSessions = projects.flatMap((p) => p.sessions.map((s) => ({ project: p, session: s })))

  // Which sessions get a terminal — derived, not "every session you have ever
  // clicked" (which left a project's agents dark while its container was up, so you
  // could not start one and walk away). Each mounted view opens its own pty
  // (TerminalView) and stays mounted but hidden when another is selected, so
  // scrollback survives switching.
  //
  //  • host shells need no container, so they come up at app launch — and so
  //    does everything in a host project, whose agents and chats are the
  //    Windows `claude` in a folder and have no container to wait for either;
  //  • a running container brings every one of its sessions up — on an explicit
  //    start, and at launch for a container that was already running;
  //  • a live pty outranks the probe, because unmounting runs TerminalView's
  //    cleanup and term.dispose() takes the whole 50k-line scrollback with it.
  //    `running` is a 3s `docker inspect` poll whose isRunning() reports false for
  //    *any* non-zero exit — busy daemon, WSL hiccup, unspawnable docker.exe — and
  //    one such blip used to wipe a project's terminals while the user was on
  //    another session, invisibly: PtyManager.spawn re-attaches the same pty on the
  //    remount, so the agent kept working and its TUI repainted into a buffer with
  //    no history. A live pty is the better evidence anyway (the docker exec client
  //    dies with its container). A container that really stopped ends the pty,
  //    `live` clears, and the view unmounts exactly as before.
  //
  // No chat arm, deliberately: one filter reading the same for every session type.
  // The third clause is genuinely *optional* for a chat — main keeps the full log
  // and re-reads incrementally at every turn end, so a remount re-hydrates over
  // IPC from a cache that is already current and never touches docker. It is kept
  // for cheapness, not survival, which is also why nobody should later "fix" this
  // by adding a type branch.
  const onHost = (project: Project, session: Session): boolean =>
    session.type === 'host-shell' || isHostProject(project)
  const companion = useStore((s) => s.companion)
  const rightActive = useStore((s) => s.focusRight)
  const endSplit = useStore((s) => s.endSplit)
  const select = useStore((s) => s.select)
  const root = React.useRef<HTMLDivElement>(null)
  const [ratio, setRatio] = React.useState(0.5)
  const [available, setAvailable] = React.useState(0)
  React.useLayoutEffect(() => {
    const el = root.current!
    const ro = new ResizeObserver(() => setAvailable(el.clientWidth))
    ro.observe(el)
    setAvailable(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  const split = !!companion && !!selected && available >= 686
  const bounded = (px: number): number => Math.min(available - 343, Math.max(343, px))
  const edge = bounded(available * ratio)
  const resize = (px: number): void => setRatio(bounded(px) / available)
  const liveViews = allSessions.filter(
    ({ project, session }) =>
      onHost(project, session) ||
      !!states[project.id]?.running ||
      !!live[session.id] ||
      selected === session.id ||
      (split && companion === session.id)
  )

  // Whichever way a chat was opened, what you type next goes to it. A terminal
  // takes the caret by itself (TerminalView).
  const dialog = useStore((s) => s.dialog)
  const renaming = useStore((s) => s.editingSessionId ?? s.editingFolderId)
  const drawn = liveViews.some(({ project, session }) =>
    session.id === selected && (onHost(project, session) || !!states[project.id]?.running || !!live[session.id])
  )
  const focused = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!selected || !drawn || dialog || renaming) return
    // Just after: the drawer this may have been picked from is still open, and
    // holds the panes inert, until its own effect has run. Not a frame, which a
    // covered window gets once a second.
    const timer = setTimeout(() => {
      const pane = root.current?.querySelector('.session-pane[data-active=true]')
      const at = document.activeElement
      const moved = focused.current !== selected
      focused.current = selected
      // A button you clicked elsewhere keeps the focus once this chat has had it.
      if (!pane || pane.contains(at) || (!moved && at !== document.body)) return
      // An open question's card comes first in the pane, and is what to answer.
      pane
        .querySelector<HTMLElement>('[data-question], .draft-field textarea')
        ?.focus({ preventScroll: true })
    })
    return () => clearTimeout(timer)
  }, [selected, drawn, companion, dialog, renaming])

  return (
    <div ref={root} data-terminal-host className="session-canvas">
      {/* Never change a session's key or parent when splitting. The xterm canvas,
          scrollback, pending input and the chat's draft all live in that subtree. */}
      {liveViews.map(({ project, session }) => {
        const active = session.id === selected
        const visible = active || (split && session.id === companion)
        const right = split && visible && active === rightActive
        const host = onHost(project, session)
        const stopped = !host && !states[project.id]?.running
        const mounted = !stopped || !!live[session.id]
        return (
          <section
            key={project.id + ':' + session.id}
            className="session-pane"
            data-active={active}
            data-split={split}
            aria-label={project.name + ' / ' + session.name}
            style={{
              visibility: visible ? 'visible' : 'hidden',
              left: right ? edge + 3 : 0,
              right: split && visible && !right ? available - edge + 3 : 0
            }}
            onPointerDownCapture={() => {
              if (visible && !active) select(session.id)
            }}
            onFocusCapture={() => {
              if (visible && !active) select(session.id)
            }}
          >
            {visible && (split || session.type !== 'chat' || companion) && (
              <div className="pane-bar">
                <TypeIcon type={session.type} color={ACCENT[session.type]} />
                <strong title={session.name}>{session.name}</strong>
                <span title={project.basePath}>
                  {project.name}
                  {split && (host ? ' · Host' : ' · Container')}
                </span>
                <div style={{ flex: 1 }} />
                {session.type === 'agent' && <AgentStatus sessionId={session.id} />}
                {companion ? (
                  <>
                    {!split && <span title="Widen the workspace to see both sessions">Split paused</span>}
                    <button
                      title="Close this pane · Session keeps running"
                      onClick={() => {
                        const current = useStore.getState()
                        const other =
                          current.selectedSessionId === session.id
                            ? current.companion
                            : current.selectedSessionId
                        endSplit()
                        if (other) select(other)
                      }}
                    >
                      <Close size={14} />
                    </button>
                  </>
                ) : (
                  <span>{host ? 'Host' : stopped ? 'Stopped' : 'Running'}</span>
                )}
              </div>
            )}
            <div className="pane-body" key="content">
              {mounted &&
                (session.type === 'chat' ? (
                  <ChatView project={project} session={session} visible={visible} />
                ) : (
                  <TerminalView project={project} session={session} visible={visible} />
                ))}
              {visible && stopped && <StoppedPlaceholder project={project} session={session} />}
              {visible && session.type === 'agent' && <AgentOwner id={session.id} />}
            </div>
          </section>
        )
      })}
      {split && (
        <div
          role="separator"
          aria-label="Pane widths"
          aria-orientation="vertical"
          tabIndex={0}
          aria-valuemin={343}
          aria-valuemax={available - 343}
          aria-valuenow={Math.round(edge)}
          className="pane-divider"
          style={{ left: edge - 3 }}
          title="Drag to resize · Double-click for equal widths"
          onDoubleClick={() => setRatio(0.5)}
          onPointerDown={(e) => {
            e.preventDefault()
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              resize(e.clientX - root.current!.getBoundingClientRect().left)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Home') setRatio(0.5)
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault()
              resize(edge + (e.key === 'ArrowRight' ? 24 : -24))
            }
          }}
        />
      )}
      {!selected && <Workspace />}
    </div>
  )
}

function AgentOwner({ id }: { id: string }): React.ReactElement | null {
  const elsewhere = useStore((s) => s.elsewhere[id])
  return elsewhere ? (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'grid',
        placeItems: 'center',
        padding: 40,
        background: 'var(--bg)'
      }}
    >
      <HeldElsewhere sessionId={id} kind="agent" />
    </div>
  ) : null
}

// Shown in the terminal body when a selected agent/container session's
// container is stopped. Opening a session never auto-starts the container
// anymore (main/ipc.ts) — the user starts it explicitly from here. Once the
// container is running the parent swaps this out for the real TerminalView.
function StoppedPlaceholder({
  project,
  session
}: {
  project: Project
  session: Session
}): React.ReactElement {
  const run = useStore((s) => s.runContainerOp)
  const op = useStore((s) => s.containerOps[project.id])
  const error = useStore((s) => s.containerErrors[project.id])
  const kind = typeLabel(session.type).toLowerCase()
  const starting = !!op && op !== 'stop'

  // A first start builds an image and updates Claude Code, which is minutes. The
  // terminals that would show it are not up yet, so the newest line goes here.
  const [progress, setProgress] = React.useState('')
  React.useEffect(
    () =>
      window.vivarium.onContainerOutput((e) => {
        if (e.projectId !== project.id) return
        const line = e.data
          .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
          .split(/[\r\n]+/)
          .map((l) => l.replace(/^(==>|\[vivarium\])\s*/, '').trim())
          .filter(Boolean)
          .pop()
        if (line) setProgress(line)
      }),
    [project.id]
  )

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 16,
        padding: 40,
        textAlign: 'center',
        background: 'var(--bg)'
      }}
    >
      <div
        style={{
          width: 60,
          height: 60,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: 16,
          border: '1px solid var(--border)',
          background: 'var(--card2)',
          color: ACCENT[session.type]
        }}
      >
        <TypeIcon type={session.type} size={26} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 7, alignItems: 'center' }}>
        <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--fg)' }}>
          {starting ? 'Starting container' : error ? 'Container did not start' : 'Container stopped'}
        </div>
        {!starting && error ? (
          <div
            role="alert"
            style={{
              fontSize: 12.5,
              color: 'var(--danger)',
              maxWidth: 520,
              lineHeight: 1.55,
              overflowWrap: 'anywhere',
              userSelect: 'text'
            }}
          >
            {error}
          </div>
        ) : (
          <div style={{ fontSize: 12.5, color: 'var(--muted)', maxWidth: 520, lineHeight: 1.55 }}>
            {starting ? (
              <span style={{ fontFamily: MONO, fontSize: 11.5, overflowWrap: 'anywhere' }}>
                {progress || 'Waiting for Docker…'}
              </span>
            ) : (
              <>
                Start <b style={{ color: 'var(--fg)' }}>{project.name}</b>’s container to open this {kind}.
              </>
            )}
          </div>
        )}
      </div>
      <button
        onClick={() => void run(project.id, 'start')}
        disabled={!!op}
        className="control-button"
        data-tone="primary"
      >
        {starting ? 'Starting…' : error ? 'Try again' : 'Start container'}
      </button>
    </div>
  )
}
