/**
 * Tier 3: access groups. A note or quest with readers is read only by its author and the group it names (or by its author
 * alone for @author), on every read path, and is absent to every other agent: the same answer as an id that doesn't exist.
 * An item with no readers is open as before. remember and post_quest end with who can read; "ask" saves for the author and
 * says what to ask the person, or applies the group the person already chose for that topic. access_group proposes, records
 * the person's answer and applies readers. Against the real memory function.
 *
 * Each test names its own agents (ag<nonce>-...), so no other test's rows reach it.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { CLIENT_VERSION } from '../../../memory/supabase/functions/memory/version.ts'
import { bearer, bedFor, idOf, marker, nonce, note } from './bed.ts'
import { apply, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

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
type Agent = { name: string; send: (tool: string, args?: Record<string, unknown>) => Promise<Reply> }

/** A session registered as `name` under its own client, so it is no family's. */
async function agent(name: string, extra: Record<string, unknown> = {}): Promise<Agent> {
  const { tool } = await bed.mcp(memory.token, `${name}-app`)
  const send = (t: string, args: Record<string, unknown> = {}) => tool(t, args)
  const r = await send('register_agent', { name, context: 'work', surface: 'claude-code', description: `${name}, a tier 3 agent.`, ...extra })
  assert.equal(r.error, false, r.text)
  return { name, send }
}

/** An author, a member of its group and an agent outside it, with the group proposed by the author. */
async function trio(type = 'coding') {
  const n = nonce().slice(0, 8)
  const [author, member, other] = [await agent(`ag${n}-au`), await agent(`ag${n}-me`, { type: 'review' }), await agent(`ag${n}-ot`, { type })]
  const group = `g${n}`
  const p = await author.send('access_group', { action: 'propose', name: group, members: [`agent:${member.name}`], reason: 'The reviewer grades the work.' })
  assert.equal(p.error, false, p.text)
  return { n, author, member, other, group }
}

