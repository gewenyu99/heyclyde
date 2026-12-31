/**
 * Tier 3: an agent that couldn't finish a quest is told so before it starts. complete_quest refuses a result note its caller can't
 * read, so claim_quest, dispatch_quest and post_quest hold agents to that same rule on a note filed as the quest is. complete_quest
 * itself and every read rule stay as they were. Each test has an owner of its own, so its agents are all the agents there are.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { bearer, bedFor, idOf, marker, nonce, note, sha256 } from './bed.ts'
import { exec, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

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
type Agent = { name: string; device: string; send: (tool: string, args?: Record<string, unknown>) => Promise<Reply> }
const HOME_APP = 'acme/personal-app', WORK_APP = 'acme/work-app'
const ok = (r: Reply) => {
  assert.equal(r.error, false, r.text)
  return r.text
}
/** A refusal in one plain sentence. */
const refused = (r: Reply, ...says: RegExp[]) => {
  assert.equal(r.error, true, r.text)
  for (const s of says) assert.match(r.text, s)
  assert.ok(r.text.length < 330 && !/\n|\. /.test(r.text), `one plain sentence: ${r.text}`)
  return r.text
}
const questOf = (text: string) => Number(/^Posted quest #(\d+)/.exec(text)![1])
const row = (id: number) => sql(`select state, claimed_by, lease_until, result_entry from memory.quest where id = ${id}`)[0]
const kinds = (id: number) => sql(`select kind from memory.quest_note where quest_id = ${id} order by id`).map((r) => r.kind)
const untouched = (id: number) => {
  assert.deepEqual(row(id), { state: 'open', claimed_by: null, lease_until: null, result_entry: null })
  assert.deepEqual(kinds(id), ['post'], 'nothing but the post is on it')
}

function world(tag: string) {
  const owner = randomUUID(), email = `qc-${tag}-${nonce()}@example.com`
  exec(`insert into memory.allowed_email (email, plan) values ('${email}', 'owner');
    insert into memory.account (owner_id, email, email_confirmed) values ('${owner}', '${email}', true);`)
  const session = async (client: string) => {
    const device = `box-${nonce()}`, token = `tok-${randomBytes(10).toString('hex')}`
    exec(`insert into memory.device (name, token_sha256, owner_id) values ('${device}', '${sha256(token)}', '${owner}');`)
    const init = await bed.call('POST', '/mcp', bearer(token), { jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: client } } })
    const id = String(init.headers['mcp-session-id'])
    const send = async (name: string, args: Record<string, unknown> = {}): Promise<Reply> => {
      const r = await bed.call('POST', '/mcp', { ...bearer(token), 'mcp-session-id': id }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
      assert.equal(r.status, 200, r.text)
      const out = JSON.parse(r.text).result
      return { text: out.content[0].text, error: Boolean(out.isError) }
    }
    return { device, send }
  }
  const agent = async (name: string, context: string, extra: Record<string, unknown> = {}): Promise<Agent> => {
    const s = await session(`${name}-app`)
    ok(await s.send('register_agent', { name, context, surface: 'claude-code', description: `${name}, a tier 3 agent.`, ...extra }))
    return { name, ...s }
  }
  const quests = () => Number(sql(`select count(*)::int as n from memory.quest where owner_id = '${owner}'`)[0].n)
  return { owner, session, agent, quests }
}
const job = (extra: Record<string, unknown> = {}) => ({ title: `Tidy the menu ${nonce()}`, brief: 'Sort the menu.', done_when: 'It is sorted.', ...extra })
/** The result note, filed as the quest is, with a word only it holds. */
const result = (word: string, context: string, project?: string) => note(`Menu sorted ${nonce()}`, {
  body: `Sorted, ${word}.`, context, ...(project ? { transferability: 'project', project_slug: project } : { transferability: context === 'general' ? 'general' : 'context' }),
})
/** Claims, saves the result as the quest files it, and completes. */
async function finishes(a: Agent, id: number, context: string, project?: string) {
  ok(await a.send('claim_quest', { id }))
  const entry = idOf(ok(await a.send('remember', result(marker(), context, project))))
  ok(await a.send('complete_quest', { id, evidence: 'Read it through.', entry_id: entry }))
  const { state, claimed_by, result_entry } = row(id)
  assert.deepEqual({ state, claimed_by, result_entry }, { state: 'done', claimed_by: a.name, result_entry: entry })
  return entry
}

