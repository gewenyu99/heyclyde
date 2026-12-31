/**
 * Tier 3: a handoff that names its recipient. post_quest with for, post_message with to and about, and abandon_quest with for let one
 * registered agent read, claim and finish the one thing handed over, whatever its labels and groups say, and nothing else.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { bearer, idOf, marker, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner, type Owner } from './cleanup-bed.ts'
import { asTenant, exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({})
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

type Json = Record<string, any>
type Reply = { text: string; error: boolean }
const ok = (r: Reply) => {
  assert.equal(r.error, false, r.text)
  return r.text
}
const refused = (r: Reply, ...says: RegExp[]) => {
  assert.equal(r.error, true, r.text)
  for (const s of says) assert.match(r.text, s)
  return r.text
}
const said = (r: Reply, ...says: RegExp[]) => {
  for (const s of says) assert.match(r.text, s)
  return r.text
}
const questOf = (text: string) => Number(/^Posted quest #(\d+)/.exec(text)![1])
const job = (extra: Json = {}) => ({ title: `Tidy the shed ${nonce()}`, brief: `Sort the tools ${marker()}.`, done_when: 'They are sorted.', ...extra })
const note = (word: string, extra: Json = {}) => ({ pattern: 'observations', title: `Shed ${nonce()}`, body: `The tools are ${word}.`, evidence: 'Tier 3 made it.', ...extra })

function world(tag: string) {
  const o = newOwner(tag)
  const device = (box: string) => {
    const token = `tok-${randomBytes(16).toString('hex')}`
    exec(`insert into memory.device (name, token_sha256, owner_id) values ('${box}', '${sha256(token)}', '${o.id}')`)
    return token
  }
  const open = async (box: string, token: string, client: string) => {
    const { session } = await bed.open({ id: o.id, token }, { client })
    const send = async (name: string, args: Json = {}): Promise<Reply> => {
      const r = await bed.call('POST', '/mcp', { ...bearer(token), 'mcp-session-id': session }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
      assert.equal(r.status, 200, r.text)
      const body = JSON.parse(r.text)
      return { text: body.result?.content?.[0]?.text ?? body.error?.message ?? '', error: Boolean(body.error || body.result?.isError) }
    }
    return { box, token, send }
  }
  const agent = async (name: string, context = 'both', extra: Json = {}, on?: { box: string; token: string }) => {
    const box = on?.box ?? `${tag}-${name}`, token = on?.token ?? device(box)
    const s = await open(box, token, `${name}-app`)
    ok(await s.send('register_agent', { name, context, surface: 'test', description: `${name}, a tier 3 agent.`, ...extra }))
    return { name, ...s }
  }
  const group = (name: string, boxes: string[]) =>
    exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', '${name}', '${JSON.stringify(boxes.map((b) => `principal:${b}`))}', 'human', 'seed')`)
  return { o, agent, group, device, open }
}
type Agent = Awaited<ReturnType<ReturnType<typeof world>['agent']>>
const reads = async (a: Agent, id: string, word: string) => (await a.send('get_entry', { id })).text.includes(word)
const finds = async (a: Agent, title: string) => (await a.send('recall', { query: title })).text.includes(title)
const row = (id: number) => sql(`select state, claimed_by, assignee, result_entry, history_entry, lease_until from memory.quest where id = ${id}`)[0]
const page = async (o: Owner) => (await bed.me(o, 'GET', '/me/access/groups')).data as Json
const handed = async (o: Owner) => ((await page(o)).access_log as Json[]).filter((r) => r.handed_by)
const takeBack = async (o: Owner, r: Json) => bed.me(o, 'POST', `/me/access/requests/${r.id}/revoke`, { expected_version: r.version })
const HOME = 'acme/home-app', WORK = 'acme/work-app'

async function finishes(a: Agent, id: number, extra: Json = {}) {
  const word = marker()
  const entry = idOf(ok(await a.send('remember', note(word, extra))))
  ok(await a.send('complete_quest', { id, evidence: 'Looked it over.', entry_id: entry }))
  const q = row(id)
  assert.deepEqual([q.state, q.claimed_by, q.result_entry], ['done', a.name, entry])
  assert.ok(await reads(a, entry, word), 'its own result')
  assert.ok(await reads(a, q.history_entry, a.name), 'the history note')
  return { entry, word, history: String(q.history_entry) }
}

test('1. a quest posted for one agent reaches it whatever its context, project and computer', { skip: SKIP }, async () => {
  const w = world('oa'), lead = await w.agent('lead', 'work')
  const home = await w.agent('home-bot', 'personal', { projects: [HOME], strict_projects: true, computer: 'den' })
  const id = questOf(ok(await lead.send('post_quest', job({ context: 'work', project: WORK, computer: 'office', for: 'home-bot' }))))
  assert.match(ok(await home.send('list_quests')), new RegExp(`#${id} `))
  ok(await home.send('claim_quest', { id }))
  await finishes(home, id, { context: 'work', transferability: 'project', project_slug: WORK })
})

test('2. a claimed quest passes to one agent with no gap', { skip: SKIP }, async () => {
  const w = world('ob'), first = await w.agent('first', 'work'), next = await w.agent('next', 'personal'), third = await w.agent('third', 'work')
  const id = questOf(ok(await first.send('post_quest', job({ context: 'work' }))))
  ok(await first.send('claim_quest', { id }))
  ok(await first.send('abandon_quest', { id, reason: 'Next knows sheds.', for: 'next' }))
  refused(await third.send('claim_quest', { id }), /already claimed by next/)
  assert.match(ok(await next.send('check_messages')), new RegExp(`quest:${id}`))
  ok(await next.send('claim_quest', { id }))
  await finishes(next, id, { context: 'work', transferability: 'context' })
})

test('3. a message about a locked note reaches the agent it names, which can read that note', { skip: SKIP }, async () => {
  const w = world('oc'), giver = await w.agent('giver'), taker = await w.agent('taker')
  w.group('planners', [giver.box])
  const word = marker(), id = idOf(ok(await giver.send('remember', note(word, { readers: 'planners' }))))
  assert.ok(!await reads(taker, id, word))
  ok(await giver.send('post_message', { to: 'taker', about: id, body: 'Yours to carry on.' }))
  assert.match(ok(await taker.send('check_messages')), /Yours to carry on/)
  assert.ok(await reads(taker, id, word))
})

test('4. a new agent on the same computer gets the note its predecessor kept to itself', { skip: SKIP }, async () => {
  const w = world('od'), old = await w.agent('old-bot'), heir = await w.agent('new-bot', 'both', {}, old)
  const word = marker(), id = idOf(ok(await old.send('remember', note(word, { readers: '@author' }))))
  assert.ok(!await reads(heir, id, word))
  ok(await old.send('post_message', { to: 'new-bot', about: id, body: 'The lesson plan.' }))
  assert.match(ok(await heir.send('check_messages')), /The lesson plan/)
  assert.ok(await reads(heir, id, word))
})

test('a handoff opens that one item to that one agent: not its neighbour on the computer, not the rest of the group\'s notes, not wider browsing', { skip: SKIP }, async () => {
  const w = world('oe'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'personal'), beside = await w.agent('beside', 'personal', {}, taker)
  w.group('planners', [giver.box])
  const [word, other, open] = [marker(), marker(), marker()], [mine, rest, wide] = [`Gate ${marker()}`, `Gate ${marker()}`, `Gate ${marker()}`]
  const id = idOf(ok(await giver.send('remember', note(word, { title: mine, readers: 'planners', context: 'work', transferability: 'context' }))))
  const kept = idOf(ok(await giver.send('remember', note(other, { title: rest, readers: 'planners' }))))
  const realm = idOf(ok(await giver.send('remember', note(open, { title: wide, context: 'work', transferability: 'context' }))))
  assert.match(ok(await giver.send('post_message', { to: 'taker', about: id, body: 'Take this.' })), /Handed .+ to taker/)
  assert.ok(await reads(taker, id, word))
  assert.ok(await finds(taker, mine))
  assert.ok(await finds(giver, rest) && await finds(giver, wide), 'its giver finds the rest')
  for (const [a, entry, body, title] of [[taker, kept, other, rest], [taker, realm, open, wide], [beside, id, word, mine]] as const) {
    assert.ok(!await reads(a, entry, body), a.name)
    assert.ok(!await finds(a, title), a.name)
  }
  assert.ok(ok(await giver.send('post_message', { to: 'taker', about: realm, body: 'And this open one.' })))
  assert.ok(await reads(taker, realm, open), 'an open note of another realm')
  assert.equal((await handed(w.o)).length, 2)
  ok(await giver.send('post_message', { to: 'taker', about: id, body: 'Again.' }))
  assert.equal((await handed(w.o)).length, 2, 'the same handoff twice is one')
})

test('the person sees who handed what to whom, takes it back, and no agent can hand it over again', { skip: SKIP }, async () => {
  const w = world('of'), giver = await w.agent('giver'), taker = await w.agent('taker')
  w.group('planners', [giver.box])
  const word = marker(), id = idOf(ok(await giver.send('remember', note(word, { readers: 'planners' }))))
  const quest = questOf(ok(await giver.send('post_quest', job({ readers: 'planners' }))))
  for (const about of [id, `quest:${quest}`]) ok(await giver.send('post_message', { to: 'taker', about, body: 'Over to you.' }))
  const log = await handed(w.o)
  assert.deepEqual(log.map((r) => [r.agent, r.principal, r.handed_by, r.state]), Array(2).fill(['taker', taker.box, `giver@${giver.box}`, 'yes']))
  assert.ok(log.every((r) => r.created_at && r.notes[0].title))
  assert.ok(log.some((r) => r.notes[0].title.startsWith(`Quest #${quest}: `)))
  assert.deepEqual(sql(`select actor, target_type, target_id, new_state->>'to' as "to" from memory.grant_audit where owner_id = '${w.o.id}' and action = 'handoff' order by target_type`),
    [{ actor: `agent:giver@${giver.box}`, target_type: 'entry', target_id: id, to: 'taker' }, { actor: `agent:giver@${giver.box}`, target_type: 'quest', target_id: String(quest), to: 'taker' }])
  for (const r of log) assert.equal((await takeBack(w.o, r)).status, 200)
  assert.ok(!await reads(taker, id, word))
  assert.equal((await taker.send('claim_quest', { id: quest })).text, `No quest #${quest}.`)
  assert.ok(!ok(await taker.send('check_messages')).includes('Over to you'))
  refused(await giver.send('post_message', { to: 'taker', about: id, body: 'Once more.' }), /took it back/, /request_access/)
  assert.equal(Number(sql(`select count(*)::int as n from memory.grant_audit where owner_id = '${w.o.id}' and action = 'handoff_back'`)[0].n), 2)
})

test('taking one agent\'s handoff back leaves the other\'s, and new readers from the person end every handoff', { skip: SKIP }, async () => {
  const w = world('og'), giver = await w.agent('giver'), one = await w.agent('one'), two = await w.agent('two', 'both', {}, one)
  w.group('planners', [giver.box])
  const word = marker(), id = idOf(ok(await giver.send('remember', note(word, { readers: 'planners' }))))
  for (const to of ['one', 'two']) ok(await giver.send('post_message', { to, about: id, body: 'Yours.' }))
  await takeBack(w.o, (await handed(w.o)).find((r) => r.agent === 'one')!)
  assert.deepEqual([await reads(one, id, word), await reads(two, id, word)], [false, true])
  const version = Number(sql(`select policy_version from memory.entry where owner_id = '${w.o.id}' and id = '${id}'`)[0].policy_version)
  const applied = await bed.me(w.o, 'POST', '/me/access/apply', { readers: 'planners', entries: [{ id, expected_policy_version: version }] })
  assert.equal(applied.status, 200)
  assert.ok(!await reads(two, id, word))
  assert.ok((await handed(w.o)).every((r) => r.state === 'taken_back'))
})

test('an agent that cannot read an item cannot hand it over, nor learn that it exists', { skip: SKIP }, async () => {
  const w = world('oh'), giver = await w.agent('giver'), out = await w.agent('outsider'), taker = await w.agent('taker')
  w.group('planners', [giver.box])
  const id = idOf(ok(await giver.send('remember', note(marker(), { readers: 'planners' }))))
  const quest = questOf(ok(await giver.send('post_quest', job({ readers: 'planners' }))))
  const say = async (about: string) => refused(await out.send('post_message', { to: 'taker', about, body: 'Take it.' }))
  assert.equal((await say(id)).replace(id, 'X'), (await say('observations-none')).replace('observations-none', 'X'))
  assert.equal(await say(`quest:${quest}`), `No quest #${quest}.`)
  assert.equal(refused(await out.send('abandon_quest', { id: quest, reason: 'Take it.', for: 'taker' })), `No quest #${quest}.`)
  refused(await out.send('post_quest', job({ readers: 'planners', for: 'taker' })), /aren't in access group planners/, /readers "@author" and for "taker"/)
  assert.deepEqual(await handed(w.o), [])
  assert.ok(!ok(await taker.send('check_messages')).includes('Take it'))
})

test('a blocked, removed or unregistered recipient gets nothing, and an unregistered agent hands nothing over', { skip: SKIP }, async () => {
  const w = world('oi'), giver = await w.agent('giver'), blocked = await w.agent('blocked'), gone = await w.agent('gone')
  w.group('planners', [giver.box])
  const word = marker(), id = idOf(ok(await giver.send('remember', note(word, { readers: 'planners' }))))
  const block = (box: string) => exec(`insert into memory.principal_policy (owner_id, principal, quarantined_at) values ('${w.o.id}', '${box}', now())`)
  const late = await w.agent('late')
  ok(await giver.send('post_message', { to: 'late', about: id, body: 'Yours.' }))
  assert.ok(await reads(late, id, word))
  block(late.box)
  assert.ok(!await reads(late, id, word), 'blocking ends what was handed over')
  block(blocked.box)
  exec(`update memory.device set revoked_at = now() where owner_id = '${w.o.id}' and name = '${gone.box}'`)
  for (const to of ['blocked', 'gone']) {
    refused(await giver.send('post_message', { to, about: id, body: 'Yours.' }), /Name another registered agent/)
    refused(await giver.send('post_quest', job({ readers: 'planners', for: to })), /Name another registered agent/)
  }
  const nameless = await w.open(giver.box, giver.token, 'some-script')
  assert.ok((await nameless.send('get_entry', { id })).text.includes(word), 'it reads by its computer')
  const registered = await w.agent('taker')
  refused(await nameless.send('post_message', { to: 'taker', about: id, body: 'Yours.' }), /register_agent/)
  assert.ok(!await reads(registered, id, word))
})

test('another account can neither receive nor claim what was handed over', { skip: SKIP }, async () => {
  const w = world('oj'), x = world('ok'), giver = await w.agent('giver'), stranger = await x.agent('stranger')
  await x.agent('taker')
  const taker = await w.agent('taker'), word = marker(), id = idOf(ok(await giver.send('remember', note(word, { readers: '@author' }))))
  const quest = questOf(ok(await giver.send('post_quest', job({ readers: '@author', for: 'taker' }))))
  said(await giver.send('post_message', { to: 'stranger', about: id, body: 'Yours.' }), /Need a recipient|Only you can read/)
  refused(await giver.send('post_quest', job({ readers: '@author', for: 'taker', artifacts: 'no' })), /artifacts/)
  ok(await giver.send('post_message', { to: 'taker', about: id, body: 'Yours.' }))
  assert.ok(await reads(taker, id, word))
  assert.ok(!await reads(stranger, id, word))
  assert.equal((await stranger.send('claim_quest', { id: quest })).text, `No quest #${quest}.`)
  assert.deepEqual(asTenant(x.o.id, `select 1 from memory.access_request where decision_source = 'handoff'`), [])
})

test('a private note stays title only, a forgotten one stays hidden and a masked word stays masked after a handoff', { skip: SKIP }, async () => {
  const w = world('ol'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'personal')
  const secret = marker(), filed = { context: 'work', transferability: 'context' }
  const id = idOf(ok(await giver.send('remember', note(secret, { sensitivity: 'private', ...filed }))))
  const mine = (await giver.send('get_entry', { id })).text
  ok(await giver.send('post_message', { to: 'taker', about: id, body: 'Yours.' }))
  const theirs = (await taker.send('get_entry', { id })).text
  assert.ok(!mine.includes(secret) && !theirs.includes(secret), theirs)
  assert.ok(theirs.includes('Shed'), 'the title')

  const [gone, masked] = [marker(), marker()]
  const long = { ...filed, body: `The spare key of the old garden shed by the river hangs on a hook behind the blue door, next to the ladder and the rake: ${masked}.` }
  const hidden = idOf(ok(await giver.send('remember', note(gone, filed)))), covered = idOf(ok(await giver.send('remember', note(masked, long))))
  for (const about of [hidden, covered]) ok(await giver.send('post_message', { to: 'taker', about, body: 'Yours.' }))
  assert.ok(await reads(taker, hidden, gone) && await reads(taker, covered, masked))
  exec(`insert into memory.forgotten_entry (owner_id, forget_group_id, entry_id, actor) values ('${w.o.id}', gen_random_uuid(), '${hidden}', 'owner')`)
  assert.ok(!await reads(taker, hidden, gone))
  ok(await giver.send('amnestics', { ids: [covered], spans: [masked] }))
  assert.ok(!await reads(taker, covered, masked))
  refused(await giver.send('post_message', { to: 'taker', about: hidden, body: 'Yours.' }), /neither/)
})

test('a locked quest posted for an agent outside the group: it alone claims it, and its locked result and the history read back', { skip: SKIP }, async () => {
  const w = world('om'), lead = await w.agent('lead', 'work'), taker = await w.agent('taker', 'personal'), other = await w.agent('other', 'work')
  w.group('planners', [lead.box])
  for (const readers of ['planners', '@author']) {
    const id = questOf(said(await lead.send('post_quest', job({ readers, context: 'work', for: 'taker' })), /Handed to taker/))
    assert.equal((await other.send('claim_quest', { id })).text, `No quest #${id}.`)
    ok(await taker.send('claim_quest', { id }))
    const done = await finishes(taker, id, { context: 'work', transferability: 'context', ...(readers === 'planners' ? { readers } : {}) })
    assert.ok(await reads(lead, done.history, 'taker'), `${readers}: the poster reads the history`)
    assert.ok(await reads(lead, done.entry, done.word), `${readers}: and the result`)
    assert.ok(!await reads(other, done.history, 'taker'))
  }
  const asks = questOf(ok(await lead.send('post_quest', job({ readers: 'ask', audience: 'sheds', for: 'taker' }))))
  assert.equal((await taker.send('claim_quest', { id: asks })).text, `No quest #${asks}.`, 'one that waits for the person waits')
})

test('a message about an open quest of another realm lets the agent it names claim and finish it, and the refusal before says so', { skip: SKIP }, async () => {
  const w = world('on'), lead = await w.agent('lead', 'work'), taker = await w.agent('taker', 'personal')
  const id = questOf(ok(await lead.send('post_quest', job({ context: 'work' }))))
  refused(await taker.send('claim_quest', { id }), new RegExp(`ask lead to hand it over with post_message \\{to: "taker", about: "quest:${id}", body\\}\\.$`))
  ok(await lead.send('post_message', { to: 'taker', about: `quest:${id}`, body: 'Yours.' }))
  ok(await taker.send('claim_quest', { id }))
  await finishes(taker, id, { context: 'work', transferability: 'context' })
})

test('the one a locked item was handed to can answer about it', { skip: SKIP }, async () => {
  const w = world('oo'), giver = await w.agent('giver'), taker = await w.agent('taker')
  const id = idOf(ok(await giver.send('remember', note(marker(), { readers: '@author' })))), quest = questOf(ok(await giver.send('post_quest', job({ readers: '@author' }))))
  for (const about of [id, `quest:${quest}`]) {
    const first = Number(/^Posted message (\d+)/.exec(ok(await giver.send('post_message', { to: 'taker', about, body: 'Yours.' })))![1])
    ok(await taker.send('post_message', { reply_to: first, body: `Thanks for ${about}.` }))
    assert.match(ok(await giver.send('check_messages')), new RegExp(`Thanks for ${about}`))
  }
  refused(await giver.send('post_message', { to: 'all', about: id, body: 'Anyone?' }), /Only you can read/, /post_message \{to: "<its name>"/)
})

test('passing a claim: only its claimer can, only to a registered agent, and unused it returns to the board', { skip: SKIP }, async () => {
  const w = world('op'), first = await w.agent('first', 'work'), next = await w.agent('next', 'personal'), third = await w.agent('third', 'work')
  w.group('planners', [first.box, third.box])
  const id = questOf(ok(await first.send('post_quest', job({ context: 'work', readers: 'planners' }))))
  refused(await first.send('abandon_quest', { id, reason: 'Go.', for: 'next' }), new RegExp(`post_message \\{to: "next", about: "quest:${id}", body\\}`))
  assert.equal(row(id).state, 'open', 'its poster did not withdraw it')
  ok(await first.send('claim_quest', { id }))
  refused(await third.send('claim_quest', { id }), new RegExp(`ask first to pass it on with abandon_quest \\{id: ${id}, reason, for: "third"\\}`))
  refused(await third.send('abandon_quest', { id, reason: 'Go.', for: 'next' }), /Only its claimer/)
  for (const to of ['nobody-here', 'claude', 'any']) refused(await first.send('abandon_quest', { id, reason: 'Go.', for: to }), /registered agent/)
  refused(await first.send('abandon_quest', { id, reason: 'Go.', for: 'first' }), /already hold/)
  assert.equal(row(id).claimed_by, 'first')
  ok(await first.send('abandon_quest', { id, reason: 'Go.', for: 'next' }))
  const held = String(row(id).lease_until)
  refused(await first.send('claim_quest', { id }), /already claimed by next/)
  await next.send('recall', { query: 'sheds' })
  assert.equal(String(row(id).lease_until), held, 'other work does not renew a claim nobody took up')
  assert.match(ok(await next.send('list_quests', { show: 'mine' })), /held for it until/)
  exec(`update memory.quest set lease_until = now() - interval '1 minute' where id = ${id}`)
  ok(await third.send('claim_quest', { id }))
  assert.equal(row(id).claimed_by, 'third')
})

test('two chats race for a quest as it is passed on, and only the agent it was passed to gets it', { skip: SKIP }, async () => {
  const w = world('oq'), first = await w.agent('first'), next = await w.agent('next'), third = await w.agent('third')
  for (let i = 0; i < 5; i++) {
    const id = questOf(ok(await first.send('post_quest', job())))
    ok(await first.send('claim_quest', { id }))
    const [passed, ...tries] = await Promise.all([first.send('abandon_quest', { id, reason: 'Go.', for: 'next' }), ...Array.from({ length: 4 }, () => third.send('claim_quest', { id }))])
    ok(passed)
    assert.ok(tries.every((t) => t.error))
    assert.equal(row(id).claimed_by, 'next')
    ok(await next.send('claim_quest', { id }))
  }
})

test('the database takes a handoff only from the handoff itself, and only one item at a time', { skip: SKIP }, () => {
  const w = world('or')
  const put = (ids: string[], setting: string) => asTenant(w.o.id, `with s as (select set_config('memory.decided_by', '${setting}', true) as x)
    insert into memory.access_request (credential, agent_name, entry_ids, reason, state, granted, decided_at, decision_source, handed_by)
    select 'principal:a', 'b', '${JSON.stringify(ids.map((id) => ({ id, version: 1 })))}', 'r', 'yes', '${JSON.stringify(ids)}', now(), 'handoff', 'c@d' from s where x is not null returning 1 as made`)
  assert.equal((put(['x'], '') as Json).code, '42501')
  assert.equal((put(['x', 'y'], 'handoff') as Json).code, '42501')
  assert.deepEqual(put(['x'], 'handoff'), [{ made: 1 }])
})

test('an unregistered chat on a connection two agents share gets nothing of what was handed to one of them, and hands nothing over', { skip: SKIP }, async () => {
  const w = world('os'), giver = await w.agent('giver'), box = 'os-shared', token = w.device(box)
  w.group('planners', [giver.box])
  const one = await w.open(box, token, 'twins-app'), two = await w.open(box, token, 'twins-app')
  for (const [s, name] of [[one, 'one'], [two, 'two']] as const) ok(await s.send('register_agent', { name, context: 'both', surface: 'test', description: 'A twin.' }))
  const word = marker(), id = idOf(ok(await giver.send('remember', note(word, { readers: 'planners' }))))
  const quest = questOf(ok(await giver.send('post_quest', job({ readers: 'planners', for: 'one' }))))
  ok(await giver.send('post_message', { to: 'one', about: id, body: 'Yours.' }))
  const stray = await w.open(box, token, 'twins-app')
  assert.ok((await one.send('get_entry', { id })).text.includes(word))
  for (const s of [two, stray]) {
    assert.ok(!(await s.send('get_entry', { id })).text.includes(word))
    assert.equal((await s.send('claim_quest', { id: quest })).text, `No quest #${quest}.`)
  }
  const open = questOf(ok(await giver.send('post_quest', job({ for: 'one' }))))
  refused(await stray.send('claim_quest', { id: open }), /Register with register_agent/)
})

test('the board a session starts with shows a quest of another realm to the agent it was posted for', { skip: SKIP }, async () => {
  const w = world('ot'), lead = await w.agent('lead', 'work'), taker = await w.agent('taker', 'personal'), other = await w.agent('other', 'personal')
  const id = questOf(ok(await lead.send('post_quest', job({ context: 'work', for: 'taker' }))))
  const start = async (a: Agent) => (await bed.call('POST', `/hooks/SessionStart?agent=${a.name}`, bearer(a.token), { session_id: `ot-${nonce()}` })).text
  assert.ok((await start(taker)).includes(`#${id} `))
  assert.ok(!(await start(other)).includes(`#${id} `))
})

test('the migration runs again over requests and handoffs that are there, and changes none of them', { skip: SKIP }, async () => {
  const w = world('ou'), giver = await w.agent('giver'), taker = await w.agent('taker')
  const word = marker(), id = idOf(ok(await giver.send('remember', note(word, { readers: '@author' }))))
  ok(await giver.send('post_message', { to: 'taker', about: id, body: 'Yours.' }))
  exec(`insert into memory.access_request (owner_id, credential, agent_name, entry_ids, reason, state, decision_source, decided_at) values
    ('${w.o.id}', 'principal:a', 'a', '[]', 'r', 'waiting', null, null), ('${w.o.id}', 'principal:a', 'a', '[]', 'r', 'yes', 'card', now())`)
  const rows = () => JSON.stringify(sql(`select to_jsonb(r) as r from memory.access_request r where owner_id = '${w.o.id}' order by id`))
  const before = rows()
  exec(readFileSync(new URL('../../../memory/supabase/migrations/20261230140000_handoffs.sql', import.meta.url), 'utf8'))
  assert.equal(rows(), before)
  assert.ok(await reads(taker, id, word))
})

const FILED = { context: 'work', transferability: 'context' }
const endAll = async (o: Owner, agent: string) => {
  const open = (await handed(o)).filter((r) => r.agent === agent && r.state === 'yes')
  for (const r of open) assert.equal((await takeBack(o, r)).status, 200)
  return open.length
}

test('an open quest posted for an agent its labels would have stopped is listed, and taking it back ends it', { skip: SKIP }, async () => {
  const w = world('pa'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'personal')
  const id = questOf(ok(await giver.send('post_quest', job({ context: 'work', for: 'taker' }))))
  ok(await giver.send('post_message', { to: 'taker', about: `quest:${id}`, body: 'Yours.' }))
  assert.equal(await endAll(w.o, 'taker'), 1)
  refused(await taker.send('claim_quest', { id }), /can't read/)
  assert.equal(row(id).state, 'open')
  refused(await giver.send('post_message', { to: 'taker', about: `quest:${id}`, body: 'Again.' }), /took it back/, /another registered agent/)
})

test('taking a handoff back ends a claim made or passed through it, before and after it is taken up', { skip: SKIP }, async () => {
  const w = world('pb'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'personal')
  w.group('planners', [giver.box])
  for (const locked of [{}, { readers: 'planners' }]) for (const takenUp of [false, true]) {
    const id = questOf(ok(await giver.send('post_quest', job({ context: 'work', ...locked }))))
    ok(await giver.send('claim_quest', { id }))
    ok(await giver.send('abandon_quest', { id, reason: 'For the shed keeper.', for: 'taker' }))
    if (takenUp) ok(await taker.send('claim_quest', { id }))
    const entry = idOf(ok(await taker.send('remember', note(marker(), FILED))))
    assert.equal(await endAll(w.o, 'taker'), 1)
    assert.deepEqual([row(id).state, row(id).claimed_by], ['open', null])
    refused(await taker.send('claim_quest', { id }))
    refused(await taker.send('complete_quest', { id, evidence: 'Done.', entry_id: entry }))
    ok(await giver.send('claim_quest', { id }))
  }
})

test('a handoff the agent did not need writes no row, whatever its projects, computer and type say', { skip: SKIP }, async () => {
  const w = world('pc'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'work', { projects: [HOME], computer: 'den', type: 'research' })
  const id = questOf(ok(await giver.send('post_quest', job({ context: 'work', project: WORK, computer: 'office', agent_type: 'coding', for: 'taker' }))))
  assert.deepEqual(await handed(w.o), [])
  const start = await bed.call('POST', '/hooks/SessionStart?agent=taker', bearer(taker.token), { session_id: `pc-${nonce()}` })
  assert.ok(start.text.includes(`#${id} `), 'the board still shows it')
  ok(await taker.send('claim_quest', { id }))
  ok(await taker.send('abandon_quest', { id, reason: 'Back.' }))
  ok(await giver.send('claim_quest', { id }))
  ok(await giver.send('abandon_quest', { id, reason: 'Go.', for: 'taker' }))
  assert.deepEqual(await handed(w.o), [])
})

test('claims racing a take-back never leave the agent holding the quest', { skip: SKIP }, async () => {
  const w = world('pd'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'personal')
  for (let i = 0; i < 8; i++) {
    const id = questOf(ok(await giver.send('post_quest', job({ context: 'work', for: 'taker' }))))
    const [r] = (await handed(w.o)).filter((x) => x.state === 'yes')
    const [, back] = await Promise.all([taker.send('claim_quest', { id }), takeBack(w.o, r)])
    assert.equal(back.status, 200)
    assert.equal(row(id).state, 'open')
  }
})

test('the recipient of a locked quest opens the files it lists, and nobody else outside does', { skip: SKIP }, async () => {
  const w = world('pe'), giver = await w.agent('giver'), taker = await w.agent('taker'), other = await w.agent('other')
  w.group('planners', [giver.box])
  for (const readers of ['planners', '@author']) {
    const file = `plan ${marker()}`, sha = sha256(file)
    ok(await giver.send('remember', note(marker(), { readers, artifacts: [{ name: 'plan.md', kind: 'document', text: file }] })))
    const id = questOf(ok(await giver.send('post_quest', job({ readers, for: 'taker', artifacts: [{ name: 'plan.md', sha256: sha }] }))))
    assert.ok(ok(await taker.send('claim_quest', { id })).includes(sha))
    assert.ok((await taker.send('get_blob', { sha256: sha })).text.includes(file))
    assert.ok(!(await other.send('get_blob', { sha256: sha })).text.includes(file))
    await endAll(w.o, 'taker')
    assert.ok(!(await taker.send('get_blob', { sha256: sha })).text.includes(file))
  }
})

test('a handed note is only read: its recipient cannot mask, replace, forget or redact it', { skip: SKIP }, async () => {
  const w = world('pf'), giver = await w.agent('giver'), taker = await w.agent('taker'), mate = await w.agent('mate'), word = marker()
  w.group('planners', [giver.box, mate.box])
  const id = idOf(ok(await giver.send('remember', note(word, { readers: 'planners', body: `The spare key of the old garden shed by the river hangs on a hook behind the blue door, next to the ladder and the rake: ${word}.` }))))
  ok(await giver.send('post_message', { to: 'taker', about: id, body: 'Yours.' }))
  refused(await taker.send('amnestics', { ids: [id], spans: [word] }))
  refused(await taker.send('remember', note('wrong', { supersedes: [id] })), /handed to you to read/)
  refused(await taker.send('forget', { ids: [id] }))
  refused(await taker.send('redact', { ids: [id], mode: 'entry' }))
  ok(await taker.send('remember', note('noted', { links: [{ type: 'relates', to: id }] })))
  assert.ok(await reads(mate, id, word) && await reads(taker, id, word))
  ok(await mate.send('amnestics', { ids: [id], spans: [word] }))
})

test('finishing a quest opens its history to the poster and no note of another group', { skip: SKIP }, async () => {
  const w = world('pg'), poster = await w.agent('poster'), taker = await w.agent('taker'), word = marker()
  w.group('evals', [taker.box])
  const id = questOf(ok(await poster.send('post_quest', job({ readers: '@author', for: 'taker' }))))
  ok(await taker.send('claim_quest', { id }))
  const entry = idOf(ok(await taker.send('remember', note(word, { readers: 'evals' }))))
  ok(await taker.send('complete_quest', { id, evidence: 'Looked it over.', entry_id: entry }))
  assert.ok(!await reads(poster, entry, word))
  const history = await poster.send('get_entry', { id: String(row(id).history_entry) })
  assert.ok(history.text.includes('taker') && !history.text.includes(entry), history.text)
})

test('nothing names an unreadable replacement, older version or link of a handed note, live or archived', { skip: SKIP }, async () => {
  const w = world('ph'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'personal'), title = `Beta ${marker()}`
  const first = idOf(ok(await giver.send('remember', note('oldest', { ...FILED, title: `Alpha ${marker()}` }))))
  const beside = idOf(ok(await giver.send('remember', note('beside', { ...FILED, title: `Gamma ${marker()}` }))))
  const mid = idOf(ok(await giver.send('remember', note('old', { ...FILED, title, supersedes: [first], links: [{ type: 'relates', to: beside }] }))))
  const last = idOf(ok(await giver.send('remember', note('new', { ...FILED, title: `Merger off ${marker()}`, supersedes: [mid] }))))
  ok(await giver.send('post_message', { to: 'taker', about: mid, body: 'Yours.' }))
  const quiet = async () => {
    for (const [tool, args] of [['get_entry', { id: mid }], ['blame', { id: mid }], ['recall', { query: title }], ['search_archive', { query: title }], ['search_archive', { query: title, include: 'superseded' }]] as const) {
      const r = await taker.send(tool, args)
      for (const other of [first, beside, last]) assert.ok(!r.text.includes(other), `${tool}: ${r.text}`)
    }
  }
  assert.ok((await taker.send('search_archive', { query: title })).text.includes(mid))
  await quiet()
  bed.coldBatch(w.o.id, [{ id: mid, title, body: 'The tools are old.', context: 'work', transferability: 'context', reason: 'superseded', superseded_by: last,
    links: [{ dir: 'to', type: 'supersedes', other: first }, { dir: 'to', type: 'relates', other: beside }] }])
  exec(`delete from memory.link where owner_id = '${w.o.id}' and '${mid}' in (src, dst); delete from memory.entry_provenance where owner_id = '${w.o.id}' and entry_id = '${mid}';
    delete from memory.entry where owner_id = '${w.o.id}' and id = '${mid}'`)
  assert.match((await taker.send('get_entry', { id: mid })).text, /cold storage/)
  await quiet()
})

test('a refused file never names the note that holds it', { skip: SKIP }, async () => {
  const w = world('pi'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'personal'), file = `f ${marker()}`
  const id = idOf(ok(await giver.send('remember', note('x', { ...FILED, title: 'Layoffs planned for Friday', artifacts: [{ name: 'a.md', kind: 'document', text: file }] }))))
  const r = await taker.send('get_blob', { sha256: sha256(file) })
  assert.ok(!r.text.includes(id) && !r.text.includes(file), r.text)
})

test('a result the person once took back from the poster does not stop the quest from closing, with one history note', { skip: SKIP }, async () => {
  const w = world('pj'), poster = await w.agent('poster', 'work'), taker = await w.agent('taker', 'personal')
  const entry = idOf(ok(await taker.send('remember', note('x', { context: 'personal', transferability: 'context' }))))
  ok(await taker.send('post_message', { to: 'poster', about: entry, body: 'See this.' }))
  await endAll(w.o, 'poster')
  const id = questOf(ok(await poster.send('post_quest', job({ context: 'work', readers: '@author', for: 'taker' }))))
  ok(await taker.send('claim_quest', { id }))
  ok(await taker.send('complete_quest', { id, evidence: 'Looked it over.', entry_id: entry }))
  assert.equal(row(id).state, 'done')
  assert.ok(!await reads(poster, entry, 'The tools are x'))
  assert.equal(Number(sql(`select count(*)::int as n from memory.entry where owner_id = '${w.o.id}' and title like 'Quest #${id} done%'`)[0].n), 1)
})

test('an app the person disconnected cannot be handed anything', { skip: SKIP }, async () => {
  const w = world('pk'), giver = await w.agent('giver'), app = 'app-1234'
  await w.agent('taker')
  w.group('planners', [giver.box])
  exec(`update memory.agent set registered_by = 'oauth:${app}' where owner_id = '${w.o.id}' and name = 'taker';
    update memory.account set oauth_apps = '{"${app}":{"id":"${app}","name":"Chat","granted_at":"2026-12-01T00:00:00Z"}}' where owner_id = '${w.o.id}'`)
  const give = async () => giver.send('post_message', { to: 'taker', about: idOf(ok(await giver.send('remember', note(marker(), { readers: 'planners' })))), body: 'Yours.' })
  ok(await give())
  assert.equal((await bed.me(w.o, 'DELETE', `/me/apps/${app}`)).status, 200)
  refused(await give(), /connection was removed/)
})

test('a note the person locks after a quest was handed over closes its file to the recipient, whoever the quest is for', { skip: SKIP }, async () => {
  const w = world('ql'), giver = await w.agent('giver', 'work'), taker = await w.agent('taker', 'personal'), other = await w.agent('other', 'work')
  w.group('planners', [giver.box])
  for (const readers of ['open', 'planners', '@author']) {
    const file = `plan ${marker()}`, sha = sha256(file), has = async (a: Agent) => (await a.send('get_blob', { sha256: sha })).text.includes(file)
    const id = idOf(ok(await giver.send('remember', note(marker(), { ...FILED, artifacts: [{ name: 'plan.md', kind: 'document', text: file }] }))))
    ok(await giver.send('post_quest', job({ context: 'work', readers, for: 'taker', artifacts: [{ name: 'plan.md', sha256: sha }] })))
    assert.deepEqual([await has(giver), await has(other), await has(taker)], [true, true, true], readers)
    const version = Number(sql(`select policy_version from memory.entry where owner_id = '${w.o.id}' and id = '${id}'`)[0].policy_version)
    assert.equal((await bed.me(w.o, 'POST', '/me/access/apply', { readers: 'planners', entries: [{ id, expected_policy_version: version }] })).status, 200)
    assert.deepEqual([await has(giver), await has(other), await has(taker)], [true, false, false], readers)
  }
})

test('search_archive says that a note was replaced, and names the replacement only to an agent that reads it', { skip: SKIP }, async () => {
  const w = world('qr'), writer = await w.agent('writer', 'work'), reader = await w.agent('reader', 'personal'), title = `Beta ${marker()}`
  const old = idOf(ok(await writer.send('remember', note('old', { title, context: 'general', transferability: 'general' }))))
  const next = idOf(ok(await writer.send('remember', note('new', { ...FILED, title: `Delta ${marker()}`, supersedes: [old] }))))
  for (const include of ['all', 'superseded']) {
    const [mine, theirs] = [await writer.send('search_archive', { query: title, include }), await reader.send('search_archive', { query: title, include })]
    assert.ok(mine.text.includes(`superseded by ${next}`), mine.text)
    assert.ok(theirs.text.includes(old) && / superseded · /.test(theirs.text) && !theirs.text.includes(next), theirs.text)
  }
})
