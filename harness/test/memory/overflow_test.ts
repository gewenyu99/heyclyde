/**
 * R42 (like-vincent#46, amended 2026-12-19): an agent's body or quest brief over 500 characters is trimmed at a sentence
 * end, or else a word boundary, to at most 500 characters ending in "…", and the full text moves to an artifact.
 * No database needed.
 */
import assert from 'node:assert/strict'
import { BODY_SHORT, trimAtBoundary } from '../../../memory/supabase/functions/memory/core/write-rules.ts'
import { OVERFLOW_BODIES, sentence } from './overflow-bodies.ts'

Deno.test('R42 overflow cuts at a boundary', () => {
  assert.equal(OVERFLOW_BODIES.length, 10)
  for (const original of OVERFLOW_BODIES) {
    assert.ok(original.length >= 501 && original.length <= 3900, `${original.length}`)
    const cut = trimAtBoundary(original)
    assert.ok(cut.length <= BODY_SHORT, `${cut.length} > ${BODY_SHORT}`)
    assert.ok(cut.endsWith('…'), cut)
    const head = cut.slice(0, -1)
    assert.ok(original.startsWith(head), 'the kept text is a prefix of the original')
    const last = head.at(-1)!
    const next = original[head.length]
    assert.ok(/[.!?]/.test(last) || /\s/.test(next ?? '') || !/\s/.test(original.slice(0, BODY_SHORT)),
      `cut at a sentence end or a word boundary: ...${head.slice(-30)}|${original.slice(head.length, head.length + 10)}`)
  }
})

Deno.test('R42 a body at or under 500 characters is never trimmed', () => {
  for (const n of [1, 499, 500]) assert.equal(trimAtBoundary('a'.repeat(n)), 'a'.repeat(n))
})

Deno.test('R42 a sentence end wins over a later word boundary, unless it leaves too little', () => {
  const text = 'First sentence ends here. ' + 'word '.repeat(200)
  // The only sentence end is 25 characters in, far under half the room, so the cut falls at a word boundary instead.
  const cut = trimAtBoundary(text)
  assert.ok(cut.length > 400, `${cut.length}`)
  const prose = Array.from({ length: 40 }, (_, i) => sentence(i)).join('')
  const pc = trimAtBoundary(prose)
  assert.ok(pc.slice(0, -1).endsWith('.'), pc.slice(-40))
})
