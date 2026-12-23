/**
 * Tier 3: R95 (#100), an archived note can always be found and opened. 30 archive batches in a fake Supabase Storage, more than
 * the 25 the archive used to look in.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { bedFor, marker, nonce, sha256 } from './bed.ts'
import { exec, SKIP, startSibling, startStorageBed, type RealMemory } from './server.ts'
import { WEN_ID } from './tenants.ts'

const BATCHES = 30
let memory: RealMemory

before(async () => {
  if (SKIP) return
  memory = await startStorageBed()
})

after(async () => {
  await memory?.close()
})

/** `n` batches of one archived note each, oldest first, as the sweep writes them. Returns each note's id and a word of its body. */
function archive(owner: string, n: number) {
  const notes: { id: string; word: string }[] = [], rows: string[] = []
  for (let i = 0; i < n; i++) {
    const id = `cold-${nonce()}`, word = marker()
    const record = {
      id, title: `Archived ${i}`, body: `The ${word} rule.`, evidence: null, evidence_kind: null, evidence_sha256: null, pattern: 'observations', kind: 'observation',
      scope: 'global', authority: 'draft', sensitivity: 'normal', lang: 'en', valid_from: null, source_id: null, project: null, project_slug: null, category: 'general',
      context: 'general', transferability: 'general', computer: null, readers: null, confidence: 0.05, miss_streak: 0, payload_sha256: null,
      created_at: '2026-11-01T00:00:00.000Z', archived_at: '2026-11-20T00:00:00.000Z', reason: 'dormant', links: [],
    }
    const bytes = Buffer.from(JSON.stringify(record) + '\n'), sha = sha256(bytes)
    memory.storage!.put(owner === WEN_ID ? sha : `${owner}/${sha}`, bytes, { contentType: 'application/x-clyde-cold-archive' })
    rows.push(`('${owner}', '${sha}', 'application/x-clyde-cold-archive', ${bytes.length}, null, 'storage', now() - interval '${n - i} hours')`)
    notes.push({ id, word })
  }
  exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored, created_at) values ${rows.join(', ')};`)
  return notes
}

/** What Storage was asked to read since index `from`. */
const reads = (from: number) => memory.storage!.requests.slice(from).filter((r) => r.method === 'GET').length

test('R95: the oldest batch still opens', { skip: SKIP }, async () => {
  const notes = archive(WEN_ID, BATCHES), s = await bedFor(memory).mcp()
  const opened = await s.tool('get_entry', { id: notes[0].id })
  assert.match(opened.text, /cold storage/)
  assert.ok(opened.text.includes(notes[0].word), opened.text)
  const found = await s.tool('search_archive', { query: notes[0].word })
  assert.ok(found.text.includes(notes[0].id), found.text)
})

test('R95: a batch is read once', { skip: SKIP }, async () => {
  const s = await bedFor(memory).mcp()
  await s.tool('get_entry', { id: `missing-${nonce()}` })
  const from = memory.storage!.requests.length
  assert.match((await s.tool('get_entry', { id: `missing-${nonce()}` })).text, /No entry/)
  assert.equal(reads(from), 0)
})

test('R95: batches are read side by side', { skip: SKIP }, async () => {
  const other = await startSibling(memory)
  memory.storage!.mode.readDelayMs = 100
  try {
    const s = await bedFor({ ...memory, url: other.url }).mcp()
    const from = performance.now(), at = memory.storage!.requests.length
    await s.tool('get_entry', { id: `missing-${nonce()}` })
    const ms = performance.now() - from
    assert.ok(reads(at) >= BATCHES, `${reads(at)} reads`)
    assert.ok(ms <= 1500, `${Math.round(ms)} ms`)
  } finally {
    delete memory.storage!.mode.readDelayMs
    await other.close()
  }
})

test('R95: the cache keeps owners apart', { skip: SKIP }, async () => {
  const id = randomUUID(), device = `device-${nonce()}${nonce()}`
  exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${id}', 'c-${nonce()}@example.com', true);
    insert into memory.entitlement (owner_id, provider, plan, state, event_at) values ('${id}', 'invite', 'clyde', 'comp', now());
    insert into memory.device (name, token_sha256, owner_id) values ('box-${nonce()}', '${sha256(device)}', '${id}');`)
  const [theirs] = archive(id, 1), [mine] = archive(WEN_ID, 1)
  const them = await bedFor(memory).mcp(device), me = await bedFor(memory).mcp()
  for (let i = 0; i < 2; i++) {
    assert.ok((await them.tool('get_entry', { id: theirs.id })).text.includes(theirs.word))
    assert.ok((await me.tool('get_entry', { id: mine.id })).text.includes(mine.word))
    assert.match((await them.tool('get_entry', { id: mine.id })).text, /No entry/)
    assert.match((await me.tool('get_entry', { id: theirs.id })).text, /No entry/)
  }
})
