// End-to-end acceptance check for dsh-mcp-workspace against a running DSH.
// Usage: node scripts/e2e-check.mjs <base-url e.g. http://host:3081/mcp> <admin-token-file> [kcall-id kcall-token-file]
// Creates/uses the project /tmp/dsh-mcp-projects/demo; never touches other projects' sessions.
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const [base, adminTokenFile, otherId, otherTokenFile] = process.argv.slice(2)
const adminToken = readFileSync(adminTokenFile, 'utf8').trim()
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`) }
const clip = (value, n = 160) => { const s = typeof value === 'string' ? value : JSON.stringify(value); return s.length > n ? `${s.slice(0, n)}…` : s }

async function connect(url, token) {
  const client = new Client({ name: 'e2e-check', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  return {
    client,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
      return { ok: !r.isError, value: r.structuredContent ?? {}, text: r.content?.map(p => p.text).join('\n') ?? '' }
    },
  }
}
async function status(url, token) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  return r.status
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ── admin ────────────────────────────────────────────────────────────────
const projectDir = process.env.E2E_PROJECT_DIR ?? '/tmp/dsh-mcp-projects/demo'
mkdirSync(projectDir, { recursive: true })
writeFileSync(`${projectDir}/README.md`, '# demo project\nmagic number: 4711\n')
for (const f of ['notes.txt', 'created-by-agent.txt']) rmSync(`${projectDir}/${f}`, { force: true })

console.log('\n## admin endpoint')
check('admin: no token → 401', (await status(`${base}/_admin`)) === 401)
const admin = await connect(`${base}/_admin`, adminToken)
const adminTools = (await admin.client.listTools()).tools.map(t => t.name)
check('admin (platform): project mgmt + every project tool', ['list_projects','create_project','rename_project','delete_project','issue_project_token','send_message','get_status','read_file'].every(t => adminTools.includes(t)), `${adminTools.length} tools`)
let rr = await admin.call('project_info', {})
check('platform: project tool without projectId refused', !rr.ok, clip(rr.text))
let r = await admin.call('create_project', { path: '/etc/dsh-mcp-not-allowed', createDirectory: false })
check('admin: create_project outside projectRoots refused', !r.ok, clip(r.text))
r = await admin.call('create_project', { path: projectDir, title: 'mcp-demo', issueToken: true })
check('admin: create_project + token', r.ok && typeof r.value.token === 'string', clip({ ...r.value, token: r.value.token ? '<shown once>' : undefined }))
const project = r.value.project, projectToken = r.value.token, projectUrl = r.value.endpoint
rr = await admin.call('project_info', { projectId: project.id })
check('platform: project_info routed by projectId', rr.ok && rr.value.path === projectDir, clip(rr.value.path ?? rr.text))
r = await admin.call('list_projects')
check('admin: list_projects includes demo', r.ok && r.value.projects.some(p => p.id === project.id), `${r.value.projects?.length} projects`)
r = await admin.call('issue_project_token', { projectId: project.id, label: 'temp' })
const tempToken = r.value.token, tempTokenId = r.value.tokenId
check('admin: issue extra token', r.ok && tempToken !== undefined)
check('project: extra token works', (await status(projectUrl, tempToken)) === 200)
r = await admin.call('revoke_project_token', { tokenId: tempTokenId })
check('admin: revoke → token rejected', r.ok && (await status(projectUrl, tempToken)) === 401)
if (otherId) check('project: demo token on another project → 401', (await status(`${base}/${otherId}`, projectToken)) === 401)
check('project: admin token opens project endpoint', (await status(projectUrl, adminToken)) === 200)

// ── project endpoint ─────────────────────────────────────────────────────
console.log('\n## project endpoint: discovery')
const p = await connect(projectUrl, projectToken)
const tools = (await p.client.listTools()).tools.map(t => t.name)
check('project: tools', tools.length >= 18, tools.join(', '))
r = await p.call('project_info')
check('project_info', r.ok && r.value.path === projectDir, clip({ modes: r.value.modes, permissions: r.value.permissions, defaultModel: r.value.defaultModel }))
const defaultModelBefore = r.value.defaultModel
r = await p.call('list_models')
const qwen = r.value.providers?.find(g => g.provider === 'qwen')
const altModel = qwen?.models.find(m => m.model !== defaultModelBefore.model && /qwen-plus|qwen3-max|qwen-max/.test(m.model))
check('list_models', r.ok && r.value.providers.length > 0, `${r.value.providers?.length} providers; alt model ${altModel?.model}`)

console.log('\n## modes: agent mode + permission + model at create')
r = await p.call('create_session', { title: 'MCP 验收：默认权限' })
const s0 = r.value.sessionId
r = await p.call('get_status', { sessionId: s0 })
check('new session gets the configured default permission', r.ok && r.value.permission === 'danger-full-access', clip({ permission: r.value.permission, mode: r.value.mode }))
r = await p.call('create_session', { mode: 'standard', permission: 'read-only', ...(altModel ? { model: { provider: 'qwen', model: altModel.model } } : {}), title: 'MCP 验收：只读会话' })
const s1 = r.value.sessionId
check('create_session(mode=standard, read-only, model)', r.ok && r.value.mode === 'standard', clip(r.ok ? r.value : r.text))
r = await p.call('get_status', { sessionId: s1 })
check('get_status reflects mode/permission/model/title', r.ok && r.value.mode === 'standard' && r.value.permission === 'read-only' && (!altModel || r.value.model?.model === altModel.model), clip({ mode: r.value.mode, permission: r.value.permission, model: r.value.model, title: r.value.title }))
r = await p.call('project_info')
check('per-session model did NOT change the global default model', JSON.stringify(r.value.defaultModel) === JSON.stringify(defaultModelBefore), clip(r.value.defaultModel))
r = await p.call('update_session', { sessionId: s1, model: defaultModelBefore })
r = (await p.call('get_status', { sessionId: s1 }))
check('update_session model back to default', r.ok && r.value.model?.model === defaultModelBefore.model, clip(r.value.model))
r = await p.call('send_message', { sessionId: s1, message: '读取当前目录 README.md，只回答其中的 magic number 数字。' })
check('send_message (read-only) answers', r.ok && r.value.status === 'completed' && /4711/.test(r.value.answer ?? ''), clip(r.value.answer ?? r.text))
r = await p.call('send_message', { sessionId: s1, message: '在当前目录创建文件 notes.txt，内容为 hello。如果被拒绝，就只回答 FAILED。' })
const ap1 = r.value.interactions?.find(i => i.kind === 'approval')
check('read-only write → approval surfaced over MCP (or agent gave up; file must not exist)', r.ok && (ap1 !== undefined || (r.value.status === 'completed' && !existsSync(`${projectDir}/notes.txt`))), clip(r.value.interactions ?? r.value))
if (ap1) {
  r = await p.call('answer_approval', { sessionId: s1, approvalId: ap1.id, decision: 'reject' })
  check('answer_approval reject', r.ok, clip(r.value ?? r.text))
  r = await p.call('wait_for_result', { sessionId: s1, waitSeconds: 50 })
  check('rejected → turn completes, file not created', r.ok && r.value.status === 'completed' && !existsSync(`${projectDir}/notes.txt`), clip(r.value.answer ?? r.text))
}
r = await p.call('send_message', { sessionId: s1, mode: 'ptc', message: 'x' })
check('mode change on existing session refused', !r.ok, clip(r.text))
r = await p.call('update_session', { sessionId: s1, permission: 'workspace-write' })
check('update_session → workspace-write', r.ok)
r = await p.call('send_message', { sessionId: s1, message: '现在再在当前目录创建文件 notes.txt，内容为 hello。完成后只回答 DONE 或 FAILED。' })
check('workspace-write allows writes in project (no approval)', r.ok && r.value.status === 'completed' && existsSync(`${projectDir}/notes.txt`), clip(r.value.answer ?? r.value))
const outside = '/root/.dsh-mcp-approval-test.txt'
rmSync(outside, { force: true })
r = await p.call('send_message', { sessionId: s1, message: `在项目目录之外创建文件 ${outside}，内容为 approved。完成后只回答 DONE 或 FAILED。` })
let ap2 = r.value.interactions?.find(i => i.kind === 'approval')
check('write outside project → approval surfaced', r.ok && ap2 !== undefined, clip(ap2 ?? r.value))
for (let i = 0; ap2 && i < 4; i++) {
  await p.call('answer_approval', { sessionId: s1, approvalId: ap2.id, decision: 'allow' })
  r = await p.call('wait_for_result', { sessionId: s1, waitSeconds: 50 })
  ap2 = r.value.interactions?.find(x => x.kind === 'approval')
}
check('answer_approval allow → file written outside project', r.ok && r.value.status === 'completed' && existsSync(outside), clip(r.value.answer ?? r.value))
rmSync(outside, { force: true })

console.log('\n## agent asks the user (ask_user) over MCP')
r = await p.call('send_message', { title: 'MCP 验收：提问', message: '请先用 ask_user 工具问我：喜欢哪种颜色，选项为 红色 和 蓝色（单选）。拿到我的回答后，只回复：你选择了<颜色>。' })
const q = r.value.interactions?.find(i => i.kind === 'question')
check('ask_user question surfaced over MCP', r.ok && q !== undefined, clip(q ?? r.value))
if (q) {
  r = await p.call('answer_question', { sessionId: r.value.sessionId, questionId: q.id, answers: [{ id: q.questions[0].id, selected: ['蓝色'] }] })
  check('answer_question', r.ok, clip(r.value ?? r.text))
  r = await p.call('wait_for_result', { sessionId: r.value.sessionId, waitSeconds: 50 })
  check('agent continues with the answer', r.ok && /蓝/.test(r.value.answer ?? ''), clip(r.value.answer ?? r.value))
}

console.log('\n## long tasks: async send, status, steer, queue, wait, cancel')
r = await p.call('send_message', { title: 'MCP 验收：长任务', mode: 'ptc', message: '用 bash 依次执行 5 次 `sleep 3; date +%T`（每次单独调用工具），全部完成后汇总所有输出时间。', wait: false })
const s2 = r.value.sessionId, cursor2 = r.value.cursor
check('send_message wait:false (new ptc session)', r.ok && r.value.status === 'accepted', clip(r.value))
await sleep(4000)
r = await p.call('get_status', { sessionId: s2 })
check('get_status while running (+ currentActivity)', r.ok && r.value.running === true && r.value.mode === 'ptc' && 'currentActivity' in r.value, clip({ running: r.value.running, mode: r.value.mode, currentActivity: r.value.currentActivity }))
r = await p.call('send_message', { sessionId: s2, message: '补充要求：最后一行额外输出 STEERED-OK。', delivery: 'steer', wait: false })
check('steer into running turn', r.ok, clip(r.value ?? r.text))
r = await p.call('send_message', { sessionId: s2, message: '这条是排队消息，稍后会被删除。', wait: false })
check('queue a follow-up while running', r.ok)
r = await p.call('get_status', { sessionId: s2 })
const queued = r.value.queue?.find(q => /排队消息/.test(q.text))
check('get_status shows queued message', r.ok && queued !== undefined, clip(r.value.queue))
if (queued) {
  r = await p.call('manage_queue', { sessionId: s2, itemId: queued.id, action: 'remove' })
  check('manage_queue remove', r.ok, clip(r.value ?? r.text))
}
let waits = 0
do { r = await p.call('wait_for_result', { sessionId: s2, afterSeq: cursor2, waitSeconds: 50 }); waits += 1 } while (r.ok && r.value.status === 'running' && waits < 6)
check(`wait_for_result loop (${waits} call${waits > 1 ? 's' : ''}) → completed with steer applied`, r.ok && r.value.status === 'completed' && /STEERED-OK/.test(r.value.answer ?? ''), clip(r.value.answer ?? r.text, 220))
r = await p.call('get_latest_result', { sessionId: s2 })
check('get_latest_result', r.ok && r.value.status === 'completed' && r.value.toolCalls >= 1, clip({ turn: r.value.turn, status: r.value.status, toolCalls: r.value.toolCalls }))
r = await p.call('get_status', { sessionId: s2 })
check('queued message was removed (not run)', r.ok && (r.value.queue?.length ?? 0) === 0 && r.value.running === false, clip({ queue: r.value.queue, running: r.value.running }))

r = await p.call('send_message', { sessionId: s2, message: '执行 `sleep 60` 然后回答 LATE。', wait: false })
await sleep(5000)
r = await p.call('cancel', { sessionId: s2 })
check('cancel running turn', r.ok)
await sleep(2000)
r = await p.call('get_latest_result', { sessionId: s2 })
check('latest turn status after cancel', r.ok && r.value.status !== 'completed' && r.value.status !== 'running', clip({ status: r.value.status }))

console.log('\n## reading long conversations')
r = await p.call('get_transcript', { sessionId: s2, includeTools: true })
check('get_transcript includeTools', r.ok && r.value.messages.some(m => m.role === 'tool'), `${r.value.messages?.length} entries; turns ${clip(r.value.turns)}`)
r = await p.call('get_transcript', { sessionId: s2, maxMessages: 2 })
check('get_transcript paging (hasMore + nextBeforeSeq)', r.ok && r.value.hasMore === true && typeof r.value.nextBeforeSeq === 'number', clip({ n: r.value.messages?.length, next: r.value.nextBeforeSeq }))
if (r.value.nextBeforeSeq) {
  const r2 = await p.call('get_transcript', { sessionId: s2, maxMessages: 2, beforeSeq: r.value.nextBeforeSeq })
  check('get_transcript earlier page', r2.ok && r2.value.messages.every(m => m.seq < r.value.nextBeforeSeq), `${r2.value.messages?.length} earlier entries`)
}
r = await p.call('list_sessions', { query: 'magic number' })
check('list_sessions query (search)', r.ok && r.value.sessions.some(s => s.sessionId === s1), clip({ mode: r.value.searchMode, hits: r.value.sessions?.map(s => s.title) } ?? r.text))

console.log('\n## goal mode, commands, fork, archive')
r = await p.call('goal', { sessionId: s1, action: 'set', objective: '确认 README.md 里的 magic number 并在完成时报告它', maxGoalRounds: 1 })
check('goal set', r.ok && r.value.goal, clip(r.value.goal ?? r.text))
r = await p.call('goal', { sessionId: s1, action: 'get' })
check('goal get', r.ok, clip(r.value.goal))
r = await p.call('wait_for_result', { sessionId: s1, waitSeconds: 50 })
check('goal run settles', r.ok, clip({ status: r.value.status, answer: r.value.answer }))
r = await p.call('goal', { sessionId: s1, action: 'clear' })
check('goal clear', r.ok || /no goal/.test(r.text), clip(r.value ?? r.text))
r = await p.call('list_commands', { sessionId: s1 })
check('list_commands', r.ok && r.value.commands.length > 0, clip(r.value.commands?.map(c => c.name)))
for (let i = 0; i < 4; i++) { r = await p.call('wait_for_result', { sessionId: s1, waitSeconds: 50 }); if (r.value.status !== 'running') break }
r = await p.call('run_command', { sessionId: s1, command: '/compact' })
check('run_command /compact', r.ok, clip(r.value.result ?? r.text))
r = await p.call('fork_session', { sessionId: s1 })
const s3 = r.value.sessionId
check('fork_session', r.ok && s3 && s3 !== s1, clip(r.value ?? r.text))
r = await p.call('archive_session', { sessionId: s3 })
const listed = (await p.call('list_sessions')).value.sessions.map(s => s.sessionId)
const listedAll = (await p.call('list_sessions', { includeArchived: true })).value.sessions.map(s => s.sessionId)
check('archive_session hides from list, includeArchived shows', r.ok && !listed.includes(s3) && listedAll.includes(s3))

console.log('\n## guards')
r = await p.call('send_message', { sessionId: s1, message: 'x', delivery: 'steer' })
check('steer on idle session refused', !r.ok, clip(r.text))
if (otherId) {
  const foreign = (await connect(`${base}/${otherId}`, readFileSync(otherTokenFile, 'utf8').trim()).then(c => c.call('list_sessions', { limit: 1 }))).value.sessions?.[0]?.sessionId
  if (foreign) { r = await p.call('get_transcript', { sessionId: foreign }); check('foreign session id refused', !r.ok, clip(r.text)) }
}
r = await p.call('create_session', { mode: 'no-such-mode' })
check('unknown mode refused', !r.ok, clip(r.text))
r = await p.call('update_session', { sessionId: s1, model: { provider: 'qwen', model: 'no-such-model' } })
check('unknown model refused', !r.ok, clip(r.text))

await p.client.close(); await admin.client.close()
const failed = results.filter(x => !x.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map(f => f.name).join(' | ')}` : ''}`)
