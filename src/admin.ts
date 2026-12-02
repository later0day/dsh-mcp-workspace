/**
 * The admin MCP endpoint (`<pathPrefix>/_admin`): list and create projects
 * (DSH Workspaces) and mint / revoke the per-project tokens their endpoints
 * accept. Reachable only with the configured admin token.
 * @module dsh-mcp-workspace/admin
 */

import { mkdir } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { McpWorkspaceExtensionRegistry } from './extensions.ts'
import { Host, ToolError } from './host.ts'
import type { TokenStore } from './store.ts'
import { defineProjectTools, SESSION_GUIDE, toolBody, type WorkspaceToolDeps } from './tools.ts'

/** What the admin server needs. */
export interface AdminToolDeps {
  readonly host: Host
  readonly store: TokenStore
  /** Absolute directories new projects must live under; empty = anywhere. */
  readonly projectRoots: readonly string[]
  /** Platform tools contributed by other DSH plugins. */
  readonly extensions: McpWorkspaceExtensionRegistry
  /** Public origin used to print endpoint URLs, e.g. https://example.com. */
  readonly endpointBase: (workspaceId: string) => string
  /** Project-tool dependencies bound to one Workspace (for the projectId-routed tools). */
  readonly projectDeps: (workspaceId: string) => WorkspaceToolDeps
  readonly log: (message: string) => void
}

function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Build the admin MCP server.
 * @param deps - host adapter, token store and project-root policy.
 */
