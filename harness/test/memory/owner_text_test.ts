/**
 * R83 (like-vincent #88): what Clyde says to any tenant's agents never names Wen. The owner label in packets, private
 * placeholders and tool errors is "the owner". No database.
 */
import assert from 'node:assert/strict'

const FN = new URL('../../../memory/supabase/functions/memory/', import.meta.url)
const FILES = ['service.ts', 'search.ts', 'deep.ts', 'trial.ts', 'mcp.ts', 'write.ts']
const WEN = /"Wen"|ask Wen|for Wen|quote of Wen/g

Deno.test('R83 tool text never names Wen', () => {
  const hits: string[] = []
  for (const f of FILES) {
    Deno.readTextFileSync(new URL(f, FN)).split('\n').forEach((line, i) => {
      if (line.match(WEN)) hits.push(`${f}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(hits, [])
})
