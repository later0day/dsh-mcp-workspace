/**
 * Extension seam for other DSH plugins to add tools to the authenticated
 * `/mcp/_admin` platform endpoint without changing or depending on its HTTP
 * implementation. Definitions are read each time an MCP server is created, so
 * plugin activation/disposal is reflected without restarting this package.
 * @module dsh-mcp-workspace/extensions
 */

import type {} from '@deepseek-ai/cordis'
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { z } from 'zod'

/** A tool contributed by another DSH plugin to the platform MCP endpoint. */
export interface McpPlatformToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodObject<z.ZodRawShape>
  /** Return plain JSON for the normal formatted result, or an MCP result. */
  readonly handler: (args: Record<string, unknown>) => unknown | Promise<unknown> | CallToolResult | Promise<CallToolResult>
}

/** Runtime guard for an extension handler that returned a complete MCP result. */
export function isMcpCallToolResult(value: unknown): value is CallToolResult {
  return value !== null && typeof value === 'object' && Array.isArray((value as { content?: unknown }).content)
}

/** Registry service provided as `ctx.mcpWorkspaceExtensions`. */
export class McpWorkspaceExtensionRegistry {
  private readonly platformTools = new Map<string, McpPlatformToolDefinition>()

  /**
   * Register one platform tool.
   * @returns a disposer that removes exactly this definition.
   */
  registerPlatformTool(definition: McpPlatformToolDefinition): () => void {
    if (!/^[a-z][a-z0-9_]*$/u.test(definition.name)) {
      throw new Error(`mcp-workspace: invalid extension tool name ${JSON.stringify(definition.name)}`)
    }
    if (this.platformTools.has(definition.name)) {
      throw new Error(`mcp-workspace: duplicate extension tool ${JSON.stringify(definition.name)}`)
    }
    this.platformTools.set(definition.name, definition)
    return () => {
      if (this.platformTools.get(definition.name) === definition) this.platformTools.delete(definition.name)
    }
  }

  /** Immutable activation-order snapshot. */
  listPlatformTools(): readonly McpPlatformToolDefinition[] {
    return Object.freeze([...this.platformTools.values()])
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mcpWorkspaceExtensions: McpWorkspaceExtensionRegistry
  }
}
