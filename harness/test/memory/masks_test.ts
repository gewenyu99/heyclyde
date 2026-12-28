/** The rule for taking words out of a text (masks.ts), what is left of a mask's words after a redact (cleanup.ts), and what a redact
 * changes in a log row (redact-sweep.ts). */
import assert from 'node:assert/strict'
import { residue } from '../../../memory/supabase/functions/memory/cleanup.ts'
import { agentRecords, type ColdRules, coverage, idSha, maskLayers, maskText, settledRecords } from '../../../memory/supabase/functions/memory/masks.ts'
import { piecesOf, quotes, rulesOf, scrubRow } from '../../../memory/supabase/functions/memory/redact-sweep.ts'

Deno.test('maskText matches the original text once: overlaps and neighbours become one mark, and order changes nothing', () => {
  assert.equal(maskText('the blue door code', ['blue door', 'door code']), 'the [redacted]')
  assert.equal(maskText('the blue door code', ['door code', 'blue door']), 'the [redacted]')
  assert.equal(maskText('aaaa', ['aa']), '[redacted]')
  assert.equal(maskText('a [redacted] b', ['redacted']), 'a [[redacted]] b', 'a mark is text like any other')
  assert.equal(maskText('nothing here', ['Nothing']), 'nothing here', 'case counts')
  assert.equal(maskText('仓库里有青花瓷两箱', ['青花瓷']), '仓库里有[redacted]两箱')
})

Deno.test('maskText hides the start of a word a cut body ends in', () => {
  assert.equal(maskText('The code is hunt…', ['hunter2']), 'The code is [redacted]…')
  assert.equal(maskText('The code is hunt', ['hunter2']), 'The code is hunt', 'only where the text says it was cut')
})

Deno.test('coverage counts a character once', () => {
  assert.equal(coverage('abcdefghij', [{ spans: ['abcd', 'cdef'], all: true }]), 0.6)
  assert.equal(coverage('', [{ spans: ['abcd'], all: true }]), 0)
})

Deno.test("maskLayers: an agent's mask can't feel for what an earlier one hides, the owner's takes every match, and a cap passes over only an agent's", () => {
  const text = 'The code is hunter2 on it', first = { spans: ['hunter2'], all: false }
  assert.equal(maskLayers(text, [first, { spans: ['is hun', 'on it'], all: false }]), 'The code is [redacted] [redacted]')
  assert.equal(maskLayers(text, [first, { spans: ['is hun', 'on it'], all: true }]), 'The code [redacted] [redacted]')
  assert.equal(maskLayers(text, [first, { spans: ['The code is'], all: false }], true), 'The code is [redacted] on it')
  assert.equal(maskLayers(text, [first, { spans: ['The code is'], all: true }], true), '[redacted] [redacted] on it')
})

Deno.test('residue keeps what a mask hid beside the redacted words, and no part of them', () => {
  assert.deepEqual(residue('token', ['secret-token-1']), [], 'a fragment of the word')
  assert.deepEqual(residue('the secret-token value', ['secret-token']), ['value'], 'around it, long enough to mask')
  assert.deepEqual(residue('login is secret', ['secret-token']), ['login is'], 'running into it')
  assert.deepEqual(residue('unrelated words', ['secret-token']), ['unrelated words'])
  assert.deepEqual(residue('theater', ['error']), ['theater'], 'two letters in common are chance')
})

const rules = (r: Partial<Record<keyof ColdRules, unknown>>) => ({ forgotten: new Set(), erased: new Set(), masks: new Map(), overlay: new Map(), ...r }) as unknown as ColdRules
const cold = (id: string, more: Record<string, unknown> = {}) => ({ id, title: `Title ${id}`, body: 'The old word.', evidence: 'The old word.', project: null, project_slug: null, links: [], ...more })

Deno.test('cold notes: the scrubbed copy first, then the mask, for agents. An export gets the scrubbed copy and no mask', () => {
  const records = [cold('a'), cold('b', { links: [{ dir: 'to', type: 'relates', other: 'gone' }], superseded_by: 'gone' }), cold('gone'), cold('hidden')]
  const r = rules({
    overlay: new Map([['a', cold('a', { body: 'The [redacted] word, still blue.' })]]), erased: new Set([idSha('gone')]), forgotten: new Set(['hidden']),
    masks: new Map([['a', [{ fields: ['body'], spans: ['blue'], all: false, at: '2026-12-01' }]]]),
  })
  const mine = settledRecords(records, r), theirs = agentRecords(records, r)
  assert.deepEqual(mine.map((x) => x.id), ['a', 'b', 'hidden'])
  assert.equal(mine[0].body, 'The [redacted] word, still blue.')
  assert.deepEqual([mine[1].links, 'superseded_by' in mine[1]], [[], false])
  assert.deepEqual(theirs.map((x) => x.id), ['a', 'b'])
  assert.equal(theirs[0].body, 'The [redacted] word, still [redacted].')
})

