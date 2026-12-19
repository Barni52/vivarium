import React from 'react'
import type {
  ChatAnswer,
  ChatBlockingCard,
  ChatContextUsage,
  ChatEntry,
  ChatEffort,
  ChatModelOption,
  ChatQuestion,
  ChatSendMode,
  ChatShellOutput,
  ChatTodo,
  MountNode,
  Project,
  Session
} from '@shared/types'
import { DEFAULT_EFFORT, EFFORT_LEVELS, modelName, modelOptionLabel, sameModel } from '@shared/models'
import { isHostProject } from '@shared/projects'
import {
  AGENT_PANEL_MIN,
  useStore,
  type ChatSessionState,
  type OpenQuestion
} from '../../state/store'
import { outputFileFrom } from '../../outputPaths'
import { CHAT, CHAT_EDGE as EDGE, CHAT_TEXT as TYPE, MONO, ctxColor } from '../../theme'
import { formatElapsed } from '../Elapsed'
import { HeldElsewhere } from '../HeldElsewhere'
import {
  Check,
  Chevron,
  Close,
  Copy,
  PanelToggle,
  Refresh,
  Search,
  Undo,
  ZoomIn,
  ZoomOut
} from '../Icons'
import {
  AgentStatus,
  LogRow,
  ShellStatus,
  ModelTag,
  agentProgress,
  type LogHandlers
} from './ChatLog'
import { FindContext, matcherFor, searchTextOf, type FindQuery } from './find'
import { Md, Preview, clock as clockOf } from './Markdown'
import { chipForNode, flattenTree, routeFile, type PendingChip } from './attach'
import { selectionMarkdown } from './copy'

// The chat window, built to `docs/redisign/Chat Terminal.html`: a 34px header of
// readings, a log that fills the window, and a composer that is a raised panel
// with a status line inside it.
//
// **The composer is no longer "only a box".** The earlier version had no send
// button and no `⏎ send` hint on the argument that every affordance already had a
// free home — Enter sends, Esc interrupts, Ctrl+V attaches. That argument is
// sound about *capability* and wrong about *discoverability*: none of it is on
// screen, so none of it is findable, and the model you are about to send
// under was only readable by looking back up at the header. The footer row
// carries all of it — the model on the left, `⏎ send · ⇧⏎ newline` and a
// send button on the right — inside the box, which costs one line and no chrome
// anywhere else. Attaching stays gesture-only (Ctrl+V, drag-drop, `@`), and Esc
// is still taught on the live working row where it is the only thing that helps.

/**
 * How long a second Esc still counts as the pair that opens the revert picker.
 *
 * Generous rather than tight, because the two presses are not one gesture: the
 * first one *does something* (stops the turn) and you may well watch it land
 * before deciding to go further. Too short and the chord only works if you already
 * knew it was a chord. The cost of being generous is bounded in a way the usual
 * double-click trade-off is not — a stray second Esc opens a picker that Esc
 * closes again, and the picker changes nothing until a row is chosen.
 */
const DOUBLE_ESC_MS = 500

/**
 * How tall the composer may grow before it starts scrolling instead.
 *
 * It was a flat 180px, which is about six lines — and six lines is nothing for
 * the kind of message this box actually receives: a pasted stack trace, a spec
 * paragraph, a list of files. Past that the box stopped growing and you were
 * writing through a letterbox, unable to see the top of your own prompt.
 *
 * A *fraction of the window* rather than a bigger constant, because the
 * complaint scales with the monitor: 180px on a 2160px-tall window is a sliver,
 * and 600px on a short one would leave no log at all. Half the view keeps the
 * conversation on screen — the log is what you are writing *to* — and the floor
 * is the old ceiling, so this can only ever be an improvement on a small window.
 *
 * Divided back out by the zoom at the point of use: the composer lives inside a
 * zoomed column, so a height set here is multiplied by `zoom` on screen, and
 * without that division zooming in would eat the log.
 */
const COMPOSER_MAX_FRACTION = 0.5
const COMPOSER_MIN_MAX = 180

/**
 * The empty composer's height: one line of prose plus ~6.5px under it.
 *
 * The slack is what the box has always had below a single line; the number is
 * what moves. It was 26 against a 1.55 line, and when `proseLine` tightened to
 * 1.4 the line shrank and the slack grew, which read as the status line drifting
 * away from the box. Re-derive it if `proseLine` or `prose` moves again.
 */
const COMPOSER_MIN_H = 24

// There was a `columnMax(zoom)` here: the reading column's 880px `max-width`,
// divided back out below 1× because a `max-width` on a zoomed box is in *zoomed*
// pixels, so zooming out used to pull both edges of the page in from the window.
// The measure is gone (see CHAT_EDGE) and the whole problem goes with it — the
// log and the composer are plain auto-width blocks now, which fill their
// scroller at every factor exactly the way browser zoom behaves, and the only
// thing `zoom` still changes is the size of the type. All that is left to keep
// in step is the side padding, and both take it from EDGE.

/** One stable empty list, so an undrawn log gives React nothing new to compare. */
const NO_ROWS: ChatEntry[] = []

/** How often a hidden chat's view takes in what its chat has done since. */
const HIDDEN_REFRESH_MS = 1000

/**
 * A chat's state, read at most once a second while its view is hidden.
 *
 * Every chat stays mounted, and one that is working replaces its state on every
 * streamed frame. Read live, each of those frames re-rendered a view nobody was
 * looking at, row list and markdown included, and a few chats working at once
 * for an orchestrator took the main thread from the one on screen. So a hidden
 * view keeps the state it last read, and is handed the live one the moment it
 * is shown.
 *
 * Once a second rather than never: held until shown, everything a chat did
 * while you were elsewhere was rendered in the one frame you came back on, and
 * switching to a chat that had been busy stalled for as long as that took. No
 * timer does this. The selector runs on every store change, the chat's own
 * frames included, so the first one after the second is up goes through, and
 * a change that never gets a later one to carry it is carried by being shown.
 *
 * `open`, `opening`, `reason` and `readOnly` come through at once while hidden:
 * the open retry and the held-elsewhere reopen in `ChatView` run for hidden
 * chats too and are driven by those four. The store is not held, only this
 * view's reading of it, so the sidebar's counts and flags stay live.
 *
 * The refs are written inside the selector rather than during render: two store
 * changes can land before React renders once, and the second has to be compared
 * with what the first returned, not with what is on screen.
 */
function useChatState(sessionId: string, visible: boolean): ChatSessionState | undefined {
  const held = React.useRef<ChatSessionState | undefined>(undefined)
  const heldAt = React.useRef(0)
  return useStore((s) => {
    const now = s.chats[sessionId]
    const was = held.current
    const at = Date.now()
    if (
      !visible &&
      was &&
      now &&
      was.open === now.open &&
      was.opening === now.opening &&
      was.reason === now.reason &&
      was.readOnly === now.readOnly &&
      at - heldAt.current < HIDDEN_REFRESH_MS
    ) {
      return was
    }
    held.current = now
    heldAt.current = at
    return now
  })
}

/**
 * Whether a wheel up over `target` is taken by a scroller inside the log rather
 * than by the log: something between the two that scrolls vertically and is not
 * already at its top.
 */
function innerScrollsUp(target: EventTarget | null, log: HTMLElement): boolean {
  for (let n = target instanceof Element ? target : null; n && n !== log; n = n.parentElement) {
    if (n.scrollTop <= 0 || n.scrollHeight <= n.clientHeight) continue
    const y = getComputedStyle(n).overflowY
    if (y === 'auto' || y === 'scroll') return true
  }
  return false
}

/**
 * Draw every row of the log once, so positions are real before something aims at
 * one.
 *
 * Off-screen rows only have an estimated height until they are drawn (`.vchat-row`
 * in theme.ts). A smooth scroll to a row far away would fix its destination from
 * those estimates and land in the wrong place. Costs one layout of the log, on a
 * deliberate jump.
 *
 * Held until the scroll has finished, not for a fixed frame or two: letting rows
 * go back to being skipped mid-flight moved the target by a few dozen pixels. The
 * timeout is for a jump that does not move, which fires no `scrollend`. A second
 * call replaces the first, so stepping through find hits cannot end the hold early.
 */
const measureEnds = new WeakMap<HTMLElement, () => void>()
function measureRows(log: HTMLElement): void {
  measureEnds.get(log)?.()
  log.dataset.measure = ''
  void log.scrollHeight
  const end = (): void => {
    clearTimeout(timer)
    log.removeEventListener('scrollend', end)
    measureEnds.delete(log)
    delete log.dataset.measure
  }
  const timer = setTimeout(end, 1500)
  log.addEventListener('scrollend', end)
  measureEnds.set(log, end)
}

/**
 * Memoised because `TerminalHost` re-renders on every selection, and every chat
 * ever opened is mounted under it. Unmemoised, switching sessions re-ran each of
 * them, row list included, so a switch cost more with every chat that had been
 * looked at. `project` and `session` are the config's own objects and `visible`
 * is a boolean, so only the two views a switch is about re-render.
 */
