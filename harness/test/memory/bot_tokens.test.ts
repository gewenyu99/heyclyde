import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { agentOn, chat, connect, groupWith, type Json, reads, save } from './ask-bed.ts'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, sha256 } from './bed.ts'
import { bedOf, newOwner, type Owner } from './cleanup-bed.ts'
import { asTenant, exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

let memory: RealMemory, bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({})
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

const tokenCall = async (auth: string, body: Json) => {
  const r = await bed.call('POST', '/bots/token', bearer(auth), body)
  return { status: r.status, data: JSON.parse(r.text) as Json, headers: r.headers }
}
const mint = async (auth: string, bot: string, more: Json = {}) => {
  const r = await tokenCall(auth, { bot, ...more })
  assert.equal(r.status, 201, JSON.stringify(r.data))
  return String(r.data.token)
}
const profile = (name: string, more: Json = {}) => ({ name, context: 'both', surface: 'test', description: 'Keeps the harbor notes.', ...more })
const row = (o: Owner, name: string) => sql(`select auto_wake, can_send_wake, wake_triggers, requested_groups, authority_mode, setup_confirmed_at is not null as confirmed from memory.agent where owner_id = '${o.id}' and name = '${name}'`)[0]
const QUIET = { auto_wake: false, requested_groups: [], authority_mode: 'standard' }

test('a bot token is made beside the computer\'s own, which keeps working, and only its hash is kept', { skip: SKIP }, async () => {
  const o = newOwner('ta'), shared = connect(o, 'ta-mac'), token = await mint(shared, 'assistant', { label: 'Study helper' })
  assert.match(token, /^clyde_bot_[A-Za-z0-9_-]{43}$/)
  const [d] = sql(`select * from memory.device where owner_id = '${o.id}' and bound_agent_name = 'assistant'`)
  assert.deepEqual([d.token_sha256, d.computer, d.label, d.revoked_at], [sha256(token), 'ta-mac', 'Study helper', null])
  assert.ok(!JSON.stringify(sql(`select to_jsonb(a) from memory.admin_audit a where owner_id = '${o.id}'`)).includes(token))
  assert.ok(!(await (await chat(bed, o, shared)).send('recall', { query: 'harbor' })).error, 'the shared token still works')
  const list = await bed.call('GET', '/bots/tokens', bearer(shared)), [seen] = JSON.parse(list.text).tokens
  assert.deepEqual(Object.keys(seen).sort(), ['bot', 'bound_agent_name', 'computer', 'created_at', 'label', 'last_seen', 'revoked_at', 'slot'])
  assert.ok(!list.text.includes(token) && !list.text.includes(sha256(token)))
  assert.equal((await tokenCall(shared, { bot: 'assistant' })).data.code, 'has_token')
})

test('rotate ends the old token and revoke ends the new one, and neither touches the computer or another bot', { skip: SKIP }, async () => {
  const o = newOwner('tb'), shared = connect(o, 'tb-mac'), first = await mint(shared, 'assistant'), other = await mint(shared, 'worker')
  const works = async (t: string) => (await bed.call('POST', '/mcp', bearer(t), { jsonrpc: '2.0', id: 1, method: 'ping' })).status
  const second = (await tokenCall(shared, { bot: 'assistant', action: 'rotate' })).data.token as string
  assert.deepEqual([await works(first), await works(second)], [401, 200])
  assert.equal((await tokenCall(shared, { bot: 'assistant', action: 'revoke' })).data.revoked, true)
  assert.deepEqual([await works(second), await works(other), await works(shared)], [401, 200, 200])
  assert.equal((await tokenCall(shared, { bot: 'assistant', action: 'rotate' })).status, 404)
  await mint(shared, 'assistant')
})

test('who may make one: the signed-in owner or a computer for itself, never a bot, another computer or another person', { skip: SKIP }, async () => {
  const o = newOwner('tc'), shared = connect(o, 'tc-mac'), lap = connect(o, 'tc-lap'), bot = await mint(shared, 'assistant')
  assert.equal((await tokenCall(bot, { bot: 'worker' })).status, 403)
  assert.equal((await bed.call('GET', '/bots/tokens', bearer(bot))).status, 403)
  assert.equal((await tokenCall(lap, { bot: 'worker', computer: 'tc-mac' })).status, 403)
  assert.equal((await tokenCall(lap, { bot: 'assistant' })).data.code, 'name_taken')
  assert.equal((await tokenCall('nobody', { bot: 'worker' })).status, 401)
  assert.equal((await tokenCall(memory.runtimeToken, { bot: 'worker' })).status, 403)
  const app = jwt({ sub: o.id, email: o.email, client_id: 'an-app', jti: 'one' })
  assert.deepEqual([(await tokenCall(app, { bot: 'worker', computer: 'tc-mac' })).status, (await bed.call('GET', '/bots/tokens', bearer(app))).status], [403, 403], 'an app the owner signed in to')
  assert.equal((await tokenCall(jwt({ client_id: 'an-app' }), { bot: 'worker', computer: 'tc-mac' })).status, 401, 'one that Supabase Auth does not take is nobody')
  const mine = await tokenCall(o.signIn(), { bot: 'worker', computer: 'tc-mac' })
  assert.equal(mine.status, 201, JSON.stringify(mine.data))
  assert.equal((await tokenCall(o.signIn(), { bot: 'third' })).status, 400, 'the owner names the computer')
  const stranger = newOwner('tcx')
  assert.equal((await tokenCall(stranger.signIn(), { bot: 'worker', computer: 'tc-mac' })).status, 404)
  assert.deepEqual(JSON.parse((await bed.call('GET', '/bots/tokens', bearer(stranger.signIn()))).text), { tokens: [] })
  assert.equal(JSON.parse((await bed.call('GET', '/bots/tokens', bearer(lap))).text).tokens.length, 0, 'a computer lists its own bots')
  assert.equal(JSON.parse((await bed.call('GET', '/bots/tokens', bearer(o.signIn()))).text).tokens.length, 2)
  for (const bad of ['claude', 'x', 'Bad Name', '']) assert.equal((await tokenCall(shared, { bot: bad })).status, 400, bad)
})

test('a bot is its own agent before it registers, can register as nobody else, and leaves the computer\'s own registration alone', { skip: SKIP }, async () => {
  const o = newOwner('td'), desk = await agentOn(bed, o, 'td-mac', { name: 'worker' }), token = await mint(desk.token, 'assistant'), bot = await chat(bed, o, token, { client: 'worker-app' })
  const note = await save(bot, 'Before', 'Written before it registered.', { readers: '@author' })
  assert.deepEqual(sql(`select agent, device from memory.entry_provenance where owner_id = '${o.id}' and entry_id = '${note.id}'`), [{ agent: 'assistant', device: 'td-mac' }])
  assert.ok(await reads(bot, note.id, 'Written before'))
  assert.ok(!(await reads(desk, note.id, 'Written before')), 'another agent on the computer does not read it')
  for (const name of ['worker', 'someone-new']) {
    const r = await bot.send('register_agent', profile(name))
    assert.ok(r.error, name)
    assert.match(r.text, /This token is assistant's own/)
  }
  assert.equal(sql(`select count(*)::int as n from memory.agent where owner_id = '${o.id}' and name = 'someone-new'`)[0].n, 0)
  assert.ok(!(await bot.send('register_agent', profile('assistant', QUIET))).error)
  assert.ok(await reads(bot, note.id, 'Written before'), 'and after it registers it still reads its own')
  const next = await chat(bed, o, desk.token, { client: 'worker-app' }), mine = await save(next, 'Desk', 'From the desk.')
  assert.equal(sql(`select agent from memory.entry_provenance where owner_id = '${o.id}' and entry_id = '${mine.id}'`)[0].agent, 'worker', 'the shared token still starts as the agent it was')
  const foreign = await bed.call('POST', '/mcp', { ...bearer(token), 'mcp-session-id': desk.session }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'recall', arguments: { query: 'harbor' } } })
  assert.equal(foreign.status, 404, 'a bot takes over no other agent\'s chat')
})

