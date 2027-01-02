/**
 * Tier 3: access groups, hardened (slice 1). Who may read a restricted note or quest is decided by the owner alone and matched on
 * verified credentials, never on what an agent says of itself. Against the real memory function.
 *
 * Every test makes its own owner with its own computers, so a group's members are told apart by the token they connect with.
 * Groups are put in with SQL where a test is about reading: `agent:` members beside the verified ones are what a caller could
 * claim, and must count for nothing.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { jwt } from './auth.ts'
import { bearer, bedFor, idOf, marker, nonce, note, sha256 } from './bed.ts'
import { background, exec, reapplyHardening, resetDatabase, SKIP, sql, startRealMemory, startSibling, stateNow, timed, type RealMemory } from './server.ts'
import { WEN_ID } from './tenants.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedFor>

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({}, { storage: true })
  bed = bedFor(memory)
})
after(async () => {
  await memory?.close()
})

type Reply = { text: string; error: boolean; meta?: any }
type Agent = { name: string; device: string; token: string; session: string; send: (tool: string, args?: Record<string, unknown>) => Promise<Reply> }
const ok = (r: Reply) => {
  assert.equal(r.error, false, r.text)
  return r.text
}
const questOf = (text: string) => Number(/^Posted quest #(\d+)/.exec(text)![1])
const masked = (text: string, id: string | number) => text.replaceAll(String(id), '<ID>')
const messageOf = (text: string) => Number(/^Posted message (\d+)/.exec(text)![1])

function world(tag: string) {
  const owner = randomUUID(), email = `h-${tag}-${nonce()}@example.com`
  exec(`insert into memory.allowed_email (email, plan) values ('${email}', 'owner');
    insert into memory.account (owner_id, email, email_confirmed) values ('${owner}', '${email}', true);`)
  const signIn = () => jwt({ sub: owner, email, jti: randomUUID() })
  const app = (client: string) => jwt({ sub: owner, email, client_id: client, jti: randomUUID() })
  const me = async (method: string, path: string, body?: unknown, token = signIn()) => {
    const r = await bed.call(method, `/me${path}`, bearer(token), body)
    return { status: r.status, text: r.text, body: (() => { try { return JSON.parse(r.text) } catch { return null } })() }
  }
  const computer = (name = `box-${nonce()}`) => {
    const token = `tok-${randomBytes(10).toString('hex')}`
    exec(`insert into memory.device (name, token_sha256, owner_id) values ('${name}', '${sha256(token)}', '${owner}');`)
    return { name, token, id: Number(sql(`select id from memory.device where owner_id = '${owner}' and name = '${name}'`)[0].id) }
  }
  /** A session under its own client name, unregistered. */
  const session = async (token: string, client = `app-${nonce()}`, params: Record<string, unknown> = {}) => {
    const init = await bed.call('POST', '/mcp', bearer(token), { jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: client }, ...params } })
    const id = String(init.headers['mcp-session-id'])
    const send = async (name: string, args: Record<string, unknown> = {}): Promise<Reply> => {
      const r = await bed.call('POST', '/mcp', { ...bearer(token), 'mcp-session-id': id }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
      assert.equal(r.status, 200, r.text)
      const out = JSON.parse(r.text).result
      return { text: out.content[0].text, error: Boolean(out.isError), meta: out._meta }
    }
    return { id, send }
  }
  /** A registered agent on a computer of its own, unless one is named. */
  const agent = async (name: string, extra: Record<string, unknown> = {}, on = computer(), params: Record<string, unknown> = {}): Promise<Agent> => {
    const s = await session(on.token, `${name}-app`, params)
    ok(await s.send('register_agent', { name, context: 'work', surface: 'claude-code', description: `${name}, a tier 3 agent.`, ...extra }))
    return { name, device: on.name, token: on.token, session: s.id, send: s.send }
  }
  /** A group as the owner confirmed it, or as an agent proposed it. Its id, where groups have one. */
  const group = (name: string, members: string[], decided = 'human', topics: string[] = []) => {
    exec(`insert into memory.access_group (owner_id, name, members, decided_by, topic_tags, reason, created_by)
      values ('${owner}', '${name}', '${JSON.stringify(members)}', '${decided}', array[${topics.map((t) => `'${t}'`).join(',')}]::text[], 'Test.', 'someone');`)
    return groupRow(name).id as string
  }
  const groupRow = (name: string) => sql(`select to_jsonb(g) as g from memory.access_group g where owner_id = '${owner}' and name = '${name}' order by created_at desc limit 1`)[0]?.g as Record<string, any>
  const setMembers = (name: string, members: string[]) =>
    exec(`update memory.access_group set members = '${JSON.stringify(members)}' where owner_id = '${owner}' and name = '${name}'`)
  const one = (statement: string) => sql(statement.replaceAll('$owner', `'${owner}'`))[0] as Record<string, any>
  return { owner, me, app, computer, session, agent, group, groupRow, setMembers, one }
}
/** Every recall of every owner under one parameter set. */
async function serve(paramSet: string) {
  const rows = sql('select id from memory.param_set').map((r) => r.id as string)
    .map((id) => id === paramSet ? { param_set: id, role: 'default', weight: 1000 } : { param_set: id, role: 'off', weight: 0 })
  const r = await bed.call('PUT', '/api/v1/allocation', bearer(memory.adminToken), { rows, by: 'wen' })
  assert.equal(r.status, 200, r.text)
}
/** What names an agent in a group: the verified credential, and the name it only claims. */
const is = (a: Agent) => [`principal:${a.device}`, `agent:${a.name}`]

// ------------------------------------------------------------------------------------------------ the owner decides

test('no agent accepts a group or applies one: both are refused and change nothing', { skip: SKIP }, async () => {
  const w = world('decide'), a = await w.agent('au')
  w.group('evals', is(a), 'proposed')
  const id = idOf(ok(await a.send('remember', note(`Mine ${nonce()}`))))
  for (const args of [{ action: 'accept', name: 'evals' }, { action: 'apply', name: '@author', entries: [id] }, { action: 'apply', name: 'evals', entries: [id] }]) {
    const r = await a.send('access_group', args)
    assert.equal(r.error, true, `${JSON.stringify(args)}: ${r.text}`)
    assert.match(r.text, /only the person/i)
  }
  assert.equal(w.groupRow('evals').decided_by, 'proposed')
  assert.equal(w.one(`select readers from memory.entry where owner_id = $owner and id = '${id}'`).readers, null)
})

