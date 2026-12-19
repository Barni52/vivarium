import React from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { OutputNode } from '@shared/types'
import { useStore } from '../../state/store'
import { ACCENT, typeLabel } from '../../theme'
import { FileIcon } from '../FileIcon'
import { Gear, Search, TypeIcon } from '../Icons'
import { Overlay, Panel } from '../ui'

const scopes = ['All', 'Attention', 'Output', 'Actions'] as const
type Scope = (typeof scopes)[number]

interface Item {
  id: string
  name: string
  detail: string
  tag: string
  icon: React.ReactNode
  scope: Scope
  run: () => void
}

function outputItems(tree: OutputNode[], dir = ''): Item[] {
  return tree.flatMap((node) => {
    if (node.type === 'dir') return outputItems(node.children ?? [], dir + node.name + '/')
    return [
      {
        id: node.path,
        name: node.name,
        detail: dir || '/',
        tag: 'Output',
        icon: <FileIcon name={node.name} />,
        scope: 'Output' as const,
        run: () => useStore.getState().previewOutput(node.path)
      }
    ]
  })
}

function action(name: string, run: () => void, detail = 'Vivarium'): Item {
  return { id: name + ':' + detail, name, detail, tag: 'Action', icon: <Gear />, scope: 'Actions', run }
}

function useItems(): Item[] {
  const projects = useStore((s) => s.config.projects)
  const tree = useStore((s) => s.outputTree)
  const files = React.useMemo(() => outputItems(tree), [tree])
  const active = useStore((s) => s.selectedSessionId)
  const recent = useStore((s) => s.recentSessions)
  const branches = useStore((s) => s.branches)
  const live = useStore((s) => s.live)
  const activity = useStore((s) => s.activity)
  const notifications = useStore((s) => s.notifications)
  const elsewhere = useStore((s) => s.elsewhere)
  // Question lists are stable between changes. Reading chats as a whole
  // would rebuild and sort this menu on every streamed token.
  const questions = useStore(
    useShallow((s) => Object.fromEntries(Object.entries(s.chats).map(([id, chat]) => [id, chat.questions])))
  )
  return React.useMemo(() => {
    const s = useStore.getState()
    const sessions = projects.flatMap((project) =>
      project.sessions.map((session) => {
        const { id, name, type, folderId } = session
        const folder = project.folders?.find((f) => f.id === folderId)?.name
        const question = questions[id]?.[0]
        const waiting =
          question || notifications[id] === 'question' || (live[id] && activity[id] === 'waiting')
        const working = live[id] && activity[id] === 'working'
        let tag = live[id] ? 'Live' : ''
        if (waiting) tag = 'Question'
        else if (notifications[id]) tag = 'Finished'
        else if (working) tag = 'Working'
        else if (elsewhere[id]) tag = 'Other window'
        else if (active === id) tag = 'Selected'
        // After outstanding questions and completions, show the previous
        // session first so reopening the launcher can take you straight back.
        const index = recent.indexOf(id)
        let rank = index < 0 ? recent.length : index
        if (active === id) rank = recent.length + 1
        if (notifications[id]) rank = -1
        if (waiting) rank = -2
        const detail = [project.name, folder, branches[project.id], typeLabel(type), question?.text]
          .filter(Boolean)
          .join('  ·  ')
        return {
          id,
          name,
          detail,
          tag,
          rank,
          scope: (waiting || notifications[id] ? 'Attention' : 'All') as Scope,
          icon: <TypeIcon type={type} color={ACCENT[type]} />,
          run: () => s.select(id)
        }
      })
    )
    sessions.sort((a, b) => a.rank - b.rank)
    return [
      ...sessions,
      action('Search conversations', s.openTranscriptSearch, 'Full transcript search'),
      action('Toggle output panel', s.toggleOutputPanel),
      action('Toggle sidebar', s.toggleSidebar),
      action('Cycle theme', s.cycleTheme, 'Ctrl + Shift + T'),
      action('Add project', s.openAddProject),
      action('Docker volumes', s.openVolumes),
      action('Claude Code versions', s.openClaudeUpdate),
      ...projects.map((p) => ({
        ...action('Project settings', () => s.openSettings(p.id), p.name),
        id: 'settings:' + p.id
      })),
      ...files
    ]
  }, [projects, active, recent, branches, live, activity, notifications, elsewhere, questions, files])
}

const clip: React.CSSProperties = { whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }
// Two single-line labels per result. The output tree alone can contain
// 4,000 files, so only mount the viewport and a few rows on either side.
const ROW = 52
const HEIGHT = 370

