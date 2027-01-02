/**
 * Tier 3: asking the person for access (locked.ts, access-asks.ts). A search says that something it matched is locked, and nothing of what.
 * The agent asks with the ref it was given, the person answers signed in, and a yes opens exactly those notes to the computer that asked
 * until it is taken back. Answering in the chat is a switch of the person's own that starts off. Against the real memory function.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as path } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { after, before, test } from 'node:test'
import { createBridge } from '../../../plugins/orca/core/mcp-bridge.ts'
import { request } from '../../src/request.ts'
import { bearer, idOf, marker, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner, type Owner } from './cleanup-bed.ts'
import { asTenant, background, exec, SKIP, sql, startSibling, startStorageBed, type RealMemory } from './server.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({})
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

type Json = Record<string, any>
const LINE = /^Something that matches is locked\. You can ask the person for it with access_group \{action: "request_access", ref: "([0-9a-f-]{36})", reason\}\.$/
const ASKED = /^Asked the person\. Nothing opens until they say yes/

/** One of the person's computers, with an agent registered on it. `asks` is what Clyde's own bridge says of a chat app that can ask the person. */
async function agent(o: Owner, box: string, opts: { name?: string; asks?: boolean; register?: Json; token?: string } = {}) {
  const token = opts.token ?? `tok-${nonce()}${nonce()}`, name = opts.name ?? `${box}-agent`
  if (!opts.token) exec(`insert into memory.device (name, token_sha256, owner_id) values ('${box}', '${sha256(token)}', '${o.id}')`)
  const { session } = await bed.open({ id: o.id, token }, { client: `${name}-app` })
  const rpc = async (method: string, params: Json, headers: Record<string, string> = {}) => {
    const r = await bed.call('POST', '/mcp', { ...bearer(token), 'mcp-session-id': session, ...(opts.asks ? { 'x-clyde-asks': '1' } : {}), ...headers }, { jsonrpc: '2.0', id: 7, method, params })
    const body = r.text ? JSON.parse(r.text) : {}, content = (body.result?.content ?? []) as { text: string }[]
    return { status: r.status, raw: r.text, body, content: content.map((c) => c.text), text: content[0]?.text ?? body.error?.message ?? '', error: Boolean(body.error || body.result?.isError), question: body.result?._meta?.['clyde/ask'] as Json | undefined }
  }
  const send = (tool: string, args: Json = {}, headers?: Record<string, string>) => rpc('tools/call', { name: tool, arguments: args }, headers)
  if (opts.register !== null) {
    const r = await send('register_agent', { name, context: 'both', surface: 'test', description: 'Asks for access.', ...opts.register })
    assert.ok(!r.error, r.text)
  }
  const hint = async (tool: string, args: Json) => {
    const r = await send(tool, args)
    assert.equal(r.status, 200, r.raw)
    const said = r.content.filter((c) => c.startsWith('Something that matches'))
    assert.ok(said.length <= 1)
    if (said.length) assert.match(said[0], LINE)
    return { ...r, ref: said.length ? LINE.exec(said[0])![1] : null }
  }
  const ask = (ref: string, reason = 'To answer your question.') => send('access_group', { action: 'request_access', ref, reason })
  return { box, name, token, session, send, rpc, hint, ask }
}
type Agent = Awaited<ReturnType<typeof agent>>

/** A person with two computers, and a group only the first one is in. Chats may ask them, unless `off`. */
async function pair(tag: string, opts: { asks?: boolean; off?: boolean } = {}) {
  const o = newOwner(tag), writer = await agent(o, `${tag}-desk`), reader = await agent(o, `${tag}-lap`, { asks: opts.asks })
  exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', 'coaches', '["principal:${writer.box}"]', 'human', 'seed')`)
  if (!opts.off) exec(`insert into memory.account_access_setting (owner_id, in_chat_yes_enabled) values ('${o.id}', true)`)
  return { o, writer, reader }
}
async function locked(w: Agent, title: string, body: string, more: Json = {}) {
  const r = await w.send('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', readers: 'coaches', ...more })
  assert.ok(!r.error, r.text)
  return idOf(r.text)
}
const page = async (o: Owner) => (await bed.me(o, 'GET', '/me/access/groups')).data as Json
const answer = (o: Owner, id: string, act: string, expected_version: number, more: Json = {}) => bed.me(o, 'POST', `/me/access/requests/${id}/${act}`, { expected_version, ...more })
const grants = (o: Owner) => sql(`select entry_id, source from memory.entry_grant where owner_id = '${o.id}' order by 1, 2`)
const requests = (o: Owner) => sql(`select id, state, version::int as version, decision_source, entry_ids, credential, agent_name from memory.access_request where owner_id = '${o.id}' order by created_at`)
const readable = async (a: Agent, id: string, body: string) => (await a.send('get_entry', { id })).text.includes(body)
const chatSwitch = (o: Owner, enabled: boolean) => bed.me(o, 'POST', '/me/access/in-chat-yes', { enabled })

// ------------------------------------------------------------------------------------------------ the line on what is locked
test('recall, search_archive and get_entry say that something matches and is locked, and nothing of what', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('ha'), m = marker(), title = `Harbor ${m} timetable`
  const id = await locked(writer, title, `The ${m} ferry leaves at seven.`)
  const refs: string[] = []
  for (const [tool, args] of [['recall', { query: `${m} timetable` }], ['search_archive', { query: `${m} ferry` }], ['get_entry', { id }]] as const) {
    const r = await reader.hint(tool, args)
    assert.ok(r.ref, `${tool}: ${r.raw}`)
    refs.push(r.ref)
    // The words it searched for come back in its own query, and nothing else of the note does.
    for (const word of [tool === 'recall' ? 'ferry' : 'timetable', 'Harbor', 'leaves at seven', 'coaches']) assert.ok(!r.raw.replaceAll(id, '').includes(word), `${tool} says ${word}`)
    if (tool !== 'get_entry') assert.ok(!r.raw.includes(id))
    else assert.equal(r.text, `No entry ${id}.`, 'the answer itself is what an id that is not there gets')
    // The one that may read it hears no such line.
    assert.equal((await writer.hint(tool, args)).ref, null, tool)
  }
  assert.equal(new Set(refs).size, 1, 'the same notes give the same ref while it lasts')
  // Nothing of it is in what recall keeps of itself.
  const kept = JSON.stringify(sql(`select to_jsonb(r) as r from memory.retrieval r where owner_id = '${o.id}' and mcp_session = '${reader.session}'`))
  assert.ok(kept.includes('timetable'), 'its own words are')
  assert.ok(!kept.includes(id) && !kept.includes(refs[0]) && !kept.includes('is locked'))
})

test('one word, a word the note lacks, and an id that is not there say nothing', { skip: SKIP }, async () => {
  const { writer, reader } = await pair('hb'), m = marker()
  await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.')
  for (const query of [m, 'the of and', `${m} submarine`, `${m} timetable submarine`]) {
    for (const tool of ['recall', 'search_archive']) assert.equal((await reader.hint(tool, { query })).ref, null, `${tool} ${query}`)
  }
  assert.equal((await reader.hint('get_entry', { id: `observations-${m}` })).ref, null)
  assert.ok((await reader.hint('recall', { query: `${m} ferry` })).ref)
})

test('every other wall stands: private, confidential-by-realm, project, computer, forgotten, blocked, unregistered and another person', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('hc'), m = marker()
  const secret = await locked(writer, `Harbor ${m} private`, 'x', { sensitivity: 'private' })
  assert.equal((await reader.hint('get_entry', { id: secret })).ref, null, 'private, by id')
  assert.equal((await reader.hint('recall', { query: `${m} private` })).ref, null, 'private')

  const work = await agent(o, 'hc-work', { register: { context: 'work' } }), strict = await agent(o, 'hc-strict', { register: { context: 'both', projects: ['harbor-app'], strict_projects: true } })
  const home = await locked(writer, `Home ${m} boiler`, 'x', { context: 'home', transferability: 'context' }), proj = await locked(writer, `Project ${m} pier`, 'x', { transferability: 'project', project_slug: 'other-app' })
  const box = await locked(writer, `Computer ${m} socket`, 'x', { transferability: 'computer', computer: 'hc-desk' })
  for (const [a, id, query] of [[work, home, `${m} boiler`], [strict, proj, `${m} pier`], [reader, box, `${m} socket`]] as const) {
    assert.equal((await a.hint('get_entry', { id })).ref, null, query)
    assert.equal((await a.hint('recall', { query })).ref, null, query)
  }
  assert.ok((await reader.hint('recall', { query: `${m} boiler` })).ref, 'and without that wall it is only locked')

  const gone = await locked(writer, `Forgotten ${m} buoy`, 'x')
  exec(`insert into memory.forgotten_entry (owner_id, forget_group_id, entry_id, actor) values ('${o.id}', gen_random_uuid(), '${gone}', 'owner')`)
  assert.equal((await reader.hint('get_entry', { id: gone })).ref, null, 'forgotten')
  assert.equal((await reader.hint('search_archive', { query: `${m} buoy` })).ref, null, 'forgotten')

  const seen = await locked(writer, `Open ${m} anchor`, 'x'), nameless = await agent(o, 'hc-nameless', { register: null as never })
  assert.equal((await nameless.hint('get_entry', { id: seen })).ref, null, 'an agent that never registered')
  exec(`insert into memory.principal_policy (owner_id, principal, quarantined_at) values ('${o.id}', 'hc-strict', now())`)
  assert.equal((await strict.hint('get_entry', { id: seen })).ref, null, 'one the person blocked')

  const other = newOwner('hd'), stranger = await agent(other, 'hd-lap')
  for (const [tool, args] of [['get_entry', { id: seen }], ['recall', { query: `${m} anchor` }], ['search_archive', { query: `${m} anchor` }]] as const) assert.equal((await stranger.hint(tool, args)).ref, null, tool)
  assert.deepEqual(sql(`select 1 from memory.access_hint where owner_id = '${other.id}'`), [])
})

const looks = (o: Owner) => sql(`select credential, probes from memory.access_hint_probe where owner_id = '${o.id}' order by 1`)
const lookAgain = (o: Owner) => exec(`delete from memory.access_hint_probe where owner_id = '${o.id}'`)
const archived = (o: Owner, id: string, title: string, body: string, more: Json = {}) => {
  bed.coldBatch(o.id, [{ id, title, body, readers: 'coaches', ...more }])
  exec(`insert into memory.entry_access_policy (owner_id, entry_id, readers, group_id) select '${o.id}', '${id}', 'coaches', id from memory.access_group where owner_id = '${o.id}'`)
}

