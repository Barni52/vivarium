import React from 'react'
import { WorkflowList } from './Workflows'
import { Keyboard } from '@phosphor-icons/react/dist/csr/Keyboard'
import { Palette } from '@phosphor-icons/react/dist/csr/Palette'
import { useStore } from '../state/store'
import { CollapseAll, Plus, Search } from './Icons'
import { PanelBtn } from './ui'
import { ProjectRow } from './ProjectRow'
import { OUTPUT_MIN_SPACE } from './OutputPanel'

export function Sidebar(): React.ReactElement {
  const ready = useStore((s) => !!s.appInfo)
  const width = useStore((s) => s.sidebarWidth)
  const projects = useStore((s) => s.config.projects)
  const newestWorkflow = useStore((s) => s.config.workflows?.[0]?.id)
  const showProjects = useStore((s) => s.showProjects)
  const setProjects = useStore((s) => s.setShowProjects)
  const openSearch = useStore((s) => s.openTranscriptSearch)
  const shortcuts = useStore((s) => s.openShortcuts)
  const appearance = useStore((s) => s.openAppearance)
  const split = useStore((s) => !!s.companion)
  const openAddProject = useStore((s) => s.openAddProject)
  const setSidebarWidth = useStore((s) => s.setSidebarWidth)
  const outputOpen = useStore((s) => s.outputOpen)
  const expandAll = useStore((s) => s.expandAllProjects)
  const expanded = useStore((s) => s.expanded)
  const fold = projects.some((p) => expanded[p.id])
  const [windowWidth, setWindowWidth] = React.useState(window.innerWidth)
  React.useEffect(() => {
    const update = (): void => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  const maxWidth = Math.min(460, windowWidth - (split ? 686 : outputOpen ? OUTPUT_MIN_SPACE : 340))
  const resize = (next: number): void => setSidebarWidth(Math.min(maxWidth, next))

  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    const startX = e.clientX
    const move = (ev: MouseEvent): void => resize(Math.min(width, maxWidth) + ev.clientX - startX)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
    }
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar-switch">
        <button aria-pressed={!showProjects} onClick={() => setProjects(false)}>
          Workflows
        </button>
        <button aria-pressed={showProjects} onClick={() => setProjects(true)}>
          Projects
        </button>
      </div>
      {!showProjects ? (
        <WorkflowList key={newestWorkflow} />
      ) : (
        <>
          <header>
            <strong>Projects</strong>
            {projects.length > 0 && (
              <PanelBtn
                title={fold ? 'Collapse projects' : 'Expand projects'}
                onClick={() => expandAll(!fold)}
              >
                <CollapseAll size={15} />
              </PanelBtn>
            )}
            <PanelBtn title="Add project" onClick={openAddProject}>
              <Plus size={16} />
            </PanelBtn>
          </header>
          <div
            className="project-list"
            onKeyDown={(e) => {
              const target = e.target as HTMLElement
              if (!target.matches('[data-nav]') || e.altKey || e.ctrlKey || e.shiftKey) return
              const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-nav]'))
              const at = rows.indexOf(target)
              const next = (
                { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: rows.length - 1 } as Record<
                  string,
                  number
                >
              )[e.key]
              if (next === undefined) return
              e.preventDefault()
              rows[next]?.focus()
            }}
          >
            {projects.map((p) => (
              <ProjectRow key={p.id} project={p} />
            ))}
            {ready && !projects.length && (
              <button className="subtle" onClick={openAddProject}>
                <Plus /> Add project
              </button>
            )}
          </div>
        </>
      )}
      <footer>
        <button className="subtle" title="Search conversations" onClick={openSearch}>
          <Search size={16} />
          Search chats
        </button>
        <PanelBtn title="Keyboard shortcuts" onClick={shortcuts}>
          <Keyboard size={18} />
        </PanelBtn>
        <PanelBtn title="Appearance" onClick={appearance}>
          <Palette size={18} />
        </PanelBtn>
      </footer>
      <div
        className="sidebar-divider"
        role="separator"
        aria-label="Sidebar width"
        aria-orientation="vertical"
        tabIndex={0}
        aria-valuenow={Math.min(width, maxWidth)}
        aria-valuemin={232}
        aria-valuemax={maxWidth}
        title="Drag to resize · Double-click to reset"
        onDoubleClick={() => resize(316)}
        onMouseDown={startResize}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault()
            resize(Math.min(width, maxWidth) + (e.key === 'ArrowLeft' ? -16 : 16))
          } else if (e.key === 'Home') resize(316)
        }}
      />
    </aside>
  )
}
