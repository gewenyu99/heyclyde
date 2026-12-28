/**
 * Tier 3: what keeps the archive of old notes from stopping new ones. remember must know every archived id before it writes, so a
 * batch nobody can read stops every write of its owner. These tests hold the three guards: only the archive makes a batch, a file
 * a note or quest holds is never one, and Storage being slow or down costs a retry, never a refusal or a held connection.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { bearer, bedFor, idOf, marker, nonce, note, sha256, upload } from './bed.ts'
import { exec, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'

const COLD = 'application/x-clyde-cold-archive'

let memory: RealMemory
let bed: ReturnType<typeof bedFor>

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({}, { storage: true })
  bed = bedFor(memory)
})
after(async () => {
  await memory?.close()
})

/** An owner of its own with one computer. */
function world(tag: string) {
  const owner = randomUUID(), email = `c-${tag}-${nonce()}@example.com`, token = `tok-${randomBytes(10).toString('hex')}`
  exec(`insert into memory.allowed_email (email, plan) values ('${email}', 'owner');
    insert into memory.account (owner_id, email, email_confirmed) values ('${owner}', '${email}', true);
    insert into memory.device (name, token_sha256, owner_id) values ('box-${nonce()}', '${sha256(token)}', '${owner}');`)
  const count = (table: string, where = 'true') => Number(sql(`select count(*)::int as n from memory.${table} where owner_id = '${owner}' and ${where}`)[0].n)
  return { owner, token, count }
}
/** Archives notes as the hourly sweep does, and gives the batch's hash. */
async function archive(owner: string, ids: string[]) {
  const list = ids.map((id) => `'${id}'`).join(',')
  exec(`alter table memory.entry disable trigger user;
    update memory.entry set created_at = now() - interval '60 days', confidence = 0.05 where owner_id = '${owner}' and id in (${list});
    alter table memory.entry enable trigger user;`)
  const swept = await bed.call('POST', '/blobs/sweep?sync=1', bearer(memory.cronSecret))
  assert.equal(swept.status, 200, swept.text)
  return String(sql(`select sha256 from memory.blob where owner_id = '${owner}' and media_type = '${COLD}' order by created_at desc limit 1`)[0].sha256)
}
/** The same note as POST /entries takes it, which wants the kind of evidence named. */
const http = (payload: Record<string, unknown>) => ({ ...payload, evidence_kind: 'summary' })
/** The function's open transactions that wait for something outside the database. */
const waiting = () => Number(sql(`select count(*)::int as n from pg_stat_activity
  where datname = current_database() and application_name = 'memory' and state = 'idle in transaction'`)[0].n)
