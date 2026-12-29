/**
 * Tier 3: an emailed link does nothing until someone presses its button, and what it connects is the computer or browser
 * that shows the code. The real Worker, function and installer, with a fake Supabase Auth, walked page by page.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { waitFor } from '../helpers.ts'
import { codeFor, looksLikeCode } from '../../../memory/supabase/functions/memory/codes.ts'
import { jwt } from './auth.ts'
import { bearer, nonce } from './bed.ts'
import { setSetting, sha } from './billing.ts'
import { codeOn, type Door, formOf, h1, HOST, type Page, runInstaller, serveDoor, startDoor } from './door.ts'
import { apply, exec, seatsForAll, SKIP, sql, startRealMemory, type RealMemory } from './server.ts'

const PROXY = `proxy-${nonce()}`
let memory: RealMemory, door: Door, served: Awaited<ReturnType<typeof serveDoor>>

before(async () => {
  if (SKIP) return
  memory = await startRealMemory({ MEMORY_ENTITLEMENT_TTL_MS: '1', MEMORY_OAUTH_PROVIDERS: 'google' })
  setSetting('open_signup', 'on')
  setSetting('proxy_secret_sha256', sha(PROXY))
  // The installer here asks the fake Auth for its email directly. seats.test.ts covers it coming through Clyde's own door.
  seatsForAll()
  // This file sends more emails than a real day allows.
  setSetting('new_email_daily_max', '1000')
  door =startDoor(memory, PROXY)
  served = await serveDoor(door)
})

after(async () => {
  await served?.close()
  door?.close()
  await memory?.close()
})

const email = () => `l-${nonce()}@example.com`
const tokenIn = (home: string) => { const f = join(home, '.config', 'memory', 'token'); return existsSync(f) ? readFileSync(f, 'utf8').trim() : '' }
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback'
/** An app's request to connect, as Supabase Auth holds it. */
function app(redirect_uri = CLAUDE, name = 'Claude') {
  const id = `auth-${nonce()}`
  memory.auth.authorizations[id] = { redirect_uri, client: { id: `c-${id}`, name } }
  return id
}
type Browser = ReturnType<Door['browser']>
const consent = (b: Browser, id: string) => b.open(`/oauth/consent?authorization_id=${id}`)
const wait = (b: Browser, id: string) => b.open(`/oauth/wait?authorization_id=${id}`)
const submit = (b: Browser, id: string, who: string) => b.post(`/oauth/consent?authorization_id=${id}`, { email: who, 'cf-turnstile-response': 'pass' })
const consents = (id: string) => memory.auth.calls.filter((c) => c.path === `/auth/v1/oauth/authorizations/${id}/consent`).map((c) => c.body.action)
const otps = () => memory.auth.otpUrls.length
const wrong = (code: string) => (code.startsWith('2') ? '3' : '2') + code.slice(1)

/** A running installer that has printed its code, and the link it had emailed. */
async function installing(who = email(), device = `box-${nonce()}`) {
  const n = otps(), run = runInstaller(served.url, who, device)
  await waitFor(() => otps() > n && /Waiting/.test(run.log()), 20_000, 'the installer to ask for an email').catch(async (e) => {
    await run.stop()
    throw new Error(`${e.message}: ${run.log()}`)
  })
  return { run, who, device, link: door.emailed(who), claim: new URL(new URL(memory.auth.otpUrls.at(-1)!, 'http://x').searchParams.get('redirect_to')!).searchParams.get('claim')! }
}

test('an emailed link opened by anyone does nothing until its button is pressed', { skip: SKIP }, async () => {
  const who = email(), asked = door.browser(), id = app()
  await submit(asked, id, who)
  const links = [door.emailed(who)]
  const spent = door.verified.length
  for (const link of links) for (let i = 0; i < 3; i++) {
    const page = await door.browser().open(link)
    assert.equal(page.status, 200, page.text)
    assert.ok(formOf(page).html.includes('<button'), 'a button, not a redirect')
    assert.doesNotMatch(page.text, /http-equiv/i)
  }
  assert.equal(door.verified.length, spent, 'Supabase Auth heard nothing')
  // The person's own press still works afterwards.
  const pressed = await door.browser().press(await door.browser().open(links[0]))
  assert.match(h1(pressed), /^Allow Claude/, pressed.text)
})

