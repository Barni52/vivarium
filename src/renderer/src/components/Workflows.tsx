import React from 'react'
import { SlidersHorizontal } from '@phosphor-icons/react/dist/csr/SlidersHorizontal'
import { Cube } from '@phosphor-icons/react/dist/csr/Cube'
import { Columns } from '@phosphor-icons/react/dist/csr/Columns'
import { TreeStructure } from '@phosphor-icons/react/dist/csr/TreeStructure'
import { useStore } from '../state/store'
import { groupSessions, folderKey, type Group, type Workflow, type WorkflowChange } from '@shared/workflows'
import { isHostProject } from '@shared/projects'
import { useSessions, type SessionItem } from './useSessions'
import { ACCENT } from '../theme'
import { Chevron, Close, Monitor, Plus, Search, TypeIcon } from './Icons'
import { Overlay, Panel, PanelBtn } from './ui'

export function useGroups(): Group[] {
  const projects = useStore((s) => s.config.projects)
  const workflows = useStore((s) => s.config.workflows)
  return React.useMemo(() => groupSessions(projects, workflows), [projects, workflows])
}

export function asWorkflow(group: Group): Workflow {
  return (
    group.saved ?? { id: '', name: group.name, lead: group.lead, sessions: [], projects: [], folders: [] }
  )
}

// Anchor the lead on the left. Selecting the next worker replaces only the
// right pane, even if the user was just typing in the orchestrator.
export function openMember(group: Group, id: string, compare = false): void {
  const s = useStore.getState()
  const lead = group.lead
  const left = s.focusRight ? s.companion : s.selectedSessionId
  if (
    lead &&
    lead !== id &&
    (compare || (s.companion && (left === lead || !group.members.includes(left ?? ''))))
  ) {
    s.select(id, lead)
    return
  }
  if (compare && s.selectedSessionId && s.selectedSessionId !== id) {
    s.splitWith(id)
    return
  }
  if (s.companion && !group.members.includes(left ?? '') && id !== s.companion && id !== s.selectedSessionId)
    s.endSplit()
  s.select(id)
}

function Member({ item, group }: { item: SessionItem; group: Group }): React.ReactElement {
  const { session, project, tag, question, folder } = item
  const id = session.id
  const active = useStore((s) => s.selectedSessionId === id)
  const paired = useStore((s) => s.companion === id)
  const compare = useStore((s) => !!s.selectedSessionId && s.selectedSessionId !== id)
  const canCompare = !!group.lead || compare
  const host = isHostProject(project) || session.type === 'host-shell'
  const scope = [project.name, folder].filter(Boolean).join(' / ')
  const label = group.lead ? 'View beside orchestrator' : 'Open beside current session'
  return (
    <div className="member" data-active={active} data-paired={paired} data-state={tag}>
      <button
        className="member-select"
        aria-current={active ? 'page' : undefined}
        title={[session.name, scope, project.basePath, tag, question].filter(Boolean).join('\n')}
        onClick={(e) => openMember(group, id, e.shiftKey)}
        onContextMenu={(e) => {
          e.preventDefault()
          const s = useStore.getState()
          s.openContextMenu(e.clientX, e.clientY, [
            {
              label: 'Show in Projects',
              onSelect: () => {
                s.setShowProjects(true)
                s.select(id)
              }
            },
            { label: item.starred ? 'Unstar session' : 'Star session', onSelect: () => s.toggleStar(id) },
            {
              label: 'Create workflow with this lead',
              onSelect: () =>
                s.editWorkflow({
                  id: '',
                  name: session.name,
                  lead: id,
                  projects: [],
                  folders: [],
                  sessions: []
                })
            },
            ...(canCompare ? [{ label, onSelect: () => openMember(group, id, true) }] : [])
          ])
        }}
      >
        <span className="member-glyph" style={{ color: ACCENT[session.type] }}>
          <TypeIcon type={session.type} size={15} />
        </span>
        <span className="member-name">
          <strong>{session.name}</strong>
          <small>
            {scope} · {host ? 'Host' : 'Container'}
          </small>
        </span>
        <span className="member-state" aria-label={tag}>
          {item.attention || item.working ? tag : ''}
        </span>
      </button>
      {canCompare && (
        <button
          className="member-compare"
          title={label}
          aria-label={label + ' · ' + session.name}
          onClick={() => openMember(group, id, true)}
        >
          <Columns size={16} />
        </button>
      )}
    </div>
  )
}

