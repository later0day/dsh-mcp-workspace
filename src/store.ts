/**
 * Durable store for tokens minted at runtime (admin `issue_project_token` /
 * `create_project`). Only SHA-256 digests are kept, in a 0600 JSON file under
 * the DSH home; configured tokens (cordis.patch.yml) are never written here.
 * @module dsh-mcp-workspace/store
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** One minted token: scoped to one Workspace id. */
export interface StoredToken {
  readonly id: string
  readonly workspaceId: string
  readonly label: string
  readonly sha256: string
  readonly createdAt: string
}

/** Default store path: `$DSH_HOME/mcp-workspace/tokens.json` (DSH_HOME defaults to ~/.dsh). */
export function defaultStorePath(): string {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'mcp-workspace', 'tokens.json')
}

/** Token digest as lowercase hex. */
export function digestHex(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** File-backed token store; every mutation rewrites the file atomically. */
export class TokenStore {
  private tokens: StoredToken[]

  constructor(private readonly path: string) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { tokens?: StoredToken[] }
      this.tokens = Array.isArray(parsed.tokens) ? parsed.tokens : []
    } catch {
      this.tokens = []
    }
  }

  list(): readonly StoredToken[] {
    return this.tokens
  }

  /**
   * Mint a token for one Workspace. The clear token is returned once and never stored.
   * @returns the clear token and its stored record.
   */
  issue(workspaceId: string, label: string): { token: string; record: StoredToken } {
    const token = `dshmcp_${randomBytes(24).toString('hex')}`
    const record: StoredToken = { id: randomUUID(), workspaceId, label, sha256: digestHex(token), createdAt: new Date().toISOString() }
    this.tokens = [...this.tokens, record]
    this.save()
    return { token, record }
  }

  /** @returns whether a token with this id existed. */
  revoke(id: string): boolean {
    const before = this.tokens.length
    this.tokens = this.tokens.filter(token => token.id !== id)
    if (this.tokens.length === before) return false
    this.save()
    return true
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temp = `${this.path}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify({ tokens: this.tokens }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, this.path)
  }
}
