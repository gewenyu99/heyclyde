import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { request } from '../../src/request.ts'
import { bearer, idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner } from './cleanup-bed.ts'
import { exec, SKIP, sql, startSibling, startStorageBed, type RealMemory } from './server.ts'

const BEFORE = '466e2a385569aa6254c31c10c37d150106caa838', WITH_266 = '9395a113445cce59c06d288705736c249c3508d2', FN = 'memory/supabase/functions/memory'
const OLD = 'c0d7bd5fc610', MIDDLE = 'ef2c848b1b7a', NEW = '2cb3854a1c0e'
const lacks = [BEFORE, WITH_266].find((commit) => spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: repoRoot() }).status !== 0)
const OFF = SKIP || lacks !== undefined && `${lacks} isn't in this clone`

type Sibling = Awaited<ReturnType<typeof startSibling>>
let memory: RealMemory, older: Sibling, middle: Sibling
const dirs: string[] = []
async function serverAt(commit: string) {
  const dir = mkdtempSync(join(tmpdir(), 'clyde-older-'))
  dirs.push(dir)
  execFileSync('sh', ['-c', `git archive ${commit} ${FN} | tar -xf - -C '${dir}'`], { cwd: repoRoot() })
  return startSibling(memory, {}, join(dir, FN, 'index.ts'))
}
before(async () => {
  if (OFF) return
  memory = await startStorageBed({})
  older = await serverAt(BEFORE)
  middle = await serverAt(WITH_266)
})
after(async () => {
  await older?.close()
  await middle?.close()
  await memory?.close()
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }))
})

const A = 'a'.repeat(39) + '1', B = 'b'.repeat(39) + '2', C = 'c'.repeat(39) + '3'
const pin = (...paths: string[]) => ({ repo: 'acme/site', paths, verify: 'npm test' })
const PROOF = { evidence: 'Run 7: two sends became one.', ...pin('src/send.ts') }
const FIRST_100 = ['A skip no agents here', 'C skip no calls here', 'D skip no tables here', 'E01-E04 skip nothing rendered', 'B01-B02 skip no partial results', 'B03 supported run 7', 'B04 supported run 7']
const OTHER_158 = ['E05-E11 skip nothing rendered', ...[...'GLNPRSTUX'].map((family) => `${family} skip one text fixture only`)]
const ALL_258 = [...FIRST_100, ...OTHER_158]
const ALL_266 = ALL_258.map((row) => row.replace('E05-E11', 'E05-E18'))
const OTHER_166 = ALL_266.slice(FIRST_100.length)
const ADDED_LAST = ['G34 supported run 9', 'L12-L16 skip no workers', 'N11-N14 skip no load']

type Reply = { text: string; error: boolean }
const ok = (reply: Reply) => {
  assert.ok(!reply.error, reply.text)
  return reply.text
}
const refused = (reply: Reply, why: RegExp) => {
  assert.equal(reply.error, true, reply.text)
  assert.match(reply.text, why)
}