export const ChatView = React.memo(function ChatView({
  project,
  session,
  visible
}: {
  project: Project
  session: Session
  visible: boolean
}): React.ReactElement {
  const chat = useChatState(session.id, visible)
  // A host project's chat runs on Windows with no container, so it can always be
  // opened — it comes up at launch, as a host agent or shell does (TerminalHost).
  const host = isHostProject(project)
  // "Can this chat be live right now": its container is up, or it has none.
  const running = useStore((s) => host || !!s.states[project.id]?.running)
  const openChat = useStore((s) => s.openChat)
  const closeChat = useStore((s) => s.closeChat)
  const sendChat = useStore((s) => s.sendChat)
  const sendQueuedNow = useStore((s) => s.sendQueuedNow)
  const busySend = useStore((s) => s.chatBusySend)
  const setBusySend = useStore((s) => s.setChatBusySend)
  const interruptChat = useStore((s) => s.interruptChat)
  const rewindChat = useStore((s) => s.rewindChat)
  const answerChat = useStore((s) => s.answerChat)
  const setChatModel = useStore((s) => s.setChatModel)
  const setChatEffort = useStore((s) => s.setChatEffort)
  const loadEarlier = useStore((s) => s.loadEarlier)
  const loadBody = useStore((s) => s.loadBody)
  const loadSubagent = useStore((s) => s.loadSubagent)
  const loadImage = useStore((s) => s.loadImage)
  const takePendingFind = useStore((s) => s.takePendingFind)
  const pendingFind = useStore((s) => s.pendingFind?.sessionId === session.id ? s.pendingFind : null)

  // Draft and pending chips live here, not in the store: they are meant to die
  // with the view. A cross-project move remounts this component (TerminalHost
  // keys on project:session), and buying a half-written message the right to
  // outlive a deliberate destructive act is not worth state that has to survive a
  // remount. The confirm dialog says so.
  const [draft, setDraft] = React.useState('')
  const [chips, setChips] = React.useState<PendingChip[]>([])
  const [tree, setTree] = React.useState<MountNode[]>([])
  const [focus, setFocus] = React.useState(false)
  const [dragOver, setDragOver] = React.useState(false)
  const [menu, setMenu] = React.useState<null | { kind: 'slash' | 'at'; query: string }>(null)
  /**
   * Which typeahead row is highlighted, or `null` for "none yet".
   *
   * **`/` opens with row 0 already highlighted; `@` still opens with none.**
   * The two are not the same kind of menu. A `/` is only a menu at all when it
   * is the composer's first character, so the list is unambiguously what you
   * are doing and a list nobody has pointed at yet reads as inert. An `@`, by
   * contrast, occurs in ordinary prose — `mail me at foo@bar.com` opens the
   * file list against `bar.com` — so a default highlight there would put a
   * completion under Enter in the middle of a sentence.
   *
   * What the old null bought for `/` (Enter still meaning "send `/clear`
   * rather than complete it") is kept by the exact-match rule in `onKeyDown`,
   * which is the sharper statement of it: Enter completes, unless there is
   * nothing left to complete.
   */
  const [pick, setPick] = React.useState<number | null>(null)
  const [models, setModels] = React.useState<ChatModelOption[] | null>(null)
  const [modelMenu, setModelMenu] = React.useState(false)
  /**
   * The revert picker: open, mid-flight, or holding a refusal to show. Local like
   * the draft, and for the same reason — nothing in it is worth surviving a
   * remount, and a stale one would offer messages that are no longer on screen.
   */
  const [rewind, setRewind] = React.useState<null | { busy: boolean; error?: string }>(null)
  /**
   * The find bar: closed, or open with a term and a position in the hit list.
   *
   * Local like the draft and the revert picker — a search is about the reading
   * you are doing right now, and carrying it across a remount would restore a
   * highlight over a conversation you have since left.
   */
  const [find, setFind] = React.useState<null | (FindQuery & { at: number })>(null)
  /** The turn outline rail, open or not. */
  const [outline, setOutline] = React.useState(false)
  /**
   * The agent panel: which subagent it shows, as a path — the agent opened from
   * the log first, then each nested agent drilled into from its steps. Empty
   * when the panel is closed.
   *
   * It takes the outline's slot while open rather than sitting beside it (two
   * rails would leave the log a strip), and the outline comes back when it
   * closes. Local like the outline, and held by tool_use id, which is stable
   * across the settle that replaces the row it was opened from.
   */
  const [agentStack, setAgentStack] = React.useState<string[]>([])
  /**
   * Open an agent from the log or the band. Clicking the one already open
   * closes the panel, so the card is a toggle and needs no second control.
   */
  const openAgent = React.useCallback((toolUseId: string): void => {
    setAgentStack((s) => (s.length === 1 && s[0] === toolUseId ? [] : [toolUseId]))
    // The Output panel shares this slot, last one opened wins. It lives outside
    // this view, so the two ends of that rule are this line and the effect below.
    useStore.getState().closeOutputPanel()
  }, [])
  /**
   * Another chat shown in the panel's slot, beside the log: a chat this one
   * handed work to, read without leaving this one. It rides on the same path
   * as an agent, under `PEEK`, so the slot's one-at-a-time rule and the Output
   * panel's handover hold for it with nothing added.
   */
  const peekChat = agentStack[0]?.startsWith(PEEK) ? agentStack[0].slice(PEEK.length) : null
  const openPeek = React.useCallback((chatId: string) => openAgent(`${PEEK}${chatId}`), [openAgent])

  const outputOpen = useStore((s) => s.outputOpen)
  const outputFolder = useStore((s) => s.config.sharedOutputFolder)
  const openOutputFile = useStore((s) => s.openOutputFile)
  const previewOutput = useStore((s) => s.previewOutput)
  React.useEffect(() => {
    if (outputOpen) setAgentStack([])
  }, [outputOpen])

  // A file referenced from the Output panel. A store field rather than a prop
  // because the draft is local to this view and the panel is not inside it.
  const composerInsert = useStore((s) =>
    s.composerInsert?.sessionId === session.id ? s.composerInsert : null
  )
  const takeComposerInsert = useStore((s) => s.takeComposerInsert)
  React.useEffect(() => {
    if (!composerInsert) return
    setDraft((d) => `${d}${d && !/\s$/.test(d) ? ' ' : ''}${composerInsert.text} `)
    takeComposerInsert()
    inputRef.current?.focus()
  }, [composerInsert, takeComposerInsert])

  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const findInputRef = React.useRef<HTMLInputElement>(null)
  /** the view root — what the composer's height ceiling is measured against */
  const rootRef = React.useRef<HTMLDivElement>(null)
  const logRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const overlayRef = React.useRef<HTMLDivElement>(null)
  const pinned = React.useRef(true)
  /**
   * `pinned`, mirrored into state so the jump control can render off it.
   *
   * The ref stays the authority: it is read inside a ResizeObserver and a scroll
   * handler, neither of which may wait for a render. This is written **only on a
   * transition** — a scroll event lands on every wheel notch and on every row a
   * streaming turn grows, and a setState per event would repaint the whole log,
   * which is the exact cost `LogRow`'s memo exists to avoid.
   */
  const [atTail, setAtTail] = React.useState(true)
  /** the log's `scrollTop` at the last scroll event, to tell which way it moved */
  const lastTop = React.useRef(0)
  /** when the last Esc landed, for the pair that opens the revert picker */
  const escAt = React.useRef(0)
  const zoom = useStore((s) => s.chatZoom)

  // Eager open, at container start, alongside terminal sessions — a session is
  // live whenever it can be, not when it was last clicked. The first message is
  // then answered with no cold-start wait.
  React.useEffect(() => {
    if (!running) return
    void openChat(project.id, session.id)
    return () => closeChat(session.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, project.id, session.id])

  // Retried while the store still says the container is running: a project's
  // sessions all open at once and that burst is exactly what makes `docker
  // inspect` answer non-zero, which isRunning() reads as "container stopped".
  //
  // Never for a host chat: nothing it opens through is a busy daemon, so a
  // failure there is not one that waiting fixes, and a retry would spin on it.
  React.useEffect(() => {
    if (!running || !chat || host) return
    if (chat.open || chat.opening) return
    if (chat.reason !== 'container-stopped' && chat.reason !== 'spawn-failed') return
    const t = setTimeout(() => void openChat(project.id, session.id, true), 900)
    return () => clearTimeout(t)
  }, [running, host, chat, openChat, project.id, session.id])

  // Another instance took this chat, or let go of it (see SessionLeases). Either
  // way the same reopen is the answer: taken, it reads the transcript with no
  // process; free, it claims the conversation and spawns. A retry, because a
  // plain open would be answered with the `Live` this one is replacing.
  //
  // Reconciled against what the last open got, not fired on `elsewhere` changing:
  // an open finding a chat held is itself what first sets `elsewhere`, and every
  // such chat would then read its whole transcript twice at launch.
  const elsewhere = useStore((s) => !!s.elsewhere[session.id])
  const settled = !!chat?.open && !chat.opening
  const stale = settled && !!chat?.readOnly !== elsewhere
  React.useEffect(() => {
    if (stale && running) void openChat(project.id, session.id, true)
  }, [stale, running, openChat, project.id, session.id])

  // Nothing tells this side a chat held elsewhere has moved on, so it catches up
  // when it is looked at: when selected, and when this window is come back to.
  // On view rather than on a timer, because it is a whole transcript read.
  React.useEffect(() => {
    if (!elsewhere || !visible || !running) return
    const refresh = (): void => void openChat(project.id, session.id, true)
    refresh()
    return window.vivarium.onWindowFocused(refresh)
  }, [elsewhere, visible, running, openChat, project.id, session.id])

  React.useEffect(() => {
    void window.vivarium.chatMountTree(project.id).then(setTree)
  }, [project.id])

  // Follow the tail unless the user has scrolled up to read something.
  //
  // A ResizeObserver on the content, not an effect on `entries.length`: a turn
  // streaming its answer *grows the last row* rather than adding one, so the
  // length never changed, the effect never ran, and the sentence being written
  // slid off the bottom of a log that was supposed to be following it. Height
  // is what actually moves, so height is what to watch — and watching it covers
  // the other three cases for free (a tool card expanded, a settle replacing a
  // turn with taller rows, the composer growing under the log).
  React.useEffect(() => {
    const el = logRef.current
    const content = contentRef.current
    if (!el || !content) return
    const stick = (): void => {
      if (pinned.current) el.scrollTop = el.scrollHeight
    }
    const ro = new ResizeObserver(stick)
    ro.observe(content)
    // The scroller too, not only its content: a composer growing to three lines
    // takes height *away* from the log without changing anything inside it, and
    // the tail would slide out from under the box you are typing in.
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /**
   * Put the newest row on screen and re-arm the tail pin.
   *
   * The one gesture that is not a guess about what the reader wants: you just
   * sent a message, so you are looking at the bottom.
   */
  const stickToBottom = React.useCallback((): void => {
    pinned.current = true
    // Set here as well as from the scroll handler: assigning `scrollTop` to a
    // value it already holds fires no scroll event, so a re-arm that does not
    // move the log would otherwise leave the control on screen saying there is
    // something below when there is not.
    setAtTail(true)
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  /**
   * Scroll a row into view, from the outline rail or from the scroll rail.
   *
   * Drops the tail pin, exactly as the find bar's jump does and for the same
   * reason: you have deliberately gone somewhere in the log, and the next
   * streamed token would otherwise drag you straight back to the bottom.
   */
  const jumpToRow = React.useCallback((id: string): void => {
    const log = logRef.current
    const el = log?.querySelector(`[data-row="${CSS.escape(id)}"]`)
    if (!log || !el) return
    pinned.current = false
    measureRows(log)
    el.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [])

  // A chat that was at the bottom when you left it should be at the bottom when
  // you come back. Before paint, or the first frame of a newly drawn log shows
  // its top.
  React.useLayoutEffect(() => {
    const el = logRef.current
    if (visible && el && pinned.current) el.scrollTop = el.scrollHeight
  }, [visible])

  /**
   * A term handed over by the conversation search, consumed on arrival.
   *
   * The dialog answers "which conversation", this answers "where in it" — so
   * picking a result selects the session and the find bar is already on the term
   * when it appears, rather than making you type it a second time.
   *
   * Gated on `visible` because every chat that has been opened stays mounted
   * (see TerminalHost): without it the first mounted view would swallow a term
   * meant for a different session. `takePendingFind` checks the id as well, so
   * the two guards agree.
   */
  React.useEffect(() => {
    if (!visible || !pendingFind) return
    const term = takePendingFind(session.id)
    if (term === null) return
    setFind({ term, caseSensitive: false, at: 0 })
  }, [visible, session.id, pendingFind, takePendingFind])

  // Ctrl + wheel zooms, the terminal's convention, and a plain wheel up lets go
  // of the tail. A native listener because the zoom has to be non-passive: React
  // registers wheel at the root as passive, where preventDefault is ignored and
  // the page zooms *and* scrolls.
  React.useEffect(() => {
    const el = logRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey) {
        // A wheel up drops the tail pin *before* the scroll it starts. The
        // scroll handler would drop it too, but only once the first step of
        // Chromium's smooth scroll lands, a frame later; a resize in that frame
        // assigns `scrollTop`, which cancels the animation outright, and the
        // gesture is lost. Not when an inner scroller (a code block, a preview)
        // is what the wheel is moving, since the log then stays where it is.
        if (e.deltaY < 0 && el.scrollTop > 0 && !innerScrollsUp(e.target, el)) {
          pinned.current = false
          setAtTail(false)
        }
        return
      }
      e.preventDefault()
      useStore.getState().zoomChat(e.deltaY < 0 ? 1 : -1)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // The composer grows with the draft to a ceiling, then scrolls. A textarea
  // cannot do this itself — `rows` is a fixed count and `height:auto` measures to
  // one line — so the height is set from scrollHeight, and reset to `auto` first
  // or it can only ever grow. Layout effect, not effect: measuring after paint
  // shows one frame of the wrong height on every keystroke.
  //
  // The ceiling is measured rather than constant (see COMPOSER_MAX_FRACTION), so
  // it is also re-applied on a window resize — a draft written on a maximised
  // window and then restored down would otherwise keep a height the window no
  // longer has room for.
  const fitComposer = React.useCallback((): void => {
    const el = inputRef.current
    if (!el) return
    const view = rootRef.current?.clientHeight ?? 0
    const cap = Math.max(COMPOSER_MIN_MAX, Math.round((view * COMPOSER_MAX_FRACTION) / zoom))
    el.style.maxHeight = `${cap}px`
    el.style.height = 'auto'
    el.style.height = `${Math.min(cap, Math.max(COMPOSER_MIN_H, el.scrollHeight))}px`
  }, [zoom])

  React.useLayoutEffect(fitComposer, [fitComposer, draft, visible])

  React.useEffect(() => {
    window.addEventListener('resize', fitComposer)
    return () => window.removeEventListener('resize', fitComposer)
  }, [fitComposer])

  /**
   * Stable while the log is: `?? []` mints a fresh array on every render of a
   * chat that has not opened yet, and half a dozen `useMemo`s downstream take
   * this as a dependency — the row order, the revert targets, the outline, the
   * turn clocks and the find hit list, which walks every row's searchable text.
   * Unmemoised, all of them recompute on every keystroke in the composer.
   */
  const entries = React.useMemo(() => chat?.entries ?? [], [chat?.entries])
  const blocking = chat?.blocking ?? null
  const todos = chat?.todos ?? []
  const working = isWorking(entries)
  const canSend = draft.trim().length > 0 || chips.some((c) => c.ok)
  const otherSend: ChatSendMode = busySend === 'queue' ? 'interject' : 'queue'

  // The row the turn is writing into right now — the only one revealed at a
  // steady rate rather than painted the instant its bytes arrive (see
  // REVEAL_CATCHUP in ChatLog). Everything else, including the paragraphs above
  // it in the same turn, is finished text and paints whole.
  //
  // **Scoped to the running turn, and that is the whole point.** A turn is
  // `working` from the moment the message is sent, which is seconds before the
  // model writes its first word — so "the last claude row in the log" is the
  // *previous* answer for that whole window. Flagging it re-opened it to the
  // reveal, which restarted from wherever the reveal had been frozen at the end
  // of its own turn: the finished paragraph vanished and typed itself out again
  // every time you sent a follow-up. Matching on the turn means a turn that has
  // not produced a word yet has no streaming row at all, which is the truth.
  const streamingId = React.useMemo(() => {
    if (!working) return null
    // The clock row is appended at send, so it exists before any prose does and
    // carries the running turn's number. Found by scanning rather than by taking
    // the last one: a settle for the *previous* turn re-appends that turn's rows
    // (clock included) at the end of the list, and it can land after this one.
    let turn: number | null = null
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (e.kind === 'turn' && e.durationMs === undefined) {
        turn = e.turn
        break
      }
    }
    if (turn === null) return null
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (e.kind === 'text' && e.role === 'claude' && e.turn === turn) return e.id
    }
    return null
  }, [working, entries])

  /**
   * The rows in the order they are drawn: everything else, then the clock of
   * whichever turn is still running.
   *
   * The clock row is appended the moment you press send, which is *before* the
   * answer exists — so in list order it lands directly under your message and
   * the entire turn then grows underneath the row reporting on it. `working ·
   * 4s` is a reading about right now, and right now is the bottom of the log,
   * where the tail is and where the eye already is.
   *
   * Only the *running* clock moves, and the test is `durationMs` rather than
   * position: a frozen clock is a fact about a turn that finished, so it stays
   * in its place in time — at the end of the turn it timed, which is where main
   * puts it (see `settleTurn`) and where every clock in reloaded history already
   * is.
   */
  const rows = React.useMemo(() => {
    const running = (e: ChatEntry): boolean => e.kind === 'turn' && e.durationMs === undefined
    // A message typed while a turn was running, still waiting to be sent. It
    // goes *under* the clock for the same reason the clock goes under the work
    // it times: the bottom of the log is now, and "what happens next" is the
    // last thing there — which is also where Claude Code's own composer stacks
    // its queued messages. The tag comes off the row when its turn opens, at
    // which point it stops being hoisted and stays exactly where it landed.
    const waiting = (e: ChatEntry): boolean => e.kind === 'text' && e.queued === 'waiting'
    if (!entries.some((e) => running(e) || waiting(e))) return entries
    return [
      ...entries.filter((e) => !running(e) && !waiting(e)),
      ...entries.filter(running),
      ...entries.filter(waiting)
    ]
  }, [entries])

  /**
   * Follow the tail when a **row is added**, synchronously with the commit that
   * added it.
   *
   * The ResizeObserver above is still the general mechanism and still earns its
   * place — it is the only thing that catches growth which adds no row, which is
   * every frame of a streaming answer. What it is not is *guaranteed*: it
   * delivers on its own schedule, after layout, and a send whose row lands in a
   * frame where the observation does not fire leaves the message you just typed
   * below the fold. That was reported and I could not reproduce it in a real
   * engine — the observer fires in every layout I could build, wrapper rows,
   * zoom and all — so rather than keep guessing at the trigger this stops the
   * question mattering: a new row is scrolled to as part of the same commit,
   * with nothing to be delivered late.
   *
   * `useLayoutEffect`, not `useEffect`: it runs after the DOM is written and
   * before paint, so reading `scrollHeight` here forces a fresh layout and the
   * jump is never one frame behind.
   *
   * Guarded by `pinned` exactly as the observer is, so none of this yanks a
   * reader who has scrolled up.
   */
  const lastRowId = rows.length > 0 ? rows[rows.length - 1].id : null

  /**
   * No rows until this chat has been on screen once.
   *
   * Every chat opens at launch and stays mounted, which is right for the process
   * behind it and wrong for its log: building 300 rows of markdown for each chat
   * nobody is looking at was most of the two or three seconds the window spent
   * unresponsive after appearing. Set during render rather than in an effect so the
   * first frame of the chat already has them. The chat's data is unaffected; only
   * the DOM waits.
   */
  const seen = React.useRef(visible)
  if (visible) seen.current = true
  const drawn = seen.current ? rows : NO_ROWS
  React.useLayoutEffect(() => {
    const el = logRef.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [lastRowId, rows.length])

  /**
   * The messages a revert can be aimed at, newest first.
   *
   * Derived from the log rather than fetched, which is also the honest boundary:
   * the picker reaches exactly as far back as the conversation is loaded, and
   * `load earlier` widens it.
   *
   * Two filters carry weight. Only a row that knows its transcript uuid is a
   * target: a settled row has it as its id's first segment, and an interrupted
   * turn's row, which is never settled and keeps its optimistic `you:<turn>` id,
   * has it as `transcriptUuid` once main has stepped over the turn's bytes. A
   * message still running has neither, so there is nothing to aim the CLI at yet.
   * And the rows are deduped by uuid because one send can produce several text
   * blocks (an attachment forces a block array, a split-send writes two lines):
   * they are one message and must read as one row, or reverting "the last
   * message" would offer half of it.
   */
  const revertTargets = React.useMemo(() => {
    const seen = new Set<string>()
    const out: { id: string; uuid: string; at: number; text: string }[] = []
    for (const e of entries) {
      // An interjected message opened no turn, so the CLI has nothing to rewind
      // to there (see `interjected` in shared/types).
      if (e.role !== 'you' || e.kind !== 'text' || e.interjected) continue
      const uuid = e.id.includes('#') ? e.id.slice(0, e.id.indexOf('#')) : e.transcriptUuid
      if (!uuid || seen.has(uuid)) continue
      seen.add(uuid)
      out.push({ id: e.id.includes('#') ? e.id : uuid, uuid, at: e.at, text: e.md })
    }
    return out.reverse()
  }, [entries])

  /**
   * The conversation's turns, oldest first — what the outline rail lists.
   *
   * Built off the same two filters `revertTargets` argues for (settled rows
   * only, deduped by transcript uuid, because one send can write several text
   * blocks) but *not* derived from it: an outline is a reading aid and wants
   * every turn including the one still running, where a revert target has to be
   * something the CLI can actually be aimed at. The optimistic `you:<turn>` row
   * of a live turn belongs in the first list and not the second.
   */
  const outlineTurns = React.useMemo(() => {
    const seen = new Set<string>()
    const out: { id: string; at: number; text: string; turn: number }[] = []
    for (const e of entries) {
      // One entry per turn, and an interjected message rides a turn someone
      // else's message opened.
      if (e.role !== 'you' || e.kind !== 'text' || e.interjected) continue
      const key = e.id.includes('#') ? e.id.slice(0, e.id.indexOf('#')) : e.id
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ id: e.id, at: e.at, text: e.md, turn: e.turn })
    }
    return out
  }, [entries])

  /** What each turn's clock settled on, so the rail can report it. */
  const turnClocks = React.useMemo(() => {
    const byTurn = new Map<number, { durationMs?: number; tokens?: number }>()
    for (const e of entries) {
      if (e.kind !== 'turn') continue
      byTurn.set(e.turn, { durationMs: e.durationMs, tokens: e.tokens?.output })
    }
    return byTurn
  }, [entries])

  /**
   * The agents the band lists: everything still running, plus whatever the
   * latest turn launched and has finished.
   *
   * "Latest turn" is the turn of the newest message you sent — so a finished
   * agent leaves the band exactly when you send the next message, and stays
   * until then as the record of what that turn dispatched. A background agent
   * outlives its turn by design and stays for as long as it runs, which is the
   * case the band exists for: it is the only thing on screen saying work is
   * happening forty rows above the fold.
   *
   * Your message, not the newest clock, which is what this used to read and was
   * the same thing until main started opening the turns the CLI runs by itself.
   * A background agent's report is answered in one (see ChatService.openCliTurn)
   * the moment the agent finishes — so the newest clock was that turn's, and the
   * agent left the band at the very instant its ✓ should have appeared. A
   * queued message has not been sent yet and does not count; a conversation
   * with no message at all falls back to the clock, as before.
   *
   * The highest turn number rather than the last row: a settle re-appends its
   * turn's rows at the end of the list, so the last `you` row can belong to the
   * turn *before* the one that is running. Turn numbers only ever grow.
   */
  const bandTurn = React.useMemo(() => {
    let sent = -1
    let clocked = -1
    for (const e of entries) {
      if (e.kind === 'text' && e.role === 'you' && !e.queued) sent = Math.max(sent, e.turn)
      else if (e.kind === 'turn') clocked = Math.max(clocked, e.turn)
    }
    return sent >= 0 ? sent : clocked
  }, [entries])
  const bandHidden = chat?.bandHidden
  const bandAgents = React.useMemo(
    () =>
      entries.filter(
        (e): e is TaskEntry =>
          e.kind === 'task' && (!!e.running || e.turn === bandTurn) && !bandHidden?.[e.toolUseId]
      ),
    [entries, bandTurn, bandHidden]
  )
  /**
   * The shells band, on the agents band's rule exactly: everything still
   * running, plus whatever the latest turn started. A background command is the
   * other thing that outlives its turn and ends up forty rows up, still going.
   */
  const bandShells = React.useMemo(
    () =>
      entries.filter(
        (e): e is ShellEntry =>
          e.kind === 'shell' && (e.running || e.turn === bandTurn) && !bandHidden?.[e.toolUseId]
      ),
    [entries, bandTurn, bandHidden]
  )
  const bandsFolded = useStore((s) => s.bandsFolded)
  const toggleBandFolded = useStore((s) => s.toggleBandFolded)
  const dismissQuestion = useStore((s) => s.dismissQuestion)
  const hideBandRow = useStore((s) => s.hideBandRow)
  const selectSession = useStore((s) => s.select)

  /**
   * The question row a jump from the band just landed on, lit for a moment so
   * the eye finds it among the rows around it. A plain timeout and a static
   * ring rather than an animation: the log holds thousands of rows, and this
   * is one of them for a second and a half.
   */
  const [flashRow, setFlashRow] = React.useState<string | null>(null)
  React.useEffect(() => {
    if (!flashRow) return
    const t = setTimeout(() => setFlashRow(null), 1600)
    return () => clearTimeout(t)
  }, [flashRow])

  /**
   * Go to a question from the band: the row, lit, with the composer focused so
   * the answer is typed straight after reading the context around it. A card
   * is the last row of the log and brings its own fields, so that one only
   * scrolls to the bottom and leaves the focus to the card.
   */
  const jumpToQuestion = React.useCallback(
    (q: OpenQuestion): void => {
      if (!q.rowId) {
        stickToBottom()
        return
      }
      jumpToRow(q.rowId)
      setFlashRow(q.rowId)
      inputRef.current?.focus({ preventScroll: true })
    },
    [jumpToRow, stickToBottom]
  )

  /**
   * Agents launched together, and chats sent to together, as `{ index, size }`
   * by row id.
   *
   * One assistant message that calls `Task` three times is one decision, and
   * draws as one group (see TaskRow); three `send_to_chat` calls in one message
   * are the same decision made to chats (see SentRow). A group is one kind: an
   * agent and a chat sent to by the same message are two boxes. The message is
   * the id's first segment —
   * `<message id>#tool_use#<n>`, `textBlockId`'s spelling — and the run has to
   * be *adjacent* in draw order, which it is: a message's tool_use blocks are
   * mapped back to back, and a subagent's own work never lands in this list.
   */
  const agentGroups = React.useMemo(() => {
    const out = new Map<string, { index: number; size: number }>()
    // An optimistic or synthetic id has no `#`, and is then its own message.
    const msg = (id: string): string => (id.includes('#') ? id.slice(0, id.indexOf('#')) : id)
    let run: string[] = []
    let runKind: ChatEntry['kind'] | null = null
    const flush = (): void => {
      run.forEach((id, index) => out.set(id, { index, size: run.length }))
      run = []
    }
    for (const e of rows) {
      const grouped = e.kind === 'task' || e.kind === 'sent'
      if (grouped && run.length > 0 && runKind === e.kind && msg(run[0]) === msg(e.id)) run.push(e.id)
      else {
        flush()
        if (grouped) {
          run.push(e.id)
          runKind = e.kind
        }
      }
    }
    flush()
    return out
  }, [rows])

  /**
   * The newest message this chat sent each other chat, by row id: the one `sent`
   * row per target that shows what that chat is doing now. Walked in turn order
   * rather than list order, because a settle re-appends its turn's rows at the
   * end of the list. A refused send is skipped, so the row before it keeps the
   * reading.
   */
  const latestSends = React.useMemo(() => {
    const byChat = new Map<string, { id: string; turn: number }>()
    for (const e of entries) {
      if (e.kind !== 'sent' || !e.chat || e.status === 'error' || e.status === 'cancelled') continue
      const seen = byChat.get(e.chat)
      if (!seen || e.turn >= seen.turn) byChat.set(e.chat, { id: e.id, turn: e.turn })
    }
    return new Set([...byChat.values()].map((x) => x.id))
  }, [entries])

  /**
   * The chat this one is working for right now: the sender of the brief that
   * opened its newest turn, while that turn runs. What the header says, so a
   * chat busy with something nobody typed into it says whose work it is.
   */
  const ownActivity = useStore((s) => s.activity[session.id])
  const briefSender = React.useMemo(() => {
    let top: ChatEntry | null = null
    for (const e of entries) {
      if (e.kind === 'text' && e.role === 'you' && !e.queued && (!top || e.turn >= top.turn)) top = e
    }
    return top?.kind === 'text' && top.relay ? top.relay.chat : null
  }, [entries])
  const workingFor = ownActivity === 'working' || ownActivity === 'waiting' ? briefSender : null

  /** How many agents each turn launched, for the outline's meta line. */
  const turnAgents = React.useMemo(() => {
    const byTurn = new Map<number, number>()
    for (const e of entries) if (e.kind === 'task') byTurn.set(e.turn, (byTurn.get(e.turn) ?? 0) + 1)
    return byTurn
  }, [entries])

  const matcher = React.useMemo(() => (find ? matcherFor(find) : null), [find])

  /**
   * The ids of the rows the term appears in, in log order.
   *
   * Computed over `entries` rather than `rows` on purpose: what `rows` hoists
   * is the running clock, which has no text to match, and a message still
   * queued behind it — which is the newest thing you have typed and is at the
   * bottom of the log under either order. So stepping through hits walks them
   * in the order they were written, which is the order that reads.
   */
  const hits = React.useMemo(() => {
    if (!matcher) return []
    return entries.filter((e) => matcher.test(searchTextOf(e))).map((e) => e.id)
  }, [entries, matcher])

  // The position is clamped rather than reset: typing another character usually
  // narrows the same hit list, and jumping back to the first match on every
  // keystroke is what makes a find bar feel like it is fighting you.
  const at = hits.length === 0 ? 0 : Math.min(find?.at ?? 0, hits.length - 1)
  const activeHit = hits[at] ?? null

  const stepFind = React.useCallback(
    (back: boolean) => {
      setFind((f) => {
        if (!f || hits.length === 0) return f
        const next = (at + (back ? -1 : 1) + hits.length) % hits.length
        return { ...f, at: next }
      })
    },
    [at, hits.length]
  )

  const openFind = React.useCallback(() => {
    // Reopening keeps the term, as a browser's find does — and selects it, so
    // the next keystroke replaces it and Enter alone steps through what is
    // already there.
    setFind((f) => f ?? { term: '', caseSensitive: false, at: 0 })
    // After the bar exists: the input mounts on this render.
    requestAnimationFrame(() => findInputRef.current?.select())
  }, [])

  const closeFind = React.useCallback(() => {
    setFind(null)
    inputRef.current?.focus()
  }, [])

  /**
   * Ctrl+F / Ctrl+Shift+F opens the find bar, the terminal's chord exactly.
   *
   * On the view root in the **capture** phase, and scoped to the visible chat.
   * Capture, because the composer is a textarea that would otherwise see the key
   * first and Chromium would open its own find; scoped, because every chat that
   * has ever been opened stays mounted behind this one (see TerminalHost), and a
   * bubbling handler on all of them would open several bars at once.
   */
  React.useEffect(() => {
    if (!visible) return
    const el = rootRef.current
    if (!el) return
    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.altKey || e.key.toLowerCase() !== 'f') return
      e.preventDefault()
      e.stopPropagation()
      openFind()
    }
    el.addEventListener('keydown', onKey, true)
    return () => el.removeEventListener('keydown', onKey, true)
  }, [visible, openFind])

  /**
   * Bring the current hit into view.
   *
   * `block: 'center'` rather than `nearest`: a match at the very bottom of the
   * scroller is legible but gives no context, and the row above it is usually
   * what says which conversation you are in.
   *
   * It also drops the tail pin. Scrolling away to read a hit is exactly the
   * gesture `pinned` exists to respect, and leaving it set means the next
   * streamed token yanks you back to the bottom mid-read.
   */
  React.useEffect(() => {
    if (!activeHit) return
    const log = logRef.current
    if (log) measureRows(log)
    const el = log?.querySelector(`[data-row="${CSS.escape(activeHit)}"]`)
    if (!el) return
    pinned.current = false
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [activeHit])

  const revert = async (entryId: string): Promise<void> => {
    setRewind({ busy: true })
    const r = await rewindChat(session.id, entryId)
    if (!r.ok) {
      setRewind({ busy: false, error: r.message ?? 'the conversation could not be reverted' })
      return
    }
    // Only into an empty box. The rule that Esc must never destroy a half-written
    // prompt is not about Esc — it is about that text being the one unrecoverable
    // thing in this window — and a revert reached *by pressing Esc twice* is
    // exactly where it would otherwise get eaten.
    if (r.prefill) setDraft((d) => (d.trim() ? d : r.prefill ?? ''))
    // A revert that came back with a message still worked, it just did not get all
    // the way: the CLI pops one message per call, so a refusal partway leaves the
    // newest few off and the rest on. The log is re-derived either way and is
    // telling the truth, but closing the picker on that would leave the user
    // believing their pick landed — so it stays up, says what stopped it, and the
    // list under it is already the new one.
    if (r.message) {
      setRewind({ busy: false, error: `reverted ${r.removed} — ${r.message}` })
      return
    }
    setRewind(null)
    pinned.current = true
    inputRef.current?.focus()
  }

  // The agent opened *from the log*, which is the root of the panel's path — a
  // nested one drilled into lives in a sub-log and has no card out here. A
  // primitive, so drilling deeper does not rebuild `handlers` and re-render the
  // whole log for a change it does not show.
  const rootAgent = agentStack[0] ?? null

  // Memoised because `LogRow` is memoised: a new handlers object every render
  // would defeat it, and defeating it is what made a streaming turn re-render
  // every row in the log for every token that arrived.
  const handlers: LogHandlers = React.useMemo(
    () => ({
      onExpand: (id: string) => void loadBody(session.id, id),
      onExpandTask: (toolUseId: string, agentId: string | null) =>
        void loadSubagent(session.id, toolUseId, agentId),
      onOpenAgent: openAgent,
      openAgent: rootAgent,
      bodies: chat?.bodies ?? {},
      images: chat?.images ?? {},
      onImage: (imageId: string) => void loadImage(session.id, imageId),
      onRetry: () => void openChat(project.id, session.id, true),
      outputFile: (seen: string) => outputFileFrom(outputFolder, seen),
      onOpenOutput: openOutputFile,
      onPreviewOutput: previewOutput,
      onPeekChat: openPeek,
      peekChat,
      onGoToChat: selectSession,
      onSendNow: (id: string) => void sendQueuedNow(session.id, id),
      chatModel: chat?.model ?? null
    }),
    [
      sendQueuedNow,
      chat?.model,
      openPeek,
      peekChat,
      selectSession,
      outputFolder,
      openOutputFile,
      previewOutput,
      chat?.bodies,
      chat?.images,
      loadBody,
      loadImage,
      loadSubagent,
      openAgent,
      rootAgent,
      openChat,
      project.id,
      session.id
    ]
  )

  /**
   * The typeahead's rows, computed here rather than inside the component that
   * draws them: the keyboard has to move a selection through the same list the
   * mouse clicks, and two copies of the filter would disagree the moment either
   * one grew a rule.
   */
  const menuRows = React.useMemo(
    () => (menu ? typeaheadRows(menu, chat?.commands ?? [], tree) : []),
    [menu, chat?.commands, tree]
  )

  /**
   * Does Enter send rather than complete?
   *
   * True exactly when the highlighted `/` row is already what is in the box, to
   * the letter. One computation, read by the key handler *and* by the menu's
   * footer, so what the hint promises and what the key does cannot drift — and
   * the footer changing to `⏎ send` on the last character of `/clear` is what
   * teaches the exception at the one moment it is ambiguous.
   */
  const enterSends = React.useMemo(() => {
    if (menu?.kind !== 'slash' || pick === null) return false
    return menuRows[pick]?.name.toLowerCase() === draft.trim().toLowerCase()
  }, [menu?.kind, pick, menuRows, draft])

  // A new query is a new list, so the highlight starts over — at the top for
  // `/` and nowhere for `@`. Without this, a narrowing filter leaves you
  // pointing at whatever now sits at that index, which after two more
  // characters is a different command with the same row number.
  React.useEffect(() => {
    setPick(menu?.kind === 'slash' ? 0 : null)
  }, [menu?.kind, menu?.query])

  /**
   * Opening the command menu is the moment to go and look at the disk again.
   *
   * Claude Code only tells us what `/` can expand in a `system/init`, and it only
   * emits one at the first turn of a process — so a chat opened before you wrote
   * a skill offers a list that predates it, even though the CLI itself would run
   * it (see ChatService.refreshCommands, which is also where the throttle lives).
   * Keyed on the *kind* and not the query, so this is once per open rather than
   * once per keystroke, and no state here waits on it: the answer lands as a
   * `meta` event and the rows below re-derive.
   */
  React.useEffect(() => {
    if (menu?.kind !== 'slash') return
    window.vivarium.chatRefreshCommands(session.id)
  }, [menu?.kind, session.id])

  const addFiles = async (files: FileList | File[]): Promise<void> => {
    const next: PendingChip[] = []
    for (const f of Array.from(files)) {
      const hostPath = window.vivarium.pathForFile(f)
      next.push(await routeFile(f, hostPath, tree, host))
    }
    setChips((c) => [...c, ...next])
  }

  const send = (mode: ChatSendMode): void => {
    const text = draft.trim()
    // A refusal cannot be sent — it is the same chip in a failed state, carrying
    // its reason, attached to the thing that caused it rather than to a toast
    // that disappears while you are reading it.
    const ready = chips.flatMap((c) => (c.ok ? [c.attachment] : []))
    if (!text && ready.length === 0) return
    const sentDraft = draft
    const sentChips = chips
    setDraft('')
    setChips([])
    setMenu(null)
    // Jump now *and* re-arm the pin: the row for this message arrives an IPC
    // round trip later, so this scrolls the composer's own reflow into place and
    // the layout effect above catches the row when it lands.
    stickToBottom()
    void sendChat(session.id, text, ready, mode).then((ok) => {
      // The process was gone — nothing was written and no row will ever appear
      // for it. Clearing the box optimistically is right (the send all but always
      // works, and a box that empties on Enter is the whole feel of a composer),
      // but *keeping* it cleared here would silently eat the message.
      if (ok) return
      setDraft((d) => (d ? d : sentDraft))
      setChips((c) => (c.length ? c : sentChips))
    })
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (menu && menuRows.length > 0) {
      const move = (d: number): void => {
        e.preventDefault()
        setPick((p) =>
          p === null ? (d > 0 ? 0 : menuRows.length - 1) : (p + d + menuRows.length) % menuRows.length
        )
      }
      if (e.key === 'ArrowDown') return move(1)
      if (e.key === 'ArrowUp') return move(-1)
      if (e.key === 'Tab') {
        e.preventDefault()
        if (e.shiftKey) return move(-1)
        // One press takes the highlighted row. The old two-press dance (first
        // press highlights, second takes) only existed because `/` opened with
        // nothing highlighted, and it still applies to `@`, which does.
        if (pick === null) return setPick(0)
        const row = menuRows[pick]
        if (row) return acceptRow(row)
        return
      }
      // Enter completes the highlighted row, except where `enterSends` says
      // there is nothing left to complete.
      if (e.key === 'Enter' && !e.shiftKey && pick !== null && !enterSends) {
        // A `meta` event can re-derive the rows under a keystroke (the disk
        // scan that opening the menu kicks off lands whenever it lands), so the
        // index is checked against the list rather than trusted.
        const row = menuRows[pick]
        if (row) {
          e.preventDefault()
          return acceptRow(row)
        }
      }
      if (e.key === 'Escape') {
        // preventDefault, so the window-level Esc does not read a dismissed
        // menu as "interrupt the turn".
        e.preventDefault()
        setMenu(null)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send(e.ctrlKey || e.metaKey ? otherSend : busySend)
    }
  }

  const acceptRow = (row: TypeaheadRow): void => {
    if (row.node) pickNode(row.node)
    else pickCommand(row.name)
  }

  // Esc keeps the single meaning it has everywhere else in the app: stop this
  // turn. With nothing running it is a no-op, and it must never clear the draft —
  // a stray Esc destroying a half-written prompt is the only genuinely
  // unrecoverable outcome in this area.
  //
  // It listens on the **window**, not on the chat container, and that is the fix
  // rather than a preference: React delivers keydown by bubbling from the focused
  // element, and this view spends most of its life with focus on `document.body`
  // — every click on the log, on a tool card's body, on the scrollbar, and the
  // whole time after a send lands and blurs nothing. Those events never enter the
  // container's subtree at all, so the handler that lived there fired only while
  // the caret was in the composer, which reads as "esc does nothing".
  //
  // Guarded twice over: only the visible view (one chat is mounted per opened
  // session, all but one hidden), and never while a dialog or a context menu is
  // up, where Esc means dismiss and the owner of that surface handles it.
  //
  // The zoom chords ride along on the same listener, for the same reason: the
  // composer is the only focused element most of the time, and a chord bound to
  // the container would be dead everywhere else in the window.
  //
  // **Esc Esc opens the revert picker, and the first Esc keeps its meaning.** That
  // ordering is not a compromise, it is the requirement: the pair is typed while a
  // turn is running as often as not, so a first press that waited to find out
  // whether a second was coming would make "stop" feel broken for half a second
  // exactly when it matters. So the first press interrupts, always, and the second
  // opens the picker on top of a turn that is already stopping — which is what the
  // CLI does too. `defaultPrevented` above then does the rest for free: the
  // composer's typeahead Escape preventDefaults, so dismissing a menu neither
  // interrupts nor counts toward the pair.
  React.useEffect(() => {
    if (!visible) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return
      const s = useStore.getState()
      if (s.dialog || s.contextMenu) return
      // Ctrl +/-/0 — the chords TerminalView already binds. The two panes of
      // this app must not disagree about how you make the text bigger.
      if (e.ctrlKey && !e.altKey && !e.metaKey) {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault()
          return s.zoomChat(1)
        }
        if (e.key === '-' || e.key === '_') {
          e.preventDefault()
          return s.zoomChat(-1)
        }
        if (e.key === '0') {
          e.preventDefault()
          return s.resetChatZoom()
        }
      }
      if (e.key !== 'Escape') return
      // The picker owns Esc while it is up — dismiss, and never also interrupt or
      // re-arm the pair. It is a chat-local overlay rather than a store dialog, so
      // the `s.dialog` guard above cannot do this for it.
      if (rewind) {
        escAt.current = 0
        setRewind(null)
        return
      }
      const now = Date.now()
      const again = now - escAt.current < DOUBLE_ESC_MS
      // Zeroed on the second press rather than re-stamped, or a third Esc would
      // pair with the second and re-open what it just closed.
      escAt.current = again ? 0 : now
      if (again) {
        setRewind({ busy: false })
        return
      }
      void interruptChat(session.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, interruptChat, session.id, rewind])

  const onDraft = (v: string, caret: number): void => {
    setDraft(v)
    // `/` opens only when it is the composer's first character — the sole
    // position the CLI expands one — so the menu can never offer a completion
    // that would be sent as prose.
    if (v.startsWith('/') && caret <= v.length && !v.slice(0, caret).includes(' ')) {
      setMenu({ kind: 'slash', query: v.slice(1, caret) })
      return
    }
    const before = v.slice(0, caret)
    const at = before.lastIndexOf('@')
    if (at >= 0 && !/\s/.test(before.slice(at + 1))) {
      setMenu({ kind: 'at', query: before.slice(at + 1) })
      return
    }
    setMenu(null)
  }

  const pickCommand = (name: string): void => {
    setDraft(`${name} `)
    setMenu(null)
    setPick(null)
    inputRef.current?.focus()
  }

  const pickNode = (node: MountNode): void => {
    setChips((c) => [...c, chipForNode(node)])
    // The `@` token itself is dropped — you picked from the tree and never have
    // to see either kind of path.
    const caret = inputRef.current?.selectionStart ?? draft.length
    const before = draft.slice(0, caret)
    const at = before.lastIndexOf('@')
    setDraft(at >= 0 ? before.slice(0, at) + draft.slice(caret) : draft)
    setMenu(null)
    setPick(null)
    inputRef.current?.focus()
  }

  /**
   * The leading `/command` when it is one the CLI actually has — what the
   * composer tints. Checked against `chat.commands` rather than against a
   * pattern, so a typo stays plain text and the highlight means "this will
   * expand", not "this begins with a slash".
   */
  const commandToken = React.useMemo(() => {
    if (!draft.startsWith('/')) return null
    const token = /^\/\S*/.exec(draft)?.[0] ?? ''
    const name = token.slice(1).toLowerCase()
    if (!name) return null
    const known = (chat?.commands ?? []).some(
      (c) => c.replace(/^\//, '').toLowerCase() === name
    )
    return known ? token : null
  }, [draft, chat?.commands])

  // The twin follows the box it sits under on `scroll`, which covers scrolling
  // but not *arriving* scrolled: it mounts at 0, and a draft can land already
  // past the fold — paste a long message that happens to start with `/clear`
  // and the caret is at the end of it. That used to misplace a tint by a few
  // lines; now that the twin paints the glyphs themselves it would show the top
  // of the message while the box is looking at the bottom. Layout, not effect,
  // so the correction is never on screen for a frame.
  React.useLayoutEffect(() => {
    if (overlayRef.current && inputRef.current) {
      overlayRef.current.scrollTop = inputRef.current.scrollTop
    }
  }, [draft, commandToken])

  const openModelMenu = async (): Promise<void> => {
    const opening = !modelMenu
    setModelMenu(opening)
    if (!opening) return
    // Asked again on every open, rather than once and kept.
    //
    // The first answer for a chat whose process has not finished spawning is the
    // hardcoded fallback list — four bare aliases with no generation on them —
    // and caching *that* pinned a menu with no Opus 5 in it for the life of the
    // view, on exactly the sessions most likely to hit it: the ones in a project
    // you have just created. Main caches the real answer per project, so a
    // re-ask costs an IPC round trip and no docker call once one has landed.
    //
    // The previous list stays on screen while this resolves, so re-opening never
    // flashes an empty menu.
    setModels(await window.vivarium.chatModels(session.id))
  }

  return (
    <div
      ref={rootRef}
      // The scope for every chat rule in GLOBAL_CSS — the control radius and the
      // scrollbar. It is a class rather than a wrapper selector so the rules die
      // with this subtree and can never reach the slate chrome around it.
      className="vchat"
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragOver(false)
        if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files)
      }}
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        background: CHAT.bg,
        color: CHAT.text,
        // **The whole window is mono, and it is set once, here.** `body` is IBM
        // Plex Sans and everything inherits from it, so one declaration on the
        // root turns the log, the markdown, the composer and every control mono
        // at once — including the textarea, which `input,button,textarea{font-
        // family:inherit}` in GLOBAL_CSS already wires to its parent. The
        // explicit `fontFamily: MONO` further down are now saying again what
        // this says; they are left alone rather than swept, because each of them
        // is also what stops a *future* wrapper from quietly restyling a chip.
        fontFamily: MONO,
        // Hidden rather than unmounted, like a terminal — but for a weaker
        // reason: nothing in a chat is unrecoverable, so terminals *must* stay
        // mounted while a chat merely *may*. What it buys is scroll position,
        // which cards are expanded, and the draft.
        //
        // `contentVisibility` is what makes that cheap, and it is chat-only.
        // `visibility` alone keeps a hidden chat fully laid out, so every hidden
        // chat paid for each resize step and each style change as if it were on
        // screen. A terminal cannot do this: it has to keep measuring to fit.
        visibility: visible ? 'visible' : 'hidden',
        contentVisibility: visible ? 'visible' : 'hidden',
        outline: dragOver ? `1px dashed ${CHAT.you}` : 'none'
      }}
    >
      <Header
        session={session}
        project={project}
        workingFor={workingFor}
        onGoToChat={selectSession}
        model={chat?.model ?? null}
        context={chat?.context ?? null}
        live={!!chat?.open && !elsewhere}
        onModelClick={() => {
          // The window holding it decides what it runs on (see ChatService.setModel).
          if (!elsewhere) void openModelMenu()
        }}
        onCloseModelMenu={() => setModelMenu(false)}
        modelMenu={modelMenu}
        models={models}
        effort={chat?.effort ?? DEFAULT_EFFORT}
        onPickModel={(m) => {
          setModelMenu(false)
          void setChatModel(session.id, m)
        }}
        onPickEffort={(e) => {
          // The menu stays open. Picking an effort is a second decision about
          // the same thing, routinely made right after the model — and on a live
          // chat it sends a `/effort` turn, so closing would hide the one row
          // that says it happened.
          void setChatEffort(session.id, e)
        }}
      />

      {/* Not a gutter row: the gutter is a timeline and a failed read is not an
          event in time. The chat stays usable — the process spawns fine, only the
          history is missing — so this is a banner, and it clears on a successful
          read rather than on a dismiss. */}
      {chat?.historyError && (
        <div
          style={{
            flex: 'none',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '8px 20px',
            background: CHAT.card,
            borderBottom: `1px solid ${CHAT.borderSoft}`,
            fontSize: 12.5,
            color: CHAT.dim
          }}
        >
          <span>Could not read this conversation’s history — {chat.historyError}</span>
          <button
            onClick={() => void openChat(project.id, session.id, true)}
            style={{
              fontFamily: MONO,
              fontSize: 11.5,
              border: `1px solid ${CHAT.border}`,
              background: 'transparent',
              color: CHAT.dim2,
              padding: '2px 10px',
              cursor: 'pointer'
            }}
          >
            retry
          </button>
        </div>
      )}

      {find && (
        <ChatFindBar
          query={find}
          inputRef={findInputRef}
          hits={hits.length}
          at={at}
          /* Tool bodies are clipped on the way out of main and fetched on
             expand, so a match inside an unexpanded one is genuinely not
             searchable — the bar says so rather than quietly missing it. */
          clipped={entries.some((e) => e.kind === 'tool' && e.body.truncated)}
          earlier={chat ? Math.max(0, chat.total - entries.length) : 0}
          onLoadEarlier={() => void loadEarlier(session.id)}
          onTerm={(term) => setFind((f) => (f ? { ...f, term, at: 0 } : f))}
          onToggleCase={() =>
            setFind((f) => (f ? { ...f, caseSensitive: !f.caseSensitive, at: 0 } : f))
          }
          onStep={stepFind}
          onClose={closeFind}
        />
      )}

      {/* Pinned above the log, not in it: an open question is something you
          owe, and it has to be on screen however far the run has scrolled on
          since it was asked. Gone when nothing is open. Zoomed and on EDGE like
          the two columns, so it lines up with the log under it. */}
      {chat && chat.questions.length > 0 && (
        <div style={{ flex: 'none', zoom, padding: `10px ${EDGE}px 0` }}>
          <OpenQuestionsBand
            questions={chat.questions}
            folded={bandsFolded.questions}
            onFold={() => toggleBandFolded('questions')}
            onJump={jumpToQuestion}
            onDismiss={(id) => dismissQuestion(session.id, id)}
          />
        </div>
      )}

      {/* The log and the outline rail sit in a row inside the column, so the
          rail takes width from the log rather than floating over the messages it
          is an index of. `minHeight: 0` because a flex child's default
          `min-height: auto` refuses to shrink below its content, which in a
          scroller means the composer gets pushed off the bottom of the window. */}
      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
      {/* The scroller and the jump control, in a box of their own so the control
          is centred over the *log* rather than over the log plus the outline
          rail. It cannot live inside the scroller: an absolutely positioned
          child of a scroll container still scrolls with the content, and this
          one has to stay put.

          **`minWidth: 0` is what keeps the log the width of the window**, and it
          is not optional here. A flex item's `min-width: auto` is its content's
          minimum size, and this box is the one link in the chain that is not
          itself a scroller — the log below *is* one, so its own automatic minimum
          is zero and the row above it used to hold this box's job. Without it the
          widest unbreakable thing in the conversation (a `white-space: pre` diff
          row, a long line in a fenced block) became the floor for this box, the
          log stretched to match, and every paragraph in the window then wrapped
          at a column wider than the window — text cut off at the right edge with
          nothing to scroll, because the overflow is up here where nothing
          scrolls, not inside the log. */}
      <div style={{ flex: 1, display: 'flex', minWidth: 0, minHeight: 0, position: 'relative' }}>
      <div
        ref={logRef}
        className="vchat-scroll vchat-log"
        onScroll={(e) => {
          const el = e.currentTarget
          const gap = el.scrollHeight - el.scrollTop - el.clientHeight
          // **Any move up off the bottom drops the pin, however small.** The
          // 40px is only how close you must come back to re-arm it. Read as
          // "within 40px is still pinned", a slow wheel or touchpad scroll spent
          // several events inside that zone, and every resize in the meantime
          // (a streaming row, an off-screen row getting its real height) put the
          // log straight back on the bottom, so it could only be left by
          // scrolling fast enough to clear 40px in one event. `gap >= 1` keeps a
          // clamp from counting: content shrinking under a pinned log lowers
          // `scrollTop` too, but leaves it on the bottom.
          const up = el.scrollTop < lastTop.current - 0.5 && gap >= 1
          lastTop.current = el.scrollTop
          const tail = !up && gap < 40
          pinned.current = tail
          // The same 40px, deliberately: the control means "tail-follow is off",
          // so it has to appear at the instant following stops and not a pixel
          // either side of it. A second threshold would make it lie for the gap
          // between them.
          setAtTail((v) => (v === tail ? v : tail))
        }}
        // Ctrl+C and the menu's Copy answer with the *markdown*, not the text
        // the log rendered — see `selectionMarkdown`. Returning null there
        // means it had nothing better than the default, so the event is left
        // alone rather than re-implemented.
        onCopy={(e) => {
          const md = selectionMarkdown(e.currentTarget)
          if (md === null) return
          e.preventDefault()
          e.clipboardData.setData('text/plain', md)
        }}
        // The one place the zoom chords are written down. Same argument as the
        // terminal's menu, which is where Ctrl+F and Ctrl+± are taught: a chord
        // nothing on screen mentions may as well not exist.
        onContextMenu={(e) => {
          e.preventDefault()
          const z = useStore.getState()
          const selection = window.getSelection()?.toString() ?? ''
          const copyText = selectionMarkdown(e.currentTarget) ?? selection
          z.openContextMenu(e.clientX, e.clientY, [
            {
              label: 'Copy',
              icon: <Copy size={14} />,
              hint: 'Ctrl+C',
              disabled: !selection,
              onSelect: () => void window.vivarium.clipboardWriteText(copyText)
            },
            { label: '---' },
            {
              label: 'Find…',
              icon: <Search size={14} />,
              hint: 'Ctrl+F',
              onSelect: () => openFind()
            },
            {
              // Judged by what is *on screen*: the agent panel takes the
              // outline's slot, so an outline that is on underneath it is not
              // showing, and the item says Show and brings it back.
              label: outline && agentStack.length === 0 && !outputOpen ? 'Hide outline' : 'Show outline',
              icon: <PanelToggle size={14} />,
              disabled: outlineTurns.length === 0,
              onSelect: () => {
                if (agentStack.length > 0 || outputOpen) {
                  setAgentStack([])
                  useStore.getState().closeOutputPanel()
                  setOutline(true)
                } else setOutline((o) => !o)
              }
            },
            { label: '---' },
            {
              label: 'Revert to a message…',
              icon: <Undo size={14} />,
              hint: 'Esc Esc',
              disabled: revertTargets.length === 0,
              onSelect: () => setRewind({ busy: false })
            },
            { label: '---' },
            { label: 'Zoom in', icon: <ZoomIn size={14} />, hint: 'Ctrl++', onSelect: () => z.zoomChat(1) },
            { label: 'Zoom out', icon: <ZoomOut size={14} />, hint: 'Ctrl+-', onSelect: () => z.zoomChat(-1) },
            {
              label: 'Reset zoom',
              icon: <Refresh size={14} />,
              hint: 'Ctrl+0',
              onSelect: () => z.resetChatZoom()
            }
          ])
        }}
        style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}
      >
        {/* The log column. The composer's carries the same zoom and the same
            EDGE, so a message and the box you answer in share both edges.

            `zoom` rather than a font size threaded through thirty components:
            the chat is a whole layout (a gutter, cards, a composer) and scaling
            only the type would leave every one of those behind at its 1×
            proportions. It sits on the *column* and not on the view root because
            a zoomed `position:absolute; inset:0` box scales its own edges, while
            the column is a plain auto-width block that fills the scroller at any
            factor. */}
        <div ref={contentRef} style={{ zoom, padding: `20px ${EDGE}px 40px` }}>
          {chat && chat.total > entries.length && (
            <button
              onClick={() => void loadEarlier(session.id)}
              style={{
                display: 'block',
                margin: '0 auto 18px',
                fontFamily: MONO,
                fontSize: 11.5,
                border: `1px solid ${CHAT.border}`,
                background: 'transparent',
                color: CHAT.dim3,
                padding: '4px 12px',
                cursor: 'pointer'
              }}
            >
              load earlier ({chat.total - entries.length})
            </button>
          )}
          {/* Every row gets a plain block wrapper carrying its id, which is what
              `scrollIntoView` and the outline both aim at. Layout-neutral: the
              column is a block container and `Line` spaces itself with padding
              rather than margins, so there is no collapsing to disturb.

              The current hit takes a rail in the `you` hue — the same left-edge
              idiom the sidebar's active item uses — rather than a second wash.
              Every match in the log is already washed, and washing one of them
              *harder* is not a difference you can find by eye; an edge is. */}
          <FindContext.Provider value={matcher}>
            {drawn.map((e) => (
              <div
                key={e.id}
                className="vchat-row"
                data-row={e.id}
                style={
                  e.id === activeHit
                    ? { borderLeft: `2px solid ${CHAT.you}`, marginLeft: -2, scrollMarginBlock: 24 }
                    : e.id === flashRow
                      ? // Inset: a row clips its own paint (see measureRows), so
                        // a ring drawn outside it would not show.
                        {
                          boxShadow: `inset 0 0 0 2px ${CHAT.hold}`,
                          borderRadius: CHAT.radiusCard,
                          scrollMarginBlock: 24
                        }
                      : undefined
                }
              >
                <LogRow
                  entry={e}
                  handlers={handlers}
                  // Only on screen. A hidden chat takes its text in a second
                  // at a time (see `useChatState`), and revealing each of those
                  // steps would re-parse the row thirty times a second for
                  // nobody; not streaming, it paints each step whole, and the
                  // reveal picks up from there when the chat is shown.
                  streaming={visible && e.id === streamingId}
                  groupIndex={agentGroups.get(e.id)?.index}
                  groupSize={agentGroups.get(e.id)?.size}
                  sub={e.kind === 'task' ? chat?.subagents[e.toolUseId] : undefined}
                  latest={latestSends.has(e.id)}
                />
              </div>
            ))}
          </FindContext.Provider>
          {entries.length === 0 && chat?.open && !elsewhere && (
            <div
              style={{
                padding: '48px 10px',
                fontSize: TYPE.prose,
                lineHeight: TYPE.proseLine,
                color: CHAT.dim3
              }}
            >
              Nothing said yet — ask something below.
            </div>
          )}
          {/* The question card. It is the last row of the conversation rather
              than a surface over it, so it scrolls with the messages it is
              asking about — see QuestionCard. Keyed on the request for the same
              reason the bar is: two `can_use_tool` requests can arrive back to
              back without passing through null, and half-ticked options carried
              into the next question are an answer nobody gave. */}
          {blocking?.kind === 'question' && (
            <QuestionCard
              key={blocking.requestId}
              questions={blocking.questions ?? []}
              onAnswer={(answer) => void answerChat(session.id, blocking.requestId, answer)}
            />
          )}
        </div>
      </div>
      {/* The log's scrollbar, over its right gutter — see ScrollRail for why it
          may not be a flex item beside the log. It is a sibling of the scroller
          rather than a child of it because an absolutely positioned child of a
          scroll container scrolls with the content, and a scrollbar has to stay
          put. Same reasoning as the jump control below. */}
      <ScrollRail logRef={logRef} contentRef={contentRef} />

      {/* Jump to latest. The log stops following the tail the moment you scroll
          away — right for reading history while a turn is still writing, but it
          left the way back as "scroll by hand until it catches", which in a long
          transcript is a long way. Shown whenever the pin is off, not only when
          something new has landed: the pin is off either way, and a control that
          appeared halfway through reading would be its own interruption.

          `stickToBottom` is the click, unchanged — this is the same gesture as
          sending a message, and re-arming the pin is the half that matters. */}
      {!atTail && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 10,
            display: 'flex',
            justifyContent: 'center',
            // The strip spans the log so the button can centre in it; only the
            // button itself may take a click, or this would swallow the text
            // selection and the context menu of the last rows underneath.
            pointerEvents: 'none'
          }}
        >
          <button
            onClick={stickToBottom}
            title="Scroll to the newest message"
            style={{
              pointerEvents: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontFamily: MONO,
              fontSize: TYPE.gutter,
              padding: '4px 12px',
              color: CHAT.dim2,
              background: CHAT.composer,
              border: `1px solid ${CHAT.borderComposer}`,
              boxShadow: '0 6px 20px -10px var(--shadow)',
              cursor: 'pointer'
            }}
          >
            <Chevron size={11} style={{ transform: 'rotate(90deg)' }} />
            latest
          </button>
        </div>
      )}
      </div>
        {agentStack.length > 0 && chat ? (
          <AgentPanel
            peek={peekChat}
            sessionId={session.id}
            path={agentStack}
            entries={entries}
            subagents={chat.subagents}
            handlers={handlers}
            zoom={zoom}
            onPath={setAgentStack}
            onJump={jumpToRow}
          />
        ) : outline && !outputOpen && (
          <Outline
            turns={outlineTurns}
            clocks={turnClocks}
            agents={turnAgents}
            activeId={activeHit}
            zoom={zoom}
            onPick={jumpToRow}
            onClose={() => setOutline(false)}
          />
        )}
      </div>

      {/* The composer region floats over the end of the log rather than sitting
          below it: the gradient is what makes the last row fade out under the box
          instead of stopping at a hard rule. */}
      <div
        style={{
          flex: 'none',
          padding: `0 ${EDGE}px 18px`,
          background: `linear-gradient(to top, ${CHAT.bg} 70%, ${CHAT.bg}00)`
        }}
      >
        <div style={{ zoom, position: 'relative' }}>
          {/* The pinned bands, widest scope to narrowest, each absent entirely
              when empty. Nothing is ever hidden by something else — letting a
              pending card displace the todo strip was rejected, because it does
              not make the buttons more visible (they are adjacent either way) and
              it costs a disappearance the user did not cause. */}
          {todos.length > 0 && <TodoStrip todos={todos} />}
          {bandAgents.length > 0 && (
            <AgentStrip
              chatModel={chat?.model ?? null}
              agents={bandAgents}
              subagents={chat?.subagents ?? {}}
              open={rootAgent}
              onOpen={openAgent}
              folded={bandsFolded.agents}
              onFold={() => toggleBandFolded('agents')}
              onHide={(id) => hideBandRow(session.id, id)}
            />
          )}
          {bandShells.length > 0 && (
            <ShellStrip
              shells={bandShells}
              open={rootAgent}
              onOpen={openAgent}
              folded={bandsFolded.shells}
              onFold={() => toggleBandFolded('shells')}
              onHide={(id) => hideBandRow(session.id, id)}
            />
          )}
          {/* A question is the one blocking card that is *not* a bar and not
              here at all — it is a row at the end of the log (see QuestionCard).
              Everything else is one line of chrome with two buttons on it, which
              a band carries better than a card in the flow would: a plan's
              approval must not scroll away behind the plan body it is about. */}
          {blocking && blocking.kind !== 'question' && (
            // Keyed on the request, so a card *replaced* rather than answered
            // starts empty. Answering unmounts the bar and takes its state with
            // it, but two `can_use_tool` requests arriving back to back never
            // pass through null — and half-ticked options carried into the next
            // question are an answer nobody gave.
            <BlockingBar
              key={blocking.requestId}
              card={blocking}
              onAnswer={(answer) => void answerChat(session.id, blocking.requestId, answer)}
            />
          )}
          {chips.length > 0 && (
            <ChipStrip
              chips={chips}
              onRemove={(id) => setChips((c) => c.filter((x) => x.id !== id))}
            />
          )}
          {menu && menuRows.length > 0 && (
            <Typeahead
              rows={menuRows}
              active={pick}
              enterSends={enterSends}
              onHover={setPick}
              onPick={acceptRow}
            />
          )}

          {elsewhere && <HeldElsewhere sessionId={session.id} kind="chat" />}

          <div
            style={{
              // Hidden rather than unmounted: the draft is local to this view, and
              // a chat that moves here should find what was being typed before.
              display: elsewhere ? 'none' : undefined,
              padding: '14px 16px 12px',
              background: CHAT.composer,
              // --border-strong at rest and --accent on focus. The box you type
              // into is the one edge in this window that is meant to be seen
              // without being looked for, which is what --border-strong is for.
              border: `1px solid ${focus ? 'var(--accent)' : CHAT.borderComposer}`,
              borderRadius: CHAT.radiusCard,
              boxShadow: '0 8px 30px -18px var(--shadow)',
              transition: 'border-color .16s'
            }}
          >
            {/* The command colour.
                A textarea holds one flat string and paints it in one flat
                colour, so colouring a *run* of it means the glyphs you can see
                have to come from somewhere else: a twin, laid out behind with
                the same metrics. While a known `/command` leads the draft the
                two swap jobs — the textarea keeps the caret, the selection,
                the scrolling and the editing but paints nothing, and the twin
                paints every glyph, the command in coral and the rest in
                exactly the `CHAT.text` the textarea itself would have used, so
                the swap is invisible.

                Three things make that safe rather than clever. The twin may
                differ from the textarea in **colour only** — a weight, size,
                family or spacing of its own moves the glyphs out from under
                the caret that is still the textarea's. The swap is scoped to
                the case that needs it, so ordinary prose is drawn by the
                textarea exactly as it always was. And the app's `::selection`
                is 32% alpha (APP_CSS), which is what keeps selected text
                readable through a band painted over glyphs that are no longer
                there. The placeholder never collides with any of this: the
                draft starts with `/`, so it is by construction not empty.

                The alternative (a contenteditable composer) buys the same
                pixel at the price of owning caret and paste behaviour by
                hand. */}
            <div style={{ position: 'relative' }}>
              {commandToken && (
                <div
                  ref={overlayRef}
                  aria-hidden
                  style={{
                    position: 'absolute',
                    inset: 0,
                    overflow: 'hidden',
                    pointerEvents: 'none',
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'break-word',
                    fontSize: TYPE.prose,
                    lineHeight: TYPE.proseLine,
                    color: CHAT.text
                  }}
                >
                  {/* Heavier as well as coloured — a slash command is the one
                      thing you can type here that the CLI executes rather than
                      reads. **Not `fontWeight`.** The twin may differ from the
                      textarea in colour only: a bold run is wider than the
                      regular run the textarea is still laying out underneath,
                      so every glyph after the command would slide out from
                      under the real caret. A text stroke is painted, not laid
                      out — the advance widths are untouched, and the weight is
                      the same weight. */}
                  <span style={{ color: CHAT.cmd, WebkitTextStroke: '.4px currentColor' }}>
                    {commandToken}
                  </span>
                  {draft.slice(commandToken.length)}
                </div>
              )}
              <textarea
                ref={inputRef}
                rows={1}
                value={draft}
                onChange={(e) => onDraft(e.target.value, e.target.selectionStart)}
                onKeyDown={onKeyDown}
                onFocus={() => setFocus(true)}
                onBlur={() => setFocus(false)}
                // The twin has to follow the box it sits under once the draft is
                // long enough to scroll, or the tint stays at the top while the
                // command it marks has moved off screen.
                onScroll={(e) => {
                  if (overlayRef.current) overlayRef.current.scrollTop = e.currentTarget.scrollTop
                }}
                onPaste={(e) => {
                  const items = Array.from(e.clipboardData.files)
                  if (items.length) {
                    e.preventDefault()
                    void addFiles(items)
                  }
                }}
                placeholder={placeholderFor(chat?.open ?? false, !!blocking, working, busySend)}
                // Chromium's spellchecker has nothing useful to say about what is
                // typed here — a prompt is paths, flags, identifiers, model ids and
                // code — so it underlined most of every message, and a red squiggle
                // is the loudest thing this window can draw. The same reasoning the
                // find bar and the output-folder field already applied
                // (`spellCheck={false}` in TerminalView and OutputPanel), and it is
                // set per field rather than once on the view root because inheriting
                // it through the tree is a rule nothing here states out loud.
                spellCheck={false}
                style={{
                  display: 'block',
                  position: 'relative',
                  width: '100%',
                  minHeight: COMPOSER_MIN_H,
                  // Height *and* the cap are both driven by the layout effect
                  // above (`fitComposer`) — the cap is a fraction of the window
                  // now, so it cannot be written here as a number. What it buys
                  // is unchanged: a 200-line paste scrolls inside the box
                  // instead of eating the log.
                  overflowY: 'auto',
                  border: 0,
                  background: 'transparent',
                  // Transparent only while the twin above is painting the text
                  // in its place. The caret is not covered by that swap — it
                  // takes its colour from `color` unless told otherwise, and a
                  // composer with no visible caret is a broken one.
                  color: commandToken ? 'transparent' : CHAT.text,
                  caretColor: CHAT.text,
                  fontSize: TYPE.prose,
                  lineHeight: TYPE.proseLine,
                  padding: 0,
                  resize: 'none',
                  outline: 'none',
                  // The find-bar precedent: a control focused for as long as it
                  // exists has no business lighting the global focus ring.
                  boxShadow: 'none'
                }}
              />
            </div>

            {/* The status line. What you are about to send under, and how to send
                it — both readings the header used to be the only home for.
                The margin is 8, not the 12 it was: the outlined bypass chip that
                led this line stood ~4px proud of its text, so its border was what
                the eye measured the gap to. With the chip gone the first ink is
                the bare model name, and 8 puts it where that border was. */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 8 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  fontFamily: MONO,
                  fontSize: TYPE.gutter,
                  color: CHAT.dim3
                }}
              >
                <span>{modelName(chat?.model ?? null)}</span>
              </div>
              <div
                style={{
                  marginLeft: 'auto',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 14
                }}
              >
                <span style={{ fontFamily: MONO, fontSize: TYPE.gutter, color: CHAT.dim4 }}>
                  {composerHint(working, busySend, draft)}
                </span>
                {/* Mirrors Enter, and the only reason it exists is that Enter is
                    invisible. Interrupt deliberately did *not* take this slot: a
                    button that changes what it does under your cursor mid-turn is
                    how you cancel a turn you meant to send. Its label does change
                    mid-turn, but only between ways of sending. */}
                <SendControl
                  canSend={canSend}
                  working={working}
                  mode={busySend}
                  command={draft.trimStart().startsWith('/')}
                  onSend={send}
                  onPickMode={(m) => {
                    setBusySend(m)
                    inputRef.current?.focus()
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* The revert picker. Still a *dialog* at the view root, and the contrast
          with the question card above is the point: this one is a detour you
          chose, it covers a conversation you are not reading right now, and its
          backdrop dismisses. A question card blocks the CLI, so it may not take
          the conversation away from you. */}
      {rewind && (
        <RewindOverlay
          targets={revertTargets}
          zoom={zoom}
          busy={rewind.busy}
          error={rewind.error}
          onPick={(id) => void revert(id)}
          onClose={() => setRewind(null)}
        />
      )}
    </div>
  )
})

