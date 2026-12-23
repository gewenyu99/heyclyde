/**
 * Tier 3: the v1 parameter sets rank exactly like the code before them (R32, #36). golden-v1.json is what that code
 * produced on the tea vault: every query on every arm, as a recall (candidates with scores, delivered list, packet) and
 * as the eval route ranks it. This file runs on its own memory, since the scenario resets the schema twice.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { call, LINK_TYPE_WEIGHTS, scenario } from './golden.ts'
import { SKIP, sql } from './server.ts'

/** The packet without the labels R27 and R15 added (kind, confidence, unverified, unreviewed), and with R83's owner label
 * mapped back to the name the golden capture used. Everything else in it, the order, the ids, the titles and the text, must be the old packet. */
const unlabeled = (packet: string) => packet
  .replace(/^( {4})(?:fact|wen|observation|plan)(?: · unverified)? · confidence [01]\.\d\d · /gm, '$1')
  .replace(/\[(?:fact|wen|observation|plan)(?: unverified)?, [01]\.\d\d, /g, '[')
  .replaceAll(' · unreviewed', '')
  .replaceAll(', unreviewed', '')
  // R83 (like-vincent #88): the owner label is "the owner" now, not Wen. Only the label changed.
  .replaceAll('    the owner: “', '    Wen: “')
  .replaceAll('[private entry: ask the owner]', '[private entry: ask Wen]')

test('v1 ranks exactly like today on every arm: same candidates and scores, same order, same delivered list, same packet', { skip: SKIP }, async () => {
  const golden = JSON.parse(readFileSync(join(import.meta.dirname, 'golden-v1.json'), 'utf8'))
  const ants = Object.fromEntries(LINK_TYPE_WEIGHTS.map(([s, t, d, w]) => [`${s}|${t}|${d}`, w]))
  const actual = await scenario((id, arm, pass) => {
    // Each session is pinned to the set the old code's arm named, for the unit its scope makes, so no hash picks the arm. The
    // second pass's spreading runs on a set that carries the ants' weights, the way the table did.
    const set = pass === 2 ? 'spreading.ants' : `${arm}.v1`
    sql(`insert into memory.mcp_session (id, arm, param_set, unit) values ('${id}', '${arm}', '${set}', '${id.replace('http-', '')}')`)
  }, async (m, pass) => {
    if (pass === 2) {
      await call(m, 'POST', '/api/v1/param-sets', m.adminToken, {
        id: 'spreading.ants', parent: 'spreading.v1', params: { linkTypeWeights: ants }, note: 'the weights link_type_weight held when this was captured',
      })
    }
  }, (pass) => (pass === 2 ? { param_set: 'spreading.ants' } : {}))
  for (const pass of ['pass1', 'pass2']) {
    assert.deepEqual(Object.keys(actual[pass].recalls), Object.keys(golden[pass].recalls))
    for (const [key, want] of Object.entries<any>(golden[pass].recalls)) {
      const got = actual[pass].recalls[key]
      assert.deepEqual({ ...got, packet: unlabeled(got.packet) }, want, `${pass} recall ${key}`)
    }
    for (const [key, want] of Object.entries<any>(golden[pass].ranks)) assert.deepEqual(actual[pass].ranks[key], want, `${pass} eval rank ${key}`)
  }
})
