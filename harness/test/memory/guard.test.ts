/**
 * Tier 3: what the hourly guard (POST /billing/guard) tells Wen's agent clyde, read the way clyde reads it, with
 * check_messages: free seats taken, the last one gone, the day's sign-up emails run out, and free closed over cost. Each is
 * told once, with counts and no addresses. The guard also clears deleted_account rows over a day old.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { request } from '../../src/request.ts'
import { bearer, bedFor } from './bed.ts'
import { exec, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

let memory: RealMemory
let clyde: Awaited<ReturnType<ReturnType<typeof bedFor>['mcp']>>['tool']

before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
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
    delete from memory.setting where name in ('cost_guard', 'cost_guard_quotas', 'free_open', 'new_email_daily_max');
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
  assert.match(said, /^Installer sign-up emails hit their daily share \(20\/30\)\..* still have 10 left\.$/)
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
  assert.match((await inbox()).join('\n'), /^Installer sign-up emails [^\n]* sent 12 in the last 24 hours, [^\n]* 18 left\.$/)
})

test('the email limits follow the setting', { skip: SKIP }, async () => {
  exec(`insert into memory.setting (name, value) values ('new_email_daily_max', '6');`)
  send(4, 6)
  await guard()
  assert.match((await inbox()).join('\n'), /^Installer sign-up emails hit their daily share \(4\/6\)[^\n]* 2 left\.$/)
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

test('an alert that fails to send changes nothing, and the next run sends it once', { skip: SKIP }, async () => {
  give(1)
  const state = () => sql(`select (select value from memory.setting where name = 'cost_guard') as told,
    (select value from memory.setting where name = 'free_open') as open, (select count(*)::int from memory.message) as messages`)[0]
  const was = state()
  exec(`insert into memory.setting (name, value) values ('cost_guard_quotas', '{"db_bytes": 1000000}');
    create function memory.test_no_delivery() returns trigger language plpgsql as $$ begin raise exception 'no delivery'; end $$;
    create trigger test_no_delivery before insert on memory.message_delivery for each row execute function memory.test_no_delivery();`)
  try {
    assert.equal((await post()).status, 500)
    assert.deepEqual(state(), was)
  } finally {
    exec(`drop trigger test_no_delivery on memory.message_delivery; drop function memory.test_no_delivery();`)
  }
  await guard()
  const said = await inbox()
  assert.equal(said.length, 2, JSON.stringify(said))
  assert.equal(said[0], '4 of 10 free seats taken (+1 since the last check).')
  assert.match(said[1], /^Clyde's cost guard closed/)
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
