// Shared types used by both the main process and the renderer.

export type ImageVariant = 'slim' | 'full'

export type SessionType = 'agent' | 'chat' | 'container-shell' | 'host-shell'

/**
 * Where a project's sessions run. `container` is everything this app was built
 * around — a Docker container per project with selected folders mounted in.
 * `host` is a project with no container at all: its agents run the Windows
 * `claude.exe` straight in `basePath`, beside the PowerShell terminals every
 * project already has. Which session types each kind can hold is
 * `@shared/projects`' to say, not this file's.
 */
export type ProjectKind = 'container' | 'host'

/**
 * How hard the model is asked to think, Claude Code's own `--effort` /
 * `/effort` setting.
 *
 * These five and no more, although `/effort` also accepts `auto` and
 * `ultracode`: `supportedEffortLevels` in `list_models` reports exactly these
 * per model, and the picker only ever offers what that list holds. The two
 * extras are a *command* vocabulary, not a model capability — `--effort auto`
 * is rejected at spawn with a warning and silently runs at the default, which
 * is a level the header would then be naming wrongly for the rest of the
 * session (verified on 2.1.261).
 */
export type ChatEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface Session {
  id: string
  name: string
  type: SessionType
  /**
   * For `agent` and `chat` sessions: a stable UUID pinned as Claude Code's own
   * conversation id (`claude --session-id <uuid>` on first launch, `--resume <uuid>`
   * after), so a conversation survives the container being stopped/recreated and the
   * app restarting — the transcript persists on the claude-box-creds volume, and we
   * re-attach the *conversation* without any multiplexer. Undefined for shell
   * sessions, and for legacy agent sessions until backfilled on config load.
   *
   * NOT write-once for chat: `/clear` mints a new conversation and the outgoing id
   * moves to `previousClaudeSessionIds`.
   */
  claudeSessionId?: string
  /**
   * chat only. Ids retired by `/clear`. Kept so the delete cascade can take the
   * *whole chain* — deleting a chat takes everything it ever said, not only its
   * latest incarnation. `/clear` itself destroys nothing, so an accidental one
   * stays recoverable through Claude's own `--resume` picker.
   */
  previousClaudeSessionIds?: string[]
  /**
   * chat only. A deliberate exception to "runtime state is queried live, never
   * persisted": this is a per-session *user preference* about how the agent runs,
   * not state observed from Docker — which is exactly what config.json is for.
   * Applied as `--model` at spawn.
   *
   * (There was a `mode` beside it, plan or bypass. Plan mode is gone and every
   * chat runs in bypassPermissions; an old config.json may still carry the key,
   * which nothing reads.)
   */
  model?: string
  /**
   * chat only. How hard to think — another deliberate exception, and on the
   * same argument as `model` above with one thing more: the effort is not only
   * unqueryable from Docker, it is unqueryable from **Claude Code**. `init`
   * never reports it and there is no control request that asks, so what the
   * user picked is the only record there is that it was picked. Undefined means
   * "whatever the CLI defaults to", which is a different statement from any of
   * the five levels and is why this is optional rather than defaulted.
   *
   * Applied as `--effort` at spawn and as a `/effort <level>` turn on a chat
   * that is already live (see ChatService.setEffort).
   *
   * Undefined is not "the CLI's default": a session with nothing here is still
   * spawned with an explicit `--effort DEFAULT_EFFORT`, which is what lets the
   * header name a level at all (see DEFAULT_EFFORT). It stays optional only so
   * that chats written before this existed need no migration.
   */
  effort?: ChatEffort
  /**
   * chat only. This name was written by the app, not by you — so the app may
   * write it again.
   *
   * A deliberate exception to "runtime state is queried live": it is a
   * fact about *who last named this session*, and there is nowhere to query
   * that from. It exists because auto-titling has exactly one way to be
   * obnoxious — overwriting a name a human chose — and a flag is the only thing
   * that can tell the two apart once both are just a string in `name`.
   *
   * Set whenever a generated title lands, cleared for good by the sidebar's
   * rename (see the CH.renameSession handler). Absent on every session that
   * existed before the feature, which is why `isDefaultName` is consulted
   * *alongside* it: a chat still called `chat-3` was named by the counter, not
   * by a person, so it is fair game with no migration.
   */
  autoName?: true
  /**
   * chat only. Stretches of this conversation's transcript that a revert
   * abandoned, skipped by every later whole-file read.
   *
   * The same exception again, and on the strongest version of the argument: a
   * rewind you performed is a fact that *cannot* be queried. Claude Code does
   * not truncate the file when it winds a conversation back — it appends a
   * `last-prompt` branch pointer and leaves the abandoned lines in place — and
   * its own loader resolves the live branch through compaction boundaries and
   * preserved segments that this app cannot re-derive without guessing. So the
   * act is recorded rather than the content mirrored, exactly like
   * `previousClaudeSessionIds` below it.
   *
   * Cleared by `/clear`: a new conversation is a new file, and these offsets
   * would point into the retired one.
   */
  rewound?: ChatRewindRange[]
  /**
   * chat only. The MCP servers an agent attached to this chat with
   * `connect_mcp`, re-attached every time its process starts.
   *
   * Another deliberate exception to "queried live, never persisted", and an
   * unavoidable one: they are attached over the control channel
   * (`mcp_set_servers`), which lasts exactly as long as the process — so after
   * a restart nothing anywhere remembers them but this. The login is kept with
   * them because the CLI's own refresh token can run out, and re-attaching a
   * server that then sits at "needs login" would be a chat set up for testing
   * that silently is not. Plain text in config.json: these are dev logins, and
   * the user chose having the agent pass them.
   */
  mcpServers?: McpServerEntry[]
  /**
   * The folder of `Project.folders` this session sits in. Absent means loose in
   * the project — and so does an id no folder has any more (a hand-edited
   * config, a sibling instance deleting the folder), so a session can never
   * vanish from the sidebar by pointing at nothing.
   */
  folderId?: string
  /**
   * The chat whose agent created this session through `create_chat`. Drawn as
   * the spark on the row's glyph, and how "Go to creator" finds its way back.
   *
   * Another deliberate exception to "queried live, never persisted", on the
   * `autoName` argument: once a session exists, nothing can be asked who made
   * it. An id rather than a flag so the tooltip names the creator as it is
   * called *now*. Kept when that chat is deleted — this records where the
   * session came from, which a delete does not change.
   */
  createdBy?: string
}

