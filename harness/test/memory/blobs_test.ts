/**
 * Tier 3's unit tests of artifacts and blobs (R20, R42), run with `deno test`. No database and no Storage: the kind rule, the
 * defaults, the 500 character rule, itemChars, and what the docs and source must say.
 */
import assert from 'node:assert/strict'
import { DOWNLOAD_LINE, downloadLine, EXPORT_STORED_TOTAL, KINDS, FILE_BYTES_UNDER, EXPORT_BLOB_MAX, kindOf, looksBinary, MAX_ITEM_FILE_BYTES, plainText, STORAGE_TIMEOUT_MS, storageCode } from '../../../memory/supabase/functions/memory/blobs.ts'
import { INSTRUCTIONS, TOOLS } from '../../../memory/supabase/functions/memory/mcp.ts'
import { resolveParams } from '../../../memory/supabase/functions/memory/params.ts'
import { artifactsLine, renderItem } from '../../../memory/supabase/functions/memory/search.ts'
import { Refused, validate } from '../../../memory/supabase/functions/memory/write.ts'

const FUNCTION = new URL('../../../memory/supabase/functions/memory/', import.meta.url)
const MEMORY = new URL('../../../memory/', import.meta.url)

Deno.test('kindOf maps media types and names to the 8 kinds', () => {
  const cases: [string, string, string][] = [
    ['image/png', 'a.png', 'image'], ['video/mp4', 'a.mp4', 'video'], ['audio/mpeg', 'a.mp3', 'audio'],
    ['text/markdown', 'skills/x/SKILL.md', 'skill'], ['text/html', 'page.html', 'artifact'], ['application/pdf', 'a.pdf', 'document'],
    ['text/plain', 'notes.txt', 'document'], ['application/json', 'a.json', 'data'], ['text/csv', 'a.csv', 'data'],
    ['application/zip', 'a.zip', 'other'],
  ]
  assert.deepEqual(cases.map(([type, name]) => kindOf(type, name)), cases.map((c) => c[2]))
  assert.deepEqual([...KINDS].sort(), ['artifact', 'audio', 'data', 'document', 'image', 'other', 'skill', 'video'])
})

Deno.test('the export\'s Storage blob total defaults to 2147483648', () => {
  assert.equal(EXPORT_STORED_TOTAL, 2147483648)
})

Deno.test('Storage requests time out after 120000 ms by default', () => {
  assert.equal(STORAGE_TIMEOUT_MS, 120000)
})

Deno.test('a file is under 15 MB, a note holds 50 MB, and the export takes every new file', () => {
  assert.deepEqual([FILE_BYTES_UNDER, MAX_ITEM_FILE_BYTES, EXPORT_BLOB_MAX], [15_000_000, 50_000_000, 15_000_000])
})

Deno.test('a Storage 400 is a missing object only when its body says 404', () => {
  const cases: [number, string, number][] = [[404, '', 404], [404, 'not json', 404], [400, '{"statusCode":"404","error":"not_found"}', 404], [400, '{"statusCode":404}', 404], [400, '{"statusCode":"409","error":"Duplicate"}', 409],
    [400, '{"statusCode":"403","error":"Unauthorized"}', 403], [400, '{"statusCode":"503"}', 503], [400, '', 400], [400, '<html>404</html>', 400], [400, 'null', 400], [400, '{"message":"404"}', 400], [503, '{"statusCode":"404"}', 503]]
  for (const [status, body, code] of cases) assert.equal(storageCode(status, body), code, `${status} ${body}`)
})

Deno.test('the artifact card reads the link get_blob gives', () => {
  const sha = 'a'.repeat(64), url = 'https://storage.example/object/sign/x?token=y'
  assert.deepEqual(DOWNLOAD_LINE.exec(downloadLine({ sha256: sha, media_type: 'application/pdf', size: 8192 }, url))?.slice(1), [sha, 'application/pdf', '8192', url])
})

