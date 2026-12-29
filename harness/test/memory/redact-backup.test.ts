/** Tier 3: what a redact took out stays out of every backup, whatever shape the backup has. The nightly export and the owner's own
 * carry the tables of access and of amnestics, forget and redact, an archive batch is gone through as base64 too, and the
 * confidence log and the shadow recalls are cleaned with the other logs. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { request } from '../../src/request.ts'
import { bearer, idOf, nonce, sha256 } from './bed.ts'
import { bedOf, COLD, newOwner, secretWord, type Owner } from './cleanup-bed.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({ MEMORY_STORAGE_TIMEOUT_MS: '15000' })
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

const LONG = 'The harbor lamp is checked at dawn and again at dusk by the crew. '
const SEVEN = ['redact_tombstone', 'forgotten_entry', 'amnestic_mask', 'entry_access_policy', 'entry_grant', 'principal_policy', 'grant_audit']
const LEDGER = ['redact_tombstone', 'forgotten_entry', 'amnestic_mask']
type Line = { table: string; row: Record<string, any>; export?: Record<string, unknown> }
const parse = (lines: string[]) => lines.map((l) => JSON.parse(l) as Line)
const from = async (o: Owner, tables: string[]) => (await bed.backup(memory.adminToken, tables)).filter((l) => JSON.parse(l).row.owner_id === o.id)
const load = (lines: (string | Line)[]) =>
  request('POST', `${memory.url}/api/v1/import`, { headers: { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson' },
    body: lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n', timeoutMs: 120_000 })
const good = async (lines: (string | Line)[]) => {
  const r = await load(lines)
  assert.equal(r.status, 200, r.text)
  return JSON.parse(r.text)
}
/** The owner's memory with nothing in it, bar their account and computers. */
function wipe(o: Owner) {
  const tables = sql(`select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attname = 'owner_id'
    where n.nspname = 'memory' and c.relkind = 'r' and c.relname not in ('account', 'device', 'entitlement', 'usage', 'burst')`).map((r) => r.t)
  exec(`set session_replication_role = replica; ${tables.map((t) => `delete from memory.${t} where owner_id = '${o.id}';`).join(' ')} set session_replication_role = default;`)
  for (const name of [...memory.storage!.objects.keys()]) if (name.includes(o.id)) memory.storage!.objects.delete(name)
}
async function confirmed(o: Owner, body: Record<string, unknown>) {
  const p = await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', ...body })
  assert.equal(p.status, 200, p.text)
  const seen = await bed.me(o, 'GET', `/me/cleanup/${p.data.id}`)
  const c = await bed.me(o, 'POST', `/me/cleanup/${p.data.id}/confirm`, { expected_chain_hash: seen.data.chain_hash })
  assert.equal(c.status, 200, c.text)
  return p.data.id as string
}
const finished = async (o: Owner, job: string) => assert.equal(await bed.sweepUntil(o, job, ['completed', 'needs_attention']), 'completed')

/** An owner with a note to erase and one to scrub, both named or quoted in the confidence log and the shadow recalls. */
async function world(tag: string) {
  const o = newOwner(tag), s = await bed.open(o, { name: `${tag}-${nonce()}` }), gone = secretWord(), word = secretWord()
  const save = async (args: Record<string, unknown>) => {
    const r = await s.send('remember', { pattern: 'observations', evidence: 'Tier 3 made it.', ...args })
    assert.ok(!r.error, r.text)
    return idOf(r.text)
  }
  const E = await save({ title: `Lighthouse ${gone}`, body: `${LONG}The ${gone} lamp is cracked.` })
  const S = await save({ title: 'Lighthouse stairs and the key to them', body: `${LONG}The key is ${word}.` })
  const K = await save({ title: 'Lighthouse paint for the outer wall', body: `${LONG}The paint is white.` })
  assert.ok(!(await s.send('recall', { query: 'lighthouse lamp' })).error)
  const [{ rid }] = sql(`select id as rid from memory.retrieval where owner_id = '${o.id}' limit 1`)
  const set = sql(`select id from memory.param_set order by id limit 2`).map((r) => r.id)
  exec(`delete from memory.confidence_log where owner_id = '${o.id}'; delete from memory.shadow_retrieval where owner_id = '${o.id}';
    insert into memory.confidence_log (owner_id, target, reason) values
      ('${o.id}', 'entry:${E}', 'about the note'), ('${o.id}', 'link:${E}|relates|${K}', 'from it'), ('${o.id}', 'link:${K}|relates|${E}', 'to it'),
      ('${o.id}', 'entry:${S}', 'it said ${word}'), ('${o.id}', 'entry:${K}', 'white paint');
    insert into memory.shadow_retrieval (owner_id, retrieval_id, param_set, status, ranking, delivered) values
      ('${o.id}', '${rid}', '${set[0]}', 'ranked', '[{"id": "${E}", "why": "${gone}"}, {"id": "${K}", "why": "saw ${word}"}]', '["${E}", "${K}"]');`)
  return { o, s, E, S, K, gone, word, save }
}
const LOGS = ['confidence_log', 'shadow_retrieval']
const targets = (o: Owner) => sql(`select target, reason from memory.confidence_log where owner_id = '${o.id}' order by id`).map((r) => [r.target, r.reason])

