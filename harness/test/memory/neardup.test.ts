/**
 * Tier 3: R16 (like-vincent#19, amended 2026-12-19), near-duplicate notes. A note an agent remembers that is 0.90 or more similar
 * to a note from the past 7 days, by the same owner and in the same project, is saved, and the reply names the older note and
 * suggests supersedes. The fake embedder hashes words into the vector, so notes that share nearly every word sit above 0.90.
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { bedFor, idOf, nonce, note, type Answer } from './bed.ts'
import { SKIP, sql, startRealMemory, type RealMemory } from './server.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

let memory: RealMemory
let tool: (name: string, args: Record<string, unknown>) => Promise<Answer>
let bed: ReturnType<typeof bedFor>

before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  bed = bedFor(memory)
  tool = (await bed.mcp()).tool
})

after(async () => {
  await memory?.close()
})

/** n words no other note has: letters only, so no tokenizer splits them. */
const fresh = (n: number) => Array.from({ length: n }, () => 'zq' + randomUUID().replaceAll('-', '').replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]).slice(0, 10))
/** A 40-word body, and the same body with its last word swapped. */
function pair() {
  const w = fresh(41)
  return { a: w.slice(0, 40).join(' ') + '.', b: [...w.slice(0, 39), w[40]].join(' ') + '.' }
}
const SIMILAR = /^Similar note: (\S+) \("[^"]*", similarity (\d\.\d\d), from the past 7 days\)\. The note was still saved\. If it replaces \1, remember it with supersedes: \["\1"\]\.$/m
const remember = async (fields: Record<string, unknown>) => {
  const r = await tool('remember', note(`near ${nonce()}`, fields))
  assert.equal(r.error, false, r.text)
  return { id: idOf(r.text), text: r.text }
}
const embedCalls = (from: number) => memory.openai.calls.slice(from).filter((c) => c.path === '/embeddings' || /batchEmbedContents/.test(c.path)).length

test('R16 near-duplicate notes are flagged, and saved', { skip: SKIP }, async () => {
  const { a, b } = pair()
  const first = await remember({ body: a })
  assert.doesNotMatch(first.text, /Similar note/)
  const from = memory.openai.calls.length
  const second = await remember({ body: b })
  const m = SIMILAR.exec(second.text)
  assert.ok(m, second.text)
  assert.equal(m[1], first.id)
  assert.ok(Number(m[2]) >= 0.9, m[2])
  assert.equal(sql(`select count(*)::int as n from memory.entry where id = '${second.id}'`)[0].n, 1, 'the write was not blocked')
  assert.equal(embedCalls(from), 1, 'one embedding request per remember')
})

test('R16 a different note, an older note, a supersedes write and another project are not flagged', { skip: SKIP }, async () => {
  // Unrelated words.
  await remember({ body: pair().a })
  assert.doesNotMatch((await remember({ body: pair().a })).text, /Similar note/)
  // 8 days old.
  const old = pair()
  const o = await remember({ body: old.a })
  sql(`update memory.entry set created_at = now() - interval '8 days' where id = '${o.id}'`)
  assert.doesNotMatch((await remember({ body: old.b })).text, /Similar note/)
  // Already replaces it.
  const sup = pair()
  const s = await remember({ body: sup.a })
  assert.doesNotMatch((await remember({ body: sup.b, supersedes: [s.id] })).text, /Similar note/)
  // Another project.
  const other = pair()
  await remember({ body: other.a })
  const proj = await remember({ pattern: 'projects', title: `elsewhere ${nonce()}`, body: 'Another project.' })
  assert.doesNotMatch((await remember({ body: other.b, project: proj.id })).text, /Similar note/)
})

test('R16 another owner\'s near-identical note is never named', { skip: SKIP }, async () => {
  const id = randomUUID(), email = `nd-${randomUUID().slice(0, 8)}@example.com`, token = `dev-nd-${randomBytes(10).toString('hex')}`
  sql(`insert into memory.allowed_email (email, plan) values ('${email}', 'owner');
    insert into memory.account (owner_id, email, email_confirmed) values ('${id}', '${email}', true);
    insert into memory.device (name, token_sha256, owner_id) values ('nd-box', '${createHash('sha256').update(token).digest('hex')}', '${id}')`)
  const { a, b } = pair()
  const mine = await remember({ body: a })
  const theirs = (await bed.mcp(token)).tool
  const r = await theirs('remember', note(`near ${nonce()}`, { body: b }))
  assert.equal(r.error, false, r.text)
  assert.doesNotMatch(r.text, /Similar note/)
  assert.equal(r.text.includes(mine.id), false)
})

test('R16 the check stays quick with 2,000 recent notes in the project', { skip: SKIP }, async () => {
  const { a, b } = pair()
  const first = await remember({ body: a })
  sql(`insert into memory.entry (owner_id, id, pattern, title, body, authority, scope, sensitivity, lang, valid_from, source_id,
      evidence_kind, evidence, evidence_sha256, project, origin, kind, confidence, chances_left, category)
    select owner_id, 'nd-seed-' || i, pattern, title || ' ' || i, body || ' seed ' || i, authority, scope, sensitivity, lang, valid_from,
      source_id, evidence_kind, evidence, evidence_sha256, project, origin, kind, confidence, chances_left, category
    from memory.entry, generate_series(1, 2000) i where id = '${first.id}'`)
  try {
    const times: number[] = []
    let flagged = 0
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      const r = await remember({ body: `${b} ${fresh(1)[0]}` })
      times.push(performance.now() - t0)
      if (SIMILAR.test(r.text)) flagged++
    }
    times.sort((x, y) => x - y)
    assert.equal(flagged, 5, 'each write names a similar note')
    assert.ok(times[2] <= 3_000, `median remember ${times[2].toFixed(0)} ms`)
  } finally {
    sql(`delete from memory.link where src like 'nd-seed-%' or dst like 'nd-seed-%'; delete from memory.entry where id like 'nd-seed-%'`)
  }
})

test('R16 with the embedding budget spent, remember saves and names nothing', { skip: SKIP }, async () => {
  const { a, b } = pair()
  await remember({ body: a })
  sql(`insert into memory.openai_usage (month, kind, tokens) values (date_trunc('month', now())::date, 'embed', 1000000000)
    on conflict (month, kind) do update set tokens = excluded.tokens`)
  try {
    const r = await remember({ body: b })
    assert.doesNotMatch(r.text, /Similar note/)
    assert.equal(sql(`select count(*)::int as n from memory.entry where id = '${r.id}'`)[0].n, 1)
  } finally {
    sql(`delete from memory.openai_usage where kind = 'embed'`)
  }
})
