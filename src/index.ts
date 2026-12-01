/**
 * dsh-mcp-workspace — expose each configured DSH Workspace as an MCP server
 * (Streamable HTTP) at `<pathPrefix>/<workspaceId>`. An external MCP client
 * presenting that endpoint's bearer token can list, create, prompt, read and
 * cancel the Workspace's sessions; nothing outside the Workspace is reachable.
 *
 * Purely additive host plugin: one prefix route on the existing web server
 * (`auth: 'anonymous'` so the harness's browser auth does not apply — this
 * plugin checks its own per-endpoint token instead; the web server's
 * Host/Origin fence still runs first), and in-process calls to the
 * SessionController / WorkspaceRegistry services. No harness source changes.
 * This is a function plugin — named `name`/`inject`/`Config`/`apply`.
 * @module dsh-mcp-workspace
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { Config } from './config.ts'
import { createWorkspaceServer } from './tools.ts'
import type { SessionControllerLike, WebServerLike, WorkspaceRegistryLike } from './types.ts'

export { Config } from './config.ts'

/** Loader plugin name. */
export const name = 'dsh-mcp-workspace'

/** Services required before the route can serve. */
export const inject = ['webServer', 'workspaceRegistry', 'sessionController']

interface HostContext {
  webServer: WebServerLike
  workspaceRegistry: WorkspaceRegistryLike
  sessionController: SessionControllerLike
  effect(execute: () => () => void, label?: string): void
  logger?: (name: string) => { info(...args: unknown[]): void; warn(...args: unknown[]): void }
}

type NodeHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest()
}

function reject(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer realm="dsh-mcp-workspace"')
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }))
}

/**
 * Mount the per-Workspace MCP route.
 * @param ctx - plugin context carrying the injected host services.
 * @param config - validated endpoint list and wait bounds.
 */
export function apply(ctx: HostContext, config: Config): void {
  const logger = ctx.logger?.('mcp-workspace')
  const log = (message: string): void => { logger ? logger.info(message) : console.log(`[mcp-workspace] ${message}`) }
  const prefix = config.pathPrefix.replace(/\/+$/, '')

  // Endpoint `workspace` may name an id or a path; resolve to the id on use so a
  // path configured before its Workspace was registered starts working later.
  const resolveId = (ref: string): string | undefined => {
    if (ctx.workspaceRegistry.get(ref) !== undefined) return ref
    return ctx.workspaceRegistry.list().find(workspace => workspace.path === ref)?.id
  }
  const endpoints = config.endpoints.map(endpoint => ({
    ...endpoint,
    digest: Buffer.from(endpoint.tokenSha256, 'hex'),
  }))
  const handlers = new Map<string, NodeHandler>()
  const handlerFor = (workspaceId: string): NodeHandler => {
    let handler = handlers.get(workspaceId)
    if (handler === undefined) {
      const mcp = createMcpHandler(() => createWorkspaceServer({
        workspaceId,
        workspaces: ctx.workspaceRegistry,
        sessions: ctx.sessionController,
        defaultWaitSeconds: config.defaultWaitSeconds,
        maxWaitSeconds: config.maxWaitSeconds,
        log: message => log(`[${workspaceId.slice(0, 8)}] ${message}`),
      }))
      const node = toNodeHandler(mcp)
      handler = (req, res) => node(req as NodeIncomingMessageLike, res)
      handlers.set(workspaceId, handler)
    }
    return handler
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: prefix,
    auth: 'anonymous',
    handler: async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const workspaceId = pathname.slice(prefix.length + 1).split('/')[0] ?? ''
      const endpoint = endpoints.find(candidate => resolveId(candidate.workspace) === workspaceId)
      if (workspaceId === '' || endpoint === undefined) {
        reject(res, 404, 'unknown MCP workspace endpoint')
        return
      }
      const header = String(req.headers.authorization ?? '')
      const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim()
      if (token === undefined || !timingSafeEqual(sha256(token), endpoint.digest)) {
        log(`rejected ${req.method} ${pathname} from ${req.socket.remoteAddress}: bad or missing token`)
        reject(res, 401, 'missing or invalid bearer token')
        return
      }
      await handlerFor(workspaceId)(req, res)
    },
  }), 'mcp-workspace: route')
  log(`serving ${endpoints.length} workspace endpoint(s) under ${prefix}/<workspaceId>`)
}
