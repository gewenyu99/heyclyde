/**
 * Tier 3: quest records (20261230130000_quest_record.sql) from the release before them (662e579) and back. Two people's notes, quests, groups,
 * members and grants, made by that release's own function on its own schema, stay the same row for row through the migration and through
 * memory/backup/rollback-quest-record.sql. That function runs on the schema with the column and without it. A record belongs to one account,
 * survives a backup, and is gone with its account. A backup from before records still loads.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { request } from '../../src/request.ts'
import { bearer, idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner } from './cleanup-bed.ts'
import { apply, asTenant, background, exec, resetDatabase, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'
import { OWNED_TABLES, WEN_ID } from './tenants.ts'

const BEFORE = '662e579', FN = 'memory/supabase/functions/memory', MIGRATION = '20261230130000_quest_record.sql'
/** The way back needs that release's files, which a clone cut short doesn't have. */
const NO_HISTORY = spawnSync('git', ['cat-file', '-e', `${BEFORE}^{commit}`], { cwd: repoRoot() }).status !== 0 && `${BEFORE} isn't in this clone`
const OFF = SKIP || NO_HISTORY
const ROLLBACK = readFileSync(join(repoRoot(), 'memory/backup/rollback-quest-record.sql'), 'utf8')
const RECORD = { base: 0, rev: 'r1', source: 'turn-1', activity: 'verify', solo: 'one session here', stage: 'test', risk: 'late reply', next: 'retry it' }
const EVERY_CHECK = [...'ABCDEGLNPRSTUX'].map((f) => `${f} skip one text fixture and no service`)

const FILES = '20270101030000_storage_tiers_message_blobs.sql'
type Server = Awaited<ReturnType<typeof startSibling>>
type Person = Awaited<ReturnType<typeof person>>
let memory: RealMemory, dir: string, older: Server, newer: Server, a: Person, b: Person, oldBackup = ''
const at = (s: Server) => bedOf({ ...memory, url: s.url })

/** What a restore and the desk need that no migration writes. */
const tokens = () => exec(`insert into memory.setting (name, value) values ('owner_id', '${WEN_ID}'), ('admin_token_sha256', '${sha256(memory.adminToken)}')
  on conflict (name) do update set value = excluded.value`)
const hasColumn = () => sql(`select 1 from information_schema.columns where table_schema = 'memory' and table_name = 'quest_note' and column_name = 'record_no'`).length === 1

/** Someone with a writer in a confirmed group, a reader outside it who was let in to one note, a note for the group, and quests: one open, one
 * claimed with a progress note, and one only its author may read. All through the older function. */
async function person(tag: string) {
  const o = newOwner(tag), desk = `tok-${nonce()}${nonce()}`, lap = `tok-${nonce()}${nonce()}`
  exec(`insert into memory.device (name, token_sha256, owner_id) values ('${tag}-desk', '${sha256(desk)}', '${o.id}'), ('${tag}-lap', '${sha256(lap)}', '${o.id}');
    insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', 'coaches', '["principal:${tag}-desk"]', 'human', 'seed')`)
  const writer = await at(older).open({ id: o.id, token: desk }, { client: `${tag}-w`, name: `${tag}-writer` })
  const reader = await at(older).open({ id: o.id, token: lap }, { client: `${tag}-r`, name: `${tag}-reader` })
  const ok = async (s: typeof writer, tool: string, args: object) => {
    const r = await s.send(tool, args as Record<string, unknown>)
    assert.ok(!r.error, `${tool}: ${r.text}`)
    return r.text
  }
  const save = async (title: string, more = {}) => idOf(await ok(writer, 'remember', { pattern: 'observations', title, body: `${title} is at seven.`, evidence: 'Tier 3 made it.', ...more }))
  const open = await save(`${tag} ferry`), locked = await save(`${tag} pier`, { readers: 'coaches' }), given = await save(`${tag} buoy`, { readers: 'coaches' })
  exec(`insert into memory.entry_grant (owner_id, entry_id, source) values ('${o.id}', '${given}', 'principal:${tag}-lap')`)
  const post = async (more = {}) => Number(/#(\d+)/.exec(await ok(writer, 'post_quest', { title: `${tag} fix the links`, brief: 'The links are old.', done_when: 'Each answers 200.', ...more }))![1])
  const waiting = await post(), claimed = await post(), own = await post({ readers: '@author' })
  await ok(writer, 'claim_quest', { id: claimed })
  await ok(writer, 'update_quest', { id: claimed, note: 'Halfway there.' })
  return { tag, o, writer, reader, notes: { open, locked, given }, quests: { waiting, claimed, own } }
}
/** The person's writer or reader on another function: the same chat, since the session is in the database. */
const on = (s: Server, p: Person, who: 'writer' | 'reader' = 'writer') => async (tool: string, args: Record<string, unknown> = {}) => {
  const token = tokensOf.get(p)![who]
  const r = await request('POST', `${s.url}/mcp`, { headers: { ...bearer(token), 'mcp-session-id': p[who].session }, timeoutMs: 60_000,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } } })
  const out = JSON.parse(r.text).result
  return { text: String(out.content[0].text), error: Boolean(out.isError), raw: r.text }
}
const tokensOf = new Map<Person, { writer: string; reader: string }>()