/**
 * A group of sessions inside one project, one level deep.
 *
 * Membership is `Session.folderId`, not a list of sessions in here: every lookup
 * in both processes walks `project.sessions`, and keeping that the one flat list
 * is what lets folders touch only the sidebar and the handlers that place a
 * session. Order within a folder is the sessions' order in `project.sessions`.
 */
export interface SessionFolder {
  id: string
  name: string
  /** the chat whose agent created it with `create_folder` — see Session.createdBy */
  createdBy?: string
}

/** One server `connect_mcp` attached to a chat (see Session.mcpServers). */
export interface McpServerEntry {
  /** the CLI's name for it, the `<name>` in `mcp__<name>__<tool>` */
  name: string
  url: string
  username?: string
  password?: string
  /**
   * A fixed OAuth client to log in with — `oauth.clientId` in a `.mcp.json`
   * entry. Without it the CLI registers a client of its own on the fly, which an
   * identity provider is free to refuse (Keycloak's "Trusted Hosts" policy does).
   */
  clientId?: string
  /** the redirect port that client is registered with, when it is a fixed one */
  callbackPort?: number
  /** sent with every request, as `.mcp.json`'s `headers` (Merlin wants `ClientKey`) */
  headers?: Record<string, string>
  /** the CLI's per-server tool call timeout in milliseconds, as `.mcp.json`'s `timeout` */
  timeout?: number
}

/**
 * A stretch of transcript bytes a revert abandoned — half-open, `[from, to)`.
 *
 * Byte offsets, never string indices: a transcript is read as a Buffer and
 * every offset in this app is `Buffer.byteLength`, or one multibyte character
 * anywhere in the conversation slides the whole range.
 */
export interface ChatRewindRange {
  from: number
  to: number
}

/** See the `counts` field on a tool row. */
export interface ChatLineCounts {
  added: number
  removed: number
}

/** What `chat:task-output` answers: the end of a background command's output file. */
export interface ChatShellOutput {
  ok: boolean
  /** the last lines, joined — at most SHELL_OUTPUT_LINES of them */
  text: string
  /** there was more above what `text` holds */
  truncated: boolean
  /** why there is nothing to show, when `ok` is false */
  message?: string
}

/** What `chat:rewind` answers: what came off, and what to put in the composer. */
export interface ChatRewindResult {
  ok: boolean
  /** how many of your messages were dropped — 0 when nothing moved */
  removed: number
  /** the picked message's own text, handed back for editing */
  prefill: string | null
  /** why it refused, or why it stopped short of what was asked */
  message?: string
}

export interface Project {
  id: string
  name: string
  /**
   * Absolute on-disk path the project is rooted at. Host shells use it as their
   * cwd, and so do a host project's agents.
   */
  basePath: string
  /**
   * Absent means `container`, which is what makes every project written before
   * host projects existed a container project with no migration. Chosen once at
   * creation and never changed after: a conversation cannot follow a project
   * across the boundary (the transcripts live on different filesystems), so
   * converting one would strand every agent it holds.
   */
  kind?: ProjectKind
  /**
   * Absolute host paths of the subfolders mounted into the container. Always
   * empty on a host project, which has no container to mount into.
   */
  mounts: string[]
  /** Inert on a host project, which builds no image — written as `slim`. */
  image: ImageVariant
  /** Only meaningful for `full` projects; slim projects never publish a port. */
  publishedPort?: number
  sessions: Session[]
  /** In the order the sidebar draws them, above the loose sessions. */
  folders?: SessionFolder[]
  /**
   * Last known `/`-command names for this project's container, cached so a chat
   * opened cold has a menu before its first turn (nothing is emitted on the wire
   * until the first user message, so there is no `init` to read yet).
   *
   * Runtime-derived data in config, and admissible for a reason that does not
   * generalise: **the cache is a hint, never authority**. The composer forwards
   * every `/…` verbatim and the CLI always decides, so a stale entry can only
   * mis-suggest, never mis-execute. `Session.model` deliberately does *not* get
   * the same treatment — a chip reading "opus" while the process spawned on
   * something else is a reading that lies about a live fact.
   */
  slashCommands?: string[]
  /**
   * The ref this project's branch is diffed against. Absent means "the repo's
   * own default" (see `resolveDiffBase`), so a project nobody has touched
   * follows `origin/HEAD` and a repo on `main` is not diffed against a
   * `master` it does not have.
   */
  diffBase?: string
  /**
   * The refs the user added to this project's compare list, in the order they
   * were added. Only ever what they typed or picked: remote branches are
   * offered while typing and never listed by themselves, because every entry
   * here has to be removable and a list that refills from `git` is not.
   */
  diffBases?: string[]
}

export interface Config {
  version: 1
  projects: Project[]
  /** Named workflows. Creator relationships supply the rest of the membership. */
  workflows?: import('./workflows').Workflow[]
  /**
   * Absolute host path of the shared output folder, mounted read-write into
   * every container at /workspace/output. Where agents drop artifacts (HTML,
   * etc.) the user wants to read. Optional / may be unset.
   */
  sharedOutputFolder?: string
  /**
   * The one global base ref this app had before each project got its own
   * (`Project.diffBase`). Nothing writes it any more. An older config may still
   * hold it, and it is the fallback for a repo with no `origin/HEAD`, so what
   * someone typed there keeps working.
   */
  diffBase?: string
  /**
   * The chat window's zoom factor, shared by every chat session.
   *
   * Persisted, unlike `terminalFontSize`, and the difference is not principled —
   * it is what was asked for. The reason it *can* be persisted is that this is a
   * preference about the monitor you are sitting at, not runtime state observed
   * from Docker: nothing can query it, and a factor that resets to 1 every time
   * the app restarts is a setting the app keeps forgetting.
   *
   * Optional, and clamped by both ends (`zoomChat` in the store, the handler in
   * `ipc.ts`) — a hand-edited config.json must not be able to set 40×.
   */
  chatZoom?: number
  /**
   * What Enter and the send button do while a chat's turn is running, shared
   * by every chat. Ctrl+Enter does the other one. Absent means `queue`, which
   * is what the composer did before there was a choice.
   */
  chatBusySend?: ChatSendMode
  /**
   * The model a new chat starts on, in every project, as `--model` spells it.
   * Absent means `DEFAULT_CHAT_MODEL`. An agent's `create_chat` may name another.
   */
  defaultChatModel?: string
  /**
   * Conversations owed a delete: bare Claude conversation uuids, enqueued in the
   * *same* atomic mutate that removes the session or project that owned them.
   *
   * Not a never-persist exception. That invariant forbids persisting what can be
   * queried live; a deletion you owe is exactly a fact that cannot be, since
   * Docker being down is *why* you owe it. There is no success path and no
   * failure path here — the debt is recorded, then the debt is paid, and the fast
   * case is a drain that runs immediately and succeeds.
   */
  pendingTranscriptDeletes?: string[]
  /**
   * The same debt for **host** chats, whose transcripts are on this disk under
   * `~/.claude/projects` rather than on the claude-box-creds volume.
   *
   * A list of its own rather than a second meaning for the one above, because
   * the two are paid by different creditors on different days: the container
   * list is drained through docker and only clears on a docker success, so a
   * host uuid filed there would sit unpaid for as long as Docker is down or
   * absent — on a machine that only has host projects, forever. This one needs
   * nothing but the filesystem and is drained at launch and after every delete.
   */
  pendingHostTranscriptDeletes?: string[]
  /**
   * Where and how big the window was when it was last touched.
   *
   * The same argument `chatZoom` makes, one level out: it is a fact about the
   * monitor you are sitting at, nothing can query it once the window is gone,
   * and a window that opens 1200×800 every morning is a setting the app keeps
   * forgetting. Absent until the first resize, and absent from a config written
   * by an older build — which is why every field is optional and the restore
   * validates rather than trusts (see `restoreBounds` in main/index.ts).
   */
  window?: WindowBounds
  /**
   * The same for extra instances, by slot (see main/instance.ts); `window` stays
   * the first one's. Kept apart so that a test build opened beside the app does
   * not move the app, and ignored by a sibling's config watcher along with
   * `window` itself.
   */
  instanceWindows?: Record<string, WindowBounds>
}

