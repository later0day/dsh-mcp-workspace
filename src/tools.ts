/**
 * The MCP surface of one Workspace (project): a fresh McpServer per request
 * (stateless Streamable HTTP) whose tools drive that project's DSH sessions
 * through in-process host services. Every session-addressed tool first checks
 * the session belongs to the project, so a project token can never read or
 * drive another project's sessions.
 *
 * DSH sessions are long-lived conversations with several modes, surfaced here:
 *  - agent mode (agent preset: ptc / standard / minimal …) — fixed once the
 *    first message is sent, so it is chosen at create time;
 *  - permission preset (read-only / workspace-write / danger-full-access);
 *  - model (per session; the web UI's default model is left untouched);
 *  - delivery: `queue` (next turn) or `steer` (inject into the running turn);
 *  - goal mode (autonomous multi-round objective) and slash commands.
 * @module dsh-mcp-workspace/tools
 */

import { randomUUID } from 'node:crypto'
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { isMcpCallToolResult } from './extensions.ts'
import { Host, ToolError } from './host.ts'
import type { InteractionBroker } from './interaction.ts'
import { listFiles, readFile } from './files.ts'
import { currentActivityOf, finalAnswerOf, transcriptOf, turnsOf } from './transcript.ts'
import type { GoalRef, ModelSelection, SessionProjectionValues, SessionState } from './types.ts'

/** What one project server needs. */
export interface WorkspaceToolDeps {
  readonly workspaceId: string
  readonly host: Host
  readonly defaultWaitSeconds: number
  readonly maxWaitSeconds: number
  readonly broker: InteractionBroker
  /** Permission preset for MCP-created sessions when the client names none. */
  readonly defaultPermission: string
  readonly log: (message: string) => void
}

/** Wrap a tool body: JSON result, errors as `isError` text. */
export function toolBody<T>(name: string, log: (message: string) => void, run: (args: T) => Promise<unknown>) {
  return async (args: T): Promise<CallToolResult> => {
    try {
      const value = await run(args)
      if (isMcpCallToolResult(value)) return value
      return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!(error instanceof ToolError)) log(`${name} failed: ${message}`)
      return { isError: true, content: [{ type: 'text', text: message }] }
    }
  }
}

const timeout = (seconds: number): AbortSignal => AbortSignal.timeout(seconds * 1000)

const modelSchema = z.object({
  provider: z.string().describe('provider id from list_models, e.g. "qwen"'),
  model: z.string().describe('model id from list_models'),
  reasoningEffort: z.string().optional(),
})
const sessionOptionsShape = {
  mode: z.string().optional().describe('agent mode (agent preset) for a NEW session: see project_info.modes; fixed after the first message'),
  permission: z.string().optional().describe('permission preset: read-only | workspace-write | danger-full-access (new sessions default to the endpoint\'s configured default)'),
  model: modelSchema.optional(),
  title: z.string().min(1).max(120).optional(),
}

function statusOf(reason: 'idle' | 'input-required' | 'timeout'): string {
  return reason === 'idle' ? 'completed' : reason === 'timeout' ? 'running' : 'input-required'
}

/** Tool registration target: an McpServer, or the platform endpoint's projectId-routing wrapper. */
export type RegisterTool = (
  name: string,
  config: { description: string; inputSchema: z.ZodObject<z.ZodRawShape> },
  handler: (args: any) => Promise<CallToolResult>,
) => void

/** Usage guidance shared by the project and platform endpoints. */
export const SESSION_GUIDE = [
  'Each session is a long-lived DSH coding-agent conversation running in its project directory.',
  'Typical flow: send_message (optionally with mode/permission/model for a new session) → read the answer;',
  'a wait returns status "running" when the task outlasts it — keep calling wait_for_result (each call waits up to ~45s) or poll get_status / get_latest_result.',
  'status "input-required" means the agent waits for you: answer interactions with answer_approval / answer_question.',
  'Use delivery:"steer" to redirect a running task; cancel to stop it.',
  'goal sets an autonomous multi-round objective; run_command runs DSH slash commands such as /compact or /plan <task>.',
].join(' ')

/**
 * Build the MCP server for one project.
 * @param deps - host adapter and the Workspace this endpoint is bound to.
 */