test('a work agent is refused a personal quest before it starts, a personal agent finishes it, and the work agent still reads none of it', { skip: SKIP }, async () => {
  const w = world('realm'), work = await w.agent('work-bot', 'work'), home = await w.agent('home-bot', 'personal', { projects: [HOME_APP] })
  // A work coordinator may post it for anyone, or for the personal agent by name.
  for (const more of [{}, { for: 'home-bot' }]) {
    const id = questOf(ok(await work.send('post_quest', job({ context: 'personal', project: HOME_APP, ...more }))))
    const said = refused(await work.send('claim_quest', { id }), new RegExp(`^Quest #${id} isn't claimed`), /personal note for acme\/personal-app/, /work-bot can't read/,
      new RegExp(`, so ask another agent to hand it over with post_message \\{to: "work-bot", about: "quest:${id}", body\\}\\.$`))
    assert.ok(!said.includes('Sort the menu'), 'the brief stays unsaid')
    untouched(id)

    ok(await home.send('claim_quest', { id }))
    const word = marker(), entry = idOf(ok(await home.send('remember', result(word, 'personal', HOME_APP))))
    ok(await home.send('complete_quest', { id, evidence: 'Read it through.', entry_id: entry }))
    assert.equal(row(id).state, 'done')

    // The read wall and complete_quest's own guard are what they were.
    const got = await work.send('get_entry', { id: entry })
    assert.ok(!got.text.includes(word), got.text)
    assert.ok(!(await work.send('recall', { query: word })).text.includes(`Sorted, ${word}`))
    const own = questOf(ok(await work.send('post_quest', job({ context: 'work' }))))
    ok(await work.send('claim_quest', { id: own }))
    const cited = await work.send('complete_quest', { id: own, evidence: 'Not mine.', entry_id: entry })
    assert.equal(cited.error, true, cited.text)
    assert.match(cited.text, /outside your permissions/)
    assert.ok(!cited.text.includes(word))
    assert.equal(row(own).state, 'claimed')
  }
})