test('the HTTP and hook routes carry the bot\'s name and refuse another agent\'s', { skip: SKIP }, async () => {
  const o = newOwner('te'), desk = await agentOn(bed, o, 'te-mac', { name: 'worker' }), token = await mint(desk.token, 'assistant')
  await (await chat(bed, o, token)).send('register_agent', profile('assistant', QUIET))
  const entry = await bed.call('POST', '/entries', bearer(token), { pattern: 'observations', title: 'Over HTTP', body: 'Sent by a program.', evidence: 'Tier 3 made it.', evidence_kind: 'summary' })
  assert.equal(entry.status, 200, entry.text)
  assert.equal(sql(`select agent from memory.entry_provenance where owner_id = '${o.id}' and entry_id = '${JSON.parse(entry.text).id}'`)[0].agent, 'assistant')
  assert.equal((await bed.call('GET', `/entries/${JSON.parse(entry.text).id}`, bearer(token))).status, 200)
  for (const [method, path] of [['GET', '/messages/worker'], ['POST', '/hooks/SessionStart?agent=worker'], ['GET', '/messages/nobody-yet'], ['POST', '/hooks/SessionStart?agent=nobody-yet'], ['POST', '/hooks/UserPromptSubmit?agent=claude']]) {
    const r = await bed.call(method, path, bearer(token), method === 'POST' ? { session_id: 'one' } : undefined)
    assert.deepEqual([r.status, JSON.parse(r.text).code], [403, 'bound_to_agent'], path)
  }
  assert.equal((await bed.call('POST', '/hooks/SessionStart', bearer(token), { session_id: 'one', agent: 'nobody-yet' })).status, 403)
  assert.deepEqual(sql(`select 1 from memory.event where owner_id = '${o.id}' and payload ->> 'session_id' = 'one'`), [], 'nothing of a refused hook is kept')
  assert.equal((await bed.call('GET', '/messages/assistant', bearer(token))).status, 200)
  await desk.send('post_message', { to: 'assistant', body: 'The tide is low.' })
  const start = await bed.call('POST', '/hooks/SessionStart', bearer(token), { session_id: 'two' })
  assert.equal(start.headers['x-clyde-registered'], '1')
  assert.match(start.text, /The tide is low/)
})