/**
 * A remembered window rectangle. `width`/`height` are the *restored* size even
 * when the window is maximized — Electron's `getNormalBounds()` — because
 * un-maximizing has to land somewhere, and "the size it was before it was
 * maximized" is the only answer that is not a guess.
 */
export interface WindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
}

/** Result of the "Write branch diff" project action. */
export interface DiffResult {
  ok: boolean
  message: string
  /** the branch folder under the output folder that changes.txt went into */
  folder?: string
  /** how big the diff is, when git produced one */
  stats?: DiffStats
  /** files changed in the working tree, which a branch diff does not cover */
  uncommitted?: number
}

/** A diff's size: `git diff --numstat`, summed. */
export interface DiffStats {
  added: number
  removed: number
  files: number
}

/** What the compare popover needs from git, asked for when it opens. */
export interface DiffRefs {
  /** the base a project with nothing picked uses — never stored, never removable */
  fallback: string
  /** every remote branch, offered as an `Add <ref>` row while typing */
  remotes: string[]
}

/**
 * What `output:read-file` answers. `none` means the file is there but the panel
 * has no way to draw it (a zip, or anything with a NUL in its first bytes), and
 * `missing` covers a file removed since the tree was read.
 */
export type OutputFileRead =
  | { kind: 'text'; text: string; size: number; truncated: boolean; following: boolean; shownBytes: number }
  | { kind: 'image'; dataUrl: string; size: number }
  | { kind: 'none'; size: number }
  | { kind: 'missing' }

/** One node in the shared-output-folder file tree. */
export interface OutputNode {
  name: string
  /** absolute host path */
  path: string
  type: 'file' | 'dir'
  children?: OutputNode[]
}

/** Live container state (queried from docker, not persisted). */
export interface ContainerState {
  projectId: string
  running: boolean
  exists: boolean
}

/**
 * What an agent is doing right now. 'waiting' is still mid-turn — the agent has
 * blocked on the user (a question, or a plan waiting for approval) and is
 * burning no time at all, which is why it is a state of its own rather than a
 * flavor of 'working': the turn clock pauses for exactly as long as it lasts.
 */
export type AgentActivity = 'idle' | 'working' | 'waiting'

/**
 * What an agent session is doing, from either producer.
 *
 * There are two now, and they unify **at the event, not at the channel**:
 * `bridge.ts` maps Claude Code hooks for pty `agent` sessions, `chat.ts` derives
 * the same triple from the ordinary stream-json output for `chat` sessions. The
 * store cannot tell them apart, which is the point — an adapter emitting hook
 * *kinds* was the earlier design and it does not work in this direction: main
 * would have to emit 'ExitPlanMode' to mean "waiting", and a working-directory
 * permission prompt (which blocks a chat turn on a human just as much) has no
 * hook kind to lie with at all.
 */
export interface AgentActivityEvent {
  sessionId: string
  activity: AgentActivity
  /**
   * Epoch ms, stamped on the HOST as the producer read the event — never a
   * container-side timestamp: a WSL2 clock drifts from Windows across host sleep,
   * and these values are subtracted from `Date.now()` to show "working 4m", so a
   * skewed one would print a negative or absurd turn. The bridge's events.log
   * keeps its own timestamp for post-mortem reading only.
   */
  at: number
  /**
   * The one bit a *state* cannot carry: a queued prompt starts a new turn while
   * the state is already 'working', where setActivity deliberately no-ops. Set
   * whenever a user message really was submitted.
   */
  turnStart?: true
  /**
   * The second such bit: land the state change but raise no attention flag. Set
   * for the `idle` that follows an interrupt — you ended the turn, so being told
   * it finished is noise. (Esc normally requires the session focused and
   * selected, which notifyAgentAttention already declines, but there is a ~100 ms
   * window in which clicking away first would flag the turn you just killed.)
   */
  quiet?: true
  /**
   * The idle ends a turn in which the agent put a question to you with the
   * vivarium `ask_user` tool, so it flags "?" rather than "!" — and flags even
   * when it would otherwise be quiet because background work is still running
   * for it: a question beats waiting. Chat only; a pty agent never sets it.
   */
  asks?: true
}

/**
 * Claude Code hook events read out of the container bridge. `bridge.ts`'s own
 * internal vocabulary now — it maps these to an AgentActivityEvent before
 * anything crosses IPC, so the attention rules live in exactly one place instead
 * of once per producer. `AskUserQuestion`/`ExitPlanMode` are the two tools whose
 * "execution" is waiting for the user; `Resumed` is their PostToolUse, i.e. the
 * answer landed and the agent is running again.
 */
export type AgentHookKind =
  | 'UserPromptSubmit'
  | 'Stop'
  | 'AskUserQuestion'
  | 'ExitPlanMode'
  | 'Resumed'
  /**
   * A permission prompt is on screen. Host agents only: a container agent runs
   * with --dangerously-skip-permissions and is never asked, while a host agent
   * is plain `claude` and is asked constantly — which is a turn blocked on a
   * human exactly as much as a question is.
   */
  | 'Permission'

