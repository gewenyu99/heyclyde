/**
 * Tier 3: the pickup pile, and one chat per quest. The desk (a signed-in computer's board, not an agent) moves quests between
 * bins and the pile and starts them. Against the real memory function.
 *
 * The pile and its two places belong to the owner, so every test starts by withdrawing what the last one left.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { bearer, bedFor, idOf, nonce, note } from './bed.ts'
import { background, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedFor>
type Reply = { text: string; error: boolean }
type Chat = { id: string; send: (name: string, args?: Record<string, unknown>) => Promise<Reply> }

before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  bed = bedFor(memory)
})
after(async () => {
  await memory?.close()
})
beforeEach(() => {
  if (!SKIP) sql(`update memory.quest set state = 'abandoned', lease_until = null where state in ('open', 'claimed') returning id`)
})

async function open(client: string, token = memory.token): Promise<Chat> {
  const init = await bed.call('POST', '/mcp', bearer(token),
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: client } } })
  const id = String(init.headers['mcp-session-id'])
  const send = async (name: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const r = await bed.call('POST', '/mcp', { ...bearer(token), 'mcp-session-id': id },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
    const body = JSON.parse(r.text)
    if (!body.result) return { text: JSON.stringify(body.error), error: true }
    return { text: body.result.content[0].text as string, error: Boolean(body.result.isError) }
  }
  return { id, send }
}
/** A chat of the agent `name`. Two chats of one agent share the client name, as two Claude Code chats do. */
async function chat(name: string): Promise<Chat> {
  const s = await open(`${name}-app`)
  const r = await s.send('register_agent', { name, context: 'work', surface: 'claude-code', description: `${name}, a tier 3 agent.` })
  assert.equal(r.error, false, r.text)
  return s
}
const desk = () => open('clyde-orca-desk')

