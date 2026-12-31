import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { bearer, bedFor, idOf, nonce, note, sha256 } from './bed.ts'
import { exec, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

let memory: RealMemory, bed: ReturnType<typeof bedFor>
before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  bed = bedFor(memory)
})
after(async () => {
  await memory?.close()
})

type Reply = { text: string; error: boolean }
type Chat = { id: string; send: (tool: string, args?: Record<string, unknown>) => Promise<Reply> }
type Computer = { token: string; slot: string; name: string }

const ok = (reply: Reply) => (assert.equal(reply.error, false, reply.text), reply.text)
const refused = (reply: Reply, why: RegExp) => {
  assert.equal(reply.error, true, reply.text)
  assert.match(reply.text, why)
}
const claimOf = (id: number) => sql(`select state, claimed_by, claimed_session, claimed_at::text, lease_until::text from memory.quest where id = ${id}`)[0]

function computer(name: string, hooks = 'metadata'): Computer {
  const token = `device-${nonce()}${nonce()}`
  exec(`insert into memory.device (name, token_sha256, hooks) values ('${name}-box', '${sha256(token)}', '${hooks}')`)
  return { token, slot: `slot-${name}`, name }
}

async function hook(on: Computer, event: string, body: Record<string, unknown>) {
  const r = await bed.call('POST', `/hooks/${event}?agent=claude&slot=${on.slot}`, bearer(on.token), { hook_event_name: event, cwd: '/bots/one', ...body })
  assert.equal(r.status, 200, r.text)
}

async function connect(on: Computer): Promise<Chat> {
  const headers = { ...bearer(on.token), 'x-clyde-slot': on.slot }
  const init = await bed.call('POST', '/mcp', headers,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '1' } } })
  assert.equal(init.status, 200, init.text)
  const id = String(init.headers['mcp-session-id'])
  return {
    id,
    send: async (tool, args = {}) => {
      const r = await bed.call('POST', '/mcp', { ...headers, 'mcp-session-id': id }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } })
      assert.equal(r.status, 200, `${tool}: ${r.text}`)
      const { result } = JSON.parse(r.text)
      return { text: result.content[0].text, error: Boolean(result.isError) }
    },
  }
}

const passes = (time: string) => exec(`update memory.mcp_client set created_at = created_at - interval '${time}';
  update memory.event set received_at = received_at - interval '${time}';`)

async function start(on: Computer, app: string, source = 'resume') {
  await hook(on, 'SessionStart', { session_id: app, source })
  return connect(on)
}

async function open(on: Computer, app: string, source = 'resume') {
  passes('1 minute')
  return start(on, app, source)
}

const register = async (chat: Chat, name: string) =>
  ok(await chat.send('register_agent', { name, context: 'work', surface: 'claude-code', description: `${name}, a test agent.` }))

async function recallWithHook(on: Computer, chat: Chat, app: string) {
  const text = ok(await chat.send('recall', { query: 'oolong temperature' }))
  await hook(on, 'PostToolUse', { session_id: app, tool_name: 'mcp__memory__recall', tool_response: text })
}

