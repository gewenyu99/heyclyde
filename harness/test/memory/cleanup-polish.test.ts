/** Tier 3: what the second pair of reviews of amnestics, forget and redact found, one test per finding. Each failed on the code they read. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { waitFor } from '../helpers.ts'
import { bearer, idOf, nonce, sha256, upload } from './bed.ts'
import { bedOf, COLD, lit, newOwner, secretWord, type Owner } from './cleanup-bed.ts'
import { background, exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

const BACKUP = 'polish-backup-token-0000000000000000000'
let memory: RealMemory
let bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({ MEMORY_STORAGE_TIMEOUT_MS: '15000' })
  bed = bedOf(memory)
  exec(`insert into memory.setting (name, value) values ('backup_token_sha256', '${sha256(BACKUP)}') on conflict (name) do update set value = excluded.value`)
})
after(async () => {
  await memory?.close()
})

type Session = Awaited<ReturnType<typeof bed.open>>
const count = (statement: string) => Number(sql(`select count(*)::int as n from ${statement}`)[0].n)
const LONG = 'The harbor crew checks the ropes on every boat at dawn. '
async function save(s: Session, payload: Record<string, unknown>) {
  const r = await s.send('remember', { pattern: 'observations', evidence: 'Tier 3 made it.', ...payload })
  assert.ok(!r.error, r.text)
  return idOf(r.text)
}
const ask = async (o: Owner, body: Record<string, unknown>) => {
  const r = await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', ...body })
  assert.equal(r.status, 200, r.text)
  return r.data
}
const yes = (o: Owner, seen: { id: string; chain_hash: string }) => bed.me(o, 'POST', `/me/cleanup/${seen.id}/confirm`, { expected_chain_hash: seen.chain_hash })
async function settle(o: Owner, body: Record<string, unknown>) {
  const seen = await ask(o, body), done = await yes(o, seen)
  assert.equal(done.status, 200, done.text)
  return seen
}
const finish = async (o: Owner, id: string) => assert.equal(await bed.sweepUntil(o, id, ['completed', 'needs_attention']), 'completed')
const messages = (o: Owner) => sql(`select body from memory.message where owner_id = '${o.id}' order by id`).map((r) => r.body as string)
const say = async (s: Session, body: string) => assert.ok(!(await s.send('post_message', { to: 'claude', body })).error)
/** A second computer of the same owner, so another sign-in. */
async function second(o: Owner) {
  const token = `device-2-${nonce()}${nonce()}`
  exec(`insert into memory.device (name, token_sha256, owner_id) values ('second-${nonce()}', '${sha256(token)}', '${o.id}')`)
  return await bed.open({ id: o.id, token }, { name: `second-${nonce()}` })
}
/** Runs SQL in one transaction that waits some seconds in the middle, and gives back once it waits. */
async function slowly(first: string, then: string, seconds = 3) {
  const mark = nonce(), work = background(`${first}; select pg_sleep(${seconds}) /* ${mark} */; ${then}`)
  await waitFor(() => count(`pg_stat_activity where wait_event = 'PgSleep' and query like '%${mark}%'`) > 0 || null, 20_000, 'the other transaction')
  return work
}
const TABLES = ['redact_tombstone', 'forgotten_entry', 'amnestic_mask', 'source', 'entry', 'link', 'blob', 'entry_blob', 'entry_provenance', 'mcp_session', 'retrieval', 'feedback', 'message', 'quest', 'quest_note', 'quest_blob']
const backup = async (o: Owner) => (await bed.backup(memory.adminToken, TABLES)).filter((l) => JSON.parse(l).row.owner_id === o.id)
const isLedger = (l: string) => /^\{"table":"(redact_tombstone|forgotten_entry|amnestic_mask)"/.test(l)
/** Empties the owner's memory and loads these backups, each part in calls of its own. */
async function restore(o: Owner, ...parts: string[][]) {
  const wipe = sql(`select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attname = 'owner_id'
    where n.nspname = 'memory' and c.relkind = 'r' and c.relname not in ('account', 'device', 'entitlement', 'usage', 'burst')`).map((r) => r.t)
  exec(`set session_replication_role = replica; ${wipe.map((t) => `delete from memory.${t} where owner_id = '${o.id}';`).join(' ')} set session_replication_role = default;`)
  for (const name of [...memory.storage!.objects.keys()]) if (name.includes(o.id)) memory.storage!.objects.delete(name)
  for (const part of parts) {
    if (!part.length) continue
    const r = await request('POST', `${memory.url}/api/v1/import`, { headers: { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson' }, body: part.join('\n') + '\n', timeoutMs: 120_000 })
    assert.equal(r.status, 200, r.text)
  }
}

test('P0-1: an erase takes the sentences that quote the note, and leaves the rest of every message and quest file', { skip: SKIP }, async () => {
  const o = newOwner('p0'), s = await bed.open(o, { name: `p0-${nonce()}` }), word = secretWord()
  const common = 'Tests pass and the build is green.', licence = 'Permission is hereby granted, free of charge, to any person obtaining a copy'
  const late = `the spare key hangs behind the blue door of the pump house, and ${word} opens the lock on it`
  const code = `// ${licence}\nexport const tide = 4\nexport const boats = ['Anna', 'Bella']\n`
  const holder = await save(s, { title: 'Tide tool of the harbor office', body: 'Prints the tide.', artifacts: [
    { name: 'tide.ts', kind: 'document', text: code }, { name: 'walk.md', kind: 'document', text: `Walk the pier first.\nThen remember that ${late}.\nLock up after.\n` }] })
  const shas = Object.fromEntries(sql(`select name, sha256 from memory.entry_blob where owner_id = '${o.id}'`).map((r) => [r.name, r.sha256]))
  assert.ok(!(await s.send('post_quest', { title: 'Fix the tide tool', brief: 'It prints the wrong hour.', done_when: 'It is right.', artifacts: ['tide.ts', 'walk.md'].map((name) => ({ name, sha256: shas[name] })) })).error)
  exec(`delete from memory.link where owner_id = '${o.id}' and '${holder}' in (src, dst); delete from memory.entry where owner_id = '${o.id}' and id = '${holder}'`)

  const id = await save(s, { title: 'Pump house routine for the night shift', body: `${LONG.repeat(3)}${common} Also ${late}.`, artifacts: [{ name: 'LICENSE', kind: 'document', text: `MIT License\n\n${licence}\n` }] })
  await save(s, { title: 'Release notes of the week for the tide tool', body: `${common} The release went out.` })
  await say(s, `${common} The tide table is on the wall.`)
  await say(s, `Hello. You wrote that ${late}. Lunch is at noon.`)

  const seen = await ask(o, { mode: 'entry', ids: [id] })
  assert.equal(seen.counts.messages, 1, 'what another note says too is no quote of this one')
  assert.equal(seen.also_changes?.messages.length, 1, 'the owner sees which messages')
  assert.ok(seen.also_changes.messages[0].body.startsWith('Hello. You wrote'))
  assert.deepEqual(seen.also_changes.quest_files.map((f: any) => [f.name, f.change]).sort(), [['tide.ts', 'lines_removed'], ['walk.md', 'lines_removed']], 'and which quest files')
  assert.match(seen.quotes, /spans/, 'and that a reworded quote needs another redact')
  // What was shown is what is confirmed: a new message that quotes the note changes it.
  await say(s, `Again: ${late}.`)
  assert.equal((await yes(o, seen)).status, 409)
  const again = (await bed.me(o, 'GET', `/me/cleanup/${seen.id}`)).data
  assert.equal(again.counts.messages, 2)
  assert.equal((await yes(o, again)).status, 200)
  await finish(o, seen.id)

  assert.deepEqual(messages(o), [`${common} The tide table is on the wall.`, 'Hello. [redacted] Lunch is at noon.', '[redacted]'])
  const file = (name: string) => Buffer.from(sql(`select encode(b.content, 'hex') as h from memory.quest_blob q join memory.blob b on b.owner_id = q.owner_id and b.sha256 = q.sha256 where q.owner_id = '${o.id}' and q.name = '${name}'`)[0].h, 'hex').toString()
  assert.equal(file('tide.ts'), "[redacted]\nexport const tide = 4\nexport const boats = ['Anna', 'Bella']\n", 'one line goes, and the program stays')
  assert.equal(file('walk.md'), 'Walk the pier first.\n[redacted]\nLock up after.\n')
  assert.deepEqual(bed.hits(o.id, word), [])
})

test("N3, P2-4: an erase takes the password a note names, and the name of its own file on a quest", { skip: SKIP }, async () => {
  const o = newOwner('n3'), s = await bed.open(o, { name: `n3-${nonce()}` }), fw = secretWord(), pass = `Tr0ub4dor&${secretWord(6)}`
  const id = await save(s, { title: 'Office network for guests of the harbor', body: 'See the plan.', artifacts: [{ name: `plan-${fw}.md`, kind: 'document', text: LONG.repeat(3) }] })
  exec(`update memory.entry set body = ${lit(`The wifi password: ${pass}. The alarm code is ${fw}.`)} where owner_id = '${o.id}' and id = '${id}'`)
  const [f] = sql(`select sha256 from memory.entry_blob where owner_id = '${o.id}'`)
  assert.ok(!(await s.send('post_quest', { title: 'Check the plan', brief: 'Look.', done_when: 'Done.', artifacts: [{ name: `quest-${fw}.md`, sha256: f.sha256 }] })).error)
  await say(s, 'placeholder')
  await say(s, `FYI the alarm code is ${fw}`)
  exec(`update memory.message set body = ${lit(`use ${pass} to get in`)} where owner_id = '${o.id}' and body = 'placeholder'`)
  const seen = await ask(o, { mode: 'entry', ids: [id] })
  assert.deepEqual(seen.also_changes?.quest_files.map((q: any) => [q.name, q.change, q.name_changes]), [[`quest-${fw}.md`, 'replaced', true]])
  assert.equal((await yes(o, seen)).status, 200)
  await finish(o, seen.id)
  assert.deepEqual(messages(o), ['use [redacted] to get in', 'FYI the alarm code is [redacted]'])
  assert.equal(sql(`select name from memory.quest_blob where owner_id = '${o.id}'`)[0].name, '[redacted].md')
  for (const w of [fw, pass]) assert.deepEqual(bed.hits(o.id, w), [])
})

test('N1, P2-2: a note archived between the confirm and the sweep keeps its newest text', { skip: SKIP }, async () => {
  const o = newOwner('n1'), s = await bed.open(o, { name: `n1-${nonce()}` }), word = secretWord()
  const id = await save(s, { title: 'Rope locker door code for the harbor crew', body: `NEWVERSION ${LONG}The code is ${word}.` })
  await save(s, { title: 'Rope locker has a new lock now', body: LONG, supersedes: [id] })
  const old = bed.coldBatch(o.id, [{ id, title: 'Rope locker', body: `OLDVERSION code ${word}` }])
  const reads = async () => /(OLD|NEW)VERSION/.exec((await s.send('get_entry', { id })).text)?.[0]
  const seen = await settle(o, { mode: 'spans', ids: [id], spans: [word] })
  await bed.archiveNow(o)
  assert.equal(count(`memory.entry where owner_id = '${o.id}' and id = '${id}'`), 0, 'the archive took it')
  assert.equal(await reads(), 'NEWVERSION', 'before the sweep')
  assert.ok((await bed.exported(o)).rows.blob.some((b) => Buffer.from(b.content?.base64 ?? '', 'base64').includes('NEWVERSION')), 'in an export too')
  await finish(o, seen.id)
  assert.equal(await reads(), 'NEWVERSION', 'and after it')
  assert.ok(!memory.storage!.objects.has(`${o.id}/${old}`))
  assert.ok([...memory.storage!.objects].some(([name, x]) => name.startsWith(o.id) && x.bytes.includes('NEWVERSION')))
  assert.deepEqual(bed.hits(o.id, word), [])
})

test("P1-1: the limit of ten strings says nothing of what another agent masked, and a refused call uses up the hour", { skip: SKIP }, async () => {
  const o = newOwner('ten'), s = await bed.open(o, { name: `ten-${nonce()}` }), other = await second(o), pin = secretWord(8)
  const outcomes = []
  for (const guess of [pin, secretWord(8)]) {
    // Each note has a file of its own, since a file one mask covers can't be cited again.
    const { sha } = await upload(s.send, Buffer.from(`${LONG.repeat(6000)}The pin is ${pin}. ${nonce()}\n`), 'text/plain')
    const id = await save(s, { title: `Vault notes ${nonce()} for the crew`, body: `The pin is ${pin}, and the vault is under the stairs behind the coats and the umbrellas.`, artifacts: [{ name: 'log.txt', sha256: sha }] })
    const hidden = await other.send('amnestics', { ids: [id], spans: [pin] })
    assert.ok(!hidden.error, hidden.text)
    const junk = await s.send('amnestics', { ids: [id], spans: Array.from({ length: 9 }, () => secretWord(9)) })
    assert.ok(!junk.error, junk.text)
    const tries = []
    for (let i = 0; i < 2; i++) tries.push(await s.send('amnestics', { ids: [id], spans: [guess] }))
    outcomes.push(tries.map((t) => [t.error, t.text]))
  }
  assert.deepEqual(outcomes[0], outcomes[1], 'a right guess answers as a wrong one')
  assert.equal(outcomes[0][1][0], true, 'the same string twice counts twice')

  const o2 = newOwner('hour'), a = await bed.open(o2, { name: `hour-${nonce()}` })
  const id = await save(a, { title: 'Bakery hours in the old town', body: 'The bakery opens at seven and closes at noon on weekdays, except in August.' })
  assert.ok(!(await a.send('amnestics', { ids: [id], spans: ['August'] })).error)
  exec(`insert into memory.amnestic_mask (owner_id, entry_id, fields, spans, applied_by) select '${o2.id}', 'old-' || i, '{body}', '["xxxx"]', (select applied_by from memory.amnestic_mask where owner_id = '${o2.id}' limit 1)
    from generate_series(1, 197) i`)
  for (const spans of [['The bakery opens at seven and closes at noon'], ['not in there']]) assert.ok((await a.send('amnestics', { ids: [id], spans })).error)
  const spent = await a.send('amnestics', { ids: [id], spans: ['weekdays'] })
  assert.ok(spent.error && /hour/.test(spent.text), `two refused calls used the last two: ${spent.text}`)
})

test('P2-5, P2-6: the 35% goes by what an agent can read, and holds for a file name too', { skip: SKIP }, async () => {
  const o = newOwner('len'), s = await bed.open(o, { name: `len-${nonce()}` }), other = await second(o)
  const seen = 'It opens the gate by the cannery, then the long shed, then the small one beside the old crane yard, ok.'
  const mask = async (hidden: string, spans: string[]) => {
    const id = await save(s, { title: `Gate order ${nonce()} for the crew of the night`, body: `${hidden} ${seen}` })
    assert.ok(!(await other.send('amnestics', { ids: [id], spans: [hidden], fields: ['body'] })).error)
    return (await s.send('amnestics', { ids: [id], spans, fields: ['body'] })).error
  }
  const short = secretWord(5), long = secretWord(30)
  for (const [n, refused] of [[32, false], [40, true]] as const) {
    assert.deepEqual([await mask(short, [seen.slice(0, n)]), await mask(long, [seen.slice(0, n)])], [refused, refused], `${n} of ${seen.length} characters, whatever is hidden before them`)
  }
  const id = await save(s, { title: 'Crane drawings for the new northern quay', body: 'Attached.', artifacts: [{ name: 'harbor-merger-plan.md', kind: 'document', text: LONG }] })
  const name = await s.send('amnestics', { ids: [id], spans: ['harbor-merger-plan'] })
  assert.ok(name.error && name.text.includes('35%') && !/\bname\b/i.test(name.text), `a whole name is too much, and the answer is the same as for a text: ${name.text}`)
  assert.equal(count(`memory.amnestic_mask where owner_id = '${o.id}' and entry_id = '${id}'`), 0)
})

test("P1-2: a search by project finds nothing under a name the owner masked", { skip: SKIP }, async () => {
  const o = newOwner('pj'), s = await bed.open(o, { name: `pj-${nonce()}` }), place = `pier-${nonce()}`, member = `load-${nonce()}`, archived = `cold-${nonce()}`
  exec(['projects', 'decisions'].map((pattern) => `insert into memory.entry (owner_id, id, pattern, title, body, authority, scope, sensitivity, lang, evidence_kind, evidence, project, project_slug, transferability, kind, confidence)
    values ('${o.id}', '${pattern === 'projects' ? place : member}', '${pattern}', 'Pier load limits ${pattern}', 'Twelve tons at most.', 'draft', 'global', 'normal', 'en', 'summary', 'A test.', '${place}', 'harborworks/pier', 'project', 'observation', 0.8)`).join(';'))
  bed.coldBatch(o.id, [{ id: archived, title: 'Pier load limits before', body: 'Ten tons at most.', project: place, project_slug: 'harborworks/pier', transferability: 'project', confidence: 0.5 }])
  const find = async (project?: string) => {
    const out: string[] = []
    for (const arm of ['hybrid', 'index', 'spreading']) {
      const r = await (await bed.open(o, { arm })).send('recall', { query: 'pier load limits', ...(project ? { project } : {}) })
      if (r.text.includes(member)) out.push(arm)
    }
    for (const include of ['all', 'cold']) {
      const r = await s.send('search_archive', { query: 'pier load limits', include, ...(project ? { project } : {}) })
      if (r.text.includes(include === 'cold' ? archived : member)) out.push(`search_archive ${include}`)
    }
    return out
  }
  const everywhere = ['hybrid', 'index', 'spreading', 'search_archive all', 'search_archive cold']
  assert.deepEqual(await find('harborworks/pier'), everywhere)
  assert.equal((await bed.me(o, 'POST', '/me/amnestics', { ids: [place, member, archived], spans: ['harborworks/pier'], fields: ['project_slug'] })).status, 200)
  assert.deepEqual(await find('harborworks/pier'), [], 'the right name answers as a wrong one')
  assert.deepEqual(await find(), everywhere, 'and the notes are still found without it')
})

test("P1-3: a quest's briefing masks the name of a masked note's file", { skip: SKIP }, async () => {
  const o = newOwner('br'), s = await bed.open(o, { name: `br-${nonce()}` }), word = secretWord(), name = `drawing-of-the-second-northern-crane-${word}.txt`
  const id = await save(s, { title: 'Drawings for the crane at the north quay', body: 'Attached.', artifacts: [{ name, kind: 'document', text: LONG }] })
  const [f] = sql(`select sha256 from memory.entry_blob where owner_id = '${o.id}'`)
  const quest = await s.send('post_quest', { title: 'Read the drawing', brief: 'Read it.', done_when: 'Read.', artifacts: [{ name, sha256: f.sha256 }] })
  assert.ok(!quest.error, quest.text)
  const masked = await s.send('amnestics', { ids: [id], spans: [word] })
  assert.ok(!masked.error, masked.text)
  const claimed = await s.send('claim_quest', { id: Number(sql(`select id from memory.quest where owner_id = '${o.id}'`)[0].id) })
  assert.ok(!claimed.error && claimed.text.includes('drawing-of-the-second-northern-crane-[redacted].txt'), claimed.text)
  assert.ok(!claimed.raw.includes(word))
})

test('P1-4: an erase waits out a long Storage outage and finishes by itself', { skip: SKIP }, async () => {
  const o = newOwner('out'), s = await bed.open(o, { name: `out-${nonce()}` }), word = secretWord()
  const { sha } = await upload(s.send, Buffer.from(`${LONG.repeat(6000)}Mind that ${word} is the word for the winch.\n`), 'text/plain')
  const id = await save(s, { title: 'Winch manual for the crew of the crane', body: 'Attached.', artifacts: [{ name: 'manual.txt', sha256: sha }] })
  await say(s, `Mind that ${word} is the word for the winch.`)
  const state = () => sql(`select state, attempts from memory.redact_job where owner_id = '${o.id}'`)[0]
  memory.storage!.mode.status = 500
  try {
    await settle(o, { mode: 'entry', ids: [id] })
    for (let i = 1; i <= 4; i++) {
      await bed.cron('/redact/sweep?sync=1')
      assert.deepEqual(state(), { state: 'running', attempts: i }, `sweep ${i} with Storage down`)
    }
    // It asks less often the longer it lasts, and the owner can have it try at once.
    exec(`update memory.redact_job set attempts = 7 where owner_id = '${o.id}'`)
    await bed.cron('/redact/sweep?sync=1')
    const [wait] = sql(`select job_id, state, extract(epoch from lease_until - now())::int as seconds from memory.redact_job where owner_id = '${o.id}'`)
    assert.ok(wait.state === 'running' && wait.seconds > 600 && wait.seconds <= 3600, JSON.stringify(wait))
    assert.equal((await bed.me(o, 'POST', `/me/cleanup/${wait.job_id}/retry`)).status, 200)
  } finally {
    delete memory.storage!.mode.status
  }
  await bed.cron('/redact/sweep?sync=1')
  assert.equal(state().state, 'completed')
  assert.deepEqual(bed.hits(o.id, word), [])
})

test('P1-5: a drain leaves a file that another pass claimed while it waited, and a pass whose claim was taken uses no file', { skip: SKIP }, async () => {
  const o = newOwner('dr'), bytes = randomBytes(600), sha = sha256(bytes)
  memory.storage!.put(`${o.id}/${sha}`, bytes, { contentType: 'application/octet-stream' })
  exec(`insert into memory.pending_storage_delete (owner_id, sha256) values ('${o.id}', '${sha}')`)
  const announcing = await slowly(`select pg_advisory_xact_lock(hashtext('${o.id}'::uuid::text), hashtext('${sha}'))`,
    `update memory.pending_storage_delete set claimed_until = now() + interval '10 minutes' where owner_id = '${o.id}'`)
  await bed.cron('/redact/sweep?sync=1')
  await announcing.done
  assert.ok(memory.storage!.objects.has(`${o.id}/${sha}`), 'the file being written is still there')
  assert.equal(count(`memory.pending_storage_delete where owner_id = '${o.id}' and claimed_until > now() + interval '5 minutes'`), 1, 'and still claimed')
  exec(`delete from memory.pending_storage_delete where owner_id = '${o.id}'`)

  const word = secretWord(), id = `cold-${nonce()}`, old = bed.coldBatch(o.id, [{ id, title: 'Rope locker', body: `The code is ${word}.` }, { id: `kept-${nonce()}`, title: 'Ladder count', body: 'Six ladders.' }])
  const seen = await settle(o, { mode: 'spans', ids: [id], spans: [word] })
  const from = memory.storage!.requests.length
  memory.storage!.mode.writeDelayMs = 2500
  const sweeping = bed.cron('/redact/sweep?sync=1')
  await waitFor(() => memory.storage!.count(o.id, ['POST', 'PUT'], from) || null, 20_000, 'the sweep to write')
  // What a drain does that found the claim ended: it takes the row and deletes the object.
  const [{ sha256: next }] = sql(`update memory.pending_storage_delete set claimed_until = now() + interval '3 minutes' where owner_id = '${o.id}' returning sha256`)
  await sweeping
  delete memory.storage!.mode.writeDelayMs
  memory.storage!.objects.delete(`${o.id}/${next}`)
  assert.deepEqual(sql(`select sha256 from memory.blob where owner_id = '${o.id}'`), [{ sha256: old }], 'the batch it was to replace is still the one in use')
  exec(`delete from memory.pending_storage_delete where owner_id = '${o.id}'`)
  await finish(o, seen.id)
  assert.deepEqual(bed.hits(o.id, word), [])
  assert.ok((await (await bed.open(o)).send('search_archive', { query: 'ladder count', include: 'cold' })).text.includes('Ladder'))
})

test('P1-6: a backup from after the redact restores every message, quest and feedback, and one from before still brings none back', { skip: SKIP }, async () => {
  const o = newOwner('bk'), s = await bed.open(o, { name: `bk-${nonce()}` }), word = secretWord(), later = secretWord()
  const id = await save(s, { title: 'Vineyard gate and cellar for the workers', body: `The cellar opens with ${word} during the harvest, and the gate stays open.` })
  const more = await save(s, { title: 'Vineyard tractor and the barn it is in', body: `The barn opens with ${later} all year, and the tractor is by the door.` })
  await say(s, 'The tide was high this morning.')
  assert.ok(!(await s.send('post_quest', { title: 'Oil the press', brief: 'Use the thin oil.', done_when: 'It turns.' })).error)
  await s.send('recall', { query: 'vineyard cellar' })
  exec(`insert into memory.quest_note (owner_id, quest_id, author, kind, body) select '${o.id}', id, 'x', 'post', 'The press squeaks.' from memory.quest where owner_id = '${o.id}';
    insert into memory.feedback (owner_id, retrieval_id, source, verdict, note) select '${o.id}', id, 'agent', 'used', 'It had the gate.' from memory.retrieval where owner_id = '${o.id}' limit 1`)
  const texts = () => [
    ...sql(`select body from memory.message where owner_id = '${o.id}'`).map((r) => r.body), ...sql(`select title, brief, done_when from memory.quest where owner_id = '${o.id}'`).flatMap((r) => [r.title, r.brief, r.done_when]),
    ...sql(`select body from memory.quest_note where owner_id = '${o.id}' and body <> ''`).map((r) => r.body), ...sql(`select note from memory.feedback where owner_id = '${o.id}' and note is not null`).map((r) => r.note)]
  const all = ['The tide was high this morning.', 'Oil the press', 'Use the thin oil.', 'It turns.', 'The press squeaks.', 'It had the gate.']
  assert.deepEqual(texts(), all)
  const old = await backup(o)
  const seen = await settle(o, { mode: 'spans', ids: [id], spans: [word] }), during = await backup(o)
  await finish(o, seen.id)
  const clean = await backup(o), manifest = JSON.parse((await bed.call('GET', '/export', bearer(BACKUP))).text)
  assert.ok(Date.parse(manifest.exported_at) > 0 && Number.isInteger(manifest.active_redact_jobs), 'the export says when it was made and what was at work')
  exec(`delete from memory.setting where name = 'export_active_until'`)

  const none = all.map(() => '[redacted]')
  await restore(o, clean)
  assert.deepEqual(texts(), all, 'a clean backup comes back whole')
  await restore(o, clean.filter(isLedger), ...clean.filter((l) => !isLedger(l)).map((l) => [l]))
  assert.deepEqual(texts(), all, 'loaded a line at a time too')
  await restore(o, clean.filter(isLedger), old)
  assert.deepEqual(texts(), none, 'one from before the redact')
  assert.deepEqual(bed.hits(o.id, word), [])
  await restore(o, during)
  assert.deepEqual(texts(), none, 'one made while the redact was at work')
  await restore(o, clean.map((l) => { const { table, row } = JSON.parse(l); return JSON.stringify({ table, row }) }))
  assert.deepEqual(texts(), none, 'one that does not say when it was made')
  // The clean one is an old one once there is a newer redact.
  await restore(o, clean)
  await finish(o, (await settle(o, { mode: 'spans', ids: [more], spans: [later] })).id)
  await restore(o, (await backup(o)).filter(isLedger), clean)
  assert.deepEqual(texts(), none, 'one that misses a tombstone')
  assert.deepEqual(bed.hits(o.id, later), [])
})

test("P1-7, N2: an old backup brings back no source title, of an erased archived note or of one that shares its source", { skip: SKIP }, async () => {
  const o = newOwner('sr'), s = await bed.open(o, { name: `sr-${nonce()}` }), gone = secretWord(), word = secretWord(), cold = `cold-${nonce()}`
  const id = await save(s, { title: 'Vineyard gate and cellar notes', body: `${LONG}The cellar opens with ${word}.` }), other = await save(s, { title: 'Vineyard tractor and barn notes', body: LONG })
  exec(`insert into memory.source (owner_id, id, kind, title, uri) values ('${o.id}', 'src-cold', 'doc', 'Memo ${gone}', 'https://example.com/${gone}'), ('${o.id}', 'src-both', 'doc', 'Handbook ${word}', 'https://example.com/${word}');
    update memory.entry set source_id = 'src-both' where owner_id = '${o.id}' and id in ('${id}', '${other}')`)
  bed.coldBatch(o.id, [{ id: cold, title: 'Archived memo', body: `Memo ${gone}.`, source_id: 'src-cold' }, { id: `kept-${nonce()}`, title: 'Ladder count', body: 'Six ladders.' }])
  const old = await backup(o)
  await finish(o, (await settle(o, { mode: 'entry', ids: [cold] })).id)
  await finish(o, (await settle(o, { mode: 'spans', ids: [id], spans: [word] })).id)
  for (const w of [gone, word]) assert.deepEqual(bed.hits(o.id, w), [])
  await restore(o, (await backup(o)).filter(isLedger), old)
  for (const w of [gone, word]) assert.deepEqual(bed.hits(o.id, w), [], `${w} did not come back`)
  assert.equal(count(`memory.source where owner_id = '${o.id}' and id = 'src-cold'`), 0, 'the erased note was all it had')
  const read = await (await bed.open(o)).send('get_entry', { id: other })
  assert.ok(!read.error && !read.raw.includes(word), read.text)
})

test('P2-1: a note archived while a mask waits for it is not passed over', { skip: SKIP }, async () => {
  const o = newOwner('mv'), s = await bed.open(o, { name: `mv-${nonce()}` }), word = secretWord()
  const body = `The locker opens with ${word}, and the ropes hang on the left of the door.`
  const older = await save(s, { title: 'Rope locker of the first crew', body }), newer = await save(s, { title: 'Rope locker of the second crew', body, supersedes: [older] })
  const bytes = Buffer.from(`${JSON.stringify({ id: older, title: 'Rope locker of the first crew', body, evidence: 'x', pattern: 'observations', kind: 'observation', scope: 'global', authority: 'draft', sensitivity: 'normal', category: 'general', context: 'general',
    transferability: 'general', confidence: 0.5, created_at: '2026-11-01T00:00:00.000Z', archived_at: '2026-11-20T00:00:00.000Z', reason: 'superseded', superseded_by: newer, links: [] })}\n`), sha = sha256(bytes)
  memory.storage!.put(`${o.id}/${sha}`, bytes, { contentType: COLD })
  const archiving = await slowly(`select 1 from memory.entry where owner_id = '${o.id}' and id = '${older}' for update`,
    `insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${o.id}', '${sha}', '${COLD}', ${bytes.length}, null, 'storage');
     delete from memory.link where owner_id = '${o.id}' and '${older}' in (src, dst); delete from memory.entry where owner_id = '${o.id}' and id = '${older}'`)
  const first = await s.send('amnestics', { ids: [newer], spans: [word] })
  await archiving.done
  assert.ok(first.error && /archive/.test(first.text), `it says so, rather than leave one unmasked: ${first.text}`)
  assert.equal(count(`memory.amnestic_mask where owner_id = '${o.id}'`), 0)
  const again = await s.send('amnestics', { ids: [newer], spans: [word] })
  assert.ok(!again.error && again.text.includes('Masked 2 notes (1 archived)'), again.text)
  assert.ok(!(await s.send('get_entry', { id: older })).raw.includes(word))
})

test('P2-8: with the archive out of reach a note is not deleted, since a copy in there would be read in its place', { skip: SKIP }, async () => {
  const o = newOwner('de'), s = await bed.open(o, { name: `de-${nonce()}` }), word = secretWord()
  const id = await save(s, { title: 'Lantern inventory for the breakwater', body: 'Ten lanterns.' })
  bed.coldBatch(o.id, [{ id, title: 'Lanterns before', body: `Nine lanterns, ${word}.` }])
  memory.storage!.mode.status = 500
  try {
    const down = await bed.me(o, 'DELETE', `/me/entries/${id}`)
    assert.equal(down.status, 503, down.text)
  } finally {
    delete memory.storage!.mode.status
  }
  assert.equal(count(`memory.entry where owner_id = '${o.id}' and id = '${id}'`), 1, 'nothing was deleted')
  assert.ok((await s.send('get_entry', { id })).text.includes('Ten lanterns'))
  assert.equal((await bed.me(o, 'DELETE', `/me/entries/${id}`)).status, 200)
  assert.match((await s.send('get_entry', { id })).text, /^No entry/)
})

test("P2-9: get_blob answers a private note's file as one that was never there", { skip: SKIP }, async () => {
  const o = newOwner('gb'), s = await bed.open(o, { name: `gb-${nonce()}` }), text = `Private ${secretWord()}.`, sha = sha256(text), none = sha256('none')
  await save(s, { title: 'A private file of the owner', body: 'Private.', sensitivity: 'private', artifacts: [{ name: 'p.txt', kind: 'document', text }] })
  assert.equal(count(`memory.blob where owner_id = '${o.id}' and sha256 = '${sha}'`), 1)
  const [hidden, missing] = [await s.send('get_blob', { sha256: sha }), await s.send('get_blob', { sha256: none })]
  assert.deepEqual([hidden.error, hidden.text.replace(sha, '<sha>')], [missing.error, missing.text.replace(none, '<sha>')])
})

// What the spot-check of the fixes above found.

/** Two archived notes in one batch: x, which a sweep takes something out of, and y, whose word the owner redacts while that sweep writes. */
async function shared(tag: string) {
  const o = newOwner(tag), s = await bed.open(o, { name: `${tag}-${nonce()}` }), wx = secretWord(), wy = secretWord(), x = `cold-x-${nonce()}`, y = `cold-y-${nonce()}`
  const batch = bed.coldBatch(o.id, [{ id: x, title: 'Rope locker', body: `The code is ${wx}.` }, { id: y, title: 'Boat house', body: `The gate opens with ${wy} at noon.` }])
  /** Starts the sweep and gives back while it writes the batch without x's part. */
  const sweeping = async (delay = 2500) => {
    const from = memory.storage!.requests.length
    memory.storage!.mode.writeDelayMs = delay
    const done = bed.cron('/redact/sweep?sync=1').finally(() => delete memory.storage!.mode.writeDelayMs)
    await waitFor(() => memory.storage!.count(o.id, ['POST', 'PUT'], from) || null, 20_000, 'the sweep to write')
    return { done }
  }
  /** The redact of y ends, and its word is in nothing an agent or the owner can read. */
  const gone = async (job: string) => {
    await finish(o, job)
    assert.equal(count(`memory.redact_job where owner_id = '${o.id}' and state <> 'completed'`), 0, 'every job is done')
    const read = await s.send('get_entry', { id: y })
    assert.ok(read.text.includes('The gate opens with [redacted] at noon.') && !read.raw.includes(wy), read.text)
    const { rows } = await bed.exported(o), files = rows.blob.map((b) => Buffer.from(b.content?.base64 ?? '', 'base64').toString())
    assert.ok(files.some((f) => f.includes(y)) && !files.some((f) => f.includes(wy)), 'the export has the note without the word')
    assert.deepEqual(bed.hits(o.id, wy), [])
    assert.equal(count(`memory.cold_redact_overlay where owner_id = '${o.id}'`), 0)
  }
  return { o, s, wx, wy, x, y, batch, sweeping, gone }
}

test('RACE-A: words redacted while the sweep of another redact rewrites their batch are gone everywhere', { skip: SKIP }, async () => {
  const { o, wx, wy, x, y, sweeping, gone } = await shared('ra')
  const first = await settle(o, { mode: 'spans', ids: [x], spans: [wx] }), second = await ask(o, { mode: 'spans', ids: [y], spans: [wy] })
  const sweep = await sweeping(), done = await yes(o, second)
  assert.equal(done.status, 200, done.text)
  await sweep.done
  await finish(o, first.id)
  await gone(second.id)
  assert.deepEqual(bed.hits(o.id, wx), [])
})

test('RACE-A, a confirm not yet committed: the batch waits for it', { skip: SKIP }, async () => {
  const { o, wx, wy, x, y, sweeping, gone } = await shared('rb')
  await settle(o, { mode: 'spans', ids: [x], spans: [wx] })
  const second = await ask(o, { mode: 'spans', ids: [y], spans: [wy] }), sweep = await sweeping(4000)
  // The confirm writes to the audit last, so this holds it with its scrubbed copy written and seen by nobody.
  const holding = await slowly('lock table memory.admin_audit in share mode', 'select 1', 7), confirming = yes(o, second)
  await waitFor(() => count(`pg_stat_activity where wait_event_type = 'Lock' and query ilike '%insert into memory.admin_audit%'`) > 0 || null, 20_000, 'the confirm to wait')
  assert.ok(memory.storage!.mode.writeDelayMs, 'the batch is still being written')
  const done = await confirming
  assert.equal(done.status, 200, done.text)
  await Promise.all([sweep.done, holding.done])
  await gone(second.id)
})

test('RACE-C: words redacted while the sweep of a deleted note rewrites their batch are gone everywhere', { skip: SKIP }, async () => {
  const { o, wx, wy, x, y, sweeping, gone } = await shared('rc')
  assert.equal((await bed.me(o, 'DELETE', `/me/entries/${x}`)).status, 200)
  const second = await ask(o, { mode: 'spans', ids: [y], spans: [wy] }), sweep = await sweeping(), done = await yes(o, second)
  assert.equal(done.status, 200, done.text)
  await sweep.done
  await gone(second.id)
  assert.deepEqual(bed.hits(o.id, wx), [])
})

test('RACE-A, an export under way: the batch put in the place of another has no redacted word', { skip: SKIP }, async () => {
  const { o, wx, wy, x, y, batch, sweeping, gone } = await shared('re')
  // Files that fill the export's first page, so the batch comes on the second. The export goes by where rows are stored, so no row may land in the
  // place of a deleted one.
  exec(`delete from memory.blob where owner_id = '${o.id}'`)
  exec('vacuum full memory.blob')
  for (let i = 0; i < 16; i++) {
    const bytes = Buffer.from(`File ${i} ${nonce()}`), sha = sha256(bytes)
    memory.storage!.put(`${o.id}/${sha}`, bytes, { contentType: 'text/plain' })
    exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${o.id}', '${sha}', 'text/plain', ${bytes.length}, null, 'storage')`)
  }
  exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${o.id}', '${batch}', '${COLD}', ${memory.storage!.objects.get(`${o.id}/${batch}`)!.bytes.length}, null, 'storage')`)
  await settle(o, { mode: 'spans', ids: [x], spans: [wx] })
  const second = await ask(o, { mode: 'spans', ids: [y], spans: [wy] }), sweep = await sweeping()
  assert.equal((await yes(o, second)).status, 200)
  memory.storage!.mode.readDelayMs = 300
  const { rows } = await bed.exported(o).finally(() => delete memory.storage!.mode.readDelayMs)
  await sweep.done
  const notes = rows.blob.filter((b) => b.media_type === COLD).map((b) => Buffer.from(b.content?.base64 ?? '', 'base64').toString())
  assert.ok(notes.length > 0 && !rows.blob.some((b) => b.sha256 === batch), 'the export saw the new batch')
  assert.ok(notes.every((n) => !n.includes(wy)), 'without the word')
  await gone(second.id)
})

test('Spot-check P2-3: the preview says that a word by itself in another sentence stays, and it does', { skip: SKIP }, async () => {
  const o = newOwner('ns'), s = await bed.open(o, { name: `ns-${nonce()}` }), word = secretWord(), late = 'the spare key hangs behind the blue door of the pump house'
  const id = await save(s, { title: 'Pump house routine for the night shift', body: `Mind that ${late}. Say ${word} at the gate.` })
  await say(s, `Mind that ${late}. ${word}`)
  const seen = await ask(o, { mode: 'entry', ids: [id] })
  assert.match(seen.quotes, /by itself in another sentence/)
  assert.equal((await yes(o, seen)).status, 200)
  await finish(o, seen.id)
  assert.deepEqual(messages(o), [`[redacted] ${word}`])
})

test('Spot-check P2-4: a delete that waits for a note the archive takes deletes it there', { skip: SKIP }, async () => {
  const o = newOwner('dw'), s = await bed.open(o, { name: `dw-${nonce()}` }), word = secretWord()
  const id = await save(s, { title: 'Lantern inventory for the breakwater', body: `Ten lanterns, ${word}.` })
  // The archive's last step, as it is for any note: the batch is there, and the row goes.
  const sha = bed.coldBatch(o.id, [{ id, title: 'Lantern inventory for the breakwater', body: `Ten lanterns, ${word}.` }]), size = memory.storage!.objects.get(`${o.id}/${sha}`)!.bytes.length
  exec(`delete from memory.blob where owner_id = '${o.id}'`)
  const archiving = await slowly(`select 1 from memory.entry where owner_id = '${o.id}' and id = '${id}' for update`,
    `insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${o.id}', '${sha}', '${COLD}', ${size}, null, 'storage');
     delete from memory.link where owner_id = '${o.id}' and '${id}' in (src, dst); delete from memory.entry where owner_id = '${o.id}' and id = '${id}'`)
  const gone = await bed.me(o, 'DELETE', `/me/entries/${id}`)
  await archiving.done
  assert.equal(count(`memory.entry where owner_id = '${o.id}' and id = '${id}'`), 0, 'the archive took it')
  assert.equal(gone.status, 200, gone.text)
  assert.match((await s.send('get_entry', { id })).text, /^No entry/)
})

test('Spot-check P2-5: calls at the same moment mask no more notes than the hour has left', { skip: SKIP }, async () => {
  const o = newOwner('hr'), s = await bed.open(o, { name: `hr-${nonce()}` }), word = secretWord()
  const note = (i: number) => save(s, { title: `Rope locker number ${i} of the crew`, body: `The locker opens with ${word}, and the ropes hang on the left of door ${i}.` })
  const ids = [await note(0), await note(1), await note(2), await note(3), await note(4), await note(5)]
  assert.ok(!(await s.send('amnestics', { ids: [ids[0]], spans: [word] })).error)
  exec(`insert into memory.admin_audit (owner_id, action, target, after, actor) select owner_id, 'amnestics_refused', 'amnestics:' || split_part(applied_by, '|', 1), '{"notes": 198}', 'agent'
    from memory.amnestic_mask where owner_id = '${o.id}'`)
  const sessions = await Promise.all(ids.slice(1).map(() => bed.open(o)))
  // Reads go on and no mask is written, so every call that would count first and write later has counted.
  const holding = await slowly('lock table memory.amnestic_mask in share mode', 'select 1')
  const answers = await Promise.all(sessions.map((x, i) => x.send('amnestics', { ids: [ids[i + 1]], spans: [word] })))
  await holding.done
  assert.equal(answers.filter((a) => !a.error).length, 1, answers.map((a) => a.text).join('\n'))
  assert.ok(answers.filter((a) => a.error).every((a) => /in an hour/.test(a.text)))
  assert.equal(count(`memory.amnestic_mask where owner_id = '${o.id}'`), 2)
})
