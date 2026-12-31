import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { bearer, idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner } from './cleanup-bed.ts'
import { request } from '../../src/request.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

let memory: RealMemory, bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({})
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

const A = 'a'.repeat(39) + '1', B = 'b'.repeat(39) + '2', C = 'c'.repeat(39) + '3'
const START = { stage: 'work', risk: 'a late reply', next: 'run it' }
const pin = (...paths: string[]) => ({ repo: 'acme/site', paths, verify: 'npm test' })
const SKIPS = [...'ACDEGLNPRSTUX'].map((family) => `${family} skip one text fixture only`)
const PROOF = { evidence: 'Run 7: two sends became one.', ...pin('src/send.ts') }
const RESOLVED = [...SKIPS, 'B01-B02 skip no partial results', 'B03 supported run 7', 'B04 supported run 7']

async function team(tag: string, quest: Record<string, unknown> = {}, owner = newOwner(tag)) {
  const posterChat = await bed.open(owner, { name: `${tag}-poster` })
  const must = async (chat: typeof posterChat, tool: string, args: Record<string, unknown>) => {
    const reply = await chat.send(tool, args)
    assert.ok(!reply.error, `${tool}: ${reply.text}`)
    return reply.text
  }
  const id = Number(/#(\d+)/.exec(await must(posterChat, 'post_quest', { title: 'Send once', brief: 'A retry sends twice.', done_when: 'One send.', ...quest }))![1])
  const agent = async (name: string, token = owner.token) => {
    const chat = await bed.open({ ...owner, token }, { name: `${tag}-${name}` })
    const read = async (more = {}) => JSON.parse(await must(chat, 'list_quests', { record: id, ...more }))
    return {
      chat, read,
      claim: (activity?: string) => chat.send('claim_quest', { id, ...(activity ? { activity } : {}) }),
      write: async (rev: string, record: object) => chat.send('update_quest', { id, note: 'step', record: { base: (await read()).version, rev, source: 'turn', ...record } }),
      giveBack: () => must(chat, 'abandon_quest', { id, reason: 'Handed on.' }),
      finish: async () => {
        const entry_id = idOf(await must(chat, 'remember', { pattern: 'observations', title: `${name} result`, body: 'One send per invite.', evidence: 'Run 7.' }))
        return chat.send('complete_quest', { id, evidence: 'One send in run 7.', entry_id })
      },
    }
  }
  const tie = async (agentChat: { chat: typeof posterChat }, appChat: string) => {
    const recalled = await agentChat.chat.send('recall', { query: 'one send' })
    assert.ok(!recalled.error, recalled.text)
    const hook = await request('POST', `${memory.url}/hooks/PostToolUse?agent=claude`, { headers: bearer(owner.token),
      body: { hook_event_name: 'PostToolUse', session_id: appChat, tool_name: 'mcp__clyde__recall', tool_response: recalled.text } })
    assert.equal(hook.status, 200, hook.text)
  }
  const computer = (box = 'second') => {
    const token = `device-${nonce()}${nonce()}`
    exec(`insert into memory.device (name, token_sha256, owner_id) values ('${tag}-${box}', '${sha256(token)}', '${owner.id}')`)
    return token
  }
  return { id, agent, owner, tie, computer, poster: posterChat }
}
type Agent = Awaited<ReturnType<Awaited<ReturnType<typeof team>>['agent']>>
const ok = (reply: { error: boolean; text: string }) => assert.ok(!reply.error, reply.text)
const refused = (reply: { error: boolean; text: string }, why: RegExp) => {
  assert.equal(reply.error, true, reply.text)
  assert.match(reply.text, why)
}
async function build(coder: Agent) {
  ok(await coder.claim('implement'))
  ok(await coder.write(A, { ...START, activity: 'implement' }))
  ok(await coder.write(B, { from: A, handoff: 'verify' }))
}

test('the coder cannot certify its own revision, and a separate agent can', { skip: SKIP }, async () => {
  const { id, agent } = await team('selfcert'), coder = await agent('coder'), checker = await agent('checker')
  await build(coder)
  refused(await coder.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }), /another agent/)
  refused(await coder.finish(), /didn't write the revision/)
  ok(await coder.chat.send('register_agent', { name: 'selfcert-renamed', context: 'both', surface: 'test', description: 'The same chat.' }))
  assert.equal(sql(`select state from memory.quest where id = ${id}`)[0].state, 'claimed')
  exec(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
  refused(await coder.claim('verify'), /another agent/)
  const claimed = await checker.claim('verify')
  ok(claimed)
  assert.match(claimed.text, /Activity: verify, waiting for an agent\. Can't verify this revision, having written it: selfcert-coder\./)
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  assert.deepEqual([(await checker.read()).readyForReview, (await checker.read()).independence], [true, 'not proven'])
  const done = await checker.finish()
  ok(done)
  assert.match(done.text, /Independence was not proven\./)
})

test('proof from before an edit never closes the quest, proof the edit left alone still counts, and a targeted recheck ends it', { skip: SKIP }, async () => {
  const { id, agent } = await team('stale'), coder = await agent('coder'), checker = await agent('checker'), fixer = await agent('fixer')
  await build(coder)
  await coder.giveBack()
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED.slice(0, -1) }))
  ok(await checker.write(B, { checks: ['B04 contradicted two sends in run 8'], ...pin('src/price.ts'), handoff: 'implement' }))
  await checker.giveBack()
  ok(await fixer.claim('implement'))
  ok(await fixer.write(C, { activity: 'implement', from: B, repo: 'acme/site', changed: ['src/price.ts'], handoff: 'verify' }))
  const now = await fixer.read()
  assert.equal(now.evidence, undefined)
  assert.doesNotMatch(now.coverage.missing, /B03/)
  assert.match(now.coverage.missing, /B04/)
  refused(await fixer.finish(), /current evidence/)
  await fixer.giveBack()
  ok(await checker.claim('verify'))
  refused(await checker.finish(), /current evidence/)
  ok(await checker.write(C, { activity: 'verify', evidence: 'Run 9: one send.', ...pin('src/price.ts'), checks: [...SKIPS, 'B01-B02 skip no partial results', 'B04 supported run 9'] }))
  refused(await checker.write(C, { handoff: 'review' }), /Complete the quest/)
  ok(await checker.finish())
  assert.equal(sql(`select state from memory.quest where id = ${id}`)[0].state, 'done')
})