async function claimed(name: string, hooks = 'metadata') {
  const on = computer(name, hooks), app = randomUUID(), first = await open(on, app, 'startup')
  await register(first, name)
  const text = ok(await first.send('post_quest', { title: `Fix the links ${nonce()}`, brief: 'Old links.', done_when: 'Links work.' }))
  const id = Number(/#(\d+)/.exec(text)![1])
  ok(await first.send('claim_quest', { id }))
  return { on, app, first, id }
}

const takeOver = (chat: Chat, id: number, name: string) => chat.send('abandon_quest', { id, reason: `The other chat is over ${nonce()}.`, for: name })

const finish = async (chat: Chat, id: number) => {
  const entry_id = idOf(ok(await chat.send('remember', note(`links ${nonce()}`))))
  return chat.send('complete_quest', { id, evidence: 'Every link answers 200.', entry_id })
}

test('a chat that reconnects works on its quest, on a computer whose hooks send no tool output', { skip: SKIP }, async () => {
  const { on, app, first, id } = await claimed('back')
  assert.match(ok(await first.send('update_quest', { id, note: 'Halfway.' })), /^Noted on quest/)
  await hook(on, 'SessionEnd', { session_id: app, reason: 'other' })
  const again = await open(on, app)
  await recallWithHook(on, again, app)
  assert.match(ok(await again.send('update_quest', { id, note: 'Going on.' })), /^Noted on quest/)
  ok(await again.send('claim_quest', { id }))
  assert.match(ok(await finish(again, id)), /^Completed quest/)
})

for (const [tool, call] of Object.entries({
  update_quest: (chat: Chat, id: number) => chat.send('update_quest', { id, note: 'Going on.' }),
  'record write': (chat: Chat, id: number) => chat.send('update_quest', { id, note: 'step',
    record: { base: 0, rev: 'draft-1', source: 'turn', activity: 'design', stage: 'plan', risk: 'a dead link', next: 'write it' } }),
  claim_quest: (chat: Chat, id: number) => chat.send('claim_quest', { id }),
  complete_quest: (chat: Chat, id: number) => finish(chat, id),
  abandon_quest: (chat: Chat, id: number) => chat.send('abandon_quest', { id, reason: 'Not now.' }),
})) {
  test(`after a reconnect a first ${tool} works as the claimer's, with nothing called before it`, { skip: SKIP }, async () => {
    const { on, app, id } = await claimed(`direct-${tool.split(/[ _]/)[0]}`)
    const text = ok(await call(await open(on, app), id))
    assert.doesNotMatch(text, /comment/)
  })
}

test('a claim follows its chat through several reconnects, keeps its start, and leaves the old connection behind', { skip: SKIP }, async () => {
  const { on, app, first, id } = await claimed('chain')
  const { claimed_at } = claimOf(id)
  const second = await open(on, app)
  assert.equal(JSON.parse(ok(await second.send('list_quests', { record: id }))).heldHere, true)
  assert.deepEqual([claimOf(id).claimed_session, claimOf(id).claimed_at], [second.id, claimed_at])
  refused(await first.send('claim_quest', { id }), /already claimed by another chain chat/)
  assert.equal(claimOf(id).claimed_session, second.id)
  const third = await open(on, app)
  assert.match(ok(await third.send('update_quest', { id, note: 'Third time.' })), /^Noted on quest/)
})

test('a slow start still counts, whichever of the hook and the session comes first', { skip: SKIP }, async () => {
  const { on, app, id } = await claimed('slow')
  passes('1 minute')
  await hook(on, 'SessionStart', { session_id: app, source: 'resume' })
  passes('1 second')
  const hookFirst = await connect(on)
  ok(await hookFirst.send('claim_quest', { id }))
  passes('1 minute')
  const sessionFirst = await connect(on)
  await hook(on, 'SessionStart', { session_id: app, source: 'resume' })
  assert.match(ok(await sessionFirst.send('update_quest', { id, note: 'Going on.' })), /^Noted on quest/)
})

test('another chat of the same agent is refused, and the call the refusal names lets it take over', { skip: SKIP }, async () => {
  const { on, first, id } = await claimed('twin')
  const other = await open(on, randomUUID(), 'startup')
  const before = claimOf(id)
  const comment = ok(await other.send('update_quest', { id, note: 'Looking in.' }))
  assert.match(comment, /^Added as a comment/)
  for (const reply of [await other.send('claim_quest', { id }), await finish(other, id), { text: comment, error: true }]) {
    refused(reply, new RegExp(`abandon_quest \\{id: ${id}, reason, for: "twin"\\}`))
    assert.doesNotMatch(reply.text, /recall/)
  }
  assert.deepEqual(claimOf(id), before)
  refused(await other.send('abandon_quest', { id, reason: 'Not now.' }), /claimed by another twin chat/)
  refused(await takeOver(first, id, 'twin'), /You already hold quest/)
  ok(await takeOver(other, id, 'twin'))
  assert.equal(claimOf(id).claimed_session, other.id)
  assert.deepEqual(sql(`select kind from memory.quest_note where quest_id = ${id} order by id desc limit 2`), [{ kind: 'claim' }, { kind: 'release' }])
  assert.match(ok(await first.send('update_quest', { id, note: 'Still me?' })), /^Added as a comment/)
  refused(await first.send('claim_quest', { id }), /already claimed by another twin chat/)
  refused(await finish(first, id), /claimed by another twin chat/)
  assert.match(ok(await finish(other, id)), /^Completed quest/)
})

test('two chats of one agent that race for a quest leave it with one of them', { skip: SKIP }, async () => {
  const { on, id } = await claimed('race')
  const one = await open(on, randomUUID(), 'startup'), two = await open(on, randomUUID(), 'startup')
  const taken = await Promise.all([one, two].map((chat) => takeOver(chat, id, 'race')))
  assert.ok(taken.some((reply) => !reply.error), JSON.stringify(taken))
  const notes = await Promise.all([one, two].map((chat) => chat.send('update_quest', { id, note: 'Mine.' })))
  assert.equal(notes.filter((n) => n.text.startsWith('Noted')).length, 1)
})

test('a session counts as a chat only when nothing else opened beside it', { skip: SKIP }, async () => {
  const cases: Record<string, (on: Computer, app: string) => Promise<Chat>> = {
    'no hook ran': async (on) => connect(on),
    'the hook ran over two seconds before': async (on, app) => {
      await hook(on, 'SessionStart', { session_id: app, source: 'resume' })
      passes('2 seconds')
      return connect(on)
    },
    'the hook ran over half a second after': async (on, app) => {
      const chat = await connect(on)
      passes('0.5 seconds')
      await hook(on, 'SessionStart', { session_id: app, source: 'resume' })
      return chat
    },
    'a chat whose id sorts first started': async (on, app) => {
      await hook(on, 'SessionStart', { session_id: `!${randomUUID()}`, source: 'startup' })
      return start(on, app)
    },
    'a chat whose id sorts last started': async (on, app) => {
      await hook(on, 'SessionStart', { session_id: `z${randomUUID()}`, source: 'startup' })
      return start(on, app)
    },
    'two sessions opened': async (on, app) => {
      const chat = await start(on, app)
      await connect(on)
      return chat
    },
    'the context was only compacted': (on, app) => start(on, app, 'compact'),
    'the app names every chat the same': (on) => start(on, 'default'),
    'the hook came from another slot': async (on, app) => {
      await hook({ ...on, slot: 'slot-elsewhere' }, 'SessionStart', { session_id: app, source: 'resume' })
      return connect(on)
    },
  }
  for (const [n, [what, opened]] of Object.entries(cases).entries()) {
    const { on, app, id } = await claimed(`alone-${n}`)
    passes('1 minute')
    const chat = await opened(on, app)
    refused(await chat.send('claim_quest', { id }), /already claimed by another/)
    assert.notEqual(claimOf(id).claimed_session, chat.id, what)
  }
})

test('an open quest has no claim to move, and naming oneself never withdraws it', { skip: SKIP }, async () => {
  const { first, id } = await claimed('opened')
  ok(await first.send('abandon_quest', { id, reason: 'Not now.' }))
  refused(await takeOver(first, id, 'opened'), /is open, so there is no claim to move/)
  assert.equal(claimOf(id).state, 'open')
})

test('two chats an app both calls default stay apart', { skip: SKIP }, async () => {
  const on = computer('default-app'), first = await open(on, 'default', 'startup')
  await register(first, 'default-app')
  const id = Number(/#(\d+)/.exec(ok(await first.send('post_quest', { title: `Links ${nonce()}`, brief: 'Old links.', done_when: 'Links work.' })))![1])
  ok(await first.send('claim_quest', { id }))
  refused(await (await open(on, 'default')).send('claim_quest', { id }), /already claimed by another/)
})

test('a chat reopened after its context was cleared does not take the claim from the chat that went on', { skip: SKIP }, async () => {
  const { on, app, first, id } = await claimed('cleared')
  await hook(on, 'SessionEnd', { session_id: app, reason: 'clear' })
  await hook(on, 'SessionStart', { session_id: randomUUID(), source: 'clear' })
  refused(await (await open(on, app)).send('claim_quest', { id }), /already claimed by another/)
  assert.match(ok(await first.send('update_quest', { id, note: 'Going on.' })), /^Noted on quest/)
})

test('only the same registered agent on the same connection can free a claim', { skip: SKIP }, async () => {
  const { on, app, id } = await claimed('owner-a')
  const stranger = await open({ ...on, slot: 'slot-owner-b' }, app)
  refused(await stranger.send('abandon_quest', { id, reason: 'Mine now.' }), /./)
  await register(stranger, 'owner-b')
  refused(await stranger.send('claim_quest', { id }), /already claimed by owner-a/)
  refused(await stranger.send('abandon_quest', { id, reason: 'Mine now.' }), /Only quest/)
  refused(await takeOver(stranger, id, 'owner-b'), /claimed by owner-a.*Only its claimer can pass it on/)
  const twin = await open(on, randomUUID(), 'startup')
  refused(await twin.send('abandon_quest', { id, reason: 'Take it.', for: 'owner-b' }), /Only its claimer can pass it on/)
  assert.equal(claimOf(id).claimed_by, 'owner-a')
  const elsewhere = computer('owner-a-elsewhere'), far = await open(elsewhere, app)
  await far.send('register_agent', { name: 'owner-a', context: 'work', surface: 'claude-code', description: 'Same name elsewhere.' })
  refused(await takeOver(far, id, 'owner-a'), /./)
  assert.equal(claimOf(id).state, 'claimed')
})

test('neither a reconnect nor a takeover lets an agent verify its own revision', { skip: SKIP }, async () => {
  const REV = 'a'.repeat(39) + '1', { on, app, first, id } = await claimed('author')
  const write = async (chat: Chat, record: object) => {
    const { version: base } = JSON.parse(ok(await chat.send('list_quests', { record: id })))
    return chat.send('update_quest', { id, note: 'step', record: { base, rev: REV, source: 'turn', ...record } })
  }
  ok(await write(first, { activity: 'implement', stage: 'work', risk: 'a dead link', next: 'verify' }))
  const again = await open(on, app)
  refused(await write(again, { activity: 'verify', evidence: 'Run 7.', repo: 'acme/site', paths: ['a.ts'], verify: 'npm test' }), /one agent does one activity/)
  ok(await write(again, { handoff: 'verify' }))
  const other = await open(on, randomUUID(), 'startup')
  ok(await takeOver(other, id, 'author'))
  refused(await write(other, { activity: 'verify', evidence: 'Run 7.', repo: 'acme/site', paths: ['a.ts'], verify: 'npm test' }), /another agent/)
  refused(await finish(other, id), /didn't write the revision/)
  const checker = await open({ ...on, slot: 'slot-checker' }, randomUUID(), 'startup')
  await register(checker, 'checker')
  ok(await other.send('abandon_quest', { id, reason: 'Handed on.' }))
  ok(await checker.send('claim_quest', { id, activity: 'verify' }))
  const said = JSON.parse(ok(await write(checker, { activity: 'verify', evidence: 'Run 8.', repo: 'acme/site', paths: ['a.ts'], verify: 'npm test' })))
  assert.match(String(said.independence), /not proven/)
})

const REVISION = 'b'.repeat(39) + '2'
const PROOF = { evidence: 'Run 7.', repo: 'acme/site', paths: ['src/a.ts'], verify: 'npm test' }
const EVERY_CHECK = [...[...'ACDEGLNPRSTUX'].map((family) => `${family} skip one text fixture only`), 'B01-B02 skip no batches', 'B03 supported run 7', 'B04 supported run 7']
const NOT_B04 = EVERY_CHECK.filter((row) => !row.startsWith('B04'))

async function checking(name: string, activity: 'verify' | 'review' = 'verify') {
  const { on: desk, first: coder, id } = await claimed(`${name}-coder`)
  const on = { ...desk, slot: `slot-${name}` }, app = randomUUID()
  const send = async (chat: Chat, record: object) => {
    const { version: base } = JSON.parse(ok(await chat.send('list_quests', { record: id })))
    return chat.send('update_quest', { id, note: 'step', record: { base, rev: REVISION, source: 'turn', ...record } })
  }
  ok(await send(coder, { activity: 'implement', stage: 'work', risk: 'a dead link', next: 'check it', handoff: activity }))
  ok(await coder.send('abandon_quest', { id, reason: 'Ready to check.' }))
  const first = await open(on, app, 'startup')
  await register(first, name)
  ok(await first.send('claim_quest', { id, activity }))
  const check = (chat: Chat, checks: string[]) => send(chat, { activity, ...PROOF, checks })
  const taken = async () => {
    const chat = await open(on, randomUUID(), 'startup')
    ok(await takeOver(chat, id, name))
    return chat
  }
  return { on, app, id, first, send, check, taken }
}

test('a finished verify is not run again by a chat that took the claim over, which can still complete the quest', { skip: SKIP }, async () => {
  const { id, first, check, taken } = await checking('verified')
  ok(await check(first, EVERY_CHECK))
  await taken()
  const chat = await taken()
  refused(await check(chat, ['B03 supported run 8']), /nothing is left to check/)
  assert.match(ok(await finish(chat, id)), /^Completed quest/)
})

test('a chat that takes over a half-done verify settles what is open and leaves the rest', { skip: SKIP }, async () => {
  const { id, first, send, check, taken } = await checking('halfway')
  ok(await check(first, ['B03 supported run 7', 'P skip no pages']))
  const chat = await taken()
  for (const row of ['B03 supported run 8', 'B03 open look again', 'P01 supported run 8']) refused(await check(chat, [row]), /already has a result/)
  refused(await send(chat, { activity: 'review', ...PROOF }), /one agent does one activity/)
  ok(await check(chat, EVERY_CHECK.filter((row) => !/^(B03|P) /.test(row))))
  assert.match(ok(await finish(chat, id)), /^Completed quest/)
})

test('a chat that reconnects during a verify goes on in the same run', { skip: SKIP }, async () => {
  const { on, app, id, first, check } = await checking('same-run')
  ok(await check(first, NOT_B04))
  const again = await open(on, app)
  ok(await check(again, ['B03 supported run 8']))
  ok(await check(again, ['B04 supported run 8']))
  ok(await check(again, ['B04 supported run 9']))
  assert.match(ok(await finish(again, id)), /^Completed quest/)
})

test('a review is not run again by a chat that took the claim over', { skip: SKIP }, async () => {
  const { first, check, taken } = await checking('reviewed', 'review')
  ok(await check(first, ['B03 supported run 7']))
  refused(await check(await taken(), ['B04 supported run 8']), /it gets one review/)
})

test('moving a claim to oneself is no pass, so an activity another agent left unfinished still needs its handoff', { skip: SKIP }, async () => {
  const { on, id, first, send, check } = await checking('left')
  ok(await check(first, ['B03 supported run 7']))
  ok(await first.send('abandon_quest', { id, reason: 'Out of time.' }))
  const slot = { ...on, slot: 'slot-left-next' }, next = await open(slot, randomUUID(), 'startup')
  await register(next, 'left-next')
  ok(await next.send('claim_quest', { id }))
  const chat = await open(slot, randomUUID(), 'startup')
  ok(await takeOver(chat, id, 'left-next'))
  refused(await send(chat, { activity: 'review', ...PROOF }), /left verify unfinished/)
  ok(await check(chat, ['B04 supported run 8']))
})

test('a chat that is not registered yet hears how to move the claim of the agent it is', { skip: SKIP }, async () => {
  const on = computer('unnamed'), first = await open(on, randomUUID(), 'startup')
  await register(first, 'unnamed')
  const other = await open({ ...on, slot: 'slot-unnamed-other' }, randomUUID(), 'startup')
  const id = Number(/#(\d+)/.exec(ok(await first.send('post_quest', { title: `Links ${nonce()}`, brief: 'Old links.', done_when: 'Links work.' })))![1])
  ok(await first.send('claim_quest', { id }))
  const hint = new RegExp(`call register_agent with that name first\\. Then abandon_quest \\{id: ${id}, reason, for: "unnamed"\\}`)
  assert.match(ok(await other.send('update_quest', { id, note: 'Looking in.' })), hint)
  refused(await finish(other, id), hint)
  await register(other, 'unnamed')
  ok(await takeOver(other, id, 'unnamed'))
  assert.match(ok(await other.send('update_quest', { id, note: 'Mine.' })), /^Noted on quest/)
})

test('a hook that names its own connection is not believed', { skip: SKIP }, async () => {
  const { on, app, id } = await claimed('forged', 'full')
  passes('1 minute')
  await hook({ ...on, slot: 'slot-forger' }, 'SessionStart', { session_id: app, source: 'resume', connection: { principal: `${on.name}-box`, slot: on.slot } })
  refused(await (await connect(on)).send('claim_quest', { id }), /already claimed by another/)
})