test('a bot\'s hooks teach projects to that bot alone', { skip: SKIP }, async () => {
  const o = newOwner('tf'), desk = await agentOn(bed, o, 'tf-mac', { name: 'worker' }), token = await mint(desk.token, 'assistant')
  await (await chat(bed, o, token)).send('register_agent', profile('assistant', QUIET))
  await bed.call('POST', '/hooks/SessionStart?agent=assistant', bearer(token), { session_id: 'three', cwd: '/home/someone/pier', git_remote: 'https://github.com/example/pier.git' })
  assert.deepEqual(sql(`select name, projects from memory.agent where owner_id = '${o.id}' order by name`), [{ name: 'assistant', projects: ['example/pier'] }, { name: 'worker', projects: [] }])
})

test('a blocked or disconnected computer takes its bots with it, and a plan counts computers and not bots', { skip: SKIP }, async () => {
  const o = newOwner('tg'), desk = await agentOn(bed, o, 'tg-mac', { name: 'worker' }), token = await mint(desk.token, 'assistant'), bot = await chat(bed, o, token)
  await bot.send('register_agent', profile('assistant', { ...QUIET, auto_wake: true, wake_triggers: ['handoff'] }))
  groupWith(o, 'crew', ['tg-mac'])
  const { id } = await save(desk, 'Crew only', 'The crew knows.', { readers: 'crew' })
  assert.ok(await reads(bot, id, 'The crew knows'), 'the computer\'s groups cover its bots')
  exec(`insert into memory.principal_policy (owner_id, principal, quarantined_at) values ('${o.id}', 'tg-mac', now())`)
  assert.ok(!(await reads(bot, id, 'The crew knows')), 'and so does a block')
  const devices = (await bed.me(o, 'GET', '/me/devices')).data.devices as Json[], people = (await bed.me(o, 'GET', '/me/access/principals')).data.principals as Json[]
  assert.ok([...devices, ...people].every((d) => !String(d.name).startsWith('bot:')))
  assert.equal((await bed.me(o, 'DELETE', '/me/devices/tg-mac')).status, 200)
  assert.equal((await bed.call('POST', '/mcp', bearer(token), { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401)
  assert.ok(sql(`select revoked_at from memory.device where owner_id = '${o.id}' and bound_agent_name = 'assistant'`)[0].revoked_at)
  assert.equal(row(o, 'assistant').auto_wake, false)
})

test('the desk\'s own powers stay with the computer: a bot that calls itself the desk has none', { skip: SKIP }, async () => {
  const o = newOwner('th'), shared = connect(o, 'th-mac'), bot = await chat(bed, o, await mint(shared, 'assistant'), { client: 'clyde-orca-desk' })
  const r = await bot.send('list_quests', { show: 'board' })
  assert.ok(r.error)
  assert.match(r.text, /requires the signed-in desktop device/)
  assert.ok(!(await (await chat(bed, o, shared, { client: 'clyde-orca-desk' })).send('list_quests', { show: 'board' })).error)
})

test('auto_wake needs the bot\'s own token, and the refusal says how to get one', { skip: SKIP }, async () => {
  const o = newOwner('ti'), shared = connect(o, 'ti-mac'), c = await chat(bed, o, shared), no = await c.send('register_agent', profile('assistant', { auto_wake: true }))
  assert.ok(no.error)
  assert.match(no.text, /POST \/bots\/token \{"bot": "assistant"\}/)
  assert.match(no.text, /\.\/desk bots setup <bot> --auto-wake yes/)
  assert.equal(row(o, 'assistant'), undefined, 'nothing was saved')
  assert.ok(!(await c.send('register_agent', profile('assistant', QUIET))).error)
  const bot = await chat(bed, o, await mint(shared, 'assistant')), yes = await bot.send('register_agent', profile('assistant', { auto_wake: true, wake_triggers: ['urgent_quest', 'handoff'], requested_groups: [], authority_mode: 'autonomous' }))
  assert.ok(!yes.error, yes.text)
  assert.deepEqual(row(o, 'assistant'), { auto_wake: true, can_send_wake: false, wake_triggers: ['urgent_quest', 'handoff'], requested_groups: [], authority_mode: 'autonomous', confirmed: true })
  await tokenCall(shared, { bot: 'assistant', action: 'rotate' })
  assert.equal(row(o, 'assistant').auto_wake, true, 'a new token in place of the old keeps it on')
  await tokenCall(shared, { bot: 'assistant', action: 'revoke' })
  assert.equal(row(o, 'assistant').auto_wake, false, 'no token, no waking')
  assert.equal((asTenant(o.id, `update memory.agent set auto_wake = true where name = 'assistant'`) as Json).code, '42501')
})

test('nobody gives itself can_send_wake: only Clyde on its own token has it by rule, and the owner gives it to others', { skip: SKIP }, async () => {
  const o = newOwner('tj'), shared = connect(o, 'tj-mac'), c = await chat(bed, o, shared)
  assert.match((await c.send('register_agent', profile('worker', { can_send_wake: true }))).text, /Only the person decides who may send wakes/)
  assert.ok(!(await c.send('register_agent', profile('clyde', QUIET))).error)
  assert.equal(row(o, 'clyde').can_send_wake, false, 'the name alone, on the shared token, is not enough')
  const worker = await chat(bed, o, await mint(shared, 'worker'))
  assert.ok((await worker.send('register_agent', profile('worker', { can_send_wake: true }))).error)
  assert.ok(!(await worker.send('register_agent', profile('worker', QUIET))).error)
  assert.equal(row(o, 'worker').can_send_wake, false)
  const clyde = await chat(bed, o, await mint(shared, 'clyde'))
  assert.ok(!(await clyde.send('register_agent', profile('clyde', QUIET))).error)
  assert.equal(row(o, 'clyde').can_send_wake, true)
  assert.equal((await bed.me(o, 'PATCH', '/me/agents/clyde', { can_send_wake: false })).status, 200)
  await clyde.send('register_agent', profile('clyde'))
  assert.equal(row(o, 'clyde').can_send_wake, false, 'what the owner turned off stays off')
  for (const claim of ['', `select set_config('memory.decided_by', 'bot_token', true); `]) {
    const tried = asTenant(o.id, `with said as (select set_config('memory.decided_by', '${claim ? 'bot_token' : ''}', true)) update memory.agent set can_send_wake = true from said where name = 'worker'`) as Json
    assert.equal(tried.code, '42501')
  }
  const given = await bed.me(o, 'PATCH', '/me/agents/worker', { can_send_wake: true })
  assert.deepEqual([given.status, given.data.agent.can_send_wake], [200, true], given.text)
  assert.ok(!(await worker.send('register_agent', profile('worker'))).error)
  assert.equal(row(o, 'worker').can_send_wake, true, 'registering again keeps what the owner gave')
  await c.send('register_agent', profile('plain', QUIET))
  assert.equal((await bed.me(o, 'PATCH', '/me/agents/plain', { can_send_wake: true })).data.code, 'needs_bot_token')
})

test('the four setup questions: asked until they are answered, checked, and the groups wait for the person', { skip: SKIP }, async () => {
  const o = newOwner('tk'), shared = connect(o, 'tk-mac'), c = await chat(bed, o, shared), nudged = await c.send('recall', { query: 'harbor' })
  for (const q of ['What am I?', 'Do I wake by myself for urgent work?', 'What may I read beyond my realm and projects?', 'How much may I do on my own?']) assert.ok(nudged.all.includes(q), q)
  const first = await c.send('register_agent', profile('assistant'))
  assert.match(first.text, /Setup isn't finished\. Ask the person/)
  assert.doesNotMatch(first.text, /What am I\?/, 'the role was just answered')
  assert.equal(row(o, 'assistant').confirmed, false)
  for (const bad of [{ auto_wake: 'yes' }, { wake_triggers: ['any'] }, { requested_groups: ['Bad Name'] }, { authority_mode: 'root' }]) assert.ok((await c.send('register_agent', profile('assistant', bad))).error, JSON.stringify(bad))
  groupWith(o, 'crew', ['elsewhere'])
  const done = await c.send('register_agent', profile('assistant', { auto_wake: false, wake_triggers: [], requested_groups: ['crew', 'nowhere'], authority_mode: 'read_only' }))
  assert.ok(!done.error, done.text)
  assert.match(done.text, /Asked the person to add principal:tk-mac to crew/)
  assert.match(done.text, /Access group nowhere wasn't asked for/)
  assert.doesNotMatch(done.text, /Setup isn't finished/)
  assert.deepEqual(((await bed.me(o, 'GET', '/me/access/groups')).data.join_requests as Json[]).map((j) => [j.group, j.agent]), [['crew', 'assistant']])
  assert.deepEqual(row(o, 'assistant'), { auto_wake: false, can_send_wake: false, wake_triggers: [], requested_groups: ['crew', 'nowhere'], authority_mode: 'read_only', confirmed: true })
  assert.doesNotMatch((await c.send('register_agent', profile('assistant'))).text, /Setup/, 'an agent that finished hears no more of it')
})

test('two computers racing for one bot name, and two mints at once, leave one holder', { skip: SKIP }, async () => {
  const o = newOwner('tl'), one = connect(o, 'tl-one'), two = connect(o, 'tl-two')
  const same = await Promise.all([tokenCall(one, { bot: 'assistant' }), tokenCall(one, { bot: 'assistant' })])
  assert.deepEqual(same.map((r) => r.status).sort(), [201, 409])
  const c = await chat(bed, o, two), raced = await Promise.all([tokenCall(one, { bot: 'racer' }), c.send('register_agent', profile('racer'))])
  const minted = raced[0].status === 201, registered = !raced[1].error
  assert.ok(minted !== registered, `${raced[0].status} ${raced[1].text}`)
  assert.ok((await c.send('register_agent', profile('assistant'))).error, 'a name another computer\'s bot holds is taken')
})

test('the owner\'s no to wakes outlasts every new token, registration and computer, until the owner says yes', { skip: SKIP }, async () => {
  const o = newOwner('tm'), shared = connect(o, 'tm-mac'), no = () => bed.me(o, 'PATCH', '/me/agents/clyde', { can_send_wake: false }), clyde = (t: string) => chat(bed, o, t)
  const register = async (t: string) => assert.ok(!(await (await clyde(t)).send('register_agent', profile('clyde'))).error)
  const early = await no()
  assert.deepEqual([early.status, early.data.agent.wake_sender_owner_off], [200, true], 'before there is such an agent')
  assert.equal((await bed.me(o, 'PATCH', '/me/agents/worker', { can_send_wake: false })).status, 404)
  let token = await mint(shared, 'clyde')
  await register(token)
  assert.equal(row(o, 'clyde').can_send_wake, false)
  const given = await bed.me(o, 'PATCH', '/me/agents/clyde', { can_send_wake: true })
  assert.deepEqual([given.data.agent.can_send_wake, given.data.agent.wake_sender_owner_off], [true, false], given.text)
  assert.equal((await no()).status, 200)
  const steps: [string, () => Promise<unknown>][] = [
    ['registers again', async () => {}],
    ['rotate', async () => (token = (await tokenCall(shared, { bot: 'clyde', action: 'rotate' })).data.token)],
    ['revoke and mint', async () => (await tokenCall(shared, { bot: 'clyde', action: 'revoke' }), token = await mint(shared, 'clyde'))],
    ['the shared token', async () => void await register(shared)],
    ['the computer comes back', async () => {
      await bed.me(o, 'DELETE', '/me/devices/tm-mac')
      exec(`update memory.device set revoked_at = null where owner_id = '${o.id}' and name = 'tm-mac'`)
      token = await mint(shared, 'clyde')
    }],
  ]
  for (const [what, step] of steps) {
    await step(), await register(token)
    assert.equal(row(o, 'clyde').can_send_wake, false, what)
  }
  assert.equal((await bed.me(o, 'PATCH', '/me/agents/clyde', { description: 'Another line.' })).data.agent.wake_sender_owner_off, true, 'another change leaves it')
  for (const statement of [`update memory.agent set wake_sender_owner_off = false where name = 'clyde'`, `update memory.agent set name = 'other' where name = 'clyde'`, `delete from memory.agent where name = 'clyde'`,
    `insert into memory.agent (name, context, surface, description) values ('clyde', 'both', 't', 'd') on conflict (owner_id, name) do update set wake_sender_owner_off = false`,
    `insert into memory.agent (name, context, surface, description, wake_sender_owner_off) values ('sneak', 'both', 't', 'd', true)`]) {
    assert.equal((asTenant(o.id, statement) as Json).code, '42501', statement)
  }
})

test('a restore brings no wakes back without a bot token, and never ends the owner\'s no', { skip: SKIP }, async () => {
  const o = newOwner('tn'), shared = connect(o, 'tn-mac'), token = await mint(shared, 'clyde')
  await (await chat(bed, o, token)).send('register_agent', profile('clyde', { auto_wake: true, wake_triggers: ['handoff'] }))
  const agentRow = () => sql(`select to_jsonb(a) as r from memory.agent a where owner_id = '${o.id}' and name = 'clyde'`)[0].r as Json, older = agentRow()
  const restore = async (r: Json) => assert.equal((await request('POST', `${memory.url}/api/v1/import`, { headers: bearer(memory.adminToken), body: `${JSON.stringify({ table: 'agent', row: r })}\n`, timeoutMs: 60_000 })).status, 200)
  const now = () => { const r = agentRow(); return [r.auto_wake, r.can_send_wake, r.wake_sender_owner_off] }
  const gone = () => exec(`delete from memory.agent where owner_id = '${o.id}'`)
  gone(), await restore(older)
  assert.deepEqual(now(), [true, true, false], 'with its token there, the flags come back')
  await bed.me(o, 'PATCH', '/me/agents/clyde', { can_send_wake: false })
  const later = agentRow()
  await restore(older)
  assert.deepEqual(now(), [true, false, true], 'an older backup changes nothing on an agent that is there')
  await tokenCall(shared, { bot: 'clyde', action: 'revoke' })
  gone(), await restore(older)
  assert.deepEqual(now(), [false, false, false])
  gone(), await restore(later)
  assert.deepEqual(now(), [false, false, true])
})

test('a slot keeps its bot: another slot can not take the name, and the same one finds it again', { skip: SKIP }, async () => {
  const o = newOwner('to'), shared = connect(o, 'to-mac'), first = await tokenCall(shared, { bot: 'same-name', slot: 'one' })
  assert.deepEqual([first.status, first.data.slot], [201, 'one'])
  assert.deepEqual([(await tokenCall(shared, { bot: 'same-name', slot: 'two' })).data.code, (await tokenCall(shared, { bot: 'same-name', slot: 'one' })).data.code, (await tokenCall(shared, { slot: 'one' })).data.code], ['slot_conflict', 'has_token', 'has_token'])
  assert.equal((await tokenCall(shared, { slot: 'one', action: 'rotate' })).data.bot, 'same-name')
  assert.equal((await tokenCall(shared, { slot: 'two' })).data.code, 'slot_empty')
  await (await chat(bed, o, shared, { slot: 'three', client: 'slotted-app' })).send('register_agent', profile('slotted'))
  assert.equal((await tokenCall(shared, { bot: 'slotted', slot: 'four' })).data.code, 'slot_conflict', 'nor a name an agent registered in another slot')
  assert.equal((await tokenCall(shared, { slot: 'three' })).data.bot, 'slotted')
  assert.equal((await tokenCall(shared, { bot: 'x-bot', slot: 'not a slot' })).status, 400)
  const loose = await mint(shared, 'loose')
  assert.equal((await tokenCall(shared, { bot: 'loose', slot: 'five' })).data.code, 'has_token', 'one made without a slot goes to the first that asks')
  assert.equal((await tokenCall(shared, { bot: 'loose', slot: 'six' })).data.code, 'slot_conflict', 'and to no other after that')
  assert.equal((await bed.call('POST', '/mcp', bearer(loose), { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200, 'asking ends nothing')
  assert.deepEqual([(await tokenCall(shared, { bot: 'loose', slot: 'five', action: 'rotate' })).data.slot, (await bed.call('POST', '/mcp', bearer(loose), { jsonrpc: '2.0', id: 1, method: 'ping' })).status], ['five', 401])
  await (await chat(bed, o, shared, { slot: 'seven', client: 'slotted-app' })).send('register_agent', profile('settled'))
  await mint(shared, 'settled')
  assert.equal((await tokenCall(shared, { bot: 'settled', slot: 'eight' })).data.code, 'slot_conflict', 'nor one whose agent is in another slot')
  assert.equal((await tokenCall(shared, { bot: 'settled', slot: 'seven' })).data.code, 'has_token')
})

test('an agent nicknamed like another never takes what the owner says of the one with that name', { skip: SKIP }, async () => {
  for (const first of ['nickname', 'name']) {
    const o = newOwner(`tp${first[1]}`), shared = connect(o, 'tp-mac'), helper = await chat(bed, o, shared)
    const clyde = async () => { const c = await chat(bed, o, await mint(shared, 'clyde')); return () => c.send('register_agent', profile('clyde')) }
    const nicknamed = async () => assert.ok(!(await helper.send('register_agent', profile('helper', { nickname: 'clyde' }))).error)
    let register = first === 'name' ? await clyde() : null
    await register?.(), await nicknamed()
    const no = await bed.me(o, 'PATCH', '/me/agents/clyde', { can_send_wake: false })
    assert.deepEqual([no.status, no.data.agent.name], [200, 'clyde'], first)
    register ??= await clyde()
    assert.ok(!(await register()).error)
    assert.equal(row(o, 'clyde').can_send_wake, false, first)
    assert.deepEqual(sql(`select name, wake_sender_owner_off as off from memory.agent where owner_id = '${o.id}' order by name`), [{ name: 'clyde', off: true }, { name: 'helper', off: false }])
  }
  const o = newOwner('tq'), c = await chat(bed, o, connect(o, 'tq-mac'))
  await c.send('register_agent', profile('a-helper', { nickname: 'worker' })), await c.send('register_agent', profile('worker')), await c.send('register_agent', profile('b-helper', { nickname: 'buddy' }))
  const named = async (key: string, body: Json) => { const r = await bed.me(o, 'PATCH', `/me/agents/${key}`, body); return r.data.agent?.name ?? r.status }
  assert.equal(await named('worker', { description: 'Changed.' }), 'worker', 'the name comes before a nickname')
  assert.equal(await named('buddy', { description: 'Changed.' }), 'b-helper', 'a nickname still finds its agent')
  assert.equal(await named('buddy', { can_send_wake: false }), 404, 'but not for who may send wakes')
  assert.equal((await bed.me(o, 'PATCH', '/me/agents/clyde', { description: 'No such agent.' })).status, 404)
})
