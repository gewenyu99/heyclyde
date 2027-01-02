/**
 * Tier 3: the free launch. Checkout and plan switches are off on the server, whatever the pages show (setting checkout_open),
 * webhooks and paid accounts keep working, and every refusal a free or seatless person can get says what they can do now, in
 * plain words, without asking for money. GET /seats says open or full. Against the real memory function, with a fake Polar.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { asksNothing } from './asks.ts'
import { jwt } from './auth.ts'
import { bearer, nonce, note } from './bed.ts'
import { deliver, newPolarSecret, polarSubscription, putSecret, setSetting, sha, signPolar, startFakeProviders } from './billing.ts'
import { exec, seatsForAll, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

const TTL = 500, PROXY = `proxy-${nonce()}`
const POOL = '00000000-0000-0000-0000-00000000f4ee'
let memory: RealMemory
let providers: Awaited<ReturnType<typeof startFakeProviders>>
let POLAR: string

before(async () => {
  if (SKIP) return
  providers = await startFakeProviders()
  memory = await startRealMemory({ MEMORY_ENTITLEMENT_TTL_MS: String(TTL), POLAR_API_URL: providers.url })
  POLAR = newPolarSecret()
  setSetting('open_signup', 'on')
  seatsForAll(100)
  setSetting('proxy_secret_sha256', sha(PROXY))
  putSecret('polar_webhook_secret', POLAR)
  putSecret('polar_api_token', `test-polar-api-${nonce()}`)
  // Everything a sale needs is here, so only the setting holds it back.
  sql(`update memory.plan set product_ids = '{"polar": "prod_test"}' where id = 'clyde'`)
  sql(`update memory.plan set product_ids = '{"polar": "prod_starter_test"}' where id = 'starter'`)
})

after(async () => {
  await memory?.close()
  await providers?.close()
  if (!SKIP) exec(`delete from vault.secrets where name in ('polar_api_token', 'polar_webhook_secret');`)
})

const lapse = () => new Promise((r) => setTimeout(r, TTL + 200))
const now = new Date()
/** The first of next month (UTC). */
const RESET = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
type User = { id: string; oauth: string; plain: string }

async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  return await request('POST', `${memory.url}/mcp`, { headers: bearer(token), body: { jsonrpc: '2.0', id: 1, method, params }, timeoutMs: 60_000 })
}
const tool = (u: User, name: string, args: Record<string, unknown> = {}) => rpc(u.oauth, 'tools/call', { name, arguments: args })
const save = (u: User, extra: Record<string, unknown> = {}) => tool(u, 'remember', note(`launch ${nonce()}`, extra))

/** A signed-in person, who holds a free seat when one is open. */
async function person(): Promise<User> {
  const id = randomUUID(), email = `launch-${nonce()}@example.com`
  const u = { id, oauth: jwt({ sub: id, email, client_id: 'claude-test', jti: randomUUID() }), plain: jwt({ sub: id, email, jti: randomUUID() }) }
  assert.equal((await rpc(u.oauth, 'initialize', { protocolVersion: '2025-06-18' })).status, 200)
  return u
}
const freeSeats = (n: string) => sql(`update memory.plan set seats = ${n} where id = 'free'`)
const use = (owner: string, kind: string, n: number) => exec(`insert into memory.usage (owner_id, period, kind, amount)
  values ('${owner}', date_trunc('month', now() at time zone 'utc')::date, '${kind}', ${n})
  on conflict (owner_id, period, kind) do update set amount = excluded.amount;`)

/** A refusal: its status, and words that name no column, ask for no money and match what's expected. */
function refused(r: { status: number; text: string }, status: number, says: RegExp, where: string) {
  assert.equal(r.status, status, `${where}: ${r.text}`)
  assert.match(r.text, says, where)
  assert.ok(!/_month|_total|entries_|connected_agents/.test(JSON.parse(r.text).error ?? r.text), `${where} names a column: ${r.text}`)
  asksNothing(r.text, where)
}