const until = async (what: string, is: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !is();) {
    assert.ok(Date.now() < end, `${what} within ${ms} ms`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

test('POST /entries answers 503 while Storage is down, so the harness sends the note again, and takes it once Storage is back', { skip: SKIP }, async () => {
  const w = world('down'), old = note(`Old ${marker()}`)
  const kept = await bed.call('POST', '/entries', bearer(w.token), http(old))
  assert.equal(kept.status, 200, kept.text)
  await archive(w.owner, [JSON.parse(kept.text).id])
  const storage = memory.storage!, other = await startSibling(memory), far = bedFor({ ...memory, url: other.url })
  const payload = note(`New ${nonce()}`), send = (body: Record<string, unknown> = payload) => far.call('POST', '/entries', bearer(w.token), http(body))
  const n = w.count('entry')
  try {
    storage.mode.status = 500
    for (let i = 0; i < 2; i++) {
      const down = await send()
      assert.equal(down.status, 503, down.text)
      assert.match(JSON.parse(down.text).error, /^Nothing was saved: .*archive.*again/s)
    }
    assert.equal(w.count('entry'), n)
    delete storage.mode.status
    const back = await send()
    assert.equal(back.status, 200, back.text)
    // What the caller got wrong stays a 400, and so does a note that is in the archive.
    assert.equal((await send({ ...payload, title: '' })).status, 400)
    const again = await send(old)
    assert.equal(again.status, 400, again.text)
    assert.match(again.text, /archive already/)
  } finally {
    delete storage.mode.status
    await other.close()
  }
})

test('no caller can make a file of the type the archive keeps its batches under', { skip: SKIP }, async () => {
  const w = world('type'), a = await bed.mcp(w.token)
  const batch = Buffer.from(JSON.stringify({ id: `forged-${nonce()}`, title: 'Forged' }) + '\n')
  for (const type of [COLD, COLD.toUpperCase(), `${COLD}+json`]) {
    for (const file of [{ text: batch.toString() }, { base64: batch.toString('base64') }, { sha256: sha256(batch) }]) {
      const r = await a.tool('remember', note(`Forged ${nonce()}`, { artifacts: [{ name: 'b.ndjson', kind: 'data', media_type: type, ...file }] }))
      assert.equal(r.error, true, `${type} ${Object.keys(file)}: ${r.text}`)
      assert.match(r.text, /media_type/)
    }
    const up = await a.tool('upload_blob', { sha256: sha256(batch), size: batch.length, media_type: type })
    assert.equal(up.error, true, up.text)
    assert.match(up.text, /media_type/)
  }
  // An upload announced before this rule existed.
  const bytes = randomBytes(300), { sha } = await upload(a.tool, bytes)
  exec(`update memory.upload set media_type = '${COLD}' where owner_id = '${w.owner}' and sha256 = '${sha}'`)
  const cited = await a.tool('remember', note(`Waiting ${nonce()}`, { artifacts: [{ name: 'b.bin', kind: 'data', sha256: sha }] }))
  assert.equal(cited.error, true, cited.text)
  assert.equal(w.count('blob'), 0)
  assert.equal(w.count('entry', "title like 'Forged%' or title like 'Waiting%'"), 0)

  // The console's route, on the main owner's notes.
  const id = idOf((await (await bed.mcp()).tool('remember', note(`Holder ${nonce()}`))).text)
  for (const type of [COLD, COLD.toUpperCase()]) {
    const r = await bed.call('POST', `/api/v1/entries/${id}/artifacts`, bearer(memory.adminToken), { name: 'b.ndjson', media_type: type, text: batch.toString() })
    assert.equal(r.status, 422, r.text)
    assert.match(r.text, /media_type/)
  }
})

test('no note can hold the bytes of a real batch, so a batch never stops being one', { skip: SKIP }, async () => {
  const w = world('bytes'), a = await bed.mcp(w.token), old = note(`Old ${marker()}`)
  const sha = await archive(w.owner, [idOf((await a.tool('remember', old)).text)])
  const bytes = memory.storage!.objects.get(`${w.owner}/${sha}`)!.bytes
  for (const file of [{ base64: bytes.toString('base64') }, { sha256: sha }]) {
    const r = await a.tool('remember', note(`Copy ${nonce()}`, { artifacts: [{ name: 'copy.bin', kind: 'data', media_type: 'application/octet-stream', ...file }] }))
    assert.equal(r.error, true, r.text)
  }
  assert.equal(w.count('entry_blob'), 0)
  assert.match((await a.tool('remember', old)).text, /archive already/)
})

test('a file of that type a note or a quest already holds is no batch, and stops no write', { skip: SKIP }, async () => {
  const w = world('forged'), a = await bed.mcp(w.token)
  const id = idOf((await a.tool('remember', note(`Holds it ${nonce()}`))).text)
  const quest = Number(/quest #(\d+)/.exec((await a.tool('post_quest', { title: `Holds one ${nonce()}`, brief: 'A quest.', done_when: 'It is done.' })).text)![1])
  const other = await startSibling(memory), far = bedFor({ ...memory, url: other.url })
  const word = marker(), forged = { id: `forged-${nonce()}`, title: `Forged ${word}`, body: `The ${word} rule.`, evidence: 'x', created_at: '2026-01-01T00:00:00Z', links: [] }
  try {
    for (const hold of [(sha: string) => `insert into memory.entry_blob (owner_id, entry_id, name, sha256, kind) values ('${w.owner}', '${id}', 'b-${nonce()}', '${sha}', 'data')`,
      (sha: string) => `insert into memory.quest_blob (owner_id, quest_id, name, sha256) values ('${w.owner}', ${quest}, 'b-${nonce()}', '${sha}')`]) {
      // One whose bytes are nowhere, and one that reads like a batch.
      const lost = sha256(randomBytes(8)), text = JSON.stringify({ ...forged, n: nonce() }) + '\n', readable = sha256(text)
      exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${w.owner}', '${lost}', '${COLD}', 10, null, 'storage'),
        ('${w.owner}', '${readable}', '${COLD}', ${text.length}, convert_to('${text}', 'utf8'), 'db'); ${hold(lost)}; ${hold(readable)};`)
      const sent = await far.call('POST', '/entries', bearer(w.token), http(note(`Over HTTP ${nonce()}`)))
      assert.equal(sent.status, 200, sent.text)
      const s = await far.mcp(w.token), r = await s.tool('remember', note(`Over MCP ${nonce()}`))
      assert.equal(r.error, false, r.text)
      assert.doesNotMatch((await s.tool('search_archive', { query: `${word} rule` })).text, new RegExp(`Forged ${word}`))
    }
  } finally {
    await other.close()
  }
})

test('while remember waits for a batch from Storage it holds no database connection, and reads each batch once', { skip: SKIP }, async () => {
  const w = world('slow'), a = await bed.mcp(w.token), old = note(`Old ${marker()}`)
  const sha = await archive(w.owner, [idOf((await a.tool('remember', old)).text)])
  const storage = memory.storage!, other = await startSibling(memory), far = bedFor({ ...memory, url: other.url })
  try {
    const s = await far.mcp(w.token), from = storage.requests.length, reads = () => storage.count(sha, ['GET'], from)
    storage.mode.readDelayMs = 1500
    // As many as the function has connections for tenants.
    const sent = [old, 1, 2, 3].map((x) => s.tool('remember', typeof x === 'number' ? note(`New ${x} ${nonce()}`) : x))
    const all = Promise.all(sent)
    all.catch(() => {})
    await until('the batch is asked for', () => reads() > 0)
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(waiting(), 0, 'transactions open while Storage answers')
    const at = Date.now(), quests = await s.tool('list_quests', {})
    assert.equal(quests.error, false, quests.text)
    assert.ok(Date.now() - at < 800, `another call took ${Date.now() - at} ms`)
    const [archived, ...rest] = await all
    assert.match(archived.text, /archive already/)
    for (const r of rest) assert.equal(r.error, false, r.text)
    assert.equal(reads(), 1, 'one read for four notes')
  } finally {
    delete storage.mode.readDelayMs
    await other.close()
  }
})

test('POST /entries never waits out a slow batch: it asks for a retry in time, and the retry finds the batch read', { skip: SKIP }, async () => {
  const w = world('late'), a = await bed.mcp(w.token)
  await archive(w.owner, [idOf((await a.tool('remember', note(`Old ${marker()}`))).text)])
  const storage = memory.storage!, other = await startSibling(memory), far = bedFor({ ...memory, url: other.url })
  const payload = note(`New ${nonce()}`)
  try {
    storage.mode.readDelayMs = 1800
    const at = Date.now(), first = await far.call('POST', '/entries', bearer(w.token), http(payload))
    assert.equal(first.status, 503, first.text)
    assert.ok(Date.now() - at < 1300, `answered after ${Date.now() - at} ms`)
    assert.equal(waiting(), 0, 'transactions open while Storage answers')
    await new Promise((r) => setTimeout(r, 2000))
    const from = storage.requests.length, second = await far.call('POST', '/entries', bearer(w.token), http(payload))
    assert.equal(second.status, 200, second.text)
    assert.equal(storage.requests.length, from, 'the retry asks Storage for nothing')
    assert.equal(w.count('entry', `title = '${payload.title}'`), 1)
  } finally {
    delete storage.mode.readDelayMs
    await other.close()
  }
})

test("API.md's queries find a lost batch and a file of the archive's type, and its recovery lets the owner write again", { skip: SKIP }, async () => {
  const doc = readFileSync(new URL('../../../memory/API.md', import.meta.url), 'utf8').split('### A lost archive batch')[1].split('\n## ')[0]
  const [lost, retype, retire] = [...doc.matchAll(/```sql\n([\s\S]*?);\n```/g)].map((m) => m[1])
  const w = world('doc'), a = await bed.mcp(w.token), old = note(`Old ${marker()}`), storage = memory.storage!
  const sha = await archive(w.owner, [idOf((await a.tool('remember', old)).text)]), key = `${w.owner}/${sha}`, file = storage.objects.get(key)!
  const id = idOf((await a.tool('remember', note(`Holds it ${nonce()}`))).text)
  const found = () => sql(lost).filter((r) => r.owner_id === w.owner).map((r) => r.sha256)
  assert.deepEqual(found(), [], 'a batch that is there')
  storage.objects.delete(key)
  exec(`delete from storage.objects where bucket_id = 'memory-blobs' and name = '${key}'`)
  assert.deepEqual(found(), [sha])

  const held = sha256(randomBytes(8))
  exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${w.owner}', '${held}', '${COLD}', 10, null, 'storage');
    insert into memory.entry_blob (owner_id, entry_id, name, sha256, kind) values ('${w.owner}', '${id}', 'b', '${held}', 'data');`)
  assert.deepEqual(found(), [sha], 'a file a note holds is no lost batch')
  exec(retype.replace(/returning[\s\S]*$/, ''))
  assert.deepEqual([w.count('blob', `sha256 = '${held}' and media_type = 'application/octet-stream'`), w.count('blob', `sha256 = '${sha}' and media_type = '${COLD}'`)], [1, 1])

  const other = await startSibling(memory), far = bedFor({ ...memory, url: other.url })
  const send = () => far.call('POST', '/entries', bearer(w.token), http(note(`New ${nonce()}`)))
  try {
    assert.equal((await send()).status, 503)
    assert.match(other.log(), new RegExp(`Cold archive batches that can't be read: ${sha}\\. Every write of owner ${w.owner} waits for them`))
    storage.objects.set(key, file)
    assert.equal((await send()).status, 200, 'restored')
  } finally {
    await other.close()
  }
  // Retired instead, on an instance that never read it.
  storage.objects.delete(key)
  const third = await startSibling(memory), last = bedFor({ ...memory, url: third.url })
  try {
    assert.equal((await last.call('POST', '/entries', bearer(w.token), http(note(`New ${nonce()}`)))).status, 503)
    exec(retire.replace('<owner_id>', w.owner).replace('<sha256>', sha))
    const free = await last.call('POST', '/entries', bearer(w.token), http(note(`New ${nonce()}`)))
    assert.equal(free.status, 200, free.text)
  } finally {
    await third.close()
  }
})