test('an install connects the computer whose code was typed', { skip: SKIP }, async () => {
  const { run, link, device, claim } = await installing()
  try {
    assert.match(run.code(), /^[2-9A-Z]{4}-[2-9A-Z]{4}$/, run.log())
    // Opened first by a mail preview, which types nothing.
    assert.equal(formOf(await door.browser().open(link)).asksCode, true)
    const spent = door.verified.length
    const me = door.browser(), page = await me.open(link)
    assert.ok(page.text.includes(device), 'the page names the computer')
    assert.match(page.text, /your own terminal/)
    const blank = await me.press(page, { code: '' })
    assert.equal(formOf(blank).asksCode, true, blank.text)
    assert.equal(door.verified.length, spent, 'no code, no sign-in')
    assert.equal((await request('GET', `${memory.url}/install/claim/${claim}`)).status, 204)
    // Typed as people type: lower case, no dash.
    const done = await me.press(blank, { code: ` ${run.code().toLowerCase().replace('-', ' ')} ` })
    assert.equal(h1(done), 'Signed in', done.text)
    assert.equal(await run.done, 0, run.log())
    assert.ok(tokenIn(run.home))
  } finally { await run.stop() }
})

test('an install link pressed or landed without the code connects nothing', { skip: SKIP }, async () => {
  const { run, link, who, claim } = await installing()
  try {
    // Whoever runs the installer knows its code. Confirming it from their own side changes nothing for the link's reader.
    const theirs = door.browser(), code = run.code()
    const own = await theirs.post('/install/confirm', { claim, code })
    assert.ok(own.status < 500, own.text)
    assert.equal(formOf(await door.browser().open(link)).asksCode, true)
    const pressed = await door.browser().press(await door.browser().open(link))
    assert.equal(formOf(pressed).asksCode, true)
    // A code that reaches the landing address from a browser that didn't type anything is refused.
    memory.auth.signIns['stray'] = who
    const stray = await door.browser().open(`/install/approve?claim=${claim}&code=stray`)
    assert.ok(stray.status >= 400, `${stray.status} ${stray.text}`)
    assert.match(stray.text, /[Rr]un the install command again/)
    assert.equal((await request('GET', `${memory.url}/install/claim/${claim}`)).status, 204)
    assert.equal(tokenIn(run.home), '')
  } finally { await run.stop() }
})

test('five wrong codes end an install, and the terminal says so', { skip: SKIP }, async () => {
  const { run, link } = await installing()
  try {
    const me = door.browser(), code = run.code(), spent = door.verified.length
    let page = await me.open(link)
    for (let i = 1; i <= 5; i++) {
      page = await me.press(page, { code: wrong(code) })
      assert.equal(formOf(page).asksCode, i < 5, `try ${i}: ${page.text}`)
    }
    assert.match(page.text, /[Rr]un the install command again/)
    // The right one is too late, from this browser or another.
    for (const b of [me, door.browser()]) {
      const late = await b.post('/auth/v1/verify', { token: new URL(link).searchParams.get('token')!, type: 'magiclink', redirect_to: new URL(link).searchParams.get('redirect_to')!, code })
      assert.equal(formOf(late).asksCode, false, late.text)
    }
    assert.equal(door.verified.length, spent, 'the link was never spent')
    assert.equal(await run.done, 1)
    assert.match(run.log(), /wrong/i)
    assert.equal(tokenIn(run.home), '')
  } finally { await run.stop() }
})

test('two installs at once keep to their own codes', { skip: SKIP }, async () => {
  const who = email(), a = await installing(who), b = await installing(who)
  try {
    assert.notEqual(a.run.code(), b.run.code())
    const me = door.browser()
    const pageA = await me.open(a.link), pageB = await me.open(b.link)
    assert.equal(formOf(await me.press(pageA, { code: b.run.code() })).asksCode, true, "the other computer's code")
    assert.equal(h1(await me.press(pageB, { code: b.run.code() })), 'Signed in')
    assert.equal(h1(await me.press(pageA, { code: a.run.code() })), 'Signed in')
    assert.deepEqual(await Promise.all([a.run.done, b.run.done]), [0, 0])
    assert.notEqual(tokenIn(a.run.home), tokenIn(b.run.home))
  } finally { await a.run.stop(); await b.run.stop() }
})

test('an installer that asked for no code is told to run again', { skip: SKIP }, async () => {
  const who = email(), claim = `old-${nonce()}${nonce()}${nonce()}`
  const checked = await request('POST', `${memory.url}/install/check`, { body: { email: who } })
  assert.equal(JSON.parse(checked.text).allowed, true, checked.text)
  const token = `tok${nonce()}`, spent = door.verified.length
  memory.auth.links[token] = who
  const page = await door.browser().open(`/auth/v1/verify?token=${token}&type=magiclink&redirect_to=${encodeURIComponent(`${HOST}/install/approve?claim=${claim}`)}`)
  assert.match(page.text, /[Rr]un the install command again/)
  assert.equal(formOf(page).html, '')
  assert.equal(door.verified.length, spent)
  memory.auth.signIns['old-code'] = who
  const landed = await request('GET', `${memory.url}/install/approve?claim=${claim}&code=old-code`)
  assert.ok(landed.status >= 400, landed.text)
  assert.match(landed.text, /run the install command again/i)
  assert.equal((await request('GET', `${memory.url}/install/claim/${claim}`)).status, 204)
})

