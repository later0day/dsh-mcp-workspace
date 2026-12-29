/**
 * Structural views of the DSH host services this plugin calls. Declared
 * locally (not imported from the harness packages) so the plugin builds and
 * type-checks without linking a harness tree; each shape mirrors the
 * DSH 0.2.3 and 0.3.0 source API it names.
 * @module dsh-mcp-workspace/types
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** packages/workspace/workspace/src/types.ts `Workspace` (fields used here). */
export interface WorkspaceLike {
  readonly id: string
  /** Legacy shape; rc1 uses the default environment instead. */
  readonly path?: string
  readonly defaultEnvironmentId?: string
  readonly title: string
  readonly sessionIds: readonly string[]
  setTitle(title: string): Promise<void>
}

/** packages/workspace/workspace/src/index.ts `WorkspaceRegistry`. */
export interface WorkspaceRegistryLike {
  get(id: string): WorkspaceLike | undefined
  list(): readonly WorkspaceLike[]
  create(path: string, title?: string): Promise<WorkspaceLike>
  readonly environments?: { mainDirectory(id: string): string }
  readonly archivedSessionIds: readonly string[]
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  delete(id: string): Promise<boolean>
}

/** packages/api/workspace-controller `WorkspaceController` (service `workspaceController`). */
export interface WorkspaceControllerLike {
  rename(request: { workspaceId: string; title: string }): Promise<unknown>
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

/** packages/api/session-controller/src/types.ts `SessionQueuedItem`. */
export interface SessionQueuedItem {
  readonly id: string
  readonly placement: 'queued' | 'steering' | 'context'
  readonly content: readonly unknown[]
}

/** packages/api/session-controller/src/types.ts `SessionState`. */
export interface SessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly SessionQueuedItem[] | null
  readonly pendingInput: readonly ('approval' | 'question' | 'other')[]
}

/** Projection values a session carries (the keys read here). */
export interface SessionProjectionValues {
  readonly title?: string | null
  readonly agentPreset?: string | null
  readonly workingDirectory?: string
  readonly goal?: unknown
  readonly modelSelection?: { readonly lastUsed?: ModelSelection | null; readonly next?: ModelSelection | null } | null
  readonly permissions?: { readonly currentValue?: string } | null
  readonly tokenUsage?: Record<string, number> | null
  readonly userQuestions?: { readonly active?: readonly unknown[] } | null
  readonly subagent?: unknown
  readonly agentTeam?: { readonly enabled?: boolean; readonly tasks?: readonly unknown[] } | null
  readonly [key: string]: unknown
}

/** packages/api/session-controller/src/types.ts `SessionSummary` (fields used here). */
export interface SessionSummary {
  readonly sessionId: string
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly cwd?: string
  readonly projections?: { readonly values?: SessionProjectionValues } | null
}

/** packages/llm model selection. */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** packages/api/session-controller/src/types.ts `ModelCatalog`. */
export interface ModelCatalog {
  readonly default: ModelSelection
  readonly groups: readonly {
    readonly id: string
    readonly name: string
    readonly models: readonly {
      readonly id: string
      readonly name: string
      readonly reasoning?: { readonly efforts: readonly { readonly id: string }[]; readonly defaultEffort?: string }
    }[]
  }[]
}

/** packages/core/agent `Agent` (members used here). */
export interface AgentLike {
  readonly id: string
  readonly model: { select(selection: ModelSelection): void }
}

/** packages/api/settings-controller/src/models.ts `ModelController` (alpha.4). */
export interface ModelControllerLike {
  catalog(): Promise<ModelCatalog>
}

/** packages/api/session-controller/src `SessionController` methods called in-process. */
export interface SessionControllerLike {
  list(request: { cursor?: string }, signal: AbortSignal): Promise<{ items: readonly SessionSummary[] }>
  search(request: { query: string }, signal: AbortSignal): Promise<{ items: readonly { sessionId: string; snippet?: string }[]; hasMore: boolean }>
  create(request: { workspaceId?: string; agentPreset?: string }): Promise<{ sessionId: string; agentPreset?: string }>
  rename(request: { sessionId: string; title: string }): Promise<unknown>
  fork(request: { sessionId: string; atSeq?: number }): Promise<{ sessionId: string }>
  prompt(request: {
    requestId: string
    sessionId: string
    mode: 'queue' | 'steer'
    content: readonly { type: 'text'; text: string }[]
  }, signal: AbortSignal): Promise<{ accepted: true }>
  updateQueue(request: {
    sessionId: string
    itemId: string
    action: { kind: 'remove' } | { kind: 'steer' } | { kind: 'edit'; content: readonly { type: 'text'; text: string }[] }
  }): Promise<{ accepted: true }>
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
    throughSeq?: number
    maxMessages?: number
  }, signal: AbortSignal): Promise<{ records: readonly SessionRecord[]; hasMore: boolean; cursor: number }>
  projections(request: { sessionId: string }, signal: AbortSignal): Promise<{ kind: string; values: SessionProjectionValues } | null>
  /** Alpha.3 compatibility; alpha.4 moved this to `ModelController.catalog()`. */
  modelCatalog?(): Promise<ModelCatalog>
  resolveAgent(sessionId: string): Promise<{ agent: AgentLike } | { error: { code?: string; message?: string } | string }>
}

/** packages/preset/agent-preset-registry `AgentPresetRegistry`. */
export interface AgentPresetsLike {
  remoteExportList(): Promise<{ presets: readonly { id: string; isDefault: boolean }[] }>
}

/** packages/interaction/permission-presets `PermissionPresetService`. */
export interface PermissionPresetsLike {
  catalog(): { options: readonly { value: string; name: string }[]; defaultPreset?: string }
  setPreset(request: { sessionId: string; preset: string }): unknown
}

/** packages/goal/goal `GoalService` (service name `goals`). */
export interface GoalsLike {
  get(agent: AgentLike): unknown
  remoteExportCreate(agent: AgentLike, request: { objective: string; maxGoalRounds?: number }): { ref: GoalRef }
  edit(agent: AgentLike, ref: GoalRef, request: { objective?: string; maxGoalRounds?: number }): unknown
  pause(agent: AgentLike, ref: GoalRef): unknown
  resume(agent: AgentLike, ref: GoalRef): unknown
  complete(agent: AgentLike, ref: GoalRef): unknown
  clear(agent: AgentLike, ref: GoalRef): unknown
}

/** packages/goal/goal `GoalRef`. */
export interface GoalRef {
  readonly id: string
  readonly revision: number
}

/** packages/interaction/commands `CommandRuntime` (service name `commands`). */
export interface CommandsLike {
  list(agent: AgentLike): readonly { name: string; description: string }[]
  execute(agent: AgentLike, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<{ commandId: string; result: unknown } | undefined>
}

/** packages/llm `LlmService` (member used here). */
export interface LlmLike {
  resolveCallConfig(selection: ModelSelection): Promise<unknown>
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
