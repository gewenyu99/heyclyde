import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { after, before, beforeEach, test } from 'node:test'
import { bearer, idOf, nonce, raw, sha256 } from './bed.ts'
import { FAKE_REFUSE } from './openai.ts'
import { capOf, filesBed, fill, held, mb, note, personOn, text } from './file-bed.ts'
import { exec, seatsForAll, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'
import { jwt } from './auth.ts'
import { WEN_ID } from './tenants.ts'

let memory: RealMemory
let bed: ReturnType<typeof filesBed>
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(4000)])
const LINK = /Download it within \d+ (?:seconds|minutes): (\S+)/

before(async () => {
  if (SKIP) return
  memory = await startStorageBed({ MEMORY_ENTITLEMENT_TTL_MS: '200' })
  bed = filesBed(memory)
  exec(`insert into memory.setting (name, value) values ('open_signup', 'on') on conflict (name) do update set value = 'on'`)
  seatsForAll(100)
  exec(`update memory.plan set burst_calls = null`)
})
after(async () => {
  await memory?.close()
})
beforeEach(() => {
  if (SKIP) return
  memory.storage!.mode = {}
  memory.storage!.gate = null
})

const wenSignIn = () => jwt({ sub: WEN_ID, email: sql(`select email from memory.account where owner_id = '${WEN_ID}'`)[0].email, jti: randomUUID() })
const objectsOf = (o: { id: string }) => [...memory.storage!.objects.keys()].filter((k) => k.includes(o.id))

test('B1: a file sent with upload_blob counts towards the plan', { skip: SKIP }, async () => {
  const o = personOn('starter'), s = await bed.agent(o), cap = capOf('starter')
  fill(o, cap - 1000)
  const up = await bed.put(s, Buffer.from(text(mb(3))), 'text/markdown')
  if (!up.refused) await s.send('remember', note(`over ${nonce()}`, [{ name: 'log.md', sha256: up.sha }]))
  assert.ok(held(o) <= cap, `${held(o) - cap} bytes over the plan`)
  assert.match(up.refused ?? '', /your Starter plan has 1 KB of its 100 MB left/)
})

test('B2: deleting a note gives its file\'s room back', { skip: SKIP }, async () => {
  const o = personOn('starter'), s = await bed.agent(o), cap = capOf('starter')
  exec(`insert into memory.usage (owner_id, period, kind, amount) values ('${o.id}', '1970-01-01', 'blob_bytes_total', ${cap})`)
  const first = await s.send('remember', note(`first ${nonce()}`, [{ name: 'a.md', text: text(mb(2)) }]))
  assert.equal(first.status, 200, first.text)
  fill(o, cap - held(o))
  assert.equal((await s.send('remember', note(`full ${nonce()}`, [{ name: 'b.md', text: 'one more' }]))).status, 429)
  const gone = await bed.me(o, 'DELETE', `/me/entries/${idOf(first.text)}`)
  assert.equal(gone.status, 200, gone.text)
  const again = await s.send('remember', note(`again ${nonce()}`, [{ name: 'c.md', text: text(mb(1)) }]))
  assert.equal(again.status, 200, again.text)
  assert.equal(again.error, false, again.text)
})

test('B3: the same file saved again is counted once', { skip: SKIP }, async () => {
  const o = personOn('starter'), s = await bed.agent(o), same = note(`same ${nonce()}`, [{ name: 'a.md', text: text(mb(2)) }])
  for (let i = 0; i < 3; i++) assert.equal((await s.send('remember', same)).error, false)
  const sha = /Blob a\.md: ([0-9a-f]{64})/.exec((await s.send('remember', same)).text)![1]
  assert.equal((await s.send('remember', note(`reuse ${nonce()}`, [{ name: 'again.md', sha256: sha }]))).error, false)
  const counted = Number(sql(`select coalesce(sum(amount), 0)::bigint as n from memory.usage where owner_id = '${o.id}' and kind = 'blob_bytes_total'`)[0].n)
  assert.ok(counted <= held(o), `counted ${counted}, holds ${held(o)}`)
  assert.equal((await bed.me(o, 'GET', '/me/usage')).data.files.stored_bytes, mb(2))
})

test('B4: downloads stop at the plan\'s monthly total, on both routes and in parallel, and the export stays open', { skip: SKIP }, async () => {
  const o = personOn('clyde'), s = await bed.agent(o), up = await bed.put(s, PNG, 'image/png')
  assert.equal((await s.send('remember', note(`shot ${nonce()}`, [{ name: 'shot.png', sha256: up.sha }]))).error, false)
  await bed.settled(o)
  const spend = (kind: string, n: number) => exec(`insert into memory.usage (owner_id, period, kind, amount, quantity) values ('${o.id}', date_trunc('month', now() at time zone 'utc')::date, '${kind}', ${n}, ${n})
    on conflict (owner_id, period, kind) do update set amount = excluded.amount, quantity = excluded.quantity`)
  spend('egress_bytes', 1e12)
  try {
    spend('egress_bytes_month', 10e9 - 3 * PNG.length)
  } catch {
    spend('egress_bytes', 1e12)
  }
  const got = await Promise.all(Array.from({ length: 8 }, (_, i) => i % 2
    ? bed.call('GET', `/blobs/${up.sha}`, bearer(o.token)).then((r) => r.status === 302)
    : s.send('get_blob', { sha256: up.sha }).then((r) => LINK.test(r.text))))
  assert.equal(got.filter(Boolean).length, 3, 'there was room for three')
  const refused = await s.send('get_blob', { sha256: up.sha })
  assert.ok(refused.error)
  assert.match(refused.text, /of its 10 GB of downloads left this month\. It starts again on \d{4}-\d{2}-01/)
  const http = await bed.call('GET', `/blobs/${up.sha}`, bearer(o.token))
  assert.equal(http.status, 429, http.text)
  assert.equal(JSON.parse(http.text).cap, 'egress_bytes_month')
  const out = await bed.exported(o)
  assert.equal(Buffer.from(out.rows.blob.find((b) => b.sha256 === up.sha).content.base64, 'base64').compare(PNG), 0)
})

