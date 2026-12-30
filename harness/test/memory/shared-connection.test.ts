/**
 * Tier 3: Clyde #129 — one Clyde connection for every bot.
 * Tests shared connections (un-slotted and per-bot slotted via X-Clyde-Slot / ?slot=),
 * non-guessing unregistered intersection read ceilings, non-reserved client name collisions,
 * quest claim isolation, stateless OAuth calls, hook board/cursor/repo-sync isolation,
 * concurrent registration races, sibling-preserving delete trigger, rollback coexistence,
 * and export/import round-trip against real Postgres and the real memory Edge Function.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, bedFor, countOf, idOf, marker, nonce, note } from './bed.ts'
import { SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedFor>
const BACKUP = `backup-q129-${randomBytes(6).toString('hex')}`

before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  bed = bedFor(memory)
  sql(`insert into memory.setting (name, value) values ('backup_token_sha256', '${sha(BACKUP)}') on conflict (name) do update set value = excluded.value`)
})

after(async () => {
  await memory?.close()
})

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => bed.call(method, path, headers, body)
const admin = (method: string, path: string, body?: unknown) =>
  request(method, `${memory.url}/api/v1${path}`, { headers: bearer(memory.adminToken), body, timeoutMs: 30_000 })

const NUDGE = /^memory: you haven't registered yet\. Call register_agent \{name, context, surface, description\}/
const UI = 'io.modelcontextprotocol/ui'
const MIME = 'text/html;profile=mcp-app'
const KEY = 'clyde/card'

function newDevice(name: string): string {
  const token = `device-q129-${randomBytes(8).toString('hex')}`
  sql(`insert into memory.device (name, token_sha256) values ('${name}', '${sha(token)}') on conflict do nothing`)
  return token
}

function oauthToken(clientId: string): string {
  const ownerEmail = sql('select email from memory.allowed_email')[0].email as string
  return jwt({ sub: 'user-q129', email: ownerEmail, client_id: clientId, jti: randomUUID() })
}

type Reply = { text: string; blocks: string[]; error: boolean; status: number; raw: any }

async function open(
  token: string,
  client: string | null,
  opts: { slot?: string; ui?: boolean } = {},
) {
  const params: Record<string, unknown> = { protocolVersion: '2025-06-18' }
  if (client !== null) params.clientInfo = { name: client, version: '1' }
  if (opts.ui) params.capabilities = { extensions: { [UI]: { mimeTypes: [MIME] } } }
  const initHeaders: Record<string, string> = { ...bearer(token), ...(opts.slot ? { 'x-clyde-slot': opts.slot } : {}) }
  const init = await call('POST', '/mcp', initHeaders, { jsonrpc: '2.0', id: 1, method: 'initialize', params })
  assert.equal(init.status, 200, init.text)
  const id = String(init.headers['mcp-session-id'])
  const send = async (
    name: string,
    args: Record<string, unknown> = {},
    as: { session?: string | null; token?: string; slot?: string; ui?: boolean } = {},
  ): Promise<Reply> => {
    const headers: Record<string, string> = { ...bearer(as.token ?? token) }
    const session = as.session === undefined ? id : as.session
    if (session) headers['mcp-session-id'] = session
    if (as.slot) headers['x-clyde-slot'] = as.slot
    const r = await call('POST', '/mcp', headers, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args, ...(as.ui ? { _meta: { 'io.modelcontextprotocol/clientCapabilities': { extensions: { [UI]: { mimeTypes: [MIME] } } } } } : {}) } })
    assert.equal(r.status, 200, `${name}: ${r.text}`)
    const parsed = JSON.parse(r.text)
    const res = parsed.result
    return { text: res.content[0].text, blocks: res.content.map((c: any) => c.text), error: Boolean(res.isError), status: r.status, raw: res }
  }
  return { id, send }
}

async function registerBot(
  token: string,
  client: string | null,
  profile: { name: string; context?: string; surface?: string; description?: string; projects?: string[]; computer?: string; strict_projects?: boolean; type?: string },
  opts: { slot?: string; ui?: boolean } = {},
) {
  const s = await open(token, client, opts)
  const r = await s.send('register_agent', {
    context: 'work',
    surface: client ?? 'claude-code',
    description: `${profile.name} test bot.`,
    ...profile,
  })
  assert.equal(r.error, false, r.text)
  return s
}

const agentOf = (session: string) => sql(`select agent from memory.mcp_client where session_id = '${session}'`)[0]?.agent ?? null
const questIdOf = (text: string) => Number(/#(\d+)/.exec(text)![1])

// Defect #1: On an un-slotted shared connection, registering a second agent previously overwrote agent_binding.agent so
// every new session silently inherited the second bot's identity. Both A->B and B->A orders must stop guessing.
test('Q129-1: un-slotted shared connection never guesses after a second bot registers (A->B and B->A)', { skip: SKIP }, async () => {
  for (const order of [['alpha', 'beta'], ['beta', 'alpha']] as const) {
    const dev = `q129-unslot-${order.join('-')}-${nonce()}`
    const tok = newDevice(dev)
    const [first, second] = order.map((n) => `q129-${n}-${nonce()}`)

    const s1 = await registerBot(tok, 'claude-code', { name: first, context: 'work' })
    // Single-agent connection still auto-binds with zero prompt.
    const singleReconnect = await open(tok, 'claude-code')
    assert.equal(agentOf(singleReconnect.id), first, 'single agent auto-binds')
    assert.equal((await singleReconnect.send('recall', { query: 'oolong' })).blocks.length, 1)

    // Second bot registers on the same connection + app from a different session.
    const s2 = await registerBot(tok, 'claude-code', { name: second, context: 'home' })
    assert.equal(agentOf(s1.id), first, 'existing session 1 keeps first bot name')
    assert.equal(agentOf(s2.id), second, 'session 2 has second bot name')

    // New un-slotted session MUST NOT guess either bot.
    const s3 = await open(tok, 'claude-code')
    assert.equal(agentOf(s3.id), null, 'shared connection new session starts unregistered')
    const w3 = await s3.send('remember', note(`unslot-unreg ${nonce()}`))
    assert.equal(w3.error, false, w3.text)
    assert.equal(w3.blocks.length, 2, 'shared unregistered session hears NUDGE')
    assert.match(w3.blocks[1], NUDGE)
    const prov3 = sql(`select agent from memory.entry_provenance where entry_id = '${idOf(w3.text)}'`)[0]?.agent
    assert.notEqual(prov3, first, 'must not write under first bot name')
    assert.notEqual(prov3, second, 'must not write under second bot name')

    // Meanwhile s1 and s2 still write and message under their own names.
    const w1 = await s1.send('remember', note(`unslot-s1 ${nonce()}`))
    const w2 = await s2.send('remember', note(`unslot-s2 ${nonce()}`))
    assert.equal(sql(`select agent from memory.entry_provenance where entry_id = '${idOf(w1.text)}'`)[0].agent, first)
    assert.equal(sql(`select agent from memory.entry_provenance where entry_id = '${idOf(w2.text)}'`)[0].agent, second)
  }
})

// Defect #2: Two bots sharing one device token & app (including non-reserved client name 'antigravity') with distinct
// X-Clyde-Slot headers must each register once in either order and keep their own identity across new chats & reconnects.
test('Q129-2: slotted bots register once in any order and keep identity across interleaved sessions, reconnects, and in-slot rename', { skip: SKIP }, async () => {
  for (const order of [['a', 'b'], ['b', 'a']] as const) {
    const dev = `q129-slot-${order.join('')}-${nonce()}`
    const tok = newDevice(dev)
    const slotA = `orca-bot-${sha(`${dev}-a`).slice(0, 16)}`
    const slotB = `orca-bot-${sha(`${dev}-b`).slice(0, 16)}`
    const nameA = `q129-sa-${nonce()}`
    const nameB = `q129-sb-${nonce()}`

    const [firstSlot, firstName, secondSlot, secondName] = order[0] === 'a'
      ? [slotA, nameA, slotB, nameB]
      : [slotB, nameB, slotA, nameA]

    const sFirst = await registerBot(tok, 'antigravity', { name: firstName, context: 'work' }, { slot: firstSlot })
    // Second bot connects BEFORE registering: MUST NOT inherit first bot's name.
    const sSecondUnreg = await open(tok, 'antigravity', { slot: secondSlot })
    assert.equal(agentOf(sSecondUnreg.id), null, 'unregistered second slot must never inherit first bot')
    assert.equal((await sSecondUnreg.send('recall', { query: 'oolong' })).blocks.length, 2, 'unregistered second slot hears NUDGE')

    // Second bot registers once in its own slot.
    const reg2 = await sSecondUnreg.send('register_agent', { name: secondName, context: 'home', surface: 'antigravity', description: 'Second bot.' })
    assert.equal(reg2.error, false, reg2.text)

    // Interleaved reconnects / new chats keep each bot's own name with zero re-registration.
    const reconnectFirst = await open(tok, 'antigravity', { slot: firstSlot })
    const reconnectSecond = await open(tok, 'antigravity', { slot: secondSlot })
    assert.equal(agentOf(reconnectFirst.id), firstName)
    assert.equal(agentOf(reconnectSecond.id), secondName)

    const w1 = await reconnectFirst.send('remember', note(`slot-w1 ${nonce()}`))
    const w2 = await reconnectSecond.send('remember', note(`slot-w2 ${nonce()}`))
    assert.equal(w1.blocks.length, 1, 'reconnected first bot has no NUDGE')
    assert.equal(w2.blocks.length, 1, 'reconnected second bot has no NUDGE')
    assert.equal(sql(`select agent from memory.entry_provenance where entry_id = '${idOf(w1.text)}'`)[0].agent, firstName)
    assert.equal(sql(`select agent from memory.entry_provenance where entry_id = '${idOf(w2.text)}'`)[0].agent, secondName)

    // Cross-bot messages keep exact sender and deliver only to target bot.
    const msgAB = `hello-from-first-${nonce()}`
    const msgBA = `hello-from-second-${nonce()}`
    assert.match((await reconnectFirst.send('post_message', { to: secondName, body: msgAB })).text, /^Posted message/)
    assert.match((await reconnectSecond.send('post_message', { to: firstName, body: msgBA })).text, /^Posted message/)
    assert.equal(sql(`select sender from memory.message where body = '${msgAB}'`)[0].sender, firstName)
    assert.equal(sql(`select sender from memory.message where body = '${msgBA}'`)[0].sender, secondName)

    const inboxFirst = (await reconnectFirst.send('check_messages', {})).text
    const inboxSecond = (await reconnectSecond.send('check_messages', {})).text
    assert.ok(inboxFirst.includes(msgBA) && !inboxFirst.includes(msgAB), `first inbox: ${inboxFirst}`)
    assert.ok(inboxSecond.includes(msgAB) && !inboxSecond.includes(msgBA), `second inbox: ${inboxSecond}`)

    // Same-session in-slot rename preserves auto-binding for that slot without breaking sibling slot.
    const renamed = `${firstName}-r`
    const rn = await sFirst.send('register_agent', { name: renamed, context: 'work', surface: 'antigravity', description: 'Renamed.' })
    assert.equal(rn.error, false, rn.text)
    const afterRenameFirst = await open(tok, 'antigravity', { slot: firstSlot })
    const afterRenameSecond = await open(tok, 'antigravity', { slot: secondSlot })
    assert.equal(agentOf(afterRenameFirst.id), renamed, 'in-slot same-session rename auto-binds to renamed agent')
    assert.equal(agentOf(afterRenameSecond.id), secondName, 'sibling slot unaffected by in-slot rename')
  }
})

// Defect #3: Non-reserved client name collision ('engineer' / 'antigravity') on shared unregistered calls & stateless calls
// must never hijack Bot A's quest claim, inbox, @author notes, or access_group apply.
test('Q129-3: quest claim isolation & non-reserved client name collision on shared connection', { skip: SKIP }, async () => {
  const dev = `q129-claim-${nonce()}`
  const tok = newDevice(dev)
  const clientName = `eng-${nonce()}` // Non-reserved client name matching Bot A's registered agent name!
  const botA = clientName
  const botB = `eng-b-${nonce()}`
  const slotA = `orca-bot-${sha(`${dev}-a`).slice(0, 16)}`
  const slotB = `orca-bot-${sha(`${dev}-b`).slice(0, 16)}`

  const sA = await registerBot(tok, clientName, { name: botA, context: 'work' }, { slot: slotA })
  const sB = await registerBot(tok, clientName, { name: botB, context: 'work' }, { slot: slotB })

  // Bot A writes an @author restricted note and receives a private message.
  const secretWord = marker()
  const privNote = await sA.send('remember', note(`author-secret ${nonce()}`, { body: `Secret ${secretWord}.`, readers: '@author' }))
  assert.equal(privNote.error, false, privNote.text)
  const privEntryId = idOf(privNote.text)

  const privMsg = `private-for-a-${nonce()}`
  assert.match((await sB.send('post_message', { to: botA, body: privMsg })).text, /^Posted message/)

  // Bot A posts and claims a quest.
  const posted = await sA.send('post_quest', { title: `Quest owned by ${botA}`, brief: 'Do work.', done_when: 'Verified.', context: 'work' })
  assert.equal(posted.error, false, posted.text)
  const qid = questIdOf(posted.text)
  const claimed = await sA.send('claim_quest', { id: qid })
  assert.equal(claimed.error, false, claimed.text)

  // Unregistered un-slotted session on the same (dev, clientName) whose clientName === botA!
  const unreg = await open(tok, clientName)
  assert.equal(agentOf(unreg.id), null)

  // 1. Cannot read Bot A's @author note or declassify it via access_group apply.
  const gotPriv = await unreg.send('get_entry', { id: privEntryId })
  assert.ok(!gotPriv.text.includes(secretWord), `unregistered shared session read @author entry: ${gotPriv.text}`)
  const declass = await unreg.send('access_group', { action: 'apply', name: 'open', entries: [privEntryId] })
  assert.equal(declass.error, true, `shared unregistered must not apply access_group: ${declass.text}`)
  assert.equal(sql(`select readers from memory.entry where id = '${privEntryId}'`)[0].readers, '@author')

  // 2. Cannot drain Bot A's inbox (neither inbox nor sent crashes/leaks), cannot claim quests, cannot write @author notes.
  const unregInbox = await unreg.send('check_messages', {})
  assert.ok(!unregInbox.text.includes(privMsg), `unregistered shared session drained Bot A inbox: ${unregInbox.text}`)
  const unregSent = await unreg.send('check_messages', { sent: true })
  assert.equal(unregSent.error, false, unregSent.text)
  const openQid = questIdOf((await sA.send('post_quest', { title: `Unclaimable ${nonce()}`, brief: 'Work.', done_when: 'Done.', context: 'work' })).text)
  const unregClaim = await unreg.send('claim_quest', { id: openQid })
  assert.equal(unregClaim.error, true, `sharedUnregistered must not zombie-lock a quest: ${unregClaim.text}`)
  const unregAuthorNote = await unreg.send('remember', note(`unreg-author ${nonce()}`, { readers: '@author' }))
  assert.equal(unregAuthorNote.error, true, `sharedUnregistered must not write locked-out @author note: ${unregAuthorNote.text}`)

  // 2b. Impersonation via a different/brand-new clientInfo.name matching Bot A's registered name on the same device!
  const devImp = `q129-imp-${nonce()}`
  const tokImp = newDevice(devImp)
  const victimName = `q129-victim-${nonce()}`
  const victimSess = await registerBot(tokImp, 'claude-code', { name: victimName, context: 'work', strict_projects: true, projects: ['acme/alpha'] })
  const victimSecret = marker()
  const victimEntry = idOf((await victimSess.send('remember', note(`victim-priv ${nonce()}`, { body: `V ${victimSecret}`, readers: '@author' }))).text)
  const impSess = await open(tokImp, victimName) // clientInfo.name === victimName (different client from claude-code!)
  assert.ok(!(await impSess.send('get_entry', { id: victimEntry })).text.includes(victimSecret), 'clientInfo.name impersonation must not read victim @author note')
  assert.equal((await impSess.send('access_group', { action: 'apply', name: 'open', entries: [victimEntry] })).error, true, 'impersonator must not declassify victim note')
  assert.equal((await impSess.send('claim_quest', { id: openQid })).error, true, 'impersonator must not claim quests')

  // 3. Neither Bot B, nor unreg session, nor stateless device call (session: null) can steal/complete/abandon Bot A's claim.
  const prodEntry = idOf((await sB.send('remember', note(`prod-b ${nonce()}`))).text)
  for (const [label, fn] of [
    ['botB', (t: string, a: Record<string, unknown>) => sB.send(t, a)],
    ['unreg-session', (t: string, a: Record<string, unknown>) => unreg.send(t, a)],
    ['stateless-device', (t: string, a: Record<string, unknown>) => unreg.send(t, a, { session: null })],
  ] as const) {
    const upd = await fn('update_quest', { id: qid, note: `note from ${label}` })
    assert.equal(upd.error, false, `${label} update: ${upd.text}`)
    assert.match(upd.text, /Added as a comment/, `${label} must only comment, never renew/progress: ${upd.text}`)
    const comp = await fn('complete_quest', { id: qid, evidence: 'hijack', entry_id: prodEntry })
    assert.equal(comp.error, true, `${label} must not complete Bot A's quest: ${comp.text}`)
    const ab = await fn('abandon_quest', { id: qid, reason: 'hijack' })
    assert.equal(ab.error, true, `${label} must not abandon Bot A's quest: ${ab.text}`)
  }

  // Verify SQL state: still claimed by Bot A, private message still waiting for Bot A!
  const [qRow] = sql(`select state, claimed_by from memory.quest where id = ${qid}`)
  assert.equal(qRow.state, 'claimed')
  assert.equal(qRow.claimed_by, botA)
  assert.ok((await sA.send('check_messages', {})).text.includes(privMsg), 'Bot A inbox message still undelivered to Bot A')

  // Bot A completes its own quest cleanly.
  const doneEntry = idOf((await sA.send('remember', note(`done-a ${nonce()}`))).text)
  const done = await sA.send('complete_quest', { id: qid, evidence: 'Bot A verified.', entry_id: doneEntry })
  assert.equal(done.error, false, done.text)
  assert.equal(sql(`select state, claimed_by from memory.quest where id = ${qid}`)[0].state, 'done')
})

// Defect #4: Stateless OAuth calls (session = null) must keep working for 1-agent OAuth connections,
// but NEVER guess on 2-agent OAuth connections, and register_agent cards must still show the just-registered badge.
test('Q129-4: stateless OAuth resolves 1-agent cleanly and fails closed on 2-agent shared OAuth', { skip: SKIP }, async () => {
  // 1-agent OAuth keeps working on stateless calls.
  const singleCid = `q129-oauth-one-${nonce()}`
  const singleTok = oauthToken(singleCid)
  const singleName = `q129-oa1-${nonce()}`
  await registerBot(singleTok, 'claude.ai', { name: singleName, context: 'work' })
  const singleSession = await open(singleTok, 'claude.ai')
  const singleStateless = await singleSession.send('remember', note(`oa-single ${nonce()}`), { session: null })
  assert.equal(singleStateless.error, false, singleStateless.text)
  assert.equal(singleStateless.blocks.length, 1, '1-agent stateless OAuth has no NUDGE')
  assert.equal(sql(`select agent from memory.entry_provenance where entry_id = '${idOf(singleStateless.text)}'`)[0].agent, singleName)

  // 1-agent slotted OAuth: stateless call with a DIFFERENT slot or malformed slot must NOT bind to that agent!
  const slotOauthCid = `q129-oauth-slot-${nonce()}`
  const slotOauthTok = oauthToken(slotOauthCid)
  const slotOauthName = `q129-oas-${nonce()}`
  await registerBot(slotOauthTok, 'claude.ai', { name: slotOauthName, context: 'work' }, { slot: 'orca-bot-1111111111111111' })
  const slotOauthProbe = await open(slotOauthTok, 'claude.ai', { slot: 'orca-bot-2222222222222222' })
  const wrongSlotStateless = await slotOauthProbe.send('remember', note(`oa-wrong-slot ${nonce()}`), { session: null, slot: 'orca-bot-2222222222222222' })
  assert.equal(wrongSlotStateless.blocks.length, 2, 'stateless OAuth with mismatched slot must not bind to single slotted bot')
  assert.notEqual(sql(`select agent from memory.entry_provenance where entry_id = '${idOf(wrongSlotStateless.text)}'`)[0].agent, slotOauthName)

  // 2-agent shared OAuth: Bot A (work) + Bot B (home).
  const sharedCid = `q129-oauth-two-${nonce()}`
  const sharedTok = oauthToken(sharedCid)
  const oaA = `q129-oaa-${nonce()}`
  const oaB = `q129-oab-${nonce()}`
  const sA = await registerBot(sharedTok, 'claude.ai', { name: oaA, context: 'work', strict_projects: true, projects: ['acme/one'] })
  const sB = await registerBot(sharedTok, 'claude.ai', { name: oaB, context: 'home', strict_projects: true, projects: ['home/two'] })

  // Seed work note (readable by A, not B) and quest claimed by A.
  const workSecret = marker()
  const workNote = idOf((await sA.send('remember', note(`oa-work ${nonce()}`, { body: `Work ${workSecret}.`, context: 'work', transferability: 'context' }))).text)
  const qid = questIdOf((await sA.send('post_quest', { title: `OA Quest ${nonce()}`, brief: 'Work.', done_when: 'Done.', context: 'work' })).text)
  assert.equal((await sA.send('claim_quest', { id: qid })).error, false)

  // Stateless OAuth call (session = null): MUST NOT guess oaA or oaB, MUST get NUDGE, MUST enforce intersection ceiling, MUST NOT touch A's claim.
  const statelessWrite = await sB.send('remember', note(`oa-stateless ${nonce()}`), { session: null })
  assert.equal(statelessWrite.error, false, statelessWrite.text)
  assert.equal(statelessWrite.blocks.length, 2, 'shared stateless OAuth gets NUDGE')
  assert.match(statelessWrite.blocks[1], NUDGE)
  const prov = sql(`select agent from memory.entry_provenance where entry_id = '${idOf(statelessWrite.text)}'`)[0].agent
  assert.notEqual(prov, oaA)
  assert.notEqual(prov, oaB)

  const readWork = await sB.send('get_entry', { id: workNote }, { session: null })
  assert.ok(!readWork.text.includes(workSecret), `shared stateless OAuth bypassed realm intersection: ${readWork.text}`)

  const steal = await sB.send('complete_quest', { id: qid, evidence: 'steal', entry_id: idOf(statelessWrite.text) }, { session: null })
  assert.equal(steal.error, true, `shared stateless OAuth must not complete A's quest: ${steal.text}`)

  // Card badge on stateless register_agent shows registered: true for the just-registered agent. The call says itself that it draws cards:
  // one that doesn't gets none, though the app's newest chat draws them (approvals.ts gives buttons to cards).
  const uiSession = await open(sharedTok, 'claude.ai', { ui: true })
  const oaC = `q129-oac-${nonce()}`
  const regCard = await uiSession.send('register_agent', { name: oaC, context: 'work', surface: 'claude.ai', description: 'Stateless card bot.' }, { session: null, ui: true })
  assert.equal(regCard.error, false, regCard.text)
  assert.equal(regCard.raw._meta?.[KEY]?.badge?.name, oaC, `card badge: ${JSON.stringify(regCard.raw._meta?.[KEY]?.badge)}`)
  assert.equal(regCard.raw._meta?.[KEY]?.badge?.registered, true)
  const silent = await uiSession.send('recall', { query: 'oolong' }, { session: null })
  assert.equal(silent.error, false, silent.text)
  assert.equal(silent.raw._meta, undefined, 'no card from another chat')
})

// Defect #5: Strict intersection read ceiling on shared unregistered callers + unknown/forged X-Clyde-Slot
// must block cross-realm, strict_projects (including sessionRepo fallback), computer (including principal fallback),
// access_group readers, and quest artifact/entry citation probes.
test('Q129-5: strict intersection read ceiling blocks forged/unknown slots, computer/sessionRepo fallbacks, and quest citation probes', { skip: SKIP }, async () => {
  const dev = `q129-ceil-${nonce()}`
  const tok = newDevice(dev)
  const slotA = `orca-bot-${sha(`${dev}-a`).slice(0, 16)}`
  const slotB = `orca-bot-${sha(`${dev}-b`).slice(0, 16)}`
  const botA = `q129-ca-${nonce()}`
  const botB = `q129-cb-${nonce()}`

  const sA = await registerBot(tok, 'claude-code', {
    name: botA, context: 'work', strict_projects: true, projects: ['acme/alpha'], computer: 'mac-a',
  }, { slot: slotA })

  // Seed entries that Bot A's walls restrict BEFORE Bot B even registers (tests 1-bot forged-slot attack!).
  const mWork = marker(), mProj = marker(), mCompA = marker(), mCompDev = marker(), mGroup = marker(), mOpen = marker()
  const eWork = idOf((await sA.send('remember', note(`ceil-work ${nonce()}`, { body: `W ${mWork}`, context: 'work', transferability: 'context' }))).text)
  const eProj = idOf((await sA.send('remember', note(`ceil-proj ${nonce()}`, { body: `P ${mProj}`, context: 'work', transferability: 'project', project_slug: 'acme/alpha' }))).text)
  const eCompA = idOf((await sA.send('remember', note(`ceil-ca ${nonce()}`, { body: `CA ${mCompA}`, context: 'work', transferability: 'computer', computer: 'mac-a' }))).text)
  // Entry tagged with computer = principal (dev) that NEITHER mac-a nor mac-b may read.
  const eCompDev = idOf((await sA.send('remember', note(`ceil-cdev ${nonce()}`, { body: `CD ${mCompDev}`, context: 'general', transferability: 'computer', computer: dev }))).text)
  // Access group mentioning agent:claude (unregistered claude-code client family, using core/access.ts string selector format!).
  const grpName = `q129-grp-${nonce()}`
  sql(`insert into memory.access_group (name, members, decided_by, topic_tags, reason, created_by)
    values ('${grpName}', '["agent:claude","agent:${botA}"]'::jsonb, 'human', '{}', 'test group', '${botA}')`)
  const eGroup = idOf((await sA.send('remember', note(`ceil-grp ${nonce()}`, { body: `G ${mGroup}`, readers: grpName }))).text)
  // Blob attached to work-only entry to test post_quest artifact citation probe.
  const blobWrote = await sA.send('remember', note(`ceil-blob ${nonce()}`, {
    body: `B ${mWork}`, context: 'work', transferability: 'context',
    artifacts: [{ name: 'secret.md', kind: 'document', text: `secret-blob-${mWork}` }],
  }))
  assert.equal(blobWrote.error, false, blobWrote.text)
  const blobSha = (/Blob secret\.md: ([0-9a-f]{64})/.exec(blobWrote.text) ?? assert.fail(blobWrote.text))[1]
  const eOpen = idOf((await sA.send('remember', note(`ceil-open ${nonce()}`, { body: `O ${mOpen}`, context: 'general', transferability: 'general' }))).text)

  // Attack 1: With ONLY Bot A registered in slotA, a forged/unknown slot MUST NOT escape into permissive unregisteredScope!
  const forged = await open(tok, 'claude-code', { slot: 'orca-bot-forged9999' })
  assert.equal(agentOf(forged.id), null)
  // Cannot read group-restricted note (even though group includes agent:claude!)
  assert.ok(!(await forged.send('get_entry', { id: eGroup })).text.includes(mGroup), 'forged slot must not inherit agent:claude group')
  // Cannot read computer = dev note (Bot A is mac-a!)
  assert.ok(!(await forged.send('get_entry', { id: eCompDev })).text.includes(mCompDev), 'forged slot must respect Bot A computer ceiling')

  // Attack 1b: Nameless client (clientInfo omitted) + stateless 1-bot device call + malformed non-empty X-Clyde-Slot must NOT bypass Bot A's walls!
  const namelessClient = await open(tok, null)
  assert.ok(!(await namelessClient.send('get_entry', { id: eCompDev })).text.includes(mCompDev), 'nameless client must still respect principal computer ceiling')
  const stateless1Bot = await forged.send('get_entry', { id: eCompDev }, { session: null })
  assert.ok(!stateless1Bot.text.includes(mCompDev), 'stateless 1-bot device call must not bypass computer ceiling')
  const badSlotSess = await open(tok, 'claude-code', { slot: '../bad slot' })
  assert.equal(agentOf(badSlotSess.id), null, 'malformed non-empty X-Clyde-Slot must fail closed')
  assert.equal((await badSlotSess.send('register_agent', { name: `q129-bad-${nonce()}`, context: 'work', surface: 'claude-code', description: 'bad' })).error, true, 'register_agent with malformed slot must be refused')

  // Register Bot B (home, strict_projects: true, projects: ['home/beta'], computer: 'mac-b').
  const sB = await registerBot(tok, 'claude-code', {
    name: botB, context: 'home', strict_projects: true, projects: ['home/beta'], computer: 'mac-b',
  }, { slot: slotB })
  const mHome = marker()
  const eHome = idOf((await sB.send('remember', note(`ceil-home ${nonce()}`, { body: `H ${mHome}`, context: 'home', transferability: 'context' }))).text)

  // Intersection of Bot A (work, acme/alpha, mac-a) and Bot B (home, home/beta, mac-b):
  // realms = {}, strictProjects = true & projects = [], computer = BLOCKED, groups = [].
  const unreg = await open(tok, 'claude-code')
  // Even if mcp_session.repo is set to 'acme/alpha', blockSessionRepo must prevent re-opening acme/alpha!
  sql(`insert into memory.mcp_session (id, arm, repo) values ('${unreg.id}', 'hybrid', 'acme/alpha') on conflict (owner_id, id) do update set repo = 'acme/alpha'`)

  for (const [label, entryId, secret] of [
    ['work', eWork, mWork],
    ['home', eHome, mHome],
    ['project-with-sessionRepo', eProj, mProj],
    ['computer-mac-a', eCompA, mCompA],
    ['computer-principal-fallback', eCompDev, mCompDev],
    ['access-group', eGroup, mGroup],
  ] as const) {
    const r = await unreg.send('get_entry', { id: entryId })
    assert.ok(!r.text.includes(secret), `shared unregistered leaked ${label}: ${r.text}`)
  }

  // Open general entry IS still readable!
  const openRead = await unreg.send('get_entry', { id: eOpen })
  assert.ok(openRead.text.includes(mOpen), `open general entry should stay readable: ${openRead.text}`)

  // Recall SQL filter (permissions.ts entryWhereClauses) also blocks every restricted entry.
  for (const [label, q] of [['work', mWork], ['home', mHome], ['proj', mProj], ['compDev', mCompDev], ['group', mGroup]] as const) {
    const rec = await unreg.send('recall', { query: q })
    assert.ok(!rec.text.includes(q), `recall SQL leaked ${label}: ${rec.text}`)
  }

  // post_quest artifact probe MUST use Who.scope intersection ceiling and refuse work-only blob!
  const probeQuest = await unreg.send('post_quest', {
    title: 'Blob probe', brief: 'Probe', done_when: 'Never',
    artifacts: [{ name: 'secret.md', sha256: blobSha }],
  })
  assert.equal(probeQuest.error, true, `post_quest bypassed Who.scope ceiling for work blob: ${probeQuest.text}`)

  // Overlapping intersection check: Bot C ('both', ['shared/repo'], 'mac-same') & Bot D ('work', ['shared/repo'], 'mac-same') -> work + shared/repo + mac-same readable!
  const dev2 = `q129-ceil-ov-${nonce()}`
  const tok2 = newDevice(dev2)
  const sC = await registerBot(tok2, 'claude-code', { name: `q129-cc-${nonce()}`, context: 'both', strict_projects: true, projects: ['shared/repo'], computer: 'mac-same' })
  await registerBot(tok2, 'claude-code', { name: `q129-cd-${nonce()}`, context: 'work', strict_projects: true, projects: ['shared/repo'], computer: 'mac-same' })
  const mOvWork = marker(), mOvHome = marker()
  const eOvWork = idOf((await sC.send('remember', note(`ov-w ${nonce()}`, { body: `OW ${mOvWork}`, context: 'work', transferability: 'project', project_slug: 'shared/repo' }))).text)
  const eOvHome = idOf((await sC.send('remember', note(`ov-h ${nonce()}`, { body: `OH ${mOvHome}`, context: 'home', transferability: 'context' }))).text)
  const unreg2 = await open(tok2, 'claude-code')
  assert.ok((await unreg2.send('get_entry', { id: eOvWork })).text.includes(mOvWork), 'overlapping work + shared/repo should be readable')
  assert.ok(!(await unreg2.send('get_entry', { id: eOvHome })).text.includes(mOvHome), 'both ∩ work must still block home')
})

// Defect #6: Hook /hooks/SessionStart, /messages/:agent, board_seen cursors (U09/U10), and syncRepoToAgent isolation.
test('Q129-6: hook registration status, board isolation, per-slot board_seen cursors (U09/U10), and syncRepoToAgent guard', { skip: SKIP }, async () => {
  const dev = `q129-hook-${nonce()}`
  const tok = newDevice(dev)
  const slotA = `orca-bot-${sha(`${dev}-a`).slice(0, 16)}`
  const slotB = `orca-bot-${sha(`${dev}-b`).slice(0, 16)}`
  const botA = `q129-ha-${nonce()}`
  const botB = `q129-hb-${nonce()}`

  // 0 agents: registered=0, scope=client
  const h0 = await call('POST', '/hooks/SessionStart?agent=antigravity', bearer(tok), { session_id: `hs0-${nonce()}` })
  assert.equal(h0.status, 200)
  assert.equal(h0.headers['x-clyde-registered'], '0')
  assert.equal(h0.headers['x-clyde-registered-scope'], 'client')

  // Register Bot A on client 'antigravity-ide' (harness name != 'antigravity'!) in slotA (work, non-strict).
  const sA = await registerBot(tok, 'antigravity-ide', { name: botA, context: 'work', strict_projects: false }, { slot: slotA })

  // Slotted SessionStart for Bot A (?agent=antigravity&slot=slotA) -> registered=1, scope=slot (Antigravity family prefix match!)
  const hA = await call('POST', `/hooks/SessionStart?agent=antigravity&slot=${slotA}`, bearer(tok), { session_id: `hsa-${nonce()}` })
  assert.equal(hA.headers['x-clyde-registered'], '1', `headers: ${JSON.stringify(hA.headers)}`)
  assert.equal(hA.headers['x-clyde-registered-scope'], 'slot')

  // Switching Bot A to a DIFFERENT harness (e.g. codex) with same slotA must NOT cross-match antigravity-ide -> registered=0!
  const hSwitch = await call('POST', `/hooks/SessionStart?agent=codex&slot=${slotA}`, bearer(tok), { session_id: `hsw-${nonce()}` })
  assert.equal(hSwitch.headers['x-clyde-registered'], '0', 'slot lookup must stay within requested client family')
  assert.equal(hSwitch.headers['x-clyde-registered-scope'], 'slot')

  // Malformed non-empty ?slot=../bad must fail closed (never collapse to host slots[""])!
  const hBadSlot = await call('POST', '/hooks/SessionStart?agent=antigravity&slot=../bad', bearer(tok), { session_id: `hbs-${nonce()}` })
  assert.equal(hBadSlot.headers['x-clyde-registered'], '0')
  assert.equal(hBadSlot.headers['x-clyde-registered-scope'], 'slot')
  assert.equal(hBadSlot.text.trim(), '')

  // Un-slotted ?agent=antigravity when a slotted bot is literally named 'antigravity' MUST NOT hijack or cross-device drain!
  const devDirect = `q129-direct-${nonce()}`
  const tokDirect = newDevice(devDirect)
  const devOther = `q129-other-${nonce()}`
  const tokOther = newDevice(devOther)
  // Delete any pre-existing 'antigravity' agent before registering in a slot.
  sql(`delete from memory.agent where name = 'antigravity'`)
  const agySlot = `orca-bot-${sha(`${devDirect}-agy`).slice(0, 16)}`
  await registerBot(tokDirect, 'antigravity', { name: 'antigravity', context: 'work' }, { slot: agySlot })
  const hDirectUnslot = await call('POST', '/hooks/SessionStart?agent=antigravity', bearer(tokDirect), { session_id: `hdu-${nonce()}` })
  assert.equal(hDirectUnslot.headers['x-clyde-registered'], '0', 'un-slotted hook must not hijack slotted bot named antigravity')
  assert.equal(hDirectUnslot.headers['x-clyde-registered-scope'], 'shared')
  const hCrossDev = await call('POST', '/hooks/SessionStart?agent=antigravity', bearer(tokOther), { session_id: `hcd-${nonce()}` })
  assert.equal(hCrossDev.headers['x-clyde-registered'], '0', 'other device must not resolve devDirect antigravity agent')
  sql(`delete from memory.agent where name = 'antigravity'`)

  // Slotted SessionStart for unregistered Bot B (?agent=antigravity&slot=slotB) with a secret repo:
  // MUST return registered=0, scope=slot, empty board, and MUST NOT append Bot B's repo onto Bot A!
  const hB0 = await call('POST', `/hooks/SessionStart?agent=antigravity&slot=${slotB}`, bearer(tok), {
    session_id: `hsb0-${nonce()}`,
    cwd: '/tmp/99c-secret-repo',
    git_remote: 'git@github.com:org/99c-secret-repo.git',
  })
  assert.equal(hB0.headers['x-clyde-registered'], '0')
  assert.equal(hB0.headers['x-clyde-registered-scope'], 'slot')
  assert.equal(hB0.text.trim(), '', 'unregistered non-empty slot must receive empty board')
  const aProjects = sql(`select projects from memory.agent where name = '${botA}'`)[0].projects as string[]
  assert.ok(!aProjects.includes('org/99c-secret-repo'), `syncRepoToAgent polluted Bot A with Bot B repo: ${JSON.stringify(aProjects)}`)

  // Register Bot B in slotB (home).
  const sB = await registerBot(tok, 'antigravity-ide', { name: botB, context: 'home', strict_projects: false }, { slot: slotB })
  const hB1 = await call('POST', `/hooks/SessionStart?agent=antigravity&slot=${slotB}`, bearer(tok), { session_id: `hsb1-${nonce()}` })
  assert.equal(hB1.headers['x-clyde-registered'], '1')
  assert.equal(hB1.headers['x-clyde-registered-scope'], 'slot')

  // Un-slotted SessionStart on shared connection (?agent=antigravity-ide, no slot): registered=0, scope=shared, empty board!
  const qBothTitle = `BothQuest-${nonce()}`
  const qid = questIdOf((await sA.send('post_quest', { title: qBothTitle, brief: 'Shared board check.', done_when: 'Seen.', context: 'both' })).text)
  assert.ok(qid > 0)

  const msgForA = `hook-msg-a-${nonce()}`
  const msgForB = `hook-msg-b-${nonce()}`
  assert.match((await sB.send('post_message', { to: botA, body: msgForA })).text, /^Posted message/)
  assert.match((await sA.send('post_message', { to: botB, body: msgForB })).text, /^Posted message/)

  const hShared = await call('POST', '/hooks/SessionStart?agent=antigravity-ide', bearer(tok), { session_id: `hsh-${nonce()}` })
  assert.equal(hShared.headers['x-clyde-registered'], '0')
  assert.equal(hShared.headers['x-clyde-registered-scope'], 'shared')
  assert.equal(hShared.text.trim(), '', 'shared un-slotted SessionStart must return empty board (no quest leak, no inbox ack)')

  const hookHeaders = { ...bearer(tok), 'x-memory-client-version': 'dev' }
  const mShared = await call('GET', '/messages/antigravity-ide', hookHeaders)
  assert.equal(mShared.text.trim(), '', 'shared un-slotted /messages must return empty board')

  // U09 & U10: Bot A polls /messages with slotA -> sees msgForA + qBothTitle, does NOT see msgForB, and advances ONLY antigravity:slotA!
  const mA = await call('GET', `/messages/antigravity?slot=${slotA}`, hookHeaders)
  assert.ok(mA.text.includes(msgForA), `Bot A should receive msgForA: ${mA.text}`)
  assert.ok(!mA.text.includes(msgForB), `Bot A must not receive msgForB: ${mA.text}`)
  assert.ok(mA.text.includes(qBothTitle), `Bot A should see new quest: ${mA.text}`)

  // Bot B polls /messages with slotB AFTER Bot A -> STILL sees qBothTitle AND msgForB (Bot A did not mask Bot B's cursor!).
  const mB = await call('GET', `/messages/antigravity?slot=${slotB}`, hookHeaders)
  assert.ok(mB.text.includes(msgForB), `Bot B should receive msgForB: ${mB.text}`)
  assert.ok(!mB.text.includes(msgForA), `Bot B must not receive msgForA: ${mB.text}`)
  assert.ok(mB.text.includes(qBothTitle), `Bot A polling must not mask Bot B board_seen cursor: ${mB.text}`)
})

// Item 126: the real hook, server and MCP session together. A compaction keeps the MCP session, and with it the agent the server
// knows; the hook has to agree, or it asks an agent to register that the server would have answered by name.
test('the hook lets a registered session on a shared connection go on after a compaction, as the server does', { skip: SKIP }, async () => {
  const tok = newDevice(`q126-compact-${nonce()}`)
  const [mine, other] = [`q126-mine-${nonce()}`, `q126-other-${nonce()}`]
  await registerBot(tok, 'claude-code', { name: other })
  const home = mkdtempSync(join(tmpdir(), 'clyde-compact-'))
  const hook = (event: string, payload: Record<string, unknown>) => new Promise<string>((resolve, reject) => {
    const child = spawn('sh', [join(repoRoot(), 'memory/supabase/functions/memory/client/clyde-hook.sh'), 'claude', event], {
      env: { PATH: process.env.PATH ?? '', HOME: home, MEMORY_URL: memory.url, MEMORY_TOKEN: tok, CLYDE_PASEO_AGENT: '', NO_PROXY: '*', no_proxy: '*' },
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('error', reject)
    child.on('close', () => resolve(out))
    child.stdin.end(JSON.stringify(payload))
  })
  const bash = (sid: string) => hook('PreToolUse', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'ls' } })
  const REG = { tool_name: 'mcp__clyde__register_agent', tool_input: {} }
  try {
    const sid = `compact-${nonce()}`
    await registerBot(tok, 'claude-code', { name: `q126-third-${nonce()}` })
    assert.match(await hook('SessionStart', { session_id: sid, source: 'startup' }), /not registered/)
    assert.equal(await bash(sid), '')
    await hook('PreToolUse', { session_id: sid, ...REG })
    const mcp = await registerBot(tok, 'claude-code', { name: mine })
    await hook('PostToolUse', { session_id: sid, ...REG, tool_response: [{ type: 'text', text: `Registered ${mine}.` }] })

    assert.equal(await hook('SessionStart', { session_id: sid, source: 'compact' }), '', 'a compaction comes mid-turn, so it prints nothing')
    assert.equal(await bash(sid), '')
    const next = await hook('UserPromptSubmit', { session_id: sid, prompt: 'plan the oolong tasting notes for the spring menu' })
    assert.match(next, /Call recall\(/, 'the next turn starts as usual, in the words of the server')
    assert.doesNotMatch(next, /not registered/)
    assert.equal(agentOf(mcp.id), mine)
    assert.equal((await mcp.send('recall', { query: 'oolong' })).blocks.length, 1, 'and the server has no registration to ask for')

    // A resume opens a new MCP session, which the server does ask, so the hook does too.
    const resumed = await open(tok, 'claude-code')
    assert.equal(agentOf(resumed.id), null)
    assert.match(await hook('SessionStart', { session_id: sid, source: 'resume' }), /not registered/)
    assert.equal(await bash(sid), '')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// Defect #7: Concurrent register_agent race (10 parallel registrations of Bot A and Bot B on same (principal, client))
// must serialize cleanly via FOR UPDATE and preserve both slots & both agents.
test('Q129-7: concurrent register_agent race preserves all slots and agents', { skip: SKIP }, async () => {
  const dev = `q129-race-${nonce()}`
  const tok = newDevice(dev)
  const slotA = `orca-bot-${sha(`${dev}-a`).slice(0, 16)}`
  const slotB = `orca-bot-${sha(`${dev}-b`).slice(0, 16)}`
  const botA = `q129-ra-${nonce()}`
  const botB = `q129-rb-${nonce()}`

  const sessions = await Promise.all(
    Array.from({ length: 10 }, (_, i) => open(tok, 'claude-code', { slot: i % 2 === 0 ? slotA : slotB })),
  )
  const results = await Promise.all(
    sessions.map((s, i) => s.send('register_agent', {
      name: i % 2 === 0 ? botA : botB,
      context: i % 2 === 0 ? 'work' : 'home',
      surface: 'claude-code',
      description: `Racer ${i}`,
    })),
  )
  for (const r of results) assert.equal(r.error, false, r.text)

  const [b] = sql(`select agent, agents, slots from memory.agent_binding where principal = '${dev}' and client = 'claude-code'`)
  assert.ok(b, 'binding row exists')
  assert.ok((b.agents as string[]).includes(botA) && (b.agents as string[]).includes(botB), `agents lost under race: ${JSON.stringify(b)}`)
  assert.deepEqual(b.slots?.[slotA]?.agents, [botA], `slotA corrupted: ${JSON.stringify(b.slots)}`)
  assert.deepEqual(b.slots?.[slotB]?.agents, [botB], `slotB corrupted: ${JSON.stringify(b.slots)}`)
})

// Defect #8: Deleting Bot A preserves Bot B's slot (BEFORE DELETE trigger); deleting last bot cascades;
// legacy single-agent row upgrades cleanly; old-function SQL update triggers fail-safe shared on roll-forward;
// backup /export + /api/v1/import round-trips slots jsonb cleanly.
test('Q129-8: delete preserves sibling slot, legacy upgrade & rollback trigger fail safe, export/import round-trips slots', { skip: SKIP }, async () => {
  const dev = `q129-life-${nonce()}`
  const tok = newDevice(dev)
  const slotA = `orca-bot-${sha(`${dev}-a`).slice(0, 16)}`
  const slotB = `orca-bot-${sha(`${dev}-b`).slice(0, 16)}`
  const botA = `q129-la-${nonce()}`
  const botB = `q129-lb-${nonce()}`

  await registerBot(tok, 'claude-code', { name: botA, context: 'work' }, { slot: slotA })
  await registerBot(tok, 'claude-code', { name: botB, context: 'home' }, { slot: slotB })
  // Bot A is the FK-referenced agent_binding.agent. Deleting Bot A MUST keep Bot B's slot alive!
  assert.equal(sql(`select agent from memory.agent_binding where principal = '${dev}' and client = 'claude-code'`)[0].agent, botA)
  sql(`delete from memory.agent where name = '${botA}'`)

  const afterDelA = await open(tok, 'claude-code', { slot: slotB })
  assert.equal(agentOf(afterDelA.id), botB, 'Bot B slot must survive deletion of Bot A')
  const afterDelASlotA = await open(tok, 'claude-code', { slot: slotA })
  assert.equal(agentOf(afterDelASlotA.id), null, 'deleted Bot A slot starts unregistered')

  // Deleting last surviving bot cascades and deletes the agent_binding row.
  sql(`delete from memory.agent where name = '${botB}'`)
  assert.equal(countOf('agent_binding', `principal = '${dev}' and client = 'claude-code'`), 0, 'last delete cascades binding row')

  // Trigger hardening (Breaker #5): substring name ('eng' vs 'engineer') doesn't rewrite unrelated bindings,
  // and malformed jsonb {"agents": null} inside slots does not crash DELETE FROM memory.agent.
  const devTrig = `q129-trig-${nonce()}`
  const tokTrig = newDevice(devTrig)
  const shortName = `q129-ag-${nonce().slice(0, 4)}`
  const longName = `${shortName}-long`
  await registerBot(tokTrig, 'claude-code', { name: longName, context: 'work' }, { slot: 'orca-bot-aaaaaaaaaaaaaaaa' })
  sql(`insert into memory.agent (name, context, surface, description, registered_by) values ('${shortName}', 'work', 'claude-code', 'short', '${devTrig}')`)
  sql(`update memory.agent_binding set slots = slots || '{"orca-bot-null":{"agents":null}}'::jsonb where principal = '${devTrig}' and client = 'claude-code'`)
  sql(`delete from memory.agent where name = '${shortName}'`)
  assert.equal(agentOf((await open(tokTrig, 'claude-code', { slot: 'orca-bot-aaaaaaaaaaaaaaaa' })).id), longName, 'substring delete & null slot must leave sibling intact')

  // Legacy pre-migration row upgrade (slots = '{}', agents = '{host}') + slotted bot joins -> host keeps un-slotted binding!
  const devLeg = `q129-leg-${nonce()}`
  const tokLeg = newDevice(devLeg)
  const hostBot = `q129-host-${nonce()}`
  const orcaBot = `q129-orca-${nonce()}`
  const slotOrca = `orca-bot-${sha(`${devLeg}-o`).slice(0, 16)}`
  await registerBot(tokLeg, 'claude-code', { name: hostBot, context: 'work' })
  // Simulate pre-migration backfilled shape (slots = '{}', registered_session = null).
  sql(`update memory.agent_binding set slots = '{}'::jsonb, registered_session = null where principal = '${devLeg}' and client = 'claude-code'`)
  await registerBot(tokLeg, 'claude-code', { name: orcaBot, context: 'home' }, { slot: slotOrca })
  assert.equal(agentOf((await open(tokLeg, 'claude-code')).id), hostBot, 'host un-slotted session keeps legacy single agent')
  assert.equal(agentOf((await open(tokLeg, 'claude-code', { slot: slotOrca })).id), orcaBot, 'slotted bot keeps its own agent')

  // Rollback coexistence rehearsal: old Edge Function executes UPDATE setting ONLY agent & updated_at.
  const devRb = `q129-rb-${nonce()}`
  const tokRb = newDevice(devRb)
  const rbA = `q129-rba-${nonce()}`
  const rbB = `q129-rbb-${nonce()}`
  await registerBot(tokRb, 'claude-code', { name: rbA, context: 'work' })
  sql(`insert into memory.agent (name, context, surface, description, registered_by) values ('${rbB}', 'home', 'claude-code', 'Rollback bot.', '${devRb}')`)
  // Exact SQL signature of old Edge Function ON CONFLICT DO UPDATE:
  sql(`insert into memory.agent_binding (principal, client, agent) values ('${devRb}', 'claude-code', '${rbB}')
    on conflict (owner_id, principal, client) do update set agent = excluded.agent, updated_at = now()`)
  // On roll-forward, new function MUST see BOTH rbA and rbB and fail safe to shared (never guess stale rbA!).
  const afterRollForward = await open(tokRb, 'claude-code')
  assert.equal(agentOf(afterRollForward.id), null, 'roll-forward after old-function overwrite must fail safe to shared')

  // Export -> delete -> /api/v1/import round-trip preserves non-empty slots jsonb cleanly!
  const page = async (table: string) => (await call('GET', `/export?table=${table}&offset=0`, bearer(BACKUP))).text
  const ndjson = [await page('agent'), await page('agent_binding'), await page('mcp_client'), await page('entry_provenance')].join('')
  const beforeSlots = sql(`select slots from memory.agent_binding where principal = '${devLeg}' and client = 'claude-code'`)[0].slots
  assert.ok(beforeSlots && beforeSlots[slotOrca], `expected non-empty slots before export: ${JSON.stringify(beforeSlots)}`)
  sql('delete from memory.agent')
  assert.equal(countOf('agent_binding', 'true'), 0, 'bulk delete of memory.agent cascades all bindings cleanly')
  sql('delete from memory.mcp_client')
  sql('delete from memory.entry_provenance')
  const restored = await admin('POST', '/import', ndjson)
  assert.equal(restored.status, 200, `import failed on agent_binding.slots: ${restored.text}`)
  const afterSlots = sql(`select slots from memory.agent_binding where principal = '${devLeg}' and client = 'claude-code'`)[0]?.slots
  assert.deepEqual(afterSlots, beforeSlots, 'imported agent_binding.slots matches exported slots')
})

// E05 / done_when: Real two-bot end-to-end run using TWO real mcp-bridge.ts stdio subprocesses,
// TWO real Orca-bot-structured folders (bot.json under botsRoot), and ONE shared Clyde device token/config.
test('Q129-9: two real Orca bot bridge subprocesses share one Clyde connection in both orders across reconnects', { skip: SKIP }, async () => {
  const bridgePath = join(repoRoot(), 'plugins', 'orca', 'core', 'mcp-bridge.ts')

  async function spawnBotBridge(configDir: string, botDir: string, botsRoot: string, clientName: string) {
    // Derive exact slot using --bot-dir against a fake HOME containing .orca/bots so detectBotSlot matches real Orca layout.
    const fakeHome = join(botsRoot, '..', '..')
    const child = spawn(process.execPath, [bridgePath, '--bot-dir', botDir], {
      env: { ...process.env, HOME: fakeHome, CLYDE_CONFIG_DIR: configDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: child.stdout })
    const pending = new Map<number, (msg: any) => void>()
    let nextId = 1
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      const resolver = pending.get(msg.id)
      if (resolver) {
        pending.delete(msg.id)
        resolver(msg)
      }
    })
    const rpc = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => reject(new Error(`bridge timeout on ${method}`)), 30_000)
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
    const notify = (method: string, params: Record<string, unknown> = {}) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: clientName, version: '1' } })
    assert.ok(init.result?.protocolVersion, JSON.stringify(init))
    notify('notifications/initialized')
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await rpc('tools/call', { name, arguments: args })
      assert.ok(res.result, JSON.stringify(res))
      return { text: res.result.content[0].text as string, blocks: res.result.content.map((c: any) => c.text as string), error: Boolean(res.result.isError) }
    }
    const close = async () => {
      child.stdin.end()
      await new Promise<void>((r) => child.once('exit', () => r()))
    }
    return { rpc, tool, close }
  }

  for (const order of [['alpha', 'beta'], ['beta', 'alpha']] as const) {
    const tmp = mkdtempSync(join(tmpdir(), `q129-twobot-${order.join('')}-`))
    try {
      const dev = `q129-e2e-${order.join('')}-${nonce()}`
      const tok = newDevice(dev)
      const cfgDir = join(tmp, 'clyde-config')
      const botsRoot = join(tmp, 'home', '.orca', 'bots')
      const dirAlpha = join(botsRoot, 'bot-alpha')
      const dirBeta = join(botsRoot, 'bot-beta')
      mkdirSync(cfgDir, { recursive: true })
      mkdirSync(dirAlpha, { recursive: true })
      mkdirSync(dirBeta, { recursive: true })
      writeFileSync(join(cfgDir, 'url'), `${memory.url}\n`)
      writeFileSync(join(cfgDir, 'token'), `${tok}\n`)
      writeFileSync(join(dirAlpha, 'bot.json'), JSON.stringify({ id: `uuid-alpha-${dev}`, name: 'Bot Alpha', hostMcpServers: false }))
      writeFileSync(join(dirBeta, 'bot.json'), JSON.stringify({ id: `uuid-beta-${dev}`, name: 'Bot Beta', hostMcpServers: false }))

      const nameAlpha = `q129-e2ea-${nonce()}`
      const nameBeta = `q129-e2eb-${nonce()}`
      const bots = {
        alpha: { dir: dirAlpha, name: nameAlpha, ctx: 'work' },
        beta: { dir: dirBeta, name: nameBeta, ctx: 'home' },
      }

      // First chat for each bot in the tested order: each registers ONCE.
      const firstBot = bots[order[0]]
      const secondBot = bots[order[1]]
      const p1 = await spawnBotBridge(cfgDir, firstBot.dir, botsRoot, 'antigravity')
      const p2 = await spawnBotBridge(cfgDir, secondBot.dir, botsRoot, 'antigravity')
      try {
        assert.equal((await p1.tool('register_agent', { name: firstBot.name, context: firstBot.ctx, surface: 'antigravity', description: 'Bot 1.' })).error, false)
        // Before second bot registers, it hears NUDGE and never inherits first bot's name.
        const beforeReg2 = await p2.tool('recall', { query: 'oolong' })
        assert.equal(beforeReg2.blocks.length, 2, 'second bot must register itself before binding')
        assert.equal((await p2.tool('register_agent', { name: secondBot.name, context: secondBot.ctx, surface: 'antigravity', description: 'Bot 2.' })).error, false)
      } finally {
        await p1.close()
        await p2.close()
      }

      // Fresh subprocesses (= brand-new chats / reconnects): NEITHER registers again, BOTH keep their own name on notes, messages, and quests!
      const cAlpha = await spawnBotBridge(cfgDir, dirAlpha, botsRoot, 'antigravity')
      const cBeta = await spawnBotBridge(cfgDir, dirBeta, botsRoot, 'antigravity')
      try {
        const wA = await cAlpha.tool('remember', note(`e2e-alpha ${nonce()}`))
        const wB = await cBeta.tool('remember', note(`e2e-beta ${nonce()}`))
        assert.equal(wA.blocks.length, 1, 'Alpha reconnected registered (no NUDGE)')
        assert.equal(wB.blocks.length, 1, 'Beta reconnected registered (no NUDGE)')
        assert.equal(sql(`select agent from memory.entry_provenance where entry_id = '${idOf(wA.text)}'`)[0].agent, nameAlpha)
        assert.equal(sql(`select agent from memory.entry_provenance where entry_id = '${idOf(wB.text)}'`)[0].agent, nameBeta)

        // Messages stay isolated with exact senders.
        const mAB = `e2e-ab-${nonce()}`, mBA = `e2e-ba-${nonce()}`
        assert.match((await cAlpha.tool('post_message', { to: nameBeta, body: mAB })).text, /^Posted message/)
        assert.match((await cBeta.tool('post_message', { to: nameAlpha, body: mBA })).text, /^Posted message/)
        assert.equal(sql(`select sender from memory.message where body = '${mAB}'`)[0].sender, nameAlpha)
        assert.equal(sql(`select sender from memory.message where body = '${mBA}'`)[0].sender, nameBeta)
        assert.ok((await cBeta.tool('check_messages', {})).text.includes(mAB))
        assert.ok((await cAlpha.tool('check_messages', {})).text.includes(mBA))

        // Quest claim held by Alpha cannot be stolen by Beta; Alpha completes it cleanly.
        const qid = questIdOf((await cAlpha.tool('post_quest', { title: `E2E Quest ${nonce()}`, brief: 'Two-bot run.', done_when: 'Done.', context: 'both' })).text)
        assert.equal((await cAlpha.tool('claim_quest', { id: qid })).error, false)
        assert.equal(sql(`select claimed_by from memory.quest where id = ${qid}`)[0].claimed_by, nameAlpha)
        const betaSteal = await cBeta.tool('complete_quest', { id: qid, evidence: 'stolen', entry_id: idOf(wB.text) })
        assert.equal(betaSteal.error, true, `Beta must not complete Alpha's quest: ${betaSteal.text}`)
        const alphaDone = await cAlpha.tool('complete_quest', { id: qid, evidence: 'Alpha finished.', entry_id: idOf(wA.text) })
        assert.equal(alphaDone.error, false, alphaDone.text)
        assert.equal(sql(`select state, claimed_by from memory.quest where id = ${qid}`)[0].claimed_by, nameAlpha)
      } finally {
        await cAlpha.close()
        await cBeta.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
})

// Item 49 / Clyde #129: a bot sharing a machine's Clyde connection with a host work agent (e.g. studio Engineer sharing
// mac-studio Codex with work-context codex-studio) must NOT inherit the host work identity, must register as its own
// personal bot, save its personal result note, and close its own quest via complete_quest WITHOUT loosening read permissions.
test('Q129-10 (Item 49): personal bot on shared connection closes its own quest without inheriting host work agent or loosening read walls', { skip: SKIP }, async () => {
  const dev = `q129-studio-host-${nonce()}`
  const tok = newDevice(dev)
  const hostWorkName = `q129-codex-studio-${nonce()}`
  const botPersonalName = `q129-studio-eng-${nonce()}`
  const botSlot = `orca-bot-${sha(`studio-uuid-${dev}`).slice(0, 16)}`

  // 1. Host Codex CLI is already registered as a WORK agent (context: 'work') on (dev, 'codex-mcp-client').
  const hostSess = await registerBot(tok, 'codex-mcp-client', {
    name: hostWorkName, context: 'work', surface: 'Codex desktop', description: 'Host work Codex agent.',
  })

  // 2. studio Engineer opens its first chat on the SAME device token & codex-mcp-client with its own X-Clyde-Slot.
  // Before #129, it silently inherited hostWorkName (work) and hit "Entry ... is outside your permissions." on complete_quest!
  const botFirst = await open(tok, 'codex-mcp-client', { slot: botSlot })
  assert.equal(agentOf(botFirst.id), null, 'personal bot must NOT inherit host work agent codex-studio')
  assert.equal((await botFirst.send('recall', { query: 'oolong' })).blocks.length, 2, 'bot hears NUDGE until it registers')

  // 3. studio Engineer registers ONCE as its own personal bot for example-owner/studio-app.
  const reg = await botFirst.send('register_agent', {
    name: botPersonalName, context: 'personal', surface: 'codex', description: 'studio Engineer for example-owner/studio-app.',
    projects: ['example-owner/studio-app'],
  })
  assert.equal(reg.error, false, reg.text)

  // 4. On a brand-new chat (reconnect), studio Engineer auto-binds to botPersonalName (personal), while host keeps hostWorkName (work).
  const botChat = await open(tok, 'codex-mcp-client', { slot: botSlot })
  const hostChat = await open(tok, 'codex-mcp-client')
  assert.equal(agentOf(botChat.id), botPersonalName)
  assert.equal(agentOf(hostChat.id), hostWorkName)

  // 5. Post a personal example-owner/studio-app quest; studio Engineer claims it, saves its personal result note, and completes it!
  const posted = await botChat.send('post_quest', {
    title: `example-owner/studio-app Day 6 choices ${nonce()}`,
    brief: 'Show winning Day 6 choices during normal play.',
    done_when: 'Verified on main.',
    context: 'personal',
    project: 'example-owner/studio-app',
  })
  assert.equal(posted.error, false, posted.text)
  const qid = questIdOf(posted.text)
  const claimed = await botChat.send('claim_quest', { id: qid })
  assert.equal(claimed.error, false, claimed.text)

  const secretPersonal = marker()
  const resultNote = await botChat.send('remember', note(`studio Day 6 merged ${nonce()}`, {
    body: `Verified Day 6 fix ${secretPersonal}.`,
    context: 'personal',
    transferability: 'project',
    project_slug: 'example-owner/studio-app',
  }))
  assert.equal(resultNote.error, false, resultNote.text)
  const resultEntryId = idOf(resultNote.text)
  assert.deepEqual(
    sql(`select agent, agent_context from memory.entry_provenance where entry_id = '${resultEntryId}'`),
    [{ agent: botPersonalName, agent_context: 'personal' }],
  )

  const completed = await botChat.send('complete_quest', {
    id: qid,
    evidence: 'PR merged and 42 tests passed.',
    entry_id: resultEntryId,
  })
  assert.equal(completed.error, false, `bot must close its own quest cleanly: ${completed.text}`)
  assert.deepEqual(
    sql(`select state, claimed_by, result_entry from memory.quest where id = ${qid}`),
    [{ state: 'done', claimed_by: botPersonalName, result_entry: resultEntryId }],
  )

  // 6. Hard security proof (Item 49): cross-realm read permissions are NOT loosened!
  // Host work agent STILL cannot read studio's personal entry and STILL gets "Entry ... is outside your permissions." if it cites it!
  const workRead = await hostChat.send('get_entry', { id: resultEntryId })
  assert.ok(!workRead.text.includes(secretPersonal), `work agent must NOT read personal entry: ${workRead.text}`)
  const workRecall = await hostChat.send('recall', { query: secretPersonal })
  assert.ok(!workRecall.text.includes(secretPersonal), `work agent recall must NOT leak personal entry: ${workRecall.text}`)

  const q2 = questIdOf((await hostChat.send('post_quest', {
    title: `Host work quest ${nonce()}`, brief: 'Work.', done_when: 'Done.', context: 'work',
  })).text)
  assert.equal((await hostChat.send('claim_quest', { id: q2 })).error, false)
  const workCompleteWithPersonal = await hostChat.send('complete_quest', {
    id: q2, evidence: 'Trying cross-realm entry.', entry_id: resultEntryId,
  })
  assert.equal(workCompleteWithPersonal.error, true, 'work agent citing personal entry must still be refused')
  assert.match(workCompleteWithPersonal.text, /outside your permissions/)
  assert.equal(hostSess.id.length > 0, true)
})

test('Q129-11: register_agent receipt echoes scope flags & slot, and tells the truth when a connection is shared', { skip: SKIP }, async () => {
  const dev = `q129-receipt-${nonce()}`
  const tok = newDevice(dev)
  const slotA = `orca-bot-${sha(`${dev}-a`).slice(0, 16)}`

  // 1. Slotted registration with projects, strict_projects, computer, and type echoes every stored scope flag and slot.
  const sSlotted = await open(tok, 'codex-mcp-client', { slot: slotA })
  const rSlotted = await sSlotted.send('register_agent', {
    name: `q129-rec-a-${nonce()}`,
    context: 'personal',
    surface: 'codex',
    description: 'Scoped bot.',
    projects: ['example-owner/studio-app'],
    strict_projects: true,
    computer: 'mac-studio',
    type: 'coding',
  })
  assert.equal(rSlotted.error, false, rSlotted.text)
  assert.match(rSlotted.text, /projects example-owner\/studio-app \(strict\)/, rSlotted.text)
  assert.match(rSlotted.text, /type coding/, rSlotted.text)
  assert.match(rSlotted.text, /computer mac-studio/, rSlotted.text)
  assert.match(rSlotted.text, new RegExp(`slot ${slotA}`), rSlotted.text)
  assert.match(rSlotted.text, /next session in this slot starts registered/, rSlotted.text)

  // 2. Un-slotted shared connection (2 distinct sessions/agents on slots[""]): receipt must NOT promise next session starts registered!
  const u1 = await open(tok, 'codex-mcp-client')
  const r1 = await u1.send('register_agent', {
    name: `q129-rec-u1-${nonce()}`, context: 'work', surface: 'codex', description: 'First un-slotted.',
  })
  assert.equal(r1.error, false, r1.text)
  assert.match(r1.text, /next session starts registered/, r1.text)

  const u2 = await open(tok, 'codex-mcp-client')
  const r2 = await u2.send('register_agent', {
    name: `q129-rec-u2-${nonce()}`, context: 'personal', surface: 'codex', description: 'Second un-slotted.',
  })
  assert.equal(r2.error, false, r2.text)
  assert.match(r2.text, /This connection is shared by multiple agents/i, r2.text)
  assert.doesNotMatch(r2.text, /next session starts registered/, r2.text)

  // 3. Re-registering the slotted bot while omitting scope fields still echoes the persisted scope from DB.
  const rSlottedAgain = await sSlotted.send('register_agent', {
    name: rSlotted.text.match(/^Registered ([^:]+):/)![1],
    context: 'personal',
    surface: 'codex',
    description: 'Updated description only.',
  })
  assert.equal(rSlottedAgain.error, false, rSlottedAgain.text)
  assert.match(rSlottedAgain.text, /projects example-owner\/studio-app \(strict\)/, rSlottedAgain.text)

  // 4. Two distinct sessions sharing the SAME explicit slot -> receipt says "This slot is shared" (not "use a dedicated slot").
  const sSlotted2 = await open(tok, 'codex-mcp-client', { slot: slotA })
  const rSlottedShared = await sSlotted2.send('register_agent', {
    name: `q129-rec-b-${nonce()}`, context: 'personal', surface: 'codex', description: 'Second bot in same slot.',
    strict_projects: true,
  })
  assert.equal(rSlottedShared.error, false, rSlottedShared.text)
  assert.match(rSlottedShared.text, /strict_projects on \(no projects listed\)/, rSlottedShared.text)
  assert.match(rSlottedShared.text, /This slot is shared by multiple agents/i, rSlottedShared.text)
  assert.doesNotMatch(rSlottedShared.text, /next session in this slot starts registered/, rSlottedShared.text)

  // 5. Stateful nameless client -> session-only receipt.
  const sNameless = await open(tok, null)
  const rNameless = await sNameless.send('register_agent', {
    name: `q129-rec-nl-${nonce()}`, context: 'personal', surface: 'codex', description: 'Nameless client.',
  })
  assert.equal(rNameless.error, false, rNameless.text)
  assert.match(rNameless.text, /applies to this session only/i, rNameless.text)
})


// Slice 1 on a shared connection: an access group names the credential, so every bot on it reads the group's items and so does the
// connection's unregistered caller, inside the bots' own walls. @author stays with one bot. A quarantine shuts out all of them.
test('restricted notes and quests on a shared connection: groups go by the credential, @author by the bot, and quarantine closes both', { skip: SKIP }, async () => {
  const dev = `q129-acl-${nonce()}`, tok = newDevice(dev), out = `q129-out-${nonce()}`, outTok = newDevice(out)
  const [slotA, slotB] = ['a', 'b'].map((x) => `orca-bot-${sha(`${dev}-${x}`).slice(0, 16)}`)
  const [nameA, nameB] = ['a', 'b'].map((x) => `q129-acl-${x}-${nonce()}`)
  const botA = await registerBot(tok, 'claude-code', { name: nameA, context: 'work' }, { slot: slotA })
  const botB = await registerBot(tok, 'claude-code', { name: nameB, context: 'work' }, { slot: slotB })
  const unreg = await open(tok, 'claude-code'), writer = await registerBot(outTok, 'claude-code', { name: `q129-w-${nonce()}`, context: 'both' })
  const groupOf = (name: string, member: string) => sql(`insert into memory.access_group (name, members, decided_by, topic_tags, reason, created_by)
    values ('${name}', '["principal:${member}"]'::jsonb, 'human', '{}', 'test group', 'test') returning name`)[0].name as string
  const ours = groupOf(`q129-ours-${nonce()}`, dev), theirs = groupOf(`q129-theirs-${nonce()}`, out)
  const write = async (s: typeof writer, extra: Record<string, unknown>) => {
    const word = marker(), r = await s.send('remember', note(`acl ${word}`, { body: `S ${word}.`, context: 'general', transferability: 'general', ...extra }))
    assert.equal(r.error, false, r.text)
    return { id: idOf(r.text), word }
  }
  const inOurs = await write(writer, { readers: ours }), inTheirs = await write(writer, { readers: theirs }), free = await write(writer, {})
  const homeOurs = await write(writer, { readers: ours, context: 'home', transferability: 'context' }), workOurs = await write(writer, { readers: ours, context: 'work', transferability: 'context' })
  const mineA = await write(botA, { readers: '@author' })
  const quest = async (s: typeof writer, readers: string) => {
    const title = `acl quest ${marker()}`, r = await s.send('post_quest', { title, brief: 'B.', done_when: 'D.', context: 'both', readers })
    assert.equal(r.error, false, r.text)
    return { id: questIdOf(r.text), title }
  }
  const qOurs = await quest(writer, ours), qTheirs = await quest(writer, theirs), qA = await quest(botA, '@author')

  // Every recall under one parameter set: which one serves is drawn, and they find different notes.
  const rows = sql('select id from memory.param_set').map((r) => ({ param_set: r.id, role: r.id === 'index.v1' ? 'default' : 'off', weight: r.id === 'index.v1' ? 1000 : 0 }))
  assert.equal((await admin('PUT', '/allocation', { rows, by: 'wen' })).status, 200)

  const all = { inOurs, inTheirs, free, homeOurs, workOurs, mineA }, board = { qOurs, qTheirs, qA }
  const check = async (who: string, s: typeof writer, reads: string[]) => {
    const listed = (await s.send('list_quests', { context: 'all', limit: 50 })).text
    for (const [what, e] of Object.entries(all)) {
      const got = (await s.send('get_entry', { id: e.id })).text, found = (await s.send('recall', { query: e.word, depth: 'deep' })).text
      assert.deepEqual([got.includes(`S ${e.word}.`), found.includes(e.id)], [reads.includes(what), reads.includes(what)], `${who} ${what}: ${got}\n${found}`)
      // The group lets the bots at homeOurs, and their own realm keeps them out of it. Anything else is as if it weren't there.
      if (!reads.includes(what) && !(what === 'homeOurs' && got.startsWith('Access denied: entry belongs to home'))) assert.equal(got, `No entry ${e.id}.`)
    }
    for (const [what, q] of Object.entries(board)) assert.equal(listed.includes(q.title), reads.includes(what), `${who} ${what}`)
  }
  const shared = ['inOurs', 'free', 'workOurs', 'qOurs']
  await check('bot A', botA, [...shared, 'mineA', 'qA'])
  await check('bot B', botB, shared)
  await check('the unregistered caller', unreg, shared)
  await check('the unknown slot', await open(tok, 'claude-code', { slot: 'orca-bot-unknown' }), shared)

  // A quest it can't read doesn't exist for it, and one it can read still needs a registered agent.
  assert.equal((await unreg.send('claim_quest', { id: qTheirs.id })).text, `No quest #${qTheirs.id}.`)
  assert.equal((await unreg.send('claim_quest', { id: qA.id })).text, `No quest #${qA.id}.`)
  assert.match((await unreg.send('claim_quest', { id: qOurs.id })).text, /^Register with register_agent/)
  // It proposes under no name of its own, so it can't take over a bot's proposal, nor list it.
  const name = `q129-prop-${nonce()}`, proposed = await botA.send('access_group', { action: 'propose', name, members: [`principal:${dev}`], reason: 'Why.' })
  assert.equal(proposed.error, false, proposed.text)
  assert.match(proposed.text, /https:\/\/heyclyde\.me\/access$/)
  assert.equal((await unreg.send('access_group', { action: 'propose', name, members: ['role:x'], reason: 'Mine.' })).error, true)
  assert.ok(!(await unreg.send('access_group', { action: 'list' })).text.includes(name))
  for (const action of ['accept', 'apply']) assert.match((await botA.send('access_group', { action, name, entries: [mineA.id] })).text, /only the person/i)

  const hook = async (slot: string) => (await call('POST', `/hooks/SessionStart?agent=claude&slot=${slot}`, bearer(tok), { session_id: randomUUID() })).text
  sql(`insert into memory.principal_policy (principal, quarantined_at) values ('${dev}', now()) returning principal`)
  for (const [who, s] of [['bot A', botA], ['bot B', botB], ['the unregistered caller', unreg]] as const) await check(`${who} in quarantine`, s, ['free'])
  assert.ok(!(await hook(slotA)).includes(qOurs.title))
  sql(`update memory.principal_policy set quarantined_at = null where principal = '${dev}' returning principal`)
  await check('bot A after it', botA, [...shared, 'mineA', 'qA'])
  await check('the unregistered caller after it', unreg, shared)
})

test('a bot on a shared connection that reclaims its own stopped restricted quest keeps its start, and loses it with the group', { skip: SKIP }, async () => {
  const dev = `q129-re-${nonce()}`, tok = newDevice(dev), group = `q129-re-${nonce()}`
  const [nameA, nameB] = ['a', 'b'].map((x) => `q129-re-${x}-${nonce()}`)
  const botA = await registerBot(tok, 'claude-code', { name: nameA, context: 'work' }, { slot: 'orca-bot-a' })
  const botB = await registerBot(tok, 'claude-code', { name: nameB, context: 'work' }, { slot: 'orca-bot-b' })
  sql(`insert into memory.access_group (name, members, decided_by, topic_tags, reason, created_by) values ('${group}', '["principal:${dev}"]'::jsonb, 'human', '{}', 'test group', 'test') returning name`)
  const posted = await botA.send('post_quest', { title: `re ${nonce()}`, brief: 'B.', done_when: 'D.', context: 'work', readers: group }), id = questIdOf(posted.text)
  const row = () => sql(`select claimed_by, started_at is not null as started, started_from from memory.quest where id = ${id}`)[0]
  const lapse = () => sql(`update memory.quest set lease_until = now() - interval '1 minute' where id = ${id} returning id`)
  sql(`update memory.quest set started_at = now(), started_from = 'desk' where id = ${id} returning id`)
  assert.equal((await botA.send('claim_quest', { id })).error, false)
  lapse()
  assert.equal((await botA.send('claim_quest', { id })).error, false)
  assert.deepEqual(row(), { claimed_by: nameA, started: true, started_from: 'desk' })
  // The other bot's chat is another one, on the same credential.
  lapse()
  assert.equal((await botB.send('claim_quest', { id })).error, false)
  assert.deepEqual(row(), { claimed_by: nameB, started: false, started_from: null })
  lapse()
  sql(`update memory.access_group set members = '["role:nobody"]' where name = '${group}' returning name`)
  for (const s of [botA, botB]) assert.equal((await s.send('claim_quest', { id })).text, `No quest #${id}.`)
})