async function crew(tag: string) {
  const owner = newOwner(tag), servers = { older: older.url, middle: middle.url, newer: memory.url }
  let url = servers.older
  const agent = async (name: string) => {
    const token = `device-${nonce()}${nonce()}`
    exec(`insert into memory.device (name, token_sha256, owner_id) values ('${tag}-${name}', '${sha256(token)}', '${owner.id}')`)
    const { session } = await bedOf({ ...memory, url }).open({ id: owner.id, token }, { name: `${tag}-${name}` })
    const send = async (tool: string, args: Record<string, unknown>): Promise<Reply> => {
      const r = await request('POST', `${url}/mcp`, { headers: { ...bearer(token), 'mcp-session-id': session }, timeoutMs: 60_000,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } } })
      const { result, error } = JSON.parse(r.text)
      return { text: String(result?.content[0].text ?? error.message), error: Boolean(error ?? result.isError) }
    }
    const read = async () => JSON.parse(ok(await send('list_quests', { record: id })))
    return {
      send, read,
      claim: (activity?: string) => send('claim_quest', { id, ...(activity ? { activity } : {}) }),
      write: async (rev: string, record: object) => send('update_quest', { id, note: 'step', record: { base: (await read()).version, rev, source: 'turn', ...record } }),
      giveBack: async () => ok(await send('abandon_quest', { id, reason: 'Handed on.' })),
      finish: async () => {
        const entry_id = idOf(ok(await send('remember', { pattern: 'observations', title: `${tag} ${name} result`, body: 'One send per invite.', evidence: 'Run 7.' })))
        return send('complete_quest', { id, evidence: 'One send in run 7.', entry_id })
      },
    }
  }
  let id = 0
  const coder = await agent('coder'), checker = await agent('checker'), third = await agent('third')
  id = Number(/#(\d+)/.exec(ok(await coder.send('post_quest', { title: 'Send once', brief: 'A retry sends twice.', done_when: 'One send.' })))![1])
  const build = async () => {
    ok(await coder.claim('implement'))
    ok(await coder.write(A, { stage: 'work', risk: 'a late reply', next: 'run it', activity: 'implement' }))
    ok(await coder.write(B, { from: A, handoff: 'verify' }))
    await coder.giveBack()
  }
  return { id, coder, checker, third, build, serve: (which: keyof typeof servers) => void (url = servers[which]) }
}
const state = (id: number) => sql(`select state from memory.quest where id = ${id}`)[0].state
const catalogs = (id: number) => sql(`select body from memory.quest_note where quest_id = ${id} and record_no is not null order by record_no`).map(({ body }) => JSON.parse(body).catalog)
const counts = ({ catalog, coverage, readyForReview }: any) => [catalog, coverage.total, coverage.accounted, readyForReview]

test('all 258 settled before the upgrade: the chat that holds the quest reads the same record, updates it and completes it', { skip: OFF }, async () => {
  const { id, checker, build, serve } = await crew('settled')
  await build()
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: ALL_258 }))
  const was = await checker.read()
  assert.deepEqual(counts(was), [OLD, 258, 258, true])
  serve('newer')
  assert.deepEqual(await checker.read(), was)
  assert.equal(JSON.parse(ok(await checker.write(B, { next: 'complete it' }))).readyForReview, true)
  assert.deepEqual(counts(await checker.read()), [OLD, 258, 258, true])
  ok(await checker.finish())
  assert.deepEqual([state(id), catalogs(id)], ['done', [OLD, OLD, OLD, OLD]])
})

test('all 258 settled before the upgrade: another agent claims it, adds a note and completes it, refused only what it was before', { skip: OFF }, async () => {
  const { id, checker, third, build, serve } = await crew('claimed')
  await build()
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: ALL_258 }))
  await checker.giveBack()
  ok(await third.claim())
  const tries = [{ next: 'complete it' }, { activity: 'verify' }], said = [await third.write(B, tries[0]), await third.write(B, tries[1])]
  assert.ok(said.every(({ error }) => error))
  await third.giveBack()
  serve('newer')
  assert.match(ok(await third.claim()), /Clyde record v3/)
  assert.deepEqual([await third.write(B, tries[0]), await third.write(B, tries[1])], said)
  ok(await third.send('update_quest', { id, note: 'Read the evidence.' }))
  assert.deepEqual(counts(await third.read()), [OLD, 258, 258, true])
  ok(await third.finish())
  assert.equal(state(id), 'done')
})

