/**
 * Tier 3: R90 (#95), only what a person saves may grow. Against the real memory function with sign-up open. Every log and cache
 * expires (memory.purge_logs(), daily), hook events are capped per plan by bytes, shadows run for Wen alone, the shared AI
 * budgets hold only the spend no plan bounds, and the free tier is 100 seats that can use what the plan promises.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, bedFor, idOf, marker, nonce, note, sha256 } from './bed.ts'
import { setSetting } from './billing.ts'
import { apply, exec, seatsForAll, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'
import { WEN_ID } from './tenants.ts'

const MIGRATION = '20261224000000_bounded_logs_r90.sql'
const SMALL_LOGS = '20261224010000_small_logs_r90.sql'
const TTL = 1500
let memory: RealMemory
let bed: ReturnType<typeof bedFor>

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({ MEMORY_ENTITLEMENT_TTL_MS: String(TTL) })
  bed = bedFor(memory)
  setSetting('open_signup', 'on')
})

after(async () => {
  await memory?.close()
})

const lapse = () => new Promise((r) => setTimeout(r, TTL + 200))
const count = (table: string, where: string) => Number(sql(`select count(*)::int as n from memory.${table} where ${where}`)[0].n)
const purged = () => sql('select memory.purge_logs() as r')[0].r

type Owner = { id: string; token: string }
/** A confirmed account on the free plan, with one computer. */
function freeOwner(): Owner {
  const id = randomUUID(), token = `device-${nonce()}${nonce()}`
  exec(`insert into memory.account (owner_id, email, email_confirmed, free_slot) values ('${id}', 'b-${nonce()}@example.com', true, true);
    insert into memory.device (name, token_sha256, owner_id) values ('box-${nonce()}', '${sha256(token)}', '${id}');`)
  return { id, token }
}

/** One event, one confidence_log row and one learned recall, all this many days old. */
function aged(owner: string, days: number): string {
  const rid = randomUUID(), at = `now() - interval '${days} days'`
  exec(`insert into memory.event (owner_id, event, payload, received_at) values ('${owner}', 'UserPromptSubmit', '{"aged": ${days}}', ${at});
    insert into memory.confidence_log (owner_id, target, reason, at) values ('${owner}', 'entry:aged-${days}', 'aged', ${at});
    insert into memory.retrieval (owner_id, id, arm, query, candidates, delivered, rejected, packet, context, created_at, learned_at)
      values ('${owner}', '${rid}', 'hybrid', 'aged ${days}', '[{"id": "x"}]', '["x"]', '[{"id": "y"}]', 'the packet',
        '{"filter": {"category": "tea"}, "frontier": [1]}', ${at}, ${at});`)
  return rid
}
const recallRow = (id: string) => sql(`select query, delivered, candidates, rejected, packet, context from memory.retrieval where id = '${id}'`)[0]

test('R90: plan rows', { skip: SKIP }, () => {
  const rows = Object.fromEntries(sql('select id, log_days, hook_bytes_month from memory.plan').map((r) => [r.id, [r.log_days, r.hook_bytes_month === null ? null : Number(r.hook_bytes_month)]]))
  assert.deepEqual(rows, { free: [7, 10_000_000], starter: [30, 100_000_000], clyde: [30, 500_000_000], owner: [180, null], partner: [180, null] })
})

test("R90: each plan's log window", { skip: SKIP }, () => {
  const free = freeOwner().id
  const [old, recent, wens] = [aged(free, 8), aged(free, 6), aged(WEN_ID, 8)]
  const before = recallRow(wens)
  purged()
  assert.equal(count('event', `owner_id = '${free}' and payload->>'aged' = '8'`), 0)
  assert.equal(count('confidence_log', `owner_id = '${free}' and target = 'entry:aged-8'`), 0)
  assert.deepEqual(recallRow(old), { query: 'aged 8', delivered: ['x'], candidates: [], rejected: [], packet: null, context: { filter: { category: 'tea' } } })
  assert.equal(count('event', `owner_id = '${free}' and payload->>'aged' = '6'`), 1)
  assert.equal(count('confidence_log', `owner_id = '${free}' and target = 'entry:aged-6'`), 1)
  assert.equal(recallRow(recent).packet, 'the packet')
  assert.equal(count('event', `owner_id = '${WEN_ID}' and payload->>'aged' = '8'`), 1)
  assert.equal(count('confidence_log', `owner_id = '${WEN_ID}' and target = 'entry:aged-8'`), 1)
  assert.deepEqual(recallRow(wens), before)
})