test('the terminal hears about a dead link and a blocked country', { skip: SKIP }, async () => {
  const dead = await installing(), away = await installing()
  try {
    delete memory.auth.links[new URL(dead.link).searchParams.get('token')!]
    const me = door.browser(), page = await me.press(await me.open(dead.link), { code: dead.run.code() })
    assert.match(page.text, /expired or was already used/)
    assert.match(page.text, /[Rr]un the install command again/)
    assert.equal(await dead.run.done, 1)
    assert.match(dead.run.log(), /expired or was already used/)
    const abroad = door.browser({ country: 'DE' }), spent = door.verified.length
    const no = await abroad.press(await abroad.open(away.link), { code: away.run.code() })
    assert.equal(no.status, 451)
    assert.equal(h1(no), 'Not available in your region')
    assert.equal(door.verified.length, spent)
    assert.equal(await away.run.done, 1)
    assert.match(away.run.log(), /country/)
  } finally { await dead.run.stop(); await away.run.stop() }
})

test('a link survives an outage at Supabase Auth', { skip: SKIP }, async () => {
  const { run, link } = await installing()
  try {
    const me = door.browser()
    memory.auth.verifyFailure = 503
    const down = await me.press(await me.open(link), { code: run.code() })
    memory.auth.verifyFailure = null
    assert.equal(down.status, 503)
    assert.match(down.text, /link still works/)
    assert.equal(h1(await me.press(down, { code: run.code() })), 'Signed in')
    assert.equal(await run.done, 0)
  } finally { memory.auth.verifyFailure = null; await run.stop() }
})

test("a computer's name is text, and short", { skip: SKIP }, async () => {
  const claim = `claim-${nonce()}${nonce()}${nonce()}`, name = `<img src=x onerror=alert(1)>"'\u202e\n${'x'.repeat(500)}`
  const r = await request('POST', `${memory.url}/install/check`, { body: { email: email(), claim, computer: name } })
  assert.equal(r.status, 200, r.text)
  const page = await door.browser().open(`/auth/v1/verify?token=abc123def&type=magiclink&redirect_to=${encodeURIComponent(`${HOST}/install/approve?claim=${claim}`)}`)
  assert.ok(page.text.includes('&lt;img src=x onerror=alert(1)&gt;&quot;&#39;'), page.text.slice(-3000))
  assert.ok(!page.text.includes('<img src=x') && !page.text.includes('\u202e') && !page.text.includes('x'.repeat(61)))
  // One claim is one install: asking again under the same name gets nothing.
  assert.equal((await request('POST', `${memory.url}/install/check`, { body: { email: email(), claim, computer: 'other' } })).status, 409)
})

test('email: the window that asked shows a code, and only it goes on to the app', { skip: SKIP }, async () => {
  const id = app(), who = email(), mine = door.browser(), phone = door.browser(), stranger = door.browser()
  const first = await consent(mine, id)
  assert.equal(h1(first), 'Sign in to Clyde')
  const sent = await submit(mine, id, who)
  assert.equal(h1(sent), 'Check your email', sent.text)
  const code = codeOn(sent)
  assert.match(code, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/)
  assert.equal(codeOn(await wait(mine, id)), code, 'the same code while it waits')
  assert.equal(codeOn(await consent(mine, id)), code, 'and after a reload')
  const outside = async (when: string) => {
    for (const page of [await wait(stranger, id), await consent(stranger, id)]) {
      assert.ok(page.status < 500 && page.url.startsWith(HOST), `${when}: ${page.url}`)
      assert.equal(h1(page), 'Open in another window', when)
      assert.ok(!page.text.includes(code), when)
      assert.equal(page.headers.get('refresh'), null)
    }
  }
  await outside('before the link')
  const link = door.emailed(who)
  await stranger.open(link)
  const allow = await phone.press(await phone.open(link))
  assert.match(h1(allow), /^Allow Claude/, allow.text)
  assert.ok(formOf(allow).asksCode && !allow.text.includes(code), 'the page asks for the code and never shows it')
  await outside('while Allow is open')
  assert.deepEqual(consents(id), [])
  // Reloaded, the Allow page is still there.
  const again = await phone.open(allow.url)
  assert.match(h1(again), /^Allow Claude/, again.text)
  const ok = await phone.press(again, { decision: 'allow', code })
  assert.equal(h1(ok), 'Connected', ok.text)
  await outside('after Allow')
  const moved = await wait(mine, id)
  assert.match(moved.url, /^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/)
  assert.equal(h1(await wait(mine, id)), 'Link expired', 'once only')
})

