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
import { Host, ToolError } from './host.ts'
import type { TokenStore } from './store.ts'
import { toolBody } from './tools.ts'

/** What the admin server needs. */
export interface AdminToolDeps {
  readonly host: Host
  readonly store: TokenStore
  /** Absolute directories new projects must live under; empty = anywhere. */
  readonly projectRoots: readonly string[]
  /** Public origin used to print endpoint URLs, e.g. https://example.com. */
  readonly endpointBase: (workspaceId: string) => string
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
    { name: 'dsh-projects-admin', version: '0.2.0' },
    {
      capabilities: { tools: {} },
      instructions: 'Admin endpoint for DSH projects: list or create projects and issue the per-project MCP tokens. '
        + 'Each project is its own MCP endpoint (see endpoint in the results); use the project endpoint to work with sessions.',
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
    description: 'Register a directory as a DSH project (creating the directory if asked) and, by default, issue its MCP token. '
      + 'The token is shown only once. An already registered directory returns the existing project.',
    inputSchema: z.object({
      path: z.string().min(1).describe('absolute directory path'),
      title: z.string().min(1).max(80).optional(),
      createDirectory: z.boolean().optional(),
      issueToken: z.boolean().optional().describe('default true'),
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
    const issued = args.issueToken === false ? undefined : store.issue(workspace.id, args.title ?? workspace.title)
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

  server.registerTool('revoke_project_token', {
    description: 'Revoke a minted project token by id; clients using it are rejected immediately.',
    inputSchema: z.object({ tokenId: z.string() }),
  }, tool('revoke_project_token', async ({ tokenId }: { tokenId: string }) => {
    if (!store.revoke(tokenId)) throw new ToolError(`no token ${tokenId}`)
    return { tokenId, revoked: true }
  }))

  return server
}