test('complete_quest still refuses a result its claimer cannot read, on a quest claimed before the rule', { skip: SKIP }, async () => {
  const w = world('old'), work = await w.agent('work-bot', 'work')
  const id = questOf(ok(await work.send('post_quest', job({ context: 'work' }))))
  ok(await work.send('claim_quest', { id }))
  // As a claim made before this rule stands: the chat holds a quest of another realm.
  exec(`update memory.quest set context = 'personal', project = '${HOME_APP}' where id = ${id}`)
  const entry = idOf(ok(await work.send('remember', result(marker(), 'personal', HOME_APP))))
  const done = await work.send('complete_quest', { id, evidence: 'Read it through.', entry_id: entry })
  assert.equal(done.error, true, done.text)
  assert.match(done.text, /outside your permissions/)
  // The chat that holds it may still renew it and report on it. Given back, it can't be taken again.
  ok(await work.send('claim_quest', { id }))
  ok(await work.send('update_quest', { id, note: 'Handing this on.' }))
  ok(await work.send('abandon_quest', { id, reason: 'For a personal agent.' }))
  refused(await work.send('claim_quest', { id }), /can't read/)
  assert.equal(row(id).state, 'open')
})

test('a quest of both realms: whoever can read a general note takes it, with a project or without', { skip: SKIP }, async () => {
  const w = world('both'), work = await w.agent('work-bot', 'work'), home = await w.agent('home-bot', 'personal', { projects: [HOME_APP], strict_projects: true })
  for (const project of [undefined, HOME_APP]) {
    const post = async () => questOf(ok(await work.send('post_quest', job({ context: 'both', ...(project ? { project } : {}) }))))
    await finishes(home, await post(), 'general', project)
    // An agent not held to its projects reads a general note of any of them, so it can finish this one too.
    await finishes(work, await post(), 'general', project)
  }
})

test('an agent held to its projects is refused a quest of another project, in its own realm and in both', { skip: SKIP }, async () => {
  const w = world('strict'), poster = await w.agent('lead', 'both')
  const strict = await w.agent('strict-bot', 'work', { projects: [WORK_APP], strict_projects: true })
  for (const context of ['work', 'both']) {
    const id = questOf(ok(await poster.send('post_quest', job({ context, project: HOME_APP }))))
    refused(await strict.send('claim_quest', { id }), new RegExp(`${context === 'both' ? 'general' : 'work'} note for acme/personal-app`), /strict-bot can't read/)
    untouched(id)
    await finishes(strict, questOf(ok(await poster.send('post_quest', job({ context, project: WORK_APP })))), context === 'both' ? 'general' : 'work', WORK_APP)
  }
  await finishes(strict, questOf(ok(await poster.send('post_quest', job({ context: 'work' })))), 'work')
})

test('home and personal are one realm, an agent of both takes any quest, and a personal agent is refused a work one', { skip: SKIP }, async () => {
  const w = world('realms'), any = await w.agent('any-bot', 'both'), home = await w.agent('home-bot', 'home'), personal = await w.agent('own-bot', 'personal')
  const post = async (context: string) => questOf(ok(await any.send('post_quest', job({ context }))))
  await finishes(home, await post('personal'), 'personal')
  await finishes(personal, await post('home'), 'home')
  for (const context of ['work', 'personal', 'hobby']) await finishes(any, await post(context), context)
  const id = await post('work')
  refused(await personal.send('claim_quest', { id }), /work note/, /own-bot can't read/)
  untouched(id)
})

test('post_quest posts a quest for any registered agent it names, and that agent finishes it whatever its realm and projects', { skip: SKIP }, async () => {
  const w = world('for'), work = await w.agent('work-bot', 'work'), home = await w.agent('home-bot', 'personal', { projects: [HOME_APP], strict_projects: true })
  const two = await w.agent('work-two', 'work'), by: Record<string, Agent> = { 'work-bot': work, 'work-two': two, 'home-bot': home }
  // For itself, for another agent of its realm, and for a personal agent with the context left to the work poster's own.
  for (const [name, more] of [['work-bot', { context: 'personal' }], ['work-two', { context: 'personal' }], ['home-bot', {}], ['home-bot', { context: 'personal', project: WORK_APP }]] as const) {
    const filed: { context?: string; project?: string } = { project: HOME_APP, ...more }
    await finishes(by[name], questOf(ok(await work.send('post_quest', job({ ...filed, for: name })))), filed.context ?? 'work', filed.project)
  }
  await finishes(home, questOf(ok(await work.send('post_quest', job({ context: 'personal', project: HOME_APP, for: 'home-bot' })))), 'personal', HOME_APP)
  // A family, and a name nobody registered yet, are nobody it can hold to a rule.
  for (const name of ['claude', 'codex', 'someone-new']) ok(await work.send('post_quest', job({ context: 'personal', project: HOME_APP, for: name })))
})

test('post_quest refuses two realms in one quest, and an @author quest its poster could not finish', { skip: SKIP }, async () => {
  const w = world('odd'), work = await w.agent('work-bot', 'work')
  await w.agent('home-bot', 'personal')
  const before = w.quests()
  refused(await work.send('post_quest', job({ context: 'work', project: HOME_APP, target: { context: 'personal' } })), /context work and target\.context personal are different realms/)
  refused(await work.send('post_quest', job({ context: 'personal', readers: '@author' })), /^Not posted: only you could claim this @author quest/, /you can't read/)
  assert.equal(w.quests(), before, 'nothing was posted')
  ok(await work.send('post_quest', job({ context: 'personal', target: { context: 'home' } })))
  ok(await work.send('post_quest', job({ target: { context: 'personal' } })))
  ok(await work.send('post_quest', job({ readers: '@author' })))
  // Who reads this one is the person's to say, so it waits for them.
  ok(await work.send('post_quest', job({ context: 'personal', readers: 'ask', audience: 'menus' })))
})

test('a quest nobody registered could finish still posts, and the reply says so', { skip: SKIP }, async () => {
  const w = world('nobody'), work = await w.agent('work-bot', 'work')
  const none = /None of the person's registered agents can read a personal note for acme\/personal-app/
  assert.match(ok(await work.send('post_quest', job({ context: 'personal', project: HOME_APP }))), none)
  assert.doesNotMatch(ok(await work.send('post_quest', job({ context: 'work' }))), /None of the person's registered agents/)
  await w.agent('home-bot', 'personal')
  assert.doesNotMatch(ok(await work.send('post_quest', job({ context: 'personal', project: HOME_APP }))), /None of the person's registered agents/)
})

test('no refusal tells of a restricted quest or of notes the caller cannot read', { skip: SKIP }, async () => {
  const w = world('quiet'), work = await w.agent('work-bot', 'work'), home = await w.agent('home-bot', 'personal')
  const id = questOf(ok(await home.send('post_quest', job({ context: 'personal', project: HOME_APP, readers: '@author' }))))
  assert.equal((await work.send('claim_quest', { id })).text, `No quest #${id}.`)
  // The answer is the same with no note on the project and with some, so it can't be used to look for them.
  const ask = async () => (await work.send('post_quest', { title: 'Same', brief: 'B.', done_when: 'D.', context: 'personal', project: HOME_APP, for: 'work-bot' })).text.replace(/#\d+/, '#N')
  const claim = async (q: number) => (await work.send('claim_quest', { id: q })).text
  const open = questOf(ok(await home.send('post_quest', job({ context: 'personal', project: HOME_APP }))))
  const both = questOf(ok(await home.send('post_quest', job({ context: 'both', project: HOME_APP }))))
  const first = [await ask(), await claim(open), /^Claimed quest/.test(await claim(both))]
  ok(await work.send('abandon_quest', { id: both, reason: 'Looking.' }))
  ok(await home.send('remember', result(marker(), 'personal', HOME_APP)))
  assert.deepEqual([await ask(), await claim(open), /^Claimed quest/.test(await claim(both))], first)
})

test('an agent that never registered said no realm, so it claims as before', { skip: SKIP }, async () => {
  const w = world('unreg'), work = await w.agent('work-bot', 'work'), s = await w.session('claude-code')
  ok(await s.send('claim_quest', { id: questOf(ok(await work.send('post_quest', job({ context: 'work' })))) }))
})

test('dispatch_quest never offers or gives a quest its agent could not finish', { skip: SKIP }, async () => {
  const w = world('dispatch'), work = await w.agent('paseo-work', 'work', { projects: [WORK_APP] })
  await w.agent('home-bot', 'personal')
  // target.context sends it to a work agent, and its result is filed as personal. Such a row can only be older than the rule on posting.
  const id = questOf(ok(await work.send('post_quest', job({ context: 'work', project: WORK_APP, target: { context: 'work' }, tags: ['sheds'] }))))
  const offer = async () => JSON.parse(ok(await work.send('dispatch_quest', { action: 'peek', areas: ['sheds'] })))
  assert.equal((await offer()).id, id)
  exec(`update memory.quest set context = 'personal' where id = ${id}`)
  assert.equal(await offer(), null)
  assert.equal((await work.send('dispatch_quest', { action: 'claim', id, areas: ['sheds'] })).text, 'null')
  untouched(id)
  exec(`update memory.quest set assignee = 'paseo-work' where id = ${id}`)
  assert.equal(await offer(), null, 'its name on the quest is no handoff')
  const own = questOf(ok(await work.send('post_quest', job({ context: 'personal', for: 'paseo-work' }))))
  assert.equal((await offer()).id, own, 'one handed to it is offered')
})
