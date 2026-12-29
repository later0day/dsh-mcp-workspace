/**
 * dsh-mcp-workspace — expose each DSH Workspace (project) as an MCP server
 * (Streamable HTTP) at `<pathPrefix>/<workspaceId>`, plus an admin endpoint
 * at `<pathPrefix>/_admin` to create projects and mint their tokens. A client
 * presenting a project's token can list, create, prompt, steer, read, cancel
 * and configure that project's sessions; nothing outside it is reachable.
 *
 * Purely additive host plugin: one prefix route on the existing web server
 * (`auth: 'anonymous'` so the harness's browser auth does not apply — this
 * plugin checks its own bearer tokens instead; the web server's Host/Origin
 * fence still runs first), and in-process calls to host services. No harness
 * source changes. A function plugin — named `name`/`inject`/`Config`/`apply`.
 * @module dsh-mcp-workspace
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { createAdminServer } from './admin.ts'
import { Config } from './config.ts'
import { McpWorkspaceExtensionRegistry } from './extensions.ts'
import { Host, type HostContext } from './host.ts'
import { InteractionBroker } from './interaction.ts'
import { defaultStorePath, TokenStore } from './store.ts'
import { createWorkspaceServer } from './tools.ts'
import type { WebServerLike } from './types.ts'

export { Config } from './config.ts'
export {
  McpWorkspaceExtensionRegistry,
  type McpPlatformToolDefinition,
} from './extensions.ts'

/** Loader plugin name. */
export const name = 'dsh-mcp-workspace'

/** Services required before the route can serve (optional ones are looked up on use). */
export const inject = ['webServer', 'workspaceRegistry', 'sessionController']

interface PluginContext extends HostContext {
  webServer: WebServerLike
  effect(execute: () => () => void, label?: string): void
  provide(name: string, value: unknown): () => void
  on(name: string, listener: (...args: any[]) => unknown, options?: boolean | { prepend?: boolean }): () => void
  logger?: (name: string) => { info(...args: unknown[]): void }
}

type NodeHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

const ADMIN = '_admin'

function digest(text: string): Buffer {
  return createHash('sha256').update(text).digest()
}

function matches(token: Buffer, hex: string): boolean {
  const expected = Buffer.from(hex, 'hex')
  return expected.length === token.length && timingSafeEqual(token, expected)
}

function reject(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer realm="dsh-mcp-workspace"')
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }))
}

/**
 * Mount the MCP routes.
 * @param ctx - plugin context carrying the injected host services.
 * @param config - validated endpoint list, admin token and wait bounds.
 */
export function apply(ctx: PluginContext, config: Config): void {
  const logger = ctx.logger?.('mcp-workspace')
  const log = (message: string): void => { logger ? logger.info(message) : console.log(`[mcp-workspace] ${message}`) }
  const extensions = new McpWorkspaceExtensionRegistry()
  ctx.effect(() => ctx.provide('mcpWorkspaceExtensions', extensions), 'mcp-workspace: extension registry')
  const prefix = config.pathPrefix.replace(/\/+$/, '')
  const host = new Host(ctx)
  const storePath = config.tokenStorePath ?? defaultStorePath()
  const store = new TokenStore(storePath)
  const broker = new InteractionBroker(
    config.interactionFallbackSeconds,
    message => log(`[interaction] ${message}`),
    join(dirname(storePath), 'driven-sessions.json'),
  )
  broker.attach(ctx)

  // A configured endpoint may name a Workspace by id or path; resolve on use so
  // a path configured before its Workspace was registered starts working later.
  const resolveId = (ref: string): string | undefined => {
    if (ctx.workspaceRegistry.get(ref) !== undefined) return ref
    const matches = ctx.workspaceRegistry.list().filter(workspace => host.workspacePath(workspace) === ref)
    return matches.length === 1 ? matches[0]?.id : undefined
  }
  const isAdmin = (token: Buffer): boolean => config.adminTokenSha256 !== undefined && matches(token, config.adminTokenSha256)
  const projectAllows = (workspaceId: string, token: Buffer): boolean =>
    isAdmin(token)
    || config.endpoints.some(endpoint => resolveId(endpoint.workspace) === workspaceId && matches(token, endpoint.tokenSha256))
    || store.list().some(stored => stored.workspaceId === workspaceId && matches(token, stored.sha256))

  const handlers = new Map<string, NodeHandler>()
  const nodeHandler = (key: string, factory: () => ReturnType<typeof createWorkspaceServer>): NodeHandler => {
    let handler = handlers.get(key)
    if (handler === undefined) {
      const node = toNodeHandler(createMcpHandler(factory))
      handler = (req, res) => node(req as NodeIncomingMessageLike, res)
      handlers.set(key, handler)
    }
    return handler
  }
  const projectDeps = (workspaceId: string) => ({
    workspaceId,
    host,
    broker,
    defaultPermission: config.defaultPermission,
    defaultWaitSeconds: config.defaultWaitSeconds,
    maxWaitSeconds: config.maxWaitSeconds,
    log: (message: string) => log(`[${workspaceId.slice(0, 8)}] ${message}`),
  })
  const projectHandler = (workspaceId: string): NodeHandler => nodeHandler(workspaceId, () => createWorkspaceServer(projectDeps(workspaceId)))

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: prefix,
    auth: 'anonymous',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      const target = url.pathname.slice(prefix.length + 1).split('/')[0] ?? ''
      const header = String(req.headers.authorization ?? '')
      const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim()
      const token = bearer === undefined ? undefined : digest(bearer)
      if (target === ADMIN) {
        if (config.adminTokenSha256 === undefined) { reject(res, 404, 'admin endpoint is not enabled'); return }
        if (token === undefined || !isAdmin(token)) { log(`rejected admin request from ${req.socket.remoteAddress}`); reject(res, 401, 'missing or invalid admin token'); return }
        const origin = config.publicOrigin ?? `http://${req.headers.host ?? 'localhost'}`
        await nodeHandler(ADMIN, () => createAdminServer({
          host,
          store,
          projectRoots: config.projectRoots,
          extensions,
          remoteProjects: (ctx.get?.('mcpRemoteProjects') as import('./remotes.ts').McpRemoteProjectsService | undefined),
          endpointBase: workspaceId => `${origin.replace(/\/+$/, '')}${prefix}/${workspaceId}`,
          projectDeps,
          log: message => log(`[admin] ${message}`),
        }))(req, res)
        return
      }
      if (target === '' || ctx.workspaceRegistry.get(target) === undefined) { reject(res, 404, 'unknown MCP project endpoint'); return }
      if (token === undefined || !projectAllows(target, token)) {
        log(`rejected ${req.method} ${url.pathname} from ${req.socket.remoteAddress}: bad or missing token`)
        reject(res, 401, 'missing or invalid bearer token for this project')
        return
      }
      await projectHandler(target)(req, res)
    },
  }), 'mcp-workspace: route')
  log(`serving project endpoints under ${prefix}/<workspaceId>${config.adminTokenSha256 ? ` and ${prefix}/${ADMIN}` : ''}`)
}
