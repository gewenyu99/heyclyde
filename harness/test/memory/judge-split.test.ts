/**
 * Tier 3: R88 (like-vincent #93), the live test of recall's judge in one call or two, against the real memory function. The fake
 * judge rates each item on its own text, so both arms must serve the same packet, and what differs is the calls and the log.
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { waitFor } from '../helpers.ts'
import { bearer, bedFor } from './bed.ts'
import { FAKE_DOWN, FAKE_IRRELEVANT } from './openai.ts'
import { exec, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'

const SET = 'hybrid.split', SHADOW = 'hybrid.splitshadow', WORD = 'zqsplitjudge', DOWN = 'zqsplitdown'
let memory: RealMemory
/** The same database under a function that always splits, and one that draws, as production does. */
let always: Awaited<ReturnType<typeof startSibling>>, drawn: typeof always

const admin = async (method: string, path: string, body: unknown, status: number) => {
  const r = await request(method, `${memory.url}/api/v1${path}`, { headers: bearer(memory.adminToken), body, timeoutMs: 30_000 })
  assert.equal(r.status, status, r.text)
}
async function allocate(shadow = false) {
  const rows = sql('select id from memory.param_set').map(({ id }) =>
    id === SET ? { param_set: id, role: 'default', weight: 1000 } : { param_set: id, role: shadow && id === SHADOW ? 'shadow' : 'off', weight: 0 })
  await admin('PUT', '/allocation', { rows, by: 'wen' }, 200)
}

/** Notes matching `word`: `n` of them, every third irrelevant to the judge, every second still on trial. */
const seed = (word: string, n: number, broken = '') =>
  exec(`insert into memory.entry (id, pattern, title, body, authority, scope, sensitivity, lang, valid_from, source_id, evidence_kind, evidence,
      evidence_sha256, project, kind, confidence, chances_left)
    select '${word}-' || i, 'observations', '${word} note ' || i, 'Body ' || i || case when i % 3 = 0 then ' ${FAKE_IRRELEVANT}' else '' end ||
        case when i = 1 then ' ${broken}' else '' end,
      'observed', 'global', 'normal', 'en', '2026-11-01', 'src-a', 'assistant', 'seen', 'x', 'proj-tea', 'observation', 0.5, case when i % 2 = 0 then 3 else 0 end
    from generate_series(1, ${n}) i`)

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({ MEMORY_JUDGE_SPLIT_SHARE: '0' })
  always = await startSibling(memory, { MEMORY_JUDGE_SPLIT_SHARE: '1' })
  drawn = await startSibling(memory, { MEMORY_JUDGE_SPLIT_SHARE: '0.5' })
  const trial = { trialItems: 3, trialFloor: 0.5, trialStep: 0.12, settledStep: 0.02 }
  await admin('POST', '/param-sets', { id: SET, parent: 'hybrid.v1', params: trial, note: 'tier 3 R88' }, 201)
  await admin('POST', '/param-sets', { id: SHADOW, parent: 'hybrid.v1', params: { vecWeight: 1 }, note: 'tier 3 R88' }, 201)
  seed(WORD, 24)
  await allocate()
})

after(async () => {
  await always?.close()
  await drawn?.close()
  await memory?.close()
})

const row = (reply: string) => sql(`select candidates, delivered, rejected, on_trial, degraded, openai_tokens, context, packet
  from memory.retrieval where id = '${/^retrieval ([0-9a-f-]{36})/.exec(reply)![1]}'`)[0]

/** One MCP recall on the function at `url`, with every note's chances back at the start, its row and the judge calls it made. */
async function recall(url: string, query = WORD) {
  exec(`update memory.entry set chances_left = 3 where id ~ '^zqsplit.*[02468]$'`)
  const { tool } = await bedFor({ ...memory, url }).mcp()
  const from = memory.openai.calls.length
  const reply = await tool('recall', { query })
  assert.equal(reply.error, false, reply.text)
  const calls = memory.openai.calls.slice(from).filter((c) => !c.headers['x-memory-purpose'])
  return { ...row(reply.text), judge: calls.filter((c) => c.path === '/decisions'), spent: calls.reduce((n, c) => n + c.tokens, 0) } as any
}
const unnumbered = (packet: string) => packet.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<rid>')

