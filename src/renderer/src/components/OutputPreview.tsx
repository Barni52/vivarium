import React from 'react'
import type { OutputFileRead } from '@shared/types'
import { useStore } from '../state/store'
import { MONO } from '../theme'
import { isDiffFile, parseDiff, type ParsedDiff } from '../diffParse'
import { DiffReview } from './DiffReview'
import { formatSize, outputFileFrom, outputRelative } from '../outputPaths'
import { leaf } from '../paths'
import { ImageViewer } from './chat/ChatLog'
import { Md } from './chat/Markdown'
import { Chevron, Close, Trash } from './Icons'
import { LineCounts } from './LineCounts'
import { PanelBtn } from './ui'

// Folder notifications include unrelated writes. Serialising two image data
// URLs just to compare them can allocate tens of MB per notification.
function sameRead(prev: OutputFileRead | null, next: OutputFileRead): boolean {
  if (!prev || prev.kind !== next.kind) return false
  if (next.kind === 'missing' || prev.kind === 'missing') return true
  if (prev.size !== next.size) return false
  if (next.kind === 'text') {
    return prev.kind === 'text' && prev.following === next.following && prev.text === next.text
  }
  if (next.kind === 'image') return prev.kind === 'image' && prev.dataUrl === next.dataUrl
  return true
}

const smallBtn: React.CSSProperties = {
  height: 26,
  padding: '0 9px',
  border: '1px solid var(--border-strong)',
  background: 'transparent',
  color: 'var(--fg)',
  fontFamily: 'inherit',
  fontSize: 11.5,
  whiteSpace: 'nowrap',
  cursor: 'pointer'
}

/**
 * Which chat wrote this file, by name, if any chat on screen did.
 *
 * Read off the log rows the store already holds, so it is memory only and needs
 * nothing persisted: a file written through `Bash`, or by a chat whose row has
 * scrolled out of what is loaded, simply says nothing. The newest writer wins.
 * Asked once per read rather than through a selector, because a selector would
 * walk every row of every chat on each token of a running turn.
 */
function writerOf(abs: string): string | null {
  const { config, chats } = useStore.getState()
  const root = config.sharedOutputFolder
  let found: { name: string; at: number } | null = null
  for (const project of config.projects) {
    for (const session of project.sessions) {
      for (const e of chats[session.id]?.entries ?? []) {
        if (e.kind !== 'tool' || !e.file || e.status !== 'ok') continue
        if (found && e.at < found.at) continue
        const file = outputFileFrom(root, e.file)
        if (file?.toLowerCase() === abs.toLowerCase()) found = { name: session.name, at: e.at }
      }
    }
  }
  return found?.name ?? null
}

