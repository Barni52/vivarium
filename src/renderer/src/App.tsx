import React from 'react'
import { useStore } from './state/store'
import { TitleBar } from './components/TitleBar'
import { WorkflowEditor } from './components/Workflows'
import { Sidebar, useSidebar } from './components/Sidebar'
import { TerminalHost } from './components/TerminalHost'
import { OutputPanel } from './components/OutputPanel'
import { AddProject } from './components/dialogs/AddProject'
import { ProjectSettings } from './components/dialogs/ProjectSettings'
import { AddSessionPopover } from './components/dialogs/AddSessionPopover'
import { DiffBasePopover } from './components/dialogs/DiffBasePopover'
import { ConfirmKill } from './components/dialogs/ConfirmKill'
import { ConfirmMove } from './components/dialogs/ConfirmMove'
import { ConfirmDeleteProject } from './components/dialogs/ConfirmDeleteProject'
import { ConfirmDeleteFolder } from './components/dialogs/ConfirmDeleteFolder'
import { ConfirmQuit } from './components/dialogs/ConfirmQuit'
import { ClaudeUpdate } from './components/dialogs/ClaudeUpdate'
import { Volumes } from './components/dialogs/Volumes'
import { TranscriptSearch } from './components/dialogs/TranscriptSearch'
import { Launcher } from './components/dialogs/Launcher'
import { Shortcuts, WorkspaceDialog } from './components/Workspace'
import { ContextMenu } from './components/ContextMenu'

