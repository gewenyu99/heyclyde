/** What no free or seatless person may read while paid plans are coming soon: a price, or a way to pay. */
import assert from 'node:assert/strict'

const ASKS: [string, RegExp][] = [
  ['a price', /\$\d+\.\d{2}\b|\$[1-9]\d*(?:\/mo|(?: USD)?(?: a |\/)month| USD| in billed)|\d USD\b/i],
  ['a price in structured data', /"price":\s*"(?!0")/],
  ['"subscribe"', /subscribe/i],
  ['"upgrade at"', /upgrade (?:to \w+ )?at\b/i],
  ['a checkout link', /billing\/checkout|checkout_url|polar\.sh|paddle\.com/i],
  ['a refund promise', /\brefunds?\b/i],
]

/** The first thing in `text` that asks for payment, with a little of what's around it, or null. */
export function asksForMoney(text: string): string | null {
  for (const [what, re] of ASKS) {
    const m = re.exec(text)
    if (m) return `${what}: ...${text.slice(Math.max(0, m.index - 60), m.index + 80)}...`
  }
  return null
}

export const asksNothing = (text: string, where: string) => assert.equal(asksForMoney(text), null, where)
