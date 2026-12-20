import React from 'react'
import { Columns } from '@phosphor-icons/react/dist/csr/Columns'
import { Flyout } from './Flyout'
import { useStore } from '../state/store'
import { ACCENT } from '../theme'
import { TypeIcon } from './Icons'

export function SplitControl(): React.ReactElement | null {
  const selected = useStore((s) => s.selectedSessionId)
  const companion = useStore((s) => s.companion)
  const end = useStore((s) => s.endSplit)
  const [anchor, setAnchor] = React.useState<HTMLButtonElement | null>(null)
  const projects = useStore((s) => s.config.projects)
  const recent = useStore((s) => s.recentSessions)
  const others = React.useMemo(() => {
    const rank = new Map(recent.map((id, i) => [id, i]))
    return projects
      .flatMap((project) => project.sessions.map((session) => ({ session, project })))
      .filter((x) => x.session.id !== selected)
      .sort((a, b) => (rank.get(a.session.id) ?? Infinity) - (rank.get(b.session.id) ?? Infinity))
  }, [selected, projects, recent])
  const [query, setQuery] = React.useState('')
  const shown = others.filter(({ project, session }) =>
    (project.name + ' ' + session.name).toLowerCase().includes(query.trim().toLowerCase())
  )
  const pick = (id: string): void => {
    setAnchor(null)
    useStore.getState().splitWith(id)
  }
  if (!selected || !others.length) return null
  return (
    <>
      <button
        title={companion ? 'End split' : 'Split view'}
        aria-pressed={!!companion}
        onClick={(e) => {
          if (companion) end()
          else {
            setQuery('')
            setAnchor(e.currentTarget)
          }
        }}
      >
        <Columns size={19} weight={companion ? 'fill' : 'regular'} />
      </button>
      {anchor && (
        <Flyout label="Split view" anchor={anchor} close={() => setAnchor(null)}>
          <h3>Open beside this session</h3>
          <input
            className="split-search"
            autoFocus
            aria-label="Find a session"
            placeholder="Find a session…"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && shown.length) pick(shown[0].session.id)
            }}
          />
          <div className="split-items">
            {shown.map(({ project, session }) => (
              <button key={session.id} className="model-line" onClick={() => pick(session.id)}>
                <TypeIcon type={session.type} color={ACCENT[session.type]} />
                <span>{session.name}</span>
                <small>{project.name}</small>
              </button>
            ))}
            {!shown.length && <p>No matching sessions</p>}
          </div>
        </Flyout>
      )}
    </>
  )
}