test('R88 both arms serve the same packet', { skip: SKIP }, async () => {
  const one = await recall(memory.url), two = await recall(always.url)
  assert.deepEqual([one.judge.length, two.judge.length], [1, 2])
  assert.equal(one.degraded, null)
  assert.equal(two.degraded, null)
  assert.ok(one.delivered.length > 0 && one.rejected.length > 0 && one.on_trial.length === 3, 'the fixture exercises all three lists')
  for (const k of ['candidates', 'delivered', 'rejected', 'on_trial']) assert.deepEqual(two[k], one[k], k)
  assert.equal(unnumbered(two.packet), unnumbered(one.packet))
})

test('R88 each MCP recall draws an arm, logs it and meters both calls', { skip: SKIP }, async () => {
  const rows = [await recall(memory.url), await recall(always.url)]
  assert.deepEqual(rows.map((r) => r.context.judge_split), [1, 2])
  for (let i = 0; i < 40; i++) rows.push(await recall(drawn.url, `${WORD} draw ${i}`))
  const split = rows.slice(2).filter((r) => r.context.judge_split === 2).length
  assert.ok(split >= 8 && split <= 32, `${split} of 40 split`)
  for (const r of rows) {
    assert.equal(r.degraded, null)
    const c = r.context, judged = c.candidates.filter((x: any) => typeof x.judge === 'number')
    assert.equal(r.judge.length, c.judge_split, 'the arm is the number of calls')
    assert.ok(c.judge_items > 20)
    assert.equal(c.judge_items, judged.length)
    assert.equal(c.judge_passed, judged.filter((x: any) => x.judge >= 0.5).length)
    assert.ok(c.judge_passed > 0 && c.judge_passed < c.judge_items)
    assert.equal(r.openai_tokens, r.spent)
  }
})

test('R88 HTTP recalls and shadows keep one call', { skip: SKIP }, async () => {
  const from = memory.openai.calls.length
  const http = await request('POST', `${always.url}/recall`, { headers: bearer(memory.token), body: { query: `${WORD} http` }, timeoutMs: 30_000 })
  assert.equal(http.status, 200, http.text)
  assert.equal(row(http.text).context.judge_split, undefined)
  assert.equal(memory.openai.calls.slice(from).filter((c) => c.path === '/decisions').length, 1)

  await allocate(true)
  try {
    const { tool } = await bedFor({ ...memory, url: always.url }).mcp()
    const id = /^retrieval ([0-9a-f-]{36})/.exec((await tool('recall', { query: `${WORD} shadowed` })).text)![1]
    const shadow = await waitFor(() => sql(`select status, judge_calls from memory.shadow_retrieval where retrieval_id = '${id}'`)[0] ?? null, 30_000, 'the shadow row')
    assert.equal(shadow.status, 'ranked')
    assert.ok(shadow.judge_calls <= 1, `${shadow.judge_calls} calls`)
  } finally {
    await allocate()
  }
})

test('R88 one failed call serves the ranking unfiltered', { skip: SKIP }, async () => {
  // Seeded here, since the note that takes the judge down could rank in for the other tests' queries.
  seed(DOWN, 24, FAKE_DOWN)
  const one = await recall(memory.url, DOWN), two = await recall(always.url, DOWN)
  assert.deepEqual([one.judge.length, two.judge.length], [1, 2])
  assert.equal(two.judge.filter((c: any) => c.tokens > 0).length, 1, 'one of the two calls answered')
  for (const r of [one, two]) {
    assert.match(r.degraded, /filter-failed/)
    assert.equal(r.context.judge_passed, undefined)
    assert.ok(r.context.judge_items > 20)
  }
  assert.equal(two.degraded, one.degraded)
  assert.deepEqual(two.delivered, one.delivered)
  assert.deepEqual(two.rejected, one.rejected)
  assert.deepEqual([one.context.judge_split, two.context.judge_split], [1, 2])
  assert.equal(two.openai_tokens, two.spent, 'the call that answered is still metered')
})
