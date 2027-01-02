/**
 * Tier 3: the setting owner_only, which leaves only the owner's account working (memory/BILLING.md). Two real memory functions
 * share one database, as two running servers do, behind the Worker's proxy secret, with a fake Supabase Auth and Turnstile.
 * The switch is flipped while both run, and each is asked again 61 seconds later, since a server keeps a setting for a minute.
 *
 * The tests run in order and tell one story: everyone works, the switch goes on, only the owner works, it goes off, everyone works.
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { request, type Response } from '../../src/request.ts'
import { cookiePair, extractAllow, jwt, startedSignIn, submitAllow } from './auth.ts'
import { bearer, nonce } from './bed.ts'
import { setSetting, sha } from './billing.ts'
import { runInstaller, serveDoor, startDoor } from './door.ts'
import { exec, seatsForAll, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'

const CHECK = 'Clyde is closed for a check right now. Nothing you saved is lost. Try again later.'
const ON = "insert into memory.setting (name, value) values ('owner_only', 'on') on conflict (name) do update set value = 'on' returning name, value;"
const OFF = "update memory.setting set value = 'off' where name = 'owner_only' returning name, value;"
const PROXY = `proxy-${nonce()}`, BACKUP = `backup-${nonce()}`, INVITE = `check-${nonce()}`
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'

/** The id the fake Supabase Auth gives an address. */
function uid(email: string) {
  const h = createHash('sha256').update(email).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

type Person = { name: string; email: string; id: string; device: string; app: string; own: string; secret: string; note: string; blob: string }
function person(name: string): Person {
  const email = `${name}-${nonce()}@example.com`, id = uid(email)
  return {
    name, email, id, device: `device-${nonce()}${nonce()}`,
    app: jwt({ sub: id, email, client_id: `app-${name}`, jti: randomUUID() }), own: jwt({ sub: id, email, jti: randomUUID() }),
    secret: `marker${name}${nonce().replace(/\d/g, 'x')}`, note: '', blob: '',
  }
}
const owner = person('owner'), free = person('free'), partner = person('partner'), reviewer = person('reviewer'), stranger = person('stranger')
/** Everyone with an account but the owner. */
const others = [free, partner, reviewer]
const everyone = [owner, ...others]

let memory: RealMemory, sibling: Awaited<ReturnType<typeof startSibling>>
let servers: { name: string; url: string }[] = []

let ip = 0
/** Through the Worker, from an address of its own. */
const proxied = () => ({ 'x-memory-proxy': PROXY, 'cf-ipcountry': 'US', 'x-memory-client': `198.18.${++ip >> 8}.${ip & 255}` })
const call = (url: string, method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) =>
  request(method, `${url}${path}`, { headers: { ...proxied(), ...(token ? bearer(token) : {}), ...headers }, body, timeoutMs: 60_000 })
const rpc = (id: number, name: string, args: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
const recall = (p: Person, id = 1) => rpc(id, 'recall', { query: p.secret })
const calls = (path: string) => memory.auth.calls.filter((c) => c.path === path || c.path.endsWith(path)).length
const otps = () => calls('/auth/v1/otp')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const noLimits = () => sql('delete from memory.signup_attempt')

/** Refused for the check: a 503 with the message and when to come back, never a 401, and nothing of anyone's in it. */
function refused(r: Response, what: string) {
  assert.equal(r.status, 503, `${what}: ${r.status} ${r.text.slice(0, 300)}`)
  assert.ok(r.text.includes(CHECK), `${what}: ${r.text.slice(0, 300)}`)
  assert.equal(r.headers['retry-after'], '300', what)
  for (const p of [...everyone, stranger]) assert.ok(!r.text.includes(p.secret), `${what}: holds ${p.name}'s note`)
}
function refusedJson(r: Response, what: string) {
  refused(r, what)
  assert.equal(JSON.parse(r.text).error, CHECK, what)
}
/** A sign-in page refused for the check. The Worker draws it from its state, and only error prints the server's own words. */
function refusedPage(r: Response, what: string) {
  refused(r, what)
  assert.equal(JSON.parse(r.text).state, 'error', what)
}

/** Every door an account's own credential opens that changes nothing, by which credential. */
const readDoors = (p: Person): [string, string, string, string, unknown?][] => [
  ['mcp by computer', 'POST', '/mcp', p.device, recall(p)],
  ['mcp by app', 'POST', '/mcp', p.app, recall(p)],
  ['mcp batch by computer', 'POST', '/mcp', p.device, [recall(p, 1), recall(p, 2)]],
  ['mcp batch by app', 'POST', '/mcp', p.app, [recall(p, 1), recall(p, 2)]],
  ['read a note by computer', 'GET', `/entries/${p.note}`, p.device],
  ['read a note by app', 'GET', `/entries/${p.note}`, p.app],
  ['recall by computer', 'POST', '/recall', p.device, { query: p.secret }],
  ['recall by app', 'POST', '/recall', p.app, { query: p.secret }],
  ['file by computer', 'GET', `/blobs/${p.blob}`, p.device],
  ['hook SessionStart', 'POST', '/hooks/SessionStart?agent=claude', p.device, { session_id: 's' }],
  ['hook UserPromptSubmit', 'POST', '/hooks/UserPromptSubmit?agent=claude', p.device, { session_id: 's', prompt: 'hello' }],
  ['messages', 'GET', '/messages/claude', p.device],
  ...['entries', `entries/${p.note}`, 'graph', 'agents', 'devices', 'quests', 'apps', 'usage', 'onboarding', 'messages/needs-human', 'cleanup'].map((x) =>
    [`/me/${x}`, 'GET', `/me/${x}`, p.own] as [string, string, string, string]),
  ['the graph map', 'GET', '/me/graph?view=map', p.own],
  ['export', 'GET', '/me/export', p.own],
]
/** The ones that write or delete. Only for people who should be refused. */
const writeDoors = (p: Person): typeof readDoors extends (p: Person) => infer R ? R : never => [
  ['write by MCP', 'POST', '/mcp', p.device, rpc(1, 'remember', { pattern: 'observations', title: 'No', body: 'No', evidence: 'No' })],
  ['batch opened with initialize', 'POST', '/mcp', p.app, [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, recall(p, 2)]],
  ['write a note', 'POST', '/entries', p.device, { pattern: 'observations', title: 'No', body: 'No', evidence: 'No' }],
  ['connect a computer', 'POST', '/devices/claim', p.own, { name: `box-${nonce()}` }],
  ['redeem an invite', 'POST', '/me/invite/redeem', p.own, { code: INVITE }],
  ['ask for a cleanup', 'POST', '/me/cleanup', p.own, { kind: 'redact', mode: 'entry', ids: [p.note] }],
  ['delete a note', 'DELETE', `/me/entries/${p.note}`, p.own],
  ['/me', 'GET', '/me', p.own],
  ['delete the account', 'DELETE', '/me', p.own],
]

/** Every reading door answers this person, on this server, with their own notes. */
async function works(url: string, p: Person, on: string) {
  for (const [what, method, path, token, body] of readDoors(p)) {
    const r = await call(url, method, path, token, body)
    assert.equal(r.status, 200, `${on}, ${p.name}, ${what}: ${r.status} ${r.text.slice(0, 300)}`)
    assert.ok(!r.text.includes('closed for a check'), `${on}, ${p.name}, ${what}`)
    if (/^(mcp|read a note|recall|export|file)/.test(what)) assert.ok(r.text.includes(p.secret), `${on}, ${p.name}, ${what}: ${r.text.slice(0, 300)}`)
    if (what.startsWith('mcp batch')) assert.equal(JSON.parse(r.text).length, 2, what)
  }
}

/** Everything that must come through untouched, as rows and as what they hold. The owner's own notes and computers may grow. */
const NOT_OWNER = `owner_id is distinct from '${owner.id}'`
const snapshot = () => sql(`select
  (select count(*)::int from memory.account) as accounts, (select count(*)::int from memory.account where free_slot) as seats,
  (select count(*)::int from memory.free_seat) as free_seats, (select count(*)::int from memory.entitlement) as entitlements,
  (select count(*)::int from memory.invite) as invites, (select count(*)::int from memory.invite_redemption) as redemptions,
  (select count(*)::int from memory.allowed_email) as allowlist, (select count(*)::int from memory.deleted_account) as deleted,
  (select count(*)::int from memory.device where ${NOT_OWNER}) as devices, (select count(*)::int from memory.entry where ${NOT_OWNER}) as entries,
  (select count(*)::int from memory.link where ${NOT_OWNER}) as links, (select count(*)::int from memory.blob where ${NOT_OWNER}) as blobs,
  (select md5(string_agg(concat_ws('|', owner_id, email, email_confirmed, free_slot, oauth_apps), ',' order by owner_id)) from memory.account where ${NOT_OWNER}) as account_rows,
  (select md5(string_agg(e::text, ',' order by owner_id)) from memory.entitlement e) as entitlement_rows,
  (select md5(string_agg(i::text, ',' order by code)) from memory.invite i) as invite_rows,
  (select md5(string_agg(concat_ws('|', owner_id, name, token_sha256, revoked_at), ',' order by token_sha256)) from memory.device where ${NOT_OWNER}) as device_rows,
  (select md5(string_agg(concat_ws('|', owner_id, id, title, body), ',' order by owner_id, id)) from memory.entry where ${NOT_OWNER}) as entry_rows`)[0]

type Allow = { p: Person; url: string; id: string; page: Response; code: string }
/** Signs in by an emailed link on this server, up to the page with Allow on it. */
async function allowPage(url: string, p: Person): Promise<Allow> {
  const id = `auth-${nonce()}`, started = await startedSignIn(id, `verifier-${nonce()}`)
  memory.auth.signIns[`code-${id}`] = p.email
  memory.auth.authorizations[id] = { redirect_uri: CALLBACK, client: { id: `client-${nonce()}`, name: 'App' } }
  exec(started.row)
  const page = await call(url, 'GET', `/oauth/approve?authorization_id=${id}&code=code-${id}`, '', undefined, { accept: 'application/json' })
  return { p, url, id, page, code: started.code }
}
const press = (a: Allow) => submitAllow(a.url, a.page, a.id, { code: a.code, headers: { ...proxied(), accept: 'application/json' } })
const consent = (url: string, form: Record<string, string>, id = `auth-${nonce()}`) =>
  request('POST', `${url}/oauth/consent?authorization_id=${id}`, {
    headers: { ...proxied(), accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), timeoutMs: 30_000,
  })
/** Google or GitHub, from the button to where the provider sends the browser back. */
async function social(url: string, p: Person, provider: string) {
  const id = `auth-${nonce()}`, code = `code-${id}`
  memory.auth.signIns[code] = p.email
  memory.auth.providers[code] = provider
  memory.auth.authorizations[id] = { redirect_uri: CALLBACK, client: { id: `client-${nonce()}`, name: 'App' } }
  const go = await call(url, 'GET', `/oauth/provider?authorization_id=${id}&provider=${provider}`)
  assert.equal(go.status, 302, go.text)
  const bind = new URL(String(new URL(String(go.headers.location)).searchParams.get('redirect_to'))).searchParams.get('bind')
  const cookie = `${cookiePair(go.headers, '__Host-clyde_oauth')}; ${cookiePair(go.headers, '__Host-clyde_start')}`
  const page = await call(url, 'GET', `/oauth/approve?authorization_id=${id}&direct=1&bind=${bind}&code=${code}`, '', undefined, { accept: 'application/json', cookie })
  return { id, page, cookie }
}

let was: Record<string, any>
let allows: Allow[] = []

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({ MEMORY_OAUTH_PROVIDERS: 'google,github' })
  // The owner's id is the one the fake Supabase Auth gives their address, so every way of signing in reaches the same account.
  exec(`delete from memory.account; delete from memory.allowed_email;
    update memory.setting set value = '${owner.id}' where name = 'owner_id';
    insert into memory.allowed_email (email, plan) values ('${owner.email}', 'owner'), ('${reviewer.email}', 'owner'), ('${partner.email}', 'partner');
    insert into memory.invite (code, plan, label, max_uses) values ('${INVITE}', 'partner', 'Secret label', 1);
    update memory.plan set recalls_month = 100000, remembers_month = 100000, burst_calls = null, artifacts = true, blob_bytes_total = 1000000, egress_bytes_month = 1000000 where id = 'free';`)
  setSetting('open_signup', 'on')
  setSetting('proxy_secret_sha256', sha(PROXY))
  setSetting('backup_token_sha256', sha(BACKUP))
  setSetting('reviewer_owner_id', reviewer.id)
  seatsForAll()
  exec(everyone.map((p) => `insert into memory.account (owner_id, email, email_confirmed) values ('${p.id}', '${p.email}', true);
    insert into memory.device (name, token_sha256, owner_id) values ('box-${p.name}', '${sha(p.device)}', '${p.id}');`).join('\n'))
  sibling = await startSibling(memory)
  servers = [{ name: 'server 1', url: memory.url }, { name: 'server 2', url: sibling.url }]
  for (const p of everyone) {
    memory.auth.passwords[p.email] = `pw-${p.name}`
    assert.equal((await call(memory.url, 'GET', '/me/entries', p.own)).status, 200, p.name)
    const text = `A file of ${p.secret}.`
    const r = await call(memory.url, 'POST', '/mcp', p.device, rpc(1, 'remember', {
      pattern: 'observations', title: `About ${p.secret}`, body: `This is ${p.secret}.`, evidence: 'The test wrote it.', artifacts: [{ name: 'a.txt', kind: 'document', text }],
    }))
    p.note = /Remembered (\S+)\./.exec(r.text)?.[1] ?? ''
    assert.ok(p.note, `${p.name}: ${r.text}`)
    p.blob = createHash('sha256').update(text).digest('hex')
  }
})

