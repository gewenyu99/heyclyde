/**
 * Tier 3's unit tests of R91 (#96): when Gemini can't answer, OpenAI does. Run with `deno test`, with no database: fetch is
 * stubbed, and the note to Wen goes to a list.
 */
import assert from 'node:assert/strict'
import { GEMINI_JUDGE_VERSION, JUDGE_VERSION, reaction, relevanceWithVersion, screen, wakeGemini } from '../../../memory/supabase/functions/memory/judge.ts'

type Reply = { status?: number; body?: unknown } | 'drops'

/** What each provider answers the three questions with, yes to all of them. */
function yes(gemini: boolean, body: any): unknown {
  if (gemini) {
    return { answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, body.questions[k].type === 'choice' ? { choice: '1' } : { noul: k.startsWith('i') && /\d/.test(k) || k === 'pushback' ? 0.9 : 0.1 }])),
      usage: { total_input_tokens: 10 } }
  }
  return { answers: body.questions.map((q: any) => q.type === 'choice' ? { name: q.name, type: 'choice', choice: q.choices[1].value }
    : { name: q.name, type: 'predicate', probability: /^i\d+$/.test(q.name) || q.name === 'pushback' ? 0.8 : 0.1 }), usage: { input_tokens: 20 } }
}

async function bed(replies: { gemini?: Reply; openai?: Reply }, fn: (b: {
  asked: { gemini: number; openai: number }; metered: string[]; told: string[]; deps: any; replies: { gemini?: Reply; openai?: Reply }
}) => Promise<void>) {
  const original = globalThis.fetch
  const env = ['MEMORY_OPENAI_URL', 'MEMORY_GEMINI_URL', 'MEMORY_GEMINI_KEY'].map((k) => [k, Deno.env.get(k)] as const)
  Deno.env.set('MEMORY_OPENAI_URL', 'http://openai.test/v1')
  Deno.env.set('MEMORY_GEMINI_URL', 'http://gemini.test/v1beta')
  Deno.env.delete('MEMORY_GEMINI_KEY')
  const asked = { gemini: 0, openai: 0 }, metered: string[] = [], told: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const gemini = String(input).startsWith('http://gemini.test')
    asked[gemini ? 'gemini' : 'openai']++
    const reply = replies[gemini ? 'gemini' : 'openai']
    if (reply === 'drops') throw new TypeError('connection reset')
    const body = JSON.parse(String(init?.body))
    return new Response(JSON.stringify(reply?.body ?? (reply?.status ? { error: { message: 'no' } } : yes(gemini, body))), { status: reply?.status ?? 200 })
  }) as typeof fetch
  wakeGemini()
  try {
    await fn({
      asked, metered, told, replies,
      deps: {
        assertBudget: async () => {},
        meter: async (_kind: string, _tokens: number, model?: string) => { metered.push(String(model)) },
        readSecret: async (name: string) => name === 'gemini_key' ? 'g' : '',
        tellWen: async (note: string) => { told.push(note) },
      },
    })
  } finally {
    globalThis.fetch = original
    wakeGemini()
    for (const [k, v] of env) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
  }
}

const ITEMS = [{ id: 'a', text: 'A.' }]

Deno.test("R91: OpenAI answers when Gemini can't", async () => {
  for (const gemini of [{ status: 402 }, { status: 429 }, { status: 500 }, { status: 503 }, 'drops'] as Reply[]) {
    const calls: [string, (deps: any) => Promise<unknown>, unknown][] = [
      ['screen', (deps) => screen('A plain note.', deps), null],
      ['relevance', (deps) => relevanceWithVersion('q', ['one'], 'judge_recall', deps), { judgeVersion: JUDGE_VERSION, scores: [0.8] }],
      ['reaction', (deps) => reaction('No, wrong.', ITEMS, deps), { pushback: true, p: 0.8, cause: 'a' }],
    ]
    for (const [name, call, want] of calls) {
      await bed({ gemini }, async ({ asked, metered, deps }) => {
        assert.deepEqual(await call(deps), want, `${name} with Gemini ${JSON.stringify(gemini)}`)
        assert.deepEqual(asked, { gemini: 1, openai: 1 })
        assert.deepEqual(metered, ['gpt-6-luna'])
      })
    }
  }
})