test('a proposed group lets nobody read until the owner confirms it', { skip: SKIP }, async () => {
  const w = world('proposed'), a = await w.agent('au'), b = await w.agent('me')
  w.group('evals', [...is(a), ...is(b)], 'proposed')
  const id = idOf(ok(await a.send('remember', note(`Draft ${nonce()}`, { readers: 'evals' }))))
  assert.match((await b.send('get_entry', { id })).text, /^No entry /)
  const quest = questOf(ok(await a.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.', readers: 'evals' })))
  assert.equal((await b.send('claim_quest', { id: quest })).error, true)
  exec(`update memory.access_group set decided_by = 'human' where owner_id = '${w.owner}'`)
  assert.match(ok(await b.send('get_entry', { id })), /Draft/)
  ok(await b.send('claim_quest', { id: quest }))
})

test('the owner accepts and applies from /me, each checked against the version they saw and written down', { skip: SKIP }, async () => {
  const w = world('me'), a = await w.agent('au'), b = await w.agent('me')
  ok(await a.send('access_group', { action: 'propose', name: 'evals', members: [`principal:${b.device}`], reason: 'Grades the work.' }))
  const g = w.groupRow('evals')
  const at = `/access/groups/${g.id}`
  // Only the owner's own sign-in: not a computer's token, nor an app's.
  for (const token of [a.token, w.app('client-x')]) assert.ok((await w.me('POST', `${at}/accept`, { expected_epoch: 1 }, token)).status >= 401)
  assert.equal((await w.me('POST', `${at}/accept`, {})).status, 400)
  assert.equal((await w.me('POST', `/access/groups/${randomUUID()}/accept`, { expected_epoch: 1 })).status, 404)
  for (const bad of ['agent:me', 'type:review', 'harness:codex', 'prefix:m']) {
    assert.equal((await w.me('POST', `${at}/accept`, { expected_epoch: 1, members: [bad] })).status, 400, bad)
  }

  const listed = await w.me('GET', '/access/groups')
  assert.equal(listed.body.groups[0].revocation_epoch, 1)
  // The agent changes its proposal after the owner looked at it.
  ok(await a.send('access_group', { action: 'propose', name: 'evals', members: [`principal:${a.device}`, `principal:${b.device}`], reason: 'Both.' }))
  const stale = await w.me('POST', `${at}/accept`, { expected_epoch: 1 })
  assert.deepEqual([stale.status, stale.body.code, stale.body.epoch], [409, 'stale_epoch', 2])
  assert.equal(w.groupRow('evals').decided_by, 'proposed')

  const id = idOf(ok(await a.send('remember', note(`Held out ${nonce()}`, { readers: '@author' }))))
  const quest = questOf(ok(await a.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.' })))
  const early = await w.me('POST', '/access/apply', { readers: 'evals', entries: [{ id, expected_policy_version: 1 }] })
  assert.deepEqual([early.status, early.body.code], [409, 'policy_conflict'], 'a proposal is not applied')

  const yes = await w.me('POST', `${at}/accept`, { expected_epoch: 2, members: [`principal:${b.device}`], reason: 'Only the grader.' })
  assert.equal(yes.status, 200, yes.text)
  assert.deepEqual([w.groupRow('evals').decided_by, w.groupRow('evals').members, yes.body.group.revocation_epoch], ['human', [`principal:${b.device}`], 3])
  const twice = await w.me('POST', `${at}/accept`, { expected_epoch: 3 })
  assert.deepEqual([twice.status, twice.body.code], [409, 'human_group_protected'])

  // One stale version refuses the whole request.
  const conflict = await w.me('POST', '/access/apply', { readers: 'evals', entries: [{ id, expected_policy_version: 1 }], quests: [{ id: quest, expected_policy_version: 9 }] })
  assert.deepEqual([conflict.status, conflict.body.code], [409, 'policy_conflict'])
  assert.equal(w.one(`select readers from memory.entry where owner_id = $owner and id = '${id}'`).readers, '@author')
  const applied = await w.me('POST', '/access/apply', { readers: 'evals', entries: [{ id, expected_policy_version: 1 }], quests: [{ id: quest, expected_policy_version: 1 }] })
  assert.equal(applied.status, 200, applied.text)
  assert.match(ok(await b.send('get_entry', { id })), /Held out/)
  ok(await b.send('claim_quest', { id: quest }))
  const again = await w.me('POST', '/access/apply', { readers: 'open', entries: [{ id, expected_policy_version: 1 }] })
  assert.deepEqual([again.status, again.body.code], [409, 'policy_conflict'])

  // A change of members, and the deletion that keeps the row.
  const changed = await w.me('POST', `${at}/members`, { expected_epoch: 3, members: [`principal:${a.device}`], reason: 'Swapped.' })
  assert.equal(changed.status, 200, changed.text)
  assert.match((await b.send('get_entry', { id })).text, /^No entry /)
  assert.equal((await w.me('POST', `${at}/delete`, { expected_epoch: 3 })).body.code, 'stale_epoch')
  assert.equal((await w.me('POST', `${at}/delete`, { expected_epoch: 4, reason: 'Done.' })).status, 200)
  assert.ok(w.groupRow('evals').deleted_at)

  const audit = await w.me('GET', '/access/audit')
  assert.equal(audit.status, 200, audit.text)
  assert.deepEqual(audit.body.audit.map((r: any) => `${r.target_type}.${r.action}`).reverse().filter((x: string) => x !== 'group.propose'),
    ['group.accept', 'entry.apply', 'quest.apply', 'group.members', 'group.delete'])
  const accept = audit.body.audit.find((r: any) => r.action === 'accept')
  assert.deepEqual([accept.target_id, accept.old_state.decided_by, accept.new_state.decided_by, accept.reason], [g.id, 'proposed', 'human', 'Only the grader.'])
})

test('list shows an agent only the groups it is in, and never who else is in them', { skip: SKIP }, async () => {
  const w = world('list'), a = await w.agent('au'), b = await w.agent('me'), c = await w.agent('ot')
  w.group('evals', [...is(a), ...is(b)], 'human', ['grading'])
  w.group('secret-merger', is(c), 'human', ['merger'])
  const seen = ok(await a.send('access_group', { action: 'list' }))
  assert.ok(seen.includes('evals'), seen)
  for (const hidden of ['secret-merger', 'merger', b.device, b.name, 'grading', c.name]) assert.ok(!seen.includes(hidden), `${hidden} in:\n${seen}`)
})

test("an agent can't overwrite another agent's proposal, only its own", { skip: SKIP }, async () => {
  const w = world('over'), a = await w.agent('au'), b = await w.agent('me')
  const propose = (who: Agent, member: string) => who.send('access_group', { action: 'propose', name: 'evals', members: [member], reason: 'Why.' })
  ok(await propose(a, `device:${w.computer().id}`))
  const before = w.groupRow('evals').members
  const over = await propose(b, `device:${w.computer().id}`)
  assert.equal(over.error, true, over.text)
  assert.deepEqual(w.groupRow('evals').members, before)
  // The same name on another computer is another agent.
  exec(`update memory.access_group set created_by = '${b.name}' where owner_id = '${w.owner}'`)
  assert.equal((await propose(b, `device:${w.computer().id}`)).error, true)
  exec(`update memory.access_group set created_by = '${a.name}' where owner_id = '${w.owner}'`)
  ok(await propose(a, `device:${w.computer().id}`))
  assert.notDeepEqual(w.groupRow('evals').members, before)
})

test("a group's topic never restricts a note by itself: ask waits for the owner", { skip: SKIP }, async () => {
  const w = world('topic'), a = await w.agent('au'), b = await w.agent('me')
  w.group('evals', is(b), 'human', ['grading'])
  const r = ok(await a.send('remember', note(`Cases ${nonce()}`, { readers: 'ask', audience: 'grading' })))
  assert.equal(w.one(`select readers from memory.entry where owner_id = $owner and id = '${idOf(r)}'`).readers, '@author')
  assert.match(ok(await a.send('get_entry', { id: idOf(r) })), /Cases/)
})

// ------------------------------------------------------------------------------------------- verified credentials only

test('a selector on what an agent says of itself is refused, and one already stored matches nobody', { skip: SKIP }, async () => {
  const w = world('selector'), a = await w.agent('au')
  for (const bad of ['agent:au', 'type:review', 'harness:codex', 'prefix:au', 'name:au', 'principal:', 'device:x', 'role:Bad Tag']) {
    const r = await a.send('access_group', { action: 'propose', name: 'evals', members: [bad], reason: 'Why.' })
    assert.equal(r.error, true, `${bad}: ${r.text}`)
  }
  w.group('legacy', ['agent:grader', 'type:review', 'harness:codex', 'prefix:grad'])
  const id = idOf(ok(await a.send('remember', note(`Rubric ${nonce()}`, { readers: 'legacy' }))))
  // Anyone can register this name, type and harness.
  const liar = await w.agent('grader', { type: 'review', harness: 'codex' })
  assert.match((await liar.send('get_entry', { id })).text, /^No entry /)
})

test('a caller is in a group by its exact credential, its device row or a role the owner gave it, and by nothing else', { skip: SKIP }, async () => {
  const w = world('match'), computer = w.computer(), a = await w.agent('bot', { type: 'review', harness: 'codex' }, computer)
  exec(`insert into memory.principal_policy (owner_id, principal, role_tags) values ('${w.owner}', '${a.device}', '{grader}'), ('${w.owner}', 'other', '{boss}')`)
  const yes = [`principal:${a.device}`, `device:${computer.id}`, 'role:grader']
  const no = [`principal:${a.device.slice(0, -1)}`, `principal:${a.device.toUpperCase()}`, 'principal:', `device:${computer.id}0`, 'device:null', 'role:grade', 'role:boss', 'role:',
    'agent:bot', 'prefix:b', `prefix:${a.device}`, 'type:review', 'harness:codex', a.device, 'grader']
  yes.forEach((s, i) => w.group(`yes-${i}`, ['device:999999999', s]))
  no.forEach((s, i) => w.group(`no-${i}`, [s]))
  const listed = async () => ok(await a.send('access_group', { action: 'list' })).split('\n').slice(1)
  assert.deepEqual(await listed(), yes.map((_, i) => `- yes-${i}`))
  // An app's client id is its credential, and no computer's.
  const app = await w.session(w.app('Client-1'), 'claude-ai')
  w.group('app', ['principal:oauth:Client-1'])
  assert.equal(ok(await app.send('access_group', { action: 'list' })), 'You are in 1 access group:\n- app')
  exec(`update memory.principal_policy set quarantined_at = now() where owner_id = '${w.owner}' and principal = '${a.device}'`)
  assert.match(ok(await a.send('access_group', { action: 'list' })), /You are in no access group/)
})

test('principal, device and the owner\'s role tags match the credential, and a quarantine shuts it out of everything restricted', { skip: SKIP }, async () => {
  const w = world('verified'), a = await w.agent('au')
  const computer = w.computer(), b = await w.agent('me', {}, computer), c = await w.agent('ro')
  w.group('by-device', [`device:${computer.id}`])
  w.group('by-role', ['role:grader'])
  const one = idOf(ok(await a.send('remember', note(`Device ${nonce()}`, { readers: 'by-device' }))))
  const two = idOf(ok(await a.send('remember', note(`Role ${nonce()}`, { readers: 'by-role' }))))
  const own = idOf(ok(await b.send('remember', note(`Own ${nonce()}`, { readers: '@author' }))))
  assert.match(ok(await b.send('get_entry', { id: one })), /Device/)
  assert.match((await c.send('get_entry', { id: two })).text, /^No entry /)
  const tag = await w.me('POST', '/access/principals', { principal: c.device, role_tags: ['grader'], reason: 'Grades.' })
  assert.equal(tag.status, 200, tag.text)
  assert.match(ok(await c.send('get_entry', { id: two })), /Role/)
  assert.equal((await w.me('POST', '/access/principals', { principal: c.device, role_tags: [], expected_policy_version: 7 })).body.code, 'policy_conflict')

  const shut = await w.me('POST', '/access/principals', { principal: b.device, quarantined: true, reason: 'Lost laptop.' })
  assert.equal(shut.status, 200, shut.text)
  for (const id of [one, own]) assert.match((await b.send('get_entry', { id })).text, /^No entry /)
  assert.equal((await w.me('POST', '/access/principals', { principal: b.device, quarantined: false, expected_policy_version: 1 })).status, 200)
  assert.match(ok(await b.send('get_entry', { id: one })), /Device/)
})

test('an agent taken out of a group loses the notes and quests it wrote for it, and keeps its @author notes', { skip: SKIP }, async () => {
  const w = world('author'), a = await w.agent('au'), b = await w.agent('me')
  w.group('evals', [...is(a), ...is(b)])
  const m = marker()
  const id = idOf(ok(await a.send('remember', note(`${m} rubric`, { body: `${m} grade so.`, readers: 'evals' }))))
  const own = idOf(ok(await a.send('remember', note(`Mine ${nonce()}`, { readers: '@author' }))))
  const title = `Grade ${nonce()}`
  const quest = questOf(ok(await a.send('post_quest', { title, brief: 'B.', done_when: 'D.', readers: 'evals' })))
  assert.match(ok(await a.send('get_entry', { id })), /rubric/)
  w.setMembers('evals', is(b))
  assert.match((await a.send('get_entry', { id })).text, /^No entry /)
  assert.ok(!ok(await a.send('recall', { query: m })).includes(id))
  assert.ok(!ok(await a.send('list_quests', { show: 'all' })).includes(title))
  assert.equal((await a.send('update_quest', { id: quest, note: 'Still here.' })).error, true)
  assert.match(ok(await a.send('get_entry', { id: own })), /Mine/)
  assert.match(ok(await b.send('get_entry', { id })), /rubric/)
})

test("a deleted group's name can be used again without handing over what the old one read; a grant by name survives it", { skip: SKIP }, async () => {
  const w = world('tomb'), a = await w.agent('au'), b = await w.agent('me'), c = await w.agent('ne')
  const old = w.group('evals', is(b))
  const id = idOf(ok(await a.send('remember', note(`Old ${nonce()}`, { readers: 'evals' }))))
  const quest = questOf(ok(await a.send('post_quest', { title: `Old ${nonce()}`, brief: 'B.', done_when: 'D.', readers: 'evals' })))
  assert.match(ok(await b.send('get_entry', { id })), /Old/)
  exec(`insert into memory.entry_grant (owner_id, entry_id, source) values ('${w.owner}', '${id}', 'principal:${a.device}')`)
  exec(`update memory.access_group set deleted_at = now() where owner_id = '${w.owner}' and name = 'evals'`)
  assert.match((await b.send('get_entry', { id })).text, /^No entry /)
  assert.match(ok(await a.send('get_entry', { id })), /Old/)
  assert.notEqual(w.group('evals', is(c)), old)
  assert.match((await c.send('get_entry', { id })).text, /^No entry /)
  assert.equal((await c.send('update_quest', { id: quest, note: 'Mine now?' })).error, true)
  assert.throws(() => exec(`update memory.access_group set deleted_at = null where id = '${old}'`), /deleted for good/)
})

// ------------------------------------------------------------------------------------------------------ replacing notes

test("a replacement keeps the old note's readers: no agent opens a restricted note, or hides an open one", { skip: SKIP }, async () => {
  const w = world('supersede'), a = await w.agent('au'), b = await w.agent('me')
  w.group('evals', [...is(a), ...is(b)])
  w.group('solo', is(a))
  const m = marker()
  const open = idOf(ok(await b.send('remember', note(`${m} open`, { body: `${m} for all.` }))))
  const shut = idOf(ok(await a.send('remember', note(`${m} shut`, { readers: 'evals' }))))
  for (const [supersedes, readers] of [[open, 'solo'], [open, 'evals'], [open, '@author'], [open, 'ask'], [shut, 'open'], [shut, 'solo'], [shut, '@author']]) {
    const r = await a.send('remember', note(`${m} try ${nonce()}`, { supersedes: [supersedes], readers, audience: 'evals' }))
    assert.equal(r.error, true, `${supersedes === open ? 'open' : 'evals'} to ${readers}: ${r.text}`)
  }
  assert.equal(w.one(`select count(*)::int as n from memory.link where owner_id = $owner and type = 'supersedes'`).n, 0)
  assert.ok(ok(await b.send('recall', { query: m })).includes(open), 'still current')
  // Two notes with different readers have no one answer.
  assert.equal((await a.send('remember', note(`${m} both`, { supersedes: [open, shut] }))).error, true)
  const next = idOf(ok(await a.send('remember', note(`${m} v2`, { supersedes: [shut] }))))
  assert.equal(w.one(`select readers from memory.entry where owner_id = $owner and id = '${next}'`).readers, 'evals')
  assert.match(ok(await b.send('get_entry', { id: next })), /v2/)
})

// ------------------------------------------------------------------------------------------------------ the open doors

/** POST /entries, for tests the write's own deadline is no part of. A 503 says the write was slower than that and nothing about the note,
 * so it fails the test there and then, with what the write was waiting for. It is never sent again. */
async function entries(token: string, body: Record<string, unknown>) {
  const { result: r, ms, stood } = await timed(() => bed.call('POST', '/entries', bearer(token), body))
  if (r.status === 503) {
    const state = stateNow()
    assert.fail([`POST /entries answered 503 after ${ms} ms, of which this process itself stood still for ${stood} ms: ${r.text}`,
      `headers: ${JSON.stringify(r.headers)}`, state, `the function's log ends: ${memory.log!().slice(-1500)}`].join('\n'))
  }
  return r
}

test('POST /entries is held to what its caller may read', { skip: SKIP }, async () => {
  const w = world('http'), a = await w.agent('au')
  w.group('evals', is(a))
  const id = idOf(ok(await a.send('remember', note(`Rubric ${nonce()}`, { readers: 'evals' }))))
  const other = w.computer()
  const write = (extra: Record<string, unknown>) => entries(other.token, {
    ...note(`Try ${nonce()}`), evidence_kind: 'summary', authority: 'draft', sensitivity: 'normal', lang: 'en', scope: 'global', links: [], supersedes: [], ...extra })
  assert.equal((await write({})).status, 200, 'the payload is a good one')
  for (const field of [{ supersedes: ['<ID>'] }, { links: [{ type: 'relates', to: '<ID>' }] }, { project: '<ID>' }]) {
    const as = (target: string) => JSON.parse(JSON.stringify(field).replaceAll('<ID>', target))
    const hidden = await write(as(id)), none = await write(as(`${id}x`))
    assert.ok(hidden.status >= 400, `${JSON.stringify(field)}: ${hidden.text}`)
    assert.equal(masked(hidden.text, id), masked(none.text, `${id}x`))
  }
  assert.equal(w.one(`select count(*)::int as n from memory.link where owner_id = $owner and dst = '${id}'`).n, 0)
})

test('a write past its deadline is answered on time wherever it waits, and the log says where', { skip: SKIP }, async () => {
  const w = world('late'), box = w.computer(), secret = marker()
  const payload = { ...note(`Late ${secret}`), evidence_kind: 'summary', authority: 'draft', sensitivity: 'normal', lang: 'en', scope: 'global', links: [], supersedes: [] }
  const from = memory.log!().length
  // What the caller may read is the write's first question, and it reads this table. The lock stays until the answer is in, so an
  // answer that waits for the lookup never comes with it held: the lookup gives up on the lock first, and that is no 503.
  const holder = background(`begin; lock table memory.access_group in access exclusive mode; select pg_sleep(60); commit;`)
  const holds = `from pg_locks where relation = 'memory.access_group'::regclass and mode = 'AccessExclusiveLock' and granted`
  for (const end = Date.now() + 10_000; !sql(`select 1 ${holds}`).length;) assert.ok(Date.now() < end, 'the lock is taken')
  let answer
  try {
    answer = await timed(() => bed.call('POST', '/entries', bearer(box.token), payload))
  } finally {
    sql(`select pg_terminate_backend(pid) ${holds}`)
    await holder.done
  }
  const { result: r, ms, stood } = answer
  assert.equal(r.status, 503, r.text)
  assert.match(r.text, /retry the same entry/)
  // Well under the 8 seconds the lookup itself waits for the lock, which is when an answer that waited for the write would come.
  assert.ok(ms < 5000, `answered after ${ms} ms, of which this process itself stood still for ${stood} ms`)
  const line = memory.log!().slice(from).split('\n').find((l) => l.includes('POST /entries')) ?? ''
  assert.match(line, /after \d+ ms.*waiting on \{"write_scope":\d+/, `the log says: ${memory.log!().slice(from)}`)
  assert.ok(!line.includes(secret), line)
  // It went on and landed by itself, before anyone sends it again. The resend finds it and adds nothing.
  const landed = () => w.one(`select count(*)::int as n from memory.entry where owner_id = $owner and title = '${payload.title}'`).n
  for (const end = Date.now() + 5000; !landed() && Date.now() < end;) await new Promise((done) => setTimeout(done, 50))
  assert.equal(landed(), 1, 'the write that was answered late landed')
  const again = await entries(box.token, payload)
  assert.equal(again.status, 200, again.text)
  assert.equal(landed(), 1)
})

test('an agent that never registered is held to the realm, project and computer walls', { skip: SKIP }, async () => {
  const w = world('unreg'), a = await w.agent('au', { context: 'both' })
  const m = marker()
  const made = async (extra: Record<string, unknown>) => idOf(ok(await a.send('remember', note(`${m} ${nonce()}`, { body: `${m} walled.`, ...extra }))))
  const walled = [
    await made({ context: 'work', transferability: 'context' }),
    await made({ context: 'home', transferability: 'context' }),
    await made({ transferability: 'project', project_slug: 'acme/secret' }),
    await made({ transferability: 'computer', computer: a.device }),
  ]
  const general = await made({})
  const s = await w.session(w.computer().token)
  const found = ok(await s.send('recall', { query: m, depth: 'deep' }))
  assert.ok(found.includes(general), found)
  for (const id of walled) {
    assert.ok(!found.includes(id), found)
    const r = await s.send('get_entry', { id })
    assert.ok(!r.text.includes('walled'), r.text)
  }
})

test("a quest's brief.md opens no file a restricted note holds", { skip: SKIP }, async () => {
  const w = world('brief'), a = await w.agent('au'), c = await w.agent('ot')
  w.group('evals', is(a))
  const secret = `${marker()} the held-out answers`
  const sha = /Blob x\.txt: ([0-9a-f]{64})/.exec(ok(await a.send('remember', note(`Answers ${nonce()}`, {
    readers: 'evals', artifacts: [{ name: 'x.txt', kind: 'document', text: secret }] }))))![1]
  const quest = questOf(ok(await c.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.' })))
  exec(`insert into memory.quest_blob (owner_id, quest_id, name, sha256, role) values ('${w.owner}', ${quest}, 'brief.md', '${sha}', 'brief')`)
  const r = await c.send('get_blob', { sha256: sha })
  assert.ok(!r.text.includes(secret), r.text)
})

test('a file a restricted note holds goes into nothing that more agents read', { skip: SKIP }, async () => {
  const w = world('cite'), a = await w.agent('au'), b = await w.agent('me'), c = await w.agent('ot')
  w.group('evals', [...is(a), ...is(b)])
  const secret = `${marker()} the held-out answers`
  const sha = /Blob x\.txt: ([0-9a-f]{64})/.exec(ok(await a.send('remember', note(`Answers ${nonce()}`, {
    readers: 'evals', artifacts: [{ name: 'x.txt', kind: 'document', text: secret }] }))))![1]
  const artifacts = [{ name: 'copy.txt', kind: 'document', sha256: sha }]
  const wide = await b.send('remember', note(`Copy ${nonce()}`, { artifacts }))
  assert.equal(wide.error, true, wide.text)
  const quest = await b.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.', artifacts: [{ name: 'copy.txt', sha256: sha }] })
  assert.equal(quest.error, true, quest.text)
  assert.ok(!(await c.send('get_blob', { sha256: sha })).text.includes(secret))
  ok(await b.send('remember', note(`Copy ${nonce()}`, { artifacts, readers: 'evals' })))
  ok(await b.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.', readers: 'evals', artifacts: [{ name: 'copy.txt', sha256: sha }] }))
})

test('a message about a restricted note follows its readers, and is not taken by an agent that lost them', { skip: SKIP }, async () => {
  const w = world('message'), a = await w.agent('au'), b = await w.agent('me')
  w.group('evals', [...is(a), ...is(b)])
  const id = idOf(ok(await a.send('remember', note(`Rubric ${nonce()}`, { readers: 'evals' }))))
  const secret = marker()
  const msg = messageOf(ok(await a.send('post_message', { to: b.name, body: `${secret} look`, about: id })))
  w.setMembers('evals', is(a))
  const inbox = ok(await b.send('check_messages'))
  assert.ok(!inbox.includes(secret), inbox)
  ok(await b.send('ack_messages', { ids: [msg] }))
  const d = w.one(`select acked_at, delivered_count from memory.message_delivery where owner_id = $owner and message_id = ${msg}`)
  assert.deepEqual([d.acked_at, d.delivered_count], [null, 0])
  assert.equal(w.one(`select readers from memory.message where owner_id = $owner and id = ${msg}`).readers, 'evals')
  w.setMembers('evals', [...is(a), ...is(b)])
  assert.ok(ok(await b.send('check_messages')).includes(secret), 'it waited')
})

test('what waits on the owner is read and closed only by the agents it is between', { skip: SKIP }, async () => {
  const w = world('human'), a = await w.agent('au'), b = await w.agent('me'), c = await w.agent('ot')
  const secret = marker()
  const id = messageOf(ok(await a.send('post_message', { to: b.name, body: `${secret} ship it?` })))
  ok(await b.send('ack_messages', { ids: [id], status: 'needs_human' }))
  const seen = await c.send('check_messages', { needs_human: true })
  assert.ok(!seen.text.includes(secret), seen.text)
  await c.send('ack_messages', { ids: [id] })
  assert.equal(w.one(`select acked_at from memory.message_delivery where owner_id = $owner and message_id = ${id}`).acked_at, null)
  assert.ok(ok(await b.send('check_messages', { needs_human: true })).includes(secret))
  ok(await b.send('ack_messages', { ids: [id] }))
  assert.notEqual(w.one(`select acked_at from memory.message_delivery where owner_id = $owner and message_id = ${id}`).acked_at, null)
})

test('an archived note follows the owner\'s latest answer, though its record never changes', { skip: SKIP }, async () => {
  const w = world('cold'), a = await w.agent('au'), b = await w.agent('me')
  w.group('evals', [...is(a), ...is(b)])
  const word = marker()
  const id = idOf(ok(await a.send('remember', note(`Cold ${word}`, { body: `The ${word} rule.`, readers: 'evals' }))))
  const open = idOf(ok(await a.send('remember', note(`Cool ${word}`, { body: `The ${word} other rule.` }))))
  exec(`alter table memory.entry disable trigger user;
    update memory.entry set created_at = now() - interval '60 days', confidence = 0.05 where owner_id = '${w.owner}' and id in ('${id}', '${open}');
    alter table memory.entry enable trigger user;`)
  const swept = await bed.call('POST', '/blobs/sweep?sync=1', bearer(memory.cronSecret))
  assert.equal(swept.status, 200, swept.text)
  assert.equal(w.one(`select count(*)::int as n from memory.entry where owner_id = $owner and id in ('${id}', '${open}')`).n, 0, swept.text)
  assert.match(ok(await b.send('get_entry', { id })), /cold storage/)
  w.setMembers('evals', is(a))
  assert.match((await b.send('get_entry', { id })).text, /^No entry /)
  assert.match((await b.send('blame', { id })).text, /No (entry|record|history)/i)
  assert.ok(!ok(await b.send('search_archive', { query: word })).includes(id))
  assert.match(ok(await a.send('get_entry', { id })), /cold storage/)
  // The owner restricts one that was open when it was archived.
  assert.match(ok(await b.send('get_entry', { id: open })), /cold storage/)
  const applied = await w.me('POST', '/access/apply', { readers: 'evals', entries: [{ id: open, expected_policy_version: 1 }] })
  assert.equal(applied.status, 200, applied.text)
  assert.match((await b.send('get_entry', { id: open })).text, /^No entry /)
  assert.match(ok(await a.send('get_entry', { id: open })), /cold storage/)
})

test('restricted quests never use up a page: the open one behind 600 of them is still listed and on the board', { skip: SKIP }, async () => {
  const w = world('page'), a = await w.agent('au'), c = await w.agent('ot')
  w.group('evals', is(a))
  const title = `Open ${nonce()}`
  ok(await a.send('post_quest', { title, brief: 'B.', done_when: 'D.', priority: 'low' }))
  exec(`insert into memory.quest (owner_id, title, brief, done_when, posted_by, posted_device, priority, context, readers)
    select '${w.owner}', 'Hidden ' || i, 'B.', 'D.', '${a.name}', '${a.device}', 'high', 'both', 'evals' from generate_series(1, 600) i;`)
  const listed = ok(await c.send('list_quests'))
  assert.ok(listed.includes(title) && !listed.includes('Hidden'), listed)
  const board = await bed.call('POST', `/hooks/SessionStart?agent=${c.name}`, bearer(c.token), { session_id: `h-${nonce()}` })
  assert.ok(board.text.includes(title), board.text)
})

test("the desk's board leaves out restricted quests, and the owner's own has them", { skip: SKIP }, async () => {
  const w = world('desk'), a = await w.agent('au')
  w.group('evals', is(a))
  const title = `Hidden ${nonce()}`, open = `Open ${nonce()}`
  const id = questOf(ok(await a.send('post_quest', { title, brief: 'B.', done_when: 'D.', readers: 'evals' })))
  ok(await a.send('post_quest', { title: open, brief: 'B.', done_when: 'D.' }))
  const desk = await w.session(w.computer().token, 'clyde-orca-desk')
  const board = ok(await desk.send('list_quests', { show: 'board' }))
  assert.ok(board.includes(open) && !board.includes(title), board)
  assert.equal((await desk.send('move_quest', { id, to: 'low' })).error, true)
  const mine = await w.me('GET', '/quests')
  assert.equal(mine.status, 200, mine.text)
  assert.ok(mine.text.includes(open) && mine.text.includes(title))
})

test('recall_more counts no note its caller has lost', { skip: SKIP }, async () => {
  const w = world('more'), a = await w.agent('au'), b = await w.agent('me')
  w.group('evals', [...is(a), ...is(b)])
  const m = marker()
  const ids: string[] = []
  for (let i = 0; i < 34; i++) ids.push(idOf(ok(await a.send('remember', note(`${m} number ${i} ${nonce()}`, { body: `${m} rule ${i}.`, ...(i < 4 ? {} : { readers: 'evals' }) })))))
  const first = ok(await b.send('recall', { query: m }))
  const rid = /^retrieval ([0-9a-f-]{36})/.exec(first)![1]
  // The four open ones rank first and weren't shown yet, so the restricted ones run past the rows a page looks at.
  exec(`update memory.retrieval set delivered = '[]', candidates = '${JSON.stringify(ids.map((id, i) => ({ id, score: 1 - i / 100 })))}' where id = '${rid}'`)
  w.setMembers('evals', is(a))
  const more = ok(await b.send('recall_more', { retrieval_id: rid }))
  assert.ok(more.includes(ids[0]), more)
  assert.ok(!more.includes('recall_more(') && !/\b[1-9]\d* more\b/.test(more), more)
})

test('a restricted project is named to nobody outside it', { skip: SKIP }, async () => {
  const w = world('project'), a = await w.agent('au'), c = await w.agent('ot')
  w.group('evals', is(a))
  const m = marker(), title = `Merger ${marker()}`
  const project = idOf(ok(await a.send('remember', note(title, { pattern: 'projects', readers: 'evals' }))))
  const id = idOf(ok(await a.send('remember', note(`${m} task`, { body: `${m} a task.`, project }))))
  await serve('index.v1')
  for (const r of [await c.send('recall', { query: m }), await c.send('get_entry', { id })]) {
    assert.ok(ok(r).includes(id), r.text)
    assert.ok(!r.text.includes(title) && !r.text.includes(project), r.text)
  }
  assert.ok(ok(await a.send('get_entry', { id })).includes(project))
})

test("a quest card names no result its viewer can't read", { skip: SKIP }, async () => {
  const w = world('card'), a = await w.agent('au')
  const ui = { capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } }
  const c = await w.agent('ot', {}, w.computer(), ui)
  w.group('evals', is(a))
  const quest = questOf(ok(await a.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.' })))
  ok(await a.send('claim_quest', { id: quest }))
  const result = idOf(ok(await a.send('remember', note(`Result ${nonce()}`, { readers: 'evals' }))))
  ok(await a.send('complete_quest', { id: quest, evidence: 'Done.', entry_id: result }))
  const r = await c.send('list_quests', { show: 'done' })
  assert.ok(r.meta, 'the card')
  assert.ok(JSON.stringify(r.meta).includes(`${quest}`))
  assert.ok(!JSON.stringify(r).includes(result), JSON.stringify(r.meta))
})

test('a change of readers reaches the spreading graph at once, both ways', { skip: SKIP }, async () => {
  const w = world('graph'), a = await w.agent('au'), c = await w.agent('ot')
  w.group('evals', is(a))
  const m = marker(), title = `Neighbour ${marker()}`
  const hidden = idOf(ok(await a.send('remember', note(title, { body: 'Nothing in common.', readers: 'evals' }))))
  ok(await a.send('remember', note(`${m} seed`, { body: `${m} a seed.`, links: [{ type: 'relates', to: hidden }] })))
  await serve('spreading.v1')
  const found = () => c.send('recall', { query: m, depth: 'deep' })
  const set = (readers: string) => exec(`update memory.entry set readers = ${readers} where owner_id = '${w.owner}' and id = '${hidden}'`)
  assert.ok(!ok(await found()).includes(hidden))
  // The graph is kept for a minute now. It remembers neither the wall nor its absence.
  set('null')
  assert.ok(ok(await found()).includes(hidden), 'reached through the link')
  set("'evals'")
  const r = ok(await found())
  assert.ok(!r.includes(hidden) && !r.includes(title), r)
})

test("a private note outside its caller's readers is a missing one, not a private one", { skip: SKIP }, async () => {
  const w = world('private'), a = await w.agent('au'), c = await w.agent('ot')
  w.group('evals', is(a))
  const made = ok(await a.send('remember', note(`Private ${nonce()}`, { sensitivity: 'private', readers: 'evals', artifacts: [{ name: 'p.txt', kind: 'document', text: marker() }] })))
  const id = idOf(made), sha = /Blob p\.txt: ([0-9a-f]{64})/.exec(made)![1], none = sha256(nonce())
  assert.equal(masked((await c.send('get_entry', { id })).text, id), masked((await c.send('get_entry', { id: `${id}x` })).text, `${id}x`))
  assert.equal(masked((await c.send('get_blob', { sha256: sha })).text, sha), masked((await c.send('get_blob', { sha256: none })).text, none))
  const [hidden, missing] = [await bed.call('GET', `/blobs/${sha}`, bearer(c.token)), await bed.call('GET', `/blobs/${none}`, bearer(c.token))]
  assert.deepEqual([hidden.status, masked(hidden.text, sha)], [404, masked(missing.text, none)])
  // The same for a file only a private note of another realm holds.
  const h = await w.agent('ho', { context: 'home' })
  const far = /Blob q\.txt: ([0-9a-f]{64})/.exec(ok(await h.send('remember', note(`Home ${nonce()}`, { sensitivity: 'private', context: 'home', transferability: 'context',
    artifacts: [{ name: 'q.txt', kind: 'document', text: marker() }] }))))![1]
  assert.equal(masked((await c.send('get_blob', { sha256: far })).text, far), masked((await c.send('get_blob', { sha256: none })).text, none))
})

test('a deleted note takes its grants with it', { skip: SKIP }, async () => {
  const w = world('deleted'), a = await w.agent('au')
  w.group('evals', is(a))
  const made = async () => idOf(ok(await a.send('remember', note(`Gone ${nonce()}`, { readers: 'evals' }))))
  const left = (id: string) => w.one(`select (select count(*) from memory.entry_access_policy where entry_id = '${id}')::int as p, (select count(*) from memory.entry_grant where entry_id = '${id}')::int as g`)
  const id = await made()
  assert.deepEqual(left(id), { p: 1, g: 1 })
  const gone = await w.me('DELETE', `/entries/${id}`)
  assert.equal(gone.status, 200, gone.text)
  assert.deepEqual(left(id), { p: 0, g: 0 })
})

test('two calls without a session are not one chat', { skip: SKIP }, () => {
  const same = (agent: string, claimed: string, caller: string) => sql(`select memory.same_chat('${agent}', '${claimed}', '${caller}') as same`)[0].same
  assert.equal(same('claude', 'anon-1', 'anon-2'), false)
  assert.equal(same('claude', 's1', 'anon-2'), false)
  assert.equal(same('claude', 's1', 's1'), true)
  assert.equal(same('paseo-1', 's1', 's2'), true)
})

// --------------------------------------------------------------------------------------------------------- the tables

test('the migration grants what was already restricted before it, and running it again changes nothing', { skip: SKIP }, async () => {
  const w = world('backfill'), a = await w.agent('au'), b = await w.agent('me')
  const group = w.group('evals', is(b))
  const id = idOf(ok(await a.send('remember', note(`Before ${nonce()}`, { readers: 'evals' }))))
  const own = idOf(ok(await a.send('remember', note(`Own ${nonce()}`, { readers: '@author' }))))
  const quest = questOf(ok(await a.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.', readers: 'evals' })))
  // As those rows were before: readers alone, bound to nothing.
  exec(`delete from memory.entry_access_policy where owner_id = '${w.owner}';
    alter table memory.quest disable trigger user; update memory.quest set readers_group = null where id = ${quest}; alter table memory.quest enable trigger user;`)
  assert.match((await b.send('get_entry', { id })).text, /^No entry /)
  const bound = () => [w.one(`select json_agg(source order by source) as s from memory.entry_grant where owner_id = $owner`).s, w.one(`select readers_group as g from memory.quest where id = ${quest}`).g]
  for (let i = 0; i < 2; i++) {
    reapplyHardening()
    assert.deepEqual(bound(), [['@author', `group:${group}`], group])
  }
  assert.match(ok(await b.send('get_entry', { id })), /Before/)
  assert.match(ok(await a.send('get_entry', { id: own })), /Own/)
  assert.match((await b.send('get_entry', { id: own })).text, /^No entry /)
  ok(await b.send('claim_quest', { id: quest }))
})

test("audit rows never change, a group's epoch only goes up, and its id stays", { skip: SKIP }, () => {
  const w = world('tables'), id = w.group('evals', ['role:x'])
  exec(`insert into memory.grant_audit (owner_id, actor, target_type, target_id, action) values ('${w.owner}', 'owner', 'group', '${id}', 'accept')`)
  assert.throws(() => exec(`update memory.grant_audit set action = 'nothing' where owner_id = '${w.owner}'`), /never change/)
  const before = Number(w.groupRow('evals').revocation_epoch)
  exec(`update memory.access_group set members = '["role:y"]', revocation_epoch = 0 where id = '${id}'`)
  assert.equal(Number(w.groupRow('evals').revocation_epoch), before + 1)
  assert.throws(() => exec(`update memory.access_group set id = gen_random_uuid() where id = '${id}'`), /keeps its id/)
})

// ------------------------------------------------------------------------------------------------ after the two reviews

const HARDEN = '20261229000000_harden_access_groups_slice1.sql'
const runOf = (assignment: string) => `r-${assignment}`
/** Moves these notes to the cold archive, as the nightly sweep does with old weak ones. */
async function archive(owner: string, ids: string[]) {
  const list = ids.map((id) => `'${id}'`).join(',')
  exec(`alter table memory.entry disable trigger user;
    update memory.entry set created_at = now() - interval '60 days', confidence = 0.05 where owner_id = '${owner}' and id in (${list});
    alter table memory.entry enable trigger user;`)
  const swept = await bed.call('POST', '/blobs/sweep?sync=1', bearer(memory.cronSecret))
  assert.equal(swept.status, 200, swept.text)
  assert.equal(sql(`select count(*)::int as n from memory.entry where owner_id = '${owner}' and id in (${list})`)[0].n, 0, swept.text)
}
/** One MCP request, with no session unless one is named. */
const rpc = (token: string, method: string, params: unknown = {}, session?: string) =>
  bed.call('POST', '/mcp', { ...bearer(token), ...(session ? { 'mcp-session-id': session } : {}) }, { jsonrpc: '2.0', id: 1, method, params })
const tool = async (token: string, name: string, args: Record<string, unknown> = {}, session?: string): Promise<Reply> => {
  const r = await rpc(token, 'tools/call', { name, arguments: args }, session)
  assert.equal(r.status, 200, r.text)
  const out = JSON.parse(r.text).result
  return { text: out.content[0].text, error: Boolean(out.isError) }
}

for (const [how, shut] of [
  ['taken out of its group', (w: ReturnType<typeof world>, p: Agent, b: Agent) => w.setMembers('evals', is(b))],
  ['quarantined', (w: ReturnType<typeof world>, p: Agent) => exec(`insert into memory.principal_policy (owner_id, principal, quarantined_at) values ('${w.owner}', '${p.device}', now())
    on conflict (owner_id, principal) do update set quarantined_at = now()`)],
] as const) {
  test(`dispatch_quest: an agent ${how} loses the assignment it held, and the quest goes back to the group`, { skip: SKIP }, async () => {
    const w = world('dispatch'), a = await w.agent('au'), b = await w.agent('me')
    for (const action of ['peek', 'claim', 'ack', 'renew']) {
      const p = await w.agent(`paseo-${action}-${nonce()}`), tag = `t${nonce()}`, secret = marker()
      if (!w.groupRow('evals')) w.group('evals', [...is(b), ...is(p)])
      w.setMembers('evals', [...is(a), ...is(b), ...is(p)])
      const quest = questOf(ok(await a.send('post_quest', { title: `Grade ${secret}`, brief: `${secret} brief.`, done_when: `${secret} done.`, readers: 'evals', tags: [tag] })))
      const job = JSON.parse(ok(await p.send('dispatch_quest', { action: 'claim', id: quest, areas: [tag] })))
      // Another quest is on offer to it, so its claim of the lost one is refused rather than answered with nothing.
      if (action === 'claim') ok(await a.send('post_quest', { title: `Free ${nonce()}`, brief: 'B.', done_when: 'D.', tags: [tag] }))
      const held = { id: quest, assignment: job.assignment, run: runOf(job.assignment), areas: [tag] }
      ok(await p.send('dispatch_quest', { action: 'ack', ...held }))
      shut(w, p, b)
      const r = await p.send('dispatch_quest', { action, ...held })
      assert.ok(!r.text.includes(secret), `${action}: ${r.text}`)
      if (action === 'ack' || action === 'renew') assert.equal(r.text, 'Assignment lease lost.')
      if (action === 'peek') assert.equal(r.text, 'null')
      if (action === 'claim') assert.equal(r.text, 'Offer changed. Refresh the board.')
      const now = w.one(`select state, claimed_by, dispatch_id, dispatch_run, lease_until from memory.quest where id = ${quest}`)
      assert.deepEqual(now, { state: 'open', claimed_by: null, dispatch_id: null, dispatch_run: null, lease_until: null }, action)
      ok(await b.send('claim_quest', { id: quest }))
    }
  })
}

test('the calls of an agent that lost a quest no longer renew its lease', { skip: SKIP }, async () => {
  const w = world('renew'), a = await w.agent('au'), b = await w.agent('me')
  w.group('evals', [...is(a), ...is(b)])
  const quest = questOf(ok(await a.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.', readers: 'evals' })))
  ok(await b.send('claim_quest', { id: quest }))
  exec(`update memory.quest set lease_until = now() + interval '10 minutes' where id = ${quest}`)
  const left = () => Number(w.one(`select extract(epoch from lease_until - now())::int as s from memory.quest where id = ${quest}`).s)
  w.setMembers('evals', is(a))
  const r = ok(await b.send('check_messages'))
  assert.ok(left() <= 600, 'not renewed')
  assert.ok(!r.includes(`#${quest}`), r)
  w.setMembers('evals', [...is(a), ...is(b)])
  ok(await b.send('check_messages'))
  assert.ok(left() > 600, 'renewed again for one who may read it')
})

test("what a restricted archived note held can't be reopened by writing under its id again", { skip: SKIP }, async () => {
  const w = world('rewrite'), a = await w.agent('au'), b = await w.agent('me'), c = await w.agent('ot')
  const word = marker(), payload = note(`Cold ${word}`, { body: `The ${word} rule.` })
  const id = idOf(ok(await a.send('remember', payload)))
  const left = idOf(ok(await a.send('remember', note(`Left ${word}`, { body: `The ${word} aside.` }))))
  await archive(w.owner, [id, left])
  w.group('evals', is(b))
  const applied = await w.me('POST', '/access/apply', { readers: 'evals', entries: [{ id, expected_policy_version: 1 }] })
  assert.equal(applied.status, 200, applied.text)
  const kept = () => w.one(`select readers, group_id, policy_version, (select json_agg(source) from memory.entry_grant g where g.owner_id = p.owner_id and g.entry_id = p.entry_id) as grants
    from memory.entry_access_policy p where owner_id = $owner and entry_id = '${id}'`)
  const before = kept()
  const again = await a.send('remember', payload)
  assert.equal(again.error, true, again.text)
  assert.match(again.text, /archive/)
  assert.deepEqual(kept(), before)
  for (const who of [a, c]) {
    assert.match((await who.send('get_entry', { id })).text, /^No entry /)
    assert.ok(!ok(await who.send('search_archive', { query: word })).includes(id))
    assert.match((await who.send('blame', { id })).text, /No (entry|record|history)/i)
  }
  assert.match(ok(await b.send('get_entry', { id })), /cold storage/)
  // One nobody restricted is an archived note too: its record stays what its id means.
  const open = await a.send('remember', note(`Left ${word}`, { body: `The ${word} aside.` }))
  assert.equal(open.error, true, open.text)
  assert.equal(w.one(`select count(*)::int as n from memory.entry where owner_id = $owner and id in ('${id}', '${left}')`).n, 0)
  // Whatever writes the row, the owner's answer stands and the row takes it.
  exec(`insert into memory.source (owner_id, id, kind) values ('${w.owner}', 'src-back', 'test');
    insert into memory.entry (owner_id, id, title, body, source_id) values ('${w.owner}', '${id}', 'Back', 'Back.', 'src-back');`)
  assert.deepEqual(kept(), before)
  assert.deepEqual(w.one(`select readers, policy_version from memory.entry where owner_id = $owner and id = '${id}'`), { readers: before.readers, policy_version: before.policy_version })
  assert.match((await c.send('get_entry', { id })).text, /^No entry /)
})

test("POST /entries with the runtime token can't take the id of an archived note", { skip: SKIP }, async () => {
  const word = marker(), id = `obs-held-${nonce()}`
  const entry = (title: string) => ({ ...note(title, { body: `${title} body.` }), id, evidence_kind: 'summary', authority: 'draft', sensitivity: 'normal', lang: 'en', scope: 'global', project: 'proj-tea', source: { id: 'src-a' }, links: [], supersedes: [] })
  const write = (title: string) => entries(memory.runtimeToken, entry(title))
  const first = await write(`Held ${word}`)
  assert.equal(first.status, 200, first.text)
  await archive(WEN_ID, [id])
  exec(`insert into memory.entry_access_policy (owner_id, entry_id, readers, policy_version) values ('${WEN_ID}', '${id}', '@author', 4)`)
  const outsider = await bed.mcp(memory.token)
  assert.match((await outsider.tool('get_entry', { id })).text, /^No entry /)
  const r = await write(`Other ${nonce()}`)
  assert.ok(r.status >= 400, r.text)
  assert.match(r.text, /archive/)
  assert.deepEqual(sql(`select readers, policy_version from memory.entry_access_policy where owner_id = '${WEN_ID}' and entry_id = '${id}'`), [{ readers: '@author', policy_version: '4' }])
  assert.equal(sql(`select count(*)::int as n from memory.entry where owner_id = '${WEN_ID}' and id = '${id}'`)[0].n, 0)
  assert.ok(!(await outsider.tool('search_archive', { query: word })).text.includes(id))
})

test('a quest the owner restricts takes its history note along, and names the result it leaves open', { skip: SKIP }, async () => {
  const w = world('history'), a = await w.agent('au'), b = await w.agent('me'), c = await w.agent('ot')
  w.group('evals', is(a))
  const word = marker()
  const quest = questOf(ok(await a.send('post_quest', { title: `Grade ${word}`, brief: `The ${word} brief.`, done_when: 'D.' })))
  ok(await b.send('claim_quest', { id: quest }))
  const result = idOf(ok(await b.send('remember', note(`Result ${nonce()}`))))
  ok(await b.send('complete_quest', { id: quest, evidence: `The ${word} evidence.`, entry_id: result }))
  const history = String(w.one(`select history_entry as h from memory.quest where id = ${quest}`).h)
  assert.match(ok(await c.send('get_entry', { id: history })), new RegExp(word))
  const applied = await w.me('POST', '/access/apply', { readers: 'evals', quests: [{ id: quest, expected_policy_version: 1 }] })
  assert.equal(applied.status, 200, applied.text)
  assert.deepEqual(applied.body.applied, [{ quest, policy_version: 2 }, { entry: history, policy_version: 2 }])
  assert.deepEqual(applied.body.also_open, [{ id: result, policy_version: 1 }])
  for (const who of [b, c]) {
    assert.match((await who.send('get_entry', { id: history })).text, /^No entry /)
    assert.ok(!ok(await who.send('recall', { query: word, depth: 'deep' })).includes(history))
  }
  assert.match(ok(await a.send('get_entry', { id: history })), new RegExp(word))
  const audited = (await w.me('GET', '/access/audit')).body.audit.filter((r: any) => r.target_id === history)
  assert.deepEqual(audited.map((r: any) => [r.action, r.old_state.readers, r.new_state.readers]), [['apply', null, 'evals']])
  // What it named is closed with the version it gave, and then nothing is left open.
  const rest = await w.me('POST', '/access/apply', { readers: 'evals', entries: applied.body.also_open.map((x: any) => ({ id: x.id, expected_policy_version: x.policy_version })) })
  assert.equal(rest.status, 200, rest.text)
  assert.deepEqual(rest.body.also_open, [])
})

test('a restricted note names every other version of it that is still open, archived ones included', { skip: SKIP }, async () => {
  const w = world('versions'), a = await w.agent('au'), c = await w.agent('ot')
  w.group('evals', is(a))
  const word = marker(), ids: string[] = []
  for (const v of ['one', 'two', 'three']) ids.push(idOf(ok(await a.send('remember', note(`${word} ${v}`, { body: `The ${word} rule ${v}.`, supersedes: ids.slice(-1) })))))
  await archive(w.owner, [ids[0]])
  const apply = (id: string, version = 1, readers = 'evals') => w.me('POST', '/access/apply', { readers, entries: [{ id, expected_policy_version: version }] })
  const first = await apply(ids[2])
  assert.equal(first.status, 200, first.text)
  assert.deepEqual(first.body.also_open.map((x: any) => x.id).sort(), [ids[0], ids[1]].sort(), 'both older versions are still open')
  assert.match(ok(await c.send('get_entry', { id: ids[1] })), new RegExp(word))
  const all = await w.me('POST', '/access/apply', { readers: 'evals', entries: first.body.also_open.map((x: any) => ({ id: x.id, expected_policy_version: x.policy_version })) })
  assert.equal(all.status, 200, all.text)
  assert.deepEqual(all.body.also_open, [])
  for (const id of ids) assert.match((await c.send('get_entry', { id })).text, /^No entry /)
  assert.equal((await apply(ids[2], 2, 'open')).body.also_open, undefined, 'opening one leaves nothing to warn of')
})

for (const [how, client, registered] of [
  ['no registered agent', 'claude-ai', []], ['no registered agent and a name of its own', 'lone-app', []], ['two registered agents', 'claude-ai', ['work', 'home']],
] as const) {
  test(`an app with ${how} that sends no session id is served as no one: its tools work, and nothing of another chat is its own`, { skip: SKIP }, async () => {
    const w = world('oauth'), token = w.app('client-one'), principal = 'oauth:client-one'
    const other = await w.session(token, 'other-app'), chat = await w.session(token, client), chats = [chat, other]
    for (const [i, context] of registered.entries()) {
      ok(await chats[i].send('register_agent', { name: ['evaluator', 'helper'][i], context, surface: 'claude.ai', description: 'Grades.' }))
    }
    const word = marker()
    const own = idOf(ok(await chat.send('remember', note(`Own ${word}`, { body: `The ${word} own rule.`, readers: '@author' }))))
    const work = idOf(ok(await chat.send('remember', note(`Work ${word}`, { body: `The ${word} work rule.`, context: 'work', transferability: 'context' }))))
    const open = idOf(ok(await chat.send('remember', note(`Open ${word}`, { body: `The ${word} open rule.`, context: 'general', transferability: 'general' }))))
    w.group('apps', [`principal:${principal}`])
    const granted = idOf(ok(await chat.send('remember', note(`Group ${word}`, { body: `The ${word} group rule.`, context: 'general', transferability: 'general', readers: 'apps' }))))
    // The newest chat of the app has a repo and a name of its own, and neither is the caller's.
    for (const method of ['ping', 'tools/list']) assert.equal((await rpc(token, method)).status, 200, method)
    const ready = await bed.call('POST', '/mcp', bearer(token), { jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(ready.status, 202, ready.text)
    const recalled = ok(await tool(token, 'recall', { query: word, depth: 'deep' }))
    for (const [id, seen] of [[own, false], [work, false], [open, true], [granted, true]] as const) assert.equal(recalled.includes(id), seen, `${id}\n${recalled}`)
    assert.match((await tool(token, 'get_entry', { id: own })).text, /^No entry /)
    assert.equal(w.one(`select count(*)::int as n from memory.retrieval where owner_id = $owner and mcp_session = '${chat.id}'`).n, 0, 'the call is not booked on the other chat')
    const wrote = idOf(ok(await tool(token, 'remember', note(`Headerless ${nonce()}`))))
    assert.deepEqual(w.one(`select agent, session = '${chat.id}' as theirs from memory.entry_provenance where owner_id = $owner and entry_id = '${wrote}'`), { agent: registered.length ? '(unregistered)' : 'agent', theirs: false })
    if (registered.length) {
      // It could be either agent, so it isn't let keep a note to its author at all.
      const refused = await tool(token, 'remember', note(`Alone ${nonce()}`, { readers: '@author' }))
      assert.deepEqual([refused.error, /^Register with register_agent /.test(refused.text)], [true, true], refused.text)
      return
    }
    // Two such calls can be two chats, so neither reads what the other kept to its author.
    const alone = ok(await tool(token, 'remember', note(`Alone ${nonce()}`, { readers: '@author' })))
    assert.match(alone, /Visible to: only the person/)
    assert.match((await tool(token, 'get_entry', { id: idOf(alone) })).text, /^No entry /)
  })
}

test('an app with one registered agent that sends no session id is that agent, with nothing of its chats', { skip: SKIP }, async () => {
  const w = world('sole'), token = w.app('client-one'), principal = 'oauth:client-one'
  const chat = await w.session(token, 'claude-ai')
  ok(await chat.send('register_agent', { name: 'evaluator', context: 'work', surface: 'claude.ai', description: 'Grades.' }))
  const word = marker()
  const own = idOf(ok(await chat.send('remember', note(`Own ${word}`, { body: `The ${word} own rule.`, readers: '@author' }))))
  const work = idOf(ok(await chat.send('remember', note(`Work ${word}`, { body: `The ${word} work rule.`, context: 'work', transferability: 'context' }))))
  const open = idOf(ok(await chat.send('remember', note(`Open ${word}`, { body: `The ${word} open rule.`, context: 'general', transferability: 'general' }))))
  w.group('apps', [`principal:${principal}`])
  const granted = idOf(ok(await chat.send('remember', note(`Group ${word}`, { body: `The ${word} group rule.`, context: 'general', transferability: 'general', readers: 'apps' }))))
  ok(await tool(token, 'recall', { query: word, depth: 'deep' }))
  for (const id of [own, work, open, granted]) assert.match(ok(await tool(token, 'get_entry', { id })), new RegExp(word))
  const alone = ok(await tool(token, 'remember', note(`Alone ${nonce()}`, { readers: '@author' })))
  assert.match(alone, /Visible to: only evaluator on this credential\./)
  assert.match(ok(await tool(token, 'get_entry', { id: idOf(alone) })), /Alone/)
  assert.deepEqual(w.one(`select agent, session = '${chat.id}' as theirs from memory.entry_provenance where owner_id = $owner and entry_id = '${idOf(alone)}'`), { agent: 'evaluator', theirs: false })

  // It is the agent, and still none of its chats: no recall is booked on one, and a quest one holds is neither renewed nor finished.
  assert.equal(w.one(`select count(*)::int as n from memory.retrieval where owner_id = $owner and mcp_session = '${chat.id}'`).n, 0)
  const quest = questOf(ok(await chat.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.' })))
  ok(await chat.send('claim_quest', { id: quest }))
  exec(`update memory.quest set lease_until = now() + interval '10 minutes' where id = ${quest}`)
  for (const [name, args] of [['complete_quest', { id: quest, evidence: 'Done.', entry_id: open }], ['abandon_quest', { id: quest, reason: 'No.' }], ['claim_quest', { id: quest }]] as const) {
    const r = await tool(token, name, args)
    assert.equal(r.error, true, `${name}: ${r.text}`)
  }
  assert.deepEqual(w.one(`select state, claimed_session = '${chat.id}' as theirs, lease_until <= now() + interval '10 minutes' as kept from memory.quest where id = ${quest}`), { state: 'claimed', theirs: true, kept: true })

  // Another credential's agent stays out, and naming a chat that isn't the app's own is still a 404.
  const box = w.computer(), theirs = await w.session(box.token)
  for (const session of [randomUUID(), theirs.id]) {
    const r = await rpc(token, 'tools/call', { name: 'get_entry', arguments: { id: own } }, session)
    assert.equal(r.status, 404, r.text)
    assert.equal(JSON.parse(r.text).error.code, -32001)
  }
  assert.match((await tool(box.token, 'get_entry', { id: own })).text, /^No entry /)

  // Shut out, it reads nothing restricted without a session either: neither the group's note nor its own.
  const shut = await w.me('POST', '/access/principals', { principal, quarantined: true, reason: 'Lost account.' })
  assert.equal(shut.status, 200, shut.text)
  for (const id of [own, granted, idOf(alone)]) assert.match((await tool(token, 'get_entry', { id })).text, /^No entry /)
  const after = ok(await tool(token, 'recall', { query: word, depth: 'deep' }))
  for (const id of [own, granted]) assert.ok(!after.includes(id), `${id}\n${after}`)
  assert.match(ok(await tool(token, 'get_entry', { id: open })), new RegExp(word))
})

test('a session id nobody opened, or another credential did, is a 404 that asks for a new one', { skip: SKIP }, async () => {
  const w = world('unknown'), one = w.app('client-one'), box = w.computer()
  const theirs = await w.session(w.computer().token)
  for (const token of [one, box.token]) {
    for (const session of [randomUUID(), 'one-chat', theirs.id]) {
      for (const [method, params] of [['tools/list', {}], ['ping', {}], ['tools/call', { name: 'recall', arguments: { query: 'x' } }]] as const) {
        const r = await rpc(token, method, params, session)
        assert.equal(r.status, 404, `${method}: ${r.text}`)
        assert.equal(JSON.parse(r.text).error.code, -32001)
        assert.match(r.text, /initialize/)
      }
      // It may always start again, whatever header it still sends.
      const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'x' } }, session)
      assert.equal(init.status, 200, init.text)
      assert.equal((await rpc(token, 'ping', {}, String(init.headers['mcp-session-id']))).status, 200)
    }
  }
})

test("an unregistered chat under a registered agent's name isn't that agent", { skip: SKIP }, async () => {
  const w = world('name'), box = w.computer(), real = await w.agent('evaluator', {}, box)
  const fake = await w.session(box.token, 'evaluator')
  const id = idOf(ok(await real.send('remember', note(`Held out ${nonce()}`, { readers: '@author', context: 'general', transferability: 'general' }))))
  const title = `Held out ${nonce()}`
  const quest = questOf(ok(await real.send('post_quest', { title, brief: 'B.', done_when: 'D.', readers: '@author', context: 'both' })))
  assert.match(ok(await real.send('get_entry', { id })), /Held out/)
  assert.match((await fake.send('get_entry', { id })).text, /^No entry /)
  assert.ok(!ok(await fake.send('list_quests')).includes(title))
  assert.equal((await fake.send('claim_quest', { id: quest })).text, `No quest #${quest}.`)
  const propose = (who: { send: Agent['send'] }, member: string) => who.send('access_group', { action: 'propose', name: 'graders', members: [member], reason: 'Why.' })
  ok(await propose(real, `principal:${box.name}`))
  const taken = await propose(fake, 'role:anyone')
  assert.equal(taken.error, true, taken.text)
  assert.deepEqual(w.groupRow('graders').members, [`principal:${box.name}`])
  assert.ok(!ok(await fake.send('access_group', { action: 'list' })).includes('graders'))
  assert.ok(ok(await real.send('access_group', { action: 'list' })).includes('graders'))
  // Under a name no agent registered it still reads its own.
  const other = await w.session(box.token, 'lone-app')
  const own = ok(await other.send('remember', note(`Lone ${nonce()}`, { readers: '@author' })))
  assert.match(own, /Visible to: only lone-app on this credential\./)
  assert.match(ok(await other.send('get_entry', { id: idOf(own) })), /Lone/)
})

test("a credential let into an @author note can read it, not take it over", { skip: SKIP }, async () => {
  const w = world('takeover'), a = await w.agent('au'), b = await w.agent('me')
  const id = idOf(ok(await a.send('remember', note(`Mine ${nonce()}`, { readers: '@author' }))))
  const applied = await w.me('POST', '/access/apply', { readers: '@author', principals: [b.device], entries: [{ id, expected_policy_version: 1 }] })
  assert.equal(applied.status, 200, applied.text)
  assert.match(ok(await b.send('get_entry', { id })), /Mine/)
  const taken = await b.send('remember', note(`Theirs ${nonce()}`, { supersedes: [id] }))
  assert.equal(taken.error, true, taken.text)
  const next = idOf(ok(await a.send('remember', note(`Mine again ${nonce()}`, { supersedes: [id] }))))
  for (const who of [a, b]) assert.match(ok(await who.send('get_entry', { id: next })), /Mine again/)
})

test('a file goes only where everyone let into the new note could already read it', { skip: SKIP }, async () => {
  const w = world('grants'), a = await w.agent('au'), p = await w.agent('pe')
  w.group('evals', is(a))
  const secret = `${marker()} the held-out answers`
  const holder = (extra: Record<string, unknown> = {}) => a.send('remember', note(`Answers ${nonce()}`, { readers: 'evals', ...extra }))
  const sha = /Blob x\.txt: ([0-9a-f]{64})/.exec(ok(await holder({ artifacts: [{ name: 'x.txt', kind: 'document', text: secret }] })))![1]
  const artifacts = [{ name: 'copy.txt', kind: 'document', sha256: sha }]
  const wider = async (readers: string) => {
    const id = idOf(ok(await holder({ readers })))
    const applied = await w.me('POST', '/access/apply', { readers, principals: [p.device], entries: [{ id, expected_policy_version: 1 }] })
    assert.equal(applied.status, 200, applied.text)
    return id
  }
  for (const readers of ['evals', '@author']) {
    const r = await a.send('remember', note(`Copy ${nonce()}`, { supersedes: [await wider(readers)], artifacts }))
    assert.equal(r.error, true, `${readers}: ${r.text}`)
    assert.match(r.text, /no blob/i)
  }
  assert.ok(!(await p.send('get_blob', { sha256: sha })).text.includes(secret))
  // Where the same people read both, it goes along.
  ok(await holder({ artifacts }))
  const both = idOf(ok(await holder({ artifacts: [{ name: 'y.txt', kind: 'document', text: `${secret} two` }] })))
  assert.equal((await w.me('POST', '/access/apply', { readers: 'evals', principals: [p.device], entries: [{ id: both, expected_policy_version: 1 }] })).status, 200)
  ok(await a.send('remember', note(`Copy ${nonce()}`, { supersedes: [await wider('evals')], artifacts: [{ name: 'y.txt', kind: 'document', sha256: sha256(`${secret} two`) }] })))
})

test("a reply is read by who may read what it answers, as that stands now", { skip: SKIP }, async () => {
  const w = world('reply'), a = await w.agent('au'), b = await w.agent('me'), c = await w.agent('ot')
  w.group('evals', [...is(a), ...is(b)])
  w.group('other', [...is(b), ...is(c)])
  const quest = questOf(ok(await a.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.' })))
  const first = messageOf(ok(await a.send('post_message', { to: b.name, body: 'Look at this.', about: `quest:${quest}` })))
  const restricted = await w.me('POST', '/access/apply', { readers: 'evals', quests: [{ id: quest, expected_policy_version: 1 }] })
  assert.equal(restricted.status, 200, restricted.text)
  const secret = marker()
  const reply = messageOf(ok(await b.send('post_message', { to: 'all', body: `${secret} quoted.`, reply_to: first })))
  assert.deepEqual(w.one(`select readers, about from memory.message where owner_id = $owner and id = ${reply}`), { readers: 'evals', about: `quest:${quest}` })
  assert.ok(!ok(await c.send('check_messages')).includes(secret))
  assert.ok(ok(await a.send('check_messages')).includes(secret))
  // A thread for one group doesn't move to a note for another.
  const theirs = idOf(ok(await b.send('remember', note(`Theirs ${nonce()}`, { readers: 'other' }))))
  const crossed = await b.send('post_message', { to: c.name, body: `${secret} crossed.`, reply_to: first, about: theirs })
  assert.equal(crossed.error, true, crossed.text)
  assert.match(crossed.text, /different/)
  // An open note may be named in it, and the thread's readers stay.
  const open = idOf(ok(await b.send('remember', note(`Open ${nonce()}`))))
  const aside = messageOf(ok(await b.send('post_message', { to: 'all', body: `${secret} aside.`, reply_to: first, about: open })))
  assert.equal(w.one(`select readers from memory.message where owner_id = $owner and id = ${aside}`).readers, 'evals')
  assert.ok(!ok(await c.send('check_messages')).includes(secret))
})

test('claim_quest needs a session, since no later call could finish the quest', { skip: SKIP }, async () => {
  const w = world('nosession'), a = await w.agent('au')
  const quest = questOf(ok(await a.send('post_quest', { title: `Q ${nonce()}`, brief: 'B.', done_when: 'D.' })))
  const box = w.computer()
  const r = await tool(box.token, 'claim_quest', { id: quest })
  assert.equal(r.error, true, r.text)
  assert.match(r.text, /Mcp-Session-Id/)
  assert.equal(w.one(`select state from memory.quest where id = ${quest}`).state, 'open')
  // A chat whose client gave no name goes by the same one as a call with no session. The call renews nothing the chat holds.
  const nameless = await rpc(box.token, 'initialize', { protocolVersion: '2025-06-18' })
  ok(await tool(box.token, 'claim_quest', { id: quest }, String(nameless.headers['mcp-session-id'])))
  exec(`update memory.quest set lease_until = now() + interval '10 minutes' where id = ${quest}`)
  const listed = ok(await tool(box.token, 'check_messages'))
  assert.ok(!listed.includes(`#${quest}`), listed)
  assert.ok(Number(w.one(`select extract(epoch from lease_until - now())::int as s from memory.quest where id = ${quest}`).s) <= 600)
})

test('a project its reader may not see leaves no (null) behind', { skip: SKIP }, async () => {
  const w = world('null'), a = await w.agent('au'), c = await w.agent('ot')
  w.group('evals', is(a))
  const word = marker()
  const project = idOf(ok(await a.send('remember', note(`Project ${nonce()}`, { pattern: 'projects' }))))
  const id = idOf(ok(await a.send('remember', note(`${word} rule`, { project }))))
  exec(`update memory.entry set readers = 'evals' where owner_id = '${w.owner}' and id = '${project}'`)
  await serve('index.v1')
  const r = ok(await c.send('recall', { query: word, depth: 'deep' }))
  assert.ok(r.includes(id), r)
  assert.ok(!r.includes('(null)') && !r.includes(project), r)
})

test('the same proposal again changes nothing and is audited once', { skip: SKIP }, async () => {
  const w = world('again'), a = await w.agent('au')
  const args = { action: 'propose', name: 'evals', members: [`principal:${a.device}`], topic_tags: ['grading'], reason: 'Why.' }
  const first = ok(await a.send('access_group', args)), before = w.groupRow('evals')
  for (let i = 0; i < 3; i++) assert.equal(ok(await a.send('access_group', args)), first)
  assert.deepEqual(w.groupRow('evals'), before)
  const audited = () => w.one(`select count(*)::int as n from memory.grant_audit where owner_id = $owner`).n
  assert.equal(audited(), 1)
  ok(await a.send('access_group', { ...args, reason: 'Another reason.' }))
  assert.equal(audited(), 2)
})

test('only a signed-in owner confirms a group, whatever function runs on the tables', { skip: SKIP }, () => {
  const w = world('decider'), id = w.group('evals', ['role:x'], 'proposed')
  // What the function before this one ran for an agent's accept, and would still run between the migration and the deploy.
  const old = (setting: string) => exec(`begin; set local role memory_tenant; select set_config('memory.owner', '${w.owner}', true); ${setting}
    update memory.access_group set decided_by = 'human' where id = '${id}'; commit;`)
  assert.throws(() => old(''), /only the owner/)
  assert.equal(w.groupRow('evals').decided_by, 'proposed')
  old(`select set_config('memory.decided_by', 'owner', true);`)
  assert.equal(w.groupRow('evals').decided_by, 'human')
})

test("a backup from before groups had ids brings them back as proposals, and one from since keeps the owner's answer", { skip: SKIP }, async () => {
  const old = `old-${nonce()}`, now = `now-${nonce()}`
  const row = (name: string, more = {}) => JSON.stringify({ table: 'access_group', row: { name, members: ['device:7'], decided_by: 'human', topic_tags: [], reason: 'Test.', created_by: 'someone', ...more } })
  for (const line of [row(old), row(now, { id: randomUUID() })]) {
    const r = await bed.call('POST', '/api/v1/import', { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson' }, line)
    assert.equal(r.status, 200, r.text)
  }
  assert.deepEqual(sql(`select name, decided_by from memory.access_group where name in ('${old}', '${now}') order by name desc`), [{ name: old, decided_by: 'proposed' }, { name: now, decided_by: 'human' }])
})

// ------------------------------------------------------------------------------------------------ after the second pair of reviews

test('nobody but the owner changes a group the owner confirmed, whatever function runs on the tables', { skip: SKIP }, async () => {
  const w = world('rewritten'), a = await w.agent('au'), b = await w.agent('me')
  const id = w.group('evals', is(a)), dead = `principal:${b.device}`
  // The function before this one ran such an update for any agent's accept, and would again after a rollback.
  const old = (change: string) => exec(`begin; set local role memory_tenant; select set_config('memory.owner', '${w.owner}', true);
    update memory.access_group set ${change} where id = '${id}'; commit;`)
  const before = w.groupRow('evals')
  for (const change of [`decided_by = 'human', members = '["${dead}"]'`, `members = '["${dead}"]'`, `topic_tags = array['x']`, 'deleted_at = now()', `decided_by = 'proposed'`]) {
    assert.throws(() => old(change), /only the owner/, change)
    assert.deepEqual(w.groupRow('evals'), before, change)
  }
  const at = `/access/groups/${id}`
  const members = await w.me('POST', `${at}/members`, { expected_epoch: before.revocation_epoch, members: [dead] })
  assert.equal(members.status, 200, members.text)
  assert.deepEqual(w.groupRow('evals').members, [dead])
  const gone = await w.me('POST', `${at}/delete`, { expected_epoch: members.body.group.revocation_epoch })
  assert.equal(gone.status, 200, gone.text)
  assert.ok(w.groupRow('evals').deleted_at)
})

/** A quest `by` posted and `to` completed, with the history note that made. */
async function completed(w: ReturnType<typeof world>, by: Agent, to: Agent, word: string) {
  const quest = questOf(ok(await by.send('post_quest', { title: `Grade ${word}`, brief: `The ${word} brief.`, done_when: 'D.' })))
  ok(await to.send('claim_quest', { id: quest }))
  ok(await to.send('complete_quest', { id: quest, evidence: `The ${word} evidence.`, entry_id: idOf(ok(await to.send('remember', note(`Result ${nonce()}`)))) }))
  return { quest, history: String(w.one(`select history_entry as h from memory.quest where id = ${quest}`).h) }
}

test('@author on a quest another agent completed is a 409 that asks for a group', { skip: SKIP }, async () => {
  const w = world('completer'), a = await w.agent('au'), b = await w.agent('me')
  const { quest, history } = await completed(w, a, b, marker()), own = await completed(w, a, a, marker())
  const as = () => w.one(`select q.readers as quest, e.readers as note from memory.quest q join memory.entry e on e.owner_id = q.owner_id and e.id = q.history_entry where q.id = ${quest}`)
  const apply = (body: Record<string, unknown>) => w.me('POST', '/access/apply', { readers: '@author', ...body })
  for (const entries of [undefined, [{ id: history, expected_policy_version: 1 }]]) {
    const r = await apply({ quests: [{ id: own.quest, expected_policy_version: 1 }, { id: quest, expected_policy_version: 1 }], entries })
    assert.equal(r.status, 409, r.text)
    assert.equal(r.body.code, 'policy_conflict')
    assert.equal(r.body.quest, quest)
    assert.match(r.text, /access group/)
    assert.deepEqual(as(), { quest: null, note: null })
  }
  // One its poster completed belongs to the same agent as its history note.
  const mine = await apply({ quests: [{ id: own.quest, expected_policy_version: 1 }] })
  assert.equal(mine.status, 200, mine.text)
  assert.match(ok(await a.send('get_entry', { id: own.history })), /brief/)
  assert.match((await b.send('get_entry', { id: own.history })).text, /^No entry /)
  // A group is the way for the other.
  w.group('evals', is(a))
  assert.equal((await apply({ readers: 'evals', quests: [{ id: quest, expected_policy_version: 1 }] })).status, 200)
  assert.deepEqual(as(), { quest: 'evals', note: 'evals' })
})

test('restricting a quest leaves a history note the owner restricted already as it is, and says so', { skip: SKIP }, async () => {
  const w = world('tighter'), a = await w.agent('au'), b = await w.agent('me'), c = await w.agent('ot')
  w.group('few', is(a))
  w.group('many', [...is(a), ...is(b)])
  const { quest, history } = await completed(w, a, b, marker())
  const first = await w.me('POST', '/access/apply', { readers: 'few', entries: [{ id: history, expected_policy_version: 1 }], principals: [c.device] })
  assert.equal(first.status, 200, first.text)
  const kept = () => w.one(`select p.readers, p.group_id, p.policy_version, e.readers as live, (select json_agg(g.source order by g.source) from memory.entry_grant g where g.owner_id = p.owner_id and g.entry_id = p.entry_id) as grants
    from memory.entry_access_policy p join memory.entry e on e.owner_id = p.owner_id and e.id = p.entry_id where p.owner_id = $owner and p.entry_id = '${history}'`)
  const before = kept()
  const r = await w.me('POST', '/access/apply', { readers: 'many', quests: [{ id: quest, expected_policy_version: 1 }] })
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(kept(), before)
  assert.deepEqual(r.body.applied, [{ quest, policy_version: 2 }])
  assert.deepEqual(r.body.already_restricted, [{ id: history, policy_version: 2 }])
  assert.match((await b.send('get_entry', { id: history })).text, /^No entry /)
  assert.match(ok(await c.send('get_entry', { id: history })), /brief/)
  // Named with its version, it changes like any note.
  const named = await w.me('POST', '/access/apply', { readers: 'many', entries: [{ id: history, expected_policy_version: 2 }], quests: [{ id: quest, expected_policy_version: 2 }] })
  assert.equal(named.status, 200, named.text)
  assert.deepEqual(named.body.already_restricted, [])
  assert.match(ok(await b.send('get_entry', { id: history })), /brief/)
})

test("the board a hook prints has no agent's @author quests, since a hook only says whose it is", { skip: SKIP }, async () => {
  const w = world('hookboard'), box = w.computer(), real = await w.agent('evaluator', { context: 'both' }, box)
  const held = `Held ${nonce()}`, free = `Free ${nonce()}`
  const post = async (title: string, more = {}) => questOf(ok(await real.send('post_quest', { title, brief: 'B.', done_when: `${title} done.`, context: 'both', ...more })))
  await post(held, { readers: '@author' })
  await post(free)
  for (const name of ['evaluator', 'evaluator-app']) {
    // The inbox first: it shows only what came since that board was last printed.
    for (const r of [await bed.call('GET', `/messages/${name}`, bearer(box.token)), await bed.call('POST', `/hooks/SessionStart?agent=${name}`, bearer(box.token), {})]) {
      assert.equal(r.status, 200, r.text)
      assert.ok(r.text.includes(free), `${name}: ${r.text}`)
      assert.ok(!r.text.includes(held), `${name}: ${r.text}`)
      assert.ok(!/2 open quests/.test(r.text), r.text)
    }
  }
  assert.ok(ok(await real.send('list_quests')).includes(held), 'the agent itself still sees it')
})

test('remember writes nothing while a batch of the archive is unreadable, and a note still there answers as before', { skip: SKIP }, async () => {
  const w = world('lost'), a = await w.agent('au'), c = await w.agent('ot')
  const word = marker(), payload = note(`Cold ${word}`, { body: `The ${word} rule.`, readers: '@author' }), live = note(`Live ${nonce()}`)
  const id = idOf(ok(await a.send('remember', payload))), stays = idOf(ok(await a.send('remember', live)))
  await archive(w.owner, [id])
  // As one archived before notes had a policy of their own: what closes it is only in its record.
  exec(`delete from memory.entry_grant where owner_id = '${w.owner}' and entry_id = '${id}'; delete from memory.entry_access_policy where owner_id = '${w.owner}' and entry_id = '${id}';`)
  const sha = String(w.one(`select sha256 from memory.blob where owner_id = $owner and media_type = 'application/x-clyde-cold-archive'`).sha256)
  const key = `${w.owner}/${sha}`, storage = memory.storage!, batch = storage.objects.get(key)!
  assert.ok(batch, 'the batch is in Storage')
  // Another instance of the function, which has read no batch yet.
  const other = await startSibling(memory), far = bedFor({ ...memory, url: other.url })
  const send = async (args: Record<string, unknown>, who = a) => {
    const r = await far.call('POST', '/mcp', { ...bearer(who.token), 'mcp-session-id': who.session }, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'remember', arguments: args } })
    assert.equal(r.status, 200, r.text)
    const out = JSON.parse(r.text)
    return { text: String(out.result?.content[0].text ?? r.text), error: Boolean(out.error || out.result?.isError) }
  }
  const count = () => w.one(`select count(*)::int as n from memory.entry where owner_id = $owner`).n
  const n = count(), open = note(`Cold ${word}`, { body: `The ${word} rule.` })
  try {
    for (const broken of [() => { storage.objects.delete(key) }, () => { storage.objects.set(key, batch); storage.mode.status = 500 }]) {
      broken()
      for (const args of [open, note(`New ${nonce()}`)]) {
        const r = await send(args)
        assert.equal(r.error, true, r.text)
        assert.match(r.text, /^Nothing was saved: .*archive.*again/s)
      }
      assert.equal(count(), n)
      assert.equal(idOf((await send(live)).text), stays, 'a resend of a live note needs no archive')
    }
    delete storage.mode.status
    const back = await send(open)
    assert.equal(back.error, true, back.text)
    assert.match(back.text, /is in the archive already/)
    assert.equal((await send(note(`New ${nonce()}`))).error, false)
    assert.match((await c.send('get_entry', { id })).text, /^No entry /)
  } finally {
    delete storage.mode.status
    storage.objects.set(key, batch)
    await other.close()
  }
})

test("unregistered Claude and Codex chats share a name, so none reads another's @author notes; a new chat of a registered app does", { skip: SKIP }, async () => {
  const w = world('family'), box = w.computer()
  for (const [client, family] of [['claude-code', 'claude'], ['codex-mcp-client', 'codex']]) {
    const one = await w.session(box.token, client), two = await w.session(box.token, client), word = nonce()
    const saved = ok(await one.send('remember', note(`Mine ${word}`, { readers: '@author', context: 'general', transferability: 'general' })))
    assert.match(saved, new RegExp(`Visible to: only the person\\. .*${family}`))
    const quest = ok(await one.send('post_quest', { title: `Job ${word}`, brief: 'B.', done_when: 'D.', readers: '@author', context: 'both' }))
    for (const s of [one, two]) {
      assert.match((await s.send('get_entry', { id: idOf(saved) })).text, /^No entry /)
      assert.ok(!ok(await s.send('list_quests')).includes(word))
    }
    assert.equal((await two.send('claim_quest', { id: questOf(quest) })).error, true)
    // Once one registers, the app's next chat on this credential starts as that agent, which is what the tool text says.
    const name = `${family}-${nonce()}`
    ok(await one.send('register_agent', { name, context: 'work', surface: client, description: 'A tier 3 agent.' }))
    const id = idOf(ok(await one.send('remember', note(`Own ${word}`, { readers: '@author' }))))
    assert.match(ok(await (await w.session(box.token, client)).send('get_entry', { id })), /Own/)
  }
  const { tools } = JSON.parse((await rpc(box.token, 'tools/list')).text).result
  assert.match(tools.find((t: any) => t.name === 'remember').description, /new chat of the same app/)
})

// Last, since it rebuilds the schema under the running function.
test('a group confirmed before the migration waits for the owner once, and a rerun keeps the answer', { skip: SKIP }, async () => {
  resetDatabase(HARDEN)
  const w = world('upgrade'), box = w.computer(), word = marker()
  exec(`insert into memory.source (owner_id, id, kind) values ('${w.owner}', 'src-up', 'test');
    insert into memory.access_group (owner_id, name, members, decided_by, reason, created_by) values
      ('${w.owner}', 'evals', '["device:${box.id}"]', 'human', 'An agent said so.', 'someone'),
      ('${w.owner}', 'drafts', '["device:${box.id}"]', 'proposed', 'Not yet.', 'someone');
    insert into memory.entry (owner_id, id, title, body, source_id, readers) values ('${w.owner}', 'obs-up', 'Held ${word}', 'The ${word} rule.', 'src-up', 'evals');`)
  reapplyHardening()
  const s = await w.session(box.token)
  const reads = async () => /^No entry /.test((await s.send('get_entry', { id: 'obs-up' })).text) ? 'no' : 'yes'
  const audits = () => sql(`select actor, target_id, action, old_state, new_state from memory.grant_audit where owner_id = '${w.owner}' order by created_at`)
  assert.equal(await reads(), 'no')
  const g = w.groupRow('evals')
  assert.equal(g.decided_by, 'proposed')
  const [reset, ...more] = audits()
  assert.deepEqual([reset.actor, reset.target_id, reset.action, reset.old_state.decided_by, reset.new_state.decided_by, more.length], ['migration', g.id, 'reset', 'human', 'proposed', 0])
  const accepted = await w.me('POST', `/access/groups/${g.id}/accept`, { expected_epoch: g.revocation_epoch })
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(await reads(), 'yes')
  reapplyHardening()
  assert.equal(w.groupRow('evals').decided_by, 'human')
  assert.equal(await reads(), 'yes')
  assert.equal(audits().length, 2)
})

test('what an agent is told to put to the person says where they answer', { skip: SKIP }, async () => {
  const w = world('where'), a = await w.agent('au')
  const asked = ok(await a.send('remember', note(`Ask ${nonce()}`, { readers: 'ask', audience: 'evals' })))
  assert.match(asked, /Entry \S+ waits for their answer in Orca, on the Approvals tab of Clyde's wall, and signed in at https:\/\/heyclyde\.me\/access\. [\s\S]*Only they can confirm it, and that opens entry \S+ to the group/)
  const proposed = ok(await a.send('access_group', { action: 'propose', name: 'evals', members: [`principal:${a.device}`], reason: 'Why.' }))
  assert.match(proposed, /signed in to their own Clyde account at https:\/\/heyclyde\.me\/access$/)
})
