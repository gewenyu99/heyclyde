/**
 * Tier 3: R93 (#98), every door into Clyde opens for the right people and stays shut to scripts. Against the real memory
 * function behind the Worker's proxy secret, with a fake Supabase Auth and Turnstile.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, bedFor, idOf, nonce, note, sha256 } from './bed.ts'
import { setSetting, sha } from './billing.ts'
import { exec, seatsForAll, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'

const PROXY = `proxy-${nonce()}`
let memory: RealMemory

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({ MEMORY_ENTITLEMENT_TTL_MS: '1' })
  setSetting('open_signup', 'on')
  setSetting('proxy_secret_sha256', sha(PROXY))
  seatsForAll(100)
})

after(async () => {
  await memory?.close()
})

let last = 0
const proxied = () => ({ 'x-memory-proxy': PROXY, 'cf-ipcountry': 'CA', 'cf-region-code': 'ON', 'x-memory-client': `198.51.100.${++last}` })
const person = () => ({ id: randomUUID(), email: `d-${nonce()}@example.com` })
type Person = ReturnType<typeof person>
/** A new sign-in every time, since a token's answer is kept for a minute. client_id makes it an app's token; a person's own has none. */
const app = (p: Person) => jwt({ sub: p.id, email: p.email, client_id: 'claude-test', jti: randomUUID() })
const own = (p: Person) => jwt({ sub: p.id, email: p.email, jti: randomUUID() })
const tools = (token: string, url = memory.url) =>
  request('POST', `${url}/mcp`, { headers: { ...proxied(), ...bearer(token) }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, timeoutMs: 30_000 })
/** Whether a recall is answered. Without a seat or a plan, tools/list still shows what's there and a call answers 402. */
const works = async (token: string, url = memory.url) => {
  const r = await request('POST', `${url}/mcp`, { headers: { ...proxied(), ...bearer(token) }, timeoutMs: 30_000,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: { query: 'anything at all' } } } })
  assert.ok([200, 401, 402].includes(r.status), `${r.status} ${r.text}`)
  return r.status === 200 && !/"isError":true|"error"/.test(r.text)
}
const slot = (p: Person) => sql(`select free_slot from memory.account where owner_id = '${p.id}'`)[0]?.free_slot
const taken = () => Number(sql('select count(*)::int as n from memory.free_seat where counted')[0].n)
const otps = () => memory.auth.calls.filter((c) => c.path === '/auth/v1/otp').length

test('R93: a seat that opens goes to someone refused before', { skip: SKIP }, async () => {
  const first = person(), second = person()
  assert.equal((await tools(app(first))).status, 200)
  sql(`update memory.plan set seats = ${taken()} where id = 'free'`)
  try {
    assert.equal(await works(app(second)), false)
    assert.equal(slot(second), false)
    // Someone leaving opens nothing: a seat stays used once it's given. Taking a test seat back does.
    exec(`update memory.account set free_slot = false where owner_id = '${first.id}';`)
    assert.equal(await works(app(second)), false)
    sql(`select memory.give_seat_back('${first.email}')`)
    assert.equal(await works(app(second)), true)
    assert.equal(slot(second), true)
  } finally {
    sql(`update memory.plan set seats = 100 where id = 'free'`)
  }
})