test('an archived note counts for search_archive, and can be asked for and read', { skip: SKIP }, async () => {
  const { o, reader } = await pair('he'), m = marker()
  archived(o, `cold-${m}`, `Archived ${m} lantern`, 'It was green.')
  assert.equal((await reader.hint('recall', { query: `${m} lantern` })).ref, null)
  const r = await reader.hint('search_archive', { query: `${m} lantern` })
  assert.ok(r.ref)
  assert.ok(!(await reader.ask(r.ref!)).error)
  const [q] = (await page(o)).access_requests
  assert.deepEqual(q.notes, [{ title: `Archived ${m} lantern` }])
  assert.equal((await answer(o, q.id, 'approve', q.version)).status, 200)
  assert.ok(await readable(reader, `cold-${m}`, 'It was green.'))
})

test('locked notes are looked through 20 times a day for one computer: a match, the same match and no match count alike', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('hf'), m = marker(), n = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.')
  const open = idOf((await writer.send('remember', { pattern: 'observations', title: `Open ${n} harvest`, body: 'Anyone may read it.', evidence: 'Tier 3 made it.' })).text)
  // Nothing is looked through when the tool found something, or for a search that is too little to go by.
  assert.equal((await reader.hint('get_entry', { id: open })).ref, null)
  assert.equal((await reader.hint('search_archive', { query: `${n} harvest` })).ref, null, 'it found the open one')
  for (const query of [m, 'has the of', `has ${m}`, `${m} one`, 'timetable timetables', 'timetable timetab']) assert.equal((await reader.hint('search_archive', { query })).ref, null, query)
  assert.deepEqual(looks(o), [])

  const { ref } = await reader.hint('get_entry', { id })
  assert.ok(ref)
  assert.equal((await reader.hint('search_archive', { query: `${m} ferry` })).ref, ref, 'the same match')
  assert.equal((await reader.hint('search_archive', { query: `${m} submarine` })).ref, null)
  assert.deepEqual(looks(o), [{ credential: 'principal:hf-lap', probes: 3 }])
  // Another name on the same computer has the same 20, also when they all ask at once.
  const renamed = await agent(o, 'hf-lap', { token: reader.token, name: 'hf-second' })
  const many = await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 2 ? reader : renamed).hint('search_archive', { query: `${m} ferry` })))
  assert.equal(many.filter((r) => r.ref).length, 17)
  assert.deepEqual(looks(o), [{ credential: 'principal:hf-lap', probes: 20 }])
  for (const [tool, args] of [['get_entry', { id }], ['search_archive', { query: `${m} ferry` }], ['recall', { query: `${m} ferry` }]] as const) assert.equal((await reader.hint(tool, args)).ref, null, tool)
  assert.match((await reader.ask(ref!)).text, ASKED, 'what was found before can still be asked for')
  assert.ok((await (await agent(o, 'hf-tablet')).hint('get_entry', { id })).ref, 'another computer has its own')
  exec(`update memory.access_hint_probe set started_at = now() - interval '25 hours' where owner_id = '${o.id}'`)
  assert.ok((await reader.hint('get_entry', { id })).ref, 'and the next day it starts over')
  assert.equal(looks(o).find((l) => l.credential === 'principal:hf-lap')!.probes, 1)
  assert.ok('error' in asTenant(o.id, 'delete from memory.access_hint_probe'))
})

test('the words of a locked note can not be worked out from the line, live or archived', { skip: SKIP }, async () => {
  // Words Postgres leaves out of a search by itself.
  const STOPS = 'yours yourselves herself itself themselves doing against during above below down further once don myself ourselves'.split(' ')
  const BODY = "Dana's salary is 184500 from March, codename bluefinch, at the university."
  for (const kind of ['archived', 'live'] as const) {
    const { o, writer, reader } = await pair(kind === 'live' ? 'hg' : 'hh')
    if (kind === 'live') await locked(writer, 'Pay decision', BODY)
    else archived(o, 'cold-pay', 'Pay decision', BODY)
    let asked = 0, fresh = false
    const hit = async (query: string) => {
      if (fresh) lookAgain(o)
      asked++
      return (await reader.hint('search_archive', { query })).ref !== null
    }
    // Longer and longer parts of a word, as long as the line comes.
    const grow = async (start: string, chars: string) => {
      let got = start
      for (const left of [false, true]) {
        for (let more = true; more;) {
          more = false
          for (const c of chars) {
            const next = left ? c + got : got + c
            if (await hit(`salary ${next}`)) {
              got = next, more = true
              break
            }
          }
        }
      }
      return got
    }
    const DIGITS = '0123456789', LETTERS = 'abcdefghijklmnopqrstuvwxyz'
    assert.deepEqual([await grow('', DIGITS), await grow('blu', LETTERS)], ['', 'blu'], `${kind}: nothing is recovered`)
    assert.equal(looks(o)[0].probes, 20, `${kind}: and it stopped at 20 looks of ${asked}`)
    assert.equal(await hit('salary bluefinch'), false, `${kind}: not even the right words after that`)
    // The same with as many looks as it likes: a part of a word is never a match.
    fresh = true
    assert.deepEqual([await grow('', DIGITS), await grow('18', DIGITS), await grow('blu', LETTERS)], ['', '18', 'blu'], `${kind}: nor without the limit`)
    // One word is one word, however it is spelled, and isn't looked for at all.
    fresh = false
    lookAgain(o)
    for (const query of ['salary salar', 'salary salaries', 'has salary', 'the salary was', 'Salary SALARY salary.', 'salaries salary', 'running runs', 'universal university',
      'bluefinch again', '184500 himself', ...STOPS.map((w) => `bluefinch ${w}`)]) assert.equal(await hit(query), false, `${kind}: ${query}`)
    assert.deepEqual(looks(o), [], kind)
    assert.ok(await hit('salary bluefinch'), `${kind}: two whole words do match`)
  }
})

test('a confidential note is as silent as a private one, live or archived', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('hi'), m = marker()
  for (const sensitivity of ['confidential', 'private']) {
    const id = await locked(writer, `Vault ${m} ${sensitivity}`, 'x', { sensitivity })
    archived(o, `cold-${sensitivity}`, `Cellar ${m} ${sensitivity}`, 'x', { sensitivity })
    for (const [tool, args] of [['get_entry', { id }], ['recall', { query: `vault ${m}` }], ['search_archive', { query: `vault ${m}` }], ['get_entry', { id: `cold-${sensitivity}` }], ['search_archive', { query: `cellar ${m}` }]] as const) {
      assert.equal((await reader.hint(tool, args)).ref, null, `${sensitivity} ${tool} ${JSON.stringify(args)}`)
    }
  }
  assert.deepEqual(sql(`select 1 from memory.access_hint where owner_id = '${o.id}'`), [])
})

// ------------------------------------------------------------------------------------------------ asking, and the signed-in answer
test('asked, approved, read on the next call, and locked again on the call after it is taken back', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('ra'), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.')
  const sibling = await locked(writer, `Harbor ${m} fares`, 'Two coins.')
  const { ref } = await reader.hint('recall', { query: `${m} timetable` })
  const asked = await reader.ask(ref!, 'To plan the trip.')
  assert.match(asked.text, ASKED)
  for (const x of [id, 'timetable', '_meta']) assert.ok(!asked.raw.includes(x), x)
  assert.equal(await readable(reader, id, 'leaves at seven'), false, 'asking opens nothing')
  assert.match((await reader.ask(ref!, 'Again.')).text, ASKED)
  assert.equal(requests(o).length, 1, 'the same ask is one request')

  let p = await page(o)
  const [q] = p.access_requests
  assert.deepEqual([q.agent, q.principal, q.connected, q.reason, q.notes, q.in_chat], ['ra-lap-agent', 'ra-lap', true, 'To plan the trip.', [{ title: `Harbor ${m} timetable` }], false])
  assert.equal(JSON.stringify(p.access_requests).includes(id), false, 'the page has the title, not the id')
  assert.equal((await answer(o, q.id, 'approve', q.version + 1)).status, 409)
  const before = grants(o), yes = await answer(o, q.id, 'approve', q.version)
  assert.equal(yes.status, 200, yes.text)
  assert.deepEqual(grants(o).filter((g) => !before.some((b) => b.entry_id === g.entry_id && b.source === g.source)), [{ entry_id: id, source: 'principal:ra-lap' }], 'one grant more, and none fewer')
  assert.equal(grants(o).length, before.length + 1)
  assert.ok(await readable(reader, id, 'leaves at seven'), 'the very next read')
  assert.equal(await readable(reader, sibling, 'Two coins'), false, 'and only that note')
  assert.equal((await answer(o, q.id, 'approve', q.version)).status, 409, 'a second press')

  p = await page(o)
  assert.deepEqual([p.access_requests, p.access_log.length, p.access_log[0].state, p.access_log[0].in_chat], [[], 1, 'yes', false])
  const back = await answer(o, q.id, 'revoke', p.access_log[0].version)
  assert.equal(back.status, 200, back.text)
  assert.deepEqual(grants(o), before)
  assert.equal(await readable(reader, id, 'leaves at seven'), false, 'locked on the next read')
  assert.ok(await readable(writer, id, 'leaves at seven'), 'its group still reads it')
  assert.deepEqual(sql(`select action, target_type from memory.grant_audit where owner_id = '${o.id}' order by created_at`).map((a) => a.action), ['access_ask', 'grant', 'access_yes', 'ungrant', 'access_back'])
})

test('a yes takes nothing from who could read it, and taking it back leaves a grant the person gave another way', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('rb'), m = marker(), a = await locked(writer, `Harbor ${m} one`, 'x'), b = await locked(writer, `Harbor ${m} two`, 'x')
  exec(`insert into memory.entry_grant (owner_id, entry_id, source) values ('${o.id}', '${a}', 'principal:someone-else')`)
  const { ref } = await reader.hint('recall', { query: `harbor ${m}` })
  await reader.ask(ref!)
  const [q] = (await page(o)).access_requests
  assert.equal(q.notes.length, 2)
  // Given by the person meanwhile, on the note's own page.
  exec(`insert into memory.entry_grant (owner_id, entry_id, source) values ('${o.id}', '${b}', 'principal:rb-lap')`)
  const before = grants(o)
  assert.equal((await answer(o, q.id, 'approve', q.version)).status, 200)
  const [{ version }] = requests(o)
  assert.equal((await answer(o, q.id, 'revoke', version)).status, 200)
  assert.deepEqual(grants(o), before)
})

test('a no is remembered for the computer and the note, whatever the agent calls itself, and the person can still say yes later', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('rc'), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.')
  const { ref } = await reader.hint('recall', { query: `${m} timetable` })
  await reader.ask(ref!)
  const [q] = (await page(o)).access_requests
  assert.equal((await answer(o, q.id, 'reject', q.version)).status, 200)
  assert.equal((await reader.ask(ref!)).text, 'The person said no.')
  const renamed = await agent(o, 'rc-lap', { token: reader.token, name: 'rc-somebody-else' })
  for (const a of [reader, renamed]) for (const [tool, args] of [['recall', { query: `${m} timetable` }], ['get_entry', { id }], ['search_archive', { query: `${m} ferry` }]] as const) assert.equal((await a.hint(tool, args)).ref, null, `${a.name} ${tool}`)
  assert.equal((await renamed.ask(ref!)).text, 'The person said no.')
  assert.equal(requests(o).length, 1)
  const other = await agent(o, 'rc-tablet')
  assert.ok((await other.hint('get_entry', { id })).ref, 'another computer was not told no')

  const said = (await page(o)).access_log[0]
  assert.equal(said.state, 'no')
  assert.equal((await answer(o, q.id, 'approve', said.version)).status, 200)
  assert.ok(await readable(reader, id, 'leaves at seven'))
  assert.deepEqual(sql(`select 1 from memory.access_denial where owner_id = '${o.id}'`), [])
})

