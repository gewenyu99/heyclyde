/**
 * Tier 3: item 130. The Paseo plugin sends the person's prompt as a recall's query and task. On a metadata-only computer the recall
 * searches with them and saves neither: no row, log or shadow has them. claude.ai, every other client there, and Paseo on a full
 * computer save them as before. What reads a saved query (recall_more, the card, feedback, the learner, the console, the
 * export) copes with a recall that has none.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { tempDir } from '../helpers.ts'
import { jwt } from './auth.ts'
import { bearer, bedFor, marker, nonce } from './bed.ts'
import { exec, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

const UI = 'io.modelcontextprotocol/ui', MIME = 'text/html;profile=mcp-app', KEY = 'clyde/card'
const NOTHING_MORE = 'Nothing more in memory matches.'
const UNSAVED_END = "Nothing more from that recall. Its words weren't saved, so dormant and replaced notes weren't searched. To see them, call recall again with depth \"deep\"."
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

let memory: RealMemory
let bed: ReturnType<typeof bedFor>
let metadata: string, full: string
/** The word every seeded note has, so a query with it finds them. */
const TOPIC = marker()
const NOTES = Array.from({ length: 14 }, (_, i) => `pm-${String(i + 1).padStart(2, '0')}`)
const DORMANT = 'pm-dormant'

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({ MEMORY_ARMS: 'hybrid' })
  bed = bedFor(memory)
  ;[metadata, full] = ['metadata', 'full'].map((hooks) => {
    const token = `device-${hooks}-${randomBytes(8).toString('hex')}`
    sql(`insert into memory.device (name, token_sha256, hooks) values ('pm-${hooks}', '${sha(token)}', '${hooks}')`)
    return token
  })
  exec([...NOTES.map((id) => [id, 0.8]), [DORMANT, 0.05]].map(([id, confidence]) => `insert into memory.entry (id, pattern, title, body, authority,
      scope, sensitivity, lang, valid_from, source_id, evidence_kind, evidence, evidence_sha256, project, kind, confidence, chances_left)
    values ('${id}', 'observations', '${TOPIC} note ${id}', 'A short body.', 'observed', 'global', 'normal', 'en', '2026-11-01', 'src-a', 'assistant',
      'seen', 'x', 'proj-tea', 'observation', ${confidence}, 0);`).join('\n'))
  // One shadow set, so a recall that may be shadowed is.
  const admin = (method: string, path: string, body: unknown) => bed.call(method, `/api/v1${path}`, bearer(memory.adminToken), body)
  const made = await admin('POST', '/param-sets', { id: 'hybrid.pm', parent: 'hybrid.v1', params: {}, note: 'item 130' })
  assert.equal(made.status, 201, made.text)
  const rows = sql('select id from memory.param_set').map(({ id }) => ({ param_set: id, role: id === 'hybrid.v1' ? 'default' : id === 'hybrid.pm' ? 'shadow' : 'off', weight: id === 'hybrid.v1' ? 1000 : 0 }))
  const put = await admin('PUT', '/allocation', { by: 'wen', rows })
  assert.equal(put.status, 200, put.text)
})

after(async () => await memory?.close())

const oauth = () => jwt({ sub: 'user-item130', email: sql('select email from memory.allowed_email')[0].email, client_id: `app-${nonce()}`, jti: randomUUID() })
/** The name the plugin gives a chat. */
const paseoName = () => `paseo-${randomBytes(16).toString('hex')}`

/** A session that renders cards, as the plugin's does, registered when `as` names an agent. */
async function open(token: string, client: string, as?: string) {
  const init = await bed.call('POST', '/mcp', bearer(token), { jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: client, version: '1' }, capabilities: { extensions: { [UI]: { mimeTypes: [MIME] } } } } })
  assert.equal(init.status, 200, init.text)
  const id = String(init.headers['mcp-session-id'])
  const send = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await bed.call('POST', '/mcp', { ...bearer(token), 'mcp-session-id': id }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
    assert.equal(r.status, 200, r.text)
    const { result } = JSON.parse(r.text)
    assert.ok(!result.isError, `${name}: ${r.text}`)
    return { text: result.content[0].text as string, card: result._meta?.[KEY] as Record<string, any> | undefined }
  }
  if (as) await send('register_agent', { name: as, context: 'work', surface: 'paseo', description: 'Project chat', type: 'coding' })
  return { id, send, hooks: init.headers['x-clyde-hooks'] }
}
type Session = Awaited<ReturnType<typeof open>>

