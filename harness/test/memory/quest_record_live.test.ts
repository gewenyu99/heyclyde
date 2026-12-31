/**
 * Tier 3: quest records through the real function where other parts of Clyde meet them. The owner erases words an event quotes, the judge takes
 * its time, agents of another realm or another project look in, and a record fills up.
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner, type Owner } from './cleanup-bed.ts'
import { FAKE_REFUSE } from './openai.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

let memory: RealMemory, bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({})
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

const FIRST = { base: 0, rev: 'r1', source: 'turn-1', activity: 'verify', stage: 'test', risk: 'late reply', next: 'retry it' }
const EVERY_CHECK = [...'ABCDEGLNPRSTUX'].map((f) => `${f} skip one text fixture only`)
const QUOTE = 'The harbour office opens at seven on weekdays for the crew'

/** Someone with an agent that holds a quest, a note it quotes, and a note of its result. */
async function holder(tag: string, quest: Record<string, unknown> = {}) {
  const o = newOwner(tag), s = await bed.open(o, { name: `${tag}-lead` })
  const ok = async (tool: string, args: Record<string, unknown>) => {
    const r = await s.send(tool, args)
    assert.ok(!r.error, `${tool}: ${r.text}`)
    return r.text
  }
  const save = async (title: string, body: string) => idOf(await ok('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.' }))
  const quoted = await save('Harbour office hours', `${QUOTE}. The door is green.`), result = await save('Links fixed', 'All links work now.')
  const post = async (more = {}) => Number(/#(\d+)/.exec(await ok('post_quest', { title: 'Fix the links', brief: 'The links are old.', done_when: 'Each answers 200.', ...more }))![1])
  const id = await post(quest)
  await ok('claim_quest', { id })
  const read = async (more = {}) => JSON.parse(await ok('list_quests', { record: id, ...more }))
  const write = (record: object, note = 'step') => s.send('update_quest', { id, note, record: { solo: 'one session here', ...record } })
  const finish = () => s.send('complete_quest', { id, evidence: 'Each answered 200.', entry_id: result })
  return { o, s, id, quoted, post, read, write, finish }
}
async function erase(o: Owner, what: Record<string, unknown>) {
  const p = await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', ...what })
  assert.equal(p.status, 200, p.text)
  const seen = await bed.me(o, 'GET', `/me/cleanup/${p.data.id}`)
  assert.equal((await bed.me(o, 'POST', `/me/cleanup/${p.data.id}/confirm`, { expected_chain_hash: seen.data.chain_hash })).status, 200)
  assert.equal(await bed.sweepUntil(o, p.data.id, ['completed', 'needs_attention']), 'completed')
}

