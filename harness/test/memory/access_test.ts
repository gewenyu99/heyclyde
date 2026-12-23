/**
 * Unit tests of access groups, run with `deno test`: selector parsing, group membership, and the readers rule on entries
 * and quests, in JS and as SQL. No database.
 */
import assert from 'node:assert/strict'
import { inGroup, type Member, parseMembers, parseSelector, selectorMatches } from '../../../memory/supabase/functions/memory/core/access.ts'
import { type AgentScope, canReadEntry, entryReadable, entryWhereClauses, questReadable, readersSql } from '../../../memory/supabase/functions/memory/permissions.ts'

const reviewer: Member = { name: 'eval-bot', type: 'review', harness: 'Claude-Code', deviceId: 7, registered: true }
const stranger: Member = { name: 'eval-bot', registered: false }

Deno.test('selectors parse lowercased, and anything else is refused with the forms it takes', () => {
  assert.deepEqual(parseSelector(' Agent:Eval-Bot '), { selector: 'agent:eval-bot' })
  assert.deepEqual(parseSelector('type:review'), { selector: 'type:review' })
  assert.deepEqual(parseSelector('harness:Claude-Code'), { selector: 'harness:claude-code' })
  assert.deepEqual(parseSelector('device:7'), { selector: 'device:7' })
  assert.deepEqual(parseSelector('prefix:eval-'), { selector: 'prefix:eval-' })
  for (const bad of ['', 'eval-bot', 'agent:', 'agent:Bad Name', 'device:0', 'device:x', 'prefix:-x', 'role:admin', 7, null]) {
    assert.ok('error' in parseSelector(bad), String(bad))
  }
  assert.match((parseSelector('type:boss') as { error: string }).error, /type must be one of coding/)
})

Deno.test('members: 1 to 50 selectors, deduplicated, every bad one named', () => {
  assert.deepEqual(parseMembers(['agent:a', 'AGENT:a', 'type:review']), { members: ['agent:a', 'type:review'], errs: [] })
  assert.equal(parseMembers([]).errs.length, 1)
  assert.equal(parseMembers('agent:a').errs.length, 1)
  assert.equal(parseMembers(Array.from({ length: 51 }, (_, i) => `agent:a${i}`)).errs.length, 1)
  assert.equal(parseMembers(Array.from({ length: 50 }, (_, i) => `agent:a${i}`)).members.length, 50)
  assert.equal(parseMembers(['agent:a', 'nope', 'device:-1']).errs.length, 2)
})

Deno.test('a registered agent matches by name, prefix, type, harness and device; an unregistered one only by name and prefix', () => {
  for (const s of ['agent:eval-bot', 'prefix:eval', 'type:review', 'harness:claude-code', 'device:7']) {
    assert.equal(selectorMatches(s, reviewer), true, s)
  }
  for (const s of ['agent:eval', 'prefix:bot', 'type:coding', 'harness:codex', 'device:8']) assert.equal(selectorMatches(s, reviewer), false, s)
  assert.equal(selectorMatches('agent:eval-bot', stranger), true)
  assert.equal(selectorMatches('prefix:eval', stranger), true)
  for (const s of ['type:other', 'harness:claude-code', 'device:7']) assert.equal(selectorMatches(s, stranger), false, s)
  assert.equal(selectorMatches('device:7', { ...reviewer, deviceId: null }), false)
  assert.equal(inGroup(['agent:x', 'type:review'], reviewer), true)
  assert.equal(inGroup(['agent:x'], reviewer), false)
  assert.equal(inGroup('type:review', reviewer), false, 'members are a list')
})

const scope = (over: Partial<NonNullable<AgentScope>> = {}): NonNullable<AgentScope> => ({
  name: 'worker', context: 'both', computer: null, projects: [], agentType: 'coding', strictProjects: false, principal: 'laptop',
  groups: [], authored: new Set(), ...over,
})

Deno.test('the readers rule: open, the group, the author, and nothing else; the owner reads all', () => {
  const restricted = { id: 'n1', readers: 'evals', context: 'general', transferability: 'general' }
  assert.equal(entryReadable(null, restricted), true, 'the console')
  assert.equal(entryReadable(scope(), { ...restricted, readers: null }), true)
  assert.equal(entryReadable(scope(), restricted), false)
  assert.equal(entryReadable(scope({ groups: ['evals'] }), restricted), true)
  assert.equal(entryReadable(scope({ authored: new Set(['n1']) }), restricted), true)
  assert.equal(entryReadable(scope({ groups: ['evals'] }), { ...restricted, readers: '@author' }), false)
  assert.equal(entryReadable(scope({ groups: ['other'] }), { ...restricted, readers: 'gone' }), false, 'a missing group fails closed')
  // A cold record carries its provenance.
  assert.equal(entryReadable(scope(), { ...restricted, provenance: { agent: 'worker', device: 'laptop' } }), true)
  assert.equal(entryReadable(scope(), { ...restricted, provenance: { agent: 'worker', device: 'mini' } }), false)
  assert.equal(entryReadable(scope(), { ...restricted, provenance: 'from worker on laptop' }), false, 'a rendered line is no author')
  assert.equal(canReadEntry(scope({ unregistered: true, context: 'work' }), { id: 'w', readers: null, context: 'home', transferability: 'context' }), true,
    'an unregistered caller is held to the readers rule alone')
  assert.equal(canReadEntry(scope({ unregistered: true }), restricted), false)
  assert.equal(canReadEntry(scope({ context: 'work' }), { id: 'w', readers: null, context: 'home', transferability: 'context' }), false,
    'a registered agent keeps its realm')

  const quest = { readers: 'evals', posted_by: 'boss', posted_device: 'mini' }
  assert.equal(questReadable(null, quest), true)
  assert.equal(questReadable(scope(), { ...quest, readers: null }), true)
  assert.equal(questReadable(scope(), quest), false)
  assert.equal(questReadable(scope({ groups: ['evals'] }), quest), true)
  assert.equal(questReadable(scope({ name: 'boss', principal: 'mini' }), quest), true)
  assert.equal(questReadable(scope({ name: 'boss', principal: 'laptop' }), quest), false, 'the poster on its own credential')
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
  const r = readersSql(fakeDb, 'e', scope({ groups: ['evals'], authored: new Set(['n1']) })) as unknown as Frag
  assert.equal(r.text, '(e.readers is null or e.readers = any($1::text[]) or e.id = any($2::text[]))')
  assert.deepEqual(r.vals, [['evals'], ['n1']])
  const unregistered = entryWhereClauses(fakeDb, 'e', scope({ unregistered: true, context: 'work' })).map((c: Frag) => c.text)
  assert.equal(unregistered.length, 1, 'only the readers clause binds an unregistered caller')
  const registered = entryWhereClauses(fakeDb, 'e', scope({ context: 'work' })).map((c: Frag) => c.text)
  assert.ok(registered[0].startsWith('(e.readers is null'), registered[0])
  assert.ok(registered.length > 1)
})
