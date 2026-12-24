import { readFileSync, statSync } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import { join, resolve, relative, isAbsolute, sep } from 'path'
import { execFile } from 'child_process'
import { DEFAULT_DIFF_BASE, isDiffBase } from '@shared/projects'
import type { Config, DiffRefs, DiffResult, DiffStats, Project } from '@shared/types'

// Resolve the current git branch for a working directory by reading .git/HEAD
// directly — no git binary required. Handles the common cases: a normal repo,
// a worktree/submodule (.git is a file pointing at the real gitdir), and a
// detached HEAD (returns a short commit hash).
export function gitBranch(basePath: string): string | null {
  if (!basePath) return null
  try {
    let gitDir = join(basePath, '.git')
    const st = statSync(gitDir)
    if (st.isFile()) {
      const m = readFileSync(gitDir, 'utf8').match(/gitdir:\s*(.+)/)
      if (!m) return null
      gitDir = resolve(basePath, m[1].trim())
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/)
    if (ref) return ref[1]
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7) // detached HEAD
    return null
  } catch {
    return null
  }
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Run a git command in `cwd`. Never throws; captures stdout/stderr/exit code. */
function run(cmd: string, args: string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, // diffs can be large
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number'
          ? ((err as { code: number }).code)
          : err
            ? 1
            : 0
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })
}

/** Whether a ref names a commit in this repo. Guarded by `isDiffBase` at every caller. */
async function refExists(cwd: string, ref: string): Promise<boolean> {
  return (await run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd)).code === 0
}

/**
 * The base for a project with nothing picked: what the repo itself calls its
 * default, then the old global setting, then `origin/master`, then whichever
 * ordinary main branch it has.
 *
 * `origin/HEAD` is a local ref that `git clone` sets and `git init` plus
 * `git remote add` does not, so it can be absent from a perfectly good repo. A
 * repo with no remote has none of the `origin/` ones, which is what the local
 * names are for.
 */
async function fallbackBase(project: Project, config: Config): Promise<string> {
  const head = await run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], project.basePath)
  const ref = head.code === 0 ? head.stdout.trim() : ''
  if (ref && isDiffBase(ref)) return ref
  const usual = config.diffBase || DEFAULT_DIFF_BASE
  for (const name of [usual, DEFAULT_DIFF_BASE, 'origin/main', 'main', 'master'])
    if (isDiffBase(name) && (await refExists(project.basePath, name))) return name
  return usual
}

/** The base this project's diff is taken against, for the UI and for agents alike. */
export async function resolveDiffBase(project: Project, config: Config): Promise<string> {
  return project.diffBase || fallbackBase(project, config)
}

/** The compare popover's reading of the repo. Run when it opens, never polled. */
export async function diffRefs(project: Project, config: Config): Promise<DiffRefs> {
  const listed = await run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'], project.basePath)
  // `refs/remotes/origin/HEAD` shortens to plain `origin` on current git and to
  // `origin/HEAD` on older ones. Neither is a branch anybody would pick.
  const remotes = listed.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes('/') && !l.endsWith('/HEAD') && isDiffBase(l))
  return { fallback: await fallbackBase(project, config), remotes }
}

/**
 * The folder a branch's diff and its review go in: the branch name, with the
 * characters a Windows folder name cannot hold made `-` — so `feature/ABC-1`
 * is `feature-ABC-1`, one flat folder rather than a tree the skills would have
 * to walk.
 */
export function branchFolderName(branch: string): string {
  const name = branch
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  return name || 'unknown-branch'
}

/**
 * A project's mounted subfolders as pathspecs relative to the repo root, the
 * ones outside the repo skipped — what a commit is limited to, since the mounts
 * are all an agent could have changed. `hadMounts` tells "no mounts, so the
 * whole repo" apart from "mounts, none of them in the repo".
 */
function mountPathspecs(project: Project): { specs: string[]; hadMounts: boolean } {
  const specs: string[] = []
  for (const m of project.mounts) {
    const rel = relative(project.basePath, m)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
    specs.push(rel.split(sep).join('/'))
  }
  return { specs, hadMounts: project.mounts.length > 0 }
}

/**
 * Fetch origin, then write a diff of the current branch vs `base` (committed
 * only, `<base>...HEAD`) into `<outputFolder>/<branch>/changes.txt`.
 * A diff git could not take is a failure and writes nothing: a `changes.txt`
 * holding an error message read as a finished diff to people and agents alike.
 *
 * **The whole repository, not the mounts.** A branch is reviewed and described
 * as a whole, and a diff limited to the mounted folders left out every change
 * made on the host. That is the user's decision, taken knowing what it costs:
 * the output folder is mounted into every container, so a container agent can
 * read backend changes in this file, which steps around the selective mounts.
 * The commit (`commitBranchChanges`) stays limited to the mounts.
 *
 * **One folder per branch** (`branchFolderName`), so the diff and the review
 * written from it sit together and two branches never overwrite each other's.
 */
