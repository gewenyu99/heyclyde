/**
 * Tier 3: what the hourly guard (POST /billing/guard) tells Wen's agent clyde, read the way clyde reads it, with
 * check_messages: free seats taken, the last one gone, the day's sign-up emails run out, and free closed over cost. Each is
 * told once, with counts and no addresses. No alert that fails keeps free open. The guard also sweeps what a request under way
 * wrote for an account after its deletion, and clears deleted_account rows over a day old once their sweep worked.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, bedFor } from './bed.ts'
import { exec, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'
import { countsBy, OWNED_TABLES, seedEveryTable, WEN_ID } from './tenants.ts'

let memory: RealMemory
let clyde: Awaited<ReturnType<ReturnType<typeof bedFor>['mcp']>>['tool']

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({}, { storage: true })
  clyde = (await bedFor(memory).mcp(memory.token, 'clyde-app')).tool
  const r = await clyde('register_agent', { name: 'clyde', context: 'personal', surface: 'claude-code', description: "Reads Clyde's own alerts." })
  assert.equal(r.error, false, r.text)
})

after(async () => {
  await memory?.close()
})

/** Three of ten seats given, no emails sent, free open, and a guard that has seen it. */
beforeEach(async () => {
  if (SKIP) return
  exec(`delete from memory.free_seat; delete from memory.signup_attempt; delete from memory.signup_count;
    delete from memory.setting where name in ('cost_guard', 'cost_guard_closure', 'cost_guard_quotas', 'free_open', 'new_email_daily_max');
    update memory.plan set seats = 10, free_per_paid_n = null, free_per_paid_m = null where id = 'free';`)
  give(3)
  await guard()
  await inbox()
})

const post = () => request('POST', `${memory.url}/billing/guard`, { headers: bearer(memory.cronSecret), timeoutMs: 60_000 })
async function guard() {
  const r = await post()
  assert.equal(r.status, 200, r.text)
  return JSON.parse(r.text)
}