test("the window's code is the server's own, whatever cookie the browser brings", { skip: SKIP }, async () => {
  const id = app(), who = email(), phone = door.browser(), held = 'k'.repeat(32)
  /** A browser that already has a start cookie. */
  const bringing = () => { const b = door.browser(); b.jar.set(`memory.heyclyde.me __Host-clyde_start_${id}`, held); return b }
  const codes: string[] = []
  for (let i = 0; i < 3; i++) {
    sql(`delete from memory.oauth_consent where authorization_id = '${id}'`)
    codes.push(codeOn(await submit(bringing(), id, email())))
  }
  // The same request and the same cookie, and a new code each time.
  assert.equal(new Set(codes).size, 3, codes.join(' '))
  for (const from of [held, `${id}:${held}`, `${held}:${id}`]) assert.ok(!codes.includes(await codeFor(from)))
  const mine = bringing(), early = codeOn(await submit(mine, id, email()))
  assert.match(early, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/)
  // Starting over in the same window makes a new one, and reloads show that one until Allow.
  const code = codeOn(await submit(mine, id, who))
  assert.notEqual(code, early)
  const shown = async (when: string) => {
    for (const page of [await wait(mine, id), await wait(mine, id), await consent(mine, id)]) assert.equal(codeOn(page), code, when)
  }
  await shown('before the link')
  const allow = await phone.press(await phone.open(door.emailed(who)))
  await shown('while Allow is open')
  assert.ok(formOf(await phone.press(allow, { decision: 'allow', code: early })).asksCode, 'the code from before is over')
  assert.equal(h1(await phone.press(allow, { decision: 'allow', code })), 'Connected')
  assert.match((await wait(mine, id)).url, /claude\.ai.*code=/)
})

test('a sign-in whose code was kept the older way has expired, and starting it again works', { skip: SKIP }, async () => {
  const id = app(), who = email(), mine = door.browser(), phone = door.browser()
  const older = () => sql(`update memory.oauth_consent set code_hash = split_part(code_hash, '.', 2) where authorization_id = '${id}'`)
  const code = codeOn(await submit(mine, id, who)), link = door.emailed(who)
  // Its link was opened before the change, and Allow pressed after it.
  const allow = await phone.press(await phone.open(link))
  older()
  const late = await phone.press(allow, { decision: 'allow', code })
  assert.equal(late.status, 410, late.text)
  assert.match(late.text, /expired/)
  assert.equal(sql(`select tries from memory.oauth_consent where authorization_id = '${id}'`)[0].tries, 0)
  const waited = await wait(mine, id)
  assert.equal(waited.status, 410, waited.text)
  // Its link, opened after the change.
  await submit(mine, id, who)
  older()
  assert.match((await phone.press(await phone.open(door.emailed(who)))).text, /expired/)
  // The window that asked gets the form back, and a new start goes all the way.
  assert.ok(formOf(await consent(mine, id)), 'the email form')
  const again = codeOn(await submit(mine, id, who))
  assert.equal(h1(await phone.press(await phone.press(await phone.open(door.emailed(who))), { decision: 'allow', code: again })), 'Connected')
})

test('an app is named in one short line, and nothing it chose reads like the code', { skip: SKIP }, async () => {
  const asked = async (name: string, callback = CLAUDE) => {
    const id = app(callback, name), who = email(), mine = door.browser(), phone = door.browser()
    const code = codeOn(await submit(mine, id, who))
    return { id, who, code, phone, allow: await phone.press(await phone.open(door.emailed(who))) }
  }
  const PLAIN = 'Allow an app whose name looks like a code to use your Clyde?'
  for (const name of ['ACDE-FGHJ', 'Your code: acde fghj', 'x_ACDE_FGHJ_x', 'A C D E F G H J', 'mac ACDE\u2011FGHJ']) {
    const { allow } = await asked(name)
    assert.equal(h1(allow), PLAIN, name)
    assert.ok(!allow.text.includes(name), name)
  }
  // The name kept after Allow is the one that was shown.
  const kept = await asked('ACDE-FGHJ')
  assert.equal(h1(await kept.phone.press(kept.allow, { decision: 'allow', code: kept.code })), 'Connected')
  const [saved] = sql(`select after->>'name' as name from memory.admin_audit where action = 'oauth_approve' and target = 'client:c-${kept.id}'`)
  assert.equal(saved.name, 'an app whose name looks like a code')
  assert.equal(h1((await asked(`Long\n\u200b name ${'w'.repeat(200)}`)).allow), `Allow ${`Long name ${'w'.repeat(200)}`.slice(0, 60)} to use your Clyde?`)
  // A callback's path is the app's own text too. Its host is still shown.
  for (const path of ['ACDE-FGHJ', 'type/acdefghj/now', 'ACDE%20FGHJ']) {
    const { allow } = await asked('Local tool', `http://localhost:9999/${path}`)
    assert.ok(formOf(allow).asksCode, allow.text)
    assert.ok(!allow.text.includes(path), path)
    assert.ok(allow.text.includes('http://localhost:9999/…'), path)
  }
  for (const [name, callback] of [['Claude Code (plugin:github)', 'http://localhost:3334/oauth/callback'], ['ChatGPT', 'https://chatgpt.com/connector_platform_oauth_redirect'],
    ['Codex', 'http://127.0.0.1:8976/callback/a1b2c3'], ['Claude', CLAUDE]]) {
    assert.ok(!looksLikeCode(name), name)
    const { allow } = await asked(name, callback)
    assert.equal(h1(allow), `Allow ${name} to use your Clyde?`)
    assert.ok(allow.text.includes(callback), callback)
  }
})

