import React from 'react'
import { Star } from '@phosphor-icons/react/dist/csr/Star'
import { Plus, Search, TypeIcon, Close, Folder, Monitor } from './Icons'
import { useStore } from '../state/store'
import { ACCENT, THEMES, typeLabel } from '../theme'
import { isHostProject } from '@shared/projects'
import { useSessions, type SessionItem } from './useSessions'
import { Elapsed } from './Elapsed'
import { Overlay, Panel, PanelBtn } from './ui'
import { Logo } from './Logo'

const filters = ['All', 'Attention', 'Working', 'Starred'] as const
type Filter = (typeof filters)[number]

function matches(item: SessionItem, filter: Filter): boolean {
  if (filter === 'Attention') return item.attention
  if (filter === 'Working') return item.working
  if (filter === 'Starred') return item.starred
  return true
}

function SessionLine({ item }: { item: SessionItem }): React.ReactElement {
  const { session, project, branch, folder, question, tag, starred, working } = item
  const select = useStore((s) => s.select)
  const toggleStar = useStore((s) => s.toggleStar)
  const since = useStore((s) => s.agentSince[session.id])
  const color = ACCENT[session.type]
  const label = (starred ? 'Unstar ' : 'Star ') + session.name
  return (
    <li className="workspace-line">
      <button
        className="open-line"
        title={session.name + '\n' + item.detail}
        onClick={() => select(session.id)}
      >
        <span className="session-symbol" style={{ color }}>
          <TypeIcon type={session.type} size={18} />
        </span>
        <span className="session-info">
          <strong>{session.name}</strong>
          <span>
            <span className="project-short">{project.name} · </span>
            {question ?? [typeLabel(session.type), folder].filter(Boolean).join(' · ')}
          </span>
        </span>
        <span className="project-info">
          <span>{project.name}</span>
          <span>{branch || (isHostProject(project) ? 'Windows' : 'Container')}</span>
        </span>
        <span className="session-state" data-state={tag}>
          <span>{tag}</span>
          {working && since && <Elapsed since={since} />}
        </span>
      </button>
      <button
        className="star"
        title={label}
        aria-label={label}
        aria-pressed={starred}
        onClick={() => toggleStar(session.id)}
      >
        <Star size={16} weight={starred ? 'fill' : 'regular'} />
      </button>
    </li>
  )
}

// A small landscape drawn from the palette, so it works offline and changes
// with the rest of the window. Purely decorative, including the contour lines.
function Landscape(): React.ReactElement {
  return (
    <svg className="landscape" viewBox="0 0 500 164" aria-hidden="true" fill="none">
      <defs>
        <linearGradient id="fade">
          <stop stopColor="var(--fg)" stopOpacity="0" />
          <stop offset=".58" stopColor="var(--fg)" />
        </linearGradient>
        <mask id="horizon" style={{ maskType: 'alpha' }}>
          <rect width="500" height="164" fill="url(#fade)" />
        </mask>
      </defs>
      <g mask="url(#horizon)">
        <circle cx="359" cy="58" r="32" fill="var(--accent2)" opacity=".85" />
        <circle cx="359" cy="58" r="42" stroke="var(--accent2)" opacity=".3" strokeDasharray="2 5" />
        <path d="M0 113L129 43L190 79L255 34L345 91L415 55L500 92V164H0Z" fill="var(--bg)" />
        <path d="M0 113L129 43L190 79L255 34L345 91L415 55L500 92V164H0Z" fill="currentColor" opacity=".14" />
        <path d="M0 118L152 81L210 105L289 63L382 108L500 45V164H0Z" fill="currentColor" opacity=".26" />
        <path d="M0 144Q124 70 245 116T500 89V164H0Z" fill="var(--panel)" />
        <g stroke="currentColor" opacity=".42">
          {Array.from({ length: 13 }, (_, i) => (
            <path
              key={i}
              d={
                'M0 ' +
                (144 + i * 5) +
                'Q124 ' +
                (70 + i * 5) +
                ' 245 ' +
                (116 + i * 5) +
                'T500 ' +
                (89 + i * 3)
              }
            />
          ))}
        </g>
        {[255, 278, 297, 384, 409, 428, 455, 476, 493].map((x, i) => (
          <path
            key={x}
            transform={
              'translate(' +
              x +
              ' ' +
              (x < 350 ? 119 + i * 2 : 136 - (x - 384) * 0.22) +
              ') scale(' +
              (0.6 + ((i * 7) % 5) * 0.19) +
              ')'
            }
            d="M0 -46L-9 -24H-6L-14 -6H-2V2H2V-6H14L6 -24H9Z"
            fill="var(--panel)"
            stroke="currentColor"
            strokeWidth=".8"
          />
        ))}
      </g>
    </svg>
  )
}