test('two agents sent for one activity: one gets it, and once it is handed on nobody is sent for it again', { skip: SKIP }, async () => {
  const { id, agent } = await team('twice'), coders = [await agent('one'), await agent('two')]
  const claims = await Promise.all(coders.map((coder) => coder.claim('implement')))
  assert.deepEqual(claims.map((claim) => claim.error).sort(), [false, true])
  const winner = coders[claims.findIndex((claim) => !claim.error)], loser = coders[claims.findIndex((claim) => claim.error)]
  ok(await winner.write(A, { ...START, activity: 'implement' }))
  refused(await loser.write(A, { activity: 'implement' }), /claimed by/)
  ok(await winner.write(B, { from: A, handoff: 'verify' }))
  await winner.giveBack()
  refused(await loser.claim('implement'), /waits for verify/)
  assert.equal(sql(`select state from memory.quest where id = ${id}`)[0].state, 'open')
  assert.equal(sql(`select count(*)::int as n from memory.quest_note where quest_id = ${id} and kind = 'claim'`)[0].n, 1)
  ok(await loser.claim('verify'))
  refused(await loser.write(B, { activity: 'implement' }), /waits for verify/)
})

test('a fresh chat takes over a vanished one from the record alone, and the vanished one cannot write any more', { skip: SKIP }, async () => {
  const { id, agent } = await team('resume'), coder = await agent('coder'), gone = await agent('gone')
  await build(coder)
  await coder.giveBack()
  ok(await gone.claim('verify'))
  ok(await gone.write(B, { activity: 'verify', ...PROOF, stage: 'checking', next: 'race two sends', checks: ['B03 supported run 7'] }))
  exec(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
  const fresh = await agent('fresh')
  refused(await fresh.claim('implement'), /resume-gone left verify unfinished/)
  const claimed = await fresh.claim('verify')
  ok(claimed)
  assert.match(claimed.text, /Clyde record v3.*Activity: verify, begun by resume-gone/)
  const now = await fresh.read()
  assert.deepEqual([now.stage, now.rev, now.next, now.heldHere, now.evidence.text], ['checking', B, 'race two sends', true, PROOF.evidence])
  assert.deepEqual(now.claims[1], { claim: 'B03 supported', repo: 'acme/site', commit: B, paths: ['src/send.ts'], verify: 'npm test' })
  refused(await gone.write(B, { next: 'late result' }), /claimed by resume-fresh/)
  ok(await fresh.write(B, { activity: 'verify', checks: [...SKIPS, 'B01-B02 skip no partial results', 'B04 supported run 8'], ...pin('src/send.ts') }))
  ok(await fresh.finish())
})

test('one session alone can finish, and the quest says it was not independently verified', { skip: SKIP }, async () => {
  const { id, agent } = await team('alone'), only = await agent('only')
  ok(await only.claim())
  ok(await only.write(A, { ...START, activity: 'implement' }))
  ok(await only.write(A, { activity: 'verify', solo: 'no second session on this host', ...PROOF, checks: RESOLVED }))
  assert.equal((await only.read()).independence, 'unverified')
  const done = await only.finish()
  ok(done)
  assert.match(done.text, /not independently verified/)
  const [{ body }] = sql(`select e.body from memory.entry e join memory.quest q on q.history_entry = e.id where q.id = ${id}`)
  assert.match(body, /^Solo work, not independently verified\./)
})

test('a record from before activities, with the coder clearing its own checks, no longer closes its quest', { skip: SKIP }, async () => {
  const { id, agent } = await team('legacy'), lead = await agent('lead')
  ok(await lead.claim())
  const { catalog } = await lead.read()
  const body = JSON.stringify({ catalog, base: 0, rev: 'r1', source: 'turn-1', note: 'step', ...START, evidence: 'Run 7.', checks: [...SKIPS, 'B skip one text fixture only'] })
  exec(`insert into memory.quest_note (owner_id, quest_id, author, kind, body, record_no) select owner_id, id, claimed_by, 'progress', '${body}', 1 from memory.quest where id = ${id}`)
  refused(await lead.finish(), /current evidence/)
  assert.deepEqual([(await lead.read()).version, (await lead.read()).evidence.text], [1, 'Run 7.'])
})

async function reopened(tag: string) {
  const { id, agent, tie } = await team(tag), coder = await agent('coder'), renamed = await agent('renamed')
  await build(coder)
  await coder.giveBack()
  return { id, agent, coder, renamed, tie }
}

test('an app chat that reopens under another name still cannot verify its own code', { skip: SKIP }, async () => {
  const { id, agent, coder, renamed, tie } = await reopened('reopen')
  await tie(coder, 'reopen-app-chat')
  await tie(renamed, 'reopen-app-chat')
  refused(await renamed.claim('verify'), /another agent/)
  assert.equal(sql(`select state from memory.quest where id = ${id}`)[0].state, 'open')
  ok(await renamed.claim())
  refused(await renamed.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }), /another agent/)
  await renamed.giveBack()
  const checker = await agent('checker')
  await tie(checker, 'another-app-chat')
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  ok(await checker.finish())
})

