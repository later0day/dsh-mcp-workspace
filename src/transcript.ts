/**
 * Fold DSH session event records into what an MCP client reads: human
 * prompts, assistant text answers and (optionally) a one-line trace of each
 * tool call, plus per-turn outcomes. System reminders, reasoning and
 * bookkeeping events are dropped.
 * @module dsh-mcp-workspace/transcript
 */

import type { SessionRecord, SessionWireEvent } from './types.ts'

/** One transcript line. */
export interface TranscriptEntry {
  readonly seq: number
  readonly turn?: number
  readonly role: 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly time: string
  readonly isError?: boolean
}

/** The outcome of one turn (one human prompt and the agent's work on it). */
export interface TurnOutcome {
  readonly turn: number
  /** `completed`, `aborted`, `error`, … from `turn/end`; `running` while open. */
  readonly status: string
  readonly answer: string | null
  readonly toolCalls: number
  readonly startedAt?: string
  readonly endedAt?: string
}

interface ContentPart { type?: unknown; text?: unknown }
type Data = Record<string, unknown>

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return (content as ContentPart[])
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('\n')
    .trim()
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Short human description of one tool call from its JSON arguments. */
function describeCall(data: Data): string {
  const name = String(data.name ?? 'tool')
  let args: Record<string, unknown> = {}
  try { args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) as Record<string, unknown> : {} } catch { /* raw */ }
  const hint = args.description ?? args.command ?? args.path ?? args.query ?? args.url
  return hint === undefined ? name : `${name}: ${clip(String(hint), 160)}`
}

/**
 * Event envelopes in ascending sequence order.
 * @param records - session history records in any order.
 */
export function eventsOf(records: readonly SessionRecord[]): SessionWireEvent[] {
  return records
    .flatMap(record => record.type === 'event' && record.event ? [record.event] : [])
    .sort((a, b) => a.seq - b.seq)
}

/**
 * Human prompts (source kind `user`), assistant text answers and, with
 * `includeTools`, one line per tool call (results flagged on error).
 * @param records - session history records in any order.
 * @param options - whether to include tool-call lines.
 * @returns entries in ascending sequence order.
 */
export function transcriptOf(records: readonly SessionRecord[], options: { includeTools?: boolean } = {}): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  const failedCalls = new Set<string>()
  const events = eventsOf(records)
  for (const event of events) {
    const data = event.data as Data | null
    if (event.type === 'tool/result' && data !== null && typeof data === 'object') {
      const message = data.message as { isError?: unknown; toolCallId?: unknown } | undefined
      if (message?.isError === true && typeof message.toolCallId === 'string') failedCalls.add(message.toolCallId)
    }
  }
  for (const event of events) {
    const data = event.data as Data | null
    if (data === null || typeof data !== 'object') continue
    const time = new Date(event.time).toISOString()
    const turn = typeof data.turn === 'number' ? data.turn : undefined
    if (event.type === 'user/message' && (data.source as { kind?: unknown } | undefined)?.kind === 'user') {
      const text = textOf(data.content)
      if (text !== '') entries.push({ seq: event.seq, role: 'user', text, time })
    } else if (event.type === 'assistant/message') {
      const text = textOf((data.message as { content?: unknown } | undefined)?.content)
      if (text !== '') entries.push({ seq: event.seq, ...(turn === undefined ? {} : { turn }), role: 'assistant', text, time })
    } else if (options.includeTools === true && event.type === 'tool/call') {
      const failed = typeof data.callId === 'string' && failedCalls.has(data.callId)
      entries.push({ seq: event.seq, ...(turn === undefined ? {} : { turn }), role: 'tool', text: describeCall(data), time, ...(failed ? { isError: true } : {}) })
    }
  }
  return entries
}

/**
 * Per-turn outcomes found in the records (turns cut off by the page window
 * may be partial).
 * @param records - session history records in any order.
 * @returns outcomes in ascending turn order.
 */
export function turnsOf(records: readonly SessionRecord[]): TurnOutcome[] {
  const turns = new Map<number, { status: string; answer: string | null; toolCalls: number; startedAt?: string; endedAt?: string }>()
  const at = (turn: number) => {
    let entry = turns.get(turn)
    if (entry === undefined) { entry = { status: 'running', answer: null, toolCalls: 0 }; turns.set(turn, entry) }
    return entry
  }
  for (const event of eventsOf(records)) {
    const data = event.data as Data | null
    if (data === null || typeof data !== 'object' || typeof data.turn !== 'number') continue
    const entry = at(data.turn)
    const time = new Date(event.time).toISOString()
    if (event.type === 'turn/start') entry.startedAt = time
    else if (event.type === 'tool/call') entry.toolCalls += 1
    else if (event.type === 'assistant/message') {
      const text = textOf((data.message as { content?: unknown } | undefined)?.content)
      if (text !== '') entry.answer = text
    } else if (event.type === 'turn/end') {
      entry.status = String((data.reason as { kind?: unknown } | undefined)?.kind ?? 'ended')
      entry.endedAt = time
    }
  }
  return [...turns.entries()].sort((a, b) => a[0] - b[0]).map(([turn, entry]) => ({ turn, ...entry }))
}

/**
 * The last non-empty assistant answer among the records.
 * @param records - session history records in any order.
 */
export function finalAnswerOf(records: readonly SessionRecord[]): string | undefined {
  return transcriptOf(records).filter(entry => entry.role === 'assistant').at(-1)?.text
}

/**
 * What a running session is doing: the newest tool call of the newest turn
 * (still open when no tool/result for it has arrived yet).
 * @param records - recent session history records.
 */
export function currentActivityOf(records: readonly SessionRecord[]): { tool: string; since: string; finished: boolean } | null {
  const events = eventsOf(records)
  const finished = new Set<string>()
  let latest: { tool: string; since: string; callId?: string } | null = null
  for (const event of events) {
    const data = event.data as Data | null
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'tool/call') latest = { tool: describeCall(data), since: new Date(event.time).toISOString(), ...(typeof data.callId === 'string' ? { callId: data.callId } : {}) }
    if (event.type === 'tool/result') {
      const id = (data.message as { toolCallId?: unknown } | undefined)?.toolCallId
      if (typeof id === 'string') finished.add(id)
    }
  }
  if (latest === null) return null
  return { tool: latest.tool, since: latest.since, finished: latest.callId !== undefined && finished.has(latest.callId) }
}