export function Workspace(): React.ReactElement {
  const ready = useStore((s) => !!s.appInfo)
  const projects = useStore((s) => s.config.projects)
  const chooseProject = useStore((s) => s.chooseProject)
  const addProject = useStore((s) => s.openAddProject)
  const items = useSessions()
  const { filter, query, project } = useStore((s) => s.overview)
  const update = useStore((s) => s.filterOverview)
  const scope = projects.some((p) => p.id === project) ? project : ''
  const words = query.trim().toLowerCase().split(/\s+/)
  const scoped = items.filter((item) => {
    if (scope && item.project.id !== scope) return false
    if (!words[0]) return true
    const text = [item.session.name, item.detail, item.tag].join(' ').toLowerCase()
    return words.every((w) => text.includes(w))
  })
  const results = scoped.filter((item) => matches(item, filter))
  const list = React.useRef<HTMLUListElement>(null)
  const field = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => {
    const find = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.altKey || e.code !== 'KeyF' || e.isComposing || !field.current) return
      const state = useStore.getState()
      if (state.dialog || state.contextMenu || e.defaultPrevented) return
      e.preventDefault()
      field.current.select()
    }
    window.addEventListener('keydown', find)
    return () => window.removeEventListener('keydown', find)
  }, [])
  const empty = !projects.length
  if (!ready)
    return (
      <div className="workspace">
        <p className="overview" role="status">
          Loading workspace…
        </p>
      </div>
    )
  return (
    <div className="workspace">
      <div className="overview">
        <header className="welcome">
          <Landscape />
          <div>
            <h1>{empty ? 'Welcome to Vivarium' : 'Workspace'}</h1>
            <p>
              {empty
                ? 'Create a project to start a chat, agent or terminal.'
                : [
                    projects.length + (projects.length === 1 ? ' project' : ' projects'),
                    items.length + (items.length === 1 ? ' session' : ' sessions')
                  ].join('  ·  ')}
            </p>
            <button className="primary-action" onClick={chooseProject}>
              <Plus size={14} />
              {empty ? 'Add project' : 'New session'}
            </button>
          </div>
        </header>
        {empty ? (
          <div className="first-run">
            <h2>Choose where your sessions run</h2>
            <p>
              <Monitor /> <strong>Host</strong> Run Claude Code and PowerShell directly on Windows.
            </p>
            <p>
              <Folder /> <strong>Container</strong> Mount selected folders in an isolated Docker environment.
            </p>
          </div>
        ) : (
          <>
            <div className="session-controls">
              <div className="session-toolbar">
                <h2>Sessions</h2>
                <div className="filter-field">
                  <Search />
                  <input
                    ref={field}
                    aria-label="Filter sessions"
                    title="Filter sessions (Ctrl+F)"
                    spellCheck={false}
                    placeholder="Filter sessions…"
                    value={query}
                    onChange={(e) => update({ query: e.currentTarget.value })}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        update({ query: '' })
                      }
                      if (e.key === 'ArrowDown') {
                        e.preventDefault()
                        list.current?.querySelector<HTMLButtonElement>('.open-line')?.focus()
                      }
                      if (e.key === 'Enter' && results.length)
                        useStore.getState().select(results[0].session.id)
                    }}
                  />
                  {query && (
                    <PanelBtn
                      title="Clear filter"
                      onClick={() => {
                        update({ query: '' })
                        field.current?.focus()
                      }}
                    >
                      <Close />
                    </PanelBtn>
                  )}
                </div>
                <select
                  aria-label="Filter by project"
                  value={scope}
                  onChange={(e) => update({ project: e.currentTarget.value })}
                >
                  <option value="">All projects</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="session-filters" role="group" aria-label="Filter by status">
                {filters.map((f) => (
                  <button key={f} onClick={() => update({ filter: f })} aria-pressed={filter === f}>
                    {f}
                    <span>{scoped.filter((item) => matches(item, f)).length}</span>
                  </button>
                ))}
              </div>
            </div>
            <ul
              ref={list}
              className="workspace-list"
              onKeyDown={(e) => {
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
                e.preventDefault()
                const row = (e.target as HTMLElement).closest('li')
                const next = e.key === 'ArrowDown' ? row?.nextElementSibling : row?.previousElementSibling
                if (next) next.querySelector<HTMLButtonElement>('.open-line')?.focus()
                else if (e.key === 'ArrowUp') field.current?.focus()
              }}
            >
              {results.map((item) => (
                <SessionLine key={item.session.id} item={item} />
              ))}
            </ul>
            {!results.length && (
              <div className="empty-results">
                <p>
                  {!items.length
                    ? 'Create your first session above.'
                    : query || scope
                      ? 'No sessions match these filters.'
                      : filter === 'Starred'
                        ? 'Star a session from the list or its sidebar menu to keep it here.'
                        : filter === 'Attention'
                          ? 'No sessions need your attention.'
                          : 'No agents are currently working.'}
                </p>
                {items.length > 0 && (
                  <button
                    className="subtle"
                    onClick={() => update({ filter: 'All', query: '', project: '' })}
                  >
                    Show all sessions
                  </button>
                )}
              </div>
            )}
            <button className="subtle" onClick={addProject}>
              <Plus size={13} /> Add project
            </button>
          </>
        )}
      </div>
    </div>
  )
}

