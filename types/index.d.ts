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

export const name: 'dsh-mcp-workspace'
export const inject: readonly string[]
export function apply(ctx: unknown, config: Config): void
