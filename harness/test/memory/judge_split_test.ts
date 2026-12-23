/**
 * Tier 3's unit tests of R88 (like-vincent #93), run with `deno test`: recall's judge asked in one call or in two parallel ones.
 * The judge is a stand-in, so a test sees each call and decides when it answers.
 */
import assert from 'node:assert/strict'

const MODULE = new URL('../../../memory/supabase/functions/memory/judge-split.ts', import.meta.url)
const { judgeSplit, underVersion } = await import(MODULE.href).catch(() => ({})) as any

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const items = (n: number) => Array.from({ length: n }, (_, i) => `item ${i}`)
const scoreOf = (item: string) => Number(item.slice(5)) / 100
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => timer = setTimeout(() => reject(new Error(`nothing after ${ms} ms`)), ms))])
  } finally {
    clearTimeout(timer)
  }
}
/** A judge that scores an item by its number, and records what each call was asked. */
function fakeJudge(before: (call: number) => Promise<void> | void = () => {}, version: (call: number) => string = () => 'v') {
  const calls: { request: string; items: string[] }[] = []
  const judge = async (request: string, asked: string[]) => {
    const call = calls.push({ request, items: asked }) - 1
    await before(call)
    return { scores: asked.map(scoreOf), judgeVersion: version(call) }
  }
  return { judge, calls }
}

Deno.test('R88 a split judge deals every item to one of two calls, in order', async () => {
  for (const n of [2, 7, 40]) {
    const { judge, calls } = fakeJudge()
    const all = items(n)
    const { scores } = await judgeSplit('the request', all, 2, judge)
    assert.equal(calls.length, 2, `${n} items`)
    assert.ok(Math.abs(calls[0].items.length - calls[1].items.length) <= 1)
    assert.deepEqual([...calls[0].items, ...calls[1].items].sort(), [...all].sort())
    assert.deepEqual(calls[0].items, all.filter((_, i) => i % 2 === 0), 'the strongest candidates are shared out')
    assert.deepEqual(scores, all.map(scoreOf))
    for (const c of calls) assert.equal(c.request, 'the request')
  }
})

Deno.test('R88 the two calls run at the same time', async () => {
  let both = () => {}
  const arrived = new Promise<void>((r) => both = r)
  const { judge } = fakeJudge((call) => {
    if (call === 1) both()
    return arrived
  })
  const { scores } = await within(2000, judgeSplit('r', items(6), 2, judge)) as any
  assert.equal(scores.length, 6)
})

// A call left running would write its metering on the request's transaction after it ended, on a connection another tenant may
// hold by then (R49).
Deno.test('R88 one failed call fails the judge after both settle', async () => {
  for (const failing of [0, 1]) {
    let running = 0
    const { judge, calls } = fakeJudge(async (call) => {
      if (call === failing) throw Object.assign(new Error('half is down'), { name: 'HalfDown' })
      running++
      await sleep(200)
      running--
    })
    await assert.rejects(judgeSplit('r', items(6), 2, judge), { name: 'HalfDown' })
    assert.equal(calls.length, 2)
    assert.equal(running, 0, 'the other call had settled')
  }
})

Deno.test('R88 one item or one arm makes one call', async () => {
  for (const [n, split] of [[1, 2], [0, 2], [40, 1]]) {
    const { judge, calls } = fakeJudge()
    const { scores } = await judgeSplit('r', items(n), split, judge)
    assert.deepEqual(calls, [{ request: 'r', items: items(n) }])
    assert.deepEqual(scores, items(n).map(scoreOf))
  }
})

// The judge fails over between providers by the call, so two halves can come from two judges. A shadow's cache keys on the version.
Deno.test('R88 each answer keeps the version of the call that gave it', async () => {
  const { judge } = fakeJudge(() => {}, (call) => call === 0 ? 'A' : 'B')
  const { versions, judgeVersion } = await judgeSplit('r', items(5), 2, judge)
  assert.deepEqual(versions, ['A', 'B', 'A', 'B', 'A'])
  assert.equal(judgeVersion, 'A')
  const judgments = items(5).map((text, i) => ({ id: text, text, p: 0.5, version: versions[i] }))
  assert.deepEqual(underVersion(judgments, judgeVersion).map((j: any) => j.id), ['item 0', 'item 2', 'item 4'])
})
