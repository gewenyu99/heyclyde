/**
 * Tier 3: approvals inside a chat card (approvals.ts). Each press sends what the card sends, card_approval with the button's receipt, over the
 * same /mcp the chat app uses. The first half is who gets a receipt at all: only an app the person signed in to over OAuth whose callbacks are
 * a chat company's own. The second is what a receipt is worth once held: one change, once, to exactly what the person was shown.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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
  memory = await startStorageBed({ MEMORY_REDACT_WORD_BUDGET: '100000' })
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
const HERE = "The person can answer on the card shown with this reply. They don't need to open a website."
const count = (statement: string) => Number(sql(`select count(*)::int as n from ${statement}`)[0].n)
const metaOf = (raw: string) => JSON.parse(raw).result?._meta?.['clyde/card'] as Json | undefined
const contentOf = (raw: string) => JSON.stringify(JSON.parse(raw).result?.content ?? JSON.parse(raw).error)

/** An app the person signed in to, whose sign-in was approved for these callbacks. The test's Auth keeps no table of clients. */
function appToken(o: Owner, callbacks = [HOSTED], client = `client-${nonce()}`) {
  for (const uri of callbacks) exec(`insert into memory.admin_audit (owner_id, action, target, after) values ('${o.id}', 'oauth_approve', 'client:${client}', '{"redirect_uri": "${uri}"}')`)
  return { client, principal: `oauth:${client}`, token: jwt({ sub: o.id, email: o.email, client_id: client, jti: randomUUID() }) }
}
async function chat(o: Owner, name = `chat-${nonce()}`, app = appToken(o)) {
  const s = await bed.open({ id: o.id, token: app.token }, { ui: true, client: 'claude-ai', name })
  return { ...s, ...app, name, ...cardsOf(s) }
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
const used = (o: Owner) => count(`memory.card_approval_use where owner_id = '${o.id}'`)
/** Everything an answer could change. */
const world = (o: Owner) => JSON.stringify(sql(`select
  (select jsonb_agg(to_jsonb(g) order by g.id) from memory.access_group g where owner_id = '${o.id}') as groups,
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
  const word = secretWord(), title = `Harbor lamp ${nonce()}`
  const kept = await s.save(title, `${LONG} The key is ${word} in the spring.`), old = await s.save(`Harbor rope ${nonce()}`, LONG)
  await s.ok('access_group', { action: 'propose', name: 'evals', members: [`principal:${s.principal}`], reason: 'Graders only.' })
  const forget = await s.ok('forget', { ids: [old], reason_code: 'outdated' }), redact = await s.ok('redact', { mode: 'spans', ids: [kept], spans: [word], reason_code: 'secret' })
  return { word, title, kept, old, forget, redact }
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
    const r = await s.send(tool, { card: 'access', approval_receipt: seen.save.approval_receipt })
    assert.match(r.text, new RegExp(`Unknown tool.*${tool}`))
    assert.doesNotMatch(r.raw, /_meta/)
  }
  assert.equal(world(o), was)
})

test("a computer's token gets no receipt and may use none, whatever client it says it is", { skip: SKIP }, async () => {
  const o = newOwner('kb'), c = await chat(o)
  await waiting(c)
  const access = await c.view('access'), cleanup = await c.view('cleanup')
  assert.ok(access.can_answer && access.groups[0].save.approval_receipt, 'the signed-in chat app has the buttons')
  for (const client of ['claude-ai', 'chatgpt', 'openai-mcp', 'claude-code']) {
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
    for (const [card, button] of [['access', access.groups[0].save], ['access', access.groups[0].remove], ['cleanup', cleanup.requests[0].confirm]] as const) {
      const r = await s.send('card_approval', { card, approval_receipt: button.approval_receipt, permanent: true })
      assert.ok(r.error && /This connection can't answer for the person/.test(r.text), r.text)
      assert.doesNotMatch(r.raw, /approval_receipt/)
    }
    assert.ok((await s.send('card_view', { card: 'access' })).error)
    assert.equal(world(o), was, client)
  }
})

test('the runtime token gets no receipt and may use none', { skip: SKIP }, async () => {
  const s = await bed.open({ id: '', token: memory.runtimeToken }, { ui: true, client: 'claude-ai' })
  const r = await s.send('access_group', { action: 'list' })
  assert.doesNotMatch(r.raw, /approval_receipt/)
  const o = newOwner('kr'), c = await chat(o)
  await waiting(c)
  const button = (await c.view('access')).groups[0].save, was = world(o)
  assert.ok((await s.send('card_approval', { card: 'access', approval_receipt: button.approval_receipt })).error)
  assert.equal(world(o), was)
})

test('an app that signs in to this computer, one nobody knows the callbacks of, and one the person blocked get no receipt', { skip: SKIP }, async () => {
  const o = newOwner('kc'), c = await chat(o)
  await waiting(c)
  const button = (await c.view('access')).groups[0].save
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

test("a call with no session gets no receipt and may use none, whatever the app's newest chat draws", { skip: SKIP }, async () => {
  const o = newOwner('ks'), c = await chat(o)
  await waiting(c)
  const button = (await c.view('access')).groups[0].save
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
  const r = await c.press('access', button)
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
  const pressed = await Promise.all([c.press('access', access.groups[0].save), c.press('access', access.people.find((p: Json) => p.name === 'kt-box').block), c.press('cleanup', forget.confirm)])
  await blocking.done
  assert.equal(count(`memory.principal_policy where owner_id = '${o.id}' and principal = '${c.principal}' and quarantined_at is not null`), 1)
  for (const r of pressed) assert.ok(r.error && /can't answer for the person/.test(r.text) && !/approval_receipt/.test(r.raw), r.raw)
  assert.equal(facts(), was)

  // An app that blocks itself gets no more buttons with the answer.
  const other = await chat(o), me = (await other.view('access')).people.find((p: Json) => p.this_app), r = await other.press('access', me.block)
  assert.ok(!r.error, r.text)
  assert.deepEqual([r.card!.can_answer, r.card!.answer.ok], [false, true])
  assert.doesNotMatch(r.raw, /approval_receipt/)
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
  const button = (await c.view('access')).groups[0].save
  const bare = await startSibling(memory, { SUPABASE_SERVICE_ROLE_KEY: '', MEMORY_CARD_APPROVAL_SECRET: '' })
  try {
    const other = bedOf({ ...memory, url: bare.url }), s = await other.open({ id: o.id, token: app.token }, { ui: true, client: 'claude-ai' }), was = world(o)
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
  const button = (await c.view('access')).groups[0].save, r = await c.press('access', button)
  assert.ok(!r.raw.includes(button.approval_receipt))
})

// ----------------------------------------------------------------------------------------------------- what a press does
test('access groups from proposal to deleted, all on the card, audited as the card', { skip: SKIP }, async () => {
  const o = newOwner('kf'), c = await chat(o)
  await c.ok('access_group', { action: 'propose', name: 'evals', members: [`principal:${c.principal}`], reason: 'Graders only.' })
  let g = (await c.view('access')).groups[0]
  assert.deepEqual([g.name, g.waiting, g.can_approve, g.save.kind], ['evals', true, true, 'access_group_confirm'])
  let r = await c.press('access', g.save)
  assert.ok(!r.error, r.text)
  assert.equal(group(o, 'evals').decided_by, 'human')
  g = r.card!.groups[0]
  assert.deepEqual([g.waiting, g.save.kind], [false, 'access_group_members'], 'the reply is the card as it is now')

  r = await c.press('access', g.save, { members: [`principal:${c.principal}`, 'principal:kf-box'] })
  assert.ok(!r.error, r.text)
  assert.deepEqual(group(o, 'evals').members, [`principal:${c.principal}`, 'principal:kf-box'])

  g = r.card!.groups[0]
  const early = await c.press('access', g.remove)
  assert.deepEqual([early.error, early.code], [true, 'needs_second_press'])
  assert.equal(group(o, 'evals').deleted_at, null)
  r = await c.press('access', g.remove, { permanent: true })
  assert.ok(!r.error, r.text)
  assert.notEqual(group(o, 'evals').deleted_at, null)
  assert.deepEqual(r.card!.groups, [])
  const audit = sql(`select actor, action, reason from memory.grant_audit where owner_id = '${o.id}' and action in ('accept', 'members', 'delete') order by created_at`)
  assert.deepEqual(audit.map((a) => [a.actor, a.action]), [['card', 'accept'], ['card', 'members'], ['card', 'delete']])
  assert.ok(audit.every((a) => a.reason === `Answered on a card in ${c.principal}`), JSON.stringify(audit))
  assert.equal(used(o), 3, 'the press that was refused used nothing up')
})

test('blocking a computer and its group tags, on the card', { skip: SKIP }, async () => {
  const o = newOwner('kg'), c = await chat(o)
  const person = async () => (await c.view('access')).people.find((p: Json) => p.name === 'kg-box')
  assert.ok(!(await c.press('access', (await person()).block)).error)
  assert.equal((await person()).blocked, true)
  assert.ok(!(await c.press('access', (await person()).block)).error, 'the same button unblocks it now')
  assert.equal((await person()).blocked, false)
  assert.ok(!(await c.press('access', (await person()).save_tags, { role_tags: ['graders'] })).error)
  assert.deepEqual((await person()).tags, ['graders'])
  assert.deepEqual(sql(`select distinct actor from memory.grant_audit where owner_id = '${o.id}'`), [{ actor: 'card' }])
})

test('forget, erase, revert and restore, all on the card, audited as the card', { skip: SKIP }, async () => {
  const o = newOwner('kh'), c = await chat(o), made = await waiting(c)
  const find = (card: Json, kind: string) => card.requests.find((r: Json) => r.kind === kind)
  let card = await c.view('cleanup')
  assert.deepEqual(find(card, 'redact').words, [made.word], 'the app that asked sees the words')
  let r = await c.press('cleanup', find(card, 'forget').confirm)
  assert.ok(!r.error, r.text)
  assert.match((await c.send('get_entry', { id: made.old })).text, /^No entry/)
  assert.equal(r.card!.forgotten.length, 1)
  r = await c.press('cleanup', r.card!.forgotten[0].restore)
  assert.ok(!r.error, r.text)
  assert.doesNotMatch((await c.send('get_entry', { id: made.old })).text, /^No entry/)

  const early = await c.press('cleanup', find(card, 'redact').confirm)
  assert.deepEqual([early.error, early.code], [true, 'needs_second_press'])
  assert.ok(sql(`select body from memory.entry where owner_id = '${o.id}' and id = '${made.kept}'`)[0].body.includes(made.word))
  r = await c.press('cleanup', find(await c.view('cleanup'), 'redact').confirm, { permanent: true })
  assert.ok(!r.error, r.text)
  assert.ok(!sql(`select body from memory.entry where owner_id = '${o.id}' and id = '${made.kept}'`)[0].body.includes(made.word))
  assert.ok(!r.raw.includes(made.word))
  const job = sql(`select job_id from memory.redact_job where owner_id = '${o.id}'`)[0].job_id
  assert.equal(await bed.sweepUntil(o, job, ['completed', 'needs_attention']), 'completed')

  r = await c.ok('amnestics', { ids: [made.kept], spans: ['at dawn'] }) as typeof r
  assert.equal(r.card!.masks.length, 1)
  assert.doesNotMatch(JSON.stringify(r.card), /at dawn/, 'the card counts the hidden words, it never says them')
  r = await c.press('cleanup', r.card!.masks[0].revert)
  assert.ok(!r.error, r.text)
  assert.match((await c.ok('get_entry', { id: made.kept })).text, /at dawn/)

  const again = await c.ok('forget', { ids: [made.old] })
  r = await c.press('cleanup', find(again.card!, 'forget').cancel)
  assert.ok(!r.error, r.text)
  assert.deepEqual(r.card!.requests, [])
  assert.doesNotMatch((await c.send('get_entry', { id: made.old })).text, /^No entry/)
  const audit = sql(`select actor, action, after->>'app' as app from memory.admin_audit where owner_id = '${o.id}' and action <> 'oauth_approve' and actor = 'card' order by id`)
  assert.deepEqual(audit.map((a) => a.action), ['forget', 'forget_restore', 'redact', 'amnestics_revert', 'forget_cancel'], JSON.stringify(audit))
  assert.ok(audit.every((a) => a.app === c.principal), JSON.stringify(audit))
})

test("batches of the archive that can't be read are resolved on the card, after a second press", { skip: SKIP }, async () => {
  const o = newOwner('ki'), c = await chat(o), broken = bed.coldBatch(o.id, [], '{"id": "half\n')
  const { archive } = await c.view('cleanup')
  assert.equal(archive.lost, 1)
  assert.equal((await c.press('cleanup', archive.remove)).code, 'needs_second_press')
  assert.equal(count(`memory.blob where owner_id = '${o.id}' and sha256 = '${broken}'`), 1)
  const r = await c.press('cleanup', archive.remove, { permanent: true })
  assert.ok(!r.error, r.text)
  assert.equal(r.card!.archive, null)
})

// ----------------------------------------------------------------------------------------------------- what a receipt isn't good for
test('missing, forged, tampered, used, stale, expired, another app\'s and another owner\'s receipts change nothing', { skip: SKIP }, async () => {
  const o = newOwner('kj'), c = await chat(o), made = await waiting(c)
  const card = await c.view('access'), g = card.groups[0], cleanup = await c.view('cleanup')
  const refuses = async (code: string, act: () => Promise<{ error: boolean; code?: string; text: string }>, what = code) => {
    const was = world(o), r = await act()
    assert.deepEqual([r.error, r.code], [true, code], `${what}: ${r.text}`)
    assert.equal(world(o), was, what)
  }
  const raw = (approval_receipt: unknown, more: Json = {}) => async () => {
    const r = await c.send('card_approval', { card: 'access', ...(approval_receipt === undefined ? {} : { approval_receipt }), ...more })
    return { ...r, code: metaOf(r.raw)?.answer?.code }
  }
  const [body, sig] = g.save.approval_receipt.split('.'), parts = JSON.parse(Buffer.from(body, 'base64url').toString())
  const swap = (i: number, v: unknown) => `${Buffer.from(JSON.stringify(parts.map((x: unknown, n: number) => n === i ? v : x))).toString('base64url')}.${sig}`
  assert.equal(parts[2], 'access_group_confirm')
  for (const [what, receipt] of [['missing', undefined], ['empty', ''], ['made up', 'yes'], ['unsigned', body], ['forged', `${body}.${'A'.repeat(43)}`], ['another kind', swap(2, 'access_group_delete')],
    ['another target', swap(3, randomUUID())], ['another version', swap(4, 'epoch:9')], ['a later end', swap(5, parts[5] + 9999)], ['a fresh nonce', swap(6, randomUUID())]] as const) await refuses('bad_receipt', raw(receipt), what)

  const twin = await chat(o), stranger = newOwner('kk'), theirs = await chat(stranger)
  await refuses('bad_receipt', () => twin.press('access', g.save), "the person's other app")
  const before = world(stranger)
  await refuses('bad_receipt', () => theirs.press('access', g.save), 'another owner')
  await refuses('bad_receipt', () => theirs.press('cleanup', cleanup.requests[0].confirm, { permanent: true }), 'another owner, for good')
  assert.equal(world(stranger), before)

  // The same app of two people is one client id. The owner is in the receipt too.
  const both = await chat(stranger, undefined, appToken(stranger, [HOSTED], c.client))
  await refuses('bad_receipt', () => both.press('access', g.save), 'another owner in the same app')

  // Only what this kind takes, and only selectors the person was offered.
  await refuses('bad_input', raw(g.save.approval_receipt, { topic_tags: ['x'] }), 'a field no button sends')
  await refuses('bad_input', raw(card.people[0].block.approval_receipt, { role_tags: ['x'] }), 'a field of another button')
  for (const m of ['agent:kj', 'type:grader', 'harness:claude-code', 'prefix:kj', 'principal:nobody-here', 'device:999999', 'role:unheard-of', 'everyone', 7]) await refuses('refused', raw(g.save.approval_receipt, { members: [m] }), String(m))

  // Used once, it is used. What was refused above used nothing.
  const ok = await c.press('access', g.save)
  assert.ok(!ok.error, ok.text)
  await refuses('used', () => c.press('access', g.save), 'replayed')
  // The other button of the old card names the version before the approval.
  await refuses('stale', () => c.press('access', g.remove, { permanent: true }))

  const forget = cleanup.requests.find((r: Json) => r.kind === 'forget')
  const redact = cleanup.requests.find((r: Json) => r.kind === 'redact')
  // The notes themselves change after the card was drawn. Confirming hashes them as they are now, whatever the request's row says.
  exec(`update memory.entry set body = body || ' And at dusk.' where owner_id = '${o.id}' and id in ('${made.old}', '${made.kept}')`)
  await refuses('stale', () => c.press('cleanup', forget.confirm), 'a note to forget changed')
  await refuses('stale', () => c.press('cleanup', redact.confirm, { permanent: true }), 'a note to erase from changed')
  exec(`update memory.cleanup_request set chain_hash = '${'0'.repeat(64)}' where owner_id = '${o.id}' and request_id = '${forget.id}'`)
  await refuses('stale', () => c.press('cleanup', forget.cancel), 'another request under the same id')
})

test('a revert, a restore and a retry count only for what the card showed', { skip: SKIP }, async () => {
  const o = newOwner('ku'), c = await chat(o), made = await waiting(c), second = await c.save(`Harbor buoy ${nonce()}`, LONG)
  const stale = async (what: string, button: Button) => {
    const was = world(o), r = await c.press('cleanup', button)
    assert.deepEqual([r.error, r.code], [true, 'stale'], `${what}: ${r.text}`)
    assert.equal(world(o), was, what)
    return r.card!
  }
  const works = async (what: string, button: Button) => { const r = await c.press('cleanup', button); assert.ok(!r.error, `${what}: ${r.text}`) }

  // A mask whose words are others now, as after an erase that took some of them.
  await c.ok('amnestics', { ids: [made.kept], spans: ['at dawn', 'harbor crew'] })
  const mask = (await c.view('cleanup')).masks[0]
  exec(`update memory.amnestic_mask set spans = '["at dawn"]' where owner_id = '${o.id}' and reverted_at is null`)
  await works('revert', (await stale('revert', mask.revert)).masks[0].revert)

  // Two notes forgotten together, one of which came back meanwhile.
  await c.press('cleanup', (await c.ok('forget', { ids: [made.old, second] })).card!.requests.find((r: Json) => r.kind === 'forget' && r.notes === 2).confirm)
  const gone = (await c.view('cleanup')).forgotten[0]
  assert.equal(gone.notes, 2)
  exec(`update memory.forgotten_entry set restored_at = now() where owner_id = '${o.id}' and entry_id = '${second}'`)
  await works('restore', (await stale('restore', gone.restore)).forgotten[0].restore)

  // An erase that stopped, and that the sweep has moved on since.
  await c.press('cleanup', (await c.view('cleanup')).requests.find((r: Json) => r.kind === 'redact').confirm, { permanent: true })
  exec(`update memory.redact_job set state = 'needs_attention', last_error = 'It stopped.' where owner_id = '${o.id}'`)
  const job = (await c.view('cleanup')).jobs[0]
  exec(`update memory.redact_job set step_version = step_version + 1 where owner_id = '${o.id}'`)
  await works('retry', (await stale('retry', job.retry)).jobs[0].retry)
})

test('two presses at once make one change', { skip: SKIP }, async () => {
  const o = newOwner('kl'), c = await chat(o)
  await waiting(c)
  const g = (await c.view('access')).groups[0], f = (await c.view('cleanup')).requests.find((r: Json) => r.kind === 'forget')
  for (const [card, button] of [['access', g.save], ['cleanup', f.confirm]] as const) {
    const all = await Promise.all(Array.from({ length: 4 }, () => c.press(card, button)))
    assert.equal(all.filter((r) => !r.error).length, 1, all.map((r) => r.text).join(' | '))
    assert.ok(all.filter((r) => r.error).every((r) => r.code === 'used'), all.map((r) => r.code).join())
  }
  assert.equal(used(o), 2)
})

test('an old receipt is refused, and used nonces go once they have expired', { skip: SKIP }, async () => {
  const o = newOwner('km'), c = await chat(o)
  await waiting(c)
  // The request ends before its button would, so the button ends with it.
  exec(`update memory.cleanup_request set expires_at = now() + interval '3 seconds' where owner_id = '${o.id}'`)
  const f = (await c.view('cleanup')).requests.find((r: Json) => r.kind === 'forget')
  await new Promise((r) => setTimeout(r, 3500))
  const was = world(o), late = await c.press('cleanup', f.confirm)
  assert.deepEqual([late.error, late.code], [true, 'expired'], late.text)
  assert.equal(world(o), was)

  exec(`insert into memory.card_approval_use (owner_id, jti, kind, expires_at) values ('${o.id}', gen_random_uuid(), 'x', now() - interval '2 hours'), ('${o.id}', gen_random_uuid(), 'x', now() + interval '1 hour')`)
  assert.ok(!(await c.press('access', (await c.view('access')).groups[0].save)).error)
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
  const dir = mkdtempSync(join(tmpdir(), 'clyde-live-')), file = join(dir, 'host.html')
  try {
    const frames = []
    for (const card of ['access', 'cleanup']) frames.push({ id: card, card, html: cardHtml(card), theme: 'light' as const, result: { content: [], _meta: { 'clyde/card': await c.view(card) } }, width: 640 })
    writeFileSync(file, hostPage(frames))
    const { frames: { access, cleanup } } = render(findChrome()!, file, join(dir, 'profile'))
    assert.deepEqual([access.ready, cleanup.ready, access.injected, access.overflow, cleanup.overflow], ['access', 'cleanup', 0, false, false])
    assert.match(access.text, /evals[\s\S]*Paused until you approve\. Its agents can't read these notes yet\./)
    assert.match(access.text, /ko-box\s*3 Paseo sessions/)
    for (const b of ['Approve group', 'Edit members', 'Delete group']) assert.ok(access.buttons.includes(b), `${b}: ${access.buttons}`)
    assert.match(cleanup.text, /1 archived batch can't be read/)
    for (const b of ["Delete what can't be read", 'Reject']) assert.ok(cleanup.buttons.includes(b), `${b}: ${cleanup.buttons}`)
    assert.doesNotMatch(access.text + cleanup.text, /undefined|NaN|\[object/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
