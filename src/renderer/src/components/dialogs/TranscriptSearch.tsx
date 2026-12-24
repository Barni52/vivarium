import React from 'react'
import type { TranscriptHit } from '@shared/types'
import { useStore } from '../../state/store'
import { Overlay, Panel, FooterButton } from '../ui'
import { ChatBubble, Search } from '../Icons'
import { ACCENT, MONO } from '../../theme'

// "Which conversation was that in."
//
// The result is a *conversation*, not a line, and that is the whole design: this
// says which chat, and the find bar inside that chat says where in it. So
// picking a row selects the session and hands the term across (see
// `openTranscriptHit` / `pendingFind`), and the two features compose instead of
// each half-solving the other's problem.
//
// Three kinds of row, because a uuid maps three ways. A session's current
// conversation is the ordinary case, and the only one that can be opened. An
// **archived** one was retired by a `/clear` — its session has moved on, and this
// is the only place in the app that surfaces those at all. A **foreign** one
// belongs to nothing in config.json: the volume is shared with the user's
// claude-box setup on purpose, and a deleted session's transcript may still be
// sitting there awaiting a drain.
//
// Neither of those two is clickable, and for the same reason: "9 matches somewhere
// outside Vivarium" and "11 matches in a conversation this chat has since cleared"
// are both true answers, and hiding them would make the totals lie — but neither
// is somewhere the app can take you. Nothing reads a retired uuid: every chat read
// path goes to `Session.claudeSessionId`, so opening an archived row would select
// the session's *current*, unrelated conversation and arm a find term that cannot
// match a line of it. The snippet is what such a row has to give, and it gives it.

/** `text` cut at every match: the odd pieces are the matches, as written there. */
function matches(text: string, term: string, matchCase: boolean): string[] {
  if (!term) return [text]
  return text.split(new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, matchCase ? '' : 'i'))
}

function Row({ hit, term }: { hit: TranscriptHit; term: string }): React.ReactElement {
  const openTranscriptHit = useStore((s) => s.openTranscriptHit)
  const matchCase = useStore((s) => s.transcriptMatchCase)
  const [hover, setHover] = React.useState(false)
  // What `openTranscriptHit` will actually act on — it refuses the same two,
  // so a row can never promise a jump the store then declines to make.
  const openable = !hit.foreign && !hit.archived && !!hit.sessionId

  const title = hit.foreign
    ? 'Outside Vivarium'
    : `${hit.projectName} / ${hit.sessionName}`
  const detail = hit.foreign
    ? 'a claude-box conversation, or one whose session was deleted'
    : hit.archived
      ? 'an earlier conversation in this chat, retired by /clear — it can no longer be opened'
      : 'Current conversation'

  return (
    <div
      onClick={() => openable && openTranscriptHit(hit)}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      {...(openable ? { 'data-click': true, role: 'button', tabIndex: 0 } : {})}
      onKeyDown={(e) => {
        if (!openable) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          openTranscriptHit(hit)
        }
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '9px 12px',
        margin: '3px 4px',
        background: openable && hover ? 'var(--sel)' : 'transparent',
        cursor: openable ? 'pointer' : 'default',
        opacity: openable ? 1 : 0.66
      }}
    >
      <span style={{ display: 'flex', flex: 'none', color: openable ? ACCENT.chat : 'var(--dim)' }}>
        <ChatBubble size={14} />
      </span>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div
          style={{
            fontSize: 12.5,
            color: 'var(--fg)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          {title}
          {hit.archived && (
            <span
              style={{
                marginLeft: 8,
                fontFamily: MONO,
                fontSize: 10,
                letterSpacing: '.04em',
                textTransform: 'uppercase',
                color: 'var(--warn)'
              }}
            >
              cleared
            </span>
          )}
        </div>
        <div style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 1 }}>{detail}</div>
        {/* What the match actually says. The count ranks the rows and the kind
            line says where they live, but choosing between two plausible
            conversations was a guess until you opened one — this is the line
            that answers it. Mono because it is a slice of a transcript rather
            than prose, and clipped to one line so a row keeps its height no
            matter how long the sentence it landed in was. */}
        {hit.snippet && (
          <div
            title={hit.snippet}
            style={{
              fontFamily: MONO,
              fontSize: 11,
              color: 'var(--muted)',
              marginTop: 3,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
          >
            {matches(hit.snippet, term, matchCase).map((part, i) =>
              i % 2 ? (
                <mark key={i} style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}>
                  {part}
                </mark>
              ) : (
                part
              )
            )}
          </div>
        )}
      </div>
      <span
        title={`${hit.matches} transcript ${hit.matches === 1 ? 'line' : 'lines'} match`}
        style={{
          fontFamily: MONO,
          fontSize: 11.5,
          color: 'var(--muted)',
          flex: 'none',
          // The counts are the ranking, so they line up as a column rather than
          // ragging against each row's title length.
          fontVariantNumeric: 'tabular-nums'
        }}
      >
        {hit.matches}
      </span>
    </div>
  )
}