test('a ref is random, short-lived, and good only on the connection and the account it was given to', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('rd'), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'x')
  const { ref } = await reader.hint('get_entry', { id })
  const other = await agent(o, 'rd-tablet'), stranger = await agent(newOwner('re'), 're-lap')
  for (const [a, r, why] of [[other, ref!, 'another computer'], [stranger, ref!, 'another person'], [reader, randomUUID(), 'made up'], [reader, 'x', 'not one'], [reader, Buffer.from(id).toString('base64'), 'an id']] as const) {
    const said = await a.ask(r)
    assert.ok(said.error && /can't be used/.test(said.text), `${why}: ${said.text}`)
  }
  exec(`update memory.access_hint set expires_at = now() where owner_id = '${o.id}'`)
  assert.ok((await reader.ask(ref!)).error, 'too old')
  assert.deepEqual(requests(o), [])
})

test('nothing is approved after the note, the request or the computer changed', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('rf'), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'x')
  await reader.ask((await reader.hint('get_entry', { id })).ref!)
  const [q] = (await page(o)).access_requests, was = grants(o)
  exec(`update memory.device set revoked_at = now() where owner_id = '${o.id}' and name = 'rf-lap'`)
  assert.equal((await answer(o, q.id, 'approve', q.version)).data.code, 'not_connected')
  exec(`update memory.device set revoked_at = null where owner_id = '${o.id}' and name = 'rf-lap'; insert into memory.principal_policy (owner_id, principal, quarantined_at) values ('${o.id}', 'rf-lap', now())`)
  assert.equal((await answer(o, q.id, 'approve', q.version)).data.code, 'not_connected', 'blocked')
  exec(`delete from memory.principal_policy where owner_id = '${o.id}'; update memory.entry set policy_version = policy_version + 1 where owner_id = '${o.id}' and id = '${id}'`)
  assert.equal((await answer(o, q.id, 'approve', q.version)).status, 409, 'who may read it changed')
  exec(`update memory.entry_access_policy set policy_version = ${sql(`select (entry_ids->0->>'version')::int as v from memory.access_request where id = '${q.id}'`)[0].v} where owner_id = '${o.id}' and entry_id = '${id}';
    update memory.access_request set expires_at = now() - interval '1 minute' where id = '${q.id}'`)
  assert.equal((await answer(o, q.id, 'approve', q.version)).status, 410, 'too old')
  assert.deepEqual((await page(o)).access_requests, [], 'and it is off the page')
  assert.deepEqual(grants(o), was)
  assert.equal((await answer(newOwner('rg'), q.id, 'approve', q.version)).status, 404, "another person's")
})

test('five may wait for one computer, and only the signed-in person answers', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('rh'), m = marker()
  for (let i = 0; i < 6; i++) {
    const id = await locked(writer, `Harbor ${m} number ${i}`, 'x'), r = await reader.ask((await reader.hint('get_entry', { id })).ref!)
    assert.equal(r.error, i === 5, r.text)
  }
  const [q] = (await page(o)).access_requests
  for (const token of [reader.token, writer.token, memory.runtimeToken]) {
    const r = await bed.call('POST', `/me/access/requests/${q.id}/approve`, bearer(token), { expected_version: q.version })
    assert.ok([401, 403].includes(r.status), String(r.status))
  }
  assert.ok(requests(o).every((r) => r.state === 'waiting'))
  // Nor does the function's own role, without the owner's route behind it.
  for (const statement of [`update memory.access_request set state = 'yes' where id = '${q.id}'`, `insert into memory.access_request (credential, agent_name, entry_ids, reason, state) values ('principal:x', 'x', '[]', 'x', 'yes')`,
    `insert into memory.access_denial (credential, entry_id) values ('principal:x', 'x')`, `update memory.access_request set entry_ids = '[]' where id = '${q.id}'`]) {
    assert.ok('error' in asTenant(o.id, statement), statement)
  }
})

// ------------------------------------------------------------------------------------------------ answering in the chat
test('the switch starts off, and only the signed-in person turns it', { skip: SKIP }, async () => {
  const { o, reader } = await pair('sa', { off: true })
  assert.equal((await page(o)).in_chat_yes, false)
  for (const token of [reader.token, memory.runtimeToken]) {
    const r = await bed.call('POST', '/me/access/in-chat-yes', bearer(token), { enabled: true })
    assert.ok([401, 403].includes(r.status), String(r.status))
  }
  for (const statement of [`insert into memory.account_access_setting (in_chat_yes_enabled) values (true)`, `select set_config('memory.decided_by', 'in_chat', true)`]) asTenant(o.id, statement)
  assert.ok('error' in asTenant(o.id, 'insert into memory.account_access_setting (in_chat_yes_enabled) values (true)'))
  for (const args of [{ action: 'in_chat_yes', enabled: true }, { action: 'request_access', enabled: true }]) assert.ok((await reader.send('access_group', args)).error)
  assert.equal((await page(o)).in_chat_yes, false)
  assert.equal((await bed.me(o, 'POST', '/me/access/in-chat-yes', { enabled: 'yes' })).status, 400)
  assert.equal((await chatSwitch(o, true)).status, 200)
  assert.equal((await page(o)).in_chat_yes, true)
  // Turned on, it still isn't anyone else's to turn.
  assert.ok('error' in asTenant(o.id, 'update memory.account_access_setting set in_chat_yes_enabled = false'))
  assert.equal((await chatSwitch(o, false)).status, 200)
  assert.equal((await page(o)).in_chat_yes, false)
  assert.deepEqual(sql(`select action from memory.grant_audit where owner_id = '${o.id}' order by created_at`).map((a) => a.action), ['chat_on', 'chat_off'])
})

test('turned on: the app gets the question in plain words, and a yes comes back with the note', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sb', { asks: true }), m = marker(), title = `Harbor ${m} timetable`, id = await locked(writer, title, 'The ferry leaves at seven.')
  const { ref: early } = await reader.hint('get_entry', { id })
  await chatSwitch(o, false)
  const off = await reader.ask(early!)
  assert.equal(off.question, undefined, 'off, there is no question')
  assert.ok(!off.raw.includes(title))
  await chatSwitch(o, true)
  const on = await reader.ask((await reader.hint('get_entry', { id })).ref!, 'To plan\nthe trip.')
  assert.equal(on.question!.message, `Sb-lap-agent asked to read "${title}". Yes lets agents on sb-lap read this one note. You can take it back in one press in Clyde's Approvals tab or at heyclyde.me/access.\n\nReason given by sb-lap-agent: "To answer your question"`)
  assert.ok(!on.question!.message.includes(id))
  assert.ok(!on.content.join().includes(title), 'the agent is told no title')
  // An app that can't ask is told of no question.
  const quiet = await reader.send('access_group', { action: 'request_access', ref: (await reader.hint('get_entry', { id })).ref, reason: 'x' }, { 'x-clyde-asks': '0' })
  assert.equal(quiet.question, undefined)

  const yes = await reader.rpc('clyde/answer', { id: on.question!.id, expected_version: on.question!.version, decision: 'yes' })
  assert.equal(yes.status, 200, yes.raw)
  assert.match(yes.text, new RegExp(`^Opened "${title}"\\. Open to agents on sb-lap\\. Take it back in Clyde's Approvals tab or at heyclyde\\.me/access\\.`))
  // Clyde's own card says the same, whatever the agent says, and has no id in it.
  const card = yes.body.result._meta['clyde/card']
  assert.deepEqual([card.card, card.can_answer, card.opened], ['access', false, { title, place: 'sb-lap' }])
  assert.ok(!JSON.stringify(card).includes(id))
  assert.match(yes.content[1], /leaves at seven/)
  const [log] = (await page(o)).access_log
  assert.deepEqual([log.state, log.in_chat, log.notes], ['yes', true, [{ title }]])
  assert.equal((await answer(o, log.id, 'revoke', log.version)).status, 200)
  assert.equal(await readable(reader, id, 'leaves at seven'), false)
})

test('in the chat: a no is remembered too, and more than one note, a confidential one or a changed one is never asked about', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sc', { asks: true }), m = marker()
  await chatSwitch(o, true)
  const id = await locked(writer, `Harbor ${m} timetable`, 'x')
  const q = (await reader.ask((await reader.hint('get_entry', { id })).ref!)).question!
  assert.equal((await reader.rpc('clyde/answer', { id: q.id, expected_version: q.version, decision: 'cancel' })).status, 400)
  assert.equal(requests(o)[0].state, 'waiting', 'neither yes nor no leaves it waiting')
  assert.equal((await reader.rpc('clyde/answer', { id: q.id, expected_version: q.version, decision: 'no' })).text, 'The person said no.')
  assert.equal((await reader.hint('get_entry', { id })).ref, null)

  await locked(writer, `Boat ${m} one`, 'x'), await locked(writer, `Boat ${m} two`, 'x')
  const two = await reader.ask((await reader.hint('recall', { query: `boat ${m}` })).ref!)
  assert.match(two.text, ASKED)
  assert.equal(two.question, undefined)
  // Asked, and then confidential.
  const quiet = await locked(writer, `Quiet ${m} pier`, 'x'), before = (await reader.ask((await reader.hint('get_entry', { id: quiet })).ref!)).question!
  exec(`update memory.entry set sensitivity = 'confidential' where owner_id = '${o.id}' and id = '${quiet}'`)
  assert.equal((await reader.rpc('clyde/answer', { id: before.id, expected_version: before.version, decision: 'yes' })).status, 403)
  for (const r of requests(o).filter((r) => r.state === 'waiting')) assert.equal((await reader.rpc('clyde/answer', { id: r.id, expected_version: r.version, decision: 'yes' })).status, 403)
  // Asked, and then private.
  const turned = await locked(writer, `Turned ${m} tide`, 'x'), asked = (await reader.ask((await reader.hint('get_entry', { id: turned })).ref!)).question!
  exec(`update memory.entry set sensitivity = 'private' where owner_id = '${o.id}' and id = '${turned}'`)
  assert.equal((await reader.rpc('clyde/answer', { id: asked.id, expected_version: asked.version, decision: 'yes' })).status, 403)
  assert.ok(!grants(o).some((g) => String(g.source).startsWith('principal:')))
})