Deno.test('what a text-only plan takes, by type, kind, name and bytes', () => {
  const text = ['text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'text/x-python', 'application/json', 'application/x-ndjson', 'application/jsonl', 'application/yaml', 'application/x-yaml',
    'application/toml', 'application/xml', 'application/sql', 'application/javascript', 'application/typescript', 'application/x-sh']
  for (const media_type of text) assert.equal(looksBinary({ name: 'a', media_type }), false, media_type)
  for (const name of ['a.md', 'b.markdown', 'c.txt', 'd.log', 'e.jsonl', 'f.yml', 'g.toml', 'h.tsv', 'i.sql', 'j.diff', 'k.patch', 'l.rs', 'Makefile', null]) assert.equal(looksBinary({ name, media_type: 'text/plain' }), false, String(name))
  for (const media_type of ['image/png', 'image/svg+xml', 'video/mp4', 'audio/mpeg', 'font/woff2', 'application/pdf', 'application/zip', 'application/octet-stream', 'application/vnd.ms-excel']) assert.ok(looksBinary({ media_type }), media_type)
  for (const name of ['a.PNG', 'b.pdf', 'c.tar.gz', 'd.docx', 'e.sqlite3', 'f.svg']) assert.ok(looksBinary({ name, media_type: 'text/plain' }), name)
  for (const kind of ['image', 'video', 'audio']) assert.ok(looksBinary({ kind, media_type: 'text/plain' }))
  const bytes = (...b: number[]) => new Uint8Array(b)
  assert.equal(plainText(new TextEncoder().encode('乌龙茶 90°C')), '乌龙茶 90°C')
  for (const bad of [bytes(0x89, 0x50, 0x4e, 0x47), bytes(0x61, 0x00), bytes(0xff, 0xfe, 0x61, 0x00), bytes(0xc3), bytes(0xed, 0xa0, 0x80)]) assert.equal(plainText(bad), null)
})

Deno.test('only blobs.ts talks to Storage', () => {
  const offenders: string[] = []
  for (const f of Deno.readDirSync(FUNCTION)) {
    if (!f.isFile || !f.name.endsWith('.ts') || f.name === 'blobs.ts') continue
    if (Deno.readTextFileSync(new URL(f.name, FUNCTION)).includes('storage/v1')) offenders.push(f.name)
  }
  assert.deepEqual(offenders, [])
  assert.ok(Deno.readTextFileSync(new URL('blobs.ts', FUNCTION)).includes('storage/v1'))
})

Deno.test('the docs name the Storage tools, limits and kinds', () => {
  const api = Deno.readTextFileSync(new URL('API.md', MEMORY)), deploy = Deno.readTextFileSync(new URL('DEPLOY.md', MEMORY))
  for (const s of ['upload_blob', 'blob_quota_bytes', '14999999', '50000000', 'image, video, audio, document, skill, artifact, data, other']) {
    assert.ok(api.includes(s), `API.md lacks ${s}`)
  }
  for (const s of ['blob_quota_bytes', 'memory-blob-sweep']) assert.ok(deploy.includes(s), `DEPLOY.md lacks ${s}`)
})

Deno.test('the instructions and the remember description say artifact and 500', () => {
  assert.match(INSTRUCTIONS, /artifact/)
  assert.match(INSTRUCTIONS, /500/)
  const remember = TOOLS.find((t) => t.name === 'remember')!
  assert.match(remember.description, /artifact/)
  assert.match(remember.description, /500/)
  assert.ok(TOOLS.some((t) => t.name === 'upload_blob'))
})

const base = { pattern: 'observations', title: 'A title', body: 'x'.repeat(501), evidence_kind: 'summary', evidence: 'seen', sensitivity: 'normal' }

// R42, amended 2026-12-19 (like-vincent#46): past 500 an agent's body is trimmed and the full text becomes <id>-detail.md.
// A plan without artifacts (overflow false) is refused as before.
Deno.test('a body over 500 characters overflows to <id>-detail.md for an agent unless long is true, and 4000 is the cap', async () => {
  const e = await validate(base, 'agent')
  assert.ok(e.body.length <= 500 && e.body.endsWith('…'), e.body)
  assert.deepEqual(e.blobs.map((b: { name: string }) => b.name), [`${e.id}-detail.md`])
  assert.deepEqual(e.trimmed, { chars: e.body.length, artifact: `${e.id}-detail.md` })
  await assert.rejects(validate(base, 'agent', 'agent', null, false), (e: Error) => e instanceof Refused && /Shorten it/.test(e.message) && /500/.test(e.message) && !/artifact/.test(e.message))
  assert.equal((await validate({ ...base, long: true }, 'agent')).body.length, 501)
  assert.equal((await validate({ ...base, body: 'x'.repeat(500) }, 'agent')).body.length, 500)
  await assert.rejects(validate({ ...base, body: 'x'.repeat(4001), long: true }, 'agent'), /limit is 4000/)
})