export function App(): React.ReactElement {
  const init = useStore((s) => s.init)
  const refreshStates = useStore((s) => s.refreshStates)
  const refreshBranches = useStore((s) => s.refreshBranches)
  const refreshUsage = useStore((s) => s.refreshUsage)
  const refreshClaude = useStore((s) => s.refreshClaude)
  const refreshOutputTree = useStore((s) => s.refreshOutputTree)
  const handleAgentActivity = useStore((s) => s.handleAgentActivity)
  const handleChatEvent = useStore((s) => s.handleChatEvent)
  const reopenClosedChats = useStore((s) => s.reopenClosedChats)
  const adoptConfig = useStore((s) => s.adoptConfig)
  const setElsewhere = useStore((s) => s.setElsewhere)
  const acknowledgeSelected = useStore((s) => s.acknowledgeSelected)
  const requestQuit = useStore((s) => s.requestQuit)
  const dialog = useStore((s) => s.dialog)
  const sidebarCollapsed = useStore((s) => s.sidebarCollapsed)
  const outputOpen = useStore((s) => s.outputOpen)
  // Hidden while a split or Output leaves it no room, and back when they close
  // or the window widens.
  const { width, hidden: autoHide } = useSidebar()
  const showSidebar = !sidebarCollapsed && !autoHide
  // At laptop widths, let the user reach a different workflow without
  // dismantling the pair of sessions underneath it.
  const [drawer, setDrawer] = React.useState(false)
  const floating = drawer && autoHide
  const sessionArea = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (sessionArea.current) sessionArea.current.inert = floating
  }, [floating])
  const toggleSidebar = React.useCallback(() => {
    if (autoHide) setDrawer((open) => !open)
    else useStore.getState().toggleSidebar()
  }, [autoHide])
  React.useEffect(() => {
    if (!floating) {
      setDrawer(false)
      return
    }
    const nav = document.querySelector('.sidebar-drawer')
    const search = nav?.querySelector<HTMLInputElement>('.workflow-tools input')
    if (search) search.select()
    else nav?.querySelector<HTMLElement>('.sidebar-switch button[aria-pressed=true]')?.focus()
    return useStore.subscribe((state, last) => {
      if (state.recentSessions !== last.recentSessions || state.dialog !== last.dialog) setDrawer(false)
    })
  }, [floating])
  const cycleTheme = useStore((s) => s.cycleTheme)
  const compact = useStore((s) => s.compact)

  // Ctrl+Shift+H opens Overview and Ctrl+Tab goes back to the last session.
  // Ctrl/Cmd+Shift+T cycles themes, Ctrl/Cmd+Shift+P opens the launcher.
  // Plain Ctrl+P stays with xterm for shell history.
  //
  // On `window` in the **capture** phase, which is the only place it works from
  // everywhere: a focused xterm swallows key events in the bubble phase (its
  // textarea is the target and its own handler runs first), and the chat
  // composer is a textarea that would otherwise just insert nothing and move on.
  // Capture runs before either of them see it.
  //
  // `preventDefault` because Chromium binds Ctrl+Shift+T to "reopen closed tab":
  // inert in an Electron window with no tabs, but it is a documented default and
  // leaving it unclaimed is how a future Electron picks it up again.
  //
  // Its own effect rather than a line in the big one below: that effect's
  // dependency list is the app's whole boot, and re-running it to change a key
  // handler would tear down every IPC subscription with it.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.target instanceof Element && e.target.closest('dialog.flyout')) return
      const state = useStore.getState()
      if (floating && e.key === 'Escape' && !state.dialog && !state.contextMenu && !e.isComposing) {
        e.preventDefault()
        e.stopPropagation()
        setDrawer(false)
        return
      }
      if (!state.dialog && !state.contextMenu && !e.isComposing && e.ctrlKey && !e.altKey && !e.metaKey) {
        if (e.shiftKey && e.code === 'KeyJ') {
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat) state.nextAttention()
          return
        }
        if (e.shiftKey && e.code === 'KeyE') {
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat) toggleSidebar()
          return
        }
        const home = e.shiftKey && e.code === 'KeyH'
        if (home || (!e.shiftKey && e.code === 'Tab')) {
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat) {
            if (home) state.showOverview()
            else state.previousSession()
          }
          return
        }
      }
      // The caret is usually in the composer, and the row a rename happens in is
      // over in the project list. A focused row answers F2 for itself, and a
      // terminal has its own use for it.
      if (
        e.key === 'F2' &&
        !state.dialog &&
        !state.contextMenu &&
        state.selectedSessionId &&
        !(e.target instanceof Element && e.target.closest('.xterm, [data-nav], .sidebar input'))
      ) {
        const id = state.selectedSessionId
        const project = state.config.projects.find((p) => p.sessions.some((s) => s.id === id))
        const session = project?.sessions.find((s) => s.id === id)
        if (!project || !session) return
        e.preventDefault()
        const foldedFolders = { ...state.foldedFolders }
        if (session.folderId) delete foldedFolders[session.folderId]
        useStore.setState({
          showProjects: true,
          sidebarCollapsed: false,
          expanded: { ...state.expanded, [project.id]: true },
          foldedFolders
        })
        if (autoHide) setDrawer(true)
        state.startRename(id, session.name)
        return
      }
      // `e.code`, not `e.key`: with Shift held, `key` is 'T' on a US layout but
      // whatever the layout puts on that key elsewhere, and the shortcut is
      // about the physical key.
      if (!e.shiftKey || !(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing) return
      if (e.code !== 'KeyT' && e.code !== 'KeyP') return
      e.preventDefault()
      e.stopPropagation()
      if (e.repeat) return
      if (e.code === 'KeyP') useStore.getState().openLauncher()
      else cycleTheme()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [cycleTheme, toggleSidebar, floating, autoHide])

  React.useEffect(() => {
    // debug handle for automated smoke tests / DevTools inspection
    ;(window as unknown as { __vivStore?: typeof useStore }).__vivStore = useStore
    init()
    // Keep the running/stopped indicators + git branches fresh. One `docker ps`
    // per tick now rather than two `docker inspect` per project (see
    // DockerService.containerStates), which is what makes a 3s cadence
    // reasonable at all.
    //
    // Skipped while the window is hidden: nothing on screen is reading these,
    // and a minimized app has no business spawning a docker client every three
    // seconds for hours. Chromium throttles hidden-window timers to roughly once
    // a minute on its own, but that is a heuristic about *timers*, not a promise
    // about this one — and the first tick after a restore refreshes anyway,
    // because becoming visible fires the listener below.
    const tick = (): void => {
      if (document.visibilityState === 'hidden') return
      refreshStates()
      refreshBranches()
    }
    const poll = setInterval(tick, 3000)
    // Coming back into view should not wait out the rest of the interval — the
    // indicators are the first thing looked at, and they are up to 3s stale.
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') tick()
    }
    document.addEventListener('visibilitychange', onVisible)
    // Plan usage: the endpoint allows ~5 requests per 5 minutes (measured
    // 2026-07-22; tripping it = ~5 min lockout), so poll every 3 minutes —
    // two per window, leaving headroom for this startup fetch and restarts.
    // Between syncs the TitleBar countdown interpolates off the app clock.
    refreshUsage()
    const usagePoll = setInterval(() => refreshUsage(), 180_000)
    // A container that just came up (or was recreated, which reverts Claude Code
    // to the image's version) is the only time the installed version can change
    // behind our back — re-read it, debounced so a burst of starts costs one
    // sweep. The npm side is cached in main, so this is cheap.
    let claudeDebounce: ReturnType<typeof setTimeout> | null = null
    const off = window.vivarium.onContainerStateChanged((e) => {
      refreshStates()
      if (e.running) reopenClosedChats(e.projectId)
      if (claudeDebounce) clearTimeout(claudeDebounce)
      claudeDebounce = setTimeout(() => refreshClaude(), 2000)
    })
    const offOutput = window.vivarium.onOutputChanged(() => refreshOutputTree())
    // One channel, two producers: the hook bridge for pty agents, the stream
    // reader for chat sessions. This side cannot tell them apart.
    const offActivity = window.vivarium.onAgentActivity((e) => handleAgentActivity(e))
    // …and one union channel in, because a chat turn's appended rows, its
    // turn-end replacement, its blocking cards and its exit are strictly ordered
    // and Electron only guarantees ordering *within* a channel.
    const offChat = window.vivarium.onChatEvent((e) => handleChatEvent(e))
    // The config changes this side did not start: a chat that has named itself,
    // and a chat another chat created or deleted. Not on `chat:event` — these
    // are sidebar state, and they have to land for chats that are not the one
    // on screen.
    const offPushed = window.vivarium.onConfigPushed((c) => adoptConfig(c))
    const offHeld = window.vivarium.onSessionHeld((e) => setElsewhere(e.sessionId, e.held))
    // Bringing the app to the front means looking at the selected session, so its
    // attention flag (and its share of the taskbar number) is answered for.
    const offFocus = window.vivarium.onWindowFocused(() => acknowledgeSelected())
    // Main intercepts every window-close path and asks us to confirm first.
    const offQuit = window.vivarium.onQuitRequested(() => requestQuit())
    return () => {
      clearInterval(poll)
      clearInterval(usagePoll)
      document.removeEventListener('visibilitychange', onVisible)
      if (claudeDebounce) clearTimeout(claudeDebounce)
      off()
      offOutput()
      offActivity()
      offChat()
      offPushed()
      offHeld()
      offFocus()
      offQuit()
    }
  }, [
    init,
    setElsewhere,
    refreshStates,
    refreshBranches,
    refreshOutputTree,
    refreshUsage,
    refreshClaude,
    handleAgentActivity,
    handleChatEvent,
    reopenClosedChats,
    adoptConfig,
    acknowledgeSelected,
    requestQuit
  ])

  return (
    <div
      data-density={compact ? 'compact' : 'comfortable'}
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        width: '100vw',
        background: 'var(--bg)',
        color: 'var(--fg)',
        fontFamily: 'var(--ui)',
        overflow: 'hidden',
        position: 'relative',
        lineHeight: 1.45
      }}
    >
      <TitleBar toggleSidebar={toggleSidebar} />
      <div style={{ flex: 1, display: 'flex', minHeight: 0, position: 'relative' }}>
        <div
          className={floating ? 'sidebar-drawer' : undefined}
          style={{ display: floating ? 'flex' : showSidebar ? 'contents' : 'none' }}
          onPointerDown={(e) => {
            if (floating && e.target === e.currentTarget) setDrawer(false)
          }}
        >
          <Sidebar />
        </div>
        <div style={{ display: 'contents' }} ref={sessionArea}>
          <TerminalHost />
          {outputOpen && <OutputPanel sidebar={showSidebar ? width : 0} />}
        </div>
      </div>

      {dialog === 'workflow' && <WorkflowEditor />}
      {dialog === 'addProject' && <AddProject />}
      {dialog === 'settings' && <ProjectSettings />}
      {dialog === 'addSession' && <AddSessionPopover />}
      {dialog === 'diffBase' && <DiffBasePopover />}
      {dialog === 'confirmKill' && <ConfirmKill />}
      {dialog === 'confirmMove' && <ConfirmMove />}
      {dialog === 'confirmDeleteProject' && <ConfirmDeleteProject />}
      {dialog === 'confirmDeleteFolder' && <ConfirmDeleteFolder />}
      {dialog === 'confirmQuit' && <ConfirmQuit />}
      {dialog === 'claudeUpdate' && <ClaudeUpdate />}
      {dialog === 'volumes' && <Volumes />}
      {dialog === 'searchTranscripts' && <TranscriptSearch />}
      {dialog === 'launcher' && <Launcher />}
      {(dialog === 'appearance' || dialog === 'chooseProject') && (
        <WorkspaceDialog appearance={dialog === 'appearance'} />
      )}
      {dialog === 'shortcuts' && <Shortcuts />}
      <ContextMenu />
    </div>
  )
}
