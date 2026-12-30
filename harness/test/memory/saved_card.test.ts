/**
 * Tier 3: the card and the reply of a remember. The card shows what the agent just saved, also when the note is for another part of the
 * person's life, another project or another computer than the agent's own. Neither opens the note to anyone who couldn't read it.
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner } from './cleanup-bed.ts'
import { exec, SKIP, startRealMemory, type RealMemory } from './server.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})
type Json = Record<string, any>
const cardOf = (raw: string) => JSON.parse(raw).result?._meta?.['clyde/card'] as Json | undefined
const lineOf = (text: string) => text.split('\n').find((l) => l.startsWith('Visible to: '))

test('every saved note has its card, whatever it was saved for, and the reply says who can read it', { skip: SKIP }, async () => {
  const o = newOwner('va')
  const chat = async (name: string, register: Json) => {
    const s = await bed.open(o, { ui: true, client: `${name}-app` }), r = await s.send('register_agent', { name, surface: 'test', description: 'Saves notes.', ...register })
    assert.ok(!r.error, r.text)
    return s
  }
  const work = await chat('va-work', { context: 'work', computer: 'va-box' }), strict = await chat('va-strict', { context: 'both', projects: ['harbor-app'], strict_projects: true, computer: 'va-box' }), both = await chat('va-both', { context: 'both', computer: 'va-box' })
  // Agents share this computer and this one never registered, so it reads only what all of them may.
  const nameless = await bed.open(o, { ui: true, client: 'va-nameless-app' })
  const cases: [string, typeof work, Json, RegExp, boolean][] = [
    ['open to all', both, {}, /^Visible to: all your agents\.$/, true],
    ['personal, from work', work, { context: 'personal', transferability: 'project', project_slug: 'harbor-app' }, /^Visible to: your home and personal agents, and those registered for both, but not agents kept to other projects\. You aren't one of them, so you can't read this back\.$/, false],
    ['another project', strict, { transferability: 'project', project_slug: 'other-app' }, /^Visible to: all your agents, but not agents kept to other projects\. You aren't/, false],
    ['its own project', strict, { transferability: 'project', project_slug: 'harbor-app' }, /^Visible to: all your agents, but not agents kept to other projects\.$/, true],
    ['another computer', both, { transferability: 'computer', computer: 'va-tablet' }, /^Visible to: your agents on va-tablet\. You aren't/, false],
    ['this computer', both, { transferability: 'computer', computer: 'va-box' }, /^Visible to: your agents on va-box\.$/, true],
    ['a project, on a shared connection', nameless, { context: 'personal', transferability: 'project', project_slug: 'harbor-app' }, /You aren't one of them/, false],
  ]
  for (const [what, s, args, line, back] of cases) {
    const title = `Harbor ${nonce()}`, body = `The gate is green, ${nonce()}.`
    const r = await s.send('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', ...args })
    assert.ok(!r.error, `${what}: ${r.text}`)
    const card = cardOf(r.raw)
    assert.deepEqual([card?.card, card?.entry?.title, card?.entry?.body], ['remembered', title, body], what)
    assert.match(lineOf(r.text)!, line, what)
    // The card is of what was just sent. Reading it back is held to the same walls as ever, card and all.
    const again = await s.send('get_entry', { id: idOf(r.text) })
    assert.equal(again.text.includes(body), back, `${what}: ${again.text}`)
    if (!back) assert.ok(!again.raw.includes(body), what)
  }
})

test('a note its writer may not read gets a card with its title and its readers alone, and nobody else gets one', { skip: SKIP }, async () => {
  const o = newOwner('vb'), s = await bed.open(o, { ui: true, name: 'vb-writer' }), title = `Harbor ${nonce()}`, body = `The gate is green, ${nonce()}.`
  exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', 'graders', '["principal:vb-elsewhere"]', 'human', 'seed')`)
  const r = await s.send('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', readers: 'graders' }), card = cardOf(r.raw)!
  assert.deepEqual(card.saved, { title, readers: "the agents in access group graders. You aren't in it, so you can't read this back." })
  assert.equal(card.entry, undefined)
  assert.ok(!JSON.stringify(card).includes(body) && !JSON.stringify(card).includes(idOf(r.text)))
  const token = `tok-${nonce()}${nonce()}`, other = newOwner('vc')
  exec(`insert into memory.device (name, token_sha256, owner_id) values ('vb-second', '${sha256(token)}', '${o.id}')`)
  for (const [who, where] of [['vb-reader', { id: o.id, token }], ['vc-reader', other]] as const) {
    const reader = await bed.open(where, { ui: true, name: who })
    for (const tool of ['get_entry', 'recall']) assert.ok(!(await reader.send(tool, tool === 'recall' ? { query: title } : { id: idOf(r.text) })).raw.includes(body), `${who} ${tool}`)
  }
})

test('a replaced note says so by the title of the one that replaced it', { skip: SKIP }, async () => {
  const s = await bed.open(newOwner('vd'), { ui: true, name: 'vd-agent' }), old = `Old gate ${nonce()}`, now = `New gate ${nonce()}`
  const first = idOf((await s.send('remember', { pattern: 'observations', title: old, body: 'Red.', evidence: 'x' })).text)
  await s.send('remember', { pattern: 'observations', title: now, body: 'Green.', evidence: 'x', supersedes: [first] })
  const r = await s.send('get_entry', { id: first })
  assert.equal(cardOf(r.raw)!.entry.replaced_by, now)
  assert.match(r.text, new RegExp(`Replaced by: ${now} \\(`))
})
