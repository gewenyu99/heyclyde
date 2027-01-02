/**
 * Tier 3: messages that reply and point, deliveries that wait, and quest comments. A reply goes back to the sender, a
 * message about a note or a quest finds the agents it concerns, a deferral comes back at its time without using up a
 * delivery, a message set aside for the person is never redelivered, dropped or expired and shows on the start board, a
 * sender sees its messages' states, the hook reads a registered agent's own mailbox, and an agent without a quest's claim
 * leaves a comment. Messages stay queued: nothing here pushes to an agent. Against the real memory function.
 *
 * Each test names its own agents (m-<test>-...), so no other test's rows reach it.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { CLIENT_VERSION } from '../../../memory/supabase/functions/memory/version.ts'
import { bearer, bedFor, countOf, idOf, nonce, note } from './bed.ts'
import { purge, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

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
type Session = { send: (name: string, args?: Record<string, unknown>) => Promise<Reply> }

/** A session registered as `name`, under its own client name, so it is no family's. */
async function agent(name: string, token = memory.token, client = `${name}-app`): Promise<Session> {
  const { tool } = await bed.mcp(token, client)
  const send = (n: string, args: Record<string, unknown> = {}) => tool(n, args)
  const r = await send('register_agent', { name, context: 'work', surface: 'claude-code', description: `${name}, a tier 3 agent.` })
  assert.equal(r.error, false, r.text)
  return { send }
}

const POSTED = /^Posted message (\d+) to (.+)\.$/
/** Posts and gives back the message id and who it went to. */
async function post(s: Session, args: Record<string, unknown>): Promise<{ id: number; to: string }> {
  const r = await s.send('post_message', { body: `m ${nonce()}`, ...args })
  assert.equal(r.error, false, r.text)
  const m = POSTED.exec(r.text) ?? assert.fail(r.text)
  return { id: Number(m[1]), to: m[2] }
}

