/** Tier 3: what two reviews of amnestics, forget and redact found, one test per finding. Each failed on the code they read. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { waitFor } from '../helpers.ts'
import { bearer, idOf, nonce, sha256, upload } from './bed.ts'
import { bedOf, COLD, lit, newOwner, secretWord, type Owner } from './cleanup-bed.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'
import { WEN_ID } from './tenants.ts'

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

type Session = Awaited<ReturnType<typeof bed.open>>
const count = (statement: string) => Number(sql(`select count(*)::int as n from ${statement}`)[0].n)
const LONG = 'The harbor crew checks the ropes on every boat at dawn. '
async function save(s: Session, payload: Record<string, unknown>) {
  const r = await s.send('remember', { pattern: 'observations', evidence: 'Tier 3 made it.', ...payload })
  assert.ok(!r.error, r.text)
  return idOf(r.text)
}
/** The owner asks for a redact and confirms it. */
async function settle(o: Owner, body: Record<string, unknown>) {
  const asked = await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', ...body })
  assert.equal(asked.status, 200, asked.text)
  const done = await bed.me(o, 'POST', `/me/cleanup/${asked.data.id}/confirm`, { expected_chain_hash: asked.data.chain_hash })
  assert.equal(done.status, 200, done.text)
  return { asked: asked.data, done: done.data }
}
const finish = async (o: Owner, id: string) => assert.equal(await bed.sweepUntil(o, id, ['completed', 'needs_attention']), 'completed')
const blobRow = (owner: string, bytes: Buffer, mediaType: string, inStorage = true) => {
  const sha = sha256(bytes)
  if (inStorage) memory.storage!.put(owner === WEN_ID ? sha : `${owner}/${sha}`, bytes, { contentType: mediaType })
  exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${owner}', '${sha}', '${mediaType}', ${bytes.length},
    ${inStorage ? 'null' : `'\\x${bytes.toString('hex')}'`}, '${inStorage ? 'storage' : 'db'}')`)
  return sha
}
const idle = () => sql(`select state, left(query, 80) as q from pg_stat_activity where application_name = 'memory' and state like 'idle in transaction%'`)
const uuidIn = (text: string) => /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/.exec(text)![1]

// Long enough that a word in it is under the 35% an agent may hide of a name too.
const NAME = 'drawings-of-the-new-crane'
test('P0-B: a word in a file name is masked for agents, shown to the owner, and gone after a redact', { skip: SKIP }, async () => {
  const o = newOwner('nm'), s = await bed.open(o, { name: `nm-${nonce()}` }), a = secretWord(), b = secretWord()
  const id = await save(s, { title: 'Harbor drawings for the new crane and its winch', body: 'The drawings are attached.', artifacts: [
    { name: `${NAME}-${a}.md`, kind: 'document', text: LONG }, { name: `${NAME}-${b}.md`, kind: 'document', text: `${LONG}Second.` }] })
  const [file] = sql(`select sha256 from memory.entry_blob where owner_id = '${o.id}' and name = '${NAME}-${a}.md'`)
  const quest = await s.send('post_quest', { title: 'Check the drawings', brief: 'Look at them.', done_when: 'Checked.', artifacts: [{ name: `quest-${a}.md`, sha256: file.sha256 }] })
  assert.ok(!quest.error, quest.text)

  const masked = await s.send('amnestics', { ids: [id], spans: [a, b] })
  assert.ok(!masked.error, `a word that is only in a file name can be masked: ${masked.text}`)
  for (const [name, text] of await bed.surfaces(o, [id], 'harbor drawings crane winch')) {
    if (name !== 'list_quests') assert.ok(!text.includes(a) && !text.includes(b), `${name} shows the file name`)
  }
  assert.ok((await bed.exported(o)).rows.entry_blob.some((r) => r.name === `${NAME}-${a}.md`), 'the export keeps the name')

  const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: [a, b] })
  assert.equal(asked.files.filter((f: any) => f.name_matches).length, 2, 'the preview says which names hold a word')
  await finish(o, asked.id)
  for (const w of [a, b]) assert.deepEqual(bed.hits(o.id, w), [], `${w} is nowhere`)
  assert.deepEqual(sql(`select name from memory.entry_blob where owner_id = '${o.id}' and entry_id = '${id}' order by name`).map((r) => r.name),
    [`${NAME}-[redacted]-2.md`, `${NAME}-[redacted].md`], 'two names that become one stay two files')
  assert.equal(sql(`select name from memory.quest_blob where owner_id = '${o.id}'`)[0].name, 'quest-[redacted].md')
})

test('P0-C: an erase finds a quote from anywhere in the note, in messages, quests and quest files, and counts them first', { skip: SKIP }, async () => {
  const o = newOwner('nd'), s = await bed.open(o, { name: `nd-${nonce()}` }), word = secretWord()
  const late = `The spare key hangs behind the blue door of the pump house, and ${word} opens the lock on it`
  const id = await save(s, { title: 'Pump house routine for the night shift at the harbor', body: `${LONG.repeat(3)}${late}.`,
    artifacts: [{ name: 'routine.md', kind: 'document', text: `${LONG.repeat(20)}\nThe alarm code for the pump house is ${word} until the spring comes.\n` }] })
  const other = await save(s, { title: 'Weather notes for the harbor in the first week', body: 'It rained.', artifacts: [{ name: 'quote.md', kind: 'document', text: `From the routine: ${late}, so ${word}` }] })
  const [quote] = sql(`select sha256 from memory.entry_blob where owner_id = '${o.id}' and entry_id = '${other}'`)
  const tail = `I read that "${late}" and ${word} still works`
  assert.ok(!(await s.send('post_message', { to: 'claude', body: tail })).error)
  assert.ok(!(await s.send('post_message', { to: 'claude', body: `The file says the alarm code for the pump house is ${word} until the spring comes.` })).error)
  assert.ok(!(await s.send('post_message', { to: 'claude', body: 'The tide was high this morning.' })).error)
  assert.ok(!(await s.send('post_quest', { title: 'Oil the lock', brief: `${LONG.repeat(12)}${late}, so ${word}`, done_when: `${late}.`, artifacts: [{ name: 'quote.md', sha256: quote.sha256 }] })).error)
  exec(`delete from memory.link where owner_id = '${o.id}' and '${other}' in (src, dst); delete from memory.entry where owner_id = '${o.id}' and id = '${other}'`)
  exec(`insert into memory.quest_note (owner_id, quest_id, author, kind, body) select '${o.id}', id, 'x', 'post', ${lit(tail)} from memory.quest where owner_id = '${o.id}';
    insert into memory.confidence_log (owner_id, target, reason) values ('${o.id}', 'entry:other', ${lit(tail)})`)
  assert.equal(count(`memory.quest_blob where owner_id = '${o.id}'`), 2)

  const { asked } = await settle(o, { mode: 'entry', ids: [id] })
  await finish(o, asked.id)
  assert.deepEqual(bed.hits(o.id, word), [], 'no quote is left')
  assert.equal(asked.counts.messages, 2, 'the owner saw how many messages quote it')
  assert.equal(asked.counts.quests, 1, 'and how many quests')
  const bodies = sql(`select body from memory.message where owner_id = '${o.id}' order by id`).map((r) => r.body)
  assert.deepEqual(bodies, ['[redacted]', '[redacted]', 'The tide was high this morning.'], 'a quoting sentence goes whole, and another message stays')
})

test('P1-1: guesses at masked words answer the same, right or wrong, on a note with a file in Storage', { skip: SKIP }, async () => {
  const o = newOwner('or'), s = await bed.open(o, { name: `or-${nonce()}` }), word = secretWord()
  const file = Buffer.from(`${LONG.repeat(6000)}Open it with ${word} at dusk.\n`)
  const filler = 'the gate by the cannery', body = `Open it with ${word} at ${filler} and then shut it well behind you before the dogs come.`
  const attempt = async (guess: string) => {
    const { sha } = await upload(s.send, file, 'text/plain')
    const id = await save(s, { title: `Gate notes ${nonce()} for the crew`, body, artifacts: [{ name: 'log.txt', sha256: sha }] })
    const first = await s.send('amnestics', { ids: [id], spans: [word] })
    assert.ok(!first.error, first.text)
    // The visible filler takes the body near its limit, so a guess that is right would be the one to pass it.
    const both = await s.send('amnestics', { ids: [id], spans: [filler, guess], fields: ['body', 'artifacts'] })
    const alone = await s.send('amnestics', { ids: [id], spans: [guess] })
    await bed.cron('/redact/sweep?sync=1')
    return {
      both: [both.error, both.text], alone: [alone.error, alone.text],
      body: sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body,
      copy: sql(`select stored, masked_sha256 as sha from memory.entry_agent_blob where owner_id = '${o.id}' and entry_id = '${id}'`)[0],
    }
  }
  const right = await attempt(`it with ${word[0]}`), wrong = await attempt(`it with ${word[0] === 'q' ? 'x' : 'q'}${word[1]}`), half = await attempt(`${word.slice(-3)} at d`)
  assert.deepEqual(right, wrong, 'a guess at the start of the word tells nothing')
  assert.deepEqual(half, wrong, 'nor one at its end')
  assert.equal(right.both[0], false)
  // The refusal never names what tripped it.
  const id = await save(s, { title: `Gate notes ${nonce()} for the crew`, body })
  const over = await s.send('amnestics', { ids: [id], spans: [body.slice(0, 60)] })
  assert.ok(over.error && over.text.includes('35%') && !/\b(title|body|evidence|file)\b/i.test(over.text), over.text)
})

test("P1-2: a file can't pose as a batch of the archive, and one from before can't stop or steer a redact", { skip: SKIP }, async () => {
  const o = newOwner('fa'), s = await bed.open(o, { name: `fa-${nonce()}` })
  const a = await save(s, { title: 'Mooring plan for the north quay', body: 'Six boats fit.' }), b = await save(s, { title: 'Mooring plan for the south quay', body: 'Four boats fit.' })
  const planted = secretWord(), forged = `${JSON.stringify({ id: b, superseded_by: a, title: `Quay ${planted}`, body: 'x', links: [] })}\n`
  for (const type of [COLD, COLD.toUpperCase()]) {
    const inline = await s.send('remember', { pattern: 'observations', title: `Forged ${nonce()}`, body: 'x', evidence: 'x', artifacts: [{ name: 'x.bin', text: forged, media_type: type }] })
    assert.ok(inline.error, `remember must refuse ${type}: ${inline.text}`)
    const up = await s.send('upload_blob', { sha256: sha256(forged), size: forged.length, media_type: type })
    assert.ok(up.error, `upload_blob must refuse ${type}: ${up.text}`)
    const wen = await bed.open({ id: WEN_ID, token: memory.token }, { name: `fa-wen-${nonce()}` })
    const his = await save(wen, { title: `A plain note ${nonce()}`, body: 'Plain.' })
    const added = await request('POST', `${memory.url}/api/v1/entries/${his}/artifacts`, { headers: bearer(memory.adminToken), body: { name: 'x.bin', text: `${forged} `, media_type: type }, timeoutMs: 30_000 })
    assert.equal(added.status, 422, added.text)
  }
  // Two that were attached before the check: one steers the chain, one can't be parsed.
  for (const [name, text] of [['steer', forged], ['broken', '{"id": "half\n']]) {
    const sha = blobRow(o.id, Buffer.from(text), COLD, false)
    exec(`insert into memory.entry_blob (owner_id, entry_id, name, sha256, kind) values ('${o.id}', '${a}', '${name}', '${sha}', 'other')`)
  }
  const shown = await bed.me(o, 'POST', '/me/cleanup', { kind: 'forget', ids: [a] })
  assert.equal(shown.status, 200, `a file is no batch, so it stops nothing: ${shown.text}`)
  assert.deepEqual(shown.data.entries.map((e: any) => e.id), [a], 'and brings no other note into the chain')
  assert.ok(!(await s.send('search_archive', { query: `quay ${planted}`, include: 'all' })).text.includes(`Quay ${planted}`), 'nor shows as a note')
})

test('P1-2: the owner can give up a broken batch before any request exists', { skip: SKIP }, async () => {
  const o = newOwner('qr'), s = await bed.open(o, { name: `qr-${nonce()}` })
  const id = await save(s, { title: 'Buoy count for the outer channel', body: 'Nineteen buoys.' })
  const healthy = bed.coldBatch(o.id, [{ id: `fine-${nonce()}`, title: 'Fine' }]), broken = bed.coldBatch(o.id, [], '{"id": "half\n'), missing = bed.coldBatch(o.id, [{ id: `lost-${nonce()}` }])
  memory.storage!.objects.delete(`${o.id}/${missing}`)
  const stuck = await bed.me(o, 'POST', '/me/cleanup', { kind: 'forget', ids: [id] })
  assert.equal(stuck.status, 409, stuck.text)
  assert.deepEqual(stuck.data.failed_batches.map((b: any) => b.sha256).sort(), [broken, missing].sort())
  assert.equal((await bed.me(o, 'POST', '/me/cleanup/quarantine', { batches: [healthy] })).status, 400, 'a batch that reads fine stays')
  assert.equal((await bed.me(newOwner('qx'), 'POST', '/me/cleanup/quarantine', { batches: [broken] })).status, 400, "another owner's isn't theirs to drop")
  const gone = await bed.me(o, 'POST', '/me/cleanup/quarantine', { batches: [broken, missing] })
  assert.equal(gone.status, 200, gone.text)
  assert.equal(gone.data.batches_deleted, 2)
  assert.equal((await bed.me(o, 'POST', '/me/cleanup', { kind: 'forget', ids: [id] })).status, 200)
  assert.equal(count(`memory.blob where owner_id = '${o.id}' and sha256 = '${healthy}'`), 1)
  await bed.cron('/redact/sweep?sync=1')
  assert.ok(!memory.storage!.objects.has(`${o.id}/${broken}`))
})

test("P1-4: an agent can't hide a project's approved notes by masking a draft project's slug", { skip: SKIP }, async () => {
  const o = newOwner('sl'), s = await bed.open(o, { name: `sl-${nonce()}` }), strict = await bed.open(o, { client: 'codex' })
  const reg = await strict.send('register_agent', { name: `strict-${nonce()}`, context: 'both', surface: 'test', description: 'Reads one project.', projects: ['harborworks/pier'], strict_projects: true })
  assert.ok(!reg.error, reg.text)
  const place = `pier-${nonce()}`, member = `appr-${nonce()}`
  exec(['projects', 'decisions'].map((pattern) => `insert into memory.entry (owner_id, id, pattern, title, body, authority, scope, sensitivity, lang, evidence_kind, evidence, project, project_slug, transferability, kind, confidence)
    values ('${o.id}', '${pattern === 'projects' ? place : member}', '${pattern}', 'Pier load limits ${pattern}', 'Twelve tons at most.', '${pattern === 'projects' ? 'draft' : 'approved'}', 'global', 'normal', 'en', 'summary', 'A test.', '${place}', 'harborworks/pier', 'project', 'observation', 0.8)`).join(';'))
  exec(`insert into memory.entry_embedding (owner_id, entry_id, model, content_sha256, embedding) select '${o.id}', '${member}', 'x', 'x', array_fill(0.1, array[1024])::extensions.halfvec`)
  const reads = async () => (await strict.send('get_entry', { id: member })).text
  assert.ok((await reads()).includes('Twelve tons'))
  const hidden = await s.send('amnestics', { ids: [place], spans: ['harborworks'], fields: ['project_slug'] })
  assert.ok(hidden.error, `the slug is the person's to mask: ${hidden.text}`)
  await s.send('amnestics', { ids: [place], spans: ['harborworks'] })
  assert.ok((await reads()).includes('Twelve tons'), 'the strict agent still reads the approved note')
  assert.equal(count(`memory.amnestic_mask where owner_id = '${o.id}' and 'project_slug' = any(fields)`), 0)

  // The owner may. It changes what agents are shown, and never what they may read or search by meaning.
  const own = await bed.me(o, 'POST', '/me/amnestics', { ids: [place], spans: ['harborworks'], fields: ['project_slug'] })
  assert.equal(own.status, 200, own.text)
  const text = await reads()
  assert.ok(text.includes('Twelve tons') && !text.includes('harborworks'), text)
  const found = await strict.send('search_archive', { query: 'pier load limits', include: 'all' })
  assert.ok(found.text.includes(member) && !found.raw.includes('harborworks/pier'), found.text)
  assert.equal(count(`memory.entry_embedding where owner_id = '${o.id}' and entry_id = '${member}'`), 1, 'its vector stays, since its text is the same')
})

