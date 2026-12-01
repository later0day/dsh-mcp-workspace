// Demo: an external MCP client driving one DSH project through dsh-mcp-workspace.
// Usage: node scripts/demo-client.mjs <endpoint-url> <token-file>
import { readFileSync } from 'node:fs'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const [url, tokenFile] = process.argv.slice(2)
const token = readFileSync(tokenFile, 'utf8').trim()
const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
const client = new Client({ name: 'demo-external-client', version: '1.0.0' })
await client.connect(transport)

const show = (title, value) => console.log(`\n=== ${title}\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`)
const call = async (name, args = {}) => {
  const t0 = Date.now()
  const result = await client.callTool({ name, arguments: args })
  const text = result.content?.map(part => part.text).join('\n')
  show(`${name}(${JSON.stringify(args)})  [${((Date.now() - t0) / 1000).toFixed(1)}s]${result.isError ? '  ERROR' : ''}`, text)
  return result.structuredContent ?? {}
}

show('server', { ...client.getServerVersion(), instructions: client.getInstructions() })
show('tools', (await client.listTools()).tools.map(tool => `${tool.name} — ${tool.description}`).join('\n'))
await call('workspace_info')
const sent = await call('send_message', { message: '【MCP 演示】请列出当前目录下最多 5 个顶层子目录名，然后用一句话说明你在哪个项目里工作。' })
await call('send_message', { sessionId: sent.sessionId, message: '【MCP 演示】接着上一条：刚才列出的第一个目录名是什么？只回答名字。' })
await call('get_transcript', { sessionId: sent.sessionId })
await call('list_sessions', { limit: 3 })
await call('get_status', { sessionId: 'session-24082c48-0000-0000-0000-000000000000' })
await client.close()