/**
 * `41200` → `41.2k`, `126000` → `126k`. One decimal below 100k, none above: the
 * header reading is a *rate* you watch climb, and rounding 41 200 to `41k` hides
 * every change until the next thousand lands.
 */
function tok(n: number): string {
  if (n < 1000) return String(n)
  const k = n / 1000
  return k < 100 ? `${Math.round(k * 10) / 10}k` : `${Math.round(k)}k`
}

/** A turn is in flight while its clock row has no frozen duration yet. */
/**
 * Is there work outstanding — a turn running, or one waiting to start?
 *
 * The clock answers the first half: the last one in the list is the newest, and
 * a running one has no duration. The queued half matters for one frame and is
 * worth the line anyway: a turn's freeze and the next turn's clock are two
 * events, so between them the newest clock is frozen while the CLI is already
 * being written to. Reading `working` as false there flickers the composer's
 * hint from "esc interrupt" to "⏎ send" and back, and it is not even true — a
 * queued message is work this session owes. A dropped one (`unsent`) is not.
 */
function isWorking(entries: ChatEntry[]): boolean {
  if (entries.some((e) => e.kind === 'text' && e.queued === 'waiting')) return true
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind === 'turn') return e.durationMs === undefined
  }
  return false
}

/**
 * The placeholder is the only thing that follows the stage.
 *
 * The blocking one used to promise a redirect. It never worked and could not:
 * a CLI parked on a `can_use_tool` reads no further stdin until the request is
 * answered, so the message went nowhere (verified on 2.1.261). A queued one
 * waits for the turn to end and an interjected one is read once the card is
 * answered, and each says which it will be.
 */