export function WorkflowList(): React.ReactElement {
  const groups = useGroups()
  const items = useSessions()
  const active = useStore((s) => s.selectedSessionId)
  const paired = useStore((s) => s.companion)
  const byId = new Map(items.map((item) => [item.session.id, item]))
  const [collapsed, setCollapsed] = React.useState<string[]>([])
  const edit = useStore((s) => s.editWorkflow)
  const [query, setQuery] = React.useState('')
  const words = query.toLowerCase().trim().split(/\s+/)
  let count = 0
  return (
    <>
      <div className="workflow-tools">
        <div className="filter-field">
          <Search size={14} />
          <input
            aria-label="Filter workflows"
            placeholder="Find a session…"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape') {
                e.preventDefault()
                setQuery('')
              }
              const first = e.currentTarget
                .closest('aside')
                ?.querySelector<HTMLButtonElement>('.member-select, .lead-open[data-match=true]')
              if (e.key === 'Enter') first?.click()
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                first?.focus()
              }
            }}
          />
          {query && (
            <PanelBtn title="Clear" onClick={() => setQuery('')}>
              <Close />
            </PanelBtn>
          )}
        </div>
        <PanelBtn title="New workflow" onClick={() => edit()}>
          <Plus size={16} />
        </PanelBtn>
      </div>
      <div
        className="workflow-list"
        onKeyDown={(e) => {
          if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return
          const rows = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>('.member-select, .lead-open[data-match=true]')
          )
          const i = rows.indexOf(e.target as HTMLButtonElement)
          if (i < 0) return
          e.preventDefault()
          rows[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus()
        }}
      >
        {groups.map((g) => {
          const members = g.members
            .flatMap((id) => byId.get(id) ?? [])
            .filter((item) => {
              const text = [g.name, item.session.name, item.detail, item.tag, item.project.basePath]
                .join(' ')
                .toLowerCase()
              return words.every((w) => text.includes(w))
            })
          if (!members.length && (query || !g.saved)) return null
          count++
          const folded = !query && collapsed.includes(g.id)
          const lead = byId.get(g.lead)
          const workers = members.filter((m) => m !== lead)
          const waiting = members.filter((m) => m.attention).length
          const fold = (): void => {
            setQuery('')
            setCollapsed(toggle(collapsed, g.id))
          }
          return (
            <section key={g.id} className="workflow-group">
              <div className="group-bar" data-active={active === g.lead} data-paired={paired === g.lead}>
                {lead ? (
                  <button
                    className="lead-open"
                    data-match={members.includes(lead)}
                    title={[
                      'Open lead · ' + lead.session.name,
                      lead.detail,
                      lead.project.basePath,
                      lead.tag
                    ].join('\n')}
                    aria-current={active === g.lead ? 'page' : undefined}
                    onClick={() => openMember(g, g.lead)}
                  >
                    <span className="lead-icon">
                      <TreeStructure size={16} />
                      {(lead.working || lead.attention) && (
                        <span className="member-state" data-state={lead.tag} aria-label={lead.tag} />
                      )}
                    </span>
                    <span className="lead-label">
                      <strong>{g.name}</strong>
                      <small>
                        Lead · {lead.project.name} · {isHostProject(lead.project) ? 'Host' : 'Container'}
                      </small>
                    </span>
                  </button>
                ) : (
                  <button className="group-name" onClick={fold} aria-expanded={!folded} title={g.name}>
                    <strong>{g.name}</strong>
                  </button>
                )}
                {waiting > 0 && (
                  <span className="waiting-count" title="Sessions needing attention">
                    {waiting}
                  </span>
                )}
                {g.id !== 'other' && (
                  <button
                    className="group-action group-edit"
                    title={g.saved ? 'Edit ' + g.name : 'Customize ' + g.name}
                    onClick={() => edit(asWorkflow(g))}
                  >
                    <SlidersHorizontal size={16} />
                  </button>
                )}
                {!!workers.length && (
                  <button
                    className="group-action"
                    aria-expanded={!folded}
                    title={(folded ? 'Show ' : 'Hide ') + workers.length + ' sessions'}
                    onClick={fold}
                  >
                    <Chevron size={13} style={{ transform: folded ? 'none' : 'rotate(90deg)' }} />
                  </button>
                )}
              </div>
              {!folded && (
                <div className={lead ? 'worker-list' : undefined}>
                  {workers.map((item) => (
                    <Member key={item.session.id} group={g} item={item} />
                  ))}
                </div>
              )}
              {!members.length && (
                <button className="subtle" onClick={() => edit(asWorkflow(g))}>
                  Choose sessions
                </button>
              )}
            </section>
          )
        })}
        {!count && (
          <p className="no-members">{query ? 'No matches' : 'Add a project and a session to get started.'}</p>
        )}
        {!query && items.length > 0 && (
          <button className="subtle" onClick={() => edit()}>
            <Plus size={13} />
            New workflow
          </button>
        )}
      </div>
    </>
  )
}