test('R90: nothing outlives 180 days', { skip: SKIP }, () => {
  // An owner with no account has no plan to read a window from.
  const nobody = randomUUID()
  for (const [o, d] of [[WEN_ID, 181], [WEN_ID, 179], [nobody, 181], [nobody, 179]] as const) {
    exec(`insert into memory.event (owner_id, event, payload, received_at) values ('${o}', 'UserPromptSubmit', '{"edge": ${d}}', now() - interval '${d} days');`)
  }
  purged()
  assert.deepEqual(sql(`select payload->>'edge' as d, count(*)::int as n from memory.event where payload ? 'edge' group by 1`), [{ d: '179', n: 2 }])
})

test('R90: the judge cache expires in 14 days', { skip: SKIP }, () => {
  for (const d of [13, 15]) {
    exec(`insert into memory.judge_cache (query_sha, entry_id, content_sha, judge_version, p, created_at)
      values ('aged-${d}', 'tea-zh', 'c', 'v', 0.5, now() - interval '${d} days');`)
  }
  purged()
  assert.deepEqual(sql(`select query_sha from memory.judge_cache where query_sha like 'aged-%'`).map((r) => r.query_sha), ['aged-13'])
})

test('R90: session names, wrong-token counts and sign-up tries expire', { skip: SKIP }, () => {
  const old = `old-${nonce()}`, used = `used-${nonce()}`, fresh = `new-${nonce()}`, who = `203.0.113.${1 + Math.floor(Math.random() * 250)}`
  exec(`insert into memory.mcp_client (owner_id, session_id, client, created_at) values
      ('${WEN_ID}', '${old}', 'claude', now() - interval '91 days'), ('${WEN_ID}', '${used}', 'claude', now() - interval '91 days'),
      ('${WEN_ID}', '${fresh}', 'claude', now() - interval '89 days');
    insert into memory.mcp_session (owner_id, id, arm) values ('${WEN_ID}', '${used}', 'hybrid');
    insert into memory.retrieval (owner_id, id, mcp_session, arm, query) values ('${WEN_ID}', gen_random_uuid(), '${used}', 'hybrid', 'still in use');
    insert into memory.auth_miss (kind, client, misses, last_miss) values
      ('agent', '${who}', 3, now() - interval '25 hours'), ('admin', '${who}', 3, now() - interval '1 hour');
    insert into memory.signup_attempt (client, email, at) values ('${who}', '${old}@example.com', now() - interval '25 hours'), ('${who}', '${fresh}@example.com', now());`)
  sql('select memory.purge_small_logs()')
  assert.deepEqual(sql(`select session_id from memory.mcp_client where session_id in ('${old}', '${used}', '${fresh}') order by 1`).map((r) => r.session_id), [fresh, used].sort())
  assert.deepEqual(sql(`select kind from memory.auth_miss where client = '${who}'`).map((r) => r.kind), ['admin'])
  assert.deepEqual(sql(`select email from memory.signup_attempt where client = '${who}'`).map((r) => r.email), [`${fresh}@example.com`])
})

test('R90: one retention job', { skip: SKIP }, () => {
  apply(MIGRATION)
  apply(SMALL_LOGS)
  try {
    const jobs = sql(`select schedule, command from cron.job where command ~ 'purge_logs|purge_events|variant_retention'`)
    assert.equal(jobs.length, 1, JSON.stringify(jobs))
    assert.match(jobs[0].schedule, /^\d+ \d+ \* \* \*$/)
    assert.match(jobs[0].command, /memory\.purge_logs\(\)/)
    assert.match(jobs[0].command, /memory\.purge_small_logs\(\)/)
  } finally {
    sql(`select cron.unschedule('memory-log-retention')`)
    // That migration's number, from before the launch's 10.
    sql(`update memory.plan set seats = 10 where id = 'free'`)
  }
})