after(async () => {
  await sibling?.close()
  await memory?.close()
})

test('memory/BILLING.md has both statements', () => {
  const doc = readFileSync(join(repoRoot(), 'memory', 'BILLING.md'), 'utf8')
  assert.ok(doc.includes(ON), 'on')
  assert.ok(doc.includes(OFF), 'off')
})

test('off: everyone works on both servers', { skip: SKIP }, async () => {
  assert.deepEqual(sql(`select plan, state from memory.entitlement where owner_id = '${reviewer.id}'`), [{ plan: 'owner', state: 'comp' }], 'the reviewer is on plan owner')
  assert.deepEqual(sql(`select plan, state from memory.entitlement where owner_id = '${partner.id}'`), [{ plan: 'partner', state: 'comp' }])
  for (const s of servers) for (const p of everyone) await works(s.url, p, `${s.name} before`)
  for (const s of servers) {
    const info = await call(s.url, 'GET', `/invite/info?code=${INVITE}`)
    assert.equal(info.status, 200, info.text)
    assert.equal(JSON.parse(info.text).label, 'Secret label')
    for (const p of everyone) {
      const a = await allowPage(s.url, p)
      assert.equal(JSON.parse(a.page.text).state, 'confirm_allow', a.page.text)
      allows.push(a)
    }
  }
})

