/**
 * Unit tests of access groups, run with `deno test`: selector parsing, and the readers rule on entries
 * and quests, in JS and as SQL. No database.
 */
import assert from 'node:assert/strict'
import { parseMembers, parseSelector } from '../../../memory/supabase/functions/memory/core/access.ts'
import { type AgentScope, canReadEntry, entryReadable, entryWhereClauses, questReadable, readersSql } from '../../../memory/supabase/functions/memory/permissions.ts'

Deno.test('selectors name a credential the server verified, and what an agent says of itself is refused', () => {
  assert.deepEqual(parseSelector(' Principal:laptop '), { selector: 'principal:laptop' })
  assert.deepEqual(parseSelector('principal:oauth:Client-1'), { selector: 'principal:oauth:Client-1' }, 'a client id keeps its case')
  assert.deepEqual(parseSelector('device:7'), { selector: 'device:7' })
  assert.deepEqual(parseSelector('ROLE:Grader'), { selector: 'role:grader' })
  for (const bad of ['', 'eval-bot', 'principal:', 'principal:two words', 'principal:runtime', 'device:0', 'device:x', 'role:Bad Tag', 'role:',
    'agent:eval-bot', 'type:review', 'harness:claude-code', 'prefix:eval-', 'name:eval-bot', 7, null]) {
    assert.ok('error' in parseSelector(bad), String(bad))
  }
  assert.match((parseSelector('type:review') as { error: string }).error, /What an agent says of itself/)
})

Deno.test('members: 1 to 50 selectors, deduplicated, every bad one named', () => {
  assert.deepEqual(parseMembers(['device:1', ' DEVICE:1', 'role:review']), { members: ['device:1', 'role:review'], errs: [] })
  assert.equal(parseMembers([]).errs.length, 1)
  assert.equal(parseMembers('device:1').errs.length, 1)
  assert.equal(parseMembers(Array.from({ length: 51 }, (_, i) => `device:${i + 1}`)).errs.length, 1)
  assert.equal(parseMembers(Array.from({ length: 50 }, (_, i) => `device:${i + 1}`)).members.length, 50)
  assert.equal(parseMembers(['device:1', 'nope', 'device:-1']).errs.length, 2)
})

const scope = (over: Partial<NonNullable<AgentScope>> = {}): NonNullable<AgentScope> => ({
  name: 'worker', context: 'both', computer: null, projects: [], agentType: 'coding', strictProjects: false, principal: 'laptop',
  groupIds: [], granted: new Set(), ...over,
})

const EVALS = 'e0000000-0000-4000-8000-000000000001', OTHER = 'e0000000-0000-4000-8000-000000000002'

Deno.test('the readers rule: open, or granted, and nothing else; the owner reads all', () => {
  const restricted = { id: 'n1', readers: 'evals', readers_group: EVALS, context: 'general', transferability: 'general' }
  const mine = { ...restricted, readers: '@author', readers_group: null }
  assert.equal(entryReadable(null, restricted), true, 'the console')
  assert.equal(entryReadable(scope(), { ...restricted, readers: null }), true)
  assert.equal(entryReadable(scope(), restricted), false)
  assert.equal(entryReadable(scope({ groupIds: [EVALS] }), restricted), true)
  assert.equal(entryReadable(scope({ groupIds: [OTHER] }), restricted), false)
  assert.equal(entryReadable(scope({ granted: new Set(['n1']) }), restricted), true)
  assert.equal(entryReadable(scope({ groupIds: [EVALS] }), { ...mine, readers_group: EVALS }), false, '@author opens to no group')
  assert.equal(entryReadable(scope({ groupIds: [EVALS] }), { ...restricted, readers_group: null }), false, 'a missing group fails closed')
  // A cold record carries its provenance, which counts for @author alone.
  const by = (agent: string, device: string) => ({ provenance: { agent, device } })
  assert.equal(entryReadable(scope(), { ...mine, ...by('worker', 'laptop') }), true)
  assert.equal(entryReadable(scope(), { ...mine, ...by('worker', 'mini') }), false)
  assert.equal(entryReadable(scope(), { ...restricted, ...by('worker', 'laptop') }), false, 'having written a group note opens nothing')
  assert.equal(entryReadable(scope(), { ...mine, provenance: 'from worker on laptop' }), false, 'a rendered line is no author')
  // A quarantine shuts every restricted item, its own included, and leaves the open ones.
  const shut = scope({ quarantined: true, groupIds: [EVALS], granted: new Set(['n1']) })
  assert.equal(entryReadable(shut, restricted), false)
  assert.equal(entryReadable(shut, { ...mine, ...by('worker', 'laptop') }), false)
  assert.equal(entryReadable(shut, { ...restricted, readers: null }), true)
  assert.equal(canReadEntry(scope({ context: 'general' }), { id: 'w', readers: null, context: 'home', transferability: 'context' }), false,
    'a caller that never registered has no realm')
  assert.equal(canReadEntry(scope({ context: 'work' }), { id: 'w', readers: null, context: 'home', transferability: 'context' }), false,
    'a registered agent keeps its realm')

  const quest = { readers: 'evals', readers_group: EVALS, posted_by: 'boss', posted_device: 'mini' }
  const boss = { name: 'boss', principal: 'mini' }
  assert.equal(questReadable(null, quest), true)
  assert.equal(questReadable(scope(), { ...quest, readers: null }), true)
  assert.equal(questReadable(scope(), quest), false)
  assert.equal(questReadable(scope({ groupIds: [EVALS] }), quest), true)
  assert.equal(questReadable(scope(boss), quest), false, 'having posted it opens nothing')
  assert.equal(questReadable(scope(boss), { ...quest, readers: '@author', readers_group: null }), true)
  assert.equal(questReadable(scope({ ...boss, quarantined: true }), { ...quest, readers: '@author' }), false)
  assert.equal(questReadable(scope({ ...boss, principal: 'laptop' }), { ...quest, readers: '@author', readers_group: null }), false, 'the poster on its own credential')
})

type Frag = { text: string; vals: unknown[] }
const fakeDb: any = Object.assign(
  (strings: TemplateStringsArray, ...vals: unknown[]): Frag => {
    let text = strings[0]
    const out: unknown[] = []
    vals.forEach((v, i) => {
      if (v && typeof v === 'object' && 'text' in (v as Frag)) {
        text += (v as Frag).text
        out.push(...(v as Frag).vals)
      } else {
        text += `$${out.length + 1}`
        out.push(v)
      }
      text += strings[i + 1]
    })
    return { text, vals: out }
  },
  { unsafe: (s: string): Frag => ({ text: s, vals: [] }) },
)

Deno.test('the readers rule as SQL: one clause for every agent, none for the owner', () => {
  assert.equal(readersSql(fakeDb, 'e', null), null)
  const r = readersSql(fakeDb, 'e', scope({ groupIds: [EVALS], granted: new Set(['n1']) })) as unknown as Frag
  assert.equal(r.text, '(e.readers is null or e.id = any($1::text[]))')
  assert.deepEqual(r.vals, [['n1']])
  const registered = entryWhereClauses(fakeDb, 'e', scope({ context: 'work' })).map((c: Frag) => c.text)
  assert.ok(registered[0].startsWith('(e.readers is null'), registered[0])
  assert.ok(registered.length > 1)
})