/** What clyde's check_messages lists from memory, acknowledged so the next look shows only what's new. */
async function inbox(): Promise<string[]> {
  const { text } = await clyde('check_messages', {})
  const lines = [...text.matchAll(/^- #(\d+) from memory to \S+ at .*? UTC: (.*)$/gm)]
  if (lines.length) await clyde('ack_messages', { ids: lines.map((l) => Number(l[1])) })
  for (const [, , body] of lines) assert.doesNotMatch(body, /@|example|person-|client-/, 'an alert names nobody')
  return lines.map((l) => l[2])
}

const give = (n: number) => exec(`insert into memory.free_seat (person) select 'person-' || gen_random_uuid() from generate_series(1, ${n});`)
/** Asks sign-up for n emails to n new people, as oauth.ts does. Any past the limit is refused, and counted as refused. */
const send = (n: number, limit: number) => exec(`select memory.reserve_email('client-' || gen_random_uuid(), gen_random_uuid() || '@example.com',
  'email', true, true, 5, 5, ${limit}) from generate_series(1, ${n});`)
const yesterday = () => exec(`update memory.signup_count set day = day - 1;
  update memory.setting set value = jsonb_set(value::jsonb, '{emails_told,day}', to_jsonb(((now() at time zone 'utc')::date - 1)::text))::text where name = 'cost_guard';`)

test('clyde hears that seats were taken, once', { skip: SKIP }, async () => {
  give(2)
  await guard()
  assert.deepEqual(await inbox(), ['5 of 10 free seats taken (+2 since the last check).'])
  await guard()
  assert.deepEqual(await inbox(), [])
})

test('clyde hears once that the last seat is gone, in one message', { skip: SKIP }, async () => {
  give(6)
  await guard()
  assert.deepEqual(await inbox(), ['9 of 10 free seats taken (+6 since the last check).'])
  give(1)
  await guard()
  assert.deepEqual(await inbox(), ['All 10 free seats are now taken (+1 since the last check). New sign-ups get no free seat.'])
  await guard()
  await guard()
  assert.deepEqual(await inbox(), [])
})

test("the installer's share of the day's emails running out isn't all of them running out", { skip: SKIP }, async () => {
  send(19, 20)
  await guard()
  assert.deepEqual(await inbox(), [])
  // One more goes out and the next is refused.
  send(2, 20)
  await guard()
  const [said, ...more] = await inbox()
  assert.deepEqual(more, [])
  assert.match(said, /^New-user sign-up emails hit the installer share \(20\/30 in the last 24 hours\)\. The website and apps still have 10 left\.$/)
  await guard()
  assert.deepEqual(await inbox(), [])
  send(10, 30)
  await guard()
  const all = await inbox()
  assert.equal(all.length, 1, JSON.stringify(all))
  assert.match(all[0], /^All sign-up emails for new people ran out for today \(30\/30 /)
  await guard()
  assert.deepEqual(await inbox(), [])
})

test('sign-up emails running out is told again the next UTC day', { skip: SKIP }, async () => {
  send(31, 30)
  await guard()
  // Straight past both limits is one message, about all of them.
  assert.match((await inbox()).join('\n'), /^All sign-up emails [^\n]*$/)
  yesterday()
  await guard()
  assert.match((await inbox()).join('\n'), /^All sign-up emails [^\n]*$/)
  await guard()
  assert.deepEqual(await inbox(), [])
})

test('a refusal between two checks is told even once older emails stop counting', { skip: SKIP }, async () => {
  send(21, 20)
  exec(`delete from memory.signup_attempt where id in (select id from memory.signup_attempt order by id limit 8);`)
  await guard()
  assert.match((await inbox()).join('\n'), /^New-user sign-up emails hit the installer share \(20\/30\) earlier today, and are at 12 in the last 24 hours\. [^\n]* 18 left\.$/)
})

test('the email limits follow the setting', { skip: SKIP }, async () => {
  exec(`insert into memory.setting (name, value) values ('new_email_daily_max', '6');`)
  send(4, 6)
  await guard()
  assert.match((await inbox()).join('\n'), /^New-user sign-up emails hit the installer share \(4\/6 in [^\n]* 2 left\.$/)
})

test('clyde hears once that cost closed free', { skip: SKIP }, async () => {
  exec(`insert into memory.setting (name, value) values ('cost_guard_quotas', '{"db_bytes": 1000000}');`)
  assert.equal((await guard()).decision, 'closed')
  assert.equal(sql(`select value from memory.setting where name = 'free_open'`)[0]?.value, 'off')
  const said = await inbox()
  assert.equal(said.length, 1, JSON.stringify(said))
  assert.match(said[0], /^Clyde's cost guard closed the free tier: db_bytes at \d+% of Supabase Pro/)
  await guard()
  assert.deepEqual(await inbox(), [])
})

/** Usage far past a quota, with nobody paying. */
const overCost = () => exec(`insert into memory.setting (name, value) values ('cost_guard_quotas', '{"db_bytes": 1000000}');`)
const setting = (name: string) => sql(`select value from memory.setting where name = '${name}'`)[0]?.value ?? null
const messages = () => Number(sql('select count(*)::int as n from memory.message')[0].n)
/** One guard run while no message can be delivered. */
async function failing() {
  exec(`create function memory.test_no_delivery() returns trigger language plpgsql as $$ begin raise exception 'no delivery'; end $$;
    create trigger test_no_delivery before insert on memory.message_delivery for each row execute function memory.test_no_delivery();`)
  try {
    assert.equal((await post()).status, 500)
  } finally {
    exec(`drop trigger test_no_delivery on memory.message_delivery; drop function memory.test_no_delivery();`)
  }
}

test('cost closes free even when clyde cannot be told, and the next run tells it once', { skip: SKIP }, async () => {
  overCost()
  // Again after Wen reopens free, so having told the first closure doesn't hide the second.
  for (let i = 0; i < 2; i++) {
    const was = setting('cost_guard'), sent = messages()
    await failing()
    assert.equal(setting('free_open'), 'off')
    assert.equal(setting('cost_guard'), was, 'nothing counts as told')
    assert.equal(messages(), sent)
    await guard()
    const said = await inbox()
    assert.equal(said.length, 1, JSON.stringify(said))
    assert.match(said[0], /^Clyde's cost guard closed the free tier: db_bytes at \d+% of Supabase Pro/)
    await guard()
    assert.deepEqual(await inbox(), [])
    exec(`update memory.setting set value = 'on' where name = 'free_open';`)
  }
})

test('a closure is still told when usage is back under by the next run', { skip: SKIP }, async () => {
  overCost()
  await failing()
  exec(`delete from memory.setting where name = 'cost_guard_quotas';`)
  assert.equal((await guard()).decision, 'open')
  assert.match((await inbox()).join('\n'), /^Clyde's cost guard closed the free tier: db_bytes at [^\n]*$/)
  assert.equal(setting('free_open'), 'off', 'only Wen reopens free')
})

test('a last reading that is not JSON stops neither the cost guard nor its alert', { skip: SKIP }, async () => {
  overCost()
  exec(`update memory.setting set value = '{"seats": {"taken"' where name = 'cost_guard';`)
  assert.equal((await guard()).decision, 'closed')
  assert.equal(setting('free_open'), 'off')
  assert.equal((await inbox()).filter((m) => m.startsWith("Clyde's cost guard closed the free tier: ")).length, 1)
  await guard()
  assert.deepEqual(await inbox(), [])
})

test('a seat or email alert that fails is told once by the next run, and old deleted accounts still go', { skip: SKIP }, async () => {
  give(1)
  send(21, 20)
  exec(`insert into memory.deleted_account (owner_id, at) values (gen_random_uuid(), now() - interval '2 days');`)
  const was = setting('cost_guard'), sent = messages()
  await failing()
  assert.equal(setting('cost_guard'), was)
  assert.equal(messages(), sent)
  assert.deepEqual(sql('select owner_id from memory.deleted_account'), [])
  await guard()
  const said = await inbox()
  assert.equal(said.length, 2, JSON.stringify(said))
  assert.equal(said[0], '4 of 10 free seats taken (+1 since the last check).')
  assert.match(said[1], /^New-user sign-up emails hit the installer share/)
  await guard()
  assert.deepEqual(await inbox(), [])
})

test('runs that meet tell clyde once', { skip: SKIP }, async () => {
  give(1)
  await Promise.all([guard(), guard(), guard(), guard()])
  assert.deepEqual(await inbox(), ['4 of 10 free seats taken (+1 since the last check).'])
})

test('the guard clears deleted accounts after a day, and no sooner', { skip: SKIP }, async () => {
  const old = randomUUID(), recent = randomUUID()
  exec(`insert into memory.deleted_account (owner_id, at) values ('${old}', now() - interval '24 hours 1 minute'), ('${recent}', now() - interval '23 hours 55 minutes');`)
  await guard()
  assert.deepEqual(sql('select owner_id from memory.deleted_account').map((r) => r.owner_id), [recent])
})

// ------------------------------------------------------------------------------------- the sweep of deleted accounts (#126)

const FRESH = '5 minutes', OLD = '24 hours 1 minute'
const deleted = (id: string, age: string) => exec(`insert into memory.deleted_account (owner_id, at) values ('${id}', now() - interval '${age}');`)
/** What a connected app's request under way at the deletion still writes. */
const strays = (id: string) => exec(`insert into memory.mcp_client (owner_id, session_id, client) values ('${id}', 'late-${id}', 'late-app');
  insert into memory.usage (owner_id, period, kind, amount) values ('${id}', date_trunc('month', now() at time zone 'utc')::date, 'requests', 1);`)
const left = (id: string) => sql(`select (select count(*)::int from memory.mcp_client where owner_id = '${id}') as clients,
  (select count(*)::int from memory.usage where owner_id = '${id}') as usage,
  (select count(*)::int from memory.deleted_account where owner_id = '${id}') as marked`)[0]
const files = (id: string) => [...memory.storage!.objects.keys()].filter((k) => k.includes(id))
const clean = () => exec('delete from memory.deleted_account;')

test('the guard sweeps what was written for a deleted account, and forgets the account only after a day', { skip: SKIP }, async () => {
  clean()
  const recent = randomUUID(), old = randomUUID(), other = randomUUID()
  for (const id of [recent, old, other]) strays(id)
  deleted(recent, FRESH)
  deleted(old, OLD)
  await guard()
  assert.deepEqual(left(recent), { clients: 0, usage: 0, marked: 1 })
  assert.deepEqual(left(old), { clients: 0, usage: 0, marked: 0 })
  assert.deepEqual(left(other), { clients: 1, usage: 1, marked: 0 }, 'an id nobody deleted is left alone')
  // The marked one is swept again each hour, so a later write goes too.
  strays(recent)
  await guard()
  assert.deepEqual(left(recent), { clients: 0, usage: 0, marked: 1 })
})

test('the sweep covers every owned table and the files in Storage', { skip: SKIP }, async () => {
  clean()
  const id = randomUUID()
  exec(`begin; select set_config('memory.owner', '${id}', true); ${seedEveryTable('sweepall')} delete from memory.account where owner_id = '${id}'; commit;`)
  memory.storage!.put(`${id}/${'a'.repeat(64)}`, Buffer.from('late'))
  memory.storage!.put(`incoming/${id}/${'b'.repeat(64)}`, Buffer.from('late'))
  deleted(id, FRESH)
  await guard()
  assert.deepEqual(sql(countsBy(id)).filter((r) => r.a > 0).map((r) => r.t), [])
  assert.deepEqual(files(id), [])
  assert.equal(OWNED_TABLES.length, sql(countsBy(id)).length)
})

test('a subscription that landed after the deletion is marked to end before its row is swept', { skip: SKIP }, async () => {
  clean()
  const id = randomUUID(), sub = `sub-late-${id}`
  exec(`insert into memory.entitlement (owner_id, provider, customer_id, subscription_id, plan, state, event_at)
    values ('${id}', 'polar', 'cus-late', '${sub}', 'clyde', 'paid', now());`)
  deleted(id, FRESH)
  await guard()
  assert.equal(sql(`select count(*)::int as n from memory.entitlement where owner_id = '${id}'`)[0].n, 0)
  assert.deepEqual(sql(`select action from memory.billing_action where target = '${sub}'`), [{ action: 'cancel_wanted' }])
})

test('the sweep never touches the system owner or an account that exists', { skip: SKIP }, async () => {
  clean()
  const gone = randomUUID(), live = randomUUID(), liveOld = randomUUID()
  for (const id of [gone, live, liveOld]) strays(id)
  exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${live}', 'live-${live}@example.com', true), ('${liveOld}', 'live-${liveOld}@example.com', true);`)
  // Even without an account row of its own.
  const wensAccount = sql(`select email from memory.account where owner_id = '${WEN_ID}'`)[0]
  assert.ok(wensAccount)
  strays(WEN_ID)
  memory.storage!.put(`${live}/${'c'.repeat(64)}`, Buffer.from('kept'))
  const wens = () => sql(countsBy(WEN_ID)).map((r) => [r.t, r.a]).filter(([t]) => ['mcp_client', 'usage', 'entry', 'device', 'message'].includes(String(t)))
  const accounts = () => sql(`select owner_id from memory.account where owner_id in ('${live}', '${liveOld}')`).length
  exec(`delete from memory.account where owner_id = '${WEN_ID}';`)
  try {
    for (const [id, age] of [[gone, FRESH], [live, FRESH], [liveOld, OLD], [WEN_ID, FRESH]]) deleted(id, age)
    const was = wens()
    await guard()
    assert.deepEqual(wens(), was)
  } finally {
    exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${WEN_ID}', '${wensAccount.email}', true);`)
  }
  assert.equal(left(gone).clients, 0, 'the sweep did run')
  assert.deepEqual([left(live).clients, left(live).usage], [1, 1])
  assert.deepEqual([left(liveOld).clients, left(liveOld).usage], [1, 1])
  assert.equal(accounts(), 2)
  assert.equal(files(live).length, 1)
  clean()
})

test('a sweep the database fails keeps the id, and stops neither closing free nor its alert', { skip: SKIP }, async () => {
  clean()
  const bad = randomUUID(), good = randomUUID()
  for (const id of [bad, good]) strays(id), deleted(id, OLD)
  overCost()
  exec(`create function memory.test_no_sweep() returns trigger language plpgsql as $$ begin raise exception 'no sweep'; end $$;
    create trigger test_no_sweep before delete on memory.mcp_client for each row when (old.owner_id = '${bad}') execute function memory.test_no_sweep();`)
  try {
    assert.equal((await post()).status, 500)
    assert.equal(setting('free_open'), 'off')
    assert.match((await inbox()).join('\n'), /^Clyde's cost guard closed the free tier: db_bytes at [^\n]*$/)
    assert.deepEqual(left(bad), { clients: 1, usage: 1, marked: 1 })
    assert.deepEqual(left(good), { clients: 0, usage: 0, marked: 0 }, 'one that fails stops no other')
    assert.ok(!memory.log!().includes(bad), 'the log names nobody')

    // Deleting another account clears old ids too. This one still has to wait for its sweep.
    const id = randomUUID(), email = `leaves-${id}@example.com`
    exec(`insert into memory.allowed_email (email, plan) values ('${email}', 'owner');`)
    const r = await request('DELETE', `${memory.url}/me`, { headers: bearer(jwt({ sub: id, email, jti: randomUUID() })), timeoutMs: 30_000 })
    assert.equal(r.status, 200, r.text)
    assert.equal(left(bad).marked, 1)
  } finally {
    exec(`drop trigger test_no_sweep on memory.mcp_client; drop function memory.test_no_sweep();`)
  }
  await guard()
  assert.deepEqual(left(bad), { clients: 0, usage: 0, marked: 0 })
})

test('a sweep Storage fails keeps the id, and stops neither closing free nor its alert', { skip: SKIP }, async () => {
  for (const mode of [{ status: 500 }, { hang: true }]) {
    clean()
    exec(`delete from memory.setting where name in ('free_open', 'cost_guard_quotas');`)
    const ids = [randomUUID(), randomUUID()]
    for (const id of ids) strays(id), deleted(id, OLD), memory.storage!.put(`${id}/${'d'.repeat(64)}`, Buffer.from('late'))
    overCost()
    memory.storage!.mode = mode
    try {
      assert.equal((await post()).status, 500)
    } finally {
      memory.storage!.mode = {}
    }
    assert.equal(setting('free_open'), 'off')
    assert.match((await inbox()).join('\n'), /^Clyde's cost guard closed the free tier: db_bytes at [^\n]*$/)
    for (const id of ids) assert.deepEqual(left(id), { clients: 0, usage: 0, marked: 1 })
    await guard()
    for (const id of ids) assert.deepEqual([left(id).marked, files(id)], [0, []])
  }
})

test('late invite redemptions and billing events are swept, and only those of a deleted account', { skip: SKIP }, async () => {
  clean()
  const gone = randomUUID(), live = randomUUID(), code = `late-${randomUUID()}`, sub = `sub-${code}`
  exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${live}', 'live-${live}@example.com', true);
    insert into memory.invite (code, label) values ('${code}', 'Late test');
    insert into memory.entitlement (owner_id, provider, customer_id, subscription_id, plan, state, event_at)
      values ('${gone}', 'invite', 'cus-late', '${sub}', 'clyde', 'comp', now());`)
  for (const id of [gone, live, WEN_ID]) {
    exec(`insert into memory.invite_redemption (code, owner_id, email) values ('${code}', '${id}', 'late-${id}@example.com');
      insert into memory.billing_event (provider, event_id, type, owner_id) values ('polar', '${code}-${id}', 'late', '${id}');`)
    deleted(id, FRESH)
  }
  await guard()
  const has = (id: string) => sql(`select (select count(*)::int from memory.invite_redemption where owner_id = '${id}') as redeemed,
    (select count(*)::int from memory.billing_event where owner_id = '${id}') as events`)[0]
  assert.deepEqual(has(gone), { redeemed: 0, events: 0 })
  for (const id of [live, WEN_ID]) assert.deepEqual(has(id), { redeemed: 1, events: 1 })
  // Only the event says whose subscription an invite wrote over, so it's read before it goes.
  assert.deepEqual(sql(`select provider, action from memory.billing_action where target = '${sub}'`), [{ provider: 'polar', action: 'cancel_wanted' }])
  clean()
})

/** A second server whose Storage is answered by answer, and the lists it was asked for. */
async function withStorage(answer: (prefix: string, res: http.ServerResponse) => void, work: (run: () => ReturnType<typeof post>, asked: string[]) => Promise<void>) {
  const asked: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => body += c)
    req.on('end', () => {
      const { prefix } = JSON.parse(body)
      asked.push(prefix)
      res.writeHead(200, { 'content-type': 'application/json' })
      answer(prefix, res)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const sibling = await startSibling(memory, { SUPABASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
  try {
    await work(() => request('POST', `${sibling.url}/billing/guard`, { headers: bearer(memory.cronSecret), timeoutMs: 60_000 }), asked)
  } finally {
    await sibling.close()
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}

test('no transaction is open and no lock is held while the sweep waits for Storage', { skip: SKIP }, async () => {
  clean()
  const id = randomUUID()
  strays(id)
  deleted(id, OLD)
  const seen: Record<string, any>[] = []
  await withStorage((_, res) => {
    seen.push(sql(`select (select count(*)::int from pg_stat_activity where application_name = 'memory' and xact_start is not null) as open,
      (select count(*)::int from pg_locks l join pg_stat_activity a using (pid) where a.application_name = 'memory' and l.locktype = 'advisory') as locks,
      pg_try_advisory_xact_lock(hashtextextended('memory.account:${id}', 0)) as free,
      (select count(*)::int from memory.mcp_client where owner_id = '${id}') as rows`)[0])
    res.end('[]')
  }, async (run, asked) => {
    const r = await run()
    assert.equal(r.status, 200, r.text)
    assert.deepEqual(asked, [id, `incoming/${id}`, `verified/${id}`, `cold/${id}`])
  })
  for (const s of seen) assert.deepEqual(s, { open: 0, locks: 0, free: true, rows: 0 })
  assert.equal(left(id).marked, 0)
})

test('an account back, or deleted again, while Storage answers keeps its id for the next run', { skip: SKIP }, async () => {
  clean()
  const back = randomUUID(), again = randomUUID(), plain = randomUUID()
  for (const id of [back, again, plain]) deleted(id, OLD)
  await withStorage((prefix, res) => {
    if (prefix === back) exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${back}', 'back-${back}@example.com', true);`)
    if (prefix === again) exec(`update memory.deleted_account set at = now() - interval '24 hours 30 seconds' where owner_id = '${again}';`)
    res.end('[]')
  }, async (run) => {
    const r = await run()
    assert.equal(r.status, 200, r.text)
  })
  assert.deepEqual([back, again, plain].map((id) => left(id).marked), [1, 1, 0])
  assert.equal(sql(`select owner_id from memory.account where owner_id = '${back}'`).length, 1)
  clean()
})

test('a Storage answer that stalls halfway is waited for once, and every id stays for the next run', { skip: SKIP }, async () => {
  clean()
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  for (const id of ids) strays(id), deleted(id, OLD)
  await withStorage((_, res) => void res.write('['), async (run, asked) => {
    assert.equal((await run()).status, 500)
    assert.equal(asked.length, 1, `asked for ${asked.length} lists`)
  })
  for (const id of ids) assert.deepEqual(left(id), { clients: 0, usage: 0, marked: 1 })
  await guard()
  for (const id of ids) assert.equal(left(id).marked, 0)
})
