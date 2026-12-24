import { groupSessions, readWorkflows, type Workflow, type WorkflowChange } from '@shared/workflows'
import { create } from 'zustand'
import type { ReactNode } from 'react'
import type {
  AgentActivityEvent,
  AppInfo,
  ChatAnswer,
  ChatAttachment,
  ChatSendMode,
  ChatBlockingCard,
  ChatContextUsage,
  ChatEntry,
  ChatErrorInfo,
  ChatEvent,
  ChatEffort,
  ChatRewindResult,
  ChatTodo,
  ClaudeStatus,
  ClaudeUpdateResult,
  ChatLineCounts,
  Config,
  DiffResult,
  ContainerState,
  DockerStatus,
  ImageVariant,
  OutputNode,
  Project,
  ProjectKind,
  SessionType,
  AgentActivity,
  TranscriptHit,
  UsageSnapshot,
  VolumeInfo
} from '@shared/types'
import { behindIds } from '../claude'
import { outputPathForChat } from '../outputPaths'
import { DEFAULT_EFFORT } from '@shared/models'
import { canMoveSession, isHostProject, projectHolds, sessionTypesFor } from '@shared/projects'
import {
  ADD_SESSION_POPOVER,
  MONO,
  THEMES,
  applyTheme,
  crossfadeTheme,
  currentTheme,
  tokensFor,
  type ThemeName
} from '../theme'

/**
 * Why an agent session is flagged: turn finished, or blocked on the user —
 * a question or a plan waiting for approval, which are the same thing from the
 * sidebar's point of view (nothing moves until you answer).
 */
export type AttentionKind = 'finished' | 'question'

/** Container lifecycle operation currently in flight for a project. */
/** Below this a session row has no room left for its name. */
export const SIDEBAR_MIN = 200

export type ContainerOp = 'start' | 'stop' | 'restart' | 'recreate'

export type DialogKind =
  | 'addProject'
  | 'settings'
  | 'addSession'
  | 'diffBase'
  | 'confirmKill'
  | 'confirmMove'
  | 'confirmDeleteProject'
  | 'confirmDeleteFolder'
  | 'confirmQuit'
  | 'claudeUpdate'
  | 'volumes'
  | 'searchTranscripts'
  | 'launcher'
  | 'appearance'
  | 'chooseProject'
  | 'shortcuts'
  | 'workflow'
  | null

export interface ContextMenuItem {
  /** '---' renders a separator; label otherwise */
  label: string
  /**
   * Optional glyph shown left of the label. If *any* item in a menu has one,
   * every row reserves the slot so the labels stay on one left edge.
   */
  icon?: ReactNode
  /**
   * Keyboard equivalent, shown right-aligned and dimmed. This is where a chord
   * gets taught — the terminal takes several keys from the shell (Ctrl+F, the
   * zoom chords) and a menu that performs the same action is the only place a
   * user would find out.
   */
  hint?: string
  danger?: boolean
  disabled?: boolean
  onSelect?: () => void
}

export interface ContextMenuState {
  x: number
  y: number
  items: ContextMenuItem[]
  /**
   * Called after the menu closes via a keep-me-here gesture (item selection or
   * Escape). The terminal passes this to restore its focus so the user can keep
   * typing — sidebar/output menus omit it so they don't steal focus (e.g. from
   * the rename input).
   */
  onClose?: () => void
}

export interface DragState {
  kind: 'project' | 'session' | 'folder'
  id: string
  projectId?: string
}

export interface DropTarget {
  id: string
  /**
   * 'before'/'after' insert next to the row `id` names; 'into' means "append to
   * this project or folder", which is what a session dragged over a project or
   * folder row gets — neither has a midpoint worth reading there. No kind field
   * is needed: the ids are all UUIDs, so a row only ever finds its own id here,
   * and `pos` is enough to tell a reorder from a session landing in one.
   */
  pos: 'before' | 'after' | 'into'
}

export interface ProjectDraft {
  name: string
  /** Picked in the Add-Project dialog, read-only in Project settings. */
  kind: ProjectKind
  basePath: string
  mounts: string[]
  mountDraft: string
  image: ImageVariant
  port: string
}

export interface SettingsDraft extends ProjectDraft {
  id: string
  locked: boolean
}

export interface AddSessionDraft {
  projectId: string
  /** the folder the session goes into — set when the picker was opened from one */
  folderId?: string
  top: number
  left: number
  type: SessionType
  name: string
}

interface KillTarget {
  projectId: string
  sessionId: string
  name: string
}

interface MoveTarget {
  fromProjectId: string
  toProjectId: string
  sessionId: string
  /** Insertion index in the target project's session list; -1 appends. */
  index: number
  /** a folder of the target project to land in; absent lands loose */
  folderId?: string
  sessionName: string
  toProjectName: string
  /** A host shell reopens in a folder, everything else in a container — the wording turns on it. */
  type: SessionType
  /** Whether the session has a pty right now — the dialog's wording turns on it. */
  live: boolean
}

interface DeleteProjectTarget {
  id: string
  name: string
}

interface DeleteFolderTarget {
  projectId: string
  folderId: string
  name: string
  /** how many sessions go with it — the dialog says the number */
  count: number
  /** how many of those are chats, whose conversations are deleted too */
  chats: number
}

/**
 * Everything one chat session shows. Kept in the store rather than in ChatView
 * so a hidden view keeps its log — the window stays mounted on deselect like a
 * terminal, but for a weaker reason: nothing in a chat is unrecoverable, so
 * terminals *must* stay mounted while a chat merely *may*. What it buys is
 * scroll position, which cards are expanded and the composer draft; those three
 * live in the component precisely because a move is meant to drop them.
 */
/** The narrowest the agent panel drags to — a step row's title still reads. */
export const AGENT_PANEL_MIN = 280

export interface ChatSessionState {
  entries: ChatEntry[]
  /** how many entries main holds — there is an "earlier" whenever this is larger */
  total: number
  todos: ChatTodo[]
  blocking: ChatBlockingCard | null
  context: ChatContextUsage | null
  commands: string[]
  model: string | null
  /** how hard the model thinks — always a level, never "whatever the CLI does" */
  effort: ChatEffort
  /** the process is up and the log is real */
  open: boolean
  opening: boolean
  /**
   * Why there is no process: 'container-stopped' | 'docker-missing' |
   * 'spawn-failed' | 'claude-missing' | 'folder-missing', or 'exited' for one
   * that opened and then ended.
   */
  reason?: string
  /** what goes with it, e.g. the folder that is missing */
  reasonDetail?: string
  /** the history read failed — a banner above the log, cleared only by a good read */
  historyError?: string
  /**
   * The last open found another instance holding it, so this is the transcript
   * with no process behind it. What that open *got*, against `elsewhere`, which
   * is who holds it now; ChatView reopens when the two disagree.
   */
  readOnly?: boolean
  /** crash / timeout, each offering the one Retry there is */
  error?: ChatErrorInfo
  /** full tool bodies fetched on expand, by entry id */
  bodies: Record<string, string>
  /**
   * Attached pictures as `data:` URLs, by the handle their chip carries, fetched
   * when a row carrying one is drawn. `null` records that main no longer has it,
   * so a chip that has been evicted is asked for once and not on every render.
   */
  images: Record<string, string | null>
  /** a subagent's sub-log, by its spawning tool_use id */
  subagents: Record<string, ChatEntry[]>
  /**
   * The questions put to you here that you have not answered, oldest first —
   * derived, never sent: see `findOpenQuestions`. Kept on the chat rather than
   * computed by the sidebar's selectors, which run on every store change and
   * would walk the log on every streamed token.
   */
  questions: OpenQuestion[]
  /**
   * How many background agents and commands of this chat are still running.
   * What the sidebar's `→N` counts, because a chat whose turn ended on running
   * background work is not finished: main ends that turn quiet. Derived like
   * `questions`, only on events that can change it, never in a sidebar selector.
   */
  background: number
  /** questions waved off from the band, by id; session-only */
  dismissed: Record<string, true>
  bandHidden: Record<string, true>
}

/**
 * A question waiting for your answer: an `ask_user` row, or an AskUserQuestion
 * card still up. `rowId` is the log row to jump to; null for the card, which is
 * always the last thing in the log.
 */
export interface OpenQuestion {
  id: string
  rowId: string | null
  text: string
  at: number
}

/**
 * What is still unanswered in a chat. An `ask_user` question is answered by the
 * next message **you typed** there — any message, one answering every question
 * above it — so the walk goes back from the end and stops at the first one. A
 * relayed message (`from`) is not yours, and a message that never reached the
 * CLI (`unsent`) answered nothing. The card is answered by answering it.
 *
 * Only as far back as the mounted window: a question older than that with
 * nothing typed after it is not listed until `load earlier` brings it in.
 */
function findOpenQuestions(c: ChatSessionState): OpenQuestion[] {
  const open: OpenQuestion[] = []
  const card = c.blocking?.kind === 'question' ? c.blocking : null
  if (card && !c.dismissed[`card:${card.requestId}`]) {
    open.push({
      id: `card:${card.requestId}`,
      rowId: null,
      text: card.questions?.[0]?.question ?? card.title,
      at: card.at
    })
  }
  for (let i = c.entries.length - 1; i >= 0; i--) {
    const e = c.entries[i]
    if (e.kind === 'text' && e.role === 'you' && !e.relay && e.queued !== 'unsent') break
    if (e.kind === 'question' && !c.dismissed[e.id]) {
      open.push({ id: e.id, rowId: e.id, text: summarizeQuestion(e.md), at: e.at })
    }
  }
  return open.reverse()
}

