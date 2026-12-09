import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalProjectPath } from '../src/admin.ts'
import { insideProject } from '../src/files.ts'
import { InteractionBroker } from '../src/interaction.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(async root => await rm(root, { recursive: true, force: true })))
})

describe('project path confinement', () => {
  it('rejects symlink escapes before creating or registering a project', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-mcp-project-root-'))
    roots.push(base)
    const allowed = join(base, 'allowed')
    const outside = join(base, 'outside')
    await Promise.all([mkdir(allowed), mkdir(outside)])
    await symlink(outside, join(allowed, 'escape'))

    await expect(canonicalProjectPath(join(allowed, 'escape', 'project'), [allowed], true))
      .rejects.toThrow(/must be under/u)
  })

  it('allows valid project entries whose names begin with two dots', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-mcp-two-dots-'))
    roots.push(base)
    const directory = join(base, '..cache')
    await mkdir(directory)
    await writeFile(join(directory, 'entry.txt'), 'entry')

    await expect(insideProject(base, '..cache/entry.txt')).resolves.toBe(join(directory, 'entry.txt'))
  })
})

describe('interaction cancellation', () => {
  it('does not park a request whose signal was already aborted', async () => {
    let approval: ((request: unknown, next: () => Promise<string>) => Promise<unknown>) | undefined
    const broker = new InteractionBroker(60, () => undefined)
    broker.drive('session-1')
    broker.attach({
      on(name, listener) {
        if (name === 'approval/request') approval = listener as typeof approval
        return () => undefined
      },
    })
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const next = vi.fn(async () => 'allowed-once')

    await expect(approval?.({
      agent: { session: { id: 'session-1' } },
      toolName: 'bash',
      signal: controller.signal,
    }, next)).resolves.toBe('cancelled')
    expect(broker.pending('session-1')).toEqual([])
    expect(next).not.toHaveBeenCalled()
  })
})