test('results an app chat gave on its own code stop counting once its sessions are known to be one chat', { skip: SKIP }, async () => {
  const { coder, renamed, tie } = await reopened('latetie')
  ok(await renamed.claim('verify'))
  ok(await renamed.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  assert.equal((await renamed.read()).readyForReview, true)
  await tie(coder, 'latetie-app-chat')
  await tie(renamed, 'latetie-app-chat')
  const now = await renamed.read()
  assert.deepEqual([now.readyForReview, now.evidence.counts, now.coverage.accounted], [false, false, 0])
  assert.ok(!JSON.stringify([now, await renamed.read({ after: 0 })]).includes('latetie-app-chat'))
  refused(await renamed.finish(), /didn't write the revision/)
})

async function solo(tag: string, quest: Record<string, unknown> = {}) {
  const { id, agent } = await team(tag, quest), only = await agent('only')
  const first = await only.claim()
  ok(first)
  assert.doesNotMatch(first.text, /not independently verified/)
  ok(await only.write(A, { ...START, activity: 'implement', solo: 'no second session on this host', ...PROOF, checks: RESOLVED }))
  return { id, only }
}

test('the claim reply on a solo record says it was not independently verified', { skip: SKIP }, async () => {
  const { only } = await solo('soloclaim'), again = await only.claim()
  ok(again)
  assert.match(again.text, /Clyde record v1.*Solo work, not independently verified\./)
})

test('the history note of a solo quest starts by saying so, however long the quest text is', { skip: SKIP }, async () => {
  const brief = 'A retry sends twice. '.repeat(23).padEnd(500, 'x'), done_when = 'One send per invite. '.repeat(14).padEnd(300, 'x')
  const { id, only } = await solo('longsolo', { brief, done_when })
  ok(await only.finish())
  const [{ body }] = sql(`select e.body from memory.entry e join memory.quest q on q.history_entry = e.id where q.id = ${id}`)
  assert.match(body, /not independently verified/)
  assert.match(body, /^Solo work, not independently verified\. A retry sends twice\./)
  assert.ok(body.length <= 500)
})

const LONG = { brief: 'A retry sends twice. '.repeat(23).padEnd(500, 'x'), done_when: 'One send per invite. '.repeat(14).padEnd(300, 'x') }
const historyOf = (id: number) => sql(`select e.body from memory.entry e join memory.quest q on q.history_entry = e.id where q.id = ${id}`)[0].body as string

async function verified(tag: string, prepare: (all: Awaited<ReturnType<typeof team>>, coder: Agent) => Promise<Agent>) {
  const all = await team(tag, LONG), coder = await all.agent('coder')
  await build(coder)
  await coder.giveBack()
  const checker = await prepare(all, coder)
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  const { independence } = await checker.read(), claimed = await checker.claim('verify'), done = await checker.finish()
  ok(done)
  return { independence, claimed: claimed.text, done: done.text, note: historyOf(all.id), bodies: sql(`select body from memory.quest_note where quest_id = ${all.id} and record_no is not null`).map((row) => row.body).join() }
}

test('two sessions on one connection can finish, and every place says independence was not proven', { skip: SKIP }, async () => {
  const seen = await verified('oneconn', async ({ agent, tie }, coder) => {
    await tie(coder, 'oneconn-app-chat')
    return agent('checker')
  })
  assert.equal(seen.independence, 'not proven')
  assert.match(seen.claimed, /Independence was not proven\./)
  assert.match(seen.done, /Independence was not proven\./)
  assert.match(seen.note, /^Independence was not proven\. A retry sends twice\./)
})

test('two known app chats, or two computers, are a separate agent, and the record holds neither name nor chat ID', { skip: SKIP }, async () => {
  const chats = await verified('twochats', async ({ agent, tie }, coder) => {
    const checker = await agent('checker')
    await tie(coder, 'twochats-app-one')
    await tie(checker, 'twochats-app-two')
    return checker
  })
  const computers = await verified('twoboxes', async ({ agent, computer }) => agent('checker', computer()))
  for (const seen of [chats, computers]) {
    assert.equal(seen.independence, 'separate agent')
    assert.doesNotMatch(seen.claimed + seen.done + seen.note, /not proven|not independently/)
    assert.match(seen.bodies, /"key":"[0-9a-f]{12}"/)
    assert.doesNotMatch(seen.bodies, /twochats-app|twoboxes-second|twoboxes-box|device-/)
  }
})

test('a record begun on the older release never claims a separate agent when its coder renames the chat', { skip: SKIP }, async () => {
  const { id, agent } = await team('oldrow'), lead = await agent('lead')
  ok(await lead.claim())
  const { catalog } = await lead.read()
  const body = JSON.stringify({ catalog, base: 0, rev: B, source: 'turn-1', note: 'step', ...START })
  exec(`insert into memory.quest_note (owner_id, quest_id, author, device, kind, body, record_no) select owner_id, id, claimed_by, claimed_device, 'progress', '${body}', 1 from memory.quest where id = ${id}`)
  await lead.giveBack()
  refused(await lead.claim('verify'), /wrote or brought in/)
  ok(await lead.chat.send('register_agent', { name: 'oldrow-renamed', context: 'both', surface: 'test', description: 'The same chat.' }))
  ok(await lead.claim('verify'))
  ok(await lead.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  assert.equal((await lead.read()).independence, 'not proven')
  ok(await lead.finish())
  assert.match(historyOf(id), /^Independence was not proven\./)
})

test('verify and review on one revision end after one round each, at the claim too', { skip: SKIP }, async () => {
  const { agent } = await team('rounds'), coder = await agent('coder'), one = await agent('one'), two = await agent('two')
  await build(coder)
  await coder.giveBack()
  ok(await one.claim('verify'))
  ok(await one.write(B, { activity: 'verify', ...PROOF, checks: ['B03 supported run 7'], handoff: 'review' }))
  await one.giveBack()
  refused(await one.claim('verify'), /waits for review/)
  ok(await two.claim('review'))
  refused(await two.write(B, { activity: 'review', ...PROOF, handoff: 'verify' }), /had its one verify/)
  ok(await two.write(B, { activity: 'review', ...PROOF, checks: [...SKIPS, 'B01-B02 skip no partial results', 'B04 supported run 8'] }))
  ok(await two.write(`${B}/run2`, { from: B }))
  assert.equal((await two.read()).coverage.accounted, 266)
  ok(await two.finish())
})

test('an agent following the older prompt is told once what to send, and finishes', { skip: SKIP }, async () => {
  const { agent } = await team('oldprompt'), worker = await agent('worker'), checker = await agent('checker')
  ok(await worker.claim(''))
  const first = await worker.write('r1', START)
  ok(first)
  for (const word of ['activity implement', 'full commit ID', 'handoff verify', 'solo']) assert.ok(JSON.parse(first.text).needs.includes(word), word)
  refused(await worker.write('r1', { evidence: 'Run 1.', checks: SKIPS }), /Send activity: one agent does one/)
  ok(await worker.write(A, { from: 'r1', activity: 'implement', handoff: 'verify' }))
  await worker.giveBack()
  ok(await checker.claim('verify'))
  ok(await checker.write(A, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  ok(await checker.finish())
})

test('a finished verify that is given back is refused to the next agent, and anyone can complete the quest', { skip: SKIP }, async () => {
  const { agent } = await team('gaveback'), coder = await agent('coder'), one = await agent('one'), two = await agent('two')
  await build(coder)
  await coder.giveBack()
  ok(await one.claim('verify'))
  ok(await one.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  await one.giveBack()
  refused(await two.claim('verify'), /nothing is left to check/)
  refused(await two.claim('review'), /nothing is left to check/)
  ok(await two.claim())
  refused(await two.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }), /nothing is left to check/)
  ok(await two.finish())
})

test('a review that recorded results and was given back is refused to the next agent, and verify settles the rest', { skip: SKIP }, async () => {
  const { agent } = await team('gavereview'), coder = await agent('coder'), [one, two, three] = [await agent('one'), await agent('two'), await agent('three')]
  await build(coder)
  await coder.giveBack()
  ok(await one.claim('verify'))
  ok(await one.write(B, { activity: 'verify', ...PROOF, checks: ['B03 supported run 7'], handoff: 'review' }))
  await one.giveBack()
  ok(await two.claim('review'))
  ok(await two.write(B, { activity: 'review', ...PROOF, checks: ['B04 supported run 8'] }))
  await two.giveBack()
  refused(await three.claim('review'), /already reviewed this revision/)
  ok(await three.claim('verify'))
  ok(await three.write(B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B01-B02 skip no partial results'] }))
  ok(await three.finish())
})

test('an agent replaces a verifier that vanished halfway, and what was settled stays settled', { skip: SKIP }, async () => {
  const { id, agent } = await team('halfway'), coder = await agent('coder'), gone = await agent('gone'), next = await agent('next')
  await build(coder)
  await coder.giveBack()
  ok(await gone.claim('verify'))
  ok(await gone.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED.slice(0, -1) }))
  exec(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
  ok(await next.claim('verify'))
  refused(await next.write(B, { activity: 'verify', ...PROOF, checks: ['B03 supported run 8'] }), /covers only what is still open\. B03/)
  ok(await next.write(B, { activity: 'verify', ...PROOF, checks: ['B04 supported run 8'] }))
  ok(await next.finish())
})

test('an agent name gets one verify on a commit, in the same chat or a new one, and still completes the quest', { skip: SKIP }, async () => {
  const { id, agent } = await team('samename'), coder = await agent('coder'), one = await agent('one')
  await build(coder)
  await coder.giveBack()
  ok(await one.claim('verify'))
  ok(await one.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  ok(await one.claim('verify'))
  ok(await one.write(B, { next: 'complete it' }))
  await one.giveBack()
  const again = await agent('one')
  for (const chat of [one, again]) {
    refused(await chat.claim('verify'), /nothing is left to check/)
    ok(await chat.claim())
    refused(await chat.write(B, { activity: 'verify', ...PROOF, checks: ['B03 supported run 8'] }), /nothing is left to check/)
    exec(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
  }
  ok(await again.claim())
  ok(await again.finish())
})

test('an agent name gets one review on a commit, in the same chat or a new one', { skip: SKIP }, async () => {
  const { agent } = await team('samereview'), coder = await agent('coder'), one = await agent('one'), two = await agent('two')
  await build(coder)
  await coder.giveBack()
  ok(await one.claim('verify'))
  ok(await one.write(B, { activity: 'verify', ...PROOF, checks: ['B03 supported run 7'], handoff: 'review' }))
  await one.giveBack()
  ok(await two.claim('review'))
  ok(await two.write(B, { activity: 'review', ...PROOF, checks: ['B04 supported run 8'] }))
  await two.giveBack()
  const again = await agent('two')
  for (const chat of [two, again]) refused(await chat.claim('review'), /already reviewed this revision/)
  ok(await again.claim('verify'))
  ok(await again.write(B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B01-B02 skip no partial results'] }))
  ok(await again.finish())
})

test('an agent whose lease ran out halfway finishes its verify from a new chat', { skip: SKIP }, async () => {
  const { id, agent } = await team('sameback'), coder = await agent('coder'), one = await agent('one')
  await build(coder)
  await coder.giveBack()
  ok(await one.claim('verify'))
  ok(await one.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED.slice(0, -1) }))
  exec(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
  const again = await agent('one')
  ok(await again.claim('verify'))
  refused(await again.write(B, { ...PROOF, checks: ['B03 supported run 8'] }), /covers only what is still open/)
  ok(await again.write(B, { ...PROOF, checks: ['B04 supported run 8'] }))
  ok(await again.finish())
})

const SITE = { context: 'work', project: 'acme/site', computer: 'office', readers: 'builders' }

async function lockedTeam(tag: string) {
  const owner = newOwner(tag)
  exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${owner.id}', 'builders', '["principal:${tag}-box"]', 'human', 'seed')`)
  const all = await team(tag, SITE, owner)
  const outsider = async (name: string) => {
    const agent = await all.agent(name, all.computer(name))
    ok(await agent.chat.send('register_agent', { name: `${tag}-${name}`, context: 'personal', surface: 'test', description: 'Works elsewhere.', projects: ['acme/garden'], strict_projects: true, computer: 'den' }))
    refused(await agent.chat.send('list_quests', { record: all.id }), /No quest/)
    return agent
  }
  const pass = async (from: Agent, to: string) => ok(await from.chat.send('abandon_quest', { id: all.id, reason: 'Yours now.', for: `${tag}-${to}` }))
  return { ...all, outsider, pass }
}
const stateOf = (id: number) => sql(`select state, claimed_by from memory.quest where id = ${id}`)[0]

test('a quest with a record passes from its coder to a named agent of another realm, project, computer and group, which verifies and finishes it', { skip: SKIP }, async () => {
  for (const [tag, record] of [['passplain', {}], ['passhand', { handoff: 'verify' }]] as const) {
    const { id, agent, outsider, pass } = await lockedTeam(tag), coder = await agent('coder'), checker = await outsider('checker')
    ok(await coder.claim('implement'))
    ok(await coder.write(A, { ...START, activity: 'implement' }))
    ok(await coder.write(B, { from: A, ...record }))
    await pass(coder, 'checker')
    refused(await coder.write(B, { next: 'late' }), new RegExp(`claimed by ${tag}-checker`))
    ok(await checker.claim('verify'))
    ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
    const now = await checker.read()
    assert.deepEqual([now.version, now.readyForReview, now.independence, now.authors], [3, true, 'separate agent', [`${tag}-coder`]])
    assert.equal((await checker.read({ after: 0 })).events.length, 3)
    ok(await checker.finish())
    assert.deepEqual(stateOf(id), { state: 'done', claimed_by: `${tag}-checker` })
    assert.match(historyOf(id), new RegExp(`${tag}-checker did it`))
  }
})

test('a finished record passes to a named agent that completes the quest and cannot verify it again', { skip: SKIP }, async () => {
  const { id, agent, outsider, pass } = await lockedTeam('passdone'), coder = await agent('coder'), checker = await agent('checker'), finisher = await outsider('finisher')
  await build(coder)
  await coder.giveBack()
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  await pass(checker, 'finisher')
  for (const activity of ['verify', 'review']) refused(await finisher.claim(activity), /without activity and complete it/)
  ok(await finisher.claim())
  refused(await finisher.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }), /nothing is left to check/)
  const done = await finisher.finish()
  ok(done)
  assert.match(done.text, /Independence was not proven\./)
  assert.match(historyOf(id), /^Independence was not proven\./)
  assert.equal(stateOf(id).state, 'done')
})

test('a failure passes back to its coder and the repair to the verifier, with nothing but the names given', { skip: SKIP }, async () => {
  const { id, agent, outsider, pass } = await lockedTeam('passback'), coder = await agent('coder'), checker = await outsider('checker')
  ok(await coder.claim('implement'))
  ok(await coder.write(B, { ...START, activity: 'implement' }))
  await pass(coder, 'checker')
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B01-B03 skip no partial results', 'B04 contradicted two sends'] }))
  await pass(checker, 'coder')
  refused(await coder.claim('verify'), /wrote or brought in this revision/)
  ok(await coder.claim('implement'))
  refused(await coder.finish(), /current evidence/)
  ok(await coder.write(C, { activity: 'implement', from: B, repo: 'acme/site', changed: ['src/send.ts'] }))
  await pass(coder, 'checker')
  ok(await checker.claim('verify'))
  ok(await checker.write(C, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  assert.equal((await checker.read()).assignment.recheck, true)
  ok(await checker.finish())
  assert.equal(stateOf(id).state, 'done')
})

test('passing a quest on gives nobody a second round, and settled checks stay settled', { skip: SKIP }, async () => {
  const { agent, outsider, pass } = await lockedTeam('passcap'), coder = await agent('coder'), one = await agent('one'), two = await outsider('two')
  await build(coder)
  await pass(coder, 'one')
  ok(await one.claim('verify'))
  ok(await one.write(B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B03 supported run 7'] }))
  await pass(one, 'two')
  ok(await two.claim('verify'))
  refused(await two.write(B, { activity: 'verify', ...PROOF, checks: ['B03 supported run 8'] }), /covers only what is still open/)
  ok(await two.write(B, { activity: 'verify', ...PROOF, checks: ['B04 supported run 8'] }))
  await pass(two, 'one')
  ok(await one.claim('review'))
  ok(await one.write(B, { activity: 'review', ...PROOF, checks: ['B01 supported run 9'] }))
  await pass(one, 'two')
  refused(await two.claim('review'), /already reviewed this revision/)
  ok(await two.claim('verify'))
  ok(await two.write(B, { activity: 'verify', ...PROOF, checks: ['B02 supported run 9'] }))
  await pass(two, 'one')
  for (const activity of ['verify', 'review']) refused(await one.claim(activity), /without activity and complete it/)
  ok(await one.claim())
  ok(await one.finish())
})

test('a quest posted for a named agent, or handed over by message with a record in it, is claimed and finished by that agent', { skip: SKIP }, async () => {
  const { id, agent, outsider, poster } = await lockedTeam('passpost'), coder = await agent('coder'), checker = await outsider('checker')
  await build(coder)
  await coder.giveBack()
  refused(await checker.claim('verify'), /No quest/)
  ok(await poster.send('post_message', { to: 'passpost-checker', about: `quest:${id}`, body: 'Please verify.' }))
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  ok(await checker.finish())

  const posted = await poster.send('post_quest', { title: 'Look again', brief: 'Review the commit.', done_when: 'Reviewed.', ...SITE, for: 'passpost-checker' })
  ok(posted)
  const next = Number(/#(\d+)/.exec(posted.text)![1]), send = checker.chat.send
  ok(await send('claim_quest', { id: next, activity: 'review' }))
  ok(await send('update_quest', { id: next, note: 'step', record: { base: 0, rev: B, source: 'turn', ...START, activity: 'review', ...PROOF, checks: RESOLVED } }))
  const entry_id = idOf((await send('remember', { pattern: 'observations', title: 'second result', body: 'Reviewed once.', evidence: 'Run 9.' })).text)
  ok(await send('complete_quest', { id: next, evidence: 'Reviewed in run 9.', entry_id }))
  assert.equal(stateOf(next).state, 'done')
})

test('a draft that fails its recheck goes on as a new draft, however the quest is given back, and gets finished', { skip: SKIP }, async () => {
  for (const [tag, how] of [['draftfor', 'for'], ['draftback', 'back'], ['draftlapse', 'lapse']]) {
    const { id, agent } = await team(tag), author = await agent('author'), checker = await agent('checker'), read = { evidence: 'Read it.' }
    const hand = async (from: Agent, name: string) => ok(await from.chat.send('abandon_quest', { id, reason: 'Yours now.', for: `${tag}-${name}` }))
    ok(await author.claim('design'))
    ok(await author.write('draft-1', { ...START, activity: 'design', handoff: 'verify' }))
    await hand(author, 'checker')
    ok(await checker.claim('verify'))
    ok(await checker.write('draft-1', { activity: 'verify', ...read, checks: [...SKIPS, 'B04 contradicted misses it'], handoff: 'design' }))
    await hand(checker, 'author')
    ok(await author.write('draft-2', { activity: 'design', from: 'draft-1', handoff: 'verify' }))
    await hand(author, 'checker')
    ok(await checker.write('draft-2', { activity: 'verify', ...read, checks: ['B04 contradicted still misses it'] }))
    if (how === 'for') await hand(checker, 'author')
    else if (how === 'back') await checker.giveBack()
    else exec(`update memory.quest set lease_until = now() - interval '1 second' where id = ${id}`)
    if (how !== 'for') refused(await author.claim('verify'), /Send activity "design" with a new label as rev and from: "draft-2".*claim the quest without activity first/)
    ok(await author.claim('design'))
    refused(await author.write('draft-2', { activity: 'verify', ...read }), /a check still fails.*Send activity "design"/)
    refused(await author.finish(), /current evidence.*Send activity "design" with a new label as rev and from: "draft-2"/)
    ok(await author.write('draft-3', { activity: 'design', from: 'draft-2', handoff: 'verify' }))
    await hand(author, 'checker')
    ok(await checker.claim('verify'))
    ok(await checker.write('draft-3', { activity: 'verify', ...read, checks: RESOLVED }))
    ok(await checker.finish())
    assert.equal(stateOf(id).state, 'done')
  }
})

test('a coder whose verify comes back unused is told what works, and it does', { skip: SKIP }, async () => {
  const { id, agent } = await team('unused'), coder = await agent('coder'), checker = await agent('checker')
  await build(coder)
  ok(await coder.chat.send('abandon_quest', { id, reason: 'Please verify.', for: 'unused-checker' }))
  ok(await checker.claim('verify'))
  ok(await checker.chat.send('abandon_quest', { id, reason: 'It needs a fix first.', for: 'unused-coder' }))
  refused(await coder.claim('implement'), /Alone, send activity "implement" and solo.*claim the quest without activity first/)
  ok(await coder.claim())
  refused(await coder.write(C, { activity: 'implement', from: B }), /abandon_quest \{id, reason, for: "<agent>"\}.*Alone, send activity "implement" and solo/)
  ok(await coder.write(C, { activity: 'implement', from: B, solo: 'the checker passed it back', handoff: 'verify' }))
  ok(await coder.chat.send('abandon_quest', { id, reason: 'Fixed.', for: 'unused-checker' }))
  ok(await checker.claim('verify'))
  ok(await checker.write(C, { activity: 'verify', ...PROOF, checks: RESOLVED }))
  ok(await checker.finish())
})

test('the writer of an earlier draft can finish the quest after another agent renames it, and every place says independence was not proven', { skip: SKIP }, async () => {
  for (const [tag, last] of [['renamed', 'author'], ['renamedapart', 'reader']]) {
    const { id, agent, computer } = await team(tag, LONG), read = { evidence: 'Read it.' }
    const people: Record<string, Agent> = {}
    for (const name of ['author', 'checker', 'other', 'reader']) people[name] = await agent(name, computer(name))
    const { author, checker, other } = people
    const hand = async (from: Agent, name: string) => ok(await from.chat.send('abandon_quest', { id, reason: 'Yours now.', for: `${tag}-${name}` }))
    ok(await author.claim('design'))
    ok(await author.write('draft-1', { ...START, activity: 'design', handoff: 'verify' }))
    await hand(author, 'checker')
    ok(await checker.write('draft-1', { activity: 'verify', ...read, checks: ['B04 contradicted misses it'], handoff: 'design' }))
    await hand(checker, 'author')
    ok(await author.write('draft-2', { activity: 'design', from: 'draft-1', handoff: 'verify' }))
    await hand(author, 'checker')
    ok(await checker.write('draft-2', { activity: 'verify', ...read, checks: ['B04 contradicted misses it'] }))
    await hand(checker, 'other')
    ok(await other.write('draft-3', { activity: 'design', from: 'draft-2', handoff: 'verify' }))
    await hand(other, last)
    const claimed = await people[last].claim('verify')
    ok(claimed)
    assert.match(claimed.text, new RegExp(`having written it: ${tag}-other\\.`))
    ok(await people[last].write('draft-3', { activity: 'verify', ...read, checks: RESOLVED }))
    const now = await people[last].read(), done = await people[last].finish()
    ok(done)
    assert.deepEqual([now.authors, now.earlierDrafters], [[`${tag}-other`, `${tag}-author`], [`${tag}-author`]])
    assert.equal(now.independence, last === 'author' ? 'not proven' : 'separate agent')
    assert.equal(/Independence was not proven\./.test(done.text), last === 'author')
    assert.equal(/^Independence was not proven\./.test(historyOf(id)), last === 'author')
  }
})
