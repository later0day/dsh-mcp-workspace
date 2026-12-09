/**
 * Optional seam for a remote-project plugin: directories on enrolled remote
 * hosts appear as first-class projects on the platform MCP endpoint, backed
 * by a remote files backend. Provided as `ctx.mcpRemoteProjects` by
 * dsh-remote-hub; absent when no remote plugin is loaded, which leaves every
 * project local with unchanged behavior.
 * @module dsh-mcp-workspace/remotes
 */
import type {} from '@deepseek-ai/cordis'

/** One remote project as the platform's list_projects returns it. */
export interface RemoteProjectView {
  readonly id: string
  readonly title: string
  readonly hostId: string
  readonly remotePath: string
  /** Native DSH Workspace used for this remote project's Sessions. */
  readonly workspaceId: string
  readonly kind: 'remote'
  readonly connectionState: 'online' | 'offline' | 'revoked'
  readonly createdAt: string
}

/** One page of a remote text file, mirroring the local read_file result. */
export interface RemoteReadFilePage {
  readonly path: string
  readonly fromLine: number
  readonly toLine: number
  readonly content: string
  readonly hasMore: boolean
  readonly size?: number
}

/** One remote directory-listing entry. */
export interface RemoteFileEntry {
  readonly path: string
  readonly type: 'file' | 'dir'
  readonly size?: number
}

/** File operations for one remote project, dispatched over its host's WSS. */
export interface RemoteFilesBackend {
  readonly view: RemoteProjectView
  readFile(path: string, offset: number, maxLines: number): Promise<RemoteReadFilePage>
  listFiles(path: string, depth: number, limit: number): Promise<{ entries: readonly RemoteFileEntry[]; truncated: boolean }>
}

/** Service contract the remote-hub plugin provides; all calls may reject. */
export interface McpRemoteProjectsService {
  listProjects(): Promise<readonly RemoteProjectView[]>
  /** @returns the backend for a known remote project id, undefined otherwise. */
  getBackend(projectId: string): Promise<RemoteFilesBackend | undefined>
  renameProject(projectId: string, title: string): Promise<RemoteProjectView>
  deleteProject(projectId: string): Promise<boolean>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mcpRemoteProjects?: McpRemoteProjectsService
  }
}
