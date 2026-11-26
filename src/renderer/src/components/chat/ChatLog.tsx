import React from 'react'
import { createPortal } from 'react-dom'
import type {
  ChatEntry,
  ChatRelay,
  ChatReplyStatus,
  ChatToolStatus,
  ChatTurnTokens
} from '@shared/types'
import { modelName, sameModel } from '@shared/models'
import { CHAT, CHAT_TEXT as TYPE, MONO } from '../../theme'
import { Hi } from './find'
import { LineCounts } from '../LineCounts'
import { Elapsed } from '../Elapsed'
import { Md, Preview, clock } from './Markdown'
import { useStore } from '../../state/store'
import { langForPath, tokenize } from './highlight'

// The transcript, built to `docs/redisign/Chat Terminal.html`.
//
// **Stacked rows**: `hh:mm  role` on its own line, then the message at the full
// width of the column. It was a two-column grid — an 84px gutter and the message
// beside it — and the column cost every row of every message 98px of left margin
// so that two words could sit in the first line of it. On a paragraph that wraps
// four times, the other three lines paid for nothing at all. Stacking is also
// what makes the row width the *window's* width, which is the same argument
// CHAT_EDGE already made against the 880px reading measure this used to sit in:
// the horizontal space belongs to the content, and how much of it there is is
// the user's call, made by sizing the window.
//
// The cost is a line of height per row, and it is paid where it is cheapest: the
// meta line is the smallest type in the window and it replaces the vertical
// padding a row used to need to be told apart from its neighbour (ROW_PAD).
//
// **The three families are told apart by treatment, not by the role word.** That
// was the bug: one grey mono line each, differing only in a word most of which
// are five characters long.
//
//   you     — a raised `--card` bubble across the full row width, `--role-you`
//             role word. It is what the eye finds when scrolling back.
//   claude  — no bubble at all: bare `--bg`, `--accent2` role word, 1.55 leading.
//             The page itself, which is what most of the log is.
//   the rest — bordered mono cards on `CHAT.inset`. Tool calls, command output,
//             plans, clocks and stops all live in that one family, so a burst of
//             twelve of them reads as one block of machinery.

/**
 * Row padding, and the meta line → content gap.
 *
 * Tighter than the mockup's `16px 18px` in both directions. Horizontally every
 * one of these numbers is spent *twice* before a word of prose appears — the page
 * padding, then the row's — and it used to be four times, because a gutter column
 * and its gap came next.
 *
 * Vertically it is 6, padding on *both* sides of every row, so the space between
 * two rows is 12. It was 9 (and 16 before that, which read as a document rather
 * than a conversation) while the row was one line tall at the top; now every row
 * opens with its own meta line, and *that* is what separates it from the row
 * above — so the padding that used to do the job can come back out. The tool
 * cards carry their own edges too.
 */
const ROW_PAD = '6px 10px'
const META_GAP = 3

/**
 * The air above a `you` row — the visual start of a turn.
 *
 * 14 rather than the 12 two stacked rows already get, because this gap is doing
 * a different job from the one ROW_PAD does: that one keeps two rows of the same
 * turn apart, this one says a new turn begins. Larger was tried and reads as a
 * document with section breaks rather than as a conversation.
 */
const BAND_GAP = 14

const mono: React.CSSProperties = {
  fontFamily: MONO,
  fontSize: TYPE.mono,
  lineHeight: 1.5
}

/**
 * One log row: the meta line, then the message under it at full width.
 *
 * `band` is what a `you` row wears: a flat wash of its role hue (`--you-soft`)
 * with no edge. **Not a raised card with a hue rail down its left side** — that
 * is what it was, and the agent and shell cards wore the same rail, so the one
 * device meant three things; on a rounded card the rail also bends round the
 * corners and thins to a point, which reads as generated rather than designed.
 *
 * Everything else sits on bare `--bg` with no surface at all, which is the whole
 * of the treatment: what Claude said is the page, what you said is tinted, and
 * the machinery is in bordered cards. Role words are 500 weight in their own
 * hue, behind a `--dim` timestamp — the one place in the log where colour and
 * weight are both spent on four characters.
 */
function Line({
  at,
  role,
  color,
  band = false,
  children
}: {
  at: number
  role: string
  color?: string
  /** the wash that marks a turn you started, and nothing else */
  band?: boolean
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div
      style={{
        // Two more px of air top and bottom inside the wash; the sides stay on
        // ROW_PAD so the text keeps the column edge every other row is on.
        padding: band ? '8px 10px' : ROW_PAD,
        // **What makes a `you` row findable when scrolling: a hue, and air.**
        // The hue is the role word's own, so the colour naming a message and the
        // colour marking one agree, and it is a fill a log of bordered grey cards
        // has nothing else like. No edge on it: a hairline would make it one more
        // card, and a rail is what this replaced.
        background: band ? CHAT.band : undefined,
        // The control radius, not the card one: a wash with no border is a
        // highlight on the page rather than an object on it.
        borderRadius: band ? CHAT.radius : undefined,
        // The gap above: a turn starts here, and what separates it from the tool
        // cards of the turn before should be air rather than one more hairline.
        // Margin, not padding — padding is inside the wash and would only make
        // it taller. It cannot collapse anywhere awkward: the log column has top
        // padding, so it does not escape through the top.
        marginTop: band ? BAND_GAP : undefined
      }}
    >
      <Meta at={at} role={role} color={color} />
      <div style={{ minWidth: 0 }}>{children}</div>
    </div>
  )
}

/** A row's meta line: the timestamp, then the role word in its hue. */
function Meta({ at, role, color }: { at: number; role: string; color?: string }): React.ReactElement {
  return (
    <div
      style={{
        display: 'flex',
        gap: 8,
        alignItems: 'baseline',
        marginBottom: META_GAP,
        fontFamily: MONO,
        fontSize: TYPE.gutter,
        // Its own leading, not the block's: this line is a label on the row
        // below it, and the 1.5 the mono scale carries put visible air between
        // the two that read as a gap rather than as a pair.
        lineHeight: 1.2,
        userSelect: 'none'
      }}
    >
      <span style={{ color: CHAT.dim4 }}>{clock(at)}</span>
      <span style={{ color: color ?? CHAT.dim2, fontWeight: 500 }}>{role}</span>
    </div>
  )
}

/**
 * The machinery card: a bordered mono box on the panel fill.
 *
 * Everything that is not a person talking renders in one of these — the mockup
 * draws it once, for `model set to haiku-4 (…)`, and the argument generalises:
 * a tool call, a command's output and a turn clock are all the app reporting on
 * itself, and giving each its own chrome is how the log stopped being readable.
 */
function Card({
  children,
  tone,
  onClick,
  title
}: {
  children: React.ReactNode
  /** left marker colour; omitted for the ordinary case */
  tone?: string
  onClick?: () => void
  title?: string
}): React.ReactElement {
  return (
    <div
      onClick={onClick}
      title={title}
      // What makes a card that can be opened light up under the pointer. A div
      // rather than a button because it wraps block content (a diff, a body) a
      // button may not contain, so it misses the `.vchat button:hover` rule and
      // has to opt in by hand. Never set when there is nothing to click.
      data-click={onClick ? '' : undefined}
      style={{
        ...mono,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        // **Nothing in this row may be `flex: none` *and* long.** A flex item's
        // automatic minimum size is its own content, so a child that cannot
        // break — a 200-character error, a path with no spaces — used to push
        // the row wider than the card and paint straight through its border.
        // Every long child below therefore carries `minWidth: 0` and wraps
        // (`overflowWrap: anywhere`) or ellipsises; this one is for the case
        // where the card is itself a flex item in some future wrapper.
        minWidth: 0,
        padding: '8px 12px',
        // `--card2`, not `--card`: the `you` bubble is the raised surface in this
        // log and a tool card is an *inset* one, so they must not be the same
        // fill. The hairline is what makes it a card at all.
        background: CHAT.inset,
        border: `1px solid ${tone ?? CHAT.borderCard}`,
        borderRadius: CHAT.radiusCard,
        color: CHAT.dim,
        cursor: onClick ? 'pointer' : undefined
      }}
    >
      {children}
    </div>
  )
}

export interface LogHandlers {
  /** expand a clipped tool body (main holds the full text) */
  onExpand: (entryId: string) => void
  /** fetch a subagent's sub-log — the agent panel asks, never the log row */
  onExpandTask: (toolUseId: string, agentId: string | null) => void
  /** open a subagent in the agent panel */
  onOpenAgent: (toolUseId: string) => void
  /** the agent the panel is showing, so its card can say so */
  openAgent: string | null
  /** full bodies that have already been fetched */
  bodies: Record<string, string>
  /** pictures already fetched, by chip handle; `null` means main no longer has it */
  images: Record<string, string | null>
  /** ask for one — idempotent, and remembers the miss */
  onImage: (imageId: string) => void
  /** the one Retry, offered by a crash / timeout row and by the read banner */
  onRetry: () => void
  /** the Windows path of a file an agent named, if it is in the output folder */
  outputFile: (seen: string) => string | null
  /** clicking a file always opens it, in its own app */
  onOpenOutput: (abs: string) => void
  /** …and Preview is the separate, smaller thing beside it */
  onPreviewOutput: (abs: string) => void
  /** scroll this log to a row */
  onJump: (rowId: string) => void
  /** show another chat beside the log, or close it if it is the one showing */
  onPeekChat: (chatId: string) => void
  /** the chat showing beside the log, so the rows that point at it can say so */
  peekChat: string | null
  /** switch to another chat */
  onGoToChat: (chatId: string) => void
  /** the model this log's chat runs on, which a subagent's model is compared with */
  chatModel: string | null
}

/**
 * Memoised, and that is not a micro-optimisation.
 *
 * A streaming turn upserts the row it is filling ~25 times a second, and every
 * one of those is a new `entries` array in the store. Without this, each of them
 * re-rendered *every* row in the log — including the settled markdown above,
 * which now costs a parse — and the answer arrived in visible steps. Rows are
 * value objects the store replaces rather than mutates, so identity is an exact
 * test for "did this row change", and `handlers` is memoised in ChatView for
 * this to have anything to hold on to.
 */