const ids = (reply: string) => [...reply.matchAll(/^- #(\d+) from /gm)].map((m) => Number(m[1]))
const delivery = (messageId: number, who: string) =>
  sql(`select *, visible_after = 'infinity' as never_back from memory.message_delivery where message_id = ${messageId} and recipient = '${who}'`)[0]
const recipients = (messageId: number) =>
  sql(`select recipient from memory.message_delivery where message_id = ${messageId} order by recipient`).map((r) => r.recipient)
const hookAuth = (token: string) => ({ ...bearer(token), 'x-memory-client-version': CLIENT_VERSION })
const quest = (id: number) => sql(`select * from memory.quest where id = ${id}`)[0]

/** A new computer's token, with the device row auth.ts reads. */
function newDevice(name: string): string {
  const token = `device-${randomBytes(8).toString('hex')}`
  sql(`insert into memory.device (name, token_sha256) values ('${name}', '${createHash('sha256').update(token).digest('hex')}')`)
  return token
}

async function postQuest(s: Session): Promise<number> {
  const r = await s.send('post_quest', { title: `Fix the links ${nonce()}`, brief: 'The guide links old pages.', done_when: 'Every link answers 200.' })
  assert.equal(r.error, false, r.text)
  return Number((/^Posted quest #(\d+)/.exec(r.text) ?? assert.fail(r.text))[1])
}

test('a plain {to, body} and a plain ack work as before', { skip: SKIP }, async () => {
  const a = await agent('m-plain-a')
  const b = await agent('m-plain-b')
  const r = await a.send('post_message', { to: 'm-plain-b', body: `Plain ${nonce()}.` })
  assert.match(r.text, /^Posted message \d+ to m-plain-b\.$/)
  const got = await b.send('check_messages')
  const [id] = ids(got.text)
  assert.ok(id, got.text)
  assert.ok(!got.text.includes('(re #'), got.text)
  assert.equal((await b.send('ack_messages', { ids: [id] })).text, 'Acknowledged 1 message.')
  const d = delivery(id, 'm-plain-b')
  assert.notEqual(d.acked_at, null)
  assert.equal(d.state, 'handled')
  assert.equal((await b.send('check_messages')).text, 'No new messages.')
})

test('reply_to answers the sender, and a follow-up to my own message goes to its recipient', { skip: SKIP }, async () => {
  const a = await agent('m-reply-a')
  const b = await agent('m-reply-b')
  const c = await agent('m-reply-c')
  const first = await post(a, { to: 'm-reply-b' })
  const reply = await post(b, { reply_to: first.id })
  assert.equal(reply.to, 'm-reply-a')
  assert.deepEqual(recipients(reply.id), ['m-reply-a'])
  const seen = await a.send('check_messages')
  assert.ok(seen.text.includes(`(re #${first.id})`), seen.text)
  const followUp = await post(a, { reply_to: first.id })
  assert.deepEqual(recipients(followUp.id), ['m-reply-b'])
  // An explicit to wins over the reply's sender.
  assert.deepEqual(recipients((await post(b, { reply_to: first.id, to: 'm-reply-c' })).id), ['m-reply-c'])
  const before = countOf('message', 'true')
  for (const bad of [{ reply_to: first.id }, { reply_to: 'abc' }, { reply_to: 999999999 }]) {
    const r = await c.send('post_message', { body: 'Hi.', ...bad })
    assert.equal(r.error, true, `${JSON.stringify(bad)}: ${r.text}`)
  }
  assert.match((await c.send('post_message', { body: 'Hi.', reply_to: first.id })).text, /that you sent or received/)
  assert.equal(countOf('message', 'true'), before, 'a refused reply posts nothing')
})

test('about an entry goes to its writer, and about a quest to its poster and claimer', { skip: SKIP }, async () => {
  const writer = await agent('m-about-w')
  const reader = await agent('m-about-r')
  const wrote = await writer.send('remember', note(`about ${nonce()}`))
  const entry = idOf(wrote.text)
  const toWriter = await post(reader, { about: entry })
  assert.deepEqual(recipients(toWriter.id), ['m-about-w'])
  const line = await writer.send('check_messages')
  assert.ok(line.text.includes(`(about ${entry})`), line.text)

  const poster = await agent('m-about-p')
  const claimer = await agent('m-about-c')
  const q = await postQuest(poster)
  assert.deepEqual(recipients((await post(reader, { about: `quest:${q}` })).id), ['m-about-p'], 'an open quest has only its poster')
  assert.equal((await claimer.send('claim_quest', { id: q })).error, false)
  const both = await post(reader, { about: `quest:${q}` })
  assert.deepEqual(recipients(both.id), ['m-about-c', 'm-about-p'])
  // The caller is never its own recipient: the poster writing about its own open quest reaches nobody.
  const q2 = await postQuest(poster)
  const alone = await poster.send('post_message', { body: 'Anyone?', about: `quest:${q2}` })
  assert.equal(alone.error, true, alone.text)
  assert.match(alone.text, /pass to/)
  for (const about of ['quest:999999999', 'no-such-entry-m']) {
    const r = await reader.send('post_message', { body: 'Hi.', about })
    assert.equal(r.error, true, `${about}: ${r.text}`)
  }
  // With to, about only links.
  assert.deepEqual(recipients((await post(reader, { to: 'm-about-p', about: entry })).id), ['m-about-p'])
  // With neither to, reply_to nor about, to is still required.
  assert.match((await reader.send('post_message', { body: 'Hi.' })).text, /^Need a recipient/)
})

test('a deferred message comes back at until and never uses up a delivery', { skip: SKIP }, async () => {
  const a = await agent('m-defer-a')
  const b = await agent('m-defer-b')
  const { id } = await post(a, { to: 'm-defer-b' })
  for (let round = 0; round < 4; round++) {
    assert.deepEqual(ids((await b.send('check_messages')).text), [id], `round ${round}`)
    assert.equal(delivery(id, 'm-defer-b').delivered_count, 1)
    const until = new Date(Date.now() + 3600_000).toISOString()
    const r = await b.send('ack_messages', { ids: [id], status: 'deferred', until })
    assert.equal(r.error, false, r.text)
    assert.match(r.text, /^Deferred 1 message until /)
    const d = delivery(id, 'm-defer-b')
    assert.equal(d.state, 'deferred')
    assert.equal(d.acked_at, null)
    assert.equal(d.delivered_count, 0, 'the deferral gave its delivery back')
    assert.ok(Math.abs(new Date(d.visible_after).getTime() - new Date(until).getTime()) < 1000, String(d.visible_after))
    assert.equal((await b.send('check_messages')).text, 'No new messages.', 'it waits until until')
    // until arrives.
    sql(`update memory.message_delivery set visible_after = now() - interval '1 second' where message_id = ${id}`)
  }
  assert.equal(delivery(id, 'm-defer-b').dropped_at, null, 'four rounds and never dropped')
  // A second deferral before it comes back gives nothing more back.
  await b.send('check_messages')
  await b.send('ack_messages', { ids: [id], status: 'deferred' })
  await b.send('ack_messages', { ids: [id], status: 'deferred' })
  assert.equal(delivery(id, 'm-defer-b').delivered_count, 0)
  const day = new Date(delivery(id, 'm-defer-b').visible_after).getTime() - Date.now()
  assert.ok(Math.abs(day - 24 * 3600_000) < 120_000, `the default is a day, not ${day} ms`)
  await b.send('ack_messages', { ids: [id], status: 'deferred', until: new Date(Date.now() + 30 * 86400_000).toISOString() })
  const capped = new Date(delivery(id, 'm-defer-b').visible_after).getTime() - Date.now()
  assert.ok(capped <= 14 * 86400_000 + 60_000 && capped > 13 * 86400_000, `capped at 14 days, not ${capped} ms`)
  assert.ok(new Date(sql(`select expires_at from memory.message where id = ${id}`)[0].expires_at).getTime() > Date.now() + 14 * 86400_000,
    'the message outlives its deferral')
  for (const bad of [{ status: 'later' }, { status: 'deferred', until: 'tomorrow' }, { status: 'deferred', until: '2020-01-01T00:00:00Z' }]) {
    const r = await b.send('ack_messages', { ids: [id], ...bad })
    assert.equal(r.error, true, `${JSON.stringify(bad)}: ${r.text}`)
  }
  // handled closes a deferred delivery.
  assert.equal((await b.send('ack_messages', { ids: [id] })).text, 'Acknowledged 1 message.')
  assert.notEqual(delivery(id, 'm-defer-b').acked_at, null)
})

test('the hook leaves what it prints unacknowledged, and deferring gives that delivery back', { skip: SKIP }, async () => {
  const token = newDevice(`m-hookdefer-${nonce()}`)
  const b = await agent('m-hookdefer-b', token, 'claude-code')
  const a = await agent('m-hookdefer-a')
  const { id } = await post(a, { to: 'm-hookdefer-b' })
  const hook = await bed.call('GET', '/messages/claude', hookAuth(token))
  assert.ok(hook.text.includes(`#${id} `), hook.text)
  assert.deepEqual([delivery(id, 'm-hookdefer-b').acked_at, delivery(id, 'm-hookdefer-b').delivered_count], [null, 1])
  await b.send('ack_messages', { ids: [id], status: 'deferred' })
  const d = delivery(id, 'm-hookdefer-b')
  assert.equal(d.acked_at, null)
  assert.equal(d.state, 'deferred')
  assert.equal(d.delivered_count, 0)
})

test('what the hook printed and nobody acknowledged comes back, and after three times its sender is told', { skip: SKIP }, async () => {
  const token = newDevice(`m-hooktries-${nonce()}`)
  const b = await agent('m-hooktries-b', token, 'claude-code')
  const a = await agent('m-hooktries-a')
  const { id } = await post(a, { to: 'm-hooktries-b' })
  const hook = async () => (await bed.call('GET', '/messages/claude', hookAuth(token))).text
  const waited = () => sql(`update memory.message_delivery set visible_after = now() - interval '1 second' where message_id = ${id}`)
  for (let n = 1; n <= 3; n++) {
    assert.ok((await hook()).includes(`#${id} `), `time ${n}`)
    assert.ok(!(await hook()).includes(`#${id} `), 'hidden for half an hour')
    waited()
  }
  assert.ok(!(await hook()).includes(`#${id} `))
  assert.notEqual(delivery(id, 'm-hooktries-b').dropped_at, null)
  assert.match((await a.send('check_messages')).text, new RegExp(`Message #${id} to m-hooktries-b was not acknowledged after 3 deliveries`))
  const second = await post(a, { to: 'm-hooktries-b' })
  assert.ok((await hook()).includes(`#${second.id} `))
  assert.equal((await b.send('ack_messages', { ids: [second.id] })).text, 'Acknowledged 1 message.')
  waited()
  assert.equal(await hook(), '')
})

test('a message set aside for the person is never redelivered, dropped or expired, and the agents it is between list and close it', { skip: SKIP }, async () => {
  const a = await agent('m-human-a')
  const b = await agent('m-human-b')
  const other = await agent('m-human-x')
  const body = `Should we ship ${nonce()}?`
  const { id } = await post(a, { to: 'm-human-b', body })
  await b.send('check_messages')
  const set = await b.send('ack_messages', { ids: [id], status: 'needs_human' })
  assert.equal(set.error, false, set.text)
  let d = delivery(id, 'm-human-b')
  assert.equal(d.state, 'needs_human')
  assert.equal(d.acked_at, null)
  assert.equal(d.never_back, true)
  // Past every limit: three deliveries out, expired, and the purge runs.
  sql(`update memory.message_delivery set delivered_count = 3 where message_id = ${id}`)
  sql(`update memory.message set expires_at = now() - interval '1 day' where id = ${id}`)
  assert.equal((await b.send('check_messages')).text, 'No new messages.')
  purge()
  d = delivery(id, 'm-human-b')
  assert.ok(d, 'the purge kept it')
  assert.equal(d.dropped_at, null)
  assert.equal(countOf('message', `id = ${id}`), 1)

  // The start board says so in one line, within its 5, to the agent it was sent to and to no other.
  const token = newDevice(`m-human-dev-${nonce()}`)
  const hook = await agent('m-human-hook', token, 'claude-code')
  const board = async () => (await bed.call('POST', '/hooks/SessionStart?agent=claude', hookAuth(token), { session_id: `m-${nonce()}` })).text
  assert.ok(!(await board()).includes('on the person'))
  const own = await post(a, { to: 'm-human-hook', body })
  await hook.send('ack_messages', { ids: [own.id], status: 'needs_human' })
  const start = await bed.call('POST', '/hooks/SessionStart?agent=claude', hookAuth(token), { session_id: `m-${nonce()}` })
  assert.equal(start.status, 200, start.text)
  const lines = start.text.split('\n').filter((l) => l.trim())
  assert.ok(lines.length <= 5, start.text)
  assert.equal(lines.filter((l) => l.includes('on the person') && l.includes('needs_human: true')).length, 1, start.text)

  // The agents it is between list it, and listing marks nothing. To any other agent it isn't there, to list or to close.
  for (const one of [a, b]) {
    const listed = await one.send('check_messages', { needs_human: true })
    assert.ok(listed.text.includes(`#${id} from m-human-a to m-human-b`) && listed.text.includes(body), listed.text)
  }
  assert.ok(!(await other.send('check_messages', { needs_human: true })).text.includes(body))
  assert.notEqual((await other.send('ack_messages', { ids: [id] })).text, 'Acknowledged 1 message.')
  assert.equal(delivery(id, 'm-human-b').state, 'needs_human')
  assert.equal(delivery(id, 'm-human-b').acked_at, null)
  // Its sender closes it once the person answered.
  assert.equal((await a.send('ack_messages', { ids: [id] })).text, 'Acknowledged 1 message.')
  assert.notEqual(delivery(id, 'm-human-b').acked_at, null)
  assert.ok(!(await b.send('check_messages', { needs_human: true })).text.includes(`#${id} `))
})

test('dismissing everything leaves what waits on the person', { skip: SKIP }, async () => {
  const a = await agent('m-dismiss-a')
  const b = await agent('m-dismiss-b')
  const kept = await post(a, { to: 'm-dismiss-b' })
  const gone = await post(a, { to: 'm-dismiss-b' })
  await b.send('ack_messages', { ids: [kept.id], status: 'needs_human' })
  await b.send('dismiss_messages', { ids: 'all' })
  assert.equal(delivery(kept.id, 'm-dismiss-b').acked_at, null)
  assert.notEqual(delivery(gone.id, 'm-dismiss-b').acked_at, null)
  await b.send('ack_messages', { ids: [kept.id] })
})

test('sent: true lists my messages with each recipient\'s state, and marks nothing', { skip: SKIP }, async () => {
  const a = await agent('m-sent-a')
  const b = await agent('m-sent-b')
  await agent('m-sent-c')
  const toB = await post(a, { to: 'm-sent-b' })
  const toC = await post(a, { to: 'm-sent-c' })
  const [got] = ids((await b.send('check_messages')).text)
  await b.send('ack_messages', { ids: [got] })
  const before = sql(`select id, delivered_count, visible_after, acked_at, state from memory.message_delivery
    where message_id in (${toB.id}, ${toC.id}) order by id`)
  const sent = await a.send('check_messages', { sent: true })
  assert.equal(sent.error, false, sent.text)
  const lineOf = (id: number) => sent.text.split('\n').find((l) => l.startsWith(`- #${id} to `)) ?? assert.fail(sent.text)
  assert.ok(lineOf(toB.id).includes('m-sent-b: handled, 1 delivery'), sent.text)
  assert.ok(lineOf(toC.id).includes('m-sent-c: waiting, 0 deliveries'), sent.text)
  assert.ok(sent.text.indexOf(`#${toC.id} `) < sent.text.indexOf(`#${toB.id} `), 'newest first')
  assert.deepEqual(sql(`select id, delivered_count, visible_after, acked_at, state from memory.message_delivery
    where message_id in (${toB.id}, ${toC.id}) order by id`), before)
})

test('the hook reads a registered agent\'s own mailbox as well as its family\'s', { skip: SKIP }, async () => {
  const token = newDevice(`m-own-dev-${nonce()}`)
  await agent('m-own', token, 'claude-code')
  const a = await agent('m-own-sender')
  const body = `For you by name ${nonce()}.`
  const { id } = await post(a, { to: 'm-own', body })
  const first = await bed.call('GET', '/messages/claude', hookAuth(token))
  assert.equal(first.status, 200, first.text)
  assert.ok(first.text.includes(body), first.text)
  assert.equal(delivery(id, 'm-own').acked_at, null, 'shown, and still open until the agent acknowledges it')
  assert.ok(!(await bed.call('GET', '/messages/claude', hookAuth(token))).text.includes(body))
  // A computer with no registered agent reads only the family, as before.
  const bare = newDevice(`m-own-bare-${nonce()}`)
  const again = await post(a, { to: 'm-own', body: `Again ${nonce()}.` })
  assert.ok(!(await bed.call('GET', '/messages/claude', hookAuth(bare))).text.includes(`#${again.id} `))
  assert.equal(delivery(again.id, 'm-own').acked_at, null)
})

test('update_quest without the claim leaves a comment, and the claimer\'s update works as before', { skip: SKIP }, async () => {
  const poster = await agent('m-quest-p')
  const claimer = await agent('m-quest-c')
  const other = await agent('m-quest-x')
  const id = await postQuest(poster)
  // On an open quest.
  // The wall sorts by the last update, and a comment changed nothing there, so a quest with fresh news stayed at the bottom.
  sql(`update memory.quest set updated_at = now() - interval '1 day' where id = ${id}`)
  const open = await other.send('update_quest', { id, note: 'The old pages moved to /v2.' })
  assert.ok(new Date(quest(id).updated_at).getTime() > Date.now() - 60_000, 'a comment counts as an update')
  assert.equal(open.error, false, open.text)
  assert.match(open.text, /comment/)
  assert.equal(quest(id).state, 'open')
  assert.equal(quest(id).claimed_by, null)
  // On a claimed quest.
  assert.equal((await claimer.send('claim_quest', { id })).error, false)
  sql(`update memory.quest set lease_until = now() + interval '10 minutes' where id = ${id}`)
  const lease = quest(id).lease_until
  const claimed = await other.send('update_quest', { id, note: 'x'.repeat(2000) })
  assert.equal(claimed.error, false, claimed.text)
  assert.ok(claimed.text.includes('claimed by m-quest-c'), claimed.text)
  assert.equal(quest(id).claimed_by, 'm-quest-c')
  assert.equal(quest(id).state, 'claimed')
  assert.deepEqual(quest(id).lease_until, lease, 'the lease is unchanged')
  assert.equal(countOf('quest_note', `quest_id = ${id} and kind = 'comment'`), 2)
  assert.equal(countOf('quest_note', `quest_id = ${id} and kind = 'progress'`), 0)
  assert.equal((await other.send('update_quest', { id, note: 'x'.repeat(2001) })).error, true)
  // The claimer's update is progress and renews the lease.
  const progress = await claimer.send('update_quest', { id, note: 'Half done.' })
  assert.match(progress.text, /^Noted on quest #\d+\. Your lease now runs until /)
  assert.ok(new Date(quest(id).lease_until).getTime() > Date.now() + 110 * 60_000)
  assert.equal(countOf('quest_note', `quest_id = ${id} and kind = 'progress'`), 1)
  // The briefing names each note's kind.
  assert.equal((await claimer.send('abandon_quest', { id, reason: 'Handing it on.' })).error, false)
  const brief = await other.send('claim_quest', { id })
  assert.ok(brief.text.includes('m-quest-x comment: '), brief.text)
  // A closed quest takes no notes.
  assert.equal((await other.send('abandon_quest', { id, reason: 'Done here.' })).error, false)
  assert.equal((await poster.send('abandon_quest', { id, reason: 'Not needed.' })).error, false)
  const closed = await other.send('update_quest', { id, note: 'Late.' })
  assert.equal(closed.error, true, closed.text)
  assert.match(closed.text, /abandoned/)
})
