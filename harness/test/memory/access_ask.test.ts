import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { agentOn, chat, groupWith, type Json, readersOf, reads, save, versionOf } from './ask-bed.ts'
import { bearer } from './bed.ts'
import { bedOf, newOwner, type Owner } from './cleanup-bed.ts'
import { apply, asTenant, DATABASE_URL, exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

const MIGRATION = '20270101010000_access_ask_and_onboarding.sql'
let memory: RealMemory, bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({})
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

const page = async (o: Owner) => (await bed.me(o, 'GET', '/me/access/groups')).data as Json
const post = (o: Owner, path: string, body: Json) => bed.me(o, 'POST', `/me/access/${path}`, body)
const proposal = (members: string[], more: Json = {}) => ({ action: 'propose', name: 'ferry', members: members.map((m) => `principal:${m}`), topic_tags: ['ferries'], reason: 'Both plan the trips.', ...more })
const asks = (o: Owner) => sql(`select entry_id, quest_id, audience, state, group_id from memory.access_note_ask where owner_id = '${o.id}' order by created_at, id`)
const ask = { readers: 'ask', audience: 'ferries' }

test('probe A: approving the group an agent proposed opens the note it asked about, and later notes on the topic go there by themselves', { skip: SKIP }, async () => {
  const o = newOwner('aa'), w = await agentOn(bed, o, 'aa-w'), r = await agentOn(bed, o, 'aa-r'), out = await agentOn(bed, o, 'aa-x')
  const { id, said } = await save(w, 'Harbor ferry times', 'The ferry leaves at seven.', ask)
  assert.equal(readersOf(o, id), '@author')
  assert.match(said, /waits for their answer in Orca, on the Approvals tab/)
  const proposed = await w.send('access_group', proposal(['aa-w', 'aa-r']))
  assert.match(proposed.text, /Their yes also opens 1 item you saved with readers "ask" to this group\./)
  const waiting = await page(o), g = waiting.groups[0]
  assert.deepEqual(waiting.note_asks.map((a: Json) => [a.title, a.audience, a.group, a.group_confirmed, a.agent, a.connected]), [['Harbor ferry times', 'ferries', 'ferry', false, 'aa-w-agent', true]])
  assert.ok(!(await reads(r, id, 'leaves at seven')))

  const yes = await post(o, `groups/${g.id}/accept`, { expected_epoch: g.revocation_epoch })
  assert.deepEqual([yes.status, yes.data.opened], [200, 1], yes.text)
  assert.equal(readersOf(o, id), 'ferry')
  assert.ok(await reads(r, id, 'leaves at seven'))
  assert.ok(await reads(w, id, 'leaves at seven'))
  assert.ok(!(await reads(out, id, 'leaves at seven')), 'an agent outside the group still reads nothing')
  assert.deepEqual([(await page(o)).note_asks, asks(o)[0].state], [[], 'opened'])

  const next = await save(w, 'Harbor ferry prices', 'The ferry costs four.', ask)
  assert.equal(readersOf(o, next.id), 'ferry')
  assert.match(next.said, /already decided that access group ferry reads notes about ferries/)
  assert.ok(await reads(r, next.id, 'costs four'))
  assert.equal(asks(o).length, 1, 'nothing new is asked')
})

test('an ask that arrives after the person opened the page makes that page stale', { skip: SKIP }, async () => {
  const o = newOwner('ab'), w = await agentOn(bed, o, 'ab-w')
  await save(w, 'Ferry one', 'First.', ask)
  await w.send('access_group', proposal(['ab-w']))
  const shown = (await page(o)).groups[0]
  const late = await save(w, 'Ferry two', 'Second.', ask)
  assert.match(late.said, /Approving access group ferry, which you proposed, opens it/)
  const stale = await post(o, `groups/${shown.id}/accept`, { expected_epoch: shown.revocation_epoch })
  assert.deepEqual([stale.status, stale.data.code], [409, 'stale_epoch'])
  assert.equal(readersOf(o, late.id), '@author')
  const now = (await page(o)).groups[0]
  assert.equal((await post(o, `groups/${now.id}/accept`, { expected_epoch: now.revocation_epoch })).data.opened, 2)
})

test('an agent can only link its own notes to its proposal', { skip: SKIP }, async () => {
  const o = newOwner('ac'), w = await agentOn(bed, o, 'ac-w'), other = await agentOn(bed, o, 'ac-x')
  const { id } = await save(w, 'Ferry secret', 'Kept by the writer.', ask)
  assert.doesNotMatch((await other.send('access_group', proposal(['ac-x']))).text, /also opens/)
  const g = (await page(o)).groups[0]
  assert.equal((await post(o, `groups/${g.id}/accept`, { expected_epoch: g.revocation_epoch })).status, 200)
  assert.equal(readersOf(o, id), '@author')
  assert.ok(!(await reads(other, id, 'Kept by')))
  assert.equal(asks(o)[0].state, 'waiting')
})

test('the person answers one note by itself: another group, open to all, or kept locked', { skip: SKIP }, async () => {
  const o = newOwner('ad'), w = await agentOn(bed, o, 'ad-w'), r = await agentOn(bed, o, 'ad-r')
  groupWith(o, 'crew', ['ad-r'])
  const [one, two, three] = [await save(w, 'One', 'First words.', { readers: 'ask', audience: 'one' }), await save(w, 'Two', 'Second words.', { readers: 'ask', audience: 'two' }), await save(w, 'Three', 'Third words.', { readers: 'ask', audience: 'three' })]
  const [a, b, c] = (await page(o)).note_asks as Json[]
  assert.equal((await post(o, `note-asks/${a.id}/approve`, { expected_version: a.version })).status, 400, 'a yes names who reads it')
  assert.equal((await post(o, `note-asks/${a.id}/approve`, { expected_version: a.version + 1, group: 'crew' })).status, 409)
  assert.equal((await post(o, `note-asks/${a.id}/approve`, { expected_version: a.version, group: 'crew' })).status, 200)
  assert.equal((await post(o, `note-asks/${b.id}/approve`, { expected_version: b.version, readers: 'open' })).status, 200)
  assert.equal((await post(o, `note-asks/${c.id}/reject`, { expected_version: c.version })).status, 200)
  assert.deepEqual([one, two, three].map((n) => readersOf(o, n.id)), ['crew', null, '@author'])
  assert.deepEqual(asks(o).map((x) => x.state), ['opened', 'opened', 'kept'])
  assert.deepEqual([await reads(r, one.id, 'First'), await reads(r, two.id, 'Second'), await reads(r, three.id, 'Third')], [true, true, false])
  assert.deepEqual(sql(`select audience from memory.access_audience where owner_id = '${o.id}'`), [{ audience: 'one' }], 'only a group is remembered for a topic')
  assert.match((await w.send('remember', { pattern: 'observations', title: 'Three', body: 'Third words.', evidence: 'Tier 3 made it.', readers: 'ask', audience: 'three' })).text, /kept it locked/, 'the same note asks no second time')
  assert.equal((await page(o)).note_asks.length, 0)
})

test('approving one note whose group is only proposed approves the group too, in the version shown', { skip: SKIP }, async () => {
  const o = newOwner('ae'), w = await agentOn(bed, o, 'ae-w'), { id } = await save(w, 'Ferry', 'Words.', ask)
  await w.send('access_group', proposal(['ae-w']))
  const [a] = (await page(o)).note_asks as Json[]
  assert.equal((await post(o, `note-asks/${a.id}/approve`, { expected_version: a.version, expected_epoch: a.group_epoch + 1 })).status, 409)
  assert.equal(readersOf(o, id), '@author')
  assert.equal((await post(o, `note-asks/${a.id}/approve`, { expected_version: a.version, expected_epoch: a.group_epoch })).status, 200)
  assert.deepEqual([readersOf(o, id), (await page(o)).groups[0].decided_by], ['ferry', 'human'])
})

test('apply settles an ask, a replacement takes the ask along, and a quest asks the same way', { skip: SKIP }, async () => {
  const o = newOwner('af'), w = await agentOn(bed, o, 'af-w'), r = await agentOn(bed, o, 'af-r')
  groupWith(o, 'crew', ['af-w', 'af-r'])
  const old = await save(w, 'Ferry', 'Old words.', ask), now = await save(w, 'Ferry again', 'New words.', { supersedes: [old.id] })
  assert.deepEqual(asks(o).map((a) => a.entry_id).sort(), [old.id, now.id].sort())
  const quest = await w.send('post_quest', { title: 'Paint the pier', brief: 'Blue.', done_when: 'It is blue.', readers: 'ask', audience: 'piers' })
  assert.ok(!quest.error, quest.text)
  const qid = Number(/quest #(\d+)/.exec(quest.text)![1])
  const done = await post(o, 'apply', { readers: 'crew', entries: [old.id, now.id].map((id) => ({ id, expected_policy_version: versionOf(o, id) })) })
  assert.equal(done.status, 200, done.text)
  assert.ok(await reads(r, now.id, 'New words'))
  const [left] = (await page(o)).note_asks as Json[]
  assert.deepEqual([left.kind, left.title], ['quest', `Quest #${qid}: Paint the pier`])
  assert.equal((await post(o, `note-asks/${left.id}/approve`, { expected_version: left.version, group: 'crew' })).status, 200)
  assert.equal(sql(`select readers from memory.quest where id = ${qid}`)[0].readers, 'crew')
  assert.equal(readersOf(o, (await save(w, 'Ferry third', 'More.', ask)).id), 'crew')
})

test('rejecting or deleting a group leaves the note locked and forgets what the topic pointed at', { skip: SKIP }, async () => {
  const o = newOwner('ag'), w = await agentOn(bed, o, 'ag-w'), { id } = await save(w, 'Ferry', 'Words.', ask)
  await w.send('access_group', proposal(['ag-w']))
  let g = (await page(o)).groups[0]
  assert.equal((await post(o, `groups/${g.id}/delete`, { expected_epoch: g.revocation_epoch })).status, 200)
  assert.deepEqual([readersOf(o, id), (await page(o)).note_asks[0].group], ['@author', null])
  await w.send('access_group', proposal(['ag-w'], { name: 'boats' }))
  g = (await page(o)).groups[0]
  g = (await post(o, `groups/${g.id}/accept`, { expected_epoch: g.revocation_epoch })).data.group
  assert.equal(readersOf(o, id), 'boats')
  assert.equal((await post(o, `groups/${g.id}/delete`, { expected_epoch: g.revocation_epoch })).status, 200)
  assert.equal(readersOf(o, (await save(w, 'Ferry next', 'Next.', ask)).id), '@author')
})

test('no agent can answer for the person in the database', { skip: SKIP }, async () => {
  const o = newOwner('ah'), w = await agentOn(bed, o, 'ah-w')
  await save(w, 'Ferry', 'Words.', ask)
  for (const statement of [`update memory.access_note_ask set state = 'opened'`, `insert into memory.access_audience (audience, group_id) values ('ferries', gen_random_uuid())`]) {
    assert.equal((asTenant(o.id, statement) as Json).code, '42501', statement)
  }
})

test('probe B: a group the person rejected waits 7 days before the same computer proposes it again', { skip: SKIP }, async () => {
  const o = newOwner('ba'), w = await agentOn(bed, o, 'ba-w'), other = await agentOn(bed, o, 'ba-x')
  await w.send('access_group', proposal(['ba-w']))
  const g = (await page(o)).groups[0]
  assert.equal((await post(o, `groups/${g.id}/delete`, { expected_epoch: g.revocation_epoch })).status, 200)
  const again = await w.send('access_group', proposal(['ba-w']))
  assert.ok(again.error, again.text)
  assert.match(again.text, /^The person said no to access group ferry\..* 7 days/)
  const renamed = await agentOn(bed, o, 'ba-w', { name: 'ba-second', token: w.token })
  assert.ok((await renamed.send('access_group', proposal(['ba-w']))).error, 'another name on the same computer hears the same no')
  assert.equal((await page(o)).groups.length, 0)
  assert.ok(!(await other.send('access_group', proposal(['ba-x']))).error, 'another computer may propose it')
  exec(`drop trigger access_group_guard on memory.access_group; update memory.access_group set deleted_at = now() - interval '8 days' where id = '${g.id}';
    delete from memory.access_group where owner_id = '${o.id}' and deleted_at is null;
    create trigger access_group_guard before insert or update on memory.access_group for each row execute function memory.access_group_guard()`)
  assert.ok(!(await w.send('access_group', proposal(['ba-w']))).error, 'and after 7 days it may')
})

async function opened(tag: string) {
  const o = newOwner(tag), w = await agentOn(bed, o, `${tag}-w`), r = await agentOn(bed, o, `${tag}-r`)
  exec(`insert into memory.account_access_setting (owner_id, in_chat_yes_enabled) values ('${o.id}', true)`)
  groupWith(o, 'coaches', [`${tag}-w`])
  const notes = [await save(w, 'Boat color', 'It is blue.', { readers: 'coaches' }), await save(w, 'Boat length', 'It is nine meters.', { readers: 'coaches' })]
  const ref = /ref: "([0-9a-f-]{36})"/.exec((await r.send('recall', { query: 'boat color length' })).all + (await r.send('recall', { query: 'boat meters nine' })).all)
  return { o, w, r, notes, ref }
}
async function yesFor(o: Owner, r: Awaited<ReturnType<typeof agentOn>>, id: string) {
  const ref = /ref: "([0-9a-f-]{36})"/.exec((await r.send('get_entry', { id })).all)![1]
  await r.send('access_group', { action: 'request_access', ref, reason: 'To plan.' })
  const q = (await page(o)).access_requests[0]
  assert.equal((await post(o, `requests/${q.id}/approve`, { expected_version: q.version })).status, 200)
  return q.id as string
}
const backup = (o: Owner) => ['access_group', 'access_audience', 'entry_access_policy', 'access_request', 'entry_grant', 'access_note_ask']
  .flatMap((t) => sql(`select to_jsonb(r) as row from memory.${t} r where owner_id = '${o.id}'`).map((x) => JSON.stringify({ table: t, row: x.row }))).join('\n') + '\n'
const restore = (body: string) => request('POST', `${memory.url}/api/v1/import`, { headers: bearer(memory.adminToken), body, timeoutMs: 60_000 })

test('probe C: applying readers closes the yes it ends, and an older backup does not open it again', { skip: SKIP }, async () => {
  const { o, r, notes: [note] } = await opened('ca')
  const id = await yesFor(o, r, note.id)
  assert.ok(await reads(r, note.id, 'It is blue'))
  const older = ['access_group', 'entry_access_policy', 'access_request', 'entry_grant']
    .flatMap((t) => sql(`select to_jsonb(r) as row from memory.${t} r where owner_id = '${o.id}'`).map((x) => JSON.stringify({ table: t, row: x.row }))).join('\n') + '\n'
  assert.equal((await post(o, 'apply', { readers: 'coaches', entries: [{ id: note.id, expected_policy_version: versionOf(o, note.id) }] })).status, 200)
  assert.ok(!(await reads(r, note.id, 'It is blue')))
  const [line] = (await page(o)).access_log as Json[]
  assert.deepEqual([line.id, line.state], [id, 'taken_back'])
  assert.ok(line.closed_at)
  assert.equal((await restore(older)).status, 200)
  assert.ok(!(await reads(r, note.id, 'It is blue')), 'the import leaves it locked')
})

test('a yes for two notes keeps the one apply left alone, and Take back stamps when it ended', { skip: SKIP }, async () => {
  const { o, r, notes: [a, b], ref } = await opened('cb')
  assert.ok(ref, 'the search named something locked')
  await r.send('access_group', { action: 'request_access', ref: ref![1], reason: 'To plan.' })
  const q = (await page(o)).access_requests[0]
  exec(`drop trigger access_request_guard on memory.access_request;
    update memory.access_request set entry_ids = (select jsonb_agg(jsonb_build_object('id', entry_id, 'version', policy_version)) from memory.entry_access_policy where owner_id = '${o.id}') where id = '${q.id}';
    create trigger access_request_guard before insert or update on memory.access_request for each row execute function memory.access_request_guard()`)
  assert.equal((await post(o, `requests/${q.id}/approve`, { expected_version: q.version })).status, 200)
  assert.equal((await post(o, 'apply', { readers: 'coaches', entries: [{ id: a.id, expected_policy_version: versionOf(o, a.id) }] })).status, 200)
  assert.deepEqual([await reads(r, a.id, 'blue'), await reads(r, b.id, 'nine')], [false, true])
  const [line] = (await page(o)).access_log as Json[]
  assert.deepEqual([line.state, line.closed_at, line.notes.length], ['yes', null, 1])
  assert.equal((await post(o, `requests/${q.id}/revoke`, { expected_version: line.version })).status, 200)
  assert.ok((await page(o)).access_log[0].closed_at)
  assert.ok(!(await reads(r, b.id, 'nine')))
})

test('probe F: a note taken back from one agent is not handed to another name on the same computer', { skip: SKIP }, async () => {
  const o = newOwner('fa'), w = await agentOn(bed, o, 'fa-w'), taker = await agentOn(bed, o, 'fa-t', { name: 'taker' }), far = await agentOn(bed, o, 'fa-far', { name: 'far-taker' })
  groupWith(o, 'coaches', ['fa-w'])
  const { id } = await save(w, 'Boat', 'It is blue.', { readers: 'coaches' }), hand = (to: string) => w.send('post_message', { to, about: id, body: 'Take this.' })
  assert.ok(!(await hand('taker')).error)
  assert.ok(await reads(taker, id, 'It is blue'))
  const l = (await page(o)).access_log[0]
  assert.equal((await post(o, `requests/${l.id}/revoke`, { expected_version: l.version })).status, 200)
  const second = await agentOn(bed, o, 'fa-t', { name: 'taker-two', token: taker.token }), refused = await hand('taker-two')
  assert.ok(refused.error, refused.text)
  assert.match(refused.text, /took it back/)
  assert.ok(!(await reads(second, id, 'It is blue')))
  assert.ok(!(await hand('far-taker')).error, 'an agent on another computer can still be handed it')
  assert.ok(await reads(far, id, 'It is blue'))
})

test('after a Take back or an apply, no handoff opens the note on that computer until the person says yes again', { skip: SKIP }, async () => {
  for (const how of ['revoke', 'apply']) {
    const { o, w, r, notes: [note] } = await opened(`fb${how[0]}`), id = await yesFor(o, r, note.id), hand = () => w.send('post_message', { to: r.name, about: note.id, body: 'Take this.' })
    const done = how === 'revoke' ? await post(o, `requests/${id}/revoke`, { expected_version: (await page(o)).access_log[0].version })
      : await post(o, 'apply', { readers: 'coaches', entries: [{ id: note.id, expected_policy_version: versionOf(o, note.id) }] })
    assert.equal(done.status, 200, done.text)
    const refused = await hand()
    assert.ok(refused.error, `${how}: ${refused.text}`)
    assert.match(refused.text, /took it back/)
    assert.ok(!(await reads(r, note.id, 'It is blue')), how)
    await yesFor(o, r, note.id)
    assert.ok(await reads(r, note.id, 'It is blue'), 'a new yes opens it')
    exec(`update memory.agent set context = 'work' where owner_id = '${o.id}' and name = '${r.name}'; update memory.mcp_client set session_context = 'work' where owner_id = '${o.id}' and agent = '${r.name}';
      update memory.entry set context = 'personal', transferability = 'context' where owner_id = '${o.id}' and id = '${note.id}'`)
    assert.ok(!(await reads(r, note.id, 'It is blue')), 'outside its realm')
    assert.ok(!(await hand()).error, 'and after a newer yes a handoff works again')
    assert.ok(await reads(r, note.id, 'It is blue'))
  }
})

test('probes H1 and H2: the observer keeps to an agent\'s strict projects, and each agent has its own place', { skip: SKIP }, () => {
  const r = spawnSync(process.env.MEMORY_TEST_DENO || 'deno', ['run', '-A', '--node-modules-dir=none', new URL('./observer_scope_pg.ts', import.meta.url).pathname], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
  })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)!), {
    strict_sees_other_project: false, strict_sees_own_project: true, strict_sees_no_project: true, loose_sees_other_project: true, handed_sees_other_project: true,
    second_agent_gets_its_own: true, first_agent_gets_nothing_twice: true, alerts_for_each_agent: true, strict_alerts_keep_to_projects: true,
  })
})