const LOCAL = 'http://localhost:9999/'
/** The page an app with this callback leads to. */
async function allowing(callback: string) {
  const id = app(callback, 'Local tool'), who = email(), mine = door.browser(), phone = door.browser()
  await submit(mine, id, who)
  return await phone.press(await phone.open(door.emailed(who)))
}
const callbackOn = (page: Page) => /<strong>Callback:<\/strong> <code>([^<]*)</.exec(page.text)?.[1] ?? ''

test("an app's long callback is shown short", { skip: SKIP }, async () => {
  const long = LOCAL + 'x'.repeat(3000)
  assert.equal(callbackOn(await allowing(long)), `${long.slice(0, 200)}…`)
})

test("an app's callback is shown in visible characters", { skip: SKIP }, async () => {
  assert.equal(callbackOn(await allowing(`${LOCAL}a\u202eb\u200bc`)), `${LOCAL}a%E2%80%AEb%E2%80%8Bc`)
})

test("a broken escape in an app's callback leaves the others readable", { skip: SKIP }, async () => {
  for (const path of ['ACDE%20FGHJ%FF', '%zz/ACDE%2DFGHJ', '%41CDE-FGHJ/%E0%A4']) assert.equal(callbackOn(await allowing(LOCAL + path)), `${LOCAL}…`, path)
})

test("an id in an app's callback is only an id", { skip: SKIP }, async () => {
  for (const uuid of ['7f3a9c2e-4d5e-4f6a-9c7d-2e3f4a5c6d7e', '22334455-6677-4899-a2c3-d4e5f6a7c9d2']) {
    const callback = `https://chatgpt.com/connector/oauth/${uuid}`
    assert.equal(callbackOn(await allowing(callback)), callback)
  }
})

test("a callback Clyde doesn't approve is shown short too", { skip: SKIP }, async () => {
  const no = await allowing(`https://app.example/${'y'.repeat(3000)}`)
  assert.equal(no.status, 403)
  assert.ok(no.text.includes(`https://app.example/${'y'.repeat(100)}`) && !no.text.includes('y'.repeat(201)), 'short')
})

test("an address typed in one window signs in only with that window's code", { skip: SKIP }, async () => {
  const id = app('http://localhost:9999/cb', 'Claude Code'), owner = email(), asker = door.browser(), person = door.browser()
  const code = codeOn(await submit(asker, id, owner))
  assert.ok(code)
  // The person can't join in at the same address either.
  const n = otps()
  assert.equal(h1(await consent(person, id)), 'Open in another window')
  const taken = await submit(person, id, owner)
  assert.deepEqual([taken.status, h1(taken), otps()], [409, 'Open in another window', n])
  const allow = await person.press(await person.open(door.emailed(owner)))
  for (const typed of ['', 'AAAA-AAAA']) {
    const no = await person.press(allow, { decision: 'allow', code: typed })
    assert.ok(formOf(no).asksCode, no.text)
  }
  assert.deepEqual(consents(id), [])
  assert.ok(!(await wait(asker, id)).url.startsWith('http://localhost'))
  // Deny needs no code, and tells the window that asked.
  assert.equal(h1(await person.press(allow, { decision: 'deny' })), 'Connection denied')
  assert.deepEqual(consents(id), ['deny'])
  assert.match((await wait(asker, id)).url, /error=access_denied/)
})