export function TranscriptSearch(): React.ReactElement {
  const query = useStore((s) => s.transcriptQuery)
  const hostOnly = useStore((s) => s.transcriptHostOnly)
  const matchCase = useStore((s) => s.transcriptMatchCase)
  const partial = useStore((s) => s.transcriptPartial)
  const [currentOnly, setCurrentOnly] = React.useState(false)
  const hits = useStore((s) => s.transcriptHits)
  const searching = useStore((s) => s.transcriptSearching)
  const error = useStore((s) => s.transcriptError)
  const setQuery = useStore((s) => s.setTranscriptQuery)
  const run = useStore((s) => s.runTranscriptSearch)
  const close = useStore((s) => s.closeDialog)

  const inVivarium = (hits ?? []).filter((h) => !h.foreign && (!currentOnly || !h.archived))
  const foreign = currentOnly ? [] : (hits ?? []).filter((h) => h.foreign)
  // The footer promises a jump, so it is spoken only when there is a row that can
  // actually make it — a search that found nothing but cleared conversations has
  // results worth reading and nowhere to go.
  const openable = inVivarium.filter((h) => !h.archived && !!h.sessionId)

  return (
    <Overlay onClose={close} center>
      <Panel width={620}>
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Search conversations"
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
            const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="button"]')]
            if (!rows.length) return
            e.preventDefault()
            const i = rows.indexOf(e.target as HTMLElement)
            if (e.key === 'ArrowDown') rows[(i + 1) % rows.length].focus()
            else if (i === 0) e.currentTarget.querySelector('input')?.focus()
            else rows[i < 0 ? rows.length - 1 : i - 1].focus()
          }}
          style={{ padding: '20px 24px 18px', display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, overflowY: 'auto' }}
        >
          <div
            style={{
              fontSize: 11.5,
              letterSpacing: '.6px',
              textTransform: 'uppercase',
              color: 'var(--dim)',
              display: 'flex',
              alignItems: 'center',
              gap: 7
            }}
          >
            <Search size={13} />
            Search conversations
          </div>

          <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.55 }}>
            Match exact text across Vivarium host sessions
            {hostOnly ? '' : ' and the shared Docker volume'}. Includes cleared conversations and subagents.
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 112px', gap: 8 }}>
            <input
              autoFocus
              aria-label="Text to look for"
              value={query}
              spellCheck={false}
              placeholder="Text to look for"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void run()
                }
              }}
              style={{
                flex: 1,
                height: 32,
                background: 'var(--input)',
                border: '1px solid var(--border-strong)',
                color: 'var(--fg)',
                fontFamily: MONO,
                fontSize: 12.5,
                padding: '0 10px',
                outline: 'none'
              }}
            />
            <FooterButton primary height={32} disabled={!query.trim() || searching} onClick={() => void run()}>
              {searching ? 'Searching…' : 'Search'}
            </FooterButton>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 12, color: 'var(--muted)' }}>
            <label>
              <input type="checkbox" checked={hostOnly} onChange={(e) => setQuery(query, { hostOnly: e.target.checked })} />
              Host only
            </label>
            <label>
              <input type="checkbox" checked={matchCase} onChange={(e) => setQuery(query, { matchCase: e.target.checked })} />
              Match case
            </label>
            <label>
              <input type="checkbox" checked={currentOnly} onChange={(e) => setCurrentOnly(e.target.checked)} />
              Current only
            </label>
            {hits && <span role="status" style={{ marginLeft: 'auto' }}>
              {inVivarium.length + foreign.length} of {hits.length} {hits.length === 1 ? 'conversation' : 'conversations'}
            </span>}
          </div>
          {partial && (
            <div role="status" style={{ color: 'var(--warn)', fontSize: 12 }}>
              Docker search unavailable. Showing host results only.
            </div>
          )}
          {error && (
            <div style={{ fontSize: 12, color: 'var(--danger)' }}>
              {error === 'docker-missing'
                ? 'Docker is not on PATH — start Docker or Rancher Desktop.'
                : error === 'no-volume'
                  ? 'There is no Claude volume yet, so there are no conversations to search.'
                  : error === 'timed-out'
                    ? 'The search took too long and was stopped.'
                    : error}
            </div>
          )}

          {/* `null` is "nothing has been searched yet"; an empty array is a real
              answer and has to read differently from an empty screen. */}
          {hits !== null && !searching && (
            <div
              style={{
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius)',
                maxHeight: 320,
                overflowY: 'auto',
                background: 'var(--card2)'
              }}
            >
              {inVivarium.map((h) => (
                <Row key={h.uuid} hit={h} term={query.trim()} />
              ))}
              {foreign.length > 0 && (
                <div
                  style={{
                    padding: '7px 12px',
                    fontFamily: MONO,
                    fontSize: 10.5,
                    letterSpacing: '.04em',
                    textTransform: 'uppercase',
                    color: 'var(--dim)',
                    background: 'var(--panel)',
                    borderBottom: '1px solid var(--border)'
                  }}
                >
                  not in Vivarium
                </div>
              )}
              {foreign.map((h) => (
                <Row key={h.uuid} hit={h} term={query.trim()} />
              ))}
              {inVivarium.length + foreign.length === 0 && (
                <div style={{ padding: '22px 12px', fontSize: 12.5, color: 'var(--dim)' }}>
                  {hits.length ? 'Only cleared or outside conversations matched.' : 'No matches in the searched conversations.'}
                </div>
              )}
            </div>
          )}

          {hits !== null && openable.length > 0 && (
            <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
              ↑ ↓ Choose a result · Enter to find in loaded chat history or terminal scrollback
            </div>
          )}

          <div style={{ display: 'flex', alignSelf: 'flex-end', marginTop: 4 }}>
            <FooterButton height={32} onClick={close}>Close</FooterButton>
          </div>
        </div>
      </Panel>
    </Overlay>
  )
}
