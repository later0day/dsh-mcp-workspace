/**
 * Route human-in-the-loop requests of MCP-driven sessions to the MCP client.
 *
 * DSH asks for approvals (`approval/request`) and user answers
 * (`user-questions/request`) through agent-scoped waterfalls; the gateway's
 * forwarder holds such a request until a web client answers it, so a session
 * driven only over MCP would block forever. For sessions this plugin has
 * created or prompted, a prepended listener claims the request first, parks
 * it here, and settles it when the MCP client calls answer_approval /
 * answer_question. If nobody answers within the fallback window the request
 * is handed on (`next()`) to the web UI as usual. Sessions never driven over
 * MCP are not touched.
 * @module dsh-mcp-workspace/interaction
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Approval decision vocabulary of @deepseek-ai/dsh-user-approval. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** One answer item of @deepseek-ai/dsh-user-questions. */
export interface QuestionAnswerItem { id: string; selected: string[]; custom?: string }

interface Agentish { readonly session: { readonly id: string } }

interface ApprovalRequest {
  readonly agent: Agentish
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
}

interface QuestionRequest {
  readonly agent?: Agentish
  readonly questions: readonly { id: string; question: string; detail?: string; header?: string; options?: readonly { label: string; description?: string }[]; multiSelect?: boolean }[]
  readonly signal?: AbortSignal
}

/** A parked request as the MCP client sees it. */
export type PendingInteraction =
  | { kind: 'approval'; id: string; sessionId: string; toolName: string; callId?: string; reason?: string; askedAt: string; answerWith: string }
  | { kind: 'question'; id: string; sessionId: string; questions: QuestionRequest['questions']; askedAt: string; answerWith: string }

const APPROVAL_HINT = 'answer_approval { approvalId: id, decision: "allow" | "reject" }'
const QUESTION_HINT = 'answer_question { questionId: id, answers: [{ id: <question id>, selected: [<option label>], custom?: <text> }] }'
const PLAN_REVIEW_HINT = 'this is a plan review: answer_question { questionId: id, answers: [{ id: "plan-review", selected: ["Approve"] }] } '
  + 'to accept the plan and let the agent carry it out, or selected ["Keep planning"] (optionally with custom feedback) to send it back'

interface Parked {
  readonly view: PendingInteraction
  settle(value: unknown): void
}

interface EventContext {
  on(name: string, listener: (...args: any[]) => unknown, options?: boolean | { prepend?: boolean }): () => void
}

/** Parks and settles interactions for MCP-driven sessions. */
export class InteractionBroker {
  private readonly driven = new Set<string>()
  private readonly parked = new Map<string, Parked>()
  private readonly watchers = new Set<(sessionId: string) => void>()

  /**
   * @param persistPath - JSON file keeping the driven-session set across DSH
   *   restarts (so a restarted host still routes those sessions' approvals here).
   */
  constructor(
    private readonly fallbackSeconds: number,
    private readonly log: (message: string) => void,
    private readonly persistPath?: string,
  ) {
    if (persistPath === undefined) return
    try {
      const saved = JSON.parse(readFileSync(persistPath, 'utf8')) as { sessions?: unknown }
      if (Array.isArray(saved.sessions)) for (const id of saved.sessions) if (typeof id === 'string') this.driven.add(id)
    } catch { /* first run */ }
  }

  /** Mark a session as driven over MCP: its approvals/questions now come here first. */
  drive(sessionId: string): void {
    if (this.driven.has(sessionId)) return
    this.driven.add(sessionId)
    if (this.persistPath === undefined) return
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true, mode: 0o700 })
      const temp = `${this.persistPath}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify({ sessions: [...this.driven] })}\n`, { mode: 0o600 })
      renameSync(temp, this.persistPath)
    } catch (error) {
      this.log(`could not persist driven sessions: ${String(error)}`)
    }
  }

  /** Whether a session is routed to the MCP client. */
  isDriven(sessionId: string): boolean {
    return this.driven.has(sessionId)
  }

  /** Listen on the host waterfalls (prepended, so this runs before the web forwarder). */
  attach(ctx: EventContext): void {
    ctx.on('approval/request', (request: ApprovalRequest, next: () => Promise<ApprovalOutcome>) => {
      const sessionId = request.agent?.session?.id
      if (sessionId === undefined || !this.driven.has(sessionId)) return next()
      return this.park<ApprovalOutcome>(sessionId, request.signal, 'cancelled', next, id => ({
        kind: 'approval', id, sessionId, toolName: request.toolName,
        ...(request.callId === undefined ? {} : { callId: request.callId }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        askedAt: new Date().toISOString(),
        answerWith: APPROVAL_HINT,
      }))
    }, { prepend: true })
    ctx.on('user-questions/request', (request: QuestionRequest, next: () => Promise<unknown>) => {
      const sessionId = request.agent?.session?.id
      if (sessionId === undefined || !this.driven.has(sessionId)) return next()
      return this.park<unknown>(sessionId, request.signal, undefined, next, id => ({
        kind: 'question', id, sessionId, questions: request.questions, askedAt: new Date().toISOString(),
        answerWith: request.questions.some(question => question.id === 'plan-review') ? PLAN_REVIEW_HINT : QUESTION_HINT,
      }))
    }, { prepend: true })
  }

  private park<T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    onAbort: T | undefined,
    next: () => Promise<T>,
    view: (id: string) => PendingInteraction,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = randomUUID()
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', aborted); this.parked.delete(id) }
      const aborted = () => { done(); if (onAbort === undefined) reject(signal?.reason); else resolve(onAbort) }
      const timer = setTimeout(() => {
        done()
        this.log(`${view(id).kind} ${id} for ${sessionId} unanswered over MCP for ${this.fallbackSeconds}s — handed to the web UI`)
        next().then(resolve, reject)
      }, this.fallbackSeconds * 1000)
      if (signal?.aborted === true) {
        aborted()
        return
      }
      signal?.addEventListener('abort', aborted, { once: true })
      this.parked.set(id, { view: view(id), settle: value => { done(); resolve(value as T) } })
      this.log(`${view(id).kind} ${id} parked for ${sessionId}`)
      for (const watcher of this.watchers) watcher(sessionId)
    })
  }

  /** Requests waiting for this session's MCP client. */
  pending(sessionId: string): PendingInteraction[] {
    return [...this.parked.values()].map(entry => entry.view).filter(view => view.sessionId === sessionId)
  }

  /** Resolve when an interaction gets parked for the session (or the signal aborts). */
  whenPending(sessionId: string, signal: AbortSignal): Promise<void> {
    if (this.pending(sessionId).length > 0 || signal.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const watcher = (id: string) => { if (id === sessionId) finish() }
      const finish = () => { this.watchers.delete(watcher); signal.removeEventListener('abort', finish); resolve() }
      this.watchers.add(watcher)
      signal.addEventListener('abort', finish, { once: true })
    })
  }

  /** @returns false when no such parked interaction exists for the session. */
  answerApproval(sessionId: string, id: string, allow: boolean): boolean {
    const entry = this.parked.get(id)
    if (entry === undefined || entry.view.sessionId !== sessionId || entry.view.kind !== 'approval') return false
    entry.settle(allow ? 'allowed-once' : 'rejected')
    return true
  }

  /** @returns false when no such parked question exists for the session. */
  answerQuestion(sessionId: string, id: string, answers: readonly QuestionAnswerItem[]): boolean {
    const entry = this.parked.get(id)
    if (entry === undefined || entry.view.sessionId !== sessionId || entry.view.kind !== 'question') return false
    entry.settle({ answers })
    return true
  }
}
