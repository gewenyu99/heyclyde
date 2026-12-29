/**
 * Tier 3: R87 (like-vincent #92) against the real memory function. A recall logs where its time went without asking the database
 * anything more, and an embedding sync with nothing to do reads no note's text yet still catches every change. A proxy between
 * the function and Postgres counts the statements one way and the bytes the other, so the checks don't depend on how the code
 * words its SQL.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { waitFor } from '../helpers.ts'
import { bearer, bedFor, marker } from './bed.ts'
import { background, DATABASE_URL, exec, SKIP, sql, startRealMemory, startSibling, stateNow, type RealMemory } from './server.ts'

const STAGES = ['setup', 'embed', 'keyword', 'title', 'embed_wait', 'vector', 'graph', 'features', 'entries', 'judge', 'provenance', 'before_write']
const MODEL = 'text-embedding-3-large'
/** What the third recall in the test below sent to Postgres before R87 (CI run 51426823589). */
const STATEMENTS_BEFORE = 33

let memory: RealMemory

before(async () => {
  if (!SKIP) memory = await startRealMemory()
})

after(async () => {
  await memory?.close()
})

/** Every new session is served this set. */
async function serve(paramSet: string) {
  const all = sql('select id from memory.param_set').map((r) => ({ param_set: r.id, role: r.id === paramSet ? 'default' : 'off', weight: r.id === paramSet ? 1000 : 0 }))
  const r = await request('PUT', `${memory.url}/api/v1/allocation`, { headers: bearer(memory.adminToken), body: { rows: all, by: 'wen' }, timeoutMs: 30_000 })
  assert.equal(r.status, 200, r.text)
}

const retrieval = (reply: string) =>
  sql(`select latency_ms, degraded, context from memory.retrieval where id = '${/^retrieval ([0-9a-f-]{36})/.exec(reply)![1]}'`)[0]

/** One embedding sync, to its end. One that never ends says what it was waiting for. */
async function sync(url = memory.url) {
  const from = Date.now(), calls = memory.openai.calls.length
  sql(`delete from memory.setting where name = 'embed_sync_status'`)
  const r = await request('POST', `${url}/embeddings/sync`, { headers: bearer(memory.cronSecret), timeoutMs: 30_000 })
  assert.equal(r.status, 202, r.text)
  const asked = Date.now() - from
  let polls = 0, last: unknown = null
  const done = await waitFor(() => {
    polls++
    const [s] = sql(`select value from memory.setting where name = 'embed_sync_status'`)
    const v = s && JSON.parse(s.value)
    last = v ?? null
    return v && !v.running ? v : null
  }, 60_000, 'the embedding sync').catch((err) => {
    const sent = memory.openai.calls.slice(calls)
    err.message += [`. The sync was asked for in ${asked} ms, and ${polls} looks over ${Date.now() - from} ms last saw ${last ? JSON.stringify(last) : 'no status, so no run started'}.`,
      `The fake OpenAI got ${sent.length} calls${sent.length ? `, the last ${Date.now() - sent.at(-1)!.at!} ms ago, answered in ${sent.at(-1)!.ms ?? 'no'} ms` : ''}.`,
      stateNow(), `the function's log ends: ${memory.log!().slice(-1500)}`].join('\n')
    throw err
  })
  assert.equal(done.error, null, done.error)
  return done.embedded as number
}

/** A TCP proxy to the test database. `statements` counts the Parse and simple Query messages clients send, and `bytes` what
 * Postgres sends back. With `lastWords`, nothing clients send after the message holding them arrives, on any connection: the function's
 * process ended there, as far as the database can tell. */