test('B5: parallel saves can\'t pass the plan\'s total', { skip: SKIP }, async () => {
  for (const plan of ['starter', 'clyde'] as const) {
    const o = personOn(plan), cap = capOf(plan)
    fill(o, cap - mb(1.5))
    const sessions = await Promise.all(Array.from({ length: 6 }, () => bed.agent(o)))
    const saved = await Promise.all(sessions.map((s) => s.send('remember', note(`par ${nonce()}`, [{ name: 'p.md', text: text(mb(1)) }]))))
    assert.equal(saved.filter((r) => r.status === 200 && !r.error).length, 1, plan)
    assert.ok(held(o) <= cap)
  }
})

test('B6: when Storage fails partway, the note keeps its files and nothing is left over', { skip: SKIP }, async () => {
  const o = personOn('clyde'), s = await bed.agent(o), files = [randomBytes(3000), randomBytes(3000)]
  const shas = [] as string[]
  for (const f of files) shas.push((await bed.put(s, f, 'application/zip')).sha)
  const args = note(`two ${nonce()}`, shas.map((sha, i) => ({ name: `f${i}.zip`, sha256: sha })))
  memory.storage!.mode.onMove = (_from, to) => {
    if (!to.startsWith('verified/')) memory.storage!.mode.movesBeforeFailure ??= 1
  }
  await s.send('remember', args)
  await new Promise((r) => setTimeout(r, 500))
  memory.storage!.mode = {}
  const rows = new Set(sql(`select sha256 from memory.blob where owner_id = '${o.id}'`).map((r) => r.sha256 as string))
  const finals = objectsOf(o).filter((k) => k.startsWith(`${o.id}/`)).map((k) => k.split('/')[1])
  assert.deepEqual(finals.filter((sha) => !rows.has(sha)), [], 'an object has no row')
  assert.equal(rows.size, 2)
  for (const [i, sha] of shas.entries()) {
    const url = LINK.exec((await s.send('get_blob', { sha256: sha })).text)![1]
    assert.equal((await raw('GET', url)).body.compare(files[i]), 0, 'readable before the retry')
  }
  exec(`update memory.blob set created_at = created_at - interval '5 minutes' where owner_id = '${o.id}'`)
  await bed.cron('/redact/sweep?sync=1')
  assert.deepEqual(objectsOf(o).sort(), shas.map((sha) => `${o.id}/${sha}`).sort())
  assert.equal(sql(`select count(*)::int as n from memory.blob where owner_id = '${o.id}' and state = 'stored' and staging_key is null`)[0].n, 2)
})

test('B7: a message is at most 8,000 characters', { skip: SKIP }, async () => {
  const o = personOn('free'), s = await bed.agent(o), b = await bed.agent(o)
  const big = await s.send('post_message', { to: b.name, body: 'x'.repeat(mb(5)) })
  assert.match(big.text, /^Not posted: the message is 5,000,000 characters and the most is 8,000\./)
  assert.equal(sql(`select count(*)::int as n from memory.message where owner_id = '${o.id}' and length(body) > 8000`)[0].n, 0)
  assert.match((await s.send('post_message', { to: b.name, body: text(8000).trim().padEnd(8000, 'x') })).text, /^Posted message/)
})

test('B9: upload URLs hold their room, and parallel ones can\'t promise more than there is', { skip: SKIP }, async () => {
  const o = personOn('starter')
  fill(o, capOf('starter') - mb(30.5))
  const sessions = await Promise.all(Array.from({ length: 8 }, () => bed.agent(o)))
  const urls = await Promise.all(sessions.map((s) => s.send('upload_blob', { sha256: sha256(nonce()), size: mb(10), media_type: 'text/plain' })))
  assert.equal(urls.filter((r) => !r.error).length, 3)
  const inline = await sessions[0].send('remember', note(`reserved ${nonce()}`, [{ name: 'r.md', text: text(mb(1)) }]))
  assert.equal(inline.status, 429, 'what is promised to an upload is not free for a note')
  exec(`update memory.upload set created_at = now() - interval '121 minutes' where owner_id = '${o.id}'`)
  assert.equal((await sessions[0].send('remember', note(`expired ${nonce()}`, [{ name: 'r.md', text: text(mb(1)) }]))).error, false)
})