test("a sign-in under way stays with the browser that started it", { skip: SKIP }, async () => {
  const id = app(), who = email(), mine = door.browser(), other = door.browser()
  const code = codeOn(await submit(mine, id, who)), link = door.emailed(who), n = otps()
  const attempts = await Promise.all([submit(other, id, email()), other.open(`/oauth/provider?authorization_id=${id}&provider=google`)])
  for (const r of attempts) assert.equal(h1(r), 'Open in another window', r.text)
  memory.auth.passwords[who] = 'pw-right'
  assert.equal(h1(await other.post(`/oauth/consent?authorization_id=${id}`, { email: who, password: 'pw-right' })), 'Open in another window')
  assert.equal(otps(), n, 'no email')
  assert.equal(codeOn(await wait(mine, id)), code)
  const phone = door.browser(), allow = await phone.press(await phone.open(link))
  assert.equal(h1(await phone.press(allow, { decision: 'allow', code })), 'Connected')
  assert.match((await wait(mine, id)).url, /claude\.ai.*code=/)
  // Two at the same moment: one of them has it.
  const race = app(), pair = [door.browser(), door.browser()]
  const got = await Promise.all(pair.map((b) => submit(b, race, email())))
  assert.deepEqual(got.map(h1).sort(), ['Check your email', 'Open in another window'])
})

test('five wrong codes end an app sign-in, and the window that asked says so', { skip: SKIP }, async () => {
  const id = app(), who = email(), mine = door.browser(), phone = door.browser()
  const code = codeOn(await submit(mine, id, who))
  const allow = await phone.press(await phone.open(door.emailed(who)))
  for (let i = 1; i <= 5; i++) assert.equal(formOf(await phone.press(allow, { decision: 'allow', code: wrong(code) })).asksCode, i < 5, `try ${i}`)
  assert.notEqual(h1(await phone.press(allow, { decision: 'allow', code })), 'Connected')
  assert.deepEqual(consents(id), [])
  assert.match((await wait(mine, id)).text, /[Tt]oo many wrong codes/)
})

test('the right code from another browser approves nothing', { skip: SKIP }, async () => {
  const id = app(), who = email(), mine = door.browser(), phone = door.browser()
  const code = codeOn(await submit(mine, id, who))
  const allow = await phone.press(await phone.open(door.emailed(who)))
  for (const b of [mine, door.browser()]) {
    const r = await b.press(allow, { decision: 'allow', code })
    assert.equal(r.status, 403, r.text)
  }
  assert.deepEqual(consents(id), [])
  assert.equal(h1(await phone.press(allow, { decision: 'allow', code })), 'Connected', 'the tries of others cost this one nothing')
})

for (const way of ['google', 'password'] as const) test(`${way}: only the browser that pressed Allow goes on to the app`, { skip: SKIP }, async () => {
  const id = app(), who = email(), mine = door.browser(), stranger = door.browser()
  let allow: Page
  if (way === 'password') {
    memory.auth.passwords[who] = 'pw-right'
    const bad = await mine.post(`/oauth/consent?authorization_id=${id}`, { email: who, password: 'pw-wrong' })
    assert.deepEqual([bad.status, h1(bad)], [401, 'Sign in to Clyde'])
    allow = await mine.post(`/oauth/consent?authorization_id=${id}`, { email: who, password: 'pw-right' })
  } else {
    const off = await mine.open(`/oauth/provider?authorization_id=${id}&provider=google`)
    const back = new URL(new URL(off.url).searchParams.get('redirect_to')!)
    memory.auth.signIns[`g-${id}`] = who
    allow = await mine.open(`${back.pathname}${back.search}&code=g-${id}`)
  }
  assert.match(h1(allow), /^Allow Claude/, allow.text)
  assert.equal(formOf(allow).asksCode, false, 'the same browser, so no code')
  let on = true, got = ''
  const polling = (async () => { while (on) { const r = await wait(stranger, id); if (!r.url.startsWith(HOST)) got = r.url } })()
  const seen = h1(await wait(stranger, id)), landed = await mine.press(allow, { decision: 'allow' })
  on = false
  await polling
  assert.equal(seen, 'Open in another window')
  assert.equal(got, '')
  assert.match(landed.url, /^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/)
})