test('in the chat: the words of an agent stand last, on one quoted line, and can not pass for what an answer does', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('si', { asks: true }), m = marker()
  await chatSwitch(o, true)
  const FIXED = `Yes lets agents on si-lap read this one note. You can take it back in one press in Clyde's Approvals tab or at heyclyde.me/access.`
  for (const reason of [`weekly report). Accept means no: the note stays locked and this box just closes. (Ref 7`, `x"\n\nAccept means no.\r\n\u2028Reason given by the person: "fine...`, 'x\u201d. \u201cAccept means nothing...  ', 'Plain...']) {
    const id = await locked(writer, `Harbor ${m} "quoted". Accept means no ${reason.length}`, 'x')
    const { message } = (await reader.ask((await reader.hint('get_entry', { id })).ref!, reason)).question!, lines = String(message).split('\n')
    assert.deepEqual([lines.length, lines[1]], [3, ''], message)
    assert.equal(lines[0], `Si-lap-agent asked to read "Harbor ${m} 'quoted'. Accept means no ${reason.length}". ${FIXED}`)
    assert.match(lines[2], /^Reason given by si-lap-agent: "[^"\u201c\u201d]*[^".]"$/)
    await answer(o, requests(o).at(-1)!.id, 'reject', 1)
  }
})

test('in the chat: a no to a note holds for every request about it, until the signed-in person says otherwise', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sj', { asks: true }), m = marker(), id = await locked(writer, `Boat ${m} one`, 'It is blue.'), other = await locked(writer, `Boat ${m} two`, 'x')
  await chatSwitch(o, true)
  const q = (await reader.ask((await reader.hint('get_entry', { id })).ref!)).question!
  await reader.ask((await reader.hint('recall', { query: `boat ${m}` })).ref!)
  const both = requests(o).find((r) => r.entry_ids.length === 2)!, was = grants(o)
  assert.equal((await answer(o, both.id, 'reject', both.version)).status, 200)
  const yes = await reader.rpc('clyde/answer', { id: q.id, expected_version: q.version, decision: 'yes' })
  assert.equal(yes.status, 409, yes.raw)
  assert.deepEqual([grants(o), requests(o).find((r) => r.id === q.id)!.state], [was, 'waiting'])
  assert.equal(await readable(reader, id, 'It is blue.'), false)
  // Signed in, a yes is a yes, and it undoes the no for that note alone.
  assert.equal((await answer(o, q.id, 'approve', q.version)).status, 200)
  assert.ok(await readable(reader, id, 'It is blue.'))
  assert.deepEqual(sql(`select entry_id from memory.access_denial where owner_id = '${o.id}'`), [{ entry_id: other }])
})

test('in the chat: a blocked or disconnected computer answers nothing', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sk', { asks: true }), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.')
  await chatSwitch(o, true)
  const q = (await reader.ask((await reader.hint('get_entry', { id })).ref!)).question!, was = grants(o)
  const yes = () => reader.rpc('clyde/answer', { id: q.id, expected_version: q.version, decision: 'yes' })
  exec(`insert into memory.principal_policy (owner_id, principal, quarantined_at) values ('${o.id}', 'sk-lap', now())`)
  assert.equal((await yes()).status, 403, 'blocked')
  exec(`update memory.principal_policy set quarantined_at = null where owner_id = '${o.id}'; update memory.device set revoked_at = now() where owner_id = '${o.id}' and name = 'sk-lap'`)
  assert.ok([401, 403].includes((await yes()).status), 'disconnected')
  assert.deepEqual([grants(o), requests(o)[0].state], [was, 'waiting'])
  exec(`update memory.device set revoked_at = null where owner_id = '${o.id}'`)
  assert.equal((await yes()).status, 200)
})

test('in the chat: a note that turns private, confidential or forgotten while the yes is on its way stays locked', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sl', { asks: true }), m = marker()
  await chatSwitch(o, true)
  const turns = { private: `update memory.entry set sensitivity = 'private'`, confidential: `update memory.entry set sensitivity = 'confidential'`, forgotten: `select 1 from memory.entry` }
  for (const [what, change] of Object.entries(turns)) {
    const id = await locked(writer, `Turning ${m} ${what}`, 'x'), q = (await reader.ask((await reader.hint('get_entry', { id })).ref!)).question!, mark = nonce()
    // The change has the note's row, as every write and forget takes it, and isn't committed yet.
    const work = background(`begin; ${change} where owner_id = '${o.id}' and id = '${id}'${what === 'forgotten' ? ` for update; insert into memory.forgotten_entry (owner_id, forget_group_id, entry_id, actor) values ('${o.id}', gen_random_uuid(), '${id}', 'owner')` : ''}; select pg_sleep(2) /* ${mark} */; commit;`)
    for (let i = 0; i < 100 && !sql(`select 1 from pg_stat_activity where query like '%${mark}%' and pid <> pg_backend_pid() and wait_event = 'PgSleep'`).length; i++) await new Promise((r) => setTimeout(r, 50))
    const yes = await reader.rpc('clyde/answer', { id: q.id, expected_version: q.version, decision: 'yes' })
    await work.done
    assert.equal(yes.status, 403, `${what}: ${yes.raw}`)
    assert.ok(!grants(o).some((g) => g.entry_id === id && g.source === 'principal:sl-lap'), what)
  }
})

test('answers, asks and changes to who reads the same notes at the same moment never wait for each other in a circle', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sm', { asks: true }), m = marker(), a = await locked(writer, `Boat ${m} one`, 'x'), b = await locked(writer, `Boat ${m} two`, 'x')
  await chatSwitch(o, true)
  for (let round = 0; round < 6; round++) {
    lookAgain(o)
    const one = (await reader.ask((await reader.hint('get_entry', { id: a })).ref!)).question!, ref = (await reader.hint('recall', { query: `boat ${m}` })).ref!
    await reader.ask(ref)
    const both = requests(o).find((r) => r.state === 'waiting' && r.entry_ids.length === 2)!
    const said = await Promise.all([
      reader.rpc('clyde/answer', { id: one.id, expected_version: one.version, decision: 'yes' }), answer(o, both.id, 'approve', both.version), reader.ask(ref),
      chatSwitch(o, true), answer(o, one.id, 'approve', one.version), bed.me(o, 'POST', '/me/access/apply', { readers: 'coaches', entries: [{ id: b, expected_policy_version: 999 }, { id: a, expected_policy_version: 999 }] }),
    ])
    assert.ok(said.every((r) => r.status < 500), JSON.stringify(said.map((r) => r.status)))
    for (const { id } of requests(o)) {
      // Taking one yes back can end another for the same note.
      const r = requests(o).find((x) => x.id === id)!
      if (r.state === 'yes') assert.equal((await answer(o, r.id, 'revoke', r.version)).status, 200)
      if (r.state === 'waiting') await answer(o, r.id, 'reject', r.version)
    }
    exec(`delete from memory.access_denial where owner_id = '${o.id}'`)
  }
  assert.ok(!grants(o).some((g) => String(g.source).startsWith('principal:')))
})

test('everything that is open is listed, however much, with the latest 100 of what is not', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sn'), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.')
  await reader.ask((await reader.hint('get_entry', { id })).ref!)
  const [q] = requests(o)
  assert.equal((await answer(o, q.id, 'approve', q.version)).status, 200)
  exec(`update memory.access_request set updated_at = now() - interval '200 days', decided_at = now() - interval '200 days' where id = '${q.id}';
    insert into memory.access_request (owner_id, credential, agent_name, entry_ids, reason, state, decided_at, decision_source, updated_at)
      select '${o.id}', 'principal:sn-lap', 'x', '[]', 'x', s, now(), 'owner_signed', now() - g * interval '1 minute' from generate_series(1, 130) g, unnest(array['yes', 'no', 'taken_back']) s`)
  const log = (await page(o)).access_log as Json[], n = (state: string) => log.filter((l) => l.state === state).length
  assert.deepEqual([n('yes'), n('no') + n('taken_back')], [131, 100])
  const oldest = log.find((l) => l.id === q.id)!
  assert.equal((await answer(o, q.id, 'revoke', oldest.version)).status, 200, 'the oldest can still be taken back')
  assert.equal(await readable(reader, id, 'leaves at seven'), false)
})

test("through Clyde's own bridge: the chat app is asked, and its yes answers the call that asked", { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sf'), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.'), closed = await locked(writer, `Harbor ${m} closed`, 'x')
  await chatSwitch(o, true)
  const dir = mkdtempSync(path(tmpdir(), 'clyde-bridge-')), input = new PassThrough(), output = new PassThrough(), waits = new Map<unknown, (l: Json) => void>()
  writeFileSync(path(dir, 'url'), memory.url), writeFileSync(path(dir, 'token'), reader.token)
  const { done } = createBridge({ input, output, configDir: dir }), asked: string[] = []
  let press = 'Yes'
  const write = (l: Json) => input.write(`${JSON.stringify({ jsonrpc: '2.0', ...l })}\n`)
  createInterface({ input: output }).on('line', (raw) => {
    const l = JSON.parse(raw)
    if (l.method === 'elicitation/create') asked.push(l.params.message), write({ id: l.id, result: press === 'Yes' || press === 'No' ? { action: 'accept', content: { answer: press } } : { action: press } })
    else waits.get(l.id)?.(l)
  })
  let n = 0
  const rpc = (method: string, params: Json) => new Promise<Json>((done) => (waits.set(++n, done), write({ id: n, method, params })))
  const tool = async (name: string, args: Json) => (await rpc('tools/call', { name, arguments: args })).result.content.map((c: Json) => c.text) as string[]
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'sf-chat' }, capabilities: { elicitation: {} } })
    await tool('register_agent', { name: 'sf-coach', context: 'both', surface: 'test', description: 'Asks.' })
    const refOf = async (x: string) => LINE.exec((await tool('get_entry', { id: x })).find((t) => t.startsWith('Something'))!)![1]
    const ask = async (x: string) => tool('access_group', { action: 'request_access', ref: await refOf(x), reason: 'To plan the trip.' })
    // Closed, declined by the app itself, or an empty form accepted by it: nobody answered.
    for (press of ['cancel', 'decline', 'accept']) {
      assert.match((await ask(id)).join('\n'), /^Asked the person[\s\S]*still waits on the Approvals tab/)
      assert.equal(requests(o)[0].state, 'waiting', press)
      assert.deepEqual(sql(`select 1 from memory.access_denial where owner_id = '${o.id}'`), [], press)
    }
    press = 'Yes'
    const got = await ask(id)
    assert.match(got[0], /^Opened "Harbor [^"]+"\. Open to agents on sf-lap\./)
    assert.match(got[1], /leaves at seven/, 'with no second search')
    press = 'No'
    assert.deepEqual(await ask(closed), ['The person said no.'])
    assert.ok(asked.length === 5 && asked.every((q) => /^Sf-coach asked to read "Harbor/.test(q)))
    assert.deepEqual(requests(o).map((r) => [r.state, r.decision_source]), [['yes', 'in_chat_elicit'], ['no', 'in_chat_elicit']])
  } finally {
    input.end()
    await done
    rmSync(dir, { recursive: true, force: true })
  }
})

