/**
 * The MCP surface of one Workspace: a fresh McpServer per request (stateless
 * Streamable HTTP) whose tools drive that Workspace's DSH sessions through the
 * in-process SessionController. Every session-addressed tool first checks the
 * session belongs to the Workspace, so a token for one project can never read
 * or drive another project's sessions.
 * @module dsh-mcp-workspace/tools
 */

import { randomUUID } from 'node:crypto'
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { finalAnswerOf, transcriptOf } from './transcript.ts'
import type { SessionControllerLike, SessionSummary, WorkspaceLike, WorkspaceRegistryLike } from './types.ts'

/** What one Workspace server needs from the host. */
export interface WorkspaceToolDeps {
  readonly workspaceId: string
  readonly workspaces: WorkspaceRegistryLike
  readonly sessions: SessionControllerLike
  readonly defaultWaitSeconds: number
  readonly maxWaitSeconds: number
  readonly log: (message: string) => void
}

class ScopeError extends Error {}

function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> }
}

function failure(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error)
  return { isError: true, content: [{ type: 'text', text: message }] }
}

function withTimeout(seconds: number): AbortSignal {
  return AbortSignal.timeout(seconds * 1000)
}

/**
 * Build the MCP server for one Workspace.
 * @param deps - host services and the Workspace this endpoint is bound to.
 * @returns a server exposing the Workspace's session tools.
 */
export function createWorkspaceServer(deps: WorkspaceToolDeps): McpServer {
  const workspace = (): WorkspaceLike => {
    const found = deps.workspaces.get(deps.workspaceId)
    if (found === undefined) throw new ScopeError(`workspace ${deps.workspaceId} no longer exists`)
    return found
  }
  const ownedSession = (sessionId: string): string => {
    if (!workspace().sessionIds.includes(sessionId)) {
      throw new ScopeError(`session ${sessionId} does not belong to this workspace`)
    }
    return sessionId
  }
  const summaries = async (): Promise<SessionSummary[]> => {
    const ids = new Set(workspace().sessionIds)
    const { items } = await deps.sessions.list({}, withTimeout(30))
    return items.filter(item => ids.has(item.sessionId))
  }
  const tool = <T>(name: string, run: (args: T) => Promise<unknown>) => async (args: T): Promise<CallToolResult> => {
    try {
      return json(await run(args))
    } catch (error) {
      deps.log(`${name} failed: ${error instanceof Error ? error.message : String(error)}`)
      return failure(error)
    }
  }

  const ws = workspace()
  const server = new McpServer(
    { name: `dsh-workspace-${ws.title}`, version: '0.1.0' },
    {
      capabilities: { tools: {} },
      instructions: `This server is the DSH project "${ws.title}" (${ws.path}). `
        + 'Each session is a DSH coding-agent conversation running in that directory. '
        + 'Use send_message to give the agent a task and receive its final answer; '
        + 'use list_sessions / get_transcript to review earlier work.',
    },
  )

  server.registerTool('workspace_info', {
    description: 'Describe this DSH project: id, title, directory and session count.',
    inputSchema: z.object({}),
  }, tool('workspace_info', async () => {
    const current = workspace()
    return { id: current.id, title: current.title, path: current.path, sessionCount: current.sessionIds.length }
  }))

  server.registerTool('list_sessions', {
    description: 'List this project\'s sessions, most recently active first.',
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }),
  }, tool('list_sessions', async ({ limit }: { limit?: number }) => {
    const rows = (await summaries())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit ?? 50)
      .map(item => ({
        sessionId: item.sessionId,
        title: item.projections?.values?.title ?? null,
        running: item.running,
        blank: item.blank,
        updatedAt: new Date(item.updatedAt).toISOString(),
      }))
    return { sessions: rows }
  }))

  server.registerTool('create_session', {
    description: 'Start a new, empty DSH session in this project. Optionally give it a title.',
    inputSchema: z.object({ title: z.string().min(1).max(120).optional() }),
  }, tool('create_session', async ({ title }: { title?: string }) => {
    const { sessionId } = await deps.sessions.create({ workspaceId: deps.workspaceId })
    if (title !== undefined) await deps.sessions.rename({ sessionId, title })
    return { sessionId }
  }))

  server.registerTool('send_message', {
    description: 'Send a task or message to a DSH session and (by default) wait for the agent to finish, '
      + 'returning its final answer. Omit sessionId to start a new session. If the agent is still working '
      + 'when the wait ends, status is "running" — call get_status / get_transcript later.',
    inputSchema: z.object({
      message: z.string().min(1),
      sessionId: z.string().optional(),
      wait: z.boolean().optional(),
      waitSeconds: z.number().int().min(1).optional(),
    }),
  }, tool('send_message', async (args: { message: string; sessionId?: string; wait?: boolean; waitSeconds?: number }) => {
    const sessionId = args.sessionId === undefined
      ? (await deps.sessions.create({ workspaceId: deps.workspaceId })).sessionId
      : ownedSession(args.sessionId)
    const before = await deps.sessions.state({ sessionId }, withTimeout(30))
    await deps.sessions.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: args.message }],
    }, withTimeout(30))
    deps.log(`send_message → ${sessionId}`)
    if (args.wait === false) return { sessionId, status: 'accepted' }
    const waitSeconds = Math.min(args.waitSeconds ?? deps.defaultWaitSeconds, deps.maxWaitSeconds)
    const result = await deps.sessions.wait({
      sessionId,
      timeoutMs: waitSeconds * 1000,
      afterSeq: before.cursor,
    }, withTimeout(waitSeconds + 30))
    const status = result.reason === 'idle' ? 'completed' : result.reason === 'timeout' ? 'running' : 'input-required'
    return {
      sessionId,
      status,
      answer: finalAnswerOf(result.output.records) ?? null,
      ...(result.state.pendingInput.length > 0 ? { pendingInput: result.state.pendingInput } : {}),
    }
  }))

  server.registerTool('get_status', {
    description: 'Report whether a session of this project is running or waiting for input.',
    inputSchema: z.object({ sessionId: z.string() }),
  }, tool('get_status', async ({ sessionId }: { sessionId: string }) => {
    const state = await deps.sessions.state({ sessionId: ownedSession(sessionId) }, withTimeout(30))
    return { sessionId, running: state.running, active: state.active, pendingInput: state.pendingInput, cursor: state.cursor }
  }))

  server.registerTool('get_transcript', {
    description: 'Read the conversation of a session in this project (user prompts and assistant answers, oldest first).',
    inputSchema: z.object({ sessionId: z.string(), maxMessages: z.number().int().min(1).max(200).optional() }),
  }, tool('get_transcript', async ({ sessionId, maxMessages }: { sessionId: string; maxMessages?: number }) => {
    const page = await deps.sessions.events({
      address: { kind: 'session', sessionId: ownedSession(sessionId) },
      maxMessages: maxMessages ?? 40,
    }, withTimeout(30))
    return { sessionId, messages: transcriptOf(page.records), hasMore: page.hasMore }
  }))

  server.registerTool('cancel', {
    description: 'Stop the current work of a running session in this project.',
    inputSchema: z.object({ sessionId: z.string() }),
  }, tool('cancel', async ({ sessionId }: { sessionId: string }) => {
    await deps.sessions.cancel({ sessionId: ownedSession(sessionId) })
    return { sessionId, cancelled: true }
  }))

  return server
}