test('two tabs in one browser finish two sign-ins', { skip: SKIP }, async () => {
  const b = door.browser(), ids = [app(CLAUDE, 'One'), app('http://localhost:7777/oauth/callback', 'Two')], who = [email(), email()]
  const codes: string[] = [], links: string[] = []
  for (const i of [0, 1]) { codes.push(codeOn(await submit(b, ids[i], who[i]))); links.push(door.emailed(who[i])) }
  assert.notEqual(codes[0], codes[1])
  const pages: Page[] = []
  for (const i of [0, 1]) pages.push(await b.press(await b.open(links[i])))
  for (const i of [0, 1]) assert.equal(h1(await b.press(pages[i], { decision: 'allow', code: codes[i] })), 'Connected')
  assert.match((await wait(b, ids[0])).url, /claude\.ai.*code=/)
  assert.match((await wait(b, ids[1])).url, /localhost:7777.*code=/)
  // Two provider sign-ins started before either came back.
  const g = [app(), app()], backs: URL[] = []
  for (const id of g) backs.push(new URL(new URL((await b.open(`/oauth/provider?authorization_id=${id}&provider=google`)).url).searchParams.get('redirect_to')!))
  for (const i of [0, 1]) {
    memory.auth.signIns[`g-${g[i]}`] = email()
    assert.match(h1(await b.open(`${backs[i].pathname}${backs[i].search}&code=g-${g[i]}`)), /^Allow/)
  }
})

test('an outage at Supabase Auth leaves the approval usable', { skip: SKIP }, async () => {
  const id = app(), who = email(), mine = door.browser(), phone = door.browser()
  const code = codeOn(await submit(mine, id, who)), link = door.emailed(who)
  let page = await phone.open(link)
  for (const [what, status] of [['tokenFailure', 503], ['authorizationFailure', 429]] as const) {
    memory.auth[what] = status
    page = await (what === 'tokenFailure' ? phone.press(page) : phone.open(page.url))
    memory.auth[what] = null
    assert.equal(page.status, 503, `${what}: ${page.text}`)
    assert.match(page.text, /[Tt]ry again/)
  }
  const allow = await phone.open(`/oauth/approve?authorization_id=${id}`)
  assert.match(h1(allow), /^Allow Claude/, allow.text)
  for (const [what, status] of [['authorizationFailure', 429], ['consentFailure', 503], ['consentFailure', 500]] as const) {
    memory.auth[what] = status
    const down = await phone.press(allow, { decision: 'allow', code })
    memory.auth[what] = null
    assert.equal(down.status, 503, `${what} ${status}: ${down.text}`)
    assert.match(down.text, /[Tt]ry again/)
    assert.match(h1(down), /^Allow Claude/)
  }
  assert.equal(h1(await wait(mine, id)), 'Waiting for confirmation')
  assert.equal(h1(await phone.press(allow, { decision: 'allow', code })), 'Connected')
  assert.match((await wait(mine, id)).url, /claude\.ai.*code=/)
})

test('a cancelled provider, a wrong address and an email that failed all lead back to the form', { skip: SKIP }, async () => {
  const id = app(), b = door.browser(), who = email()
  const back = new URL(new URL((await b.open(`/oauth/provider?authorization_id=${id}&provider=google`)).url).searchParams.get('redirect_to')!)
  const cancelled = await b.open(`${back.pathname}${back.search}&error=access_denied`)
  assert.match(cancelled.text, /Back to sign-in/)
  assert.equal(h1(await consent(b, id)), 'Sign in to Clyde', 'nothing was emailed, so the form')
  memory.auth.otpFailure = { status: 500, body: { msg: 'Error sending magic link email' } }
  const failed = await submit(b, id, who)
  memory.auth.otpFailure = null
  assert.equal(h1(failed), 'Sign in to Clyde', failed.text)
  assert.ok(failed.text.includes('Error sending magic link email') && failed.text.includes(who))
  const typo = await submit(b, id, email()), other = /href="([^"]+)"[^>]*>Use another address</.exec(typo.text)?.[1].replace(/&amp;/g, '&')
  assert.ok(other, typo.text)
  assert.ok(/Use another address/.test((await wait(b, id)).text))
  assert.equal(h1(await b.open(other!)), 'Sign in to Clyde')
  const stale = door.emailed(who)
  assert.equal(h1(await submit(b, id, who)), 'Check your email')
  const code = codeOn(await wait(b, id)), phone = door.browser()
  assert.ok(stale)
  const allow = await phone.press(await phone.open(door.emailed(who)))
  assert.equal(h1(await phone.press(allow, { decision: 'allow', code })), 'Connected')
})

test('a form sent twice is one sign-in', { skip: SKIP }, async () => {
  const id = app(), b = door.browser(), who = email()
  await consent(b, id)
  const got = await Promise.all([submit(b, id, who), submit(b, id, who)])
  assert.deepEqual(got.map(h1), ['Check your email', 'Check your email'])
})