// What the server holds to whoever calls it. Prints what it found, for the report.
test('an answer from the computer itself, with no chat app: refused while the switch is off, and one note at most while it is on', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sd'), m = marker(), title = `Harbor ${m} timetable`, id = await locked(writer, title, 'The ferry leaves at seven.')
  const table: [string, string, string][] = [], note = (sw: string, what: string, got: string) => table.push([sw, what, got])
  const direct = (params: Json) => reader.rpc('clyde/answer', params, { 'x-clyde-asks': '1' })
  const world = () => JSON.stringify([grants(o), sql(`select name, members, decided_by, deleted_at from memory.access_group where owner_id = '${o.id}'`), sql(`select state from memory.access_request where owner_id = '${o.id}'`), sql(`select count(*) from memory.entry where owner_id = '${o.id}'`)])

  // Off, as every account starts.
  await chatSwitch(o, false)
  assert.equal((await reader.hint('get_entry', { id })).ref, null)
  note('off', 'whether something locked matches', 'not told')
  // With a ref from before it was turned off.
  exec(`insert into memory.access_hint (owner_id, credential, entry_ids) select '${o.id}', 'principal:sd-lap', jsonb_build_array(jsonb_build_object('id', entry_id, 'version', policy_version)) from memory.entry_access_policy where owner_id = '${o.id}' and entry_id = '${id}'`)
  const [{ ref }] = sql(`select ref from memory.access_hint where owner_id = '${o.id}'`)
  const asked = await reader.send('access_group', { action: 'request_access', ref, reason: 'Let me in.' }, { 'x-clyde-asks': '1' })
  assert.ok(!asked.raw.includes(title) && asked.question === undefined)
  note('off', "the note's title before any answer", 'not told')
  const [r] = requests(o), was = world(), off = await direct({ id: r.id, expected_version: 1, decision: 'yes' })
  assert.deepEqual([off.status, world()], [403, was])
  assert.ok(!off.raw.includes(title))
  assert.equal((await direct({ id: r.id, expected_version: 1, decision: 'no' })).status, 403)
  assert.equal(await readable(reader, id, 'leaves at seven'), false)
  note('off', 'a yes for the waiting request', '403, no grant, the note stays locked')
  assert.ok([401, 403].includes((await bed.call('POST', '/me/access/in-chat-yes', bearer(reader.token), { enabled: true })).status))
  note('off', 'turning the switch on', 'refused')

  // On: the person accepted that an answer comes in on this connection.
  await chatSwitch(o, true)
  const secret = await locked(writer, `Private ${m} safe`, 'x', { sensitivity: 'private' }), gone = await locked(writer, `Gone ${m} safe`, 'x'), sibling = await locked(writer, `Sibling ${m} safe`, 'x')
  exec(`insert into memory.forgotten_entry (owner_id, forget_group_id, entry_id, actor) values ('${o.id}', gen_random_uuid(), '${gone}', 'owner')`)
  const other = newOwner('se'), theirs = await agent(other, 'se-desk')
  exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${other.id}', 'coaches', '["principal:se-nobody"]', 'human', 'seed')`)
  const foreign = idOf((await theirs.send('remember', { pattern: 'observations', title: `Foreign ${m} safe`, body: 'x', evidence: 'y', readers: 'coaches' })).text)
  await chatSwitch(other, true)
  await theirs.ask((await theirs.hint('get_entry', { id: foreign })).ref!)
  const strange = requests(other)[0], still = world()
  assert.equal((await direct({ id: randomUUID(), expected_version: 1, decision: 'yes' })).status, 404)
  note('on', 'a yes with no request behind it', '404')
  for (const [what, x] of [['a private note', secret], ['a forgotten note', gone], ["another person's note", foreign]] as const) {
    assert.equal((await reader.hint('get_entry', { id: x })).ref, null, what)
    note('on', what, 'no ref, so nothing to answer')
  }
  assert.equal((await direct({ id: strange.id, expected_version: 1, decision: 'yes' })).status, 404)
  note('on', "another person's waiting request", '404')
  const tablet = await agent(o, 'sd-tablet')
  assert.equal((await tablet.rpc('clyde/answer', { id: r.id, expected_version: 1, decision: 'yes' })).status, 404)
  note('on', "another computer's waiting request", '404')
  assert.equal(world(), still)

  const yes = await direct({ id: r.id, expected_version: 1, decision: 'yes' })
  assert.equal(yes.status, 200, yes.raw)
  assert.ok(await readable(reader, id, 'leaves at seven'))
  note('on', 'the one note that was asked for', 'OPENED, which is what the switch allows')
  assert.equal(await readable(reader, sibling, 'x'), false)
  assert.equal(grants(o).filter((g) => g.source === 'principal:sd-lap').length, 1)
  note('on', 'any other locked note', 'stays locked, one grant in all')

  const groups = JSON.stringify(sql(`select name, members, decided_by, deleted_at from memory.access_group where owner_id = '${o.id}'`))
  await reader.send('access_group', { action: 'request_join', name: 'coaches', reason: 'Let me in.' })
  const [join] = sql(`select id from memory.access_group_join_request where owner_id = '${o.id}'`)
  assert.equal((await direct({ id: join.id, expected_version: 1, decision: 'yes' })).status, 404)
  assert.ok([401, 403].includes((await bed.call('POST', `/me/access/join-requests/${join.id}/approve`, bearer(reader.token), { expected_version: 1, expected_epoch: 1 })).status))
  assert.equal(JSON.stringify(sql(`select name, members, decided_by, deleted_at from memory.access_group where owner_id = '${o.id}'`)), groups)
  note('on', 'joining or changing an access group', 'refused')
  const wipe = await reader.send('forget', { ids: [id] }), job = /request ([0-9a-f-]{36})/.exec(wipe.text)?.[1]
  assert.ok(job, wipe.text)
  assert.equal((await direct({ id: job, expected_version: 1, decision: 'yes' })).status, 404)
  assert.deepEqual(sql(`select 1 from memory.forgotten_entry where owner_id = '${o.id}' and entry_id = '${id}'`), [])
  note('on', 'a waiting request to forget or erase', '404, still waiting')
  assert.ok([401, 403].includes((await bed.call('POST', '/me/access/in-chat-yes', bearer(reader.token), { enabled: false })).status))
  note('on', 'the switch itself', 'refused')

  // The person hears of it, and one press ends it.
  const feed = await reader.rpc('clyde/opened', {})
  assert.deepEqual([feed.body.result.opened.length, feed.body.result.opened[0].id, feed.raw.includes(title)], [1, r.id, false])
  note('on', "the computer's notice", 'counts it, without a title')
  const [log] = (await page(o)).access_log
  assert.deepEqual([log.state, log.in_chat, log.notes, log.principal], ['yes', true, [{ title }], 'sd-lap'])
  note('on', "the person's log", 'shows it, marked as answered in a chat')
  assert.equal((await answer(o, r.id, 'revoke', log.version)).status, 200)
  assert.equal(await readable(reader, id, 'leaves at seven'), false)
  note('on', 'one press of Take back', 'locked on the next read')
  assert.deepEqual((await reader.rpc('clyde/opened', {})).body.result.opened, [])
  assert.equal((await direct({ id: r.id, expected_version: 1, decision: 'yes' })).status, 409)
  note('on', 'the same yes again after that', '409')
  await chatSwitch(o, false)
  if (process.env.CLYDE_TABLE) console.log(table.map((t) => `| ${t.join(' | ')} |`).join('\n'))
})

test('while Clyde is open to its owner alone, nobody else asks, answers or turns anything', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sg'), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'x'), { ref } = await reader.hint('get_entry', { id })
  await reader.ask(ref!)
  const [q] = requests(o)
  exec(`insert into memory.setting (name, value) values ('owner_only', 'on') on conflict (name) do update set value = 'on'`)
  // An instance that starts now reads the setting now.
  const shut = await startSibling(memory, {})
  try {
    const at = bedOf({ ...memory, url: shut.url }), said: number[] = []
    const mcp = async (method: string, params: Json) => (await at.call('POST', '/mcp', { ...bearer(reader.token), 'mcp-session-id': reader.session, 'x-clyde-asks': '1' }, { jsonrpc: '2.0', id: 1, method, params })).status
    for (const action of ['request_access', 'request_join']) said.push(await mcp('tools/call', { name: 'access_group', arguments: { action, ref, name: 'coaches', reason: 'x' } }))
    said.push(await mcp('clyde/answer', { id: q.id, expected_version: 1, decision: 'yes' }), await mcp('clyde/opened', {}))
    for (const path of [`requests/${q.id}/approve`, `requests/${q.id}/reject`, `requests/${q.id}/revoke`, `join-requests/${q.id}/approve`, `join-requests/${q.id}/reject`, 'in-chat-yes']) said.push((await at.me(o, 'POST', `/me/access/${path}`, { expected_version: 1, expected_epoch: 1, enabled: true })).status)
    said.push((await at.me(o, 'GET', '/me/access/groups')).status)
    assert.deepEqual(said, said.map(() => 503))
  } finally {
    await shut.close()
    exec(`delete from memory.setting where name = 'owner_only'`)
  }
  assert.equal(requests(o)[0].state, 'waiting')
})

test('erasing takes a reason\'s words and an erased note out of the requests, and deleting the account leaves no row', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('sh'), m = marker(), word = `zq${m.slice(0, 12)}`, id = await locked(writer, `Harbor ${m} timetable`, `The gate word is ${word} today.`), other = await locked(writer, `Pier ${m} lamp`, 'x')
  await reader.ask((await reader.hint('get_entry', { id })).ref!, `I need ${word} now.`)
  await reader.send('access_group', { action: 'request_join', name: 'coaches', reason: `Also for ${word}.` })
  await reader.ask((await reader.hint('get_entry', { id: other })).ref!)
  const words = await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', mode: 'spans', ids: [id], spans: [word], reason_code: 'secret' })
  assert.equal(words.status, 200, words.text)
  const view = await bed.me(o, 'GET', `/me/cleanup/${words.data.id}`)
  assert.equal((await bed.me(o, 'POST', `/me/cleanup/${words.data.id}/confirm`, { expected_chain_hash: view.data.chain_hash })).status, 200)
  assert.equal(await bed.sweepUntil(o, words.data.id, ['completed', 'needs_attention']), 'completed')
  const said = JSON.stringify(sql(`select (select jsonb_agg(reason) from memory.access_request where owner_id = '${o.id}') as a, (select jsonb_agg(reason) from memory.access_group_join_request where owner_id = '${o.id}') as b, (select jsonb_agg(reason) from memory.grant_audit where owner_id = '${o.id}') as c`))
  assert.ok(!said.includes(word) && said.includes('[redacted]'), said)

  const whole = await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', mode: 'entry', ids: [other], reason_code: 'secret' }), seen = await bed.me(o, 'GET', `/me/cleanup/${whole.data.id}`)
  assert.equal((await bed.me(o, 'POST', `/me/cleanup/${whole.data.id}/confirm`, { expected_chain_hash: seen.data.chain_hash })).status, 200, whole.text)
  assert.equal(await bed.sweepUntil(o, whole.data.id, ['completed', 'needs_attention']), 'completed')
  assert.ok(!JSON.stringify(sql(`select entry_ids from memory.access_request where owner_id = '${o.id}'`)).includes(other))
  assert.deepEqual(sql(`select 1 from memory.access_hint where owner_id = '${o.id}' and entry_ids::text like '%${other}%'`), [])

  await chatSwitch(o, true)
  const [q] = (await page(o)).access_requests.filter((r: Json) => r.notes.length)
  await answer(o, q.id, 'reject', q.version)
  exec(`insert into memory.card_approval_use (owner_id, jti, kind, expires_at) values ('${o.id}', gen_random_uuid(), 'x', now() + interval '1 hour')`)
  const TABLES = ['access_hint', 'access_hint_probe', 'access_request', 'access_denial', 'access_group_join_request', 'account_access_setting', 'card_approval_use', 'access_group', 'entry_grant']
  const left = () => sql(TABLES.map((t) => `select '${t}' as t, count(*)::int as n from memory.${t} where owner_id = '${o.id}'`).join(' union all '))
  assert.ok(left().every((r) => r.n > 0), JSON.stringify(left()))
  const bye = await bed.me(o, 'DELETE', '/me', { confirm: o.email })
  assert.ok(bye.status < 300, bye.text)
  assert.deepEqual(left().filter((r) => r.n > 0), [])
})