export async function writeBranchDiff(
  project: Project,
  outputFolder: string,
  base: string
): Promise<DiffResult> {
  const cwd = project.basePath
  const branch = gitBranch(cwd) ?? '(unknown)'
  if (!isDiffBase(base)) return { ok: false, message: `not a branch or ref name: ${base}` }

  // 1. Fetch remote — non-fatal (offline / no origin still lets a stale diff run).
  // Skipped without an `origin`, where the failure would say nothing about the diff.
  const hasOrigin = (await run('git', ['remote', 'get-url', 'origin'], cwd)).code === 0
  const fetched = hasOrigin ? await run('git', ['fetch', 'origin', '--prune'], cwd) : null
  // One line: the header is read a `#` line at a time.
  const fetchNote =
    fetched && fetched.code !== 0
      ? `git fetch failed: ${fetched.stderr.trim().replace(/\s+/g, ' ') || 'unknown error'}`
      : ''

  // 2. Build + run the diff.
  const range = `${base}...HEAD`
  if (!(await refExists(cwd, base))) {
    return { ok: false, message: `${base} does not exist in this repository. Compare with another branch.` }
  }
  const diff = await run('git', ['diff', range], cwd)
  if (diff.code !== 0) return { ok: false, message: `git diff failed: ${gitError(diff)}` }
  const body = diff.stdout.trim() ? diff.stdout : 'No differences.'
  const counted = await numstat(cwd, ['diff', '--numstat', '-z', range])
  const stats = counted?.stats
  const files = counted?.files ?? []
  const status = await run('git', ['status', '--porcelain'], cwd)
  const uncommitted = status.stdout.split('\n').filter(Boolean).length

  // 3. Header + write changes.txt.
  const header = [
    `# Vivarium branch diff`,
    `# repo:    ${cwd}`,
    `# branch:  ${branch}  vs  ${base}`,
    `# scope:   whole repo`,
    stats ? `# stat:    ${formatStats(stats)}` : null,
    `# generated: ${new Date().toISOString()}`,
    fetchNote ? `# note:    ${fetchNote}` : null,
    uncommitted ? `# note:    ${uncommittedNote(uncommitted)}` : null,
    ...(files.length ? ['# files:', ...formatFileTree(files).map((row) => `#   ${row}`)] : []),
    ''
  ]
    .filter((l) => l !== null)
    .join('\n')

  const folder = branchFolderName(gitBranch(cwd) ?? '')
  const dir = join(outputFolder, folder)
  const file = join(dir, 'changes.txt')
  await mkdir(dir, { recursive: true })
  await writeFile(file, `${header}\n${body}\n`, 'utf8')
  return { ok: true, message: file, folder, stats, uncommitted }
}

export function uncommittedNote(files: number): string {
  return `${files} uncommitted ${files === 1 ? 'file is' : 'files are'} not in this diff.`
}

/**
 * Read `git diff --numstat -z` per file and summed. A second git run rather
 * than counting `+` lines in the body, because this is exact where a count has
 * to guess at a line that merely starts with `+++`, and a binary file
 * (`-  -  path`) still counts as a file. The sum goes in the header so the
 * preview can read the true size of a diff too large to load whole; the per-file
 * counts become the header's file tree.
 *
 * `-z` because without it a rename is spelled `src/{a => b}/x.ts` and a path
 * with unusual characters comes back quoted, neither of which is a path. With
 * it, a rename leaves the path field empty and puts the old and new names in the
 * next two NUL-separated fields; the tree files it under the new one.
 */
async function numstat(
  cwd: string,
  args: string[]
): Promise<{ stats: DiffStats; files: DiffFileStat[] } | undefined> {
  const r = await run('git', args, cwd)
  if (r.code !== 0) return undefined
  const stats: DiffStats = { added: 0, removed: 0, files: 0 }
  const files: DiffFileStat[] = []
  const fields = r.stdout.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const [added, removed, path] = fields[i].split('\t')
    if (added === undefined || removed === undefined || path === undefined) continue
    const file: DiffFileStat = {
      path: path || fields[(i += 2)] || '',
      added: Number(added) || 0,
      removed: Number(removed) || 0,
      binary: added === '-'
    }
    files.push(file)
    stats.files++
    stats.added += file.added
    stats.removed += file.removed
  }
  return { stats, files }
}

interface DiffFileStat {
  path: string
  added: number
  removed: number
  binary: boolean
}