function toggle(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]
}

export function WorkflowEditor(): React.ReactElement {
  const projects = useStore((s) => s.config.projects)
  const states = useStore((s) => s.states)
  const workflows = useStore((s) => s.config.workflows)
  const initial = useStore((s) => s.workflowDraft)
  const selected = useStore((s) => s.selectedSessionId)
  const change = useStore((s) => s.changeWorkflow)
  const dismiss = useStore((s) => s.closeDialog)
  const [existing, setExisting] = React.useState(!!initial)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const close = (): void => {
    if (!busy) dismiss()
  }
  const save = async (operation: WorkflowChange): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await change(operation)
    } catch (e) {
      setError(
        String(e instanceof Error ? e.message : e).replace(
          /^Error invoking remote method '[^']*': (Error: )?/,
          ''
        )
      )
      setBusy(false)
    }
  }
  const [projectId, setProjectId] = React.useState(
    () => projects.find((p) => p.sessions.some((s) => s.id === selected))?.id ?? projects[0]?.id ?? ''
  )
  const project = projects.find((p) => p.id === projectId)
  const [filter, setFilter] = React.useState('')
  const options = projects.filter((p) =>
    (p.name + ' ' + p.basePath).toLowerCase().includes(filter.trim().toLowerCase())
  )
  const suggested = React.useMemo(() => {
    if (!project) return ''
    const used = new Set([...(workflows ?? []).map((w) => w.name), ...project.sessions.map((s) => s.name)])
    let n = 1
    while (used.has(project.name + ' · ' + n)) n++
    return project.name + ' · ' + n
  }, [project, workflows])
  const projectList = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    projectList.current
      ?.querySelector('input:checked')
      ?.closest('label')
      ?.scrollIntoView({ block: 'nearest' })
  }, [existing, projectId])
  const [query, setQuery] = React.useState('')
  const [draft, setDraft] = React.useState<Workflow>(
    () => initial ?? { id: '', name: '', lead: selected ?? '', sessions: [], projects: [], folders: [] }
  )
  const [remove, setRemove] = React.useState(false)
  // What is already in it comes first: with a dozen projects the members were
  // somewhere down the list. Taken once, so ticking a row does not move it.
  const [at] = React.useState(() => new Set(draft.id ? groupSessions(projects, [draft])[0].members : []))
  const ordered = React.useMemo(() => {
    const holds = (p: (typeof projects)[number]): boolean =>
      !!initial?.projects.includes(p.id) || p.sessions.some((s) => at.has(s.id))
    return [...projects.filter(holds), ...projects.filter((p) => !holds(p))].map((p) => ({
      ...p,
      sessions: [...p.sessions.filter((s) => at.has(s.id)), ...p.sessions.filter((s) => !at.has(s.id))]
    }))
  }, [projects, at, initial])
  const members = new Set(groupSessions(projects, [draft])[0].members)
  const inherited = new Set(
    groupSessions(projects, [{ ...draft, sessions: [], projects: [], folders: [] }])[0].members
  )
  const match = (...v: string[]) => v.join(' ').toLowerCase().includes(query.trim().toLowerCase())
  const commit = (): void => {
    void save({ kind: 'save', workflow: draft })
  }
  const validLead = !draft.lead || inherited.has(draft.lead)
  const canCreate = !!project && options.includes(project) && !busy
  const createLead = (): void => {
    if (canCreate) void save({ kind: 'create', projectId, name: draft.name.trim() || suggested })
  }
  return (
    <Overlay onClose={close} center>
      <Panel width={620} inset={36}>
        <div className="workflow-editor" role="dialog" aria-modal aria-label="Workflow">
          <header>
            <TreeStructure size={21} />
            <h2>{draft.id ? 'Edit workflow' : 'New workflow'}</h2>
            <PanelBtn title="Close" onClick={close}>
              <Close />
            </PanelBtn>
          </header>
          {!initial && (
            <div className="creation-mode">
              <button
                disabled={busy}
                aria-pressed={!existing}
                onClick={() => {
                  setError('')
                  setExisting(false)
                }}
              >
                New lead chat
              </button>
              <button
                disabled={busy}
                aria-pressed={existing}
                onClick={() => {
                  setError('')
                  setExisting(true)
                }}
              >
                Use existing sessions
              </button>
            </div>
          )}
          {error && (
            <div className="workflow-error" role="alert">
              {error}
            </div>
          )}
          {!existing ? (
            <>
              <div className="project-prompt">
                <strong>Where should the lead work?</strong>
                {projects.length > 5 && (
                  <div className="filter-field">
                    <Search size={14} />
                    <input
                      aria-label="Filter projects"
                      placeholder="Find project or path…"
                      value={filter}
                      onChange={(e) => {
                        const value = e.target.value
                        setFilter(value)
                        const first = projects.find((p) =>
                          (p.name + ' ' + p.basePath).toLowerCase().includes(value.trim().toLowerCase())
                        )
                        if (first) setProjectId(first.id)
                      }}
                    />
                  </div>
                )}
              </div>
              <div ref={projectList} className="lead-projects">
                {options.map((p) => {
                  const host = isHostProject(p)
                  return (
                    <label key={p.id} title={p.basePath}>
                      <input
                        type="radio"
                        name="lead-project"
                        checked={projectId === p.id}
                        onChange={() => setProjectId(p.id)}
                      />
                      {host ? <Monitor size={18} /> : <Cube size={18} />}
                      <span>
                        <strong>{p.name}</strong>
                        <small>{p.basePath || 'Default folder'}</small>
                      </span>
                      <small>{host ? 'Host' : states[p.id]?.running ? 'Container' : 'Stopped'}</small>
                    </label>
                  )
                })}
                {!options.length &&
                  (projects.length ? (
                    <p>No matching project</p>
                  ) : (
                    <button className="subtle" onClick={() => useStore.getState().openAddProject()}>
                      <Plus size={14} />
                      Add project
                    </button>
                  ))}
              </div>
              <div className="workflow-fields">
                <label>
                  Workflow name
                  <input
                    autoFocus
                    value={draft.name}
                    placeholder={suggested}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.repeat) createLead()
                    }}
                  />
                </label>
              </div>
              <div className="lead-note">
                <p>
                  Start with one lead chat. Give it your task and it can create workers across projects
                  through Vivarium MCP. They join this workflow automatically.
                  {project && !isHostProject(project) && !states[project.id]?.running && (
                    <strong> Start the container after creation to begin chatting.</strong>
                  )}
                </p>
              </div>
              <footer>
                <button className="subtle" onClick={close}>
                  Cancel
                </button>
                <button className="primary-action" disabled={!canCreate} onClick={createLead}>
                  {busy ? 'Creating…' : 'Create lead chat'}
                </button>
              </footer>
            </>
          ) : (
            <>
              <p>Group sessions for navigation. Each keeps its own project, mounts and permissions.</p>
              <div className="workflow-fields">
                <label>
                  Name
                  <input
                    autoFocus
                    placeholder="e.g. MCP release"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
                  />
                </label>
                <label>
                  Orchestrator
                  <select
                    value={draft.lead}
                    onChange={(e) => setDraft({ ...draft, lead: e.currentTarget.value })}
                  >
                    <option value="">No lead</option>
                    {!validLead && <option value={draft.lead}>Session removed</option>}
                    {projects.map((p) => (
                      <optgroup key={p.id} label={p.name}>
                        {p.sessions.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} · {p.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
              </div>
              <p>
                The lead’s child chats join automatically. Include whole projects or folders to follow future
                sessions, or pick individual sessions below.
              </p>
              <div className="filter-field">
                <Search />
                <input
                  placeholder="Filter by session, project, folder or path"
                  aria-label="Filter membership"
                  value={query}
                  onChange={(e) => setQuery(e.currentTarget.value)}
                />
              </div>
              <div className="membership">
                {ordered.map((p) => {
                  const whole = draft.projects.includes(p.id)
                  const projectMatch = match(p.name, p.basePath)
                  const folders = (p.folders ?? []).filter((f) => projectMatch || match(f.name))
                  const sessions = p.sessions.filter(
                    (s) =>
                      projectMatch || match(s.name, p.folders?.find((f) => f.id === s.folderId)?.name ?? '')
                  )
                  if (!projectMatch && !folders.length && !sessions.length) return null
                  return (
                    <section key={p.id}>
                      <label title={p.basePath}>
                        <input
                          type="checkbox"
                          checked={whole}
                          onChange={() => setDraft({ ...draft, projects: toggle(draft.projects, p.id) })}
                        />
                        <strong>{p.name}</strong>
                        <small>
                          {isHostProject(p) ? 'Host' : 'Container'} · {p.basePath}
                        </small>
                      </label>
                      {folders.map((f) => {
                        const key = folderKey(p.id, f.id)
                        return (
                          <label key={key}>
                            <input
                              type="checkbox"
                              disabled={whole}
                              checked={whole || draft.folders.includes(key)}
                              onChange={() => setDraft({ ...draft, folders: toggle(draft.folders, key) })}
                            />
                            Folder · {f.name}
                          </label>
                        )
                      })}
                      {sessions.map((s) => {
                        const viaFolder =
                          s.folderId &&
                          p.folders?.some((f) => f.id === s.folderId) &&
                          draft.folders.includes(folderKey(p.id, s.folderId))
                        return (
                          <label key={s.id}>
                            <input
                              type="checkbox"
                              checked={members.has(s.id)}
                              disabled={whole || !!viaFolder || inherited.has(s.id)}
                              onChange={() => setDraft({ ...draft, sessions: toggle(draft.sessions, s.id) })}
                            />
                            <TypeIcon type={s.type} color={ACCENT[s.type]} />
                            {s.name}
                            <small>
                              {draft.lead === s.id
                                ? 'Lead'
                                : inherited.has(s.id)
                                  ? 'From lead'
                                  : p.folders?.find((f) => f.id === s.folderId)?.name}
                            </small>
                          </label>
                        )
                      })}
                    </section>
                  )
                })}
              </div>
              <footer>
                {draft.id && (
                  <button
                    className="subtle"
                    title="Remove grouping only. All sessions stay in their projects."
                    disabled={busy}
                    onClick={() => (remove ? void save({ kind: 'remove', id: draft.id }) : setRemove(true))}
                  >
                    {remove ? 'Confirm ungroup' : 'Ungroup'}
                  </button>
                )}
                <span>{members.size === 1 ? '1 session' : `${members.size} sessions`}</span>
                <button
                  className="primary-action"
                  disabled={
                    busy ||
                    !draft.name.trim() ||
                    !validLead ||
                    (!members.size && !draft.projects.length && !draft.folders.length)
                  }
                  onClick={commit}
                >
                  Save workflow
                </button>
              </footer>
            </>
          )}
        </div>
      </Panel>
    </Overlay>
  )
}

// Sample the already loaded history on Overview only. Streaming tokens should
// never cause a rescan of every other chat in the workspace.
type Handoff = { id: string; from: string; to: string; at: number; text: string }
const handoffCache = new WeakMap<object, { to: string; events: Handoff[] }>()
function recentHandoffs(): Handoff[] {
  const rows: Handoff[] = []
  for (const [to, chat] of Object.entries(useStore.getState().chats)) {
    const cached = handoffCache.get(chat.entries)
    if (cached?.to === to) {
      rows.push(...cached.events)
      continue
    }
    const events: Handoff[] = []
    for (let i = chat.entries.length - 1; i >= 0 && events.length < 5; i--) {
      const e = chat.entries[i]
      if (e.kind !== 'text' || e.role !== 'you' || !e.relay || e.queued) continue
      events.push({ id: to + ':' + e.id, from: e.relay.chat, to, at: e.at, text: e.md.slice(0, 320) })
    }
    handoffCache.set(chat.entries, { to, events })
    rows.push(...events)
  }
  return rows.sort((a, b) => b.at - a.at)
}

export function WorkflowCards({
  groups,
  byId
}: {
  groups: Group[]
  byId: Map<string, SessionItem>
}): React.ReactElement {
  const [handoffs, setHandoffs] = React.useState(recentHandoffs)
  const filtered = useStore(
    (s) => !!s.overview.query.trim() || !!s.overview.project || s.overview.filter !== 'All'
  )
  const [expanded, setExpanded] = React.useState<string[]>([])
  const edit = useStore((s) => s.editWorkflow)
  const all = useStore((s) => s.config.projects)
  const names = React.useMemo(
    () => new Map(all.flatMap((p) => p.sessions.map((s) => [s.id, s.name] as const))),
    [all]
  )
  const toggleStar = useStore((s) => s.toggleStar)
  React.useEffect(() => {
    const timer = setInterval(() => {
      const latest = recentHandoffs()
      setHandoffs((old) =>
        old.length === latest.length &&
        latest.every(
          (x, i) =>
            old[i].id === x.id && old[i].at === x.at && old[i].text === x.text && old[i].from === x.from
        )
          ? old
          : latest
      )
    }, 2500)
    return () => clearInterval(timer)
  }, [])
  return (
    <>
      {groups.map((g, index) => {
        const rows = g.members.flatMap((id) => byId.get(id) ?? [])
        const ids = new Set(g.members)
        const messages = handoffs
          .filter((h) => byId.has(h.to) && ids.has(h.to) && ids.has(h.from))
          .slice(0, 4)
        const showAll = filtered || !messages.length || expanded.includes(g.id)
        const important = rows.filter((item) => item.session.id === g.lead || item.attention || item.working)
        const lead = byId.get(g.lead)
        const visible = (showAll ? rows : important).filter((item) => item !== lead)
        const working = rows.filter((r) => r.working).length
        const flagged = rows.filter((r) => r.attention).length
        const counts =
          [working && working + ' working', flagged && flagged + ' flagged'].filter(Boolean).join(' · ') ||
          (rows.length === 1 ? '1 session' : rows.length + ' sessions')
        return (
          <section key={g.id} className="activity-card" data-tone={index % 4}>
            <header className={lead ? 'workspace-line lead-summary' : undefined}>
              {g.lead ? (
                <button
                  className={lead ? 'open-line go-lead' : 'go-lead'}
                  title={['Open lead · ' + names.get(g.lead), lead?.detail, counts]
                    .filter(Boolean)
                    .join('\n')}
                  onClick={() => openMember(g, g.lead)}
                >
                  <TreeStructure size={17} />
                  <span className="session-info">
                    <strong>{g.name}</strong>
                    <span>
                      {lead?.question ??
                        [lead && 'Lead · ' + lead.project.name, counts].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  {lead && (
                    <span className="session-state" data-state={lead.tag}>
                      {lead.tag}
                    </span>
                  )}
                </button>
              ) : (
                <>
                  <TreeStructure size={18} />
                  <strong>{g.name}</strong>
                  <small>{counts}</small>
                </>
              )}
              {lead && (
                <button
                  className="star"
                  title={(lead.starred ? 'Unstar ' : 'Star ') + lead.session.name}
                  aria-pressed={lead.starred}
                  onClick={() => toggleStar(g.lead)}
                >
                  {lead.starred ? '★' : '☆'}
                </button>
              )}
              {g.id !== 'other' && (
                <PanelBtn title={'Configure ' + g.name} onClick={() => edit(asWorkflow(g))}>
                  <SlidersHorizontal size={16} />
                </PanelBtn>
              )}
            </header>
            <ul>
              {visible.map((item) => (
                <li className="workspace-line" key={item.session.id}>
                  <button
                    className="open-line"
                    title={item.detail}
                    onClick={(e) => openMember(g, item.session.id, e.shiftKey)}
                  >
                    <TypeIcon type={item.session.type} color={ACCENT[item.session.type]} />
                    <span className="session-info">
                      <strong>{item.session.name}</strong>
                      <span>
                        {item.question ??
                          [item.project.name, item.branch || item.folder].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    <span className="session-state" data-state={item.tag}>
                      <span>{item.tag}</span>
                    </span>
                  </button>
                  <button
                    className="star"
                    title={(item.starred ? 'Unstar ' : 'Star ') + item.session.name}
                    aria-pressed={item.starred}
                    onClick={() => toggleStar(item.session.id)}
                  >
                    {item.starred ? '★' : '☆'}
                  </button>
                </li>
              ))}
            </ul>
            {!filtered && messages.length > 0 && rows.length > important.length && (
              <button className="fold-idle" onClick={() => setExpanded(toggle(expanded, g.id))}>
                {showAll
                  ? 'Hide other sessions'
                  : 'Show ' +
                    (rows.length - important.length) +
                    ' other ' +
                    (rows.length - important.length === 1 ? 'session' : 'sessions')}
              </button>
            )}
            {messages.length > 0 && (
              <div className="handoffs">
                <h4>Recent handoffs</h4>
                {messages.map((h) => (
                  <button
                    key={h.id}
                    title="Open sender and recipient side by side"
                    onClick={() => useStore.getState().select(h.to, h.from)}
                  >
                    <span>
                      <strong>
                        {names.get(h.from)} → {names.get(h.to)}
                      </strong>
                      <time>
                        {new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </time>
                    </span>
                    <small>{h.text}</small>
                  </button>
                ))}
              </div>
            )}
          </section>
        )
      })}
    </>
  )
}
