/** R42 (like-vincent#46): fixture bodies for the overflow checks, shared by overflow_test.ts (unit) and artifacts.test.ts (tier 3). */
export const sentence = (i: number) => `Step ${i} moved the ${['parser', 'cache', 'queue', 'hook'][i % 4]} behind a flag and measured it again. `
/** Ten bodies, 501 to 3,900 characters: sentences, sentences with a long tail, words with no full stop, and one unbroken run. */
export const OVERFLOW_BODIES: string[] = [
  Array.from({ length: 40 }, (_, i) => sentence(i)).join('').slice(0, 501),
  Array.from({ length: 40 }, (_, i) => sentence(i)).join('').trim().slice(0, 536),
  Array.from({ length: 60 }, (_, i) => sentence(i)).join('').trim().slice(0, 700),
  'lorem ipsum dolor sit amet '.repeat(40).trim().slice(0, 900),
  'Short opener! ' + 'then a very long clause without any stop at all '.repeat(30).slice(0, 1186),
  Array.from({ length: 80 }, (_, i) => sentence(i)).join('').trim().slice(0, 1500),
  'Is this the question? ' + 'and words follow it for a long while '.repeat(60).slice(0, 1978),
  'x'.repeat(2500),
  Array.from({ length: 200 }, (_, i) => sentence(i)).join('').trim().slice(0, 3000),
  Array.from({ length: 300 }, (_, i) => sentence(i)).join('').trim().slice(0, 3900),
]
