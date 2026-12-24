import { app, ipcMain, dialog, BrowserWindow, clipboard, shell, nativeImage } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { open, readdir, readFile, mkdir, stat } from 'node:fs/promises'
import { basename, join, resolve, sep, extname, isAbsolute, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CH } from '@shared/ipc'
import type {
  AppInfo,
  BadgePayload,
  ChatAnswer,
  ChatAttachment,
  ChatSendMode,
  ChatEntry,
  ChatEvent,
  ChatEffort,
  ChatModelOption,
  ChatOpenResult,
  ChatRewindResult,
  ChatShellOutput,
  ClaudeStatus,
  ClaudeUpdateResult,
  Config,
  ContainerState,
  DiffRefs,
  DiffResult,
  DockerStatus,
  MountNode,
  NewProjectInput,
  OutputFileRead,
  OutputNode,
  Project,
  Session,
  SessionFolder,
  SessionType,
  SpawnResult,
  TranscriptHit,
  TranscriptSearchResult,
  UpdateProjectInput,
  VolumeRemoveResult,
  VolumeReport
} from '@shared/types'
import { DEFAULT_CHAT_MODEL, DEFAULT_EFFORT } from '@shared/models'
import { pruneWorkflows, readWorkflows, type WorkflowChange } from '@shared/workflows'
import { canMoveSession, isDiffBase, isHostProject, projectHolds } from '@shared/projects'
import { ConfigStore } from './config'
import {
  DockerService,
  SNIPPET_AFTER,
  SNIPPET_BEFORE,
  dockerFailure,
  snippetOf,
  type LineSink
} from './docker'
import { BridgeWatcher, bridgeDir, ensureHostBridgeFiles, removeBridge } from './bridge'
import { ChatService } from './chat'
import { McpAttachments } from './mcpServers'
import { OrchestrationServer, type NewChatOptions } from './orchestration'
import { diffRefs, gitBranch, resolveDiffBase, writeBranchDiff } from './git'
import { PtyManager } from './pty'
import { pasteImage, pruneClips, removeClips } from './clipboard'
import { deleteHostTranscripts, folderMissing, resolveClaude, searchHostTranscripts } from './host'
import { SessionLeases, instanceSlot, otherInstancesRunning } from './instance'
import { UsageService } from './usage'
import { ClaudeService } from './claude'

/**
 * How long a handover gives the old holder before this side reads the transcript
 * and spawns: its watcher has to fire (60 ms coalesced) and its CLI has to die, so
 * that the new `--resume` starts from a file nothing is still appending to.
 */
const HANDOVER_MS = 300

/**
 * `store` is passed in rather than made here: main/index.ts reads the saved
 * window size out of it before `new BrowserWindow`, so by the time this runs the
 * one store already exists and is loaded.
 */
