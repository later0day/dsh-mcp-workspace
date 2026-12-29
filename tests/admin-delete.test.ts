import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAdminServer } from '../src/admin.ts'
import { McpWorkspaceExtensionRegistry } from '../src/extensions.ts'
import { Host } from '../src/host.ts'
import { InteractionBroker } from '../src/interaction.ts'
import type { McpRemoteProjectsService, RemoteFilesBackend } from '../src/remotes.ts'
import { TokenStore } from '../src/store.ts'
import type { SessionControllerLike, WorkspaceLike, WorkspaceRegistryLike } from '../src/types.ts'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Kind = 'local' | 'remote'
type Outcome = 'deleted' | 'refused' | 'throws'

async function fixture(kind: Kind, options: { outcome?: Outcome; running?: boolean; modern?: boolean } = {}) {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-mcp-delete-'))
  cleanups.push(async () => await rm(tempRoot, { recursive: true, force: true }))
  const root = join(tempRoot, 'project')
  await mkdir(root)
  const proof = join(root, 'keep.txt')
  await writeFile(proof, 'project files survive unregistering\n')
  const workspaceId = 'native-workspace'
  const projectId = kind === 'local' ? workspaceId : 'remote-project'
  let registered = true
  const archived = new Set(['already-archived'])
  const workspace: WorkspaceLike = {
    id: workspaceId,
    title: 'Deletion fixture',
    ...(options.modern ? { defaultEnvironmentId: 'default-environment' } : {}),
    // Alpha.2 projects own an environment. Removing it invalidates this live
    // projection, even when a caller still holds the Workspace object.
    get path() {
      if (options.modern) throw new Error('legacy Workspace.path must not be read')
      if (!registered) throw new Error('Workspace.path: environment no longer exists')
      return root
    },
    sessionIds: ['owned-session', 'already-archived'],
    setTitle: vi.fn(async () => undefined),
  }
  if (options.modern) Reflect.deleteProperty(workspace, 'path')
  const deleteWorkspace = vi.fn(async (_id: string) => {
    if (options.outcome === 'throws') throw new Error('fixture deletion failed')
    if (options.outcome === 'refused') return false
    registered = false
    return true
  })
  const archiveSession = vi.fn(async (id: string, _options?: { stopActivity?: boolean }) => { archived.add(id) })
  const unarchiveSession = vi.fn(async (id: string) => { archived.delete(id) })
  const registry: WorkspaceRegistryLike = {
    get: id => registered && id === workspaceId ? workspace : undefined,
    list: () => registered ? [workspace] : [],
    ...(options.modern ? { environments: { mainDirectory: vi.fn(() => root) } } : {}),
    create: async () => { throw new Error('unexpected workspace creation') },
    get archivedSessionIds() { return [...archived] },
    archiveSession,
    unarchiveSession,
    delete: deleteWorkspace,
  }
  const sessions: Partial<SessionControllerLike> = {
    list: async () => ({ items: [
      { sessionId: 'owned-session', running: options.running === true, blank: false, updatedAt: 1 },
      { sessionId: 'already-archived', running: false, blank: false, updatedAt: 1 },
      { sessionId: 'unrelated-running-session', running: true, blank: false, updatedAt: 1 },
    ] }),
  }
  const host = new Host({ workspaceRegistry: registry, sessionController: sessions as SessionControllerLike })
  const backend: RemoteFilesBackend = {
    view: {
      id: projectId, workspaceId, kind: 'remote', title: workspace.title,
      hostId: 'fixture-host', remotePath: '/remote/project', connectionState: 'online',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    readFile: async () => { throw new Error('unexpected remote file read') },
    listFiles: async () => { throw new Error('unexpected remote directory read') },
  }
  const deleteRemote = vi.fn(async (_id: string) => await deleteWorkspace(workspaceId))
  const remoteProjects: McpRemoteProjectsService = {
    listProjects: async () => registered ? [backend.view] : [],
    getBackend: async id => registered && id === projectId ? backend : undefined,
    renameProject: async () => { throw new Error('unexpected project rename') },
    deleteProject: deleteRemote,
  }
  const store = new TokenStore(join(tempRoot, 'tokens.json'))
  store.issue(workspaceId, 'first project token')
  store.issue(workspaceId, 'second project token')
  const unrelatedToken = store.issue('other-workspace', 'unrelated project token').record
  const log = vi.fn<(message: string) => void>()
  const broker = new InteractionBroker(60, log)
  const server = createAdminServer({
    host, store, projectRoots: [root], extensions: new McpWorkspaceExtensionRegistry(),
    ...(kind === 'remote' ? { remoteProjects } : {}),
    endpointBase: id => `https://example.invalid/mcp/${id}`,
    projectDeps: id => ({ workspaceId: id, host, broker, defaultWaitSeconds: 1, maxWaitSeconds: 1, defaultPermission: 'read-only', log }),
    log,
  })
  const client = new Client({ name: 'delete-project-regression', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  cleanups.push(async () => await Promise.allSettled([client.close(), server.close()]))
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return { client, root, proof, workspaceId, projectId, workspace, registry, archived, archiveSession, unarchiveSession, deleteWorkspace, deleteRemote, store, unrelatedToken, log }
}

it('uses rc1 default environments for list, create reuse, endpoint path matching and delete without Workspace.path', async () => {
  const f = await fixture('local', { modern: true })
  expect('path' in f.workspace).toBe(false)
  const listed = await f.client.callTool({ name: 'list_projects', arguments: {} })
  expect(listed.isError).not.toBe(true)
  expect(listed.structuredContent).toMatchObject({ projects: [{ id: f.workspaceId, path: f.root }] })
  const reused = await f.client.callTool({ name: 'create_project', arguments: { path: f.root } })
  expect(reused.isError).not.toBe(true)
  expect(reused.structuredContent).toMatchObject({ project: { id: f.workspaceId, path: f.root, created: false } })
  // This is the path predicate used by configured project endpoints in index.ts.
  const host = new Host({ workspaceRegistry: f.registry, sessionController: {} as SessionControllerLike })
  expect(f.registry.list().filter(workspace => host.workspacePath(workspace) === f.root).map(workspace => workspace.id)).toEqual([f.workspaceId])
  const deleted = await f.client.callTool({ name: 'delete_project', arguments: { projectId: f.workspaceId } })
  expect(deleted.isError).not.toBe(true)
  expect(deleted.structuredContent).toMatchObject({ path: f.root, deleted: true })
  expect(f.registry.environments!.mainDirectory).toHaveBeenCalledWith('default-environment')
})

describe.each(['local', 'remote'] as const)('admin delete_project: %s', kind => {
  it.each([false, true])('returns success with stopRunning=%s after deletion invalidates the Workspace path, preserving files and other projects', async running => {
    const f = await fixture(kind, { running })
    const result = await f.client.callTool({ name: 'delete_project', arguments: { projectId: f.projectId, ...(running ? { stopRunning: true } : {}) } })

    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toEqual({
      projectId: f.projectId, path: f.root, deleted: true,
      archivedSessions: 1, revokedTokens: 2, filesKept: true,
    })
    expect(f.registry.get(f.workspaceId)).toBeUndefined()
    expect(() => f.workspace.path).toThrow('environment no longer exists')
    expect(f.archiveSession).toHaveBeenCalledExactlyOnceWith('owned-session', { stopActivity: true })
    expect(f.archived).toEqual(new Set(['already-archived', 'owned-session']))
    expect(f.unarchiveSession).not.toHaveBeenCalled()
    expect(f.deleteWorkspace).toHaveBeenCalledExactlyOnceWith(f.workspaceId)
    if (kind === 'remote') expect(f.deleteRemote).toHaveBeenCalledExactlyOnceWith(f.projectId)
    else expect(f.deleteRemote).not.toHaveBeenCalled()
    expect(f.store.list()).toEqual([f.unrelatedToken])
    expect(f.log).toHaveBeenCalledExactlyOnceWith(`project deleted: ${f.projectId} ${f.root} (archived 1, revoked 2)`)
    expect(await readFile(f.proof, 'utf8')).toBe('project files survive unregistering\n')
  })

  it.each(['refused', 'throws'] as const)('keeps a genuine %s failure and restores only newly archived sessions', async outcome => {
    const f = await fixture(kind, { outcome })
    const result = await f.client.callTool({ name: 'delete_project', arguments: { projectId: f.projectId } })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain(outcome === 'refused' ? 'could not be deleted' : 'fixture deletion failed')
    expect(f.registry.get(f.workspaceId)).toBe(f.workspace)
    expect(f.archived).toEqual(new Set(['already-archived']))
    expect(f.unarchiveSession).toHaveBeenCalledExactlyOnceWith('owned-session')
    expect(f.store.list()).toHaveLength(3)
    expect(f.store.list()).toContainEqual(f.unrelatedToken)
    expect(await readFile(f.proof, 'utf8')).toBe('project files survive unregistering\n')
  })

  it('refuses a running project before archiving, deleting or revoking tokens', async () => {
    const f = await fixture(kind, { running: true })
    const result = await f.client.callTool({ name: 'delete_project', arguments: { projectId: f.projectId } })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('project has 1 running session(s)')
    expect(f.archiveSession).not.toHaveBeenCalled()
    expect(f.unarchiveSession).not.toHaveBeenCalled()
    expect(f.deleteWorkspace).not.toHaveBeenCalled()
    expect(f.deleteRemote).not.toHaveBeenCalled()
    expect(f.store.list()).toHaveLength(3)
  })
})
