/**
 * Tier 3: R47 (#52), the quest board. Agents post quests, claim them under a lease, report progress and complete them with
 * evidence and the entry the work produced. Fan-out to all reaches registered agents and the claude and codex families only,
 * and the SessionStart hook and the hook inbox show a board of at most 5 lines. Against the real memory function.
 *
 * Each test names its own agents (r47-<test>-...), so no other test's rows reach it. The tests that empty tables or reset
 * every quest come last.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { CLIENT_VERSION } from '../../../memory/supabase/functions/memory/version.ts'
import { bearer, bedFor, countOf, idOf, marker, nonce, note } from './bed.ts'
import { FAKE_REFUSE } from './openai.ts'
import { waitFor } from '../helpers.ts'
import { applyOld, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

const MIGRATION = '20261115000000_quest_board.sql'

let memory: RealMemory
let bed: ReturnType<typeof bedFor>

before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  bed = bedFor(memory)
})

after(async () => {
  await memory?.close()
})

type Reply = { text: string; error: boolean }
type Session = { id: string; send: (name: string, args?: Record<string, unknown>) => Promise<Reply> }

/** An MCP session for a token and client name. */
async function open(token = memory.token, client = 'claude-code'): Promise<Session> {
  const init = await bed.call('POST', '/mcp', bearer(token),
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: client } } })
  assert.equal(init.status, 200, init.text)
  const id = String(init.headers['mcp-session-id'])
  const send = async (name: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const r = await bed.call('POST', '/mcp', { ...bearer(token), 'mcp-session-id': id },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
    assert.equal(r.status, 200, `${name}: ${r.text}`)
    const res = JSON.parse(r.text).result
    return { text: res.content[0].text as string, error: Boolean(res.isError) }
  }
  return { id, send }
}

/** A session registered as `name`. Its client name is the agent's own unless given, so it is no family's. */
async function agent(name: string, context = 'work', token = memory.token, client = `${name}-app`): Promise<Session> {
  const s = await open(token, client)
  const r = await s.send('register_agent', { name, context, surface: 'claude-code', description: `${name}, a tier 3 agent.` })
  assert.equal(r.error, false, r.text)
  return s
}

const QUEST = /^Posted quest #(\d+): /
/** Posts a quest and gives back its id. */
async function post(s: Session, extra: Record<string, unknown> = {}): Promise<number> {
  const r = await s.send('post_quest', {
    title: `Fix the docs links ${nonce()}`, brief: 'The docs links in the guide point at old pages.',
    done_when: 'Every link in the guide answers 200.', ...extra,
  })
  assert.equal(r.error, false, r.text)
  return Number((QUEST.exec(r.text) ?? assert.fail(r.text))[1])
}

/** An entry the agent writes, standing for what its work produced. */
async function entryBy(s: Session): Promise<string> {
  const r = await s.send('remember', note(`work product ${nonce()}`))
  assert.equal(r.error, false, r.text)
  return idOf(r.text)
}

const quest = (id: number) => sql(`select * from memory.quest where id = ${id}`)[0]
const notes = (id: number, kind: string) => countOf('quest_note', `quest_id = ${id} and kind = '${kind}'`)
const leaseLeft = (id: number) => Number(sql(`select extract(epoch from lease_until - now())::float as s from memory.quest where id = ${id}`)[0].s)
const listed = (text: string) => new Set([...text.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1])))
const lines = (text: string) => text.split('\n').filter((l) => l.trim() !== '')
const hookAuth = (token: string) => ({ ...bearer(token), 'x-memory-client-version': CLIENT_VERSION })

/** A new computer's token, with the device row auth.ts reads. */
function newDevice(name: string): string {
  const token = `device-${randomBytes(8).toString('hex')}`
  sql(`insert into memory.device (name, token_sha256) values ('${name}', '${createHash('sha256').update(token).digest('hex')}')`)
  return token
}

test('R47 post_quest stores an open quest with its poster\'s provenance', { skip: SKIP }, async () => {
  const s = await agent('r47-post1')
  const id = await post(s, { tags: ['docs'], priority: 'high' })
  assert.deepEqual(sql(`select state, context, assignee, posted_by, posted_device, priority, tags from memory.quest where id = ${id}`),
    [{ state: 'open', context: 'work', assignee: 'any', posted_by: 'r47-post1', posted_device: 'clyde-test', priority: 'high', tags: ['docs'] }])
  assert.equal(countOf('quest_note', `quest_id = ${id}`), 1)
  assert.equal(notes(id, 'post'), 1)
})

test('R47 post_quest refuses fields past their limits and writes nothing', { skip: SKIP }, async () => {
  const s = await agent('r47-post2')
  const ok = { title: 'A quest', brief: 'A brief.', done_when: 'It is done.' }
  const bad: Record<string, unknown>[] = [
    { title: 'x'.repeat(121) }, { brief: 'x'.repeat(4001) }, { done_when: '' }, { done_when: 'x'.repeat(301) },
    { priority: 'unrecognized' }, { context: 'invalid-realm' }, { tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }, { for: 'Bad Name' },
  ]
  const before = countOf('quest', 'true')
  for (const b of bad) {
    const r = await s.send('post_quest', { ...ok, ...b })
    assert.equal(r.error, true, `${JSON.stringify(b).slice(0, 60)}: ${r.text}`)
  }
  assert.equal(countOf('quest', 'true'), before, 'nothing was written')
  const r = await s.send('post_quest', { ...ok, title: 't'.repeat(120), brief: 'b'.repeat(500) })
  assert.equal(r.error, false, r.text)
  assert.match(r.text, QUEST)
})