/**
 * One rate-limit window from the (undocumented) Claude OAuth usage endpoint —
 * `kind` is 'session' (5h) / 'weekly_all' / 'weekly_scoped' (per-model, see
 * modelName) today, but treated as an open string since the API is unstable.
 */
export interface UsageLimit {
  kind: string
  /** 0-100 (the endpoint may report fractions) */
  percent: number
  /** 'normal' until Anthropic escalates it — surfaced in the tooltip only */
  severity: string
  /** ISO timestamp, null if the endpoint omitted it */
  resetsAt: string | null
  /** display name for weekly_scoped limits (e.g. "Fable"), null otherwise */
  modelName: string | null
  isActive: boolean
}

/** Claude plan usage fetched by main (see main/usage.ts). */
export interface UsageSnapshot {
  ok: boolean
  /** when ok=false: 'no-credentials' | 'auth-expired' | 'network' | http status text */
  error?: string
  limits: UsageLimit[]
  fetchedAt: number
}

/**
 * Claude Code version state for one project's container. The CLI is installed
 * *inside* the container (image layer + whatever a manual update put in the
 * writable layer), so there is nothing to read while it isn't running.
 */
export interface ClaudeVersionInfo {
  projectId: string
  /** version read from the container, null when it couldn't be read */
  installed: string | null
  /** why `installed` is null: 'stopped' | 'no-container' | 'docker-missing' | 'error' */
  reason?: 'stopped' | 'no-container' | 'docker-missing' | 'error'
}

/** Snapshot behind the title-bar version chip and the Claude Code dialog. */
export interface ClaudeStatus {
  /** newest version published on npm, null when the check failed */
  latest: string | null
  /** why `latest` is null: 'network' | 'offline' | `http-<status>` */
  latestError?: string
  /** epoch ms of the last successful npm check; 0 = never succeeded */
  checkedAt: number
  containers: ClaudeVersionInfo[]
}

/** Result of one manual "update Claude Code in this container" run. */
export interface ClaudeUpdateResult {
  ok: boolean
  /** version read back after the install, null when unreadable */
  version: string | null
  /** short error tail when ok=false */
  message?: string
}

/**
 * One docker volume, as shown in the Volumes dialog.
 *
 * Three kinds exist:
 *  - `shared`   the claude-box-creds / claude-box-home pair. Auth, settings and
 *               agent memory live here and they are deliberately shared with the
 *               user's older claude-box setup — never removable from the UI.
 *  - `shadow`   `vivarium-<hash>-<suffix>`: a container-local overlay on one
 *               mounted folder's build output (node_modules, Maven target …).
 *               `hash` identifies the host path, so a volume whose hash matches
 *               no current mount is orphaned — its folder was unmounted or its
 *               project deleted, and nothing else will ever clean it up.
 *  - `other`    any remaining `vivarium-*` volume (dev leftovers, older naming).
 */
export interface VolumeInfo {
  name: string
  kind: 'shared' | 'shadow' | 'other'
  /** docker's own human-readable size, e.g. "1.21GB"; null when unreported */
  size: string | null
  /** same size in bytes, for totals and sorting; null when unparseable */
  bytes: number | null
  /** containers currently using it — docker refuses to remove a volume in use */
  links: number
  /** what a shadow volume overlays ("node_modules"), null for the other kinds */
  contents: string | null
  /** projects whose mounts produced this volume; empty means orphaned */
  projects: string[]
  /** never offer removal (the shared pair) */
  locked: boolean
}

/** Volumes plus whether the size sweep actually reported anything. */
export interface VolumeReport {
  volumes: VolumeInfo[]
  /** false when `docker system df` failed — names are listed, sizes are null */
  sized: boolean
  error?: string
}

/** Result of removing one volume. */
export interface VolumeRemoveResult {
  ok: boolean
  /** docker's message when ok=false (e.g. "volume is in use") */
  message?: string
}

/**
 * One conversation that contains the search term.
 *
 * Keyed by the Claude conversation uuid rather than by session, because the two
 * are not one-to-one: `/clear` retires an id onto `previousClaudeSessionIds` and
 * mints a new one, so a single sidebar row can own several transcripts. Each is
 * reported separately — an archived one is a real place the answer might be, and
 * folding it into its session's current conversation would claim the hit is
 * somewhere it is not.
 */
export interface TranscriptHit {
  /** the Claude conversation uuid */
  uuid: string
  /** how many transcript lines matched (lines, not occurrences — grep counts lines) */
  matches: number
  /** null when no session in config owns this uuid — see `foreign` */
  projectId: string | null
  projectName: string | null
  sessionId: string | null
  sessionName: string | null
  /** this uuid was retired by a `/clear`; its session has moved on */
  archived: boolean
  /**
   * One line of context around the first match, or absent when the second grep
   * found nothing to show (see DockerService.transcriptSnippets). It is a slice
   * of a JSON line rather than a rendered message, so it is a *preview* — enough
   * to tell two plausible conversations apart, which is the question the count
   * on its own could not answer.
   */
  snippet?: string
  /**
   * Nothing in config.json owns this conversation. The shared creds volume holds
   * the user's claude-box transcripts as well as Vivarium's, and a deleted
   * session's conversation may still be sitting there awaiting a drain — so these
   * are real hits that simply have nowhere to navigate to, and they are reported
   * rather than hidden.
   */
  foreign: boolean
}

export interface TranscriptSearchResult {
  ok: boolean
  /** Local results only, although both sources were requested. */
  dockerUnavailable?: boolean
  /** newest-looking first is meaningless here, so: most matches first */
  hits: TranscriptHit[]
  /** why ok=false: 'docker-missing' | 'no-volume' | 'timed-out' | a docker message */
  error?: string
}

/** Versions shown on the title-bar chip — enough to paste into a bug report. */
export interface AppInfo {
  version: string
  /** Which running instance this is, 0 for the first (see main/instance.ts). */
  instance: number
  electron: string
  chrome: string
  node: string
}

/** Taskbar overlay badge pushed by the renderer (drawn there — main has no canvas). */
export interface BadgePayload {
  /** outstanding attention count (finished + asking agents); 0 clears the overlay */
  count: number
  /** 32×32 PNG data URL of the count disc, null when count is 0 */
  dataUrl: string | null
  /** flash the taskbar button — set for events arriving while unfocused */
  flash: boolean
}

