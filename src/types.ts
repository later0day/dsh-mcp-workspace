/**
 * Structural views of the DSH host services this plugin calls. Declared
 * locally (not imported from the harness packages) so the plugin builds and
 * type-checks without linking a harness tree; each shape mirrors the
 * 0.2.3-alpha.3 source it names.
 * @module dsh-mcp-workspace/types
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** packages/workspace/workspace/src/types.ts `Workspace` (fields used here). */
export interface WorkspaceLike {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
}

/** packages/workspace/workspace/src/index.ts `WorkspaceRegistry`. */
export interface WorkspaceRegistryLike {
  get(id: string): WorkspaceLike | undefined
  list(): readonly WorkspaceLike[]
}

/** packages/api/session-controller/src/types.ts `SessionWireEvent`. */
export interface SessionWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
}

/** `SessionHistoryRecord`: an event envelope (other record kinds are skipped). */
export interface SessionRecord {
  readonly type: string
  readonly event?: SessionWireEvent
}

/** packages/api/session-controller/src/types.ts `SessionState`. */
export interface SessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly pendingInput: readonly ('approval' | 'question' | 'other')[]
}

/** packages/api/session-controller/src/types.ts `SessionSummary` (fields used here). */
export interface SessionSummary {
  readonly sessionId: string
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly cwd: string
  readonly projections?: { readonly values?: { readonly title?: string | null } } | null
}

/** packages/api/session-controller/src `SessionController` methods called in-process. */
export interface SessionControllerLike {
  list(request: { cursor?: string }, signal: AbortSignal): Promise<{ items: readonly SessionSummary[] }>
  create(request: { workspaceId?: string; agentPreset?: string }): Promise<{ sessionId: string }>
  rename(request: { sessionId: string; title: string }): Promise<unknown>
  prompt(request: {
    requestId: string
    sessionId: string
    mode: 'queue' | 'steer'
    content: readonly { type: 'text'; text: string }[]
  }, signal: AbortSignal): Promise<{ accepted: true }>
  cancel(request: { sessionId: string }): unknown
  state(request: { sessionId: string }, signal: AbortSignal): Promise<SessionState>
  wait(request: { sessionId: string; timeoutMs?: number; afterSeq?: number; maxMessages?: number }, signal: AbortSignal): Promise<{
    reason: 'idle' | 'input-required' | 'timeout'
    state: SessionState
    output: { records: readonly SessionRecord[]; truncated: boolean }
  }>
  events(request: {
    address: { kind: 'session'; sessionId: string }
    beforeSeq?: number
    maxMessages?: number
  }, signal: AbortSignal): Promise<{ records: readonly SessionRecord[]; hasMore: boolean; cursor: number }>
}

/** packages/host/webserver/src/index.ts route registration (fields used here). */
export interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    auth: 'anonymous' | 'required'
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}
