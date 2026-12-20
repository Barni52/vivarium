import type { Project } from './types'

// Shared by the UI and MCP. Never move a session, modify a mount or send messages
// to establish membership. IDs survive renames and do not depend on host paths.
export interface Workflow {
  id: string
  name: string
  lead: string
  sessions: string[]
  projects: string[]
  folders: string[]
}

export type WorkflowChange =
  | { kind: 'create'; projectId: string; name: string }
  | { kind: 'save'; workflow: Workflow }
  | { kind: 'remove'; id: string }
  | { kind: 'import'; workflows: Workflow[] }

export interface Group {
  id: string
  name: string
  lead: string
  members: string[]
  saved?: Workflow
}

export function readWorkflows(value: unknown): Workflow[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  return value.filter((w): w is Workflow => {
    if (
      !w ||
      typeof w.id !== 'string' ||
      !w.id ||
      ids.has(w.id) ||
      typeof w.name !== 'string' ||
      typeof w.lead !== 'string'
    )
      return false
    if (w.id === 'other' || w.id.startsWith('auto:')) return false
    if (
      ![w.sessions, w.projects, w.folders].every(
        (a) => Array.isArray(a) && a.every((x) => typeof x === 'string')
      )
    )
      return false
    ids.add(w.id)
    return true
  })
}

export const folderKey = (project: string, folder: string): string => JSON.stringify([project, folder])

export function groupSessions(projects: Project[], workflows: Workflow[] = []): Group[] {
  const rows = projects.flatMap((p) => p.sessions.map((s) => ({ p, s })))
  const byId = new Map(rows.map(({ s }) => [s.id, s]))
  const children = new Map<string, string[]>()
  for (const { s } of rows) {
    if (!s.createdBy || !byId.has(s.createdBy) || s.createdBy === s.id) continue
    if (!children.has(s.createdBy)) children.set(s.createdBy, [])
    children.get(s.createdBy)!.push(s.id)
  }
  // Breadth first, so direct reports stay together. Guard against cycles and
  // dangling creators in a hand-edited config.
  const family = (id: string): Set<string> => {
    const found = new Set<string>()
    if (byId.has(id)) found.add(id)
    for (const parent of found) for (const child of children.get(parent) ?? []) found.add(child)
    return found
  }
  const groups: Group[] = []
  const claimed = new Set<string>()
  const add = (g: Group): void => {
    groups.push(g)
    for (const id of g.members) claimed.add(id)
  }
  for (const w of workflows) {
    const members = family(w.lead)
    for (const id of w.sessions) if (byId.has(id)) members.add(id)
    for (const { p, s } of rows) {
      if (
        w.projects.includes(p.id) ||
        (s.folderId &&
          p.folders?.some((f) => f.id === s.folderId) &&
          w.folders.includes(folderKey(p.id, s.folderId)))
      )
        members.add(s.id)
    }
    add({ id: w.id, name: w.name, lead: byId.has(w.lead) ? w.lead : '', members: [...members], saved: w })
  }
  // Shared workers may be intentionally included in several saved workflows.
  // Never infer a relationship from adjacent paths, matching names or a message.
  // A saved project can contain another independent orchestrator. Keep its
  // family visible even when the project is also used as a broad filter.
  const leads = new Set(workflows.map((w) => w.lead))
  for (const { s } of rows) {
    if (leads.has(s.id) || !children.has(s.id) || (s.createdBy && byId.has(s.createdBy))) continue
    add({ id: 'auto:' + s.id, name: s.name, lead: s.id, members: [...family(s.id)] })
  }
  const rest = rows.map(({ s }) => s.id).filter((id) => !claimed.has(id))
  if (rest.length)
    add({ id: 'other', name: groups.length ? 'Other sessions' : 'All sessions', lead: '', members: rest })
  return groups
}