/** Result of trying to open a session's pty. */
export interface SpawnResult {
  ok: boolean
  /** Present when ok === false, e.g. 'container-stopped' | 'docker-missing'. */
  reason?: string
  message?: string
}

/** Whether another running instance holds a session's conversation. */
export interface SessionHeldEvent {
  sessionId: string
  held: boolean
}

/** Payload streamed from a pty to the renderer. */
export interface PtyDataEvent {
  sessionId: string
  data: string
}

export interface PtyExitEvent {
  sessionId: string
  exitCode: number
}

/** Docker availability + build progress signalling. */
export interface DockerStatus {
  available: boolean
  binary: string | null
  message?: string
}

// ---------------------------------------------------------------------------
// chat sessions
//
// A `chat` session drives Claude Code over `claude -p --input-format stream-json
// --output-format stream-json` (one live CLI process per session, `docker exec -i`,
// never `-it`). Hooks, skills, CLAUDE.md, --resume and the whole harness stay
// intact — this is not a bespoke agent loop against the Anthropic API.
//
// The *model* of a conversation is the container-side transcript, not anything
// this app keeps: while a turn runs the log paints from the stream, and at the
// turn's `result` main re-reads the bytes appended to the .jsonl and replaces
// that turn's entries with transcript-derived ones. So anything more than a few
// seconds old is always the same bytes a restart would render, and a mapper
// disagreement shows up as a visible twitch at turn end during development
// rather than as a bug report after a restart weeks later.
// ---------------------------------------------------------------------------

/**
 * The gutter role of one log row — the fixed left column that makes a long turn
 * scannable. Every row shares a left edge; this word is what it says.
 */
export type ChatRole =
  | 'you'
  | 'claude'
  | 'think'
  | 'read'
  | 'edit'
  | 'bash'
  | 'run'
  | 'ask'
  | 'plan'
  | 'cmd'
  | 'task'
  | 'todo'
  | 'stop'

export type ChatToolStatus = 'running' | 'ok' | 'error' | 'cancelled'

/**
 * A tool card's body. Main keeps the full text and hands the renderer a clipped
 * copy (a read's body dropped entirely, a bash tail, a diff capped) — across a
 * 20-transcript sample, 728 assistant text blocks weighed 1.2 MB while 2 074
 * tool_result blocks weighed 14.6 MB, so prose is a rounding error and tool
 * output is the entire weight. Expanding a clipped card fetches the rest over
 * `chat:body`.
 */
export interface ChatToolBody {
  kind: 'none' | 'text' | 'diff'
  text: string
  truncated: boolean
}

/** One attachment chip, in a `you` row or pending on the composer. */
export interface ChatChip {
  kind: 'path' | 'image' | 'document' | 'text' | 'error'
  name: string
  /** container path for `path`, dimensions for images, the reason for `error` */
  detail?: string
  /**
   * A handle for the picture itself, fetched over `chat:image` when the row is
   * on screen — **never the bytes**.
   *
   * A screenshot is a megabyte or two of base64, and a chip rides on an ordinary
   * `you` row: inlining it would put that megabyte in every `entries-appended`
   * payload the turn emits, in the renderer's store for the life of the session,
   * and in the clone the store makes on each update. Tool bodies are clipped on
   * the way out for exactly this reason (`wireEntries`), and this is the same
   * rule for the same size of thing — main keeps the picture, the renderer asks
   * for the one it is about to draw.
   *
   * Absent when main no longer holds it (see the image budget in chat.ts), and
   * the row falls back to naming the attachment rather than showing it.
   */
  imageId?: string
}

export interface ChatQuestionOption {
  label: string
  description?: string
  /**
   * Optional block of content shown while the option is focused — a mockup, a
   * snippet, a config sample. Markdown in a monospace box, which is what the
   * CLI's own dialog renders and what the tool's schema tells the model to
   * write. Previews are single-select only (the tool description says so), and
   * the chosen one travels back in `annotations[question].preview`.
   */
  preview?: string
}

export interface ChatQuestion {
  question: string
  header?: string
  multiSelect: boolean
  options: ChatQuestionOption[]
}

/**
 * What the user chose for one question, recovered on reopen.
 *
 * Kept per question rather than as one flat list of labels because a
 * multi-select answer is written into the transcript as a *joined string*
 * (`"q"="A, B"`), and a free-text "Other" answer is a label that matches no
 * option at all — both of which a flat `string[]` silently mis-renders: the
 * first ticks nothing, the second disappears.
 */
export interface ChatQuestionAnswer {
  /** the question text, which is the key the CLI files the answer under */
  question: string
  /** the ticked labels, plus at most one free-text answer that matches none */
  values: string[]
  /** free-text notes the user attached to the question */
  notes?: string
}

/**
 * Who wrote a relayed message: another chat, by id. `name` is that chat's name
 * as the wrapper spelled it, which the renderer only falls back on when config
 * no longer has the chat.
 */
export interface ChatRelay {
  chat: string
  name: string
}

interface ChatEntryBase {
  /** stable across the stream→transcript settle, so the renderer upserts by id */
  id: string
  role: ChatRole
  at: number
  /** the turn this row belongs to; turn-end replacement swaps a whole turn */
  turn: number
}

