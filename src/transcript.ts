/**
 * Fold DSH session event records into the plain transcript an MCP client
 * reads: human prompts and the assistant's text answers, in order. System
 * reminders, reasoning, tool traffic and bookkeeping events are dropped.
 * @module dsh-mcp-workspace/transcript
 */

import type { SessionRecord, SessionWireEvent } from './types.ts'

/** One transcript line. */
export interface TranscriptEntry {
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly time: string
}

interface ContentPart { type?: unknown; text?: unknown }

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return (content as ContentPart[])
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('\n')
    .trim()
}

function eventsOf(records: readonly SessionRecord[]): SessionWireEvent[] {
  return records.flatMap(record => record.type === 'event' && record.event ? [record.event] : [])
}

/**
 * Human prompts (source kind `user`) and assistant text answers.
 * @param records - session history records in any order.
 * @returns entries in ascending sequence order.
 */
export function transcriptOf(records: readonly SessionRecord[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  for (const event of eventsOf(records)) {
    const data = event.data as Record<string, unknown> | null
    if (data === null || typeof data !== 'object') continue
    let role: TranscriptEntry['role'] | undefined
    let text = ''
    if (event.type === 'user/message' && (data.source as { kind?: unknown } | undefined)?.kind === 'user') {
      role = 'user'
      text = textOf(data.content)
    } else if (event.type === 'assistant/message') {
      role = 'assistant'
      text = textOf((data.message as { content?: unknown } | undefined)?.content)
    }
    if (role !== undefined && text !== '') {
      entries.push({ seq: event.seq, role, text, time: new Date(event.time).toISOString() })
    }
  }
  return entries.sort((a, b) => a.seq - b.seq)
}

/**
 * The last non-empty assistant answer among the records.
 * @param records - session history records in any order.
 * @returns the final answer text, or undefined when the assistant said nothing.
 */
export function finalAnswerOf(records: readonly SessionRecord[]): string | undefined {
  return transcriptOf(records).filter(entry => entry.role === 'assistant').at(-1)?.text
}