export const LogRow = React.memo(function LogRow({
  entry,
  handlers,
  streaming = false,
  groupIndex = 0,
  groupSize = 1,
  sub,
  pair,
  pairStatus,
  answered
}: {
  entry: ChatEntry
  handlers: LogHandlers
  /** this is the row the running turn is writing into — reveal it smoothly */
  streaming?: boolean
  /**
   * A `task` row's place among the agents its message launched together.
   * Primitives rather than an object, so the memo still holds.
   */
  groupIndex?: number
  groupSize?: number
  /**
   * A `task` row's sub-log. A prop of its own, never on `handlers`: every frame
   * any running subagent sends replaces the store's `subagents` map, and while
   * that map rode in `handlers` each of those frames re-rendered every row in
   * the log. Six reviewers fanned out at once made scrolling crawl. Passed this
   * way, a frame re-renders only the one card whose agent sent it.
   */
  sub?: ChatEntry[]
  /**
   * The row on the other end of a relay, paired by chat and order in ChatView:
   * a `sent` row's reply, or the `sent` row a reply answers. Primitives, like
   * the group props, so the memo holds.
   */
  pair?: string
  /** how a `sent` row's paired reply ended */
  pairStatus?: ChatReplyStatus
  /**
   * The chat a turn row's answer went to, read off the brief that opened the
   * turn. Only the fallback for when the clock row carries no `delivered`.
   */
  answered?: string
}): React.ReactElement | null {
  switch (entry.kind) {
    case 'text':
      // Another chat's words: a card, never the wash. The wash means you typed
      // it, and an agent's brief or reply wearing it in another hue read as an
      // odd message from you.
      if (entry.role === 'you' && entry.relay) {
        return <RelayCard entry={entry} relay={entry.relay} handlers={handlers} pair={pair} />
      }
      if (entry.role === 'you') {
        return (
          <Line at={entry.at} role="you" color={CHAT.you} band>
            {entry.md && (
              <div
                style={{
                  fontSize: TYPE.prose,
                  lineHeight: TYPE.proseLine,
                  color: CHAT.text,
                  whiteSpace: 'pre-wrap',
                  // `pre-wrap` breaks at spaces and nowhere else, and half of
                  // what gets pasted into a composer has none — a URL, a
                  // Windows path, a stack frame — so the message ran straight
                  // out through the right edge of its own tinted band. This
                  // breaks only what would not fit, so ordinary prose is
                  // untouched.
                  overflowWrap: 'anywhere'
                }}
              >
                {/* One block per line so a newline you typed can sit further
                    apart than a wrap (`lineBreakGap`). Each block keeps its own
                    `\n`: a single trailing newline in a `pre-wrap` block draws
                    no extra line (the reason autosizing mirrors append a
                    character), but it stays in the text node, so a selection
                    across the bubble still copies with its line breaks —
                    `selectionMarkdown` reads between-block text through
                    `Range.toString()`, which knows nothing of block edges.
                    `minHeight: 1lh` keeps a blank line a line tall whichever way
                    the engine sizes a block holding only a newline. */}
                {entry.md.split('\n').map((line, n, all) => (
                  <span
                    key={n}
                    style={{
                      display: 'block',
                      minHeight: '1lh',
                      marginTop: n > 0 ? TYPE.lineBreakGap : 0
                    }}
                  >
                    <Hi>{n < all.length - 1 ? `${line}\n` : line}</Hi>
                  </span>
                ))}
              </div>
            )}
            {entry.chips && entry.chips.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  // Pictures are blocks, labels are inline-ish; aligning to the
                  // start keeps a thumbnail from stretching a row of text chips
                  // to its own height.
                  alignItems: 'flex-start',
                  gap: 14,
                  flexWrap: 'wrap',
                  marginTop: entry.md ? 10 : 0,
                  fontFamily: MONO,
                  fontSize: TYPE.gutter,
                  color: CHAT.dim3
                }}
              >
                {entry.chips.map((c, i) =>
                  c.kind === 'image' && c.imageId ? (
                    <Thumb key={`${c.name}-${i}`} imageId={c.imageId} handlers={handlers} />
                  ) : (
                    <span key={`${c.name}-${i}`} title={c.detail}>
                      {c.kind === 'image' ? '▣' : c.kind === 'path' ? '≡' : '⌘'} {c.name}
                    </span>
                  )
                )}
              </div>
            )}
            {entry.queued && (
              /*
               * A message that has not been written into the CLI yet. It sits
               * under the text rather than beside the timestamp because it is a
               * fact about *this* message and it stops being true — the tag is
               * removed by an upsert on the same row the moment the turn opens.
               *
               * Deliberately not a clock: nothing is being spent while a
               * message waits, and a second number counting next to the running
               * turn's is exactly the reading this whole change removes.
               */
              <div
                style={{
                  marginTop: 8,
                  fontFamily: MONO,
                  fontSize: TYPE.gutter,
                  color: entry.queued === 'unsent' ? CHAT.danger : CHAT.dim3
                }}
              >
                {entry.queued === 'unsent' ? '⊘ not sent' : '◷ queued'}
              </div>
            )}
          </Line>
        )
      }
      return <ClaudeText entry={entry} streaming={streaming} />

    case 'thinking':
      return <Thinking at={entry.at} md={entry.md} />

    case 'tool':
      return <ToolCard entry={entry} handlers={handlers} />

    case 'cmd':
      return <CmdRow entry={entry} handlers={handlers} />

    case 'question':
      // A question to you is the one thing in an orchestrator's log addressed
      // to you rather than to an agent, so it wears the question register
      // (`hold`, as the AskUserQuestion record does) on a card of its own and
      // says it is for you in the role word. The open/answered reading is the
      // band's (see OpenQuestionsBand): the row is history and stays as it is.
      return (
        <Line at={entry.at} role="for you" color={CHAT.hold}>
          <div
            style={{
              background: CHAT.inset,
              border: `1px solid ${CHAT.hold}`,
              borderRadius: CHAT.radiusCard,
              padding: '4px 15px 10px'
            }}
          >
            <Md src={entry.md} />
          </div>
        </Line>
      )

    case 'sent':
      return (
        <SentRow
          entry={entry}
          handlers={handlers}
          groupIndex={groupIndex}
          groupSize={groupSize}
          pair={pair}
          pairStatus={pairStatus}
        />
      )


    case 'ask':
      // Once answered the chosen option keeps a tick while the rest go grey: the
      // options not taken are the record of what the decision was between.
      //
      // Three things the chips alone leave out, and all three are decisions the
      // record has to keep: whether the question took one answer or several
      // (`choose any` vs a single tick reads as a *failed* multi-select
      // otherwise), an **Other** answer, which is a value matching no option and
      // so ticks nothing at all, and the notes typed against it. The chosen
      // option's **preview** is here too, because it is what the model was
      // shown — it travels back in `annotations[question].preview`.
      return (
        <Line at={entry.at} role="ask" color={CHAT.hold}>
          {entry.questions.map((q, qi) => {
            const answer = entry.answers.find((a) => a.question === q.question)
            const values = answer?.values ?? []
            const typed = values.filter((v) => !q.options.some((o) => o.label === v))
            const preview = q.options.find((o) => values.includes(o.label))?.preview
            return (
              <div key={qi} style={{ marginBottom: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 9,
                    marginBottom: 8,
                    flexWrap: 'wrap'
                  }}
                >
                  {q.header && (
                    <span
                      style={{
                        fontFamily: MONO,
                        fontSize: 10,
                        letterSpacing: '.04em',
                        textTransform: 'uppercase',
                        padding: '2px 6px',
                        border: `1px solid ${CHAT.border}`,
                        borderRadius: CHAT.radius,
                        color: CHAT.hold,
                        flex: 'none'
                      }}
                    >
                      {q.header}
                    </span>
                  )}
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflowWrap: 'anywhere',
                      fontSize: TYPE.prose,
                      lineHeight: TYPE.proseLine,
                      color: CHAT.prose
                    }}
                  >
                    {q.question}
                  </span>
                  <span style={{ ...mono, fontSize: TYPE.gutter, color: CHAT.dim4 }}>
                    {q.multiSelect ? 'choose any' : 'choose one'}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                  {q.options.map((o) => {
                    const picked = values.includes(o.label)
                    return (
                      <span
                        key={o.label}
                        title={o.description}
                        style={{
                          fontFamily: MONO,
                          fontSize: TYPE.mono,
                          padding: '5px 11px',
                          border: `1px solid ${picked ? CHAT.hold : CHAT.border}`,
                          borderRadius: CHAT.radius,
                          color: picked ? CHAT.text : CHAT.dim3,
                          background: picked ? CHAT.inset : 'transparent'
                        }}
                      >
                        {picked ? '✓ ' : ''}
                        {o.label}
                      </span>
                    )
                  })}
                  {typed.map((t) => (
                    <span
                      key={t}
                      title="answered in the user's own words"
                      style={{
                        fontFamily: MONO,
                        fontSize: TYPE.mono,
                        padding: '5px 11px',
                        border: `1px dashed ${CHAT.hold}`,
                        borderRadius: CHAT.radius,
                        color: CHAT.text,
                        background: CHAT.inset
                      }}
                    >
                      ✓ {t}
                    </span>
                  ))}
                </div>
                {answer?.notes && (
                  <div style={{ ...mono, color: CHAT.dim3, marginTop: 6 }}>
                    notes: {answer.notes}
                  </div>
                )}
                {preview && (
                  // Capped here, unlike in the pinned card: this is history, and
                  // a 28-line mockup would otherwise own the log every time you
                  // scrolled past the decision it belongs to.
                  <div
                    style={{
                      marginTop: 8,
                      maxHeight: 300,
                      overflow: 'auto',
                      padding: '6px 12px',
                      background: CHAT.inset,
                      border: `1px solid ${CHAT.borderCard}`,
                      borderRadius: CHAT.radiusCard
                    }}
                  >
                    <Preview src={preview} />
                  </div>
                )}
              </div>
            )
          })}
        </Line>
      )

    case 'plan':
      // The body renders here, in its place in time, so the transcript stays a
      // complete record; the *buttons* are pinned above the composer, so a
      // decision cannot scroll away behind twenty tool calls.
      return (
        <Line at={entry.at} role="plan" color={CHAT.hold}>
          <div
            style={{
              background: CHAT.inset,
              border: `1px solid ${CHAT.borderCard}`,
              borderRadius: CHAT.radiusCard,
              padding: '4px 15px 12px',
              opacity: entry.state === 'cancelled' ? 0.7 : 1
            }}
          >
            <Md src={entry.md} />
            {entry.state !== 'pending' && (
              <div style={{ ...mono, color: CHAT.dim3, marginTop: 6 }}>{entry.state}</div>
            )}
          </div>
        </Line>
      )

    case 'task':
      return (
        <TaskRow
          entry={entry}
          handlers={handlers}
          groupIndex={groupIndex}
          groupSize={groupSize}
          sub={sub}
        />
      )

    case 'shell':
      return <ShellRow entry={entry} handlers={handlers} />

    case 'todo':
      // Always one line — it changed nothing on disk; the *fold* (current state)
      // is the strip above the composer.
      return (
        <Line at={entry.at} role="todo" color={CHAT.dim2}>
          <div style={{ ...mono, color: CHAT.dim3, paddingTop: 3 }}>
            <Hi>{entry.text}</Hi>
          </div>
        </Line>
      )

    case 'stop':
      // Muted for an interrupt, red for a crash. Colour in this chrome means
      // *attend to this*; an interrupt is something the user just did, so it
      // earns a role word and nothing more.
      return (
        <Line
          at={entry.at}
          role="stop"
          color={entry.tone === 'alert' ? CHAT.danger : CHAT.stop}
        >
          <Card tone={entry.tone === 'alert' ? CHAT.danger : undefined}>
            {/* A crash row carries the CLI's own message, which can be a whole
                paragraph with a path in it — it wraps inside the card rather
                than running past the retry button. */}
            <span
              style={{
                minWidth: 0,
                overflowWrap: 'anywhere',
                color: entry.tone === 'alert' ? CHAT.danger : CHAT.dim
              }}
            >
              <Hi>{entry.text}</Hi>
            </span>
            {entry.retry && (
              // Never automatic: a respawn costs a process and a 14.6 MB-class
              // transcript read, and a crash loop that retried itself would be
              // invisible. The 60s-timeout row especially — a genuinely wedged
              // CLI would otherwise be respawned every minute all day.
              <button
                onClick={handlers.onRetry}
                style={{
                  ...mono,
                  marginLeft: 'auto',
                  border: `1px solid ${CHAT.border}`,
                  background: 'transparent',
                  color: CHAT.dim2,
                  padding: '2px 10px',
                  cursor: 'pointer'
                }}
              >
                retry
              </button>
            )}
          </Card>
        </Line>
      )

    case 'divider':
      // No meta line and no `Line`: a divider is not something anybody said, and
      // it now starts where every row's text starts without a spacer column to
      // hold it there.
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px' }}>
          <span style={{ ...mono, color: CHAT.dim3, flex: 'none' }}>{entry.text}</span>
          <span style={{ flex: 1, height: 1, background: CHAT.borderSoft }} />
        </div>
      )

    case 'compact':
      return <CompactRow entry={entry} handlers={handlers} />

    case 'turn':
      // A compaction in progress replaces the clock with the *same band* the
      // finished compaction draws. That is the whole design: "compacting" and
      // "compacted" are one object in two states, in one place in the log, so
      // the thing you watched happen is the thing you scroll back to. A generic
      // `working · 2m` said nothing about the two minutes it was counting.
      if (entry.durationMs === undefined && entry.phase === 'compacting') {
        return (
          <CompactBand tone={CHAT.hold} running>
            <span aria-hidden style={{ opacity: 0.85 }}>⧉</span>
            <span>compacting context</span>
            <Dots color={CHAT.hold} />
            <span style={{ color: CHAT.dim3, letterSpacing: 0 }}>
              <Elapsed since={entry.startedAt} />
            </span>
          </CompactBand>
        )
      }
      // The turn clock, in the log where the eye already is — live while the turn
      // runs, frozen in place at `result`. Not a header chip: the header is three
      // readings and no fourth, and a separate activity lane was the thing an
      // earlier variant lost on.
      return (
        <>
          <Line at={entry.at} role="run" color={CHAT.dim2}>
            <Card>
              {entry.durationMs === undefined ? (
                <>
                  <Dots />
                  <span>working ·</span>
                  <Elapsed since={entry.startedAt} />
                  <Tokens tokens={entry.tokens} />
                  {/* Discoverability for interrupt, on screen exactly when it is
                      usable and nowhere else. */}
                  <span style={{ color: CHAT.dim3 }}>· esc interrupts</span>
                </>
              ) : (
                <span>
                  done · <Elapsed since={0} until={entry.durationMs} />{' '}
                  <Tokens tokens={entry.tokens} />
                </span>
              )}
            </Card>
          </Line>
          {entry.durationMs !== undefined && (entry.delivered || answered) && (
            <DeliveredMark
              chat={entry.delivered?.chat ?? (answered as string)}
              error={entry.delivered?.error}
              handlers={handlers}
            />
          )}
        </>
      )
  }
})

