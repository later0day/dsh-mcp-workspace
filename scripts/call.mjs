// Ad-hoc tool call: node scripts/call.mjs <url> <token-file> <tool> '<json-args>'
import { readFileSync } from 'node:fs'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
const [url, tokenFile, tool, args = '{}'] = process.argv.slice(2)
const client = new Client({ name: 'call', version: '1' })
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${readFileSync(tokenFile, 'utf8').trim()}` } } }))
const r = await client.callTool({ name: tool, arguments: JSON.parse(args) }, undefined, { timeout: 120000 })
console.log(r.isError ? 'ERROR:' : 'OK:', r.content.map(p => p.text).join('\n'))
await client.close()