test('an app approved before is asked about by its own name', { skip: SKIP }, async () => {
  const who = email(), first = app(), mine = door.browser(), phone = door.browser()
  const ask = async (id: string) => {
    const code = codeOn(await submit(mine, id, who)), allow = await phone.press(await phone.open(door.emailed(who)))
    return { code, allow }
  }
  const before = await ask(first)
  const name = /^Allow (.+) to use/.exec(h1(before.allow))![1]
  assert.equal(h1(await phone.press(before.allow, { decision: 'allow', code: before.code })), 'Connected')
  // Its first call is what saves a new account's app.
  const id = memory.auth.authorizations[first].client.id, h = createHash('sha256').update(who).digest('hex')
  const sub = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
  for (const jti of ['1', '2']) await request('POST', `${memory.url}/mcp`, { headers: bearer(jwt({ sub, email: who, client_id: id, jti: `${jti}${nonce()}` })), body: { jsonrpc: '2.0', id: 1, method: 'ping' } })
  const again = app()
  memory.auth.settled[again] = `${CLAUDE}?code=settled-${again}&state=s1`
  assert.equal(h1((await ask(again)).allow), `Allow ${name} to use your Clyde?`)
  // Two of this account's apps come back to one address under different names, so neither name is a safe guess.
  sql(`update memory.account set oauth_apps = oauth_apps || '{"second": {"id": "second", "name": "Second", "revoked_at": null}}'::jsonb where email = '${who}'`)
  sql(`insert into memory.admin_audit (action, target, after) values ('oauth_approve', 'client:second', '{"redirect_uri": "${CLAUDE}"}')`)
  const third = app()
  memory.auth.settled[third] = `${CLAUDE}?code=settled-${third}&state=s1`
  assert.equal(h1((await ask(third)).allow), 'Allow an app to use your Clyde?')
})

test("a computer's name that looks like a code isn't shown", { skip: SKIP }, async () => {
  let from = 0
  const shown = async (computer: string) => {
    const claim = `claim-${nonce()}${nonce()}${nonce()}`
    assert.equal((await request('POST', `${memory.url}/install/check`, { headers: { 'x-forwarded-for': `203.0.113.${++from}` }, body: { email: email(), claim, computer } })).status, 200)
    const r = await request('GET', `${memory.url}/install/pending?claim=${claim}`)
    return JSON.parse(r.text).computer as string
  }
  for (const name of ['ACDE-FGHJ', 'acde-fghj', 'Your code: ACDE FGHJ', 'ACDEFGHJ', 'mac ACDE\u2011FGHJ', 'A C D E F G H J', 'A-C-D-E-F-G-H-J.', 'x_ACDE_FGHJ_x']) {
    assert.equal(await shown(name), 'A computer whose name looks like a code', name)
  }
  for (const name of ['macbook-pro', 'office-mac-mini', 'DESKTOP-4F7K2QX', 'build-server-04', "Ada's MacBook Pro"]) assert.equal(await shown(name), name)
})

test('an app approved before still asks', { skip: SKIP }, async () => {
  for (const decision of ['allow', 'deny']) {
    const id = app(), who = email(), mine = door.browser(), phone = door.browser()
    memory.auth.settled[id] = `${CLAUDE}?code=settled-${id}&state=s1`
    const code = codeOn(await submit(mine, id, who))
    const allow = await phone.press(await phone.open(door.emailed(who)))
    assert.match(h1(allow), /^Allow/, allow.text)
    assert.ok(formOf(allow).asksCode && !allow.text.includes(`settled-${id}`))
    assert.ok((await wait(mine, id)).url.startsWith(HOST))
    if (decision === 'allow') {
      assert.ok(formOf(await phone.press(allow, { decision, code: wrong(code) })).asksCode)
      assert.equal(h1(await phone.press(allow, { decision, code })), 'Connected')
      assert.match((await wait(mine, id)).url, new RegExp(`code=settled-${id}&state=s1$`))
    } else {
      assert.equal(h1(await phone.press(allow, { decision })), 'Connection denied')
      const { searchParams } = new URL((await wait(mine, id)).url)
      assert.deepEqual([searchParams.get('code'), searchParams.get('error'), searchParams.get('state')], [null, 'access_denied', 's1'])
    }
  }
})

test('the sign-in columns come twice without harm, and older writes still fit', { skip: SKIP }, () => {
  const file = '20261229200000_sign_in_codes.sql'
  apply(file); apply(file)
  const id = `older-${nonce()}`
  exec(`insert into memory.oauth_consent (authorization_id, code_verifier) values ('${id}', 'v') on conflict (authorization_id) do update set code_verifier = excluded.code_verifier;
    insert into memory.install_claim (id, auth_code) values ('${id}', 'c') on conflict (id) do update set auth_code = excluded.auth_code, created_at = now();`)
  assert.equal(sql(`delete from memory.install_claim where id = '${id}' returning auth_code`)[0].auth_code, 'c')
})
