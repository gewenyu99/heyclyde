/**
 * Tier 3: saying no on a chat card (approvals.ts). Each press sends what the card sends, card_approval with the button's receipt, over the
 * same /mcp the chat app uses. The first half is who gets a receipt at all: only one of the two web chats, by its exact name, that the
 * person signed in to over OAuth and whose callbacks are its company's own. The second is what a receipt is worth once held: one no, once, to exactly what the person was shown.
 * No card says yes.
 */
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { cardHtml } from '../../../memory/supabase/functions/memory/ui/cards.ts'
import { jwt } from './auth.ts'
import { bearer, idOf, nonce } from './bed.ts'
import { NOT_HOSTED } from './callbacks.ts'
import { bedOf, newOwner, secretWord, type Owner } from './cleanup-bed.ts'
import { background, exec, execAsSupabase, SKIP, sql, startSibling, startStorageBed, type RealMemory } from './server.ts'
import { findChrome, hostPage, render, XSS } from './ui-host.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedOf>

before(async () => {
  if (SKIP) return
  memory = await startStorageBed({ MEMORY_REDACT_WORD_BUDGET: '100000', MEMORY_CARD_APPROVAL_SECRET: 'tier-3-card-key' })
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

type Json = Record<string, any>
type Session = Awaited<ReturnType<typeof bed.open>>
type Button = { kind: string; approval_receipt: string }
const HOSTED = 'https://claude.ai/api/mcp/auth_callback'
const LONG = 'The harbor crew checks the ropes on every boat at dawn.'
const HERE = "The person can say no on the card shown with this reply. To say yes, they open Approvals on Clyde's wall in Orca, or sign in on heyclyde.me."
const CLAUDE = 'Anthropic/ClaudeAI'
const count = (statement: string) => Number(sql(`select count(*)::int as n from ${statement}`)[0].n)
const metaOf = (raw: string) => JSON.parse(raw).result?._meta?.['clyde/card'] as Json | undefined
const contentOf = (raw: string) => JSON.stringify(JSON.parse(raw).result?.content ?? JSON.parse(raw).error)

/** An app the person signed in to, whose sign-in was approved for these callbacks. The test's Auth keeps no table of clients. */
function appToken(o: Owner, callbacks = [HOSTED], client = `client-${nonce()}`) {
  for (const uri of callbacks) exec(`insert into memory.admin_audit (owner_id, action, target, after) values ('${o.id}', 'oauth_approve', 'client:${client}', '{"redirect_uri": "${uri}"}')`)
  return { client, principal: `oauth:${client}`, token: jwt({ sub: o.id, email: o.email, client_id: client, jti: randomUUID() }) }
}
async function chat(o: Owner, name = `chat-${nonce()}`, app = appToken(o), client = CLAUDE) {
  const s = await bed.open({ id: o.id, token: app.token }, { ui: true, client, name })
  return { ...s, ...app, o, name, ...cardsOf(s) }
}
function cardsOf(s: Session) {
  const ok = async (tool: string, args: Json = {}) => {
    const r = await s.send(tool, args)
    assert.ok(!r.error, `${tool}: ${r.text}`)
    return { ...r, card: metaOf(r.raw) }
  }
  const view = async (card: string) => (await ok('card_view', { card })).card!
  const press = async (card: string, button: Button | null | undefined, more: Json = {}) => {
    assert.ok(button?.approval_receipt, 'the card has this button')
    const r = await s.send('card_approval', { card, approval_receipt: button.approval_receipt, ...more })
    return { ...r, card: metaOf(r.raw), code: metaOf(r.raw)?.answer?.code as string | undefined }
  }
  const save = async (title: string, body: string, more: Json = {}) => idOf((await ok('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', ...more })).text)
  return { ok, view, press, save }
}
const group = (o: Owner, name: string) => sql(`select to_jsonb(g) as g from memory.access_group g where owner_id = '${o.id}' and name = '${name}' order by created_at desc limit 1`)[0]?.g as Json
const REASON = { permanent: true }
const used = (o: Owner) => count(`memory.card_approval_use where owner_id = '${o.id}'`)
/** Everything an answer could change. */
const world = (o: Owner) => JSON.stringify(sql(`select
  (select jsonb_agg(to_jsonb(g) order by g.id) from memory.access_group g where owner_id = '${o.id}') as groups,
  (select jsonb_agg(jsonb_build_array(a.id, a.state, a.version) order by a.id) from memory.access_request a where owner_id = '${o.id}') as asks,
  (select jsonb_agg(jsonb_build_array(a.id, a.state, a.version) order by a.id) from memory.access_group_join_request a where owner_id = '${o.id}') as joins,
  (select count(*) from memory.entry_grant where owner_id = '${o.id}') as open,
  (select jsonb_agg(to_jsonb(p) order by p.principal) from memory.principal_policy p where owner_id = '${o.id}') as people,
  (select jsonb_agg(jsonb_build_array(e.id, e.title, e.body) order by e.id) from memory.entry e where owner_id = '${o.id}') as entries,
  (select jsonb_agg(jsonb_build_array(r.request_id, r.state) order by r.request_id) from memory.cleanup_request r where owner_id = '${o.id}') as asked,
  (select jsonb_agg(jsonb_build_array(j.job_id, j.state, j.step_version) order by j.job_id) from memory.redact_job j where owner_id = '${o.id}') as jobs,
  (select jsonb_agg(jsonb_build_array(m.id, m.reverted_at) order by m.id) from memory.amnestic_mask m where owner_id = '${o.id}') as masks,
  (select jsonb_agg(jsonb_build_array(f.entry_id, f.restored_at) order by f.entry_id) from memory.forgotten_entry f where owner_id = '${o.id}') as gone,
  (select count(*) from memory.grant_audit where owner_id = '${o.id}') as grants, (select count(*) from memory.admin_audit where owner_id = '${o.id}') as audits,
  (select count(*) from memory.card_approval_use where owner_id = '${o.id}') as uses`)[0])

/** One waiting request of every kind, asked for by an agent, and the card that shows them. */
async function waiting(s: Awaited<ReturnType<typeof chat>>) {
  const { o } = s
  const word = secretWord(), title = `Harbor lamp ${nonce()}`
  const kept = await s.save(title, `${LONG} The key is ${word} in the spring.`), old = await s.save(`Harbor rope ${nonce()}`, LONG)
  await s.ok('access_group', { action: 'propose', name: 'evals', members: [`principal:${s.principal}`], reason: 'Graders only.' })
  const forget = await s.ok('forget', { ids: [old], reason_code: 'outdated' }), redact = await s.ok('redact', { mode: 'spans', ids: [kept], spans: [word], reason_code: 'secret' })
  // A note kept to another computer, found and asked for, and a group the person confirmed, asked to join.
  const pier = `Pier ${nonce()} ledger`
  exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', 'keepers', '["principal:elsewhere"]', 'human', 'seed') on conflict do nothing;
    insert into memory.account_access_setting (owner_id, in_chat_yes_enabled) values ('${o.id}', true) on conflict do nothing`)
  const locked = await s.save(pier, 'Kept by the keepers.', { readers: 'keepers' })
  const ref = /ref: "([0-9a-f-]{36})"/.exec((await s.send('get_entry', { id: locked })).raw.replaceAll('\\"', '"'))![1]
  const asked = await s.ok('access_group', { action: 'request_access', ref, reason: 'To count the boats.' }), join = await s.ok('access_group', { action: 'request_join', name: 'keepers', reason: 'To help the keepers.' })
  return { word, title, kept, old, forget, redact, pier, locked, asked, join }
}

// ----------------------------------------------------------------------------------------------------- who gets a receipt
test('a coding app sees nothing of the cards: no _meta, no receipt, 26 tools, the same text, and card_approval is an unknown tool', { skip: SKIP }, async () => {
  const o = newOwner('ka'), c = await chat(o), s = await bed.open(o, { name: `code-${nonce()}` })
  const made = await waiting(c)
  for (const [tool, args] of [['access_group', { action: 'list' }], ['forget', { ids: [made.kept] }], ['amnestics', { ids: [made.kept], spans: ['at dawn'] }], ['redact', { mode: 'entry', ids: [made.kept] }]] as const) {
    const r = await s.send(tool, args)
    assert.ok(!r.error, r.text)
    const { result } = JSON.parse(r.raw)
    assert.deepEqual(Object.keys(result), ['content'], tool)
    assert.equal(result.content.length, 1, `${tool} says nothing about a card`)
    assert.doesNotMatch(r.raw, /approval_receipt|card shown/)
  }
  const seen = (await c.view('access')).groups[0]
  const was = world(o)
  for (const tool of ['card_approval', 'card_view']) {
    const r = await s.send(tool, { card: 'access', approval_receipt: seen.reject.approval_receipt })
    assert.match(r.text, new RegExp(`Unknown tool.*${tool}`))
    assert.doesNotMatch(r.raw, /_meta/)
  }
  assert.equal(world(o), was)
})

test("a computer's token gets no receipt and may use none, whatever client it says it is", { skip: SKIP }, async () => {
  const o = newOwner('kb'), c = await chat(o)
  await waiting(c)
  const access = await c.view('access'), cleanup = await c.view('cleanup')
  assert.ok(access.can_answer && access.groups[0].reject.approval_receipt, 'the signed-in chat app has the buttons')
  for (const client of [CLAUDE, 'claude-ai', 'chatgpt', 'openai-mcp', 'claude-code']) {
    const s = await bed.open(o, { ui: true, client, name: `box-${nonce()}` })
    for (const [tool, args] of [['access_group', { action: 'list' }], ['access_group', { action: 'propose', name: `g-${nonce()}`, members: ['principal:kb-box'], reason: 'Why.' }],
      ['forget', { ids: [await cardsOf(s).save(`Rope ${nonce()}`, LONG)] }]] as const) {
      const r = await s.send(tool, args)
      assert.ok(!r.error, r.text)
      const card = metaOf(r.raw)!
      assert.deepEqual([card.can_answer, card.groups, card.requests], [false, undefined, undefined], `${client} ${tool}`)
      assert.ok(card.page.startsWith('https://heyclyde.me/'))
      assert.doesNotMatch(r.raw, /approval_receipt|card shown/)
    }
    const was = world(o)
    for (const [card, button] of [['access', access.groups[0].reject], ['access', access.requests[0].reject], ['access', access.joins[0].reject], ['cleanup', cleanup.requests[0].cancel]] as const) {
      const r = await s.send('card_approval', { card, approval_receipt: button.approval_receipt, permanent: true })
      assert.ok(r.error && /This connection can't answer for the person/.test(r.text), r.text)
      assert.doesNotMatch(r.raw, /approval_receipt/)
    }
    assert.ok((await s.send('card_view', { card: 'access' })).error)
    assert.equal(world(o), was, client)
  }
})

test('the runtime token gets no receipt and may use none', { skip: SKIP }, async () => {
  const s = await bed.open({ id: '', token: memory.runtimeToken }, { ui: true, client: CLAUDE })
  const r = await s.send('access_group', { action: 'list' })
  assert.doesNotMatch(r.raw, /approval_receipt/)
  const o = newOwner('kr'), c = await chat(o)
  await waiting(c)
  const button = (await c.view('access')).groups[0].reject, was = world(o)
  assert.ok((await s.send('card_approval', { card: 'access', approval_receipt: button.approval_receipt })).error)
  assert.equal(world(o), was)
})

test('an app that signs in to this computer, one nobody knows the callbacks of, and one the person blocked get no receipt', { skip: SKIP }, async () => {
  const o = newOwner('kc'), c = await chat(o)
  await waiting(c)
  const button = (await c.view('access')).groups[0].reject
  for (const [what, callbacks] of [['localhost', ['http://localhost:6274/callback']], ['127.0.0.1', ['http://127.0.0.1:33418/']], ['a hosted and a local one', [HOSTED, 'http://localhost:1/cb']], ['an app link', ['cursor://anysphere.cursor-mcp/oauth/callback']],
    ['a look-alike', ['https://claude.ai.example.com/api/mcp/auth_callback']], ['none known', []],
    // Each host that may sign in and isn't Claude's or ChatGPT's own chat (the whole list is in card_receipt_test.ts).
    ...NOT_HOSTED.slice(0, 10).map((uri) => [uri, [uri]] as const), ['Claude and Antigravity', [HOSTED, 'https://antigravity.google/oauth-callback']]] as const) {
    const s = await chat(o, undefined, appToken(o, [...callbacks]))
    const listed = await s.ok('access_group', { action: 'list' })
    assert.equal(listed.card!.can_answer, false, what)
    const was = world(o), r = await s.press('access', button)
    assert.ok(r.error && /can't answer for the person/.test(r.text), `${what}: ${r.text}`)
    assert.doesNotMatch(listed.raw + r.raw, /approval_receipt/)
    assert.equal(world(o), was, what)
  }
  await bed.me(o, 'POST', '/me/access/principals', { principal: c.principal, quarantined: true, expected_policy_version: 0 })
  const was = world(o), r = await c.press('access', button)
  assert.ok(r.error && /can't answer for the person/.test(r.text), r.text)
  assert.equal(world(o), was, 'blocked')
})

test('only the two web chats, by their exact names, draw a button or have one taken', { skip: SKIP }, async () => {
  const o = newOwner('kx'), app = appToken(o), c = await chat(o, undefined, app)
  await waiting(c)
  const button = (await c.view('access')).requests[0].reject
  for (const client of ['openai-mcp (Codex)', 'claude-code', 'claude-ai', 'anthropic/claudeai', 'Anthropic/ClaudeAI ', 'Anthropic/ClaudeAI/2', 'openai-mcp/1.0', 'OpenAI-MCP', 'chatgpt', 'codex-mcp-client']) {
    // The same app, the same hosted callback, a session of its own that draws cards.
    const s = await chat(o, undefined, app, client), was = world(o)
    const listed = await s.send('access_group', { action: 'list' }), pressed = await s.press('access', button), viewed = await s.send('card_view', { card: 'access' })
    assert.equal(metaOf(listed.raw)!.can_answer, false, client)
    for (const r of [pressed, viewed]) assert.ok(r.error && /can't answer for the person/.test(r.text), `${client}: ${r.text}`)
    assert.doesNotMatch(listed.raw + pressed.raw + viewed.raw, /approval_receipt/, client)
    assert.equal(world(o), was, client)
  }
  const gpt = await chat(o, undefined, appToken(o, ['https://chatgpt.com/connector/oauth/abc']), 'openai-mcp')
  assert.ok(!(await gpt.press('access', (await gpt.view('access')).requests[0].reject)).error, 'ChatGPT')
  assert.equal((await c.press('access', button)).code, 'stale', 'answered in the other one meanwhile')
})

test("a call with no session gets no receipt and may use none, whatever the app's newest chat draws", { skip: SKIP }, async () => {
  const o = newOwner('ks'), c = await chat(o)
  await waiting(c)
  const button = (await c.view('access')).groups[0].reject
  const ui = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }
  const send = async (name: string, args: Json, headers: Record<string, string>, _meta?: Json) => {
    const r = await bed.call('POST', '/mcp', { ...bearer(c.token), ...headers }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args, ...(_meta ? { _meta } : {}) } })
    return { status: r.status, raw: r.text, body: JSON.parse(r.text) }
  }
  const plain = await send('access_group', { action: 'list' }, {})
  assert.deepEqual(Object.keys(plain.body.result), ['content'], 'no card at all: nobody said this call draws one')
  // A chat of the same app that said it draws none, which then says otherwise on one call.
  const quiet = await bed.open({ id: o.id, token: c.token }, { client: 'some-client' })
  const was = world(o)
  for (const [what, headers, meta] of [['nothing said', {}, undefined], ['the UI extension on the call', {}, { 'io.modelcontextprotocol/clientCapabilities': ui }], ['ChatGPT metadata', {}, { 'openai/userAgent': 'x' }],
    ['a chat app by its user agent', { 'user-agent': 'claude-ai/1.0' }, undefined], ['a chat that draws no cards', { 'mcp-session-id': quiet.session }, { 'io.modelcontextprotocol/clientCapabilities': ui }]] as [string, Record<string, string>, Json | undefined][]) {
    const listed = await send('access_group', { action: 'list' }, headers, meta)
    assert.equal(listed.status, 200, what)
    assert.notEqual(listed.body.result._meta?.['clyde/card']?.can_answer, true, what)
    const pressed = await send('card_approval', { card: 'access', approval_receipt: button.approval_receipt }, headers, meta), viewed = await send('card_view', { card: 'access' }, headers, meta)
    for (const r of [pressed, viewed]) assert.ok(r.body.error || r.body.result.isError, `${what}: ${r.raw}`)
    assert.doesNotMatch(listed.raw + pressed.raw + viewed.raw, /approval_receipt|card shown/, what)
  }
  assert.equal((await send('card_approval', { card: 'access', approval_receipt: button.approval_receipt }, { 'mcp-session-id': randomUUID() })).status, 404)
  assert.equal(world(o), was)
  const r = await c.press('access', button, REASON)
  assert.ok(!r.error, 'the chat it was drawn in still can')
})

test('an app the person is blocking changes nothing, also when the press was on its way', { skip: SKIP }, async () => {
  const o = newOwner('kt'), c = await chat(o)
  await waiting(c)
  const access = await c.view('access'), forget = (await c.view('cleanup')).requests.find((r: Json) => r.kind === 'forget')
  const block = (principal: string, hold = 0) => `begin; select set_config('memory.decided_by', 'owner', true); select pg_advisory_xact_lock(hashtext('${o.id}'), hashtext('principal:${principal}'));
    insert into memory.principal_policy (owner_id, principal, quarantined_at, reason, policy_version) values ('${o.id}', '${principal}', now(), 'Test.', 1); select pg_sleep(${hold}); commit;`
  const facts = () => JSON.stringify(Object.entries(JSON.parse(world(o))).filter(([k]) => k !== 'people'))
  const was = facts(), held = () => count(`pg_locks where locktype = 'advisory' and granted and classid::bigint = hashtext('${o.id}')::bigint & 4294967295`)
  // The block is made and not committed yet, so what checks before the change can't see it.
  const blocking = background(block(c.principal, 4))
  for (let i = 0; i < 40 && !held(); i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(held(), 'the block is under way')
  const pressed = await Promise.all([c.press('access', access.groups[0].reject, REASON), c.press('access', access.requests[0].reject), c.press('access', access.joins[0].reject), c.press('cleanup', forget.cancel)])
  await blocking.done
  assert.equal(count(`memory.principal_policy where owner_id = '${o.id}' and principal = '${c.principal}' and quarantined_at is not null`), 1)
  for (const r of pressed) assert.ok(r.error && /can't answer for the person/.test(r.text) && !/approval_receipt/.test(r.raw), r.raw)
  assert.equal(facts(), was)
})

test("the callbacks come from Supabase Auth's own list where it keeps one, and a list that can't be read means no buttons", { skip: SKIP }, async () => {
  const o = newOwner('kq'), hosted = randomUUID(), local = randomUUID(), can = async (client: string) => {
    const s = await chat(o, undefined, appToken(o, [], client))
    return (await s.ok('access_group', { action: 'list' })).card!.can_answer
  }
  // As Supabase Auth has it: the addresses in one text, with commas. Outside the try, so a real table is never dropped.
  execAsSupabase(`create table auth.oauth_clients (id uuid primary key, redirect_uris text not null, client_secret_hash text);
    insert into auth.oauth_clients values ('${hosted}', '${HOSTED},https://claude.com/api/mcp/auth_callback', 'x'), ('${local}', '${HOSTED},http://localhost:3000/cb', 'x');
    grant select on auth.oauth_clients to postgres;`)
  try {
    assert.deepEqual([await can(hosted), await can(local), await can(randomUUID())], [true, false, false])
    // What the person once approved doesn't stand in for that list.
    const audited = await chat(o)
    assert.equal((await audited.ok('access_group', { action: 'list' })).card!.can_answer, false)
    execAsSupabase(`drop table auth.oauth_clients; create view auth.oauth_clients as select 1/0 as id, 'x'::text as redirect_uris; grant select on auth.oauth_clients to postgres;`)
    assert.equal(await can(hosted), false)
  } finally {
    execAsSupabase(`do $$ begin
      if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'auth' and c.relname = 'oauth_clients' and c.relkind = 'v') then drop view auth.oauth_clients;
      else drop table if exists auth.oauth_clients; end if; end $$;`)
  }
})

test('a server with no key gives out no receipt and takes none', { skip: SKIP }, async () => {
  const o = newOwner('kd'), app = appToken(o), c = await chat(o, undefined, app)
  await waiting(c)
  const button = (await c.view('access')).groups[0].reject
  // Its other secrets are all there. None stands in for this one.
  const bare = await startSibling(memory, { MEMORY_CARD_APPROVAL_SECRET: '' })
  try {
    const other = bedOf({ ...memory, url: bare.url }), s = await other.open({ id: o.id, token: app.token }, { ui: true, client: CLAUDE }), was = world(o)
    const listed = await s.send('access_group', { action: 'list' })
    assert.ok(!listed.error, listed.text)
    assert.equal(metaOf(listed.raw)!.can_answer, false)
    const r = await s.send('card_approval', { card: 'access', approval_receipt: button.approval_receipt })
    assert.ok(r.error, r.text)
    assert.doesNotMatch(listed.raw + r.raw, /approval_receipt/)
    assert.equal(world(o), was)
  } finally {
    await bare.close()
  }
})

test('a receipt is only ever in _meta, and the reply never sends the person to a website when the card has the buttons', { skip: SKIP }, async () => {
  const o = newOwner('ke'), c = await chat(o), made = await waiting(c)
  const replies = [await c.ok('access_group', { action: 'list' }), made.forget, made.redact, await c.ok('amnestics', { ids: [made.kept], spans: ['at dawn'] }), await c.ok('card_view', { card: 'access' }), await c.ok('card_view', { card: 'cleanup' })]
  for (const r of replies) {
    const receipts = [...JSON.stringify(r.card).matchAll(/"approval_receipt":"([^"]+)"/g)].map((m) => m[1])
    assert.ok(receipts.length, 'the card has buttons')
    assert.equal(new Set(receipts).size, receipts.length, 'each button has its own')
    for (const x of receipts) assert.ok(!contentOf(r.raw).includes(x) && !contentOf(r.raw).includes(x.split('.')[1]))
    assert.doesNotMatch(contentOf(r.raw), /approval_receipt/)
  }
  for (const r of replies.slice(0, 4)) assert.equal(JSON.parse(r.raw).result.content.at(-1).text, HERE)
  // What was used isn't said back either.
  const button = (await c.view('access')).requests[0].reject, r = await c.press('access', button)
  assert.ok(!r.raw.includes(button.approval_receipt))
})

// ----------------------------------------------------------------------------------------------------- what a press does
test('a no to each thing that waits, on the card, audited as the card, and nothing on it says yes', { skip: SKIP }, async () => {
  const o = newOwner('kf'), c = await chat(o), made = await waiting(c), access = await c.view('access'), cleanup = await c.view('cleanup')
  const kinds = [...JSON.stringify([access, cleanup]).matchAll(/"kind":"([a-z_]+)","approval_receipt"/g)].map((m) => m[1]).sort()
  assert.deepEqual(kinds, ['access_group_reject', 'access_join_reject', 'access_request_reject', 'forget_cancel', 'redact_cancel'])
  assert.deepEqual([access.requests[0].notes, access.requests[0].why, access.joins[0].group], [1, 'To count the boats.', 'keepers'])
  assert.ok(!JSON.stringify(access).includes(made.pier), 'the title of a locked note is not for the chat app')
  assert.ok(!made.asked.raw.includes(made.pier))

  let r = await c.press('access', access.requests[0].reject)
  assert.match(r.text, /^Said no\. The notes stay locked\./)
  assert.deepEqual(r.card!.requests, [])
  assert.doesNotMatch((await c.send('get_entry', { id: made.locked })).raw, /is locked/, 'and it is not hinted at again')
  r = await c.press('access', access.joins[0].reject)
  assert.match(r.text, /^Said no\. The group stays as it is\./)
  assert.deepEqual([group(o, 'keepers').members, group(o, 'keepers').deleted_at], [['principal:elsewhere'], null])
  const early = await c.press('access', access.groups[0].reject)
  assert.deepEqual([early.error, early.code], [true, 'needs_second_press'])
  assert.equal(group(o, 'evals').deleted_at, null)
  r = await c.press('access', access.groups[0].reject, REASON)
  assert.match(r.text, /^Rejected evals\./)
  assert.notEqual(group(o, 'evals').deleted_at, null)
  for (const kind of ['forget', 'redact']) assert.ok(!(await c.press('cleanup', cleanup.requests.find((x: Json) => x.kind === kind).cancel)).error, kind)
  assert.deepEqual((await c.view('cleanup')).requests, [])
  assert.doesNotMatch((await c.send('get_entry', { id: made.old })).text, /^No entry/)

  const audit = sql(`select actor, action, reason from memory.grant_audit where owner_id = '${o.id}' and actor = 'card' order by created_at`)
  assert.deepEqual(audit.map((a) => a.action), ['access_no', 'join_reject', 'delete'])
  assert.ok(audit.every((a) => a.reason === `Answered on a card in ${c.principal}`), JSON.stringify(audit))
  assert.deepEqual(sql(`select action from memory.admin_audit where owner_id = '${o.id}' and actor = 'card' order by id`).map((a) => a.action), ['forget_cancel', 'redact_cancel'])
  assert.deepEqual(sql(`select decision_source from memory.access_request where owner_id = '${o.id}'`), [{ decision_source: 'card' }])
  assert.equal(used(o), 5, 'the press that was refused used nothing up')
})

// ----------------------------------------------------------------------------------------------------- what a receipt isn't good for
test("missing, forged, tampered, used, stale, expired, another app's and another owner's receipts change nothing", { skip: SKIP }, async () => {
  const o = newOwner('kj'), c = await chat(o)
  await waiting(c)
  const card = await c.view('access'), ask = card.requests[0].reject, cleanup = await c.view('cleanup')
  const refuses = async (code: string, act: () => Promise<{ error: boolean; code?: string; text: string }>, what = code) => {
    const was = world(o), r = await act()
    assert.deepEqual([r.error, r.code], [true, code], `${what}: ${r.text}`)
    assert.equal(world(o), was, what)
  }
  const raw = (approval_receipt: unknown, more: Json = {}) => async () => {
    const r = await c.send('card_approval', { card: 'access', ...(approval_receipt === undefined ? {} : { approval_receipt }), ...more })
    return { ...r, code: metaOf(r.raw)?.answer?.code }
  }
  const [body, sig] = ask.approval_receipt.split('.'), parts = JSON.parse(Buffer.from(body, 'base64url').toString())
  const pack = (v: unknown[]) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const swap = (i: number, v: unknown) => `${pack(parts.map((x: unknown, n: number) => n === i ? v : x))}.${sig}`
  // Signed with this server's own key, for what no card may do.
  const signed = (kind: string, target = parts[3], state = parts[4]) => {
    const b = pack([parts[0], parts[1], kind, target, state, parts[5], randomUUID()])
    return `${b}.${createHmac('sha256', 'tier-3-card-key').update(`clyde-card-approval-v1\n${b}`).digest('base64url')}`
  }
  assert.equal(parts[2], 'access_request_reject')
  for (const [what, receipt] of [['missing', undefined], ['empty', ''], ['made up', 'yes'], ['unsigned', body], ['forged', `${body}.${'A'.repeat(43)}`], ['another kind', swap(2, 'access_group_reject')],
    ['another target', swap(3, randomUUID())], ['another version', swap(4, 'version:9')], ['a later end', swap(5, parts[5] + 9999)], ['a fresh nonce', swap(6, randomUUID())]] as const) await refuses('bad_receipt', raw(receipt), what)
  const g = group(o, 'evals'), r = cleanup.requests[0]
  for (const [kind, target, state] of [['access_request_approve'], ['access_request_yes'], ['access_join_approve', card.joins[0].id, 'version:1'], ['access_group_confirm', g.id, `epoch:${g.revocation_epoch}`], ['access_group_members', g.id, `epoch:${g.revocation_epoch}`],
    ['principal_unblock', 'kj-box', 'policy:0'], ['principal_tags', 'kj-box', 'policy:0'], ['forget_confirm', r.id, 'x'], ['redact_confirm', r.id, 'x'], ['amnestics_revert', '1', 'x'], ['forgotten_restore', randomUUID(), 'x'], ['in_chat_yes', 'on', 'on']]) await refuses('bad_receipt', raw(signed(kind, target, state), REASON), kind)

  const twin = await chat(o), stranger = newOwner('kk'), theirs = await chat(stranger)
  await refuses('bad_receipt', () => twin.press('access', ask), "the person's other app")
  const before = world(stranger)
  await refuses('bad_receipt', () => theirs.press('access', ask), 'another owner')
  assert.equal(world(stranger), before)
  // The same app of two people is one client id. The owner is in the receipt too.
  const both = await chat(stranger, undefined, appToken(stranger, [HOSTED], c.client))
  await refuses('bad_receipt', () => both.press('access', ask), 'another owner in the same app')
  for (const more of [{ topic_tags: ['x'] }, { members: ['principal:kj-box'] }, { role_tags: ['x'] }, { decision: 'yes' }]) await refuses('bad_input', raw(ask.approval_receipt, more), JSON.stringify(more))

  // Used once, it is used. What was refused above used nothing.
  const ok = await c.press('access', ask)
  assert.ok(!ok.error, ok.text)
  await refuses('used', () => c.press('access', ask), 'replayed')
  // A group the person confirmed on the website after the card was drawn, and one confirmed at the version a receipt names.
  await bed.me(o, 'POST', `/me/access/groups/${g.id}/accept`, { expected_epoch: g.revocation_epoch })
  await refuses('stale', () => c.press('access', card.groups[0].reject, REASON))
  await refuses('stale', raw(signed('access_group_reject', g.id, `epoch:${group(o, 'evals').revocation_epoch}`), REASON), 'a confirmed group')
  const forget = cleanup.requests.find((x: Json) => x.kind === 'forget')
  exec(`update memory.cleanup_request set chain_hash = '${'0'.repeat(64)}' where owner_id = '${o.id}' and request_id = '${forget.id}'`)
  await refuses('stale', () => c.press('cleanup', forget.cancel), 'another request under the same id')
})

test('two presses at once make one answer', { skip: SKIP }, async () => {
  const o = newOwner('kl'), c = await chat(o)
  await waiting(c)
  const a = await c.view('access'), f = (await c.view('cleanup')).requests.find((r: Json) => r.kind === 'forget')
  for (const [card, button] of [['access', a.requests[0].reject], ['access', a.joins[0].reject], ['cleanup', f.cancel]] as const) {
    const all = await Promise.all(Array.from({ length: 4 }, () => c.press(card, button)))
    assert.equal(all.filter((r) => !r.error).length, 1, all.map((r) => r.text).join(' | '))
    assert.ok(all.filter((r) => r.error).every((r) => r.code === 'used'), all.map((r) => r.code).join())
  }
  assert.equal(used(o), 3)
})

test('an old receipt is refused, and used nonces go once they have expired', { skip: SKIP }, async () => {
  const o = newOwner('km'), c = await chat(o)
  await waiting(c)
  // The request ends before its button would, so the button ends with it.
  exec(`update memory.access_request set expires_at = now() + interval '3 seconds' where owner_id = '${o.id}'`)
  const ask = (await c.view('access')).requests[0]
  await new Promise((r) => setTimeout(r, 3500))
  const was = world(o), late = await c.press('access', ask.reject)
  assert.deepEqual([late.error, late.code], [true, 'expired'], late.text)
  assert.equal(world(o), was)

  exec(`insert into memory.card_approval_use (owner_id, jti, kind, expires_at) values ('${o.id}', gen_random_uuid(), 'x', now() - interval '2 hours'), ('${o.id}', gen_random_uuid(), 'x', now() + interval '1 hour')`)
  assert.ok(!(await c.press('access', (await c.view('access')).joins[0].reject)).error)
  assert.equal(used(o), 2, 'the expired one is gone, the two that could be replayed stay')
  exec(`insert into memory.card_approval_use (owner_id, jti, kind, expires_at) values ('${o.id}', gen_random_uuid(), 'x', now() - interval '2 hours')`)
  await bed.cron('/redact/sweep?sync=1')
  assert.equal(used(o), 2, 'the sweep takes them for an owner who never presses again')
})

test('the card never says a private title, a note its agent cannot read, or the words of another app\'s erase', { skip: SKIP }, async () => {
  const o = newOwner('kn'), c = await chat(o), made = await waiting(c), secret = `Private pier ${nonce()}`
  const id = await c.save(secret, LONG, { sensitivity: 'private' })
  // No agent can ask about a private note. Its owner can, on the website, and every app's card shows what waits.
  const asked = await bed.me(o, 'POST', '/me/cleanup', { kind: 'forget', ids: [id] })
  assert.equal(asked.status, 200, asked.text)
  const shown = (await c.view('cleanup')).requests.find((r: Json) => r.id === asked.data.id)
  assert.deepEqual(shown.list, [{ title: null, archived: false, private: true }])
  assert.doesNotMatch(JSON.stringify(shown), new RegExp(secret))
  const twin = await chat(o), card = await twin.view('cleanup'), redact = card.requests.find((r: Json) => r.kind === 'redact')
  assert.deepEqual([redact.words, redact.word_count], [null, 1])
  assert.ok(!JSON.stringify(card).includes(made.word))
})

test('Chrome draws the cards this server sends, buttons and all', { skip: SKIP || (findChrome() || process.env.CI ? false : 'no Chrome or Chromium on this computer (set CHROME)') }, async () => {
  const o = newOwner('ko'), c = await chat(o), made = await waiting(c)
  await c.ok('amnestics', { ids: [made.kept], spans: ['at dawn'] })
  bed.coldBatch(o.id, [], '{"id": "half\n')
  // More sessions than a card should list by name.
  for (let i = 0; i < 3; i++) await bed.open(o, { name: `paseo-${randomUUID().replaceAll('-', '')}` })
  await c.ok('access_group', { action: 'propose', name: 'graders', members: ['principal:ko-box'], reason: XSS })
  const quiet = await bed.open(o, { ui: true, name: 'ko-coder' }), asked = metaOf((await quiet.send('access_group', { action: 'request_join', name: 'keepers', reason: 'To help.' })).raw)!
  const dir = mkdtempSync(join(tmpdir(), 'clyde-live-')), file = join(dir, 'host.html')
  try {
    const frames = [{ id: 'coder', card: 'access', html: cardHtml('access'), theme: 'light' as const, result: { content: [], _meta: { 'clyde/card': asked } }, width: 375 }]
    for (const card of ['access', 'cleanup']) frames.push({ id: card, card, html: cardHtml(card), theme: 'light' as const, result: { content: [], _meta: { 'clyde/card': await c.view(card) } }, width: 640 })
    writeFileSync(file, hostPage(frames))
    const { frames: { access, cleanup, coder } } = render(findChrome()!, file, join(dir, 'profile'))
    assert.deepEqual([access.ready, cleanup.ready, access.injected, access.overflow, cleanup.overflow], ['access', 'cleanup', 0, false, false])
    assert.match(access.text, /asks to read 1 locked note[\s\S]*Add to keepers[\s\S]*New group: /)
    assert.match(access.text, /ko-box\s*ko-coder and 3 Paseo sessions/)
    assert.match(cleanup.text, /1 file of older notes can't be read/)
    for (const f of [access, cleanup]) assert.ok(f.buttons.includes('Reject') && !f.buttons.some((b: string) => /approve|confirm/i.test(b)), f.buttons.join())
    assert.match(coder.text, /Ko-coder asks to add to keepers[\s\S]*In Orca, open Clyde's wall and choose Approvals/)
    assert.deepEqual(coder.buttons, ['Open on heyclyde.me'])
    assert.doesNotMatch(access.text + cleanup.text + coder.text, /undefined|NaN|\[object|[0-9a-f]{8}-[0-9a-f]{4}/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