function placeholderFor(open: boolean, blocking: boolean, working: boolean, mode: ChatSendMode): string {
  if (!open) return 'Connecting…'
  if (blocking) return mode === 'interject' ? 'Answer above, or add to this turn…' : 'Answer above, or queue a follow-up…'
  if (working) return mode === 'interject' ? 'Type to add to this turn…' : 'Type to queue a follow-up…'
  return 'Ask, or paste an image with Ctrl+V…'
}

/** How a send that is not a plain send is named, in the hint, the button and the menu. */
const SEND_MODES: Record<ChatSendMode, { glyph: string; label: string; detail: string }> = {
  queue: { glyph: '◷', label: 'queue', detail: 'waits, then runs as a turn of its own' },
  interject: { glyph: '↪', label: 'interject', detail: 'joins this turn at the agent’s next step' }
}

/**
 * The footer's promise, which has to match what the key does. A slash command
 * is never written into a running turn (see ChatService.mayInterject), so with
 * one in the box both keys queue, and the hint stops offering the other.
 */
function composerHint(working: boolean, mode: ChatSendMode, draft: string): string {
  if (!working) return '⏎ send · ⇧⏎ newline'
  if (draft.trimStart().startsWith('/')) return 'esc interrupt · ⏎ queue'
  const other: ChatSendMode = mode === 'queue' ? 'interject' : 'queue'
  return `esc interrupt · ⏎ ${SEND_MODES[mode].label} · ctrl⏎ ${SEND_MODES[other].label}`
}

/**
 * The send button, split: the face sends the way Enter does, and the caret
 * picks which way that is while a turn runs. The pick is a standing preference
 * (`Config.chatBusySend`), not a one-off, because it is a way of working and
 * Ctrl+Enter already covers "this once, the other way".
 *
 * The caret stays live when there is nothing to send — choosing how you will
 * send is not sending — and it is there with no turn running too, so the
 * choice can be made before it matters. The menu opens upward, being at the
 * bottom of the window, and is dismissed by a click anywhere else or by Esc,
 * which it claims in the capture phase so the view's own Esc listener does
 * not also read it as "stop the turn".
 */
function SendControl({
  canSend,
  working,
  mode,
  command,
  onSend,
  onPickMode
}: {
  canSend: boolean
  working: boolean
  mode: ChatSendMode
  /** a slash command is in the box, which only ever queues */
  command: boolean
  onSend: (mode: ChatSendMode) => void
  onPickMode: (mode: ChatSendMode) => void
}): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const ref = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const face = !working ? 'send' : command ? SEND_MODES.queue.label : SEND_MODES[mode].label
  const fill = (on: boolean): React.CSSProperties => ({
    border: 0,
    fontFamily: MONO,
    fontSize: TYPE.code,
    fontWeight: 500,
    transition: '.14s',
    // The one filled warm control in the window. Disabled drops to the well
    // rather than dimming the fill — a 40%-opacity red still reads as a red
    // button you are allowed to press.
    background: on ? CHAT.send : CHAT.well,
    color: on ? CHAT.onAccent : CHAT.dim2,
    cursor: 'pointer'
  })

  return (
    // The 1px gap is the divider: the composer's own fill showing through
    // between the halves, so the seam needs no colour of its own.
    <div ref={ref} style={{ position: 'relative', display: 'flex', gap: 1 }}>
      <button
        onClick={() => onSend(mode)}
        disabled={!canSend}
        // The one control that opts out of the window's 1.32 hover (see
        // GLOBAL_CSS): that number is tuned for the transparent chips it mostly
        // lands on, and on a saturated fill it reads as the button changing
        // colour rather than lighting up.
        data-send=""
        style={{
          ...fill(canSend),
          padding: '6px 12px 6px 16px',
          borderTopRightRadius: 0,
          borderBottomRightRadius: 0,
          cursor: canSend ? 'pointer' : 'default'
        }}
      >
        {face}
      </button>
      <button
        onClick={() => setOpen((o) => !o)}
        data-send=""
        title="What Enter does while Claude is working"
        style={{
          ...fill(canSend),
          padding: '6px 8px',
          borderTopLeftRadius: 0,
          borderBottomLeftRadius: 0,
          fontSize: 9
        }}
      >
        {open ? '▲' : '▼'}
      </button>

      {open && (
        <div
          style={{
            position: 'absolute',
            right: 0,
            bottom: 'calc(100% + 8px)',
            zIndex: 20,
            width: 300,
            background: CHAT.card,
            border: `1px solid ${CHAT.border}`,
            borderRadius: CHAT.radiusCard,
            boxShadow: '0 18px 44px -16px var(--shadow)',
            overflow: 'hidden',
            animation: 'vpop .12s ease-out'
          }}
        >
          <div
            style={{
              padding: '9px 12px 7px',
              fontFamily: MONO,
              fontSize: 11.5,
              color: CHAT.dim3
            }}
          >
            while claude is working, ⏎ will…
          </div>
          {(['queue', 'interject'] as const).map((m) => {
            const on = m === mode
            const { glyph, label, detail } = SEND_MODES[m]
            return (
              <button
                key={m}
                onClick={() => {
                  onPickMode(m)
                  setOpen(false)
                }}
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 10,
                  width: '100%',
                  textAlign: 'left',
                  border: 0,
                  borderRadius: 0,
                  borderLeft: `2px solid ${on ? CHAT.you : 'transparent'}`,
                  background: on ? CHAT.hover : 'transparent',
                  padding: '8px 12px 8px 10px',
                  cursor: 'pointer'
                }}
              >
                <span
                  style={{
                    flex: 'none',
                    width: 14,
                    textAlign: 'center',
                    fontFamily: MONO,
                    color: m === 'interject' ? CHAT.you : CHAT.dim3
                  }}
                >
                  {glyph}
                </span>
                <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <span style={{ fontSize: 12.5, color: on ? CHAT.text : CHAT.prose, fontWeight: on ? 500 : 400 }}>
                    {label}
                  </span>
                  <span style={{ fontSize: 11.5, color: CHAT.dim3 }}>{detail}</span>
                </span>
                {on && (
                  <span style={{ marginLeft: 'auto', fontFamily: MONO, fontSize: 11.5, color: CHAT.dim3 }}>
                    ⏎
                  </span>
                )}
              </button>
            )
          })}
          <div
            style={{
              borderTop: `1px solid ${CHAT.border}`,
              padding: '7px 12px 8px',
              fontFamily: MONO,
              fontSize: 11.5,
              color: CHAT.dim4
            }}
          >
            ctrl⏎ sends the other way · a /command always queues
          </div>
        </div>
      )}
    </div>
  )
}

// ---- chrome ---------------------------------------------------------------
/**
 * Readings and one control, all on one 52px line: the session name and its
 * project on the left, then the context meter and the model chip on the right.
 *
 * The context reading is three sights of one number — `41.2k / 200k`, a bar, and
 * the percentage the bar's tint is keyed to — because the header is glanced at
 * rather than read: the numbers answer "how much room is left" exactly, the bar
 * answers it in a shape, and the percentage is the one both of the others are
 * approximating. The bar alone is what shipped first and it was unreadable, at
 * 3px against a 1px rule with no scale beside it. It is still not clickable: a
 * click sending /context was genuinely cheap, but it would make a header click
 * *write to the transcript*, which nothing else in the header does.
 *
 * The model chip carries a liveness dot, and that dot is the only green in the
 * chat. It means the CLI process is up — the same fact the app's running
 * indicator means elsewhere, so the colour is not overloaded, it is reused.
 */
