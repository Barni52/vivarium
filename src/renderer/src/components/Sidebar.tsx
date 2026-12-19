import React from 'react'
import { SquaresFour } from '@phosphor-icons/react/dist/csr/SquaresFour'
import { Palette } from '@phosphor-icons/react/dist/csr/Palette'
import { Keyboard } from '@phosphor-icons/react/dist/csr/Keyboard'
import { useStore } from '../state/store'
import { leaf } from '../paths'
import { CollapseAll, Folder, Plus, Search } from './Icons'
import { PanelBtn } from './ui'
import { ProjectRow } from './ProjectRow'
import { OUTPUT_MIN_SPACE } from './OutputPanel'

export function Sidebar(): React.ReactElement {
  const ready = useStore((s) => !!s.appInfo)
  const width = useStore((s) => s.sidebarWidth)
  const projects = useStore((s) => s.config.projects)
  const openAddProject = useStore((s) => s.openAddProject)
  const setSidebarWidth = useStore((s) => s.setSidebarWidth)
  const outputFolder = useStore((s) => s.config.sharedOutputFolder)
  const outputOpen = useStore((s) => s.outputOpen)
  const toggleOutputPanel = useStore((s) => s.toggleOutputPanel)
  const home = useStore((s) => !s.selectedSessionId)
  const showOverview = useStore((s) => s.showOverview)
  const openSearch = useStore((s) => s.openTranscriptSearch)
  const appearance = useStore((s) => s.openAppearance)
  const shortcuts = useStore((s) => s.openShortcuts)
  const expandAll = useStore((s) => s.expandAllProjects)
  const expanded = useStore((s) => s.expanded)
  const unread = useStore((s) => Object.keys(s.notifications).length)
  const fold = projects.some((p) => expanded[p.id])
  const [windowWidth, setWindowWidth] = React.useState(window.innerWidth)
  React.useEffect(() => {
    const update = (): void => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  const maxWidth = Math.min(460, windowWidth - (outputOpen ? OUTPUT_MIN_SPACE : 340))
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
      <nav>
        <button
          onClick={showOverview}
          aria-current={home ? 'page' : undefined}
          title="Workspace overview (Ctrl+Shift+H)"
        >
          <SquaresFour size={17} weight={home ? 'fill' : 'regular'} /> Overview
          {unread > 0 && (
            <span className="unread" title="Unread notifications">
              {unread}
            </span>
          )}
        </button>
        <button onClick={openSearch}>
          <Search size={16} />
          Search conversations
        </button>
        <button
          onClick={toggleOutputPanel}
          aria-pressed={outputOpen}
          title={outputFolder ?? 'No output folder set'}
        >
          <Folder size={17} />
          Output
          <span className="output-label">{outputFolder ? leaf(outputFolder) : 'Not set'}</span>
        </button>
      </nav>
      <header>
        <strong>Projects</strong>
        {projects.length > 0 && (
          <PanelBtn title={fold ? 'Collapse projects' : 'Expand projects'} onClick={() => expandAll(!fold)}>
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
            { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: rows.length - 1 } as Record<string, number>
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
      <nav>
        <div className="sidebar-settings">
          <button onClick={appearance}>
            <Palette size={17} />
            Appearance
          </button>
          <button onClick={shortcuts} title="Keyboard shortcuts" aria-label="Keyboard shortcuts">
            <Keyboard size={18} />
          </button>
        </div>
      </nav>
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
        onDoubleClick={() => resize(288)}
        onMouseDown={startResize}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault()
            resize(Math.min(width, maxWidth) + (e.key === 'ArrowLeft' ? -16 : 16))
          } else if (e.key === 'Home') resize(288)
        }}
      />
    </aside>
  )
}
