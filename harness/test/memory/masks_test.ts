/** The rule for taking words out of a text (masks.ts), what is left of a mask's words after a redact (cleanup.ts), and what a redact
 * changes in a log row (redact-sweep.ts). */
import assert from 'node:assert/strict'
import { residue } from '../../../memory/supabase/functions/memory/cleanup.ts'
import { agentRecords, type ColdRules, coverage, idSha, maskText, settledRecords } from '../../../memory/supabase/functions/memory/masks.ts'
import { needlesOf, rulesOf, scrubRow } from '../../../memory/supabase/functions/memory/redact-sweep.ts'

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
  assert.equal(coverage('abcdefghij', ['abcd', 'cdef']), 0.6)
  assert.equal(coverage('', ['abcd']), 0)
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
    masks: new Map([['a', [{ fields: ['body'], spans: ['blue'] }]]]),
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
  const r = rulesOf({ mode: 'entry', target_ids_temp: ['note-about-kilns'], spans_temp: { needles: needlesOf(['Kilns', 'The kiln runs at cone six all winter.', null, '']) } })
  assert.deepEqual(scrubRow('retrieval', { query: 'kilns', packet: 'x note-about-kilns y', delivered: ['note-about-kilns', 'other'], candidates: [{ id: 'note-about-kilns', t: 1 }, { id: 'other' }] }, r),
    { packet: '[redacted]', delivered: ['other'], candidates: [{ id: 'other' }] })
  assert.equal(scrubRow('feedback', { entry_id: 'note-about-kilns' }, r), null)
  assert.equal(scrubRow('confidence_log', { target: 'entry:note-about-kilns' }, r), null)
  assert.deepEqual(scrubRow('admin_audit', { target: 'entry:note-about-kilns', before: { a: 1 } }, r), { target: 'entry:[redacted]', before: null, after: null })
  assert.deepEqual(scrubRow('message', { body: 'Kilns are hot', about: 'note-about-kilns' }, r), { about: null })
  assert.deepEqual(scrubRow('event', { payload: { tool_input: { title: 'Kilns', body: 'long tail' }, cwd: '/x' } }, r), { payload: { tool_input: '[redacted]', cwd: '/x' } })
})