test('an erase that cuts from one check into the next never closes a quest with a contradicted check', { skip: SKIP }, async () => {
  const w = await holder('cut')
  assert.ok(!(await w.write({ ...FIRST, evidence: 'Run 7: one receipt.', checks: EVERY_CHECK })).error)
  assert.ok(!(await w.write({ base: 1, rev: 'r1', source: 'turn-2', checks: [`B02 supported Page answers 200. ${QUOTE}`, 'B03 contradicted mismatch on trace 6. Second run agreed.'] })).error)
  assert.equal((await w.read()).coverage.contradicted, 'B03')
  await erase(w.o, { mode: 'entry', ids: [w.quoted] })
  const [{ body }] = sql(`select body from memory.quest_note where quest_id = ${w.id} and record_no = 2`)
  assert.deepEqual(JSON.parse(body).checks.length, 1, 'valid JSON, with the contradicted row gone')
  const now = await w.read()
  assert.deepEqual([now.unreadable, now.readyForReview, now.coverage.accounted, now.evidence], [1, false, 0, undefined])
  assert.deepEqual((await w.read({ after: 1 })).events, [{ unreadable: true, version: 2, author: 'cut-lead' }])
  assert.match((await w.finish()).text, /checks resolved/)
  assert.match((await w.write({ base: 2, rev: 'r1', source: 'turn-3', evidence: 'Run 8.', checks: EVERY_CHECK })).text, /can't be read/)
  assert.ok(!(await w.write({ base: 2, rev: 'r2', from: 'r1', source: 'turn-3', activity: 'verify', evidence: 'Run 8: one receipt.', checks: EVERY_CHECK })).error)
  assert.ok(!(await w.finish()).error)
})

test('evidence whose words were erased is no evidence', { skip: SKIP }, async () => {
  const w = await holder('proof')
  assert.ok(!(await w.write({ ...FIRST, evidence: QUOTE, checks: EVERY_CHECK })).error)
  assert.equal((await w.read()).readyForReview, true)
  await erase(w.o, { mode: 'spans', ids: [w.quoted], spans: [QUOTE] })
  const now = await w.read()
  assert.deepEqual([now.unreadable, now.readyForReview, now.evidence], [1, false, undefined])
  assert.match((await w.finish()).text, /checks resolved/)
  assert.match((await w.write({ base: 1, rev: 'r1', source: 'turn-2', evidence: 'Run 8.', checks: EVERY_CHECK })).text, /Start with stage/)
  assert.match((await w.write({ ...FIRST, base: 1, evidence: 'It said [redacted].' })).text, /mark left where words were erased/)
  assert.ok(!(await w.write({ ...FIRST, base: 1, evidence: 'It gave [redacted:secret] back.', checks: EVERY_CHECK })).error)
  assert.ok(!(await w.finish()).error)
})

test('nobody waits for the quest while the judge reads an update, and what needs no reading is answered without it', { skip: SKIP }, async () => {
  const w = await holder('judge'), judged = () => memory.openai.calls.filter((c) => c.path === '/decisions').length
  const free = () => {
    try {
      exec(`begin; select 1 from memory.quest where id = ${w.id} for update nowait; rollback`)
      return true
    } catch (e) {
      assert.match((e as Error).message, /could not obtain lock/)
      return false
    }
  }
  /** Whether the quest's row was free while the judge had this update. */
  const during = async (work: Promise<unknown>, was: number) => {
    for (let i = 0; judged() === was; i++) {
      assert.ok(i < 200, 'the judge was asked')
      await new Promise((r) => setTimeout(r, 10))
    }
    const got = free()
    await work
    return got
  }
  const lease = (minutes: number) => exec(`update memory.quest set lease_until = now() + interval '${minutes} minutes' where id = ${w.id}`)
  memory.openai.options.delayMs = 1500
  try {
    // A lease due for renewal: that would lock the quest from the start of the request.
    lease(60)
    let reply: Awaited<ReturnType<typeof w.write>> | undefined
    assert.equal(await during(w.write(FIRST).then((r) => (reply = r)), judged()), true)
    assert.ok(!reply!.error, reply!.text)
    const [{ left }] = sql(`select extract(epoch from lease_until - now())::int / 60 as left from memory.quest where id = ${w.id}`)
    assert.ok(left >= 235, `renewed: ${left}`)

    // A lost reply, a stale version and a wrong row are answered without the judge.
    const was = judged(), before = sql(`select count(*)::int as n from memory.quest_note where quest_id = ${w.id}`)
    assert.equal(JSON.parse((await w.write(FIRST)).text).duplicate, true)
    assert.match((await w.write({ ...FIRST, next: 'else' })).text, /Stale record/)
    assert.match((await w.write({ base: 1, rev: 'r2', source: 'turn-2' })).text, /from/)
    assert.equal(judged(), was)
    assert.deepEqual(sql(`select count(*)::int as n from memory.quest_note where quest_id = ${w.id}`), before)

    // Several at once all get past the first look. One lands, and the same one sent twice is one event.
    const same = { base: 1, rev: 'r1', source: 'turn-2', next: 'same' }
    const all = await Promise.all([w.write(same), w.write(same), w.write({ ...same, next: 'other' })])
    const landed = all.filter((r) => !r.error).map((r) => JSON.parse(r.text)), refused = all.filter((r) => r.error)
    assert.ok(landed.filter((r) => !r.duplicate).length === 1 && refused.length >= 1, all.map((r) => r.text).join('\n'))
    for (const r of refused) assert.match(r.text, /Stale record\. Current version is 2/)
    assert.equal((await w.read()).version, 2)

    // The lease ran out, or the judge said no, meanwhile: nothing is written.
    const late = w.write({ base: 2, rev: 'r1', source: 'turn-3' })
    await new Promise((r) => setTimeout(r, 700))
    lease(-1)
    assert.ok((await late).error)
  } finally {
    memory.openai.options.delayMs = undefined
  }
  assert.ok(!(await w.s.send('claim_quest', { id: w.id })).error)
  assert.ok((await w.write({ base: 2, rev: 'r1', source: 'turn-3', idea: FAKE_REFUSE })).error)
  assert.equal((await w.read()).version, 2)
})

test('an agent of another realm reads the record of a quest it may read, and no one else learns there is one', { skip: SKIP }, async () => {
  const w = await holder('realm', { context: 'work', project: 'acme/site' }), lap = `tok-${nonce()}${nonce()}`
  exec(`insert into memory.device (name, token_sha256, owner_id) values ('realm-lap', '${sha256(lap)}', '${w.o.id}');
    insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${w.o.id}', 'coaches', '["principal:realm-box"]', 'human', 'seed')`)
  assert.ok(!(await w.write({ ...FIRST, decision: 'Keep the key' })).error)
  const as = async (name: string, more: Record<string, unknown>, o = { id: w.o.id, token: lap }) => {
    const s = await bed.open(o, { client: `${name}-app` })
    const r = await s.send('register_agent', { name, context: 'both', surface: 'test', description: 'Looks in.', ...more })
    assert.ok(!r.error, r.text)
    return s.send
  }
  const desk = await as('realm-desk', { context: 'personal' })
  assert.match((await desk('list_quests', { show: 'all', context: 'all' })).text, new RegExp(`#${w.id} `), 'the board shows it the quest')
  const seen = JSON.parse((await desk('list_quests', { record: w.id })).text)
  assert.deepEqual([seen.version, seen.decision.text, seen.owner, seen.heldHere], [1, 'Keep the key', 'realm-lead', false])
  assert.equal(JSON.parse((await desk('list_quests', { record: w.id, after: 0 })).text).events.length, 1)
  // Reading is all it may do.
  assert.match((await desk('update_quest', { id: w.id, note: 'x', record: { base: 1, rev: 'r1', source: 'x' } })).text, /claimed by realm-lead, not you/)
  assert.ok((await desk('claim_quest', { id: w.id })).error)
  assert.equal((await w.read()).version, 1)

  // The owner's lock on an agent's projects holds for records too.
  const kept = await as('realm-kept', { context: 'work', projects: ['acme/other'], strict_projects: true }), mine = await as('realm-mine', { context: 'work', projects: ['acme/site'], strict_projects: true })
  assert.deepEqual([(await kept('list_quests', { record: w.id })).text, JSON.parse((await mine('list_quests', { record: w.id })).text).version], [`No quest #${w.id}.`, 1])

  // Restricted quests, with a record and without, to an agent left out and to another account.
  const stranger = await as('realm-stranger', {}, newOwner('realmx')), closed: number[] = []
  for (const readers of ['@author', 'coaches']) for (const record of [true, false]) {
    const id = await w.post({ readers })
    closed.push(id)
    assert.ok(!(await w.s.send('claim_quest', { id })).error)
    if (record) assert.ok(!(await w.s.send('update_quest', { id, note: 'x', record: FIRST })).error)
  }
  for (const send of [desk, stranger]) for (const id of [...closed, 987_654_321, ...(send === stranger ? [w.id] : [])]) for (const more of [{}, { after: 0 }, { after: 99 }]) {
    const r = await send('list_quests', { record: id, ...more })
    assert.deepEqual([r.error, r.text], [true, `No quest #${id}.`])
  }
})

test('someone who claimed without registering is told why its record is closed to it', { skip: SKIP }, async () => {
  const w = await holder('nameless'), s = await bed.open(w.o, { client: 'nameless-app' }), id = await w.post({ context: 'work' })
  assert.ok(!(await s.send('claim_quest', { id })).error)
  const r = await s.send('update_quest', { id, note: 'x', record: FIRST })
  assert.ok(r.error)
  assert.match(r.text, /register_agent/)
  assert.doesNotMatch(r.text, /No quest/)
})

test('a full record takes one last update that leaves nothing open, and then the quest closes', { skip: SKIP }, async () => {
  const w = await holder('full')
  assert.ok(!(await w.write(FIRST)).error)
  exec(`insert into memory.quest_note (owner_id, quest_id, author, kind, body, record_no) select owner_id, quest_id, author, 'progress', replace(body, '"base":0', '"base":' || (g - 1)), g
    from memory.quest_note, generate_series(2, 500) g where quest_id = ${w.id} and record_no = 1`)
  assert.deepEqual([(await w.read()).version, (await w.read()).unreadable], [500, undefined])
  const add = (extra: object, base = 500) => w.write({ base, rev: 'r1', source: 'last', ...extra })
  assert.match((await add({ next: 'more' })).text, /full at 500 events\. One more fits only if/)
  assert.match((await add({ evidence: 'Run 8.', checks: [...EVERY_CHECK.slice(0, -1), 'X01 open one is left', 'X02-X08 skip none here'] })).text, /full at 500/)
  assert.match((await w.finish()).text, /checks resolved/)
  const last = await add({ evidence: 'Run 8: one receipt.', checks: EVERY_CHECK })
  assert.ok(!last.error, last.text)
  assert.deepEqual([JSON.parse(last.text).saved, JSON.parse(last.text).readyForReview], [501, true])
  assert.match((await add({ evidence: 'Run 9.' }, 501)).text, /Post a new quest/)
  assert.equal(JSON.parse((await add({ evidence: 'Run 8: one receipt.', checks: EVERY_CHECK })).text).duplicate, true)
  assert.ok(!(await w.finish()).error)
})