/** How often the reveal advances. 30 fps — text has no motion to alias. */
const REVEAL_TICK = 33
/**
 * How long the reveal takes to catch up with whatever is outstanding.
 *
 * Measured on the host against `claude -p --include-partial-messages`: prose
 * arrives in **~68-character jumps about every 460 ms**, nine paint steps for a
 * 554-character paragraph. That cadence is Claude Code's, not this app's — the
 * frames really do land that far apart — and it is the whole of "streaming feels
 * choppy": the log lurches a line and a half at a time and then sits still.
 * Coalescing on main cannot help, because the source is already coarser than any
 * window worth batching over.
 *
 * So the buffer is drained at a steady rate instead. 420 ms is deliberately just
 * under the observed arrival interval: each chunk finishes revealing a moment
 * before the next one lands, which is continuous motion rather than a typewriter
 * that visibly falls behind. It is a *rate*, not a delay — a big chunk drains
 * proportionally faster, so the text on screen can never lag the model by more
 * than one interval however fast the model goes.
 */
const REVEAL_CATCHUP = 420

/**
 * The one row a running turn is writing into, revealed at a steady rate.
 *
 * It starts from whatever the row already held when it mounted and smooths only
 * what arrives *after* — so a chat reopened mid-turn, a settle, and every row of
 * history paint instantly, and nothing ever re-types itself.
 */
function ClaudeText({
  entry,
  streaming
}: {
  entry: Extract<ChatEntry, { kind: 'text' }>
  streaming: boolean
}): React.ReactElement {
  const target = entry.md
  const [shown, setShown] = React.useState(target.length)

  React.useEffect(() => {
    // The turn ended (or this was never the live row): everything is on screen.
    // A typewriter still running after the answer is finished is worse than no
    // smoothing at all.
    //
    // `shown` is caught up rather than just left alone, because it outlives the
    // turn. The reveal is a *rate*, so it is always a little behind when the
    // answer lands — freezing it there left the row holding a count from the
    // middle of a paragraph it has since painted whole, and anything that
    // flagged the row `streaming` again read that count as "start from here" and
    // re-typed the rest. Nothing may re-type itself; this is what makes that
    // true after the first render as well as at it.
    if (!streaming) {
      if (shown < target.length) setShown(target.length)
      return
    }
    if (shown >= target.length) return
    const t = setInterval(() => {
      setShown((n) => {
        if (n >= target.length) return target.length
        const behind = target.length - n
        return Math.min(target.length, n + Math.max(1, Math.ceil((behind * REVEAL_TICK) / REVEAL_CATCHUP)))
      })
    }, REVEAL_TICK)
    return () => clearInterval(t)
  }, [streaming, target, shown])

  const md = streaming ? target.slice(0, Math.min(shown, target.length)) : target
  return (
    <Line at={entry.at} role="claude" color={CHAT.claude}>
      <Md src={md} />
    </Line>
  )
}

/**
 * An attached picture, in the `you` row that sent it.
 *
 * A chip used to read `▣ image` and that was all you ever got back — the
 * transcript records no filename (the API's image block has nowhere to put one),
 * so the label was the same four characters whether you had pasted a screenshot
 * of a stack trace or a design mock. The picture is its own label.
 *
 * **The bytes are fetched, not carried.** The chip holds a handle and this asks
 * for it on mount (see ChatChip.imageId): a screenshot is a megabyte or two of
 * base64, and a `you` row is copied and re-shipped every time its turn updates.
 *
 * Click to open it in `ImageViewer`, over the whole window. It used to grow in
 * place to 70vh, which moved every row under it and still left a screenshot
 * smaller than the screen it was taken of. There is no "open externally" — the
 * picture only exists as a `data:` URL, and this app's `openExternal` allows
 * http/https/mailto precisely so that a URL from a model can never reach the
 * shell. So the app is where it opens.
 *
 * It is not `data-click`. That rule lifts with a brightness filter, which is
 * tuned for a near-`--card` surface; on a picture it is applied to the pixels
 * themselves, and a screenshot of a light page went white and unreadable under
 * the pointer. So the hover lights the frame instead and leaves the picture
 * alone — a colour change, never a height (see the log's tail pinning).
 */
function Thumb({
  imageId,
  handlers
}: {
  imageId: string
  handlers: LogHandlers
}): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const [lit, setLit] = React.useState(false)
  const url = handlers.images[imageId]
  const { onImage } = handlers
  React.useEffect(() => {
    onImage(imageId)
  }, [onImage, imageId])

  // `undefined` is "not asked yet", `null` is "main no longer holds it" — the
  // second is a real answer and has to read as the labelled chip it replaces
  // rather than as a picture that is still loading.
  if (url === null) {
    return <span title="the picture is no longer held in memory">▣ image</span>
  }
  if (url === undefined) {
    return <span style={{ color: CHAT.dim4 }}>▣ …</span>
  }
  return (
    <>
      <img
        src={url}
        alt="attached image"
        onClick={() => setOpen(true)}
        onMouseEnter={() => setLit(true)}
        onMouseLeave={() => setLit(false)}
        title="Click to view"
        style={{
          display: 'block',
          // Capped in both directions so a panorama cannot set the row's height and
          // a tall screenshot cannot own the window. `contain` rather than `cover`:
          // a cropped thumbnail of a screenshot is unreadable, which defeats it.
          maxWidth: '100%',
          maxHeight: 150,
          objectFit: 'contain',
          border: `1px solid ${lit ? CHAT.dim3 : CHAT.borderCard}`,
          borderRadius: CHAT.radius,
          // The wash behind a `you` row is translucent; a transparent PNG dropped
          // on it would read as whatever happens to be underneath, so it gets a
          // ground of its own.
          background: CHAT.inset,
          cursor: 'zoom-in',
          transition: 'border-color .12s'
        }}
      />
      {open && <ImageViewer src={url} onClose={() => setOpen(false)} />}
    </>
  )
}