test('100 of 258 settled before the upgrade: the same chat retries a lost reply, settles the other 158 and completes it', { skip: OFF }, async () => {
  const { id, checker, build, serve } = await crew('partly')
  await build()
  ok(await checker.claim('verify'))
  const lost = { id, note: 'step', record: { base: 2, rev: B, source: 'turn', activity: 'verify', ...PROOF, checks: FIRST_100 } }
  ok(await checker.send('update_quest', lost))
  serve('newer')
  assert.equal(JSON.parse(ok(await checker.send('update_quest', lost))).duplicate, true)
  assert.deepEqual(counts(await checker.read()), [OLD, 258, 100, false])
  refused(await checker.finish(), /checks resolved/)
  refused(await checker.write(B, { checks: ['X09 supported run 8'], ...pin('src/send.ts') }), /Unknown check X09/)
  ok(await checker.write(B, { checks: OTHER_158 }))
  assert.deepEqual(counts(await checker.read()), [OLD, 258, 258, true])
  ok(await checker.finish())
  assert.equal(state(id), 'done')
})

test('100 of 258 settled before the upgrade: another agent takes the verify over and completes it', { skip: OFF }, async () => {
  const { id, checker, third, build, serve } = await crew('takeover')
  await build()
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: FIRST_100 }))
  await checker.giveBack()
  serve('newer')
  ok(await third.claim('verify'))
  ok(await third.write(B, { activity: 'verify', checks: OTHER_158 }))
  const now = await third.read()
  assert.deepEqual([...counts(now), now.independence], [OLD, 258, 258, true, 'separate agent'])
  ok(await third.finish())
  assert.equal(state(id), 'done')
})

test('a repair after the upgrade keeps the checks it did not touch and the 258', { skip: OFF }, async () => {
  const { id, coder, checker, build, serve } = await crew('repair')
  await build()
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: ALL_258.filter((row) => !row.startsWith('B04')) }))
  ok(await checker.write(B, { checks: ['B04 contradicted two sends in run 8'], ...pin('src/price.ts'), handoff: 'implement' }))
  await checker.giveBack()
  serve('newer')
  ok(await coder.claim('implement'))
  ok(await coder.write(C, { activity: 'implement', from: B, repo: 'acme/site', changed: ['src/price.ts'], handoff: 'verify' }))
  assert.deepEqual(counts(await coder.read()), [OLD, 258, 1, false])
  await coder.giveBack()
  ok(await checker.claim('verify'))
  ok(await checker.write(C, { activity: 'verify', evidence: 'Run 9: one send.', ...pin('src/price.ts'), checks: ALL_258.filter((row) => !row.startsWith('B03')) }))
  ok(await checker.finish())
  assert.equal(state(id), 'done')
})

test('all 266 settled before the upgrade: the record reads the same and the quest completes', { skip: OFF }, async () => {
  const { id, checker, build, serve } = await crew('settled266')
  serve('middle')
  await build()
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: ALL_266 }))
  const was = await checker.read()
  assert.deepEqual(counts(was), [MIDDLE, 266, 266, true])
  serve('newer')
  assert.deepEqual(await checker.read(), was)
  ok(await checker.write(B, { next: 'complete it' }))
  assert.deepEqual(counts(await checker.read()), [MIDDLE, 266, 266, true])
  ok(await checker.finish())
  assert.deepEqual([state(id), catalogs(id)], ['done', [MIDDLE, MIDDLE, MIDDLE, MIDDLE]])
})

test('100 of 266 settled before the upgrade: a lost reply is retried, the other 166 are settled and the quest completes', { skip: OFF }, async () => {
  const { id, checker, build, serve } = await crew('partly266')
  serve('middle')
  await build()
  ok(await checker.claim('verify'))
  const lost = { id, note: 'step', record: { base: 2, rev: B, source: 'turn', activity: 'verify', ...PROOF, checks: FIRST_100 } }
  ok(await checker.send('update_quest', lost))
  serve('newer')
  assert.equal(JSON.parse(ok(await checker.send('update_quest', lost))).duplicate, true)
  assert.deepEqual(counts(await checker.read()), [MIDDLE, 266, 100, false])
  refused(await checker.finish(), /checks resolved/)
  for (const check of ['G34', 'L12', 'L16', 'N11', 'N14']) refused(await checker.write(B, { checks: [`${check} supported run 8`], ...pin('src/send.ts') }), new RegExp(`Unknown check ${check}`))
  ok(await checker.write(B, { checks: OTHER_166 }))
  assert.deepEqual(counts(await checker.read()), [MIDDLE, 266, 266, true])
  ok(await checker.finish())
  assert.equal(state(id), 'done')
})