export function createAdminServer(deps: AdminToolDeps): McpServer {
  const { host, store } = deps
  const tool = <T>(name: string, run: (args: T) => Promise<unknown>) => toolBody(name, deps.log, run)
  const server = new McpServer(
    { name: 'dsh-platform', version: '0.3.0' },
    {
      capabilities: { tools: {} },
      instructions: 'Platform endpoint for all DSH projects. Manage projects (list_projects, create_project, rename_project, '
        + 'delete_project) and per-project MCP tokens; every session tool of a project endpoint is also available here with '
        + 'a projectId argument (get ids from list_projects). ' + SESSION_GUIDE,
    },
  )

  server.registerTool('list_projects', {
    description: 'List DSH projects (workspaces) with their directory, session count and MCP endpoint URL.',
    inputSchema: z.object({}),
  }, tool('list_projects', async () => {
    const archived = new Set(host.workspaces.archivedSessionIds)
    return {
      projects: host.workspaces.list().map(workspace => ({
        id: workspace.id,
        title: workspace.title,
        path: workspace.path,
        sessions: workspace.sessionIds.filter(id => !archived.has(id)).length,
        endpoint: deps.endpointBase(workspace.id),
        tokens: store.list().filter(token => token.workspaceId === workspace.id).length,
      })),
    }
  }))

  server.registerTool('create_project', {
    description: 'Register a directory as a DSH project (creating the directory if asked). With issueToken it also mints a '
      + 'project-scoped MCP token (shown only once). An already registered directory returns the existing project.',
    inputSchema: z.object({
      path: z.string().min(1).describe('absolute directory path'),
      title: z.string().min(1).max(80).optional(),
      createDirectory: z.boolean().optional(),
      issueToken: z.boolean().optional().describe('default false — only needed for clients restricted to this one project; this platform endpoint already reaches it'),
    }),
  }, tool('create_project', async (args: { path: string; title?: string; createDirectory?: boolean; issueToken?: boolean }) => {
    if (!isAbsolute(args.path)) throw new ToolError('path must be absolute')
    if (deps.projectRoots.length > 0 && !deps.projectRoots.some(root => inside(root, args.path))) {
      throw new ToolError(`path must be under one of: ${deps.projectRoots.join(', ')}`)
    }
    if (args.createDirectory === true) await mkdir(args.path, { recursive: true })
    const existed = host.workspaces.list().find(workspace => resolve(workspace.path) === resolve(args.path))
    const workspace = await host.workspaces.create(args.path)
    if (args.title !== undefined && workspace.title !== args.title) await workspace.setTitle(args.title)
    const issued = args.issueToken !== true ? undefined : store.issue(workspace.id, args.title ?? workspace.title)
    deps.log(`project ${existed ? 'reused' : 'created'}: ${workspace.id} ${workspace.path}`)
    return {
      project: { id: workspace.id, title: args.title ?? workspace.title, path: workspace.path, created: existed === undefined },
      endpoint: deps.endpointBase(workspace.id),
      ...(issued ? { token: issued.token, tokenId: issued.record.id, note: 'store this token now; it is not shown again' } : {}),
    }
  }))

  server.registerTool('issue_project_token', {
    description: 'Mint an additional MCP token for one project. The token is shown only once.',
    inputSchema: z.object({ projectId: z.string(), label: z.string().min(1).max(80).optional() }),
  }, tool('issue_project_token', async ({ projectId, label }: { projectId: string; label?: string }) => {
    const workspace = host.workspace(projectId)
    const issued = store.issue(workspace.id, label ?? workspace.title)
    return { projectId, endpoint: deps.endpointBase(projectId), token: issued.token, tokenId: issued.record.id }
  }))

  server.registerTool('list_project_tokens', {
    description: 'List minted project tokens (ids and labels only; secrets are never stored).',
    inputSchema: z.object({ projectId: z.string().optional() }),
  }, tool('list_project_tokens', async ({ projectId }: { projectId?: string }) => ({
    tokens: store.list()
      .filter(token => projectId === undefined || token.workspaceId === projectId)
      .map(({ id, workspaceId, label, createdAt }) => ({ tokenId: id, projectId: workspaceId, label, createdAt })),
  })))

  server.registerTool('rename_project', {
    description: 'Rename a project (titles are unique).',
    inputSchema: z.object({ projectId: z.string(), title: z.string().min(1).max(80) }),
  }, tool('rename_project', async ({ projectId, title }: { projectId: string; title: string }) => {
    host.workspace(projectId)
    await host.workspaceController.rename({ workspaceId: projectId, title })
    return { projectId, title: host.workspace(projectId).title }
  }))

  server.registerTool('delete_project', {
    description: 'Unregister a project from DSH. Files on disk are NOT deleted. By default its sessions are archived '
      + 'and its MCP tokens revoked; a project with running sessions is refused unless stopRunning is true.',
    inputSchema: z.object({
      projectId: z.string(),
      stopRunning: z.boolean().optional(),
      archiveSessions: z.boolean().optional().describe('default true'),
    }),
  }, tool('delete_project', async (args: { projectId: string; stopRunning?: boolean; archiveSessions?: boolean }) => {
    const workspace = host.workspace(args.projectId)
    const ids = new Set(workspace.sessionIds)
    const archived = new Set(host.workspaces.archivedSessionIds)
    const { items } = await host.sessions.list({}, AbortSignal.timeout(30_000))
    const running = items.filter(item => ids.has(item.sessionId) && item.running).map(item => item.sessionId)
    if (running.length > 0 && args.stopRunning !== true) {
      throw new ToolError(`project has ${running.length} running session(s): ${running.join(', ')} — pass stopRunning: true to stop them`)
    }
    let archivedNow = 0
    if (args.archiveSessions !== false) {
      for (const sessionId of workspace.sessionIds) {
        if (archived.has(sessionId)) continue
        await host.workspaces.archiveSession(sessionId, { stopActivity: true })
        archivedNow += 1
      }
    }
    const revoked = store.list().filter(token => token.workspaceId === args.projectId)
    for (const token of revoked) store.revoke(token.id)
    const deleted = await host.workspaces.delete(args.projectId)
    deps.log(`project deleted: ${args.projectId} ${workspace.path} (archived ${archivedNow}, revoked ${revoked.length})`)
    return { projectId: args.projectId, path: workspace.path, deleted, archivedSessions: archivedNow, revokedTokens: revoked.length, filesKept: true }
  }))

  server.registerTool('revoke_project_token', {
    description: 'Revoke a minted project token by id; clients using it are rejected immediately.',
    inputSchema: z.object({ tokenId: z.string() }),
  }, tool('revoke_project_token', async ({ tokenId }: { tokenId: string }) => {
    if (!store.revoke(tokenId)) throw new ToolError(`no token ${tokenId}`)
    return { tokenId, revoked: true }
  }))

  // Every project tool, routed by projectId. The definitions are rebuilt per call
  // against that Workspace so each call runs exactly the project endpoint's logic.
  const templates = new Map<string, { description: string; inputSchema: z.ZodObject<z.ZodRawShape> }>()
  defineProjectTools(deps.projectDeps(''), (name, config) => { templates.set(name, config) })

  const reserved = new Set([
    'list_projects', 'create_project', 'issue_project_token', 'list_project_tokens',
    'rename_project', 'delete_project', 'revoke_project_token',
    ...templates.keys(),
  ])
  for (const definition of deps.extensions.listPlatformTools()) {
    if (reserved.has(definition.name)) {
      throw new Error(`mcp-workspace: extension tool collides with built-in tool ${JSON.stringify(definition.name)}`)
    }
    reserved.add(definition.name)
    server.registerTool(definition.name, {
      description: definition.description,
      inputSchema: definition.inputSchema,
    }, toolBody(definition.name, deps.log, async args => await definition.handler(args)))
  }

  for (const [name, config] of templates) {
    server.registerTool(name, {
      description: `${config.description} (Platform endpoint: projectId selects the project — see list_projects.)`,
      inputSchema: config.inputSchema.extend({ projectId: z.string().describe('project id from list_projects') }),
    }, async (args: Record<string, unknown>) => {
      const { projectId: rawProjectId, ...rest } = args
      const projectId = String(rawProjectId)
      if (host.workspaces.get(projectId) === undefined) {
        return { isError: true, content: [{ type: 'text', text: `unknown projectId ${projectId} (see list_projects)` }] }
      }
      let handler: ((input: unknown) => Promise<import('@modelcontextprotocol/server').CallToolResult>) | undefined
      defineProjectTools(deps.projectDeps(projectId), (candidate, _config, run) => { if (candidate === name) handler = run })
      return await handler!(rest)
    })
  }

  return server
}
