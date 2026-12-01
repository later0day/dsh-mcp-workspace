/**
 * Plugin config: which Workspaces are exposed and the bearer token for each.
 * Tokens are never configured in clear — only their SHA-256 hex digest — so the
 * profile's cordis.patch.yml holds nothing that grants access by itself.
 * @module dsh-mcp-workspace/config
 */

import z from '@deepseek-ai/schemastery'

/** One exposed Workspace endpoint. */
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
  /** URL prefix the endpoints mount under; defaults to `/mcp`. */
  pathPrefix: string
  /** Default and upper bound (seconds) for send_message waits. */
  defaultWaitSeconds: number
  maxWaitSeconds: number
}

const endpointSchema = z.object({
  workspace: z.string().required(),
  tokenSha256: z.string().pattern(/^[0-9a-f]{64}$/).required(),
  label: z.string(),
})

export const Config = z.object({
  endpoints: z.array(endpointSchema).default([]),
  pathPrefix: z.string().default('/mcp'),
  defaultWaitSeconds: z.natural().min(1).default(120),
  maxWaitSeconds: z.natural().min(1).default(600),
})