/** Secondary to opening a file: reached from the eye on a row, or a chat card. */
export function OutputPreview({ path }: { path: string }): React.ReactElement {
  const root = useStore((s) => s.config.sharedOutputFolder) ?? ''
  // Any refresh of the tree re-reads the file, which is how an agent rewriting
  // it, or removing it, reaches an open preview.
  const tree = useStore((s) => s.outputTree)
  const close = useStore((s) => s.closeOutputPreview)
  const closePanel = useStore((s) => s.closeOutputPanel)
  const openFile = useStore((s) => s.openOutputFile)
  const reveal = useStore((s) => s.revealOutput)
  const copyPath = useStore((s) => s.copyOutputPath)
  const reference = useStore((s) => s.referenceOutput)
  const canReference = useStore((s) => s.canReferenceOutput())
  const deleteOutputPath = useStore((s) => s.deleteOutputPath)
  const [read, setRead] = React.useState<OutputFileRead | null>(null)
  const [follow, setFollow] = React.useState(false)

  React.useEffect(() => {
    let alive = true
    void window.vivarium.readOutputFile(path, follow).then((next) => {
      if (!alive) return
      if (next.kind !== 'text') setFollow(false)
      // Same bytes, same object: a busy folder must not re-parse an unchanged file.
      setRead((prev) => (sameRead(prev, next) ? prev : next))
    })
    return () => {
      alive = false
    }
  }, [path, tree, follow])

  const name = leaf(path)
  const text = read?.kind === 'text' ? read.text : ''
  const diff = React.useMemo(
    () => (read?.kind === 'text' && !read.following && isDiffFile(name, text) ? parseDiff(text) : null),
    [read, name, text]
  )
  const writer = React.useMemo(() => writerOf(path), [path, read]) // eslint-disable-line react-hooks/exhaustive-deps
  const rel = outputRelative(root, path) ?? name
  const dir = `/${rel.slice(0, rel.length - name.length)}`
  const size = read && read.kind !== 'missing' ? formatSize(read.size) : ''

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--panel)'
      }}
    >
      <div
        style={{
          flex: 'none',
          height: 38,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '0 8px',
          borderBottom: '1px solid var(--border)'
        }}
      >
        <PanelBtn title="Back to Output" onClick={close}>
          <Chevron size={13} style={{ transform: 'rotate(180deg)' }} />
        </PanelBtn>
        <span
          title={path}
          style={{
            flex: 1,
            minWidth: 0,
            fontWeight: 600,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          {name}
        </span>
        <PanelBtn title="Close" onClick={closePanel}>
          <Close size={12} />
        </PanelBtn>
      </div>

      {read?.kind === 'missing' ? (
        <Centered>
          <span style={{ color: 'var(--muted)' }}>{name} is no longer in the folder</span>
          <button onClick={close} style={smallBtn}>
            Back to Output
          </button>
        </Centered>
      ) : (
        <>
          <div
            style={{
              flex: 'none',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: '10px 14px',
              borderBottom: '1px solid var(--border)',
              fontSize: 11.5
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, color: 'var(--muted)' }}>
              <div style={{ fontFamily: MONO, overflowWrap: 'anywhere' }}>{dir}</div>
              <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {diff && diff.files.length > 0 ? (
                  <DiffDetail diff={diff} />
                ) : (
                  [writer && `by ${writer}`, size].filter(Boolean).join(' · ')
                )}
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
              <button
                data-fill=""
                disabled={!canReference}
                onClick={() => reference(path)}
                title={canReference ? undefined : 'Select a chat to reference this in'}
                style={{
                  ...smallBtn,
                  padding: '0 10px',
                  border: 0,
                  background: canReference ? 'var(--accent)' : 'var(--card2)',
                  color: canReference ? 'var(--accent-fg)' : 'var(--dim)',
                  fontWeight: 500,
                  cursor: canReference ? 'pointer' : 'default'
                }}
              >
                Reference in chat
              </button>
              <button onClick={() => openFile(path)} style={smallBtn}>
                Open
              </button>
              <button onClick={() => reveal(path)} style={smallBtn}>
                Reveal
              </button>
              <button onClick={() => copyPath(path)} style={smallBtn}>
                Copy path
              </button>
              <button
                title="Move to Recycle Bin"
                aria-label="Move to Recycle Bin"
                onClick={() => {
                  close()
                  void deleteOutputPath(path)
                }}
                style={{
                  marginLeft: 'auto',
                  width: 26,
                  height: 26,
                  padding: 0,
                  border: 0,
                  background: 'transparent',
                  color: 'var(--muted)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer'
                }}
              >
                <Trash size={14} />
              </button>
            </div>
          </div>

          {read && (
            <PreviewBody read={read} name={name} diff={diff} onOpen={() => openFile(path)} setFollow={setFollow} />
          )}

          {read?.kind === 'text' && read.truncated && (
            <div
              style={{
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '8px 14px',
                borderTop: '1px solid var(--border)',
                fontSize: 11.5
              }}
            >
              <span style={{ flex: 1, color: 'var(--warn)' }}>
                Showing the {read.following ? 'last' : 'first'} {formatSize(read.shownBytes)} of {size}
              </span>
              <button onClick={() => openFile(path)} style={smallBtn}>
                Open in app
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function DiffDetail({ diff }: { diff: ParsedDiff }): React.ReactElement {
  const { stats, base } = diff
  return (
    <>
      <LineCounts counts={stats} /> · {stats.files} {stats.files === 1 ? 'file' : 'files'}
      {base ? ` · vs ${base}` : ''}
    </>
  )
}

function Centered({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        padding: 16,
        textAlign: 'center'
      }}
    >
      {children}
    </div>
  )
}

/**
 * What a file looks like in here. Everything that comes out is text nodes: an
 * HTML file shows its source and is never rendered, and markdown goes through
 * the chat's own `Md`, which sets nothing as HTML.
 */
function PreviewBody({
  read,
  name,
  diff,
  setFollow,
  onOpen
}: {
  read: OutputFileRead
  name: string
  diff: ParsedDiff | null
  setFollow: (follow: boolean) => void
  onOpen: () => void
}): React.ReactElement | null {
  const [viewing, setViewing] = React.useState(false)
  const [source, setSource] = React.useState(false)
  const [wrap, setWrap] = React.useState(false)
  const pane = React.useRef<HTMLDivElement>(null)
  const following = read.kind === 'text' && read.following
  React.useLayoutEffect(() => {
    const el = pane.current
    if (el && following) el.scrollTop = el.scrollHeight
  }, [read, following, wrap])
  if (read.kind === 'missing') return null
  if (read.kind === 'none') {
    return (
      <Centered>
        <span style={{ color: 'var(--muted)' }}>
          {name} · {formatSize(read.size)}
        </span>
        <button onClick={onOpen} style={smallBtn}>
          Open
        </button>
      </Centered>
    )
  }
  const body: React.CSSProperties = { flex: 1, minHeight: 0, overflow: 'auto', padding: 14 }
  if (read.kind === 'image') {
    return (
      <div className="vchat-scroll" style={body}>
        <img
          src={read.dataUrl}
          alt={name}
          onClick={() => setViewing(true)}
          title="Click to view"
          style={{
            display: 'block',
            maxWidth: '100%',
            border: '1px solid var(--border)',
            // A transparent PNG needs a ground of its own.
            background: 'var(--card2)',
            cursor: 'zoom-in'
          }}
        />
        {viewing && <ImageViewer src={read.dataUrl} onClose={() => setViewing(false)} />}
      </div>
    )
  }
  if (diff && diff.files.length > 0) {
    return <DiffReview files={diff.files} />
  }
  const markdown = /\.(md|markdown)$/i.test(name)
  const render = markdown && !source && !following
  return (
    <>
      {!diff && (
        <div style={{ display: 'flex', padding: '9px 14px 0', gap: 6 }}>
          {markdown && !following && (
            <button style={smallBtn} onClick={() => setSource(!source)}>
              {source ? 'Preview' : 'View source'}
            </button>
          )}
          {!render && (
            <button style={smallBtn} onClick={() => setWrap(!wrap)}>{wrap ? 'Unwrap' : 'Wrap lines'}</button>
          )}
          {!markdown && (
            <button style={{ ...smallBtn, color: following ? 'var(--accent2)' : 'var(--fg)' }}
              aria-pressed={following} title="Keep the newest lines in view as this file changes"
              onClick={() => setFollow(!following)}>
              {following ? 'Following · Back to start' : 'Follow end'}
            </button>
          )}
        </div>
      )}
      <div ref={pane} key={String(following)} className="vchat-scroll" style={body}>
        {render ? <Md src={read.text} /> : (
          <div style={{
            fontFamily: MONO, fontSize: 11.5, lineHeight: '18px', color: 'var(--fg)',
            whiteSpace: diff || wrap ? 'pre-wrap' : 'pre', overflowWrap: 'anywhere'
          }}>
            {diff ? diff.message || read.text : read.text}
          </div>
        )}
      </div>
    </>
  )
}