test('every plan: the size of one file, and where a bigger one goes', { skip: SKIP }, async () => {
  for (const plan of ['starter', 'clyde', 'partner', 'owner'] as const) {
    const s = await bed.agent(personOn(plan))
    const at = (size: number) => s.send('upload_blob', { sha256: sha256(nonce()), size, media_type: 'text/plain' })
    const no = await at(15_000_000)
    assert.ok(no.error)
    assert.match(no.text, /is 15 MB, and Clyde takes files under 15 MB\. Put it in Google Drive, S3 or R2/)
    assert.equal((await at(14_999_999)).error, false)
  }
  const free = await bed.agent(personOn('free'))
  for (const [tool, args] of [['upload_blob', { sha256: sha256('x'), size: 10, media_type: 'text/plain' }], ['remember', note('f', [{ name: 'a.md', text: 'x' }])],
    ['post_message', { to: 'all', body: 'hello', artifacts: [{ name: 'a.md', text: 'x' }] }]] as const) {
    const r = await free.send(tool, args)
    assert.equal(r.status, 402, `${tool}: ${r.text}`)
    assert.match(r.raw, /the Free plan doesn't store files\. Put the file in Google Drive, S3 or R2 and save the link\./)
  }
})

test('Starter stores text: a 5 MB Markdown upload passes, and every kind of binary is refused on every route', { skip: SKIP }, async () => {
  const o = personOn('starter'), s = await bed.agent(o), b = await bed.agent(o)
  const md = Buffer.from(text(mb(5)))
  const up = await bed.put(s, md, 'text/markdown')
  assert.equal(up.refused, null)
  const saved = await s.send('remember', note(`md ${nonce()}`, [{ name: 'log.md', sha256: up.sha }]))
  assert.equal(saved.error, false, saved.text)
  await bed.settled(o)
  assert.equal(memory.storage!.objects.get(`${o.id}/${up.sha}`)!.bytes.compare(md), 0)
  assert.ok((await s.send('get_blob', { sha256: up.sha, limit: 50 })).text.includes('The harbor crew'))
  for (const type of ['image/png', 'image/svg+xml', 'video/mp4', 'audio/mpeg', 'application/pdf', 'application/zip', 'application/octet-stream']) {
    assert.match((await bed.put(s, PNG, type)).refused ?? '', /the Starter plan stores Markdown and text files only/, type)
  }
  const disguised = { png: PNG, nul: Buffer.from('plain text\0with a NUL'), utf16: Buffer.from('\ufeffhello', 'utf16le'), late: Buffer.concat([md, Buffer.from([0xff])]) }
  for (const [what, bytes] of Object.entries(disguised)) {
    for (const send of [(a: unknown[]) => s.send('remember', note(`bad ${nonce()}`, a)), (a: unknown[]) => s.send('post_message', { to: b.name, body: 'see file', artifacts: a })]) {
      const sent = await bed.put(s, bytes, 'text/markdown')
      assert.equal(sent.refused, null)
      const r = await send([{ name: 'notes.md', sha256: sent.sha }])
      assert.ok(r.error, `${what}: ${r.text}`)
      assert.match(r.text, /isn't plain UTF-8 text/)
      assert.equal(sql(`select count(*)::int as n from memory.blob where owner_id = '${o.id}' and sha256 = '${sent.sha}'`)[0].n, 0)
      if (bytes.length > mb(4)) continue
      const inline = await send([{ name: 'notes.md', media_type: 'text/markdown', base64: bytes.toString('base64') }])
      assert.ok(inline.error, `${what} inline: ${inline.text}`)
    }
  }
  for (const file of [{ name: 'shot.png', text: 'x' }, { name: 'a.md', kind: 'image', text: 'x' }, { name: 'a.md', media_type: 'application/pdf', text: 'x' }]) {
    assert.match((await s.send('remember', note(`no ${nonce()}`, [file]))).text, /stores Markdown and text files only/, JSON.stringify(file))
  }
  const secret = await bed.put(s, Buffer.from(`${text(mb(4.5))}\ntoken=sk-proj-1234567890abcdefghij123456\n`), 'text/plain')
  assert.match((await s.send('remember', note(`secret ${nonce()}`, [{ name: 's.log', sha256: secret.sha }]))).text, /has secrets or identifiers in it/)
  assert.deepEqual(objectsOf(o), [`${o.id}/${up.sha}`], 'no refused file stays')
})

test('a downgrade keeps old files readable and exportable, and a Starter plan can\'t attach them again', { skip: SKIP }, async () => {
  const o = personOn('clyde'), s = await bed.agent(o), up = await bed.put(s, PNG, 'image/png')
  assert.equal((await s.send('remember', note(`pic ${nonce()}`, [{ name: 'p.png', sha256: up.sha }]))).error, false)
  await bed.settled(o)
  exec(`update memory.entitlement set plan = 'starter' where owner_id = '${o.id}'`)
  await new Promise((r) => setTimeout(r, 300))
  assert.match((await s.send('get_blob', { sha256: up.sha })).text, LINK)
  assert.ok((await bed.exported(o)).rows.blob.some((b) => b.sha256 === up.sha && b.content))
  assert.match((await s.send('remember', note(`again ${nonce()}`, [{ name: 'p.png', sha256: up.sha }]))).text, /stores Markdown and text files only/)
  assert.match((await s.send('remember', note(`renamed ${nonce()}`, [{ name: 'p.md', sha256: up.sha }]))).text, /stores Markdown and text files only/)
})

test('a second PUT to the same URL changes nothing Clyde keeps, before, during or after the save', { skip: SKIP }, async () => {
  const o = personOn('starter'), s = await bed.agent(o), good = Buffer.from(text(5000)), evil = Buffer.concat([PNG.subarray(0, 4000), randomBytes(1000)])
  const up = await bed.put(s, good, 'text/markdown')
  let attacks = 0
  const incoming = decodeURIComponent(new URL(up.url).pathname).split('/memory-blobs/')[1]
  assert.match(incoming, new RegExp(`^incoming/${o.id}/[0-9a-f-]{36}$`))
  const attack = () => {
    attacks++
    memory.storage!.put(incoming, evil, { contentType: 'text/markdown' })
  }
  memory.storage!.mode.onMove = () => void setImmediate(attack)
  assert.equal((await s.send('remember', note(`toctou ${nonce()}`, [{ name: 'a.md', sha256: up.sha }]))).error, false)
  await bed.settled(o)
  assert.ok(attacks >= 2)
  assert.equal((await raw('PUT', up.url, evil, { 'content-type': 'text/markdown' })).status, 200)
  assert.equal(sha256(memory.storage!.objects.get(`${o.id}/${up.sha}`)!.bytes), up.sha)
  assert.ok((await s.send('get_blob', { sha256: up.sha })).text.includes('The harbor crew'))
  const swapped = await bed.put(s, Buffer.from(text(5000)), 'text/markdown')
  const at = decodeURIComponent(new URL(swapped.url).pathname).split('/memory-blobs/')[1]
  memory.storage!.mode.onMove = (from) => {
    if (from === at) memory.storage!.put(from, evil)
  }
  const r = await s.send('remember', note(`swapped ${nonce()}`, [{ name: 'b.md', sha256: swapped.sha }]))
  assert.ok(r.error, r.text)
  assert.equal(held(o), good.length)
})

test('two notes cite one upload at once and one is refused: the other never loses its file', { skip: SKIP }, async () => {
  const o = personOn('clyde'), a = await bed.agent(o), b = await bed.agent(o)
  let kept = 0
  for (let round = 0; round < 12; round++) {
    const up = await bed.put(a, randomBytes(3000), 'application/zip'), file = [{ name: 'f.zip', sha256: up.sha }]
    const [good, bad] = await Promise.all([a.send('remember', note(`good ${nonce()}`, file)), new Promise((r) => setTimeout(r, round * 8)).then(() => b.send('remember', { ...note(`bad ${nonce()}`, file), body: FAKE_REFUSE }))])
    assert.ok(bad.error)
    await bed.settled(o)
    const has = objectsOf(o).includes(`${o.id}/${up.sha}`)
    assert.equal(has, !good.error, good.text)
    if (has) kept++
    else assert.ok(good.text.includes(`memory has no blob ${up.sha}`), good.text)
  }
  assert.ok(kept > 0)
  assert.deepEqual(objectsOf(o).filter((k) => !k.startsWith(o.id)), [])
})

test('a wrong second PUT between two cites takes nothing from the note that was saved', { skip: SKIP }, async () => {
  const o = personOn('clyde'), a = await bed.agent(o), b = await bed.agent(o), good = randomBytes(3000), up = await bed.put(a, good, 'application/zip')
  const incoming = decodeURIComponent(new URL(up.url).pathname).split('/memory-blobs/')[1], file = [{ name: 'f.zip', sha256: up.sha }]
  const hold = () => {
    let release!: () => void, reached!: () => void
    const waits = new Promise<void>((r) => release = r), at = new Promise<void>((r) => reached = r)
    return { waits, at, release, reached }
  }
  const look = hold(), move = hold()
  let sizes = 0, moves = 0
  memory.storage!.gate = (method, rest) => {
    if (method === 'GET' && rest === `/object/info/memory-blobs/${incoming}` && sizes++ === 0) return look.reached(), look.waits
    if (method === 'POST' && rest === '/object/move' && ++moves === 2) return move.reached(), move.waits
    return null
  }
  const second = b.send('remember', note(`second ${nonce()}`, file))
  await look.at
  const first = await a.send('remember', note(`first ${nonce()}`, file))
  assert.equal(first.error, false, first.text)
  await move.at
  assert.equal((await raw('PUT', up.url, randomBytes(999), { 'content-type': 'application/zip' })).status, 200)
  look.release()
  assert.equal((await second).error, false, 'the checked copy is the one it cites')
  assert.ok(objectsOf(o).some((k) => memory.storage!.objects.get(k)!.bytes.equals(good)), 'the saved note still has its file')
  move.release()
  await bed.settled(o)
  assert.equal(memory.storage!.objects.get(`${o.id}/${up.sha}`)!.bytes.compare(good), 0)
})

test('a new file both of whose copies are gone ends as missing, blocks nothing, and comes back when it is sent again', { skip: SKIP }, async () => {
  const o = personOn('clyde'), s = await bed.agent(o), bytes = randomBytes(2000), up = await bed.put(s, bytes, 'application/zip')
  memory.storage!.mode.onMove = (_from, to) => {
    if (!to.startsWith('verified/')) memory.storage!.mode.movesBeforeFailure = 0
  }
  assert.equal((await s.send('remember', note(`lost ${nonce()}`, [{ name: 'l.zip', sha256: up.sha }]))).error, false)
  await new Promise((r) => setTimeout(r, 300))
  const state = () => sql(`select state, staging_key from memory.blob where owner_id = '${o.id}'`)[0]
  exec(`update memory.blob set created_at = created_at - interval '5 minutes' where owner_id = '${o.id}'`)
  await bed.cron('/redact/sweep?sync=1')
  assert.equal(state().state, 'pending', 'a Storage that is down proves nothing')
  for (const k of objectsOf(o)) memory.storage!.objects.delete(k)
  memory.storage!.mode = {}
  assert.equal((await bed.cron('/redact/sweep?sync=1')).failed, 0)
  assert.deepEqual(state(), { state: 'missing', staging_key: null })
  assert.equal((await bed.me(o, 'GET', '/me/files')).data.stored_bytes, 0)
  assert.match((await s.send('get_blob', { sha256: up.sha })).text, /wasn't in the backup/)
  exec(readFileSync(new URL('../../../memory/backup/rollback-storage-tiers.sql', import.meta.url), 'utf8').replace(/commit;\s*$/, 'rollback;'))
  await bed.put(s, bytes, 'application/zip')
  assert.equal((await s.send('remember', note(`found ${nonce()}`, [{ name: 'l.zip', sha256: up.sha }]))).error, false)
  await bed.settled(o)
  assert.equal(state().state, 'stored')
  assert.match((await s.send('get_blob', { sha256: up.sha })).text, LINK)
})

async function waiting(o: ReturnType<typeof personOn>, bytes: Buffer, mediaType = 'application/zip') {
  const s = await bed.agent(o), up = await bed.put(s, bytes, mediaType)
  memory.storage!.mode.onMove = (_from, to) => {
    if (!to.startsWith('verified/')) memory.storage!.mode.movesBeforeFailure = 0
  }
  assert.equal((await s.send('remember', note(`w ${nonce()}`, [{ name: 'w.bin', sha256: up.sha }]))).error, false)
  await new Promise((r) => setTimeout(r, 300))
  memory.storage!.mode = {}
  exec(`update memory.blob set created_at = created_at - interval '5 minutes' where owner_id = '${o.id}'`)
  return { s, sha: up.sha }
}
const stateOf = (o: { id: string }, sha: string) => sql(`select state, stored, size::int, content is not null as inline from memory.blob where owner_id = '${o.id}' and sha256 = '${sha}'`)[0]
const lose = (o: { id: string }, sha: string) => exec(`update memory.blob set state = 'missing', staging_key = null, stored = 'storage', content = null where owner_id = '${o.id}' and sha256 = '${sha}'`)

test('a Storage error sent as a 400 never marks a file missing, and a 404 inside a 400 does', { skip: SKIP }, async () => {
  const o = personOn('clyde'), bytes = randomBytes(1800), { s, sha } = await waiting(o, bytes)
  for (const said of ['{"statusCode":"403","error":"Unauthorized"}', '{"statusCode":"503","error":"DatabaseTimeout"}', '{"message":"404"}', 'not json', '']) {
    memory.storage!.mode = { said }
    assert.equal((await bed.cron('/redact/sweep?sync=1')).failed, 1, said)
    assert.equal(stateOf(o, sha).state, 'pending', said)
    const read = await s.send('get_blob', { sha256: sha })
    assert.ok(read.error && !/wasn't in the backup/.test(read.text), `${said}: ${read.text}`)
  }
  memory.storage!.mode = {}
  assert.equal((await bed.cron('/redact/sweep?sync=1')).failed, 0)
  assert.equal(stateOf(o, sha).state, 'stored')
  assert.equal((await raw('GET', LINK.exec((await s.send('get_blob', { sha256: sha })).text)![1])).body.compare(bytes), 0)
  const gone = personOn('clyde'), lost = await waiting(gone, randomBytes(1800))
  memory.storage!.mode = { said: '{"statusCode":"404","error":"not_found","message":"Object not found"}' }
  assert.equal((await bed.cron('/redact/sweep?sync=1')).failed, 0)
  assert.equal(stateOf(gone, lost.sha).state, 'missing')
})

test('the console, a long brief and an import each fill in a missing file, and a missing one costs nothing', { skip: SKIP }, async () => {
  const o = personOn('clyde'), s = await bed.agent(o), brief = `Long brief ${nonce()} `.padEnd(3500, 'the harbor crew checks the ropes ')
  const post = () => s.send('post_quest', { title: `q ${nonce()}`, brief, done_when: 'done' })
  assert.match((await post()).text, /^Posted/)
  const briefSha = sql(`select sha256 from memory.blob where owner_id = '${o.id}'`)[0].sha256 as string
  lose(o, briefSha)
  assert.match((await post()).text, /^Posted/)
  assert.deepEqual(stateOf(o, briefSha), { state: 'stored', stored: 'db', size: brief.trim().length, inline: true })
  lose(o, briefSha)
  fill(o, capOf('clyde') - 100)
  assert.match((await post()).text, /^Not stored: this needs 3\.5 KB/)
  assert.equal(stateOf(o, briefSha).state, 'missing')

  const main = { id: WEN_ID }, body = `console text ${nonce()}`, sha = sha256(body)
  exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored, state) values ('${WEN_ID}', '${sha}', 'text/markdown', ${body.length}, null, 'storage', 'missing')`)
  const attach = (name: string) => bed.call('POST', '/api/v1/entries/tea-oolong-temp/artifacts', bearer(memory.adminToken), { name, kind: 'document', text: body })
  exec(`insert into memory.setting (name, value) values ('blob_quota_bytes', '0') on conflict (name) do update set value = '0'`)
  try {
    assert.equal((await attach('full.md')).status, 422)
  } finally {
    exec(`delete from memory.setting where name = 'blob_quota_bytes'`)
  }
  const attached = await attach('a.md')
  assert.deepEqual([attached.status, JSON.parse(attached.text).stored], [201, 'db'], attached.text)
  assert.deepEqual(stateOf(main, sha), { state: 'stored', stored: 'db', size: body.length, inline: true })

  const p = personOn('clyde'), t = await bed.agent(p), bytes = randomBytes(2400), up = await bed.put(t, bytes, 'application/zip')
  assert.equal((await t.send('remember', note(`i ${nonce()}`, [{ name: 'i.zip', sha256: up.sha }]))).error, false)
  await bed.settled(p)
  const whole = (await bed.exported(p)).rows.blob[0]
  memory.storage!.objects.delete(`${p.id}/${up.sha}`)
  lose(p, up.sha)
  const empty = (await bed.exported(p)).rows.blob[0], use = async () => (await bed.me(p, 'GET', '/me/files')).data.stored_bytes
  assert.deepEqual([empty.state, empty.content], ['missing', null])
  const load = async (row: unknown) => assert.equal((await bed.call('POST', '/api/v1/import', { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson' }, JSON.stringify({ table: 'blob', row }))).status, 200)
  await load({ ...whole, content: null })
  assert.equal(stateOf(p, up.sha).state, 'missing', 'a row without bytes fills in nothing')
  exec(`delete from storage.objects where bucket_id = 'memory-blobs' and name like '%${p.id}%'; select memory.sample_usage()`)
  assert.equal(sql(`select count(*)::int as n from memory.usage where owner_id = '${p.id}' and kind = 'storage_gb_hours'`)[0].n, 0, 'a lost file is not metered')
  await load(whole)
  assert.equal(stateOf(p, up.sha).state, 'stored')
  assert.equal(await use(), 2400)
  assert.equal((await raw('GET', LINK.exec((await t.send('get_blob', { sha256: up.sha })).text)![1])).body.compare(bytes), 0)
  exec(`delete from memory.entry_blob where owner_id = '${p.id}'; delete from memory.blob where owner_id = '${p.id}'`)
  await load(empty)
  assert.equal(stateOf(p, up.sha).state, 'missing')
  assert.equal(await use(), 0)
})

test('an import fills in a missing file only for the account whose bytes came, and takes a line sent twice once', { skip: SKIP }, async () => {
  const load = async (rows: unknown[]) => {
    const r = await bed.call('POST', '/api/v1/import', { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson' }, rows.map((row) => JSON.stringify({ table: 'blob', row })).join('\n'))
    assert.equal(r.status, 200, r.text)
    return JSON.parse(r.text).imported.blob
  }
  const line = (o: { id: string }, bytes: Buffer, whole: boolean) => ({ owner_id: o.id, sha256: sha256(bytes), media_type: 'application/zip', size: bytes.length,
    content: whole ? { base64: bytes.toString('base64') } : null, stored: 'storage', state: whole ? 'stored' : 'missing' })
  const a = personOn('clyde'), b = personOn('clyde'), bytes = randomBytes(1300), sha = sha256(bytes)
  await load([line(a, bytes, false), line(b, bytes, false)])
  assert.deepEqual([stateOf(a, sha).state, stateOf(b, sha).state], ['missing', 'missing'])
  await load([line(a, bytes, true), line(b, bytes, false)])
  assert.deepEqual([stateOf(a, sha).state, stateOf(b, sha).state], ['stored', 'missing'])
  const twice = randomBytes(1100)
  assert.equal(await load([line(b, twice, false), line(b, twice, true), line(b, twice, true), line(b, bytes, false), line(b, bytes, true)]), 2)
  assert.deepEqual([stateOf(b, sha256(twice)).state, stateOf(b, sha).state], ['stored', 'stored'])
  assert.equal(memory.storage!.objects.get(`${b.id}/${sha256(twice)}`)?.bytes.compare(twice), 0)
})

test('an account\'s own storage limit beats the memory-wide one, and no refusal names a setting', { skip: SKIP }, async () => {
  const free = personOn('partner'), own = personOn('owner'), plain = personOn('owner')
  exec(`select memory.set_account_override('${free.id}', p_unlimited_storage => true), memory.set_account_override('${own.id}', p_blob_bytes_total => 5000)`)
  exec(`insert into memory.setting (name, value) values ('blob_quota_bytes', '1000') on conflict (name) do update set value = '1000'`)
  try {
    await new Promise((r) => setTimeout(r, 300))
    const ask = async (o: typeof free, size: number) => (await bed.agent(o)).send('upload_blob', { sha256: sha256(nonce()), size, media_type: 'image/png' })
    assert.equal((await ask(free, mb(2))).error, false)
    assert.equal((await ask(own, 4000)).error, false)
    assert.ok((await ask(own, 4000)).error)
    const refused = await ask(plain, 2000)
    assert.equal(refused.text, 'Not stored: this needs 2000 bytes, and memory holds 0 of the 1000 it may. Delete files you no longer need, then try again.')
    const inline = await (await bed.agent(plain)).send('remember', note(`q ${nonce()}`, [{ name: 'a.md', text: text(3000) }]))
    assert.ok(inline.error && !inline.text.includes('blob_quota_bytes'), inline.text)
  } finally {
    exec(`delete from memory.setting where name = 'blob_quota_bytes'`)
  }
})

test('service_role stays out of schema memory', { skip: SKIP }, () => {
  const [role] = sql(`select has_schema_privilege('service_role', 'memory', 'USAGE') as enters,
    has_function_privilege('service_role', 'memory.set_account_override(uuid, bigint, bigint, bigint, boolean, boolean, boolean, integer, integer, integer, bigint, integer, text)', 'EXECUTE') as sets`)
  assert.deepEqual(role, { enters: false, sets: false })
  assert.throws(() => exec(`begin; set local role service_role; select memory.set_account_override('${personOn('partner').id}', p_unlimited_storage => true); commit;`), /permission denied for schema memory/)
})

test('an import stops reading at 24 MiB, in bytes, with or without a length', { skip: SKIP }, async () => {
  const send = (chunks: Buffer[], length?: number) => new Promise<{ status: number; sent: number }>((resolve, reject) => {
    let sent = 0
    const req = http.request(`${memory.url}/api/v1/import`, { method: 'POST', headers: { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson',
      ...(length === undefined ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(length) }) } }, (res) => {
      res.resume()
      res.on('end', () => {
        resolve({ status: res.statusCode!, sent })
        req.destroy()
      })
    })
    req.on('error', (e) => sent === chunks.length ? reject(e) : undefined)
    const next = () => {
      if (req.destroyed || sent === chunks.length) return void (sent === chunks.length && req.end())
      req.write(chunks[sent++], next)
    }
    next()
  })
  const MIB = 1024 * 1024, line = (value: string) => Buffer.from(JSON.stringify({ table: 'setting', row: { name: `import-${nonce()}`, value } }) + '\n')
  const wide = line('水'.repeat(300_000)), over = Array.from({ length: 30 }, () => wide)
  assert.ok(over.reduce((n, c) => n + c.length, 0) > 24 * MIB && over.reduce((n, c) => n + c.toString().length, 0) < 24 * MIB, 'over in bytes, under in characters')
  assert.equal((await send(over)).status, 413)
  assert.equal((await send([Buffer.alloc(1024, 0x20)], 25 * MIB)).status, 413)
  const split = line('水'.repeat(50_000)), name = JSON.parse(split.toString()).row.name
  assert.equal((await send([split.subarray(0, 1001), split.subarray(1001, 2003), split.subarray(2003)])).status, 200)
  assert.equal(sql(`select value = repeat('水', 50000) as same from memory.setting where name = '${name}'`)[0].same, true, 'a character cut between chunks is whole')
})

test('a file whose move is still waiting is read from its checked copy', { skip: SKIP }, async () => {
  const o = personOn('clyde'), s = await bed.agent(o), md = Buffer.from(text(mb(1)))
  const png = await bed.put(s, PNG, 'image/png'), doc = await bed.put(s, md, 'text/markdown')
  memory.storage!.mode.onMove = (_from, to) => {
    if (!to.startsWith('verified/')) memory.storage!.mode.movesBeforeFailure = 0
  }
  assert.equal((await s.send('remember', note(`pend ${nonce()}`, [{ name: 'p.png', sha256: png.sha }, { name: 'd.md', sha256: doc.sha }]))).error, false)
  await new Promise((r) => setTimeout(r, 300))
  const keys = sql(`select staging_key from memory.blob where owner_id = '${o.id}' and state = 'pending'`).map((r) => r.staging_key as string)
  assert.equal(keys.length, 2)
  assert.ok(keys.every((k) => k.startsWith(`verified/${o.id}/`)))
  memory.storage!.mode = { movesBeforeFailure: 0 }
  assert.ok((await s.send('get_blob', { sha256: doc.sha })).text.includes('The harbor crew'))
  const link = await bed.call('GET', `/blobs/${png.sha}`, bearer(o.token))
  assert.equal(link.status, 302)
  assert.ok(String(link.headers.location).includes('/verified/'))
  assert.equal((await raw('GET', String(link.headers.location))).body.compare(PNG), 0)
  assert.ok((await bed.exported(o)).rows.blob.every((b) => b.content))
  const entry = sql(`select entry_id from memory.entry_blob where owner_id = '${o.id}' limit 1`)[0].entry_id
  assert.equal((await bed.me(o, 'DELETE', `/me/entries/${entry}`)).status, 200)
  memory.storage!.mode = {}
  await bed.cron('/redact/sweep?sync=1')
  assert.deepEqual(objectsOf(o), [], 'a deleted file leaves no checked copy')
})

test('a Partner pass holds 5 GB and can be raised, by its owner alone', { skip: SKIP }, async () => {
  const o = personOn('partner'), s = await bed.agent(o), other = personOn('clyde')
  fill(o, 5_000_000_000 - 1000)
  const ask = () => s.send('upload_blob', { sha256: sha256(nonce()), size: mb(2), media_type: 'image/png' })
  const full = await ask()
  assert.ok(full.error)
  assert.ok(full.text.includes('Your Partner pass includes 5 GB by default and can be raised — message us for a custom override, or store files 15 MB and up in Google Drive, S3 or R2 and save the link.'), full.text)
  for (const token of [o.signIn(), o.token, other.signIn(), other.token, memory.token, memory.adminToken, memory.runtimeToken, memory.cronSecret]) {
    for (const [method, body] of [['GET', undefined], ['POST', { owner_id: o.id, unlimited_storage: true }]] as const) assert.equal((await bed.admin(method, token, body)).status, 403)
  }
  assert.equal((await bed.admin('GET', 'nobody')).status, 401)
  assert.equal(sql(`select count(*)::int as n from memory.account_limit_override where owner_id = '${o.id}'`)[0].n, 0)
  const set = (body: Record<string, unknown>) => bed.admin('POST', wenSignIn(), { owner_id: o.id, ...body })
  const raised = await set({ blob_bytes_total: 20_000_000_000, reason: 'A design partner with big exports.' })
  assert.equal(raised.status, 200, raised.text)
  assert.equal(JSON.parse(raised.text).effective.blob_bytes_total, 20_000_000_000)
  assert.equal((await ask()).error, false)
  const mine = (await bed.me(o, 'GET', '/me')).data
  assert.equal(mine.limits.blob_bytes_total, 20_000_000_000)
  assert.equal(mine.limits.egress_bytes_month, 10_000_000_000, 'what is not overridden stays the plan\'s')
  await set({ unlimited_storage: true, unlimited_egress: true, max_file_bytes: 40_000_000, allow_binary_blobs: false, entries_total: 1, recalls_month: 2, writes_month: 3, ai_tokens_month: 4, computers_max: 5 })
  assert.deepEqual((await bed.me(o, 'GET', '/me')).data.limits, { blob_bytes_total: null, egress_bytes_month: null, max_file_bytes: 40_000_000, allow_binary_blobs: false,
    entries_total: 1, recalls_month: 2, writes_month: 3, ai_tokens_month: 4, computers_max: 5 })
  assert.match((await ask()).text, /stores Markdown and text files only/)
  assert.equal((await s.send('upload_blob', { sha256: sha256(nonce()), size: mb(30), media_type: 'text/plain' })).error, false)
  const list = JSON.parse((await bed.admin('GET', wenSignIn())).text).overrides
  assert.equal(list[0].owner_id, o.id)
  for (const [body, status] of [[{ owner_id: randomUUID() }, 404], [{ blob_bytes_total: -1 }, 400], [{ nope: 1 }, 400], [{ recalls_month: 3_000_000_000 }, 400], [{ max_file_bytes: 0 }, 400]] as const) {
    assert.equal((await set(body)).status, status, JSON.stringify(body))
  }
  assert.equal(sql(`select count(*)::int as n from memory.admin_audit where action = 'account.override' and target = 'owner:${o.id}'`)[0].n, 2)
})

test('an override opens files on a Free account, and a tenant can\'t write one', { skip: SKIP }, async () => {
  const o = personOn('free'), s = await bed.agent(o)
  exec(`select memory.set_account_override('${o.id}', p_blob_bytes_total => 50000000, p_egress_bytes_month => 1000000)`)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal((await s.send('remember', note(`free ${nonce()}`, [{ name: 'a.md', text: 'hello' }]))).error, false)
  const { asTenant } = await import('./server.ts')
  for (const statement of [`insert into memory.account_limit_override (owner_id, unlimited_storage) values ('${o.id}', true)`, `update memory.account_limit_override set unlimited_storage = true`,
    `delete from memory.account_limit_override`, `select memory.set_account_override('${o.id}', p_unlimited_storage => true)`, `select memory.queue_orphan_objects()`]) {
    assert.equal((asTenant(o.id, statement) as { code?: string }).code, '42501', statement)
  }
  assert.equal((await bed.me(o, 'DELETE', '/me')).status, 200)
  assert.equal(sql(`select count(*)::int as n from memory.account_limit_override where owner_id = '${o.id}'`)[0].n, 0)
})

test('get_blob list and the Files page show use and the biggest files, and deleting one frees it everywhere', { skip: SKIP }, async () => {
  const o = personOn('clyde'), s = await bed.agent(o, `lister-${nonce()}`), b = await bed.agent(o)
  const shot = await bed.put(s, PNG, 'image/png')
  const saved = await s.send('remember', note(`pic ${nonce()}`, [{ name: 'p.png', sha256: shot.sha }, { name: 'small.md', text: 'tiny' }]))
  const hidden = await s.send('remember', { ...note(`private ${nonce()}`, [{ name: 'hidden.md', text: text(3000) }]), sensitivity: 'private' })
  assert.equal(hidden.error, false)
  assert.match((await s.send('post_message', { to: b.name, body: 'the picture', artifacts: [{ name: 'p2.png', sha256: shot.sha }] })).text, /^Posted/)
  const listed = await s.send('get_blob', { list: true })
  assert.match(listed.text, /^Files: [\d.]+ KB of 5 GB\. Downloads this month: 0 bytes of 10 GB\./)
  assert.ok(listed.text.includes(`p.png (4 KB): ${shot.sha}, on note ${idOf(saved.text)}, message #`), listed.text)
  assert.ok(!listed.text.includes('hidden.md'))
  const page = (await bed.me(o, 'GET', '/me/files')).data
  assert.equal(page.files[0].sha256, shot.sha)
  assert.deepEqual([page.files[0].notes.length, page.files[0].messages.length], [1, 1])
  assert.equal((await bed.me(personOn('clyde'), 'DELETE', `/me/files/${shot.sha}`)).status, 404)
  const before = held(o), gone = await bed.me(o, 'DELETE', `/me/files/${shot.sha}`)
  assert.deepEqual([gone.status, gone.data.notes, gone.data.messages], [200, 1, 1], gone.text)
  assert.equal(held(o), before - PNG.length)
  assert.match((await s.send('get_blob', { sha256: shot.sha })).text, /^No blob/)
  await bed.settled(o)
  await bed.cron('/redact/sweep?sync=1')
  assert.ok(!objectsOf(o).some((k) => k.endsWith(shot.sha)))
})

test('objects nothing names go after a day, cited and archived ones stay, and a missing object deletes no row', { skip: SKIP }, async () => {
  const o = personOn('clyde'), s = await bed.agent(o), day = 25 * 3_600_000
  const kept = await bed.put(s, PNG, 'image/png')
  await s.send('remember', note(`kept ${nonce()}`, [{ name: 'k.png', sha256: kept.sha }]))
  await bed.settled(o)
  fill(o, 1000)
  const lost = sha256(nonce()), young = sha256(nonce()), cold = sha256(nonce())
  const known = (name: string, age: number, type = 'image/png') => {
    memory.storage!.put(name, randomBytes(10), { createdAt: Date.now() - age, contentType: type })
    exec(`delete from storage.objects where bucket_id = 'memory-blobs' and name = '${name}'; insert into storage.objects (bucket_id, name, created_at, metadata) values ('memory-blobs', '${name}', now() - interval '${age / 1000} seconds', '{"mimetype":"${type}"}')`)
  }
  known(`${o.id}/${lost}`, day)
  known(`${o.id}/${young}`, 1000)
  known(`${o.id}/${cold}`, day, 'application/x-clyde-cold-archive')
  known(`${o.id}/${kept.sha}`, day)
  memory.storage!.put(`${o.id}/${kept.sha}`, PNG, { createdAt: Date.now() - day })
  memory.storage!.put(`verified/${o.id}/${randomUUID()}`, PNG, { createdAt: Date.now() - day })
  exec(`update memory.blob set created_at = now() - interval '2 days' where owner_id = '${o.id}'`)
  const swept = await bed.cron('/blobs/sweep?sync=1')
  assert.ok(swept.objects.orphans >= 1 && swept.objects.missing >= 1, JSON.stringify(swept))
  await bed.cron('/redact/sweep?sync=1')
  assert.deepEqual(objectsOf(o).sort(), [young, cold, kept.sha].map((sha) => `${o.id}/${sha}`).sort())
  assert.equal(sql(`select count(*)::int as n from memory.blob where owner_id = '${o.id}'`)[0].n, 2)
})
