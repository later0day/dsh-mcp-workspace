// Plan mode + /compact over MCP. Usage: node scripts/plan-check.mjs <project-url> <token-file>
import { readFileSync } from 'node:fs'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
const [url, tokenFile] = process.argv.slice(2)
const client = new Client({ name: 'plan-check', version: '1' })
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${readFileSync(tokenFile, 'utf8').trim()}` } } }))
const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 }); return { ok: !r.isError, v: r.structuredContent ?? {}, t: r.content.map(p => p.text).join('\n') } }
const show = (label, r) => console.log(`${r.ok ? 'OK  ' : 'ERR '} ${label}: ${(r.ok ? JSON.stringify(r.v) : r.t).slice(0, 400)}`)

let r = await call('create_session', { title: 'MCP 验收：计划模式', permission: 'workspace-write' }); const sid = r.v.sessionId; show('create', r)
r = await call('send_message', { sessionId: sid, message: '只回复 READY。' }); show('warm-up', r)
r = await call('run_command', { sessionId: sid, command: '/compact' }); show('/compact on idle session', r)
r = await call('run_command', { sessionId: sid, command: '/plan 为当前项目设计一个计划：新增 LICENSE 文件（MIT，作者 demo）。计划保持 3 步以内，然后用 exit_plan_mode 提交审阅。' }); show('/plan <task>', r)
r = await call('get_status', { sessionId: sid }); show('status after /plan', { ok: r.ok, v: { running: r.v.running, plan: r.v.plan } })
let w, q
for (let i = 0; i < 6; i++) {
  w = await call('wait_for_result', { sessionId: sid, waitSeconds: 50 })
  q = w.v.interactions?.find(x => x.kind === 'question')
  if (q || w.v.status !== 'running') break
}
show('wait → plan review', { ok: w.ok, v: { status: w.v.status, question: q && { id: q.id, intent: q.questions?.[0]?.intent?.kind ?? q.questions?.[0]?.intent, header: q.questions?.[0]?.header, options: q.questions?.[0]?.options?.map(o => o.label), qid: q.questions?.[0]?.id, planStart: (q.questions?.[0]?.detail ?? q.questions?.[0]?.question ?? '').slice(0, 120) } } })
if (q) {
  const approve = q.questions[0].options?.find(o => /approve|批准|同意|accept|yes/i.test(o.label))?.label ?? q.questions[0].options?.[0]?.label
  r = await call('answer_question', { sessionId: sid, questionId: q.id, answers: [{ id: q.questions[0].id, selected: [approve] }] }); show(`approve plan (${approve})`, r)
  for (let i = 0; i < 6; i++) { w = await call('wait_for_result', { sessionId: sid, waitSeconds: 50 }); if (w.v.status !== 'running') break }
  show('after approval', { ok: w.ok, v: { status: w.v.status, answer: (w.v.answer ?? '').slice(0, 200), interactions: w.v.interactions } })
}
r = await call('get_status', { sessionId: sid }); show('final status', { ok: r.ok, v: { plan: r.v.plan, running: r.v.running } })
await client.close()