function Header({
  session,
  project,
  workingFor,
  onGoToChat,
  model,
  context,
  live,
  onModelClick,
  onCloseModelMenu,
  modelMenu,
  models,
  effort,
  onPickModel,
  onPickEffort
}: {
  session: Session
  project: Project
  /** the chat whose brief this one's running turn is answering, if any */
  workingFor: string | null
  onGoToChat: (chatId: string) => void
  model: string | null
  context: ChatContextUsage | null
  /** the chat's process is running — what the dot on the model chip reports */
  live: boolean
  onModelClick: () => void
  onCloseModelMenu: () => void
  modelMenu: boolean
  models: ChatModelOption[] | null
  /** the level this chat is set to — always one, never "whatever the CLI does" */
  effort: ChatEffort
  onPickModel: (m: string) => void
  onPickEffort: (e: ChatEffort) => void
}): React.ReactElement {
  /**
   * The effort levels the model in force takes, weakest first.
   *
   * Matched the same way the tick in the list is matched — on the alias *or* on
   * the resolved id, because the chip shows whichever the CLI last reported.
   * When nothing matches it falls back to the union of what the models offer,
   * and that is not a guess dressed up as a reading: it is the case of a chat
   * that has not run a turn yet, where `model` is still null and the levels are
   * the same five for every model the CLI lists. Showing "not supported" there
   * would be the invention.
   *
   * Ordered by `EFFORT_LEVELS` rather than by arrival, so the row always reads
   * low → max whatever order the CLI listed them in.
   */
  const effortLevels = React.useMemo<ChatEffort[]>(() => {
    if (!models) return []
    const picked = models.find((m) => model !== null && (m.value === model || m.detail === model))
    const found = new Set<ChatEffort>(
      picked ? (picked.effortLevels ?? []) : models.flatMap((m) => m.effortLevels ?? [])
    )
    return EFFORT_LEVELS.filter((l) => found.has(l))
  }, [models, model])

  /**
   * How much the header has room for: 2 is everything, 1 has lost the token
   * count and the project, 0 has lost the bar as well.
   *
   * Measured rather than a container query. `container-type` adds layout
   * containment, which would turn this row into the containing block for the
   * model menu's `position: fixed` backdrop and shrink it to the row. A step, not
   * a width, so a dragged panel re-renders this only when a threshold is crossed.
   */
  const headRef = React.useRef<HTMLDivElement>(null)
  const [room, setRoom] = React.useState(2)
  React.useEffect(() => {
    const el = headRef.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth
      // Zero is a view with no box yet, which must not be read as a very narrow
      // one. A hidden chat does not get here at all: its contents are skipped, and
      // the observer fires when it comes back.
      if (w > 0) setRoom(w >= HEADER_FULL_WIDTH ? 2 : w >= HEADER_BAR_WIDTH ? 1 : 0)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const pct = context?.percentage ?? null
  const contextTitle = context
    ? `${tok(context.totalTokens)} / ${tok(context.maxTokens)} tokens · ${context.percentage}% of the context window${context.approximate ? ' (approximate — derived from the turn’s usage)' : ''}`
    : 'Context usage unavailable'

  return (
    <div
      ref={headRef}
      style={{
        flex: 'none',
        // 34, which is `TerminalHost`'s header to the pixel. The two headers
        // occupy the same strip of the window and you switch between them with
        // one click in the sidebar — at 52 the whole page jumped 18px on every
        // switch, and the chat's row was the one that looked wrong, because
        // there is nothing in it a terminal's row does not also carry.
        height: 34,
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '0 16px',
        // --border's weight, not a hairline: the terminal header takes the same
        // rule for the same reason — the header and the page under it are one
        // surface, and a fainter line simply disappears against them.
        borderBottom: `1px solid ${CHAT.border}`,
        background: CHAT.header
      }}
    >
      {/* The one part of this row that gives way. Everything to its right is
          `flex: none` and never wraps, so a narrow chat ellipsises the name
          instead of folding a reading onto a second line of a 34px row. */}
      <div style={{ flex: 1, display: 'flex', alignItems: 'baseline', gap: 10, minWidth: 0 }}>
        <span
          title={session.name}
          style={{
            minWidth: 0,
            fontFamily: MONO,
            fontSize: 12.5,
            color: CHAT.text,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis'
          }}
        >
          {session.name}
        </span>
        {workingFor && room > 0 && <WorkingFor chat={workingFor} onGo={onGoToChat} />}
        {room === 2 && (
          <span
            style={{
              minWidth: 0,
              fontFamily: MONO,
              fontSize: 11.5,
              color: CHAT.dim3,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }}
          >
            {project.name}
          </span>
        )}
      </div>

      <div style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 16, whiteSpace: 'nowrap' }}>
        <div
          title={contextTitle}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontFamily: MONO,
            fontSize: TYPE.gutter,
            color: CHAT.dim2
          }}
        >
          {room === 2 && (
            <span style={{ color: CHAT.dim }}>
              {context ? `${tok(context.totalTokens)} / ${tok(context.maxTokens)}` : '— / —'}
            </span>
          )}
          {/* 84×5 on --track: wider and thinner than the title bar's quota pills,
              because this one is read continuously while the other two are
              glanced at, and length is what a percentage is easiest to judge by.
              No border — --track carries the empty half on its own, where the
              hairline this used to have made a 4% fill compete with a rule.
              The fill keeps a minimum sliver for the same reason: "a little"
              must never render as "none". */}
          {room > 0 && (
            <span
              style={{
                width: 84,
                height: 5,
                display: 'block',
                background: 'var(--track)',
                borderRadius: 4,
                overflow: 'hidden'
              }}
            >
              {pct !== null && (
                <span
                  style={{
                    display: 'block',
                    height: '100%',
                    width: `${Math.max(pct > 0 ? 6 : 0, Math.min(100, pct))}%`,
                    background: ctxColor(pct),
                    borderRadius: 4,
                    transition: 'width .4s'
                  }}
                />
              )}
            </span>
          )}
          {/* The percentage in words as well as in length. The bar answers "how
              full" at a glance and this answers "how full exactly" without a
              hover, which is the reading the escalating tint is keyed to. */}
          <span style={{ color: pct === null ? CHAT.dim3 : ctxColor(pct) }}>
            {pct === null ? '—' : `${Math.round(Math.min(100, pct))}%`}
          </span>
        </div>

        {/* No mode toggle: every chat runs in bypassPermissions, so there is
            nothing to pick and nothing a chip could report that is not always
            true. A CLI that comes up in some other mode says so in the log
            instead (see ChatService.init). */}
        {/* Anchored to the button it belongs to, not to the header's right edge. */}
        <div style={{ position: 'relative' }}>
          <button
            onClick={onModelClick}
            title={model ? `Model: ${model}` : 'The CLI has not reported a model yet'}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              // Sized to the 34px header: every control in this row clears it
              // with a little air, so nothing has to be clipped or centred by eye.
              // Outlined and unfilled — the model is a reading, not a state, so
              // it gets --fg rather than a hue.
              padding: '2px 8px',
              background: 'transparent',
              border: '1px solid var(--border-strong)',
              borderRadius: CHAT.radius,
              color: CHAT.model,
              fontFamily: MONO,
              fontSize: TYPE.gutter,
              cursor: 'pointer',
              transition: 'border-color .14s'
            }}
          >
            <span
              title={live ? 'The CLI process is running' : 'No process — the chat is not open'}
              style={{
                width: 6,
                height: 6,
                flex: 'none',
                borderRadius: '50%',
                background: live ? CHAT.live : CHAT.dim4
              }}
            />
            <span>{modelName(model)}</span>
            {/* Always shown, because there is always a level: a chat nobody
                has set one on is still *launched* with `--effort`, so this
                names what the process was given rather than a guess at what
                the CLI would have done (see DEFAULT_EFFORT). Dimmer than the
                model, because it qualifies it rather than competing. */}
            <span style={{ color: CHAT.dim3 }}>· {effort}</span>
            <span style={{ color: CHAT.dim3, fontSize: 9 }}>{modelMenu ? '▲' : '▼'}</span>
          </button>

          {modelMenu && (
            <>
              {/* Click-anywhere-else closes it. A menu you can only dismiss by
                  re-pressing its own button is half of "looks broken". */}
              <div onMouseDown={onCloseModelMenu} style={{ position: 'fixed', inset: 0, zIndex: 19 }} />
              <div
                style={{
                  position: 'absolute',
                  top: 34,
                  right: 0,
                  zIndex: 20,
                  background: CHAT.card,
                  border: `1px solid ${CHAT.border}`,
                  borderRadius: CHAT.radiusCard,
                  boxShadow: '0 18px 44px -16px var(--shadow)',
                  minWidth: 232,
                  // The list scrolls; the popover does not. The effort row below
                  // it is a footer and has to stay put — scrolling it away with
                  // the models is how a control ends up unreachable on a CLI
                  // that reports a dozen of them.
                  maxHeight: 340,
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                  animation: 'vpop .12s ease-out'
                }}
              >
                <div style={{ overflowY: 'auto', minHeight: 0 }}>
                  {models === null && (
                    <div style={{ padding: '9px 12px', fontSize: 11.5, fontFamily: MONO, color: CHAT.dim3 }}>
                      loading…
                    </div>
                  )}
                  {models?.map((m) => {
                    // The tick follows the *pick* — `Session.model`, the alias
                    // this chat was set to — and only falls back to matching the
                    // reported id when nothing was ever picked. Matching the
                    // resolved id first lit two rows at once whenever two aliases
                    // resolve to the same model (`default` and `sonnet` both being
                    // Sonnet 5), which reads as the picker not knowing either.
                    const on = session.model
                      ? m.value === session.model
                      : model !== null && (m.value === model || m.detail === model)
                    const off = !!m.disabled
                    return (
                      <button
                        key={m.value}
                        disabled={off}
                        onClick={() => onPickModel(m.value)}
                        title={m.disabled ?? m.detail ?? m.value}
                        style={{
                          display: 'flex',
                          alignItems: 'baseline',
                          gap: 9,
                          width: '100%',
                          textAlign: 'left',
                          border: 0,
                          borderLeft: `2px solid ${on ? CHAT.model : 'transparent'}`,
                          background: on ? CHAT.hover : 'transparent',
                          color: on ? CHAT.text : off ? CHAT.dim3 : CHAT.prose,
                          fontSize: 12.5,
                          padding: '8px 12px',
                          cursor: off ? 'default' : 'pointer'
                        }}
                      >
                        {/* Derived from the *resolved* id where there is one:
                            `list_models` labels the aliases `Opus` / `Sonnet`,
                            which names the family and hides the generation — the
                            one thing you open this menu to choose between. */}
                        <span style={{ flex: 'none' }}>
                          {modelOptionLabel(m.value, m.label, m.detail)}
                        </span>
                        {/* A disabled row's subtitle is the reason instead of the
                            id: its id is a placeholder, and the reason is the one
                            thing worth reading on it — it names the update. */}
                        {(m.disabled ?? m.detail) && (
                          <span
                            style={{
                              fontFamily: off ? undefined : MONO,
                              fontSize: 11.5,
                              color: CHAT.dim3,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            {m.disabled ?? m.detail}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
                {/* Effort, under the models and inside the same popover, because
                    it is a property *of* the model rather than a fourth chip in
                    a 34px header — and because the CLI pairs them the same way,
                    reporting the levels a model takes as a field of that model.
                    Only the picked model's levels are offered: `list_models` is
                    the authority on which take one at all, so a model that
                    reports none shows the line that says so instead of five
                    buttons that would do nothing. */}
                {models !== null && (
                  <div
                    style={{
                      flex: 'none',
                      borderTop: `1px solid ${CHAT.border}`,
                      padding: '8px 12px 9px'
                    }}
                  >
                    <div
                      style={{
                        fontFamily: MONO,
                        fontSize: 11.5,
                        color: CHAT.dim3,
                        marginBottom: 6
                      }}
                      title="How hard the model thinks. Applied with --effort at the next launch, and with a /effort turn on a chat that is already running."
                    >
                      effort
                    </div>
                    {effortLevels.length === 0 ? (
                      <div style={{ fontFamily: MONO, fontSize: 11.5, color: CHAT.dim4 }}>
                        not supported by this model
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                        {effortLevels.map((lvl) => {
                          const on = effort === lvl
                          return (
                            <button
                              key={lvl}
                              onClick={() => onPickEffort(lvl)}
                              // Outlined, never filled: a filled chip is a
                              // heavier mark than a reading deserves, and
                              // outlined, the state differs by hue, weight and
                              // edge at once rather than by reading the word.
                              style={{
                                padding: '2px 8px',
                                border: `1px solid ${on ? CHAT.model : CHAT.border}`,
                                borderRadius: CHAT.radius,
                                background: 'transparent',
                                color: on ? CHAT.text : CHAT.dim2,
                                fontFamily: MONO,
                                fontSize: TYPE.gutter,
                                fontWeight: on ? 500 : 400,
                                cursor: 'pointer',
                                transition: '.14s'
                              }}
                            >
                              {lvl}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// ---- the three pinned bands ------------------------------------------------
/**
 * Present whenever the list is non-empty, gone only when every task has been
 * deleted — an all-completed list keeps showing its ticks, because those tasks
 * really are still on the agent's list and it may reopen one. The strip cannot
 * disagree with what the agent believes.
 */
function TodoStrip({ todos }: { todos: ChatTodo[] }): React.ReactElement {
  return (
    <div
      style={{
        flex: 'none',
        display: 'flex',
        gap: 16,
        flexWrap: 'wrap',
        padding: '8px 14px',
        marginBottom: 10,
        background: CHAT.card,
        border: `1px solid ${CHAT.borderCard}`,
        borderRadius: CHAT.radiusCard,
        fontFamily: MONO,
        fontSize: 11.5,
        color: CHAT.dim3
      }}
    >
      {todos.map((t) => (
        <span key={t.id} style={{ color: t.status === 'in_progress' ? CHAT.text : undefined }}>
          {t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '●' : '○'}{' '}
          {t.status === 'in_progress' ? (t.activeForm ?? t.subject) : t.subject}
        </span>
      ))}
    </div>
  )
}

type TaskEntry = Extract<ChatEntry, { kind: 'task' }>
type ShellEntry = Extract<ChatEntry, { kind: 'shell' }>

/**
 * Below these header widths the context reading drops a part, the token count
 * first and then the bar, because the percentage says the same thing in less
 * room and the tooltip keeps all of it. The project name goes with the token
 * count: the sidebar is already showing it.
 */
const HEADER_FULL_WIDTH = 640
const HEADER_BAR_WIDTH = 480

/**
 * What the agent panel always leaves the log, however far it is dragged. About
 * a short paragraph's measure at 1× — enough that the conversation stays
 * something you can read beside the agent, not a strip you have to close the
 * panel to use.
 */
const PANEL_LOG_MIN = 320

/**
 * How many agents the band lists before it says "+N more".
 *
 * A fan-out of eight is real, and eight lines pinned over the composer would
 * take the log's last screenful with them. Running agents are listed first, so
 * what falls off the end is the finished ones — the record, not the news.
 */
const BAND_ROWS = 5

/**
 * The agents band, pinned above the composer with the todo strip.
 *
 * It exists because an agent used to be visible only as a row in the log, and a
 * row is somewhere you have to be: a background agent outlives the turn that
 * launched it, so it was routinely forty rows up, still ticking, with nothing
 * near the box you type in saying that anything was running at all.
 *
 * One line per agent — `◆ type  description  ↳ latest step  status` — and a
 * click opens it in the panel. It obeys the band rules the other strips do:
 * absent when empty, nothing hidden behind anything else, and **nothing in it
 * moves but the dots and the clock** (the compaction band's argument — a third
 * animation is the one that reads as a flash). A line never changes height as
 * its agent finishes: the step goes and the status takes its place, on one line.
 *
 * Background commands have a band of their own under this one (`ShellStrip`),
 * and either can be folded to its header line — two sections of up to five
 * lines each would otherwise take the log's last screenful.
 */
function AgentStrip({
  chatModel,
  agents,
  subagents,
  open,
  onOpen,
  folded,
  onFold,
  onHide
}: {
  /** the chat's own model, which each agent's is compared with */
  chatModel: string | null
  agents: TaskEntry[]
  subagents: Record<string, ChatEntry[]>
  /** the agent the panel shows, so its line can say so */
  open: string | null
  onOpen: (toolUseId: string) => void
  folded: boolean
  onFold: () => void
  onHide: (toolUseId: string) => void
}): React.ReactElement {
  const ordered = [...agents.filter((a) => a.running), ...agents.filter((a) => !a.running)]
  const shown = ordered.length > BAND_ROWS ? ordered.slice(0, BAND_ROWS - 1) : ordered
  const more = ordered.length - shown.length
  return (
    <BandFrame
      hue={CHAT.agent}
      label="agents"
      running={agents.filter((a) => a.running).length}
      total={agents.length}
      folded={folded}
      onFold={onFold}
    >
      {shown.map((a) => {
        const p = agentProgress(subagents[a.toolUseId])
        return (
          <div
            key={a.toolUseId}
            onClick={() => onOpen(a.toolUseId)}
            data-click=""
            title={`${a.agentType} — ${a.description}`}
            style={{ ...bandLine, background: a.toolUseId === open ? CHAT.hover : undefined }}
          >
            <span aria-hidden style={{ color: CHAT.agent, flex: 'none' }}>
              ◆
            </span>
            <span style={{ color: CHAT.dim2, flex: 'none' }}>{a.agentType}</span>
            <ModelTag model={a.model} against={chatModel} dot />
            <span style={{ ...bandText, color: a.running ? CHAT.text : CHAT.dim3 }}>{a.description}</span>
            {a.running && <span style={bandText}>↳ {p.latest ?? 'starting…'}</span>}
            <AgentStatus entry={a} liveTools={p.tools} />
            <BandHideButton
              title={a.running ? 'Hide from this band; it keeps running' : 'Hide from this band'}
              onHide={() => onHide(a.toolUseId)}
            />
          </div>
        )
      })}
      {more > 0 && (
        <div style={{ padding: '3px 12px', color: CHAT.dim4 }}>
          +{more} more finished — in the log above
        </div>
      )}
    </BandFrame>
  )
}

/**
 * The shells band: background commands, on the agents band's rules — running
 * ones first, the latest turn's finished ones after, five lines at most — one
 * line each: `$  description  status`, a click opening it in the panel.
 */
function ShellStrip({
  shells,
  open,
  onOpen,
  folded,
  onFold,
  onHide
}: {
  shells: ShellEntry[]
  open: string | null
  onOpen: (toolUseId: string) => void
  folded: boolean
  onFold: () => void
  onHide: (toolUseId: string) => void
}): React.ReactElement {
  const ordered = [...shells.filter((x) => x.running), ...shells.filter((x) => !x.running)]
  const shown = ordered.length > BAND_ROWS ? ordered.slice(0, BAND_ROWS - 1) : ordered
  const more = ordered.length - shown.length
  return (
    <BandFrame
      hue={CHAT.shell}
      label="shells"
      running={shells.filter((x) => x.running).length}
      total={shells.length}
      folded={folded}
      onFold={onFold}
    >
      {shown.map((x) => (
        <div
          key={x.toolUseId}
          onClick={() => onOpen(x.toolUseId)}
          data-click=""
          title={x.command}
          style={{ ...bandLine, background: x.toolUseId === open ? CHAT.hover : undefined }}
        >
          <span aria-hidden style={{ color: CHAT.shell, flex: 'none' }}>
            $
          </span>
          <span style={{ ...bandText, color: x.running ? CHAT.text : CHAT.dim3 }}>{x.description}</span>
          <ShellStatus entry={x} />
          <BandHideButton
            title={x.running ? 'Hide from this band; it keeps running' : 'Hide from this band'}
            onHide={() => onHide(x.toolUseId)}
          />
        </div>
      ))}
      {more > 0 && (
        <div style={{ padding: '3px 12px', color: CHAT.dim4 }}>
          +{more} more finished — in the log above
        </div>
      )}
    </BandFrame>
  )
}

/**
 * The questions put to you in this chat that you have not answered yet, one
 * line each, oldest first: a click goes to the question, the ✕ waves one off
 * that the run has moved past. Answering is typing a message here, so the band
 * says that in its header rather than offering a button that would only focus
 * the composer.
 */
function OpenQuestionsBand({
  questions,
  folded,
  onFold,
  onJump,
  onDismiss
}: {
  questions: OpenQuestion[]
  folded: boolean
  onFold: () => void
  onJump: (q: OpenQuestion) => void
  onDismiss: (id: string) => void
}): React.ReactElement {
  const n = questions.length
  return (
    <BandFrame
      hue={CHAT.hold}
      label={n === 1 ? 'open question' : 'open questions'}
      summary={`${n} waiting for your answer · answered when you reply here`}
      folded={folded}
      onFold={onFold}
    >
      {questions.map((q) => (
        <div key={q.id} onClick={() => onJump(q)} data-click="" title={q.text} style={bandLine}>
          <span aria-hidden style={{ color: CHAT.hold, flex: 'none', fontWeight: 700 }}>
            ?
          </span>
          <span style={{ ...bandText, color: CHAT.text }}>{q.text}</span>
          {!q.rowId && <span style={{ flex: 'none', color: CHAT.dim3 }}>question card</span>}
          <span style={{ flex: 'none', color: CHAT.dim4 }}>{clockOf(q.at)}</span>
          {/* Only for an `ask_user` question: a card is blocking the turn, and
              waving it off the band would leave it blocking with nothing saying so. */}
          {q.rowId && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                onDismiss(q.id)
              }}
              title="Dismiss without answering"
              style={{
                flex: 'none',
                border: 0,
                background: 'transparent',
                color: CHAT.dim3,
                padding: '0 2px',
                cursor: 'pointer',
                fontFamily: MONO,
                fontSize: 11.5
              }}
            >
              ✕
            </button>
          )}
        </div>
      ))}
    </BandFrame>
  )
}

/** A chat's name as config has it now, or null once config no longer has it. */
function useChatName(id: string | null): string | null {
  return useStore((s) => {
    if (!id) return null
    for (const p of s.config.projects) {
      const found = p.sessions.find((x) => x.id === id)
      if (found) return found.name
    }
    return null
  })
}

/**
 * The header's `working for <chat>`: this chat's running turn was opened by a
 * message another chat sent, which nothing else on screen says while the turn
 * runs. The name goes to that chat.
 */
function WorkingFor({ chat, onGo }: { chat: string; onGo: (chatId: string) => void }): React.ReactElement {
  const name = useChatName(chat) ?? 'a closed chat'
  return (
    <span
      onClick={() => onGo(chat)}
      data-click=""
      title={`Go to ${name}`}
      style={{
        flex: 'none',
        fontFamily: MONO,
        fontSize: TYPE.gutter,
        color: CHAT.dim3,
        whiteSpace: 'nowrap',
        cursor: 'pointer'
      }}
    >
      working for <span style={{ color: CHAT.agent }}>{name}</span>
    </span>
  )
}

/**
 * One band section: the card, a header line in its role hue that folds it,
 * and its lines under that.
 *
 * **Folded, the header is the whole band**, and it still says what matters —
 * how many are running and how many there are — so folding hides the detail,
 * never the fact that something is going. The header is one line whether folded
 * or not, so folding moves the composer by exactly the lines it hides.
 */
function BandFrame({
  hue,
  label,
  running = 0,
  total = 0,
  summary,
  folded = false,
  onFold,
  children
}: {
  hue: string
  label: string
  running?: number
  total?: number
  /** the header's reading, for a band that is not counting running and done */
  summary?: string
  folded?: boolean
  /** absent for a band that does not fold: its header is then only a label */
  onFold?: () => void
  children: React.ReactNode
}): React.ReactElement {
  const done = total - running
  return (
    <div
      style={{
        flex: 'none',
        marginBottom: 10,
        padding: '4px 0',
        background: CHAT.card,
        // No hue rail: the log's ledger dropped it, and the band says what it
        // is the way a ledger does, with its hue on the header's words.
        border: `1px solid ${CHAT.borderCard}`,
        borderRadius: CHAT.radiusCard,
        fontFamily: MONO,
        fontSize: 11.5,
        color: CHAT.dim3
      }}
    >
      <div
        onClick={onFold}
        data-click={onFold ? '' : undefined}
        title={onFold ? (folded ? `Show the ${label}` : `Fold the ${label} to this line`) : undefined}
        style={{ ...bandLine, color: CHAT.dim3, cursor: onFold ? 'pointer' : 'default' }}
      >
        {onFold && (
          <Chevron size={10} style={{ flex: 'none', transform: folded ? undefined : 'rotate(90deg)' }} />
        )}
        <span style={{ color: hue, letterSpacing: '.04em', textTransform: 'uppercase', flex: 'none' }}>
          {label}
        </span>
        <span style={bandText}>
          {summary ??
            [running > 0 ? `${running} running` : null, done > 0 ? `${done} done` : null]
              .filter(Boolean)
              .join(' · ')}
        </span>
      </div>
      {!folded && children}
    </div>
  )
}

function BandHideButton({ title, onHide }: { title: string; onHide: () => void }): React.ReactElement {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation()
        onHide()
      }}
      title={title}
      style={{
        flex: 'none',
        border: 0,
        background: 'transparent',
        color: CHAT.dim3,
        padding: '0 2px',
        cursor: 'pointer',
        fontFamily: MONO,
        fontSize: 11.5
      }}
    >
      ✕
    </button>
  )
}

/** One line of a band: the agents band's own line, shared by every section. */
const bandLine: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  minWidth: 0,
  padding: '3px 12px',
  cursor: 'pointer'
}

/** A band column that gives way first: shares what is left, then ellipsises. */
const bandText: React.CSSProperties = {
  flex: '1 1 0',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap'
}

/**
 * A task row by its tool_use id, wherever it lives — the main log, or the
 * sub-log of the agent that launched it. A nested agent has no row out here,
 * which is exactly why the panel's path has to be resolved this way.
 */
function findTask(
  id: string,
  entries: ChatEntry[],
  subagents: Record<string, ChatEntry[]>
): TaskEntry | ShellEntry | null {
  const hit = (e: ChatEntry): e is TaskEntry | ShellEntry =>
    (e.kind === 'task' || e.kind === 'shell') && e.toolUseId === id
  for (const e of entries) if (hit(e)) return e
  for (const list of Object.values(subagents)) {
    for (const e of list) if (hit(e)) return e
  }
  return null
}

/**
 * The agent panel: one subagent, read as a thing in its own right.
 *
 * **It replaces expanding the row in place.** The sub-log used to pour into the
 * log under its card, which pushed the conversation down by however many steps
 * the agent took and lost the reader's place — and it was still only the steps,
 * in order, with what the agent was asked thrown away at map time and what it
 * answered buried as the last of thirty rows. This takes the outline's slot
 * beside the log, so opening an agent moves the conversation by nothing.
 *
 * Ordered by what you want to know, not by when it happened: the agent and its
 * outcome, what it was **asked** (folded past a few lines — it is written for
 * the agent), what it **reported** (the answer the parent turn was handed, in
 * full markdown), and then the **steps**, which are the log's own rows drawn by
 * the log's own `LogRow`. A nested agent in those steps opens *here*, one level
 * down, with a breadcrumb back — rather than nesting indents without a floor.
 *
 * While the agent runs the panel follows its buffer live, and it follows the
 * tail if you are at the bottom, as the log does. It asks for the sub-log on
 * open and **again when the agent stops**: while running, main's answer is the
 * forwarded buffer, and only once it stops does the complete sibling file exist.
 *
 * Its body is zoomed with the chat, unlike the outline: the outline is an index,
 * this is reading — a report is as much the conversation as the log is.
 */
function AgentPanel({
  peek,
  sessionId,
  path,
  entries,
  subagents,
  handlers,
  zoom,
  onPath,
  onJump
}: {
  /** another chat to show instead of an agent (see `PEEK`) */
  peek: string | null
  sessionId: string
  /** tool_use ids, the agent opened from the log first — the last may be a shell */
  path: string[]
  entries: ChatEntry[]
  subagents: Record<string, ChatEntry[]>
  handlers: LogHandlers
  zoom: number
  onPath: (path: string[]) => void
  /** scroll the log to a row */
  onJump: (id: string) => void
}): React.ReactElement {
  const id = path[path.length - 1]
  const crumbs = path.map((p) => findTask(p, entries, subagents))
  const entry = crumbs[crumbs.length - 1]
  const dragged = useStore((s) => s.agentPanelWidth)
  const setWidth = useStore((s) => s.setAgentPanelWidth)
  const rootRef = React.useRef<HTMLDivElement>(null)
  const bodyRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const pinned = React.useRef(false)

  // Through a ref, with primitives in the dependency list: `handlers` is rebuilt
  // whenever *any* sub-log changes, so depending on it would turn every frame of
  // a running agent into another request for that agent's log.
  const ask = React.useRef(handlers)
  React.useEffect(() => {
    ask.current = handlers
  })
  // A shell has no sub-log to ask for; its output is the detail's own business.
  const agentId = entry?.kind === 'task' ? entry.agentId : null
  React.useEffect(() => {
    if (entry?.kind === 'task') ask.current.onExpandTask(entry.toolUseId, entry.agentId)
  }, [entry?.toolUseId, agentId, entry?.running]) // eslint-disable-line react-hooks/exhaustive-deps

  // A different agent starts at its top — except one still running, whose news
  // is at the bottom, so that one starts following the tail.
  React.useEffect(() => {
    const el = bodyRef.current
    if (el) el.scrollTop = 0
    pinned.current = peek !== null || !!entry?.running
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    const el = bodyRef.current
    const content = contentRef.current
    if (!el || !content) return
    const ro = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight
    })
    ro.observe(content)
    return () => ro.disconnect()
  }, [])

  /**
   * Drag the left edge, the sidebar's gesture mirrored.
   *
   * Measured from the width actually on screen rather than from the stored one,
   * because the stored one may be capped (see the style below) or not set at all
   * — starting from it would make the edge jump away from the pointer on the
   * first move. The ceiling leaves the log `PANEL_LOG_MIN`, so the panel can be
   * dragged as wide as reading a long report wants without the conversation it
   * belongs to disappearing behind it.
   */
  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    const el = rootRef.current
    if (!el) return
    const startX = e.clientX
    const startW = el.offsetWidth
    const max = (el.parentElement?.clientWidth ?? startW) - PANEL_LOG_MIN
    const move = (ev: MouseEvent): void => {
      setWidth(Math.min(max, startW + (startX - ev.clientX)))
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
    document.body.style.userSelect = 'none'
    // On the body too, or the cursor flips back to an arrow the moment the
    // pointer outruns the 6px handle — which on a fast drag is every frame.
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  // A nested agent opens one level down; the card for the agent already shown
  // is never in its own steps, so a click there can only ever go deeper.
  const inner: LogHandlers = React.useMemo(
    () => ({ ...handlers, onOpenAgent: (t: string) => onPath([...path, t]), openAgent: null }),
    [handlers, onPath, path]
  )

  return (
    <div
      ref={rootRef}
      style={{
        flex: 'none',
        // Undragged, the width follows the chat zoom and stops at 55% of the
        // row; dragged, it is what you chose, capped only so the log keeps
        // `PANEL_LOG_MIN` when the window has since been made narrower.
        width:
          dragged === null
            ? `min(${Math.round(440 * Math.min(zoom, 1.4))}px, 55%)`
            : `min(${dragged}px, calc(100% - ${PANEL_LOG_MIN}px))`,
        minWidth: AGENT_PANEL_MIN,
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        position: 'relative',
        borderLeft: `1px solid ${CHAT.border}`,
        background: CHAT.bg
      }}
    >
      {/* The resize handle. Inside the panel's own edge rather than straddling
          it as the sidebar's does: the log's ScrollRail sits flush against
          this border, and a handle hanging over it would take the scrollbar's
          last pixels. */}
      <div
        onMouseDown={startResize}
        title="Drag to resize"
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: 0,
          width: 6,
          cursor: 'col-resize',
          zIndex: 5
        }}
      />
      <div
        style={{
          flex: 'none',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '0 8px 0 12px',
          height: 34,
          minWidth: 0,
          background: CHAT.header,
          borderBottom: `1px solid ${CHAT.border}`,
          fontFamily: MONO,
          fontSize: 11
        }}
      >
        <span
          style={{
            flex: 'none',
            color: entry?.kind === 'shell' ? CHAT.shell : CHAT.agent,
            letterSpacing: '.04em',
            textTransform: 'uppercase'
          }}
        >
          {peek
            ? '→ chat'
            : entry?.kind === 'shell'
              ? `$ ${entry.tool === 'monitor' ? 'monitor' : 'shell'}`
              : '◆ agent'}
        </span>
        {peek && (
          <div style={{ ...bandText, display: 'flex', gap: 8 }}>
            <PeekTitle chat={peek} />
          </div>
        )}
        {peek && (
          <span
            onClick={() => handlers.onGoToChat(peek)}
            data-click=""
            title="Go to this chat"
            style={{ flex: 'none', padding: '2px 6px', color: CHAT.dim2, cursor: 'pointer' }}
          >
            open chat
          </span>
        )}
        {/* The way back up from a nested agent. Each crumb is the agent's type,
            which is what tells two levels apart; the description is in the body. */}
        <div style={{ ...bandText, display: peek ? 'none' : 'flex', gap: 6, color: CHAT.dim3 }}>
          {path.length > 1 &&
            crumbs.map((c, i) => (
              <React.Fragment key={path[i]}>
                {i > 0 && <span style={{ color: CHAT.dim4 }}>›</span>}
                {i < path.length - 1 ? (
                  <span
                    onClick={() => onPath(path.slice(0, i + 1))}
                    data-click=""
                    title={c?.description}
                    style={{ cursor: 'pointer', color: CHAT.dim2 }}
                  >
                    {crumbName(c)}
                  </span>
                ) : (
                  <span style={{ color: CHAT.text }}>{crumbName(c)}</span>
                )}
              </React.Fragment>
            ))}
        </div>
        {/* Only the root has a row in the log to go to. */}
        {crumbs[0] && (
          <span
            onClick={() => crumbs[0] && onJump(crumbs[0].id)}
            data-click=""
            title="Scroll the log to where this was launched"
            style={{ flex: 'none', padding: '2px 6px', color: CHAT.dim2, cursor: 'pointer' }}
          >
            in log
          </span>
        )}
        <FindBtn title="Close the panel" onClick={() => onPath([])}>
          <Close size={12} />
        </FindBtn>
      </div>
      <div
        ref={bodyRef}
        className="vchat-scroll"
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}
      >
        <div ref={contentRef} style={{ zoom, padding: '14px 16px 28px' }}>
          {peek ? (
            <ChatPeek key={peek} chat={peek} self={sessionId} handlers={handlers} />
          ) : entry?.kind === 'shell' ? (
            <ShellDetail key={id} entry={entry} sessionId={sessionId} />
          ) : entry ? (
            <AgentDetail key={id} entry={entry} handlers={inner} subagents={subagents} />
          ) : (
            <div style={{ fontSize: TYPE.prose, lineHeight: TYPE.proseLine, color: CHAT.dim3 }}>
              This is no longer in the loaded conversation — a <code>/clear</code> or a revert
              removed the message that launched it.
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * The prefix that marks a panel path entry as another chat rather than an
 * agent's tool_use id. A tool_use id never starts with it (`toolu_…`).
 */
const PEEK = 'chat:'

/** How many of the other chat's rows the panel draws at most, newest kept. */
const PEEK_ROWS = 150

/** The shown chat's name and how it stands, for the panel's header. */
function PeekTitle({ chat }: { chat: string }): React.ReactElement {
  const name = useChatName(chat) ?? 'a closed chat'
  const state = useStore((s) => s.activity[chat])
  const model = useStore((s) => s.chats[chat]?.model)
  return (
    <>
      <span style={{ ...bandText, flex: '0 1 auto', color: CHAT.text }}>{name}</span>
      <ModelTag model={model} />
      <span style={{ flex: 'none', color: state === 'waiting' ? CHAT.hold : CHAT.dim3 }}>
        {state === 'working' ? 'working' : state === 'waiting' ? 'asking you' : 'idle'}
      </span>
    </>
  )
}

/**
 * Another chat's log, read beside this one: what a chat this one handed work to
 * is doing, without switching to it. Read-only, and it costs no IPC: the store
 * already holds every open chat's rows, so these are drawn from there by the
 * log's own `LogRow`, live as that chat streams.
 *
 * It starts at the newest brief this chat sent it, because that is the work
 * this chat is waiting on; a chat that never had one shows its tail. Tool
 * bodies and pictures are fetched for *that* chat. An agent in it does not
 * open here (one panel, one level), and a chat name in it goes to that chat.
 */
function ChatPeek({
  chat,
  self,
  handlers
}: {
  chat: string
  /** the chat the panel belongs to, whose brief the shown log starts at */
  self: string
  handlers: LogHandlers
}): React.ReactElement {
  const entries = useStore((s) => s.chats[chat]?.entries)
  const bodies = useStore((s) => s.chats[chat]?.bodies)
  const images = useStore((s) => s.chats[chat]?.images)
  const model = useStore((s) => s.chats[chat]?.model ?? null)
  const loadBody = useStore((s) => s.loadBody)
  const loadImage = useStore((s) => s.loadImage)

  const shown = React.useMemo(() => {
    if (!entries) return []
    let from = -1
    for (const e of entries) {
      if (e.kind === 'text' && e.relay?.chat === self) from = Math.max(from, e.turn)
    }
    const picked = from >= 0 ? entries.filter((e) => e.turn >= from) : entries
    // A running clock goes last, as it does in the log (see `rows`).
    const live = (e: ChatEntry): boolean => e.kind === 'turn' && e.durationMs === undefined
    return [...picked.filter((e) => !live(e)), ...picked.filter(live)].slice(-PEEK_ROWS)
  }, [entries, self])

  const inner: LogHandlers = React.useMemo(
    () => ({
      ...handlers,
      onExpand: (id: string) => void loadBody(chat, id),
      onExpandTask: () => {},
      onOpenAgent: () => {},
      openAgent: null,
      bodies: bodies ?? {},
      images: images ?? {},
      onImage: (id: string) => void loadImage(chat, id),
      onRetry: () => {},
      onPeekChat: handlers.onGoToChat,
      peekChat: null,
      // The peeked chat's own queue, never this one's: `you:<turn>` ids are per
      // chat, so this chat's handler could promote a different message.
      onSendNow: (id: string) => void useStore.getState().sendQueuedNow(chat, id),
      chatModel: model
    }),
    [handlers, chat, bodies, images, model, loadBody, loadImage]
  )

  if (!entries) {
    return (
      <div style={{ fontSize: TYPE.prose, lineHeight: TYPE.proseLine, color: CHAT.dim3 }}>
        This chat is not open in this window, so there is nothing to show yet.
      </div>
    )
  }
  return (
    <div style={{ margin: '0 -10px' }}>
      {shown.map((e) => (
        <LogRow key={e.id} entry={e} handlers={inner} />
      ))}
      {shown.length === 0 && (
        <div style={{ padding: '0 10px', fontFamily: MONO, fontSize: TYPE.mono, color: CHAT.dim3 }}>
          Nothing said yet.
        </div>
      )}
    </div>
  )
}

/**
 * What the panel says about one agent. Keyed on the agent, so a folded prompt
 * does not stay unfolded on the next one you open.
 */
function AgentDetail({
  entry,
  handlers,
  subagents
}: {
  entry: TaskEntry
  handlers: LogHandlers
  subagents: Record<string, ChatEntry[]>
}): React.ReactElement {
  const sub = subagents[entry.toolUseId]
  const progress = React.useMemo(() => agentProgress(sub), [sub])
  const long = entry.prompt.length > 360 || entry.prompt.split('\n').length > 5
  const [asked, setAsked] = React.useState(!long)
  const full = handlers.bodies[entry.id]
  const report = full ?? entry.report

  // A clipped report fetches the rest the moment it is on screen, which in this
  // panel is always: unlike a tool card, nothing here is folded by default.
  const { onExpand } = handlers
  React.useEffect(() => {
    if (entry.reportTruncated && full === undefined) onExpand(entry.id)
  }, [entry.id, entry.reportTruncated, full, onExpand])

  return (
    <>
      <div style={{ fontFamily: MONO, fontSize: TYPE.gutter, color: CHAT.agent }}>
        ◆ {entry.agentType}
      </div>
      <div
        style={{
          marginTop: 4,
          fontSize: TYPE.prose + 1,
          lineHeight: TYPE.proseLine,
          color: CHAT.text,
          overflowWrap: 'anywhere'
        }}
      >
        {entry.description}
      </div>
      <div style={{ marginTop: 6, fontFamily: MONO, fontSize: TYPE.mono, display: 'flex' }}>
        <AgentStatus entry={entry} liveTools={progress.tools} />
      </div>
      <AgentModelLine entry={entry} chatModel={handlers.chatModel} />

      {entry.prompt && (
        <PanelSection label="asked">
          {asked ? (
            <Md src={entry.prompt} />
          ) : (
            <div
              style={{
                fontSize: TYPE.prose,
                lineHeight: TYPE.proseLine,
                color: CHAT.dim,
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                display: '-webkit-box',
                WebkitLineClamp: 4,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden'
              }}
            >
              {entry.prompt}
            </div>
          )}
          {long && (
            <span
              onClick={() => setAsked(!asked)}
              data-click=""
              style={{
                display: 'inline-block',
                marginTop: 4,
                fontFamily: MONO,
                fontSize: TYPE.gutter,
                color: CHAT.dim3,
                cursor: 'pointer'
              }}
            >
              {asked ? 'fold' : 'show all'}
            </span>
          )}
        </PanelSection>
      )}

      <PanelSection label="reported">
        {report ? (
          <>
            <Md src={report} />
            {entry.reportTruncated && full === undefined && (
              <div style={{ fontFamily: MONO, color: CHAT.dim3 }}>…</div>
            )}
          </>
        ) : (
          <div style={{ fontFamily: MONO, fontSize: TYPE.mono, color: CHAT.dim3 }}>
            {entry.running
              ? 'still running — its report lands here when it finishes'
              : 'no report — the agent ended without handing one back'}
          </div>
        )}
      </PanelSection>

      <PanelSection label={`steps${sub?.length ? ` · ${sub.length}` : ''}`}>
        {/* Bled back out by a row's own side padding, so a step's text starts
            on the same edge as the report above it. */}
        <div style={{ margin: '0 -10px' }}>
          {(sub ?? []).map((e) => (
            <LogRow
              key={e.id}
              entry={e}
              handlers={handlers}
              sub={e.kind === 'task' ? subagents[e.toolUseId] : undefined}
            />
          ))}
        </div>
        {!sub?.length && (
          <div style={{ fontFamily: MONO, fontSize: TYPE.mono, color: CHAT.dim3 }}>
            {entry.running ? 'no steps reported yet' : 'no steps recorded'}
          </div>
        )}
      </PanelSection>
    </>
  )
}

/**
 * The panel's account of an agent's model: which one, and where it came from.
 *
 * The source is what explains a surprise, and it is derived rather than
 * stored: the call named one; or it is the chat's own model, which is what an
 * agent that names none inherits; or it is neither, which leaves the agent
 * type's own default (an agent definition can pin a model). A model that
 * differs from the chat's says what the chat is on, so the two can be read
 * side by side.
 */
function AgentModelLine({
  entry,
  chatModel
}: {
  entry: TaskEntry
  chatModel: string | null
}): React.ReactElement {
  if (!entry.model) {
    return (
      <div style={{ marginTop: 6, fontFamily: MONO, fontSize: TYPE.mono, color: CHAT.dim3 }}>
        {entry.running ? 'model not reported yet' : 'model not recorded'}
      </div>
    )
  }
  const same = !!chatModel && sameModel(entry.model, chatModel)
  // With the chat's own model not known yet, inherited and defaulted cannot be
  // told apart, so the line names the model and nothing it would have to guess.
  const source = entry.modelNamed
    ? 'set by the call'
    : !chatModel
      ? null
      : same
        ? 'same as this chat'
        : "the agent's own default"
  return (
    <div style={{ marginTop: 6, fontFamily: MONO, fontSize: TYPE.mono, color: CHAT.dim3 }}>
      <span title={entry.model} style={{ color: same ? CHAT.dim : CHAT.text }}>
        {modelName(entry.model)}
      </span>
      {source && ` · ${source}`}
      {chatModel && !same && ` · this chat is on ${modelName(chatModel)}`}
    </div>
  )
}

/** A breadcrumb's word: an agent's type, or what a shell is. */
function crumbName(c: TaskEntry | ShellEntry | null): string {
  if (!c) return 'agent'
  return c.kind === 'task' ? c.agentType : c.tool === 'monitor' ? 'monitor' : 'shell'
}

/**
 * How often the panel re-reads a running command's output. Not a display
 * tick (`Elapsed` stays the only one of those): this is one small file read
 * per second, and only for the one command the panel is showing.
 */
const SHELL_POLL_MS = 1000

/**
 * What the panel says about one background command: what it is, how it
 * stands — with a stop button while it runs — the command, and its output.
 *
 * **The output is read, never streamed.** It is the end of the file the CLI
 * writes (`SHELL_OUTPUT_LINES` in main), asked for when the panel opens, once a
 * second while the command runs, and once more when it ends — so a command
 * nobody is looking at costs nothing, and one that finished before a restart
 * still shows its output for as long as the file is there. The panel already
 * follows the tail when you are at the bottom, so new lines scroll into view.
 */
function ShellDetail({
  entry,
  sessionId
}: {
  entry: ShellEntry
  sessionId: string
}): React.ReactElement {
  const [output, setOutput] = React.useState<ChatShellOutput | null>(null)
  const [stopping, setStopping] = React.useState(false)

  React.useEffect(() => {
    let alive = true
    // One read at a time: a slow `docker exec` must not stack up behind a
    // one-second timer.
    let busy = false
    const read = (): void => {
      if (busy) return
      busy = true
      void window.vivarium
        .chatTaskOutput(sessionId, entry.toolUseId)
        .then((o) => {
          if (alive) setOutput(o)
        })
        .finally(() => {
          busy = false
        })
    }
    read()
    if (!entry.running) {
      return () => {
        alive = false
      }
    }
    const timer = setInterval(read, SHELL_POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [sessionId, entry.toolUseId, entry.running, entry.outputFile])

  const stop = (): void => {
    setStopping(true)
    void window.vivarium.chatStopTask(sessionId, entry.toolUseId).then((ok) => {
      // On success the row ends when the CLI's task frames say so; the button
      // goes with `running`. On a refusal it comes back.
      if (!ok) setStopping(false)
    })
  }

  return (
    <>
      <div style={{ fontFamily: MONO, fontSize: TYPE.gutter, color: CHAT.shell }}>
        $ {entry.tool === 'monitor' ? 'monitor' : 'background command'}
      </div>
      <div
        style={{
          marginTop: 4,
          fontSize: TYPE.prose + 1,
          lineHeight: TYPE.proseLine,
          color: CHAT.text,
          overflowWrap: 'anywhere'
        }}
      >
        {entry.description}
      </div>
      <div
        style={{
          marginTop: 6,
          fontFamily: MONO,
          fontSize: TYPE.mono,
          display: 'flex',
          alignItems: 'center',
          gap: 12
        }}
      >
        <ShellStatus entry={entry} verbose />
        {entry.running && entry.taskId && (
          <button
            onClick={stop}
            disabled={stopping}
            title="Stop this command — Claude is told it was stopped"
            style={{
              fontFamily: MONO,
              fontSize: TYPE.gutter,
              padding: '2px 10px',
              color: stopping ? CHAT.dim3 : CHAT.text,
              background: CHAT.card,
              border: `1px solid ${CHAT.borderCard}`,
              cursor: stopping ? 'default' : 'pointer'
            }}
          >
            {stopping ? 'stopping…' : 'stop'}
          </button>
        )}
      </div>
      {entry.summary && (
        <div style={{ marginTop: 6, fontFamily: MONO, fontSize: TYPE.mono, color: CHAT.dim3 }}>
          {entry.summary}
        </div>
      )}

      {entry.command && (
        <PanelSection label="command">
          <div style={shellBox}>{entry.command}</div>
        </PanelSection>
      )}

      <PanelSection label={output?.truncated ? 'output · last 500 lines' : 'output'}>
        {output?.ok ? (
          output.text ? (
            <div style={shellBox}>{output.text}</div>
          ) : (
            <div style={{ fontFamily: MONO, fontSize: TYPE.mono, color: CHAT.dim3 }}>
              {entry.running ? 'no output yet' : 'it wrote no output'}
            </div>
          )
        ) : (
          <div style={{ fontFamily: MONO, fontSize: TYPE.mono, color: CHAT.dim3 }}>
            {output ? output.message : 'reading…'}
          </div>
        )}
      </PanelSection>
    </>
  )
}

/** A command or its output: terminal text, kept as written and wrapped only where it must. */
const shellBox: React.CSSProperties = {
  fontFamily: MONO,
  fontSize: TYPE.mono,
  lineHeight: 1.5,
  color: CHAT.text,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  padding: '8px 12px',
  background: CHAT.inset,
  border: `1px solid ${CHAT.borderCard}`,
  borderRadius: CHAT.radiusCard
}

/** A labelled stretch of the agent panel: a small-caps word on a hairline. */
function PanelSection({
  label,
  children
}: {
  label: string
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div style={{ marginTop: 20 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          marginBottom: 8,
          fontFamily: MONO,
          fontSize: 10.5,
          letterSpacing: '.06em',
          textTransform: 'uppercase',
          color: CHAT.dim3
        }}
      >
        {label}
        <span style={{ flex: 1, height: 1, background: CHAT.border }} />
      </div>
      {children}
    </div>
  )
}

/**
 * A permission prompt, pinned under the log so the decision cannot scroll away
 * behind twenty tool calls.
 *
 * A `question` never reaches this component — it is a card in the log itself
 * (QuestionCard), being a form rather than a sentence with two buttons after it.
 * What is left is the one-line case, which is all a bar was ever the right shape
 * for. (Plan approval was the other, and went with plan mode.)
 */
function BlockingBar({
  card,
  onAnswer
}: {
  card: ChatBlockingCard
  onAnswer: (a: ChatAnswer) => void
}): React.ReactElement {
  return (
    <Bar hue={CHAT.hold}>
      {/* The title of a permission card *is* the call — a bash line, a URL, a
          path — so it is long as often as not, and a flex item's automatic
          minimum size is its content: without these two it pushed the two
          buttons off the right edge of the bar. */}
      <span
        style={{ minWidth: 0, overflowWrap: 'anywhere', fontSize: TYPE.prose, color: CHAT.text }}
      >
        {card.title}
      </span>
      <div style={{ flex: 1 }} />
      <button
        data-fill=""
        onClick={() => onAnswer({ behavior: 'allow' })}
        style={primaryButton(false)}
      >
        Allow
      </button>
      <button onClick={() => onAnswer({ behavior: 'deny' })} style={secondaryButton}>
        Deny
      </button>
    </Bar>
  )
}

/**
 * `AskUserQuestion`'s card — the whole tool, not a row of labels.
 *
 * The first version drew the labels as chips and nothing else, which dropped
 * four of the tool's five affordances on the floor: the option **descriptions**
 * (tooltip-only, so unreadable), the **previews** the model wrote for you to
 * compare, whether the question takes **one answer or several**, the **Other**
 * free-text escape the CLI adds to every question automatically, and **Chat
 * about this**, which is the only way out of a question you would rather talk
 * about than answer. All five are the reason the tool exists; a chip row is the
 * one part of it a plain sentence could have done instead.
 *
 * **The last row of the conversation — not a band, not a dialog, and no longer
 * a surface over the log.** All four have been built and the three that are gone
 * failed in three different directions. Pinned *in* the band above the composer
 * it was a 46vh scroller wedged into the gap between the log and the box,
 * competing with both for height — every pixel it gained came out of the log's
 * scroller. As a modal *dialog* it had all the room it wanted and took the
 * conversation away to get it: a scrim over the log, no scrolling, and a question
 * you cannot answer without re-reading the last three tool calls is exactly the
 * question this tool asks. Floating over the tail of the log fixed the scrim and
 * kept the scrolling, but it still *covered* the last few messages — the ones the
 * question is almost always about — and it read as something the app had put on
 * top of the chat rather than as something Claude had said in it.
 *
 * So it is simply a row: the last child of the log column, in the flow, after
 * every message and after the turn clock. It scrolls with the conversation
 * because it is part of it, it can be as tall as it likes (the log is a scroller
 * already, and it needs no cap and no measurement of the room above the
 * composer), nothing is covered, and the answer you give lands directly under
 * the messages that prompted it. Scrolling up to re-read is the ordinary gesture
 * it always was, and the card is still there when you come back down.
 *
 * The cost is the one thing a band buys and this does not: it can scroll out of
 * sight. That is why the *other* two blocking cards stay pinned — a plan's
 * approve/reject must not disappear behind the plan body — while this one can
 * afford it, being both tall enough to be hard to lose and the thing the tail
 * follows to on arrival. The composer's placeholder says "Answer above" for the
 * case where you have scrolled away from it anyway.
 *
 * The way out of a question you would rather not answer is still "Chat about
 * this", which is a real answer to the tool rather than a cancel — there is no
 * dismiss, because dismissing would leave the CLI blocked with nothing on screen
 * saying so. Esc keeps its single meaning, interrupt the turn, served by
 * ChatView's window-level handler.
 *
 * Layout still follows the CLI's own dialog: a vertical option list, and — for a
 * single-select question whose options carry previews — the focused option's
 * preview beside it, with a notes field under it. `focus` is the option the
 * preview is showing and is deliberately *not* the selection: you move through
 * the list to compare, and picking is a separate act.
 *
 * It is set in **sans**, alone in this window. Everything else here is mono
 * because it is a transcript of a terminal-shaped conversation; this is a form,
 * with checkboxes and radio buttons and prose descriptions, and mono made it
 * read as terminal output you were somehow expected to click. The preview pane
 * is the exception and stays mono — see the note on it.
 */
function QuestionCard({
  questions,
  onAnswer
}: {
  questions: ChatQuestion[]
  onAnswer: (a: ChatAnswer) => void
}): React.ReactElement {
  /** ticked option labels, per question */
  const [picks, setPicks] = React.useState<Record<string, string[]>>({})
  /** the "Other" free text, per question, and whether it is armed */
  const [other, setOther] = React.useState<Record<string, string>>({})
  const [otherOn, setOtherOn] = React.useState<Record<string, boolean>>({})
  /** notes, offered only where the CLI offers them: preview questions */
  const [notes, setNotes] = React.useState<Record<string, string>>({})
  /** which option's preview is on screen — cursor, not selection */
  const [focus, setFocus] = React.useState<Record<string, string>>({})

  const pick = (q: ChatQuestion, label: string): void => {
    setFocus((f) => ({ ...f, [q.question]: label }))
    setPicks((p) => {
      const cur = p[q.question] ?? []
      if (!q.multiSelect) return { ...p, [q.question]: [label] }
      return {
        ...p,
        [q.question]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]
      }
    })
    // Single-select is exclusive with Other in both directions, or picking an
    // option would silently send a second answer nobody can see.
    if (!q.multiSelect) setOtherOn((o) => ({ ...o, [q.question]: false }))
  }

  const armOther = (q: ChatQuestion): void => {
    setOtherOn((o) => ({ ...o, [q.question]: !o[q.question] }))
    if (!q.multiSelect) setPicks((p) => ({ ...p, [q.question]: [] }))
  }

  /** What this question will send: ticked labels plus a non-empty Other. */
  const valuesFor = (q: ChatQuestion): string[] => {
    const v = [...(picks[q.question] ?? [])]
    const t = (other[q.question] ?? '').trim()
    if (otherOn[q.question] && t) v.push(t)
    return v
  }

  const answersFor = (): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const q of questions) {
      const v = valuesFor(q)
      // Joined with `", "` rather than sent as an array: that is what the CLI's
      // own dialog submits, and its result builder splits on exactly that
      // string to decide whether every pick was a real option.
      if (v.length > 0) out[q.question] = v.join(', ')
    }
    return out
  }

  const notesFor = (): Record<string, string> | undefined => {
    const out: Record<string, string> = {}
    for (const q of questions) {
      const n = (notes[q.question] ?? '').trim()
      if (n) out[q.question] = n
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  const ready = questions.every((q) => valuesFor(q).length > 0)
  const answer = (clarify?: true): void =>
    onAnswer({ behavior: 'question', answers: answersFor(), notes: notesFor(), clarify })

  // Focus the card on mount, so Enter and Esc reach it without the user having
  // to click into it first. It cannot light the global focus ring — that rule is
  // a `box-shadow`, and the inline shadow below wins. Focus is the *only* thing
  // this card takes from the page, and it gives it back the moment you click
  // anywhere else, which is the difference between this and the modal it used to
  // be. `preventScroll` because focusing an element inside a scroller scrolls it
  // into view: the log's own tail-follow decides whether to move, and it already
  // knows not to yank someone who has scrolled up to read.
  const panelRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    panelRef.current?.focus({ preventScroll: true })
  }, [])

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      // Enter answers, from anywhere in the card including the two text fields —
      // one handler rather than one per input, which is also what keeps "the
      // button is disabled but Enter still sends" from happening.
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && ready) {
          e.preventDefault()
          answer()
        }
      }}
      style={{
        // No `maxHeight` and no inner scroller: the log is the scroller, and a
        // card in the flow that capped itself would put a second one inside it —
        // the wheel dying halfway down a preview is exactly the thing this
        // window keeps being bitten by.
        marginTop: 14,
        background: CHAT.card,
        border: `1px solid ${CHAT.borderCard}`,
        // The `hold` edge every blocking surface wears, so a question and a plan
        // awaiting approval are visibly the same kind of moment.
        borderTop: `2px solid ${CHAT.hold}`,
        borderRadius: CHAT.radiusCard,
        // A row's shadow, not a floating panel's — enough to lift it off the
        // page, nothing that claims to be above it.
        boxShadow: '0 6px 20px -10px var(--shadow)',
        animation: 'vdlg .16s ease',
        // No `fontFamily` of its own. This card used to be the app's one sans
        // exception — a form with checkboxes and prose descriptions, which in
        // mono read as terminal output that happened to be clickable. The app is
        // one face now, so the exception is gone with the second face; what tells
        // the form apart from the log is its border, its `hold` edge and its
        // fields, which is enough and was always doing most of the work.
        outline: 'none'
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          gap: 10,
          padding: '13px 18px',
          borderBottom: `1px solid ${CHAT.borderSoft}`
        }}
      >
        <span style={{ fontSize: 12.5, fontWeight: 700, color: CHAT.text }}>Claude is asking</span>
        {questions.length > 1 && (
          <span style={{ fontSize: 11.5, color: CHAT.dim3 }}>{questions.length} questions</span>
        )}
        <div style={{ flex: 1 }} />
        {/* The one place Esc is taught while a card is up. It does here what it
            does everywhere else in the chat: ends the turn. */}
        <span style={{ fontFamily: MONO, fontSize: 11.5, color: CHAT.dim4 }}>esc interrupts</span>
      </div>

      <div
        style={{
          padding: '16px 18px',
          display: 'grid',
          gap: 22,
          alignContent: 'start'
        }}
      >
        {questions.map((q) => {
          const withPreview = !q.multiSelect && q.options.some((o) => o.preview)
          const shown = focus[q.question] ?? q.options[0]?.label
          const chosen = picks[q.question] ?? []
          const list = (
            <div style={{ display: 'grid', gap: 6, alignContent: 'start' }}>
              {q.options.map((o) => (
                <OptionRow
                  key={o.label}
                  label={o.label}
                  description={o.description}
                  multi={q.multiSelect}
                  on={chosen.includes(o.label)}
                  focused={withPreview && shown === o.label}
                  onFocus={() => setFocus((f) => ({ ...f, [q.question]: o.label }))}
                  onClick={() => pick(q, o.label)}
                />
              ))}
              {/* Always present, because the CLI always adds it: "There should be
                  no 'Other' option, that will be provided automatically" is in
                  the schema the model is handed. Its text *is* the answer — the
                  dialog files it under the question like any label. */}
              <OptionRow
                label="Other"
                description="answer in your own words"
                multi={q.multiSelect}
                on={!!otherOn[q.question]}
                focused={false}
                onClick={() => armOther(q)}
              />
              {otherOn[q.question] && (
                // Enter is the panel's, not this field's — see the dialog's own
                // onKeyDown. Indented to the marker's text column, so it reads as
                // belonging to the row above rather than as a sixth option.
                <input
                  autoFocus
                  value={other[q.question] ?? ''}
                  onChange={(e) => setOther((o) => ({ ...o, [q.question]: e.target.value }))}
                  placeholder="Type your answer…"
                  spellCheck={false}
                  style={{
                    marginLeft: 27,
                    height: 32,
                    background: CHAT.well,
                    border: `1px solid ${CHAT.border}`,
                    color: CHAT.text,
                    fontSize: 12.5,
                    padding: '0 10px',
                    outline: 'none'
                  }}
                />
              )}
            </div>
          )

          return (
            <div key={q.question}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 9,
                  marginBottom: 8,
                  flexWrap: 'wrap'
                }}
              >
                {q.header && (
                  <span
                    style={{
                      fontFamily: MONO,
                      fontSize: 11.5,
                      letterSpacing: '.04em',
                      textTransform: 'uppercase',
                      padding: '2px 6px',
                      borderRadius: CHAT.radius,
                      border: `1px solid ${CHAT.border}`,
                      color: CHAT.hold,
                      flex: 'none'
                    }}
                  >
                    {q.header}
                  </span>
                )}
                <span
                  style={{
                    fontSize: TYPE.prose + 0.5,
                    color: CHAT.text,
                    flex: 1,
                    minWidth: 0,
                    overflowWrap: 'anywhere'
                  }}
                >
                  {q.question}
                </span>
                {/* Whether more than one answer is allowed is not derivable from
                    the options, and getting it wrong is a silently wrong answer
                    rather than a visible error. A pill rather than the mono hint
                    it was: it is a *rule about this control*, and it sits beside
                    controls that now look like controls. */}
                <span
                  style={{
                    flex: 'none',
                    fontSize: 11.5,
                    padding: '2px 9px',
                    borderRadius: 999,
                    background: CHAT.well,
                    border: `1px solid ${CHAT.borderCard}`,
                    color: CHAT.dim2
                  }}
                >
                  {q.multiSelect ? 'choose any' : 'choose one'}
                </span>
              </div>

              {withPreview ? (
                <div style={{ display: 'grid', gridTemplateColumns: '300px 1fr', gap: 14 }}>
                  {list}
                  <div style={{ minWidth: 0, display: 'grid', gap: 8, alignContent: 'start' }}>
                    {/* Markdown in a **monospace** box. The window root already
                        declares mono; this says it again on purpose, because
                        the CLI's own preview pane is Ink — a terminal grid
                        whatever the model wrote — and the tool's schema promises
                        the model that grid. A wrapper that ever restyles this
                        window must not quietly reflow an ASCII mockup. */}
                    {/* **Every option's preview is laid out, in one grid cell,
                        and all but the focused one are hidden.** The box is
                        therefore as tall and as wide as the *tallest* preview
                        from the moment it appears, and moving down the list
                        cannot change its size by a pixel.

                        This is load-bearing, and it is load-bearing again for
                        the reason it was written: the card is back **in** the
                        log's flow, so its height is the scroller's content
                        height. A five-line preview after a twenty-line one
                        would shrink the card, the log's ResizeObserver would
                        read that as the content changing height and re-pin the
                        tail — and merely *hovering* the options would jump the
                        conversation under the pointer. It survived a spell as a
                        floating card, which could not resize the scroller at
                        all, because it is also just better: a card that resizes
                        while you compare four options is its own bug, and
                        reserving the space costs nothing and needs no
                        arithmetic against the font metrics.

                        Sideways it scrolls; vertically it simply grows, and the
                        *log* takes it — the card has no scroller of its own, so
                        there is nothing here for a wheel to die in halfway down
                        a mockup. */}
                    <div
                      style={{
                        display: 'grid',
                        overflowX: 'auto',
                        padding: '8px 12px',
                        background: CHAT.well,
                        border: `1px solid ${CHAT.borderCard}`,
                        borderRadius: CHAT.radiusCard
                      }}
                    >
                      {q.options.map((o) => (
                        <div
                          key={o.label}
                          style={{
                            gridArea: '1 / 1',
                            visibility: shown === o.label ? 'visible' : 'hidden'
                          }}
                        >
                          {o.preview ? (
                            <Preview src={o.preview} />
                          ) : (
                            <span style={{ fontFamily: MONO, fontSize: 11.5, color: CHAT.dim3 }}>
                              no preview for this option
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                    <input
                      value={notes[q.question] ?? ''}
                      onChange={(e) => setNotes((n) => ({ ...n, [q.question]: e.target.value }))}
                      placeholder="Notes on this option (optional)…"
                      spellCheck={false}
                      style={{
                        height: 32,
                        background: CHAT.well,
                        border: `1px solid ${CHAT.border}`,
                        color: CHAT.text,
                        fontSize: 12.5,
                        padding: '0 10px',
                        outline: 'none'
                      }}
                    />
                  </div>
                </div>
              ) : (
                list
              )}
            </div>
          )
        })}
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '12px 18px',
          borderTop: `1px solid ${CHAT.borderSoft}`
        }}
      >
        <span style={{ fontFamily: MONO, fontSize: 11.5, color: CHAT.dim4 }}>
          {ready ? '⏎ answer' : 'pick an option to answer'}
        </span>
        <div style={{ flex: 1 }} />
        {/* Not a cancel. It denies the tool with the questions attached and a
            note that the user wants to talk first, so the composer message you
            type next lands in a turn that is already listening. */}
        <button onClick={() => answer(true)} style={secondaryButton}>
          Chat about this
        </button>
        {/* The answers map is keyed by question *text*: an `allow` without one
            yields "The user did not answer the questions." with no error
            raised anywhere, which would silently break the card. */}
        <button
          data-fill=""
          disabled={!ready}
          onClick={() => answer()}
          style={primaryButton(!ready)}
        >
          Answer
        </button>
      </div>
    </div>
  )
}

/**
 * The revert picker: your own messages, newest first, and choosing one winds the
 * conversation back to just before it.
 *
 * This is the one real **dialog** in the chat — root-mounted over the whole view,
 * behind a scrim, zoomed panel, focused on mount so the keyboard reaches it. The
 * question card was built the same way and is now a row in the log (see
 * QuestionCard), and the difference between the two is the whole argument: a
 * question is asked *about* the conversation and belongs in it, while this one
 * asks you to pick a message out of a list it prints for you — the conversation
 * behind it is not what you are reading.
 *
 * It stays **mono**. The sans exception exists for a *form*: checkboxes, radios,
 * prose written by the model. This is a list of sentences you typed, quoted back,
 * and a transcript excerpt set in sans stops looking like the thing it quotes.
 *
 * And the **backdrop dismisses**, where the question card has no dismiss at all.
 * That is the same distinction again: nothing is blocked here, nothing has
 * happened yet, and a picker you cannot click your way out of is a trap. Same
 * reason it has no Cancel button: Esc and the backdrop are both already there.
 *
 * What it does *not* do is warn. The list is the confirmation — you are choosing a
 * specific message by reading it — and a second dialog on top of a deliberate pick
 * from a list of quotes would be asking the same question twice.
 */
function RewindOverlay({
  targets,
  zoom,
  busy,
  error,
  onPick,
  onClose
}: {
  /** newest first, which is also the order the rows are drawn in */
  targets: { id: string; uuid: string; at: number; text: string }[]
  zoom: number
  /** a revert is in flight: several control round trips, not one */
  busy: boolean
  error?: string
  onPick: (entryId: string) => void
  onClose: () => void
}): React.ReactElement {
  // Starts at 0, like the composer's `/` list and unlike its `@` one: the top
  // row — go back one message — is the case this is opened for, and Enter has
  // no other meaning here that a default selection could take away.
  const [active, setActive] = React.useState(0)
  const panelRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    panelRef.current?.focus()
  }, [])

  const move = (d: number): void =>
    setActive((i) => (targets.length === 0 ? 0 : (i + d + targets.length) % targets.length))

  return (
    <div
      onMouseDown={onClose}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 31,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 22,
        background: 'var(--overlay)',
        animation: 'vover .12s ease'
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        // The panel swallows the backdrop's dismiss, so a click on a row is not
        // also a click on the way out.
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (busy) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            return move(1)
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            return move(-1)
          }
          if (e.key === 'Enter' && targets[active]) {
            e.preventDefault()
            onPick(targets[active].id)
          }
        }}
        style={{
          zoom,
          display: 'flex',
          flexDirection: 'column',
          width: 720,
          maxWidth: '100%',
          maxHeight: '100%',
          background: CHAT.card,
          border: `1px solid ${CHAT.borderCard}`,
          // Coral, not the `hold` amber: this is the `you` edge, and every row
          // under it is one of your messages.
          borderTop: `2px solid ${CHAT.you}`,
          borderRadius: CHAT.radiusCard,
          boxShadow: '0 28px 70px -22px var(--shadow)',
          animation: 'vdlg .16s ease',
          fontFamily: MONO,
          outline: 'none'
        }}
      >
        <div
          style={{
            flex: 'none',
            display: 'flex',
            alignItems: 'baseline',
            gap: 10,
            padding: '13px 18px',
            borderBottom: `1px solid ${CHAT.borderSoft}`
          }}
        >
          <span style={{ fontSize: 12.5, color: CHAT.text }}>Revert to a message</span>
          <div style={{ flex: 1 }} />
          <span style={{ fontSize: 11.5, color: CHAT.dim4 }}>
            {busy ? 'reverting…' : '↑↓ · ⏎ revert · esc cancel'}
          </span>
        </div>

        <div style={{ overflowY: 'auto', opacity: busy ? 0.5 : 1 }}>
          {targets.length === 0 && (
            <div style={{ padding: '16px 18px', fontSize: 11.5, color: CHAT.dim3 }}>
              Nothing to revert to yet.
            </div>
          )}
          {targets.map((t, i) => {
            const on = i === active
            return (
              <button
                key={t.uuid}
                disabled={busy}
                onMouseMove={() => !busy && setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!busy) onPick(t.id)
                }}
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 12,
                  width: '100%',
                  textAlign: 'left',
                  border: 0,
                  borderLeft: `2px solid ${on ? CHAT.you : 'transparent'}`,
                  background: on ? CHAT.hover : 'transparent',
                  fontFamily: MONO,
                  fontSize: 11.5,
                  padding: '7px 16px',
                  cursor: busy ? 'default' : 'pointer'
                }}
              >
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: on ? CHAT.text : CHAT.prose,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                  }}
                >
                  {firstLine(t.text)}
                </span>
                {/* What it costs, in the unit the user is actually deciding in.
                    The top row drops one message — itself — and each row below
                    drops one more, so the number is the row's own index + 1. */}
                <span style={{ flex: 'none', fontSize: 11.5, color: CHAT.dim4 }}>
                  {i === 0 ? 'last' : `−${i + 1} msgs`}
                </span>
                <span style={{ flex: 'none', fontSize: 11.5, color: CHAT.dim4 }}>
                  {formatElapsed(Date.now() - t.at)} ago
                </span>
              </button>
            )
          })}
        </div>

        <div
          style={{
            flex: 'none',
            borderTop: `1px solid ${CHAT.borderSoft}`,
            padding: '8px 18px',
            fontSize: 11.5,
            color: error ? CHAT.danger : CHAT.dim4
          }}
        >
          {error ??
            'The message comes off the conversation and back into the composer. Files Claude changed are not restored.'}
        </div>
      </div>
    </div>
  )
}

