import React from 'react'
import type { DiffFile } from '../diffParse'
import { MONO } from '../theme'
import { Chevron } from './Icons'
import { LineCounts } from './LineCounts'
import { fieldStyle } from './ui'

const control: React.CSSProperties = {
  color: 'var(--muted)',
  background: 'transparent',
  border: '1px solid var(--border-strong)',
  height: 30,
  padding: '0 8px',
  fontSize: 11.5,
  cursor: 'pointer'
}

// Keep the original +/- and context prefixes in the selectable text. A single
// DOM block per run of the same colour lets Chromium lay out thousands of
// lines without React creating a sign, content and container for each one.
function blocks(lines: string[]): React.ReactElement[] {
  const result: React.ReactElement[] = []
  const kind = (line: string): string => {
    if (line.startsWith('@@')) return '@'
    return line[0] === '+' || line[0] === '-' ? line[0] : ' '
  }
  for (let i = 0; i < lines.length;) {
    const start = i
    const sign = kind(lines[i++])
    while (i < lines.length && kind(lines[i]) === sign) i++
    const background = sign === '+' ? 'var(--ins-soft)' : sign === '-' ? 'var(--del-soft)' : undefined
    result.push(
      <div
        key={start}
        style={{
          background,
          padding: '0 8px',
          minHeight: 18,
          color: background ? 'var(--fg)' : sign === '@' ? 'var(--accent2)' : 'var(--muted)'
        }}
      >
        {lines.slice(start, i).join('\n')}
      </div>
    )
  }
  return result
}

const DiffBody = React.memo(function DiffBody({
  file,
  wrap
}: {
  file: DiffFile
  wrap: boolean
}): React.ReactElement {
  const rows = React.useMemo(() => blocks(file.lines), [file])
  return (
    <div style={{ overflowX: 'auto', fontFamily: MONO, fontSize: 11.5, lineHeight: '18px' }}>
      <div
        style={{
          whiteSpace: wrap ? 'pre-wrap' : 'pre',
          overflowWrap: 'anywhere',
          width: wrap ? '100%' : 'max-content',
          minWidth: '100%'
        }}
      >
        {rows}
      </div>
    </div>
  )
})

export function DiffReview({ files }: { files: DiffFile[] }): React.ReactElement {
  const [query, setQuery] = React.useState('')
  const [wrap, setWrap] = React.useState(false)
  const [remaining, setRemaining] = React.useState(false)
  // Index by file object: a patch may touch a path twice. On a rewrite even
  // a same-name file can contain new changes, so no review mark survives it.
  const [reviewed, setReviewed] = React.useState(new Set<DiffFile>())
  const [folds, setFolds] = React.useState(new Map<DiffFile, boolean>())
  React.useEffect(() => {
    setReviewed(new Set())
    setFolds(new Map())
  }, [files])
  const shown = React.useMemo(() => {
    const term = query.trim().toLowerCase()
    return files.filter(
      (f) =>
        (!remaining || !reviewed.has(f)) &&
        (!term || f.path.toLowerCase().includes(term) || f.lines.some((l) => l.toLowerCase().includes(term)))
    )
  }, [files, remaining, reviewed, query])
  const isOpen = (f: DiffFile): boolean => folds.get(f) ?? f.lines.length <= 400
  const expanded = shown.every(isOpen)
  const toggle = (group: DiffFile[], open: boolean): void => {
    const next = new Map(folds)
    for (const f of group) next.set(f, open)
    setFolds(next)
  }
  const mark = (f: DiffFile): void => {
    const next = new Set(reviewed)
    if (next.has(f)) next.delete(f)
    else next.add(f)
    setReviewed(next)
  }
  const indices = React.useMemo(() => new Map(files.map((file, i) => [file, i])), [files])
  return (
    <>
      <div
        style={{ display: 'flex', flexWrap: 'wrap', padding: '10px 14px 0', alignItems: 'center', gap: 6 }}
      >
        <input
          aria-label="Filter diff files"
          placeholder="Filter by path or code"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              setQuery('')
            }
          }}
          style={{ ...fieldStyle(true), flex: '1 1 124px', minWidth: 0, height: 30 }}
        />
        <button style={control} disabled={!shown.length} onClick={() => toggle(shown, !expanded)}>
          {expanded && shown.length ? 'Fold all' : 'Expand all'}
        </button>
        <button style={control} onClick={() => setWrap(!wrap)}>
          {wrap ? 'Unwrap' : 'Wrap'}
        </button>
      </div>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          padding: '8px 14px',
          gap: 6,
          color: 'var(--muted)',
          fontSize: 11.5,
          justifyContent: 'space-between'
        }}
      >
        <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <input type="checkbox" checked={remaining} onChange={() => setRemaining(!remaining)} />
          Hide reviewed
        </label>
        <span role="status" title="Review marks last until this preview closes or its contents change">
          {shown.length} shown · {reviewed.size}/{files.length} reviewed
        </span>
      </div>
      <div
        className="vchat-scroll"
        style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '0 14px 8px' }}
      >
        {shown.length === 0 && (
          <div style={{ padding: 18, textAlign: 'center', color: 'var(--muted)' }}>
            {remaining && reviewed.size === files.length ? 'All files reviewed.' : 'No matching files.'}
          </div>
        )}
        {shown.map((file) => {
          const open = isOpen(file)
          return (
            <div
              key={indices.get(file)}
              style={{
                marginBottom: 10,
                borderRadius: 'var(--radius-sm)',
                overflow: 'clip',
                border: '1px solid var(--border)',
                background: 'var(--card2)'
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  background: 'var(--card2)',
                  position: 'sticky',
                  top: 0,
                  borderBottom: open ? '1px solid var(--border)' : 0
                }}
              >
                <button
                  title={file.path}
                  aria-expanded={open}
                  onClick={() => toggle([file], !open)}
                  style={{
                    ...control,
                    height: 30,
                    flex: 1,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    border: 0,
                    color: 'var(--fg)',
                    minWidth: 0,
                    fontFamily: MONO,
                    textAlign: 'left'
                  }}
                >
                  <Chevron
                    size={11}
                    style={{ flex: 'none', transform: 'rotate(' + (open ? 90 : 0) + 'deg)' }}
                  />
                  <span
                    style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {file.path}
                  </span>
                  <LineCounts counts={file} />
                </button>
                <input
                  type="checkbox"
                  title="Reviewed in this preview"
                  aria-label={'Reviewed ' + file.path}
                  style={{ marginRight: 9 }}
                  checked={reviewed.has(file)}
                  onChange={() => mark(file)}
                />
              </div>
              {open && <DiffBody file={file} wrap={wrap} />}
            </div>
          )
        })}
      </div>
    </>
  )
}
