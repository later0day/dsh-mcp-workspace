import { describe, expect, it, vi } from 'vitest'
import { Host, ToolError, type HostContext } from '../src/host.ts'
import type { ModelCatalog, SessionControllerLike, WorkspaceRegistryLike } from '../src/types.ts'

const catalog: ModelCatalog = {
  default: { provider: 'provider', model: 'default' },
  groups: [{
    id: 'provider',
    name: 'Provider',
    models: [{ id: 'default', name: 'Default' }],
  }],
}

function context(
  sessions: Partial<SessionControllerLike>,
  get?: (name: string) => unknown,
): HostContext {
  return {
    workspaceRegistry: {} as WorkspaceRegistryLike,
    sessionController: sessions as SessionControllerLike,
    ...(get === undefined ? {} : { get }),
  }
}

describe('Host model catalog compatibility', () => {
  it('uses the alpha.4 model controller', async () => {
    const current = vi.fn(async () => catalog)
    const legacy = vi.fn(async () => catalog)
    const host = new Host(context(
      { modelCatalog: legacy },
      name => name === 'modelController' ? { catalog: current } : undefined,
    ))

    await expect(host.modelCatalog()).resolves.toBe(catalog)
    expect(current).toHaveBeenCalledOnce()
    expect(legacy).not.toHaveBeenCalled()
  })

  it('falls back to the alpha.3 session controller with its receiver', async () => {
    let receiver: SessionControllerLike | undefined
    const sessions: Partial<SessionControllerLike> = {
      async modelCatalog() {
        receiver = this as SessionControllerLike
        return catalog
      },
    }
    const host = new Host(context(sessions, () => undefined))

    await expect(host.modelCatalog()).resolves.toBe(catalog)
    expect(receiver).toBe(sessions)
  })

  it('reports a missing catalog service instead of calling an absent method', async () => {
    const host = new Host(context({}, () => undefined))

    await expect(host.modelCatalog()).rejects.toThrow(new ToolError(
      "model discovery is not available on this DSH profile (service 'modelController' missing)",
    ))
  })
})