test('a redact cleans the confidence log and the shadow recalls, links to an erased note included', { skip: SKIP }, async () => {
  const { o, E, S, K, gone, word } = await world('lg')
  await finished(o, await confirmed(o, { mode: 'entry', ids: [E] }))
  assert.deepEqual(targets(o), [[`entry:${S}`, `it said ${word}`], [`entry:${K}`, 'white paint']], 'nothing names the erased note, on either end of a link')
  await finished(o, await confirmed(o, { mode: 'spans', ids: [S], spans: [word] }))
  assert.deepEqual(targets(o).map(([t]) => t), [`entry:${S}`, `entry:${K}`])
  for (const w of [gone, word, E]) assert.deepEqual(bed.hits(o.id, w), [], `${w} is nowhere`)
})

test('an export while a redact is at work leaves out its words in every log, and the nightly script takes it', { skip: SKIP }, async () => {
  const { o, E, S, gone, word } = await world('ex'), backup = `redact-backup-${nonce()}${nonce()}`
  exec(`insert into memory.setting (name, value) values ('backup_token_sha256', '${sha256(backup)}'), ('backup_owners', '${o.id}') on conflict (name) do update set value = excluded.value`)
  const old = await from(o, LOGS)
  assert.ok(old.some((l) => l.includes(gone)) && old.some((l) => l.includes(word)))
  const jobs = [await confirmed(o, { mode: 'entry', ids: [E] }), await confirmed(o, { mode: 'spans', ids: [S], spans: [word] })]
  const seen = await from(o, LOGS), mine = await bed.exported(o)
  for (const w of [gone, word, E]) {
    assert.ok(!seen.some((l) => l.includes(w)), `/export has ${w}`)
    for (const t of LOGS) assert.ok(!JSON.stringify(mine.rows[t] ?? []).includes(w), `/me/export has ${w} in ${t}`)
  }
  assert.ok(parse(seen).every((l) => l.export?.active_redact_jobs === 2), 'each line says what was at work')
  const page = await bed.call('GET', '/export?table=confidence_log', bearer(backup))
  assert.ok(Number(page.headers['x-withheld']) >= 3, 'the lines left out are counted')
  const run = spawnSync('python3', [join(repoRoot(), 'memory/backup/export.py')], { encoding: 'utf8', maxBuffer: 1 << 28,
    env: { ...process.env, MEMORY_URL: memory.url, MEMORY_BACKUP_TOKEN: backup, MEMORY_BACKUP_WAIT: '0.01', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } })
  assert.equal(run.status, 0, run.stderr)
  const night = run.stdout.split('\n').filter((l) => /^\{"table":"(confidence_log|shadow_retrieval)"/.test(l) && l.includes(o.id))
  assert.ok(night.length && ![gone, word, E].some((w) => night.some((l) => l.includes(w))), 'nor does the nightly copy have them')
  // A redact waits for an export under way, so the export ends first.
  exec(`delete from memory.setting where name in ('backup_owners', 'backup_token_sha256', 'export_active_until')`)
  for (const job of jobs) await finished(o, job)
})

test('an old backup brings back no words in the confidence log or the shadow recalls', { skip: SKIP }, async () => {
  const { o, E, S, K, gone, word } = await world('rs')
  const tables = [...LEDGER, 'source', 'entry', 'mcp_session', 'retrieval', ...LOGS], old = await from(o, tables)
  await finished(o, await confirmed(o, { mode: 'entry', ids: [E] }))
  await finished(o, await confirmed(o, { mode: 'spans', ids: [S], spans: [word] }))
  const now = await from(o, tables), ledger = now.filter((l) => LEDGER.includes(JSON.parse(l).table))
  wipe(o)
  await good(ledger)
  const r = await good(old)
  assert.ok(r.withheld >= 4 && !r.skipped && r.imported.entry >= 1, JSON.stringify(r))
  for (const w of [gone, word, E]) assert.deepEqual(bed.hits(o.id, w), [], `${w} did not come back`)
  assert.deepEqual(targets(o), [[`entry:${S}`, '[redacted]'], [`entry:${K}`, '[redacted]']])
  assert.deepEqual(sql(`select ranking, delivered from memory.shadow_retrieval where owner_id = '${o.id}'`), [{ ranking: [], delivered: [K] }])
  // Today's backup was clean when it was made, so its text comes back whole.
  wipe(o)
  await good(now)
  assert.deepEqual(targets(o).at(-1), [`entry:${K}`, 'white paint'])
})

test('an archive batch in base64 is gone through on a restore, in Postgres or in Storage', { skip: SKIP }, async () => {
  const o = newOwner('b6'), gone = secretWord(), word = secretWord()
  const E = `cold-gone-${nonce()}`, S = `cold-scrub-${nonce()}`, K = `cold-kept-${nonce()}`, alone = `cold-alone-${nonce()}`
  bed.coldBatch(o.id, [{ id: E, title: `Buoy ${gone}`, body: `The ${gone} buoy.` }, { id: S, title: 'Buoy chain and the lock on it', body: `${LONG}The lock is ${word}.` },
    { id: K, title: 'Buoy paint', body: 'Red paint.', links: [{ dir: 'to', type: 'relates', other: E, weight: 1 }] }])
  bed.coldBatch(o.id, [{ id: alone, title: `Anchor ${gone}`, body: 'Heavy.' }])
  const old = await from(o, ['blob']), batches = parse(old).filter((l) => l.row.media_type === COLD)
  assert.equal(batches.length, 2)
  for (const b of batches) assert.ok(Buffer.from(b.row.content.base64, 'base64').includes(gone), 'the export carries a batch as base64, with the words inside it')
  await finished(o, await confirmed(o, { mode: 'entry', ids: [E, alone] }))
  await finished(o, await confirmed(o, { mode: 'spans', ids: [S], spans: [word] }))
  const ledger = await from(o, LEDGER)
  // Line breaks in the base64, as some tools write it, and a batch that says Postgres held it.
  const wrapped = batches.map((b) => ({ ...b, row: { ...b.row, content: { base64: b.row.content.base64.replace(/(.{76})/g, '$1\n') } } }))
  const inDb = batches.map((b) => ({ ...b, row: { ...b.row, stored: 'db' } }))
  for (const [how, lines] of [['as exported', batches], ['wrapped', wrapped], ['from Postgres', inDb]] as const) {
    wipe(o)
    await good(ledger)
    const r = await good(lines)
    assert.equal(r.withheld, 1, `${how}: the batch with nothing left stays out: ${JSON.stringify(r)}`)
    for (const w of [gone, word, E, alone]) assert.deepEqual(bed.hits(o.id, w), [], `${how}: ${w} did not come back`)
    const stored = sql(`select sha256, size, content is not null as here from memory.blob where owner_id = '${o.id}' and media_type = '${COLD}'`)
    assert.equal(stored.length, 1, how)
    if (!stored[0].here) {
      const bytes = memory.storage!.objects.get(`${o.id}/${stored[0].sha256}`)!.bytes
      assert.deepEqual([sha256(bytes), bytes.length], [stored[0].sha256, Number(stored[0].size)], `${how}: the file is the one its row names`)
    }
    const read = await (await bed.open(o, { name: `b6-${nonce()}` })).send('search_archive', { query: 'buoy paint', include: 'cold' })
    assert.ok(read.text.includes('Buoy paint') && !read.raw.includes(gone) && !read.raw.includes(word), `${how}: ${read.text}`)
  }
  wipe(o)
  await good(ledger)
  const broken = await load([{ ...batches[0], row: { ...batches[0].row, content: { base64: '*not base64*' } } }])
  assert.equal(broken.status, 422, broken.text)
  // A batch nobody can read may hold anything.
  const junk = Buffer.from(`{"id": "${E}", "title": "${gone}`)
  assert.equal((await good([{ table: 'blob', row: { ...batches[0].row, sha256: sha256(junk), size: junk.length, content: { base64: junk.toString('base64') } } }])).withheld, 1)
  assert.deepEqual(bed.hits(o.id, gone), [])
})

test('both exports carry the seven tables, and what amnestics masks as it was written', { skip: SKIP }, async () => {
  const { o, s, S, E, K, word, save } = await world('sv')
  const [{ principal }] = sql(`select principal from memory.agent_binding where owner_id = '${o.id}' limit 1`)
  exec(`insert into memory.principal_policy (owner_id, principal, role_tags) values ('${o.id}', '${principal}', '{crew}')`)
  await save({ title: 'Lighthouse rota for one keeper', body: 'Only one.', readers: '@author' })
  const mask = await s.send('amnestics', { ids: [S], spans: [word] })
  assert.ok(!mask.error, mask.text)
  exec(`insert into memory.forgotten_entry (owner_id, forget_group_id, entry_id, actor) values ('${o.id}', gen_random_uuid(), '${K}', 'owner');
    insert into memory.grant_audit (owner_id, actor, target_type, target_id, action) values ('${o.id}', 'owner', 'entry', '${S}', 'seed')`)
  await finished(o, await confirmed(o, { mode: 'entry', ids: [E] }))
  const nightly = parse(await from(o, [...SEVEN, 'entry'])), mine = await bed.exported(o)
  for (const t of SEVEN) {
    assert.ok(nightly.some((l) => l.table === t), `/export has ${t}`)
    assert.ok(mine.rows[t]?.length, `/me/export has ${t}`)
  }
  // The mask hides the words from agents alone. The owner's copies keep them.
  assert.ok(nightly.find((l) => l.table === 'entry' && l.row.id === S)!.row.body.includes(word))
  assert.ok(mine.rows.entry.find((r) => r.id === S).body.includes(word))
  assert.ok(!(await s.send('get_entry', { id: S })).raw.includes(word))
})

test('a restore keeps the judgements, vectors and uploads of live notes, and holds back those of erased and scrubbed ones', { skip: SKIP }, async () => {
  const { o, S, K, word, save } = await world('jc'), file = `The lamp room plan ${secretWord()}.`, gone = secretWord()
  const E = await save({ title: `Lighthouse plan ${gone}`, body: LONG, artifacts: [{ name: 'plan.md', kind: 'document', text: file }] })
  const erasedFile = sql(`select sha256 from memory.entry_blob where owner_id = '${o.id}' and entry_id = '${E}'`)[0].sha256, otherFile = sha256(`unrelated ${nonce()}`)
  exec([E, S, K].map((id) => `
    insert into memory.judge_cache (owner_id, query_sha, entry_id, content_sha, judge_version, p) values ('${o.id}', 'q', '${id}', 'c', 'v', 0.5);
    insert into memory.entry_embedding (owner_id, entry_id, model, content_sha256, embedding) values ('${o.id}', '${id}', 'm', 'c', array_fill(0.1, array[1024])::extensions.vector)
      on conflict (owner_id, entry_id) do nothing;`).join('') + [erasedFile, otherFile].map((sha) => `
    insert into memory.upload (owner_id, sha256, principal, size, media_type) values ('${o.id}', '${sha}', 'seed-device', 4, 'text/plain') on conflict do nothing;`).join(''))
  const held = (table: string, col: string) => sql(`select distinct ${col} as v from memory.${table} where owner_id = '${o.id}'`).map((r) => r.v as string).sort()
  const kept = () => ({ judge_cache: held('judge_cache', 'entry_id'), entry_embedding: held('entry_embedding', 'entry_id'), upload: held('upload', 'sha256') })
  const all = kept(), tables = [...LEDGER, 'source', 'entry', 'blob', 'entry_blob', 'entry_embedding', 'judge_cache', 'upload'], old = await from(o, tables)
  assert.deepEqual(all.judge_cache, [E, S, K].sort())
  assert.ok([E, S, K].every((id) => all.entry_embedding.includes(id)) && [erasedFile, otherFile].every((sha) => all.upload.includes(sha)))
  // With nothing erased, a restore brings everything back.
  wipe(o)
  assert.equal((await good(old)).skipped, undefined)
  assert.deepEqual(kept(), all)
  await finished(o, await confirmed(o, { mode: 'entry', ids: [E] }))
  await finished(o, await confirmed(o, { mode: 'spans', ids: [S], spans: [word] }))
  const ledger = await from(o, LEDGER)
  wipe(o)
  await good(ledger)
  assert.equal((await good(old)).skipped, undefined)
  const now = kept()
  for (const [table, ids] of [['judge_cache', now.judge_cache], ['entry_embedding', now.entry_embedding]] as const) {
    assert.ok(ids.includes(K), `${table}: the live note's is back`)
    assert.ok(!ids.includes(E), `${table}: the erased note's is not`)
    assert.ok(!ids.includes(S), `${table}: nor is the scrubbed note's, made from the words that went`)
  }
  assert.ok(now.upload.includes(otherFile), 'an unrelated upload is back')
  assert.ok(!now.upload.includes(erasedFile), 'an upload of the erased file is not')
})