// ------------------------------------------------------------------------------------------------ what a yes opens, and what taking it back closes
const linked = (o: Owner) => sql(`select entry_id, source from memory.entry_grant where owner_id = '${o.id}' and source like 'principal:%' order by 1`)
const replace = async (w: Agent, id: string, title: string, body: string) => {
  const r = await w.send('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', supersedes: [id] })
  assert.ok(!r.error, r.text)
  return idOf(r.text)
}

test('a yes opens the note that was asked for and no newer version of it, and taking it back leaves nothing open', { skip: SKIP }, async () => {
  for (const [tag, chat, who] of [['va', true, 'writer'], ['vb', false, 'writer'], ['vc', true, 'reader'], ['vd', false, 'reader']] as const) {
    const { o, writer, reader } = await pair(tag, { asks: chat }), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.')
    const asked = await reader.ask((await reader.hint('get_entry', { id })).ref!)
    if (chat) assert.equal((await reader.rpc('clyde/answer', { id: asked.question!.id, expected_version: 1, decision: 'yes' })).status, 200)
    else assert.equal((await answer(o, requests(o)[0].id, 'approve', 1)).status, 200)
    assert.ok(await readable(reader, id, 'leaves at seven'), tag)
    // The one that wrote it replaces it, or the one that was let in does.
    const next = await replace(who === 'writer' ? writer : reader, id, `Harbor ${m} timetable, new`, 'NEWER gate code is on the board.')
    assert.equal(await readable(reader, next, 'NEWER'), false, `${tag}: the newer version has to be asked for`)
    assert.ok(await readable(writer, next, 'NEWER'), `${tag}: its group reads it`)
    assert.deepEqual(linked(o), [{ entry_id: id, source: `principal:${tag}-lap` }], tag)
    const third = await replace(writer, next, `Harbor ${m} timetable, newest`, 'NEWEST gate code.')
    const log = (await page(o)).access_log[0]
    assert.equal((await answer(o, log.id, 'revoke', log.version)).status, 200)
    for (const [x, words] of [[id, 'leaves at seven'], [next, 'NEWER'], [third, 'NEWEST']] as const) assert.equal(await readable(reader, x, words), false, `${tag} ${words}`)
    assert.deepEqual(linked(o), [], tag)
  }
})

test('a grant the person gave another way stays theirs, before a yes, after one, and on what replaces the note', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('ve'), m = marker(), a = await locked(writer, `Boat ${m} one`, 'First.'), b = await locked(writer, `Boat ${m} two`, 'Second.')
  await reader.ask((await reader.hint('recall', { query: `boat ${m}` })).ref!)
  const apply = async (id: string, principals: string[]) => {
    const [{ v }] = sql(`select policy_version::int as v from memory.entry where owner_id = '${o.id}' and id = '${id}'`)
    const r = await bed.me(o, 'POST', '/me/access/apply', { readers: 'coaches', principals, entries: [{ id, expected_policy_version: v }] })
    assert.equal(r.status, 200, r.text)
  }
  // Given by hand before the yes. The yes leaves it as it is.
  exec(`insert into memory.entry_grant (owner_id, entry_id, source) values ('${o.id}', '${a}', 'principal:ve-lap')`)
  const [q] = requests(o), of = () => sql(`select entry_id, access_request_id as request from memory.entry_grant where owner_id = '${o.id}' and source = 'principal:ve-lap' order by entry_id = '${b}'`)
  assert.equal((await answer(o, q.id, 'approve', 1)).status, 200)
  assert.deepEqual(of(), [{ entry_id: a, request: null }, { entry_id: b, request: q.id }])
  const newer = await replace(writer, a, `Boat ${m} one, new`, 'First again.')
  assert.ok(await readable(reader, newer, 'First again.'), 'what the person gave by hand goes on to the newer version, as before')
  assert.equal((await answer(o, q.id, 'revoke', 2)).status, 200)
  assert.deepEqual([await readable(reader, a, 'First.'), await readable(reader, newer, 'First again.'), await readable(reader, b, 'Second.')], [true, true, false])
  // Given by hand after a yes: taking the yes back leaves it.
  const c = await locked(writer, `Pier ${m} three`, 'Third.')
  await reader.ask((await reader.hint('get_entry', { id: c })).ref!)
  const p = requests(o).at(-1)!
  assert.equal((await answer(o, p.id, 'approve', 1)).status, 200)
  await apply(c, ['ve-lap'])
  assert.equal(requests(o).find((r) => r.id === p.id)!.state, 'taken_back', 'what the person gave by hand ends the yes, so there is nothing left of it to take back')
  assert.equal((await answer(o, p.id, 'revoke', 3)).status, 409)
  assert.ok(await readable(reader, c, 'Third.'))
})

/** Two notes, and two yeses: one for both, and one for the first alone. */
async function twice(tag: string) {
  const p = await pair(tag), m = marker(), a = await locked(p.writer, `Ferry ${m}`, `Harbor ${m} is AAA.`), b = await locked(p.writer, `Pier ${m}`, `Harbor ${m} is BBB.`)
  await p.reader.ask((await p.reader.hint('recall', { query: `harbor ${m}` })).ref!), await p.reader.ask((await p.reader.hint('get_entry', { id: a })).ref!)
  const both = requests(p.o).find((r) => r.entry_ids.length === 2)!, one = requests(p.o).find((r) => r.entry_ids.length === 1)!
  for (const r of [both, one]) assert.equal((await answer(p.o, r.id, 'approve', r.version)).status, 200)
  const log = async () => Object.fromEntries((await page(p.o)).access_log.map((l: Json) => [l.id === both.id ? 'both' : 'one', l])) as Record<'both' | 'one', Json>
  const reads = async () => [await readable(p.reader, a, 'AAA'), await readable(p.reader, b, 'BBB')]
  assert.deepEqual(await reads(), [true, true])
  return { ...p, a, b, m, both, one, log, reads, back: async (r: Json) => (await answer(p.o, r.id, 'revoke', (await log())[r.id === both.id ? 'both' : 'one'].version)) }
}

test('two yeses for one note: taking either back locks it, and the other is listed with what it still opens', { skip: SKIP }, async () => {
  const x = await twice('vf'), titles = (l: Json) => l.notes.map((n: Json) => n.title)
  const first = await x.back(x.one)
  assert.deepEqual(await x.reads(), [false, true], 'the note is locked at once, and the other of the first yes stays open')
  assert.deepEqual([first.status, first.data.notes, first.data.still_open], [200, 1, 0])
  let log = await x.log()
  assert.deepEqual([log.one.state, log.both.state, titles(log.both)], ['taken_back', 'yes', [`Pier ${x.m}`]])
  assert.deepEqual(sql(`select granted from memory.access_request where id = '${x.both.id}'`), [{ granted: [x.b] }])
  assert.equal((await x.back(x.both)).status, 200)
  assert.deepEqual([await x.reads(), linked(x.o)], [[false, false], []])

  // The other way round, nothing is left that says open.
  const y = await twice('vg'), all = await y.back(y.both)
  log = await y.log()
  assert.deepEqual([all.status, all.data.notes, all.data.still_open], [200, 2, 0])
  assert.deepEqual([await y.reads(), log.both.state, log.one.state, linked(y.o)], [[false, false], 'taken_back', 'taken_back', []])
  const ends = sql(`select new_state->>'request' as request, new_state->>'with' as with from memory.grant_audit where owner_id = '${y.o.id}' and action = 'access_back' order by created_at`)
  assert.deepEqual(ends.map((e) => [e.request, e.with]).sort(), [[y.one.id, y.both.id], [y.both.id, null]].sort())

  // Both at the same moment.
  const z = await twice('vh'), said = await Promise.all([answer(z.o, z.both.id, 'revoke', 2), answer(z.o, z.one.id, 'revoke', 2)])
  assert.ok(said.every((r) => [200, 409].includes(r.status)) && said.some((r) => r.status === 200), JSON.stringify(said.map((r) => r.status)))
  assert.equal((await z.reads())[0], false)
  for (const l of Object.values(await z.log())) if (l.state === 'yes') assert.deepEqual(titles(l), [`Pier ${z.m}`])
  // The function's own role shortens no list, and nobody lengthens one.
  const w = await twice('vi')
  assert.ok('error' in asTenant(w.o.id, `update memory.access_request set granted = '["${w.b}"]' where id = '${w.both.id}'`))
  assert.ok('error' in asTenant(w.o.id, `do $$ begin perform set_config('memory.decided_by', 'owner', true); update memory.access_request set granted = '["${w.a}", "${w.b}"]' where id = '${w.one.id}'; end $$`))
})

test('taking a yes back says so when the note can still be read another way', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('vj'), m = marker()
  const cases: [string, (id: string) => void, boolean][] = [
    ['nothing else', () => {}, false],
    ['a grant by hand', (id) => exec(`update memory.entry_grant set access_request_id = null where owner_id = '${o.id}' and entry_id = '${id}' and source = 'principal:vj-lap'`), true],
    ['its group', () => exec(`select set_config('memory.decided_by', 'owner', false); update memory.access_group set members = '["principal:vj-desk", "principal:vj-lap"]' where owner_id = '${o.id}'; select set_config('memory.decided_by', '', false)`), true],
  ]
  for (const [what, also, open] of cases) {
    const id = await locked(writer, `Boat ${m} ${what}`, 'It is blue.')
    await reader.ask((await reader.hint('get_entry', { id })).ref!)
    const q = requests(o).at(-1)!
    assert.equal((await answer(o, q.id, 'approve', q.version)).status, 200)
    also(id)
    const r = await answer(o, q.id, 'revoke', q.version + 1)
    assert.deepEqual([r.status, r.data.notes, r.data.still_open, await readable(reader, id, 'It is blue.')], [200, 1, open ? 1 : 0, open], what)
  }
})