/** One hash and count for each owned table of a person, over the columns that were there before the migration. */
const COLUMNS: Record<string, string> = {}
function world(p: Person, skip: string[] = []): Record<string, string> {
  if (!Object.keys(COLUMNS).length) {
    for (const r of sql(`select table_name as t, string_agg(quote_ident(column_name), ', ' order by ordinal_position) as c from information_schema.columns
      where table_schema = 'memory' group by 1`)) COLUMNS[r.t] = r.c
  }
  const tables = OWNED_TABLES.filter((t) => !skip.includes(t) && Boolean(COLUMNS[t]))
  return Object.fromEntries(sql(tables.map((t) => `select '${t}' as t, count(*)::int as n, md5(coalesce(string_agg(to_jsonb(x)::text, '|' order by to_jsonb(x)::text), '')) as h
    from (select ${COLUMNS[t]} from memory.${t} where owner_id = '${p.o.id}') x`).join(' union all ')).map((r) => [r.t, `${r.n} ${r.h}`]))
}
const SHOWN = ['entry', 'entry_access_policy', 'quest', 'quest_note', 'access_group', 'entry_grant', 'grant_audit']
const show = (when: string) => {
  if (process.env.CLYDE_TABLE) for (const p of [a, b]) for (const t of SHOWN) console.log(`| ${when} | ${p.tag} | ${t} | ${world(p)[t]} |`)
}