const ok = (r: Reply) => {
  assert.equal(r.error, false, r.text)
  return r.text
}
const lastLine = (text: string) => text.trim().split('\n').at(-1)!
const ridOf = (text: string) => /^retrieval ([0-9a-f-]{36})/.exec(text)![1]
const questOf = (text: string) => Number(/^Posted quest #(\d+)/.exec(text)![1])
/** A reply with one id swapped for a placeholder, to compare a restricted id's answer with a missing one's. */
const masked = (text: string, id: string | number) => text.replaceAll(String(id), '<ID>')
const fakeSha = () => randomBytes(32).toString('hex')

/** Every arm answers the same way, so each recall runs under index, hybrid and spreading in turn. */
async function serve(paramSet: string) {
  const rows = sql('select id from memory.param_set').map((r) => r.id as string)
    .map((id) => id === paramSet ? { param_set: id, role: 'default', weight: 1000 } : { param_set: id, role: 'off', weight: 0 })
  const r = await bed.call('PUT', '/api/v1/allocation', bearer(memory.adminToken), { rows, by: 'wen' })
  assert.equal(r.status, 200, r.text)
}

test('a note with no readers is open to every agent, as before, and says so', { skip: SKIP }, async () => {
  const { author, other } = await trio()
  const m = marker()
  const w = ok(await author.send('remember', note(`${m} open note`, { body: `${m} everyone may read this.` })))
  assert.equal(lastLine(w), 'Visible to: all your agents.')
  const id = idOf(w)
  assert.equal(sql(`select readers from memory.entry where id = '${id}'`)[0].readers, null)
  assert.match(ok(await other.send('recall', { query: m })), new RegExp(id))
  assert.match(ok(await other.send('get_entry', { id })), /everyone may read this/)
})

test('a restricted note reaches its author and its group on every read path, and no one else', { skip: SKIP }, async () => {
  const { author, member, other, group } = await trio()
  const m = marker()
  const secret = `SECRET_${m}`
  const old = idOf(ok(await author.send('remember', note(`${m} old plan`, { body: `${m} the old grading plan.` }))))
  const w = ok(await author.send('remember', note(`${m} grading rubric`, {
    body: `${m} the rubric the reviewer grades with.`, readers: group, supersedes: [old],
    artifacts: [{ name: 'rubric.txt', kind: 'document', text: secret }],
  })))
  const id = idOf(w), sha = /Blob rubric\.txt: ([0-9a-f]{64})/.exec(w)![1]
  assert.match(lastLine(w), new RegExp(`^Visible to: ${group} \\(${member.name}@[^)]+\\); \\d+ registered agents? can't read it\\. Proposed, not yet confirmed by the person\\.$`))
  // An open note that links to it, so get_entry's links and the graph pass through it.
  const linker = idOf(ok(await author.send('remember', note(`${m} pointer`, { body: `${m} see the rubric.`, links: [{ type: 'relates', to: id }] }))))

  for (const arm of ['index.v1', 'hybrid.v1', 'spreading.v1']) {
    await serve(arm)
    for (const reader of [author, member]) {
      const r = ok(await reader.send('recall', { query: m, depth: 'deep' }))
      assert.ok(r.includes(id), `${arm} ${reader.name} recall:\n${r}`)
    }
    const r = ok(await other.send('recall', { query: m, depth: 'deep' }))
    assert.ok(!r.includes(id) && !r.includes('grading rubric') && !r.includes('rubric the reviewer'), `${arm} recall leaked:\n${r}`)
    assert.ok(r.includes(linker), `${arm} the open note still shows:\n${r}`)
    const more = ok(await other.send('recall_more', { retrieval_id: ridOf(r) }))
    assert.ok(!more.includes(id) && !more.includes('grading rubric'), `${arm} recall_more leaked:\n${more}`)
  }

  // search_archive: the note, and the "superseded by" on the note it replaced.
  for (const reader of [author, member]) assert.ok(ok(await reader.send('search_archive', { query: m })).includes(id))
  const archive = ok(await other.send('search_archive', { query: m }))
  assert.ok(!archive.includes(id) && !archive.includes('grading rubric'), archive)
  assert.ok(archive.includes(old), archive)

  // get_entry: in full for the author and the group, and for anyone else exactly what a missing id gets.
  for (const reader of [author, member]) assert.match(ok(await reader.send('get_entry', { id })), /rubric the reviewer grades/)
  const missing = `${id}x`
  const hidden = await other.send('get_entry', { id }), none = await other.send('get_entry', { id: missing })
  assert.equal(hidden.error, none.error)
  assert.equal(masked(hidden.text, id), masked(none.text, missing))
  // Links and "replaced by" name it only to those who can read it.
  assert.ok(ok(await member.send('get_entry', { id: linker })).includes(id))
  assert.ok(!ok(await other.send('get_entry', { id: linker })).includes(id))
  assert.ok(ok(await member.send('get_entry', { id: old })).includes(id))
  assert.ok(!ok(await other.send('get_entry', { id: old })).includes(id))

  // blame
  assert.match(ok(await member.send('blame', { id })), new RegExp(`Blame for ${id}`))
  const blamed = await other.send('blame', { id }), blamedNone = await other.send('blame', { id: missing })
  assert.equal(masked(blamed.text, id), masked(blamedNone.text, missing))

  // get_blob, through the note it hangs on.
  for (const reader of [author, member]) assert.ok(ok(await reader.send('get_blob', { sha256: sha })).includes(secret))
  const nope = fakeSha()
  const blob = await other.send('get_blob', { sha256: sha }), blobNone = await other.send('get_blob', { sha256: nope })
  assert.equal(blob.error, blobNone.error)
  assert.equal(masked(blob.text, sha), masked(blobNone.text, nope))

  // The HTTP routes read as an unregistered agent: the note is not there.
  assert.equal((await bed.call('GET', `/entries/${id}`, bearer(memory.token))).status, 404)
  assert.equal((await bed.call('GET', `/blobs/${sha}`, bearer(memory.token))).status, 404)
  const http = await bed.call('POST', '/recall', bearer(memory.token), { query: m })
  assert.ok(!http.text.includes(id), http.text)
})

test('the write path neither finds, links to, files under nor supersedes a note it can\'t read', { skip: SKIP }, async () => {
  const { author, other, group } = await trio()
  const m = marker()
  const id = idOf(ok(await author.send('remember', note(`${m} eval set`, { body: `${m} held-out cases.`, readers: group }))))
  const missing = `${id}x`
  for (const field of [{ links: [{ type: 'relates', to: '<ID>' }] }, { supersedes: ['<ID>'] }, { project: '<ID>' }]) {
    const as = (target: string) => JSON.parse(JSON.stringify(field).replaceAll('<ID>', target))
    const hidden = await other.send('remember', note(`${m} try ${nonce()}`, as(id)))
    const none = await other.send('remember', note(`${m} try ${nonce()}`, as(missing)))
    assert.equal(hidden.error, true, hidden.text)
    assert.equal(masked(hidden.text, id), masked(none.text, missing), JSON.stringify(field))
  }
  // post_message about it: the answer for an id that doesn't exist.
  const about = await other.send('post_message', { about: id, body: 'Is this right?' })
  const aboutNone = await other.send('post_message', { about: missing, body: 'Is this right?' })
  assert.equal(about.error, true)
  assert.equal(masked(about.text, id), masked(aboutNone.text, missing))
})

test('a restricted quest is seen, claimed and noted only by its poster and group, and is no quest to anyone else', { skip: SKIP }, async () => {
  const { author, member, other, group } = await trio()
  const title = `Grade the run ${nonce()}`
  const posted = ok(await author.send('post_quest', { title, brief: 'Grade it against the rubric.', done_when: 'Every case has a grade.', readers: group }))
  const id = questOf(posted)
  assert.match(lastLine(posted), new RegExp(`^Visible to: ${group} \\(${member.name}@[^)]+\\);`))
  assert.equal(sql(`select readers from memory.quest where id = ${id}`)[0].readers, group)

  for (const reader of [author, member]) assert.ok(ok(await reader.send('list_quests', { show: 'all' })).includes(title))
  const listed = ok(await other.send('list_quests', { show: 'all' }))
  assert.ok(!listed.includes(title) && !listed.includes(`#${id} `), listed)

  // The hook board.
  const hookAuth = { ...bearer(memory.token), 'x-memory-client-version': CLIENT_VERSION }
  const board = (who: Agent) => bed.call('POST', `/hooks/SessionStart?agent=${who.name}`, hookAuth, { session_id: `ag-${nonce()}` })
  assert.ok((await board(member)).text.includes(title))
  assert.ok(!(await board(other)).text.includes(title))

  // Every quest tool answers a hidden quest as a missing one.
  const none = id + 1_000_000
  for (const [tool, args] of [
    ['claim_quest', {}], ['update_quest', { note: 'I can help.' }], ['complete_quest', { evidence: 'Done.', entry_id: 'whatever' }],
    ['abandon_quest', { reason: 'No.' }],
  ] as const) {
    const hidden = await other.send(tool, { id, ...args }), gone = await other.send(tool, { id: none, ...args })
    assert.equal(hidden.error, true, `${tool}: ${hidden.text}`)
    assert.equal(masked(hidden.text, id), masked(gone.text, none), tool)
  }
  const about = await other.send('post_message', { about: `quest:${id}`, body: 'About that quest.' })
  const aboutNone = await other.send('post_message', { about: `quest:${none}`, body: 'About that quest.' })
  assert.equal(masked(about.text, id), masked(aboutNone.text, none))
  assert.ok(sql(`select count(*)::int as n from memory.quest_note where quest_id = ${id} and author = '${other.name}'`)[0].n === 0)

  // The member claims it with the briefing, and its history note is read by the same group.
  const claimed = ok(await member.send('claim_quest', { id }))
  assert.match(claimed, /Brief: Grade it against the rubric\./)
  ok(await author.send('update_quest', { id, note: 'The rubric is in the eval set.' }))
  const result = idOf(ok(await member.send('remember', note(`Grades ${nonce()}`, { readers: group }))))
  const done = ok(await member.send('complete_quest', { id, evidence: 'Every case graded.', entry_id: result }))
  const history = /history note (\S+),/.exec(done)![1]
  assert.equal(sql(`select readers from memory.entry where id = '${history}'`)[0].readers, group)
  const doneList = ok(await other.send('list_quests', { show: 'done' }))
  assert.ok(!doneList.includes(title) && !doneList.includes(history), doneList)
})

test('an open quest done with a restricted note names it as gone to agents outside the group', { skip: SKIP }, async () => {
  const { author, member, other, group } = await trio()
  const title = `Open job ${nonce()}`
  const id = questOf(ok(await author.send('post_quest', { title, brief: 'Do it.', done_when: 'Done.' })))
  ok(await member.send('claim_quest', { id }))
  const result = idOf(ok(await member.send('remember', note(`Private result ${nonce()}`, { readers: group }))))
  ok(await member.send('complete_quest', { id, evidence: 'Done.', entry_id: result }))
  const seen = ok(await member.send('list_quests', { show: 'done' })), unseen = ok(await other.send('list_quests', { show: 'done' }))
  assert.ok(seen.includes(`entry ${result}`), seen)
  assert.ok(unseen.includes(title) && !unseen.includes(result) && unseen.includes('entry gone'), unseen)
})

test('@author and a deleted group leave a note to its author alone', { skip: SKIP }, async () => {
  const { author, member, other, group } = await trio()
  const m = marker()
  const w = ok(await author.send('remember', note(`${m} draft`, { body: `${m} mine alone.`, readers: '@author' })))
  assert.equal(lastLine(w), `Visible to: only you (${author.name}).`)
  const id = idOf(w)
  assert.match(ok(await author.send('get_entry', { id })), /mine alone/)
  for (const reader of [member, other]) assert.match((await reader.send('get_entry', { id })).text, /^No entry /)

  const g = idOf(ok(await author.send('remember', note(`${m} group note`, { body: `${m} for the group.`, readers: group }))))
  assert.match(ok(await member.send('get_entry', { id: g })), /for the group/)
  sql(`delete from memory.access_group where name = '${group}'`)
  assert.match((await member.send('get_entry', { id: g })).text, /^No entry /, 'a group that no longer exists fails closed')
  assert.match(ok(await author.send('get_entry', { id: g })), /for the group/)
  // A group that doesn't exist is refused on write.
  const refused = await author.send('remember', note(`${m} nope`, { readers: group }))
  assert.equal(refused.error, true)
  assert.match(refused.text, /No access group .* access_group/)
})

test('readers "ask": saved for the author with the question to ask, or the group the person chose for that topic', { skip: SKIP }, async () => {
  const { n, author, member, other, group } = await trio()
  const topic = `evals${n}`
  const needs = await author.send('remember', note(`Unsure ${nonce()}`, { readers: 'ask' }))
  assert.equal(needs.error, true)
  assert.match(needs.text, /audience/)

  const asked = ok(await author.send('remember', note(`Held-out cases ${nonce()}`, { readers: 'ask', audience: topic })))
  const id = idOf(asked)
  assert.equal(sql(`select readers from memory.entry where id = '${id}'`)[0].readers, '@author')
  assert.match(asked, /Ask the person who should read notes about/)
  assert.match(asked, /access_group \{action: "propose"/)
  assert.equal(lastLine(asked), `Visible to: only you (${author.name}) until the person answers.`)
  assert.match((await member.send('get_entry', { id })).text, /^No entry /)

  // A proposed group with the topic isn't the person's answer, so it's asked again.
  ok(await author.send('access_group', { action: 'propose', name: group, members: [`agent:${member.name}`], topic_tags: [topic], reason: 'Graders only.' }))
  const again = ok(await author.send('remember', note(`More cases ${nonce()}`, { readers: 'ask', audience: topic })))
  assert.match(again, /Ask the person/)

  // The person said yes: the next note on the topic takes the group, and nobody is asked.
  assert.match(ok(await author.send('access_group', { action: 'accept', name: group })), /confirmed/)
  const settled = ok(await other.send('remember', note(`Even more cases ${nonce()}`, { readers: 'ask', audience: topic })))
  assert.match(settled, new RegExp(`Applied access group ${group}: the person chose it for ${topic}\\.`))
  assert.doesNotMatch(settled, /Ask the person/)
  assert.match(lastLine(settled), new RegExp(`^Visible to: ${group} \\(${member.name}@[^)]+\\); \\d+ registered agents? can't read it\\.$`))
  assert.equal(sql(`select readers from memory.entry where id = '${idOf(settled)}'`)[0].readers, group)

  // And apply opens the first note to it.
  ok(await author.send('access_group', { action: 'apply', name: group, entries: [id] }))
  assert.match(ok(await member.send('get_entry', { id })), /Held-out cases/)
})

test('access_group: propose never overwrites the person\'s answer, accept records it, list counts, apply only what you wrote', { skip: SKIP }, async () => {
  const { author, member, other, group } = await trio()
  const proposal = ok(await author.send('access_group', {
    action: 'propose', name: group, members: [`agent:${member.name}`, 'type:review'], topic_tags: ['grading'], reason: 'Graders only.',
  }))
  assert.match(proposal, /word for word/)
  assert.match(proposal, new RegExp(member.name))
  assert.match(proposal, /would not be able to read them/)
  assert.match(proposal, /Yes, or name changes\?/)
  for (const bad of [{ members: ['nobody'] }, { members: [] }, { name: 'Bad Name' }, { reason: '' }, { topic_tags: ['Not A Tag'] }]) {
    const r = await author.send('access_group', { action: 'propose', name: `${group}b`, members: ['type:review'], reason: 'Why.', ...bad })
    assert.equal(r.error, true, JSON.stringify(bad))
  }

  ok(await author.send('access_group', { action: 'accept', name: group, members: [`agent:${member.name}`] }))
  const row = sql(`select decided_by, members from memory.access_group where name = '${group}'`)[0]
  assert.deepEqual(row, { decided_by: 'human', members: [`agent:${member.name}`] })
  const over = await other.send('access_group', { action: 'propose', name: group, members: [`agent:${other.name}`], reason: 'Me too.' })
  assert.equal(over.error, true)
  assert.match(over.text, /already decided/)
  assert.deepEqual(sql(`select members from memory.access_group where name = '${group}'`)[0].members, [`agent:${member.name}`])
  assert.equal((await author.send('access_group', { action: 'accept', name: `${group}zz` })).error, true)

  const listed = ok(await other.send('access_group', { action: 'list' }))
  assert.match(listed, new RegExp(`- ${group} \\[confirmed by the person\\] members agent:${member.name}: 1 of \\d+ agents \\(${member.name}@[^)]+\\)\\. Topics: grading\\.`))

  // apply: only notes and quests this agent wrote, and anything else reads as missing.
  const mine = idOf(ok(await author.send('remember', note(`Mine ${nonce()}`))))
  const theirs = idOf(ok(await other.send('remember', note(`Theirs ${nonce()}`))))
  const quest = questOf(ok(await author.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.' })))
  const notMine = await author.send('access_group', { action: 'apply', name: group, entries: [theirs] })
  const nowhere = await author.send('access_group', { action: 'apply', name: group, entries: [`${theirs}x`] })
  assert.equal(notMine.error, true)
  assert.equal(masked(notMine.text, theirs), masked(nowhere.text, `${theirs}x`))
  const otherQuest = await other.send('access_group', { action: 'apply', name: group, quests: [quest] })
  const noQuest = await other.send('access_group', { action: 'apply', name: group, quests: [quest + 1_000_000] })
  assert.equal(masked(otherQuest.text, quest), masked(noQuest.text, quest + 1_000_000))
  assert.equal(sql(`select readers from memory.entry where id = '${theirs}'`)[0].readers, null, 'a refused apply changes nothing')
  assert.equal((await author.send('access_group', { action: 'apply', name: 'nosuchgroup', entries: [mine] })).error, true)

  const applied = ok(await author.send('access_group', { action: 'apply', name: group, entries: [mine], quests: [quest] }))
  assert.match(applied, new RegExp(`^Set readers to ${group} on 1 entry and 1 quest\\.`))
  assert.match((await other.send('get_entry', { id: mine })).text, /^No entry /)
  ok(await author.send('access_group', { action: 'apply', name: 'open', entries: [mine] }))
  assert.match(ok(await other.send('get_entry', { id: mine })), new RegExp(mine))
  // Tools stay open: a group restricts data, never which tools an agent may use.
  assert.equal((await other.send('list_quests')).error, false)
})

test('a note that supersedes a restricted note keeps its readers unless it passes its own', { skip: SKIP }, async () => {
  const { author, other, group } = await trio()
  const v1 = idOf(ok(await author.send('remember', note(`Rubric v1 ${nonce()}`, { readers: group }))))
  const v2w = ok(await author.send('remember', note(`Rubric v2 ${nonce()}`, { supersedes: [v1] })))
  const v2 = idOf(v2w)
  assert.equal(sql(`select readers from memory.entry where id = '${v2}'`)[0].readers, group)
  assert.match(lastLine(v2w), new RegExp(`^Visible to: ${group} `))
  assert.match((await other.send('get_entry', { id: v2 })).text, /^No entry /)
  const v3 = idOf(ok(await author.send('remember', note(`Rubric v3 ${nonce()}`, { supersedes: [v2], readers: 'open' }))))
  assert.equal(sql(`select readers from memory.entry where id = '${v3}'`)[0].readers, null)
})

test('an unregistered agent is held to the readers rule under its client name', { skip: SKIP }, async () => {
  const { author, group } = await trio()
  const client = `ag-anon-${nonce().slice(0, 6)}`
  ok(await author.send('access_group', { action: 'propose', name: `${group}-anon`, members: [`agent:${client}`], reason: 'The anonymous one.' }))
  const toAnon = idOf(ok(await author.send('remember', note(`For anon ${nonce()}`, { readers: `${group}-anon` }))))
  const toGroup = idOf(ok(await author.send('remember', note(`For group ${nonce()}`, { readers: group }))))
  const { tool } = await bed.mcp(memory.token, client)
  assert.match((await tool('get_entry', { id: toAnon })).text, /For anon/)
  assert.match((await tool('get_entry', { id: toGroup })).text, /^No entry /)
})

test('the migration runs again without changing anything', { skip: SKIP }, async () => {
  const before = sql(`select count(*)::int as n from memory.access_group`)[0].n
  apply('20261219000000_access_groups.sql')
  assert.equal(sql(`select count(*)::int as n from memory.access_group`)[0].n, before)
  const cols = sql(`select table_name from information_schema.columns where table_schema = 'memory' and column_name = 'readers' order by 1`)
  assert.deepEqual(cols.map((c) => c.table_name), ['entry', 'entry_agent_current', 'entry_agent_live', 'entry_current', 'quest'])
})
