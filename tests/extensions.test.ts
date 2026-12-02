import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { McpWorkspaceExtensionRegistry } from '../src/extensions.ts'

const definition = (name: string) => ({
  name,
  description: `${name} description`,
  inputSchema: z.object({ value: z.string().optional() }),
  handler: async (args: Record<string, unknown>) => ({ name, args }),
})

describe('McpWorkspaceExtensionRegistry', () => {
  it('preserves activation order and disposes exactly its own definition', () => {
    const registry = new McpWorkspaceExtensionRegistry()
    const first = definition('first_tool')
    const second = definition('second_tool')
    const dispose = registry.registerPlatformTool(first)
    registry.registerPlatformTool(second)

    expect(registry.listPlatformTools()).toEqual([first, second])
    expect(Object.isFrozen(registry.listPlatformTools())).toBe(true)

    dispose()
    dispose()
    expect(registry.listPlatformTools()).toEqual([second])
  })

  it('rejects duplicate and invalid names without changing the registry', () => {
    const registry = new McpWorkspaceExtensionRegistry()
    const first = definition('host_status')
    registry.registerPlatformTool(first)

    expect(() => registry.registerPlatformTool(definition('host_status'))).toThrow(/duplicate/u)
    expect(() => registry.registerPlatformTool(definition('Bad-Tool'))).toThrow(/invalid/u)
    expect(registry.listPlatformTools()).toEqual([first])
  })
})
