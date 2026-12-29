/**
 * Tier 3's unit tests of R87 (like-vincent #92), run with `deno test`: the stage clock, and the query's embedding running while
 * the keyword and title searches run. The database is a stand-in that answers each statement by its text, so a test decides when
 * a statement returns and sees every one that is sent.
 */
import assert from 'node:assert/strict'
import { embed } from '../../../memory/supabase/functions/memory/embed.ts'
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
/** A postgres.js stand-in for a request's transaction. A tagged template is a fragment until it's awaited, and a statement then. It
 * has one connection, so a statement runs once those before it have answered. `sent` holds each statement that ran. */
function fakeDb(answer: (text: string) => unknown[] | Promise<unknown[]>) {
  const sent: string[] = []
  let last: Promise<unknown> = Promise.resolve()
  const flat = (v: unknown) => v && typeof v === 'object' && 'text' in v ? (v as Fragment).text : '?'
  const db = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((out, s, i) => out + s + (i < values.length ? flat(values[i]) : ''), '')
    return {
      text,
      then(ok: (rows: unknown[]) => unknown, bad: (e: unknown) => unknown) {
        const mine = last.then(() => {
          sent.push(text)
          return answer(text)
        })
        last = mine.catch(() => {})
        return mine.then(ok, bad)
      },
    }
  }
  return { db: Object.assign(db, { unsafe: (text: string) => ({ text }) }) as any, sent }
}

const PARAMS = { candidates: 10, vecWeight: 1.5, rrfK: 10, scopeBoost: 3, trialItems: 3, otherRunFactor: 1, globalAgentDraftFactor: 1 } as any
const QUERY = 'oolong water temperature'
const isVector = (t: string) => t.includes('with near as'), isKeyword = (t: string) => t.includes('ts_rank_cd'), isTitle = (t: string) => t.includes('with pats as')
const rows = (...ids: string[]) => ids.map((id) => ({ id, unembedded: false }))
const search = (db: any, embedQuery: (q: string, sent: () => void) => Promise<{ vec: number[]; model: string }>) =>
  (hybridSearch as any)(db, QUERY, null, PARAMS, null, undefined, QUERY, embedQuery) as Promise<[[string, number, null][], string | null, any]>
const VECTOR = { vec: [1, 0], model: 'fake' }

/** A promise and what resolves it. */
function gate() {
  let open = () => {}
  const passed = new Promise<void>((r) => open = r)
  return { open, passed }
}

// The budget check before the provider call and the metering after it use the request's one connection too. So the keyword search
// here answers only once the provider has the request, and the provider only once the title search has been sent. Any order but
// budget, provider call, searches, metering never finishes.
Deno.test('R87 the embedding overlaps the keyword and title searches', async () => {
  const asked = gate(), titled = gate()
  const { db, sent } = fakeDb(async (t) => {
    if (isKeyword(t)) {
      await asked.passed
      return rows('a', 'b')
    }
    if (isTitle(t)) {
      titled.open()
      return rows('b')
    }
    return isVector(t) ? rows('c', 'a') : []
  })
  const embedQuery = async (q: string, onSend: () => void) => {
    await sleep(5) // The provider's key, read from Vault on a connection of its own, as a cold isolate does.
    const [vec] = await embed([q], {
      assertBudget: async () => void await db`budget`,
      meter: async () => void await db`meter`,
      readSecret: async (name: string) => name === 'gemini_key' ? 'key' : '',
      sent: onSend,
    } as any)
    return { vec, model: 'fake' }
  }
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    asked.open()
    await titled.passed
    return Response.json({ embeddings: [{ values: [1, ...new Array(1023).fill(0)] }], usageMetadata: { totalTokenCount: 4 } })
  }) as typeof fetch
  try {
    const [ranked, degraded, trace] = await within(2000, search(db, embedQuery))
    assert.equal(degraded, null)
    assert.deepEqual(trace.vec.map((r: any) => r.id ?? r[0]), ['c', 'a'], 'the vector search ran on the embedding')
    assert.deepEqual(ranked.map(([id]) => id).sort(), ['a', 'b', 'c'])
    const kinds = sent.map((t) => isKeyword(t) ? 'keyword' : isTitle(t) ? 'title' : isVector(t) ? 'vector' : t)
    assert.deepEqual(kinds, ['budget', 'keyword', 'title', 'meter', 'vector'])
  } finally {
    globalThis.fetch = original
  }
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

Deno.test('a clock names the stages still running and how long each has been, and only those', async () => {
  await staged(async (times: () => Record<string, number>, running: () => Record<string, number>) => {
    assert.deepEqual(running(), {})
    await stage('over', () => sleep(20))
    const open = stage('open', () => sleep(60))
    await sleep(30)
    const now = running()
    assert.deepEqual(Object.keys(now), ['open'])
    assert.ok(now.open >= 25 && Number.isInteger(now.open), `open ${now.open}`)
    assert.equal(times().open, 0, 'its time counts once it ends')
    await open
    assert.deepEqual(running(), {})
  })
})

Deno.test('R87 stages.ts reads no database', async () => {
  const source = await Deno.readTextFile(STAGES)
  const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1])
  assert.deepEqual(imports, ['node:async_hooks'])
})
