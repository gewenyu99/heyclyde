/**
 * Tier 3: one person's computers joining Clyde, POST /devices/claim against the real memory function. Two computers with one
 * name both keep working, the same computer keeps its name and its place, and the plan's limit holds when they join at once.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, nonce, sha256 } from './bed.ts'
import { setSetting, sha } from './billing.ts'
import { seatsForAll, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

const PROXY = `proxy-${nonce()}`
let memory: RealMemory, last = 0

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({ MEMORY_ENTITLEMENT_TTL_MS: '1' })
  setSetting('open_signup', 'on')
  setSetting('proxy_secret_sha256', sha(PROXY))
  seatsForAll()
})
after(async () => { await memory?.close() })

type Claimed = { status: number; name: string; token: string; hooks: string; text: string }

/** A new person on the free plan, which connects two computers. claim() is what the installer sends after their sign-in. */
async function person() {
  const id = randomUUID(), mail = `j-${nonce()}@example.com`
  const checked = await request('POST', `${memory.url}/install/check`, {
    headers: { 'x-memory-proxy': PROXY, 'cf-ipcountry': 'CA', 'cf-region-code': 'ON', 'x-memory-client': `198.51.100.${++last}` }, body: { email: mail }, timeoutMs: 30_000,
  })
  assert.equal(checked.status, 200, checked.text)
  const claim = async (body: Record<string, unknown>): Promise<Claimed> => {
    const r = await request('POST', `${memory.url}/devices/claim`, { headers: bearer(jwt({ sub: id, email: mail, jti: randomUUID() })), body, timeoutMs: 30_000 })
    return { name: '', token: '', hooks: '', ...JSON.parse(r.text), status: r.status, text: r.text }
  }
  const live = () => Number(sql(`select count(*)::int as n from memory.device where owner_id = '${id}' and revoked_at is null`)[0].n)
  return { id, claim, live }
}
const computer = () => randomUUID().replaceAll('-', '')
const works = async (token: string) =>
  (await request('POST', `${memory.url}/mcp`, { headers: bearer(token), body: { jsonrpc: '2.0', id: 1, method: 'ping' }, timeoutMs: 30_000 })).status

test('two computers with one name both keep working, and a third is over the limit', { skip: SKIP }, async () => {
  const p = await person()
  const one = await p.claim({ name: 'mac', computer: computer() }), two = await p.claim({ name: 'mac', computer: computer() })
  assert.deepEqual([one.status, one.name, two.status, two.name], [200, 'mac', 200, 'mac-2'], two.text)
  assert.deepEqual([await works(one.token), await works(two.token)], [200, 200])
  const three = await p.claim({ name: 'mac', computer: computer() })
  assert.equal(three.status, 429, three.text)
  assert.match(three.text, /at most 2 computers/)
  assert.equal(p.live(), 2)
})

test('the same computer keeps its name, takes no second place and gets a new token', { skip: SKIP }, async () => {
  const p = await person(), mine = computer(), other = computer()
  await p.claim({ name: 'mac', computer: other })
  const first = await p.claim({ name: 'mac', computer: mine, hooks: 'metadata' })
  assert.equal(first.name, 'mac-2')
  // Both places are taken now, and it still gets back in, with the privacy mode it had.
  const again = await p.claim({ name: 'mac', computer: mine })
  assert.deepEqual([again.status, again.name, again.hooks], [200, 'mac-2', 'metadata'], again.text)
  assert.deepEqual([await works(first.token), await works(again.token)], [401, 200])
  assert.equal(p.live(), 2)
})

test('a computer connected before computers had ids is known by its old token', { skip: SKIP }, async () => {
  const p = await person(), mine = computer()
  const old = await p.claim({ name: 'mac' })
  assert.equal(old.name, 'mac')
  // Another computer of that name doesn't have the token, so it gets a name of its own.
  const other = await p.claim({ name: 'mac', computer: computer(), previous: sha256('something else') })
  assert.equal(other.name, 'mac-2')
  assert.equal(await works(old.token), 200)
  const again = await p.claim({ name: 'mac', computer: mine, previous: sha256(old.token) })
  assert.deepEqual([again.status, again.name], [200, 'mac'], again.text)
  assert.equal((await p.claim({ name: 'mac', computer: mine })).name, 'mac', 'its id is saved now')
  assert.equal(p.live(), 2)
})

test('an installer that sends no id rotates its own computer, and never one that has an id', { skip: SKIP }, async () => {
  const p = await person()
  const old = await p.claim({ name: 'box' }), again = await p.claim({ name: 'box' })
  assert.deepEqual([again.name, await works(old.token), await works(again.token)], ['box', 401, 200])
  const q = await person()
  const kept = await q.claim({ name: 'box', computer: computer() }), came = await q.claim({ name: 'box' })
  assert.deepEqual([came.name, await works(kept.token), await works(came.token)], ['box-2', 200, 200])
})

test('eight computers joining at once on a limit of two: two get in', { skip: SKIP }, async () => {
  for (const names of [Array.from({ length: 8 }, (_, i) => `box-${i}`), Array(8).fill('mac')]) {
    const p = await person()
    await p.claim({ name: 'first', computer: computer() })
    sql(`delete from memory.device where owner_id = '${p.id}'`)
    const got = await Promise.all(names.map((name) => p.claim({ name, computer: computer() })))
    assert.deepEqual(got.map((r) => r.status).sort(), [200, 200, 429, 429, 429, 429, 429, 429])
    assert.equal(p.live(), 2)
    for (const r of got) if (r.status === 200) assert.equal(await works(r.token), 200)
  }
  // One computer asking twice at once is still one computer.
  const p = await person(), mine = computer()
  await Promise.all([1, 2, 3].map(() => p.claim({ name: 'mac', computer: mine })))
  assert.equal(p.live(), 1)
})

test('a removed computer gives its name back, a long name stays within 64, and ids stay with their owner', { skip: SKIP }, async () => {
  const p = await person(), long = 'm'.repeat(64)
  await p.claim({ name: long, computer: computer() })
  const second = await p.claim({ name: long, computer: computer() })
  assert.deepEqual([second.status, second.name], [200, `${'m'.repeat(62)}-2`], second.text)
  sql(`update memory.device set revoked_at = now() where owner_id = '${p.id}' and name = '${long}'`)
  assert.equal((await p.claim({ name: long, computer: computer() })).name, long)

  const q = await person(), shared = computer()
  const hers = await q.claim({ name: 'mac', computer: shared }), r = await person()
  assert.equal((await r.claim({ name: 'mac', computer: shared, previous: sha256(hers.token) })).name, 'mac')
  assert.equal(await works(hers.token), 200)
  for (const bad of [{ computer: 'short' }, { computer: 7 }, { previous: 'nope' }]) assert.equal((await r.claim({ name: 'mac', ...bad })).status, 422)
})