test('P1-5: a file being deleted is neither attached nor restored until that is over', { skip: SKIP }, async () => {
  const wen = await bed.open({ id: WEN_ID, token: memory.token }, { name: `rc-${nonce()}` })
  const id = await save(wen, { title: `Reclaim ${nonce()}`, body: 'Holds a file.' })
  const bytes = Buffer.concat([randomBytes(900), Buffer.from([0])]), sha = sha256(bytes)
  const list = (owner: string, claimed: boolean) => exec(`insert into memory.pending_storage_delete (owner_id, sha256, claimed_until) values ('${owner}', '${sha}', ${claimed ? `now() + interval '3 minutes'` : 'null'})
    on conflict (owner_id, sha256, bucket_which) do update set claimed_until = excluded.claimed_until`)
  const attach = () => request('POST', `${memory.url}/api/v1/entries/${id}/artifacts`, { headers: bearer(memory.adminToken), body: { name: 'photo.bin', base64: bytes.toString('base64') }, timeoutMs: 30_000 })
  list(WEN_ID, true)
  const during = await attach()
  assert.equal(during.status, 409, `the delete would take the new bytes: ${during.text}`)
  assert.ok(!memory.storage!.objects.has(sha))
  list(WEN_ID, false)
  assert.equal((await attach()).status, 201)
  assert.equal(count(`memory.pending_storage_delete where owner_id = '${WEN_ID}' and sha256 = '${sha}'`), 0, 'and it is off the list')

  const o = newOwner('rc'), line = JSON.stringify({ table: 'blob', row: { owner_id: o.id, sha256: sha, media_type: 'application/octet-stream', size: bytes.length, stored: 'storage', content: { base64: bytes.toString('base64') } } })
  const load = () => request('POST', `${memory.url}/api/v1/import`, { headers: { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson' }, body: `${line}\n`, timeoutMs: 60_000 })
  list(o.id, true)
  const busy = await load()
  assert.equal(busy.status, 409, busy.text)
  assert.equal(count(`memory.blob where owner_id = '${o.id}'`), 0, 'nothing of it was loaded')
  list(o.id, false)
  assert.equal((await load()).status, 200)
  await bed.cron('/redact/sweep?sync=1')
  assert.ok(memory.storage!.objects.has(`${o.id}/${sha}`), 'the restored file is there')
})

test('P1-7: the logs are scrubbed while Storage is down, and a held quest file is refused', { skip: SKIP }, async () => {
  const o = newOwner('st'), s = await bed.open(o, { name: `st-${nonce()}` }), word = secretWord()
  const { sha } = await upload(s.send, Buffer.from(`${LONG.repeat(6000)}${word}\n`), 'text/plain')
  const id = await save(s, { title: 'Winch manual for the crew of the big crane', body: `The manual is attached. ${word} opens it.`, artifacts: [{ name: 'manual.txt', sha256: sha }] })
  assert.ok(!(await s.send('post_message', { to: 'claude', body: `Use ${word} for the winch.` })).error)
  assert.ok(!(await s.send('post_quest', { title: `Test ${word}`, brief: 'Try it.', done_when: 'It works.' })).error)
  const brief = blobRow(o.id, Buffer.from(`${LONG.repeat(5500)}${word} again\n`), 'text/markdown')
  exec(`insert into memory.quest_blob (owner_id, quest_id, name, sha256, role) select '${o.id}', id, 'brief.md', '${brief}', 'brief' from memory.quest where owner_id = '${o.id}'`)
  assert.equal((await bed.call('GET', `/blobs/${brief}`, bearer(o.token))).status, 302, 'agents read a quest brief')
  const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: [word] })
  memory.storage!.mode.status = 500
  try {
    await bed.cron('/redact/sweep?sync=1')
    for (const t of ['message', 'quest', 'retrieval', 'event']) assert.equal(count(`memory.${t} x where owner_id = '${o.id}' and x::text like '%${word}%'`), 0, `${t} is clean with Storage down`)
    assert.equal(sql(`select state from memory.redact_job where job_id = '${asked.id}'`)[0].state, 'running')
  } finally {
    delete memory.storage!.mode.status
  }
  assert.equal((await bed.call('GET', `/blobs/${brief}`, bearer(o.token))).status, 404, 'a file still to be scrubbed is no file')
  assert.match((await s.send('get_blob', { sha256: brief })).text, /^No blob/)
  const claimed = await s.send('claim_quest', { id: Number(sql(`select id from memory.quest where owner_id = '${o.id}'`)[0].id) })
  assert.ok(!claimed.error && !claimed.text.includes(brief), claimed.text)
  await finish(o, asked.id)
  assert.deepEqual(bed.hits(o.id, word), [])
})

test('A16: a file an agent may not read answers as one that was never there', { skip: SKIP }, async () => {
  const o = newOwner('ax'), s = await bed.open(o, { name: `ax-${nonce()}` })
  const { sha } = await upload(s.send, Buffer.concat([randomBytes(700), Buffer.from([0])]))
  await save(s, { title: 'A private file', body: 'Private.', sensitivity: 'private', artifacts: [{ name: 'p.bin', sha256: sha }] })
  const hidden = await bed.call('GET', `/blobs/${sha}`, bearer(o.token)), none = await bed.call('GET', `/blobs/${'0'.repeat(64)}`, bearer(o.token))
  assert.deepEqual([hidden.status, hidden.text], [none.status, none.text])
  assert.equal(none.status, 404)
})

test("G5: deleting a note at /me takes its archived copy too", { skip: SKIP }, async () => {
  const o = newOwner('dl'), s = await bed.open(o, { name: `dl-${nonce()}` }), word = secretWord()
  const both = await save(s, { title: 'Lantern inventory for the breakwater', body: `Ten lanterns, ${word}.` }), only = `cold-${nonce()}`, older = `older-${nonce()}`, kept = `kept-${nonce()}`
  const batch = bed.coldBatch(o.id, [{ id: both, title: 'Lanterns before', body: `Nine lanterns, ${word}.` }, { id: only, title: 'Archived lantern', body: `One lantern, ${word}.` },
    { id: older, title: 'Older lantern', body: 'No lantern.', superseded_by: only }, { id: kept, title: 'Rope', body: 'Kept rope.' }])
  assert.equal((await bed.me(o, 'DELETE', `/me/entries/none-${nonce()}`)).status, 404)
  assert.equal((await bed.me(o, 'DELETE', `/me/entries/${both}`)).status, 200)
  assert.match((await s.send('get_entry', { id: both })).text, /^No entry/, 'the archived copy does not take its place')
  const gone = await bed.me(o, 'DELETE', `/me/entries/${only}`)
  assert.equal(gone.status, 200, `a note that is only archived can be deleted: ${gone.text}`)
  assert.deepEqual(gone.data.hidden_older, [older], 'what it replaced stays out of sight')
  assert.match((await s.send('get_entry', { id: only })).text, /^No entry/)
  assert.ok(!(await bed.exported(o)).text.includes(word))
  for (let i = 0; i < 4; i++) await bed.cron('/redact/sweep?sync=1')
  assert.ok(!memory.storage!.objects.has(`${o.id}/${batch}`), 'the batch is rewritten without them')
  assert.deepEqual(bed.hits(o.id, word), [])
  assert.ok((await s.send('get_entry', { id: kept })).text.includes('Kept rope'))
  // With a batch nobody can read, a live note stays until the owner gives the batch up, since a copy in there would be read in its place.
  const last = await save(s, { title: 'Last lantern of the season', body: 'Dim.' }), broken = bed.coldBatch(o.id, [], '{"id": "half\n')
  const stuck = await bed.me(o, 'DELETE', `/me/entries/${last}`)
  assert.equal(stuck.status, 409, stuck.text)
  assert.deepEqual(stuck.data.failed_batches.map((b: any) => b.sha256), [broken])
  assert.ok((await s.send('get_entry', { id: last })).text.includes('Dim.'), 'nothing was deleted')
  assert.equal((await bed.me(o, 'POST', '/me/cleanup/quarantine', { batches: [broken] })).status, 200)
  assert.equal((await bed.me(o, 'DELETE', `/me/entries/${last}`)).status, 200)
})

test('P2: the hourly limit follows the computer, and waiting requests are reused and capped', { skip: SKIP }, async () => {
  const o = newOwner('rl'), s = await bed.open(o, { name: `rl-${nonce()}` })
  const ids: string[] = []
  for (let i = 0; i < 7; i++) ids.push(await save(s, { title: `Berth ${i} of the marina ${nonce()}`, body: `Berth ${i} takes a boat of nine meters or less in the summer.` }))
  const first = await s.send('forget', { ids: [ids[0]] }), again = await s.send('forget', { ids: [ids[0]] })
  assert.equal(uuidIn(again.text), uuidIn(first.text), 'the same request is the one that waits')
  assert.equal(count(`memory.cleanup_request where owner_id = '${o.id}'`), 1)
  const spans = [['nine meters'], ['the summer']].map((spans) => s.send('redact', { mode: 'spans', ids: [ids[0]], spans }))
  const [x, y] = await Promise.all(spans)
  assert.notEqual(uuidIn(x.text), uuidIn(y.text), 'other words make another request')
  assert.ok(!(await s.send('forget', { ids: [ids[1]] })).error && !(await s.send('forget', { ids: [ids[2]] })).error)
  const sixth = await s.send('forget', { ids: [ids[3]] })
  assert.ok(sixth.error && sixth.text.includes('heyclyde.me/cleanup'), sixth.text)
  assert.equal((await bed.me(o, 'POST', '/me/cleanup', { kind: 'forget', ids: [ids[3]] })).status, 200, 'the person has no such limit')

  assert.ok(!(await s.send('amnestics', { ids: [ids[4]], spans: ['summer'] })).error)
  exec(`insert into memory.amnestic_mask (owner_id, entry_id, fields, spans, applied_by) select '${o.id}', 'old-' || i, '{body}', '["xxxx"]', (select applied_by from memory.amnestic_mask where owner_id = '${o.id}' limit 1)
    from generate_series(1, 199) i`)
  const renamed = await bed.open(o, { client: 'codex', name: `rl-new-${nonce()}` })
  const more = await renamed.send('amnestics', { ids: [ids[5]], spans: ['summer'] })
  assert.ok(more.error && /hour/.test(more.text), `a new name is no new allowance: ${more.text}`)
})

test("P2: an agent's mask that would hide most of a file in Storage leaves that file as it was", { skip: SKIP }, async () => {
  const o = newOwner('cp'), s = await bed.open(o, { name: `cp-${nonce()}` })
  const { sha } = await upload(s.send, Buffer.from('blue paint for hulls. '.repeat(14_000)), 'text/plain')
  const id = await save(s, { title: 'Paint order for the hulls of the whole fleet', body: 'We use blue paint on every hull below the water line, and white above it, all year.', artifacts: [{ name: 'order.txt', sha256: sha }] })
  const r = await s.send('amnestics', { ids: [id], spans: ['blue paint'] })
  assert.ok(!r.error, r.text)
  await bed.cron('/redact/sweep?sync=1')
  assert.equal((await bed.call('GET', `/blobs/${sha}`, bearer(o.token))).status, 302, 'the file is not blanked')
  assert.ok(!sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body.includes('blue paint'))
  // The person may hide as much as they like.
  assert.equal((await bed.me(o, 'POST', '/me/amnestics', { ids: [id], spans: ['paint for'], fields: ['artifacts'] })).status, 200)
  await bed.cron('/redact/sweep?sync=1')
  assert.equal((await bed.call('GET', `/blobs/${sha}`, bearer(o.token))).status, 404)
})

test('P2: an agent waits for the archive with no transaction open, and an unreadable batch is said', { skip: SKIP }, async () => {
  const o = newOwner('tx'), s = await bed.open(o, { name: `tx-${nonce()}` })
  const id = await save(s, { title: 'Ferry fares for the island route', body: 'A ticket is nine crowns for adults and four for children in winter.' })
  for (const [tool, args] of [['amnestics', { ids: [id], spans: ['nine crowns'] }], ['forget', { ids: [id] }], ['redact', { mode: 'entry', ids: [id] }]] as const) {
    bed.coldBatch(o.id, [{ id: `slow-${nonce()}`, title: 'Slow' }])
    const from = memory.storage!.requests.length
    memory.storage!.mode.readDelayMs = 1500
    const asked = s.send(tool, args)
    await waitFor(() => memory.storage!.requests.length > from || null, 10_000, 'Storage to be asked')
    const open = idle()
    delete memory.storage!.mode.readDelayMs
    assert.deepEqual(open, [], `${tool} holds no transaction while Storage is slow`)
    const r = await asked
    assert.ok(!r.error, r.text)
  }
  bed.coldBatch(o.id, [], '{"id": "half\n')
  const before = count(`memory.amnestic_mask where owner_id = '${o.id}'`)
  const blind = await s.send('amnestics', { ids: [id], spans: ['children'] })
  assert.ok(blind.error && /archived/.test(blind.text), `an archive that can't be read is said: ${blind.text}`)
  assert.equal(count(`memory.amnestic_mask where owner_id = '${o.id}'`), before)
})

test('P2: a sweep that dies after it wrote a file leaves no file behind', { skip: SKIP }, async () => {
  const o = newOwner('op'), s = await bed.open(o, { name: `op-${nonce()}` }), word = secretWord()
  const { sha } = await upload(s.send, Buffer.from(`${LONG.repeat(6000)}${word}\n`), 'text/plain')
  const id = await save(s, { title: 'Log of the harbor master for the spring', body: `${word} was the word.`, artifacts: [{ name: 'log.txt', sha256: sha }] })
  const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: [word] })
  const from = memory.storage!.requests.length
  memory.storage!.mode.writeDelayMs = 1500
  const sweeping = bed.cron('/redact/sweep?sync=1')
  await waitFor(() => memory.storage!.count(o.id, ['POST', 'PUT'], from) || null, 20_000, 'the sweep to write')
  exec(`delete from memory.redact_job where job_id = '${asked.id}'`)
  await sweeping
  delete memory.storage!.mode.writeDelayMs
  exec(`update memory.pending_storage_delete set claimed_until = null where owner_id = '${o.id}'`)
  await bed.cron('/redact/sweep?sync=1')
  const known = new Set(sql(`select sha256 from memory.blob where owner_id = '${o.id}'`).map((r) => r.sha256))
  assert.deepEqual([...memory.storage!.objects.keys()].filter((n) => n.startsWith(`${o.id}/`) && !known.has(n.split('/')[1])), [])
})