const rid = (text: string) => /^retrieval ([0-9a-f-]{36})/.exec(text)![1]
const row = (id: string) => sql(`select * from memory.retrieval where id = '${id}'`)[0]
const ids = (text: string) => [...text.matchAll(/^\[\d+\] (\S+): /gm)].map((m) => m[1])

/** A recall as the plugin sends one: the prompt as the query and as the task. The query's and the task's own words are in no note. */
async function recall(s: Session, extra: Record<string, unknown> = {}) {
  const words = { query: `${TOPIC} ${marker()}`, task: `${TOPIC} ${marker()}` }
  const reply = await s.send('recall', { ...words, ...extra })
  const id = rid(reply.text)
  return { ...reply, ...words, id, row: row(id) }
}
type Recall = Awaited<ReturnType<typeof recall>>

/** Every table of the schema that has this text anywhere in a row. */
function tablesWith(text: string): string[] {
  const tables = sql(`select table_name as t from information_schema.tables where table_schema = 'memory' and table_type = 'BASE TABLE'`).map((r) => r.t as string)
  assert.ok(tables.includes('retrieval') && tables.includes('event') && tables.includes('shadow_retrieval') && tables.includes('judge_cache'))
  return sql(tables.map((t) => `select '${t}' as t where exists (select 1 from memory."${t}" x where strpos(lower(x::text), '${text}') > 0)`).join(' union all ')).map((r) => r.t as string).sort()
}
const secret = (text: string) => text.split(' ')[1]
function saved(r: Recall, label: string) {
  assert.deepEqual([r.row.query, r.row.task], [r.query, r.task], `${label} saves its words`)
  assert.equal(r.row.context.words, undefined, label)
}
function unsaved(r: Recall, label: string) {
  assert.deepEqual([r.row.query, r.row.task], ['', null], `${label} saves no words`)
  assert.ok(ids(r.text).length > 0 && ids(r.text).every((id) => NOTES.includes(id)), `${label} still finds the notes: ${r.text}`)
}

