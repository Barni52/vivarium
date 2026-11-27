// What one chat says to another: written by ChatService into the target's pipe,
// read back by the mapper when the transcript line comes round again. Its own
// module, with no electron in it, so the mapper's offline esbuild harness still
// bundles.
//
// **The wrapper is in the transcript, and that is the point.** It is what tells
// the receiving model that another agent wrote this rather than the user, and
// what lets the mapper tell the renderer who wrote the row on every later read —
// including a reopen, where nothing but the file is left to say who sent it.
// Read unrecognised, it would be a `you` bubble of markup the user never typed,
// the same lie the interrupt marker, a command's stdout, a task notification
// and a compaction summary were each caught telling.
//
// **Nothing travels back on its own.** Chats are peers: a message is answered,
// if at all, by the receiver's own `send_to_chat`, so the wrapper ends with a
// line saying how. The tool's description says the same, but a chat may have
// its MCP tools deferred and never read it; the line is in front of the model
// every time.

/**
 * The orchestration tools the mapper draws as something other than a tool
 * card, as the CLI names them: `mcp__<server>__<tool>`, and the server is
 * `vivarium` because that is its key in the `--mcp-config` every chat gets.
 */
export const ASK_USER_TOOL = 'mcp__vivarium__ask_user'
export const SEND_TO_CHAT_TOOL = 'mcp__vivarium__send_to_chat'
export const CREATE_CHAT_TOOL = 'mcp__vivarium__create_chat'

import type { ChatRelay } from '@shared/types'

/** A relayed line, recognised: what to draw and who wrote it. */
export interface RelayedText {
  md: string
  relay: ChatRelay
}

// The trailing line is optional so a message written before it existed still
// reads as one.
const MESSAGE_RE =
  /^<chat-message from-chat="([^"]*)" from-name="([^"]*)">\n([\s\S]*)\n<\/chat-message>(?:\n[^\n]*)?$/

// Written by the version that passed a turn's final answer back on its own.
// Never written now, only read, so a transcript that holds one still draws it
// as the message from that chat it was rather than as markup from you.
const LEGACY_REPLY_RE =
  /^<chat-notification chat="([^"]*)" name="([^"]*)" status="(?:done|failed|stopped)">\n([\s\S]*)\n<\/chat-notification>$/

/** A message from chat `fromId` (called `fromName`) to the chat it is written into. */
export function wrapMessage(fromId: string, fromName: string, text: string): string {
  const body = `<chat-message from-chat="${escapeAttr(fromId)}" from-name="${escapeAttr(fromName)}">\n${text}\n</chat-message>`
  const how = `Your answer stays in this chat. To reply, call send_to_chat with chat "${fromId}".`
  return `${body}\n${how}`
}

/** The label a relayed row goes by where it is text, as `read_chat` reports a turn. */
export function describeRelay(relay: ChatRelay): string {
  return `from ${relay.name}`
}

/** A relayed message, unwrapped; null for anything else. */
export function readRelayed(text: string): RelayedText | null {
  const match = MESSAGE_RE.exec(text) ?? LEGACY_REPLY_RE.exec(text)
  if (!match) return null
  return {
    md: match[3],
    relay: { chat: unescapeAttr(match[1]), name: unescapeAttr(match[2]) }
  }
}

// A chat name is free text, and an id from config.json is only a uuid by
// convention, so both are escaped on the way into an attribute — a quote in a
// name would otherwise end the attribute early and the line would stop matching.
function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/\r?\n/g, ' ')
}

function unescapeAttr(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}