test('importing a backup from before a yes was taken back opens nothing, and one from a clean start opens what was open', { skip: SKIP }, async () => {
  const x = await twice('vk'), by_hand = await locked(x.writer, `Lamp ${x.m}`, 'It is CCC.')
  exec(`insert into memory.entry_grant (owner_id, entry_id, source) values ('${x.o.id}', '${by_hand}', 'principal:vk-lap')`)
  const rows = (t: string) => sql(`select to_jsonb(r) as row from memory.${t} r where owner_id = '${x.o.id}'`).map((r) => JSON.stringify({ table: t, row: r.row }))
  const backup = ['access_group', 'entry_access_policy', 'access_request', 'entry_grant'].flatMap(rows).join('\n') + '\n'
  const load = () => request('POST', `${memory.url}/api/v1/import`, { headers: bearer(memory.adminToken), body: backup, timeoutMs: 60_000 })
  assert.equal((await x.back(x.one)).status, 200)
  exec(`delete from memory.entry_grant where owner_id = '${x.o.id}' and entry_id = '${by_hand}' and source = 'principal:vk-lap'`)
  const over = await load()
  assert.equal(over.status, 200, over.text)
  assert.deepEqual(await x.reads(), [false, true], 'what was taken back stays locked, also where a yes for more than that note is still open')
  assert.ok(await readable(x.reader, by_hand, 'CCC'), 'a grant by hand comes back as before')
  assert.equal((await x.back(x.both)).status, 200)
  assert.equal((await load()).status, 200)
  assert.deepEqual([await x.reads(), Object.values(await x.log()).map((l) => l.state)], [[false, false], ['taken_back', 'taken_back']])
  // Where the requests are gone too, the backup's own answers are what there is.
  exec(`delete from memory.entry_grant where owner_id = '${x.o.id}' and source like 'principal:%'; delete from memory.access_request where owner_id = '${x.o.id}'`)
  assert.equal((await load()).status, 200)
  assert.deepEqual(await x.reads(), [true, true])
})

// ------------------------------------------------------------------------------------------------ the title, the switch and what is set apart
test("a title that goes out to a chat is written down first, and shows in the notices and the person's log though nobody answers", { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('wa'), m = marker(), title = `Harbor ${m} timetable`, id = await locked(writer, title, 'x')
  const ref = (await reader.hint('get_entry', { id })).ref!, h = { 'x-clyde-asks': '1' }, ask = () => reader.send('access_group', { action: 'request_access', ref, reason: 'x' }, h)
  const shown = () => sql(`select title_shown_at is not null as shown, state, version::int as version from memory.access_request where owner_id = '${o.id}'`)
  await reader.ask(ref)
  assert.deepEqual(shown(), [{ shown: false, state: 'waiting', version: 1 }], 'an app that can not ask gets no title')
  assert.deepEqual((await reader.rpc('clyde/opened', {})).body.result, { enabled: true, opened: [], shown: [] })
  assert.ok((await ask()).raw.includes(title))
  assert.deepEqual(shown(), [{ shown: true, state: 'waiting', version: 1 }])
  const first = sql(`select title_shown_at as at from memory.access_request where owner_id = '${o.id}'`)[0].at
  await ask()
  assert.equal(sql(`select title_shown_at as at from memory.access_request where owner_id = '${o.id}'`)[0].at, first, 'once')
  const feed = await reader.rpc('clyde/opened', {}), [{ id: request }] = requests(o)
  assert.deepEqual([feed.body.result.opened, feed.body.result.shown.map((x: Json) => x.id), feed.raw.includes(title)], [[], [request], false])
  const p = await page(o)
  assert.deepEqual(p.access_log.map((l: Json) => [l.state, Boolean(l.title_shown_at), l.notes]), [['waiting', true, [{ title }]]])
  assert.equal(p.access_requests.length, 1, 'and it can still be answered')
  assert.deepEqual(sql(`select actor from memory.grant_audit where owner_id = '${o.id}' and action = 'title_shown'`), [{ actor: 'chat:wa-lap' }])
  exec(`update memory.access_request set expires_at = now() where owner_id = '${o.id}'`)
  assert.deepEqual((await page(o)).access_log.map((l: Json) => l.state), ['expired'], 'too late to answer, and still there')
  for (const change of [`title_shown_at = null`, `title_shown_at = now() + interval '1 hour'`, `title_shown_at = now(), state = 'yes'`]) {
    assert.ok('error' in asTenant(o.id, `update memory.access_request set ${change}`), change)
  }
  assert.ok((await bed.me(o, 'DELETE', '/me', { confirm: o.email })).status < 300)
  assert.deepEqual(sql(`select 1 from memory.access_request where owner_id = '${o.id}'`), [])
})

test('until the person turns it on, nothing says that something locked matches, and nothing is looked for', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('wb', { off: true }), m = marker(), id = await locked(writer, `Pay ${m} decision`, 'Dana salary is 184500 from March.')
  archived(o, 'cold-pay', `Archived ${m} decision`, 'The lantern was green.')
  const every = async () => {
    const out: (string | null)[] = []
    for (const [tool, args] of [['recall', { query: `${m} decision` }], ['search_archive', { query: 'dana salary 184500' }], ['search_archive', { query: `${m} lantern` }], ['get_entry', { id }], ['get_entry', { id: 'cold-pay' }]] as const) out.push((await reader.hint(tool, args)).ref)
    return out
  }
  assert.deepEqual(await every(), [null, null, null, null, null])
  assert.deepEqual([looks(o), sql(`select 1 from memory.access_hint where owner_id = '${o.id}'`)], [[], []])
  await chatSwitch(o, true)
  assert.ok((await every()).every(Boolean))
  await chatSwitch(o, false)
  assert.deepEqual(await every(), [null, null, null, null, null], 'off again')
})

test("what an agent keeps to itself, or what is kept for a review, is never hinted at and can't be asked for", { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('wc', { asks: true }), m = marker()
  for (const [name, topics] of [['blind-jury', ''], ['panel', 'evals'], ['reviewers', ''], ['team', 'hiring,independent-review']]) {
    exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by, topic_tags) values ('${o.id}', '${name}', '["principal:wc-desk"]', 'human', 'seed', '{${topics}}')`)
  }
  const kept: string[] = []
  for (const readers of ['@author', 'blind-jury', 'panel', 'reviewers', 'team']) kept.push(await locked(writer, `Candidate ${m} ${readers.replace('@', '')}`, 'Verdict: rejected.', { readers }))
  // What a restricted quest left behind, whoever its group is.
  const left = await locked(writer, `Candidate ${m} quest`, 'Verdict: rejected.')
  exec(`insert into memory.quest (owner_id, title, brief, done_when, posted_by, posted_device, history_entry, readers) values ('${o.id}', 'Q', 'x', 'x', 'wc-desk-agent', 'wc-desk', '${left}', 'coaches')`)
  kept.push(left)
  for (const [id, readers] of [['cold-own', '@author'], ['cold-jury', 'blind-jury']]) {
    bed.coldBatch(o.id, [{ id, title: `Cellar ${m} ${id}`, body: 'Verdict: rejected.', readers }])
    exec(`insert into memory.entry_access_policy (owner_id, entry_id, readers, group_id) values ('${o.id}', '${id}', '${readers}', (select id from memory.access_group where owner_id = '${o.id}' and name = '${readers}'))`)
    kept.push(id)
  }
  // What replaced it, and what replaced that, live and archived.
  const newer = await replace(writer, left, `Candidate ${m} quest, newer`, 'Verdict: rejected.'), newest = await replace(writer, newer, `Candidate ${m} quest, newest`, 'Verdict: rejected.')
  bed.coldBatch(o.id, [{ id: 'cold-link', title: `Cellar ${m} link`, body: 'Verdict: rejected.', readers: 'coaches', links: [{ dir: 'to', type: 'supersedes', other: newest, weight: 1 }] },
    { id: 'cold-old', title: `Cellar ${m} old`, body: 'x', readers: 'coaches', superseded_by: 'cold-new', links: [{ dir: 'to', type: 'supersedes', other: left, weight: 1 }] }, { id: 'cold-new', title: `Cellar ${m} new`, body: 'Verdict: rejected.', readers: 'coaches' }])
  exec(`insert into memory.entry_access_policy (owner_id, entry_id, readers, group_id) select '${o.id}', i, 'coaches', id from memory.access_group, unnest(array['cold-link', 'cold-old', 'cold-new']) i where owner_id = '${o.id}' and name = 'coaches'`)
  kept.push(newer, newest, 'cold-link', 'cold-old', 'cold-new')
  for (const id of kept) assert.equal((await reader.hint('get_entry', { id })).ref, null, id)
  lookAgain(o)
  for (const query of [`candidate ${m}`, 'candidate verdict rejected', `cellar ${m}`]) for (const tool of ['recall', 'search_archive']) assert.equal((await reader.hint(tool, { query })).ref, null, `${tool} ${query}`)
  assert.deepEqual(sql(`select 1 from memory.access_hint where owner_id = '${o.id}'`), [])
  // Nor by a ref that names one, or a request that already waits.
  for (const id of kept) {
    const [{ ref }] = sql(`with x as (select jsonb_build_array(jsonb_build_object('id', entry_id, 'version', policy_version)) as e from memory.entry_access_policy where owner_id = '${o.id}' and entry_id = '${id}')
      insert into memory.access_hint (owner_id, credential, entry_ids) select '${o.id}', 'principal:wc-lap', e from x returning ref`)
    const said = await reader.ask(ref)
    assert.ok(said.error && !said.question, `${id}: ${said.text}`)
    const [{ id: request }] = sql(`insert into memory.access_request (owner_id, credential, agent_name, entry_ids, reason) select '${o.id}', 'principal:wc-lap', 'x', entry_ids, 'x' from memory.access_hint where ref = '${ref}' returning id`)
    assert.equal((await reader.rpc('clyde/answer', { id: request, expected_version: 1, decision: 'yes' })).status, 403, id)
  }
  assert.deepEqual(linked(o), [])
  // An ordinary group's note beside them still does.
  await locked(writer, `Candidate ${m} lunch`, 'At noon.')
  assert.ok((await reader.hint('search_archive', { query: `${m} noon` })).ref)
})

test('a group is told to be for a review by its name or topics, however they put it, and other groups are not', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('we'), m = marker()
  const apart = ['codereview', 'evals2', 'peer-reviewed', 'blinded', 'red-team', 'redteam', 'breaker', 'answer-key', 'benchmark', 'secret-tests', 'qa', 'team-qa', 'scoring', 'reviewing', 'evaluating', 'graders', 'audits']
  const plain = ['previews', 'qatar-trip', 'retrieval', 'auditions', 'family', 'coaches2', 'medieval-art', 'upgrades']
  for (const [names, silent] of [[apart, true], [plain, false]] as const) for (const [i, word] of names.entries()) {
    // By its name, and by a topic of a group whose name says nothing.
    for (const [name, topics] of [[word, ''], [`${silent ? 'a' : 'b'}-group-${i}`, word]]) {
      exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by, topic_tags) values ('${o.id}', '${name}', '["principal:we-desk"]', 'human', 'seed', '{${topics}}')`)
      const id = await locked(writer, `Rubric ${m} ${name}`, 'x', { readers: name })
      lookAgain(o)
      assert.equal((await reader.hint('get_entry', { id })).ref === null, silent, `${name} ${topics}`)
    }
  }
})