test('R93: a paying account takes no free seat', { skip: SKIP }, async () => {
  for (const state of ['paid', 'comp', 'past_due']) {
    const p = person()
    exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${p.id}', '${p.email}', true);
      insert into memory.entitlement (owner_id, provider, plan, state, event_at) values ('${p.id}', 'polar', 'clyde', '${state}', now());`)
    assert.equal(await works(app(p)), true, state)
    assert.equal(slot(p), false, state)
  }
})

test('R93: an invite works without a seat', { skip: SKIP }, async () => {
  const p = person(), code = `door-${nonce()}`
  exec(`insert into memory.invite (code, plan, label, max_uses) values ('${code}', 'partner', 'Doors', 1);`)
  sql(`update memory.plan set seats = ${taken()} where id = 'free'`)
  try {
    assert.equal(await works(app(p)), false)
    const post = (path: string, body: unknown) =>
      request('POST', `${memory.url}${path}`, { headers: { ...proxied(), ...bearer(own(p)) }, body, timeoutMs: 30_000 })
    for (const path of ['/me/export', '/me/entries', '/me/invite', '/me/invite/redeem/x']) assert.equal((await post(path, {})).status, 402, path)
    const r = await post('/me/invite/redeem', { code })
    assert.equal(r.status, 200, r.text)
    assert.equal(await works(app(p)), true)
  } finally {
    sql(`update memory.plan set seats = 100 where id = 'free'`)
  }
})

test("R93: the website's form asks for a person", { skip: SKIP }, async () => {
  const send = (headers: Record<string, string>, turnstile?: string) =>
    request('POST', `${memory.url}/invite/signup`, { headers, body: { email: person().email, ...(turnstile ? { turnstile } : {}) }, timeoutMs: 30_000 })
  const n = otps()
  assert.equal((await send(proxied())).status, 400)
  assert.equal((await send(proxied(), 'wrong')).status, 400)
  assert.equal((await send({ 'x-forwarded-for': '203.0.113.7' }, 'pass')).status, 403)
  assert.equal(otps(), n, 'no email')
  const r = await send(proxied(), 'pass')
  assert.equal(r.status, 200, r.text)
  assert.equal(otps(), n + 1)
})

test('R93: closing sign-up keeps the people already in', { skip: SKIP }, async () => {
  const p = person(), stranger = person()
  assert.equal(await works(app(p)), true)
  setSetting('open_signup', 'off')
  // Settings are kept for a minute, so a fresh instance reads the new one.
  const other = await startSibling(memory)
  try {
    assert.equal(await works(app(p), other.url), true)
    assert.equal((await tools(app(stranger), other.url)).status, 401)
    const ask = (email: string) => request('POST', `${other.url}/oauth/consent?authorization_id=auth-${nonce()}`, {
      headers: { ...proxied(), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email, 'cf-turnstile-response': 'pass' }).toString(), timeoutMs: 30_000,
    })
    const form = (email: string) => request('POST', `${other.url}/invite/signup`, { headers: proxied(), body: { email, turnstile: 'pass' }, timeoutMs: 30_000 })
    const n = otps()
    assert.equal((await ask(stranger.email)).status, 403)
    assert.equal((await form(stranger.email)).status, 403)
    assert.equal(otps(), n)
    assert.equal((await ask(p.email)).status, 200)
    assert.equal((await form(p.email)).status, 200)
    assert.equal(otps(), n + 2)
  } finally {
    await other.close()
    setSetting('open_signup', 'on')
  }
})

test('R93: a full free account can still replace a note', { skip: SKIP }, async () => {
  const p = person(), token = `device-${nonce()}${nonce()}`
  exec(`insert into memory.account (owner_id, email, email_confirmed, free_slot) values ('${p.id}', '${p.email}', true, true);
    insert into memory.device (name, token_sha256, owner_id) values ('box-${nonce()}', '${sha256(token)}', '${p.id}');`)
  sql(`update memory.plan set remembers_month = 1000, burst_calls = null where id = 'free'`)
  try {
    const s = await bedFor(memory).mcp(token)
    const ids: string[] = []
    for (let i = 0; i < 25; i++) {
      const r = await s.tool('remember', note(`Note ${i} ${nonce()}`))
      assert.match(r.text, /^Remembered/, `note ${i + 1}: ${r.text}`)
      ids.push(idOf(r.text))
    }
    assert.ok(Number(sql(`select count(*)::int as n from memory.entry where owner_id = '${p.id}' and pattern = 'projects'`)[0].n) >= 1)
    const full = await s.tool('remember', note(`One too many ${nonce()}`))
    assert.ok(full.error)
    assert.match(full.text, /holds 25 notes, and you have 25/)
    assert.match(full.text, /supersedes/)
    assert.doesNotMatch(full.text, /delete/i)
    for (const old of [ids[0], ids[1]]) {
      const r = await s.tool('remember', note(`Instead ${nonce()}`, { supersedes: [old] }))
      assert.match(r.text, /^Remembered/, r.text)
    }
    // Naming a note that isn't there, or one already replaced, makes no room.
    for (const old of [`nothing-${nonce()}`, ids[0]]) assert.ok((await s.tool('remember', note(`Sneaky ${nonce()}`, { supersedes: [old] }))).error, old)
  } finally {
    sql(`update memory.plan set remembers_month = 15, burst_calls = 20 where id = 'free'`)
  }
})
