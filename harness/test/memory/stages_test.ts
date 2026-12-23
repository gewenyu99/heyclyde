/**
 * Tier 3's unit tests of R87 (like-vincent #92), run with `deno test`: the stage clock, and the query's embedding running while
 * the keyword and title searches run. The database is a stand-in that answers each statement by its text, so a test decides when
 * a statement returns and sees every one that is sent.
 */
import assert from 'node:assert/strict'
import { hybridSearch } from '../../../memory/supabase/functions/memory/search.ts'

const STAGES = new URL('../../../memory/supabase/functions/memory/stages.ts', import.meta.url)
const { stage, staged } = await import(STAGES.href).catch(() => ({ stage: undefined, staged: undefined })) as any

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => timer = setTimeout(() => reject(new Error(`nothing after ${ms} ms`)), ms))])
  } finally {
    clearTimeout(timer)
  }
}

type Fragment = { text: string }
/** A postgres.js stand-in. A tagged template is a fragment until it's awaited, and a statement then. `sent` holds each statement. */
function fakeDb(answer: (text: string) => unknown[] | Promise<unknown[]>) {
  const sent: string[] = []
  const flat = (v: unknown) => v && typeof v === 'object' && 'text' in v ? (v as Fragment).text : '?'
  const db = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((out, s, i) => out + s + (i < values.length ? flat(values[i]) : ''), '')
    return {
      text,
      then(ok: (rows: unknown[]) => unknown, bad: (e: unknown) => unknown) {
        sent.push(text)
        return Promise.resolve().then(() => answer(text)).then(ok, bad)
      },
    }
  }
  return { db: Object.assign(db, { unsafe: (text: string) => ({ text }) }) as any, sent }
}

const PARAMS = { candidates: 10, vecWeight: 1.5, rrfK: 10, scopeBoost: 3, trialItems: 3, otherRunFactor: 1, globalAgentDraftFactor: 1 } as any
const QUERY = 'oolong water temperature'
const isVector = (t: string) => t.includes('with near as'), isKeyword = (t: string) => t.includes('ts_rank_cd'), isTitle = (t: string) => t.includes('with pats as')
const rows = (...ids: string[]) => ids.map((id) => ({ id, unembedded: false }))
const search = (db: any, embedQuery: (q: string) => Promise<{ vec: number[]; model: string }>) =>
  (hybridSearch as any)(db, QUERY, null, PARAMS, null, undefined, QUERY, embedQuery) as Promise<[[string, number, null][], string | null, any]>
const VECTOR = { vec: [1, 0], model: 'fake' }

Deno.test('R87 the embedding overlaps the keyword and title searches', async () => {
  let release = () => {}
  const titleSent = new Promise<void>((r) => release = r)
  const { db, sent } = fakeDb((t) => {
    if (isKeyword(t)) return rows('a', 'b')
    if (isTitle(t)) {
      release()
      return rows('b')
    }
    return isVector(t) ? rows('c', 'a') : []
  })
  // The embedding answers only once the title search has been sent, so a search that waits for it first never gets there.
  const [ranked, degraded, trace] = await within(2000, search(db, async () => {
    await titleSent
    return VECTOR
  }))
  assert.equal(degraded, null)
  assert.deepEqual(trace.vec.map((r: any) => r.id ?? r[0]), ['c', 'a'], 'the vector search ran on the embedding')
  assert.deepEqual(ranked.map(([id]) => id).sort(), ['a', 'b', 'c'])
  assert.deepEqual([sent.filter(isKeyword).length, sent.filter(isTitle).length, sent.filter(isVector).length], [1, 1, 1])
})

Deno.test('R87 a failed embedding ranks by keyword and title, degraded', async () => {
  const answer = (vec: string[]) => (t: string) => isKeyword(t) ? rows('a', 'b') : isTitle(t) ? rows('b') : isVector(t) ? rows(...vec) : []
  const whole = fakeDb(answer([])), broken = fakeDb(answer(['c']))
  const [want] = await search(whole.db, async () => VECTOR)
  const boom = Object.assign(new Error('no provider'), { name: 'Boom' })
  const [ranked, degraded] = await search(broken.db, async () => {
    await sleep(5)
    throw boom
  })
  assert.equal(degraded, 'embed-failed: Boom')
  assert.deepEqual(ranked, want)
  assert.equal(whole.sent.filter(isVector).length, 1)
  assert.equal(broken.sent.filter(isVector).length, 0, 'no vector, no vector search')
})

// The embedding's metering writes on the request's transaction. A search that threw without it would let that write reach the
// connection after the transaction ended, when it may already be another tenant's (R49).
Deno.test('R87 a keyword failure waits for the embedding before it throws', async () => {
  let running = 0
  const { db } = fakeDb((t) => {
    if (isKeyword(t)) throw new Error('keyword down')
    return []
  })
  let started = 0
  await assert.rejects(search(db, async () => {
    started++
    running++
    await sleep(100)
    running--
    return VECTOR
  }), /keyword down/)
  assert.equal(started, 1, 'the embedding had started')
  assert.equal(running, 0, 'and had settled when the search threw')
})

Deno.test('R87 stages add up repeats, count an overlap once and keep a failed stage', async () => {
  const ms = await staged(async (times: () => Record<string, number>) => {
    await stage('twice', () => sleep(30))
    await stage('twice', () => sleep(30))
    await Promise.all([stage('overlap', () => sleep(60)), stage('overlap', () => sleep(60))])
    await stage('failed', async () => {
      await sleep(20)
      throw new Error('x')
    }).catch(() => {})
    assert.equal(await stage('value', async () => 7), 7)
    return times()
  })
  assert.ok(ms.twice >= 58, `twice ${ms.twice}`)
  assert.ok(ms.overlap >= 58 && ms.overlap < 115, `overlap ${ms.overlap}`)
  assert.ok(ms.failed >= 18, `failed ${ms.failed}`)
  for (const [k, v] of Object.entries(ms)) assert.ok(Number.isInteger(v), `${k} is ${v}`)
  assert.equal(await stage('outside', async () => 1), 1, 'outside a recall a stage only runs its work')
})

Deno.test('R87 stages.ts reads no database', async () => {
  const source = await Deno.readTextFile(STAGES)
  const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1])
  assert.deepEqual(imports, ['node:async_hooks'])
})
