import React from 'react'
import { MONO } from '../theme'

/**
 * How many questions are waiting for your answer: a hollow ring in the "?"
 * badge's `--accent2`, with the number in it.
 *
 * **Hollow, because it is not a flag.** The filled "?" is an attention flag and
 * clears when you look; this stays until you *answer* (see `findOpenQuestions`
 * in the store), so it must read as the same subject in a quieter register —
 * a stroke needs no ink token of its own, which is also why it is the one
 * `--accent2` shape here without an `--on-accent2` beside it.
 */
export function OpenQuestionCount({
  count,
  title,
  size = 16
}: {
  count: number
  title: string
  size?: number
}): React.ReactElement {
  return (
    <span
      title={title}
      style={{
        minWidth: size,
        height: size,
        padding: count > 9 ? '0 3px' : 0,
        flex: 'none',
        boxSizing: 'border-box',
        borderRadius: size / 2,
        border: '1.5px solid var(--accent2)',
        color: 'var(--accent2)',
        fontFamily: MONO,
        fontSize: size - 5.5,
        fontWeight: 700,
        lineHeight: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      {count}
    </span>
  )
}

/**
 * The violet "→N" on an agent whose turn ended with work still going on its
 * behalf: other chats it handed work to, and its own background agents and
 * commands. Both start it again when they finish, so neither is anything for
 * you yet; the count is their sum and the title says which is which.
 */
export function AwaitingMark({ chats, background }: { chats: number; background: number }): React.ReactElement {
  const parts = [
    chats > 0 ? `${chats} ${chats === 1 ? 'chat' : 'chats'} it handed work to` : null,
    background > 0
      ? `${background} background ${background === 1 ? 'agent or command' : 'agents or commands'}`
      : null
  ].filter(Boolean)
  return (
    <span
      title={`Waiting on ${parts.join(' and ')}. Nothing for you yet`}
      style={{
        flex: 'none',
        marginRight: 1,
        color: 'var(--role-agent)',
        fontFamily: MONO,
        fontSize: 11,
        fontWeight: 600,
        lineHeight: 1
      }}
    >
      →{chats + background}
    </span>
  )
}