test('checkout and plan switches are off on both hosts, and call no provider', { skip: SKIP }, async () => {
  const u = await person()
  const buyer = await person(), sub = `sub_${nonce()}`
  const body = polarSubscription('subscription.active', { owner: buyer.id, id: sub, productId: 'prod_starter_test' })
  const from = providers.calls.length
  assert.equal((await deliver(memory.url, '/billing/polar', body, signPolar(POLAR, body))).status, 200, 'webhooks still work')
  assert.deepEqual(sql(`select plan, state from memory.entitlement where owner_id = '${buyer.id}'`), [{ plan: 'starter', state: 'paid' }])
  assert.equal((await tool(buyer, 'recall', { query: 'oolong' })).status, 200, 'a paid account keeps working')

  for (const host of ['heyclyde.me', 'memory.heyclyde.me']) {
    const headers = { 'x-memory-proxy': PROXY, 'cf-ipcountry': 'CA', ...(host === 'heyclyde.me' ? { 'x-memory-host': host } : {}) }
    for (const query of [`owner=${u.id}`, `owner=${u.id}&plan=starter`, `owner=${buyer.id}&plan=clyde`, `owner=${randomUUID()}`, '']) {
      const r = await request('GET', `${memory.url}/billing/checkout?${query}`, { headers })
      assert.equal(r.status, 403, `${host} ${query}: ${r.text}`)
      assert.match(r.text, /paid plans are coming soon/i)
      assert.equal(r.headers.location, undefined)
      asksNothing(r.text, host)
    }
    for (const who of [u, buyer]) {
      const r = await request('POST', `${memory.url}/me/billing/upgrade`, { headers: { ...headers, ...bearer(who.plain) }, body: { plan: 'clyde' } })
      refused(r, 403, /coming soon/, `${host} upgrade`)
    }
  }
  assert.deepEqual(providers.calls.slice(from).map((c) => `${c.method} ${c.path}`), [], 'no provider call')
  assert.equal(sql(`select plan from memory.entitlement where owner_id = '${buyer.id}'`)[0].plan, 'starter')
})