const late = everyone.map((p) => ({ p, app: jwt({ sub: p.id, email: p.email, client_id: `app-${p.name}`, jti: randomUUID() }), own: jwt({ sub: p.id, email: p.email, jti: randomUUID() }) }))

test('on: the running servers close within a minute, sign-ins they had just checked included', { skip: SKIP, timeout: 240_000 }, async () => {
  // Every server reads the setting again just before the switch, so each keeps its old answer for the longest it can.
  await sleep(61_000)
  for (const s of servers) assert.equal((await call(s.url, 'GET', '/me/entries', free.own)).status, 200)
  was = snapshot()
  assert.deepEqual(sql(ON), [{ name: 'owner_only', value: 'on' }])
  const at = Date.now()
  await sleep(30_000)
  // New sign-ins, checked while the servers still hold the old setting. Their answers are kept for a minute, past the 61 seconds.
  for (const s of servers) {
    for (const { p, app, own } of late) {
      assert.equal((await call(s.url, 'POST', '/mcp', app, recall(p))).status, 200, `${s.name}, ${p.name}`)
      assert.equal((await call(s.url, 'GET', '/me/entries', own)).status, 200, `${s.name}, ${p.name}`)
    }
  }
  await sleep(at + 61_000 - Date.now())
  const asked = calls('/auth/v1/user')
  for (const s of servers) {
    for (const { p, app, own } of late) {
      const mcp = await call(s.url, 'POST', '/mcp', app, recall(p)), me = await call(s.url, 'GET', '/me/export', own)
      if (p === owner) assert.deepEqual([mcp.status, me.status], [200, 200], `${s.name}, the owner`)
      else for (const r of [mcp, me]) refusedJson(r, `${s.name}, ${p.name}, a kept sign-in`)
    }
  }
  assert.ok(Date.now() - at < 88_000, 'asked while the answers were kept')
  assert.equal(calls('/auth/v1/user'), asked, 'every one of them was a kept answer')
})

