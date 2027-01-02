/** Tier 3: what the seven controls of amnestics.test.ts leave out: files in Storage, the owner's own requests, batches given up on, and that
 * Postgres and the server mask alike. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { bearer, idOf, nonce, sha256, upload } from './bed.ts'
import { bedOf, lit, newOwner, secretWord, type Owner } from './cleanup-bed.ts'
import { apply, exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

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

test('a longer scrub preserves a shorter mask across fields and attachments', { skip: SKIP }, async () => {
  const o = newOwner('fruit'), s = await bed.open(o, { name: `fruit-${nonce()}` })
  const id = await save(s, { title: 'Tea supplier', body: 'Tea from the orchard is served outside.', evidence: 'orchard fruit and lemons',
    artifacts: [{ name: 'tea.txt', text: 'The orchard opens at noon.' }] })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: ['orchard'] })).error)
  await settle(o, { mode: 'spans', ids: [id], spans: ['orchard fruit'] })
  const [live] = sql(`select body, evidence from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)
  assert.equal(live.body, 'Tea from the [redacted] is served outside.')
  assert.equal(live.evidence, '[redacted] and lemons')
})

test('a mask still needed only in a text attachment survives a longer scrub', { skip: SKIP }, async () => {
  const o = newOwner('grove'), s = await bed.open(o, { name: `grove-${nonce()}` })
  const id = await save(s, { title: 'Opening times', body: 'Read the schedule.', evidence: 'orchard fruit and lemons',
    artifacts: [{ name: 'schedule.md', text: 'The orchard opens at noon.' }] })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: ['orchard'] })).error)
  await settle(o, { mode: 'spans', ids: [id], spans: ['orchard fruit'] })
  const [file] = sql(`select masked_sha256 from memory.entry_agent_blob where owner_id = '${o.id}' and entry_id = '${id}'`)
  assert.ok(file?.masked_sha256)
  const shown = await s.send('get_blob', { sha256: file.masked_sha256 })
  assert.match(shown.text, /The \[redacted\] opens at noon/)
  assert.doesNotMatch(shown.text, /orchard/)
})

test('ten masks splitting into thirty pieces cannot block a permanent scrub', { skip: SKIP }, async () => {
  const o = newOwner('split'), s = await bed.open(o, { name: `split-${nonce()}` })
  const spans = Array.from({ length: 10 }, (_, i) => `left${i} split middle${i} split right${i}`)
  const id = await save(s, { title: 'Dock log', body: spans.join(' . ') + LONG.repeat(18), long: true })
  const result = await s.send('amnestics', { ids: [id], spans })
  assert.ok(!result.error, result.text)
  const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: ['split'] })
  assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
  const visible = () => sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body
  const raw = sql(`select body from memory.entry where owner_id = '${o.id}' and id = '${id}'`)[0].body
  assert.doesNotMatch(visible(), /left|middle|right|split/)
  assert.doesNotMatch(raw, /split/)
  const rows = (await bed.me(o, 'GET', '/me/amnestics')).data.masks
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal((await bed.me(o, 'POST', `/me/amnestics/${row.id}/revert`)).status, 200)
    assert.equal(visible(), raw)
    assert.equal(count(`memory.amnestic_mask where owner_id = '${o.id}' and reverted_at is null`), 0)
  }
})

test('scrubbing a masked surname keeps short names hidden', { skip: SKIP }, async () => {
  for (const [name, erase, left] of [['Bob Smith', 'Smith', 'Bob'], ['李小龙', '小龙', '李']]) {
    const o = newOwner('dock'), s = await bed.open(o, { name: `dock-${nonce()}` })
    const id = await save(s, { title: 'Dock log', body: `Call ${name}. ${LONG}` })
    assert.ok(!(await s.send('amnestics', { ids: [id], spans: [name] })).error)
    await settle(o, { mode: 'spans', ids: [id], spans: [erase] })
    assert.ok(!sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body.includes(left))
  }
})

test('a project mask survives when only its member still needs it', { skip: SKIP }, async () => {
  const o = newOwner('farm'), s = await bed.open(o, { name: `farm-${nonce()}` })
  const project = await save(s, { pattern: 'projects', title: 'Farm', body: LONG, project_slug: 'orchard-fruit' })
  const id = await save(s, { title: 'Member', body: LONG, project, project_slug: 'old-orchard' })
  assert.equal((await bed.me(o, 'POST', '/me/amnestics', { ids: [project], fields: ['project_slug'], spans: ['orchard'] })).status, 200)
  await settle(o, { mode: 'spans', ids: [project], spans: ['orchard-fruit'] })
  assert.doesNotMatch(sql(`select project_slug from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].project_slug, /orchard/)
})

for (const read of [false, true]) test(`a Storage file shrinking ${read ? 'after' : 'before'} first read keeps the active mask`, { skip: SKIP }, async () => {
  const o = newOwner('gate'), s = await bed.open(o, { name: `gate-${nonce()}` })
  const filler = LONG.repeat(7).trim(), code = 'the gate opens at sunrise near the dock'
  const bytes = Buffer.from((code + '\n').repeat(10000) + (filler + '\n').repeat(2200))
  const { sha } = await upload(s.send, bytes, 'text/plain')
  const id = await save(s, { title: 'Gate notes', body: LONG, artifacts: [{ name: 'gate.txt', sha256: sha }] })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: [code] })).error)
  if (read) await bed.cron('/redact/sweep?sync=1')
  const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: [filler] })
  assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
  await bed.cron('/redact/sweep?sync=1')
  const [file] = sql(`select masked_sha256 from memory.entry_agent_blob where owner_id = '${o.id}' and entry_id = '${id}'`)
  const copy = memory.storage!.objects.get(`${o.id}/${file?.masked_sha256}`)
  assert.ok(copy?.bytes.includes('[redacted]'))
  assert.ok(!copy.bytes.includes(code))
})

test('an unrelated scrub cannot admit an oversized Storage mask', { skip: SKIP }, async () => {
  for (const read of [false, true]) {
    const o = newOwner('cap'), s = await bed.open(o, { name: `cap-${nonce()}` })
    const line = 'The harbor lights are on at noon'
    const { sha } = await upload(s.send, Buffer.from((line + '\n').repeat(10000)), 'text/plain')
    const id = await save(s, { title: 'Schedule', body: LONG, artifacts: [{ name: 'times.txt', sha256: sha }] })
    assert.ok(!(await s.send('amnestics', { ids: [id], spans: [line] })).error)
    if (read) await bed.cron('/redact/sweep?sync=1')
    const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: ['ropes'] })
    assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
    await bed.cron('/redact/sweep?sync=1')
    assert.equal((await bed.call('GET', `/blobs/${sha}`, bearer(o.token))).status, 302)
  }
})

test('short mask remnants apply only beside the scrub marker', { skip: SKIP }, async () => {
  for (const [span, erase] of [["Smith's", ['Smith']], ['Smith. Jones', ['Smith', 'Jones']], ['Smith a', ['Smith']], ['red orchard', ['orchard fruit']], ['tan orchard', ['orchard fruit']]] as const) {
    const o = newOwner('short'), s = await bed.open(o, { name: `short-${nonce()}` })
    const rest = "A small boat. The crew's lamp. A red flag. Another sail."
    const id = await save(s, { title: 'Log', body: `See ${span.endsWith('orchard') ? span + ' fruit' : span}. ${rest}` })
    assert.ok(!(await s.send('amnestics', { ids: [id], spans: [span] })).error)
    await settle(o, { mode: 'spans', ids: [id], spans: erase })
    assert.equal(sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body, `See [redacted]. ${rest}`)
  }
})

test('unread files cannot retain erased words in a mask on a note or its project', { skip: SKIP }, async () => {
  for (const project of [false, true]) {
    const o = newOwner('port'), s = await bed.open(o, { name: `port-${nonce()}` }), word = secretWord()
    const { sha } = await upload(s.send, Buffer.from(LONG.repeat(project ? 40000 : 6000)), 'text/plain')
    const artifacts = [{ name: 'port.txt', sha256: sha }]
    const id = await save(s, { title: 'Harbor', body: `Call Bob ${word}. ${LONG}`, ...(project ? { pattern: 'projects' } : { artifacts }) })
    if (project) await save(s, { title: 'Member', body: LONG, project: id, artifacts })
    assert.ok(!(await s.send('amnestics', { ids: [id], spans: [`Bob ${word}`] })).error)
    if (!project) memory.storage!.objects.delete(`${o.id}/${sha}`)
    const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: [word] })
    assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
    assert.deepEqual(bed.hits(o.id, word), [])
    assert.doesNotMatch(sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body, /Bob/)
  }
})

test('a body scrub preserves the same mask in the title', { skip: SKIP }, async () => {
  const o = newOwner('field'), s = await bed.open(o, {})
  const id = await save(s, { title: 'Call Ivy Meadowbrook about the boat and the long rope', body: LONG + 'Call Ivy Meadowbrook.' })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: ['Ivy Meadowbrook'] })).error)
  await settle(o, { mode: 'spans', ids: [id], fields: ['body'], spans: ['Meadowbrook'] })
  const [row] = sql(`select title, body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)
  assert.doesNotMatch(row.title + row.body, /Ivy|Meadowbrook/)
})

test('a project scrub preserves a mask in the unchanged member body', { skip: SKIP }, async () => {
  const o = newOwner('member'), s = await bed.open(o, { name: `crew-${nonce()}` }), slug = 'walnut-grove'
  const project = await save(s, { pattern: 'projects', title: 'Farm', body: LONG, project_slug: slug })
  const id = await save(s, { title: 'Meeting', project, project_slug: slug, body: LONG + 'Meet at old walnut-grove gate.' })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: ['old walnut-grove gate'] })).error)
  await settle(o, { mode: 'spans', ids: [project], spans: [slug] })
  assert.doesNotMatch(sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body, /walnut/)
})

test('an undone mask leaves no trace of a longer erased phrase', { skip: SKIP }, async () => {
  const o = newOwner('trace'), s = await bed.open(o, {}), word = secretWord()
  const id = await save(s, { title: 'Port', body: LONG + 'Ask for cargo ' + word })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: [word] })).error)
  const [mask] = (await bed.me(o, 'GET', '/me/amnestics')).data.masks
  assert.equal((await bed.me(o, 'POST', `/me/amnestics/${mask.id}/revert`, {})).status, 200)
  const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: ['cargo ' + word] })
  assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
  assert.deepEqual(bed.hits(o.id, word), [])
})

test('undoing one word cannot admit a refused whole line in Storage', { skip: SKIP }, async () => {
  const o = newOwner('line'), s = await bed.open(o, { name: 'one' }), token = nonce() + nonce()
  exec(`insert into memory.device (name, token_sha256, owner_id) values ('reader-${nonce()}', '${sha256(token)}', '${o.id}')`)
  const other = await bed.open({ ...o, token }, { name: 'two' })
  const line = 'the pier opens at sunrise near the old ferry', filler = LONG.repeat(5).trim()
  const { sha } = await upload(s.send, Buffer.from('[redacted]\n' + (line + '\n').repeat(9000) + (filler + '\n').repeat(120)), 'text/plain')
  const id = await save(s, { title: 'Pier', body: LONG, artifacts: [{ name: 'pier.txt', sha256: sha }] })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: ['sunrise'] })).error)
  assert.ok(!(await other.send('amnestics', { ids: [id], spans: [line] })).error)
  await bed.cron('/redact/sweep?sync=1')
  const [file] = sql(`select masked_sha256 from memory.entry_agent_blob where owner_id = '${o.id}' and entry_id = '${id}'`)
  assert.ok(memory.storage!.objects.get(`${o.id}/${file.masked_sha256}`)?.bytes.includes('at [redacted] near'))
  const mask = (await bed.me(o, 'GET', '/me/amnestics')).data.masks.find((m: { spans: string[] }) => m.spans.includes('sunrise'))
  assert.equal((await bed.me(o, 'POST', `/me/amnestics/${mask.id}/revert`, {})).status, 200)
  await bed.cron('/redact/sweep?sync=1')
  assert.equal((await bed.call('GET', `/blobs/${sha}`, bearer(o.token))).status, 302)
  for (const word of [filler, 'ropes']) {
    const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: [word] })
    assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
    await bed.cron('/redact/sweep?sync=1')
    assert.equal(count(`memory.entry_agent_blob where owner_id = '${o.id}'`), 0)
  }
})

for (const [span, word, body, expected] of [
  ['Maple Lee', 'Lee Holdings', 'Maple Lee Holdings arrived.', '[redacted] arrived.'],
  ['李小龙', '龙年', '今天见到李小龙年会。', '今天见到[redacted]会。'],
  ['gate gate', 'gate gate summer', 'gate gate gate summer arrived.', '[redacted] arrived.'],
  ['Sales', 'summer', 'Sales rose. Sale in summer.', '[redacted] rose. Sale in [redacted].'],
  ['harbor north', 'north harbor', 'Ask the north harbor north crew. Go north.', 'Ask the [redacted] crew. Go north.'],
]) test(`a scrub of ${word} only changes the matching part of ${span}`, { skip: SKIP }, async () => {
  const o = newOwner('boundary'), s = await bed.open(o, {})
  const id = await save(s, { title: 'Report', body: LONG + body })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: [span] })).error)
  await settle(o, { mode: 'spans', ids: [id], spans: [word] })
  assert.equal(sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)[0].body, LONG + expected)
})

test('admitted chunks survive file shrinkage and a later body scrub until one undo', { skip: SKIP }, async () => {
  const o = newOwner('chunks'), s = await bed.open(o, { name: 'crew' })
  const spans = Array.from({ length: 10 }, (_, i) => `left${i}q split middle${i}q split right${i}q`)
  const filler = LONG.repeat(7).trim(), line = spans.join(' ') + '\n'
  const { sha } = await upload(s.send, Buffer.from(line.repeat(800) + (filler + '\n').repeat(2200)), 'text/plain')
  const id = await save(s, { title: 'Port', body: 'Visit the lantern.', artifacts: [{ name: 'port.txt', sha256: sha }] })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans })).error)
  const ledger = () => sql(`select admitted_masks, masked_sha256 from memory.entry_agent_blob where owner_id = '${o.id}' and entry_id = '${id}'`)[0]
  await bed.cron('/redact/sweep?sync=1')
  const initial = ledger()
  assert.equal(initial.admitted_masks.length, 1)
  for (let i = 0; i < 2; i++) apply('20270101005000_entry_agent_blob_admitted.sql')
  assert.deepEqual(ledger(), initial)
  for (const word of ['split', filler, 'lantern']) {
    const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: [word] })
    assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
    await bed.cron('/redact/sweep?sync=1')
    const masks = sql(`select id from memory.amnestic_mask where owner_id = '${o.id}' and reverted_at is null order by id`)
    assert.equal(masks.length, 2)
    const row = ledger()
    assert.deepEqual(row.admitted_masks.sort(), masks.map(m => m.id))
    const copy = memory.storage!.objects.get(`${o.id}/${row.masked_sha256}`)
    assert.ok(copy)
    assert.doesNotMatch(copy.bytes.toString(), /left|middle|right/)
  }
  assert.equal((await bed.me(o, 'POST', `/me/amnestics/${initial.admitted_masks[0]}/revert`, {})).status, 200)
  await bed.cron('/redact/sweep?sync=1')
  assert.equal(ledger(), undefined)
})

for (const ownerFirst of [false, true]) test(`owner undo keeps refused file masks out of the ledger, owner first ${ownerFirst}`, { skip: SKIP }, async () => {
  const o = newOwner('refused'), s = await bed.open(o, { name: 'crew' })
  const line = 'the port opens at sunrise near the old pier'
  const { sha } = await upload(s.send, Buffer.from((line + '\n').repeat(9000) + LONG.repeat(600)), 'text/plain')
  const id = await save(s, { title: 'Port', body: LONG, artifacts: [{ name: 'port.txt', sha256: sha }] })
  const mask = { ids: [id], spans: [line] }
  for (const owner of [ownerFirst, !ownerFirst]) {
    if (owner) assert.equal((await bed.me(o, 'POST', '/me/amnestics', mask)).status, 200)
    else assert.ok(!(await s.send('amnestics', mask)).error)
    await bed.cron('/redact/sweep?sync=1')
  }
  const [row] = sql(`select admitted_masks from memory.entry_agent_blob where owner_id = '${o.id}'`)
  assert.deepEqual(row.admitted_masks, [])
  const [own] = sql(`select id from memory.amnestic_mask where owner_id = '${o.id}' and applied_by = 'owner'`)
  assert.equal((await bed.me(o, 'POST', `/me/amnestics/${own.id}/revert`, {})).status, 200)
  await bed.cron('/redact/sweep?sync=1')
  assert.equal((await bed.call('GET', `/blobs/${sha}`, bearer(o.token))).status, 302)
})

test('a mask survives simultaneous scrubs across both ends', { skip: SKIP }, async () => {
  const o = newOwner('ends'), s = await bed.open(o, {})
  const id = await save(s, { title: 'Log', body: LONG + 'North gate harbor bridge east. Visit the harbor.' })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: ['gate harbor bridge'] })).error)
  await settle(o, { mode: 'spans', ids: [id], spans: ['North gate', 'bridge east'] })
  const [row] = sql(`select body from memory.entry_agent_live where owner_id = '${o.id}' and id = '${id}'`)
  assert.equal(row.body, LONG + '[redacted]. Visit the harbor.')
})

test('a scrub keeps admitted file masks through colliding attachment renames', { skip: SKIP }, async () => {
  const o = newOwner('rename'), s = await bed.open(o, { name: 'crew' })
  const line = 'the ferry docks by the lighthouse every morning', filler = LONG.repeat(7).trim()
  const artifacts = []
  for (const port of ['Westport', 'Eastport']) {
    const bytes = Buffer.from((line + '\n').repeat(5500) + (filler + '\n').repeat(1450) + nonce())
    const { sha } = await upload(s.send, bytes, 'text/plain')
    artifacts.push({ name: `route-${port}.txt`, sha256: sha })
  }
  const id = await save(s, { title: 'Routes', body: LONG, artifacts })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: [line] })).error)
  await bed.cron('/redact/sweep?sync=1')
  const [mask] = sql(`select id from memory.amnestic_mask where owner_id = '${o.id}'`)
  for (const spans of [[filler], ['Westport', 'Eastport']]) {
    const { asked } = await settle(o, { mode: 'spans', ids: [id], spans })
    assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
    await bed.cron('/redact/sweep?sync=1')
    const rows = sql(`select b.name, v.admitted_masks, v.masked_sha256 from memory.entry_blob b
      left join memory.entry_agent_blob v using (owner_id, entry_id, name)
      where b.owner_id = '${o.id}' and b.entry_id = '${id}'`)
    assert.equal(rows.length, 2)
    if (spans.length === 2) assert.deepEqual(rows.map(r => r.name).sort(), ['route-[redacted]-2.txt', 'route-[redacted].txt'])
    for (const row of rows) {
      assert.deepEqual(row.admitted_masks, [mask.id])
      const copy = memory.storage!.objects.get(`${o.id}/${row.masked_sha256}`)
      assert.ok(copy && !copy.bytes.includes(line))
    }
  }
})

test('a scrub cannot expand an admitted phrase to every line of a file', { skip: SKIP }, async () => {
  const o = newOwner('narrow'), s = await bed.open(o, { name: 'crew' })
  const line = 'the ferry docks by the lighthouse every morning', rare = line + ' except Monday'
  const { sha } = await upload(s.send, Buffer.from((line + '\n').repeat(9000) + rare), 'text/plain')
  const id = await save(s, { title: 'Schedule', body: LONG, artifacts: [{ name: 'hours.txt', sha256: sha }] })
  assert.ok(!(await s.send('amnestics', { ids: [id], spans: [rare] })).error)
  await bed.cron('/redact/sweep?sync=1')
  const { asked } = await settle(o, { mode: 'spans', ids: [id], spans: ['except Monday'] })
  assert.equal(await bed.sweepUntil(o, asked.id, ['completed', 'needs_attention']), 'completed')
  const [row] = sql(`select masked_sha256 from memory.entry_agent_blob where owner_id = '${o.id}'`)
  const copy = memory.storage!.objects.get(`${o.id}/${row.masked_sha256}`)
  assert.ok(copy)
  assert.ok(copy.bytes.equals(Buffer.from((line + '\n').repeat(9000) + '[redacted]')))
})