export function WorkspaceDialog({ appearance }: { appearance: boolean }): React.ReactElement {
  const close = useStore((s) => s.closeDialog)
  const theme = useStore((s) => s.theme)
  const setTheme = useStore((s) => s.setTheme)
  const compact = useStore((s) => s.compact)
  const setCompact = useStore((s) => s.setCompact)
  const projects = useStore((s) => s.config.projects)
  const openAddSession = useStore((s) => s.openAddSession)
  const addProject = useStore((s) => s.openAddProject)
  const [query, setQuery] = React.useState('')
  const shown = projects.filter((p) => p.name.toLowerCase().includes(query.trim().toLowerCase()))
  const title = appearance ? 'Appearance' : 'New session'
  return (
    <Overlay onClose={close} center>
      <Panel width={460}>
        <div className="workspace-dialog" role="dialog" aria-modal aria-label={title}>
          <header>
            <Logo size={24} />
            <h2>{title}</h2>
            <PanelBtn title="Close" onClick={close}>
              <Close />
            </PanelBtn>
          </header>
          {appearance ? (
            <>
              <p>
                Theme <kbd>Ctrl + Shift + T</kbd>
              </p>
              <div className="palette-options">
                {THEMES.map((t) => (
                  <button key={t.name} aria-pressed={theme === t.name} onClick={() => setTheme(t.name)}>
                    <span style={{ background: t.tokens.bg }}>
                      <i style={{ background: t.tokens.accent }} />
                      <i style={{ background: t.tokens.accent2 }} />
                      <i style={{ background: t.tokens['role-you'] }} />
                    </span>
                    {t.label}
                  </button>
                ))}
              </div>
              <p>Layout and type</p>
              <div className="palette-options">
                <button aria-pressed={!compact} onClick={() => setCompact(false)}>
                  Comfortable<small>Sans text, more space</small>
                </button>
                <button aria-pressed={compact} onClick={() => setCompact(true)}>
                  Compact<small>Mono text, tighter rows</small>
                </button>
              </div>
            </>
          ) : (
            <>
              <p>Choose a project</p>
              <div className="filter-field">
                <Search />
                <input
                  autoFocus
                  aria-label="Filter projects"
                  value={query}
                  placeholder="Find a project…"
                  onChange={(e) => setQuery(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && shown.length)
                      openAddSession(shown[0].id, e.currentTarget.getBoundingClientRect())
                  }}
                />
              </div>
              {shown.map((p) => (
                <button
                  className="choose-project"
                  key={p.id}
                  onClick={(e) => openAddSession(p.id, e.currentTarget.getBoundingClientRect())}
                >
                  {isHostProject(p) ? <Monitor /> : <Folder />}
                  <strong>{p.name}</strong>
                  <span>{isHostProject(p) ? 'Host' : 'Container'}</span>
                </button>
              ))}
              <button className="subtle" onClick={addProject}>
                <Plus /> Add project
              </button>
            </>
          )}
        </div>
      </Panel>
    </Overlay>
  )
}

const bindings = [
  [
    'Workspace',
    [
      ['Quick open', 'Ctrl Shift P'],
      ['Overview', 'Ctrl Shift H'],
      ['Previous session', 'Ctrl Tab'],
      ['Filter sessions in Overview', 'Ctrl F'],
      ['Cycle themes', 'Ctrl Shift T']
    ]
  ],
  [
    'Sidebar',
    [
      ['Move between rows', '↑ ↓'],
      ['Collapse or expand a project', '← →'],
      ['Open a session', 'Enter'],
      ['Rename a session', 'F2']
    ]
  ],
  [
    'Chat and terminal',
    [
      ['Find in the active pane', 'Ctrl F'],
      ['Zoom in, out or reset', 'Ctrl + / − / 0'],
      ['New line in chat', 'Shift Enter'],
      ['Reference a project file', '@'],
      ['Commands at the start of a draft', '/']
    ]
  ]
] as const

export function Shortcuts(): React.ReactElement {
  const close = useStore((s) => s.closeDialog)
  return (
    <Overlay onClose={close} center>
      <Panel width={450}>
        <div className="workspace-dialog" role="dialog" aria-modal aria-label="Keyboard shortcuts">
          <header>
            <Logo size={24} />
            <h2>Keyboard shortcuts</h2>
            <PanelBtn title="Close" onClick={close}>
              <Close />
            </PanelBtn>
          </header>
          {bindings.map(([title, rows]) => (
            <section key={title}>
              <p>{title}</p>
              {rows.map(([name, keys]) => (
                <div key={name} className="shortcut">
                  {name}
                  <kbd>{keys}</kbd>
                </div>
              ))}
            </section>
          ))}
        </div>
      </Panel>
    </Overlay>
  )
}