async function until(ok: () => boolean, what: string) {
  const deadline = Date.now() + 20_000
  while (!ok()) {
    if (Date.now() > deadline) assert.fail(`${what} never came`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

test('a Paseo recall on a metadata computer finds the notes and leaves its words nowhere', { skip: SKIP }, async () => {
  const name = paseoName()
  const paseo = await open(metadata, name, name)
  assert.equal(paseo.hooks, 'metadata')
  const from = memory.openai.calls.length
  const r = await recall(paseo)
  const asked = JSON.stringify(memory.openai.calls.slice(from).map((c) => c.body))
  assert.ok(asked.includes(secret(r.query)) && asked.includes(secret(r.task)), 'the search itself uses both')

  // The same recall from a full computer: the same notes in the same order, and its shadow ran, so the other's would have by now.
  const control = await recall(await open(full, paseoName()), { query: r.query, task: r.task })
  assert.deepEqual(r.row.delivered, control.row.delivered)
  const shadows = (id: string) => Number(sql(`select count(*)::int as n from memory.shadow_retrieval where retrieval_id = '${id}'`)[0].n)
  await until(() => shadows(control.id) === 1, "the full computer's shadow")
  unsaved(r, 'Paseo on a metadata computer')
  assert.equal(shadows(r.id), 0, 'no shadow ranks it')

  // The control above saved the same words, so look for a recall's only this computer made.
  const only = await recall(paseo)
  const other = await recall(await open(full, paseoName()))
  await until(() => shadows(other.id) === 1, "the next full computer's shadow")
  assert.equal(shadows(only.id), 0)
  for (const words of [only.query, only.task]) assert.deepEqual(tablesWith(secret(words)), [], 'no table has the words')
  assert.deepEqual(tablesWith(sha(`${only.task}\n${only.query}`)), [], "or the request's hash")
  assert.ok(!memory.log!().includes(secret(only.query)) && !memory.log!().includes(secret(only.task)), 'nor does the log')
  // The same look finds a recall that does save them.
  assert.deepEqual(tablesWith(secret(other.query)), ['retrieval'])
  assert.deepEqual(tablesWith(sha(`${other.task}\n${other.query}`)), ['judge_cache'])
})

test("the plugin's own calls are recognised", { skip: SKIP }, async () => {
  const dir = tempDir('paseo-metadata')
  const old = { ...process.env }
  try {
    for (const d of ['config', 'home', 'paseo']) mkdirSync(join(dir, d))
    Object.assign(process.env, { CLYDE_CONFIG_DIR: join(dir, 'config'), CLYDE_HOME: join(dir, 'home'), PASEO_HOME: join(dir, 'paseo') })
    writeFileSync(join(dir, 'config', 'url'), memory.url)
    const { agentReply } = await import('../../../plugins/paseo/server/connection.ts')
    const chat = { id: randomUUID(), project: 'kettle/tea', role: 'Project chat', provider: 'claude' }
    for (const [token, keeps] of [[metadata, false], [full, true]] as const) {
      writeFileSync(join(dir, 'config', 'token'), token)
      // Another chat for each computer: an agent's name belongs to the computer that registered it.
      const agent = { ...chat, id: `${chat.id}-${keeps}` }
      const prompt = `${TOPIC} ${marker()}`
      const reply = await agentReply(agent, 'recall', { query: prompt, task: prompt })
      const r = row(rid(reply.text))
      assert.deepEqual([r.query, r.task], keeps ? [prompt, prompt] : ['', null])
      assert.match(sql(`select client from memory.mcp_client where session_id = '${r.mcp_session}'`)[0].client, /^paseo-[0-9a-f]{32}$/)
      if (!keeps) assert.deepEqual(tablesWith(secret(prompt)), [])
      assert.match(await agentReply(agent, 'recall_more', { retrieval_id: r.id }).then((m) => m.text), /^retrieval /)
      assert.equal((await agentReply(agent, 'feedback', { retrieval_id: r.id, nothing_useful: true })).text.split('\n')[0], 'Logged.')
    }
  } finally {
    for (const k of ['CLYDE_CONFIG_DIR', 'CLYDE_HOME', 'PASEO_HOME']) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]
    rmSync(dir, { recursive: true, force: true })
  }
})

test('everything that reads a saved query copes with a recall that has none', { skip: SKIP }, async () => {
  const name = paseoName()
  const s = await open(metadata, name, name)
  const r = await recall(s)
  unsaved(r, 'the recall')

  // The card.
  assert.equal(r.card!.retrieval_id, r.id)
  assert.equal(r.card!.query, '')
  assert.deepEqual(r.card!.items.map((i: { id: string }) => i.id), r.row.delivered)

  // recall_more: the rest of the ranking, once each, then an end that says what wasn't searched.
  const seen = [...r.row.delivered as string[]]
  let last = r.id, text = ''
  for (let page = 0; page < 5; page++) {
    const more = await s.send('recall_more', { retrieval_id: last })
    text = more.text
    last = rid(text)
    assert.deepEqual([row(last).query, row(last).task, more.card!.query, more.card!.page], ['', null, '', 'more'])
    seen.push(...ids(text))
    if (!ids(text).length) break
  }
  assert.deepEqual([...seen].sort(), NOTES, 'every ranked note, once, and no dormant one')
  assert.ok(text.includes(UNSAVED_END), text)
  assert.ok(!/undefined|null|""/.test(text), text)
  // Depth deep searches with the words it was given, so it reaches the dormant note.
  const deep = await recall(s, { depth: 'deep' })
  unsaved({ ...deep, text: deep.text.split('\n').filter((l) => !l.includes(DORMANT)).join('\n') }, 'a deep recall')
  assert.ok(ids(deep.text).includes(DORMANT), deep.text)

  // Feedback: the agent's, the card's and Wen's, then the learner.
  assert.match((await s.send('feedback', { retrieval_id: r.id, entries: [{ entry_id: r.row.delivered[0], verdict: 'used' }] })).text, /^Logged\./)
  assert.match((await s.send('feedback', { retrieval_id: r.id, card_vote: true, verdict: 'helpful' })).text, /^Logged\./)
  const api = async (method: string, path: string, body?: unknown) => {
    const a = await bed.call(method, `/api/v1${path}`, bearer(memory.adminToken), body)
    assert.equal(a.status, method === 'POST' ? 201 : 200, `${path}: ${a.text}`)
    return JSON.parse(a.text)
  }
  await api('POST', '/feedback', { retrieval_id: r.id, verdict: 'helpful' })
  sql(`update memory.retrieval set created_at = now() - interval '2 hours' where id = '${r.id}'`)
  const learned = await bed.call('POST', '/learn', bearer(memory.cronSecret))
  assert.equal(learned.status, 200, learned.text)
  assert.equal(JSON.parse(learned.text).failed, 0, learned.text)
  assert.ok(row(r.id).learned_at, 'the learner took it')

  // The console.
  const listed = (await api('GET', '/retrievals?limit=200')).items.find((i: { id: string }) => i.id === r.id)
  assert.deepEqual([listed.query, listed.task, listed.client], ['', null, name])
  assert.equal((await api('GET', `/retrievals?q=${secret(r.query)}`)).total, 0)
  const kept = await recall(await open(full, paseoName()))
  assert.deepEqual((await api('GET', `/retrievals?q=${secret(kept.query)}`)).items.map((i: { id: string }) => i.id), [kept.id], 'a search still finds the others')
  const one = await api('GET', `/retrievals/${r.id}`)
  assert.deepEqual([one.retrieval.query, one.retrieval.task, one.feedback.length], ['', null, 3])
  const said = (await api('GET', `/sessions/${s.id}`)).timeline.find((t: { id: string }) => t.id === r.id)
  assert.deepEqual([said.summary, said.task], ['', null])
  assert.ok((await api('GET', '/feedback')).items.some((f: { retrieval_id: string; query: string }) => f.retrieval_id === r.id && f.query === ''))

  // The backup, and a hook of the same chat, which compares a prompt with the last recall's words.
  const backup = await bed.call('GET', '/export?table=retrieval', bearer(memory.adminToken))
  assert.equal(backup.status, 200, backup.text)
  const line = backup.text.trim().split('\n').map((l) => JSON.parse(l)).find((x) => (x.row ?? x).id === r.id)
  assert.deepEqual([(line.row ?? line).query, (line.row ?? line).task], ['', null])
  for (const [event, body] of [
    ['PostToolUse', { session_id: 'pm-chat', cwd: '/r/tea', tool_name: 'mcp__clyde__recall', tool_response: `retrieval ${deep.id}` }],
    ['UserPromptSubmit', { session_id: 'pm-chat', cwd: '/r/tea', prompt: 'please check how the kettle deploys and which steps the release needs first' }],
  ] as const) {
    for (const token of [metadata, full]) assert.equal((await bed.call('POST', `/hooks/${event}?agent=claude`, bearer(token), body)).status, 200, event)
  }
})

test('every other client saves its words as before', { skip: SKIP }, async () => {
  const app = await open(oauth(), 'claude-ai')
  assert.equal(app.hooks, 'metadata', 'an OAuth app counts as metadata too, since no hooks run in it')
  saved(await recall(app), 'claude.ai')
  saved(await recall(await open(oauth(), 'paseo-test')), 'an OAuth app named paseo-test')
  saved(await recall(await open(oauth(), paseoName())), 'an OAuth app with a name like the plugin gives')
  for (const client of ['claude-code', 'codex-mcp-client', 'antigravity', 'engineer', 'clyde-paseo-board', 'paseo', 'my-paseo-agent']) {
    saved(await recall(await open(metadata, client)), `${client} on a metadata computer`)
  }
  saved(await recall(await open(metadata, 'claude-code', `paseo-${nonce()}`)), 'Claude Code whose agent is called paseo-…')
  const name = paseoName()
  const plugin = await open(full, name, name)
  assert.equal(plugin.hooks, undefined)
  const r = await recall(plugin)
  saved(r, 'Paseo on a full computer')
  // Its pages search the hidden notes and end as they always did.
  let text = '', last = r.id, pages = ''
  for (let page = 0; page < 5; page++) {
    text = (await plugin.send('recall_more', { retrieval_id: last })).text
    pages += text
    last = rid(text)
    if (!ids(text).length) break
  }
  assert.ok(ids(pages).includes(DORMANT) && text.includes(NOTHING_MORE) && !text.includes(UNSAVED_END), text)
})

test('the client name decides, in any case, whatever the call has and whoever registered', { skip: SKIP }, async () => {
  for (const client of ['paseo-123', 'Paseo-123', 'PASEO-ABC']) unsaved(await recall(await open(metadata, client)), client)
  unsaved(await recall(await open(metadata, paseoName(), `kettle-${nonce()}`)), 'a Paseo session with another agent name')
  const s = await open(metadata, paseoName())
  for (const extra of [{ task: undefined }, { task: '' }, { scope: 'run:pm' }]) unsaved(await recall(s, extra), JSON.stringify(extra))
  // The computer's setting is read on each call, so a session opened before the switch follows it.
  const token = `device-switch-${randomBytes(8).toString('hex')}`
  sql(`insert into memory.device (name, token_sha256) values ('pm-switch', '${sha(token)}')`)
  const before = await open(token, paseoName())
  saved(await recall(before), 'before the switch')
  sql(`update memory.device set hooks = 'metadata' where name = 'pm-switch'`)
  unsaved(await recall(before), 'after the switch')
})
