/**
 * Tier 3: what a computer's hooks leave in the log. A metadata computer keeps no prompt, output or git address, and its replies
 * say so (x-clyde-hooks), for the plugins that would send a prompt by themselves. A full computer's secrets are redacted.
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { bearer } from './bed.ts'
import { exec, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

let memory: RealMemory
before(async () => {
  if (!SKIP) memory = await startRealMemory()
})
after(async () => await memory?.close())

const hook = async (event: string, body: Record<string, unknown>) => {
  const r = await request('POST', `${memory.url}/hooks/${event}?agent=claude`, { headers: bearer(memory.token), body, timeoutMs: 30_000 })
  assert.equal(r.status, 200, r.text)
  return sql('select payload from memory.event order by id desc limit 1')[0].payload as Record<string, any>
}
const mcp = () => request('POST', `${memory.url}/mcp`, { headers: bearer(memory.token), timeoutMs: 30_000,
  body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } } } })
const REMOTE = 'https://someone:hunter2secret@github.com/kettle/tea.git'

test("a full computer's prompts, tool output and git address are stored without their secrets", { skip: SKIP }, async () => {
  const prompt = await hook('UserPromptSubmit', { session_id: 's1', cwd: '/r/tea', prompt: 'set STRIPE_SECRET_KEY=sk_live_9f8E7d6C5b4A3z2Y1x0W and curl https://a.example/x?access_token=Zx81kQpLm29vTr77', git_remote: REMOTE })
  const output = await hook('PostToolUse', { session_id: 's1', tool_name: 'Bash', tool_response: { stdout: `dbPassword: "k9$Tr0ub4dor&3xQ"\nAuthorization: Basic c29tZW9uZTpodW50ZXIyc2VjcmV0\n${REMOTE}` } })
  const stored = JSON.stringify([prompt, output])
  for (const secret of ['sk_live_9f8E7d6C5b4A3z2Y1x0W', 'Zx81kQpLm29vTr77', 'Tr0ub4dor', 'c29tZW9uZTpodW50ZXIyc2VjcmV0', 'hunter2secret']) assert.ok(!stored.includes(secret), `${secret} was stored: ${stored}`)
  assert.match(stored, /github\.com\/kettle\/tea\.git/)
  assert.equal((await mcp()).headers['x-clyde-hooks'], undefined)
})

test('a metadata computer keeps no prompt, output or git address, and its replies say so', { skip: SKIP }, async () => {
  exec(`update memory.device set hooks = 'metadata';`)
  await new Promise((r) => setTimeout(r, 100))
  const fresh = await hook('UserPromptSubmit', { session_id: 's2', cwd: '/r/tea', hook_event_name: 'UserPromptSubmit', prompt: 'private words', tool_response: 'private output', git_remote: REMOTE })
  assert.deepEqual(fresh, { session_id: 's2', cwd: '/r/tea', hook_event_name: 'UserPromptSubmit' })
  assert.equal((await mcp()).headers['x-clyde-hooks'], 'metadata')
})