test('the last event of a 266 record was erased before the upgrade: it goes on and completes on the 266', { skip: OFF }, async () => {
  const { id, coder, checker, third, build, serve } = await crew('erased266')
  serve('middle')
  await build()
  ok(await checker.claim('verify'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: ALL_266 }))
  exec(`update memory.quest_note set body = '[redacted]' where quest_id = ${id} and record_no = 3`)
  const was = await checker.read()
  assert.deepEqual([...counts(was), was.unreadable], [MIDDLE, 266, 0, false, 1])
  serve('newer')
  assert.deepEqual(await checker.read(), was)
  refused(await checker.finish(), /checks resolved/)
  await checker.giveBack()
  ok(await coder.claim('implement'))
  ok(await coder.write(`${B}/run2`, { from: B, activity: 'implement', handoff: 'verify' }))
  await coder.giveBack()
  refused(await checker.claim('verify'), /another agent verifies it/)
  ok(await third.claim('verify'))
  ok(await third.write(`${B}/run2`, { activity: 'verify', ...PROOF, checks: ALL_266 }))
  assert.deepEqual(counts(await third.read()), [MIDDLE, 266, 266, true])
  ok(await third.finish())
  assert.equal(state(id), 'done')
})

test('a quest whose record begins after the upgrade needs all 276', { skip: OFF }, async () => {
  const { id, checker, build, serve } = await crew('fresh')
  serve('newer')
  await build()
  ok(await checker.claim('verify'))
  const only266 = ALL_266.map((row) => row.replace('G skip', 'G01-G33 skip').replace('L skip', 'L01-L11 skip').replace('N skip', 'N01-N10 skip'))
  ok(await checker.write(B, { activity: 'verify', ...PROOF, checks: only266 }))
  const now = await checker.read()
  assert.deepEqual([...counts(now), now.coverage.missing], [NEW, 276, 266, false, 'G34 L12-L16 N11-N14'])
  refused(await checker.finish(), /checks resolved/)
  ok(await checker.write(B, { checks: ADDED_LAST, ...pin('src/send.ts') }))
  assert.deepEqual(counts(await checker.read()), [NEW, 276, 276, true])
  ok(await checker.finish())
  assert.equal(state(id), 'done')
})

for (const [server, began, total, every, others] of [['older', OLD, 258, ALL_258, OTHER_158], ['middle', MIDDLE, 266, ALL_266, OTHER_166]] as const) {
  test(`after a rollback to the server with ${total}, its records go on where they were, and one begun on the 276 is checked again under a new label`, { skip: OFF }, async () => {
    const kept = await crew(`back${total}`)
    kept.serve(server)
    await kept.build()
    ok(await kept.checker.claim('verify'))
    kept.serve('newer')
    ok(await kept.checker.write(B, { activity: 'verify', ...PROOF, checks: FIRST_100 }))
    kept.serve(server)
    assert.deepEqual(counts(await kept.checker.read()), [began, total, 100, false])
    ok(await kept.checker.write(B, { checks: [...others] }))
    ok(await kept.checker.finish())

    const reset = await crew(`reset${total}`)
    reset.serve('newer')
    await reset.build()
    ok(await reset.checker.claim('verify'))
    ok(await reset.checker.write(B, { activity: 'verify', ...PROOF, checks: FIRST_100 }))
    reset.serve(server)
    assert.deepEqual(counts(await reset.checker.read()), [began, total, 0, false])
    refused(await reset.checker.write(B, { checks: [...others] }), /changed revision or checklist/)
    ok(await reset.checker.write(`${B}/run2`, { from: B, ...PROOF, checks: [...every] }))
    ok(await reset.checker.finish())
    assert.deepEqual([state(kept.id), state(reset.id)], ['done', 'done'])
  })
}