// R42, amended 2026-12-19 (like-vincent#46): a brief over 500 characters keeps its first 500 at a boundary, and the full
// brief becomes the quest's brief.md artifact, which claim_quest lists and get_blob reads.
test('R42 a long brief overflows to brief.md', { skip: SKIP }, async () => {
  const s = await agent('r42-brief')
  const brief = Array.from({ length: 12 }, (_, i) => `Part ${i} of the brief explains one more step to take. `).join('').trim().slice(0, 524)
  assert.equal(brief.length, 524)
  const r = await s.send('post_quest', { title: `Long brief ${nonce()}`, brief, done_when: 'The steps are done.' })
  assert.equal(r.error, false, r.text)
  assert.match(r.text, /^Posted quest #/)
  const id = Number((QUEST.exec(r.text) ?? assert.fail(r.text))[1])
  assert.ok(String(quest(id).brief).length <= 500, `${String(quest(id).brief).length}`)
  assert.ok(r.text.includes('brief.md'), r.text)
  const [blob] = sql(`select x.sha256, convert_from(b.content, 'UTF8') as text from memory.quest_blob x
    join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256 where x.quest_id = ${id} and x.name = 'brief.md' and x.role = 'brief'`)
  assert.ok(blob, 'brief.md is on the quest')
  assert.equal(blob.text, brief)
  const worker = await agent('r42-brief-worker')
  const claimed = await worker.send('claim_quest', { id })
  assert.equal(claimed.error, false, claimed.text)
  assert.ok(claimed.text.includes('brief.md'), claimed.text)
  const read = await worker.send('get_blob', { sha256: blob.sha256 })
  assert.equal(read.error, false, read.text)
  assert.ok(read.text.includes(brief.slice(-60)), read.text)
})

test('R47 quests pass the judge', { skip: SKIP }, async () => {
  const s = await agent('r47-judge')
  const posted = await s.send('post_quest', { title: 'Judged', brief: `Do this. ${FAKE_REFUSE}`, done_when: 'Done.' })
  assert.equal(posted.error, true, posted.text)
  assert.ok(posted.text.startsWith('Not '), posted.text)
  const id = await post(s)
  assert.equal((await s.send('claim_quest', { id })).error, false)
  const updated = await s.send('update_quest', { id, note: `Progress. ${FAKE_REFUSE}` })
  assert.equal(updated.error, true, updated.text)
  assert.ok(updated.text.startsWith('Not '), updated.text)
  const done = await s.send('complete_quest', { id, evidence: `It works. ${FAKE_REFUSE}`, entry_id: await entryBy(s) })
  assert.equal(done.error, true, done.text)
  assert.ok(done.text.startsWith('Not '), done.text)
  assert.equal(countOf('quest', `brief like '%${FAKE_REFUSE}%'`), 0)
  assert.equal(countOf('quest_note', `body like '%${FAKE_REFUSE}%'`), 0)
  assert.equal(quest(id).state, 'claimed')
})

test('R47 claim, update and complete a quest', { skip: SKIP }, async () => {
  const poster = await agent('r47-post3')
  const worker = await agent('r47-a3')
  const doneWhen = `The guide's ${nonce()} links all answer 200.`
  const id = await post(poster, { done_when: doneWhen })
  const entry = await entryBy(worker)
  const claimed = await worker.send('claim_quest', { id })
  assert.equal(claimed.error, false, claimed.text)
  assert.ok(claimed.text.includes(`Claimed quest #${id}`), claimed.text)
  assert.ok(claimed.text.includes(doneWhen), claimed.text)
  // R86 (like-vincent#91): the default lease is 240 minutes.
  assert.ok(claimed.text.includes('(240 minutes)'), claimed.text)
  const left = leaseLeft(id)
  assert.ok(left >= 14390 && left <= 14400, `lease ${left}`)
  sql(`update memory.quest set lease_until = now() + interval '1 minute' where id = ${id}`)
  const updated = await worker.send('update_quest', { id, note: 'Half the links are fixed.' })
  assert.equal(updated.error, false, updated.text)
  const renewed = leaseLeft(id)
  assert.ok(renewed >= 14390 && renewed <= 14400, `renewed lease ${renewed}`)
  assert.equal(notes(id, 'progress'), 1)
  const done = await worker.send('complete_quest', { id, evidence: 'Every link answers 200 in the link checker.', entry_id: entry })
  assert.equal(done.error, false, done.text)
  const q = quest(id)
  assert.equal(q.state, 'done')
  assert.equal(q.claimed_by, 'r47-a3')
  assert.equal(q.result_entry, entry)
  assert.notEqual(q.closed_at, null)
  assert.notEqual(q.history_entry, null)
  const [history] = sql(`select title from memory.entry where id = '${q.history_entry}'`)
  assert.ok(history.title.startsWith(`Quest #${id} done: `), history.title)
  assert.equal(countOf('link', `src = '${q.history_entry}' and dst = '${entry}' and type = 'relates'`), 1)
})

test('ADHDao records belong to the claiming chat, survive retries, and gate only participating quests', { skip: SKIP }, async () => {
  const lead = await agent('r47-record')
  const reviewer = await agent('r47-audit')
  const id = await post(lead)
  const change = { base: 0, rev: 'r1', source: 'turn-1', activity: 'verify', solo: 'one session here', risk: 'outdated links', stage: 'reproduce', next: 'test the new link' }
  const args = { id, note: 'Found one outdated link.', record: change }
  const read = async (extra = {}) => {
    const reply = await lead.send('list_quests', { record: id, ...extra })
    assert.equal(reply.error, false, reply.text)
    return JSON.parse(reply.text)
  }
  assert.equal((await lead.send('update_quest', args)).error, true, 'cannot write until claimed')
  assert.equal((await lead.send('claim_quest', { id })).error, false)
  assert.equal((await reviewer.send('update_quest', args)).error, true)
  assert.equal((await reviewer.send('update_quest', { id, note: JSON.stringify(change) })).error, false)
  assert.equal((await read()).version, 0, 'ordinary comments cannot inject a record')
  const blocked = await lead.send('update_quest', { ...args, record: { ...change, decision: FAKE_REFUSE } })
  assert.equal(blocked.error, true)
  assert.equal(notes(id, 'progress'), 0)
  const [a, b] = await Promise.all([lead.send('update_quest', args), lead.send('update_quest', args)])
  assert.equal(a.error, false, a.text)
  assert.equal(b.error, false, b.text)
  assert.deepEqual([a, b].map(r => JSON.parse(r.text).duplicate).sort(), [false, true])
  assert.equal(notes(id, 'progress'), 1)
  assert.equal((await lead.send('update_quest', { ...args, note: 'different write' })).error, true)
  const again = await lead.send('claim_quest', { id })
  assert.match(again.text, /Clyde record v1/)
  const record = await read()
  assert.equal(record.owner, 'r47-record')
  assert.equal(record.heldHere, true)
  assert.equal(JSON.parse((await reviewer.send('list_quests', { record: id })).text).heldHere, false)
  assert.equal(record.next, change.next)
  assert.equal(record.coverage.total, 276)
  const entry_id = await entryBy(lead)
  const complete = () => lead.send('complete_quest', { id, entry_id, evidence: 'All 22 links returned 200. Run 34.' })
  const early = await complete()
  assert.equal(early.error, true)
  assert.match(early.text, /checks resolved/)
  assert.equal(quest(id).state, 'claimed')
  const checks = [...'ABCDEGLNPRSTUX'].map(f => f + ' skip isolated text fixture, no runtime or service change')
  const result = await lead.send('update_quest', { id, note: 'Validated links.', record: {
    base: 1, rev: 'r1', source: 'turn-3', solo: 'one session here', evidence: '22 responses from fixture 34. Old link returned 404.', checks,
  } })
  assert.equal(result.error, false, result.text)
  assert.equal((await read()).readyForReview, true)
  assert.equal((await read({ after: 0, limit: 1 })).after, 1)
  assert.equal((await read({ after: 1 })).events[0].source, 'turn-3')
  const done = await complete()
  assert.equal(done.error, false, done.text)
  assert.equal((await read()).state, 'done')
  assert.equal((await lead.send('update_quest', args)).error, true, 'closed quests are immutable')
})

test('ADHDao record survives a handoff without giving the old holder write access', { skip: SKIP }, async () => {
  const original = await agent('r47-original')
  const replacement = await agent('r47-replacement')
  const id = await post(original)
  assert.equal((await original.send('claim_quest', { id })).error, false)
  const record = { base: 0, rev: 'r1', source: 'turn-1', activity: 'design', stage: 'design', risk: 'lost reply', next: 'retry' }
  const args = { id, note: 'try twice', record }
  assert.equal((await original.send('update_quest', args)).error, false)
  sql(`update memory.quest set lease_until = now() - interval '1 minute' where id = ${id}`)
  const expired = JSON.parse((await original.send('list_quests', { record: id })).text)
  assert.deepEqual([expired.state, expired.owner, expired.heldHere, expired.version], ['open', null, false, 1])
  assert.equal((await original.send('update_quest', args)).error, true)
  const claim = await replacement.send('claim_quest', { id })
  assert.equal(claim.error, false, claim.text)
  assert.match(claim.text, /Clyde record v1/)
  const update = { id, note: 'ran retry', record: { base: 1, rev: 'r1', source: 'run-2', activity: 'design', evidence: 'one receipt in run 2' } }
  assert.equal((await original.send('update_quest', update)).error, true)
  assert.equal((await replacement.send('update_quest', update)).error, false)
  assert.equal(notes(id, 'progress'), 2)
})

test('a quest an agent may not read is no quest, with a record or without, and one chat of the holder writes at a time', { skip: SKIP }, async () => {
  const author = await agent('r47-record-own'), elsewhere = await agent('r47-record-other', 'work', newDevice(`r47-box-${nonce()}`))
  const first = { base: 0, rev: 'r1', source: 'turn-1', activity: 'verify', solo: 'one session here', stage: 'design', risk: 'late reply', next: 'retry' }
  const [recorded, plain] = [await post(author, { readers: '@author' }), await post(author, { readers: '@author' })]
  for (const id of [recorded, plain]) assert.equal((await author.send('claim_quest', { id })).error, false)
  assert.equal((await author.send('update_quest', { id: recorded, note: 'started', record: first })).error, false)
  const entry_id = await entryBy(elsewhere)
  for (const id of [recorded, plain, 987654321]) {
    for (const [tool, args] of [['list_quests', { record: id }], ['list_quests', { record: id, after: 0 }], ['claim_quest', { id }], ['update_quest', { id, note: 'x' }],
      ['update_quest', { id, note: 'x', record: first }], ['update_quest', { id, note: 'x', record: { ...first, base: 1 } }], ['complete_quest', { id, evidence: 'x', entry_id }]] as const) {
      assert.deepEqual(await elsewhere.send(tool, args), { text: `No quest #${id}.`, error: true }, tool)
    }
  }

  const id = await post(author)
  assert.equal((await author.send('claim_quest', { id })).error, false)
  const write = (s: Session, record: object, note = 'step') => s.send('update_quest', { id, note, record: { ...first, ...record } })
  // Two different writes on one version: one lands, and the other is told what the version is now.
  const [x, y] = await Promise.all([write(author, { next: 'one' }), write(author, { next: 'two' })])
  assert.deepEqual([x.error, y.error].sort(), [false, true])
  assert.match(x.error ? x.text : y.text, /Stale record\. Current version is 1/)
  assert.equal(notes(id, 'progress'), 1)
  // Another chat of the same agent on the same computer reads it and writes nothing.
  const twin = await agent('r47-record-own')
  assert.equal(JSON.parse((await twin.send('list_quests', { record: id })).text).heldHere, false)
  assert.match((await write(twin, { base: 1 })).text, /claimed by another r47-record-own chat/)
  // Its lease ran out, and nobody has it.
  sql(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
  assert.equal((await write(author, { base: 1 })).error, true)
  assert.equal((await author.send('claim_quest', { id })).error, false)
  for (const [record, why] of [[{ base: 1, checks: ['B01 supported trace 1', 'B01 supported trace 2'] }, /Duplicate/], [{ base: 1, checks: ['B05 supported trace 1'] }, /Unknown check/],
    [{ base: 1, checks: ['S31-S01 skip backwards'] }, /Invalid range/], [{ base: 1, checks: ['S01-S32 skip past the end'] }, /Invalid range/], [{ base: 1, checks: ['S01-S31 supported all of it'] }, /Only explicit skips/],
    [{ base: 1, rev: 'r2' }, /from/], [{ base: 1, rev: 'r2', from: 'r0' }, /from/], [{ base: 1, rev: 'r1', from: 'r1' }, /from/], [{ base: 1, rev: 'two words' }, /revision/], [{ base: '1' }, /base/],
    [{ base: 1, checks: Array(277).fill('B01 supported x') }, /check rows/], [{ base: 1, evidence: 'x'.repeat(501) }, /evidence/], [{ base: 1, extra: {} }, /Unknown record field/]] as const) {
    const r = await write(author, record)
    assert.equal(r.error, true, JSON.stringify(record))
    assert.match(r.text, why)
  }
  assert.equal(notes(id, 'progress'), 1)
  assert.equal((await write(author, { base: 1, checks: ['S10-S31 skip no shards here', 'C40 supported trace 1'] })).error, false)
})

test('R47 concurrent claims: exactly one agent wins', { skip: SKIP }, async () => {
  const poster = await agent('r47-post4')
  const id = await post(poster)
  const racers = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((i) => agent(`r47-c${i}`)))
  for (let round = 0; round < 10; round++) {
    sql(`update memory.quest set state = 'open', claimed_by = null, claimed_device = null, claimed_session = null, lease_until = null where id = ${id}`)
    const replies = await Promise.all(racers.map((s) => s.send('claim_quest', { id })))
    const won = replies.filter((r) => /^Claimed quest #/.test(r.text))
    assert.equal(won.length, 1, `round ${round}: ${replies.map((r) => r.text.slice(0, 60)).join(' | ')}`)
    assert.equal(replies.filter((r) => r.error).length, 7, `round ${round}`)
  }
})

test('R47 an expired lease reopens the quest', { skip: SKIP }, async () => {
  const poster = await agent('r47-post5')
  const a = await agent('r47-a4')
  const b = await agent('r47-b4')
  const id = await post(poster)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  sql(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
  const list = await b.send('list_quests', {})
  assert.ok(listed(list.text).has(id), list.text)
  const q = quest(id)
  assert.equal(q.state, 'open')
  assert.equal(q.claimed_by, null)
  assert.equal(notes(id, 'reopen'), 1)
  assert.equal((await b.send('claim_quest', { id })).error, false)
  // The old claimer's note is only a comment now, and says who holds the claim.
  const upd = await a.send('update_quest', { id, note: 'Still on it.' })
  assert.equal(upd.error, false, upd.text)
  assert.ok(upd.text.includes('comment') && upd.text.includes('r47-b4'), upd.text)
  assert.equal(quest(id).claimed_by, 'r47-b4')
  const done = await a.send('complete_quest', { id, evidence: 'Done.', entry_id: await entryBy(a) })
  assert.equal(done.error, true, done.text)
  assert.ok(done.text.includes('r47-b4'), done.text)
})

// ---------------------------------------------------------------------------------------------------------- R86 (like-vincent#91)
const leaseAt = (id: number) => String(sql(`select lease_until::text as t from memory.quest where id = ${id}`)[0].t)
const LEASE_LINE = (id: number) => `Quest #${id}'s lease ends at`

test('R86 any call by the holder renews its lease', { skip: SKIP }, async () => {
  const poster = await agent('r86-post1')
  const a = await agent('r86-a1')
  const b = await agent('r86-b1')
  const id = await post(poster)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  sql(`update memory.quest set lease_until = now() + interval '10 minutes' where id = ${id}`)
  // Another agent of the same owner renews nothing.
  const pinned = leaseAt(id)
  assert.equal((await b.send('recall', { query: 'oolong temperature' })).error, false)
  assert.equal(leaseAt(id), pinned, "another agent's call leaves the lease alone")
  // The same name on another device renews nothing either: the claim is the name and the device.
  // Registering the name there is refused (it is a's), so this session goes by the client name, which resolves to the same name.
  const elsewhere = await open(newDevice(`r86-dev-${nonce()}`), 'r86-a1')
  assert.equal((await elsewhere.send('recall', { query: 'oolong temperature' })).error, false)
  assert.equal(leaseAt(id), pinned, 'the same name on another device leaves the lease alone')
  // The holder's own call, of a tool that isn't a quest tool, renews it to a full lease.
  assert.equal((await a.send('recall', { query: 'oolong temperature' })).error, false)
  const left = leaseLeft(id)
  assert.ok(left >= 14380 && left <= 14400, `renewed lease ${left}`)
  assert.equal(quest(id).state, 'claimed')
})

test('R86 the holder hears before its lease ends', { skip: SKIP }, async () => {
  const poster = await agent('r86-post2')
  const a = await agent('r86-a2')
  const b = await agent('r86-b2')
  const id = await post(poster)
  const mine = await entryBy(a)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  // Plenty of lease left: no warning.
  const calm = await a.send('get_entry', { id: mine })
  assert.equal(calm.text.includes('lease ends'), false, calm.text)
  // 470 minutes since the claim and 5 left: renewal stops at 480 past the claim, and the reply says so.
  sql(`update memory.quest_note set created_at = now() - interval '470 minutes' where quest_id = ${id} and kind = 'claim'`)
  sql(`update memory.quest set claimed_at = now() - interval '470 minutes', lease_until = now() + interval '5 minutes' where id = ${id}`)
  const warned = await a.send('get_entry', { id: mine })
  const left = leaseLeft(id)
  assert.ok(left <= 600, `the 480-minute cap holds: ${left} s left`)
  assert.equal(warned.text.split(LEASE_LINE(id)).length - 1, 1, warned.text)
  assert.equal(warned.text.split(`update_quest {id: ${id}, note}`).length - 1, 1, warned.text)
  // Nobody else hears about A's lease.
  const other = await b.send('get_entry', { id: mine })
  assert.equal(other.text.includes('lease ends'), false, other.text)
  // A progress note starts the cap over, and the warning stops.
  assert.equal((await a.send('update_quest', { id, note: 'Still on it, half done.' })).error, false)
  const after = await a.send('get_entry', { id: mine })
  assert.equal(after.text.includes('lease ends'), false, after.text)
})

test('R86 an expired lease is not revived', { skip: SKIP }, async () => {
  const poster = await agent('r86-post3')
  const a = await agent('r86-a3')
  const b = await agent('r86-b3')
  const id = await post(poster)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  sql(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
  assert.equal((await a.send('recall', { query: 'oolong temperature' })).error, false)
  assert.equal((await b.send('list_quests', {})).error, false)
  const q = quest(id)
  assert.equal(q.state, 'open')
  assert.equal(q.claimed_by, null)
  assert.equal(notes(id, 'reopen'), 1)
})

test('R86 renewal stays cheap with 2,000 claims', { skip: SKIP }, async () => {
  const poster = await agent('r86-post4')
  const a = await agent('r86-a4')
  const id = await post(poster)
  const mine = await entryBy(a)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  sql(`insert into memory.quest (title, brief, done_when, context, posted_by, posted_device, state, claimed_by, claimed_device,
      claimed_at, lease_minutes, lease_until)
    select 'Seeded claim ' || g, 'A seeded brief.', 'Seeded done.', 'work', 'r86-seed', 'clyde-test', 'claimed',
      'r86-seed-' || (g % 50), 'clyde-test', now(), 240, now() + interval '4 hours'
    from generate_series(1, 2000) g`)
  sql('analyze memory.quest')
  try {
    const times: number[] = []
    for (let i = 0; i < 21; i++) {
      const t0 = performance.now()
      const r = await a.send('get_entry', { id: mine })
      times.push(performance.now() - t0)
      assert.equal(r.error, false, r.text)
    }
    times.sort((x, y) => x - y)
    assert.ok(times[10] <= 500, `median ${times[10]} ms`)
  } finally {
    sql(`delete from memory.quest where posted_by = 'r86-seed'`)
  }
})

test('R86 the instructions and claim_quest describe the renewing lease', { skip: SKIP }, async () => {
  const init = await bed.call('POST', '/mcp', bearer(memory.token),
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'r86-tools' } } })
  const instructions: string = JSON.parse(init.text).result.instructions
  assert.ok(instructions.includes('4-hour lease'), instructions)
  assert.ok(instructions.includes('renews'), instructions)
  assert.equal(instructions.includes('2-hour'), false, instructions)
  const list = await bed.call('POST', '/mcp', { ...bearer(memory.token), 'mcp-session-id': String(init.headers['mcp-session-id']) },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const claim = JSON.parse(list.text).result.tools.find((t: any) => t.name === 'claim_quest')
  assert.match(claim.inputSchema.properties.lease_minutes.description, /default 240/)
})

test('R47 only the claimer updates or completes a quest', { skip: SKIP }, async () => {
  const poster = await agent('r47-post6')
  const a = await agent('r47-a5')
  const b = await agent('r47-b5')
  const id = await post(poster)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  const before = countOf('quest_note', `quest_id = ${id}`)
  const lease = quest(id).lease_until
  // Another agent's update is a comment: the claim and lease stay.
  const comment = await b.send('update_quest', { id, note: 'Mine now.' })
  assert.equal(comment.error, false, comment.text)
  assert.ok(comment.text.includes('claimed by r47-a5'), comment.text)
  assert.deepEqual(quest(id).lease_until, lease)
  const r = await b.send('complete_quest', { id, evidence: 'Done.', entry_id: await entryBy(b) })
  assert.equal(r.error, true, r.text)
  assert.ok(r.text.includes('claimed by r47-a5'), r.text)
  assert.equal(countOf('quest_note', `quest_id = ${id}`), before + 1)
  assert.equal(notes(id, 'comment'), 1)
  assert.equal(quest(id).state, 'claimed')
  assert.equal(quest(id).claimed_by, 'r47-a5')
})

test('R47 completing needs evidence and an entry that exists', { skip: SKIP }, async () => {
  const poster = await agent('r47-post7')
  const a = await agent('r47-a6')
  const id = await post(poster)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  const entry = await entryBy(a)
  for (const args of [{ entry_id: entry }, { evidence: 'x'.repeat(2001), entry_id: entry }, { evidence: 'Done.' },
    { evidence: 'Done.', entry_id: 'r47-no-such-entry' }]) {
    const r = await a.send('complete_quest', { id, ...args })
    assert.equal(r.error, true, r.text)
  }
  assert.equal(quest(id).state, 'claimed')
  assert.equal(quest(id).result_entry, null)
})

test('R47 abandon_quest: the claimer releases it, the poster withdraws it', { skip: SKIP }, async () => {
  const poster = await agent('r47-post8')
  const a = await agent('r47-a7')
  const x = await agent('r47-x7')
  const id = await post(poster)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  const released = await a.send('abandon_quest', { id, reason: 'Blocked on access to the docs repo.' })
  assert.equal(released.error, false, released.text)
  assert.equal(quest(id).state, 'open')
  assert.equal(quest(id).claimed_by, null)
  assert.equal(notes(id, 'release'), 1)
  const stranger = await x.send('abandon_quest', { id, reason: 'Not needed.' })
  assert.equal(stranger.error, true, stranger.text)
  assert.equal(quest(id).state, 'open')
  const withdrawn = await poster.send('abandon_quest', { id, reason: 'Not needed any more.' })
  assert.equal(withdrawn.error, false, withdrawn.text)
  assert.equal(quest(id).state, 'abandoned')
  assert.notEqual(quest(id).closed_at, null)
  assert.equal(notes(id, 'abandon'), 1)
  const late = await a.send('claim_quest', { id })
  assert.equal(late.error, true, late.text)
  assert.ok(late.text.includes('abandoned'), late.text)
})

test('R47 a quest tagged for an agent or family is annotated in list_quests and claimable with an advisory note', { skip: SKIP }, async () => {
  const poster = await agent('r47-post9')
  await agent('r47-a8')
  const b = await agent('r47-b8')
  const forCodex = await post(poster, { for: 'codex' })
  const forA = await post(poster, { for: 'r47-a8' })
  const claude = await open(memory.token, 'claude-code')
  const listedForClaude = await claude.send('list_quests', {})
  assert.ok(listed(listedForClaude.text).has(forCodex), listedForClaude.text)
  assert.ok(listedForClaude.text.includes('other: quest is for codex'), listedForClaude.text)
  const crossClaim = await claude.send('claim_quest', { id: forCodex })
  assert.equal(crossClaim.error, false, crossClaim.text)
  assert.ok(crossClaim.text.includes('quest is for codex'), crossClaim.text)
  assert.equal((await claude.send('abandon_quest', { id: forCodex, reason: 'handing to codex' })).error, false)
  const codex = await open(memory.token, 'codex-mcp-client')
  const codexClaim = await codex.send('claim_quest', { id: forCodex })
  assert.equal(codexClaim.error, false, codexClaim.text)
  assert.ok(!codexClaim.text.includes('tagged for another agent/scope'), codexClaim.text)
  const bClaim = await b.send('claim_quest', { id: forA })
  assert.equal(bClaim.error, false, bClaim.text)
  assert.ok(bClaim.text.includes('quest is for r47-a8'), bClaim.text)
  assert.equal((await b.send('abandon_quest', { id: forA, reason: 'handing to r47-a8' })).error, false)
  // The same profile again, in a session of its own.
  const a = await open(memory.token, 'r47-a8-app')
  const aClaim = await a.send('claim_quest', { id: forA })
  assert.equal(aClaim.error, false, aClaim.text)
  assert.ok(!aClaim.text.includes('tagged for another agent/scope'), aClaim.text)
})

test('R47 list_quests shows all owner quests with advisory tags and honors explicit state, mine, tag and context filters', { skip: SKIP }, async () => {
  const poster = await agent('r47-post10', 'both')
  const a = await agent('r47-a9')
  const home = await agent('r47-home9', 'personal')
  const w = await post(poster, { context: 'work', tags: ['r47t'] })
  const p = await post(poster, { context: 'personal' })
  const b = await post(poster, { context: 'both' })
  const w2 = await post(poster, { context: 'work' })
  const d = await post(poster, { context: 'work' })
  assert.equal((await a.send('claim_quest', { id: w2 })).error, false)
  assert.equal((await a.send('claim_quest', { id: d })).error, false)
  const evidence = `Checked ${nonce()} by hand.`
  assert.equal((await a.send('complete_quest', { id: d, evidence, entry_id: await entryBy(a) })).error, false)
  // R84 (like-vincent #89): with no context, a work agent sees its own realm and is told how many it left out.
  const defaultList = await a.send('list_quests', {})
  const mine = listed(defaultList.text)
  assert.ok(mine.has(w) && mine.has(b) && !mine.has(p), [...mine].join(','))
  assert.ok(!mine.has(d), [...mine].join(','))
  assert.match(defaultList.text.split('\n')[0], /[1-9]\d* more in other realms \(context: all\)\./)
  const bothList = await poster.send('list_quests', {})
  assert.ok(listed(bothList.text).has(w) && listed(bothList.text).has(p) && listed(bothList.text).has(b), bothList.text)
  assert.equal(bothList.text.split('more in other realms').length - 1, 0)
  const workOnly = listed((await a.send('list_quests', { context: 'work' })).text)
  assert.ok(workOnly.has(w) && workOnly.has(b) && !workOnly.has(p), [...workOnly].join(','))
  const personalOnly = listed((await home.send('list_quests', { context: 'personal' })).text)
  assert.ok(personalOnly.has(p) && personalOnly.has(b) && !personalOnly.has(w), [...personalOnly].join(','))
  const all = listed((await poster.send('list_quests', { context: 'all' })).text)
  assert.ok(all.has(w) && all.has(p) && all.has(b), [...all].join(','))
  const crossVisible = listed((await a.send('list_quests', { context: 'all' })).text)
  assert.ok(crossVisible.has(w) && crossVisible.has(b) && crossVisible.has(p), [...crossVisible].join(','))
  const tagged = listed((await a.send('list_quests', { tag: 'r47t' })).text)
  assert.ok(tagged.has(w) && !tagged.has(b), [...tagged].join(','))
  const own = listed((await a.send('list_quests', { show: 'mine' })).text)
  assert.ok(own.has(w2) && own.has(d) && !own.has(w), [...own].join(','))
  const done = await a.send('list_quests', { show: 'done' })
  assert.ok(listed(done.text).has(d), done.text)
  assert.ok(done.text.includes(evidence), done.text)
})

test('R84 list_quests says its default is the caller\'s realm', { skip: SKIP }, async () => {
  const s = await open()
  const r = await bed.call('POST', '/mcp', { ...bearer(memory.token), 'mcp-session-id': s.id }, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
  const tool = JSON.parse(r.text).result.tools.find((t: { name: string }) => t.name === 'list_quests')
  assert.ok(tool.description.includes('Default: your own realm'), tool.description)
  assert.equal(tool.description.split('Default: all').length - 1, 0)
})

test('R47 recall finds a completed quest', { skip: SKIP }, async () => {
  const poster = await agent('r47-post11')
  const a = await agent('r47-a10')
  const m = marker()
  const id = await post(poster, { title: `Rename the ${m} pages` })
  assert.equal((await a.send('claim_quest', { id })).error, false)
  assert.equal((await a.send('complete_quest', { id, evidence: 'Renamed all eleven pages.', entry_id: await entryBy(a) })).error, false)
  // Every arm finds it once the embedding sync has run, as it does in production a minute after the write.
  sql(`delete from memory.setting where name = 'embed_sync_status'`)
  const sync = await bed.call('POST', '/embeddings/sync', bearer(memory.cronSecret))
  assert.equal(sync.status, 202, sync.text)
  await waitFor(() => {
    const [row] = sql(`select value from memory.setting where name = 'embed_sync_status'`)
    const v = row && JSON.parse(row.value)
    return v && !v.running ? v : null
  }, 60_000, 'the embedding sync')
  const reader = await agent('r47-reader')
  const r = await reader.send('recall', { query: `What did agents do about the ${m} pages?` })
  assert.equal(r.error, false, r.text)
  assert.ok(r.text.includes(`Quest #${id} done:`), r.text)
})

test('R47 quests link artifacts memory holds', { skip: SKIP }, async () => {
  const poster = await agent('r47-post12')
  const a = await agent('r47-a11')
  const text = `The plan, ${nonce()}: fix each link, then run the checker.`
  const wrote = await poster.send('remember', note(`plan ${nonce()}`, { artifacts: [{ name: 'plan.md', kind: 'document', text }] }))
  assert.equal(wrote.error, false, wrote.text)
  const sha = (/Blob plan\.md: ([0-9a-f]{64})/.exec(wrote.text) ?? assert.fail(wrote.text))[1]
  const id = await post(poster, { artifacts: [{ name: 'plan.md', sha256: sha }] })
  assert.deepEqual(sql(`select quest_id::int as quest_id, name, sha256 from memory.quest_blob where quest_id = ${id}`),
    [{ quest_id: id, name: 'plan.md', sha256: sha }])
  const claimed = await a.send('claim_quest', { id })
  assert.ok(claimed.text.includes('plan.md') && claimed.text.includes(sha), claimed.text)
  const before = countOf('quest', 'true')
  const bad = await poster.send('post_quest', { title: 'Bad artifact', brief: 'A brief.', done_when: 'Done.',
    artifacts: [{ name: 'x.md', sha256: 'a'.repeat(64) }] })
  assert.equal(bad.error, true, bad.text)
  assert.equal(countOf('quest', 'true'), before)
})

test('R47 the groom flags quests open over 30 days', { skip: SKIP }, async () => {
  const poster = await agent('r47-post13')
  const old = await post(poster)
  const young = await post(poster)
  sql(`update memory.quest set created_at = now() - interval '31 days' where id = ${old}`)
  sql(`update memory.quest set created_at = now() - interval '29 days' where id = ${young}`)
  const r = await bed.call('GET', '/api/v1/groom/sessions', bearer(memory.adminToken))
  assert.equal(r.status, 200, r.text)
  const stale: number[] = JSON.parse(r.text).stale_quests.map((q: { id: number }) => Number(q.id))
  assert.ok(stale.includes(old), JSON.stringify(stale))
  assert.ok(!stale.includes(young), JSON.stringify(stale))
})

test('R47 list_quests stays fast over 5,000 quests', { skip: SKIP }, async () => {
  const s = await agent('r47-perf')
  sql(`insert into memory.quest (title, brief, done_when, context, posted_by, posted_device, state, claimed_by, evidence, closed_at)
    select 'Seeded ' || g, 'A seeded brief.', 'Seeded done.', 'work', 'r47-seed', 'clyde-test',
      case when g <= 4000 then 'done' else 'open' end, case when g <= 4000 then 'r47-seed' end,
      case when g <= 4000 then 'Seeded evidence.' end, case when g <= 4000 then now() end
    from generate_series(1, 5000) g`)
  sql('analyze memory.quest')
  const times: number[] = []
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now()
    const r = await s.send('list_quests', {})
    times.push(performance.now() - t0)
    assert.equal(r.error, false, r.text)
    assert.ok([...r.text.matchAll(/^- #\d+ /gm)].length <= 20, r.text)
  }
  times.sort((a, b) => a - b)
  assert.ok(times[2] < 1000, `median ${times[2]} ms`)
  sql(`delete from memory.quest where posted_by = 'r47-seed'`)
})

test('R47 tools/list includes Paseo dispatch and the quest tools and the instructions teach the flow', { skip: SKIP }, async () => {
  const init = await bed.call('POST', '/mcp', bearer(memory.token),
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'r47-tools' } } })
  const instructions: string = JSON.parse(init.text).result.instructions
  for (const t of ['post_quest', 'claim_quest', 'update_quest', 'complete_quest']) assert.ok(instructions.includes(t), t)
  const list = await bed.call('POST', '/mcp', { ...bearer(memory.token), 'mcp-session-id': String(init.headers['mcp-session-id']) },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const tools: Record<string, any> = Object.fromEntries(JSON.parse(list.text).result.tools.map((t: any) => [t.name, t]))
  const required = (name: string) => tools[name]?.inputSchema.required ?? []
  assert.deepEqual(required('post_quest'), ['title', 'brief', 'done_when'])
  assert.deepEqual(required('list_quests'), [])
  assert.deepEqual(required('claim_quest'), ['id'])
  assert.deepEqual(required('update_quest'), ['id', 'note'])
  assert.deepEqual(required('complete_quest'), ['id', 'evidence', 'entry_id'])
  assert.deepEqual(required('abandon_quest'), ['id', 'reason'])
  const before: Record<string, string[]> = {
    register_agent: ['name', 'context', 'surface', 'description'], recall: ['query'], recall_more: ['retrieval_id'], get_entry: ['id'],
    get_blob: ['sha256'], upload_blob: ['sha256', 'size'], remember: ['pattern', 'title', 'body', 'evidence'], feedback: ['retrieval_id'],
    post_message: ['body'], check_messages: [], ack_messages: ['ids'], dismiss_messages: [],
  }
  for (const [name, req] of Object.entries(before)) assert.deepEqual(required(name), req, name)
  assert.deepEqual(required('dispatch_quest'), ['action'])
  assert.equal(Object.keys(tools).length, 26, '19, plus blame and search_archive (R85), access_group, move_quest, amnestics, forget and redact')
})

test('Paseo dispatchprioritizes urgent work, fences acknowledgements, and recovers the same lease', {skip: SKIP}, async () => {
  const poster = await agent('r47-paseo-poster');
  const [alice,bob] = await Promise.all([agent('paseo-dispatch-a'),agent('paseo-dispatch-b')]);
  const tag = 'paseotest';
  const normal = await post(poster,{tags:[tag]});
  const urgent = await post(poster,{priority:'urgent',tags:[tag]});
  const peek = await alice.send('dispatch_quest',{action:'peek',areas:[tag]});
  assert.equal(peek.error,false,peek.text);
  assert.equal(JSON.parse(peek.text).id,urgent);
  const claims = await Promise.all([alice,bob].map(a => a.send('dispatch_quest',{action:'claim',id:urgent,areas:[tag]})));
  const winners = claims.flatMap((c,i) => c.error ? [] : [{ session:[alice,bob][i], job:JSON.parse(c.text) }]);
  assert.equal(winners.length,1);
  const {session,job} = winners[0];
  const ack = {action:'ack',id:urgent,run:'r-'+job.assignment,assignment:job.assignment};
  assert.ok((await session.send('dispatch_quest',{...ack,assignment:'stale'})).error);
  assert.equal(JSON.parse((await session.send('dispatch_quest',ack)).text).run,ack.run);
  assert.equal(JSON.parse((await session.send('dispatch_quest',{action:'peek',areas:[tag]})).text).assignment,job.assignment);
  sql(`update memory.quest set lease_until = now() - interval '1 hour' where id = ${urgent}`);
  assert.equal(JSON.parse((await session.send('dispatch_quest',{action:'peek',areas:[tag]})).text).assignment,job.assignment);
  assert.equal(quest(normal).state,'open');
  // Exclusive manual vs automatic claim: while holding a dispatched quest, manual claim of another quest is refused.
  assert.ok((await session.send('claim_quest', { id: normal })).error);
  // Stale acked lease (>24h past lease_until) reopens and clears dispatch_id/dispatch_run cleanly.
  sql(`update memory.quest set lease_until = now() - interval '25 hours' where id = ${urgent}`);
  assert.equal(JSON.parse((await session.send('dispatch_quest', { action: 'peek', areas: [tag] })).text).id, urgent);
  const reopened = quest(urgent);
  assert.equal(reopened.state, 'open');
  assert.equal(reopened.dispatch_id, null);
  assert.equal(reopened.dispatch_run, null);
  // Conversely, a manual claim blocks auto-dispatch until released or completed.
  assert.equal((await session.send('claim_quest', { id: normal })).error, false);
  assert.equal((await session.send('dispatch_quest', { action: 'peek', areas: [tag] })).text, 'null');
  assert.ok((await session.send('dispatch_quest', { action: 'claim', id: urgent, areas: [tag] })).error);
  assert.equal((await session.send('abandon_quest', { id: normal, reason: 'done testing exclusivity' })).error, false);
});

test('Paseo account board sees other projects and claimed jobs while auto-dispatch still scopes workers', {skip:SKIP}, async()=>{
  const poster=await agent('paseo-global-author'), assignee=await agent('paseo-global-writer')
  await assignee.send('register_agent',{name:'paseo-global-writer',surface:'paseo',description:'Test writer',context:'work',projects:['owner/one'],strict_projects:true})
  const tag=`paseoscope${nonce()}`
  const outside=await post(poster,{project:'owner/two',tags:[tag]}),owned=await post(poster,{project:'owner/one',tags:[tag]})
  assert.equal((await assignee.send('claim_quest',{id:owned})).error,false)
  const display=await open(memory.token,'clyde-paseo-board')
  const list=await display.send('list_quests',{show:'board',after:outside-1,limit:1})
  assert.equal(list.error,false,list.text)
  const first=JSON.parse(list.text.split('\n')[0]);assert.equal(first.quests[0].id,outside);assert.equal(first.after,outside)
  const second=JSON.parse((await display.send('list_quests',{show:'board',after:first.after})).text.split('\n')[0])
  assert.ok(second.quests.some((q:any)=>q.id===owned && q.state==='claimed'))
  assert.ok((await assignee.send('list_quests',{show:'board'})).error)
  assert.equal((await assignee.send('dispatch_quest',{action:'peek',areas:[tag]})).text,'null')
})

// ------------------------------------------------------------------ the tests below empty tables or reset every quest

test('R47 the migration purges junk deliveries and keeps real ones', { skip: SKIP }, async () => {
  sql(`insert into memory.agent (name, context, surface, description, registered_by) values ('r47-reg2', 'work', 'claude-code', 'Tier 3.', 'clyde-test')`)
  const [m] = sql(`insert into memory.message (sender, recipient, body) values ('claude', 'all', 'r47 junk ${nonce()}') returning id`)
  sql(`insert into memory.message_delivery (message_id, recipient) select ${m.id}, n
    from unnest(array['check', 'install-sh', 'acceptance-check', 'codex', 'r47-reg2']) n`)
  applyOld(MIGRATION)
  const live = () => sql(`select recipient from memory.message_delivery where message_id = ${m.id} and acked_at is null and dropped_at is null
    order by recipient`).map((r) => r.recipient)
  assert.deepEqual(live(), ['codex', 'r47-reg2'])
  const total = countOf('message_delivery', 'true')
  applyOld(MIGRATION)
  assert.deepEqual(live(), ['codex', 'r47-reg2'])
  assert.equal(countOf('message_delivery', 'true'), total, 'a second apply changes nothing')
})

let hookToken = ''

test('R47 SessionStart shows the board in at most 5 lines', { skip: SKIP }, async () => {
  hookToken = newDevice('r47-hookdev')
  await agent('r47-hook', 'work', hookToken, 'claude-code')
  const poster = await agent('r47-post14', 'both')
  sql(`update memory.message_delivery set acked_at = now() where recipient = 'claude' and acked_at is null and dropped_at is null`)
  sql(`update memory.quest set state = 'abandoned', closed_at = now(), claimed_by = null, lease_until = null where state in ('open', 'claimed')`)
  const ids = sql(`with m as (insert into memory.message (sender, recipient, body) select 'codex', 'claude', 'r47 board ' || g
      from generate_series(1, 2) g returning id)
    insert into memory.message_delivery (message_id, recipient) select id, 'claude' from m returning message_id as id`).map((r) => Number(r.id))
  for (let i = 0; i < 6; i++) await post(poster, { context: 'work' })
  const personal = `Personal errand ${nonce()}`
  await post(poster, { context: 'personal', title: personal })
  const start = await bed.call('POST', '/hooks/SessionStart?agent=claude', hookAuth(hookToken), { session_id: `r47-${nonce()}` })
  assert.equal(start.status, 200, start.text)
  const got = lines(start.text)
  assert.ok(got.length >= 1 && got.length <= 5, start.text)
  assert.match(got[0], /^memory board: 2 unread messages, 6 open quests.* ack_messages closes a message/)
  assert.ok(!start.text.includes(personal), start.text)
  for (const id of ids) {
    assert.deepEqual(sql(`select acked_at, delivered_count from memory.message_delivery where message_id = ${id}`)[0], { acked_at: null, delivered_count: 1 }, `message ${id} is shown and left open`)
  }
  assert.equal((await bed.call('GET', '/messages/claude', hookAuth(hookToken))).text, '')
  sql(`update memory.quest set state = 'abandoned', closed_at = now() where state = 'open'`)
  const empty = await bed.call('POST', '/hooks/SessionStart?agent=claude', hookAuth(hookToken), { session_id: `r47-${nonce()}` })
  assert.equal(empty.status, 200)
  assert.equal(empty.text, '')
})

test('R47 the hook inbox shows a new quest once', { skip: SKIP }, async () => {
  assert.ok(hookToken, 'runs after the SessionStart test')
  const poster = await agent('r47-post15')
  const id = await post(poster, { context: 'work' })
  const first = await bed.call('GET', '/messages/claude', hookAuth(hookToken))
  assert.equal(first.status, 200, first.text)
  assert.ok(lines(first.text).length <= 5, first.text)
  assert.equal(first.text.split(`quest #${id}`).length - 1, 1, first.text)
  assert.equal((await bed.call('GET', '/messages/claude', hookAuth(hookToken))).text, '')

  // Quest #43: a quest assigned by named agent appears on that agent's SessionStart board via its client family hook.
  const namedId = await post(poster, { context: 'work', for: 'r47-hook', title: `Named target ${nonce()}` })
  const namedBoard = await bed.call('POST', '/hooks/SessionStart?agent=claude', hookAuth(hookToken), { session_id: `r47-named-${nonce()}` })
  assert.equal(namedBoard.status, 200, namedBoard.text)
  assert.ok(namedBoard.text.includes(`quest #${namedId}`), `expected named quest #${namedId} on board: ${namedBoard.text}`)
})

test('R47 all reaches registered agents and claude and codex, never unregistered names', { skip: SKIP }, async () => {
  sql(`delete from memory.message`)
  sql(`delete from memory.mcp_client`)
  sql(`delete from memory.event where agent is not null`)
  sql(`update memory.agent set last_seen = now() - interval '40 days'`)
  sql(`insert into memory.agent (name, context, surface, description, registered_by, last_seen) values
    ('r47-reg', 'work', 'claude-code', 'Tier 3.', 'clyde-test', now()),
    ('r47-gone', 'work', 'claude-code', 'Tier 3.', 'clyde-test', now() - interval '40 days')`)
  sql(`insert into memory.event (event, payload, agent, received_at) values
    ('SessionStart', '{}', 'check', now() - interval '1 day'), ('SessionStart', '{}', 'install-sh', now() - interval '1 day')`)
  sql(`insert into memory.mcp_client (session_id, client) values ('r47-junk-${nonce()}', 'acceptance-check')`)
  await open(memory.token, 'codex-mcp-client')
  const claude = await open(memory.token, 'claude-code')
  const said = await claude.send('post_message', { to: 'all', body: `Everyone, r47 ${nonce()}.` })
  const id = Number((/^Posted message (\d+) to all\.$/.exec(said.text) ?? assert.fail(said.text))[1])
  assert.deepEqual(sql(`select recipient from memory.message_delivery where message_id = ${id} order by recipient`).map((r) => r.recipient),
    ['codex', 'r47-reg'])
})
