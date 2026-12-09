import type { CallToolResult } from '@modelcontextprotocol/server'
import type { z } from 'zod'

export interface EndpointConfig {
  workspace: string
  tokenSha256: string
  label?: string
}
export interface Config {
  endpoints: EndpointConfig[]
  adminTokenSha256?: string
  projectRoots: string[]
  publicOrigin?: string
  pathPrefix: string
  defaultWaitSeconds: number
  maxWaitSeconds: number
  tokenStorePath?: string
  interactionFallbackSeconds: number
  defaultPermission: string
}

export const Config: unknown

export interface McpPlatformToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodObject<z.ZodRawShape>
  readonly handler: (args: Record<string, unknown>) => unknown | Promise<unknown> | CallToolResult | Promise<CallToolResult>
}

export function isMcpCallToolResult(value: unknown): value is CallToolResult

export class McpWorkspaceExtensionRegistry {
  registerPlatformTool(definition: McpPlatformToolDefinition): () => void
  listPlatformTools(): readonly McpPlatformToolDefinition[]
}

export interface RemoteProjectView {
  readonly id: string
  readonly title: string
  readonly hostId: string
  readonly remotePath: string
  readonly workspaceId: string
  readonly kind: 'remote'
  readonly connectionState: 'online' | 'offline' | 'revoked'
  readonly createdAt: string
}

export interface RemoteReadFilePage {
  readonly path: string
  readonly fromLine: number
  readonly toLine: number
  readonly content: string
  readonly hasMore: boolean
  readonly size?: number
}

export interface RemoteFileEntry {
  readonly path: string
  readonly type: 'file' | 'dir'
  readonly size?: number
}

export interface RemoteFilesBackend {
  readonly view: RemoteProjectView
  readFile(path: string, offset: number, maxLines: number): Promise<RemoteReadFilePage>
  listFiles(path: string, depth: number, limit: number): Promise<{ entries: readonly RemoteFileEntry[]; truncated: boolean }>
}

export interface McpRemoteProjectsService {
  listProjects(): Promise<readonly RemoteProjectView[]>
  getBackend(projectId: string): Promise<RemoteFilesBackend | undefined>
  renameProject(projectId: string, title: string): Promise<RemoteProjectView>
  deleteProject(projectId: string): Promise<boolean>
}

export const name: 'dsh-mcp-workspace'
export const inject: readonly string[]
export function apply(ctx: unknown, config: Config): void
