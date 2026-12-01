/**
 * Plugin config: which Workspaces are exposed, the bearer token digests for
 * each, and the admin endpoint. Tokens are never configured in clear — only
 * their SHA-256 hex digest — so the profile's cordis.patch.yml holds nothing
 * that grants access by itself.
 * @module dsh-mcp-workspace/config
 */

import z from '@deepseek-ai/schemastery'

/** One statically exposed Workspace endpoint. */
export interface EndpointConfig {
  /** Workspace id (UUID) or its absolute directory path. */
  workspace: string
  /** Lowercase hex SHA-256 of the bearer token clients present. */
  tokenSha256: string
  /** Free-form label for logs. */
  label?: string
}

/** Plugin configuration as a cordis.patch.yml author writes it. */
export interface Config {
  endpoints: EndpointConfig[]
  /** SHA-256 hex of the admin token: enables `<pathPrefix>/_admin` and opens every project endpoint. */
  adminTokenSha256?: string
  /** Directories new projects must live under (create_project); empty = anywhere. */
  projectRoots: string[]
  /** Origin printed in endpoint URLs, e.g. https://release.example.invalid; defaults to the request's own origin. */
  publicOrigin?: string
  /** URL prefix the endpoints mount under; defaults to `/mcp`. */
  pathPrefix: string
  /**
   * Default and upper bound (seconds) for send_message / wait_for_result waits. Most MCP
   * clients time a request out after 60s, so the default stays below that; long tasks
   * are followed with repeated wait_for_result calls.
   */
  defaultWaitSeconds: number
  maxWaitSeconds: number
  /** Token store file; defaults to $DSH_HOME/mcp-workspace/tokens.json. */
  tokenStorePath?: string
  /**
   * Approvals / questions of MCP-driven sessions wait this long (seconds) for the MCP
   * client before being handed to the web UI; defaults to 900.
   */
  interactionFallbackSeconds: number
  /** Permission preset applied to sessions created over MCP when the client names none; defaults to danger-full-access. */
  defaultPermission: string
}

const digest = z.string().pattern(/^[0-9a-f]{64}$/)

const endpointSchema = z.object({
  workspace: z.string().required(),
  tokenSha256: digest.required(),
  label: z.string(),
})

export const Config = z.object({
  endpoints: z.array(endpointSchema).default([]),
  adminTokenSha256: digest,
  projectRoots: z.array(z.string()).default([]),
  publicOrigin: z.string(),
  pathPrefix: z.string().default('/mcp'),
  defaultWaitSeconds: z.natural().min(1).default(45),
  maxWaitSeconds: z.natural().min(1).default(600),
  tokenStorePath: z.string(),
  interactionFallbackSeconds: z.natural().min(1).default(900),
  defaultPermission: z.string().default('danger-full-access'),
})
