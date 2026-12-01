// Extra acceptance checks: files, queue edit/steer, goal lifecycle, unarchive,
// project create/rename/delete, interaction fallback, concurrency, end reasons, /export.
// Usage: node scripts/e2e-extra.mjs <base-url e.g. http://host:3081/mcp> <admin-token-file> [fallbackSeconds]
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const [base, adminTokenFile, fallbackArg] = process.argv.slice(2)
const fallbackSeconds = Number(fallbackArg ?? 30)
const adminToken = readFileSync(adminTokenFile, 'utf8').trim()
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`) }
const clip = (value, n = 170) => { const s = typeof value === 'string' ? value : JSON.stringify(value); return (s ?? '').length > n ? `${s.slice(0, n)}…` : s }
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function connect(url, token) {
  const client = new Client({ name: 'e2e-extra', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  return async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
    return { ok: !r.isError, value: r.structuredContent ?? {}, text: r.content?.map(p => p.text).join('\n') ?? '' }
  }
}
const untilIdle = async (p, sessionId) => { let r; for (let i = 0; i < 8; i++) { r = await p('wait_for_result', { sessionId, waitSeconds: 45 }); if (r.value.status !== 'running') break } return r }

const root = process.env.E2E_ROOT ?? '/tmp/dsh-mcp-projects'
const dir = `${root}/extra`
rmSync(dir, { recursive: true, force: true })
const admin = await connect(`${base}/_admin`, adminToken)

console.log('\n## project lifecycle')
let r = await admin('create_project', { path: dir, title: 'mcp-extra', createDirectory: true, issueToken: true })
check('create_project createDirectory', r.ok && existsSync(dir) && r.value.token, clip(r.value.project ?? r.text))
const projectId = r.value.project?.id, token = r.value.token, url = r.value.endpoint
r = await admin('rename_project', { projectId, title: 'mcp-extra-renamed' })
check('rename_project', r.ok && r.value.title === 'mcp-extra-renamed', clip(r.value ?? r.text))
r = await admin('list_projects')
check('list_projects shows new title', r.value.projects?.some(p => p.id === projectId && p.title === 'mcp-extra-renamed'))

writeFileSync(`${dir}/hello.txt`, 'line1\nline2\nline3\nline4\n')
mkdirSync(`${dir}/src/deep`, { recursive: true }); writeFileSync(`${dir}/src/deep/a.ts`, 'export const a = 1\n')
mkdirSync(`${dir}/node_modules/x`, { recursive: true }); writeFileSync(`${dir}/node_modules/x/i.js`, '')
writeFileSync(`${dir}/bin.dat`, Buffer.from([1, 0, 2, 0, 3]))
symlinkSync('/etc', `${dir}/etc-link`)
const p = await connect(url, token)

console.log('\n## files')
r = await p('list_files', { depth: 3 })
const paths = r.value.entries?.map(e => e.path) ?? []
check('list_files recursive, skips node_modules contents', r.ok && paths.includes('src/deep/a.ts') && paths.includes('node_modules/') && !paths.some(x => x.startsWith('node_modules/x')), clip(paths))
r = await p('read_file', { path: 'hello.txt', offset: 1, maxLines: 2 })
check('read_file line range', r.ok && r.value.content === 'line2\nline3' && r.value.hasMore === true, clip(r.value))
r = await p('read_file', { path: '../../../etc/passwd' }); check('read_file ../ escape refused', !r.ok, clip(r.text))
r = await p('read_file', { path: '/etc/passwd' }); check('read_file absolute path refused', !r.ok, clip(r.text))
r = await p('read_file', { path: 'etc-link/hostname' }); check('read_file symlink escape refused', !r.ok, clip(r.text))
r = await p('list_files', { path: 'etc-link' }); check('list_files symlink escape refused', !r.ok, clip(r.text))
r = await p('read_file', { path: 'bin.dat' }); check('read_file binary refused', !r.ok, clip(r.text))

console.log('\n## queue edit / steer')
r = await p('send_message', { title: 'MCP 补测：队列', message: '用 bash 依次执行 3 次 `sleep 4; date +%T`（每次单独调用），完成后汇总。', wait: false })
const sq = r.value.sessionId
await sleep(3000)
await p('send_message', { sessionId: sq, message: '排队消息A（将被改写）', wait: false })
await p('send_message', { sessionId: sq, message: '排队消息B：在汇总最后加一行 QUEUE-STEERED。', wait: false })
r = await p('get_status', { sessionId: sq })
const qa = r.value.queue?.find(q => /排队消息A/.test(q.text)), qb = r.value.queue?.find(q => /排队消息B/.test(q.text))
check('two queued messages visible', qa !== undefined && qb !== undefined, clip(r.value.queue))
if (qa) { r = await p('manage_queue', { sessionId: sq, itemId: qa.id, action: 'edit', text: '排队消息A（已改写）：完成后只回复 EDITED-OK。' }); check('manage_queue edit', r.ok, clip(r.value ?? r.text)) }
r = await p('get_status', { sessionId: sq })
check('edited text visible in queue', r.value.queue?.some(q => /EDITED-OK/.test(q.text)), clip(r.value.queue))
if (qb) { r = await p('manage_queue', { sessionId: sq, itemId: qb.id, action: 'steer' }); check('manage_queue steer (queued → running turn)', r.ok, clip(r.value ?? r.text)) }
r = await untilIdle(p, sq)
r = await p('get_transcript', { sessionId: sq, maxMessages: 40 })
const answers = (r.value.messages ?? []).filter(m => m.role === 'assistant').map(m => m.text).join('\n')
check('steered queue item applied in running turn', /QUEUE-STEERED/.test(answers), clip(answers.slice(-200)))
for (let i = 0; i < 3 && !/EDITED-OK/.test(answers); i++) await untilIdle(p, sq)
r = await p('get_transcript', { sessionId: sq, maxMessages: 40 })
check('edited queued message ran as its own turn', (r.value.messages ?? []).some(m => m.role === 'assistant' && /EDITED-OK/.test(m.text)), clip(r.value.turns))

console.log('\n## goal lifecycle')
r = await p('create_session', { title: 'MCP 补测：目标' }); const sg = r.value.sessionId
r = await p('goal', { sessionId: sg, action: 'set', objective: '在 hello.txt 末尾追加一行 GOAL-DONE', maxGoalRounds: 2 })
check('goal set', r.ok && r.value.goal?.phase === 'active', clip(r.value.goal ?? r.text))
r = await p('goal', { sessionId: sg, action: 'pause' }); check('goal pause', r.ok && r.value.goal?.phase === 'paused', clip(r.value.goal?.phase ?? r.text))
r = await p('goal', { sessionId: sg, action: 'edit', objective: '在 hello.txt 末尾追加一行 GOAL-EDITED', maxGoalRounds: 2 }); check('goal edit', r.ok && /GOAL-EDITED/.test(r.value.goal?.objective ?? ''), clip(r.value.goal?.objective ?? r.text))
r = await p('goal', { sessionId: sg, action: 'resume' }); check('goal resume (returns once the round runs)', r.ok && r.value.goal?.phase === 'active' && r.value.running === true, clip({ phase: r.value.goal?.phase, running: r.value.running } ?? r.text))
r = await untilIdle(p, sg)
check('goal round ran', readFileSync(`${dir}/hello.txt`, 'utf8').includes('GOAL-EDITED'), clip(r.value.answer))
r = await p('goal', { sessionId: sg, action: 'get' })
if (r.value.goal && r.value.goal.phase !== 'complete') { r = await p('goal', { sessionId: sg, action: 'complete' }); check('goal complete', r.ok && r.value.goal?.phase === 'complete', clip(r.value.goal?.phase ?? r.text)) }
else check('goal completed by the agent itself', r.ok, clip(r.value.goal?.phase))

console.log('\n## archive / unarchive')
r = await p('archive_session', { sessionId: sg }); r = await p('archive_session', { sessionId: sg, archived: false })
r = await p('list_sessions'); check('unarchive brings the session back', r.value.sessions?.some(s => s.sessionId === sg))

console.log('\n## end reasons and /export')
const catalog = (await p('list_models')).value
const bad = catalog.providers?.find(x => x.provider === 'qwen')?.models.find(m => m.model === 'qwen-max')
if (bad) {
  r = await p('send_message', { title: 'MCP 补测：max-tokens', model: { provider: 'qwen', model: 'qwen-max' }, message: '只回答 OK' })
  check('turn end reason surfaced (not reported as completed)', r.ok && r.value.status !== 'completed', clip({ status: r.value.status, answer: r.value.answer }))
}
r = await p('run_command', { sessionId: sg, command: '/export' })
check('/export', r.ok, clip(r.value.result ?? r.text, 260))

console.log('\n## concurrency')
const t0 = Date.now()
const [c1, c2, c3] = await Promise.all([
  p('send_message', { title: 'MCP 补测：并发1', message: '执行 `sleep 5` 后只回复 C1' }),
  p('send_message', { title: 'MCP 补测：并发2', message: '执行 `sleep 5` 后只回复 C2' }),
  (await connect(url, adminToken))('send_message', { title: 'MCP 补测：并发3', message: '执行 `sleep 5` 后只回复 C3' }),
])
const secs = (Date.now() - t0) / 1000
check('3 sessions in parallel (2 clients) each get their own answer', [c1, c2, c3].every((x, i) => x.ok && new RegExp(`C${i + 1}`).test(x.value.answer ?? '')), clip({ secs, a: [c1, c2, c3].map(x => x.value.answer) }))

if (fallbackSeconds > 0) {
console.log('\n## interaction fallback to web after ' + fallbackSeconds + 's')
r = await p('create_session', { title: 'MCP 补测：审批超时', permission: 'workspace-write' }); const sf = r.value.sessionId
r = await p('send_message', { sessionId: sf, message: '在 /root/.dsh-mcp-fallback-test.txt 写入 x（这在项目目录之外）。' })
const parked = r.value.interactions?.find(i => i.kind === 'approval')
check('approval parked for MCP', parked !== undefined, clip(r.value.interactions ?? r.value))
await sleep((fallbackSeconds + 5) * 1000)
r = await p('get_status', { sessionId: sf })
check('after fallback window the approval left the MCP queue (handed to web)', (r.value.interactions ?? []).length === 0 && r.value.pendingInput?.includes('approval'), clip({ interactions: r.value.interactions, pendingInput: r.value.pendingInput }))
if (parked) { r = await p('answer_approval', { sessionId: sf, approvalId: parked.id, decision: 'allow' }); check('late MCP answer refused (web owns it now)', !r.ok, clip(r.text)) }
await p('cancel', { sessionId: sf })
rmSync('/root/.dsh-mcp-fallback-test.txt', { force: true })
}

console.log('\n## delete project')
r = await p('send_message', { sessionId: sq, message: '执行 `sleep 30` 然后回复 X', wait: false })
await sleep(3000)
r = await admin('delete_project', { projectId })
check('delete_project refused while a session runs', !r.ok && /running/.test(r.text), clip(r.text))
r = await admin('delete_project', { projectId, stopRunning: true })
check('delete_project stopRunning → deleted, sessions archived, tokens revoked, files kept', r.ok && r.value.deleted && r.value.revokedTokens >= 1 && existsSync(`${dir}/hello.txt`), clip(r.value ?? r.text))
const gone = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
check('deleted project endpoint → 404', gone.status === 404, String(gone.status))

rmSync(dir, { recursive: true, force: true })
const failed = results.filter(x => !x.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map(f => f.name).join(' | ')}` : ''}`)
process.exit(0)