async function post(s: Chat, extra: Record<string, unknown> = {}): Promise<number> {
  const r = await s.send('post_quest', {
    title: `Fix the docs links ${nonce()}`, brief: 'The docs links point at old pages.', done_when: 'Every link answers 200.',
    project: 'owner/docs', ...extra,
  })
  assert.equal(r.error, false, r.text)
  return Number(/^Posted quest #(\d+): /.exec(r.text)![1])
}
const json = (r: Reply) => {
  assert.equal(r.error, false, r.text)
  return JSON.parse(r.text.split('\n')[0])
}
const quest = (id: number) => sql(`select * from memory.quest where id = ${id}`)[0]
const pile = () => sql(`select id from memory.quest where state = 'open' and pile_rank is not null order by pile_rank, id`).map((r) => Number(r.id))
const start = async (d: Chat, args: Record<string, unknown> = { from: 'pile' }) => json(await d.send('start_quest', args))
const older = (id: number, column: string, minutes: number) =>
  sql(`update memory.quest set ${column} = ${column} - interval '${minutes} minutes' where id = ${id} returning id`)

// Pickup was meant to be automatic for urgent work only. A high quest entering by itself would start work nobody asked for.
test('an urgent quest goes on top of the pile as it is posted, and any other waits to be moved', { skip: SKIP }, async () => {
  const poster = await chat('pile-post1'), d = await desk()
  const high = await post(poster, { priority: 'high' }), first = await post(poster, { priority: 'urgent' })
  assert.deepEqual(pile(), [first])
  assert.equal((await d.send('move_quest', { id: high, to: 'pile' })).error, false)
  const second = await post(poster, { priority: 'urgent' })
  assert.deepEqual(pile(), [second, first, high])
})

// Quests only the person can do, and quests for another agent, must never start by themselves, urgent or not.
test('only-you quests and quests for other agents stay out of the pile', { skip: SKIP }, async () => {
  const poster = await chat('pile-post2'), d = await desk()
  const mine = await post(poster, { priority: 'urgent', tags: ['wen'] }), other = await post(poster, { priority: 'urgent', for: 'carbon' })
  assert.deepEqual(pile(), [])
  for (const id of [mine, other]) assert.equal((await d.send('move_quest', { id, to: 'pile' })).error, true)
  assert.deepEqual(pile(), [])
  assert.equal((await d.send('start_quest', { from: 'desk', id: mine })).error, true)
  assert.equal(quest(mine).started_at, null)
  const forClaude = await post(poster, { priority: 'urgent', for: 'claude' })
  assert.deepEqual(pile(), [forClaude])
})

// The desk could start Codex, and the board still turned its quests away, so none ever reached the pile.
test('a quest for Codex goes in the pile, by itself when urgent, and the desk can start it', { skip: SKIP }, async () => {
  const poster = await chat('pile-codex'), d = await desk()
  const urgent = await post(poster, { priority: 'urgent', for: 'codex' }), dragged = await post(poster, { for: 'codex' })
  assert.deepEqual(pile(), [urgent])
  assert.equal((await d.send('move_quest', { id: dragged, to: 'pile' })).error, false)
  assert.deepEqual(pile(), [urgent, dragged])
  assert.equal(JSON.parse((await d.send('start_quest', { from: 'pile' })).text).quest.id, urgent)
})

// Dragging had nowhere to go: no call could change a posted quest. The order must be the one the person made.
test('moving a quest sets its bin or its place in the pile, and leaves the others alone', { skip: SKIP }, async () => {
  const poster = await chat('pile-post3'), d = await desk()
  const [a, b, c] = [await post(poster), await post(poster), await post(poster)]
  for (const id of [a, b]) await d.send('move_quest', { id, to: 'pile' })
  await d.send('move_quest', { id: c, to: 'pile', before: b })
  assert.deepEqual(pile(), [a, c, b])
  await d.send('move_quest', { id: b, to: 'pile', before: a })
  assert.deepEqual(pile(), [b, a, c])
  const moved = json(await d.send('move_quest', { id: a, to: 'low', project: 'owner/site' }))
  assert.deepEqual([moved.quest.priority, moved.quest.project, moved.quest.pile_rank], ['low', 'owner/site', null])
  assert.deepEqual(pile(), [b, c])
  assert.equal((await d.send('move_quest', { id: b, to: 'wall' })).error, false)
  assert.deepEqual([pile(), quest(b).priority], [[c], 'normal'])
  assert.equal((await d.send('move_quest', { id: c, to: 'somewhere' })).error, true)
  assert.deepEqual(pile(), [c])
})

// Accept and pickup could each open a chat for one quest, and so could a double click.
test('two starts of one quest start it once', { skip: SKIP }, async () => {
  const poster = await chat('pile-post4'), [d, e] = [await desk(), await desk()]
  const id = await post(poster, { priority: 'urgent' })
  const [x, y] = await Promise.all([start(d), start(e)])
  assert.deepEqual([x, y].filter((r) => r.quest).map((r) => [r.quest.id, r.again]), [[id, false]])
  assert.equal([x, y].find((r) => !r.quest).reason, 'empty')
  // A click on the note a moment later gets the same start back, so the desk opens no second chat.
  const click = await start(d, { from: 'desk', id })
  assert.equal(click.again, true)
  assert.equal(click.quest.started_at, [x, y].find((r) => r.quest)!.quest.started_at)
})

// Nothing capped pickup but a check made before the start, so checks close together could run any number at once.
test('two picked-up quests work at once, waiting ones free their place, and five may wait', { skip: SKIP }, async () => {
  const poster = await chat('pile-post5'), d = await desk()
  const ids: number[] = []
  for (let i = 0; i < 9; i++) ids.push(await post(poster))
  for (const id of ids) await d.send('move_quest', { id, to: 'pile' })
  assert.deepEqual((await Promise.all([start(d), start(d), start(d)])).map((r) => r.reason ?? 'started').sort(), ['full', 'started', 'started'])
  const running = ids.slice(0, 2)
  for (let n = 1; n <= 4; n++) {
    const r = await start(d, { from: 'pile', waiting: running.slice(0, n) })
    assert.equal(r.quest?.id, ids[n + 1], `with ${n} waiting`)
    running.push(r.quest.id)
  }
  // Four wait and two work, so it's full. Five waiting is full even with a place free.
  assert.equal((await start(d, { from: 'pile', waiting: running.slice(0, 4) })).reason, 'full')
  assert.equal((await start(d, { from: 'pile', waiting: running.slice(0, 5) })).reason, 'full')
  // A quest Vincent accepted by hand takes no place.
  assert.equal((await start(d, { from: 'desk', id: ids[8] })).again, false)
})

// An urgent quest whose agent died went straight back in the pile, and would have restarted for ever.
test('a picked-up quest that stops goes to the wall and never back in the pile by itself', { skip: SKIP }, async () => {
  const poster = await chat('pile-post6'), d = await desk(), worker = await chat('pile-w6')
  const id = await post(poster, { priority: 'urgent' })
  await start(d)
  assert.equal((await worker.send('claim_quest', { id })).error, false)
  sql(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id} returning id`)
  assert.equal((await start(d)).reason, 'empty')
  const q = quest(id)
  assert.deepEqual([q.state, q.pile_rank], ['open', null])
  assert.ok(q.stopped_at, 'the wall can tell it stopped early from one that never started')
  // Put back in by hand, it starts again as new.
  await d.send('move_quest', { id, to: 'pile' })
  assert.deepEqual([quest(id).started_at, quest(id).stopped_at], [null, null])
  assert.equal((await start(d)).quest.id, id)
})

// A start whose chat never appeared would hold its place until someone noticed.
test('a start nobody claims gives its place back after 10 minutes and can be accepted again', { skip: SKIP }, async () => {
  const poster = await chat('pile-post7'), d = await desk()
  const ids = [await post(poster), await post(poster), await post(poster)]
  for (const id of ids) await d.send('move_quest', { id, to: 'pile' })
  await start(d)
  await start(d)
  assert.equal((await d.send('move_quest', { id: ids[0], to: 'pile' })).error, true, 'it is still starting')
  older(ids[0], 'started_at', 11)
  assert.equal((await start(d)).quest.id, ids[2])
  assert.equal((await start(d, { from: 'desk', id: ids[0] })).again, false)
})

// Orca refusing to start a chat used up the quest: it left the pile and nothing ran.
test('a refused start puts the quest back on top, and only that start can', { skip: SKIP }, async () => {
  const poster = await chat('pile-post8'), d = await desk()
  const ids = [await post(poster), await post(poster)]
  for (const id of ids) await d.send('move_quest', { id, to: 'pile' })
  const { quest: q } = await start(d)
  assert.equal((await d.send('start_quest', { id: q.id, started_at: '2026-01-01T00:00:00.000Z', refused: true })).error, true)
  assert.deepEqual(pile(), [ids[1]])
  assert.equal((await d.send('start_quest', { id: q.id, started_at: q.started_at, refused: true })).error, false)
  assert.deepEqual([pile(), quest(q.id).started_at], [ids, null])
})

// A workspace needs a repo. One quest without a repo must not block the ones behind it.
test('a quest with no repo waits for one while the next starts', { skip: SKIP }, async () => {
  const poster = await chat('pile-post9'), d = await desk()
  const bare = await post(poster, { project: undefined }), ready = await post(poster)
  for (const id of [bare, ready]) await d.send('move_quest', { id, to: 'pile' })
  assert.equal((await start(d)).quest.id, ready)
  assert.equal((await start(d)).reason, 'needs_repo')
  assert.equal((await start(d, { from: 'desk', id: bare })).reason, 'needs_repo')
  await d.send('move_quest', { id: bare, to: 'pile', project: 'owner/docs' })
  assert.equal((await start(d)).quest.id, bare)
})

// One quest for a repo this computer doesn't have would hold up everything under it.
test('the desk can pass over quests whose repo it has no checkout of', { skip: SKIP }, async () => {
  const poster = await chat('pile-post15'), d = await desk()
  const away = await post(poster), here = await post(poster)
  for (const id of [away, here]) await d.send('move_quest', { id, to: 'pile' })
  assert.equal((await start(d, { from: 'pile', skip: [away] })).quest?.id, here)
  assert.deepEqual(pile(), [away])
  assert.equal((await start(d, { from: 'pile', skip: [away] })).reason, 'needs_repo')
  assert.equal((await start(d)).quest?.id, away)
})

// An agent from the pile could have kept the pile full on its own. Any other agent moves quests when the person asks.
test('an agent moves quests, but a chat that came from the pile never fills it', { skip: SKIP }, async () => {
  const poster = await chat('pile-post10'), d = await desk(), worker = await chat('pile-w10')
  const [a, b] = [await post(poster), await post(poster)]
  assert.equal((await poster.send('move_quest', { id: a, to: 'pile' })).error, false)
  await start(d)
  assert.equal((await worker.send('claim_quest', { id: a })).error, false)
  assert.equal((await worker.send('move_quest', { id: b, to: 'pile' })).error, true)
  const urgent = await post(worker, { priority: 'urgent' })
  assert.deepEqual([pile(), quest(urgent).state], [[], 'open'])
  // Its claim is the person's to take back, not another agent's.
  assert.equal((await poster.send('move_quest', { id: a, to: 'wall' })).error, true)
  assert.equal(quest(a).state, 'claimed')
  assert.equal((await d.send('move_quest', { id: a, to: 'wall' })).error, false)
  assert.deepEqual([quest(a).state, quest(a).claimed_by, quest(a).pile_rank], ['open', null, null])
})

// start_quest opens agents on the person's computer, so an agent must not reach it or be told about it.
test('only the signed-in desk starts quests, and no agent sees the tool', { skip: SKIP }, async () => {
  const worker = await chat('pile-w11')
  const id = await post(worker, { priority: 'urgent' })
  for (const args of [{ from: 'pile' }, { from: 'desk', id }]) assert.equal((await worker.send('start_quest', args)).error, true)
  assert.deepEqual([pile(), quest(id).started_at], [[id], null])
  const list = await bed.call('POST', '/mcp', { ...bearer(memory.token), 'mcp-session-id': worker.id }, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const names = JSON.parse(list.text).result.tools.map((t: { name: string }) => t.name)
  assert.deepEqual([names.includes('move_quest'), names.includes('start_quest'), names.includes('restart_quest')], [true, false, false])
  const board = json(await (await desk()).send('list_quests', { show: 'board', after: id - 1 }))
  assert.equal(board.quests[0].id, id)
  for (const key of ['pile_rank', 'started_at', 'started_from', 'stopped_at', 'lease_until', 'only_you', 'created_at', 'updated_at']) assert.ok(key in board.quests[0], key)
})

// The wall had no way to drop a quest, and only its poster could withdraw it. Throwing one away can be a slip, so it has to come back whole.
test('the person throws a quest away and takes it back out, and an agent can do neither', { skip: SKIP }, async () => {
  const worker = await chat('pile-w12'), d = await desk()
  const id = await post(worker, { priority: 'urgent' })
  assert.equal((await worker.send('move_quest', { id, to: 'trash' })).error, true)
  assert.equal(json(await d.send('move_quest', { id, to: 'trash' })).quest.state, 'abandoned')
  assert.deepEqual([pile(), (await worker.send('claim_quest', { id })).error], [[], true])
  for (const [who, to] of [[worker, 'wall'], [d, 'pile'], [d, 'high']] as const) assert.equal((await who.send('move_quest', { id, to })).error, true, to)
  const back = json(await d.send('move_quest', { id, to: 'wall' })).quest
  assert.deepEqual([back.state, back.priority, back.pile_rank, quest(id).closed_at], ['open', 'urgent', null, null])
  assert.equal((await worker.send('claim_quest', { id })).error, false)
  assert.equal((await d.send('move_quest', { id, to: 'trash' })).error, true, 'an agent is on it')
})

// Two Claude Code chats share one agent name, so the second could claim, close or withdraw the first one's quest, and its calls
// kept a dead chat's lease alive.
test('a quest belongs to one chat, even against another chat of the same agent', { skip: SKIP }, async () => {
  const a = await chat('pile-twin'), b = await chat('pile-twin')
  const id = await post(a)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  assert.equal((await b.send('claim_quest', { id })).error, true)
  const made = await b.send('remember', note(`twin work ${nonce()}`))
  assert.equal((await b.send('complete_quest', { id, evidence: 'Done elsewhere.', entry_id: idOf(made.text) })).error, true)
  assert.equal((await b.send('abandon_quest', { id, reason: 'Not needed.' })).error, true)
  assert.equal((await b.send('update_quest', { id, note: 'From the other chat.' })).error, false)
  assert.deepEqual(sql(`select kind from memory.quest_note where quest_id = ${id} and body = 'From the other chat.'`), [{ kind: 'comment' }])
  const q = quest(id)
  assert.deepEqual([q.state, q.claimed_session], ['claimed', a.id])
  sql(`update memory.quest set lease_until = now() + interval '20 minutes' where id = ${id} returning id`)
  const pinned = quest(id).lease_until
  await b.send('recall', { query: 'oolong temperature' })
  assert.equal(quest(id).lease_until, pinned, "the other chat's call renews nothing")
  await a.send('recall', { query: 'oolong temperature' })
  assert.notEqual(quest(id).lease_until, pinned, "the holder's does")
})

// A chat gets a new connection when it's reopened. Going by the connection alone would lock it out of its own quest.
test('a reopened chat keeps its quest once its hook has tied both connections to the chat', { skip: SKIP }, async () => {
  const a = await chat('pile-reopen'), id = await post(a), app = `chat-${randomBytes(6).toString('hex')}`
  const tie = (s: Chat) => sql(`update memory.mcp_session set claude_session_id = '${app}' where id = '${s.id}' returning id`)
  await a.send('recall', { query: 'oolong temperature' })
  tie(a)
  assert.equal((await a.send('claim_quest', { id })).error, false)
  const again = await chat('pile-reopen')
  const made = await again.send('remember', note(`reopened work ${nonce()}`))
  const early = await again.send('complete_quest', { id, evidence: 'All links answer 200.', entry_id: idOf(made.text) })
  assert.equal(early.error, true)
  assert.match(early.text, /recall/, 'the refusal says how to get the quest back')
  await again.send('recall', { query: 'oolong temperature' })
  assert.equal(tie(again).length, 1)
  assert.equal((await again.send('update_quest', { id, note: 'Back after a restart.' })).error, false)
  assert.deepEqual(sql(`select kind from memory.quest_note where quest_id = ${id} and body = 'Back after a restart.'`), [{ kind: 'progress' }])
  assert.equal((await again.send('complete_quest', { id, evidence: 'All links answer 200.', entry_id: idOf(made.text) })).error, false)
  assert.equal(quest(id).state, 'done')
})

// The desk's key is a computer's own token. Another owner's computer must not see, move or start these quests.
test("another owner's desk can't move or start a quest", { skip: SKIP }, async () => {
  const poster = await chat('pile-post14'), id = await post(poster, { priority: 'urgent' })
  const token = `device-${randomBytes(8).toString('hex')}`
  const owner = randomUUID()
  sql(`insert into memory.account (owner_id, email, email_confirmed) values ('${owner}', 'pile-${nonce()}@example.com', true)`)
  sql(`insert into memory.device (name, token_sha256, owner_id) values ('pile-other', '${createHash('sha256').update(token).digest('hex')}', '${owner}')`)
  const other = await open('clyde-orca-desk', token)
  assert.equal((await other.send('move_quest', { id, to: 'low' })).error, true)
  assert.notEqual((await other.send('start_quest', { from: 'pile' })).text.includes(`"id":${id}`), true)
  assert.deepEqual([pile(), quest(id).priority, quest(id).started_at], [[id], 'urgent', null])
})

async function restartInput(d: Chat, id: number) {
  const [q] = json(await d.send('list_quests', { show: 'board', after: id - 1, limit: 1 })).quests
  assert.equal(q.id, id)
  assert.ok(q.claim_revision && q.started_at)
  return { id, started_at: q.started_at, revision: q.claim_revision }
}

// A restart used to release whatever claim existed when the move arrived, even after another chat took over.
test('a restart replaces the displayed claim once, under the desk lock', { skip: SKIP }, async () => {
  const worker = await chat('restart-worker'), d = await desk(), second = await desk()
  const id = await post(await chat('restart-poster'), { priority: 'urgent' })
  await start(d)
  assert.equal((await worker.send('claim_quest', { id })).error, false)
  const args = await restartInput(d, id)
  assert.equal((await worker.send('restart_quest', args)).error, true)
  assert.equal((await d.send('restart_quest', { id, started_at: args.started_at })).error, true)
  assert.equal((await d.send('restart_quest', { ...args, started_at: '2000-01-01T00:00:00.000Z' })).error, true)
  assert.equal(quest(id).state, 'claimed')

  // The holder and the displayed times can stay identical across a new row version.
  sql(`update memory.quest set updated_at = updated_at where id = ${id} returning id`)
  assert.equal((await d.send('restart_quest', args)).error, true)
  const fresh = await restartInput(d, id)
  const replies = await Promise.all([d.send('restart_quest', fresh), second.send('restart_quest', fresh)])
  assert.equal(replies.filter((r) => !r.error).length, 1)
  const q = json(replies.find((r) => !r.error)!).quest
  assert.notEqual(q.started_at, args.started_at)
  assert.deepEqual([q.state, q.started_from, q.stopped_at, q.lease_until, q.claimed_by], ['open', 'desk', null, null, null])
  assert.equal((await start(d, { from: 'desk', id })).again, true)
  assert.equal(sql(`select count(*)::int as n from memory.quest_note where quest_id = ${id} and kind = 'release'`)[0].n, 1)
  assert.equal((await worker.send('claim_quest', { id })).error, false)
  assert.equal((await d.send('restart_quest', fresh)).error, true)
  assert.equal(quest(id).claimed_by, 'restart-worker')
})

test('a direct reclaim after expiry loses the old launch and cannot be restarted by its sheet', { skip: SKIP }, async () => {
  const d = await desk(), worker = await chat('restart-expired'), next = await chat('restart-next')
  const id = await post(await chat('restart-expired-post'))
  await start(d, { id, from: 'desk' })
  assert.equal((await worker.send('claim_quest', { id })).error, false)
  const args = await restartInput(d, id)
  older(id, 'lease_until', 300)
  assert.equal((await next.send('claim_quest', { id })).error, false)
  assert.equal((await d.send('restart_quest', args)).error, true)
  const after = quest(id)
  assert.deepEqual([after.claimed_by, after.started_at, after.started_from], ['restart-next', null, null])
})

// Pause the new holder's transaction until the old holder's renewal is actually waiting for it.
// The desk's Carry on. Without the start before it, the chat's own claim would drop the time that ties the quest to its sheet.
test('a chat whose claim ran out keeps its start when the desk starts the quest again first', { skip: SKIP }, async () => {
  const d = await desk(), worker = await chat('carry-on'), other = await chat('carry-other')
  const id = await post(await chat('carry-post'))
  const first = (await start(d, { id, from: 'desk' })).quest.started_at
  assert.equal((await worker.send('claim_quest', { id, lease_minutes: 15 })).error, false)
  older(id, 'lease_until', 300)
  const [lapsed] = json(await d.send('list_quests', { show: 'board', after: id - 1, limit: 1 })).quests
  assert.deepEqual([lapsed.state, lapsed.started_at, Boolean(lapsed.stopped_at)], ['open', first, true])
  const second = await start(d, { id, from: 'desk' })
  assert.deepEqual([second.again, second.quest.stopped_at], [false, null])
  assert.equal((await start(d, { id, from: 'desk' })).again, true, 'a second click starts nothing')
  assert.equal((await worker.send('claim_quest', { id })).error, false)
  assert.equal((await other.send('claim_quest', { id })).error, true)
  const [q] = json(await d.send('list_quests', { show: 'board', after: id - 1, limit: 1 })).quests
  assert.deepEqual([q.state, q.claimed_by, q.started_at, q.stopped_at], ['claimed', 'carry-on', second.quest.started_at, null])
})

test('a quest meant for another computer starts only there', { skip: SKIP }, async () => {
  const d = await desk(), poster = await chat('where-post')
  const away = await post(poster, { priority: 'urgent', target: { device: 'some-laptop' } }), free = await post(poster, { priority: 'urgent' })
  const board = async (id: number) => json(await d.send('list_quests', { show: 'board', after: id - 1, limit: 1 })).quests[0]
  assert.deepEqual([(await board(away)).elsewhere, (await board(free)).elsewhere], ['some-laptop', null])
  assert.deepEqual(await start(d, { id: away, from: 'desk' }), { quest: null, reason: 'elsewhere' })
  assert.equal((await start(d)).quest.id, free, 'the pile passes it over')
  assert.equal(quest(away).started_at, null)
  // The person may say so anyway, and a chat that already runs here may carry on. Carrying on keeps where the start came from.
  assert.equal((await start(d, { id: away, from: 'desk', here: true })).quest.started_from, 'desk')
  sql(`update memory.quest set stopped_at = now(), started_from = 'pile' where id = ${away} returning id`)
  assert.deepEqual(await start(d, { id: away, from: 'desk' }), { quest: null, reason: 'elsewhere' })
  assert.equal((await start(d, { id: away, from: 'desk', carry: true })).quest.started_from, 'pile')
  sql(`update memory.quest set stopped_at = now() where id = ${away} returning id`)
  // The agents on a computer may call it something other than its sign-in does.
  const local = await open('where-local-app')
  assert.equal((await local.send('register_agent', { name: 'where-local', context: 'work', surface: 'claude-code', description: 'Here.', computer: 'Some-Laptop' })).error, false)
  assert.equal((await board(away)).elsewhere, null)
  assert.equal((await start(d, { id: away, from: 'desk' })).again, false)
})

test('a queued renewal cannot give its four hours to a replacement with a 20 minute lease', { skip: SKIP }, async () => {
  const worker = await chat('renew-old'), id = await post(await chat('renew-post'))
  assert.equal((await worker.send('claim_quest', { id })).error, false)
  sql(`update memory.quest set lease_until = now() + interval '5 minutes' where id = ${id} returning id`)
  const change = background(`begin;
    update memory.quest set claimed_by = 'renew-new', claimed_at = now(), lease_until = now() + interval '20 minutes'
      where id = ${id};
    select pg_advisory_xact_lock(7417, ${id});
    do $$ begin
      for i in 1..400 loop
        if exists (select from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) then return; end if;
        perform pg_sleep(0.025);
      end loop;
      raise exception 'No renewal attempted';
    end $$;
    commit;`)
  const ready = () => sql(`select 1 from pg_locks where locktype = 'advisory' and classid = 7417 and objid = ${id} and granted`).length > 0
  for (let i = 0; i < 30 && !ready(); i++) await new Promise((r) => setTimeout(r, 25))
  assert.ok(ready())
  assert.equal((await worker.send('check_messages')).error, false)
  await change.done
  const after = sql(`select claimed_by, extract(epoch from lease_until - claimed_at)::int as seconds from memory.quest where id = ${id}`)[0]
  assert.deepEqual([after.claimed_by, after.seconds], ['renew-new', 1200])
})