interface FileTreeNode {
  children: Map<string, FileTreeNode>
  file?: DiffFileStat
}

/**
 * The changed files as a text tree with each file's `+added −removed`, aligned
 * in one column, for the header of `changes.txt`. A folder holding only a
 * folder folds into one row (`renderer/src/`), as the output tree does, so a
 * deep repo does not spend a row per level. Siblings keep git's order, which is
 * already sorted by path.
 */
function formatFileTree(files: DiffFileStat[]): string[] {
  const root: FileTreeNode = { children: new Map() }
  for (const file of files) {
    let node = root
    for (const part of file.path.split('/')) {
      let child = node.children.get(part)
      if (!child) {
        child = { children: new Map() }
        node.children.set(part, child)
      }
      node = child
    }
    node.file = file
  }

  const rows: { label: string; file?: DiffFileStat }[] = []
  const walk = (node: FileTreeNode, indent: string): void => {
    const entries = [...node.children]
    entries.forEach(([name, child], i) => {
      const last = i === entries.length - 1
      let label = name
      let target = child
      while (!target.file && target.children.size === 1) {
        const [[nextName, next]] = target.children
        if (next.file) break
        label += `/${nextName}`
        target = next
      }
      const branch = last ? '└── ' : '├── '
      rows.push({ label: `${indent}${branch}${label}${target.file ? '' : '/'}`, file: target.file })
      if (!target.file) walk(target, indent + (last ? '    ' : '│   '))
    })
  }
  walk(root, '')

  const width = Math.max(...rows.map((row) => row.label.length))
  return rows.map(({ label, file }) => {
    if (!file) return label
    const counts = file.binary ? 'binary' : `+${file.added} −${file.removed}`
    return `${label.padEnd(width)}  ${counts}`
  })
}

/** The size of a diff in the one spelling the header and the tool answer share. */
export function formatStats(s: DiffStats): string {
  return `+${s.added} −${s.removed} · ${s.files} ${s.files === 1 ? 'file' : 'files'}`
}

export interface CommitOutcome {
  ok: boolean
  message: string
}

/**
 * Stage and commit every change in a project's checkout, on the branch it is
 * on — `git add -A` then `git commit`, both limited to the project's mounts
 * like the diff is (the whole repo when it mounts none).
 *
 * **`branch` is a check, not a switch.** The commit lands only if the
 * checkout is already on that branch: an agent cannot see the host's `.git`,
 * so naming the branch it believes it is on is what stops a commit landing on
 * `master` because somebody switched branches in their IDE. Nothing is ever
 * checked out here.
 *
 * The pathspec goes to `git commit` as well as to `git add`, which is git's
 * `--only` mode: whatever the user had staged elsewhere by hand stays staged
 * and out of this commit. It runs as the user, in their repo, so their
 * identity and their hooks apply, and a hook that refuses is reported as the
 * failure it is. Nothing is pushed.
 */
export async function commitBranchChanges(
  project: Project,
  branch: string,
  message: string
): Promise<CommitOutcome> {
  const cwd = project.basePath
  const current = gitBranch(cwd)
  if (!current) return { ok: false, message: 'there is no git repository at the project folder' }
  if (current !== branch) {
    return { ok: false, message: `the checkout is on ${current}, not ${branch}; nothing was committed` }
  }
  const { specs, hadMounts } = mountPathspecs(project)
  if (hadMounts && specs.length === 0) {
    return { ok: false, message: 'none of the mounted folders is inside this repository' }
  }
  const scope = specs.length ? ['--', ...specs] : []

  const added = await run('git', ['add', '-A', ...scope], cwd)
  if (added.code !== 0) return { ok: false, message: `git add failed: ${gitError(added)}` }
  // Exit 1 means "there are staged differences", 0 "there are none".
  const staged = await run('git', ['diff', '--cached', '--quiet', ...scope], cwd)
  if (staged.code === 0) return { ok: true, message: `nothing to commit on ${branch}` }
  if (staged.code !== 1) return { ok: false, message: `git diff failed: ${gitError(staged)}` }

  const committed = await run('git', ['commit', '-m', message, ...scope], cwd)
  if (committed.code !== 0) return { ok: false, message: `git commit failed: ${gitError(committed)}` }
  const head = await run('git', ['log', '-1', '--format=%h %s'], cwd)
  const stat = await run('git', ['show', '--shortstat', '--format=', 'HEAD'], cwd)
  return {
    ok: true,
    message: `committed ${head.stdout.trim()} on ${branch} (${stat.stdout.trim() || 'no file changes'})`
  }
}

/** What a failed git command said — a hook prints to either stream. */
function gitError(r: RunResult): string {
  return (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).split('\n').slice(0, 20).join('\n')
}
