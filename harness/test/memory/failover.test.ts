/**
 * Tier 3: R91 (#96), when Gemini can't answer, OpenAI does, against the real memory function. The fake Gemini answers 402 to
 * everything, as it did on 2026-12-21 when its prepaid credit ran out. failover_test.ts covers the judge alone.
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { bedFor, idOf, marker, note } from './bed.ts'
import { putSecret } from './billing.ts'
import { SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'
import { WEN_ID } from './tenants.ts'

let memory: RealMemory

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({}, { openai: { geminiStatus: 402 } })
  putSecret('gemini_key', 'fake-gemini-key')
})

after(async () => {
  await memory?.close()
})

const told = () => sql(`select body from memory.message where owner_id = '${WEN_ID}' and sender = 'memory' and recipient = 'wen' and body like 'Gemini%'`)

test('R91: a note survives the outage', { skip: SKIP }, async () => {
  const s = await bedFor(memory).mcp(), word = marker()
  const kept = await s.tool('remember', note(`Kept through an outage ${word}`, { body: `The ${word} setting is on.` }))
  assert.match(kept.text, /^Remembered/, kept.text)
  const found = await s.tool('recall', { query: `${word} setting` })
  assert.ok(found.text.includes(idOf(kept.text)), found.text)
  const judged = memory.openai.calls.filter((c) => c.path === '/decisions')
  assert.ok(judged.some((c) => c.api === 'gemini') && judged.some((c) => c.api === 'openai' && c.tokens > 0))
  assert.ok(!/filter-failed/.test(found.text), found.text)
})

test('R91: Wen hears once a day', { skip: SKIP }, async () => {
  // Two more instances meet the same outage, each for the first time.
  for (let i = 0; i < 2; i++) {
    const other = await startSibling(memory)
    try {
      const s = await bedFor({ ...memory, url: other.url }).mcp()
      assert.match((await s.tool('remember', note(`Another instance ${marker()}`))).text, /^Remembered/)
    } finally {
      await other.close()
    }
  }
  const notes = told()
  assert.equal(notes.length, 1, JSON.stringify(notes))
  assert.match(notes[0].body, /402/)
  sql(`update memory.setting set value = (now() - interval '25 hours')::text where name = 'gemini_alert_at'`)
  const other = await startSibling(memory)
  try {
    const s = await bedFor({ ...memory, url: other.url }).mcp()
    await s.tool('remember', note(`The next day ${marker()}`))
    assert.equal(told().length, 2)
  } finally {
    await other.close()
  }
})

test("the Gemini alert reaches clyde's inbox", { skip: SKIP }, async () => {
  const { tool } = await bedFor(memory).mcp(memory.token, 'clyde-app')
  const r = await tool('register_agent', { name: 'clyde', context: 'personal', surface: 'claude-code', description: "Reads Clyde's own alerts." })
  assert.equal(r.error, false, r.text)
  const alerts = told().length, got = await tool('check_messages', {})
  assert.ok(alerts > 0)
  assert.equal(got.text.match(/^- #\d+ from memory .*: Gemini answers 402/gm)?.length, alerts, got.text)
})

test('a key Gemini quotes never reaches the alert, whole or cut', { skip: SKIP }, async () => {
  // z, because marker() only uses a to p: the random title in the log can't look like the key.
  const key = 'AIza' + 'z'.repeat(35)
  sql(`update memory.setting set value = (now() - interval '25 hours')::text where name = 'gemini_alert_at'`)
  // The alert quotes 200 characters of the answer, and the key starts inside them and ends past them.
  memory.openai.options.geminiSays = `${'w'.repeat(140)} The key '${key}' has no credit.`
  const other = await startSibling(memory), had = told().length
  try {
    const s = await bedFor({ ...memory, url: other.url }).mcp()
    await s.tool('remember', note(`Quoted key ${marker()}`))
    const alerts = told()
    assert.equal(alerts.length, had + 1)
    const said = alerts.filter((a) => a.body.includes('www'))
    assert.equal(said.length, 1)
    assert.match(said[0].body, /\[redacted:google-key\]/)
    assert.doesNotMatch(said[0].body, /AIza|zzz/)
    assert.doesNotMatch(other.log(), /AIza|zzz/)
  } finally {
    delete memory.openai.options.geminiSays
    await other.close()
  }
})