export function registerIpc(win: BrowserWindow, store: ConfigStore): void {
  const docker = new DockerService()
  const emit = (channel: string, payload: unknown): void => {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
  // Which instance runs which conversation (main/instance.ts). The two callbacks
  // reach `chat` and `pty` only once a sibling has changed something, which is
  // after both exist.
  const leases = new SessionLeases(
    (sessionId) => {
      chat.close(sessionId)
      pty.kill(sessionId)
    },
    (sessionId, held) => emit(CH.sessionHeld, { sessionId, held })
  )
  // An agent's conversation is free again the moment its terminal ends, however
  // it ended. A shell never held one, and for it this does nothing.
  const pty = new PtyManager(docker, (channel, payload) => {
    if (channel === CH.ptyExit) leases.release((payload as { sessionId: string }).sessionId)
    emit(channel, payload)
  })
  const usage = new UsageService(docker)
  const claude = new ClaudeService(docker)
  // A freshly created container is born with whatever Claude Code the cached
  // image was built around, which is as old as the image. This is the one thing
  // docker needs from the registry to fix that, handed down rather than
  // imported so the dependency between the two services keeps pointing one way
  // (see DockerService.freshenClaude).
  docker.setClaudeLatest(() => claude.latestVersion())

  // ---- chat sessions ------------------------------------------------------
  // One CLI process per chat session (see main/chat.ts). Its four callbacks are
  // the things only this module can do: persist, and reach the title bar.
  const chat = new ChatService(
    docker,
    (e: ChatEvent) => emit(CH.chatEvent, e),
    (e) => emit(CH.agentActivity, e),
    (sessionId, next, previous) => {
      // `/clear` is forwarded verbatim like any other command and *handled*, not
      // intercepted: the outgoing id is retired onto the session rather than
      // deleted, so an accidental /clear stays recoverable through Claude's own
      // --resume picker, and the delete cascade later takes the whole chain.
      void store
        .mutate((cfg) => {
          for (const p of cfg.projects) {
            const s = p.sessions.find((x) => x.id === sessionId)
            if (!s) continue
            s.previousClaudeSessionIds = [...(s.previousClaudeSessionIds ?? []), previous]
            s.claudeSessionId = next
          }
          return cfg
        })
        // The conversation search compares ids before it opens a result, and
        // against the old one it refused this chat for good.
        .then((cfg) => emit(CH.configPushed, cfg))
    },
    (sessionId, ranges) => {
      // The transcript stretches a revert abandoned. Claude Code leaves them in
      // the file (a rewind moves a branch pointer, it does not truncate), so
      // without this record the next whole-file read renders turns the model has
      // forgotten. Written whole rather than appended: ChatService merges, so
      // config never has to know how two overlapping reverts combine.
      void store.mutate((cfg) => {
        for (const p of cfg.projects) {
          const s = p.sessions.find((x) => x.id === sessionId)
          if (s) s.rewound = ranges.length > 0 ? ranges : undefined
        }
        return cfg
      })
    },
    (projectId, commands) => {
      void store.mutate((cfg) => {
        const p = cfg.projects.find((x) => x.id === projectId)
        if (p) p.slashCommands = commands
        return cfg
      })
    },
    (sessionId, name) => {
      // A name the chat generated for itself. `autoName` rides with it in the
      // same mutate — the two are one fact ("this was written by the app"), and
      // a name persisted without its flag would be indistinguishable from one
      // the user typed the moment the app restarts.
      void store
        .mutate((cfg) => {
          for (const p of cfg.projects) {
            const s = p.sessions.find((x) => x.id === sessionId)
            if (!s) continue
            s.name = name
            s.autoName = true
          }
          return cfg
        })
        // A config change that pushes: the renderer did not ask for this one,
        // so it cannot adopt a return value.
        .then((cfg) => emit(CH.configPushed, cfg))
    },
    (five, seven) => usage.applyStreamLimits(five, seven)
  )
  ;(win as unknown as { __chat?: ChatService }).__chat = chat
  chat.setLeases(leases)
  leases.start()
  ;(win as unknown as { __leases?: SessionLeases }).__leases = leases

  // ---- chat-to-chat orchestration -----------------------------------------
  // The MCP server every chat is handed (see main/orchestration.ts). What it
  // does to config goes through the same functions the UI's handlers use, and
  // is pushed to the renderer afterwards: an agent's create or delete starts in
  // main, so there is no invoke for the renderer to adopt a return value from.
  // MCP servers an agent attached to a chat live on the session and go back on
  // every time its process starts (see main/mcpServers.ts). Not pushed: nothing
  // in the renderer shows them, and the renderer never writes a session back.
  const mcp = new McpAttachments({
    chat,
    readConfig: () => store.get(),
    writeServers: async (sessionId, servers) => {
      await store.mutate((cfg) => {
        for (const p of cfg.projects) {
          const s = p.sessions.find((x) => x.id === sessionId)
          if (s) s.mcpServers = servers
        }
        return cfg
      })
    }
  })
  chat.setOpenedHook((sessionId) => mcp.restore(sessionId))

  const orchestration = new OrchestrationServer({
    readConfig: () => store.get(),
    chat,
    isContainerRunning: (project) => docker.isRunning(project),
    // A host chat skips the gate, as it does when the renderer opens one.
    openChat: (project, session) =>
      isHostProject(project)
        ? chat.open(project, session)
        : openGate(() => chat.open(project, session)),
    createChat: async (projectId, name, options) => {
      const { config, session } = await createSession(projectId, 'chat', name, options)
      emit(CH.configPushed, config)
      return session
    },
    createFolder: async (projectId, name, createdBy) => {
      const { config, folder } = await createFolder(projectId, name, createdBy)
      emit(CH.configPushed, config)
      return folder
    },
    removeChat: async (projectId, sessionId) => {
      emit(CH.configPushed, await removeSession(projectId, sessionId))
    },
    removeFolder: async (projectId, folderId) => {
      emit(CH.configPushed, await removeFolder(projectId, folderId))
    },
    mcp
  })
  chat.setMcpConfig((project, session) => orchestration.prepareConfig(project, session))
  orchestration.start(docker.detectHostIp())

  // ---- claude plan usage --------------------------------------------------
  // Polled by the renderer (TitleBar chips); all token/HTTP logic lives in
  // UsageService.
  ipcMain.handle(CH.fetchUsage, () => usage.fetch())

  // ---- claude code version / manual update -------------------------------
  // Updates are user-initiated only (no auto-updater): status feeds the
  // title-bar version chip, update runs npm inside one project's container.
  // Container projects only, here and in every docker-facing handler below: a
  // host project has no container to probe, and its `claude.exe` is the
  // native install, which updates itself.
  const containerProjects = (): Project[] => store.get().projects.filter((p) => !isHostProject(p))

  ipcMain.handle(CH.claudeStatus, (_e, force: boolean): Promise<ClaudeStatus> =>
    claude.status(containerProjects(), force)
  )

  ipcMain.handle(CH.claudeUpdate, async (_e, projectId: string): Promise<ClaudeUpdateResult> => {
    const p = store.getProject(projectId)
    if (!p) return { ok: false, version: null, message: 'project not found' }
    if (isHostProject(p)) return { ok: false, version: null, message: 'a host project has no container' }
    const r = await claude.update(p)
    // The model list is whatever *that* CLI reported, and it has just been
    // replaced — so the cache for this project is dropped rather than left to
    // offer the old version's models until the app restarts.
    if (r.ok) chat.forgetModels(projectId)
    return r
  })

  // Expose the pty manager for app-quit cleanup.
  ;(win as unknown as { __pty?: PtyManager }).__pty = pty

  // ---- agent hook bridge --------------------------------------------------
  // One watcher per project tails its bridge events.log (see bridge.ts) and
  // forwards the *state* it derives from Claude Code's hooks. Chat sessions
  // reach the same channel from the other producer (ChatService above), which is
  // why hook vocabulary no longer crosses IPC at all.
  const bridges = new Map<string, BridgeWatcher>()

  function syncBridgeWatchers(): void {
    const ids = new Set(store.get().projects.map((p) => p.id))
    for (const [id, w] of bridges) {
      if (!ids.has(id)) {
        w.close()
        bridges.delete(id)
      }
    }
    for (const id of ids) {
      if (!bridges.has(id)) {
        // The log belongs to the project, and every running instance tails it.
        // Only the one running the agent speaks for it, or finishing a turn in
        // one window would raise an attention badge in the other as well.
        const w = new BridgeWatcher(bridgeDir(id), (e) => {
          if (pty.has(e.sessionId)) emit(CH.agentActivity, e)
        })
        bridges.set(id, w)
        void w.start()
      }
    }
  }

  // ---- the transcript delete debt ----------------------------------------
  // Delete means delete: a chat session's conversation goes with it, and so does
  // every id its /clear calls retired. The list is the *mechanism*, not an error
  // handler — every delete records its uuids in the same atomic mutate that
  // removes the session, then kicks a drain. There is no success path and no
  // failure path, just "the debt is recorded" followed by "the debt is paid",
  // where the fast case is a drain that runs immediately and succeeds.
  //
  // Chosen over try-then-enqueue-on-failure because in that shape "the session is
  // gone" and "we owe its transcript" are two separate durable facts with a
  // window between them: the config write lands, the app dies before the docker
  // run returns, and the transcript is stranded with no record that anyone ever
  // meant to delete it — precisely the state this list exists to make impossible.
  function conversationIds(project: Project | undefined, sessionId?: string): string[] {
    const out: string[] = []
    for (const s of project?.sessions ?? []) {
      if (sessionId && s.id !== sessionId) continue
      // Terminal `agent` sessions are out of scope and keep stranding transcripts
      // exactly as they do today; shell sessions never own a conversation at all.
      if (s.type !== 'chat') continue
      if (s.claudeSessionId) out.push(s.claudeSessionId)
      out.push(...(s.previousClaudeSessionIds ?? []))
    }
    return out
  }

  /**
   * Record what a delete owes, on the side of the boundary it is owed on.
   *
   * Called inside the mutate that removes the session or project, so the two
   * stay one atomic fact. Which list is decided by the project's kind, and that
   * is safe to decide once: a chat never crosses the host boundary (see
   * canMoveSession), so a host project's chats have only ever written to this
   * disk and a container project's only ever to the volume.
   */
  function owe(cfg: Config, project: Project | undefined, owed: string[]): void {
    if (owed.length === 0) return
    if (isHostProject(project)) {
      cfg.pendingHostTranscriptDeletes = [...(cfg.pendingHostTranscriptDeletes ?? []), ...owed]
    } else {
      cfg.pendingTranscriptDeletes = [...(cfg.pendingTranscriptDeletes ?? []), ...owed]
    }
  }

  /** Pay whatever is owed on either side. Each half no-ops when it owes nothing. */
  function drainAllTranscriptDeletes(): void {
    void drainTranscriptDeletes()
    void drainHostTranscriptDeletes()
  }

  let draining = false
  /**
   * Pay the debt. Runs at app launch and after each successful container start —
   * the two moments the daemon is proven up, with no new timer. Piggybacking the
   * 3s container poll was rejected: `isRunning` is documented as reporting false
   * for any non-zero exit, and hanging file deletion off a signal the codebase
   * calls unreliable is asking for it.
   *
   * One container for the whole drain, and the uuids are dropped **only on exit
   * 0**, so a failed drain leaves the debt intact. `rm -rf` exits 0 on a missing
   * path, so a debt whose files are already gone self-clears.
   */
  async function drainTranscriptDeletes(): Promise<void> {
    if (draining) return
    const owed = store.get().pendingTranscriptDeletes ?? []
    if (owed.length === 0) return
    draining = true
    try {
      if (!(await docker.deleteTranscripts(owed))) return
      await store.mutate((cfg) => {
        cfg.pendingTranscriptDeletes = (cfg.pendingTranscriptDeletes ?? []).filter(
          (id) => !owed.includes(id)
        )
        if (cfg.pendingTranscriptDeletes.length === 0) delete cfg.pendingTranscriptDeletes
        return cfg
      })
    } finally {
      draining = false
    }
  }

  let drainingHost = false
  /**
   * The host half of the debt (see `Config.pendingHostTranscriptDeletes`). Same
   * rule — a uuid leaves the list only once its files are gone — with nothing
   * to wait for: the files are on this disk, so it runs at launch (there is no
   * container start for it to follow) and straight after the delete that
   * enqueued it.
   *
   * The one wrinkle is the order a delete happens in: the chat's CLI is killed
   * and the files removed a moment later, and on Windows a file a process still
   * has open cannot be unlinked until that process is fully gone. So a failed
   * pass gets **one** more try a few seconds on — not a loop, since what is
   * still failing after that is paid at the next launch, which is what the list
   * is for.
   */
  async function drainHostTranscriptDeletes(again = true): Promise<void> {
    if (drainingHost) return
    const owed = store.get().pendingHostTranscriptDeletes ?? []
    if (owed.length === 0) return
    drainingHost = true
    try {
      if (!(await deleteHostTranscripts(owed))) {
        if (again) setTimeout(() => void drainHostTranscriptDeletes(false), 3_000)
        return
      }
      await store.mutate((cfg) => {
        cfg.pendingHostTranscriptDeletes = (cfg.pendingHostTranscriptDeletes ?? []).filter(
          (id) => !owed.includes(id)
        )
        if (cfg.pendingHostTranscriptDeletes.length === 0) delete cfg.pendingHostTranscriptDeletes
        return cfg
      })
    } finally {
      drainingHost = false
    }
  }

  // ---- config / projects / sessions -------------------------------------
  ipcMain.handle(CH.loadConfig, async (): Promise<Config> => {
    const loaded = await store.load()
    // Backfill: give any pre-existing agent session (created before the
    // resume feature) a pinned Claude conversation id so it too gets
    // resume-on-reopen from now on. Persist only if something changed.
    const unpinned = (s: Session): boolean => s.type === 'agent' && !s.claudeSessionId
    const cfg = loaded.projects.some((p) => p.sessions.some(unpinned))
      ? await store.mutate((next) => {
          for (const p of next.projects) {
            for (const s of p.sessions) if (unpinned(s)) s.claudeSessionId = randomUUID()
          }
          return next
        })
      : loaded
    // A host project's side of the two things a container start does for its
    // project (see DockerService.start): fresh bridge files with an empty log,
    // and a clip prune. Launch is the host's equivalent of that moment for the
    // same reason — quitting killed every local pty, so no host agent can be
    // mid-turn holding a clip path or appending to the log. Ahead of
    // syncBridgeWatchers, so a watcher starting now starts on the empty file.
    //
    // **Unless another instance is running**, when host agents may be doing
    // exactly that. Its log is left alone and a sibling's watcher keeps reading
    // it, and a stale line is never replayed (BridgeWatcher starts at the end).
    // The prune stays: a clip it removes is a week old.
    const empty = !otherInstancesRunning()
    for (const p of cfg.projects) {
      if (!isHostProject(p)) continue
      await ensureHostBridgeFiles(p.id, empty).catch(() => {})
      void pruneClips(p.id)
    }
    // Apply the persisted shared output folder to docker + start watching it.
    docker.setSharedOutput(cfg.sharedOutputFolder)
    startOutputWatcher()
    syncBridgeWatchers()
    // App launch is one of the two moments Docker is proven up (see the debt
    // list), and the one moment the host half is drained without a delete.
    drainAllTranscriptDeletes()
    return cfg
  })

  ipcMain.handle(CH.missingPaths, (_e, paths: string[]): string[] => paths.filter((p) => !existsSync(p)))

  ipcMain.handle(CH.createProject, async (_e, input: NewProjectInput): Promise<Config> => {
    const id = randomUUID()
    const host = input.kind === 'host'
    const cfg = await store.mutate((cfg) => {
      cfg.projects.push({
        id,
        name: input.name.trim() || basename(input.basePath) || 'untitled-project',
        // Written only when it is not the default, so a container project is
        // stored exactly as it was before host projects existed.
        ...(host ? { kind: 'host' as const } : {}),
        basePath: input.basePath,
        // Nothing to mount and no image to build: the fields are required on
        // Project, so a host project carries the inert values rather than the
        // type growing a second shape every docker path would have to narrow.
        mounts: host ? [] : input.mounts,
        image: host ? 'slim' : input.image,
        publishedPort: host ? undefined : input.publishedPort,
        sessions: []
      })
      return cfg
    })
    // Written now rather than at the first spawn, so two agents created in quick
    // succession cannot race each other to create them (see ensureHostBridgeFiles).
    if (host) await ensureHostBridgeFiles(id, true).catch(() => {})
    syncBridgeWatchers()
    return cfg
  })

  ipcMain.handle(CH.updateProject, async (_e, input: UpdateProjectInput): Promise<Config> => {
    const project = store.getProject(input.id)
    if (isHostProject(project)) {
      // Only the name and the folder mean anything here. The folder is the one
      // with a consequence: Claude files a transcript under the directory it was
      // started in and refuses to `--resume` it from anywhere else, so an agent
      // whose project moved would find its conversation and then die on it at
      // every open. Each gets a fresh id instead — the old conversation is still
      // in ~/.claude and `claude --resume` from the old folder still reaches it,
      // and a live agent carries on in the old folder until it is next opened.
      // Compared case-blind because Windows paths are.
      const moved =
        !!project &&
        resolve(project.basePath).toLowerCase() !== resolve(input.basePath).toLowerCase()
      return store.mutate((cfg) => {
        const p = cfg.projects.find((x) => x.id === input.id)
        if (!p) return cfg
        p.name = input.name.trim() || p.name
        p.basePath = input.basePath
        if (moved) {
          for (const s of p.sessions) {
            if (s.type === 'agent') s.claudeSessionId = randomUUID()
            // A chat the same, for the same reason — and its old id is *retired*
            // onto the chain rather than forgotten, exactly as a `/clear` retires
            // one: delete means delete for a chat, and the cascade can only take
            // the conversations it can still name. Its revert ranges go with the
            // old file they were offsets into. A chat that is open right now keeps
            // its process (in the old folder, on the old conversation) until it
            // is next opened, as a live agent does.
            if (s.type === 'chat') {
              if (s.claudeSessionId) {
                s.previousClaudeSessionIds = [...(s.previousClaudeSessionIds ?? []), s.claudeSessionId]
              }
              s.claudeSessionId = randomUUID()
              delete s.rewound
            }
          }
        }
        return cfg
      })
    }
    const running = project ? await docker.isRunning(project) : false
    // A container is named after its project, so the rename has to reach docker
    // *before* it reaches config.json: once the new name is persisted, `project`
    // no longer names the container that exists and every later command —
    // including the recreate the renderer fires when the container was running —
    // silently addresses a name nothing has ever answered to, stranding the real
    // container under the old one. Ordered before the mutate for exactly that
    // reason; a no-op when the name did not change (see renameContainer).
    if (project) await docker.renameContainer(project, input.name.trim() || project.name)
    return store.mutate((cfg) => {
      const p = cfg.projects.find((x) => x.id === input.id)
      if (!p) return cfg
      p.name = input.name.trim() || p.name
      p.basePath = input.basePath
      p.image = input.image
      p.publishedPort = input.publishedPort
      // Mounts may only change while the container is stopped.
      if (!running) p.mounts = input.mounts
      return cfg
    })
  })

  ipcMain.handle(CH.deleteProject, async (_e, id: string): Promise<Config> => {
    const project = store.getProject(id)
    // Deleting a project cascades to every chat session it holds. Without this the
    // larger, more destructive gesture would be the leakier one — the way to
    // *keep* a conversation would be to delete the whole project.
    const owed = conversationIds(project)
    if (project) {
      for (const s of project.sessions) {
        pty.kill(s.id)
        chat.close(s.id)
      }
      if (!isHostProject(project)) await docker.remove(project)
      // The container is gone, so nothing can read /clip any more — and nothing
      // will ever name this directory again, since it is keyed by a project id
      // that is about to leave config.json. The same cascade the conversations
      // get, for the same reason.
      await removeClips(id)
    }
    const cfg = await store.mutate((cfg) => {
      cfg.projects = cfg.projects.filter((p) => p.id !== id)
      pruneWorkflows(cfg)
      // Enqueued inside the mutate that removes the project, so this cannot race
      // the `docker rm -f` above: a config write and a container removal are
      // different things entirely.
      owe(cfg, project, owed)
      return cfg
    })
    syncBridgeWatchers()
    // Ordered after that sync, which is what closes this project's watcher: the
    // hook bridge is a host directory keyed by a project id that has just left
    // config.json, so nothing will ever name it again and nothing else reclaims
    // it — the same cascade the container, the clips and the transcripts get.
    await removeBridge(id)
    drainAllTranscriptDeletes()
    return cfg
  })

  /**
   * Add a session to a project. The UI's add, and an agent's `create_chat`,
   * which may also pick the model and effort a new chat starts on, and is
   * recorded as the chat's creator. Returns the session as written, or null when
   * the project is gone or cannot hold the type.
   */
  async function createSession(
    projectId: string,
    type: SessionType,
    name: string,
    { model, effort, folderId, createdBy }: NewChatOptions = {},
    asWorkflowLead = false
  ): Promise<{ config: Config; session: Session | null }> {
    const id = randomUUID()
    // Both agent kinds get a second UUID pinned as Claude Code's conversation id
    // so the conversation can be resumed across container/app restarts (see
    // Session.claudeSessionId + docker.execArgs). Shell sessions have no
    // conversation to resume, so they don't get one.
    const owns = type === 'agent' || type === 'chat'
    const claudeSessionId = owns ? randomUUID() : undefined
    const config = await store.mutate((cfg) => {
      const p = cfg.projects.find((x) => x.id === projectId)
      // The picker only offers what the project can hold; this is the same
      // rule applied to a type that arrived over IPC (see @shared/projects).
      if (p && projectHolds(p, type)) {
        p.sessions.push({
          id,
          name,
          type,
          claudeSessionId,
          // A new chat starts on the model picked for new chats rather than the
          // CLI's own. Read from the file here, so the UI, a workflow's lead and
          // an agent's `create_chat` cannot differ. Chat only: nothing reads `Session.model` for a terminal
          // agent — that one is `--model`-less on purpose and
          // takes its model from the CLI's own config and its own `/model` —
          // so writing one there would be a stored preference with no effect.
          model: type === 'chat' ? (model ?? cfg.defaultChatModel ?? DEFAULT_CHAT_MODEL) : undefined,
          // Written out rather than left to the fallback, on the same terms as
          // the model above: this seeds, and the picker overwrites it. A chat
          // that predates the setting has nothing here and is launched at the
          // same level anyway (see DEFAULT_EFFORT), so the two agree.
          effort: type === 'chat' ? (effort ?? DEFAULT_EFFORT) : undefined,
          // Checked against the file, not the caller's copy: a folder a
          // sibling instance deleted a moment ago would leave a dangling id.
          folderId: folderId && p.folders?.some((f) => f.id === folderId) ? folderId : undefined,
          createdBy
        })
        // The workflow and its lead must reach disk together. A newly opened
        // chat can initialize MCP before the renderer receives another update.
        if (asWorkflowLead) {
          cfg.workflows ??= []
          cfg.workflows.unshift({
            id: randomUUID(),
            name,
            lead: id,
            sessions: [],
            projects: [],
            folders: []
          })
        }
      }
      return cfg
    })
    const session = config.projects.find((p) => p.id === projectId)?.sessions.find((s) => s.id === id)
    return { config, session: session ?? null }
  }

  ipcMain.handle(
    CH.changeWorkflow,
    async (_e, change: WorkflowChange): Promise<{ config: Config; lead?: string }> => {
      if (change.kind === 'create') {
        const name = change.name.trim()
        if (!name) throw new Error('Choose a workflow name.')
        const { config, session } = await createSession(change.projectId, 'chat', name, {}, true)
        if (!session) throw new Error('Project unavailable. Choose another project.')
        return { config, lead: session.id }
      }
      // Apply one edit to the latest file so a sibling's changes survive.
      const config = await store.mutate((cfg) => {
        if (change.kind === 'import') {
          cfg.workflows ??= readWorkflows(change.workflows)
        } else if (change.kind === 'remove') {
          cfg.workflows = cfg.workflows?.filter((w) => w.id !== change.id) ?? []
        } else if (change.kind === 'save') {
          const draft = change.workflow
          const [value] = readWorkflows([{ ...draft, id: draft.id || randomUUID(), name: draft.name.trim() }])
          if (!value?.name) throw new Error('Invalid workflow.')
          if (value.lead && !cfg.projects.some((p) => p.sessions.some((s) => s.id === value.lead)))
            throw new Error('The lead session is no longer available.')
          cfg.workflows ??= []
          const index = cfg.workflows.findIndex((w) => w.id === value.id)
          if (!draft.id) cfg.workflows.unshift(value)
          else if (index >= 0) cfg.workflows[index] = value
          else throw new Error('This workflow was removed in another window.')
        }
        return cfg
      })
      return { config }
    }
  )

  ipcMain.handle(
    CH.addSession,
    async (
      _e,
      projectId: string,
      type: SessionType,
      name: string,
      folderId?: string
    ): Promise<Config> => (await createSession(projectId, type, name, { folderId })).config
  )

  /** The sidebar's "New folder", and an agent's `create_folder`. */
  async function createFolder(
    projectId: string,
    name: string,
    createdBy?: string
  ): Promise<{ config: Config; folder: SessionFolder | null }> {
    const folder: SessionFolder = { id: randomUUID(), name, createdBy }
    const config = await store.mutate((cfg) => {
      const p = cfg.projects.find((x) => x.id === projectId)
      if (p) p.folders = [...(p.folders ?? []), folder]
      return cfg
    })
    const written = config.projects
      .find((p) => p.id === projectId)
      ?.folders?.find((f) => f.id === folder.id)
    return { config, folder: written ?? null }
  }

  ipcMain.handle(
    CH.addFolder,
    async (_e, projectId: string, name: string): Promise<Config> =>
      (await createFolder(projectId, name.trim() || 'New folder')).config
  )

  ipcMain.handle(
    CH.renameFolder,
    async (_e, projectId: string, folderId: string, name: string): Promise<Config> => {
      const next = name.trim()
      return store.mutate((cfg) => {
        const f = cfg.projects.find((x) => x.id === projectId)?.folders?.find((x) => x.id === folderId)
        if (f && next) f.name = next
        return cfg
      })
    }
  )

  /**
   * Delete a folder and every session in it — the user's decision: a folder is
   * how a finished orchestration run gets cleared in one go. The same cascade as
   * one session's delete, conversations included, done in one mutate so the
   * sessions and their transcript debt leave config.json together. The UI's
   * delete, and an agent's `delete_folder`: one cascade for both.
   */
  async function removeFolder(projectId: string, folderId: string): Promise<Config> {
    const project = store.getProject(projectId)
    const inside = (project?.sessions ?? []).filter((s) => s.folderId === folderId)
    for (const s of inside) {
      pty.kill(s.id)
      chat.close(s.id)
    }
    const owed = inside.flatMap((s) => conversationIds(project, s.id))
    const ids = new Set(inside.map((s) => s.id))
    const cfg = await store.mutate((cfg) => {
      const p = cfg.projects.find((x) => x.id === projectId)
      if (p) {
        p.sessions = p.sessions.filter((s) => !ids.has(s.id))
        p.folders = p.folders?.filter((f) => f.id !== folderId)
      }
      pruneWorkflows(cfg)
      owe(cfg, project, owed)
      return cfg
    })
    drainAllTranscriptDeletes()
    return cfg
  }

  ipcMain.handle(
    CH.removeFolder,
    (_e, projectId: string, folderId: string): Promise<Config> => removeFolder(projectId, folderId)
  )

  ipcMain.handle(
    CH.reorderFolders,
    async (_e, projectId: string, orderedFolderIds: string[]): Promise<Config> => {
      return store.mutate((cfg) => {
        const p = cfg.projects.find((x) => x.id === projectId)
        if (!p?.folders) return cfg
        const byId = new Map(p.folders.map((f) => [f.id, f]))
        const reordered = orderedFolderIds
          .map((id) => byId.get(id))
          .filter((f): f is NonNullable<typeof f> => !!f)
        for (const f of p.folders) if (!orderedFolderIds.includes(f.id)) reordered.push(f)
        p.folders = reordered
        return cfg
      })
    }
  )

  ipcMain.handle(
    CH.renameSession,
    async (_e, projectId: string, sessionId: string, name: string): Promise<Config> => {
      const next = name.trim()
      // A human named it, so the chat auto-titler is done with this session for
      // good (see Session.autoName). Told to the live ChatService as well as
      // written to config, because its `l.session` is a snapshot from open time
      // and a title generated against a stale copy would land on top of the name
      // just typed.
      if (next) chat.manualRename(sessionId, next)
      return store.mutate((cfg) => {
        const p = cfg.projects.find((x) => x.id === projectId)
        const s = p?.sessions.find((x) => x.id === sessionId)
        if (s && next) {
          s.name = next
          delete s.autoName
        }
        return cfg
      })
    }
  )

  /** The UI's delete, and an agent's `delete_chat`: one cascade for both. */
  async function removeSession(projectId: string, sessionId: string): Promise<Config> {
    pty.kill(sessionId)
    chat.close(sessionId)
    const project = store.getProject(projectId)
    const owed = conversationIds(project, sessionId)
    const cfg = await store.mutate((cfg) => {
      const p = cfg.projects.find((x) => x.id === projectId)
      if (p) p.sessions = p.sessions.filter((s) => s.id !== sessionId)
      pruneWorkflows(cfg)
      owe(cfg, project, owed)
      return cfg
    })
    drainAllTranscriptDeletes()
    return cfg
  }

  ipcMain.handle(
    CH.removeSession,
    (_e, projectId: string, sessionId: string): Promise<Config> =>
      removeSession(projectId, sessionId)
  )

  // Clamped here as well as in the store, because config.json is a text file a
  // user can edit and a bad number would be read back at every launch. Returns
  // nothing: the renderer already holds the value it just set, and handing back
  // a whole Config for a zoom step would have the renderer replace its projects
  // list on every notch of the mouse wheel.
  ipcMain.handle(CH.setChatZoom, async (_e, value: number): Promise<void> => {
    const z = Math.max(0.7, Math.min(2.2, Number(value) || 1))
    await store.mutate((cfg) => {
      cfg.chatZoom = z
      return cfg
    })
  })

  ipcMain.handle(CH.setChatBusySend, async (_e, mode: ChatSendMode): Promise<void> => {
    await store.mutate((cfg) => {
      cfg.chatBusySend = mode === 'interject' ? 'interject' : 'queue'
      return cfg
    })
  })

  ipcMain.handle(CH.setDefaultChatModel, (_e, model: string): Promise<Config> => {
    const picked = String(model).trim()
    // It ends up as an argument after `--model`, where a leading dash is an option.
    if (!picked || picked.startsWith('-')) return Promise.resolve(store.get())
    return store.mutate((cfg) => {
      cfg.defaultChatModel = picked
      return cfg
    })
  })

  ipcMain.handle(CH.reorderProjects, async (_e, orderedIds: string[]): Promise<Config> => {
    return store.mutate((cfg) => {
      const byId = new Map(cfg.projects.map((p) => [p.id, p]))
      const reordered = orderedIds.map((id) => byId.get(id)).filter((p): p is NonNullable<typeof p> => !!p)
      // keep any projects not present in the ordered list (safety) appended in original order
      for (const p of cfg.projects) if (!orderedIds.includes(p.id)) reordered.push(p)
      cfg.projects = reordered
      return cfg
    })
  })

  ipcMain.handle(
    CH.placeSession,
    async (
      _e,
      projectId: string,
      sessionId: string,
      folderId: string | null,
      orderedSessionIds: string[]
    ): Promise<Config> => {
      return store.mutate((cfg) => {
        const p = cfg.projects.find((x) => x.id === projectId)
        if (!p) return cfg
        const placed = p.sessions.find((s) => s.id === sessionId)
        if (placed) {
          if (folderId && p.folders?.some((f) => f.id === folderId)) placed.folderId = folderId
          else delete placed.folderId
        }
        const byId = new Map(p.sessions.map((s) => [s.id, s]))
        const reordered = orderedSessionIds
          .map((id) => byId.get(id))
          .filter((s): s is NonNullable<typeof s> => !!s)
        for (const s of p.sessions) if (!orderedSessionIds.includes(s.id)) reordered.push(s)
        p.sessions = reordered
        return cfg
      })
    }
  )

  /**
   * Move a session to another project (sidebar drag). `index` is the insertion
   * point in the target's session list; -1 or out of range appends.
   *
   * The pty cannot follow the session — for a container session it is a `docker
   * exec` client bound to the old container, for a host shell a pwsh rooted at the
   * old basePath — so it is killed here and the renderer reopens against the new
   * project (see TerminalHost's project-scoped key). Silently, because the kill
   * happens *before* the config rewrite below and the exit would otherwise land on
   * the replacement terminal (see PtyManager.kill).
   *
   * An agent's conversation survives untouched, with no transfer step:
   * claudeSessionId travels on the Session object, /home/node/.claude is the same
   * claude-box-creds volume in every container, and every agent execs with
   * -w /workspace, so the transcript path is identical from the new container and
   * execArgs picks --resume there. What does change — the point of the feature — is
   * which mounts sit under /workspace, so file paths from earlier in the
   * conversation may not exist anymore; the confirm dialog says so.
   */
  ipcMain.handle(
    CH.moveSession,
    async (
      _e,
      fromProjectId: string,
      toProjectId: string,
      sessionId: string,
      index: number,
      folderId?: string
    ): Promise<Config> => {
      // Validate before killing anything — a call that can't move the session
      // must not end its pty either.
      const src = store.getProject(fromProjectId)
      const dst = store.getProject(toProjectId)
      const moving = src?.sessions.find((s) => s.id === sessionId)
      if (
        fromProjectId === toProjectId ||
        !moving ||
        !dst ||
        // An agent or a chat across the host boundary, or between two host
        // projects — see canMoveSession for why neither can carry its
        // conversation there.
        !canMoveSession(src, dst, moving.type)
      ) {
        return store.get()
      }
      pty.kill(sessionId, true)
      // A chat's process is a `docker exec -i` client bound to the old container,
      // so it dies exactly as a pty does and for the same reason. Everything else
      // transfers for free and *better* than the terminal case: the transcript
      // slug is identical in every container and the transcript is the model, so
      // the remounted chat re-reads it and shows an identical log, where a
      // terminal agent's move drops its scrollback. What does not survive is the
      // composer — the draft text and every pending chip — and the confirm dialog
      // says so.
      chat.close(sessionId)
      return store.mutate((cfg) => {
        const from = cfg.projects.find((x) => x.id === fromProjectId)
        const to = cfg.projects.find((x) => x.id === toProjectId)
        if (!from || !to || from === to) return cfg
        const i = from.sessions.findIndex((s) => s.id === sessionId)
        if (i < 0) return cfg
        const [session] = from.sessions.splice(i, 1)
        // A folder id is only good inside its own project, so the session lands
        // loose unless it was dropped into one of the target's folders.
        if (folderId && to.folders?.some((f) => f.id === folderId)) session.folderId = folderId
        else delete session.folderId
        const at = index < 0 || index > to.sessions.length ? to.sessions.length : index
        to.sessions.splice(at, 0, session)
        return cfg
      })
    }
  )

  // ---- git ---------------------------------------------------------------
  ipcMain.handle(CH.projectBranches, async (): Promise<Record<string, string | null>> => {
    const out: Record<string, string | null> = {}
    for (const p of store.get().projects) out[p.id] = gitBranch(p.basePath)
    return out
  })

  ipcMain.handle(CH.projectDiff, async (_e, projectId: string): Promise<DiffResult> => {
    const cfg = store.get()
    const p = cfg.projects.find((x) => x.id === projectId)
    if (!p) return { ok: false, message: 'not-found' }
    if (!cfg.sharedOutputFolder) return { ok: false, message: 'no-output' }
    return writeBranchDiff(p, cfg.sharedOutputFolder, await resolveDiffBase(p, cfg))
  })

  ipcMain.handle(CH.diffRefs, async (_e, projectId: string): Promise<DiffRefs | null> => {
    const cfg = store.get()
    const p = cfg.projects.find((x) => x.id === projectId)
    return p ? diffRefs(p, cfg) : null
  })

  // The whole picture at once rather than one call each for pick, add and
  // remove: adding a ref also selects it, and removing the selected one also
  // clears it, so the two fields only ever make sense as a pair. `isDiffBase`
  // again here because these strings reach `git diff` on the host.
  ipcMain.handle(
    CH.setDiffBase,
    async (_e, projectId: string, selected: string | null, saved: string[]): Promise<Config> => {
      return store.mutate((cfg) => {
        const p = cfg.projects.find((x) => x.id === projectId)
        if (!p) return cfg
        p.diffBase = selected && isDiffBase(selected) ? selected : undefined
        const kept = [...new Set(saved)].filter(isDiffBase)
        p.diffBases = kept.length ? kept : undefined
        return cfg
      })
    }
  )

  // ---- docker / containers ----------------------------------------------
  ipcMain.handle(CH.dockerStatus, async (): Promise<DockerStatus> => {
    const bin = await docker.binaryName()
    return {
      available: !!bin,
      binary: bin,
      message: bin ? undefined : 'docker not found on PATH — start Docker/Rancher Desktop'
    }
  })

  // ---- volume housekeeping ------------------------------------------------
  // Nothing else in the app ever removes a volume, so this is the only place
  // the shadow build caches (and any leftovers from older naming) can be seen
  // or reclaimed. Ownership is derived from the current projects' mounts —
  // whatever doesn't match is orphaned.
  ipcMain.handle(CH.volumes, (): Promise<VolumeReport> => docker.listVolumes(store.get().projects))

  ipcMain.handle(
    CH.removeVolume,
    (_e, name: string): Promise<VolumeRemoveResult> => docker.removeVolume(name)
  )

  // One `docker ps -a` for every project, rather than two `docker inspect` each.
  // The renderer polls this every 3 seconds, and the per-project pair was 2N
  // process launches per tick — the same burst OPEN_LIMIT exists to meter, since
  // a loaded daemon answers `docker inspect` non-zero and isRunning() reads that
  // as "stopped". See DockerService.containerStates.
  // A host project is simply absent from the answer, which the renderer already
  // reads as "no container" — and its sessions never consult it (TerminalHost).
  ipcMain.handle(
    CH.containerStates,
    (): Promise<ContainerState[]> => docker.containerStates(containerProjects())
  )

  const sinkFor = (projectId: string) => (data: string): void =>
    emit(CH.containerOutput, { projectId, data })

  /**
   * Run a start, and throw what docker said if it fails. The output goes to the
   * project's open terminals, and a project whose container is down usually has
   * none, so a bare `false` was a button that did nothing.
   */
  async function lifecycle(p: Project, run: (sink: LineSink) => Promise<boolean>): Promise<boolean> {
    const forward = sinkFor(p.id)
    let tail = ''
    const ok = await run((data) => {
      tail = (tail + data).slice(-4000)
      forward(data)
    })
    emit(CH.containerStateChanged, { projectId: p.id, running: ok })
    if (!ok) throw new Error(dockerFailure(tail))
    return ok
  }

  // The four lifecycle handlers below refuse a host project outright. The UI
  // never offers them one, but `docker.start` on a host project would build an
  // image and create a container for it, and the id arrives over IPC.
  const containerProject = (projectId: string): Project | undefined => {
    const p = store.getProject(projectId)
    return p && !isHostProject(p) ? p : undefined
  }

  ipcMain.handle(CH.startContainer, async (_e, projectId: string): Promise<boolean> => {
    const p = containerProject(projectId)
    if (!p) return false
    // The second of the two moments Docker is proven up (see the debt list).
    return lifecycle(p, (sink) => docker.start(p, sink)).then((ok) => {
      void drainTranscriptDeletes()
      return ok
    })
  })

  ipcMain.handle(CH.stopContainer, async (_e, projectId: string): Promise<boolean> => {
    const p = containerProject(projectId)
    if (!p) return false
    await docker.stop(p)
    emit(CH.containerStateChanged, { projectId, running: false })
    return true
  })

  ipcMain.handle(CH.restartContainer, async (_e, projectId: string): Promise<boolean> => {
    const p = containerProject(projectId)
    if (!p) return false
    return lifecycle(p, (sink) => docker.restart(p, sink))
  })

  ipcMain.handle(CH.recreateContainer, async (_e, projectId: string): Promise<boolean> => {
    const p = containerProject(projectId)
    if (!p) return false
    return lifecycle(p, (sink) => docker.recreate(p, sink))
  })

  // ---- shared output folder ---------------------------------------------
  let outputWatcher: FSWatcher | null = null
  let outputFolder: string | undefined
  let watchDebounce: ReturnType<typeof setTimeout> | null = null
  let burstStart = 0

  function startOutputWatcher(): void {
    if (watchDebounce) clearTimeout(watchDebounce)
    watchDebounce = null
    if (outputWatcher) {
      try {
        outputWatcher.close()
      } catch {
        /* already closed */
      }
      outputWatcher = null
    }
    const folder = store.get().sharedOutputFolder
    outputFolder = folder
    if (!folder) return
    try {
      // Wait out ordinary bursts, but don't starve the preview while a
      // process appends to a log more often than every 200 ms.
      outputWatcher = watch(folder, { recursive: true }, () => {
        if (watchDebounce) clearTimeout(watchDebounce)
        else burstStart = Date.now()
        watchDebounce = setTimeout(() => {
          watchDebounce = null
          emit(CH.outputChanged, {})
        }, Math.min(200, Math.max(0, burstStart + 1000 - Date.now())))
      })
      // A removed Windows directory can report an asynchronous watcher
      // error. The preview should show "missing", not take down main.
      outputWatcher.on('error', () => emit(CH.outputChanged, {}))
    } catch {
      outputWatcher = null // folder missing / not watchable
    }
  }

  // Bounds for the shared-output walk, matching what `scanMounts` below already
  // argues for: this feeds a panel, not a file browser.
  //
  // It had only a depth guard, and the folder it walks is mounted read-write
  // into *every* container at /workspace/output — it is where agents have been
  // told to drop artifacts. The first build, unpack or stray `npm install` that
  // lands in there made every fs.watch event walk the whole thing, on a 200 ms
  // debounce, so a process writing continuously re-walked continuously.
  //
  // The skip list is deliberately smaller than MOUNT_SKIP: `dist` and `out` are
  // plausible names for something an agent *meant* to leave here, and hiding a
  // real artifact is worse than walking it.
  const OUTPUT_SKIP = new Set(['node_modules', '.git'])
  const OUTPUT_MAX_DEPTH = 8
  /** Per directory. Nobody scrolls to the 400th sibling in a side panel. */
  const OUTPUT_MAX_ENTRIES = 400
  /** Whole tree, so a wide shallow explosion is bounded as well as a deep one. */
  const OUTPUT_MAX_NODES = 4000

  /** What the preview reads of a text file. Past this it says so and offers the real app. */
  const OUTPUT_READ_LIMIT = 2 * 1024 * 1024
  const OUTPUT_TAIL_LIMIT = 128 * 1024
  /**
   * A picture has to arrive whole, so it gets its own larger limit, and past
   * that it is simply a file with no preview. There is no file URL to hand the
   * renderer, so the bytes cross IPC as a data URL.
   */
  const OUTPUT_IMAGE_LIMIT = 16 * 1024 * 1024
  const OUTPUT_IMAGE_TYPES: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    // Shown through <img>, where an SVG's scripts do not run.
    '.svg': 'image/svg+xml'
  }
  /** Containers, which can start with thousands of readable bytes and are never text. */
  const OUTPUT_OPAQUE = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.pdf', '.docx', '.xlsx', '.pptx'])
  /** How far in a NUL byte is looked for, git's own test for "this is binary". */
  const OUTPUT_SNIFF = 8000

  async function scanTree(dir: string, depth: number, budget: { left: number }): Promise<OutputNode[]> {
    if (depth > OUTPUT_MAX_DEPTH || budget.left <= 0) return []
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name)
    const keep = entries.filter((e) => !OUTPUT_SKIP.has(e.name))
    const dirs = keep.filter((e) => e.isDirectory()).sort(byName)
    const files = keep.filter((e) => e.isFile()).sort(byName)
    const out: OutputNode[] = []
    // Sliced together rather than per kind, so one directory cannot spend the
    // cap on folders and leave no room for the files beside them.
    for (const d of dirs.slice(0, OUTPUT_MAX_ENTRIES)) {
      if (budget.left-- <= 0) return out
      const p = join(dir, d.name)
      out.push({ name: d.name, path: p, type: 'dir', children: await scanTree(p, depth + 1, budget) })
    }
    for (const f of files.slice(0, Math.max(0, OUTPUT_MAX_ENTRIES - out.length))) {
      if (budget.left-- <= 0) return out
      out.push({ name: f.name, path: join(dir, f.name), type: 'file' })
    }
    return out
  }

  ipcMain.handle(CH.setSharedOutput, async (_e, folder: string | null): Promise<Config> => {
    const next = await store.mutate((cfg) => {
      cfg.sharedOutputFolder = folder || undefined
      return cfg
    })
    docker.setSharedOutput(next.sharedOutputFolder)
    if (next.sharedOutputFolder) {
      await mkdir(next.sharedOutputFolder, { recursive: true }).catch(() => {})
    }
    startOutputWatcher()
    // Auto-recreate running containers so the new mount applies immediately. A
    // host agent needs nothing: it sees the folder where it is.
    for (const p of next.projects) {
      if (isHostProject(p)) continue
      if (await docker.isRunning(p)) {
        const ok = await docker.recreate(p, sinkFor(p.id))
        emit(CH.containerStateChanged, { projectId: p.id, running: ok })
      }
    }
    return next
  })

  ipcMain.handle(CH.outputTree, async (): Promise<OutputNode[]> => {
    const folder = store.get().sharedOutputFolder
    return folder ? scanTree(folder, 0, { left: OUTPUT_MAX_NODES }) : []
  })

  /** `abs` resolved, if it is strictly inside the output folder. */
  function outputTarget(abs: string): string | null {
    const folder = store.get().sharedOutputFolder
    if (!folder) return null
    const target = resolve(abs)
    return target.startsWith(resolve(folder) + sep) ? target : null
  }

  ipcMain.handle(CH.readOutputFile, async (_e, abs: string, follow = false): Promise<OutputFileRead> => {
    const target = outputTarget(abs)
    if (!target) return { kind: 'missing' }
    try {
      const info = await stat(target)
      if (!info.isFile()) return { kind: 'missing' }
      const size = info.size
      const ext = extname(target).toLowerCase()
      const mime = OUTPUT_IMAGE_TYPES[ext]
      if (mime) {
        if (size > OUTPUT_IMAGE_LIMIT) return { kind: 'none', size }
        const bytes = await readFile(target)
        return { kind: 'image', dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, size }
      }
      if (OUTPUT_OPAQUE.has(ext)) return { kind: 'none', size }
      // Only the bytes that will be shown: this can be a 48 MB log, and the
      // watcher re-reads it on every change while it is open.
      const want = Math.min(size, follow ? OUTPUT_TAIL_LIMIT : OUTPUT_READ_LIMIT)
      const buffer = Buffer.alloc(want)
      const file = await open(target, 'r')
      const { bytesRead } = await file.read(buffer, 0, want, follow ? size - want : 0).finally(() => file.close())
      const bytes = buffer.subarray(0, bytesRead)
      if (bytes.subarray(0, OUTPUT_SNIFF).includes(0)) return { kind: 'none', size }
      const truncated = size > want
      // Prefer whole lines. A single minified line may exceed the entire
      // budget, so also handle a cut inside a UTF-8 code point.
      let start = 0
      let end = bytes.length
      if (truncated && follow) {
        const next = bytes.indexOf(0x0a) + 1
        if (next < end) start = next
        while (start < end && (bytes[start] & 0xc0) === 0x80) start++
      } else if (truncated) {
        end = bytes.lastIndexOf(0x0a) + 1 || bytes.length
      }
      const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(start, end), {
        stream: truncated && !follow
      })
      return { kind: 'text', text, size, truncated, following: follow, shownBytes: Buffer.byteLength(text) }
    } catch {
      return { kind: 'missing' }
    }
  })

  ipcMain.handle(CH.revealOutputFile, async (_e, abs: string): Promise<string> => {
    const target = outputTarget(abs)
    if (!target) return 'outside'
    shell.showItemInFolder(target)
    return ''
  })

  ipcMain.handle(CH.openOutputFile, async (_e, abs: string): Promise<string> => {
    const folder = store.get().sharedOutputFolder
    if (!folder) return 'no-folder'
    const root = resolve(folder)
    const target = resolve(abs)
    // Only allow opening files inside the shared folder (reject traversal).
    if (target !== root && !target.startsWith(root + sep)) return 'outside'
    const ext = extname(target).toLowerCase()
    if (ext === '.html' || ext === '.htm') {
      await shell.openExternal(pathToFileURL(target).href) // force default browser
      return ''
    }
    return shell.openPath(target) // OS default app; '' on success
  })

  // A link in a chat message. The scheme allowlist is the whole point: the href
  // comes from model output, and `shell.openExternal` will happily hand a
  // `file:`/`ms-settings:`/custom-protocol URL to Windows to execute.
  ipcMain.handle(CH.openExternal, async (_e, url: string): Promise<string> => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return 'bad-url'
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') {
      return 'bad-scheme'
    }
    await shell.openExternal(parsed.href)
    return ''
  })

  // Reveal the shared-output root itself in Explorer (the header "open" button).
  ipcMain.handle(CH.openOutputFolder, async (): Promise<string> => {
    const folder = store.get().sharedOutputFolder
    if (!folder) return 'no-folder'
    return shell.openPath(resolve(folder)) // Explorer window; '' on success
  })

  ipcMain.handle(CH.deleteOutputFile, async (_e, abs: string): Promise<string> => {
    const folder = store.get().sharedOutputFolder
    if (!folder) return 'no-folder'
    const root = resolve(folder)
    const target = resolve(abs)
    // Must be strictly inside the shared folder — never delete the root itself,
    // never allow traversal outside it.
    if (target === root) return 'is-root'
    if (!target.startsWith(root + sep)) return 'outside'
    // Recycle Bin, not permanent unlink: reversible, and handles non-empty dirs.
    // The recursive fs.watch fires outputChanged → the tree refreshes itself.
    try {
      await shell.trashItem(target)
      return ''
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  })

  // ---- pty / sessions ----------------------------------------------------
  // Opening one container session costs up to three docker.exe launches: the
  // isRunning probe below, the transcript probe inside execArgs, and the exec
  // client itself. Sessions no longer open one click at a time — every session of
  // a project opens the moment its container comes up (TerminalHost) — and that
  // burst is exactly what makes `docker inspect` answer non-zero, which
  // isRunning() reads as "container stopped". So let only a few through at once.
  // FIFO, so an interactive open waits at worst for a couple of probes; host
  // shells don't touch docker and skip the gate entirely.
  const OPEN_LIMIT = 3
  let openActive = 0
  const openWaiting: (() => void)[] = []
  async function openGate<T>(fn: () => Promise<T>): Promise<T> {
    // A finishing open hands its slot *directly* to the next waiter instead of
    // releasing the count and resolving it: resolving a promise only queues a
    // microtask, so a caller arriving in between would see the freed slot too and
    // the two of them would both run — the cap would drift up by one per handover.
    if (openActive >= OPEN_LIMIT) await new Promise<void>((r) => openWaiting.push(r))
    else openActive++
    try {
      return await fn()
    } finally {
      const next = openWaiting.shift()
      if (next) next()
      else openActive--
    }
  }

  ipcMain.handle(
    CH.openSession,
    async (
      _e,
      projectId: string,
      sessionId: string,
      cols: number,
      rows: number
    ): Promise<SpawnResult> => {
      const p = store.getProject(projectId)
      const s = p?.sessions.find((x) => x.id === sessionId)
      if (!p || !s) return { ok: false, reason: 'not-found' }

      // Already live → just re-attach (renderer keeps the xterm).
      if (pty.has(sessionId)) return { ok: true }

      // An agent is a conversation, and one conversation runs in one instance.
      // Last of every check on both paths below, so that nothing which could still
      // refuse the open holds a lease for it, and a refused spawn gives it back.
      const spawn = async (): Promise<SpawnResult> => {
        if (s.type === 'agent' && !leases.claim(sessionId)) {
          return { ok: false, reason: 'elsewhere' }
        }
        if (await pty.spawn(s, p, cols, rows)) return { ok: true }
        leases.release(sessionId)
        return { ok: false, reason: 'spawn-failed' }
      }

      // Nothing that runs on the host touches docker, so none of it waits at
      // the gate: a host shell anywhere, and everything in a host project.
      if (s.type === 'host-shell' || isHostProject(p)) {
        if (!projectHolds(p, s.type)) return { ok: false, reason: 'not-found' }
        if (folderMissing(p.basePath)) {
          return { ok: false, reason: 'folder-missing', message: p.basePath }
        }
        // Asked here as well as in the spawn so a missing install gets a
        // sentence rather than "failed to open session".
        if (s.type === 'agent' && !(await resolveClaude())) {
          return {
            ok: false,
            reason: 'claude-missing',
            message: 'claude.exe / claude.cmd not found on PATH or in ~/.local/bin'
          }
        }
        return spawn()
      }

      return openGate(async () => {
        if (!(await docker.binaryName())) {
          return { ok: false, reason: 'docker-missing', message: 'docker not found on PATH' }
        }
        // Opening a session must NOT start a stopped container — starting is an
        // explicit action via the project power control. If the container isn't
        // running, tell the renderer to show the "start the container"
        // placeholder instead of spawning (which would auto-start it).
        if (!(await docker.isReady(p))) {
          return { ok: false, reason: 'container-stopped' }
        }
        // Re-check: this open may have waited behind others at the gate, and a
        // sibling could have opened the same session in the meantime.
        if (pty.has(sessionId)) return { ok: true }
        return spawn()
      })
    }
  )

  // "Move here". Taken by rewriting the lease, which the instance holding it hears
  // about through its watcher. The renderer reopens on the event, by the same path
  // a session a sibling let go of comes back by, so this has no open of its own.
  ipcMain.handle(CH.sessionTake, async (_e, sessionId: string): Promise<void> => {
    if (!store.get().projects.some((p) => p.sessions.some((s) => s.id === sessionId))) return
    leases.take(sessionId)
    await new Promise((r) => setTimeout(r, HANDOVER_MS))
    emit(CH.sessionHeld, { sessionId, held: false })
  })

  ipcMain.on(CH.writeSession, (_e, sessionId: string, data: string) => pty.write(sessionId, data))
  ipcMain.on(CH.resizeSession, (_e, sessionId: string, cols: number, rows: number) =>
    pty.resize(sessionId, cols, rows)
  )
  ipcMain.on(CH.killSession, (_e, sessionId: string) => pty.kill(sessionId))

  // ---- chat sessions ------------------------------------------------------
  // Its own handler rather than a fourth branch of openSession — cols/rows are
  // meaningless for a chat — but it shares the same openGate, because a chat open
  // still costs three docker.exe launches and the burst is exactly what makes
  // `docker inspect` answer non-zero.
  ipcMain.handle(
    CH.chatOpen,
    async (_e, projectId: string, sessionId: string, retry = false): Promise<ChatOpenResult> => {
      const p = store.getProject(projectId)
      const s = p?.sessions.find((x) => x.id === sessionId)
      if (!p || !s) return { ok: false, reason: 'not-found' }
      if (!retry && chat.has(sessionId)) return chat.open(p, s)
      // A host chat touches no docker — its transcript is a file on this disk
      // and its CLI a local process — so, like everything else on the host, it
      // does not queue behind container opens at the gate. Refused here if the
      // project cannot hold a chat, as openSession refuses a type it cannot.
      if (isHostProject(p)) {
        if (!projectHolds(p, s.type)) return { ok: false, reason: 'not-found' }
        return chat.open(p, s, retry)
      }
      return openGate(() => chat.open(p, s, retry))
    }
  )

  ipcMain.handle(
    CH.chatSend,
    (
      _e,
      sessionId: string,
      text: string,
      attachments: ChatAttachment[],
      mode: ChatSendMode
    ): Promise<boolean> =>
      chat.send(sessionId, text, attachments ?? [], mode === 'interject' ? 'interject' : 'queue')
  )

  ipcMain.handle(CH.chatSendQueuedNow, (_e, sessionId: string, entryId: string): boolean =>
    chat.sendQueuedNow(sessionId, entryId)
  )

  ipcMain.handle(
    CH.chatTaskOutput,
    (_e, sessionId: string, toolUseId: string): Promise<ChatShellOutput> =>
      chat.readShellOutput(sessionId, toolUseId)
  )

  ipcMain.handle(CH.chatStopTask, (_e, sessionId: string, toolUseId: string): Promise<boolean> =>
    chat.stopShell(sessionId, toolUseId)
  )

  ipcMain.handle(CH.chatInterrupt, (_e, sessionId: string): Promise<void> =>
    chat.interrupt(sessionId)
  )

  ipcMain.handle(
    CH.chatRewind,
    (_e, sessionId: string, entryId: string): Promise<ChatRewindResult> =>
      chat.rewind(sessionId, entryId)
  )

  ipcMain.handle(
    CH.chatAnswer,
    (_e, sessionId: string, requestId: string, answer: ChatAnswer): Promise<void> =>
      chat.answer(sessionId, requestId, answer)
  )

  ipcMain.handle(CH.chatSetModel, async (_e, sessionId: string, model: string): Promise<Config> => {
    // Persisted only if the process actually took it. `Session.model` is what
    // `--model` gets at the next spawn *and* what ChatService holds a live chat to
    // (see holdModel), so writing it on a refusal would record a preference the
    // CLI has already rejected and then keep asserting it every turn. The refusal
    // is not silent either way: ChatService emits the reading that is really in
    // force, which corrects the chip the renderer painted optimistically.
    if (!(await chat.setModel(sessionId, model))) return store.get()
    return store.mutate((cfg) => {
      for (const p of cfg.projects) {
        const s = p.sessions.find((x) => x.id === sessionId)
        if (s) s.model = model || undefined
      }
      return cfg
    })
  })

  ipcMain.handle(
    CH.chatSetEffort,
    async (_e, sessionId: string, effort: ChatEffort): Promise<Config> => {
      // Persisted only if it was actually applied, the same rule the model
      // follows: `Session.effort` is what `--effort` gets at the next spawn, and
      // recording a level the process never took would put it in the header for
      // good. A chat with no process returns true — there is nothing to tell and
      // the launch flag is the whole mechanism there.
      if (!(await chat.setEffort(sessionId, effort))) return store.get()
      return store.mutate((cfg) => {
        for (const p of cfg.projects) {
          const s = p.sessions.find((x) => x.id === sessionId)
          if (s) s.effort = effort
        }
        return cfg
      })
    }
  )

  // The owning project is resolved here rather than in ChatService, which has no
  // view of config: the model list is a property of the *container's* Claude
  // Code, so it is cached and answered per project (see ChatService.listModels).
  ipcMain.handle(CH.chatModels, (_e, sessionId: string): Promise<ChatModelOption[]> => {
    const project = store.get().projects.find((p) => p.sessions.some((s) => s.id === sessionId))
    return chat.listModels(sessionId, project?.id ?? null)
  })

  ipcMain.on(CH.chatClose, (_e, sessionId: string) => chat.close(sessionId))

  // Fire-and-forget: a stale menu is a cosmetic fault and a scan that fails, is
  // throttled away or finds nothing is a no-op the composer must not wait on.
  ipcMain.on(CH.chatRefreshCommands, (_e, sessionId: string) => {
    void chat.refreshCommands(sessionId)
  })

  // Fire-and-forget for the same reason, one beat slower: the answer is a model
  // call away and arrives as a `session:renamed` push, so the menu that asked
  // for it has long since closed.
  ipcMain.on(CH.chatRetitle, (_e, sessionId: string) => chat.retitle(sessionId))

  ipcMain.handle(CH.chatBody, (_e, sessionId: string, entryId: string): string | null =>
    chat.body(sessionId, entryId)
  )

  // The picture behind an image chip. Fetched per chip rather than shipped with
  // the row, for the reason ChatChip.imageId documents: a screenshot is the
  // heaviest thing in a conversation and a row is copied on every turn update.
  ipcMain.handle(CH.chatImage, (_e, sessionId: string, imageId: string): string | null =>
    chat.image(sessionId, imageId)
  )

  ipcMain.handle(
    CH.chatEarlier,
    (
      _e,
      sessionId: string,
      mounted: number,
      firstId?: string
    ): { entries: ChatEntry[]; total: number } => chat.earlier(sessionId, mounted, firstId)
  )

  ipcMain.handle(
    CH.chatSubagent,
    (_e, sessionId: string, toolUseId: string, agentId: string | null): Promise<ChatEntry[]> =>
      chat.subagent(sessionId, toolUseId, agentId)
  )

  // The `@` typeahead's source, and the composer's routing table: a dropped file
  // under one of these becomes a container path, anything else becomes inline
  // content. Walked from the host side — nothing here touches docker.
  ipcMain.handle(CH.chatMountTree, async (_e, projectId: string): Promise<MountNode[]> => {
    const p = store.getProject(projectId)
    if (!p) return []
    // A host chat reads files where they are, so its tree is its own folder —
    // plus the shared output folder, which a host session sees in place rather
    // than at a mount — and every node's "container path" is its Windows path
    // (see MountNode). Nothing is translated, so nothing can be translated wrong.
    if (isHostProject(p)) {
      const folders = [p.basePath, store.get().sharedOutputFolder].filter((f): f is string => !!f)
      const out: MountNode[] = []
      for (const hostPath of folders) {
        out.push({
          name: hostPath.split(/[\\/]/).filter(Boolean).pop() ?? hostPath,
          hostPath,
          containerPath: hostPath,
          type: 'dir',
          children: await scanMounts(hostPath, hostPath, 0, true)
        })
      }
      return out
    }
    const roots = docker.mountTargets(p)
    const out: MountNode[] = []
    for (const { hostPath, target } of roots) {
      out.push({
        name: target.split('/').pop() ?? target,
        hostPath,
        containerPath: target,
        type: 'dir',
        children: await scanMounts(hostPath, target, 0)
      })
    }
    return out
  })

  // Bounded on both axes: this feeds a typeahead, not a file browser, and a deep
  // node_modules would otherwise cost seconds of stat() for entries nobody scrolls
  // to. The shadow volumes make those directories the container's copy anyway.
  const MOUNT_SKIP = new Set(['node_modules', '.git', '.angular', 'target', 'dist', 'out'])
  async function scanMounts(
    dir: string,
    target: string,
    depth: number,
    /** a host tree, whose nodes are addressed by their own Windows path */
    host = false
  ): Promise<MountNode[]> {
    if (depth > 5) return []
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    const out: MountNode[] = []
    for (const e of entries.slice(0, 400)) {
      if (e.name.startsWith('.') || MOUNT_SKIP.has(e.name)) continue
      const hostPath = join(dir, e.name)
      const containerPath = host ? hostPath : `${target}/${e.name}`
      if (e.isDirectory()) {
        out.push({
          name: e.name,
          hostPath,
          containerPath,
          type: 'dir',
          children: await scanMounts(hostPath, containerPath, depth + 1, host)
        })
      } else if (e.isFile()) {
        out.push({ name: e.name, hostPath, containerPath, type: 'file' })
      }
    }
    return out
  }

  // ---- transcript search --------------------------------------------------
  /**
   * "Which conversation was that in." Greps every transcript on the shared creds
   * volume (see DockerService.searchTranscripts) and maps the uuids it finds back
   * onto sessions.
   *
   * The mapping is where this stops being a grep and becomes useful, and it has
   * three cases rather than one. A uuid can be a session's *current*
   * conversation; it can be one a `/clear` retired onto
   * `previousClaudeSessionIds`, which is a real place the answer might be and the
   * only feature in the app that surfaces those at all; or it can belong to
   * nothing here — claude-box's own transcripts share this volume by design, and
   * a deleted session's conversation may still be awaiting a drain. The third
   * kind is reported rather than filtered, because "12 matches somewhere outside
   * Vivarium" is a true and useful answer, and silently dropping it would make
   * the totals lie.
   */
  ipcMain.handle(
    CH.searchTranscripts,
    async (_e, query: string, hostOnly = false, matchCase = false): Promise<TranscriptSearchResult> => {
      const term = typeof query === 'string' ? query.trim() : ''
      if (!term) return { ok: true, hits: [] }
      // A host project's conversations — its chats' and its agents' — are on
      // this disk, not on the volume, so they are searched there, and only they
      // are (see searchHostTranscripts for why the rest of `~/.claude` is not
      // this box's business).
      const hostOwned = store
        .get()
        .projects.filter((p) => isHostProject(p))
        .flatMap((p) => p.sessions)
        .flatMap((s) => [
          ...(s.claudeSessionId ? [s.claudeSessionId] : []),
          ...(s.previousClaudeSessionIds ?? [])
        ])
      const [r, h] = await Promise.all([
        hostOnly
          ? { ok: true, counts: new Map<string, number>(), snippets: new Map<string, string>(), error: undefined }
          : docker.searchTranscripts(term, matchCase),
        searchHostTranscripts(hostOwned, term, matchCase, SNIPPET_BEFORE, SNIPPET_AFTER)
      ])
      // Zero local hits is useful too. Mark partial coverage even when local
      // hits exist, so silence from a stopped daemon never looks conclusive.
      if (!r.ok && !hostOwned.length) return { ok: false, hits: [], error: r.error }
      for (const [uuid, n] of h.counts) {
        r.counts.set(uuid, n)
        const fragment = h.fragments.get(uuid)
        const snippet = fragment ? snippetOf(fragment, term, matchCase) : null
        if (snippet) r.snippets.set(uuid, snippet)
      }

      // uuid → where it lives, built once rather than searched per hit.
      const owner = new Map<
        string,
        {
          projectId: string
          projectName: string
          sessionId: string
          sessionName: string
          archived: boolean
        }
      >()
      for (const p of store.get().projects) {
        for (const s of p.sessions) {
          const base = {
            projectId: p.id,
            projectName: p.name,
            sessionId: s.id,
            sessionName: s.name
          }
          if (s.claudeSessionId) owner.set(s.claudeSessionId, { ...base, archived: false })
          for (const old of s.previousClaudeSessionIds ?? []) {
            owner.set(old, { ...base, archived: true })
          }
        }
      }

      const hits: TranscriptHit[] = []
      for (const [uuid, matches] of r.counts) {
        const own = owner.get(uuid)
        hits.push({
          uuid,
          matches,
          projectId: own?.projectId ?? null,
          projectName: own?.projectName ?? null,
          sessionId: own?.sessionId ?? null,
          sessionName: own?.sessionName ?? null,
          archived: own?.archived ?? false,
          foreign: !own,
          snippet: r.snippets.get(uuid)
        })
      }
      // Most matches first: the conversation that mentions a thing thirty times
      // is nearly always the one being looked for, and a uuid has no other order
      // worth sorting by — the file's mtime would need a second docker call.
      hits.sort((a, b) => b.matches - a.matches)
      return { ok: true, hits, ...(r.ok ? {} : { dockerUnavailable: true }) }
    }
  )

  // ---- clipboard ---------------------------------------------------------
  ipcMain.handle(CH.pasteImage, async (_e, projectId: string): Promise<string | null> =>
    pasteImage(projectId, isHostProject(store.getProject(projectId)))
  )
  // Both are promises since Electron 44. The write is fire-and-forget on a `send`
  // channel, so its rejection is caught here or it surfaces as unhandled.
  ipcMain.handle(CH.clipboardReadText, (): Promise<string> => clipboard.readText())
  ipcMain.on(CH.clipboardWriteText, (_e, text: string) => {
    clipboard.writeText(text).catch(() => {})
  })

  // ---- dialogs / window --------------------------------------------------
  // Version chip in the title bar. The runtime versions ride along because the
  // one time you want them is when writing up a bug, and they're free here.
  ipcMain.handle(
    CH.appInfo,
    (): AppInfo => ({
      version: app.getVersion(),
      instance: instanceSlot(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node
    })
  )

  // Since Electron 42 a dialog with no `defaultPath` opens in Downloads every
  // time and Windows no longer remembers where you were, so the pickers keep
  // that themselves: the parent of the last folder picked, which is where the
  // next mount usually is. Session-only — the first pick after launch starts in
  // Downloads, which is not worth a config field.
  let lastPickedFrom: string | undefined
  const pickFolders = async (multi: boolean): Promise<string[]> => {
    const res = await dialog.showOpenDialog(win, {
      defaultPath: lastPickedFrom,
      properties: multi ? ['openDirectory', 'multiSelections'] : ['openDirectory']
    })
    if (res.canceled || res.filePaths.length === 0) return []
    lastPickedFrom = dirname(res.filePaths[0])
    return res.filePaths
  }

  ipcMain.handle(
    CH.browseFolder,
    async (): Promise<string | null> => (await pickFolders(false))[0] ?? null
  )

  // Several mounts from one trip through the picker. Ctrl/Shift-click in the
  // folder list selects more than one; a cancel is an empty array rather than
  // null, so the caller's "add these" path is the only path.
  ipcMain.handle(CH.browseFolders, (): Promise<string[]> => pickFolders(true))

  // One level of directories under a base folder, for the mount picker's
  // quick-add chips — the fast way to mount four of a monorepo's six packages.
  //
  // Absolute-only by design: a relative string here would resolve against the
  // app's cwd, which is nowhere near the user's project. Dot-directories and
  // node_modules are dropped because they are never what someone is picking
  // between (and the shadow volumes make node_modules the container's copy
  // anyway) — anything unusual is still reachable by typing it or by Browse….
  // Junctions and symlinks are common in dev trees and docker binds them fine,
  // so they are stat()ed rather than skipped along with the files.
  const SUBFOLDER_SKIP = new Set(['node_modules'])
  ipcMain.handle(CH.subfolders, async (_e, basePath: string): Promise<string[]> => {
    if (typeof basePath !== 'string' || !basePath.trim() || !isAbsolute(basePath.trim())) return []
    const base = basePath.trim()
    let entries
    try {
      entries = await readdir(base, { withFileTypes: true })
    } catch {
      return [] // a half-typed path, a disconnected drive, a folder we can't read
    }
    const named = entries
      .filter((e) => !e.name.startsWith('.') && !SUBFOLDER_SKIP.has(e.name))
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .slice(0, 200)
    const dirs = await Promise.all(
      named.map(async (e) => {
        const full = join(base, e.name)
        if (e.isDirectory()) return full
        try {
          return (await stat(full)).isDirectory() ? full : null
        } catch {
          return null // a broken link
        }
      })
    )
    return dirs.filter((d): d is string => d !== null).sort((a, b) => a.localeCompare(b))
  })

  ipcMain.on(CH.windowMinimize, () => win.minimize())
  ipcMain.on(CH.windowMaximize, () => (win.isMaximized() ? win.unmaximize() : win.maximize()))
  ipcMain.on(CH.windowClose, () => win.close())

  // The renderer's theme, as a colour Chromium can paint under the document.
  // Validated rather than trusted: this arrives over IPC and goes straight into
  // a native call, and Electron throws on a string it cannot parse — which would
  // take the handler down for a value that is only ever cosmetic. #rgb, #rrggbb
  // and #rrggbbaa are the shapes `tokensFor(name).bg` can produce.
  ipcMain.on(CH.setWindowBackground, (_e, color: string) => {
    if (typeof color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(color)) win.setBackgroundColor(color)
  })

  // Confirm-on-quit: intercept every window-close path — the title-bar ✕ (which
  // routes through windowClose → win.close()), Alt+F4, and the taskbar/Aero
  // close — and ask the renderer to confirm before actually closing. The
  // renderer sends confirmQuit back once the user accepts, which flips the flag
  // and re-issues the close for real. The smoke-test harness (VIVARIUM_CDP_PORT)
  // bypasses the prompt so automated teardown isn't blocked by the modal.
  let closeConfirmed = Boolean(process.env['VIVARIUM_CDP_PORT'])
  win.on('close', (e) => {
    if (closeConfirmed) return
    e.preventDefault()
    win.webContents.send(CH.quitRequested)
  })
  ipcMain.on(CH.confirmQuit, () => {
    closeConfirmed = true
    win.close()
  })

  // ---- taskbar attention badge (agents finished / asking, with count) ----
  // The renderer draws the count disc on a canvas (main has no canvas) and
  // ships it as a data URL. The overlay mirrors the outstanding-notification
  // count — it clears when every flagged session has been viewed (count 0), and
  // focusing the window only counts as viewing the *selected* session, so the
  // number stays glanceable while working.
  // flashFrame(true) flashes until focus with no built-in duration, so a timer
  // stops it after a few seconds (Discord-style burst) — only the flashing is
  // time-limited.
  let flashTimer: ReturnType<typeof setTimeout> | null = null
  const stopFlash = (): void => {
    if (flashTimer) {
      clearTimeout(flashTimer)
      flashTimer = null
    }
    if (!win.isDestroyed()) win.flashFrame(false)
  }
  ipcMain.on(CH.setBadge, (_e, b: BadgePayload) => {
    if (win.isDestroyed()) return
    win.setOverlayIcon(
      b.dataUrl ? nativeImage.createFromDataURL(b.dataUrl) : null,
      b.count > 0 ? `${b.count} agent session${b.count === 1 ? '' : 's'} need attention` : ''
    )
    if (b.flash) {
      // Discord-style attention flash — Windows FlashWindowEx (built-in).
      win.flashFrame(true)
      if (flashTimer) clearTimeout(flashTimer)
      flashTimer = setTimeout(stopFlash, 4000)
    } else if (b.count === 0) {
      stopFlash()
    }
  })
  win.on('focus', () => {
    stopFlash() // stop flashing once the user looks at the app; the count stays
    // …the count stays for every session except the one actually on screen,
    // which has now been looked at: the renderer drops that one's flag, and with
    // it the overlay if it was the last. Sent from here rather than read off a
    // renderer 'focus' event because activation is what Windows tells main about
    // directly, and a minimized window brought back by its taskbar/start-menu
    // entry is exactly the case that has to work.
    emit(CH.windowFocused, {})
  })

  // ---- other instances ----------------------------------------------------
  // A sibling changed config.json (see ConfigStore.watch). What this process has
  // built on the old copy follows it first and the renderer adopts it after, the
  // same `config:pushed` an agent's change arrives by. The processes come first
  // because a session deleted over there is not one to leave a CLI running for:
  // its transcript is on its way out, and only this instance can close that.
  store.watch((cfg) => {
    const sessions = new Map(cfg.projects.flatMap((p) => p.sessions.map((s) => [s.id, s])))
    for (const id of new Set([...chat.liveIds(), ...pty.liveIds()])) {
      const s = sessions.get(id)
      if (s) {
        chat.adoptName(id, s.name, s.autoName)
      } else {
        chat.close(id)
        pty.kill(id)
      }
    }
    syncBridgeWatchers()
    if (cfg.sharedOutputFolder !== outputFolder) {
      docker.setSharedOutput(cfg.sharedOutputFolder)
      startOutputWatcher()
    }
    emit(CH.configPushed, cfg)
  })
}
