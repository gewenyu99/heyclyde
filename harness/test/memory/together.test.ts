/**
 * Tier 3: R92 (#97), one person's request never waits on, or fails because of, someone else's. Against the real memory
 * function with several accounts working at once.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { bearer, bedFor, idOf, marker, nonce, note, sha256 } from './bed.ts'
import { background, denoScript, exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'
import { WEN_ID } from './tenants.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedFor>

before(async () => {
  if (SKIP) return
  memory = await startStorageBed()
  bed = bedFor(memory)
})

after(async () => {
  await memory?.close()
})

type Owner = { id: string; token: string }
/** A confirmed account on this plan, with one computer. */
function owner(plan = 'clyde'): Owner {
  const id = randomUUID(), token = `device-${nonce()}${nonce()}`
  exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${id}', 't-${nonce()}@example.com', true);
    insert into memory.entitlement (owner_id, provider, plan, state, event_at) values ('${id}', 'invite', '${plan}', 'comp', now());
    insert into memory.device (name, token_sha256, owner_id) values ('box-${nonce()}', '${sha256(token)}', '${id}');`)
  return { id, token }
}
const cron = (path: string) => request('POST', `${memory.url}${path}`, { headers: bearer(memory.cronSecret), timeoutMs: 120_000 })
const count = (table: string, where: string) => Number(sql(`select count(*)::int as n from memory.${table} where ${where}`)[0].n)
const timed = async <T>(work: Promise<T>) => {
  const from = performance.now()
  const value = await work
  return { value, ms: performance.now() - from }
}
/** One tools/call, whatever it answers. */
const call = (token: string, session: string, name: string, args: unknown) =>
  request('POST', `${memory.url}/mcp`, { headers: { ...bearer(token), 'mcp-session-id': session }, timeoutMs: 60_000,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })

/** Every one of these people, with a session and a note that says `word`. */
async function ready(people: Owner[], word: string) {
  const out = []
  for (const o of people) {
    const s = await bed.mcp(o.token)
    assert.match((await s.tool('remember', note(`Ready ${word} ${nonce()}`, { body: `The ${word} rule.` }))).text, /^Remembered/)
    out.push({ ...o, s })
  }
  return out
}

test("R92: one person's agents don't queue", { skip: SKIP }, async () => {
  const word = marker(), [a] = await ready([owner()], word)
  await a.s.tool('recall', { query: `${word} rule` })
  memory.openai.options.delayMs = 1500
  try {
    const all = await Promise.all([1, 2, 3, 4].map((i) => timed(call(a.token, a.s.session, 'recall', { query: `${word} rule ${i}` }))))
    assert.deepEqual(all.map((r) => r.value.status), [200, 200, 200, 200])
    assert.ok(Math.max(...all.map((r) => r.ms)) <= 3500, all.map((r) => Math.round(r.ms)).join(', '))
  } finally {
    delete memory.openai.options.delayMs
  }
})

test("R92: people don't queue behind each other", { skip: SKIP }, async () => {
  // Partners and Wen have no token cap of their own, so what they spend lands on the one row they all share. Each asks something
  // new, since a repeated question's vector is kept and costs nothing.
  const word = marker(), people = await ready([owner('partner'), owner('partner'), owner('partner')], word)
  const wen = await bed.mcp()
  for (const p of people) await p.s.tool('recall', { query: `${word} rule` })
  memory.openai.options.delayMs = 1500
  try {
    const four = [...people.map((p, i) => call(p.token, p.s.session, 'recall', { query: `${word} rule, person ${i}` })),
      call(memory.token, wen.session, 'recall', { query: `oolong temperature ${word}` })]
    const all = await Promise.all(four.map((c) => timed(c)))
    assert.deepEqual(all.map((r) => r.value.status), [200, 200, 200, 200])
    assert.ok(Math.max(...all.map((r) => r.ms)) <= 3500, all.map((r) => Math.round(r.ms)).join(', '))
  } finally {
    delete memory.openai.options.delayMs
  }
})

test("R92: opposite orders don't deadlock", { skip: SKIP }, async () => {
  // The burst limit's row would make the two batches take turns, which hides the order they lock the rest in.
  const [{ burst }] = sql(`select burst_calls as burst from memory.plan where id = 'clyde'`)
  sql(`update memory.plan set burst_calls = null where id = 'clyde'`)
  const word = marker(), [a] = await ready([owner()], word)
  const recall = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: { query: `${word} rule` } } }
  const remember = () => ({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'remember', arguments: note(`Batch ${marker()}`) } })
  const from = memory.log!().length
  memory.openai.options.delayMs = 500
  try {
    const batch = (body: unknown) => request('POST', `${memory.url}/mcp`, { headers: { ...bearer(a.token), 'mcp-session-id': a.s.session }, body, timeoutMs: 60_000 })
    const [x, y] = await Promise.all([batch([recall, remember()]), batch([remember(), recall])])
    assert.deepEqual([x.status, y.status], [200, 200], `${x.text.slice(0, 200)} ${y.text.slice(0, 200)}`)
    assert.ok(!/"isError":true/.test(x.text + y.text), x.text + y.text)
    assert.ok(!/deadlock detected/.test(memory.log!().slice(from)))
  } finally {
    delete memory.openai.options.delayMs
    sql(`update memory.plan set burst_calls = ${burst} where id = 'clyde'`)
  }
})

test("R92: a late check never lands in someone else's request", { skip: SKIP }, async () => {
  const word = marker(), [a, b] = await ready([owner(), owner()], word)
  await b.s.tool('recall', { query: `${word} rule` })
  memory.openai.options.embedDelayMs = 6000
  const at = memory.openai.calls.length
  const slow = timed(call(a.token, a.s.session, 'remember', note(`Slow ${word}`, { body: `The ${word} rule again.` })))
  // The fake holds each call by what the option says when the call arrives, so B's own aren't held.
  await new Promise((r) => setTimeout(r, 1500))
  delete memory.openai.options.embedDelayMs
  const statuses: number[] = []
  for (let i = 0; i < 8; i++) {
    statuses.push((await call(b.token, b.s.session, 'recall', { query: `${word} rule` })).status)
    await new Promise((r) => setTimeout(r, 700))
  }
  assert.deepEqual(statuses, Array(8).fill(200))
  const kept = await slow
  assert.match(JSON.parse(kept.value.text).result.content[0].text, /^Remembered/)
  assert.ok(kept.ms <= 6000, `${Math.round(kept.ms)} ms`)
  const embeds = memory.openai.calls.slice(at).filter((c) => c.path !== '/decisions' && JSON.stringify(c.body).includes(`Slow ${word}`))
  assert.ok(embeds.some((c) => c.hungUp), 'the check that ran out of time hung up')
  assert.ok(embeds.every((c) => (c.ms ?? Infinity) <= 4500), embeds.map((c) => Math.round(c.ms ?? -1)).join(', '))
  assert.ok(!/row-level security|held work|background:/.test(memory.log!()), memory.log!().slice(-600))
})

test('R92: a query after its request is refused', { skip: SKIP }, () => {
  const out = JSON.parse(denoScript('./late_query.ts').trim().split('\n').at(-1)!)
  assert.equal(out.plain, 1)
  assert.match(out.error, /after its request/)
  assert.equal(out.rows, 0)
})

test('R92: a stuck lock gives up', { skip: SKIP }, async () => {
  const word = marker(), [a] = await ready([owner()], word)
  const holder = background('begin; lock table memory.entry in access exclusive mode; select pg_sleep(20); commit;')
  for (let i = 0; i < 100 && !Number(sql(`select count(*)::int as n from pg_locks where mode = 'AccessExclusiveLock' and granted and relation = 'memory.entry'::regclass`)[0].n); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  const r = await timed(call(a.token, a.s.session, 'recall', { query: `${word} rule` }))
  assert.ok(r.ms <= 12_000, `${Math.round(r.ms)} ms`)
  assert.ok([200, 500, 503].includes(r.value.status), r.value.text)
  await holder.done
  assert.equal((await call(a.token, a.s.session, 'recall', { query: `${word} rule` })).status, 200)
})

test('R92: artifact writes lock one owner', { skip: SKIP }, async () => {
  const word = marker(), [a, b] = await ready([owner(), owner()], word)
  // What A's artifact write holds, under the old key and the new one.
  const holder = background(`begin; select pg_advisory_xact_lock(hashtext('memory-blob-quota'));
    select pg_advisory_xact_lock(hashtext('${a.id}'), hashtext('memory-blob-quota')); select pg_sleep(12); commit;`)
  for (let i = 0; i < 100 && Number(sql(`select count(*)::int as n from pg_locks where locktype = 'advisory' and granted`)[0].n) < 2; i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  const r = await timed(call(b.token, b.s.session, 'remember', note(`With a file ${word}`, { artifacts: [{ name: 'a.txt', text: `file ${word}` }] })))
  assert.match(JSON.parse(r.value.text).result.content[0].text, /^Remembered/)
  assert.ok(r.ms <= 5000, `${Math.round(r.ms)} ms`)
  await holder.done
})

test('R92: one bad row stops nobody else', { skip: SKIP }, async () => {
  const word = marker(), people = await ready([owner(), owner(), owner()], word)
  const bad = people[0].id, good = people.slice(1).map((p) => p.id)
  const cold: Record<string, string> = {}
  for (const p of people) {
    await p.s.tool('recall', { query: `${word} rule` })
    const old = idOf((await p.s.tool('remember', note(`Dormant ${nonce()}`))).text)
    cold[p.id] = old
  }
  const ids = people.map((p) => `'${p.id}'`).join(', ')
  exec(`update memory.retrieval set created_at = now() - interval '2 hours' where owner_id in (${ids});
    update memory.entry set created_at = now() - interval '3 days', confidence = 0.05 where id in (${Object.values(cold).map((i) => `'${i}'`).join(', ')});
    create function memory.fails_for_one() returns trigger language plpgsql as $$ begin
      if new.owner_id = '${bad}' then raise exception 'a bad row of one owner'; end if; return new; end $$;
    create trigger bad_learn before update on memory.retrieval for each row execute function memory.fails_for_one();
    create trigger bad_embed before insert on memory.entry_embedding for each row execute function memory.fails_for_one();
    create trigger bad_blob before insert on memory.blob for each row execute function memory.fails_for_one();`)
  const from = memory.log!().length
  try {
    // No order of owners may matter, so each job runs once.
    assert.equal((await cron('/learn')).status, 200)
    assert.equal((await cron('/embeddings/sync')).status, 202)
    for (let i = 0; i < 100 && count('setting', `name = 'embed_sync_status' and value like '%"running":true%'`); i++) await new Promise((r) => setTimeout(r, 100))
    assert.equal((await cron('/blobs/sweep?sync=1')).status, 200)
    for (const id of good) {
      assert.equal(count('retrieval', `owner_id = '${id}' and learned_at is null`), 0, 'learned')
      assert.ok(count('entry_embedding', `owner_id = '${id}'`) > 0, 'embedded')
      assert.equal(count('entry', `id = '${cold[id]}'`), 0, 'archived')
    }
    assert.ok(count('retrieval', `owner_id = '${bad}' and learned_at is null`) > 0)
    assert.equal((memory.log!().slice(from).match(/a bad row of one owner/g) ?? []).length >= 3, true, memory.log!().slice(from).slice(-800))
  } finally {
    exec('drop function memory.fails_for_one() cascade;')
  }
})

test('R92: the database is weighed once a day', { skip: SKIP }, async () => {
  const [a] = await ready([owner()], marker())
  const bytes = Buffer.alloc(2_000_000, 7)
  exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${a.id}', '${sha256(bytes)}', 'video/mp4', ${bytes.length}, null, 'storage')`)
  const amount = (kind: string) => Number(sql(`select amount from memory.usage where owner_id = '${a.id}' and kind = '${kind}'`)[0]?.amount ?? 0)
  sql(`delete from memory.setting where name = 'db_sampled_on'`)
  sql('select memory.sample_usage()')
  const db = amount('db_bytes')
  assert.ok(db > 0)
  assert.equal(amount('storage_gb_hours'), bytes.length)
  await a.s.tool('remember', note(`Heavier ${nonce()}`, { body: 'x'.repeat(400) }))
  sql('select memory.sample_usage()')
  assert.equal(amount('db_bytes'), db, 'not read again the same day')
  assert.equal(amount('storage_gb_hours'), 2 * bytes.length, 'Storage still counts every hour')
  sql(`update memory.setting set value = to_char(now() at time zone 'utc' - interval '1 day', 'YYYY-MM-DD') where name = 'db_sampled_on'`)
  sql('select memory.sample_usage()')
  assert.ok(amount('db_bytes') > db)
})