export type ChatEntry =
  /**
   * `queued` is only ever set on a `you` row main painted optimistically, and
   * says the message has **not been written into the CLI yet**: `waiting` for
   * one held behind a running turn, `unsent` for one the process died or the
   * conversation was cleared underneath. It is absent the moment the message
   * goes into the pipe, and no transcript-derived row ever carries it — a row
   * in the file is by definition one that was sent.
   */
  | (ChatEntryBase & {
      kind: 'text'
      md: string
      chips?: ChatChip[]
      queued?: 'waiting' | 'unsent'
      /**
       * A message written into a turn that was **already running** rather than
       * opening one of its own (ChatService.interject). `sent` is main's
       * optimistic row: in the pipe, and the CLI takes it in at the agent's next
       * step, which nothing on the stream reports. `read` is the transcript's
       * `queued_command` attachment, which is the proof the turn took it.
       * Neither is a revert target: the CLI rewinds to messages that open a
       * turn, and this one never did.
       */
      interjected?: 'sent' | 'read'
      /**
       * Set on a `you`-role row that another chat wrote, not you: a message it
       * sent this one. Such a row keeps the
       * `you` role because it opens a turn exactly as a typed message does, and
       * every piece of turn bookkeeping keys on that; this field is what stops
       * it being *drawn* as yours (a card from that chat, never the wash).
       * Main derives it from the wrapper in the line itself (main/relay.ts), so
       * it survives a reopen with nothing persisted beside the transcript.
       */
      relay?: ChatRelay
      /**
       * The transcript uuid of a `you` row that is never settled and so keeps
       * its optimistic `you:<turn>` id: an interrupted turn. Without it that
       * message cannot be offered as a revert target until a reopen re-reads
       * it, which is the one revert you reach for right after an Esc. Settled
       * rows never carry it; their uuid is the first segment of the id.
       */
      transcriptUuid?: string
    })
  /** collapsed to its first line with a `▸ show` */
  | (ChatEntryBase & { kind: 'thinking'; md: string })
  | (ChatEntryBase & {
      kind: 'tool'
      toolUseId: string
      title: string
      /** the one-line outcome shown beside the title ("exit 1", "12 lines") */
      result: string
      /**
       * Lines added and removed, apart from `result` because they are two
       * colours: green `+`, red `−`. An edit's patch, or `write_branch_diff`'s
       * whole diff.
       */
      counts?: ChatLineCounts
      /**
       * The file this call produced, spelled as the agent saw it
       * (`/workspace/output/…`, or a Windows path in a host chat). The renderer
       * decides whether that is inside the output folder, because this mapper
       * never learns where the folder is.
       */
      file?: string
      status: ChatToolStatus
      body: ChatToolBody
    })
  /**
   * A question the agent put to you with the vivarium `ask_user` tool: prose,
   * not a form. The tool does not block — the agent ends its turn and you
   * answer by typing — so the row is open until a message you typed follows it
   * (see the store's `openQuestions`), which is a fact the transcript holds and
   * nothing has to persist.
   */
  | (ChatEntryBase & { kind: 'question'; md: string })
  /**
   * A message this chat sent another one: `send_to_chat`, or the first message
   * `create_chat` hands the chat it makes. Drawn as a row of a `→ chats`
   * ledger, never in the wash a message you typed wears.
   */
  | (ChatEntryBase & {
      kind: 'sent'
      toolUseId: string
      /** the target chat's id; null for a create_chat until its result names it */
      chat: string | null
      /**
       * The name create_chat gave the chat. Empty for send_to_chat, which names
       * none: the renderer looks the id up in config, so a renamed chat reads as
       * what it is called now.
       */
      name: string
      md: string
      /** whether the call is the one that created the chat */
      created: boolean
      status: ChatToolStatus
      /** the refusal, when status is 'error' (a stopped container, a missing chat) */
      error?: string
    })
  | (ChatEntryBase & {
      kind: 'ask'
      questions: ChatQuestion[]
      /** what was chosen, recovered from the tool_result on reopen (may be empty) */
      answers: ChatQuestionAnswer[]
      pending?: boolean
    })
  | (ChatEntryBase & {
      kind: 'plan'
      md: string
      state: 'pending' | 'approved' | 'denied' | 'cancelled'
    })
  /** a local slash command's output, a Skill call, or `Unknown command: /x` */
  | (ChatEntryBase & { kind: 'cmd'; title: string; md: string; truncated: boolean })
  | (ChatEntryBase & {
      kind: 'task'
      toolUseId: string
      /** keys the sibling sub-log; null until the subagent reports one */
      agentId: string | null
      agentType: string
      description: string
      /**
       * What the agent was asked — the tool_use's `prompt`, whole.
       *
       * Carried in full rather than clipped behind `chat:body`: it is prose Claude
       * wrote, and prose is the rounding error in a transcript's weight (see
       * ChatToolBody). It was thrown away at map time until the agent panel, which
       * left a task row able to say *that* an agent ran and not what it was for.
       */
      prompt: string
      /**
       * What the agent answered — its final message, the thing the parent turn
       * was handed. Empty while it runs and when it ended without one.
       *
       * A sync `Task` has it in its tool_result; a background `Agent` in the
       * notification's `<result>`. Clipped on the wire like a compaction summary
       * (`reportTruncated`), with the rest behind `chat:body` under this row's id.
       * It is **not a row** in the main log, on purpose — see taskNotification.
       */
      report: string
      reportTruncated?: boolean
      /**
       * The model the agent runs on. The call's own `model` alias at launch,
       * then the resolved id: off the first frame the agent streams, and off
       * the result's `resolvedModel` (the launch answer of a background agent,
       * the completion of a synchronous one), which is also what a reopen
       * reads. Null when nothing has said yet, and on old transcripts written
       * before the CLI recorded it, for a call that named none.
       */
      model: string | null
      /** the call named a model, rather than the agent inheriting or defaulting one */
      modelNamed: boolean
      status: string
      durationMs: number | null
      tools: number | null
      tokens: number | null
      running?: boolean
    })
  | (ChatEntryBase & { kind: 'todo'; text: string })
  /**
   * A command running in the background: a `Bash` (or a host chat's
   * `PowerShell`) with `run_in_background`, one the CLI moved to the background
   * itself after a timeout, or a `Monitor`.
   *
   * **A sibling of `task`, not a variant of it**, because the two are drawn in
   * separate sections of the band and their panels share nothing but the slot:
   * a shell has a command and an output file where an agent has a prompt, a
   * report and a sub-log. It lives the same way an agent does, though — opened
   * by its launch, completed by a `<task-notification>` (or the CLI's live task
   * frames first), and adopted by reference across turns, because it routinely
   * outlives the turn that started it.
   */
  | (ChatEntryBase & {
      kind: 'shell'
      toolUseId: string
      /** the CLI's id for it — what `stop_task` takes; null until the launch result names it */
      taskId: string | null
      tool: 'bash' | 'monitor'
      command: string
      description: string
      /** where the CLI writes its output, on the chat's own machine; null until known */
      outputFile: string | null
      /** `running`, then `completed` / `failed` / `stopped` / `killed`, or `unknown` */
      status: string
      exitCode: number | null
      /** when it ended, for its duration; null while running and when never reported */
      endedAt: number | null
      /** the CLI's one-line account of how it ended */
      summary: string
      running: boolean
    })
  /**
   * An interrupt, a crash, a timeout or a desync. `alert` is the one place
   * colour appears in the log body — an interrupt is something the user just
   * did, so it stays muted; a crash is not.
   */
  | (ChatEntryBase & { kind: 'stop'; text: string; tone: 'muted' | 'alert'; retry?: boolean })
  /** full-width `model · sonnet → opus` */
  | (ChatEntryBase & { kind: 'divider'; text: string })
  /**
   * A compaction: the conversation above this row is a summary now.
   *
   * **Its own kind rather than a `divider`, because it is not a label — it is
   * the one row that owns a body.** Claude Code writes a compaction as *two*
   * transcript lines: a `system`/`compact_boundary` carrying `compactMetadata`,
   * and then an ordinary **`user` line with `isCompactSummary: true`** holding
   * the summary the next turn is actually fed. That second line is the reason
   * this kind exists: mapped as the user line it looks like, it renders in the
   * tinted `you` bubble as though the user had typed "This session is being
   * continued from a previous conversation…" — the same lie the interrupt
   * marker, a slash command's stdout and a task notification each get caught
   * for, and this is the fourth. The two lines are folded into this one row.
   *
   * `summary` is **collapsed by default**: it is written for the model, it runs
   * to hundreds of lines, and it is the least interesting thing at the point in
   * the log where it appears — but it is what the agent now believes about
   * everything above, so it has to be reachable. `truncated` says main clipped
   * it on the way out and `chat:body` serves the rest, exactly as a tool body.
   *
   * Every metadata field is nullable because only `preTokens`/`postTokens` have
   * been seen on every CLI version, and a summary line can arrive with no
   * boundary before it at all — the log's window starts where it starts.
   */
  | (ChatEntryBase & {
      kind: 'compact'
      /** `manual` for `/compact`, `auto` when the window filled on its own */
      trigger: 'manual' | 'auto' | null
      preTokens: number | null
      postTokens: number | null
      /** what the compaction itself cost, from `compactMetadata.durationMs` */
      durationMs: number | null
      summary: string
      truncated: boolean
    })
  /**
   * The turn clock, in the log rather than the header (#5 enumerated the
   * header's three items without it). Live while the turn runs, frozen at
   * `result` into Claude Code's own `turn_duration` — so a turn reads identically
   * whether you watched it or reopened the session a week later. An interrupted
   * or crashed turn has nothing to freeze to and gets no number at all: the
   * `stop` row replaces this one.
   */
  | (ChatEntryBase & {
      kind: 'turn'
      startedAt: number
      durationMs?: number
      /** what the turn has spent so far, or its total once frozen */
      tokens?: ChatTurnTokens
      /**
       * What the turn is doing, when that is something other than answering.
       *
       * Only `compacting` today, and only for a **manual** `/compact`: that is
       * the one turn whose silence is known in advance rather than guessed at,
       * because the message itself says so (`SLOW_COMMANDS` in `chat.ts` starts
       * it on the wide silence budget for exactly the same reason, off exactly
       * the same test). An *auto*-compaction strikes mid-turn with no warning
       * and is indistinguishable from thinking until its boundary lands, so it
       * is deliberately not guessed at here — the row it produces is the report.
       *
       * Cleared when the boundary arrives, so the tail of the turn reads as the
       * ordinary work it is.
       */
      phase?: 'compacting'
    })