export function Launcher(): React.ReactElement {
  const close = useStore((s) => s.closeDialog)
  const items = useItems()
  const [query, setQuery] = React.useState('')
  const [scope, setScope] = React.useState<Scope>('All')
  const [picked, setPicked] = React.useState<string | null>(null)
  const input = React.useRef<HTMLInputElement>(null)
  const list = React.useRef<HTMLDivElement>(null)
  const [offset, setOffset] = React.useState(0)
  const matches = React.useMemo(() => {
    const words = query.toLowerCase().trim().split(/\s+/)
    const rows = items.filter((row) => {
      if (scope !== 'All' && scope !== row.scope) return false
      if (!words[0]) return true
      const text = [row.name, row.detail, row.tag].join(' ').toLowerCase()
      return words.every((word) => text.includes(word))
    })
    // Keep attention and recency order within each tier.
    if (words[0]) {
      const prefix = (row: Item): number => Number(row.name.toLowerCase().startsWith(words[0]))
      rows.sort((a, b) => prefix(b) - prefix(a))
    }
    return rows
  }, [items, scope, query])
  // Bind a deliberate choice to its id: an agent finishing or a new file
  // landing between ArrowDown and Enter must not move a different row under it.
  const at = Math.max(
    0,
    matches.findIndex((row) => row.id === picked)
  )
  const selected = matches[at]
  React.useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const y = at * ROW
    if (y < el.scrollTop) el.scrollTop = y
    else if (y + ROW > el.scrollTop + el.clientHeight) el.scrollTop = y + ROW - el.clientHeight
    setOffset(Math.floor(el.scrollTop / ROW))
  }, [at, query, scope])
  const first = Math.max(0, Math.min(offset, matches.length - 1) - 5)
  const visible = matches.slice(first, first + Math.ceil(HEIGHT / ROW) + 10)

  const chooseScope = (next: Scope): void => {
    setScope(next)
    setPicked(null)
    input.current?.focus()
  }
  const open = (item: Item): void => {
    close()
    item.run()
  }

  return (
    <Overlay onClose={close}>
      <Panel width={600}>
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Quick open"
          style={{ display: 'flex', flexDirection: 'column', minHeight: 0, fontSize: 12 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', padding: '15px 18px 10px', gap: 12 }}>
            <Search size={17} color="var(--accent2)" />
            <input
              ref={input}
              autoFocus
              spellCheck={false}
              role="combobox"
              aria-expanded
              aria-label="Quick open"
              aria-controls="quick-list"
              aria-activedescendant={
                selected && at >= first && at < first + visible.length ? 'quick-' + at : undefined
              }
              placeholder="Session, project, branch, output file or action…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setPicked(null)
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Tab') {
                  e.preventDefault()
                  chooseScope(
                    scopes[(scopes.indexOf(scope) + (e.shiftKey ? -1 : 1) + scopes.length) % scopes.length]
                  )
                } else if (e.key === 'Enter' && selected) {
                  e.preventDefault()
                  open(selected)
                } else if (matches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                  e.preventDefault()
                  const next = (at + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length
                  setPicked(matches[next].id)
                }
              }}
              style={{
                flex: 1,
                color: 'var(--fg)',
                border: 0,
                background: 'transparent',
                fontSize: 15,
                boxShadow: 'none'
              }}
            />
            <span role="status" style={{ color: 'var(--dim)' }}>
              {matches.length} results
            </span>
          </div>
          <div
            style={{
              display: 'flex',
              gap: 4,
              padding: '2px 14px 10px',
              borderBottom: '1px solid var(--border)'
            }}
          >
            {scopes.map((value) => (
              <button
                key={value}
                tabIndex={-1}
                aria-pressed={scope === value}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => chooseScope(value)}
                style={{
                  background: scope === value ? 'var(--sel)' : 'transparent',
                  border: 0,
                  cursor: 'pointer',
                  padding: '4px 9px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 12,
                  color: scope === value ? 'var(--fg)' : 'var(--muted)'
                }}
              >
                {value}
                {value === 'Attention' && '  ' + items.filter((i) => i.scope === value).length}
              </button>
            ))}
          </div>
          <div
            role="listbox"
            id="quick-list"
            ref={list}
            style={{ maxHeight: HEIGHT, overflowY: 'auto', padding: '0 5px', overflowAnchor: 'none' }}
            onScroll={(e) => setOffset(Math.floor(e.currentTarget.scrollTop / ROW))}
          >
            <div style={{ height: matches.length * ROW, position: 'relative' }}>
              {visible.map((row, index) => {
                const i = first + index
                return (
                  <div
                    key={row.id}
                    role="option"
                    aria-selected={at === i}
                    id={'quick-' + i}
                    aria-setsize={matches.length}
                    aria-posinset={i + 1}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => open(row)}
                    title={row.name + '\n' + row.detail}
                    className="quick-option"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 12,
                      cursor: 'pointer',
                      padding: '7px 12px',
                      borderRadius: 'var(--radius-sm)',
                      position: 'absolute',
                      top: i * ROW,
                      left: 0,
                      right: 0,
                      height: ROW,
                      ...(at === i
                        ? { background: 'var(--sel)', boxShadow: 'inset 2px 0 var(--accent)' }
                        : {})
                    }}
                  >
                    {row.icon}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ ...clip, fontSize: 13, fontWeight: 500 }}>{row.name}</div>
                      <div style={{ ...clip, color: 'var(--muted)', fontSize: 11.5 }}>{row.detail}</div>
                    </div>
                    <span
                      style={{
                        fontSize: 11.5,
                        color: row.scope === 'Attention' ? 'var(--accent2)' : 'var(--dim)'
                      }}
                    >
                      {row.tag}
                    </span>
                  </div>
                )
              })}
            </div>
            {!selected && (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--muted)' }}>
                {scope === 'Attention' && !query ? 'Nothing waiting for you.' : 'No matches in this view.'}
              </div>
            )}
          </div>
          <div
            style={{
              borderTop: '1px solid var(--border)',
              color: 'var(--muted)',
              padding: '10px 18px',
              display: 'flex',
              gap: 20
            }}
          >
            <span>↑ ↓ Navigate</span>
            <span>Tab Filter</span>
            <span>Enter Open</span>
            <span>Esc Close</span>
          </div>
        </div>
      </Panel>
    </Overlay>
  )
}