before(async () => {
  if (OFF) return
  memory = await startRealMemory()
  dir = mkdtempSync(join(tmpdir(), 'clyde-before-'))
  execFileSync('sh', ['-c', `git archive ${BEFORE} ${FN} | tar -xf - -C '${dir}'`], { cwd: repoRoot() })
  resetDatabase(MIGRATION)
  apply(FILES)
  tokens()
  older = await startSibling(memory, {}, join(dir, FN, 'index.ts'))
  assert.equal(hasColumn(), false)
  ;[a, b] = [await person('qa'), await person('qb')]
  // Known tokens, so the same chats can go on at another function.
  for (const p of [a, b]) {
    const own = { writer: `tok-${nonce()}${nonce()}`, reader: `tok-${nonce()}${nonce()}` }
    exec(`update memory.device set token_sha256 = '${sha256(own.writer)}' where owner_id = '${p.o.id}' and name = '${p.tag}-desk';
      update memory.device set token_sha256 = '${sha256(own.reader)}' where owner_id = '${p.o.id}' and name = '${p.tag}-lap'`)
    tokensOf.set(p, own)
  }
  oldBackup = await backup(older)
})
after(async () => {
  await older?.close()
  await newer?.close()
  await memory?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

/** Everything, as export.py asks for it: table by table under the admin token. */
async function backup(s: Server): Promise<string> {
  const get = async (query: string) => {
    const r = await request('GET', `${s.url}/export${query}`, { headers: bearer(memory.adminToken), timeoutMs: 60_000 })
    assert.equal(r.status, 200, r.text.slice(0, 300))
    assert.ok(!r.headers['x-truncated'], query)
    return r.text
  }
  let out = ''
  for (const { table } of JSON.parse(await get('')).tables) out += await get(`?table=${table}`)
  return out
}
const load = (s: Server, body: string) => request('POST', `${s.url}/api/v1/import`, { headers: bearer(memory.adminToken), body, timeoutMs: 60_000 })
const noteRows = (text: string) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.table === 'quest_note').map((l) => l.row)

test('the migration gives up within its five seconds when the table is held, and changes nothing', { skip: OFF }, async () => {
  const held = background('begin; lock table memory.quest_note in access share mode; select pg_sleep(9); commit')
  for (let i = 0; !sql(`select 1 from pg_locks where relation = 'memory.quest_note'::regclass and mode = 'AccessShareLock' and granted and pid <> pg_backend_pid()`).length; i++) assert.ok(i < 50)
  const from = Date.now()
  assert.throws(() => apply(MIGRATION), /lock timeout/)
  assert.ok(Date.now() - from < 8000)
  assert.equal(hasColumn(), false)
  await held.done
})

test('the migration leaves every row of both accounts as it was, once and again', { skip: OFF }, () => {
  const was = [world(a), world(b)]
  for (const p of was) for (const t of ['entry', 'quest', 'quest_note', 'access_group', 'entry_grant']) assert.notEqual(p[t][0], '0', t)
  show('before')
  for (const round of ['once', 'again']) {
    apply(MIGRATION)
    assert.deepEqual([world(a), world(b)], was, round)
  }
  show('migrated')
  assert.equal(hasColumn(), true)
  assert.deepEqual(sql('select count(*)::int as n from memory.quest_note where record_no is not null'), [{ n: 0 }])
})

/** A quest from post to done, with what each call answered. Ids and times differ between two runs, so they are left out. */
async function lifetime(s: Server, p: Person) {
  const w = on(s, p), r = on(s, p, 'reader'), said: string[] = []
  const call = async (as: typeof w, tool: string, args: Record<string, unknown>) => {
    const x = await as(tool, args)
    said.push(`${tool} ${x.error} ${x.text.replaceAll(/#\d+|id: \d+/g, '#N').replaceAll(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, 'T').replaceAll(/quest-n-done\S*|links-are-fixed\S*|quest-\d+-done\S*/g, 'NOTE').replaceAll(/retrieval \S+/g, 'R')}`)
    return x.text
  }
  const id = Number(/#(\d+)/.exec(await call(w, 'post_quest', { title: 'Fix the links', brief: 'The links are old.', done_when: 'Each answers 200.', tags: ['legacy'] }))![1])
  await call(r, 'update_quest', { id, note: 'A comment.' })
  await call(w, 'claim_quest', { id })
  await call(r, 'claim_quest', { id })
  await call(w, 'update_quest', { id, note: '{"base":0,"rev":"r1"}' })
  await call(w, 'claim_quest', { id })
  await call(r, 'complete_quest', { id, evidence: 'x', entry_id: p.notes.open })
  await call(w, 'complete_quest', { id, evidence: 'Each answered 200.', entry_id: p.notes.open })
  await call(w, 'update_quest', { id, note: 'Late.' })
  await call(r, 'list_quests', { show: 'done', tag: 'legacy', limit: 1 })
  exec(`delete from memory.quest where id = ${id}`)
  return said
}

test('the older function runs on the new schema, and quests without a record go the same way on both', { skip: OFF }, async () => {
  const then = await lifetime(older, a)
  newer = await startSibling(memory, {})
  const now = await lifetime(newer, a)
  assert.equal(then.length, 10)
  const advice = ' To take it over, ask qa-writer to pass it on with abandon_quest {#N, reason, for: "qa-reader"}.'
  assert.equal(now.filter((line) => line.includes(advice)).length, 1, 'the one line that changed since')
  assert.deepEqual(now.map((line) => line.replace(advice, '')), then)
  // Quests from before the migration.
  const w = on(newer, a), read = await w('list_quests', { record: a.quests.claimed })
  assert.deepEqual((({ version, coverage, state, heldHere }) => [version, coverage.accounted, state, heldHere])(JSON.parse(read.text)), [0, 0, 'claimed', true])
  assert.ok(!(await w('update_quest', { id: a.quests.claimed, note: 'Still going.' })).error)
  // Clients that send null for what they leave out.
  assert.match((await w('list_quests', { show: 'open', record: null, after: null })).text, /open quest/)
  assert.match((await w('update_quest', { id: a.quests.claimed, note: 'And on.', record: null })).text, /^Noted on quest/)
})

test('one account never reads, writes, claims or finishes a record of another', { skip: OFF }, async () => {
  for (const p of [a, b]) {
    const r = await on(newer, p)('update_quest', { id: p.quests.claimed, note: 'Started.', record: { ...RECORD, decision: `${p.tag} keeps the key` } })
    assert.ok(!r.error, r.text)
  }
  const was = world(b), rec = () => sql(`select record_no, body, author from memory.quest_note where quest_id = ${b.quests.claimed} and record_no is not null`), recWas = rec()
  assert.equal(recWas.length, 1)
  for (const who of ['writer', 'reader'] as const) for (const q of [b.quests.claimed, b.quests.own, 987_654_321]) {
    const s = on(newer, a, who)
    for (const [tool, args] of [['list_quests', { record: q }], ['list_quests', { record: q, after: 0 }], ['claim_quest', { id: q }],
      ['update_quest', { id: q, note: 'x', record: RECORD }], ['update_quest', { id: q, note: 'x', record: { ...RECORD, base: 1 } }],
      ['complete_quest', { id: q, evidence: 'x', entry_id: a.notes.open }]] as const) {
      const r = await s(tool, args)
      assert.deepEqual([r.error, r.text], [true, `No quest #${q}.`], tool)
      assert.ok(!r.raw.includes('qb'))
    }
  }
  // The same on the tables, as the role every request has.
  const mine = (statement: string) => asTenant(a.o.id, statement)
  assert.deepEqual(mine(`select 1 from memory.quest_note where quest_id = ${b.quests.claimed}`), [])
  assert.deepEqual(mine(`update memory.quest_note set body = 'x', record_no = 9 where quest_id = ${b.quests.claimed} returning 1`), [])
  assert.deepEqual(mine(`delete from memory.quest_note where quest_id = ${b.quests.claimed} returning 1`), [])
  assert.equal((mine(`insert into memory.quest_note (owner_id, quest_id, author, kind, body, record_no) values ('${b.o.id}', ${b.quests.claimed}, 'x', 'progress', 'x', 2)`) as { code: string }).code, '42501')
  assert.equal((mine(`insert into memory.quest_note (quest_id, author, kind, body, record_no) values (${b.quests.claimed}, 'x', 'progress', 'x', 2)`) as { code: string }).code, '23503')
  // And a record number only goes on progress, once.
  assert.equal((mine(`insert into memory.quest_note (quest_id, author, kind, body, record_no) values (${a.quests.claimed}, 'x', 'comment', 'x', 2)`) as { code: string }).code, '23514')
  assert.equal((mine(`insert into memory.quest_note (quest_id, author, kind, body, record_no) values (${a.quests.claimed}, 'x', 'progress', 'x', 1)`) as { code: string }).code, '23505')
  assert.deepEqual([world(b), rec()], [was, recWas])
})

test('a record comes back from a backup, a backup from before records still loads, and an erased event leaves the quest usable', { skip: OFF }, async () => {
  const id = a.quests.claimed, w = on(newer, a), read = async (more = {}) => JSON.parse((await w('list_quests', { record: id, ...more })).text)
  assert.ok(!(await w('update_quest', { id, note: 'Checked.', record: { base: 1, rev: 'r1', source: 'turn-2', solo: 'one session here', evidence: 'Run 7: one receipt.', checks: ['B01 supported run 7'] } })).error)
  const checkpoint = await read(), page = await read({ after: 0, limit: 10 }), rows = () => sql(`select id, record_no, kind, body from memory.quest_note where record_no is not null order by id`), was = rows()
  assert.equal(checkpoint.version, 2)
  const own = (await at(newer).exported(a.o)).rows.quest_note
  assert.deepEqual(own.filter((r) => r.record_no !== null).map((r) => r.record_no).sort(), [1, 2], "the person's own export has the numbers")
  const full = await backup(newer)
  assert.equal(noteRows(full).filter((r) => r.record_no !== null).length, 3)
  assert.ok(noteRows(oldBackup).length && noteRows(oldBackup).every((r) => !('record_no' in r)))

  resetDatabase()
  tokens()
  const back = await load(newer, full)
  assert.equal(back.status, 200, back.text)
  assert.deepEqual([rows(), await read(), await read({ after: 0, limit: 10 })], [was, checkpoint, page])
  assert.equal(JSON.parse((await load(newer, full)).text).imported.quest_note, 0, 'a second load changes nothing')
  assert.ok(!(await w('update_quest', { id, note: 'Goes on.', record: { base: 2, rev: 'r1', source: 'turn-3', next: 'finish' } })).error)

  // What a restore over a later erase leaves of an older event.
  exec(`update memory.quest_note set body = '[redacted]' where quest_id = ${id} and record_no = 3`)
  const torn = await read()
  assert.deepEqual([torn.version, torn.unreadable, torn.coverage.accounted, torn.readyForReview], [3, 1, 0, false])
  const finish = () => w('complete_quest', { id, evidence: 'Each answered 200.', entry_id: a.notes.open })
  assert.match((await finish()).text, /checks resolved/)
  const restart = await w('update_quest', { id, note: 'Checked again.', record: { base: 3, rev: 'r2', from: 'r1', source: 'turn-4', activity: 'verify', solo: 'one session here', evidence: 'Run 8: one receipt.', checks: EVERY_CHECK } })
  assert.ok(!restart.error, restart.text)
  assert.equal(JSON.parse(restart.text).readyForReview, true)
  const done = await finish()
  assert.ok(!done.error, done.text)

  // From before records, on this release.
  resetDatabase()
  tokens()
  const older_ = await load(newer, oldBackup)
  assert.equal(older_.status, 200, older_.text)
  assert.equal(JSON.parse(older_.text).imported.quest_note, noteRows(oldBackup).length)
  assert.deepEqual([rows(), (await read()).version], [[], 0])
  assert.ok(!(await w('update_quest', { id, note: 'Started.', record: RECORD })).error, 'and its quests can start one')
  // Both accounts have one for what follows.
  assert.ok(!(await on(newer, b)('update_quest', { id: b.quests.claimed, note: 'Started.', record: RECORD })).error)
})

const left = (p: Person) => sql(OWNED_TABLES.map((t) => `select '${t}' as t, count(*)::int as n from memory.${t} where owner_id = '${p.o.id}'`).join(' union all ')).filter((r) => r.n)

test('deleting an account takes its records along and touches no one else', { skip: OFF }, async () => {
  assert.equal(sql(`select 1 from memory.quest_note where owner_id = '${b.o.id}' and record_no is not null`).length, 1)
  const was = world(a)
  const bye = await at(newer).me(b.o, 'DELETE', '/me', { confirm: b.o.email })
  assert.ok(bye.status < 300, bye.text)
  assert.deepEqual(left(b), [])
  assert.deepEqual(world(a), was)
})

test('the way back takes out the column and nothing else, the older function runs without it, and the way forward works again', { skip: OFF }, async () => {
  // The older function on the schema with the column and a record: it shows the event as a note, and renews.
  const id = a.quests.claimed, then = on(older, a)
  assert.match((await then('claim_quest', { id })).text, /"rev":"r1"/)
  assert.match((await then('update_quest', { id, note: 'From the older one.' })).text, /^Noted on quest/)
  const shared = background('begin; lock table memory.quest_note in access share mode; select pg_sleep(9); commit')
  for (let i = 0; !sql(`select 1 from pg_locks where relation = 'memory.quest_note'::regclass and mode = 'AccessShareLock' and granted and pid <> pg_backend_pid()`).length; i++) assert.ok(i < 50)
  assert.throws(() => exec(ROLLBACK), /lock timeout/)
  assert.equal(hasColumn(), true)
  await shared.done

  const full = await backup(older), was = world(a)
  for (const round of ['once', 'again']) {
    exec(ROLLBACK)
    assert.equal(hasColumn(), false)
    assert.deepEqual(world(a), was, round)
  }
  if (process.env.CLYDE_TABLE) for (const t of SHOWN) console.log(`| rolled back | ${a.tag} | ${t} | ${world(a)[t]} |`)
  assert.deepEqual(sql(`select 1 from pg_constraint where conrelid = 'memory.quest_note'::regclass and pg_get_constraintdef(oid) like '%record_no%'`), [])
  const lived = await lifetime(older, a)
  assert.equal(lived.length, 10)
  assert.ok(lived.some((l) => l.startsWith('complete_quest false Completed')), lived.join('\n'))
  assert.match((await then('update_quest', { id, note: 'Without the column.' })).text, /^Noted on quest/)
  const reader = on(older, a, 'reader')
  assert.match((await reader('get_entry', { id: a.notes.given })).text, /at seven/)
  assert.equal((await reader('get_entry', { id: a.notes.locked })).text, `No entry ${a.notes.locked}.`)
  // As the script says: a backup that names the column needs it.
  assert.equal((await load(older, full)).status, 500)

  apply(MIGRATION)
  const w = on(newer, a)
  assert.equal(JSON.parse((await w('list_quests', { record: id })).text).version, 0)
  assert.ok(!(await w('update_quest', { id, note: 'Again.', record: RECORD })).error)
})