test('on: every door refuses a free person, a partner and the reviewer, on both servers', { skip: SKIP }, async () => {
  for (const s of servers) {
    for (const p of others) for (const [what, method, path, token, body] of [...readDoors(p), ...writeDoors(p)]) {
      refusedJson(await call(s.url, method, path, token, body), `${s.name}, ${p.name}, ${what}`)
    }
    // An app still connects, so it can show the message, and no session is kept for it.
    const sessions = () => sql('select count(*)::int as n from memory.mcp_client')[0].n, n = sessions()
    const init = await call(s.url, 'POST', '/mcp', free.app, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-ai' } } })
    assert.equal(init.status, 200, init.text)
    assert.equal(sessions(), n, 'no session')
  }
})

test('on: a new person is refused with no account, and so is a credential with no user id', { skip: SKIP }, async () => {
  const nobody = { email: `nobody-${nonce()}@example.com` }
  for (const s of servers) {
    refusedJson(await call(s.url, 'POST', '/mcp', stranger.app, recall(stranger)), `${s.name}, stranger, mcp`)
    refusedJson(await call(s.url, 'GET', '/me', stranger.own), `${s.name}, stranger, /me`)
    refusedJson(await call(s.url, 'POST', '/me/invite/redeem', stranger.own, { code: INVITE }), `${s.name}, stranger, redeem`)
    // Without the check these would run as the owner.
    for (const [method, path, body] of [['GET', '/me'], ['GET', '/me/export'], ['POST', '/devices/claim', { name: 'box' }]] as [string, string, unknown?][]) {
      refusedJson(await call(s.url, method, path, jwt({ ...nobody, jti: randomUUID() }), body), `${s.name}, no user id, ${path}`)
    }
    refusedJson(await call(s.url, 'POST', '/mcp', jwt({ ...nobody, client_id: 'app-nobody', jti: randomUUID() }), recall(owner)), `${s.name}, an app with no user id`)
    refusedJson(await call(s.url, 'GET', `/entries/${owner.note}`, memory.token), `${s.name}, a computer with no owner`)
    assert.equal((await call(s.url, 'GET', '/me', 'made-up')).status, 401, 'a wrong token is still a wrong token')
  }
  assert.deepEqual(sql(`select 1 as x from memory.account where email = '${stranger.email}' or email = '${nobody.email}'`), [])
})

test('on: no way of signing in works or sends an email for anyone but the owner', { skip: SKIP }, async () => {
  noLimits()
  const n = otps(), answers = calls('/consent')
  for (const s of servers) {
    for (const p of [...others, stranger]) {
      const who = `${s.name}, ${p.name}`
      const site = await call(s.url, 'POST', '/auth/v1/otp', '', { email: p.email, create_user: false })
      refusedJson(site, `${who}, website email`)
      assert.equal(JSON.parse(site.text).msg, CHECK)
      refusedPage(await consent(s.url, { email: p.email, 'cf-turnstile-response': 'pass' }), `${who}, app email`)
      const tokens = calls('/auth/v1/token')
      refusedPage(await consent(s.url, { email: p.email, password: `pw-${p.name}` }), `${who}, password`)
      assert.equal(calls('/auth/v1/token'), tokens, 'the password was never tried')
      for (const provider of ['google', 'github']) {
        const { id, page, cookie } = await social(s.url, p, provider)
        refusedPage(page, `${who}, ${provider}`)
        refusedPage(await call(s.url, 'GET', `/oauth/wait?authorization_id=${id}`, '', undefined, { accept: 'application/json', cookie }), `${who}, ${provider}, waiting`)
      }
      refusedPage((await allowPage(s.url, p)).page, `${who}, an emailed link opened now`)
      refusedJson(await call(s.url, 'POST', '/install/check', '', { email: p.email }), `${who}, installer`)
      refusedJson(await call(s.url, 'POST', '/install/check', '', { email: p.email, claim: `claim-${nonce()}${nonce()}`, computer: 'box' }), `${who}, installer with a claim`)
      for (const code of [INVITE, undefined]) {
        refusedJson(await call(s.url, 'POST', '/invite/signup', '', { email: p.email, turnstile: 'pass', ...(code ? { code } : {}) }), `${who}, /invite/signup ${code ? 'with' : 'without'} a code`)
      }
    }
    for (const code of [INVITE, 'no-such-code']) {
      const info = await call(s.url, 'GET', `/invite/info?code=${code}`)
      refusedJson(info, `${s.name}, /invite/info`)
      assert.ok(!info.text.includes('Secret label'))
    }
    assert.deepEqual(JSON.parse((await call(s.url, 'GET', '/seats')).text), { seats: 'closed' })
    const opened = await call(s.url, 'GET', `/oauth/consent?authorization_id=auth-${nonce()}`, '', undefined, { accept: 'application/json' })
    assert.equal(JSON.parse(opened.text).state, 'ask_email', 'opening the page sends nothing')
    // Google on the website goes to Supabase Auth, so it can finish there. It makes no account here.
    memory.auth.signIns['site-google'] = stranger.email
    memory.auth.providers['site-google'] = 'google'
    assert.equal((await call(s.url, 'POST', '/auth/v1/token?grant_type=pkce', '', { auth_code: 'site-google', code_verifier: 'v' })).status, 200)
  }
  for (const a of allows.filter((a) => a.p !== owner)) {
    refusedPage(await press(a), `${a.p.name}, Allow on a page opened before`)
    refusedPage(await call(a.url, 'GET', `/oauth/approve?authorization_id=${a.id}`, '', undefined, { accept: 'application/json', cookie: extractAllow(a.page).cookie }), `${a.p.name}, that page reloaded`)
  }
  assert.equal(otps(), n, 'no email')
  assert.equal(calls('/consent'), answers, 'nothing was approved or denied')
  assert.deepEqual(sql(`select 1 as x from memory.account where email = '${stranger.email}'`), [])
})

test('on: the installer prints the message and stops', { skip: SKIP }, async () => {
  noLimits()
  const n = otps(), door = startDoor(memory, PROXY), served = await serveDoor(door)
  const run = runInstaller(served.url, free.email, `box-${nonce()}`)
  try {
    const code = await Promise.race([run.done, sleep(60_000).then(() => 'still running')])
    assert.equal(code, 1, run.log())
    assert.ok(run.log().includes(CHECK), run.log())
    assert.equal(otps(), n)
  } finally {
    await run.stop()
    await served.close()
    door.close()
  }
})

test('on: everything of the owner works on both servers', { skip: SKIP }, async () => {
  for (const s of servers) {
    noLimits()
    await works(s.url, owner, `${s.name} while on`)
    const wrote = await call(s.url, 'POST', '/entries', owner.device, { pattern: 'observations', title: `Owner ${nonce()}`, body: 'Written while on.', evidence_kind: 'assistant', evidence: 'The test wrote it.' })
    assert.equal(wrote.status, 200, wrote.text)
    // Signing in: the website, an app by email, password and Google, the page opened before, and a new computer.
    let n = otps()
    const sent = async (what: string, r: Response) => {
      assert.equal(r.status, 200, `${s.name}, ${what}: ${r.text}`)
      assert.equal(otps(), ++n, `${s.name}, ${what}: one email`)
      assert.equal(memory.auth.calls.filter((c) => c.path === '/auth/v1/otp').at(-1)!.body.email, owner.email)
    }
    await sent('website email', await call(s.url, 'POST', '/auth/v1/otp', '', { email: owner.email.toUpperCase(), create_user: false }))
    await sent('app email', await consent(s.url, { email: owner.email, 'cf-turnstile-response': 'pass' }))
    const byPassword = await consent(s.url, { email: owner.email, password: 'pw-owner' }, (() => {
      const id = `auth-${nonce()}`
      memory.auth.authorizations[id] = { redirect_uri: CALLBACK, client: { id: `client-${nonce()}`, name: 'App' } }
      return id
    })())
    assert.equal(JSON.parse(byPassword.text).state, 'confirm_allow', byPassword.text)
    assert.equal(JSON.parse((await social(s.url, owner, 'google')).page.text).state, 'confirm_allow')
    const done = await press(allows.find((a) => a.p === owner && a.url === s.url)!)
    assert.equal(JSON.parse(done.text).state, 'connected', done.text)
    const claim = `claim-${nonce()}${nonce()}`
    const check = await call(s.url, 'POST', '/install/check', '', { email: owner.email, claim, computer: 'box' })
    assert.equal(check.status, 200, check.text)
    assert.equal(JSON.parse(check.text).allowed, true)
    const landing = `/auth/v1/otp?redirect_to=${encodeURIComponent(`https://memory.heyclyde.me/install/approve?claim=${claim}`)}`
    refusedJson(await call(s.url, 'POST', landing, '', { email: free.email }), `${s.name}, someone else on the owner's install`)
    await sent('installer email', await call(s.url, 'POST', landing, '', { email: owner.email }))
    const box = await call(s.url, 'POST', '/devices/claim', owner.own, { name: `box-${nonce()}` })
    assert.equal(box.status, 200, box.text)
    assert.equal((await call(s.url, 'GET', `/entries/${owner.note}`, JSON.parse(box.text).token)).status, 200, 'the new computer reads')
    // The credentials that carry no user id.
    const mine = await call(s.url, 'POST', '/recall', memory.runtimeToken, { query: owner.secret })
    assert.equal(mine.status, 200, mine.text)
    assert.ok(mine.text.includes(owner.secret), 'the runtime token reads the owner')
    for (const [what, method, path, token, status] of [
      ['admin', 'GET', '/api/v1/groom/sessions', memory.adminToken, 200], ['research', 'GET', '/api/v1/variants/guard', memory.researchToken, 200],
      ['backup', 'GET', '/export?table=entry&offset=0', BACKUP, 200], ['cron', 'POST', '/embeddings/sync', memory.cronSecret, 202],
    ] as [string, string, string, string, number][]) {
      const r = await call(s.url, method, path, token)
      assert.equal(r.status, status, `${s.name}, ${what}: ${r.text.slice(0, 300)}`)
    }
    assert.equal((await call(s.url, 'GET', '/healthz')).status, 200)
  }
})

test('on: nothing of anyone was changed', { skip: SKIP }, () => {
  assert.deepEqual(snapshot(), was)
})

test('off: the same tokens work again within a minute, with nothing lost', { skip: SKIP, timeout: 240_000 }, async () => {
  assert.deepEqual(sql(OFF), [{ name: 'owner_only', value: 'off' }])
  await sleep(61_000)
  for (const s of servers) for (const p of everyone) await works(s.url, p, `${s.name} after`)
  for (const a of allows.filter((a) => a.p !== owner)) {
    const r = await press(a)
    assert.equal(JSON.parse(r.text).state, 'connected', `${a.p.name}, the page opened before: ${r.text}`)
  }
  noLimits()
  const n = otps()
  for (const [i, s] of servers.entries()) assert.equal((await call(s.url, 'POST', '/auth/v1/otp', '', { email: others[i].email, create_user: false })).status, 200)
  assert.equal(otps(), n + 2, 'sign-in emails go out again')
  const info = await call(servers[1].url, 'GET', `/invite/info?code=${INVITE}`)
  assert.equal(JSON.parse(info.text).valid, true, info.text)
  const redeemed = await call(servers[1].url, 'POST', '/me/invite/redeem', stranger.own, { code: INVITE })
  assert.equal(redeemed.status, 200, redeemed.text)
  assert.equal((await call(servers[0].url, 'POST', '/mcp', stranger.app, recall(stranger))).status, 200, 'the invited person is in')
})

/** A server that starts with these settings, so nothing waits for the minute. */
async function fresh(work: (url: string) => Promise<void>) {
  const s = await startSibling(memory)
  try { await work(s.url) } finally { await s.close() }
}

test('only the exact word on turns it on', { skip: SKIP }, async () => {
  for (const value of ['ON', 'On', 'true', '1', ' on', '', null]) {
    if (value === null) sql(`delete from memory.setting where name = 'owner_only'`)
    else setSetting('owner_only', value)
    await fresh(async (url) => {
      for (const p of [free, reviewer]) assert.equal((await call(url, 'POST', '/mcp', p.device, recall(p))).status, 200, `${JSON.stringify(value)}, ${p.name}`)
      assert.equal((await call(url, 'GET', '/me/export', free.own)).status, 200, JSON.stringify(value))
      assert.equal((await call(url, 'GET', `/invite/info?code=no-such-code`)).status, 404, JSON.stringify(value))
    })
  }
})

test('on with no owner_id set, nobody counts as the owner', { skip: SKIP }, async () => {
  sql(ON)
  try {
    for (const value of ['', null, 'not-an-id']) {
      if (value === null) sql(`delete from memory.setting where name = 'owner_id'`)
      else setSetting('owner_id', value)
      await fresh(async (url) => {
        for (const p of everyone) {
          refusedJson(await call(url, 'POST', '/mcp', p.device, recall(p)), `${JSON.stringify(value)}, ${p.name}, mcp`)
          refusedJson(await call(url, 'GET', '/me/export', p.own), `${JSON.stringify(value)}, ${p.name}, export`)
        }
        refusedJson(await call(url, 'GET', '/me', jwt({ email: owner.email, jti: randomUUID() })), `${JSON.stringify(value)}, no user id`)
        refusedJson(await call(url, 'POST', '/auth/v1/otp', '', { email: owner.email }), `${JSON.stringify(value)}, email`)
      })
    }
  } finally {
    setSetting('owner_id', owner.id)
    sql(OFF)
  }
})