/** The first line of a message, for a one-row quote of it. */
function firstLine(md: string): string {
  const line = md
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean)
  return line ? (line.length > 140 ? `${line.slice(0, 139)}…` : line) : '(attachment only)'
}

/**
 * One selectable option: a real row you click, with a real control on it.
 *
 * It used to be a transparent line of text with `[x]` / `( )` typed in front of
 * it in mono — the CLI's own drawing, reproduced in a window that is not a
 * terminal. It read as terminal *output*: nothing about it said it could be
 * clicked, the arity was three ASCII characters wide, and the description
 * trailed off the end of the label as a second grey sentence. Now the row is a
 * filled surface with an edge, the marker is drawn (a rounded box with a tick, a
 * circle with a dot), and the description sits under the label where a line of
 * prose belongs.
 *
 * The marker still carries the *arity* — box for multi-select, radio for single
 * — so "choose any" is legible from the control as well as from the pill beside
 * the question.
 */
function OptionRow({
  label,
  description,
  multi,
  on,
  focused,
  onFocus,
  onClick
}: {
  label: string
  description?: string
  multi: boolean
  on: boolean
  /** the option whose preview is showing — a cursor, not the selection */
  focused: boolean
  onFocus?: () => void
  onClick: () => void
}): React.ReactElement {
  const [hover, setHover] = React.useState(false)
  const lit = hover || focused
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => {
        setHover(true)
        onFocus?.()
      }}
      onMouseLeave={() => setHover(false)}
      onFocus={onFocus}
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 11,
        width: '100%',
        textAlign: 'left',
        padding: '10px 12px',
        border: `1px solid ${on ? CHAT.hold : lit ? CHAT.border : CHAT.borderCard}`,
        borderRadius: CHAT.radiusCard,
        // A ticked row is tinted in the hold hue at low alpha — the same hue the
        // marker and the dialog's top edge carry, so one colour means "this is
        // the decision" throughout the card.
        background: on ? 'var(--accent2-soft)' : lit ? CHAT.hover : CHAT.well,
        cursor: 'pointer',
        transition: 'background .12s, border-color .12s'
      }}
    >
      <Marker multi={multi} on={on} />
      <span style={{ display: 'grid', gap: 3, minWidth: 0, overflowWrap: 'anywhere' }}>
        <span style={{ fontSize: 12.5, fontWeight: 500, color: on ? CHAT.text : CHAT.prose }}>
          {label}
        </span>
        {description && (
          <span style={{ fontSize: 11.5, lineHeight: 1.45, color: CHAT.dim2 }}>{description}</span>
        )}
      </span>
    </button>
  )
}

