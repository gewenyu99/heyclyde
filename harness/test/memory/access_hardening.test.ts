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
import { apply, exec, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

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

test('POST /entries is held to what its caller may read', { skip: SKIP }, async () => {
  const w = world('http'), a = await w.agent('au')
  w.group('evals', is(a))
  const id = idOf(ok(await a.send('remember', note(`Rubric ${nonce()}`, { readers: 'evals' }))))
  const other = w.computer()
  const write = (extra: Record<string, unknown>) => bed.call('POST', '/entries', bearer(other.token), {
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

test('an app call after initialize names its session, or is a 400', { skip: SKIP }, async () => {
  const w = world('oauth'), token = w.app('client-one')
  const rpc = (method: string, params: unknown, session?: string) => bed.call('POST', '/mcp', { ...bearer(token), ...(session ? { 'mcp-session-id': session } : {}) },
    { jsonrpc: '2.0', id: 1, method, params })
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-ai' } })
  assert.equal(init.status, 200, init.text)
  for (const [method, params] of [['tools/list', {}], ['tools/call', { name: 'recall', arguments: { query: 'x' } }]] as const) {
    const r = await rpc(method, params)
    assert.equal(r.status, 400, `${method}: ${r.text}`)
    assert.match(r.text, /session/i)
    assert.equal((await rpc(method, params, String(init.headers['mcp-session-id']))).status, 200)
  }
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
    apply('20261228000000_harden_access_groups_slice1.sql')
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
