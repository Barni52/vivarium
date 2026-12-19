import React from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Project, Session } from '@shared/types'
import { isHostProject } from '@shared/projects'
import { useStore } from '../state/store'
import { typeLabel } from '../theme'

export interface SessionItem {
  session: Session
  project: Project
  detail: string
  question?: string
  folder?: string
  branch?: string | null
  starred: boolean
  attention: boolean
  working: boolean
  tag: string
  rank: number
}

// One index for Overview and Quick open. Subscribe only while one is mounted,
// and use stable question arrays so streaming tokens never sort the list.
export function useSessions(): SessionItem[] {
  const projects = useStore((s) => s.config.projects)
  const active = useStore((s) => s.selectedSessionId)
  const recent = useStore((s) => s.recentSessions)
  const stars = useStore((s) => s.starred)
  const branches = useStore((s) => s.branches)
  const states = useStore((s) => s.states)
  const live = useStore((s) => s.live)
  const activity = useStore((s) => s.activity)
  const notifications = useStore((s) => s.notifications)
  const elsewhere = useStore((s) => s.elsewhere)
  const questions = useStore(
    useShallow((s) => Object.fromEntries(Object.entries(s.chats).map(([id, chat]) => [id, chat.questions])))
  )
  return React.useMemo(() => {
    const pinned = new Set(stars)
    const items = projects.flatMap((project) =>
      project.sessions.map((session) => {
        const { id, type, folderId } = session
        const folder = project.folders?.find((f) => f.id === folderId)?.name
        const branch = branches[project.id]
        const question = questions[id]?.[0]?.text
        const waiting =
          questions[id]?.length ||
          notifications[id] === 'question' ||
          (live[id] && activity[id] === 'waiting')
        const working = !!live[id] && activity[id] === 'working'
        const stopped = !isHostProject(project) && type !== 'host-shell' && !states[project.id]?.running
        const starred = pinned.has(id)
        let tag = live[id] ? 'Live' : stopped ? 'Stopped' : 'Offline'
        if (waiting) tag = 'Question'
        else if (notifications[id]) tag = 'Finished'
        else if (working) tag = 'Working'
        else if (elsewhere[id]) tag = 'Other window'
        else if (live[id] && (type === 'agent' || type === 'chat')) tag = 'Idle'

        // Keep recency order inside each priority group.
        const index = recent.indexOf(id)
        const priority = waiting ? 0 : notifications[id] ? 1 : starred ? 2 : 3
        const recency = active === id ? recent.length + 1 : index < 0 ? recent.length : index
        const rank = priority * (recent.length + 2) + recency
        const detail = [project.name, folder, branch, typeLabel(type), question].filter(Boolean).join('  ·  ')
        return {
          session,
          project,
          branch,
          folder,
          question,
          detail,
          rank,
          starred,
          working,
          tag,
          attention: !!(waiting || notifications[id])
        }
      })
    )
    return items.sort((a, b) => a.rank - b.rank)
  }, [projects, active, recent, stars, branches, states, live, activity, notifications, elsewhere, questions])
}