/**
 * The checkbox or the radio, drawn rather than typed.
 *
 * A native `<input type=checkbox>` was the other option and loses on the same
 * ground everything else in this window does: it would arrive wearing the OS's
 * blue against a palette that has no blue in it, and `accent-color` styles the
 * fill and nothing else. Sixteen pixels of border and a tick is the whole
 * control, and it can then be tinted with `CHAT.hold` like the row it sits on.
 *
 * (The "a palette that has no blue in it" argument that used to be here is no
 * longer true — the app has exactly one blue and it is `--accent`. What is still
 * true is the rest of it: `accent-color` styles the fill and nothing else, so a
 * native control could not carry the `hold` hue this card is built around.)
 */
function Marker({ multi, on }: { multi: boolean; on: boolean }): React.ReactElement {
  return (
    <span
      aria-hidden
      style={{
        flex: 'none',
        width: 16,
        height: 16,
        // The label's cap-height, not its line box — a marker centred on a
        // two-line option floats between the two lines.
        marginTop: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: multi ? CHAT.radius : '50%',
        border: `1.5px solid ${on ? CHAT.hold : CHAT.dim4}`,
        // Filled for a tick, hollow for a dot: a filled circle with a dot in it
        // is unreadable at 16px, and a hollow box with a tick floating in it is
        // the weaker of the two checkbox drawings.
        background: on && multi ? CHAT.hold : 'transparent',
        transition: '.12s'
      }}
    >
      {on &&
        (multi ? (
          // Dark ink, not `onAccent`. The box is filled with `hold`, which is a
          // *light* warm hue — the white a filled `--send` or `--accent` takes
          // has nothing to sit against here.
          <Check size={11} color="var(--on-accent2)" />
        ) : (
          <span style={{ width: 7, height: 7, borderRadius: '50%', background: CHAT.hold }} />
        ))}
    </span>
  )
}

/**
 * One line of chrome above the composer: a sentence, then its buttons.
 *
 * It used to take a `column` prop for the question card to stack itself in.
 * That card is a dialog now and this is a row again — which is all it was ever
 * good at, and the reason the question outgrew it.
 */
function Bar({ hue, children }: { hue: string; children: React.ReactNode }): React.ReactElement {
  return (
    <div
      style={{
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 13,
        padding: '11px 14px',
        marginBottom: 10,
        background: CHAT.card,
        border: `1px solid ${CHAT.borderCard}`,
        borderTop: `2px solid ${hue}`,
        borderRadius: CHAT.radiusCard
      }}
    >
      {children}
    </div>
  )
}

// The app's one filled blue, same as "Add project" — this is the button that
// commits an answer, and there is no second primary anywhere in the window for
// it to be confused with.
function primaryButton(disabled: boolean): React.CSSProperties {
  return {
    flex: 'none',
    height: 32,
    padding: '0 16px',
    border: 0,
    borderRadius: CHAT.radius,
    background: disabled ? CHAT.well : 'var(--accent)',
    color: disabled ? CHAT.dim2 : 'var(--accent-fg)',
    fontSize: 12.5,
    fontWeight: 500,
    cursor: disabled ? 'default' : 'pointer'
  }
}

const secondaryButton: React.CSSProperties = {
  flex: 'none',
  height: 32,
  padding: '0 16px',
  border: '1px solid var(--border-strong)',
  borderRadius: CHAT.radius,
  background: 'transparent',
  color: CHAT.dim,
  fontSize: 12.5,
  cursor: 'pointer'
}

/**
 * Pending chips and refusals share one surface. A refusal is the same chip in a
 * failed state, carrying its reason, and cannot be sent — the error attaches to
 * the thing that caused it, rather than to a toast that disappears while you are
 * reading it or a log row that never went to the model.
 */