test('R90: hooks past the cap store nothing and break nothing', { skip: SKIP }, async () => {
  const o = freeOwner()
  sql(`update memory.plan set hook_bytes_month = 1000 where id = 'free'`)
  try {
    await lapse()
    const hook = (event: string, body: unknown) =>
      request('POST', `${memory.url}/hooks/${event}?agent=claude`, { headers: bearer(o.token), body, timeoutMs: 30_000 })
    for (let i = 0; i < 3; i++) {
      const r = await hook('UserPromptSubmit', { session_id: `s-${i}`, prompt: 'word '.repeat(112) })
      assert.equal(r.status, 200, r.text)
    }
    assert.equal(count('event', `owner_id = '${o.id}'`), 1)
    // The board still answers a session that starts with the month's bytes gone.
    const start = await hook('SessionStart', { session_id: 's-late', source: 'startup', cwd: '/x'.repeat(300) })
    assert.equal(start.status, 200, start.text)
    assert.equal(count('event', `owner_id = '${o.id}'`), 1)
  } finally {
    sql(`update memory.plan set hook_bytes_month = 10000000 where id = 'free'`)
    await lapse()
  }
})

test('R90: shadows run for Wen alone', { skip: SKIP }, async () => {
  const admin = (method: string, path: string, body: unknown) =>
    request(method, `${memory.url}/api/v1${path}`, { headers: bearer(memory.adminToken), body, timeoutMs: 30_000 })
  assert.equal((await admin('POST', '/param-sets', { id: 'hybrid.bounded', parent: 'hybrid.v1', params: { filterK: 20 }, note: 'R90' })).status, 201)
  assert.equal((await admin('PUT', '/allocation', {
    by: 'wen',
    rows: sql('select id from memory.param_set').map(({ id }) => id === 'hybrid.v1' ? { param_set: id, role: 'default', weight: 1000 }
      : id === 'hybrid.bounded' ? { param_set: id, role: 'shadow', weight: 0 } : { param_set: id, role: 'off', weight: 0 }),
  })).status, 200)
  const o = freeOwner(), theirs = await bed.mcp(o.token), word = marker()
  assert.match((await theirs.tool('remember', note(`Theirs ${word}`, { body: `The ${word} rule.` }))).text, /^Remembered/)
  const before = count('judge_cache', 'true'), from = memory.openai.calls.length
  assert.ok((await theirs.tool('recall', { query: `${word} rule` })).text.includes(word))
  // Wen's recall, made after, has its shadow row; by then a shadow of theirs would have been written too.
  await (await bed.mcp()).tool('recall', { query: 'oolong temperature' })
  for (let i = 0; i < 100 && !count('shadow_retrieval', `owner_id = '${WEN_ID}'`); i++) await new Promise((r) => setTimeout(r, 100))
  assert.equal(count('shadow_retrieval', `owner_id = '${WEN_ID}'`), 1)
  assert.equal(count('shadow_retrieval', `owner_id = '${o.id}'`), 0)
  assert.equal(count('judge_cache', `owner_id = '${o.id}'`), 0)
  assert.ok(count('judge_cache', 'true') > before)
  const shadow = memory.openai.calls.slice(from).filter((c) => c.headers['x-memory-purpose'] === 'shadow')
  assert.ok(shadow.every((c) => !JSON.stringify(c.body).includes(word)), 'no shadow call carries their note')
})

