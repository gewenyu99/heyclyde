/** Tier 3's unit test of R94 (#99): a release never makes every request wait behind a migration's lock. Run with `deno test`. */
import assert from 'node:assert/strict'

const DIR = new URL('../../../memory/supabase/migrations/', import.meta.url)

Deno.test('R94: a migration never waits long for a lock', () => {
  let read = 0
  for (const { name } of Deno.readDirSync(DIR)) {
    if (!name.endsWith('.sql') || name < '20261224') continue
    read++
    const first = Deno.readTextFileSync(new URL(name, DIR)).replace(/--.*$/gm, '').trim().split(';')[0].trim()
    const seconds = /^set (?:local )?lock_timeout = '(\d+)s'$/i.exec(first)?.[1]
    assert.ok(seconds && Number(seconds) <= 5, `${name} starts with: ${first.slice(0, 80)}`)
  }
  assert.ok(read >= 1)
})

Deno.test('no two migrations share a version: Supabase records only the version, so the second one would never be applied', () => {
  const byVersion = new Map<string, string[]>()
  for (const { name } of Deno.readDirSync(DIR)) {
    if (!name.endsWith('.sql')) continue
    const version = /^(\d{14})_/.exec(name)?.[1]
    assert.ok(version, `${name} has no 14-digit version`)
    byVersion.set(version, [...(byVersion.get(version) ?? []), name].sort())
  }
  assert.ok(byVersion.size >= 1)
  assert.deepEqual([...byVersion.values()].filter((names) => names.length > 1), [])
})