Deno.test('R91: a safety block is an answer, not an outage', async () => {
  await bed({ gemini: { status: 400, body: { error: { code: 'safety' } } } }, async ({ asked, told, deps }) => {
    assert.match(String(await screen('Something blocked.', deps)), /Gemini safety block \(safety\)/)
    assert.deepEqual(asked, { gemini: 1, openai: 0 })
    assert.deepEqual(told, [])
  })
})

Deno.test('R91: with both down, writes still fail closed', async () => {
  await bed({ gemini: { status: 500 }, openai: { status: 500 } }, async ({ deps }) => {
    await assert.rejects(screen('A plain note.', deps), /Gemini Decisions 500/)
    // Resting, too: OpenAI is asked first, then Gemini, and neither answers.
    await assert.rejects(screen('A plain note.', deps), /OpenAI Decisions 500/)
  })
})

Deno.test('R91: a failed provider rests for a minute', async () => {
  const now = Date.now
  try {
    await bed({ gemini: { status: 503 } }, async ({ asked, replies, deps }) => {
      const at = now()
      Date.now = () => at
      await screen('One.', deps)
      Date.now = () => at + 1000
      await screen('Two.', deps)
      assert.deepEqual(asked, { gemini: 1, openai: 2 }, 'no second call to a provider that failed a second ago')
      Date.now = () => at + 61_000
      delete replies.gemini
      assert.equal((await relevanceWithVersion('q', ['one'], 'judge_recall', deps)).judgeVersion, GEMINI_JUDGE_VERSION)
      assert.deepEqual(asked, { gemini: 2, openai: 2 })
    })
    // A 400 is about one question, so the next goes to Gemini.
    await bed({ gemini: { status: 400 } }, async ({ asked, replies, deps }) => {
      await screen('One.', deps)
      delete replies.gemini
      await screen('Two.', deps)
      assert.deepEqual(asked, { gemini: 2, openai: 1 })
    })
  } finally {
    Date.now = now
  }
})

Deno.test('R91: Wen hears of what only he can fix', async () => {
  await bed({ gemini: { status: 402 } }, async ({ told, deps }) => {
    await screen('One.', deps)
    assert.equal(told.length, 1)
    assert.match(told[0], /Gemini answers 402/)
  })
  await bed({ gemini: { status: 503 } }, async ({ told, deps }) => {
    await screen('One.', deps)
    assert.deepEqual(told, [])
  })
})

Deno.test('a key Gemini quotes is redacted wherever the alert cuts its words', async () => {
  const key = 'AIza' + 'k'.repeat(35)
  // The cut is at 200 characters. The key ends before it, on it, runs over it by more and more, and starts after it.
  for (const pad of [100, 138, 139, 150, 165, 176, 190]) {
    await bed({ gemini: { status: 403, body: { error: { message: `${'w'.repeat(pad)} '${key}' is suspended.` } } } }, async ({ told, deps }) => {
      await screen('A plain note.', deps)
      assert.equal(told.length, 1)
      assert.doesNotMatch(told[0], /AIza|kkk/, `after ${pad} characters: ${told[0]}`)
      if (pad <= 150) assert.match(told[0], /\[redacted:google-key\]/, `after ${pad} characters`)
    })
  }
})

Deno.test('every form of Google key is redacted wherever the alert cuts its words', async () => {
  for (const key of ['AIza' + 'k'.repeat(34) + '-', 'AQ.' + 'k'.repeat(48), 'AQ.' + 'k'.repeat(47) + '-']) {
    for (const quote of ['', "'", '"']) {
      for (const pad of [100, 138, 139, 150, 165, 176, 190]) {
        await bed({ gemini: { status: 403, body: { error: { message: `${'w'.repeat(pad)} ${quote}${key}${quote} is suspended.` } } } }, async ({ told, deps }) => {
          await screen('A plain note.', deps)
          assert.equal(told.length, 1)
          assert.doesNotMatch(told[0], /AIza|AQ\.|kkk/, `after ${pad} characters: ${told[0]}`)
          if (pad <= 150) assert.match(told[0], /\[redacted:google-key\]/, `after ${pad} characters`)
        })
      }
    }
  }
})