Deno.test('artifacts and blobs are the same field, and a kind outside the 8 is refused', async () => {
  const short = { ...base, body: 'short' }
  const a = await validate({ ...short, artifacts: [{ name: 'a.txt', text: 'hello' }] }, 'agent')
  const b = await validate({ ...short, blobs: [{ name: 'a.txt', text: 'hello' }] }, 'agent')
  assert.deepEqual(a.blobs, b.blobs)
  assert.equal(a.blobs[0].kind, 'document')
  assert.equal((await validate({ ...short, artifacts: [{ name: 'S.md', media_type: 'text/markdown', text: 'x' }, { name: 'SKILL.md', text: 'y' }] }, 'agent')).blobs[1].kind, 'skill')
  await assert.rejects(validate({ ...short, artifacts: [{ name: 'a.xlsx', kind: 'spreadsheet', text: 'a' }] }, 'agent'), /Use one of image, video, audio, document, skill, artifact, data, other/)
  await assert.rejects(validate({ ...short, artifacts: [{ name: 'a', sha256: 'ZZ' + 'a'.repeat(62) }] }, 'agent'), /has a sha256 that isn't 64 hex digits/)
})

Deno.test('itemChars is an optional knob that cuts an item to that many characters plus a pointer', () => {
  assert.equal(resolveParams(null, { ...V1, itemChars: 500 }).itemChars, 500)
  assert.equal(resolveParams(null, V1).itemChars, undefined)
  assert.throws(() => resolveParams(null, { ...V1, itemChars: 10 }), /itemChars/)
  const row = { id: 'e1', title: 'T', body: 'b'.repeat(900), kind: 'observation', confidence: 0.5, authority: 'draft', scope: 'global', valid_from: '2026-11-03', sensitivity: 'normal' }
  const cut = renderItem(1, row, 500)
  assert.ok(cut.includes('b'.repeat(500) + '… more in get_entry'))
  assert.ok(!cut.includes('b'.repeat(501)))
  assert.ok(renderItem(1, row).includes('b'.repeat(900)), 'a set without itemChars cuts nothing')
  assert.ok(!renderItem(1, { ...row, body: 'short' }, 500).includes('more in get_entry'))
})

Deno.test('an item lists its artifacts by name, kind and size, and a private one lists none', () => {
  const row = { id: 'e1', title: 'T', body: 'b', kind: 'observation', confidence: 0.5, authority: 'draft', scope: 'global', valid_from: '2026-11-03', sensitivity: 'normal',
    artifacts: [{ name: 'plan.md', kind: 'document', size: 5120 }, { name: 'shot.png', kind: 'image', size: 1_572_864 }] }
  assert.equal(artifactsLine(row), 'Artifacts: plan.md (document, 5.0 KB), shot.png (image, 1.5 MB)')
  assert.ok(renderItem(1, row).includes('plan.md (document, 5.0 KB)'))
  assert.ok(!renderItem(1, { ...row, sensitivity: 'private' }).includes('plan.md'))
})

Deno.test('Quest #42: binary-labelled UTF-8 blobs and blob names redact secrets while true binary passes intact', async () => {
  const short = { pattern: 'observations', title: 'Secret blob check', body: 'ok', evidence: 'ok', evidence_kind: 'summary' }
  const secretText = 'token=sk-proj-1234567890abcdefghij123456'
  const b64Secret = btoa(secretText)
  const res = await validate({
    ...short,
    artifacts: [
      { name: 'leak-sk-proj-1234567890abcdefghij123456.bin', media_type: 'application/octet-stream', base64: b64Secret },
      { name: 'img.bin', media_type: 'application/octet-stream', base64: btoa('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR') },
      { name: 'cited-sk-proj-1234567890abcdefghij123456.txt', sha256: 'a'.repeat(64) },
    ],
  }, 'agent')
  const firstText = new TextDecoder().decode(res.blobs[0].content)
  assert.ok(!firstText.includes('sk-proj-'), 'binary-labelled UTF-8 secret is redacted')
  assert.ok(firstText.includes('[redacted:'))
  assert.ok(!res.blobs[0].name.includes('sk-proj-'), 'secret in blob filename is redacted')
  assert.equal(res.blobs[1].content?.[0], 0x89, 'true binary payload with NUL bytes stays intact')
  assert.ok(!res.blobs[2].name.includes('sk-proj-'), 'secret in cited/uploaded sha256 blob filename is redacted')
})

const V1 = {
  candidates: 20, packetItems: 5, packetTokens: 1200, filterK: 10, filterThreshold: 0.5, tiltBase: 0.9, tiltUnknownConfidence: 0.7, tiltWindow: 50,
  rowWindow: 30, dormant: 0.15, rrfK: 60, vecWeight: 2, indexDraftFactor: 0.5, scopeBoost: 2, restart: 0.5, iterations: 20, supersededFactor: 0.2,
  linkTypeWeights: {}, wTemperature: 0, wAge: 0, wKind: 0,
}
