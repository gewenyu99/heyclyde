/**
 * Tier 3: R59 (#64, Clyde slice C12): per-owner metering, 2.3 x overage billing to Polar with hourly idempotency,
 * spend_limit_cents cutoff leaving /me reads open, past_due cutoff with 0 Polar events, and owner-prefixed Storage keys.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import {
  chargeFor, costOf, METERED_KINDS, PLANNED, PROVIDER_RATE,
} from '../../../memory/supabase/functions/memory/billing/cost.ts'
import { jwt } from './auth.ts'
import { bearer, nonce, note, filesSettled } from './bed.ts'
import { deliver, newPolarSecret, polarSubscription, putSecret, setSetting, signPolar, startFakeProviders } from './billing.ts'
import { exec, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

const TTL = 1500
let memory: RealMemory
let providers: Awaited<ReturnType<typeof startFakeProviders>>
let POLAR: string

before(async () => {
  if (SKIP) return
  providers = await startFakeProviders()
  memory = await startRealMemory({ MEMORY_ENTITLEMENT_TTL_MS: String(TTL), POLAR_API_URL: providers.url, RESEND_API_URL: providers.url }, { storage: true })
  POLAR = newPolarSecret()
  setSetting('open_signup', 'on')
  setSetting('checkout_open', 'on')
  setSetting('embed_budget_tokens', '1000000000')
  setSetting('judge_write_reserve_tokens', '1000000000')
  putSecret('polar_webhook_secret', POLAR)
  putSecret('polar_api_token', `test-polar-api-${nonce()}`)
  putSecret('resend_api_key', `test-resend-${nonce()}`)
})

after(async () => {
  await memory?.close()
  await providers?.close()
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lapse = () => sleep(TTL + 200)
const MONTH = `date_trunc('month', now() at time zone 'utc')::date`
const nextMonth = () => {
  const d = new Date()
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
}

type User = { id: string; email: string; oauth: string; plain: string }

function user(email = `r59-${nonce()}@example.com`): User {
  const id = randomUUID()
  return {
    id,
    email,
    oauth: jwt({ sub: id, email, client_id: 'claude-test', jti: randomUUID() }),
    plain: jwt({ sub: id, email, jti: randomUUID() }),
  }
}

async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  return await request('POST', `${memory.url}/mcp`, {
    headers: bearer(token),
    body: { jsonrpc: '2.0', id: 1, method, params },
    timeoutMs: 60_000,
  })
}

const tool = (token: string, name: string, args: Record<string, unknown>) => rpc(token, 'tools/call', { name, arguments: args })
const recall = (token: string) => tool(token, 'recall', { query: 'oolong temperature' })
const remember = (token: string, extra: Record<string, unknown> = {}) => tool(token, 'remember', note(`r59 ${nonce()}`, extra))
function assertRemembered(r: { status: number; text: string }) {
  assert.equal(r.status, 200, r.text)
  const out = JSON.parse(r.text).result
  assert.ok(out && !out.isError, r.text)
}

async function paid(): Promise<{ user: User; subId: string }> {
  const u = user()
  const subId = `sub_${nonce()}`
  assert.equal((await rpc(u.oauth, 'initialize', { protocolVersion: '2025-06-18' })).status, 200)
  const body = polarSubscription('subscription.active', { owner: u.id, id: subId })
  const r = await deliver(memory.url, '/billing/polar', body, signPolar(POLAR, body))
  assert.equal(r.status, 200, r.text)
  return { user: u, subId }
}

async function reportHour(hour: string) {
  const r = await request('POST', `${memory.url}/billing/usage/report`, {
    headers: bearer(memory.cronSecret),
    body: { hour },
    timeoutMs: 60_000,
  })
  assert.equal(r.status, 200, r.text)
  return JSON.parse(r.text)
}

test('every listed plan keeps its margin floor', { skip: SKIP }, () => {
  for (const kind of METERED_KINDS) {
    for (const cost of [1, 100, 100_000, 870_000]) {
      const charge = chargeFor(cost)
      const margin = (charge * (1 - PROVIDER_RATE) - cost) / charge
      assert.ok(margin >= 0.5, `${kind} cost ${cost}: margin ${margin} < 0.5`)
    }
  }
  type PlanRow = {
    id: string
    listed: boolean
    margin_floor: number | string
    price_micro_usd_month: number
    openai_tokens_month: number | null
    blob_bytes_total: number | null
    egress_bytes_month: number | null
  }
  const load = (): PlanRow[] => sql(`select id, listed, margin_floor, price_micro_usd_month, openai_tokens_month, blob_bytes_total, egress_bytes_month from memory.plan`)
    .map((p): PlanRow => ({
      id: String(p.id),
      listed: Boolean(p.listed),
      margin_floor: p.margin_floor,
      price_micro_usd_month: Number(p.price_micro_usd_month),
      openai_tokens_month: p.openai_tokens_month === null ? null : Number(p.openai_tokens_month),
      blob_bytes_total: p.blob_bytes_total === null ? null : Number(p.blob_bytes_total),
      egress_bytes_month: p.egress_bytes_month === null ? null : Number(p.egress_bytes_month),
    }))
  const assertListedKeepFloor = (rows: PlanRow[]) => {
    for (const p of rows.filter((r) => r.listed)) {
      const c = costOf(p, PLANNED)
      assert.ok(c.margin >= Number(p.margin_floor), `${p.id} margin ${c.margin} < floor ${p.margin_floor}`)
    }
  }
  const rows = load()
  assertListedKeepFloor(rows)
  const clyde = rows.find((r) => r.id === 'clyde')!
  const clydeCost = costOf(clyde, PLANNED)
  assert.ok(clydeCost.total <= 0.25 * 12.99, `clyde total ${clydeCost.total} > ${0.25 * 12.99}`)
  assert.ok(clydeCost.margin >= 0.75, `clyde margin ${clydeCost.margin} < 0.75`)

  try {
    sql(`update memory.plan set openai_tokens_month = 4000000 where id = 'clyde'`)
    const raised = load()
    assert.throws(() => assertListedKeepFloor(raised), /margin .* < floor/)
  } finally {
    sql(`update memory.plan set openai_tokens_month = 1500000 where id = 'clyde'`)
  }
})

test('overage at 2.3 times cost', { skip: SKIP }, async () => {
  const { user: u } = await paid()
  try {
    // Owner starts at $0.50 (500,000 micro-USD) of AI spend, settled in an earlier hour.
    // R16's near-duplicate check embeds on remember. Its tokens report 0 here, so the amounts are the judge's alone.
    memory.openai.options.embedTokens = 0
    memory.openai.options.tokens = 5_000_000
    assertRemembered(await remember(u.oauth))
    await reportHour('2026-11-18T01')

    const from = providers.calls.length
    // Then spends $0.10 (100,000 micro-USD) more on AI.
    memory.openai.options.tokens = 1_000_000
    assertRemembered(await remember(u.oauth))
    await reportHour('2026-11-18T02')

    const sent = providers.calls
      .slice(from)
      .filter((c) => c.path === '/v1/events/ingest')
      .flatMap((c) => (c.body?.events ?? []) as Record<string, any>[])
      .filter((e) => e.external_customer_id === u.id)
    assert.equal(sent.length, 1, JSON.stringify(sent))
    assert.equal(sent[0].metadata?.kind, 'ai')
    assert.equal(sent[0].metadata?.amount, 230_000)
  } finally {
    memory.openai.options.tokens = undefined
    memory.openai.options.embedTokens = undefined
  }
})

test('ingest is idempotent', { skip: SKIP }, async () => {
  const { user: u } = await paid()
  try {
    // R16's near-duplicate check embeds on remember. Its tokens report 0 here, so the amounts are the judge's alone.
    memory.openai.options.embedTokens = 0
    memory.openai.options.tokens = 5_000_000
    assertRemembered(await remember(u.oauth))
    await reportHour('2026-11-18T03')

    memory.openai.options.tokens = 1_000_000
    assertRemembered(await remember(u.oauth))
    await reportHour('2026-11-18T04')
    await reportHour('2026-11-18T04')

    const held = [...providers.events.values()].filter(
      (e) => e.external_customer_id === u.id && e.metadata?.kind === 'ai' && e.metadata?.hour === '2026-11-18T04',
    )
    assert.equal(held.length, 1, JSON.stringify(held))
    assert.equal(held[0].metadata?.amount, 230_000)
  } finally {
    memory.openai.options.tokens = undefined
    memory.openai.options.embedTokens = undefined
  }
})

test('the spend limit stops metered calls', { skip: SKIP }, async () => {
  const { user: u } = await paid()
  try {
    sql(`update memory.entitlement set spend_limit_cents = 100 where owner_id = '${u.id}'`)
    await lapse()

    // $0.635 total AI cost ($0.44 overage cost -> $1.012 billed at 2.3x >= $1.00).
    memory.openai.options.tokens = 6_350_000
    assertRemembered(await remember(u.oauth))
    await reportHour('2026-11-18T05')

    memory.openai.options.tokens = 100
    const blocked = await remember(u.oauth)
    assert.equal(blocked.status, 429, blocked.text)
    assert.match(blocked.text, /spend limit/i)
    assert.ok(blocked.text.includes(nextMonth()), blocked.text)

    const entries = await request('GET', `${memory.url}/me/entries`, { headers: bearer(u.plain), timeoutMs: 30_000 })
    assert.equal(entries.status, 200, entries.text)
  } finally {
    memory.openai.options.tokens = undefined
    memory.openai.options.embedTokens = undefined
  }
})

test('no overage while past due', { skip: SKIP }, async () => {
  const { user: u, subId } = await paid()
  const hookBody = polarSubscription('subscription.past_due', { owner: u.id, id: subId, status: 'past_due' })
  assert.equal((await deliver(memory.url, '/billing/polar', hookBody, signPolar(POLAR, hookBody))).status, 200)
  assert.equal(sql(`select state from memory.entitlement where owner_id = '${u.id}'`)[0]?.state, 'past_due')

  sql(`insert into memory.usage (owner_id, period, kind, amount, quantity, cost_micro_usd)
    values
      ('${u.id}', ${MONTH}, 'openai_tokens_month', 1500000, 1500000, 195000),
      ('${u.id}', ${MONTH}, 'ai', 200000, 1500000, 200000)
    on conflict (owner_id, period, kind) do update set
      amount = excluded.amount, quantity = excluded.quantity, cost_micro_usd = excluded.cost_micro_usd`)

  const from = providers.calls.length
  const r = await recall(u.oauth)
  assert.equal(r.status, 429, r.text)

  await reportHour('2026-11-18T06')
  const eventsForOwner = providers.calls
    .slice(from)
    .filter((c) => c.path === '/v1/events/ingest')
    .flatMap((c) => (c.body?.events ?? []) as Record<string, any>[])
    .filter((e) => e.external_customer_id === u.id)
  assert.equal(eventsForOwner.length, 0, JSON.stringify(eventsForOwner))
})

test('blobs live under the owner', { skip: SKIP }, async () => {
  const { user: a } = await paid()
  const png = randomBytes(512)
  const sha = createHash('sha256').update(png).digest('hex')
  const r = await remember(a.oauth, {
    artifacts: [{ name: 'owner-shot.png', kind: 'image', media_type: 'image/png', base64: png.toString('base64') }],
  })
  assert.equal(r.status, 200, r.text)
  const out = JSON.parse(r.text).result
  assert.ok(!out.isError, r.text)

  await filesSettled()
  const objects = sql(`select name from storage.objects where bucket_id = 'memory-blobs' and name like '%/${sha}'`)
  assert.equal(objects.length, 1, JSON.stringify(objects))
  assert.ok(String(objects[0].name).startsWith(`${a.id}/`), `expected ${a.id}/..., got ${objects[0].name}`)
})

test('lapsed accounts after 90 days', { skip: SKIP }, async () => {
  const { user: old } = await paid()
  const { user: fresh } = await paid()
  for (const [u, sub] of [[old, `sub_old_${nonce()}`], [fresh, `sub_fresh_${nonce()}`]] as const) {
    const hookBody = polarSubscription('subscription.revoked', { owner: u.id, id: sub, status: 'canceled' })
    assert.equal((await deliver(memory.url, '/billing/polar', hookBody, signPolar(POLAR, hookBody))).status, 200)
    exec(`insert into memory.entry (owner_id, id, pattern, kind, title, body, authority, scope, evidence)
      values ('${u.id}', 'lapse-note-${nonce()}', 'observations', 'observation', 'Lapse note', 'Hold on.', 'observed', 'global', 'Test.');`)
  }
  const runLapse = async () => {
    const r = await request('POST', `${memory.url}/billing/lapse`, { headers: bearer(memory.cronSecret), body: {}, timeoutMs: 30_000 })
    assert.equal(r.status, 200, r.text)
    return JSON.parse(r.text)
  }

  // Day 60 for old, day 59 for fresh -> day-60 warning only for old.
  exec(`update memory.entitlement set lapsed_at = now() - interval '60 days', lapse_emails_sent = '{}' where owner_id = '${old.id}';
    update memory.entitlement set lapsed_at = now() - interval '59 days', lapse_emails_sent = '{}' where owner_id = '${fresh.id}';`)
  await runLapse()
  assert.equal(providers.emails.filter((e) => e.to.includes(old.email)).length, 1)
  assert.equal(providers.emails.filter((e) => e.to.includes(fresh.email)).length, 0)
  // Idempotent on re-run within same stage.
  await runLapse()
  assert.equal(providers.emails.filter((e) => e.to.includes(old.email)).length, 1)

  // Day 83 for old, still day 59 for fresh -> day-83 warning for old.
  exec(`update memory.entitlement set lapsed_at = now() - interval '83 days' where owner_id = '${old.id}';`)
  await runLapse()
  assert.equal(providers.emails.filter((e) => e.to.includes(old.email)).length, 2)
  assert.equal(providers.emails.filter((e) => e.to.includes(fresh.email)).length, 0)
  assert.equal(sql(`select count(*)::int as n from memory.account where owner_id = '${old.id}'`)[0].n, 1)

  // Day 91 for old, still day 59 for fresh -> old deleted, fresh kept.
  exec(`update memory.entitlement set lapsed_at = now() - interval '91 days' where owner_id = '${old.id}';`)
  await runLapse()
  assert.equal(providers.emails.filter((e) => e.to.includes(old.email)).length, 2)
  assert.equal(sql(`select count(*)::int as n from memory.account where owner_id = '${old.id}'`)[0].n, 0)
  assert.equal(sql(`select count(*)::int as n from memory.entry where owner_id = '${old.id}'`)[0].n, 0)
  assert.equal(sql(`select count(*)::int as n from memory.entitlement where owner_id = '${old.id}'`)[0].n, 0)
  assert.equal(sql(`select count(*)::int as n from memory.account where owner_id = '${fresh.id}'`)[0].n, 1)
  assert.equal(sql(`select count(*)::int as n from memory.entry where owner_id = '${fresh.id}'`)[0].n, 1)
})

test('someone back on a free seat is never warned or deleted for an old subscription', { skip: SKIP }, async () => {
  const { user: u, subId } = await paid()
  const over = polarSubscription('subscription.revoked', { owner: u.id, id: subId, status: 'canceled' })
  assert.equal((await deliver(memory.url, '/billing/polar', over, signPolar(POLAR, over))).status, 200)
  exec(`update memory.account set free_slot = true where owner_id = '${u.id}';`)
  for (const [days, sent] of [[60, '{}'], [83, '{60}'], [91, '{60,83}']] as const) {
    exec(`update memory.entitlement set lapsed_at = now() - interval '${days} days', lapse_emails_sent = '${sent}' where owner_id = '${u.id}';`)
    const r = await request('POST', `${memory.url}/billing/lapse`, { headers: bearer(memory.cronSecret), body: {}, timeoutMs: 30_000 })
    assert.equal(r.status, 200, r.text)
  }
  assert.equal(providers.emails.filter((e) => e.to.includes(u.email)).length, 0)
  assert.equal(sql(`select count(*)::int as n from memory.account where owner_id = '${u.id}'`)[0].n, 1)
})

const cancels = (subId: string) => providers.calls.filter((c) => c.method === 'DELETE' && c.path.includes(subId)).length
const wanted = (subId: string) => sql(`select count(*)::int as n from memory.billing_action where action = 'cancel_wanted' and target = '${subId}'`)[0].n
const invite = () => {
  const code = `invite-${nonce()}`
  exec(`insert into memory.invite (code) values ('${code}');`)
  return code
}
const redeeming = (u: User, body: object) => request('POST', `${memory.url}/me/invite/redeem`, { headers: bearer(u.plain), body, timeoutMs: 30_000 })
const redeem = async (u: User) => {
  const r = await redeeming(u, { code: invite(), end_paid_plan: true })
  assert.equal(r.status, 200, r.text)
}
const hourly = async () => assert.equal((await request('POST', `${memory.url}/billing/guard`, { headers: bearer(memory.cronSecret), body: {}, timeoutMs: 30_000 })).status, 200)

test('an invite asks before it ends a paid plan, and changes nothing until then', { skip: SKIP }, async () => {
  const { user: u, subId } = await paid(), code = invite()
  const state = () => [sql(`select provider, plan, state, subscription_id from memory.entitlement where owner_id = '${u.id}'`)[0],
    sql(`select uses from memory.invite where code = '${code}'`)[0].uses, sql(`select count(*)::int as n from memory.invite_redemption where code = '${code}'`)[0].n,
    cancels(subId), wanted(subId)]
  const was = state()
  // A page from before the question sends only the code. Anything but a plain yes is no answer either.
  for (const body of [{ code }, { code, end_paid_plan: 'true' }, { code, end_paid_plan: false }]) {
    const asked = await redeeming(u, body)
    assert.equal(asked.status, 409, asked.text)
    const said = JSON.parse(asked.text)
    assert.equal(said.state, 'ends_paid_plan')
    assert.match(said.error, /would end your .+ plan, so nothing has changed yet/)
    assert.deepEqual(state(), was)
  }
  // A plan cancelled for the end of its month is still theirs until then. An invite that can't be used says so first.
  exec(`update memory.entitlement set cancel_at_period_end = true, current_period_end = now() + interval '9 days' where owner_id = '${u.id}';`)
  assert.equal((await redeeming(u, { code })).status, 409)
  exec(`update memory.entitlement set cancel_at_period_end = false where owner_id = '${u.id}';`)
  assert.equal((await redeeming(u, { code: 'no-such-invite' })).status, 404)
  const yes = await redeeming(u, { code, end_paid_plan: true })
  assert.equal(yes.status, 200, yes.text)
  assert.deepEqual([cancels(subId), wanted(subId), state()[0].provider, state()[1]], [1, 0, 'invite', 1])
  // Sent again it's done already, and moving from one invite to another ends no paid plan.
  assert.equal(JSON.parse((await redeeming(u, { code })).text).already, true)
  assert.equal((await redeeming(u, { code: invite() })).status, 200)
})

test('redeeming an invite ends the paid subscription, and what the provider says of it later leaves the invite alone', { skip: SKIP }, async () => {
  const { user: u, subId } = await paid()
  await redeem(u)
  assert.deepEqual([cancels(subId), wanted(subId)], [1, 0])
  const over = polarSubscription('subscription.revoked', { owner: u.id, id: subId, status: 'canceled' })
  assert.equal((await deliver(memory.url, '/billing/polar', over, signPolar(POLAR, over))).status, 200)
  const ent = () => sql(`select provider, plan, state from memory.entitlement where owner_id = '${u.id}'`)[0]
  assert.deepEqual(ent(), { provider: 'invite', plan: 'partner', state: 'comp' })
  // A subscription they start afterwards counts as ever.
  const again = polarSubscription('subscription.active', { owner: u.id, id: `sub_${nonce()}` })
  assert.equal((await deliver(memory.url, '/billing/polar', again, signPolar(POLAR, again))).status, 200)
  assert.deepEqual([ent().provider, ent().state], ['polar', 'paid'])
})

test('a provider that does not answer is asked again until the subscription has ended', { skip: SKIP }, async () => {
  const { user: invited, subId: a } = await paid()
  const { user: leaving, subId: b } = await paid()
  providers.state.failing = true
  try {
    await redeem(invited)
    const gone = await request('DELETE', `${memory.url}/me`, { headers: bearer(leaving.plain), timeoutMs: 30_000 })
    assert.equal(gone.status, 200, gone.text)
    assert.equal(sql(`select count(*)::int as n from memory.account where owner_id = '${leaving.id}'`)[0].n, 0)
    await hourly()
    assert.deepEqual([wanted(a), wanted(b)], [1, 1])
  } finally {
    providers.state.failing = false
  }
  await hourly()
  assert.deepEqual([wanted(a), wanted(b)], [0, 0])
  const asked = [cancels(a), cancels(b)]
  await hourly()
  assert.deepEqual([cancels(a), cancels(b)], asked, 'one that ended is not asked about again')
})

test('deleting an account ends a subscription an earlier invite left running', { skip: SKIP }, async () => {
  const { user: u, subId } = await paid()
  exec(`update memory.entitlement set provider = 'invite', plan = 'partner', state = 'comp' where owner_id = '${u.id}';`)
  assert.equal((await request('DELETE', `${memory.url}/me`, { headers: bearer(u.plain), timeoutMs: 30_000 })).status, 200)
  assert.deepEqual([cancels(subId), wanted(subId)], [1, 0])
})

test('starter upgrades in-place to clyde through POST /me/billing/upgrade', { skip: SKIP }, async () => {
  sql(`update memory.plan set product_ids = '{"polar": "prod_starter_test"}' where id = 'starter';
    update memory.plan set product_ids = '{"polar": "prod_test"}' where id = 'clyde';`)
  const u = user()
  const subId = `sub_up_${nonce()}`
  assert.equal((await rpc(u.oauth, 'initialize', { protocolVersion: '2025-06-18' })).status, 200)
  const body = polarSubscription('subscription.active', { owner: u.id, id: subId, productId: 'prod_starter_test' })
  assert.equal((await deliver(memory.url, '/billing/polar', body, signPolar(POLAR, body))).status, 200)
  assert.equal(sql(`select plan from memory.entitlement where owner_id = '${u.id}'`)[0]?.plan, 'starter')

  providers.state.failing = true
  try {
    const failUp = await request('POST', `${memory.url}/me/billing/upgrade`, {
      headers: bearer(u.plain),
      body: { plan: 'clyde' },
      timeoutMs: 30_000,
    })
    assert.equal(failUp.status, 502, failUp.text)
    assert.equal(sql(`select plan from memory.entitlement where owner_id = '${u.id}'`)[0]?.plan, 'starter')
  } finally {
    providers.state.failing = false
  }

  const from = providers.calls.length
  const up = await request('POST', `${memory.url}/me/billing/upgrade`, {
    headers: bearer(u.plain),
    body: { plan: 'clyde' },
    timeoutMs: 30_000,
  })
  assert.equal(up.status, 200, up.text)
  assert.deepEqual(JSON.parse(up.text), { plan: 'clyde', upgraded: true })
  const patches = providers.calls.slice(from).filter((c) => c.method === 'PATCH' && c.path === `/v1/subscriptions/${subId}`)
  assert.equal(patches.length, 1, JSON.stringify(providers.calls.slice(from)))
  assert.equal(patches[0].body.product_id, 'prod_test')
  assert.equal(patches[0].body.proration_behavior, 'invoice')
  assert.equal(sql(`select plan from memory.entitlement where owner_id = '${u.id}'`)[0]?.plan, 'clyde')
  assert.equal(sql(`select count(*)::int as n from memory.admin_audit where action = 'billing.upgrade' and target = 'owner:${u.id}'`)[0].n, 1)
  // Already on clyde: 400 (cannot upgrade to same or lower tier).
  const again = await request('POST', `${memory.url}/me/billing/upgrade`, {
    headers: bearer(u.plain),
    body: { plan: 'clyde' },
    timeoutMs: 30_000,
  })
  assert.equal(again.status, 400, again.text)
})