test('R90: the free plan can use what it promises, inside the pool', { skip: SKIP }, () => {
  const [p] = sql(`select recalls_month, remembers_month, openai_tokens_month, seats, pool_spend_cap_micro_usd_month as pool from memory.plan where id = 'free'`)
  const tokens = Number(p.openai_tokens_month)
  assert.ok(p.recalls_month * 5000 + p.remembers_month * 1000 <= tokens, `${tokens} tokens`)
  // $0.15 a million tokens is 0.15 micro-USD each.
  assert.ok(p.seats * tokens * 0.15 <= Number(p.pool), `${p.seats} seats × ${tokens} tokens against ${p.pool}`)
})

test('R90: 100 free seats', { skip: SKIP }, async () => {
  // The launch has 10 seats (seats.test.ts). This is the row raised to 100.
  seatsForAll(100)
  exec(`update memory.account set free_slot = false; delete from memory.free_seat; delete from memory.entitlement where state in ('paid', 'past_due');`)
  const ids = Array.from({ length: 101 }, () => randomUUID())
  exec(`insert into memory.account (owner_id, email, email_confirmed) values ${ids.map((id) => `('${id}', 'seat-${nonce()}@example.com', true)`).join(', ')};`)
  const got = sql(`select memory.claim_free_seat(o) as seat from unnest(array[${ids.map((i) => `'${i}'`).join(',')}]::uuid[]) o`)
  assert.equal(got.filter((r) => r.seat).length, 100)
  assert.equal(count('account', 'free_slot'), 100)
  // And through a sign-in: the next person gets none.
  const late = randomUUID()
  const r = await request('POST', `${memory.url}/mcp`, {
    headers: bearer(jwt({ sub: late, email: `late-${nonce()}@example.com`, client_id: 'claude-test', jti: randomUUID() })), timeoutMs: 60_000,
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-ai' } } },
  })
  assert.equal(r.status, 200, r.text)
  assert.equal(count('account', `owner_id = '${late}' and not free_slot`), 1)
})

test("R90: one account's spend never stops another's", { skip: SKIP }, async () => {
  const month = `date_trunc('month', now())::date`
  exec(`insert into memory.openai_usage (month, kind, tokens) values (${month}, 'judge_recall', 1000000000), (${month}, 'judge_write', 1000000000)
    on conflict (month, kind) do update set tokens = excluded.tokens;`)
  const spent = () => JSON.stringify(sql('select kind, tokens from memory.openai_usage order by kind'))
  try {
    const before = spent(), o = freeOwner(), theirs = await bed.mcp(o.token), word = marker()
    const kept = await theirs.tool('remember', note(`Mine ${word}`, { body: `The ${word} plan.` }))
    assert.match(kept.text, /^Remembered/, kept.text)
    const found = await theirs.tool('recall', { query: `${word} plan` })
    assert.ok(found.text.includes(idOf(kept.text)), found.text)
    assert.ok(!/Degraded/i.test(found.text), found.text)
    assert.equal(spent(), before, 'their tokens are on their own counter')
    assert.ok(count('usage', `owner_id = '${o.id}' and kind = 'openai_tokens_month' and amount > 0`) === 1)
    assert.match((await (await bed.mcp()).tool('recall', { query: 'oolong temperature' })).text, /Degraded/i)
  } finally {
    exec('delete from memory.openai_usage;')
  }
})

test('R90: the guard counts what customers use', { skip: SKIP }, () => {
  const o = freeOwner(), reading = () => sql('select memory.cost_reading() as r')[0].r
  const before = reading()
  exec(`insert into memory.usage (owner_id, period, kind, amount, quantity) values
      ('${o.id}', date_trunc('month', now() at time zone 'utc')::date, 'requests', 5, 5),
      ('${o.id}', date_trunc('month', now() at time zone 'utc')::date, 'egress_bytes', 1000, 1000);
    insert into memory.event (owner_id, event, payload) select '${o.id}', 'Stop', '{}' from generate_series(1, 3);
    insert into memory.event (owner_id, event, payload) values ('${WEN_ID}', 'Stop', '{}');`)
  const now = reading()
  // 5 metered requests, and Wen's 1 event. The customer's 3 events are among the 5.
  assert.equal(now.invocations - before.invocations, 6)
  assert.equal(now.egress_bytes - before.egress_bytes, 1000)
})