/**
 * One picture over the whole window, the way Discord opens an attachment: a
 * dark scrim, the image as large as fits and never scaled up past its own
 * pixels (a small screenshot blown up is blurrier, not more readable), and
 * any click off the picture or Esc to close.
 *
 * Portalled to `body`, because the log columns carry CSS `zoom`, which would
 * scale a fixed box inside them along with its edges — the same trap the
 * chat-zoom rule documents for the view root — and a picture must open at the
 * window's size whatever the log is zoomed to. It covers the title bar too, so
 * it opts out of the title bar's drag region, which would otherwise swallow a
 * click on the top strip of the scrim before the page ever saw it.
 *
 * Esc is taken in the **capture** phase and `preventDefault`ed. ChatView's
 * window-level listener reads Esc as "interrupt the turn" (and a second as "open
 * the revert picker"), skips anything already defaultPrevented, and is not a
 * dialog in the store's sense — so without this, closing a picture would stop
 * whatever Claude was doing.
 *
 * A portal moves the DOM, not the React tree: events still bubble to the log's
 * own handlers. The one that matters is the log's `onContextMenu`, which would
 * open its Copy/Find menu *under* this scrim, so the right-click stops here.
 */
export function ImageViewer({ src, onClose }: { src: string; onClose: () => void }): React.ReactElement {
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  return createPortal(
    <div
      onClick={onClose}
      onContextMenu={(e) => e.stopPropagation()}
      style={
        {
          position: 'fixed',
          inset: 0,
          zIndex: 100,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--viewer)',
          cursor: 'zoom-out',
          animation: 'vover .12s ease',
          WebkitAppRegion: 'no-drag'
        } as React.CSSProperties
      }
    >
      <img
        src={src}
        alt="attached image"
        onClick={(e) => e.stopPropagation()}
        style={{
          display: 'block',
          maxWidth: 'calc(100vw - 80px)',
          maxHeight: 'calc(100vh - 80px)',
          objectFit: 'contain',
          borderRadius: CHAT.radius,
          // The thumbnail's reason again: a transparent PNG needs a ground of
          // its own, and on this scrim dark text in one would simply vanish.
          background: CHAT.inset,
          boxShadow: '0 24px 60px -20px var(--shadow)',
          cursor: 'default'
        }}
      />
    </div>,
    document.body
  )
}

/** Three-dot working indicator, reusing the app's existing vthink keyframes. */
export function Dots({ color = CHAT.you }: { color?: string }): React.ReactElement {
  return (
    <span style={{ display: 'inline-flex', gap: 3, alignItems: 'center', flex: 'none' }}>
      {[0, 1, 2].map((n) => (
        <span
          key={n}
          style={{
            width: 4,
            height: 4,
            borderRadius: '50%',
            background: color,
            animation: `vthink 1.1s ${n * 0.16}s infinite ease-in-out`
          }}
        />
      ))}
    </span>
  )
}

/**
 * Thinking sits on the `claude` row in the mockup — one italic line with a
 * `show` on the right, above the prose it led to. It keeps its own row here
 * because main emits it as its own entry, but it wears the same clothes.
 */
function Thinking({ at, md }: { at: number; md: string }): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const first = md.trim().split('\n')[0] ?? ''
  return (
    <Line at={at} role="claude" color={CHAT.claude}>
      <div
        onClick={() => setOpen(!open)}
        data-click
        style={{ display: 'flex', alignItems: 'baseline', gap: 9, cursor: 'pointer', userSelect: 'none' }}
      >
        <div
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: TYPE.prose - 1,
            fontStyle: 'italic',
            // A token, not a hex: this was the one colour in the log mixed by
            // eye against the old page, so it was also the only one that did
            // not move when the page did.
            color: CHAT.dim3,
            lineHeight: 1.6,
            whiteSpace: open ? 'pre-wrap' : 'nowrap',
            overflowWrap: 'anywhere',
            overflow: 'hidden',
            textOverflow: 'ellipsis'
          }}
        >
          {open ? md : first}
        </div>
        <div style={{ flex: 'none', fontFamily: MONO, fontSize: TYPE.gutter, color: CHAT.dim3 }}>
          {open ? 'hide' : 'show'}
        </div>
      </div>
    </Line>
  )
}

function statusColor(status: ChatToolStatus): string {
  if (status === 'error') return CHAT.danger
  return CHAT.dim2
}

/**
 * How tall a body may be and still open itself.
 *
 * The rule below is "show me what changed, don't bury the conversation", and
 * past about fifteen lines a card stops doing the first and starts doing the
 * second: one 300-line diff pushes the answer that explains it off the top of
 * the window, and scrolling back through a turn becomes scrolling through its
 * machinery. Fifteen is roughly a card that still reads as an inset in a page
 * rather than as a page of its own.
 */
const AUTO_OPEN_LINES = 15

/** Lines in a body, without splitting the whole string to count them. */
function lineCount(text: string): number {
  if (!text) return 0
  let n = 1
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++
  return n
}

/**
 * The chapter break a compaction draws — rules to the edges, a label centred.
 *
 * One component for both states on purpose. A compaction is the only event in
 * the log that has a *before* and an *after* the user watches happen, and having
 * the running form and the settled form drawn by the same shell is what makes
 * the second read as the first having finished rather than as a new thing
 * appearing somewhere else. It is also the only row allowed to centre itself and
 * take the full width: everything else in the log is something somebody said,
 * and this is a break in the conversation rather than a part of it.
 *
 * `running` only lights the border in the band's own hue. **It does not pulse,
 * and nothing here may.** The chip already carries two moving things — the dots
 * and a ticking clock — and a third, applied to the whole chip, is the one that
 * reads as a flash: it fades the *text* along with the border, so the label you
 * are trying to read dims and brightens under you. A border that is simply on
 * says "this one is live" without moving at all, which is the whole job.
 */