async function countingProxy(lastWords?: string) {
  const target = new URL(DATABASE_URL)
  const seen = { statements: 0, bytes: 0 }
  let ended = false
  const server = net.createServer((client) => {
    const db = net.connect(Number(target.port || 5432), target.hostname)
    let pending = Buffer.alloc(0), started = false
    client.on('data', (chunk) => {
      if (ended) return
      db.write(chunk)
      if (lastWords && chunk.includes(lastWords)) ended = true
      pending = Buffer.concat([pending, chunk])
      for (;;) {
        // The startup message has a length and no type. Every later one has a type byte, then its length.
        const at = started ? 1 : 0
        if (pending.length < at + 4) break
        const size = at + pending.readInt32BE(at)
        if (pending.length < size) break
        // The driver looks up the array types once per connection it opens. That is no part of a recall, and it lands in whichever
        // recall the second connection opens during.
        if (started && (pending[0] === 0x50 || pending[0] === 0x51) && !pending.subarray(0, size).includes('pg_catalog.pg_type')) seen.statements++
        started = true
        pending = pending.subarray(size)
      }
    })
    db.on('data', (chunk) => {
      seen.bytes += chunk.length
      client.write(chunk)
    })
    for (const [a, b] of [[client, db], [db, client]] as const) {
      a.on('close', () => b.destroy())
      a.on('error', () => b.destroy())
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const url = new URL(DATABASE_URL)
  url.hostname = '127.0.0.1'
  url.port = String((server.address() as net.AddressInfo).port)
  return { url: String(url), seen, close: () => new Promise<void>((r) => { server.close(() => r()); (server as any).closeAllConnections?.(); r() }) }
}

test('R87 a recall logs its stage times', { skip: SKIP }, async () => {
  await sync()
  await serve('spreading.v1')
  Object.assign(memory.openai.options, { embedDelayMs: 300, delayMs: 200 })
  try {
    const { tool } = await bedFor(memory).mcp()
    const secret = marker()
    const first = retrieval((await tool('recall', { query: `oolong water temperature ${secret}` })).text)
    const second = retrieval((await tool('recall', { query: `brew oolong at 90C ${secret}` })).text)
    for (const row of [first, second]) {
      const t = row.context.timing
      assert.ok(t, 'the row has context.timing')
      assert.equal(row.degraded, null)
      for (const name of STAGES) assert.equal(typeof t[name], 'number', `${name} in ${JSON.stringify(t)}`)
      assert.ok(t.embed_http >= 299 && t.embed >= t.embed_http, JSON.stringify(t))
      assert.ok(t.judge - t.judge_budget - t.judge_meter >= 199, JSON.stringify(t))
      assert.ok(t.before_write >= 499 && t.before_write <= row.latency_ms, `${JSON.stringify(t)} in ${row.latency_ms} ms`)
      for (const [k, v] of Object.entries(t)) assert.ok(typeof v === 'number' || typeof v === 'boolean', `${k} is ${typeof v}`)
      assert.ok(!JSON.stringify(t).includes(secret))
    }
    assert.equal(first.context.timing.warm, false, 'the first recall this function serves')
    assert.equal(second.context.timing.warm, true)
    assert.ok(second.context.timing.up > first.context.timing.up)
  } finally {
    Object.assign(memory.openai.options, { embedDelayMs: undefined, delayMs: undefined })
  }
})

test('R87 timing adds no statement to a recall', { skip: SKIP }, async () => {
  await serve('spreading.v1')
  const proxy = await countingProxy()
  const sibling = await startSibling(memory, { SUPABASE_DB_URL: proxy.url })
  try {
    const { tool } = await bedFor({ ...memory, url: sibling.url }).mcp()
    const counts: number[] = []
    for (let i = 0; i < 4; i++) {
      const from = proxy.seen.statements
      const r = await tool('recall', { query: 'oolong water temperature' })
      assert.equal(r.error, false, r.text)
      counts.push(proxy.seen.statements - from)
    }
    console.log(`statements per recall: ${counts.join(', ')}`)
    assert.ok(counts[2] > 0, 'the proxy sees the recall')
    assert.ok(counts[2] <= STATEMENTS_BEFORE, `the third recall sent ${counts[2]} statements, and ${STATEMENTS_BEFORE} before R87`)
  } finally {
    await sibling.close()
    await proxy.close()
  }
})

test('R87 a sync with nothing changed reads no note text', { skip: SKIP }, async () => {
  exec(`insert into memory.entry (id, pattern, title, body, authority, scope, sensitivity, lang, valid_from, source_id, evidence_kind, evidence, evidence_sha256, project)
    select 'bulk-' || i, 'observations', 'Bulk note ' || i, (select left(string_agg(md5(i || '-' || j), ' '), 2000) from generate_series(1, 64) j),
      'approved', 'global', 'normal', 'en', '2026-09-01', 'src-a', 'quote', 'bulk', 'x', 'proj-tea' from generate_series(1, 500) i`)
  try {
    const text = Number(sql(`select sum(octet_length(body) + octet_length(search_text))::int as n from memory.entry`)[0].n)
    assert.ok(text > 2_000_000, `${text} bytes of text`)
    assert.equal(await sync(), 500)
    const proxy = await countingProxy()
    const sibling = await startSibling(memory, { SUPABASE_DB_URL: proxy.url })
    try {
      const from = memory.openai.calls.length, bytes = proxy.seen.bytes
      assert.equal(await sync(sibling.url), 0)
      const read = proxy.seen.bytes - bytes
      console.log(`a sync over 500 unchanged notes read ${read} bytes`)
      assert.equal(memory.openai.calls.slice(from).filter((c) => c.path === '/embeddings').length, 0)
      assert.ok(read > 0 && read <= 250_000, `the sync read ${read} bytes`)
    } finally {
      await sibling.close()
      await proxy.close()
    }
  } finally {
    exec(`delete from memory.entry where id like 'bulk-%'`)
  }
})

test('R87 a sync that says it is done has let go of its lease, so the next one runs even if its process ended there', { skip: SKIP }, async () => {
  await sync()
  const proxy = await countingProxy('"running":false')
  const sibling = await startSibling(memory, { SUPABASE_DB_URL: proxy.url })
  try {
    assert.equal(await sync(sibling.url), 0)
  } finally {
    await sibling.close()
    await proxy.close()
  }
  // Read before the next sync, which would wait out its whole minute for a run that never starts.
  const [lease] = sql(`select value::timestamptz > now() as held, round(extract(epoch from value::timestamptz - now()))::int as seconds
    from memory.setting where name = 'embed_sync_lease'`)
  assert.equal(lease.held, false, `the finished sync still holds the lease, for ${lease.seconds} s more`)
  assert.equal(await sync(), 0, 'the next sync runs')
})

test('R87 a sync that outlived its lease leaves the lease and status of the one that took over alone', { skip: SKIP }, async () => {
  await sync()
  const setting = (name: string) => sql(`select value from memory.setting where name = '${name}'`)[0]?.value as string | undefined
  exec(`insert into memory.entry (id, pattern, title, body, authority, scope, sensitivity, lang, valid_from, source_id, evidence_kind, evidence, evidence_sha256, project)
    values ('slow-sync', 'observations', 'Slow sync', 'A note to embed.', 'approved', 'global', 'normal', 'en', '2026-09-01', 'src-a', 'quote', 'slow', 'x', 'proj-tea')`)
  // The first run stops where it stores this note's vector, until the lock is let go.
  const holder = background(`begin; lock table memory.entry_embedding in exclusive mode; select pg_sleep(60); commit;`)
  const locks = (granted: boolean) => `from pg_locks where relation = 'memory.entry_embedding'::regclass and ${granted ? `mode = 'ExclusiveLock' and granted` : 'not granted'}`
  const from = memory.log!().length
  let taken = '', theirs = ''
  try {
    try {
      await waitFor(() => sql(`select 1 ${locks(true)}`).length, 10_000, 'the lock')
      const r = await request('POST', `${memory.url}/embeddings/sync`, { headers: bearer(memory.cronSecret), timeoutMs: 30_000 })
      assert.equal(r.status, 202, r.text)
      await waitFor(() => sql(`select 1 ${locks(false)}`).length, 10_000, 'the first run to reach the lock')
      // Five minutes on, as the database would have it: the first run's lease ran out, and a second run took it and said so.
      const first = setting('embed_sync_lease')
      theirs = JSON.stringify({ running: true, trigger: 'periodic', started_at: new Date().toISOString(), finished_at: null, embedded: null, error: null, run: 'the second' })
      exec(`update memory.setting set value = (value::timestamptz + interval '5 minutes')::text where name = 'embed_sync_lease';
        update memory.setting set value = '${theirs}' where name = 'embed_sync_status'`)
      taken = setting('embed_sync_lease')!
      assert.notEqual(taken, first)
    } finally {
      sql(`select pg_terminate_backend(pid) ${locks(true)}`)
      await holder.done
    }
    // The first run ends: it says so in the log, or, if it took no notice, in the second run's place.
    await waitFor(() => setting('embed_sync_status') !== theirs || memory.log!().slice(from).includes('another had taken its lease'), 20_000, 'the first run to end')
    assert.equal(sql(`select 1 from memory.entry_embedding where entry_id = 'slow-sync'`).length, 1, 'the first run did its work')
    assert.equal(setting('embed_sync_status'), theirs, 'the second run is still running')
    assert.equal(setting('embed_sync_lease'), taken, 'the second run still holds its lease')
  } finally {
    exec(`update memory.setting set value = now()::text where name = 'embed_sync_lease'; delete from memory.entry where id = 'slow-sync'`)
  }
  assert.equal(await sync(), 0, 'once the lease is free, a sync runs')
})

test('R87 the sync still catches every change', { skip: SKIP }, async () => {
  const add = (id: string, title: string, body: string, sensitivity = 'normal') =>
    exec(`insert into memory.entry (id, pattern, title, body, authority, scope, sensitivity, lang, valid_from, source_id, evidence_kind, evidence, evidence_sha256, project, origin)
      values ('${id}', 'observations', '${title}', '${body}', 'draft', 'global', '${sensitivity}', 'en', '2026-09-01', 'src-a', 'quote', 'evidence of ${id}', 'x', 'proj-tea', 'agent')`)
  for (const id of ['body', 'private', 'model', 'replaced', 'run', 'same']) add(`s-${id}`, `Sync ${id}`, `The ${id} note.`)
  add('s-hidden', 'Sync hidden', 'Nobody reads this body.', 'private')
  add('s-zh', '乌龙茶 同步', '偏好乌龙茶，不加糖。')
  add('s-emoji', 'Sync 🫖 emoji', 'Tea 🍵 é ß.')
  add('s-empty', 'Sync empty', 'No search text.')
  exec(`update memory.entry set search_text = '' where id = 's-empty'`)
  assert.equal(await sync(), 10)

  // The stored hash is the one embed.ts makes of the same row: the model, a newline, and the text the provider was sent.
  const text = (r: Record<string, any>) => r.sensitivity === 'private' ? r.title : r.search_text || [r.title, r.body, r.evidence].filter(Boolean).join('\n')
  const stored = sql(`select e.id, e.title, e.body, e.evidence, e.search_text, e.sensitivity, x.content_sha256 from memory.entry e
    join memory.entry_embedding x on x.owner_id = e.owner_id and x.entry_id = e.id where e.id like 's-%'`)
  assert.equal(stored.length, 10)
  for (const r of stored) assert.equal(r.content_sha256, createHash('sha256').update(`${MODEL}\n${text(r)}`).digest('hex'), r.id)
  assert.equal(await sync(), 0, 'nothing changed')

  const stamp = () => sql(`select updated_at from memory.entry_embedding where entry_id = 's-same'`)[0].updated_at
  const untouched = stamp()
  exec(`update memory.entry set body = 'The body note, rewritten.' where id = 's-body';
    update memory.entry set sensitivity = 'private' where id = 's-private';
    update memory.entry_embedding set model = 'an-older-model' where entry_id = 's-model';
    insert into memory.link (src, dst, type) values ('s-same', 's-replaced', 'supersedes');
    update memory.entry set scope = 'run:old', confidence = 0.5, created_at = now() - interval '15 days' where id = 's-run'`)
  const from = memory.openai.calls.length
  assert.equal(await sync(), 3)
  const sent = memory.openai.calls.slice(from).filter((c) => c.path === '/embeddings').flatMap((c) => c.body.input as string[])
  assert.equal(sent.length, 3)
  assert.ok(sent.includes('Sync private'), 'a private note goes by its title alone')
  assert.ok(sent.some((t) => t.includes('The body note, rewritten.')))
  assert.ok(sent.some((t) => t.includes('The model note.')))
  assert.equal(sql(`select count(*)::int as n from memory.entry_embedding where entry_id in ('s-replaced', 's-run')`)[0].n, 0, 'cold notes lose their vectors')
  assert.equal(stamp(), untouched)
  assert.equal(await sync(), 0, 'and the next sync has nothing to do')
})