export function createWorkspaceServer(deps: WorkspaceToolDeps): McpServer {
  const ws = deps.host.workspace(deps.workspaceId)
  const server = new McpServer(
    { name: `dsh-project-${ws.title}`, version: '0.3.0' },
    { capabilities: { tools: {} }, instructions: `This MCP server is the DSH project "${ws.title}" (directory ${ws.path}). ${SESSION_GUIDE}` },
  )
  defineProjectTools(deps, (name, config, handler) => { server.registerTool(name, config, handler) })
  return server
}

/**
 * Register the project tools for one Workspace.
 * @param deps - host adapter and the Workspace the tools act on.
 * @param register - where each tool goes.
 */
export function defineProjectTools(deps: WorkspaceToolDeps, register: RegisterTool): void {
  const { host, workspaceId } = deps
  const owned = (sessionId: string): string => host.owned(workspaceId, sessionId)
  const tool = <T>(name: string, run: (args: T) => Promise<unknown>) => toolBody(name, deps.log, run)
  const waitSeconds = (requested?: number): number => Math.min(requested ?? deps.defaultWaitSeconds, deps.maxWaitSeconds)

  const projections = async (sessionId: string): Promise<SessionProjectionValues> =>
    (await host.sessions.projections({ sessionId }, timeout(30)))?.values ?? {}

  const pendingQuestions = (values: SessionProjectionValues): unknown[] =>
    [...(values.userQuestions?.active ?? [])]

  /** Apply permission/model/title to a session (mode is create-time only). */
  const applyOptions = async (sessionId: string, options: { permission?: string; model?: ModelSelection; title?: string }) => {
    if (options.permission !== undefined) await host.setPermission(sessionId, options.permission)
    if (options.model !== undefined) await host.selectModel(sessionId, options.model)
    if (options.title !== undefined) await host.sessions.rename({ sessionId, title: options.title })
  }

  const createSession = async (options: { mode?: string; permission?: string; model?: ModelSelection; title?: string }) => {
    if (options.mode !== undefined) {
      const modes = (await host.agentPresets.remoteExportList()).presets.map(preset => preset.id)
      if (!modes.includes(options.mode)) throw new ToolError(`unknown mode '${options.mode}' (one of: ${modes.join(', ')})`)
    }
    const permission = options.permission ?? deps.defaultPermission
    const permissions = host.permissionPresets.catalog().options.map(option => option.value)
    if (!permissions.includes(permission)) throw new ToolError(`unknown permission preset '${permission}' (one of: ${permissions.join(', ')})`)
    if (options.model !== undefined) {
      const catalog = await host.modelCatalog()
      const model = catalog.groups.find(group => group.id === options.model!.provider)?.models.find(entry => entry.id === options.model!.model)
      if (model === undefined) throw new ToolError(`model ${options.model.provider}/${options.model.model} is not in the catalog (see list_models)`)
      if (options.model.reasoningEffort !== undefined && !model.reasoning?.efforts.some(effort => effort.id === options.model!.reasoningEffort)) {
        throw new ToolError(`model ${options.model.provider}/${options.model.model} does not support reasoning effort '${options.model.reasoningEffort}'`)
      }
    }
    const { sessionId, agentPreset } = await host.sessions.create({
      workspaceId,
      ...(options.mode === undefined ? {} : { agentPreset: options.mode }),
    })
    try {
      await applyOptions(sessionId, { ...options, permission })
    } catch (error) {
      throw new ToolError(`session ${sessionId} was created but configuration failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    deps.broker.drive(sessionId)
    deps.log(`created ${sessionId}${agentPreset ? ` mode=${agentPreset}` : ''}`)
    return { sessionId, mode: agentPreset ?? null, permission }
  }

  /** Whether the session's goal will get another automatic round. */
  const goalArmed = async (sessionId: string): Promise<boolean> => {
    try {
      const goal = host.goals.get(await host.agent(sessionId)) as { phase?: string; activation?: string } | undefined
      return goal?.phase === 'active' && goal.activation === 'armed'
    } catch {
      return false
    }
  }

  /** Poll until the session starts running (true) or `ms` pass (false). */
  const startsRunning = async (sessionId: string, ms: number): Promise<boolean> => {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if ((await host.sessions.state({ sessionId }, timeout(30))).running) return true
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    return false
  }

  /**
   * Wait for the session to settle. An armed goal is driven by the host in
   * further rounds that start asynchronously after each idle edge, so an idle
   * session with an armed goal is not finished: keep waiting for the next round.
   */
  const waitFor = async (sessionId: string, afterSeq: number | undefined, seconds: number) => {
    const deadline = Date.now() + seconds * 1000
    for (;;) {
      const remaining = Math.max(1, Math.round((deadline - Date.now()) / 1000))
      const result = await waitOnce(sessionId, afterSeq, remaining)
      if (result.status === 'running' || result.status === 'input-required') return result
      if (!(await goalArmed(sessionId))) return result
      if (Date.now() > deadline - 3000) return { ...result, status: 'running', goal: 'continuing' }
      if (!(await startsRunning(sessionId, 8000))) return result
    }
  }

  const waitOnce = async (sessionId: string, afterSeq: number | undefined, seconds: number) => {
    // The host wait cannot see requests this plugin parks for the MCP client,
    // so race it against the broker and stop as soon as one appears.
    const parked = new AbortController()
    const settled = new AbortController()
    void deps.broker.whenPending(sessionId, settled.signal).then(() => { if (!settled.signal.aborted) parked.abort() })
    let result
    try {
      result = await host.sessions.wait({
        sessionId,
        timeoutMs: seconds * 1000,
        ...(afterSeq === undefined ? {} : { afterSeq }),
      }, AbortSignal.any([timeout(seconds + 30), parked.signal]))
    } catch (error) {
      if (!parked.signal.aborted) throw error
      const state = await host.sessions.state({ sessionId }, timeout(30))
      return { sessionId, status: 'input-required', answer: null, cursor: state.cursor, interactions: deps.broker.pending(sessionId) }
    } finally {
      settled.abort()
    }
    const values = result.reason === 'input-required' ? await projections(sessionId) : undefined
    // Idle only means the agent stopped; the turn's own end reason says whether
    // it actually completed (vs max-tokens, aborted, error …).
    let status = statusOf(result.reason)
    let turn: number | undefined
    if (result.reason === 'idle') {
      const page = await host.sessions.events({ address: { kind: 'session', sessionId }, maxMessages: 12 }, timeout(30))
      const latest = turnsOf(page.records).at(-1)
      if (latest !== undefined) { status = latest.status; turn = latest.turn }
    }
    return {
      sessionId,
      status,
      ...(turn === undefined ? {} : { turn }),
      answer: finalAnswerOf(result.output.records) ?? null,
      cursor: result.state.cursor,
      ...(result.state.pendingInput.length > 0 ? { pendingInput: result.state.pendingInput } : {}),
      ...(values !== undefined && pendingQuestions(values).length > 0 ? { questions: pendingQuestions(values) } : {}),
      ...(deps.broker.pending(sessionId).length > 0 ? { interactions: deps.broker.pending(sessionId) } : {}),
    }
  }

  const summarizeState = (state: SessionState) => ({
    running: state.running,
    active: state.active,
    cursor: state.cursor,
    pendingInput: state.pendingInput,
    queue: (state.queue ?? []).map(item => ({ id: item.id, placement: item.placement, text: transcriptText(item.content) })),
  })


  // ── discovery ─────────────────────────────────────────────────────────────
  register('project_info', {
    description: 'Describe this project: id, title, directory, session counts, and the available agent modes, permission presets and default model.',
    inputSchema: z.object({}),
  }, tool('project_info', async () => {
    const current = host.workspace(workspaceId)
    const archived = new Set(host.workspaces.archivedSessionIds)
    const catalog = await host.modelCatalog()
    const modes = await host.agentPresets.remoteExportList().catch(() => ({ presets: [] }))
    const permissions = (() => { try { return host.permissionPresets.catalog() } catch { return undefined } })()
    return {
      id: current.id,
      title: current.title,
      path: current.path,
      sessions: current.sessionIds.filter(id => !archived.has(id)).length,
      archivedSessions: current.sessionIds.filter(id => archived.has(id)).length,
      modes: modes.presets.map(preset => ({ id: preset.id, default: preset.isDefault })),
      modeNote: 'mode = agent preset, chosen when a session is created. Plan mode and goal mode are not presets: enter plan mode with run_command "/plan <task>", goal mode with the goal tool.',
      permissions: permissions?.options.map(option => option.value) ?? [],
      defaultPermission: deps.defaultPermission,
      defaultModel: catalog.default,
    }
  }))

  register('list_models', {
    description: 'List models available for sessions (provider id, model id, reasoning efforts).',
    inputSchema: z.object({}),
  }, tool('list_models', async () => {
    const catalog = await host.modelCatalog()
    return {
      default: catalog.default,
      providers: catalog.groups.map(group => ({
        provider: group.id,
        name: group.name,
        models: group.models.map(model => ({ model: model.id, name: model.name, ...(model.reasoning ? { reasoningEfforts: model.reasoning.efforts.map(effort => effort.id) } : {}) })),
      })),
    }
  }))

  register('list_sessions', {
    description: 'List this project\'s sessions, most recently active first. With query, full-text search within the project.',
    inputSchema: z.object({
      limit: z.number().int().min(1).max(200).optional(),
      includeArchived: z.boolean().optional(),
      query: z.string().min(1).optional(),
    }),
  }, tool('list_sessions', async ({ limit, includeArchived, query }: { limit?: number; includeArchived?: boolean; query?: string }) => {
    const ids = new Set(host.workspace(workspaceId).sessionIds)
    const archived = new Set(host.workspaces.archivedSessionIds)
    const { items } = await host.sessions.list({}, timeout(30))
    let rows = items.filter(item => ids.has(item.sessionId) && (includeArchived === true || !archived.has(item.sessionId)))
    let snippets = new Map<string, string | undefined>()
    let searchMode: 'index' | 'scan' | undefined
    if (query !== undefined) {
      try {
        const hits = await host.sessions.search({ query }, timeout(30))
        snippets = new Map(hits.items.map(hit => [hit.sessionId, hit.snippet]))
        searchMode = 'index'
      } catch {
        // The session-query index can be disabled per deployment (openAt "never");
        // fall back to scanning this project's titles and recent transcripts.
        searchMode = 'scan'
        const needle = query.toLowerCase()
        for (const item of rows.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 60)) {
          const title = item.projections?.values?.title ?? ''
          if (title.toLowerCase().includes(needle)) { snippets.set(item.sessionId, title); continue }
          const page = await host.sessions.events({ address: { kind: 'session', sessionId: item.sessionId }, maxMessages: 200 }, timeout(30))
          const hit = transcriptOf(page.records).find(entry => entry.text.toLowerCase().includes(needle))
          if (hit) snippets.set(item.sessionId, hit.text.slice(0, 160))
        }
      }
      rows = rows.filter(item => snippets.has(item.sessionId))
    }
    return {
      ...(searchMode === undefined ? {} : { searchMode }),
      sessions: rows
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit ?? 50)
        .map(item => ({
          sessionId: item.sessionId,
          title: item.projections?.values?.title ?? null,
          mode: item.projections?.values?.agentPreset ?? null,
          running: item.running,
          blank: item.blank,
          archived: archived.has(item.sessionId),
          updatedAt: new Date(item.updatedAt).toISOString(),
          ...(snippets.get(item.sessionId) ? { snippet: snippets.get(item.sessionId) } : {}),
        })),
    }
  }))

  register('list_files', {
    description: 'List files of this project directory (read-only; .git / node_modules and similar are listed but not descended).',
    inputSchema: z.object({
      path: z.string().optional().describe('directory relative to the project root; default "."'),
      depth: z.number().int().min(1).max(6).optional().describe('recursion depth, default 2'),
      limit: z.number().int().min(1).max(2000).optional(),
    }),
  }, tool('list_files', async (args: { path?: string; depth?: number; limit?: number }) =>
    ({ root: host.workspacePath(host.workspace(workspaceId)), ...(await listFiles(host.workspacePath(host.workspace(workspaceId)), args.path ?? '.', args.depth ?? 2, args.limit ?? 500)) })))

  register('read_file', {
    description: 'Read a text file of this project by line range (read-only). Use offset to continue when hasMore is true.',
    inputSchema: z.object({
      path: z.string().describe('file path relative to the project root'),
      offset: z.number().int().min(0).optional().describe('0-based first line'),
      maxLines: z.number().int().min(1).max(5000).optional().describe('default 400'),
    }),
  }, tool('read_file', async (args: { path: string; offset?: number; maxLines?: number }) =>
    readFile(host.workspacePath(host.workspace(workspaceId)), args.path, args.offset ?? 0, args.maxLines ?? 400, 1024 * 1024)))

  // ── session lifecycle ─────────────────────────────────────────────────────
  register('create_session', {
    description: 'Start a new, empty session in this project, optionally choosing its agent mode, permission preset, model and title.',
    inputSchema: z.object(sessionOptionsShape),
  }, tool('create_session', async (options: { mode?: string; permission?: string; model?: ModelSelection; title?: string }) => createSession(options)))

  register('update_session', {
    description: 'Change an existing session\'s permission preset, model or title. (Agent mode cannot change after the first message.)',
    inputSchema: z.object({ sessionId: z.string(), permission: z.string().optional(), model: modelSchema.optional(), title: z.string().min(1).max(120).optional() }),
  }, tool('update_session', async (args: { sessionId: string; permission?: string; model?: ModelSelection; title?: string }) => {
    await applyOptions(owned(args.sessionId), args)
    return { sessionId: args.sessionId, updated: Object.keys(args).filter(key => key !== 'sessionId') }
  }))

  register('fork_session', {
    description: 'Copy a session\'s conversation (up to the latest completed turn, or atSeq) into a new session in this project.',
    inputSchema: z.object({ sessionId: z.string(), atSeq: z.number().int().min(0).optional() }),
  }, tool('fork_session', async ({ sessionId, atSeq }: { sessionId: string; atSeq?: number }) => {
    const forked = await host.sessions.fork({ sessionId: owned(sessionId), ...(atSeq === undefined ? {} : { atSeq }) })
    deps.broker.drive(forked.sessionId)
    return { sessionId: forked.sessionId, forkedFrom: sessionId }
  }))

  register('archive_session', {
    description: 'Archive (hide) or unarchive a session of this project. Archiving a running session stops it first.',
    inputSchema: z.object({ sessionId: z.string(), archived: z.boolean().optional() }),
  }, tool('archive_session', async ({ sessionId, archived }: { sessionId: string; archived?: boolean }) => {
    owned(sessionId)
    if (archived === false) await host.workspaces.unarchiveSession(sessionId)
    else await host.workspaces.archiveSession(sessionId, { stopActivity: true })
    return { sessionId, archived: archived !== false }
  }))

  // ── conversation ──────────────────────────────────────────────────────────
  register('send_message', {
    description: 'Send a message to a session (omit sessionId to start a new one, optionally with mode/permission/model/title) '
      + 'and by default wait for the agent to finish, returning its final answer. delivery "queue" (default) runs it as the '
      + 'next turn; "steer" injects it into the turn that is running now — it takes effect at the agent\'s next step, and in '
      + 'mode "ptc" one run_code step may bundle many tool calls, so for long work you may need to steer early, use mode '
      + '"standard" (one tool per step) or cancel. status: completed | running (wait ended first; '
      + 'call wait_for_result again) | input-required (the agent waits for an approval or an answer) | the turn\'s other end '
      + 'reason (aborted, error, max-tokens …).',
    inputSchema: z.object({
      message: z.string().min(1),
      sessionId: z.string().optional(),
      delivery: z.enum(['queue', 'steer']).optional(),
      wait: z.boolean().optional().describe('default true'),
      waitSeconds: z.number().int().min(1).optional(),
      ...sessionOptionsShape,
    }),
  }, tool('send_message', async (args: {
    message: string; sessionId?: string; delivery?: 'queue' | 'steer'; wait?: boolean; waitSeconds?: number
    mode?: string; permission?: string; model?: ModelSelection; title?: string
  }) => {
    let sessionId: string
    if (args.sessionId === undefined) {
      sessionId = (await createSession(args)).sessionId
    } else {
      sessionId = owned(args.sessionId)
      if (args.mode !== undefined) throw new ToolError('mode can only be chosen for a new session (omit sessionId)')
      await applyOptions(sessionId, args)
    }
    deps.broker.drive(sessionId)
    const before = await host.sessions.state({ sessionId }, timeout(30))
    if (args.delivery === 'steer' && !before.running) throw new ToolError('steer needs a running turn; the session is idle — send with delivery "queue"')
    await host.sessions.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: args.delivery ?? 'queue',
      content: [{ type: 'text', text: args.message }],
    }, timeout(30))
    deps.log(`send_message (${args.delivery ?? 'queue'}) → ${sessionId}`)
    if (args.wait === false) return { sessionId, status: 'accepted', cursor: before.cursor }
    return await waitFor(sessionId, before.cursor, waitSeconds(args.waitSeconds))
  }))

  register('wait_for_result', {
    description: 'Wait until a session finishes its current work (or needs input, or the wait ends). answer is the latest assistant '
      + 'answer in the window; pass afterSeq (the cursor returned by send_message / an earlier wait) to ignore answers produced '
      + 'before it. status running → call again; input-required → answer the interactions (each says which tool to use).',
    inputSchema: z.object({ sessionId: z.string(), waitSeconds: z.number().int().min(1).optional(), afterSeq: z.number().int().min(0).optional() }),
  }, tool('wait_for_result', async ({ sessionId, waitSeconds: seconds, afterSeq }: { sessionId: string; waitSeconds?: number; afterSeq?: number }) =>
    waitFor(owned(sessionId), afterSeq, waitSeconds(seconds))))

  register('get_status', {
    description: 'Current state of a session: running or idle, what it is doing right now (currentActivity), pending approvals/questions, queued messages, agent mode, permission, model, goal, plan mode, token usage, and the latest turn outcome.',
    inputSchema: z.object({ sessionId: z.string() }),
  }, tool('get_status', async ({ sessionId }: { sessionId: string }) => {
    owned(sessionId)
    const [state, values, page] = await Promise.all([
      host.sessions.state({ sessionId }, timeout(30)),
      projections(sessionId),
      host.sessions.events({ address: { kind: 'session', sessionId }, maxMessages: 8 }, timeout(30)),
    ])
    return {
      sessionId,
      title: values.title ?? null,
      ...summarizeState(state),
      mode: values.agentPreset ?? null,
      permission: values.permissions?.currentValue ?? null,
      model: values.modelSelection?.next ?? values.modelSelection?.lastUsed ?? null,
      goal: values.goal ?? null,
      plan: values.plan ?? null,
      tokenUsage: values.tokenUsage ?? null,
      questions: pendingQuestions(values),
      interactions: deps.broker.pending(sessionId),
      team: values.agentTeam?.enabled ? { tasks: values.agentTeam.tasks?.length ?? 0 } : null,
      latestTurn: turnsOf(page.records).at(-1) ?? null,
      ...(state.running ? { currentActivity: currentActivityOf(page.records) } : {}),
    }
  }))

  register('get_latest_result', {
    description: 'The most recent turn of a session: its status (completed / aborted / error / running), final answer and how many tool calls it made.',
    inputSchema: z.object({ sessionId: z.string() }),
  }, tool('get_latest_result', async ({ sessionId }: { sessionId: string }) => {
    const page = await host.sessions.events({ address: { kind: 'session', sessionId: owned(sessionId) }, maxMessages: 12 }, timeout(30))
    const latest = turnsOf(page.records).at(-1)
    return latest === undefined ? { sessionId, turn: null } : { sessionId, ...latest }
  }))

  register('get_transcript', {
    description: 'Read a session\'s conversation oldest-first: user prompts, assistant answers and (includeTools) one line per tool call. '
      + 'Long sessions are paged from the end: pass the returned nextBeforeSeq as beforeSeq to read earlier messages.',
    inputSchema: z.object({
      sessionId: z.string(),
      maxMessages: z.number().int().min(1).max(200).optional(),
      beforeSeq: z.number().int().min(0).optional(),
      includeTools: z.boolean().optional(),
    }),
  }, tool('get_transcript', async (args: { sessionId: string; maxMessages?: number; beforeSeq?: number; includeTools?: boolean }) => {
    const page = await host.sessions.events({
      address: { kind: 'session', sessionId: owned(args.sessionId) },
      maxMessages: args.maxMessages ?? 40,
      ...(args.beforeSeq === undefined ? {} : { beforeSeq: args.beforeSeq }),
    }, timeout(30))
    const messages = transcriptOf(page.records, { includeTools: args.includeTools === true })
    const firstSeq = page.records.reduce((min, record) => Math.min(min, record.event?.seq ?? min), Number.POSITIVE_INFINITY)
    return {
      sessionId: args.sessionId,
      messages,
      turns: turnsOf(page.records).map(({ turn, status, toolCalls }) => ({ turn, status, toolCalls })),
      hasMore: page.hasMore,
      ...(page.hasMore && Number.isFinite(firstSeq) ? { nextBeforeSeq: firstSeq } : {}),
    }
  }))

  register('cancel', {
    description: 'Stop the work a session is doing now. Queued messages are kept.',
    inputSchema: z.object({ sessionId: z.string() }),
  }, tool('cancel', async ({ sessionId }: { sessionId: string }) => {
    await host.sessions.cancel({ sessionId: owned(sessionId) })
    return { sessionId, cancelled: true }
  }))

  register('manage_queue', {
    description: 'Act on a message still waiting in a session\'s queue (ids from get_status.queue): remove it, steer it into the running turn now, or edit its text.',
    inputSchema: z.object({ sessionId: z.string(), itemId: z.string(), action: z.enum(['remove', 'steer', 'edit']), text: z.string().min(1).optional() }),
  }, tool('manage_queue', async (args: { sessionId: string; itemId: string; action: 'remove' | 'steer' | 'edit'; text?: string }) => {
    if (args.action === 'edit' && args.text === undefined) throw new ToolError('edit needs text')
    await host.sessions.updateQueue({
      sessionId: owned(args.sessionId),
      itemId: args.itemId,
      action: args.action === 'edit' ? { kind: 'edit', content: [{ type: 'text', text: args.text! }] } : { kind: args.action },
    })
    return { sessionId: args.sessionId, itemId: args.itemId, action: args.action }
  }))

  register('answer_approval', {
    description: 'Allow or reject an operation the agent asked permission for — ONLY interactions of kind "approval". '
      + 'They appear when the agent itself requests an escalation beyond its sandbox (e.g. workspace-write / read-only '
      + 'sessions writing outside the project); a plain sandbox denial goes straight back to the agent as an error and '
      + 'asks nothing, and danger-full-access never asks. Questions, including plan reviews, use answer_question. '
      + 'Allow applies to this one operation only.',
    inputSchema: z.object({ sessionId: z.string(), approvalId: z.string(), decision: z.enum(['allow', 'reject']) }),
  }, tool('answer_approval', async ({ sessionId, approvalId, decision }: { sessionId: string; approvalId: string; decision: 'allow' | 'reject' }) => {
    if (!deps.broker.answerApproval(owned(sessionId), approvalId, decision === 'allow')) {
      throw new ToolError(`no pending approval ${approvalId} in this session (it may have been answered, withdrawn or handed to the web UI)`)
    }
    deps.log(`approval ${approvalId} ${decision} for ${sessionId}`)
    return { sessionId, approvalId, decision }
  }))

  register('answer_question', {
    description: 'Answer interactions of kind "question": questions the agent asked the user AND plan-mode plan reviews '
      + '(question id "plan-review", options "Approve" / "Keep planning"). questionId is the interaction id; answers has one '
      + 'item per question id with the selected option labels and/or custom text.',
    inputSchema: z.object({
      sessionId: z.string(),
      questionId: z.string().describe('interaction id, or the tool callId of a question continued in the background'),
      answers: z.array(z.object({ id: z.string(), selected: z.array(z.string()), custom: z.string().optional() })),
    }),
  }, tool('answer_question', async (args: { sessionId: string; questionId: string; answers: { id: string; selected: string[]; custom?: string }[] }) => {
    owned(args.sessionId)
    if (deps.broker.answerQuestion(args.sessionId, args.questionId, args.answers)) return { sessionId: args.sessionId, questionId: args.questionId, answered: true }
    const agent = await host.agent(args.sessionId)
    if (host.userQuestions.answer(agent, args.questionId, { answers: args.answers })) return { sessionId: args.sessionId, questionId: args.questionId, answered: true }
    throw new ToolError(`no pending question ${args.questionId} in this session`)
  }))

  // ── goal mode and commands ────────────────────────────────────────────────
  register('goal', {
    description: 'Goal mode: give a session an autonomous objective it keeps working on across rounds. '
      + 'action get | set (objective, maxGoalRounds) | edit | pause | resume | complete | clear. set/resume return once the '
      + 'first round runs; follow it with wait_for_result, which keeps waiting while the goal schedules further rounds. '
      + 'Each goal round is one session turn (roundsStarted counts rounds, not turns); the agent marks the goal complete itself.',
    inputSchema: z.object({
      sessionId: z.string(),
      action: z.enum(['get', 'set', 'edit', 'pause', 'resume', 'complete', 'clear']),
      objective: z.string().min(1).optional(),
      maxGoalRounds: z.number().int().min(1).optional(),
    }),
  }, tool('goal', async (args: { sessionId: string; action: string; objective?: string; maxGoalRounds?: number }) => {
    const agent = await host.agent(owned(args.sessionId))
    const goals = host.goals
    const current = goals.get(agent) as (GoalRef & Record<string, unknown>) | undefined
    const ref = (): GoalRef => {
      if (current === undefined) throw new ToolError('this session has no goal; use action "set"')
      return { id: current.id, revision: current.revision }
    }
    const limits = args.maxGoalRounds === undefined ? {} : { maxGoalRounds: args.maxGoalRounds }
    switch (args.action) {
      case 'get': return { sessionId: args.sessionId, goal: current ?? null }
      case 'set': {
        if (args.objective === undefined) throw new ToolError('set needs an objective')
        goals.remoteExportCreate(agent, { objective: args.objective, ...limits })
        // The round driver starts the first round asynchronously; return once it runs
        // so an immediate wait_for_result does not mistake the gap for completion.
        const running = await startsRunning(args.sessionId, 8000)
        return { sessionId: args.sessionId, goal: goals.get(agent) ?? null, running, next: 'call wait_for_result to follow the goal rounds' }
      }
      case 'edit': return { sessionId: args.sessionId, goal: goals.edit(agent, ref(), { ...(args.objective === undefined ? {} : { objective: args.objective }), ...limits }) }
      case 'pause': return { sessionId: args.sessionId, goal: goals.pause(agent, ref()) }
      case 'resume': {
        const goal = goals.resume(agent, ref())
        const running = await startsRunning(args.sessionId, 8000)
        return { sessionId: args.sessionId, goal, running, next: 'call wait_for_result to follow the goal rounds' }
      }
      case 'complete': return { sessionId: args.sessionId, goal: goals.complete(agent, ref()) }
      default: goals.clear(agent, ref()); return { sessionId: args.sessionId, goal: null }
    }
  }))

  register('list_commands', {
    description: 'List the DSH slash commands available in a session (e.g. compact).',
    inputSchema: z.object({ sessionId: z.string() }),
  }, tool('list_commands', async ({ sessionId }: { sessionId: string }) => {
    const agent = await host.agent(owned(sessionId))
    return { sessionId, commands: host.commands.list(agent).map(command => ({ name: `/${command.name}`, description: command.description })) }
  }))

  register('run_command', {
    description: 'Run a DSH slash command in an idle session (see list_commands), e.g. "/compact" to compress a long conversation\'s context or "/plan <task>" for plan mode ("/plan off" leaves it). '
      + 'Browser-only commands such as /export do nothing useful here — read conversations with get_transcript.',
    inputSchema: z.object({ sessionId: z.string(), command: z.string().regex(/^\//, 'must start with /') }),
  }, tool('run_command', async ({ sessionId, command }: { sessionId: string; command: string }) => {
    const agent = await host.agent(owned(sessionId))
    const execution = await host.commands.execute(agent, command, [], timeout(300))
    if (execution === undefined) throw new ToolError(`not a command: ${command}`)
    const result = execution.result as { kind?: unknown; text?: unknown } | undefined
    if (result?.kind === 'error') throw new ToolError(`${command} failed: ${String(result.text ?? 'error')}`)
    const running = await startsRunning(sessionId, 3000)
    return {
      sessionId, command, result: execution.result, running,
      ...(running ? { next: 'the agent is working now — call wait_for_result; in plan mode the finished plan arrives as a plan-review question' } : {}),
    }
  }))

}

function transcriptText(content: readonly unknown[]): string {
  return content
    .map(part => (part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'text') ? String((part as { text?: unknown }).text ?? '') : '')
    .join('\n')
    .trim()
}
