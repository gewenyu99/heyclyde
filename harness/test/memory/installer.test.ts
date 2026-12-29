/**
 * Tier 3: R89 (#94), the installer signs in someone Clyde has never seen. POST /install/check against the real memory function,
 * behind the Worker's proxy secret, and /devices/claim with a new person's sign-in. install.sh's own side is in
 * self-update.test.ts.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, nonce } from './bed.ts'
import { setSetting, sha } from './billing.ts'
import { seatsForAll, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'

const PROXY = `proxy-${nonce()}`
let memory: RealMemory

before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  setSetting('open_signup', 'on')
  setSetting('proxy_secret_sha256', sha(PROXY))
  // The person here has a sign-in of their own, without the email step. seats.test.ts covers the whole way in.
  seatsForAll()
})

after(async () => {
  await memory?.close()
})

let last = 0
/** Each call comes from an address of its own unless told otherwise. */
const check = (email: string, country = 'CA', client = `198.51.100.${++last}`, url = memory.url) =>
  request('POST', `${url}/install/check`, {
    headers: { 'x-memory-proxy': PROXY, 'cf-ipcountry': country, 'cf-region-code': 'ON', 'x-memory-client': client }, body: { email }, timeoutMs: 30_000,
  })
const email = () => `i-${nonce()}@example.com`
const tries = () => Number(sql('select count(*)::int as n from memory.signup_attempt')[0].n)

test('R89: open sign-up lets a new email in', { skip: SKIP }, async () => {
  const r = await check(email())
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(JSON.parse(r.text), { allowed: true, create_user: true })
  assert.equal((await check('not an email')).status, 400)
})

test('R89: blocked regions', { skip: SKIP }, async () => {
  const before = tries()
  const r = await check(email(), 'DE')
  assert.equal(r.status, 451, r.text)
  assert.equal(tries(), before)
})

test('R89: rate limit', { skip: SKIP }, async () => {
  const one = email(), got: number[] = []
  // Asking sends no email, so it never blocks the address, and only one place asking too often is stopped.
  for (let i = 0; i < 6; i++) got.push((await check(one)).status)
  assert.deepEqual(got, Array(6).fill(200))
  const from: number[] = []
  for (let i = 0; i < 21; i++) from.push((await check(email(), 'CA', '203.0.113.9')).status)
  assert.deepEqual(from, [...Array(20).fill(200), 429])
})

test("R89: a stranger's computer connects", { skip: SKIP }, async () => {
  const id = randomUUID(), mail = email()
  assert.equal((await check(mail)).status, 200)
  const claimed = await request('POST', `${memory.url}/devices/claim`, {
    headers: bearer(jwt({ sub: id, email: mail, jti: randomUUID() })), body: { name: 'new-laptop', hooks: 'full' }, timeoutMs: 30_000,
  })
  assert.equal(claimed.status, 200, claimed.text)
  const { token } = JSON.parse(claimed.text)
  assert.ok(token)
  const tools = await request('POST', `${memory.url}/mcp`, { headers: bearer(token), body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, timeoutMs: 30_000 })
  assert.equal(tools.status, 200, tools.text)
  assert.ok(JSON.parse(tools.text).result.tools.length > 0)
  assert.equal(sql(`select free_slot from memory.account where owner_id = '${id}'`)[0].free_slot, true)
})

test('R89: closed sign-up keeps the allowlist', { skip: SKIP }, async () => {
  const mine = String(sql(`select email from memory.allowed_email where plan = 'owner' order by added_at limit 1`)[0].email)
  setSetting('open_signup', 'off')
  // Settings are cached for a minute, so a fresh instance reads the new one.
  const other = await startSibling(memory)
  try {
    const stranger = await check(email(), 'CA', undefined, other.url)
    assert.equal(stranger.status, 403, stranger.text)
    assert.match(JSON.parse(stranger.text).error, /closed right now/)
    const owner = await check(mine, 'CA', undefined, other.url)
    assert.deepEqual([owner.status, JSON.parse(owner.text)], [200, { allowed: true, create_user: false }])
  } finally {
    await other.close()
    setSetting('open_signup', 'on')
  }
})