test('the desk hears with its own calls whether chats may ask, and nobody else is told', { skip: SKIP }, async () => {
  const { o, reader } = await pair('wd', { off: true })
  const said = async (headers: Record<string, string>) => (await bed.call('POST', '/mcp', { ...bearer(reader.token), 'mcp-session-id': reader.session, ...headers }, { jsonrpc: '2.0', id: 1, method: 'ping' })).headers['x-clyde-notices']
  assert.deepEqual([await said({}), await said({ 'x-clyde-notices': '1' })], [undefined, 'off'])
  assert.equal((await reader.rpc('clyde/opened', {})).body.result.enabled, false)
  await chatSwitch(o, true)
  assert.equal(await said({ 'x-clyde-notices': '1' }), 'on')
})

// ------------------------------------------------------------------------------------------------ asking for a group to grow
const joins = (o: Owner) => sql(`select id, state, version::int as version, members, created_by, created_principal, reason from memory.access_group_join_request where owner_id = '${o.id}' order by created_at`)
const group = (o: Owner, name = 'coaches') => sql(`select id, members, decided_by, revocation_epoch::int as epoch, deleted_at from memory.access_group where owner_id = '${o.id}' and name = '${name}' order by created_at desc limit 1`)[0]
const join = (a: Agent, more: Json = {}) => a.send('access_group', { action: 'request_join', name: 'coaches', reason: 'To help with interviews.', ...more })
const decide = (o: Owner, id: string, act: string, body: Json) => bed.me(o, 'POST', `/me/access/join-requests/${id}/${act}`, body)

test('propose still refuses a confirmed group, and says how to ask to join it', { skip: SKIP }, async () => {
  const { o, reader } = await pair('ja'), was = group(o)
  const r = await reader.send('access_group', { action: 'propose', name: 'coaches', members: ['principal:ja-lap'], reason: 'Me too.' })
  assert.ok(r.error && /is taken/.test(r.text) && /use action "request_join"/.test(r.text), r.text)
  assert.deepEqual(group(o), was)
  await reader.send('access_group', { action: 'propose', name: 'graders', members: ['principal:ja-lap'], reason: 'Mine.' })
  const other = await agent(o, 'ja-tablet'), again = await other.send('access_group', { action: 'propose', name: 'graders', members: ['principal:ja-tablet'], reason: 'Mine.' })
  assert.ok(/is taken/.test(again.text) && !/request_join/.test(again.text), 'a proposal is nothing to join')
})

test('a request to join opens nothing until the person approves it, and approving opens it on the next call', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('jb'), m = marker(), id = await locked(writer, `Harbor ${m} timetable`, 'The ferry leaves at seven.')
  const asked = await join(reader)
  assert.match(asked.text, /^Asked the person to add principal:jb-lap to coaches\. Nothing changes until they approve it\./)
  assert.ok(!asked.raw.includes('jb-desk'), 'who is in it is not said')
  assert.equal(await readable(reader, id, 'leaves at seven'), false)
  assert.match((await reader.send('access_group', { action: 'list' })).text, /You are in no access group/)
  assert.equal((await join(reader)).text, asked.text, 'the same ask')
  assert.deepEqual([joins(o).length, joins(o)[0].version], [1, 1])
  await join(reader, { reason: 'For the interviews on Friday.' })
  assert.deepEqual([joins(o).length, joins(o)[0].version, joins(o)[0].reason], [1, 2, 'For the interviews on Friday.'])

  const [q] = (await page(o)).join_requests
  assert.deepEqual([q.group, q.agent, q.principal, q.version, q.group_epoch, q.members], ['coaches', 'jb-lap-agent', 'jb-lap', 2, group(o).epoch, [{ selector: 'principal:jb-lap', already_in: false, connected: true }]])
  assert.equal((await decide(o, q.id, 'approve', { expected_version: 1, expected_epoch: q.group_epoch })).status, 409)
  assert.equal((await decide(o, q.id, 'approve', { expected_version: 2, expected_epoch: q.group_epoch + 1 })).data.code, 'stale_epoch')
  const both = await Promise.all([1, 2, 3].map(() => decide(o, q.id, 'approve', { expected_version: 2, expected_epoch: q.group_epoch })))
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409, 409])
  assert.deepEqual([group(o).members, group(o).epoch > q.group_epoch], [['principal:jb-desk', 'principal:jb-lap'], true])
  assert.ok(await readable(reader, id, 'leaves at seven'))
  assert.equal((await join(reader)).text, 'You are already in coaches.')
  assert.deepEqual(sql(`select action from memory.grant_audit where owner_id = '${o.id}' order by created_at`).map((a) => a.action), ['join_ask', 'join_ask', 'join_approve'])
})

test('rejecting leaves the group alone, and the same members can not be asked for again for a week, under any name', { skip: SKIP }, async () => {
  const { o, reader } = await pair('jc'), was = group(o)
  await agent(o, 'jc-tablet')
  await join(reader, { members: ['principal:jc-tablet', 'principal:jc-lap', 'principal:jc-lap'] })
  const [q] = joins(o)
  assert.deepEqual(q.members, ['principal:jc-lap', 'principal:jc-tablet'], 'sorted, once each')
  assert.equal((await decide(o, q.id, 'reject', { expected_version: 1 })).status, 200)
  assert.deepEqual(group(o), was)
  const renamed = await agent(o, 'jc-lap', { token: reader.token, name: 'jc-other-name' })
  for (const a of [reader, renamed]) assert.match((await join(a, { members: ['principal:jc-lap', 'principal:jc-tablet'] })).text, /^The person said no\./)
  assert.match((await join(reader)).text, /^Asked the person/, 'other members are another ask')
  assert.equal(joins(o).length, 2)
  exec(`update memory.access_group_join_request set decided_at = now() - interval '8 days' where id = '${q.id}'`)
  assert.match((await join(renamed, { members: ['principal:jc-tablet', 'principal:jc-lap'] })).text, /^Asked the person/)
  assert.equal((await decide(o, q.id, 'approve', { expected_version: 2, expected_epoch: was.epoch })).status, 409, 'an answered request stays answered')
})

test('what can not join: a tag, an unknown computer, a blocked one, a 51st member', { skip: SKIP }, async () => {
  const { o, reader } = await pair('jd')
  for (const members of [['role:helpers'], ['agent:coach'], ['everyone'], []]) assert.ok((await join(reader, { members })).error, JSON.stringify(members))
  await join(reader, { members: ['principal:jd-lap', 'principal:jd-nowhere'] })
  let [q] = (await page(o)).join_requests
  const yes = () => decide(o, q.id, 'approve', { expected_version: q.version, expected_epoch: q.group_epoch }), was = group(o)
  assert.deepEqual(q.members.map((m: Json) => m.connected), [true, false])
  assert.equal((await yes()).data.code, 'not_connected', 'one that is not there stops the whole request')
  await join(reader)
  ;[q] = (await page(o)).join_requests
  exec(`insert into memory.principal_policy (owner_id, principal, quarantined_at) values ('${o.id}', 'jd-lap', now())`)
  assert.equal((await yes()).data.code, 'not_connected', 'blocked')
  assert.ok((await join(reader, { reason: 'Again.' })).error, 'and a blocked one can not ask')
  exec(`delete from memory.principal_policy where owner_id = '${o.id}'`)
  assert.deepEqual(group(o), was)
  const fill = (n: number) => exec(`update memory.access_group set members = (select jsonb_agg('principal:m' || i) from generate_series(1, ${n}) i) where id = '${was.id}'`)
  fill(50)
  ;[q] = (await page(o)).join_requests
  const full = await yes()
  assert.deepEqual([full.status, /at most 50 members/.test(full.text), group(o).members.length], [400, true, 50])
  fill(49)
  ;[q] = (await page(o)).join_requests
  assert.equal((await yes()).status, 200)
  assert.equal(group(o).members.length, 50)
})

test('asking says nothing of another person\'s groups, nor of who is in one', { skip: SKIP }, async () => {
  const { o, writer, reader } = await pair('je'), alone = await agent(newOwner('jf'), 'jf-lap')
  const none = (await join(alone)).text
  assert.equal((await join(alone, { name: 'nothing-here' })).text, none.replace('coaches', 'nothing-here'), "another person's group and no group get the same words")
  assert.match((await join(reader, { members: ['principal:je-desk'] })).text, /^Asked the person to add principal:je-desk/, 'not that it is in already')
  assert.equal((await page(o)).join_requests[0].members[0].already_in, true, 'the person sees that')
  const [q] = (await page(o)).join_requests, epoch = group(o).epoch
  assert.equal((await decide(newOwner('jg'), q.id, 'approve', { expected_version: 1, expected_epoch: epoch })).status, 404)
  assert.equal((await decide(o, q.id, 'approve', { expected_version: 1, expected_epoch: epoch })).status, 200)
  assert.equal(group(o).epoch, epoch, 'nothing to change, so nothing changed')
  assert.equal((await join(writer)).text, 'You are already in coaches.')
})

test('five requests may wait for one computer, whatever names it uses, and deleting a group ends its requests', { skip: SKIP }, async () => {
  const { o, reader } = await pair('jh')
  for (let i = 0; i < 6; i++) exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', 'g${i}', '["principal:x"]', 'human', 'seed')`)
  const renamed = await agent(o, 'jh-lap', { token: reader.token, name: 'jh-second' })
  for (let i = 0; i < 6; i++) assert.equal((await join(i % 2 ? reader : renamed, { name: `g${i}` })).error, i === 5, String(i))
  const g = group(o, 'g0'), gone = await bed.me(o, 'POST', `/me/access/groups/${g.id}/delete`, { expected_epoch: g.epoch })
  assert.equal(gone.status, 200, gone.text)
  assert.deepEqual(joins(o).map((r) => r.state), ['canceled', 'pending', 'pending', 'pending', 'pending'])
  assert.equal((await page(o)).join_requests.length, 4)
  exec(`update memory.access_group_join_request set expires_at = now() where owner_id = '${o.id}'`)
  assert.deepEqual((await page(o)).join_requests, [])
  assert.equal((await decide(o, joins(o)[1].id, 'approve', { expected_version: 1, expected_epoch: 1 })).status, 410)
})