test('R92: two learners never learn a recall twice', { skip: SKIP }, async () => {
  const word = marker(), session = `s-${nonce()}`
  const s = await bed.mcp()
  for (let i = 0; i < 5; i++) await s.tool('recall', { query: `oolong temperature ${word} ${i}` })
  exec(`insert into memory.mcp_session (owner_id, id, arm, claude_session_id) values ('${WEN_ID}', '${s.session}', 'hybrid', '${session}')
      on conflict (owner_id, id) do update set claude_session_id = excluded.claude_session_id;
    update memory.retrieval set learned_at = now() where query not like '%${word}%';
    update memory.retrieval set mcp_session = '${s.session}', created_at = now() - interval '2 hours' where query like '%${word}%';
    insert into memory.event (owner_id, event, session_id, payload, received_at)
      values ('${WEN_ID}', 'UserPromptSubmit', '${session}', '{"prompt": "Thanks, go on."}', now() - interval '110 minutes');`)
  memory.openai.options.delayMs = 500
  const from = memory.openai.calls.length
  try {
    const both = await Promise.all([cron('/learn'), cron('/learn')])
    assert.deepEqual(both.map((r) => r.status), [200, 200])
    assert.equal(both.reduce((n, r) => n + Number(JSON.parse(r.text).learned), 0), 5, both.map((r) => r.text).join(' '))
    assert.equal(memory.openai.calls.slice(from).filter((c) => c.path === '/decisions').length, 5)
  } finally {
    delete memory.openai.options.delayMs
  }
})
