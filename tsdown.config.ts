import { defineConfig } from 'tsdown'

// Host half only: this plugin serves HTTP routes and mounts no browser UI.
// Runtime deps (MCP server, zod, schemastery) stay external and resolve from
// this package's own node_modules.
export default defineConfig([
  {
    name: 'dsh-mcp-workspace',
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: true,
    deps: { neverBundle: [/^@deepseek-ai\//, /^@modelcontextprotocol\//, /^zod(\/|$)/] },
  },
])