Deno.test('scrubRow, words: text, JSON at any depth, and JSON inside JSON', () => {
  const r = rulesOf({ mode: 'spans', target_ids_temp: ['n1'], spans_temp: { spans: ['say "hi"'] } })
  const inner = JSON.stringify({ text: 'say "hi" now' })
  assert.deepEqual(scrubRow('event', { payload: { a: ['say "hi"'], raw: inner } }, r), { payload: { a: ['[redacted]'], raw: '{"text":"[redacted] now"}' } })
  assert.deepEqual(scrubRow('message', { body: 'say "hi" there', about: 'n1' }, r), { body: '[redacted] there' })
  assert.deepEqual(scrubRow('message', { body: 'nothing', about: 'n1' }, r), {})
  assert.ok(String(scrubRow('quest', { title: `${'say "hi" '.repeat(13)}` }, r)!.title).length <= 120, 'a longer text still fits its column')
})

Deno.test('scrubRow, whole notes: the note leaves lists, its own log rows go, and a short title blanks no other text', () => {
  const r = rulesOf({ mode: 'entry', target_ids_temp: ['note-about-kilns'], spans_temp: { texts: ['Kilns', 'The kiln runs at cone six all winter.', ''] } })
  assert.deepEqual(scrubRow('retrieval', { query: 'kilns', packet: 'x note-about-kilns y', delivered: ['note-about-kilns', 'other'], candidates: [{ id: 'note-about-kilns', t: 1 }, { id: 'other' }] }, r),
    { packet: '[redacted]', delivered: ['other'], candidates: [{ id: 'other' }] })
  assert.equal(scrubRow('feedback', { entry_id: 'note-about-kilns' }, r), null)
  assert.equal(scrubRow('confidence_log', { target: 'entry:note-about-kilns' }, r), null)
  assert.deepEqual(scrubRow('admin_audit', { target: 'entry:note-about-kilns', before: { a: 1 } }, r), { target: 'entry:[redacted]', before: null, after: null })
  assert.deepEqual(scrubRow('message', { body: 'Kilns are hot', about: 'note-about-kilns' }, r), { about: null })
  assert.deepEqual(scrubRow('event', { payload: { tool_input: { title: 'Kilns', body: 'long tail' }, cwd: '/x' } }, r), { payload: { tool_input: '[redacted]', cwd: '/x' } })
})

Deno.test('a quote of an erased note is found from anywhere in it, and what any text may say is not', () => {
  const body = `# Kiln notes\n\n${'The glaze has to dry for a day before it goes in. '.repeat(6)}After that the "blue" kiln takes nine hours to cool, so nobody opens it before noon.\nPASS = q7Rk29vLmX04tZpW81sd\n仓库的钥匙挂在蓝色大门后面的架子上，请不要告诉外人。`
  const r = rulesOf({ mode: 'entry', target_ids_temp: ['kiln-notes'], spans_temp: { texts: [body] } })
  for (const s of [
    'He said the "blue" kiln takes nine hours to cool, so nobody should.', 'use q7Rk29vLmX04tZpW81sd to get in', '他说仓库的钥匙挂在蓝色大门后面的架子上',
    JSON.stringify({ note: 'the "blue" kiln takes nine hours to cool, so nobody opens' }),
  ]) assert.ok(quotes(r, s), s)
  for (const s of ['The kiln takes a while.', '# Kiln notes', 'The glaze was blue.', '钥匙在这里', 'https://heyclyde.me/kiln/notes/2026']) assert.ok(!quotes(r, s), s)
  assert.deepEqual(scrubRow('message', { body: 'See kiln-notes for it.' }, r), { body: 'See [redacted] for it.' }, 'an id alone goes alone')
  assert.deepEqual(scrubRow('message', { body: 'Hello. After that the "blue" kiln takes nine hours to cool, so nobody opens it before noon. Bye.' }, r), { body: '[redacted]' }, 'a quote takes the whole text')
  assert.deepEqual(piecesOf(['----------------------------------------', 'https://github.com/heyclyde/heyclyde/pull/128 and more']).pieces.filter((p) => p.startsWith('---- ')), [])
})