/**
 * What one turn spent, exactly as Claude Code's protocol reports it.
 *
 * Every field is a **turn** total. The CLI reports usage per API message — once
 * provisionally at `stream_event/message_start`, once finally at
 * `message_delta` — and again for the whole turn at `result`, and the two
 * agree: a three-message turn's `result.usage.output_tokens` was exactly the sum
 * of its three `message_delta`s (155 = 75+75+5, verified against 2.1.220). So
 * the live reading is that running sum and the frozen one is `result.usage`,
 * and the freeze is not a correction the user can see.
 *
 * **Subagent work is deliberately absent, because it is absent from
 * `result.usage` too** (verified: a turn whose Task subagent spent 6 output
 * tokens reported 213, the two main-thread messages' 198+15; the subagent's
 * tokens appear only in `result.modelUsage`, which is per model and also counts
 * the account's title-generation Haiku calls). Counting the frames
 * `--forward-subagent-text` forwards would make the live number climb past the
 * number the CLI settles on, and the freeze would then visibly walk it back.
 *
 * `output` is the field on screen; the other three are the tooltip, and they are
 * *why* the visible one is output-only: the whole context is re-sent with every
 * message, so a summed input across a ten-message turn reads as ten times the
 * context — a cost the turn did not incur. The context meter already answers
 * "how full is the window".
 */
export interface ChatTurnTokens {
  output: number
  input: number
  cacheRead: number
  cacheCreation: number
}

export interface ChatTodo {
  id: string
  subject: string
  activeForm?: string
  status: 'pending' | 'in_progress' | 'completed'
}

/**
 * A tool call blocked on the user. A question and an ordinary permission prompt
 * both arrive as the *same* `can_use_tool` control request and are answered with
 * the same result — one handler, not two.
 */
export interface ChatBlockingCard {
  requestId: string
  kind: 'question' | 'tool'
  toolName: string
  toolUseId?: string
  /** a one-line description of what is being asked */
  title: string
  questions?: ChatQuestion[]
  at: number
}

/** What the user did with a blocking card. */
export type ChatAnswer =
  /**
   * Everything the question card can produce, in one variant.
   *
   * `answers` is keyed by question *text* — an `allow` with no answers map
   * yields "The user did not answer the questions." Values are **strings**, not
   * arrays, including for multi-select: the CLI's own dialog joins with `", "`
   * before submitting, and its result builder splits on exactly that to decide
   * whether every pick was a real option. `notes` is keyed the same way and
   * becomes `annotations[q].notes`. `clarify` is "Chat about this" — a *deny*
   * carrying the questions back as prose, not an answer at all.
   */
  | {
      behavior: 'question'
      answers: Record<string, string>
      notes?: Record<string, string>
      clarify?: boolean
    }
  | { behavior: 'allow' }
  | { behavior: 'deny'; message?: string }
  | { behavior: 'cancelled' }

/**
 * The context meter's reading. From the control protocol's `get_context_usage`
 * (documented, and live from spawn — it answers with no user message ever
 * written, which is what makes the open-time reading possible). `maxTokens` came
 * back as 1 000 000 on one model, so thresholds are percentages, never counts.
 */
export interface ChatContextUsage {
  percentage: number
  totalTokens: number
  maxTokens: number
  /** derived from `result.usage` because get_context_usage failed — approximate, not absent */
  approximate?: boolean
}

export interface ChatErrorInfo {
  kind: 'crashed' | 'timeout' | 'transcript-read'
  message: string
}

/**
 * One row of the model picker.
 *
 * Three fields rather than one string, because `list_models` reports three
 * different things and the picker used to show the wrong one: `value` is the
 * alias the CLI accepts back (`opus`, `default`, or a pinned id) and is the only
 * thing that may be sent, while `displayName` is the only field that says
 * *which* model it is — a menu of bare aliases cannot tell you whether `opus`
 * means Opus 4.1 or Opus 5, which is precisely the reading the chip exists for.
 * `detail` carries the resolved id when it adds something the label doesn't.
 */
