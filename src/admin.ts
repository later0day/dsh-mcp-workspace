/**
 * The admin MCP endpoint (`<pathPrefix>/_admin`): list and create projects
 * (DSH Workspaces) and mint / revoke the per-project tokens their endpoints
 * accept. Reachable only with the configured admin token.
 * @module dsh-mcp-workspace/admin
 */

import { mkdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { McpRemoteProjectsService } from './remotes.ts'
import type { McpWorkspaceExtensionRegistry } from './extensions.ts'
import { isMcpCallToolResult } from './extensions.ts'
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
  /** Remote projects contributed by other DSH plugins; undefined when none. */
  readonly remoteProjects?: McpRemoteProjectsService
  /** Public origin used to print endpoint URLs, e.g. https://example.com. */
  readonly endpointBase: (workspaceId: string) => string
  /** Project-tool dependencies bound to one Workspace (for the projectId-routed tools). */
  readonly projectDeps: (workspaceId: string) => WorkspaceToolDeps
  readonly log: (message: string) => void
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export async function canonicalProjectPath(path: string, roots: readonly string[], createDirectory: boolean): Promise<string> {
  const canonicalRoots = await Promise.all(roots.map(async root => await realpath(root)))
  if (createDirectory) {
    let ancestor = resolve(path)
    for (;;) {
      try {
        const existing = await realpath(ancestor)
        if (canonicalRoots.length > 0 && !canonicalRoots.some(root => inside(root, existing))) {
          throw new ToolError(`path must be under one of: ${roots.join(', ')}`)
        }
        break
      } catch (error) {
        if (error instanceof ToolError) throw error
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        const parent = dirname(ancestor)
        if (parent === ancestor) throw error
        ancestor = parent
      }
    }
    await mkdir(path, { recursive: true })
  }
  const canonical = await realpath(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ToolError(`no such directory: ${path}`)
    throw error
  })
  if (canonicalRoots.length > 0 && !canonicalRoots.some(root => inside(root, canonical))) {
    throw new ToolError(`path must be under one of: ${roots.join(', ')}`)
  }
  return canonical
}

/**
 * Build the admin MCP server.
 * @param deps - host adapter, token store and project-root policy.
 */