function ChipStrip({
  chips,
  onRemove
}: {
  chips: PendingChip[]
  onRemove: (id: string) => void
}): React.ReactElement {
  return (
    <div
      style={{
        flex: 'none',
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        padding: '8px 14px',
        marginBottom: 10,
        background: CHAT.card,
        border: `1px solid ${CHAT.borderCard}`,
        borderRadius: CHAT.radiusCard
      }}
    >
      {chips.map((c) => (
        <div
          key={c.id}
          style={{
            display: 'flex',
            // `center`, not `baseline`: a thumbnail has no baseline to sit on, and
            // on a baseline row it hangs the whole line off its bottom edge.
            alignItems: 'center',
            gap: 9,
            fontFamily: MONO,
            fontSize: 11.5,
            color: c.ok ? CHAT.dim : CHAT.danger
          }}
        >
          {/* The picture rather than a glyph, and free: the composer already read
              the file to build the attachment, so the bytes are right here — no
              fetch, no handle, nothing to evict. This is the half of the preview
              that answers "did I attach the right screenshot", which is the
              question you have *before* pressing Enter. */}
          {c.ok && c.attachment.kind === 'image' ? (
            <img
              src={`data:${c.attachment.mediaType};base64,${c.attachment.data}`}
              alt=""
              style={{
                flex: 'none',
                width: 34,
                height: 34,
                objectFit: 'cover',
                borderRadius: CHAT.radius,
                border: `1px solid ${CHAT.borderCard}`,
                background: CHAT.inset
              }}
            />
          ) : (
            <span style={{ flex: 'none' }}>{c.ok ? '≡' : '⚠'}</span>
          )}
          <span style={{ color: CHAT.text }}>{c.ok ? c.attachment.name : c.name}</span>
          <span style={{ flex: 1, minWidth: 0, opacity: 0.8, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {c.ok ? c.detail : c.reason}
          </span>
          <button
            onClick={() => onRemove(c.id)}
            style={{
              flex: 'none',
              border: 0,
              background: 'transparent',
              color: CHAT.dim3,
              cursor: 'pointer',
              padding: '0 4px'
            }}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

/** One row of either typeahead. `node` is what marks it as a file rather than a command. */
export interface TypeaheadRow {
  key: string
  /** what is inserted, and what is shown in the bright column */
  name: string
  detail?: string
  node?: MountNode
}

/**
 * The rows behind the composer's two typeaheads.
 *
 * The `/` list is `slash_commands[]` + `skills[]`, showing **name and source
 * only** — `init` carries names and nothing else, so there are no descriptions,
 * no argument-hints, no per-command forms. Picking inserts `/name ` and
 * dismisses; everything after is free text, including the second `/foo` in
 * `/loop 5m /foo`. The composer never parses a command: every `/…` is forwarded
 * verbatim and whatever happens next is Claude Code's business, which is what
 * keeps this from rotting as the CLI ships new commands.
 *
 * Prefix matches sort first. Typing `co` means you are reaching for something
 * that *starts* `co`, and burying `compact` under `add-dir` because the latter
 * happens to contain the letters is what makes a list feel like it is not
 * listening.
 */
function typeaheadRows(
  menu: { kind: 'slash' | 'at'; query: string },
  commands: string[],
  tree: MountNode[]
): TypeaheadRow[] {
  const q = menu.query.toLowerCase()
  if (menu.kind === 'slash') {
    // Deduped: `init` reports `slash_commands[]` and `skills[]` separately and
    // the two overlap (`code-review`, `update-config` are both), so the raw
    // concatenation lists them twice — and React, keying on the name, warns
    // about it. One name is one row whichever list it came from; the CLI
    // decides what it means, exactly as the never-parse rule says.
    return [...new Set(commands.map((c) => c.replace(/^\//, '')))]
      .filter((c) => c.toLowerCase().includes(q))
      .sort((a, b) => {
        const rank = (s: string): number => (s.toLowerCase().startsWith(q) ? 0 : 1)
        return rank(a) - rank(b) || a.localeCompare(b)
      })
      .slice(0, 12)
      .map((c) => ({ key: c, name: `/${c}` }))
  }
  return flattenTree(tree)
    .filter((n) => n.type === 'file' && n.name.toLowerCase().includes(q))
    .slice(0, 12)
    .map((n) => ({ key: n.containerPath, name: n.name, detail: n.containerPath, node: n }))
}

/**
 * The list itself: rows, one highlight, and a line saying how to drive it.
 *
 * The highlight is `active`, which the composer owns — the keyboard and the
 * mouse move the same selection, so hovering row four and pressing Tab twice
 * takes row four rather than whatever the keyboard was pointing at privately.
 */
function Typeahead({
  rows,
  active,
  enterSends,
  onHover,
  onPick
}: {
  rows: TypeaheadRow[]
  active: number | null
  /** the highlighted row is already typed out, so Enter sends it as it stands */
  enterSends: boolean
  onHover: (i: number) => void
  onPick: (row: TypeaheadRow) => void
}): React.ReactElement {
  const activeRef = React.useRef<HTMLButtonElement>(null)
  // Twelve rows do not fit in 240px, so the highlight can be driven off the
  // bottom of the list — which reads as the arrows having stopped working. Only
  // `nearest`: a row already on screen must not move, or every mouse-move over
  // the list would jog it under the pointer.
  React.useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <div
      style={{
        marginBottom: 10,
        background: CHAT.card,
        border: `1px solid ${CHAT.borderCard}`,
        borderRadius: CHAT.radiusCard,
        overflow: 'hidden'
      }}
    >
      <div style={{ maxHeight: 240, overflowY: 'auto' }}>
        {rows.map((r, i) => {
          const on = i === active
          return (
            <button
              key={r.key}
              ref={on ? activeRef : undefined}
              onMouseMove={() => onHover(i)}
              onMouseDown={(e) => {
                // mousedown, not click: a blur would close this before the click.
                e.preventDefault()
                onPick(r)
              }}
              style={{
                display: 'flex',
                gap: 10,
                width: '100%',
                textAlign: 'left',
                border: 0,
                borderLeft: `2px solid ${on ? CHAT.you : 'transparent'}`,
                background: on ? CHAT.hover : 'transparent',
                color: CHAT.dim,
                fontFamily: MONO,
                fontSize: 11.5,
                padding: '6px 14px',
                cursor: 'pointer'
              }}
            >
              <span style={{ color: on ? CHAT.text : CHAT.prose }}>{r.name}</span>
              {r.detail && (
                <span
                  style={{
                    color: CHAT.dim3,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                  }}
                >
                  {r.detail}
                </span>
              )}
            </button>
          )
        })}
      </div>
      {/* The same argument as the composer's own footer: Tab and the arrows are
          free affordances that nobody can find, so they are written down once
          where they apply. */}
      <div
        style={{
          borderTop: `1px solid ${CHAT.borderSoft}`,
          padding: '4px 14px',
          fontFamily: MONO,
          fontSize: 11.5,
          color: CHAT.dim4
        }}
      >
        {active === null
          ? 'tab · ↑↓ select'
          : enterSends
            ? 'tab insert · ⏎ send · ↑↓ next · esc dismiss'
            : 'tab · ⏎ insert · ↑↓ next · esc dismiss'}
      </div>
    </div>
  )
}

/**
 * The chat's find bar.
 *
 * Its own component rather than a reuse of TerminalView's, because the two share
 * a shape and nothing else: that one drives an xterm addon over a canvas and
 * reports the addon's own occurrence index, this one drives a list of DOM rows
 * and reports a position in it. What they *do* share is the chord, the counter's
 * place, Enter / Shift+Enter and Esc — the muscle memory, which is the part worth
 * keeping identical.
 *
 * It takes layout at the top of the log rather than floating over it. The
 * terminal's has to float, because anything taking space there resizes the pty
 * and makes the TUI repaint; a chat has no such constraint, and a bar that
 * covers the first row of what you searched is a worse trade than 34 pixels.
 */
function ChatFindBar({
  query,
  inputRef,
  hits,
  at,
  clipped,
  earlier,
  onLoadEarlier,
  onTerm,
  onToggleCase,
  onStep,
  onClose
}: {
  query: FindQuery
  inputRef: React.RefObject<HTMLInputElement>
  hits: number
  at: number
  /** some tool body in the log is clipped, so its full text was not searched */
  clipped: boolean
  /** how many entries main holds that the renderer has not mounted */
  earlier: number
  onLoadEarlier: () => void
  onTerm: (term: string) => void
  onToggleCase: () => void
  onStep: (back: boolean) => void
  onClose: () => void
}): React.ReactElement {
  const empty = !query.term
  const none = !empty && hits === 0
  const counter = empty ? '' : none ? 'no matches' : `${at + 1}/${hits}`

  return (
    <div
      style={{
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: `0 ${EDGE}px`,
        height: 34,
        background: CHAT.header,
        borderBottom: `1px solid ${CHAT.border}`
      }}
    >
      <span style={{ display: 'flex', color: CHAT.dim3, flex: 'none' }}>
        <Search size={13} />
      </span>
      <input
        ref={inputRef}
        value={query.term}
        autoFocus
        spellCheck={false}
        placeholder="Find in conversation"
        onChange={(e) => onTerm(e.target.value)}
        onKeyDown={(e) => {
          // Kept off the view root's capture handler and off the composer: while
          // this input has focus it owns every key it names.
          e.stopPropagation()
          if (e.key === 'Enter') {
            e.preventDefault()
            onStep(e.shiftKey)
          }
          if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
          }
          if (e.ctrlKey && e.key.toLowerCase() === 'f') {
            e.preventDefault()
            inputRef.current?.select()
          }
        }}
        style={{
          width: 200,
          height: 24,
          background: 'transparent',
          border: 0,
          color: CHAT.text,
          fontFamily: MONO,
          fontSize: 12.5,
          padding: 0,
          outline: 'none',
          boxShadow: 'none'
        }}
      />
      <span
        style={{
          minWidth: 62,
          fontFamily: MONO,
          fontSize: 11.5,
          color: none ? CHAT.danger : CHAT.dim3,
          flex: 'none'
        }}
      >
        {counter}
      </span>
      <FindBtn title="Match case" active={query.caseSensitive} onClick={onToggleCase}>
        <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.3px' }}>Aa</span>
      </FindBtn>
      <FindBtn title="Previous match (Shift+Enter)" onClick={() => onStep(true)}>
        <Chevron size={13} style={{ transform: 'rotate(-90deg)' }} />
      </FindBtn>
      <FindBtn title="Next match (Enter)" onClick={() => onStep(false)}>
        <Chevron size={13} style={{ transform: 'rotate(90deg)' }} />
      </FindBtn>

      <div style={{ flex: 1 }} />

      {/* What was *not* searched, stated rather than left to be discovered. Both
          notes are about the same thing — the renderer holds a clipped view of a
          conversation main holds whole — and both offer the one action that
          widens it. */}
      {earlier > 0 && (
        <button
          onClick={onLoadEarlier}
          title="Earlier messages are not loaded, so they were not searched"
          style={{
            fontFamily: MONO,
            fontSize: 11,
            border: `1px solid ${CHAT.border}`,
            background: 'transparent',
            color: CHAT.dim3,
            padding: '2px 8px',
            cursor: 'pointer',
            flex: 'none'
          }}
        >
          {earlier} earlier not searched
        </button>
      )}
      {clipped && (
        <span
          title="A long tool result is clipped until you expand it; only the part on screen was
            searched."
          style={{ fontFamily: MONO, fontSize: 11, color: CHAT.dim4, flex: 'none' }}
        >
          clipped bodies skipped
        </span>
      )}
      <FindBtn title="Close (Esc)" onClick={onClose}>
        <Close size={12} />
      </FindBtn>
    </div>
  )
}

function FindBtn({
  title,
  active,
  onClick,
  children
}: {
  title: string
  active?: boolean
  onClick: () => void
  children: React.ReactNode
}): React.ReactElement {
  const [hover, setHover] = React.useState(false)
  return (
    <button
      title={title}
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      // The bar's input stays focused through a button press, so Enter keeps
      // stepping after you have clicked one.
      onMouseDown={(e) => e.preventDefault()}
      style={{
        width: 24,
        height: 24,
        flex: 'none',
        border: 0,
        background: active ? CHAT.hover : hover ? CHAT.inset : 'transparent',
        color: active || hover ? CHAT.text : CHAT.dim2,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: 'pointer'
      }}
    >
      {children}
    </button>
  )
}

/**
 * The log's scrollbar.
 *
 * **There is exactly one scrollbar on the log and this is it.** The native one
 * is turned off (`vchat-log` in GLOBAL_CSS) rather than left alongside, because
 * two bars down one column are two answers to "where am I". So this takes the
 * whole job: the thumb drags, the track is clickable, and the wheel over it
 * scrolls the log underneath.
 *
 * It carried a mark per message and per compaction for a while, as a map of the
 * conversation. That is gone: eight pixels of notches down the edge of a reading
 * column is visual noise on every row, and the thing it was for — finding what
 * you asked and getting back to it — is what the `Outline` rail already does,
 * with room for the words themselves. A scrollbar only has to say where you are.
 *
 * **An overlay, never a flex item.** The log and the composer share `CHAT_EDGE`
 * so a message and the box you answer in line up; a rail that took layout width
 * would move one of those edges and not the other. It sits over the log's own
 * right gutter, which at every zoom the app allows is wider than it is — the
 * right edge because that is where a scrollbar belongs and where the hand
 * already goes. It is a sibling of the scroller rather than a child, because an
 * absolutely positioned child of a scroll container scrolls away with the
 * content.
 *
 * **Nothing here re-renders.** The thumb is sized and positioned straight onto
 * the DOM from a rAF-coalesced ResizeObserver and scroll listener — a streaming
 * turn grows the log ~25 times a second, and a `setState` per observation would
 * repaint this on every one of them. Its props are refs, so the memo holds.
 */
const ScrollRail = React.memo(function ScrollRail({
  logRef,
  contentRef
}: {
  logRef: React.RefObject<HTMLDivElement>
  /** watched, not measured: only its *growth* tells the thumb to resize */
  contentRef: React.RefObject<HTMLDivElement>
}): React.ReactElement {
  const railRef = React.useRef<HTMLDivElement>(null)
  const thumbRef = React.useRef<HTMLDivElement>(null)
  /** Drag and hover only change the thumb's paint, so they are the one bit of
   *  state here — and they change nothing that has a height. */
  const [active, setActive] = React.useState(false)
  const [hover, setHover] = React.useState(false)

  React.useEffect(() => {
    const log = logRef.current
    const content = contentRef.current
    const rail = railRef.current
    if (!log || !content || !rail) return

    let queued = 0
    const layout = (): void => {
      queued = 0
      const railH = rail.clientHeight
      const thumb = thumbRef.current
      if (railH <= 0 || !thumb) return
      const range = log.scrollHeight
      const over = range - log.clientHeight
      // Nothing to scroll: no thumb, and the strip stops taking the pointer so
      // it cannot swallow a text selection that runs to the very right edge.
      // This is the native bar's own behaviour, restated.
      rail.style.pointerEvents = over > 1 ? 'auto' : 'none'
      if (over <= 1) {
        thumb.style.display = 'none'
        return
      }
      thumb.style.display = 'block'
      // A floor, or a very long conversation's viewport is a sub-pixel sliver.
      const h = Math.max(24, Math.round((log.clientHeight / range) * railH))
      thumb.style.height = `${h}px`
      thumb.style.top = `${Math.round((log.scrollTop / over) * (railH - h))}px`
    }

    // Coalesced to a frame: a streaming turn grows the content on every token
    // and the observer fires for each, and there is no point measuring a layout
    // twice before it is painted once.
    const schedule = (): void => {
      if (queued) return
      queued = requestAnimationFrame(layout)
    }

    const ro = new ResizeObserver(schedule)
    ro.observe(content)
    ro.observe(log)
    log.addEventListener('scroll', schedule, { passive: true })
    schedule()
    return () => {
      if (queued) cancelAnimationFrame(queued)
      ro.disconnect()
      log.removeEventListener('scroll', schedule)
    }
  }, [logRef, contentRef])

  /**
   * Drag the thumb, or click the track to send it there.
   *
   * One handler for both: a click on the track is a drag that began with the
   * thumb centred under the cursor, which is what makes "click, then keep
   * moving" work the way it does on a real scrollbar. The grab offset is kept
   * so the thumb does not jump under the pointer when a drag starts on its edge.
   *
   * Nothing here touches the tail pin directly — assigning `scrollTop` fires the
   * log's own scroll handler, which is the one place that decides whether the
   * log is following the tail.
   */
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const rail = railRef.current
    const log = logRef.current
    const thumb = thumbRef.current
    if (!rail || !log || !thumb || thumb.style.display === 'none') return
    e.preventDefault()
    // A drag turns a fraction into a position, so the fraction has to be of the
    // real height or the log jitters under the pointer as rows get drawn.
    measureRows(log)
    const rect = rail.getBoundingClientRect()
    const thumbH = thumb.offsetHeight
    const within = e.clientY - rect.top - thumb.offsetTop
    const grab = within >= 0 && within <= thumbH ? within : thumbH / 2

    const to = (clientY: number): void => {
      const travel = rect.height - thumbH
      if (travel <= 0) return
      const f = Math.min(1, Math.max(0, (clientY - rect.top - grab) / travel))
      log.scrollTop = f * (log.scrollHeight - log.clientHeight)
    }
    to(e.clientY)
    setActive(true)

    const move = (ev: PointerEvent): void => to(ev.clientY)
    const up = (): void => {
      setActive(false)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    // On `window`, not on the element: a drag that leaves the 10px strip — which
    // is every drag — must keep scrolling, and must end wherever it is released.
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return (
    <div
      ref={railRef}
      onPointerDown={onPointerDown}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      // The rail lies over the log rather than beside it, so a wheel on it would
      // otherwise land on nothing. Forwarded rather than swallowed: this is the
      // scrollbar, and scrolling is the least surprising thing it can do.
      onWheel={(e) => {
        const log = logRef.current
        if (log) log.scrollTop += e.deltaY
      }}
      style={{
        position: 'absolute',
        // The right edge, where a scrollbar belongs and where the hand already
        // goes. It was on the left only because it began life as an index of
        // the conversation rather than as the bar itself.
        right: 0,
        top: 0,
        bottom: 0,
        width: RAIL_W,
        // Toggled to `none` by `layout` while there is nothing to scroll.
        pointerEvents: 'auto',
        // The track appears under the pointer and is invisible otherwise. A
        // permanent line down the edge of a reading column is one more rule the
        // eye has to ignore on every row; a scrollbar only has to be *findable*.
        background: hover || active ? CHAT.hover : 'transparent',
        transition: 'background 120ms linear',
        cursor: 'default',
        zIndex: 1
      }}
    >
      <div
        ref={thumbRef}
        style={{
          position: 'absolute',
          // The full width of the rail. An inset thumb in a strip this narrow
          // reads as a tick sitting in a channel rather than as the bar itself.
          right: 0,
          width: RAIL_W,
          borderRadius: RAIL_W / 2,
          // Three states, quietest first — this sits in the corner of the eye
          // for the whole session and is only ever aimed at deliberately.
          background: active ? CHAT.dim3 : hover ? CHAT.dim4 : CHAT.border,
          transition: 'background 120ms linear'
        }}
      />
    </div>
  )
})

/**
 * The rail's width.
 *
 * Narrower than the log's own gutter at every zoom the app allows: the column is
 * inset by `CHAT_EDGE` and `CHAT_EDGE` is 14, so even at 0.7× the rail still
 * clears the widest row's edge — by 2px, which is the margin, so this does not
 * grow without re-checking that zoom. It is also about as narrow as a pointer
 * target can honestly be, which is why the thumb has a 24px floor and the track
 * takes a click.
 */
const RAIL_W = 8

/**
 * The turn outline: what you asked, in order, as a rail you can jump from.
 *
 * `MOUNT_WINDOW` is 300 entries with a "load earlier" behind it, and a long
 * conversation is scrollable but not navigable — the revert picker already
 * proved the useful shape (your own messages, in order, each addressable) and
 * this is that list without the destructive verb.
 *
 * It reaches exactly as far back as the log is loaded, which is the same honest
 * boundary the revert picker draws, and for the same reason: both are derived
 * from `entries` rather than fetched.
 *
 * **Not zoomed.** `chatZoom` scales the log and the composer because they are
 * the thing being read; the rail is chrome, and a 220% index would take half the
 * window to say the same thing. It does take the zoom as a prop to size its own
 * width against — a rail that stayed 240px while the text beside it doubled
 * would read as having shrunk.
 */
function Outline({
  turns,
  clocks,
  agents,
  activeId,
  zoom,
  onPick,
  onClose
}: {
  turns: { id: string; at: number; text: string; turn: number }[]
  clocks: Map<number, { durationMs?: number; tokens?: number }>
  /** agents launched per turn — a turn that fanned out is one worth finding */
  agents: Map<number, number>
  /** the current find hit, so the rail agrees with the log about where you are */
  activeId: string | null
  zoom: number
  onPick: (id: string) => void
  onClose: () => void
}): React.ReactElement {
  return (
    <div
      className="vchat-scroll"
      style={{
        flex: 'none',
        width: Math.round(248 * Math.min(zoom, 1.4)),
        overflowY: 'auto',
        borderLeft: `1px solid ${CHAT.border}`,
        background: CHAT.header
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '0 8px 0 12px',
          height: 34,
          position: 'sticky',
          top: 0,
          background: CHAT.header,
          borderBottom: `1px solid ${CHAT.border}`,
          fontFamily: MONO,
          fontSize: 11,
          letterSpacing: '.04em',
          textTransform: 'uppercase',
          color: CHAT.dim3
        }}
      >
        outline
        <span style={{ color: CHAT.dim4, letterSpacing: 0, textTransform: 'none' }}>
          {turns.length} {turns.length === 1 ? 'turn' : 'turns'}
        </span>
        <div style={{ flex: 1 }} />
        <FindBtn title="Hide outline" onClick={onClose}>
          <Close size={12} />
        </FindBtn>
      </div>
      {turns.map((t) => {
        const clock = clocks.get(t.turn)
        const on = t.id === activeId
        return (
          <button
            key={t.id}
            onClick={() => onPick(t.id)}
            title={t.text}
            style={{
              display: 'block',
              width: '100%',
              textAlign: 'left',
              border: 0,
              borderLeft: `2px solid ${on ? CHAT.you : 'transparent'}`,
              background: on ? CHAT.hover : 'transparent',
              padding: '7px 10px 8px 12px',
              cursor: 'pointer',
              // A rail is a list of siblings; without this each row's bottom
              // edge is the next one's top edge and the whole thing reads as one
              // block of text.
              borderBottom: `1px solid ${CHAT.borderSoft}`
            }}
          >
            <div
              style={{
                display: 'flex',
                gap: 8,
                fontFamily: MONO,
                fontSize: 10.5,
                color: CHAT.dim4,
                marginBottom: 3
              }}
            >
              <span>{clockOf(t.at)}</span>
              {/* Only once the turn has finished. A running turn has no duration
                  to report and the log's own clock is already saying so. */}
              {clock?.durationMs !== undefined && (
                <span>{Math.round(clock.durationMs / 1000)}s</span>
              )}
              {clock?.tokens ? <span>↓{tok(clock.tokens)}</span> : null}
              {agents.get(t.turn) ? (
                <span style={{ color: CHAT.agent }} title="agents this turn launched">
                  ◆ {agents.get(t.turn)}
                </span>
              ) : null}
            </div>
            <div
              style={{
                fontSize: 12,
                lineHeight: 1.4,
                color: on ? CHAT.text : CHAT.dim,
                // Two lines, then an ellipsis: enough to tell two turns apart,
                // never enough for one long prompt to own the rail.
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                overflowWrap: 'anywhere'
              }}
            >
              {t.text.trim() || '(no text)'}
            </div>
          </button>
        )
      })}
      {turns.length === 0 && (
        <div style={{ padding: '18px 12px', fontFamily: MONO, fontSize: 11.5, color: CHAT.dim4 }}>
          Nothing asked yet.
        </div>
      )}
    </div>
  )
}
