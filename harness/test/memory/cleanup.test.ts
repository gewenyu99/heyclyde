/** Tier 3: what the seven controls of amnestics.test.ts leave out: files in Storage, the owner's own requests, batches given up on, and that
 * Postgres and the server mask alike. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { bearer, idOf, nonce, sha256, upload } from './bed.ts'
import { bedOf, lit, newOwner, secretWord, type Owner } from './cleanup-bed.ts'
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

const count = (statement: string) => Number(sql(`select count(*)::int as n from ${statement}`)[0].n)
const LONG = 'The harbor crew checks the ropes on every boat at dawn. '
const big = (word: string) => Buffer.from(`${LONG.repeat(6000)}The word is ${word}.\n${randomBytes(8).toString('hex')}\n`)
async function save(s: Awaited<ReturnType<typeof bed.open>>, payload: Record<string, unknown>) {
  const r = await s.send('remember', { pattern: 'observations', evidence: 'Tier 3 made it.', ...payload })
  assert.ok(!r.error, r.text)
  return idOf(r.text)
}
async function settle(o: Owner, body: Record<string, unknown>) {
  const asked = await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', ...body })
  assert.equal(asked.status, 200, asked.text)
  const done = await bed.me(o, 'POST', `/me/cleanup/${asked.data.id}/confirm`, { expected_chain_hash: asked.data.chain_hash })
  assert.equal(done.status, 200, done.text)
  return { asked: asked.data, done: done.data }
}

test('Postgres masks and hashes text as the server does', { skip: SKIP }, () => {
  const cases: [string, string[], string][] = [
    ['the blue door code', ['blue door', 'door code'], 'the [redacted]'], ['aaaa', ['aa'], '[redacted]'], ['a [redacted] b', ['redacted'], 'a [[redacted]] b'],
    ['nothing here', ['Nothing'], 'nothing here'], ['仓库里有青花瓷两箱', ['青花瓷'], '仓库里有[redacted]两箱'], ['The code is hunt…', ['hunter2'], 'The code is [redacted]…'],
    ['100% _of_ \\ it', ['% _'], '100[redacted]of_ \\ it'],
  ]
  for (const [text, spans, want] of cases) {
    assert.equal(sql(`select memory.mask_layers(${lit(text)}, ${lit(JSON.stringify([{ spans, all: false }]))}) as t`)[0].t, want, text)
  }
  // Layers: what an earlier mask hides, a later one of an agent can't feel for, and the owner's takes every match. masks_test.ts has the same cases.
  for (const all of [false, true]) {
    const layers = [{ spans: ['hunter2'], all: false }, { spans: ['is hun', 'on it'], all }], text = 'The code is hunter2 on it'
    const want = all ? 'The code [redacted] [redacted]' : 'The code is [redacted] [redacted]'
    assert.equal(sql(`select memory.mask_layers(${lit(text)}, ${lit(JSON.stringify(layers))}) as t`)[0].t, want)
  }
  assert.equal(sql(`select memory.entry_content_sha256('a', null, 'c', 'd') as h`)[0].h, sha256('a\x1f\x1fc\x1fd'))
})

test('a masked file in Storage is hidden until its copy is made, and the copy goes when the mask does', { skip: SKIP }, async () => {
  const o = newOwner('f1'), s = await bed.open(o, { name: `f1-${nonce()}` }), word = secretWord()
  const { sha } = await upload(s.send, big(word), 'text/plain')
  const id = await save(s, { title: 'Rope inspection log for the whole harbor crew', body: 'The log is attached.', artifacts: [{ name: 'log.txt', sha256: sha }] })
  const readable = async (x: string) => bed.call('GET', `/blobs/${x}`, bearer(o.token))
  assert.equal((await readable(sha)).status, 302)
  memory.storage!.mode.status = 500
  const masked = await s.send('amnestics', { ids: [id], spans: [word] })
  assert.ok(!masked.error, masked.text)
  assert.match(masked.text, /1 larger file is hidden/)
  assert.equal((await readable(sha)).status, 404, 'the original is gone at once')
  await bed.cron('/redact/sweep?sync=1')
  const copy = () => sql(`select stored, masked_sha256 as sha from memory.entry_agent_blob where owner_id = '${o.id}'`)[0]
  assert.equal(copy().stored, 'pending', 'while Storage is down nothing is shown')
  delete memory.storage!.mode.status
  await bed.cron('/redact/sweep?sync=1')
  const made = copy()
  assert.equal(made.stored, 'storage')
  const object = memory.storage!.objects.get(`${o.id}/${made.sha}`)
  assert.ok(object && object.bytes.includes('[redacted]') && !object.bytes.includes(word))
  assert.equal((await readable(made.sha)).status, 302)
  assert.equal((await readable(sha)).status, 404)
  assert.ok((await s.send('get_entry', { id })).text.includes(made.sha), 'get_entry names the copy')
  assert.equal(count(`memory.blob where owner_id = '${o.id}' and sha256 = '${made.sha}'`), 0, 'the copy is no blob of the owner\'s, so it counts for no quota')

  const [mask] = (await bed.me(o, 'GET', '/me/amnestics')).data.masks
  assert.equal((await bed.me(o, 'POST', `/me/amnestics/${mask.id}/revert`)).status, 200)
  assert.equal((await readable(sha)).status, 302)
  await bed.cron('/redact/sweep?sync=1')
  assert.ok(!memory.storage!.objects.has(`${o.id}/${made.sha}`), 'the copy is deleted')
  assert.ok(memory.storage!.objects.has(`${o.id}/${sha}`), 'the original is not')
})

test('a redact of words scrubs files in Storage and the ones a quest holds, and agents never see them half done', { skip: SKIP }, async () => {
  const o = newOwner('f2'), s = await bed.open(o, { name: `f2-${nonce()}` }), word = secretWord()
  const { sha } = await upload(s.send, big(word), 'text/plain')
  const id = await save(s, { title: 'Rope inspection log for the second harbor crew', body: `The log is attached, and ${word} opens it.`, artifacts: [{ name: 'log.txt', sha256: sha }] })
  const quest = await s.send('post_quest', { title: 'Read the log', brief: `${LONG.repeat(12)}Use ${word}.`, done_when: 'It is read.', artifacts: [{ name: 'log.txt', sha256: sha }] })
  assert.ok(!quest.error, quest.text)
  // A mask on other words of the same file must not bring the raw file back while the redact is under way.
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: ['ropes on every'], fields: ['artifacts'] })).error)
  const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: [word] })
  assert.equal(asked.entries[0].matches, 1)
  assert.equal((await bed.call('GET', `/blobs/${sha}`, bearer(o.token))).status, 404)
  const midway = await bed.exported(o)
  assert.equal(midway.rows.blob.find((b) => b.sha256 === sha)?.content, null, 'an export made meanwhile leaves the file out')
  assert.ok(!midway.text.includes(word))
  assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
  assert.deepEqual(bed.hits(o.id, word), [])
  const files = sql(`select sha256 from memory.entry_blob where owner_id = '${o.id}' and entry_id = '${id}' union select sha256 from memory.quest_blob where owner_id = '${o.id}' and name = 'log.txt'`)
  assert.equal(files.length, 1, 'the note and the quest hold the same scrubbed file')
  assert.ok(memory.storage!.objects.get(`${o.id}/${files[0].sha256}`)!.bytes.includes('The word is [redacted].'))
})

test('an erase confirmed while Storage is down reads the file later, and still finds what quotes it', { skip: SKIP }, async () => {
  const o = newOwner('f3'), s = await bed.open(o, { name: `f3-${nonce()}` }), word = secretWord()
  const line = `the harbor master keeps the ${word} ledger behind the third shelf`
  const { sha } = await upload(s.send, Buffer.from(`${LONG.repeat(6000)}Note that ${line}.\n`), 'text/plain')
  const id = await save(s, { title: 'Ledger places for the crew of the harbor', body: 'The list is attached.', artifacts: [{ name: 'ledger.txt', sha256: sha }] })
  assert.ok(!(await s.send('post_message', { to: 'claude', body: `I read that ${line}, so look there.` })).error)
  assert.ok(!(await s.send('post_message', { to: 'claude', body: 'The ledger places changed.' })).error)
  const state = () => sql(`select state from memory.redact_job where owner_id = '${o.id}'`)[0].state
  memory.storage!.mode.status = 500
  const { asked } = await settle(o, { mode: 'entry', ids: [id] })
  assert.equal(asked.counts.files_not_searched, 1, 'the owner is told')
  assert.match((await s.send('get_entry', { id })).text, /^No entry/)
  await bed.cron('/redact/sweep?sync=1')
  assert.equal(state(), 'running')
  assert.ok(memory.storage!.objects.has(`${o.id}/${sha}`), 'the file waits to be read')
  delete memory.storage!.mode.status
  assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
  assert.deepEqual(bed.hits(o.id, word), [])
  assert.deepEqual(sql(`select body from memory.message where owner_id = '${o.id}' order by id`).map((r) => r.body), ['[redacted]', 'The ledger places changed.'])
  assert.ok(!memory.storage!.objects.has(`${o.id}/${sha}`))
})

test('the owner masks private and approved notes, cancels a request, and an old one ends by itself', { skip: SKIP }, async () => {
  const o = newOwner('w1'), s = await bed.open(o, { name: `w1-${nonce()}` })
  const id = await save(s, { title: 'Lighthouse lamp schedule for the winter nights', body: 'The lamp burns from six to seven.' })
  exec(`update memory.entry set authority = 'approved', sensitivity = 'private' where owner_id = '${o.id}' and id = '${id}'`)
  const masked = await bed.me(o, 'POST', '/me/amnestics', { ids: [id], spans: ['The lamp burns from six to seven'] })
  assert.equal(masked.status, 200, masked.text)
  assert.equal(sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body, '[redacted].')
  for (const kind of ['forget', 'redact']) {
    const body = { kind, ...(kind === 'redact' ? { mode: 'entry' } : {}), ids: [id] }
    const first = (await bed.me(o, 'POST', '/me/cleanup', body)).data
    assert.equal((await bed.me(o, 'POST', '/me/cleanup', body)).data.id, first.id, 'asked twice, it is the same request')
    assert.equal((await bed.me(o, 'POST', `/me/cleanup/${first.id}/cancel`)).status, 200)
    const second = (await bed.me(o, 'POST', '/me/cleanup', body)).data
    assert.notEqual(second.id, first.id)
    assert.equal((await bed.me(o, 'POST', `/me/cleanup/${first.id}/confirm`, { expected_chain_hash: first.chain_hash })).status, 409)
    const [table, key] = kind === 'forget' ? ['cleanup_request', 'request_id'] : ['redact_job', 'job_id']
    exec(`update memory.${table} set expires_at = now() - interval '1 minute' where ${key} = '${second.id}'`)
    assert.equal((await bed.me(o, 'POST', `/me/cleanup/${second.id}/confirm`, { expected_chain_hash: second.chain_hash })).status, 409)
    await bed.cron('/redact/sweep?sync=1')
    assert.deepEqual(sql(`select state, target_ids_temp is null as gone from memory.${table} where ${key} in ('${first.id}', '${second.id}')`),
      [{ state: 'canceled', gone: true }, { state: 'canceled', gone: true }])
  }
  // What changed after it was shown isn't what was confirmed.
  const shown = (await bed.me(o, 'POST', '/me/cleanup', { kind: 'forget', ids: [id] })).data
  exec(`update memory.entry set body = 'Changed since.' where owner_id = '${o.id}' and id = '${id}'`)
  assert.equal((await bed.me(o, 'POST', `/me/cleanup/${shown.id}/confirm`, { expected_chain_hash: shown.chain_hash })).status, 409)
  assert.equal(count(`memory.forgotten_entry where owner_id = '${o.id}'`), 0)
  // Another owner's request is no request.
  assert.equal((await bed.me(newOwner('w2'), 'GET', `/me/cleanup/${shown.id}`)).status, 404)
  assert.ok([401, 403].includes((await bed.call('POST', '/redact/sweep?sync=1', bearer(o.token))).status), 'only cron sweeps')
})

test('a batch nobody can read stops a redact until the owner gives it up', { skip: SKIP }, async () => {
  const o = newOwner('q1'), s = await bed.open(o, { name: `q1-${nonce()}` })
  const id = await save(s, { title: 'Tide table for the inner harbor', body: 'High tide is at noon.' })
  const { asked } = await settle(o, { mode: 'entry', ids: [id] })
  const broken = bed.coldBatch(o.id, [], '{"id": "half\n')
  assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'needs_attention')
  assert.equal((await bed.me(o, 'POST', `/me/cleanup/${asked.id}/retry`, { quarantine: ['f'.repeat(64)] })).status, 400, 'only a batch that failed')
  assert.equal((await bed.me(o, 'POST', `/me/cleanup/${asked.id}/retry`, { quarantine: [broken] })).status, 200)
  assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
  assert.ok(!memory.storage!.objects.has(`${o.id}/${broken}`))
})

test('two requests at once: a mask waits out a redact, and a second redact of the same note is refused', { skip: SKIP }, async () => {
  const o = newOwner('r1'), s = await bed.open(o, { name: `r1-${nonce()}` })
  const id = await save(s, { title: 'Anchor chain lengths for every boat in the harbor', body: 'The longest chain is ninety meters and the shortest is twelve.' })
  const one = (await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', mode: 'spans', ids: [id], spans: ['ninety'] })).data
  const two = (await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', mode: 'spans', ids: [id], spans: ['twelve'] })).data
  const [a, b] = await Promise.all([one, two].map((r) => bed.me(o, 'POST', `/me/cleanup/${r.id}/confirm`, { expected_chain_hash: r.chain_hash })))
  assert.deepEqual([a.status, b.status].sort(), [200, 409], `${a.text} ${b.text}`)
  const mask = await s.send('amnestics', { ids: [id], spans: ['longest chain'] })
  assert.ok(mask.error && mask.text.startsWith('redact_in_progress'), mask.text)
  assert.equal((await bed.me(o, 'POST', '/me/amnestics', { ids: [id], spans: ['longest chain'] })).status, 409)
  assert.equal(await bed.sweepUntil(o, a.status === 200 ? one.id : two.id, ['completed', 'needs_attention']), 'completed')
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: ['longest chain'] })).error)
})