export interface ChatModelOption {
  value: string
  label: string
  detail?: string
  /**
   * The effort levels this model takes, straight from the CLI's own
   * `supportedEffortLevels`. Absent when the model reports no effort support at
   * all — the picker then offers nothing rather than guessing, on the same
   * terms as every other reading in this app.
   */
  effortLevels?: ChatEffort[]
  /**
   * Why this model cannot be picked, when the CLI lists it but marks it
   * `disabled` — in practice a newer model the container's Claude Code is too
   * old to run, whose `value` is a placeholder (`cc-update-required-1`) rather
   * than anything `set_model` could use. The CLI's own description, which says
   * what to do about it ("Update to 2.1.280+ to use Opus 5.5").
   */
  disabled?: string
}

/** Everything a freshly-opened chat needs to paint itself. */
export interface ChatState {
  /** the tail the renderer mounts; earlier entries come from `chat:earlier` */
  entries: ChatEntry[]
  /** how many entries main holds, so the renderer knows there *is* an earlier */
  total: number
  todos: ChatTodo[]
  model: string | null
  /** always a level — an unset session is launched at `DEFAULT_EFFORT` */
  effort: ChatEffort
  commands: string[]
  context: ChatContextUsage | null
  blocking: ChatBlockingCard | null
  /** §12.3: the history read failed. The chat still works — this is a banner, not a takeover. */
  historyError?: string
  /** Running in another instance: this is its transcript, with no process here. */
  elsewhere?: boolean
}

export interface ChatOpenResult {
  ok: boolean
  /**
   * 'container-stopped' | 'docker-missing' | 'not-found' | 'spawn-failed', and
   * for a host chat 'claude-missing' or 'folder-missing' — which, unlike the
   * first and the last, the renderer does not retry: waiting fixes neither.
   */
  reason?: string
  message?: string
  state?: ChatState
}

/**
 * Inbound chat traffic — ONE channel carrying a discriminated union, which is
 * the single deliberate departure from this app's one-channel-per-payload style.
 *
 * ptyData/ptyExit can be separate channels safely because exit is terminal and
 * data is opaque bytes. Chat's inbound is neither: a turn emits appended entries,
 * then the turn-end *replacement* of those same entries, plus blocking cards,
 * task/todo, reset and exit — and these are strictly ordered. Electron guarantees
 * ordering *within* a channel, not across channels, so split them and a blocking
 * card can overtake the text it refers to, rendering a question above the
 * sentence asking it. The alternative is a sequence number and a reorder buffer
 * in the renderer: the same guarantee bought back at a higher price.
 *
 * Activity is the one thing that does *not* ride here — it goes out as an
 * AgentActivityEvent on `agent:activity`, the channel it shares with the hook
 * bridge, precisely so the store cannot tell the two producers apart.
 */
export type ChatEvent =
  | { kind: 'entries-appended'; sessionId: string; entries: ChatEntry[] }
  /** the transcript-derived replacement for one whole turn */
  | { kind: 'turn-settled'; sessionId: string; turn: number; entries: ChatEntry[] }
  | { kind: 'blocking'; sessionId: string; card: ChatBlockingCard }
  | { kind: 'blocking-cleared'; sessionId: string; requestId: string }
  /** live sub-log frames for one subagent, buffered by its spawning tool_use id */
  | { kind: 'task'; sessionId: string; toolUseId: string; entries: ChatEntry[] }
  | { kind: 'todo'; sessionId: string; todos: ChatTodo[] }
  | { kind: 'context'; sessionId: string; context: ChatContextUsage | null }
  /** `/clear` landed: a new conversation id, and the log is dropped */
  | { kind: 'reset'; sessionId: string; claudeSessionId: string }
  /**
   * A revert landed: the log is **replaced** by this window rather than merged
   * into, the one event on this channel that is not an upsert.
   *
   * It carries a whole window rather than a truncate-at-this-id instruction
   * because the renderer holds only a clipped tail (MOUNT_WINDOW): an id-based
   * truncation has a case where the id is not in the window at all, and
   * replacement has none. It costs what an open already costs.
   */
  | { kind: 'rewound'; sessionId: string; entries: ChatEntry[]; total: number }
  | { kind: 'error'; sessionId: string; error: ChatErrorInfo }
  | { kind: 'exit'; sessionId: string; exitCode: number }
  /** model / mode / command list, from each turn's re-emitted `init` */
  | { kind: 'meta'; sessionId: string; model?: string; commands?: string[] }

/**
 * What the renderer hands `chat:send` alongside the prose. Routed by
 * reachability, decided in the renderer against the mount tree: a file under one
 * of the project's mounts becomes a **container path**, anything else becomes
 * **inline content**. Nothing is copied, /clip is never written to, and no mount
 * is ever changed.
 *
 * In a host chat every file on the disk is reachable, so anything with a path
 * is a path chip and `containerPath` holds the **Windows path** — the name is
 * "the path the CLI reads it at", which on the host is the path it has.
 */
/**
 * What a message typed while a turn is running does: `queue` holds it for a
 * turn of its own once this one ends, `interject` writes it into the running
 * turn, where the agent reads it at its next step. With nothing running both
 * are a plain send.
 */
export type ChatSendMode = 'queue' | 'interject'

export type ChatAttachment =
  | { kind: 'path'; name: string; containerPath: string }
  | { kind: 'image'; name: string; mediaType: string; data: string }
  | { kind: 'document'; name: string; mediaType: string; data: string }
  | { kind: 'text'; name: string; text: string }

/**
 * One node of a project's mounted tree, for the composer's `@` typeahead. For a
 * host project the tree is its base folder (and the shared output folder), and
 * `containerPath` is the Windows path, for the reason `ChatAttachment` gives.
 */
export interface MountNode {
  name: string
  hostPath: string
  containerPath: string
  type: 'file' | 'dir'
  children?: MountNode[]
}

/** Draft used by the Add-Project dialog. */
export interface NewProjectInput {
  name: string
  kind: ProjectKind
  basePath: string
  mounts: string[]
  image: ImageVariant
  publishedPort?: number
}

/** Patch used by the Project-Settings dialog. */
export interface UpdateProjectInput {
  id: string
  name: string
  basePath: string
  mounts: string[]
  image: ImageVariant
  publishedPort?: number
}
