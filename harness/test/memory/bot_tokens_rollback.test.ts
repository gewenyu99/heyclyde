import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { agentOn, chat, connect, groupWith, reads, save } from './ask-bed.ts'
import { bearer } from './bed.ts'
import { bedOf, newOwner } from './cleanup-bed.ts'
import { apply, exec, SKIP, sql, startSibling, startStorageBed, type RealMemory } from './server.ts'

const BEFORE = 'bfa572cba7cdde496e481486373444c0cabb583b', FN = 'memory/supabase/functions/memory'
const NO_HISTORY = spawnSync('git', ['cat-file', '-e', `${BEFORE}^{commit}`], { cwd: repoRoot() }).status !== 0 && `${BEFORE} isn't in this clone`
let memory: RealMemory, dir: string
before(async () => {
  if (SKIP || NO_HISTORY) return
  memory = await startStorageBed({})
  dir = mkdtempSync(join(tmpdir(), 'clyde-before-bots-'))
  execFileSync('sh', ['-c', `git archive ${BEFORE} ${FN} | tar -xf - -C '${dir}'`], { cwd: repoRoot() })
})
after(async () => {
  await memory?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('going back: bot tokens end first, and the release before runs on this schema with the computer\'s own token', { skip: SKIP || NO_HISTORY }, async () => {
  const now = bedOf(memory), o = newOwner('rb'), desk = await agentOn(now, o, 'rb-mac', { name: 'worker' })
  const made = await now.call('POST', '/bots/token', bearer(desk.token), { bot: 'assistant' }), token = JSON.parse(made.text).token as string
  await (await chat(now, o, token)).send('register_agent', { name: 'assistant', context: 'both', surface: 'test', description: 'Waits for work.', auto_wake: true, wake_triggers: ['handoff'] })
  groupWith(o, 'crew', ['rb-mac'])
  const asked = await save(desk, 'Ferry', 'Waits for an answer.', { readers: 'ask', audience: 'ferries' })
  const script = readFileSync(join(repoRoot(), 'memory/backup/rollback-bot-tokens.sql'), 'utf8')
  exec(script), exec(script)
  const late = await now.call('POST', '/bots/token', bearer(desk.token), { bot: 'late' }), said = JSON.parse(late.text)
  assert.deepEqual([late.status, said.code, 'token' in said], [503, 'rollback', false], 'the newer server makes no token once the way back began')
  assert.deepEqual(sql(`select 1 from memory.device where owner_id = '${o.id}' and bound_agent_name = 'late'`), [])
  assert.deepEqual(sql(`select name, auto_wake from memory.agent where owner_id = '${o.id}' order by name`), [{ name: 'assistant', auto_wake: false }, { name: 'worker', auto_wake: false }])
  const entry = join(dir, 'edge.ts')
  writeFileSync(entry, `;(globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => void p.catch(console.error) }\nawait import('./${FN}/index.ts')\n`)
  const old = await startSibling(memory, {}, entry)
  try {
    const bed = bedOf({ ...memory, url: old.url })
    assert.equal((await bed.call('POST', '/mcp', bearer(token), { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401)
    const back = await chat(bed, o, desk.token, { client: 'worker-app' })
    assert.ok(await reads(back, asked.id, 'Waits for an answer'), 'its writer still reads what it asked about')
    await save(back, 'From before', 'Written by the older release.', { readers: 'crew' })
    assert.ok(!(await back.send('register_agent', { name: 'worker', context: 'both', surface: 'test', description: 'Back again.' })).error)
    assert.equal((await bed.me(o, 'DELETE', '/me', { confirm: 'DELETE' })).status, 200)
  } finally {
    await old.close()
  }
  exec(script)
  assert.equal(sql('select count(*)::int as n from memory.device where bound_agent_name is not null and revoked_at is null')[0].n, 0)
  for (const t of ['device', 'agent', 'entry', 'access_note_ask', 'access_audience']) assert.equal(sql(`select count(*)::int as n from memory.${t} where owner_id = '${o.id}'`)[0].n, 0, t)
})

test('going forward again: the documented SQL lifts the fence, and so does the migration, and the owner\'s no is still there', { skip: SKIP || NO_HISTORY }, async () => {
  const bed = bedOf(memory), o = newOwner('rf'), shared = connect(o, 'rf-mac'), script = readFileSync(join(repoRoot(), 'memory/backup/rollback-bot-tokens.sql'), 'utf8')
  const mint = async (bot: string) => (await bed.call('POST', '/bots/token', bearer(shared), { bot })).status
  const forward = /```sql\n(begin;[\s\S]*?bot_tokens_rollback_fence[\s\S]*?)```/.exec(readFileSync(join(repoRoot(), 'memory/DEPLOY.md'), 'utf8'))![1]
  await bed.me(o, 'PATCH', '/me/agents/clyde', { can_send_wake: false })
  exec(script)
  assert.equal(await mint('one'), 503)
  exec(forward), exec(forward)
  assert.equal(await mint('one'), 201)
  exec(script)
  assert.equal(await mint('two'), 503)
  apply('20270101010000_access_ask_and_onboarding.sql')
  apply('20270101010000_access_ask_and_onboarding.sql')
  assert.equal(await mint('two'), 201)
  assert.deepEqual(sql(`select wake_sender_owner_off as off from memory.agent where owner_id = '${o.id}' and name = 'clyde'`), [{ off: true }])
})