test('the migration runs again on rows that are there, and a backup carries the asks and what the topics point at', { skip: SKIP }, async () => {
  const o = newOwner('ma'), w = await agentOn(bed, o, 'ma-w'), first = await save(w, 'Ferry', 'Words.', ask)
  await w.send('access_group', proposal(['ma-w']))
  const g = (await page(o)).groups[0]
  await post(o, `groups/${g.id}/accept`, { expected_epoch: g.revocation_epoch })
  await save(w, 'Pier', 'Waits.', { readers: 'ask', audience: 'piers' })
  const tables = ['access_note_ask', 'access_audience'], rows = () => tables.map((t) => sql(`select to_jsonb(r) as r from memory.${t} r where owner_id = '${o.id}' order by 1`))
  const was = rows(), dump = backup(o)
  apply(MIGRATION)
  assert.deepEqual(rows(), was)
  const exported = await bed.exported(o)
  assert.deepEqual(tables.map((t) => exported.rows[t]?.length), [2, 1])
  exec(`delete from memory.access_note_ask where owner_id = '${o.id}'; delete from memory.access_audience where owner_id = '${o.id}'`)
  assert.equal((await restore(dump)).status, 200)
  assert.deepEqual(rows(), was)
  assert.equal(readersOf(o, first.id), 'ferry')
  assert.equal((await bed.me(o, 'DELETE', '/me', { confirm: 'DELETE' })).status, 200)
  for (const t of tables) assert.equal(sql(`select count(*)::int as n from memory.${t} where owner_id = '${o.id}'`)[0].n, 0, t)
})

test('two chats that propose, ask and a person who approves at once never leave a note open to no group', { skip: SKIP }, async () => {
  const o = newOwner('mb'), w = await agentOn(bed, o, 'mb-w'), again = await chat(bed, o, w.token, { client: `${w.name}-app` })
  await save(w, 'Ferry 0', 'Zero.', ask)
  await w.send('access_group', proposal(['mb-w']))
  const g = (await page(o)).groups[0]
  const all = await Promise.all([post(o, `groups/${g.id}/accept`, { expected_epoch: g.revocation_epoch }), ...[1, 2, 3].map((n) => save(n % 2 ? w : again, `Ferry ${n}`, `Number ${n}.`, ask))])
  assert.ok([200, 409].includes((all[0] as Json).status))
  const states = sql(`select k.state, e.readers from memory.access_note_ask k join memory.entry e on e.owner_id = k.owner_id and e.id = k.entry_id where k.owner_id = '${o.id}'`)
  for (const s of states) assert.equal(s.state === 'opened', s.readers === 'ferry', JSON.stringify(s))
})