export function createAdminServer(deps: AdminToolDeps): McpServer {
  const { host, store } = deps
  const tool = <T>(name: string, run: (args: T) => Promise<unknown>) => toolBody(name, deps.log, run)
  const resolveProject = async (projectId: string) => {
    const local = host.workspaces.get(projectId)
    if (local !== undefined) return { projectId, workspaceId: projectId, workspace: local, remote: undefined }
    const remote = await deps.remoteProjects?.getBackend(projectId)
    if (remote === undefined) throw new ToolError(`project ${projectId} no longer exists`)
    return { projectId, workspaceId: remote.view.workspaceId, workspace: host.workspace(remote.view.workspaceId), remote }
  }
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
    description: 'List DSH projects: local workspaces with directory, session count and MCP endpoint URL, plus any '
      + 'remote projects (kind "remote") with hostId, remotePath and connectionState.',
    inputSchema: z.object({}),
  }, tool('list_projects', async () => {
    const archived = new Set(host.workspaces.archivedSessionIds)
    const remote = deps.remoteProjects === undefined ? [] : await deps.remoteProjects.listProjects()
    const remoteWorkspaceIds = new Set(remote.map(project => project.workspaceId))
    const local = host.workspaces.list()
      .filter(workspace => !remoteWorkspaceIds.has(workspace.id))
      .map(workspace => ({
        id: workspace.id,
        kind: 'local' as const,
        title: workspace.title,
        path: host.workspacePath(workspace),
        sessions: workspace.sessionIds.filter(id => !archived.has(id)).length,
        endpoint: deps.endpointBase(workspace.id),
        tokens: store.list().filter(token => token.workspaceId === workspace.id).length,
      }))
    return { projects: [...local, ...remote] }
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
    const path = await canonicalProjectPath(args.path, deps.projectRoots, args.createDirectory === true)
    const matches = host.workspaces.list().filter(workspace => resolve(host.workspacePath(workspace)) === path)
    if (matches.length > 1) throw new ToolError('multiple workspaces use this directory; select a project by id')
    const existed = matches[0]
    const workspace = existed ?? await host.workspaces.create(path)
    if (args.title !== undefined && workspace.title !== args.title) await workspace.setTitle(args.title)
    const issued = args.issueToken !== true ? undefined : store.issue(workspace.id, args.title ?? workspace.title)
    const workspacePath = host.workspacePath(workspace)
    deps.log(`project ${existed ? 'reused' : 'created'}: ${workspace.id} ${workspacePath}`)
    return {
      project: { id: workspace.id, title: args.title ?? workspace.title, path: workspacePath, created: existed === undefined },
      endpoint: deps.endpointBase(workspace.id),
      ...(issued ? { token: issued.token, tokenId: issued.record.id, note: 'store this token now; it is not shown again' } : {}),
    }
  }))

  server.registerTool('issue_project_token', {
    description: 'Mint an additional MCP token for one project. The token is shown only once.',
    inputSchema: z.object({ projectId: z.string(), label: z.string().min(1).max(80).optional() }),
  }, tool('issue_project_token', async ({ projectId, label }: { projectId: string; label?: string }) => {
    const project = await resolveProject(projectId)
    const issued = store.issue(project.workspaceId, label ?? project.workspace.title)
    return { projectId, endpoint: deps.endpointBase(project.workspaceId), token: issued.token, tokenId: issued.record.id }
  }))

  server.registerTool('list_project_tokens', {
    description: 'List minted project tokens (ids and labels only; secrets are never stored).',
    inputSchema: z.object({ projectId: z.string().optional() }),
  }, tool('list_project_tokens', async ({ projectId }: { projectId?: string }) => {
    const remote = deps.remoteProjects === undefined ? [] : await deps.remoteProjects.listProjects()
    const remoteByWorkspace = new Map(remote.map(project => [project.workspaceId, project.id]))
    const workspaceId = projectId === undefined ? undefined : (await resolveProject(projectId)).workspaceId
    return {
      tokens: store.list()
        .filter(token => workspaceId === undefined || token.workspaceId === workspaceId)
        .map(({ id, workspaceId: tokenWorkspaceId, label, createdAt }) => ({
          tokenId: id,
          projectId: remoteByWorkspace.get(tokenWorkspaceId) ?? tokenWorkspaceId,
          label,
          createdAt,
        })),
    }
  }))

  server.registerTool('rename_project', {
    description: 'Rename a project (titles are unique).',
    inputSchema: z.object({ projectId: z.string(), title: z.string().min(1).max(80) }),
  }, tool('rename_project', async ({ projectId, title }: { projectId: string; title: string }) => {
    const project = await resolveProject(projectId)
    const previousTitle = project.workspace.title
    await host.workspaceController.rename({ workspaceId: project.workspaceId, title })
    if (project.remote !== undefined) {
      try {
        await deps.remoteProjects!.renameProject(projectId, title)
      } catch (error) {
        await host.workspaceController.rename({ workspaceId: project.workspaceId, title: previousTitle }).catch(() => undefined)
        throw error
      }
    }
    return { projectId, title: host.workspace(project.workspaceId).title }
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
    const project = await resolveProject(args.projectId)
    const workspace = project.workspace
    // Alpha.2 removes the environment backing this live projection on delete.
    const path = host.workspacePath(workspace)
    const ids = new Set(workspace.sessionIds)
    const archived = new Set(host.workspaces.archivedSessionIds)
    const { items } = await host.sessions.list({}, AbortSignal.timeout(30_000))
    const running = items.filter(item => ids.has(item.sessionId) && item.running).map(item => item.sessionId)
    if (running.length > 0 && args.stopRunning !== true) {
      throw new ToolError(`project has ${running.length} running session(s): ${running.join(', ')} — pass stopRunning: true to stop them`)
    }
    const archivedNow: string[] = []
    if (args.archiveSessions !== false) {
      for (const sessionId of workspace.sessionIds) {
        if (archived.has(sessionId)) continue
        await host.workspaces.archiveSession(sessionId, { stopActivity: true })
        archivedNow.push(sessionId)
      }
    } else if (args.stopRunning === true) {
      for (const sessionId of running) {
        await host.workspaces.archiveSession(sessionId, { stopActivity: true })
        await host.workspaces.unarchiveSession(sessionId)
      }
    }
    let deleted: boolean
    try {
      deleted = project.remote === undefined
        ? await host.workspaces.delete(project.workspaceId)
        : await deps.remoteProjects!.deleteProject(args.projectId)
      if (!deleted) throw new ToolError(`project ${args.projectId} could not be deleted`)
    } catch (error) {
      await Promise.allSettled(archivedNow.map(async sessionId => await host.workspaces.unarchiveSession(sessionId)))
      throw error
    }
    const revoked = store.list().filter(token => token.workspaceId === project.workspaceId)
    for (const token of revoked) store.revoke(token.id)
    deps.log(`project deleted: ${args.projectId} ${path} (archived ${String(archivedNow.length)}, revoked ${String(revoked.length)})`)
    return { projectId: args.projectId, path, deleted, archivedSessions: archivedNow.length, revokedTokens: revoked.length, filesKept: true }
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
  // A projectId naming a remote project routes file tools through its daemon
  // backend and Session tools through the native placeholder Workspace.
  const templates = new Map<string, { description: string; inputSchema: z.ZodObject<z.ZodRawShape> }>()
  defineProjectTools(deps.projectDeps(''), (name, config) => { templates.set(name, config) })

  const remoteBackend = async (projectId: string) => {
    if (deps.remoteProjects === undefined) return undefined
    return await deps.remoteProjects.getBackend(projectId)
  }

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
    const description = name === 'list_files' || name === 'read_file' || name === 'project_info'
      ? `${config.description} (Platform endpoint: projectId selects the project — see list_projects. Remote project files route through their host daemon.)`
      : `${config.description} (Platform endpoint: projectId selects the project — see list_projects. Remote project Sessions use their native DSH Workspace and execute routed tools on the remote host.)`
    server.registerTool(name, {
      description,
      inputSchema: config.inputSchema.extend({ projectId: z.string().describe('project id from list_projects') }),
    }, toolBody(name, deps.log, async (args: Record<string, unknown>) => {
      const { projectId: rawProjectId, ...rest } = args
      const projectId = String(rawProjectId)
      const local = host.workspaces.get(projectId)
      const backend = local === undefined ? await remoteBackend(projectId) : undefined
      const kind = local !== undefined ? 'local' : backend !== undefined ? 'remote' : 'unknown'
      if (kind === 'remote' && (name === 'list_files' || name === 'read_file' || name === 'project_info')) {
        if (name === 'project_info') {
          const view = backend!.view
          return {
            id: view.id, title: view.title, kind: 'remote',
            workspaceId: view.workspaceId,
            hostId: view.hostId, path: view.remotePath, connectionState: view.connectionState,
            createdAt: view.createdAt,
            note: 'Remote project: files route through the host daemon and Sessions use its native DSH Workspace. Use agent mode "standard"; PTC mode is blocked until its runtime can execute on the remote host.',
          }
        }
        try {
          if (name === 'read_file') {
            const path = String(rest.path ?? '')
            const offset = rest.offset === undefined ? 0 : Number(rest.offset)
            const maxLines = rest.maxLines === undefined ? 400 : Number(rest.maxLines)
            return await backend!.readFile(path, offset, maxLines)
          }
          const path = rest.path === undefined ? '.' : String(rest.path)
          const depth = rest.depth === undefined ? 2 : Number(rest.depth)
          const limit = rest.limit === undefined ? 500 : Number(rest.limit)
          return await backend!.listFiles(path, depth, limit)
        } catch (error) {
          throw new ToolError(error instanceof Error ? error.message : String(error))
        }
      }
      if (kind === 'unknown') {
        throw new ToolError(`unknown projectId ${projectId} (see list_projects)`)
      }
      if (kind === 'remote'
        && (name === 'create_session' || name === 'send_message')
        && rest.mode === 'ptc') {
        throw new ToolError('remote projects do not support PTC mode yet; use mode "standard" so file and shell tools execute on the remote host')
      }
      const workspaceId = kind === 'remote'
        ? backend!.view.workspaceId
        : projectId
      const routed = kind === 'remote'
        && (name === 'create_session' || (name === 'send_message' && rest.sessionId === undefined))
        ? { ...rest, mode: rest.mode ?? 'standard' }
        : rest
      let handler: ((input: unknown) => Promise<unknown>) | undefined
      defineProjectTools(deps.projectDeps(workspaceId), (candidate, _config, run) => { if (candidate === name) handler = run })
      return await handler!(routed)
    }))
  }

  return server
}
