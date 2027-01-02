/**
 * Tier 3: R94 (#99), when something Clyde depends on fails, Clyde says so and leaves nothing half done. Against the real memory
 * function with a fake Supabase Auth and Storage that can be told to fail.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, bedFor, nonce, note, sha256, filesSettled } from './bed.ts'
import { setSetting } from './billing.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

let memory: RealMemory

before(async () => {
  if (SKIP) return
  memory = await startStorageBed()
  setSetting('open_signup', 'on')
})

after(async () => {
  await memory?.close()
})

const token = (id = randomUUID(), more: Record<string, unknown> = { client_id: 'claude-test' }) =>
  jwt({ sub: id, email: `o-${id.slice(0, 8)}@example.com`, jti: randomUUID(), ...more })
const tools = (t: string) =>
  request('POST', `${memory.url}/mcp`, { headers: bearer(t), body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, timeoutMs: 30_000 })

test('R94: an Auth outage signs nobody out', { skip: SKIP }, async () => {
  const t = token(), from = memory.log!().length
  memory.auth.userFailure = 503
  try {
    const r = await tools(t)
    assert.equal(r.status, 503, r.text)
    assert.ok(Number(r.headers['retry-after']) > 0)
    assert.equal(r.headers['www-authenticate'], undefined)
    assert.match(memory.log!().slice(from), /Supabase Auth.*503/)
  } finally {
    memory.auth.userFailure = null
  }
  assert.equal((await tools(t)).status, 200)
})

test('R94: a bad token is still refused', { skip: SKIP }, async () => {
  for (const status of [401, 403]) {
    memory.auth.userFailure = status
    try {
      const r = await tools(token())
      assert.equal(r.status, 401, r.text)
      assert.match(String(r.headers['www-authenticate']), /resource_metadata/)
    } finally {
      memory.auth.userFailure = null
    }
  }
})

test("R94: a deletion that can't finish doesn't start", { skip: SKIP }, async () => {
  const id = randomUUID(), device = `device-${nonce()}${nonce()}`
  exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${id}', 'o-${id.slice(0, 8)}@example.com', true);
    insert into memory.entitlement (owner_id, provider, plan, state, event_at) values ('${id}', 'invite', 'clyde', 'comp', now());
    insert into memory.device (name, token_sha256, owner_id) values ('box-${nonce()}', '${sha256(device)}', '${id}');`)
  const s = await bedFor(memory).mcp(device)
  const kept = await s.tool('remember', note(`With a file ${nonce()}`, { artifacts: [{ name: 'a.bin', base64: Buffer.from(`\0file ${nonce()}`).toString('base64') }] }))
  assert.match(kept.text, /^Remembered/, kept.text)
  const files = () => [...memory.storage!.objects.keys()].filter((k) => k.startsWith(`${id}/`)).length
  const accounts = () => Number(sql(`select count(*)::int as n from memory.account where owner_id = '${id}'`)[0].n)
  await filesSettled()
  assert.equal(files(), 1)
  const remove = () => request('DELETE', `${memory.url}/me`, { headers: bearer(token(id, {})), body: { confirm: `o-${id.slice(0, 8)}@example.com` }, timeoutMs: 30_000 })
  memory.storage!.mode.status = 500
  try {
    const r = await remove()
    assert.ok(r.status >= 500, `${r.status} ${r.text}`)
    assert.deepEqual([files(), accounts()], [1, 1])
  } finally {
    delete memory.storage!.mode.status
  }
  const r = await remove()
  assert.equal(r.status, 200, r.text)
  assert.deepEqual([files(), accounts()], [0, 0])
})