function CompactBand({
  tone,
  running = false,
  onClick,
  title,
  children,
  below
}: {
  tone: string
  running?: boolean
  onClick?: () => void
  title?: string
  children: React.ReactNode
  /** the summary panel, under the rules rather than inside them */
  below?: React.ReactNode
}): React.ReactElement {
  return (
    // Vertical padding only: the log column's own edge is the margin, and a
    // break that inset itself further would stop reaching the edges it is
    // supposed to span.
    <div style={{ padding: '22px 0 20px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span style={{ flex: 1, height: 1, background: CHAT.border }} />
        <span
          onClick={onClick}
          title={title}
          data-click={onClick ? '' : undefined}
          style={{
            ...mono,
            flex: 'none',
            display: 'flex',
            alignItems: 'center',
            gap: 9,
            minWidth: 0,
            color: tone,
            // Small caps at a letterspacing is this app's label idiom — the
            // outline rail's header, a question's category chip — and is what
            // stops a break reading as something somebody said.
            fontSize: TYPE.gutter,
            letterSpacing: '.06em',
            textTransform: 'uppercase',
            padding: '4px 13px',
            border: `1px solid ${running ? tone : CHAT.border}`,
            borderRadius: CHAT.radius,
            background: CHAT.inset,
            cursor: onClick ? 'pointer' : undefined
          }}
        >
          {children}
        </span>
        <span style={{ flex: 1, height: 1, background: CHAT.border }} />
      </div>
      {below}
    </div>
  )
}

/**
 * A finished compaction: what it cost, and — behind a click — what it kept.
 *
 * **Collapsed by default, and that is the point of the row.** The summary is
 * written *for the model*: hundreds of lines of "Primary Request and Intent",
 * restating a conversation the reader has just scrolled through. Open, it is the
 * largest thing in the log at the moment it is least worth reading. Closed, the
 * row still says the one thing that matters at a glance — the history above it
 * is a summary now — and the text is one click away, because it is also the
 * exact thing the agent believes about everything above and the only way to see
 * what a compaction dropped.
 */
function CompactRow({
  entry,
  handlers
}: {
  entry: Extract<ChatEntry, { kind: 'compact' }>
  handlers: LogHandlers
}): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const full = handlers.bodies[entry.id]
  const text = full ?? entry.summary
  const span =
    entry.preTokens !== null && entry.postTokens !== null
      ? `${tok(entry.preTokens)} → ${tok(entry.postTokens)}`
      : null

  const toggle = (): void => {
    if (!entry.summary) return
    // Main clipped it on the way out and still holds the rest — the same
    // arrangement a tool body has, asked for the first time it is opened.
    if (!open && entry.truncated) handlers.onExpand(entry.id)
    setOpen(!open)
  }

  return (
    <CompactBand
      tone={CHAT.hold}
      onClick={entry.summary ? toggle : undefined}
      title={entry.summary ? 'What the compaction kept' : undefined}
      below={
        open && entry.summary ? (
          <div
            style={{
              marginTop: 12,
              padding: '4px 15px 10px',
              background: CHAT.inset,
              border: `1px solid ${CHAT.borderCard}`,
              borderRadius: CHAT.radiusCard
            }}
          >
            <Md src={text} />
            {entry.truncated && !full && (
              <div style={{ ...mono, color: CHAT.dim3, marginTop: 4 }}>…</div>
            )}
          </div>
        ) : null
      }
    >
      {/* Two joined links: the conversation continues, but not intact. */}
      <span aria-hidden style={{ opacity: 0.85 }}>⧉</span>
      <Hi>context compacted</Hi>
      {span && <span style={{ color: CHAT.dim3 }}>{span}</span>}
      {/* Only when the CLI said which. A compaction the user asked for and one
          the window forced are different events, and guessing between them is
          worse than saying neither. */}
      {entry.trigger && <span style={{ color: CHAT.dim3 }}>{entry.trigger}</span>}
      {entry.summary && (
        <span style={{ color: CHAT.dim3, letterSpacing: 0, textTransform: 'none' }}>
          {open ? 'hide summary' : 'summary'}
        </span>
      )}
    </CompactBand>
  )
}

/**
 * A slash command's row — and the one place in the log that is closed by default.
 *
 * Two different things arrive as `cmd` and they are told apart by `title`:
 *
 *   **A Skill** (`/brag`, `/release`) has one. Its "output" is the skill's own
 *   SKILL.md, in full — hundreds of lines of instructions addressed to the model,
 *   which the log rendered as markdown in place. That is the whole file dumped
 *   into the conversation: it buries the message that invoked it and the answer
 *   that follows, and none of it is something anybody said. So the row states
 *   *what was loaded and how big it was* and keeps the text one click away. It is
 *   still in the log — dropping it would make the transcript lie about what
 *   entered the model's context — just not spread across two screens of it.
 *
 *   **A local command's stdout** (`/context`) has no title and is terminal
 *   output, so it stays exactly as it was: open, and in a card that keeps its own
 *   line breaks. It is short by construction (main clips at 60 lines), it is
 *   addressed to *you*, and `/context` draws an ASCII meter that reflowing into a
 *   paragraph destroys.
 *
 * The size rule is `AUTO_OPEN_LINES`, shared with the tool cards, so a one-line
 * skill still opens and nothing new has to be learned to predict which do.
 */
function CmdRow({
  entry,
  handlers
}: {
  entry: Extract<ChatEntry, { kind: 'cmd' }>
  handlers: LogHandlers
}): React.ReactElement {
  const full = handlers.bodies[entry.id]
  const text = full ?? entry.md
  const lines = lineCount(entry.md)
  // Same deferred default as ToolCard, and for a weaker version of the same
  // reason: a click has to survive the wholesale row replacement at the turn's
  // settle, which a flag stored on the entry would not.
  const [choice, setChoice] = React.useState<boolean | null>(null)
  const open = choice ?? !(lines > AUTO_OPEN_LINES || entry.truncated)

  if (!entry.title) {
    return (
      <Line at={entry.at} role="cmd" color={CHAT.dim2}>
        <Card>
          {/* Terminal output, so it keeps its own line breaks — but a `/context`
              meter or a `git log --oneline` line is routinely wider than the
              card, and `pre-wrap` alone would carry it out through the border. */}
          <span style={{ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            <Hi>{entry.md}</Hi>
          </span>
        </Card>
        {entry.truncated && <div style={{ ...mono, color: CHAT.dim3, marginTop: 4 }}>…</div>}
      </Line>
    )
  }

  const toggle = (): void => {
    if (!entry.md) return
    // Main clipped it on the way out and still holds the rest; ask for it the
    // first time it is opened, exactly as a clipped tool body does.
    if (!open && entry.truncated) handlers.onExpand(entry.id)
    setChoice(!open)
  }

  return (
    <Line at={entry.at} role="cmd" color={CHAT.cmd}>
      <Card onClick={entry.md ? toggle : undefined}>
        <span
          style={{
            color: CHAT.cmd,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          <Hi>{entry.title}</Hi>
        </span>
        {entry.md && (
          <>
            {/* What the row is standing in for. `+` where main clipped it: this
                counts what arrived, not what exists. */}
            <span style={{ color: CHAT.dim3, flex: 'none' }}>
              {lines}
              {entry.truncated ? '+' : ''} {lines === 1 ? 'line' : 'lines'} loaded
            </span>
            <span
              style={{ marginLeft: 'auto', flex: 'none', fontSize: TYPE.gutter, color: CHAT.dim3 }}
            >
              {open ? 'hide' : 'show'}
            </span>
          </>
        )}
      </Card>
      {open && entry.md && (
        // An inset panel rather than bare markdown on the page. What is in here
        // is a file the model was handed, not prose addressed to you, and the
        // page fill is reserved for the latter.
        <div
          style={{
            marginTop: 6,
            padding: '4px 15px 10px',
            background: CHAT.inset,
            border: `1px solid ${CHAT.borderCard}`,
            borderRadius: CHAT.radiusCard
          }}
        >
          <Md src={text} />
          {entry.truncated && !full && (
            <div style={{ ...mono, color: CHAT.dim3, marginTop: 4 }}>…</div>
          )}
        </div>
      )}
    </Line>
  )
}

/**
 * **Open by default and truncated — inverted from the obvious default.** An edit
 * shows its diff and a command shows the tail of its output; a read and a search
 * collapse to their card. A read changed nothing; a diff is what you scrolled
 * back for. Collapse-everything was rejected for making the common case a click.
 *
 * The exception is size (AUTO_OPEN_LINES), and it is the same argument rather
 * than a retreat from it: a body only shows what changed while it is small
 * enough to be read in place.
 */
function ToolCard({
  entry,
  handlers
}: {
  entry: Extract<ChatEntry, { kind: 'tool' }>
  handlers: LogHandlers
}): React.ReactElement {
  const full = handlers.bodies[entry.id]
  const text = full ?? entry.body.text
  const expandable = entry.body.kind !== 'none' && !!entry.body.text
  const lines = lineCount(entry.body.text)
  const quiet =
    entry.role === 'read' ||
    entry.body.kind === 'none' ||
    // A cancelled card collapses: its synthetic result carries only the refusal
    // sentence, so an open card would be a card showing nothing.
    entry.status === 'cancelled' ||
    // `truncated` means main already clipped it, so it is longer than whatever
    // this counts — a body that long is never opened for you.
    entry.body.truncated ||
    lines > AUTO_OPEN_LINES

  /**
   * `null` until you touch it, and that is what makes the size rule work at all.
   *
   * A tool card mounts while the call is still *running*, with no body and no
   * length to judge — `useState(!quiet)` read that empty body once and kept the
   * answer, so every card that finished after it appeared opened itself however
   * long the output turned out to be. Deriving the default instead lets the
   * result decide when it lands, while a click still wins for good: the entry is
   * replaced wholesale at the turn's settle, and a flag on the entry would have
   * been thrown away with it.
   */
  const [choice, setChoice] = React.useState<boolean | null>(null)
  const open = choice ?? !quiet

  /**
   * A diff's rows, with the `+`/`-`/` ` sign split off and the rest highlighted.
   *
   * The language comes off `entry.title`, which for `Edit`/`Write`/`MultiEdit`/
   * `NotebookEdit` **is** the file path (see `toolTitle` in `chatMapper`), so
   * nothing new has to cross the wire to know that a body is Java.
   *
   * Each line is tokenized on its own rather than the body being treated as one
   * document, and that is the honest reading: a diff is non-contiguous hunks, so
   * a `/*` opened in one hunk has no business colouring the next. The cost is
   * that a genuinely multi-line string inside a single hunk loses its colour
   * after the first row, which is the smaller of the two wrongs.
   *
   * The sign keeps its own span so the columns still line up — it is structure,
   * not code, and feeding it to the tokenizer would make `-foo` a subtraction.
   */
  const rows = React.useMemo(() => {
    if (entry.body.kind !== 'diff') return []
    const lang = langForPath(entry.title)
    return text.split('\n').map((l) => {
      const sign = l[0] === '+' || l[0] === '-' ? l[0] : ''
      return { sign, toks: tokenize(sign ? l.slice(1) : l, lang) }
    })
  }, [entry.body.kind, entry.title, text])

  const toggle = (): void => {
    if (!expandable) return
    if (!open && entry.body.truncated) handlers.onExpand(entry.id)
    setChoice(!open)
  }

  /**
   * A file an agent left in the output folder. The card then behaves like a row
   * of the output tree: clicking it opens the file, always, with Preview as a
   * separate link. Show/hide moves onto its own label so the body stays
   * reachable.
   */
  const outputFile = entry.file && entry.status === 'ok' ? handlers.outputFile(entry.file) : null

  return (
    <Line at={entry.at} role={entry.role} color={CHAT.dim2}>
      <Card
        onClick={outputFile ? () => handlers.onOpenOutput(outputFile) : expandable ? toggle : undefined}
        title={outputFile ?? undefined}
      >
        <span
          style={{
            color: CHAT.text,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          <Hi>{entry.title}</Hi>
        </span>
        {entry.status === 'running' ? (
          <>
            <Dots />
            {/* A tool running past ~2s shows a number, so a fast Read never
                flickers one. */}
            <SlowClock since={entry.at} />
          </>
        ) : (
          // Allowed to shrink and to wrap, unlike the two chips beside it: a
          // result is usually `12 lines` but on a failure it is the tool's own
          // error sentence, which is as long as it is and has no reason to fit.
          <span
            style={{
              color: statusColor(entry.status),
              flex: '0 1 auto',
              minWidth: 0,
              overflowWrap: 'anywhere'
            }}
          >
            <Hi>{entry.result}</Hi>
          </span>
        )}
        {entry.status !== 'running' && entry.counts && <LineCounts counts={entry.counts} />}
        {outputFile && (
          <span
            className="vlink"
            title="Preview in the Output panel"
            onClick={(e) => {
              e.stopPropagation()
              handlers.onPreviewOutput(outputFile)
            }}
            style={{ marginLeft: 'auto', flex: 'none', fontSize: TYPE.gutter, color: CHAT.claude }}
          >
            Preview
          </span>
        )}
        {expandable && (
          <span
            onClick={
              outputFile
                ? (e) => {
                    e.stopPropagation()
                    toggle()
                  }
                : undefined
            }
            style={{
              marginLeft: outputFile ? undefined : 'auto',
              flex: 'none',
              fontSize: TYPE.gutter,
              color: CHAT.dim3
            }}
          >
            {/* A card that closed itself says how much it is holding, or the
                size rule reads as the app having lost the output. `+` where main
                clipped the body: this counts what arrived, not what exists. */}
            {open
              ? 'hide'
              : lines > AUTO_OPEN_LINES
                ? `show ${lines}${entry.body.truncated ? '+' : ''} lines`
                : 'show'}
          </span>
        )}
      </Card>

      {open && entry.body.kind === 'diff' && (
        <div
          style={{
            ...mono,
            marginTop: 6,
            border: `1px solid ${CHAT.borderCard}`,
            background: CHAT.inset,
            borderRadius: CHAT.radiusCard,
            // The rounded corner has to clip the tinted rows, or a `+` line at
            // the top of a diff paints its green back into the square corner.
            overflow: 'hidden',
            overflowX: 'auto'
          }}
        >
          {rows.map((r, i) => (
            <div
              key={i}
              style={{
                whiteSpace: 'pre',
                // **A row is as wide as the widest row, not as wide as the
                // box.** These are blocks inside a horizontal scroller, so left
                // alone each one is exactly the *visible* width — scroll right
                // along a long changed line and its green stopped dead at the
                // fold, with the code continuing over bare card. `max-content`
                // sizes the row to its own text and `minWidth: 100%` keeps the
                // short ones spanning the box, so the tint always runs the full
                // length of the line it marks.
                width: 'max-content',
                minWidth: '100%',
                background:
                  r.sign === '+'
                    ? 'var(--ins-soft)'
                    : r.sign === '-'
                      ? 'var(--del-soft)'
                      : 'transparent',
                // What the sign and any uncoloured token inherit — full prose on a
                // changed line, dim on the context around it, the same two greys
                // the rows had before any of them were highlighted.
                color: r.sign ? CHAT.prose : CHAT.dim3,
                padding: '0 10px'
              }}
            >
              {/* A blank line still needs a space, or the row collapses and the
                  diff loses the gap between hunks. */}
              {r.sign || (r.toks.length ? null : ' ')}
              {r.toks.map((t, n) =>
                t.color ? (
                  <span key={n} style={{ color: t.color }}>
                    {t.text}
                  </span>
                ) : (
                  t.text
                )
              )}
            </div>
          ))}
          {entry.body.truncated && !full && (
            <div style={{ padding: '2px 10px', color: CHAT.dim3 }}>…</div>
          )}
        </div>
      )}

      {open && entry.body.kind === 'text' && (
        <div
          style={{
            ...mono,
            marginTop: 6,
            padding: '9px 12px',
            border: `1px solid ${CHAT.borderCard}`,
            background: CHAT.inset,
            borderRadius: CHAT.radiusCard,
            color: CHAT.dim,
            whiteSpace: 'pre-wrap',
            overflowX: 'auto'
          }}
        >
          <Hi>{text}</Hi>
        </div>
      )}
    </Line>
  )
}

/**
 * `41200` → `41.2k`. One decimal below 100k, none above — the same rule the
 * header meter's reading uses, and for the same reason: these are numbers you
 * watch climb, and rounding 41 200 to `41k` hides every change until the next
 * thousand lands.
 */
function tok(n: number): string {
  if (n < 1000) return String(n)
  const k = n / 1000
  return k < 100 ? `${Math.round(k * 10) / 10}k` : `${Math.round(k)}k`
}

/**
 * What the turn has cost, beside the clock that is already reporting on it.
 *
 * **Output tokens, and the arrow says so.** The other three readings are in the
 * tooltip because they cannot be added into one number honestly: the whole
 * context is re-sent with every message of a turn, so a summed input reads as a
 * cost the turn did not incur, and the context meter in the header is already the
 * answer to "how full is the window". Output is the one that only ever means work
 * this turn produced.
 *
 * Absent until the first message of the turn reports (`ChatTurnTokens` explains
 * why that is per message and not per token), and it renders nothing at all
 * rather than a `0` — a zero would read as a claim, where nothing reads as "not
 * yet", which is what it is.
 */
function Tokens({ tokens }: { tokens?: ChatTurnTokens }): React.ReactElement | null {
  if (!tokens || tokens.output === 0) return null
  const title = [
    `${tok(tokens.output)} output`,
    `${tok(tokens.input)} input`,
    `${tok(tokens.cacheRead)} cache read`,
    `${tok(tokens.cacheCreation)} cache write`
  ].join(' · ')
  // The separator is the span's own, exactly like the `· esc interrupts` sibling
  // beside it: inside `Card` these are flex children with a 10px gap, so a leading
  // space of its own would set this one reading further out than that one.
  return <span title={`${title} — this turn, subagents excluded`}>{`· ↓ ${tok(tokens.output)} tokens`}</span>
}

/** A duration that appears only once the call is genuinely slow. */
function SlowClock({ since }: { since: number }): React.ReactElement | null {
  const [show, setShow] = React.useState(Date.now() - since > 2000)
  React.useEffect(() => {
    if (show) return
    const t = setTimeout(() => setShow(true), 2000)
    return () => clearTimeout(t)
  }, [show])
  if (!show) return null
  return <Elapsed since={since} style={{ ...mono, color: CHAT.dim3 }} />
}

/**
 * Where a subagent's own work has got to, read off its sub-log.
 *
 * Free while the agent runs: main ships the forwarded frames as `task` events
 * whether or not anything is looking at them, so the store already holds every
 * agent's buffer and nothing has to be asked for to say what it is doing now.
 * `tools` counts calls made so far — the row's own `tools` is only reported at
 * the end, and an agent showing no count for two minutes reads as idle.
 */
export function agentProgress(sub: ChatEntry[] | undefined): { tools: number; latest: string | null } {
  if (!sub || sub.length === 0) return { tools: 0, latest: null }
  let tools = 0
  for (const e of sub) if (e.kind === 'tool' || e.kind === 'task' || e.kind === 'shell') tools++
  let latest: string | null = null
  for (let i = sub.length - 1; i >= 0 && latest === null; i--) {
    const e = sub[i]
    if (e.kind === 'tool') latest = `${e.role} ${e.title}`
    else if (e.kind === 'task') latest = `◆ ${e.agentType} ${e.description}`
    else if (e.kind === 'shell') latest = `$ ${e.description}`
    else if (e.kind === 'cmd') latest = e.title || 'command'
    else if (e.kind === 'thinking') latest = 'thinking'
    else if (e.kind === 'text' && e.role === 'claude' && e.md.trim()) {
      latest = e.md.trim().split('\n')[0].slice(0, 200)
    }
  }
  return { tools, latest }
}

/**
 * How a finished agent or command ended, as a labelled chip on a soft fill of
 * its colour: `✓ done`, `✗ failed`, or `■` and the status word for anything
 * else (`stopped`, `no report`, `unknown`) on the neutral track.
 *
 * A bare grey `✓` at the end of the line was the whole difference between a
 * running row and a finished one, and it read as neither. So success gets a
 * colour of its own now, but only this soft fill, which keeps a log full of
 * finished work quiet. The mark stays in front of the word so the shape still
 * says it without the hue. The line height is held under the mono line's, so a
 * row does not grow as the chip replaces the clock.
 */
function OutcomeChip({
  outcome,
  status
}: {
  outcome: 'done' | 'failed' | 'other'
  status: string
}): React.ReactElement {
  const look =
    outcome === 'done'
      ? { mark: '✓', word: 'done', fill: CHAT.doneFill, ink: CHAT.live }
      : outcome === 'failed'
        ? { mark: '✗', word: 'failed', fill: CHAT.failFill, ink: CHAT.danger }
        : { mark: '■', word: status || 'ended', fill: CHAT.track, ink: CHAT.dim2 }
  return (
    <span
      style={{
        flex: 'none',
        padding: '0 6px',
        borderRadius: CHAT.radius,
        lineHeight: '16px',
        background: look.fill,
        color: look.ink
      }}
    >
      {look.mark} {look.word}
    </span>
  )
}

/**
 * An agent's outcome in one line: the outcome chip, then what it cost.
 *
 * One component for the log card, the band and the panel, so the three can
 * never disagree about whether an agent finished.
 */
export function AgentStatus({
  entry,
  liveTools
}: {
  entry: Extract<ChatEntry, { kind: 'task' }>
  /** calls counted off the sub-log, for while the row has no total of its own */
  liveTools: number
}): React.ReactElement {
  if (entry.running) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none', color: CHAT.dim2 }}>
        <Dots color={CHAT.agent} />
        <Elapsed since={entry.at} />
        {liveTools > 0 && <span>· {calls(liveTools)}</span>}
      </span>
    )
  }
  const failed = entry.status === 'failed' || entry.status === 'error'
  const done = entry.status === 'completed'
  const tools = entry.tools ?? (liveTools || null)
  const stats = [
    entry.durationMs !== null ? secs(entry.durationMs) : null,
    tools !== null ? calls(tools) : null,
    entry.tokens !== null ? `${tok(entry.tokens)} tok` : null
  ].filter(Boolean)
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none', color: CHAT.dim2 }}>
      <OutcomeChip outcome={done ? 'done' : failed ? 'failed' : 'other'} status={entry.status} />
      {stats.length > 0 && <span>{stats.join(' · ')}</span>}
    </span>
  )
}

function calls(n: number): string {
  return `${n} ${n === 1 ? 'tool' : 'tools'}`
}

/** `42s`, `3m 05s` — an agent can run long enough that bare seconds stop reading. */
function secs(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

/**
 * The ledger: what a subagent and a background command are drawn in.
 *
 * **A table, not a card per item.** Agents one message launched are one
 * decision, so a fan-out is one bordered box with a header naming it (`◆ agents
 * · 3 in parallel`) and a row per agent, hairlines between them; a lone agent
 * or a command is the same box with one row. The hue is spent on the header and
 * nowhere else. These used to be separate cards each carrying a 2px hue rail
 * down a rounded left edge — the `you` bubble's rail in two more hues, so the
 * one device meant three things, and the rail bent round the corners. Do not
 * bring the rail back.
 *
 * Each row of a fan-out is still its own log row (`agentGroups` numbers them),
 * so the box is drawn in pieces: the first row carries the top edge and the
 * header, the last the bottom edge, and every row the sides. They meet because
 * the wrapper puts no vertical padding between pieces. Every piece is wholly
 * inside its own row, which matters: `.vchat-row` contains paint, and anything
 * drawn outside it is clipped.
 *
 * **The row is the click target, not the box.** It carries `data-click` and its
 * own fill, so the hover lift brightens that one row and leaves the edges the
 * neighbouring rows share alone. The row the agent panel is showing takes the
 * selected-row fill, the way the sidebar marks the session on screen, and its
 * `›` turns the header's hue.
 */
function Ledger({
  at,
  hue,
  glyph,
  label,
  index,
  size,
  on,
  onClick,
  title,
  children
}: {
  at: number
  hue: string
  glyph: string
  /** the header's words — only the first row of a group draws them */
  label: string
  index: number
  size: number
  /** the agent panel is showing this row */
  on: boolean
  onClick: (ev: React.MouseEvent) => void
  title: string
  children: React.ReactNode
}): React.ReactElement {
  const first = index === 0
  const last = index === size - 1
  const edge = `1px solid ${CHAT.borderCard}`
  const r = CHAT.radiusCard
  return (
    <div style={{ padding: `${first ? 6 : 0}px 10px ${last ? 6 : 0}px` }}>
      <div
        style={{
          borderLeft: edge,
          borderRight: edge,
          borderTop: first ? edge : undefined,
          borderBottom: last ? edge : undefined,
          borderRadius: `${first ? `${r} ${r}` : '0 0'} ${last ? `${r} ${r}` : '0 0'}`,
          // The row fills are square; this keeps them inside the rounded ends.
          overflow: 'hidden'
        }}
      >
        {first && (
          <div
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'baseline',
              padding: '5px 12px',
              background: CHAT.card,
              borderBottom: edge,
              fontFamily: MONO,
              fontSize: TYPE.gutter,
              // `Line`'s meta line, moved into the box: the same leading, the
              // same timestamp-then-role order, the same weight on the role.
              lineHeight: 1.2,
              userSelect: 'none'
            }}
          >
            <span style={{ color: CHAT.dim4 }}>{clock(at)}</span>
            <span style={{ color: hue, fontWeight: 500 }}>
              {glyph} {label}
            </span>
          </div>
        )}
        <div
          onClick={onClick}
          data-click=""
          title={title}
          style={{
            ...mono,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            minWidth: 0,
            padding: '8px 12px',
            background: on ? CHAT.hover : CHAT.inset,
            borderTop: first ? undefined : edge,
            color: CHAT.dim,
            cursor: 'pointer'
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
          <span aria-hidden style={{ flex: 'none', color: on ? hue : CHAT.dim4 }}>
            ›
          </span>
        </div>
      </div>
    </div>
  )
}

/**
 * One dispatched subagent, as a row of a ledger (see `Ledger`).
 *
 * It says three things: who and what for (type and description), what it was
 * asked (one line of the prompt), and — only while it runs — what it is doing
 * now (`↳` the latest step). The step line is there from the first frame with a
 * placeholder, so the row does not grow a line under the reader the moment the
 * first tool call lands.
 *
 * **It does not expand.** Clicking opens the agent panel beside the log. The
 * sub-log used to pour into the column right here, which pushed the
 * conversation down by however many steps the agent took and lost the reader's
 * place in it; the panel shows the same rows without moving the log a pixel.
 */
function TaskRow({
  entry,
  handlers,
  groupIndex,
  groupSize,
  sub
}: {
  entry: Extract<ChatEntry, { kind: 'task' }>
  handlers: LogHandlers
  groupIndex: number
  groupSize: number
  sub: ChatEntry[] | undefined
}): React.ReactElement {
  const progress = React.useMemo(() => agentProgress(sub), [sub])
  const on = handlers.openAgent === entry.toolUseId
  // A one-line peek, so the slice is cheap and the ellipsis does the rest — a
  // prompt can run to pages and only the first sentence is ever on screen here.
  const peek = entry.prompt.slice(0, 400).replace(/\s+/g, ' ').trim()

  return (
    <Ledger
      at={entry.at}
      hue={CHAT.agent}
      glyph="◆"
      label={groupSize > 1 ? `agents · ${groupSize} in parallel` : 'agent'}
      index={groupIndex}
      size={groupSize}
      on={on}
      onClick={() => handlers.onOpenAgent(entry.toolUseId)}
      title={on ? 'Showing in the agent panel — click to close it' : 'Open this agent'}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <span style={{ color: CHAT.text, flex: 'none' }}>{entry.agentType}</span>
        <ModelTag model={entry.model} against={handlers.chatModel} dot />
        <span
          style={{
            flex: 1,
            minWidth: 0,
            color: CHAT.text,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          <Hi>{entry.description}</Hi>
        </span>
        <AgentStatus entry={entry} liveTools={progress.tools} />
      </div>
      {peek && <div style={{ ...oneLine, color: CHAT.dim3, marginTop: 3 }}><Hi>{peek}</Hi></div>}
      {entry.running && (
        <div style={{ ...oneLine, color: CHAT.dim2, marginTop: 3 }}>
          ↳ {progress.latest ?? 'starting…'}
        </div>
      )}
    </Ledger>
  )
}

/**
 * The model something runs on, as a quiet label: `sonnet 5.5`, the header
 * chip's reading lowercased so it reads as a tag rather than a second name.
 *
 * `against` is the model of the chat it runs under. The tag is dim when the two
 * are the same model and normal text when they differ, so the agent or chat
 * running on something else is the one that stands out, with the two greys
 * that already exist rather than a new hue in three themes. `sameModel` is the
 * comparison because the two are routinely different spellings (an alias the
 * call named against the resolved id the chat reports), and it calls anything
 * it cannot read the same, so an unknown never lights up. Nothing at all when
 * there is no model to name.
 */
export function ModelTag({
  model,
  against,
  dot = false
}: {
  model: string | null | undefined
  against?: string | null
  /** lead with a `·`, for a tag that follows a name on one line */
  dot?: boolean
}): React.ReactElement | null {
  if (!model) return null
  const differs = !!against && !sameModel(model, against)
  return (
    <span
      title={differs ? `Model: ${model}, not this chat's ${modelName(against)}` : `Model: ${model}`}
      style={{
        flex: 'none',
        fontFamily: MONO,
        whiteSpace: 'nowrap',
        color: differs ? CHAT.text : CHAT.dim3
      }}
    >
      {dot ? '· ' : ''}
      {modelName(model).toLowerCase()}
    </span>
  )
}

/**
 * A chat's name as config has it now, or null once config no longer has it.
 * Looked up rather than carried: send_to_chat names a chat only by id, and a
 * renamed chat should read as what it is called now. A primitive, so the
 * selector re-renders nothing when another part of config changes.
 */
function useChatName(id: string | null): string | null {
  return useStore((s) => {
    if (!id) return null
    for (const p of s.config.projects) {
      const found = p.sessions.find((x) => x.id === id)
      if (found) return found.name
    }
    return null
  })
}

/**
 * The latest thing a chat is doing, for the `↳` line of a row that is waiting
 * on it: the newest tool call, agent or prose line. Walks back from the end and
 * stops at the first hit, because it runs in a store selector, on every frame
 * any chat streams.
 */
export function findLatestStep(entries: ChatEntry[] | undefined): string | null {
  if (!entries) return null
  for (let i = entries.length - 1, seen = 0; i >= 0 && seen < 200; i--, seen++) {
    const e = entries[i]
    if (e.kind === 'tool') return e.title
    if (e.kind === 'task') return `◆ ${e.agentType} ${e.description}`
    if (e.kind === 'shell') return `$ ${e.description}`
    if (e.kind === 'thinking') return 'thinking'
    if (e.kind === 'text' && e.role === 'claude' && e.md.trim()) {
      return e.md.trim().split('\n')[0].slice(0, 200)
    }
    if (e.kind === 'text' && e.role === 'you') return null
  }
  return null
}

/**
 * Another chat's name in a row that points at it. A click shows that chat beside
 * the log (the agent panel's slot), Ctrl+click goes to it. It stops the click,
 * because it sits inside rows that are click targets of their own.
 */
function ChatLink({
  chat,
  name,
  handlers
}: {
  chat: string
  name: string
  handlers: LogHandlers
}): React.ReactElement {
  return (
    <span
      onClick={(ev) => {
        ev.stopPropagation()
        if (ev.ctrlKey || ev.metaKey) handlers.onGoToChat(chat)
        else handlers.onPeekChat(chat)
      }}
      data-click=""
      title={`Show ${name} beside the log (Ctrl+click goes to it)`}
      style={{
        color: CHAT.agent,
        cursor: 'pointer',
        textDecoration: 'underline dotted',
        textUnderlineOffset: 3
      }}
    >
      {name}
    </span>
  )
}

/** Past this many lines, or `RELAY_FOLD_CHARS`, a relayed message opens folded. */
const RELAY_FOLD_LINES = 8
const RELAY_FOLD_CHARS = 700

/**
 * What another chat wrote into this one: a brief (`← from Multi`) or the reply
 * to a message this chat sent (`↩ E2E Testing replied`).
 *
 * **A bordered card, never the wash.** The wash is what a message you typed
 * wears and nothing else may, which is the whole fix: both of these used to be
 * the `you` band in violet, and between Claude's prose they read as strange
 * messages from you. The card is the ledger's box (same edge, same header) so
 * agent traffic is one family in the log. It keeps the turn gap above it,
 * because it still opens a turn.
 *
 * Folded past `RELAY_FOLD_LINES` as plain text, open as markdown: a brief is
 * written for the agent that gets it and runs long, and a reply can be 8k.
 */
function RelayCard({
  entry,
  relay,
  handlers,
  pair
}: {
  entry: Extract<ChatEntry, { kind: 'text' }>
  relay: ChatRelay
  handlers: LogHandlers
  pair?: string
}): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const name = useChatName(relay.chat) ?? relay.name
  const lines = entry.md.split('\n').length
  const long = lines > RELAY_FOLD_LINES || entry.md.length > RELAY_FOLD_CHARS
  const edge = `1px solid ${CHAT.borderCard}`
  const reply = relay.dir === 'reply'
  const outcome = relay.status === 'failed' ? 'failed' : relay.status === 'stopped' ? 'other' : 'done'
  return (
    <div style={{ padding: '6px 10px', marginTop: BAND_GAP }}>
      <div style={{ border: edge, borderRadius: CHAT.radiusCard, overflow: 'hidden', background: CHAT.inset }}>
        <div
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            padding: '5px 12px',
            background: CHAT.card,
            borderBottom: edge,
            fontFamily: MONO,
            fontSize: TYPE.gutter,
            lineHeight: 1.2,
            userSelect: 'none'
          }}
        >
          <span style={{ color: CHAT.dim4 }}>{clock(entry.at)}</span>
          <span style={{ color: CHAT.agent, fontWeight: 500, minWidth: 0, ...oneLine }}>
            {reply ? '↩ ' : '← from '}
            <ChatLink chat={relay.chat} name={name} handlers={handlers} />
            {reply && ' replied'}
          </span>
          {reply && <OutcomeChip outcome={outcome} status={relay.status ?? 'done'} />}
          <span style={{ flex: 1 }} />
          {!reply && (
            <span style={{ color: CHAT.dim3, flex: 'none' }}>
              {lines} {lines === 1 ? 'line' : 'lines'}
            </span>
          )}
        </div>
        <div
          style={{
            padding: '8px 12px',
            fontSize: TYPE.prose,
            lineHeight: TYPE.proseLine,
            color: CHAT.text,
            overflowWrap: 'anywhere'
          }}
        >
          {open || !long ? (
            <Md src={entry.md} />
          ) : (
            <div
              style={{
                whiteSpace: 'pre-wrap',
                display: '-webkit-box',
                WebkitLineClamp: RELAY_FOLD_LINES,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden'
              }}
            >
              <Hi>{entry.md}</Hi>
            </div>
          )}
        </div>
        {(long || pair || entry.queued) && (
          <div
            style={{
              display: 'flex',
              gap: 14,
              padding: '0 12px 8px',
              fontFamily: MONO,
              fontSize: TYPE.gutter,
              color: CHAT.dim3,
              userSelect: 'none'
            }}
          >
            {long && (
              <span onClick={() => setOpen((o) => !o)} data-click="" style={{ cursor: 'pointer' }}>
                {open ? '▴ fold' : `▸ show all (${lines} lines)`}
              </span>
            )}
            {reply && pair && (
              <span
                onClick={() => handlers.onJump(pair)}
                data-click=""
                title="Scroll to the message this answers"
                style={{ cursor: 'pointer' }}
              >
                ↑ the message it answers
              </span>
            )}
            {entry.queued && (
              <span style={{ color: entry.queued === 'unsent' ? CHAT.danger : CHAT.dim3 }}>
                {entry.queued === 'unsent' ? '⊘ not sent' : '◷ queued'}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * A message this chat sent another one (`send_to_chat`, or the first message
 * of a `create_chat`), as a row of a `→ chats` ledger, the box a subagent is
 * drawn in, because handing work to a chat is the same decision as handing it
 * to an agent. Several sends in one message share one box (ChatView's
 * `agentGroups`).
 *
 * The row is the one place that says how that piece of work stands: sending,
 * refused, working with its latest step (read off the target's own rows, which
 * the store already holds), or how the reply ended, with a way down to it. A
 * click shows the target beside the log, Ctrl+click goes to it. The message
 * itself is one line here; the whole of it is the brief at the top of the
 * target, which is what the panel shows.
 */
function SentRow({
  entry,
  handlers,
  groupIndex,
  groupSize,
  pair,
  pairStatus
}: {
  entry: Extract<ChatEntry, { kind: 'sent' }>
  handlers: LogHandlers
  groupIndex: number
  groupSize: number
  pair?: string
  pairStatus?: ChatReplyStatus
}): React.ReactElement {
  const chat = entry.chat
  const name = useChatName(chat) ?? (entry.name || 'a deleted chat')
  // Only a sent message still owed a reply watches the target, so a long run
  // of answered sends costs no selector work while another chat streams.
  const owed = !pair && entry.status === 'ok' && !!chat
  const activity = useStore((s) => (owed && chat ? s.activity[chat] : undefined))
  const since = useStore((s) => (owed && chat ? s.agentSince[chat] : undefined))
  const step = useStore((s) =>
    owed && chat && s.activity[chat] === 'working' ? findLatestStep(s.chats[chat]?.entries) : null
  )
  const on = !!chat && handlers.peekChat === chat
  const model = useStore((s) => (chat ? s.chats[chat]?.model : null))
  const peek = entry.md.slice(0, 400).replace(/\s+/g, ' ').trim()
  const outcome = pairStatus === 'failed' ? 'failed' : pairStatus === 'stopped' ? 'other' : 'done'

  let status: React.ReactNode
  if (entry.status === 'running') status = <span style={{ color: CHAT.dim3 }}>sending</span>
  else if (entry.status === 'error') {
    status = <span style={{ color: CHAT.danger, ...oneLine }}>not sent · {entry.error ?? 'error'}</span>
  } else if (entry.status === 'cancelled') status = <span style={{ color: CHAT.dim3 }}>cancelled</span>
  else if (pair) {
    status = (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none' }}>
        <OutcomeChip outcome={outcome} status={pairStatus ?? 'done'} />
        <span
          onClick={(ev) => {
            ev.stopPropagation()
            handlers.onJump(pair)
          }}
          data-click=""
          title="Scroll to the reply"
          style={{ color: CHAT.dim2, cursor: 'pointer' }}
        >
          reply ↓
        </span>
      </span>
    )
  } else if (activity === 'working') {
    status = (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none', color: CHAT.dim2 }}>
        <Dots color={CHAT.agent} />
        working{since ? <> · <Elapsed since={since} /></> : null}
      </span>
    )
  } else if (activity === 'waiting') {
    status = <span style={{ color: CHAT.hold }}>asking you</span>
  } else status = <span style={{ color: CHAT.dim3 }}>no reply yet</span>

  return (
    <Ledger
      at={entry.at}
      hue={CHAT.agent}
      glyph="→"
      label={groupSize > 1 ? `chats · ${groupSize}` : 'chat'}
      index={groupIndex}
      size={groupSize}
      on={on}
      onClick={(ev) => {
        if (!chat) return
        if (ev.ctrlKey || ev.metaKey) handlers.onGoToChat(chat)
        else handlers.onPeekChat(chat)
      }}
      title={
        !chat
          ? 'The chat was never created'
          : on
            ? 'Showing beside the log — click to close it'
            : `Show ${name} beside the log (Ctrl+click goes to it)`
      }
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <span style={{ color: CHAT.text, flex: 'none' }}>{name}</span>
        <ModelTag model={model} against={handlers.chatModel} dot />
        {entry.created && <span style={{ color: CHAT.dim3, flex: 'none' }}>created</span>}
        <span style={{ flex: 1 }} />
        {status}
      </div>
      {peek && (
        <div style={{ ...oneLine, color: CHAT.dim3, marginTop: 3 }}>
          <Hi>{peek}</Hi>
        </div>
      )}
      {owed && activity === 'working' && (
        <div style={{ ...oneLine, color: CHAT.dim2, marginTop: 3 }}>↳ {step ?? 'starting…'}</div>
      )}
    </Ledger>
  )
}

/**
 * Under a finished turn another chat was waiting on: where its answer went.
 * In the chat that did the work this is the one sign the answer left at all,
 * because that turn ends quiet (no flag, no badge) by design. Main says so for
 * a turn it delivered or failed to deliver; a reopened conversation has only
 * the brief that opened the turn to go on, so that is the fallback.
 */
function DeliveredMark({
  chat,
  error,
  handlers
}: {
  chat: string
  error?: string
  handlers: LogHandlers
}): React.ReactElement {
  const name = useChatName(chat) ?? 'a deleted chat'
  return (
    <div
      style={{
        ...mono,
        fontSize: TYPE.gutter,
        padding: '0 10px 6px',
        display: 'flex',
        gap: 6,
        color: error ? CHAT.danger : CHAT.dim2,
        userSelect: 'none'
      }}
    >
      <span style={{ color: error ? CHAT.danger : CHAT.agent }}>↪</span>
      <span style={{ minWidth: 0, ...oneLine }}>
        {error ? 'answer not delivered to ' : 'answer sent to '}
        <ChatLink chat={chat} name={name} handlers={handlers} />
        {error && ` · ${error}`}
      </span>
    </div>
  )
}

/**
 * A background command's outcome in one line — the shell's `AgentStatus`, and
 * shared by the log card, the band and the panel for the same reason: the three
 * must never disagree about whether it finished.
 *
 * A non-zero exit is a failure whatever the status word says, because that is
 * what a shell means by one; `stopped` / `killed` get the neutral mark, since
 * someone ended it on purpose.
 */
export function ShellStatus({
  entry,
  verbose = false
}: {
  entry: Extract<ChatEntry, { kind: 'shell' }>
  verbose?: boolean
}): React.ReactElement {
  if (entry.running) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none', color: CHAT.dim2 }}>
        <Dots color={CHAT.shell} />
        <Elapsed since={entry.at} />
      </span>
    )
  }
  const failed = entry.status === 'failed' || (entry.exitCode !== null && entry.exitCode !== 0)
  const done = entry.status === 'completed' && !failed
  const stats = [
    entry.exitCode !== null && (failed || verbose) ? `exit ${entry.exitCode}` : null,
    entry.endedAt !== null ? secs(Math.max(0, entry.endedAt - entry.at)) : null
  ].filter(Boolean)
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none', color: CHAT.dim2 }}>
      <OutcomeChip outcome={done ? 'done' : failed ? 'failed' : 'other'} status={entry.status} />
      {stats.length > 0 && <span>{stats.join(' · ')}</span>}
    </span>
  )
}

/**
 * A background command: a one-row ledger in the shell hue, headed `$ shell` (or
 * `$ monitor`), with what it is for and how it stands, and the command itself on
 * a line under it. Like an agent's row it does not expand; clicking opens the
 * panel, which is where its output is.
 */
function ShellRow({
  entry,
  handlers
}: {
  entry: Extract<ChatEntry, { kind: 'shell' }>
  handlers: LogHandlers
}): React.ReactElement {
  const on = handlers.openAgent === entry.toolUseId
  const command = entry.command.slice(0, 400).replace(/\s+/g, ' ').trim()
  return (
    <Ledger
      at={entry.at}
      hue={CHAT.shell}
      glyph="$"
      label={entry.tool === 'monitor' ? 'monitor' : 'shell'}
      index={0}
      size={1}
      on={on}
      onClick={() => handlers.onOpenAgent(entry.toolUseId)}
      title={on ? 'Showing in the panel — click to close it' : 'Open this command and its output'}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <span style={{ ...oneLine, flex: 1, color: CHAT.text }}>
          <Hi>{entry.description}</Hi>
        </span>
        <ShellStatus entry={entry} />
      </div>
      {command && command !== entry.description && (
        <div style={{ ...oneLine, color: CHAT.dim3, marginTop: 3 }}>
          <Hi>{command}</Hi>
        </div>
      )}
    </Ledger>
  )
}

const oneLine: React.CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap'
}