/** The first line of a question with its markdown marks taken off, for one line of a band. */
function summarizeQuestion(md: string): string {
  const line = md.split('\n').find((l) => l.trim()) ?? ''
  return line.replace(/^\s*(#+|[-*>]|\d+\.)\s*/, '').replace(/[*_`]/g, '').trim() || 'Question'
}

/** The chat with its open questions read again, keeping the old list when nothing changed. */
function withQuestions(c: ChatSessionState): ChatSessionState {
  const next = findOpenQuestions(c)
  const same =
    next.length === c.questions.length && next.every((q, i) => q.id === c.questions[i].id)
  return same ? c : { ...c, questions: next }
}

/** The chat with its running background work counted again, the same object when unchanged. */
function withBackground(c: ChatSessionState): ChatSessionState {
  let n = 0
  for (const e of c.entries) if ((e.kind === 'task' || e.kind === 'shell') && e.running === true) n++
  return n === c.background ? c : { ...c, background: n }
}

/** Whether rows landing can change the background count: an agent or a command. */
function touchesBackground(entries: ChatEntry[]): boolean {
  return entries.some((e) => e.kind === 'task' || e.kind === 'shell')
}

/** Whether rows landing can change what is open: a question, or a message you typed. */
function touchesQuestions(entries: ChatEntry[]): boolean {
  return entries.some(
    (e) => e.kind === 'question' || (e.kind === 'text' && e.role === 'you' && !e.relay)
  )
}

/**
 * Rows that landed while a chat's open was in flight, by session id.
 *
 * The open answers with a snapshot, and that snapshot replaces the log. A row
 * main appends between taking the snapshot and the answer arriving reaches the
 * placeholder state first and is then overwritten, and it is never sent again.
 * That is exactly a chat another chat opens and writes into at once: the view
 * joins main's open in progress, the snapshot predates the message, and the
 * brief vanished until the turn's settle brought it back. The answer and the
 * rows travel on different channels, which Electron does not order, so the
 * rows are held here and merged into the snapshot by id when it lands.
 */
const heldWhileOpening = new Map<string, ChatEntry[]>()

const emptyChat = (): ChatSessionState => ({
  entries: [],
  total: 0,
  todos: [],
  blocking: null,
  context: null,
  commands: [],
  model: null,
  // Before `chat:open` answers, this is what the header names — and it is the
  // level the process is about to be launched at, so the first paint is already
  // right rather than a placeholder that changes under the user.
  effort: DEFAULT_EFFORT,
  open: false,
  opening: false,
  bodies: {},
  images: {},
  subagents: {},
  questions: [],
  background: 0,
  dismissed: {},
  bandHidden: {}
})

/**
 * Merge incoming rows into a log, upserting by id.
 *
 * Ids are stable across the stream→transcript settle (both envelopes carry the
 * same `message.id` and block index), so a tool card completing, a streamed
 * paragraph filling in and a settled row replacing a provisional one are all the
 * same operation.
 */
function applyEntries(list: ChatEntry[], incoming: ChatEntry[]): ChatEntry[] {
  // Most traffic is an ordinary text/tool update. Keep the two order-changing
  // events on the explicit path below, including batches that contain either.
  if (!incoming.some((e) => e.kind === 'turn' || e.kind === 'stop')) {
    return mergeEntriesById(list, incoming)
  }
  const next = list.slice()
  for (const e of incoming) {
    // "The stop row *is* the frozen clock row": an interrupted or crashed turn
    // has nothing to freeze to, so the live `working · 4m` row is replaced rather
    // than left showing a number that never resolves.
    if (e.kind === 'stop') {
      const clock = next.findIndex((x) => x.turn === e.turn && x.kind === 'turn')
      if (clock >= 0) next.splice(clock, 1)
    }
    const i = next.findIndex((x) => x.id === e.id)
    // A clock row that is written to again is *moved* to the end, not replaced
    // in place. Main makes the same move on its own copy (freezeTurnClock): the
    // row reports on the whole turn, so it belongs under the work it timed, and
    // upserting it where it first landed would put `done · 12s` back above the
    // answer for the second between the freeze and the turn's settle. The freeze
    // is no longer the only such write — the token reading updates the row once
    // per API message while the turn runs — which changes nothing here: a running
    // clock is drawn at the tail anyway (see ChatView's `rows`), so re-appending
    // it is where it already was.
    if (i >= 0 && e.kind === 'turn') {
      next.splice(i, 1)
      next.push(e)
      continue
    }
    if (i >= 0) next[i] = e
    else next.push(e)
  }
  return next
}

/**
 * The same upsert for a **sub-log**, without any of the log's special cases.
 *
 * A subagent has no turn clock and no stop row to swap one for, so this is the
 * plain rule: replace by id, append what is new. It exists at all because the
 * sub-log used to be *concatenated*, which meant every tool call the agent made
 * appeared twice — once still running, once completed — with one id between them.
 */
function mergeEntriesById(list: ChatEntry[], incoming: ChatEntry[]): ChatEntry[] {
  // A replay can include hundreds of updates. Pay for an index once there,
  // never per token. Map.set preserves the insertion order of existing keys,
  // including when the same tool opens and completes within one batch.
  if (incoming.length >= 32) {
    const rows = new Map<string, ChatEntry>()
    for (const e of list) rows.set(e.id, e)
    for (const e of incoming) rows.set(e.id, e)
    return Array.from(rows.values())
  }
  const next = list.slice()
  for (const e of incoming) {
    // Streaming updates usually revise the last row or the one before a
    // turn clock. Row ids are unique, so start at the likely end.
    let i = next.length - 1
    while (i >= 0 && next[i].id !== e.id) i--
    if (i >= 0) next[i] = e
    else next.push(e)
  }
  return next
}

export interface AppState {
  config: Config
  states: Record<string, ContainerState>
  branches: Record<string, string | null>
  docker: DockerStatus | null
  outputTree: OutputNode[]
  outputExpanded: Record<string, boolean>
  /**
   * The Output panel, right of the window. It shares the agent panel's slot, one
   * open at a time and the last one opened wins: this is the half of that rule
   * in the store, and `ChatView` holds the other.
   */
  outputOpen: boolean
  /** The file the panel is previewing, or null for the tree. */
  outputPreview: string | null
  /** Dragged width (px), or null for the default. Session-only like the sidebar's. */
  outputPanelWidth: number | null
  /** The short-lived line at the foot of the panel. */
  outputNotice: { text: string; counts?: ChatLineCounts; note?: string; failed?: boolean } | null
  /**
   * Text on its way into a chat's composer. The draft is local to `ChatView`, so
   * the panel leaves it here and that view takes it.
   */
  composerInsert: { sessionId: string; text: string } | null
  /** Where the compare popover is open, if it is. */
  diffBaseTarget: { projectId: string; top: number; left: number } | null
  selectedSessionId: string | null
  /** Local to this window. Only ids still in config are ever offered. */
  recentSessions: string[]
  workflowDraft: Workflow | null
  editWorkflow: (draft?: Workflow) => void
  changeWorkflow: (change: WorkflowChange) => Promise<void>
  showProjects: boolean
  /** the project just created: its row scrolls into view and lights up once */
  revealProject: string | null
  setShowProjects: (show: boolean) => void
  companion: string | null
  focusRight: boolean
  splitWith: (id: string) => void
  endSplit: () => void
  board: boolean
  setBoard: (board: boolean) => void
  starred: string[]
  overview: { filter: 'All' | 'Attention' | 'Working' | 'Starred'; project: string; query: string }
  compact: boolean
  expanded: Record<string, boolean>
  /**
   * Folders you folded, by folder id. Inverted from `expanded` so a folder
   * nobody has touched — every one at launch, and every one an agent creates —
   * is open without anything having to seed it. Session-only, like `expanded`.
   */
  foldedFolders: Record<string, true>
  sidebarWidth: number
  sidebarCollapsed: boolean
  /**
   * The chat agent panel's dragged width (px), or `null` for the default the
   * panel derives from the chat zoom. Session-only, and one
   * value for every chat: it is a fact about the window you are reading in, not
   * about any one conversation.
   */
  agentPanelWidth: number | null
  /**
   * The chat's agents and shells bands, folded to their one-line header.
   * Session-only and one value per band for every chat, like the panel width:
   * how much of the window the bands may take is about the window, not about a
   * conversation.
   */
  bandsFolded: { agents: boolean; shells: boolean; questions: boolean }
  /**
   * Which theme is on.
   *
   * **Mirrored state, and the mirror is the point.** `data-theme` on `<html>` is
   * the authority — it is what the CSS keys off and what the pre-paint script in
   * `index.html` sets before any of this exists — but every consumer that is not
   * CSS needs to *re-render* when it changes: the terminals repaint their canvas
   * theme, the title bar re-outlines a swatch. An attribute is not reactive and
   * a zustand field is, so this holds a copy and `setTheme` writes both. Nothing
   * else may write `data-theme`.
   */
  theme: ThemeName
  terminalFontSize: number
  /**
   * The chat window's zoom factor, shared by every chat session the way
   * `terminalFontSize` is shared by every terminal — you zoom because of the
   * monitor you are sitting at, not because of the conversation.
   *
   * A factor rather than a font size: the chat is a whole layout (a gutter,
   * cards, a composer) and scaling only the type would leave the gutter behind
   * at its 13px-era proportions.
   *
   * **Persisted**, unlike `terminalFontSize` — `Config.chatZoom`, read back in
   * `init` and written through `persistZoom`. It is a fact about the monitor,
   * and a monitor does not change when the app closes.
   */
  chatZoom: number
  /**
   * What Enter and the send button do while a chat's turn is running; Ctrl+Enter
   * does the other. Persisted (`Config.chatBusySend`) and shared by every chat,
   * like the zoom: it is how you work, not a fact about one conversation.
   */
  chatBusySend: ChatSendMode
  /** session ids that currently have a live pty */
  live: Record<string, boolean>
  /**
   * Sessions another running instance holds (see SessionLeases in main/instance.ts).
   * A chat here is its transcript, read-only; an agent here is no terminal at all.
   * Its going away is what reopens the session here, for a handover and for the
   * other window simply closing alike.
   */
  elsewhere: Record<string, true>
  activity: Record<string, AgentActivity>
  /**
   * When each agent's current state began (epoch ms) — a turn start for
   * 'working', the turn's end for 'idle'. Drives "working 4m" in the sidebar and
   * "finished 12m ago" on the attention badge. Session-only: a duration is only
   * meaningful for a state this app run has actually observed.
   */
  agentSince: Record<string, number>
  /**
   * When the current 'waiting' state began (epoch ms), for agents blocked on the
   * user. Present only while `activity` is 'waiting', and it is what stops the
   * clock: the duration on screen reads `agentWaitingSince - agentSince` and
   * holds there, instead of counting the minutes the agent spent waiting for a
   * human as time it was working. Resuming shifts `agentSince` forward by the
   * wait, so a turn's reading always means work done, not wall time.
   */
  agentWaitingSince: Record<string, number>
  /** agent sessions needing attention while unwatched — "!" (finished) or "?" (question) until opened */
  notifications: Record<string, AttentionKind>
  /** chat sessions' logs and chrome, keyed by session id */
  chats: Record<string, ChatSessionState>
  /** container start/stop/restart currently in flight, keyed by project id */
  containerOps: Record<string, ContainerOp>
  /** last failed container op's message, keyed by project id (auto-clears) */
  containerErrors: Record<string, string>
  /** claude plan usage shown in the title bar; null until the first poll lands */
  usage: UsageSnapshot | null
  /** Claude Code versions (per container + npm's latest); null until first check */
  claude: ClaudeStatus | null
  /** a version check is in flight (drives the chip/dialog "checking…" state) */
  claudeChecking: boolean
  /** project ids whose container is mid-update */
  claudeUpdating: Record<string, boolean>
  /** last update outcome per project, kept until the dialog closes */
  claudeResults: Record<string, ClaudeUpdateResult>
  /** app + runtime versions for the title-bar chip; null until init lands */
  appInfo: AppInfo | null

  // docker volumes (housekeeping dialog)
  /** null until the first sweep; [] genuinely means "no Vivarium volumes" */
  volumes: VolumeInfo[] | null
  /** a sweep is in flight — it measures every volume on disk, so it's slow */
  volumesLoading: boolean
  /** false when docker couldn't report sizes (names still listed) */
  volumesSized: boolean
  volumesError?: string
  /** volumes currently being removed */
  volumeBusy: Record<string, boolean>
  /** last removal failure per volume (docker's own message) */
  volumeErrors: Record<string, string>

  // transcript search (the "which conversation was that in" dialog)
  /** what is in the search box; kept in the store so reopening restores it */
  transcriptQuery: string
  transcriptHostOnly: boolean
  transcriptMatchCase: boolean
  transcriptPartial: boolean
  /** null until a search has actually run — [] genuinely means "no matches" */
  transcriptHits: TranscriptHit[] | null
  transcriptSearching: boolean
  transcriptError?: string
  /**
   * A term to hand to the next chat that becomes visible, so picking a result
   * lands you in the conversation *with the find bar already open on it*.
   *
   * In the store rather than passed down because the two ends are in different
   * trees — a dialog and whichever ChatView the selection is about to reveal —
   * and the chat may not even be mounted yet when the dialog closes. Consumed
   * once and cleared, so switching back to that session later does not reopen a
   * search you finished with.
   */
  pendingFind: { sessionId: string; term: string } | null

  dialog: DialogKind
  ap: ProjectDraft
  st: SettingsDraft | null
  addSession: AddSessionDraft | null
  /**
   * Type the picker preselects — the last one that was actually created.
   * Session-only on purpose: it's a "carry on doing what you were doing" hint,
   * not a setting, and it shouldn't outlive the app run.
   */
  lastSessionType: SessionType
  killTarget: KillTarget | null
  moveTarget: MoveTarget | null
  deleteTarget: DeleteProjectTarget | null
  folderTarget: DeleteFolderTarget | null
  editingSessionId: string | null
  /** the folder whose name is in edit; shares `editDraft` with the session rename */
  editingFolderId: string | null
  editDraft: string
  contextMenu: ContextMenuState | null
  drag: DragState | null
  dropTarget: DropTarget | null

  init: () => Promise<void>
  refreshStates: () => Promise<void>
  refreshBranches: () => Promise<void>
  refreshUsage: () => Promise<void>

  // claude code version / manual update
  refreshClaude: (force?: boolean) => Promise<void>
  openClaudeUpdate: () => void
  updateClaudeIn: (projectId: string) => Promise<void>
  updateClaudeAll: () => Promise<void>

  // docker volume housekeeping
  openVolumes: () => void
  refreshVolumes: () => Promise<void>

  // transcript search
  openTranscriptSearch: () => void
  openLauncher: () => void
  setTranscriptQuery: (q: string, options?: { hostOnly?: boolean; matchCase?: boolean }) => void
  runTranscriptSearch: () => Promise<void>
  /** jump to the conversation a result names, with the term ready to find */
  openTranscriptHit: (hit: TranscriptHit) => void
  takePendingFind: (sessionId: string) => string | null
  removeVolume: (name: string) => Promise<void>
  removeOrphanVolumes: () => Promise<void>

  // shared output folder
  setSharedOutput: (folder: string | null) => Promise<void>
  refreshOutputTree: () => Promise<void>
  openOutputFile: (abs: string) => void
  openOutputFolder: () => void
  deleteOutputPath: (abs: string) => Promise<void>
  toggleOutputDir: (path: string) => void
  collapseOutputTree: () => void
  toggleOutputPanel: () => void
  closeOutputPanel: () => void
  setOutputPanelWidth: (n: number) => void
  setOutputNotice: (notice: AppState['outputNotice']) => void
  previewOutput: (abs: string) => void
  closeOutputPreview: () => void
  revealOutput: (abs: string) => void
  copyOutputPath: (abs: string) => void
  /** Can a file be referenced right now? Only into a chat that is on screen. */
  canReferenceOutput: () => boolean
  referenceOutput: (abs: string) => void
  takeComposerInsert: () => void

  // git diff → changes.txt
  /** `selected` null means the repo's default, and it stays following that. */
  setProjectDiffBase: (projectId: string, selected: string | null, saved: string[]) => Promise<void>
  openDiffBase: (projectId: string, anchor: DOMRect) => void
  runProjectDiff: (projectId: string) => Promise<DiffResult>

  select: (sessionId: string, beside?: string) => void
  showOverview: () => void
  filterOverview: (change: Partial<AppState['overview']>) => void
  openShortcuts: () => void
  expandAllProjects: (expanded: boolean) => void
  previousSession: () => void
  nextAttention: () => void
  toggleStar: (sessionId: string) => void
  openAppearance: () => void
  setCompact: (compact: boolean) => void
  chooseProject: () => void
  toggle: (projectId: string) => void
  toggleFolder: (folderId: string) => void
  setSidebarWidth: (n: number) => void
  setAgentPanelWidth: (n: number) => void
  toggleBandFolded: (band: 'agents' | 'shells' | 'questions') => void
  /** wave an open question off the band without answering it, for this app session */
  dismissQuestion: (sessionId: string, questionId: string) => void
  hideBandRow: (sessionId: string, toolUseId: string) => void
  toggleSidebar: () => void
  setTheme: (name: ThemeName) => void
  /** the next theme in `THEMES` order, wrapping — what Ctrl+Shift+T does */
  cycleTheme: () => void
  zoomTerminal: (delta: number) => void
  resetTerminalZoom: () => void
  /** The chat window's own zoom — one step per call, the terminal's convention. */
  zoomChat: (delta: number) => void
  resetChatZoom: () => void
  setChatBusySend: (mode: ChatSendMode) => void
  setLive: (sessionId: string, live: boolean) => void
  setElsewhere: (sessionId: string, held: boolean) => void
  /** "Move here": bring a session another instance holds into this window. */
  takeSession: (sessionId: string) => void
  /** `at` (from a hook event) keeps the turn clock on main's timestamp */
  setActivity: (sessionId: string, a: AgentActivity, at?: number) => void
  /** The user answered: leave 'waiting' for 'working' without losing the turn. */
  resumeAgent: (sessionId: string, at?: number) => void
  notifyAgentAttention: (sessionId: string, kind: AttentionKind) => void
  /** Window activation: the session already on screen counts as viewed. */
  acknowledgeSelected: () => void
  /** One handler for both producers — the hook bridge and the chat stream. */
  handleAgentActivity: (e: AgentActivityEvent) => void

  // chat sessions
  handleChatEvent: (e: ChatEvent) => void
  openChat: (projectId: string, sessionId: string, retry?: boolean) => Promise<void>
  /** a container just came up: open each of its chats whose process is gone */
  reopenClosedChats: (projectId: string) => void
  closeChat: (sessionId: string) => void
  /** false when the process is gone — the composer puts the draft back rather than eating it */
  sendChat: (
    sessionId: string,
    text: string,
    attachments: ChatAttachment[],
    mode: ChatSendMode
  ) => Promise<boolean>
  /** write a queued message into the running turn instead; false if it is no longer queued */
  sendQueuedNow: (sessionId: string, entryId: string) => Promise<boolean>
  interruptChat: (sessionId: string) => Promise<void>
  /** wind the conversation back to just before `entryId`, and hand its text back */
  rewindChat: (sessionId: string, entryId: string) => Promise<ChatRewindResult>
  answerChat: (sessionId: string, requestId: string, answer: ChatAnswer) => Promise<void>
  setChatModel: (sessionId: string, model: string) => Promise<void>
  setChatEffort: (sessionId: string, effort: ChatEffort) => Promise<void>
  /** the model new chats start on, in every project */
  setDefaultChatModel: (model: string) => Promise<void>
  loadEarlier: (sessionId: string) => Promise<void>
  loadBody: (sessionId: string, entryId: string) => Promise<void>
  /** fetch the picture behind an image chip, once */
  loadImage: (sessionId: string, imageId: string) => Promise<void>
  loadSubagent: (sessionId: string, toolUseId: string, agentId: string | null) => Promise<void>

  // dialogs
  openAddProject: () => void
  openSettings: (projectId: string) => void
  openAddSession: (projectId: string, anchor: DOMRect, folderId?: string) => void
  closeDialog: () => void
  requestQuit: () => void
  confirmQuit: () => void
  setAp: (patch: Partial<ProjectDraft>) => void
  setSt: (patch: Partial<SettingsDraft>) => void
  setAddSession: (patch: Partial<AddSessionDraft>) => void

  // mutations
  createProject: () => Promise<void>
  saveSettings: () => Promise<void>
  deleteProject: (projectId: string) => Promise<void>
  requestDeleteProject: (projectId: string, name: string) => void
  confirmDeleteProject: () => Promise<void>

  // session folders
  /** creates "New folder" and opens its name for editing */
  addFolder: (projectId: string) => Promise<void>
  startFolderRename: (folderId: string, name: string) => void
  commitFolderRename: (projectId: string) => Promise<void>
  reorderFolders: (projectId: string, orderedFolderIds: string[]) => Promise<void>
  /** deletes an empty folder at once; one with sessions asks first */
  requestDeleteFolder: (projectId: string, folderId: string) => void
  confirmDeleteFolder: () => Promise<void>

  // context menu
  openContextMenu: (x: number, y: number, items: ContextMenuItem[], onClose?: () => void) => void
  closeContextMenu: () => void

  // drag reorder / move
  setDrag: (drag: DragState | null) => void
  setDropTarget: (t: DropTarget | null) => void
  reorderProjects: (orderedIds: string[]) => Promise<void>
  /** a drag inside one project: the new order, and the folder the session now sits in */
  placeSession: (
    projectId: string,
    sessionId: string,
    folderId: string | null,
    orderedSessionIds: string[]
  ) => Promise<void>
  requestMoveSession: (
    fromProjectId: string,
    toProjectId: string,
    sessionId: string,
    index: number,
    folderId?: string
  ) => void
  confirmMoveSession: () => Promise<void>
  confirmAddSession: () => Promise<void>
  startRename: (sessionId: string, name: string) => void
  setEditDraft: (v: string) => void
  commitRename: (projectId: string) => Promise<void>
  cancelRename: () => void
  /** Take a Config main wrote on its own initiative (the chat auto-titler). */
  adoptConfig: (config: Config) => void
  /** "Retitle" — regenerate a chat's name from what it has been about. */
  retitleChat: (sessionId: string) => void
  requestKill: (projectId: string, sessionId: string, name: string) => void
  confirmKill: () => Promise<void>

  // container power
  togglePower: (projectId: string) => Promise<void>
  restart: (projectId: string) => Promise<void>
  runContainerOp: (projectId: string, op: ContainerOp) => Promise<void>
}

const emptyDraft = (): ProjectDraft => ({
  name: '',
  kind: 'container',
  basePath: '',
  mounts: [],
  mountDraft: '',
  image: 'slim',
  port: ''
})

export function defaultSessionName(project: Project | undefined, type: SessionType): string {
  const base =
    type === 'agent'
      ? 'agent'
      : type === 'chat'
        ? 'chat'
        : type === 'container-shell'
          ? 'bash'
          : 'ps-host'
  // One past the highest number in use, not one past the *count* — deleting
  // `chat-2` of three and adding one used to mint a second `chat-3`. Chats hide
  // it within a message or two now that they name themselves, but agents and
  // shells never do.
  //
  // Read off every session of the type, whatever it is called: a renamed one no
  // longer matches, which is correct — its number is free again.
  let highest = 0
  for (const s of project?.sessions ?? []) {
    if (s.type !== type) continue
    const m = new RegExp(`^${base}-(\\d+)$`).exec(s.name.trim())
    if (m) highest = Math.max(highest, parseInt(m[1], 10))
  }
  return `${base}-${highest + 1}`
}

function parsePort(v: string): number | undefined {
  const n = parseInt(v.trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

// Taskbar overlay disc with the outstanding-attention count. Drawn here — the
// main process has no canvas — and shipped over IPC as a data URL.
function badgeDataUrl(count: number): string {
  const c = document.createElement('canvas')
  c.width = 32
  c.height = 32
  const g = c.getContext('2d')
  if (!g) return ''
  g.beginPath()
  g.arc(16, 16, 16, 0, Math.PI * 2)
  // A canvas is one of the four places in this app that cannot resolve a custom
  // property (see the note on MIDNIGHT in theme.ts), so the values are read off
  // the active theme's token map by name instead. `currentTheme()` rather than a
  // captured value: a badge is redrawn on every change to the notification map,
  // which is long after the theme may have been switched.
  const t = tokensFor(currentTheme())
  g.fillStyle = t.danger
  g.fill()
  const label = count > 9 ? '9+' : String(count)
  g.fillStyle = t['danger-fg']
  g.font = `bold ${label.length > 1 ? 16 : 20}px ${MONO}`
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText(label, 16, 17)
  return c.toDataURL('image/png')
}

// Mirror the notifications map onto the taskbar badge. Called after every
// mutation of the map — the count only clears by viewing each flagged session,
// not by focusing the window, so "how much stuff is done" stays glanceable.
function pushBadge(notifications: Record<string, AttentionKind>, flash: boolean): void {
  const count = Object.keys(notifications).length
  window.vivarium.setBadge({
    count,
    dataUrl: count > 0 ? badgeDataUrl(count) : null,
    flash
  })
}

/** 70% to 220%, the range `zoomChat` steps through in tenths. */
function clampZoom(z: number): number {
  return Math.max(0.7, Math.min(2.2, Number.isFinite(z) ? z : 1))
}

/**
 * Write the chat zoom to config.json, at most once per settled gesture.
 *
 * Ctrl+wheel emits a notch every few milliseconds and each write is an atomic
 * temp-file-plus-rename of the whole config — a single scroll would be thirty of
 * them. The debounce is short enough that the value is on disk long before the
 * app can be quit, and the on-screen zoom never waits for it: the store is
 * updated first and this only mirrors it.
 */
let zoomWrite: ReturnType<typeof setTimeout> | null = null
function persistZoom(z: number): void {
  if (zoomWrite) clearTimeout(zoomWrite)
  zoomWrite = setTimeout(() => {
    zoomWrite = null
    void window.vivarium.setChatZoom(z)
  }, 300)
}

// Like the theme, these choices belong to this Chromium profile. Sibling
// windows share the project config but can be arranged independently.
function readPreference(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem('vivarium.' + key) ?? 'null')
  } catch {
    return null
  }
}

function remember(key: string, value: unknown): void {
  try {
    localStorage.setItem('vivarium.' + key, JSON.stringify(value))
  } catch {
    // Keep the in-memory preference if storage is unavailable.
  }
}

const storedStars = readPreference('starred')
const storedWidth = readPreference('sidebarWidth')
let widthTimer: ReturnType<typeof setTimeout> | undefined

export const useStore = create<AppState>((set, get) => ({
  config: { version: 1, projects: [] },
  states: {},
  branches: {},
  docker: null,
  outputTree: [],
  outputExpanded: {},
  outputOpen: false,
  outputPreview: null,
  outputPanelWidth: null,
  outputNotice: null,
  composerInsert: null,
  diffBaseTarget: null,
  selectedSessionId: null,
  recentSessions: [],
  workflowDraft: null,
  showProjects: false,
  revealProject: null,
  setShowProjects: (showProjects) => set({ showProjects }),
  editWorkflow: (draft) => set({ dialog: 'workflow', workflowDraft: draft ?? null }),
  changeWorkflow: async (change) => {
    const { config, lead } = await window.vivarium.changeWorkflow(change)
    get().adoptConfig(config)
    set({
      workflowDraft: null,
      dialog: null,
      // Show what was saved. Ungrouping leaves nothing to show.
      ...(change.kind === 'remove' ? {} : { showProjects: false, sidebarCollapsed: false })
    })
    if (lead) {
      get().endSplit()
      get().select(lead)
    }
  },
  companion: null,
  focusRight: false,
  board: readPreference('board') !== false,
  starred: Array.isArray(storedStars) ? storedStars.filter((id) => typeof id === 'string') : [],
  overview: { filter: 'All', project: '', query: '' },
  compact: readPreference('compact') === true,
  expanded: {},
  foldedFolders: {},
  sidebarWidth: typeof storedWidth === 'number' ? Math.max(SIDEBAR_MIN, storedWidth) : 316,
  sidebarCollapsed: false,
  agentPanelWidth: null,
  bandsFolded: { agents: false, shells: false, questions: false },
  // Adopted from the attribute, never decided here — see the field's note.
  theme: currentTheme(),
  terminalFontSize: 13,
  chatZoom: 1,
  chatBusySend: 'queue',
  live: {},
  elsewhere: {},
  activity: {},
  agentSince: {},
  agentWaitingSince: {},
  notifications: {},
  chats: {},
  containerOps: {},
  containerErrors: {},
  usage: null,
  claude: null,
  claudeChecking: false,
  claudeUpdating: {},
  claudeResults: {},
  appInfo: null,
  volumes: null,
  volumesLoading: false,
  volumesSized: true,
  volumeBusy: {},
  volumeErrors: {},
  transcriptQuery: '',
  transcriptHostOnly: false,
  transcriptMatchCase: false,
  transcriptPartial: false,
  transcriptHits: null,
  transcriptSearching: false,
  pendingFind: null,
  dialog: null,
  ap: emptyDraft(),
  st: null,
  addSession: null,
  lastSessionType: 'agent',
  killTarget: null,
  moveTarget: null,
  deleteTarget: null,
  folderTarget: null,
  editingSessionId: null,
  editingFolderId: null,
  editDraft: '',
  contextMenu: null,
  drag: null,
  dropTarget: null,

  init: async () => {
    const [loaded, docker, appInfo] = await Promise.all([
      window.vivarium.loadConfig(),
      window.vivarium.dockerStatus(),
      window.vivarium.appInfo()
    ])
    let config = loaded
    // Upgrade the original window-local definitions once. The main process
    // rechecks under the config lock if two windows start together.
    const legacy = readWorkflows(readPreference('workflows'))
    if (loaded.workflows === undefined && legacy.length) {
      try {
        config = (await window.vivarium.changeWorkflow({ kind: 'import', workflows: legacy })).config
      } catch (error) {
        console.warn('Workflow migration failed', error)
      }
    }
    const expanded: Record<string, boolean> = {}
    for (const p of config.projects) expanded[p.id] = true
    // Re-clamped on the way in: config.json is a text file, and the value is
    // multiplied into every metric in the chat window.
    set({
      config,
      docker,
      appInfo,
      expanded,
      chatZoom: clampZoom(config.chatZoom ?? 1),
      chatBusySend: config.chatBusySend === 'interject' ? 'interject' : 'queue'
    })
    await Promise.all([
      get().refreshStates(),
      get().refreshBranches(),
      get().refreshOutputTree()
    ])
    // Unawaited: the version chip is the least urgent thing on screen, and the
    // container probes behind it are slow enough to hold up first paint.
    void get().refreshClaude()
  },

  refreshStates: async () => {
    const states = await window.vivarium.containerStates()
    const map: Record<string, ContainerState> = {}
    for (const s of states) map[s.projectId] = s
    // Polled every 3s and almost always the same answer. TerminalHost reads the
    // whole map, so a fresh object each time re-rendered every mounted chat and
    // terminal view on every poll.
    const cur = get().states
    const same =
      states.length === Object.keys(cur).length &&
      states.every((s) => {
        const was = cur[s.projectId]
        return !!was && was.running === s.running && was.exists === s.exists
      })
    if (!same) set({ states: map })
  },

  refreshBranches: async () => {
    const branches = await window.vivarium.projectBranches()
    const previous = get().branches
    if (Object.keys(branches).length !== Object.keys(previous).length ||
        Object.keys(branches).some((k) => branches[k] !== previous[k])) set({ branches })
  },

  refreshUsage: async () => {
    let next: UsageSnapshot
    try {
      next = await window.vivarium.fetchUsage()
    } catch {
      // A rejected invoke has to land a snapshot too. Leaving `usage` null makes
      // the TitleBar render *nothing* — indistinguishable from "the feature
      // vanished", and permanent, since nothing else ever sets it.
      next = { ok: false, error: 'unreachable', limits: [], fetchedAt: Date.now() }
    }
    // A failed poll must not wipe live chips: keep the last good snapshot and
    // let the countdown keep interpolating off the app clock — the TitleBar
    // surfaces staleness from the old fetchedAt. Errors only land when there
    // is nothing better to show. An ok-but-empty response counts as an error
    // here: the TitleBar renders it as "usage n/a" all the same, so letting it
    // through would blank the chips just as thoroughly as a failure would.
    const shows = (u: UsageSnapshot | null): boolean => !!u && u.ok && u.limits.length > 0
    set((s) => (shows(next) || !shows(s.usage) ? { usage: next } : {}))
  },

  // ---- claude code version / manual update --------------------------------
  // No auto-update anywhere: this only ever *reads* versions. Installing is
  // strictly a user action (updateClaudeIn / updateClaudeAll).
  refreshClaude: async (force = false) => {
    if (get().claudeChecking) return // coalesce overlapping checks
    set({ claudeChecking: true })
    try {
      set({ claude: await window.vivarium.claudeStatus(force) })
    } finally {
      set({ claudeChecking: false })
    }
  },

  // Always force-refresh on open: the dialog is the one place the numbers are
  // read closely, and it's opened rarely enough that a live npm hit is free.
  openClaudeUpdate: () => {
    set({ dialog: 'claudeUpdate', claudeResults: {} })
    void get().refreshClaude(true)
  },

  updateClaudeIn: async (projectId) => {
    if (get().claudeUpdating[projectId]) return
    set((s) => {
      const claudeResults = { ...s.claudeResults }
      delete claudeResults[projectId] // clear a previous failure's message
      return { claudeUpdating: { ...s.claudeUpdating, [projectId]: true }, claudeResults }
    })
    const result = await window.vivarium.claudeUpdate(projectId)
    set((s) => {
      const claudeUpdating = { ...s.claudeUpdating }
      delete claudeUpdating[projectId]
      // Patch the version in place from what the install actually left behind,
      // instead of re-probing every container just to refresh one row.
      const claude = s.claude
        ? {
            ...s.claude,
            containers: s.claude.containers.map((c) =>
              c.projectId === projectId && result.ok && result.version
                ? { projectId, installed: result.version }
                : c
            )
          }
        : s.claude
      return {
        claudeUpdating,
        claude,
        claudeResults: { ...s.claudeResults, [projectId]: result }
      }
    })
  },

  // Sequential on purpose: parallel npm installs would race the same registry
  // for no wall-clock win worth the noisier failure modes, and the rows read
  // better ticking over one at a time.
  updateClaudeAll: async () => {
    for (const id of behindIds(get().claude)) await get().updateClaudeIn(id)
  },

  // ---- docker volume housekeeping -----------------------------------------
  // Nothing else in Vivarium ever removes a volume, so this dialog is the only
  // way the per-mount build caches (and anything left behind by a deleted
  // project) become visible or reclaimable.
  openVolumes: () => {
    set({ dialog: 'volumes', volumeErrors: {} })
    void get().refreshVolumes()
  },

  refreshVolumes: async () => {
    if (get().volumesLoading) return // the sweep is slow; never run two
    set({ volumesLoading: true })
    try {
      const report = await window.vivarium.volumes()
      set({
        volumes: report.volumes,
        volumesSized: report.sized,
        volumesError: report.error
      })
    } finally {
      set({ volumesLoading: false })
    }
  },

  removeVolume: async (name) => {
    if (get().volumeBusy[name]) return
    set((s) => {
      const volumeErrors = { ...s.volumeErrors }
      delete volumeErrors[name] // clear a previous failure's message
      return { volumeBusy: { ...s.volumeBusy, [name]: true }, volumeErrors }
    })
    const res = await window.vivarium.removeVolume(name)
    set((s) => {
      const volumeBusy = { ...s.volumeBusy }
      delete volumeBusy[name]
      // Drop the row on success rather than re-sweeping every volume on disk
      // (that walk costs seconds); a failure keeps the row and shows why.
      return {
        volumeBusy,
        volumes: res.ok ? (s.volumes ?? []).filter((v) => v.name !== name) : s.volumes,
        volumeErrors: res.ok
          ? s.volumeErrors
          : { ...s.volumeErrors, [name]: res.message ?? 'removal failed' }
      }
    })
  },

  // Sequential: docker serialises volume removal anyway, and the rows read
  // better ticking over one at a time (same reasoning as updateClaudeAll).
  removeOrphanVolumes: async () => {
    const orphans = (get().volumes ?? []).filter(
      (v) => !v.locked && v.links === 0 && v.projects.length === 0
    )
    for (const v of orphans) await get().removeVolume(v.name)
  },

  openLauncher: () => {
    if (!get().dialog && !get().contextMenu) set({ dialog: 'launcher' })
  },

  // ---- transcript search ---------------------------------------------------
  openTranscriptSearch: () => {
    // Results are kept, the way the query is: reopening the dialog to check the
    // second hit after visiting the first should not make you search again — the
    // grep reads every transcript on disk.
    set({ dialog: 'searchTranscripts', transcriptError: undefined })
  },

  setTranscriptQuery: (transcriptQuery, options) =>
    set((s) => ({
      transcriptQuery,
      transcriptHostOnly: options?.hostOnly ?? s.transcriptHostOnly,
      transcriptMatchCase: options?.matchCase ?? s.transcriptMatchCase,
      transcriptHits: null,
      transcriptError: undefined,
      transcriptPartial: false
    })),

  runTranscriptSearch: async () => {
    const query = get().transcriptQuery.trim()
    if (!query || get().transcriptSearching) return
    const hostOnly = get().transcriptHostOnly
    const matchCase = get().transcriptMatchCase
    // The box stays editable during a long grep. Never associate its new
    // contents with an answer (or failure) for a previous search.
    const current = (): boolean =>
      get().transcriptQuery.trim() === query &&
      get().transcriptHostOnly === hostOnly &&
      get().transcriptMatchCase === matchCase
    set({ transcriptSearching: true, transcriptError: undefined, transcriptPartial: false, transcriptHits: null })
    try {
      const res = await window.vivarium.searchTranscripts(query, hostOnly, matchCase)
      if (!current()) return
      set({
        transcriptPartial: !!res.dockerUnavailable,
        transcriptHits: res.ok ? res.hits : null,
        transcriptError: res.ok ? undefined : res.error
      })
    } catch {
      // A rejected invoke has to land something, or the dialog sits on a
      // spinner that never resolves with nothing to say.
      if (current()) set({ transcriptHits: null, transcriptError: 'the search could not be run' })
    } finally {
      set({ transcriptSearching: false })
    }
  },

  openTranscriptHit: (hit) => {
    // An archived hit names a conversation this app cannot show. `/clear` retires
    // a uuid onto `previousClaudeSessionIds` and every read path — `readHistory`,
    // `settleTurn`, `earlier`, `rewind` — reads `Session.claudeSessionId` and only
    // that, so opening the session would land on its *current* conversation with a
    // term that provably cannot match, and the find bar would sit at 0/0 with
    // nothing to say. The row says so instead of coming here (see
    // TranscriptSearch's `openable`); this is the second half of the same rule, so
    // no other caller can make the promise either.
    if (!hit.sessionId || hit.archived || hit.foreign) return
    // The dialog can outlive a /clear in another instance.
    const owner = get().config.projects.find((p) => p.sessions.some(
      (x) => x.id === hit.sessionId && x.claudeSessionId === hit.uuid
    ))
    if (!owner) {
      set({ transcriptError: 'This conversation has changed. Search again to refresh the list.' })
      return
    }
    // The term rides along so the conversation opens with the find bar already
    // on it — global search says *which* conversation, find-in-chat says where
    // in it, and picking a result should not make you type the term twice.
    set({
      dialog: null,
      pendingFind: { sessionId: hit.sessionId, term: get().transcriptQuery.trim() }
    })
    get().select(hit.sessionId)
  },

  takePendingFind: (sessionId) => {
    const p = get().pendingFind
    if (!p || p.sessionId !== sessionId) return null
    // Consumed on read: coming back to this session tomorrow should not reopen
    // a search that was finished with today.
    set({ pendingFind: null })
    return p.term
  },

  setSharedOutput: async (folder) => {
    const config = await window.vivarium.setSharedOutput(folder)
    set({ config })
    await Promise.all([get().refreshOutputTree(), get().refreshStates()])
  },

  refreshOutputTree: async () => {
    set({ outputTree: await window.vivarium.outputTree() })
  },

  openOutputFile: (abs) => {
    void window.vivarium.openOutputFile(abs)
  },

  openOutputFolder: () => {
    void window.vivarium.openOutputFolder()
  },

  deleteOutputPath: async (abs) => {
    // Moves to the Recycle Bin (reversible). The fs.watch usually refreshes the
    // tree on its own, but refresh explicitly so the row disappears immediately.
    await window.vivarium.deleteOutputFile(abs)
    void get().refreshOutputTree()
  },

  toggleOutputDir: (path) =>
    set((s) => ({ outputExpanded: { ...s.outputExpanded, [path]: !s.outputExpanded[path] } })),

  collapseOutputTree: () => set({ outputExpanded: {} }),

  toggleOutputPanel: () =>
    set((s) => ({ outputOpen: !s.outputOpen, outputPreview: null, outputNotice: null })),
  closeOutputPanel: () => set({ outputOpen: false, outputPreview: null, outputNotice: null }),
  // Only the floor, for the agent panel's reason: the ceiling depends on the
  // window, so the panel caps itself and a drag survives a restore-down.
  setOutputPanelWidth: (n) => set({ outputPanelWidth: Math.max(AGENT_PANEL_MIN, Math.round(n)) }),
  setOutputNotice: (outputNotice) => set({ outputNotice }),
  previewOutput: (abs) => set({ outputOpen: true, outputPreview: abs }),
  closeOutputPreview: () => set({ outputPreview: null }),

  revealOutput: (abs) => {
    void window.vivarium.revealOutputFile(abs)
  },

  copyOutputPath: (abs) => {
    void window.vivarium.clipboardWriteText(abs)
    set({ outputNotice: { text: 'Path copied' } })
  },

  canReferenceOutput: () => {
    const { config, selectedSessionId } = get()
    return config.projects.some((p) =>
      p.sessions.some((x) => x.id === selectedSessionId && x.type === 'chat')
    )
  },

  referenceOutput: (abs) => {
    const { config, selectedSessionId } = get()
    const root = config.sharedOutputFolder
    const project = config.projects.find((p) =>
      p.sessions.some((x) => x.id === selectedSessionId && x.type === 'chat')
    )
    if (!root || !project || !selectedSessionId) return
    set({
      composerInsert: {
        sessionId: selectedSessionId,
        text: outputPathForChat(root, abs, isHostProject(project))
      }
    })
  },

  takeComposerInsert: () => set({ composerInsert: null }),

  setProjectDiffBase: async (projectId, selected, saved) => {
    set({ config: await window.vivarium.setDiffBase(projectId, selected, saved) })
  },

  openDiffBase: (projectId, anchor) => {
    // Under the name, and kept on screen by its tallest ordinary size. It has a
    // max-height of its own for the rest.
    const left = Math.max(8, Math.min(anchor.left, window.innerWidth - 336))
    const top = Math.max(40, Math.min(anchor.bottom + 4, window.innerHeight - 360))
    set({ dialog: 'diffBase', diffBaseTarget: { projectId, top, left } })
  },

  runProjectDiff: async (projectId) => {
    const r = await window.vivarium.projectDiff(projectId)
    if (!r.ok || !r.folder) {
      // The popover prints this itself. The project menu has gone by now.
      if (get().dialog !== 'diffBase') {
        set({ outputOpen: true, outputPreview: null, outputNotice: { text: r.message, failed: true } })
      }
      return r
    }
    // The watcher refreshes the tree when changes.txt lands. This opens the
    // branch's folder and says what was written, so the result is on screen.
    const root = get().config.sharedOutputFolder?.replace(/[\\/]+$/, '') ?? ''
    const left = r.uncommitted ?? 0
    set((s) => ({
      outputOpen: true,
      outputPreview: null,
      outputExpanded: { ...s.outputExpanded, [`${root}\\${r.folder}`]: true },
      outputNotice: {
        text: `Wrote ${r.folder}/changes.txt`,
        counts: r.stats,
        note: left ? `${left} uncommitted ${left === 1 ? 'file' : 'files'} not included` : undefined
      }
    }))
    return r
  },

  showOverview: () => set({ selectedSessionId: null, companion: null, focusRight: false, pendingFind: null }),
  splitWith: (id) => {
    const { selectedSessionId, config } = get()
    if (
      !selectedSessionId ||
      selectedSessionId === id ||
      !config.projects.some((p) => p.sessions.some((x) => x.id === id))
    )
      return
    // Keep the existing session focused. Reading the other pane does not
    // acknowledge its notifications until the user actually switches to it.
    set({ companion: id, focusRight: false, outputOpen: false, outputPreview: null, outputNotice: null })
  },
  endSplit: () => set({ companion: null, focusRight: false }),
  setBoard: (board) => {
    remember('board', board)
    set({ board })
  },
  filterOverview: (change) => set((s) => ({ overview: { ...s.overview, ...change } })),
  openShortcuts: () => set({ dialog: 'shortcuts' }),
  expandAllProjects: (expanded) =>
    set((s) => ({
      expanded: Object.fromEntries(s.config.projects.map((p) => [p.id, expanded]))
    })),
  nextAttention: () => {
    const s = get()
    const ids = s.config.projects.flatMap((p) => p.sessions.map((t) => t.id))
    const start = ids.indexOf(s.selectedSessionId ?? '') + 1
    const order = [...ids.slice(start), ...ids.slice(0, start)].filter((id) => id !== s.selectedSessionId)
    const next =
      order.find(
        (id) =>
          s.chats[id]?.questions.length ||
          s.notifications[id] === 'question' ||
          (s.live[id] && s.activity[id] === 'waiting')
      ) ?? order.find((id) => s.notifications[id])
    if (next) s.select(next)
  },
  previousSession: () => {
    const { config, recentSessions, selectedSessionId, select } = get()
    // Never resurrect a session deleted or moved by another window.
    const previous = recentSessions.find((id) =>
      id !== selectedSessionId && config.projects.some((p) => p.sessions.some((s) => s.id === id)))
    if (previous) select(previous)
  },
  toggleStar: (sessionId) => {
    const ids = get().starred
    const starred = ids.includes(sessionId) ? ids.filter((id) => id !== sessionId) : [sessionId, ...ids]
    remember('starred', starred)
    set({ starred })
  },
  openAppearance: () => set({ dialog: 'appearance' }),
  setCompact: (compact) => {
    remember('compact', compact)
    set({ compact })
  },
  chooseProject: () => {
    if (!get().config.projects.length) return get().openAddProject()
    set({ dialog: 'chooseProject' })
  },

  select: (sessionId, beside) => {
    set((s) => {
      // ensure the owning project, and the folder it sits in, are open
      const proj = s.config.projects.find((p) => p.sessions.some((x) => x.id === sessionId))
      if (!proj) return s
      const folderId = proj.sessions.find((x) => x.id === sessionId)?.folderId
      let { companion, focusRight } = s
      if (!beside && sessionId === companion) {
        companion = s.selectedSessionId
        focusRight = !focusRight
      } else if (!beside && companion && sessionId !== s.selectedSessionId) {
        // Quick open and keyboard jumps should follow an anchored orchestrator,
        // even while its worker has focus. Leave free-form splits alone.
        const left = focusRight ? companion : s.selectedSessionId
        const groups = groupSessions(s.config.projects, s.config.workflows)
        const right = focusRight ? s.selectedSessionId : companion
        const anchored = groups.find((g) => g.lead === left && right && g.members.includes(right))
        if (anchored) {
          const group = anchored.members.includes(sessionId)
            ? anchored
            : groups.find((g) => g.lead && g.members.includes(sessionId))
          if (group && group.lead !== sessionId) beside = group.lead
          else {
            companion = null
            focusRight = false
          }
        }
      }
      const recent = [sessionId]
      if (
        beside &&
        beside !== sessionId &&
        s.config.projects.some((p) => p.sessions.some((x) => x.id === beside))
      ) {
        companion = beside
        focusRight = true
        // Ctrl+Tab focuses the lead, but only the focused worker is acknowledged here.
        recent.push(beside)
      }
      const foldedFolders = { ...s.foldedFolders }
      if (folderId) delete foldedFolders[folderId]
      // opening a session acknowledges its finished-agent notification (the other
      // half of that rule is acknowledgeSelected, for the one already open)
      const notifications = { ...s.notifications }
      delete notifications[sessionId]
      return {
        selectedSessionId: sessionId,
        companion,
        focusRight,
        ...(recent.length === 2 ? { outputOpen: false, outputPreview: null, outputNotice: null } : {}),
        recentSessions: [...recent, ...s.recentSessions.filter((id) => !recent.includes(id))].slice(0, 30),
        pendingFind: s.pendingFind?.sessionId === sessionId ? s.pendingFind : null,
        notifications,
        expanded: proj ? { ...s.expanded, [proj.id]: true } : s.expanded,
        foldedFolders
      }
    })
    pushBadge(get().notifications, false)
  },
  toggle: (projectId) =>
    set((s) => ({ expanded: { ...s.expanded, [projectId]: !s.expanded[projectId] } })),

  toggleFolder: (folderId) =>
    set((s) => {
      const foldedFolders = { ...s.foldedFolders }
      if (foldedFolders[folderId]) delete foldedFolders[folderId]
      else foldedFolders[folderId] = true
      return { foldedFolders }
    }),

  // Only the floor is held here. The ceiling is whatever the window and the
  // panes beside it leave (`useSidebar`).
  setSidebarWidth: (n) => {
    const sidebarWidth = Math.max(SIDEBAR_MIN, Math.round(n))
    set({ sidebarWidth })
    clearTimeout(widthTimer)
    widthTimer = setTimeout(() => remember('sidebarWidth', sidebarWidth), 180)
  },
  // Only the floor is clamped here. The ceiling depends on how wide the chat
  // is, which the store does not know — the panel caps itself against the row
  // it sits in, so a width dragged on a maximised window cannot crush the log
  // after a restore-down.
  setAgentPanelWidth: (n) => set({ agentPanelWidth: Math.max(AGENT_PANEL_MIN, Math.round(n)) }),
  toggleBandFolded: (band) =>
    set((s) => ({ bandsFolded: { ...s.bandsFolded, [band]: !s.bandsFolded[band] } })),

  dismissQuestion: (sessionId, questionId) =>
    set((s) => {
      const c = s.chats[sessionId]
      if (!c) return {}
      const next = withQuestions({ ...c, dismissed: { ...c.dismissed, [questionId]: true } })
      return { chats: { ...s.chats, [sessionId]: next } }
    }),
  hideBandRow: (sessionId, toolUseId) =>
    set((s) => {
      const c = s.chats[sessionId]
      if (!c) return {}
      const next = { ...c, bandHidden: { ...c.bandHidden, [toolUseId]: true as const } }
      return { chats: { ...s.chats, [sessionId]: next } }
    }),
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

  // The attribute (which the CSS reads and localStorage remembers) and the
  // store field (which React re-renders off) always move together, in that
  // order — see the `theme` field's note for why there are two of them.
  //
  // The window's own background colour goes with them. It is painted by Chromium
  // underneath the document — during a resize, and for the frame before the
  // renderer has drawn anything — so a `paper` window without this flashes a
  // near-black band down whichever edge you are dragging.
  setTheme: (name) => {
    crossfadeTheme(() => {
      applyTheme(name)
      set({ theme: name })
      window.vivarium.setWindowBackground(tokensFor(name).bg)
    })
  },
  cycleTheme: () => {
    const i = THEMES.findIndex((t) => t.name === get().theme)
    // `i + 1` off a -1 lands on 0, which is the default theme — the right answer
    // for a `theme` that somehow is not in the list.
    get().setTheme(THEMES[(i + 1) % THEMES.length].name)
  },
  zoomTerminal: (delta) =>
    set((s) => ({ terminalFontSize: Math.max(8, Math.min(32, s.terminalFontSize + delta)) })),
  resetTerminalZoom: () => set({ terminalFontSize: 13 }),
  // 10% a step, floored at 70% and capped at 220%. The range is wider at the
  // top than the terminal's because prose is what people zoom *into*.
  // Computed off `get()` rather than inside the `set` updater: the write to disk
  // is a side effect, and a state updater is the one place that must stay pure.
  zoomChat: (delta) => {
    const chatZoom = clampZoom(Math.round((get().chatZoom + delta * 0.1) * 100) / 100)
    persistZoom(chatZoom)
    set({ chatZoom })
  },
  setChatBusySend: (mode) => {
    void window.vivarium.setChatBusySend(mode)
    set({ chatBusySend: mode })
  },
  resetChatZoom: () => {
    persistZoom(1)
    set({ chatZoom: 1 })
  },
  setLive: (sessionId, live) => set((s) => ({ live: { ...s.live, [sessionId]: live } })),

  setElsewhere: (sessionId, held) =>
    set((s) => {
      // Told twice as often as it changes (an open's answer and main's event), and
      // a fresh object each time would re-run every view reading the map.
      if (!!s.elsewhere[sessionId] === held) return s
      const elsewhere = { ...s.elsewhere }
      if (held) elsewhere[sessionId] = true
      else delete elsewhere[sessionId]
      return { elsewhere }
    }),

  takeSession: (sessionId) => void window.vivarium.sessionTake(sessionId),

  setActivity: (sessionId, a, at) =>
    set((s) => {
      // Only stamp real transitions. A pty exit reports 'idle' for an agent that
      // was already idle, and re-stamping there would claim its last turn just
      // ended — the one thing the duration must never lie about.
      if (s.activity[sessionId] === a) return {}
      const stamp = at ?? Date.now()
      const activity = { ...s.activity, [sessionId]: a }
      const waitedFrom = s.agentWaitingSince[sessionId]
      const agentWaitingSince = { ...s.agentWaitingSince }

      // Blocking on the user starts no new clock: the turn is the same turn, so
      // `agentSince` stays put and this timestamp is only the point the reading
      // freezes at.
      if (a === 'waiting') {
        agentWaitingSince[sessionId] = stamp
        return { activity, agentWaitingSince }
      }

      delete agentWaitingSince[sessionId]
      const agentSince = { ...s.agentSince }
      const turnStart = s.agentSince[sessionId]
      if (a === 'working' && waitedFrom !== undefined && turnStart !== undefined) {
        // Coming back from a wait, mid-turn: push the start forward by however
        // long the agent sat blocked, so the clock picks up from the frozen
        // reading rather than jumping by the time the user took to answer.
        agentSince[sessionId] = turnStart + (stamp - waitedFrom)
      } else {
        agentSince[sessionId] = stamp
      }
      return { activity, agentSince, agentWaitingSince }
    }),

  resumeAgent: (sessionId, at) => {
    // Guarded: every caller is a "probably answered" signal (the PostToolUse
    // hook, a keystroke), and outside 'waiting' none of them mean anything.
    if (get().activity[sessionId] !== 'waiting') return
    get().setActivity(sessionId, 'working', at)
    // The "?" said an agent was waiting on you; it isn't any more. Only that
    // flag is stale — a 'finished' one belongs to a turn that really did end,
    // and stays until the session is opened.
    if (get().notifications[sessionId] === 'question') {
      set((s) => {
        const notifications = { ...s.notifications }
        delete notifications[sessionId]
        return { notifications }
      })
      pushBadge(get().notifications, false)
    }
  },

  notifyAgentAttention: (sessionId, kind) => {
    // Only the two agent kinds get the "!" — host/container shells never do (a
    // stray event for a shell session, if one ever arrived, must not light one
    // up). This type guard is the *only* edit chat needed anywhere in this path:
    // select, acknowledgeSelected, windowFocused and pushBadge are all keyed on
    // selectedSessionId / notifications and never look at a session type.
    const proj = get().config.projects.find((p) => p.sessions.some((x) => x.id === sessionId))
    const sess = proj?.sessions.find((x) => x.id === sessionId)
    if (sess?.type !== 'agent' && sess?.type !== 'chat') return
    // A chat another chat's agent created is that chat's worker, by the user's
    // decision never a flag of yours: no "!" or "?", no taskbar count, no flash.
    // A live wait still draws its "?" on the row, off `activity`, not off this.
    if (sess.createdBy) return
    const focused = document.hasFocus()
    // Already watching this session in a focused window → nothing to flag.
    if (focused && get().selectedSessionId === sessionId) return
    // A later Stop overwrites a stale question flag — latest state wins.
    set((s) => ({ notifications: { ...s.notifications, [sessionId]: kind } }))
    // Badge always shows the outstanding count; flashing is reserved for
    // events that arrive while the app is in the background.
    pushBadge(get().notifications, !focused)
  },

  acknowledgeSelected: () => {
    // Viewing a session acknowledges its flag, and clicking its row is only one way
    // to view it: the other is the app becoming active on a session that is already
    // selected — the one case `select` cannot cover, since nobody clicks the row
    // they are already on. Without this, an agent that finished while the app sat in
    // the background kept its "!" and its taskbar number *while being watched*.
    // Only the selected one: the count is not a "seen the app" flag.
    const id = get().selectedSessionId
    if (!id || !get().notifications[id]) return
    set((s) => {
      const notifications = { ...s.notifications }
      delete notifications[id]
      return { notifications }
    })
    pushBadge(get().notifications, false)
  },

  /**
   * One handler, two producers. `bridge.ts` maps Claude Code hooks for pty
   * agents and `chat.ts` derives the same triple from stream-json; this cannot
   * tell them apart, which is the point — the attention rules live here once
   * rather than once per source.
   */
  handleAgentActivity: (e) => {
    const s = get()
    // Ignore events for sessions that were killed while the turn was running.
    const exists = s.config.projects.some((p) => p.sessions.some((x) => x.id === e.sessionId))
    if (!exists) return
    if (e.activity === 'working') {
      // Coming back from a wait is not a new turn: resumeAgent is guarded on
      // 'waiting' and preserves the clock, pushing agentSince forward by the
      // whole wait so the reading always means work done, not wall time.
      if (s.activity[e.sessionId] === 'waiting') s.resumeAgent(e.sessionId, e.at)
      else s.setActivity(e.sessionId, 'working', e.at)
      // A queued prompt lands while the indicator is already 'working', where
      // setActivity deliberately no-ops — restart the clock explicitly so the
      // duration always means "this turn", not "this busy streak".
      if (e.turnStart) set((st) => ({ agentSince: { ...st.agentSince, [e.sessionId]: e.at } }))
    } else if (e.activity === 'waiting') {
      // Blocked on the user — a question, a plan waiting for approval, or (chat
      // only) an ordinary permission prompt. All are mid-turn but nothing is
      // running, so this is its own state: the row shows "?" instead of the
      // working ellipsis, and the turn clock stops until the answer arrives.
      s.setActivity(e.sessionId, 'waiting', e.at)
      s.notifyAgentAttention(e.sessionId, 'question')
    } else {
      s.setActivity(e.sessionId, 'idle', e.at)
      // `asks`: the turn put a question to you (`ask_user`), which is a "?"
      // like a card's even though nothing is blocked. `quiet` is set for the
      // idle that follows an interrupt — you ended the turn, so being told it
      // finished is noise — and for a turn that ended with background work
      // still running for it.
      if (e.asks) s.notifyAgentAttention(e.sessionId, 'question')
      else if (!e.quiet) s.notifyAgentAttention(e.sessionId, 'finished')
    }
  },

  // ---- chat sessions ------------------------------------------------------
  handleChatEvent: (e) => {
    const patch = (fn: (c: ChatSessionState) => ChatSessionState): void =>
      set((s) => {
        const cur = s.chats[e.sessionId]
        if (!cur) return {}
        return { chats: { ...s.chats, [e.sessionId]: fn(cur) } }
      })

    if (e.kind === 'entries-appended' || e.kind === 'turn-settled') {
      heldWhileOpening.get(e.sessionId)?.push(...e.entries)
    }

    switch (e.kind) {
      // `total` is main's count, which is only larger than what is mounted when
      // history was clipped to the tail at open — so it grows with the log but
      // never shrinks to it, or `load earlier` would vanish the moment a new turn
      // landed on a long conversation.
      case 'entries-appended':
        patch((c) => {
          const entries = applyEntries(c.entries, e.entries)
          const next = { ...c, entries, total: Math.max(c.total, entries.length) }
          // Only when the rows could change the answer: this event arrives for
          // every streamed token, and the walk is not free on a long run.
          const asked = touchesQuestions(e.entries) ? withQuestions(next) : next
          return touchesBackground(e.entries) ? withBackground(asked) : asked
        })
        break
      case 'turn-settled':
        // The transcript-derived replacement for one whole turn. Anything more
        // than a few seconds old is therefore always the same bytes a restart
        // would render — and a mapper disagreement shows up as a visible twitch
        // here rather than as a bug report after a restart weeks later.
        patch((c) => {
          // By id as well as by turn — main filters the same two ways and for
          // the same reason (see settleTurn). A row mapped under one turn and
          // re-mapped under another would otherwise appear twice, and a
          // duplicate key is the one inconsistency this list cannot render:
          // React drops or duplicates the row rather than erroring.
          const ids = new Set(e.entries.map((x) => x.id))
          const entries = [
            ...c.entries.filter((x) => x.turn !== e.turn && !ids.has(x.id)),
            ...e.entries
          ]
          return withBackground(withQuestions({ ...c, entries, total: Math.max(c.total, entries.length) }))
        })
        break
      case 'blocking':
        patch((c) => withQuestions({ ...c, blocking: e.card }))
        break
      case 'blocking-cleared':
        patch((c) =>
          c.blocking?.requestId === e.requestId ? withQuestions({ ...c, blocking: null }) : c
        )
        break
      case 'task':
        // Merged by id, not concatenated — a sub-log's rows are revised as well
        // as added (a tool_result completes the card its tool_use opened, under
        // the same id), and this list is rendered with `key={e.id}`.
        patch((c) => ({
          ...c,
          subagents: {
            ...c.subagents,
            [e.toolUseId]: mergeEntriesById(c.subagents[e.toolUseId] ?? [], e.entries)
          }
        }))
        break
      case 'todo':
        patch((c) => ({ ...c, todos: e.todos }))
        break
      case 'context':
        patch((c) => ({ ...c, context: e.context }))
        break
      case 'reset':
        // `/clear` landed. Live and reopened views stay identical the instant the
        // reset does: the log is dropped and the todo fold goes with it.
        //
        // `bodies` and `images` go too, and they are the reason this list is the
        // same five main's `ChatService.reset` drops. Both are caches keyed by an
        // id belonging to a row that no longer exists — nothing will ever read
        // them again, ids from the new conversation cannot collide with them, and
        // they are the two entries here that hold *bulk*: a full tool body and a
        // `data:` URL of a pasted screenshot. Left behind they are pure leak, for
        // the life of the mounted chat, one `/clear` at a time.
        patch((c) => ({
          ...c,
          entries: [],
          total: 0,
          todos: [],
          blocking: null,
          subagents: {},
          bodies: {},
          images: {},
          questions: [],
          background: 0
        }))
        break
      case 'rewound':
        // A revert landed. The **one** event on this channel that replaces the log
        // rather than upserting into it: `applyEntries` can only add and update,
        // and what a revert did is *remove*. Main sends a whole window for the
        // same reason it does at open — the renderer holds a clipped tail, so
        // "truncate at this id" has a case where the id was never mounted.
        //
        // `total` is taken, not maxed: it is the only number here that can go
        // down, and `load earlier` reads it to decide whether an "earlier" exists
        // at all.
        //
        // The bands lose every finished row at the same time. They list what the
        // turn of your newest message launched, and a revert takes that message
        // away, so the newest one left is an older message whose agents already
        // left the band when you sent the next one; without this they come back
        // for a second round. A row that was running before the revert is kept
        // even though the re-read now calls it finished: the read cannot see an
        // agent still alive in this process (`finishHistory`), and its own
        // notification will end the row when it lands.
        patch((c) => {
          const wasRunning = new Set<string>()
          for (const x of c.entries) {
            if ((x.kind === 'task' || x.kind === 'shell') && x.running) wasRunning.add(x.toolUseId)
          }
          const bandHidden = { ...c.bandHidden }
          for (const x of e.entries) {
            if ((x.kind === 'task' || x.kind === 'shell') && !x.running && !wasRunning.has(x.toolUseId)) {
              bandHidden[x.toolUseId] = true
            }
          }
          return withBackground(
            withQuestions({ ...c, entries: e.entries, total: e.total, blocking: null, bandHidden })
          )
        })
        break
      case 'error':
        patch((c) => ({ ...c, error: e.error }))
        break
      case 'exit':
        patch((c) => ({ ...c, open: false, reason: 'exited' }))
        set((s) => {
          const live = { ...s.live }
          delete live[e.sessionId]
          return { live }
        })
        break
      case 'meta':
        patch((c) => ({
          ...c,
          model: e.model ?? c.model,
          commands: e.commands ?? c.commands
        }))
        break
    }
  },

  openChat: async (projectId, sessionId, retry = false) => {
    const cur = get().chats[sessionId]
    if (cur?.opening) return
    set((s) => ({
      chats: {
        ...s.chats,
        [sessionId]: { ...(s.chats[sessionId] ?? emptyChat()), opening: true, error: undefined }
      }
    }))
    heldWhileOpening.set(sessionId, [])
    const res = await window.vivarium.chatOpen(projectId, sessionId, retry)
    const held = heldWhileOpening.get(sessionId) ?? []
    heldWhileOpening.delete(sessionId)
    if (res.ok) get().setElsewhere(sessionId, !!res.state?.elsewhere)
    set((s) => {
      const base = s.chats[sessionId] ?? emptyChat()
      if (!res.ok || !res.state) {
        return {
          chats: {
            ...s.chats,
            [sessionId]: {
              ...base,
              opening: false,
              open: false,
              reason: res.reason,
              reasonDetail: res.message
            }
          }
        }
      }
      const st = res.state
      const entries = held.length > 0 ? applyEntries(st.entries, held) : st.entries
      return {
        chats: {
          ...s.chats,
          [sessionId]: withBackground(withQuestions({
            ...base,
            entries,
            total: Math.max(st.total, entries.length),
            todos: st.todos,
            blocking: st.blocking,
            context: st.context,
            commands: st.commands,
            model: st.model,
            effort: st.effort,
            open: true,
            opening: false,
            reason: undefined,
            historyError: st.historyError,
            readOnly: !!st.elsewhere
          }))
        },
        // A chat with a live process counts as live, exactly as a pty does: it is
        // what the sidebar's working indicator and TerminalHost's third render
        // clause read.
        live: { ...s.live, [sessionId]: true }
      }
    })
  },

  // ChatView opens its chat when `running` turns true, and that is all it
  // watches. A recreate (a mount or image change) or a restart kills every
  // chat's `docker exec` and starts the container again, often between two 3s
  // polls, so `running` never reads false, the effect never re-runs, and the
  // chat sat at "Connecting…" with no process behind it until the container was
  // stopped and started by hand. Main's own report that the container is up is
  // the moment the eager open means, so it opens here too. Only chats that are
  // shut and not already opening: on a plain start the effect gets there as well,
  // and `openChat` drops the second call while the first is in flight. Not a
  // retry of a crashed CLI, which stays manual: this fires on a container start,
  // never on an exit.
  reopenClosedChats: (projectId) => {
    const st = get()
    const project = st.config.projects.find((p) => p.id === projectId)
    if (!project) return
    for (const session of project.sessions) {
      const chat = st.chats[session.id]
      if (session.type !== 'chat' || !chat || chat.open || chat.opening) continue
      void st.openChat(projectId, session.id)
    }
  },

  closeChat: (sessionId) => {
    window.vivarium.chatClose(sessionId)
    set((s) => {
      const live = { ...s.live }
      delete live[sessionId]
      const chats = { ...s.chats }
      if (chats[sessionId]) chats[sessionId] = { ...chats[sessionId], open: false }
      return { live, chats }
    })
  },

  sendChat: async (sessionId, text, attachments, mode) => {
    return window.vivarium.chatSend(sessionId, text, attachments, mode)
  },

  sendQueuedNow: async (sessionId, entryId) => {
    return window.vivarium.chatSendQueuedNow(sessionId, entryId)
  },

  interruptChat: async (sessionId) => {
    await window.vivarium.chatInterrupt(sessionId)
  },

  // Not optimistic, unlike answerChat: what comes off the log is decided by how
  // many messages the CLI actually popped, and it can pop fewer than were asked
  // for. Main emits `rewound` with the truth and the caller shows what happened.
  rewindChat: async (sessionId, entryId) => {
    return window.vivarium.chatRewind(sessionId, entryId)
  },

  answerChat: async (sessionId, requestId, answer) => {
    // Optimistic: the card's buttons must not sit there looking pressable while
    // the round trip happens. main echoes a blocking-cleared either way.
    set((s) => {
      const c = s.chats[sessionId]
      if (!c || c.blocking?.requestId !== requestId) return {}
      return { chats: { ...s.chats, [sessionId]: withQuestions({ ...c, blocking: null }) } }
    })
    await window.vivarium.chatAnswer(sessionId, requestId, answer)
  },

  setChatModel: async (sessionId, model) => {
    set((s) => {
      const c = s.chats[sessionId]
      return c ? { chats: { ...s.chats, [sessionId]: { ...c, model } } } : {}
    })
    const config = await window.vivarium.chatSetModel(sessionId, model)
    set({ config })
  },

  // Painted optimistically like the model, and corrected the same way: main
  // returns the config it actually wrote, so a level it refused never becomes
  // the one on screen after the round trip. Unlike the model there is no `meta`
  // event to put the chip back — the CLI reports no effort at all — so the
  // config is the whole correction.
  setChatEffort: async (sessionId, effort) => {
    set((s) => {
      const c = s.chats[sessionId]
      return c ? { chats: { ...s.chats, [sessionId]: { ...c, effort } } } : {}
    })
    const config = await window.vivarium.chatSetEffort(sessionId, effort)
    set({ config })
  },

  setDefaultChatModel: async (model) => {
    const config = await window.vivarium.setDefaultChatModel(model)
    set({ config })
  },

  loadEarlier: async (sessionId) => {
    const c = get().chats[sessionId]
    if (!c) return
    // The topmost row is the anchor: main slices what sits above *it*, which is
    // the only reading that stays right when this list is not an exact tail of
    // main's (see ChatService.earlier).
    const res = await window.vivarium.chatEarlier(sessionId, c.entries.length, c.entries[0]?.id)
    set((s) => {
      const cur = s.chats[sessionId]
      if (!cur) return {}
      // Deduped on the way in. Prepending blind is what the count-based ask made
      // safe by construction and the anchored one does not: an entry that came
      // back while the same id is still mounted would give the log two rows under
      // one key, which React answers by dropping or duplicating a row rather than
      // erroring. `total` is taken, not maxed — main is the authority on how many
      // entries exist, and this is the one call that asks it.
      const held = new Set(cur.entries.map((e) => e.id))
      const add = res.entries.filter((e) => !held.has(e.id))
      return {
        chats: {
          ...s.chats,
          [sessionId]: withQuestions({ ...cur, entries: [...add, ...cur.entries], total: res.total })
        }
      }
    })
  },

  // Expanding a clipped card asks main for the rest — the whole point of keeping
  // full bodies there is that a 10 MB transcript is never a 10 MB resident store.
  loadBody: async (sessionId, entryId) => {
    if (get().chats[sessionId]?.bodies[entryId] !== undefined) return
    const body = await window.vivarium.chatBody(sessionId, entryId)
    if (body === null) return
    set((s) => {
      const c = s.chats[sessionId]
      if (!c) return {}
      return { chats: { ...s.chats, [sessionId]: { ...c, bodies: { ...c.bodies, [entryId]: body } } } }
    })
  },

  // Asked for once per picture and then remembered — including the miss. Main
  // holds a bounded store (IMAGE_BUDGET), so an old picture in a very
  // image-heavy conversation can genuinely be gone, and a chip that re-asked on
  // every render would be an IPC call per frame for an answer that will not
  // change.
  loadImage: async (sessionId, imageId) => {
    if (get().chats[sessionId]?.images[imageId] !== undefined) return
    const url = await window.vivarium.chatImage(sessionId, imageId)
    set((s) => {
      const c = s.chats[sessionId]
      if (!c) return {}
      return {
        chats: { ...s.chats, [sessionId]: { ...c, images: { ...c.images, [imageId]: url } } }
      }
    })
  },

  loadSubagent: async (sessionId, toolUseId, agentId) => {
    // Asked every time the row is opened, deliberately. The guard that used to
    // sit here — "we already have rows, so don't" — is what made an agent
    // expanded while it ran keep its half-written sub-log for good: the rows it
    // had were the live buffer, and the complete version only exists in the
    // sibling file. Main is the one that knows which of the two is current and
    // memoises the file read, so this costs an IPC round trip and, at most once
    // per task, one docker exec.
    const entries = await window.vivarium.chatSubagent(sessionId, toolUseId, agentId)
    if (!entries.length) return
    set((s) => {
      const c = s.chats[sessionId]
      if (!c) return {}
      return {
        chats: { ...s.chats, [sessionId]: { ...c, subagents: { ...c.subagents, [toolUseId]: entries } } }
      }
    })
  },

  openAddProject: () => set({ dialog: 'addProject', ap: emptyDraft() }),

  openSettings: (projectId) => {
    const s = get()
    const p = s.config.projects.find((x) => x.id === projectId)
    if (!p) return
    const running = !!s.states[projectId]?.running
    set({
      dialog: 'settings',
      st: {
        id: p.id,
        name: p.name,
        kind: isHostProject(p) ? 'host' : 'container',
        basePath: p.basePath,
        mounts: [...p.mounts], // absolute paths; displayed relative in the dialog
        mountDraft: '',
        image: p.image,
        port: p.publishedPort ? String(p.publishedPort) : '',
        locked: running
      }
    })
  },

  openAddSession: (projectId, anchor, folderId) => {
    const p = get().config.projects.find((x) => x.id === projectId)
    // Keep the whole panel on screen: below the title bar, and clear of the
    // right/bottom edges by its own size (ADD_SESSION_POPOVER, so the two can't
    // drift apart).
    const { width, height } = ADD_SESSION_POPOVER
    const top = Math.max(40, Math.min(anchor.top, window.innerHeight - height - 8))
    const left = Math.min(anchor.right + 8, window.innerWidth - width - 16)
    // The last type you made, unless this project cannot hold it — a chat
    // created a moment ago in a container project is not a host project's
    // default. Its own first type (the agent) is, then.
    const last = get().lastSessionType
    const type = projectHolds(p, last) ? last : sessionTypesFor(p)[0]
    set({
      dialog: 'addSession',
      addSession: {
        projectId,
        folderId,
        top,
        left,
        type,
        name: defaultSessionName(p, type)
      }
    })
  },

  closeDialog: () =>
    set({
      dialog: null,
      addSession: null,
      diffBaseTarget: null,
      killTarget: null,
      moveTarget: null,
      deleteTarget: null,
      folderTarget: null,
      st: null,
      claudeResults: {}
    }),

  // Main intercepted a window-close and is asking to confirm (see ipc.ts). Don't
  // clobber a dialog that's already open — a modal being up doesn't change that
  // the user wants to quit, and stacking over e.g. unsaved settings is fine.
  requestQuit: () => set({ dialog: 'confirmQuit' }),

  // User accepted the quit prompt: tell main to let the close through. Clearing
  // the dialog is cosmetic — the window is about to go away.
  confirmQuit: () => {
    set({ dialog: null })
    window.vivarium.confirmQuit()
  },

  setAp: (patch) => set((s) => ({ ap: { ...s.ap, ...patch } })),
  setSt: (patch) => set((s) => (s.st ? { st: { ...s.st, ...patch } } : {})),
  setAddSession: (patch) => set((s) => (s.addSession ? { addSession: { ...s.addSession, ...patch } } : {})),

  createProject: async () => {
    const { ap } = get()
    // A host project's mounts/image/port are dropped by main whatever arrives;
    // the draft keeps them only so flipping the chooser back loses nothing.
    const config = await window.vivarium.createProject({
      name: ap.name,
      kind: ap.kind,
      basePath: ap.basePath,
      // draft.mounts already hold absolute paths (converted at add-time)
      mounts: ap.mounts,
      image: ap.image,
      publishedPort: ap.image === 'full' ? parsePort(ap.port) : undefined
    })
    const created = config.projects[config.projects.length - 1]
    set((s) => ({
      config,
      dialog: null,
      // A project with no session is in no workflow, so the tab this was
      // created from may have nowhere to show it.
      showProjects: true,
      sidebarCollapsed: false,
      revealProject: created.id,
      expanded: { ...s.expanded, [created.id]: true }
    }))
    await get().refreshStates()
  },

  saveSettings: async () => {
    const { st, states } = get()
    if (!st) return
    const wasRunning = !!states[st.id]?.running
    const config = await window.vivarium.updateProject({
      id: st.id,
      name: st.name,
      basePath: st.basePath,
      mounts: st.mounts, // already absolute
      image: st.image,
      publishedPort: st.image === 'full' ? parsePort(st.port) : undefined
    })
    set({ config, dialog: null, st: null })
    // Settings changes only take effect on a fresh container. Recreate if it was
    // running so the new mounts/image/port apply immediately. (A host project
    // never reads as running — it has no container to recreate.)
    if (wasRunning) {
      await get().runContainerOp(st.id, 'recreate')
    }
    await get().refreshStates()
  },

  deleteProject: async (projectId) => {
    const config = await window.vivarium.deleteProject(projectId)
    set((s) => {
      // drop notifications + turn clocks for sessions that no longer exist
      const alive = new Set(config.projects.flatMap((p) => p.sessions.map((x) => x.id)))
      const notifications: Record<string, AttentionKind> = {}
      for (const id of Object.keys(s.notifications)) if (alive.has(id)) notifications[id] = s.notifications[id]
      const agentSince: Record<string, number> = {}
      for (const id of Object.keys(s.agentSince)) if (alive.has(id)) agentSince[id] = s.agentSince[id]
      const agentWaitingSince: Record<string, number> = {}
      for (const id of Object.keys(s.agentWaitingSince))
        if (alive.has(id)) agentWaitingSince[id] = s.agentWaitingSince[id]
      const chats: Record<string, ChatSessionState> = {}
      for (const id of Object.keys(s.chats)) if (alive.has(id)) chats[id] = s.chats[id]
      return {
        config,
        notifications,
        agentSince,
        agentWaitingSince,
        chats,
        companion: s.companion && alive.has(s.companion) && s.selectedSessionId && alive.has(s.selectedSessionId) ? s.companion : null,
        selectedSessionId:
          s.selectedSessionId && !alive.has(s.selectedSessionId) ? null : s.selectedSessionId
      }
    })
    pushBadge(get().notifications, false)
    await get().refreshStates()
  },

  requestDeleteProject: (projectId, name) =>
    set({ dialog: 'confirmDeleteProject', deleteTarget: { id: projectId, name } }),

  confirmDeleteProject: async () => {
    const t = get().deleteTarget
    if (!t) return
    await get().deleteProject(t.id) // removes container + config + selection cleanup
    set({ dialog: null, deleteTarget: null, st: null })
  },

  addFolder: async (projectId) => {
    const name = 'New folder'
    const config = await window.vivarium.addFolder(projectId, name)
    const folders = config.projects.find((p) => p.id === projectId)?.folders ?? []
    const created = folders[folders.length - 1]
    set((s) => ({
      config,
      expanded: { ...s.expanded, [projectId]: true },
      editingFolderId: created ? created.id : null,
      editingSessionId: null,
      editDraft: created ? name : s.editDraft
    }))
  },

  startFolderRename: (folderId, name) =>
    set({ editingFolderId: folderId, editingSessionId: null, editDraft: name }),

  commitFolderRename: async (projectId) => {
    const { editingFolderId, editDraft } = get()
    if (!editingFolderId) return
    const config = await window.vivarium.renameFolder(projectId, editingFolderId, editDraft)
    set({ config, editingFolderId: null })
  },

  reorderFolders: async (projectId, orderedFolderIds) => {
    const config = await window.vivarium.reorderFolders(projectId, orderedFolderIds)
    set({ config, drag: null, dropTarget: null })
  },

  requestDeleteFolder: (projectId, folderId) => {
    const p = get().config.projects.find((x) => x.id === projectId)
    const folder = p?.folders?.find((f) => f.id === folderId)
    if (!p || !folder) return
    const inside = p.sessions.filter((s) => s.folderId === folderId)
    const target = {
      projectId,
      folderId,
      name: folder.name,
      count: inside.length,
      chats: inside.filter((s) => s.type === 'chat').length
    }
    // Nothing in it, nothing to lose: no dialog for an empty folder.
    if (target.count === 0) {
      set({ folderTarget: target })
      void get().confirmDeleteFolder()
      return
    }
    set({ dialog: 'confirmDeleteFolder', folderTarget: target })
  },

  confirmDeleteFolder: async () => {
    const t = get().folderTarget
    if (!t) return
    const config = await window.vivarium.removeFolder(t.projectId, t.folderId)
    // adoptConfig is what drops the per-session state of every session that
    // left config — here, the folder's whole contents at once.
    get().adoptConfig(config)
    set((s) => {
      const foldedFolders = { ...s.foldedFolders }
      delete foldedFolders[t.folderId]
      return { dialog: null, folderTarget: null, foldedFolders }
    })
  },

  openContextMenu: (x, y, items, onClose) => set({ contextMenu: { x, y, items, onClose } }),
  closeContextMenu: () => set({ contextMenu: null }),

  setDrag: (drag) => set({ drag }),
  setDropTarget: (dropTarget) => set({ dropTarget }),

  reorderProjects: async (orderedIds) => {
    const config = await window.vivarium.reorderProjects(orderedIds)
    set({ config, drag: null, dropTarget: null })
  },

  placeSession: async (projectId, sessionId, folderId, orderedSessionIds) => {
    const config = await window.vivarium.placeSession(projectId, sessionId, folderId, orderedSessionIds)
    set((s) => {
      // Dropped into a folded folder: open it, so the row you just let go of
      // does not vanish under the cursor.
      const foldedFolders = { ...s.foldedFolders }
      if (folderId) delete foldedFolders[folderId]
      return { config, drag: null, dropTarget: null, foldedFolders }
    })
  },

  requestMoveSession: (fromProjectId, toProjectId, sessionId, index, folderId) => {
    const s = get()
    const from = s.config.projects.find((p) => p.id === fromProjectId)
    const to = s.config.projects.find((p) => p.id === toProjectId)
    const session = from?.sessions.find((x) => x.id === sessionId)
    if (!from || !to || !session || from === to) return
    // The rows refuse the drop already; this is the last line before a dialog
    // offers a move main would then refuse.
    if (!canMoveSession(from, to, session.type)) return
    // Clear the drag here rather than leaving it to onDragEnd: the confirm dialog
    // takes focus the moment it opens, and a drag whose end event never lands
    // would leave every row still showing its drop indicator.
    set({
      dialog: 'confirmMove',
      drag: null,
      dropTarget: null,
      moveTarget: {
        fromProjectId,
        toProjectId,
        sessionId,
        index,
        folderId,
        sessionName: session.name,
        toProjectName: to.name,
        type: session.type,
        live: !!s.live[sessionId]
      }
    })
  },

  confirmMoveSession: async () => {
    const { moveTarget } = get()
    if (!moveTarget) return
    const config = await window.vivarium.moveSession(
      moveTarget.fromProjectId,
      moveTarget.toProjectId,
      moveTarget.sessionId,
      moveTarget.index,
      moveTarget.folderId
    )
    // Nothing here is re-keyed: live/activity/agentSince/notifications are all
    // keyed by session id, which the move doesn't change. Main killed the pty
    // silently, and TerminalHost's project-scoped key remounts the terminal, which
    // reopens it against the target container (or leaves it dark until that
    // container starts).
    set((s) => ({
      config,
      dialog: null,
      moveTarget: null,
      expanded: { ...s.expanded, [moveTarget.toProjectId]: true }
    }))
  },

  confirmAddSession: async () => {
    const { addSession, config } = get()
    if (!addSession) return
    const p = config.projects.find((x) => x.id === addSession.projectId)
    const name = addSession.name.trim() || defaultSessionName(p, addSession.type)
    const next = await window.vivarium.addSession(
      addSession.projectId,
      addSession.type,
      name,
      addSession.folderId
    )
    const proj = next.projects.find((x) => x.id === addSession.projectId)
    const created = proj?.sessions[proj.sessions.length - 1]
    set((s) => {
      const foldedFolders = { ...s.foldedFolders }
      if (addSession.folderId) delete foldedFolders[addSession.folderId]
      return {
        config: next,
        dialog: null,
        addSession: null,
        lastSessionType: addSession.type,
        selectedSessionId: created ? created.id : s.selectedSessionId,
        ...(created ? { companion: null, focusRight: false } : {}),
        recentSessions: created ? [created.id, ...s.recentSessions].slice(0, 30) : s.recentSessions,
        expanded: { ...s.expanded, [addSession.projectId]: true },
        foldedFolders
      }
    })
  },

  startRename: (sessionId, name) =>
    set({ editingSessionId: sessionId, editingFolderId: null, editDraft: name }),
  setEditDraft: (v) => set({ editDraft: v }),
  cancelRename: () => set({ editingSessionId: null, editingFolderId: null }),
  commitRename: async (projectId) => {
    const { editingSessionId, editDraft } = get()
    if (!editingSessionId) return
    const config = await window.vivarium.renameSession(projectId, editingSessionId, editDraft)
    set({ config, editingSessionId: null })
  },

  // A name main wrote by itself — today only a chat titling itself. Adopted
  // whole, exactly like the Config every other config action gets back from its
  // invoke, so there is still one way for this store to take a config update.
  //
  // Safe to land under an open rename box: the draft lives in `editDraft`, not
  // in `config`, and main stops titling a session the moment that box commits.
  adoptConfig: (config) => {
    // A config main pushed can be missing a session this side still holds state
    // for — another chat deleted it through the orchestration server — so it
    // gets the cleanup confirmKill gives a session the user deleted. Every other
    // caller adopts a config with no session missing, where this finds nothing.
    const s = get()
    const ids = new Set(config.projects.flatMap((p) => p.sessions.map((x) => x.id)))
    const gone = [
      ...new Set([
        ...Object.keys(s.live),
        ...Object.keys(s.elsewhere),
        ...Object.keys(s.notifications),
        ...Object.keys(s.agentSince),
        ...Object.keys(s.agentWaitingSince),
        ...Object.keys(s.chats)
      ])
    ].filter((id) => !ids.has(id))
    if (gone.length === 0) {
      set({ config })
      return
    }
    const without = <T>(m: Record<string, T>): Record<string, T> => {
      const next = { ...m }
      for (const id of gone) delete next[id]
      return next
    }
    set({
      config,
      live: without(s.live),
      elsewhere: without(s.elsewhere) as Record<string, true>,
      notifications: without(s.notifications),
      agentSince: without(s.agentSince),
      agentWaitingSince: without(s.agentWaitingSince),
      chats: without(s.chats),
      companion: s.companion && ids.has(s.companion) && s.selectedSessionId && ids.has(s.selectedSessionId) ? s.companion : null,
      selectedSessionId:
        s.selectedSessionId && ids.has(s.selectedSessionId) ? s.selectedSessionId : null
    })
    pushBadge(get().notifications, false)
  },

  retitleChat: (sessionId) => window.vivarium.chatRetitle(sessionId),

  requestKill: (projectId, sessionId, name) =>
    set({ dialog: 'confirmKill', killTarget: { projectId, sessionId, name } }),

  confirmKill: async () => {
    const { killTarget } = get()
    if (!killTarget) return
    const config = await window.vivarium.removeSession(killTarget.projectId, killTarget.sessionId)
    set((s) => {
      const stillExists = config.projects.some((p) =>
        p.sessions.some((x) => x.id === s.selectedSessionId)
      )
      const live = { ...s.live }
      delete live[killTarget.sessionId]
      const notifications = { ...s.notifications }
      delete notifications[killTarget.sessionId]
      const agentSince = { ...s.agentSince }
      delete agentSince[killTarget.sessionId]
      const agentWaitingSince = { ...s.agentWaitingSince }
      delete agentWaitingSince[killTarget.sessionId]
      const chats = { ...s.chats }
      delete chats[killTarget.sessionId]
      return {
        config,
        dialog: null,
        killTarget: null,
        companion: stillExists && s.companion!==killTarget.sessionId ? s.companion : null,
        live,
        notifications,
        agentSince,
        agentWaitingSince,
        chats,
        selectedSessionId: stillExists ? s.selectedSessionId : null
      }
    })
    pushBadge(get().notifications, false)
  },

  togglePower: async (projectId) => {
    if (get().containerOps[projectId]) return // an op is already in flight
    const running = !!get().states[projectId]?.running
    await get().runContainerOp(projectId, running ? 'stop' : 'start')
  },

  restart: async (projectId) => {
    if (get().containerOps[projectId]) return
    await get().runContainerOp(projectId, 'restart')
  },

  runContainerOp: async (projectId, op) => {
    // Nothing offers a host project a container op, and main refuses one; this
    // keeps the amber square from pulsing on a row that has no container.
    if (isHostProject(get().config.projects.find((p) => p.id === projectId))) return
    // The in-flight op drives the amber pulsing square on the project row —
    // a cold start (image build, mounts) can take minutes, and without it the
    // only feedback was the 3s state poll eventually flipping the indicator.
    set((s) => {
      const containerErrors = { ...s.containerErrors }
      delete containerErrors[projectId]
      return { containerOps: { ...s.containerOps, [projectId]: op }, containerErrors }
    })
    try {
      if (op === 'stop') await window.vivarium.stopContainer(projectId)
      else if (op === 'start') await window.vivarium.startContainer(projectId)
      else if (op === 'recreate') await window.vivarium.recreateContainer(projectId)
      else await window.vivarium.restartContainer(projectId)
    } catch (err) {
      // ipcRenderer.invoke wraps the real message in boilerplate — strip it.
      const msg = String(err instanceof Error ? err.message : err).replace(
        /^Error invoking remote method '[^']*': (Error: )?/,
        ''
      )
      // Until the next attempt: it says what to fix, and it used to be gone
      // before it could be read.
      set((s) => ({ containerErrors: { ...s.containerErrors, [projectId]: msg } }))
    } finally {
      set((s) => {
        const containerOps = { ...s.containerOps }
        delete containerOps[projectId]
        return { containerOps }
      })
      await get().refreshStates()
    }
  }
}))
