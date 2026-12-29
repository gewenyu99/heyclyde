/**
 * Tier 3: the Access page against the real /me/access routes. A press here is what one is in the browser: a control the page drew,
 * found by its label, with the data it carries. So a control that isn't on the page can't be pressed, and what each one sends is
 * what the page sends.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { accessClient } from '../../../memory/proxy/access-app.js'
import { agentNames } from '../../../memory/proxy/agent-names.js'
import { jwt } from './auth.ts'
import { bearer, bedFor, marker, nonce, note, idOf, sha256 } from './bed.ts'
import { exec, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedFor>

before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  bed = bedFor(memory)
})
after(async () => {
  await memory?.close()
})

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
/** An address of its own for a request that is to be refused: too many from one address would lock it out. */
let refused = 0
const elsewhere = () => ({ 'x-forwarded-for': `203.0.113.${++refused}` })
const plain = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, c) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[c as string]!)

function world() {
  const owner = randomUUID(), email = `p-${nonce()}@example.com`
  exec(`insert into memory.allowed_email (email, plan) values ('${email}', 'owner');
    insert into memory.account (owner_id, email, email_confirmed, oauth_apps) values ('${owner}', '${email}', true, '{"client-x": {"id": "client-x", "name": "Claude"}}');`)
  const signIn = () => jwt({ sub: owner, email, jti: randomUUID() })
  const computer = async (name: string, agent: string) => {
    const token = `tok-${randomBytes(10).toString('hex')}`
    exec(`insert into memory.device (name, token_sha256, owner_id) values ('${name}', '${sha256(token)}', '${owner}');`)
    const s = await bed.mcp(token, `${agent}-app`)
    const r = await s.tool('register_agent', { name: agent, context: 'work', surface: 'claude-code', description: 'A tier 3 agent.' })
    assert.equal(r.error, false, r.text)
    return { name, token, tool: s.tool, id: Number(sql(`select id from memory.device where owner_id = '${owner}' and name = '${name}'`)[0].id) }
  }
  /** Puts a group in as it was before selectors named credentials. */
  const group = (name: string, members: string[]) => exec(`insert into memory.access_group (owner_id, name, members, decided_by, reason, created_by) values ('${owner}', '${name}', '${JSON.stringify(members)}', 'proposed', 'Old one.', 'someone')`)
  const row = (name: string) => sql(`select to_jsonb(g) as g from memory.access_group g where owner_id = '${owner}' and name = '${name}' order by created_at desc limit 1`)[0]?.g as Record<string, any>
  const posts: string[] = []
  const page = (token = signIn(), headers: () => Record<string, string> = () => ({})) => {
    const client = accessClient({
      esc, names: agentNames, time: (t: string) => esc(t),
      // What app.js's api() does with an answer.
      api: async (path: string, opts: { method?: string; body?: string } = {}) => {
        if (opts.method === 'POST') posts.push(path)
        const r = await bed.call(opts.method ?? 'GET', path, { ...bearer(token), ...headers() }, opts.body === undefined ? undefined : JSON.parse(opts.body))
        const data = JSON.parse(r.text)
        if (r.status >= 400) throw Object.assign(new Error(data.error), { status: r.status, data })
        return data
      },
    })
    /** Presses the button with this name, as a screen reader would say it, or its label. */
    const press = async (name: string, value = '') => {
      const buttons = [...client.html().matchAll(/<button ([^>]*)>([^<]*)<\/button>/g)].map(([, attrs, label]) => {
        const a = Object.fromEntries([...attrs.matchAll(/([a-z-]+)="([^"]*)"/g)].map((m) => [m[1], plain(m[2])]))
        return { a, name: a['aria-label'] ?? plain(label), disabled: / disabled/.test(attrs) }
      })
      const found = buttons.filter((b) => b.name === name && !b.disabled)
      assert.equal(found.length, 1, `one button "${name}" among: ${buttons.map((b) => b.name).join(' | ')}`)
      return await client.act(found[0].a['data-act'], Object.fromEntries(Object.entries(found[0].a).map(([k, v]) => [k.replace(/^data-/, ''), v])), value)
    }
    const text = () => plain(client.html().replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ')
    return { ...client, press, text }
  }
  return { owner, signIn, app: () => jwt({ sub: owner, email, client_id: 'client-x', jti: randomUUID() }), computer, group, row, page, posts }
}

test("only the owner's own sign-in fills the page: a computer, an app, the runtime and nobody get no data and change nothing", { skip: SKIP }, async () => {
  const w = world(), a = await w.computer(`box-${nonce()}`, 'au')
  w.group('evals', [`principal:${a.name}`])
  const g = w.row('evals')
  for (const token of [a.token, w.app(), memory.runtimeToken, memory.adminToken]) {
    await assert.rejects(w.page(token, elsewhere).load(), (e: any) => e.status === 401 || e.status === 403)
    for (const path of ['/me/access/groups?deleted=1', '/me/access/principals', '/me/access/audit', '/me/messages/needs-human']) {
      const r = await bed.call('GET', path, { ...bearer(token), ...elsewhere() })
      assert.ok(r.status === 401 || r.status === 403, `${path}: ${r.status}`)
      assert.ok(!r.text.includes(a.name))
    }
    assert.ok((await bed.call('POST', `/me/access/groups/${g.id}/accept`, { ...bearer(token), ...elsewhere() }, { expected_epoch: 1 })).status >= 401)
  }
  assert.equal((await bed.call('GET', '/me/access/groups', elsewhere())).status, 401)
  assert.equal(w.row('evals').decided_by, 'proposed')
  // Another owner's sign-in sees none of it either.
  const other = world().page()
  await other.load()
  assert.ok(!other.html().includes(a.name) && !other.html().includes('evals'))
})

test('from proposal to deleted: the owner confirms, changes and deletes a group, and the agents read accordingly', { skip: SKIP }, async () => {
  const w = world(), a = await w.computer(`one-${nonce()}`, 'au'), b = await w.computer(`two-${nonce()}`, 'be'), c = await w.computer(`tri-${nonce()}`, 'ce')
  const proposed = await a.tool('access_group', { action: 'propose', name: 'evals', members: [`principal:${a.name}`, `principal:${b.name}`], topic_tags: ['evals'], reason: 'Graders <b>only</b>.' })
  assert.equal(proposed.error, false, proposed.text)
  const id = idOf((await a.tool('remember', note(`Held ${marker()}`, { readers: 'evals' }))).text)
  const reads = async (who: typeof a) => !/^No entry /.test((await who.tool('get_entry', { id })).text)
  assert.equal(await reads(b), false)

  const p = w.page()
  await p.load()
  assert.match(p.text(), /Waiting for your OK 1 .*evals Paused until you approve\. Its agents can.t read these notes yet\. .*Notes About evals Members .* Why Graders <b>only<\/b>\. Asked by au on /)
  assert.equal((await p.press('Approve group evals'))!.kind, 'ok')
  assert.equal(w.row('evals').decided_by, 'human')
  assert.equal(await reads(b), true)

  await p.press('Edit members of evals')
  await p.press(`Remove ${b.name}`)
  await p.press('Add', `device:${c.id}`)
  assert.equal((await p.press('Save members'))!.kind, 'ok')
  assert.deepEqual(w.row('evals').members, [`principal:${a.name}`, `device:${c.id}`])
  assert.deepEqual([await reads(b), await reads(c)], [false, true])
  assert.match(p.text(), new RegExp(`${c.name}, until it reconnects`))

  await p.press('Delete group evals')
  assert.equal(w.row('evals').deleted_at, null, 'the first press only asks')
  assert.equal((await p.press('Delete for good'))!.kind, 'ok')
  assert.equal(await reads(c), false)
  assert.match(p.text(), /Deleted groups \(1\) evals had/)
  assert.match(p.text(), /You deleted the group evals.*You changed who is in evals.*You approved the group evals.*au on \S+ asked for the group evals/)
})

test('members from before are shown as no longer working, and replaced with verified ones to confirm', { skip: SKIP }, async () => {
  const w = world(), a = await w.computer(`one-${nonce()}`, 'reviewer')
  w.group('evals', ['agent:reviewer', 'type:review', 'harness:codex', 'prefix:rev', `principal:${a.name}`])
  const p = w.page()
  await p.load()
  for (const old of ['Agent reviewer', 'Agents of type review', 'Agents using codex', 'Agents named like rev']) assert.ok(p.text().includes(`${old} no longer works`), old)
  assert.doesNotMatch(p.html(), /data-act="accept"/)
  await p.press('Choose members of evals')
  // The names the agents gave themselves say which computer is meant. The choice is the computer.
  assert.ok(p.html().includes(`<option value="device:${a.id}">`))
  assert.ok(p.html().includes('<option value="principal:oauth:client-x">Claude (client-x)</option>'))
  await p.press('Add', 'principal:oauth:client-x')
  assert.equal((await p.press('Approve group'))!.kind, 'ok')
  assert.deepEqual([w.row('evals').decided_by, w.row('evals').members], ['human', [`principal:${a.name}`, 'principal:oauth:client-x']])
})

test('a group that changed since the page loaded is not confirmed: the page shows what is there now and waits', { skip: SKIP }, async () => {
  const w = world(), a = await w.computer(`one-${nonce()}`, 'au'), b = await w.computer(`two-${nonce()}`, 'be')
  const propose = (members: string[]) => a.tool('access_group', { action: 'propose', name: 'evals', members, reason: 'Graders.' })
  await propose([`principal:${a.name}`])
  const p = w.page()
  await p.load()
  await propose([`principal:${a.name}`, `principal:${b.name}`])
  const late = await p.press('Approve group evals')
  assert.deepEqual([late!.kind, w.row('evals').decided_by, w.posts.length], ['warn', 'proposed', 1])
  assert.match(late!.text, /Nothing was changed/)
  assert.ok(p.text().includes(`${b.name} computer`))

  // The same while editing: what the owner chose stays, next to what is there now, and only another press sends it.
  await p.press('Edit members of evals')
  await p.press(`Remove ${b.name}`)
  await propose([`principal:${b.name}`])
  assert.equal((await p.press('Approve group'))!.kind, 'warn')
  assert.equal(w.posts.length, 2)
  assert.ok(p.text().includes(`This group changed while you were editing. It now has: ${b.name}. Your choices are below.`), p.text())
  assert.equal(w.row('evals').decided_by, 'proposed')
  assert.equal((await p.press('Approve group'))!.kind, 'ok')
  assert.deepEqual(w.row('evals').members, [`principal:${a.name}`])

  // One deleted in another tab.
  const q = w.page()
  await q.load()
  await p.press('Delete group evals')
  await p.press('Delete for good')
  await q.press('Delete group evals')
  assert.equal((await q.press('Delete for good'))!.kind, 'warn')
  assert.match(q.text(), /Deleted groups \(1\)/)
})

test('roles and quarantine, for a computer and an app, each on the version the page showed', { skip: SKIP }, async () => {
  const w = world(), a = await w.computer(`one-${nonce()}`, 'au'), b = await w.computer(`two-${nonce()}`, 'be')
  const p = w.page(), stale = w.page()
  await p.load()
  await stale.load()
  assert.match(p.text(), new RegExp(`Computers & apps 3 .*${a.name} Computer Open notes Edit access au`))
  for (const x of [p, stale]) await x.press(`Edit access for ${b.name}`)
  await p.press('Edit access for Claude (client-x)')
  assert.equal((await p.press(`Add tag to ${b.name}`, 'Not a role!'))!.kind, 'warn')
  assert.equal(w.posts.length, 0)
  assert.equal((await p.press(`Add tag to ${b.name}`, 'Grader'))!.kind, 'ok')
  assert.equal((await p.press('Add tag to Claude (client-x)', 'grader'))!.kind, 'ok')

  await a.tool('access_group', { action: 'propose', name: 'evals', members: ['role:grader'], reason: 'Graders.' })
  const id = idOf((await a.tool('remember', note(`Held ${marker()}`, { readers: 'evals' }))).text)
  const reads = async () => !/^No entry /.test((await b.tool('get_entry', { id })).text)
  await p.load()
  assert.match(p.text(), /Everything tagged grader 2 now/)
  await p.press('Approve group evals')
  assert.equal(await reads(), true)

  // The other tab still shows it without the role.
  assert.equal((await stale.press(`Add tag to ${b.name}`, 'other'))!.kind, 'warn')
  assert.deepEqual(sql(`select role_tags from memory.principal_policy where owner_id = '${w.owner}' and principal = '${b.name}'`), [{ role_tags: ['grader'] }])

  await p.press(`Block from restricted notes: ${b.name}`)
  assert.equal(await reads(), true, 'the first press only asks')
  assert.equal((await p.press('Block now'))!.kind, 'ok')
  assert.equal(await reads(), false)
  assert.match(p.text(), new RegExp(`${b.name} Computer Blocked: open notes only Group tags: grader`))
  assert.equal((await p.press(`Unblock ${b.name}`))!.kind, 'ok')
  assert.equal(await reads(), true)
  assert.equal((await p.press(`Remove tag grader from ${b.name}`))!.kind, 'ok')
  assert.equal(await reads(), false)
  assert.match(p.text(), new RegExp(`You removed the group tags of ${b.name}.*You unblocked ${b.name}.*You blocked ${b.name} from restricted notes`))
})

test('a message only the owner can answer waits on the page until it is marked as done', { skip: SKIP }, async () => {
  const w = world(), a = await w.computer(`one-${nonce()}`, 'au'), b = await w.computer(`two-${nonce()}`, 'be')
  const word = marker(), posted = await a.tool('post_message', { to: 'be', body: `May I read ${word}? <script>alert(1)</script>` })
  assert.equal(posted.error, false, posted.text)
  const id = Number(/^Posted message (\d+)/.exec(posted.text)![1])
  const held = await b.tool('ack_messages', { ids: [id], status: 'needs_human' })
  assert.equal(held.error, false, held.text)
  const p = w.page()
  await p.load()
  assert.match(p.text(), new RegExp(`Messages for you 1 .*au to be, .*May I read ${word}\\? <script>alert\\(1\\)</script>`))
  assert.doesNotMatch(p.html(), /<script/)
  assert.equal((await p.press('Mark as done: message from au'))!.kind, 'ok')
  assert.ok(!p.text().includes(word))
  assert.match(p.text(), /Waiting for your OK Nothing to approve right now\./)
  assert.equal(sql(`select state from memory.message_delivery where owner_id = '${w.owner}' and message_id = ${id}`)[0].state, 'handled')
})

test('a computer whose bots share one connection is listed with the name of every one of them', { skip: SKIP }, async () => {
  const w = world(), a = await w.computer(`shared-${nonce()}`, 'au'), alone = await w.computer(`alone-${nonce()}`, 'lone')
  const register = async (name: string, client: string, slot?: string) => {
    const headers = { ...bearer(a.token), ...(slot ? { 'x-clyde-slot': slot } : {}) }
    const init = await bed.call('POST', '/mcp', headers, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: client } } })
    const r = await bed.call('POST', '/mcp', { ...headers, 'mcp-session-id': String(init.headers['mcp-session-id']) }, { jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'register_agent', arguments: { name, context: 'work', surface: 'claude-code', description: 'A tier 3 agent.' } } })
    assert.equal(JSON.parse(r.text).result.isError, undefined, r.text)
  }
  // On the connection `au` already uses, on one with a slot for each bot, and one name on both.
  await register('be', 'au-app')
  await register('cy', 'orca', 'orca-bot-1')
  await register('dee', 'orca', 'orca-bot-2')
  await register('be', 'orca', 'orca-bot-3')
  const listed = async () => Object.fromEntries((await bed.call('GET', '/me/access/principals', bearer(w.signIn())).then((r) => JSON.parse(r.text))).principals.map((p: any) => [p.principal, p.agents]))
  const now = await listed()
  assert.deepEqual([now[a.name], now[alone.name], now['oauth:client-x']], [['au', 'be', 'cy', 'dee'], ['lone'], []])
  const p = w.page()
  await p.load()
  assert.match(p.text(), new RegExp(`${a.name} Computer Open notes Edit access au be cy dee `))
  // One that is gone isn't named any more.
  exec(`delete from memory.agent where owner_id = '${w.owner}' and name = 'cy'`)
  assert.deepEqual((await listed())[a.name], ['au', 'be', 'dee'])
})