test('each free limit says what to do now', { skip: SKIP }, async () => {
  const reset = new RegExp(`(?:start|save|notes) again on ${RESET}`)

  const files = await person()
  for (const [name, args] of [['get_blob', { sha256: 'a'.repeat(64) }], ['upload_blob', { name: 'a.txt', size: 3, sha256: 'a'.repeat(64) }]] as const) {
    refused(await tool(files, name, args), 402, /Free plan doesn't store files\. Put the file in Google Drive, S3 or R2/, name)
  }
  refused(await save(files, { artifacts: [{ name: 'x.txt', kind: 'document', text: 'x' }] }), 402, /Free plan doesn't store files/, 'a note with a file')
  refused(await request('GET', `${memory.url}/blobs/${'a'.repeat(64)}`, { headers: bearer(files.oauth) }), 402, /files/, 'GET /blobs')
  refused(await tool(files, 'list_quests'), 402, /Free plan doesn't include the quest board.*post_message/, 'quests')
  refused(await request('POST', `${memory.url}/me/quests`, { headers: bearer(files.plain), body: {} }), 402, /doesn't include the quest board/, '/me/quests')

  // A long note: no word of the files this plan refuses, and what it does say works.
  const long = await save(files, { body: 'Oolong steeps at ninety degrees. '.repeat(30) })
  assert.equal(long.status, 200)
  assert.match(long.text, /Shorten it, split it into two notes/)
  assert.ok(!/artifact/.test(long.text), long.text)
  const whole = await save(files, { body: 'Oolong steeps at ninety degrees. '.repeat(30), long: true })
  assert.ok(!JSON.parse(whole.text).result.isError, whole.text)
  const tooLong = await save(files, { body: 'x '.repeat(3000), long: true })
  assert.ok(/shorten it/.test(tooLong.text) && !/artifact/.test(tooLong.text), tooLong.text)

  const recalls = await person()
  use(recalls.id, 'recalls_month', 50)
  refused(await tool(recalls, 'recall', { query: 'oolong' }), 402, reset, 'recalls')
  refused(await request('POST', `${memory.url}/recall`, { headers: bearer(recalls.oauth), body: { query: 'oolong' } }), 402, /all 50 recalls/, 'POST /recall')

  const writes = await person()
  use(writes.id, 'remembers_month', 15)
  refused(await save(writes), 402, reset, 'writes')
  refused(await request('POST', `${memory.url}/entries`, { headers: bearer(writes.oauth), body: note(`x ${nonce()}`) }), 402, /15 times/, 'POST /entries')

  const tokens = await person()
  use(tokens.id, 'openai_tokens_month', 300_000)
  refused(await save(tokens), 402, reset, 'tokens')
  assert.equal((await tool(tokens, 'recall', { query: 'oolong' })).status, 200, 'recall still works, as the message says')
  assert.match((await save(tokens)).text, /recall still works/)

  use(POOL, 'free_pool_micro_usd_month', 5_000_000)
  try {
    refused(await tool(await personSeated(), 'recall', { query: 'oolong' }), 402, reset, 'the shared budget')
  } finally {
    exec(`delete from memory.usage where owner_id = '${POOL}';`)
  }

  const boxes = await person()
  const claim = (name: string) => request('POST', `${memory.url}/devices/claim`, { headers: bearer(boxes.plain), body: { name } })
  for (const name of ['one', 'two']) assert.equal((await claim(name)).status, 200)
  refused(await claim('three'), 429, /at most 2 computers.*support@heyclyde\.me/, 'computers')
})

/** A person given a seat by hand, for when claiming one is closed. */
async function personSeated() {
  const u = await person()
  sql(`update memory.account set free_slot = true where owner_id = '${u.id}'`)
  await lapse()
  return u
}

test('a full account hears to replace a note only while it can', { skip: SKIP }, async () => {
  const u = await person()
  const first = await save(u)
  const id = /Remembered (\S+)\./.exec(first.text)![1]
  try {
    sql(`update memory.plan set entries_total = 1 where id = 'free'`)
    await lapse()
    const full = await save(u)
    assert.match(full.text, /holds 1 note.*Replace one/)
    asksNothing(full.text, 'notes full')
    const http = await request('POST', `${memory.url}/entries`, { headers: bearer(u.oauth), body: note(`x ${nonce()}`) })
    refused(http, 402, /Replace one/, 'POST /entries')
    const replaced = await save(u, { supersedes: [id] })
    assert.ok(!JSON.parse(replaced.text).result.isError, `the advice works: ${replaced.text}`)
    use(u.id, 'remembers_month', 15)
    refused(await save(u), 402, /save again on/, 'full, with no writes left to replace with')
  } finally {
    sql(`update memory.plan set entries_total = 25 where id = 'free'`)
  }
})

test('/seats says open or full, and a person with no seat hears where they stand', { skip: SKIP }, async () => {
  const seats = async () => {
    const r = await request('GET', `${memory.url}/seats`)
    assert.equal(r.status, 200, r.text)
    return JSON.parse(r.text)
  }
  assert.deepEqual(await seats(), { seats: 'open' })
  try {
    freeSeats('(select count(*) from memory.free_seat where counted)')
    assert.deepEqual(await seats(), { seats: 'full' })
    const late = await person()
    for (const name of ['recall', 'remember', 'get_entry', 'list_quests', 'check_messages']) refused(await tool(late, name), 402, /no free accounts are open right now/, name)
    refused(await request('POST', `${memory.url}/devices/claim`, { headers: bearer(late.plain), body: { name: 'late' } }), 402, /no free accounts are open right now/, 'claim')
    refused(await request('POST', `${memory.url}/me/quests`, { headers: bearer(late.plain), body: {} }), 402, /no free accounts are open right now/, '/me/quests')
    // What the message says is there, is.
    assert.equal((await request('GET', `${memory.url}/me/entries`, { headers: bearer(late.plain) })).status, 200)
  } finally {
    freeSeats('100')
  }
  use(POOL, 'free_pool_micro_usd_month', 5_000_000)
  assert.deepEqual(await seats(), { seats: 'full' }, 'nobody gets a seat while the shared budget is spent')
  exec(`delete from memory.usage where owner_id = '${POOL}';`)
  sql(`insert into memory.setting (name, value) values ('free_open', 'off')`)
  assert.deepEqual(await seats(), { seats: 'full' }, 'or while the free plan is closed')
  sql(`delete from memory.setting where name = 'free_open'`)
})
