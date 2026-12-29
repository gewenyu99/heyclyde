/**
 * Tier 3: the free plan's ten seats, one per person, through every way in: the website, the installer, an app by email, and
 * an app or the website with Google or GitHub. The real memory function behind the real Worker, with a fake Supabase Auth.
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { FREE } from '../../../memory/proxy/plan.js'
import { jwt } from './auth.ts'
import { bearer, nonce } from './bed.ts'
import { setSetting, sha } from './billing.ts'
import { codeOn, type Door, h1, HOST, runInstaller, serveDoor, startDoor } from './door.ts'
import { apply, background, exec, freePort, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'

const MIGRATION = '20261229220000_free_seats_by_person.sql'
const PROXY = `proxy-${nonce()}`, SITE = 'https://heyclyde.me', POOL = '00000000-0000-0000-0000-00000000f4ee'
const FULL = /no free accounts are open right now/i
let memory: RealMemory, door: Door, doorPort = 0

before(async () => {
  if (SKIP) return
  doorPort = await freePort()
  memory = await startRealMemory({ MEMORY_ENTITLEMENT_TTL_MS: '1', MEMORY_OAUTH_PROVIDERS: 'google,github', MEMORY_SITE_AUTH_URL: `http://127.0.0.1:${doorPort}/auth/v1` })
  setSetting('open_signup', 'on')
  setSetting('proxy_secret_sha256', sha(PROXY))
  door = startDoor(memory, PROXY)
})

after(async () => {
  door?.close()
  await memory?.close()
})

/** Nobody has tried yet, and this many seats are given. */
const taken = (n: number) => exec(`delete from memory.free_seat; delete from memory.signup_attempt; delete from memory.signup_count;
  update memory.account set free_slot = false;
  insert into memory.free_seat (person) select 'before-' || n from generate_series(1, ${n}) n;`)
const given = () => Number(sql('select count(*)::int as n from memory.free_seat where counted')[0].n)
const holders = () => Number(sql('select count(*)::int as n from memory.account where free_slot')[0].n)
const seatOf = (email: string) => Boolean(sql(`select free_slot from memory.account where email = '${email}'`)[0]?.free_slot)
const attempts = (where = 'true') => Number(sql(`select count(*)::int as n from memory.signup_attempt where ${where}`)[0].n)

/** The id the fake Supabase Auth gives an address. */
function uid(email: string) {
  const h = createHash('sha256').update(email).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const session = (email: string, extra = {}) => jwt({ sub: uid(email), email, jti: randomUUID(), ...extra })
const newEmail = () => `s-${nonce()}@example.com`

let ip = 0
const from = () => `198.18.${++ip >> 8}.${ip & 255}`
const US = { country: 'US' }
/** One call to the Worker, as a page's script or the installer makes it. */
async function call(method: string, url: string, o: { body?: unknown; token?: string; cf?: { country: string }; ip?: string } = {}) {
  const r = await door.ask(method, url, {
    'cf-connecting-ip': o.ip ?? from(), ...(o.token ? bearer(o.token) : {}), ...(o.body === undefined ? {} : { 'content-type': 'application/json' }),
  }, o.body === undefined ? undefined : JSON.stringify(o.body), o.cf ?? US)
  let data: any = {}
  try { data = JSON.parse(r.text) } catch { /* a page */ }
  return { status: r.status, data, text: r.text }
}
const emails = (email?: string) => memory.auth.calls.filter((c) => c.path === '/auth/v1/otp' && (!email || c.body?.email === email)).length

/** The link in the email this address was sent last. */
function linkTo(email: string) {
  const at = memory.auth.calls.filter((c) => c.path === '/auth/v1/otp').map((c) => c.body?.email).lastIndexOf(email)
  assert.ok(at >= 0, `no email to ${email}`)
  const to = new URL(new URL(memory.auth.otpUrls[at], 'http://fake').searchParams.get('redirect_to')!)
  const token = `tok${nonce()}`
  memory.auth.links[token] = email
  // The function and the installer name this computer's own address, where a real link names Clyde's.
  const landing = to.hostname === 'heyclyde.me' ? to.href : HOST + to.pathname + to.search
  return `${landing.startsWith(SITE) ? SITE : HOST}/auth/v1/verify?token=${token}&type=magiclink&redirect_to=${encodeURIComponent(landing)}`
}

const words = (html: string) => html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ')
type Way = (email: string) => Promise<string>
/** Each way in, walked to its end: 'in' when Clyde works, else what the person was told. */
const app = async (browser: ReturnType<Door['browser']>, page: Awaited<ReturnType<ReturnType<Door['browser']>['open']>>, code = '') => {
  if (!/^Allow /.test(h1(page))) return words(page.text)
  const done = await browser.press(page, { decision: 'allow', ...(code ? { code } : {}) })
  return code ? (h1(done) === 'Connected' && !/no free seat/i.test(done.text) ? 'in' : words(done.text)) : (done.url.startsWith('http://localhost:9999/cb?code=') ? 'in' : words(done.text))
}
const authorization = () => {
  const id = `auth-${nonce()}`
  memory.auth.authorizations[id] = { redirect_uri: 'http://localhost:9999/cb', client: { id: 'client-1', name: 'Test App' } }
  return id
}
const provided = (email: string, provider: string) => {
  const code = `prov-${nonce()}`
  memory.auth.signIns[code] = email
  memory.auth.providers[code] = provider
  return code
}
const opened = async (token: string) => {
  const r = await call('GET', `${SITE}/me/onboarding`, { token })
  return r.status !== 200 ? `${r.status} ${r.data.error}` : r.data.no_seat ?? 'in'
}
const WAYS: Record<string, Way> = {
  website: async (email) => {
    const r = await call('POST', `${SITE}/invite/signup`, { body: { email, turnstile: 'pass' } })
    if (r.status !== 200) return r.data.error
    const b = door.browser(US, from())
    const page = await b.press(await b.open(linkTo(email)))
    assert.ok(page.url.startsWith(`${SITE}/memories`), page.url)
    return await opened(session(email))
  },
  install: async (email) => {
    const claim = `claim-${nonce()}${nonce()}`, asked = await call('POST', `${HOST}/install/check`, { body: { email, claim, computer: 'A laptop' } })
    if (asked.status !== 200) return asked.data.error
    const sent = await call('POST', `${SITE}/auth/v1/otp?redirect_to=${encodeURIComponent(`${HOST}/install/approve?claim=${claim}`)}`, {
      body: { email, create_user: asked.data.create_user, code_challenge: 'c'.repeat(43), code_challenge_method: 's256' },
    })
    if (sent.status !== 200) return sent.data.error
    const b = door.browser(US, from()), done = await b.press(await b.open(linkTo(email)), { code: asked.data.code })
    assert.equal(h1(done), 'Signed in', words(done.text))
    const { data } = await call('GET', `${HOST}/install/claim/${claim}`)
    const got = await call('POST', `${SITE}/auth/v1/token?grant_type=pkce`, { body: { auth_code: data.auth_code, code_verifier: 'v' } })
    assert.equal(got.status, 200, got.text)
    const joined = await call('POST', `${HOST}/devices/claim`, { token: got.data.access_token, body: { name: `pc-${nonce()}`, token_sha256: sha(nonce()) } })
    return joined.status === 200 ? 'in' : joined.data.error
  },
  'app by email': async (email) => {
    const id = authorization(), b = door.browser(US, from())
    const page = await b.press(await b.open(`/oauth/consent?authorization_id=${id}`), { email, 'cf-turnstile-response': 'pass' })
    if (h1(page) !== 'Check your email') return words(page.text)
    const phone = door.browser(US, from())
    return await app(phone, await phone.press(await phone.open(linkTo(email))), codeOn(page))
  },
  'app by Google': async (email) => {
    const id = authorization(), b = door.browser(US, from())
    const there = await b.open(`/oauth/provider?authorization_id=${id}&provider=google`)
    if (there.status !== 302) return words(there.text)
    const back = new URL(new URL(there.url).searchParams.get('redirect_to')!)
    return await app(b, await b.open(`${back.pathname}${back.search}&code=${provided(email, 'google')}`))
  },
  'website by GitHub': async (email) => {
    const r = await call('POST', `${SITE}/auth/v1/token?grant_type=pkce`, { body: { auth_code: provided(email, 'github'), code_verifier: 'v' } })
    return r.status === 200 ? await opened(r.data.access_token) : r.data.error
  },
}
const ways = Object.keys(WAYS)
const byEmail = new Set(['website', 'install', 'app by email'])

test('the plan the server enforces is the one the site gives', { skip: SKIP }, () => {
  const [p] = sql(`select * from memory.plan where id = 'free'`)
  assert.deepEqual({ seats: p.seats, notes: p.entries_total, recalls: p.recalls_month, writes: p.remembers_month, tokens: Number(p.openai_tokens_month), computers: p.connected_agents }, FREE)
  assert.equal(Number(p.pool_spend_cap_micro_usd_month), 1_000_000, 'all free accounts share $1 a month')
  assert.equal(p.artifacts, false)
  assert.ok(p.burst_calls > 0 && p.burst_seconds > 0)
})

for (const way of ways) {
  test(`the 10th person gets in by ${way}, and the 11th is told plainly`, { skip: SKIP }, async () => {
    taken(9)
    const tenth = newEmail(), eleventh = newEmail()
    assert.equal(await WAYS[way](tenth), 'in')
    assert.equal(given(), 10)
    assert.ok(seatOf(tenth))
    const told = await WAYS[way](eleventh)
    assert.match(told, FULL)
    assert.equal(emails(eleventh), 0, 'no email went out')
    assert.equal(given(), 10)
    assert.equal(seatOf(eleventh), false)
    // The one already in still signs in, and spends nothing.
    assert.equal(await WAYS[way](tenth), 'in')
    assert.equal(given(), 10)
    const counted = sql(`select kind, n from memory.signup_count`)
    assert.deepEqual(counted.map((c) => [c.kind, Number(c.n)]), [['full', 1]])
  })
}

test('25 people finishing sign-up at once for the last seat leave exactly 10, five times over', { skip: SKIP, timeout: 600_000 }, async () => {
  for (let round = 1; round <= 5; round++) {
    taken(9)
    const people = Array.from({ length: 25 }, (_, i) => ({ email: newEmail(), way: ways[i % ways.length] }))
    const told = await Promise.all(people.map((p) => WAYS[p.way](p.email)))
    assert.equal(told.filter((t) => t === 'in').length, 1, `round ${round}: ${told.map((t) => t.slice(0, 60)).join('\n')}`)
    for (const [i, t] of told.entries()) if (t !== 'in') assert.match(t, FULL, `round ${round}, ${people[i].way}`)
    assert.equal(given(), 10, `round ${round}`)
    assert.equal(holders(), 1, `round ${round}`)
    assert.match(await WAYS.website(newEmail()), FULL, 'and the next one hears it before an email')
  }
})

test('25 forms of one address at once are one person with one seat, five times over', { skip: SKIP, timeout: 600_000 }, async () => {
  for (let round = 1; round <= 5; round++) {
    taken(0)
    const name = `ab${nonce().replace(/\d/g, 'x')}`
    const forms = Array.from({ length: 25 }, (_, i) => `${name.slice(0, 1 + i % 9)}.${name.slice(1 + i % 9)}${i > 8 ? `+t${i}` : ''}@${i % 2 ? 'gmail.com' : 'googlemail.com'}`)
    const told = await Promise.all(forms.map((email, i) => WAYS[ways[i % ways.length]](email)))
    assert.equal(told.filter((t) => t === 'in').length, 1, `round ${round}: ${told.map((t) => t.slice(0, 80)).join('\n')}`)
    for (const t of told) assert.match(t, /^in$|another form of this email address|Too many sign-in emails to that address/)
    assert.equal(given(), 1, `round ${round}`)
    assert.equal(holders(), 1)
  }
})

test('who counts as one person', { skip: SKIP }, () => {
  const people = (...all: string[]) => new Set(sql(`select ${all.map((a, i) => `memory.person_of('${a}') as p${i}`).join(', ')}`).flatMap((r) => Object.values(r))).size
  assert.equal(people('Jo.Smith+x@Gmail.com', 'josmith@googlemail.com', ' JOSMITH@gmail.com '), 1)
  assert.equal(people('jo+a@example.com', 'JO@example.com'), 1)
  assert.equal(people('jo.smith@example.com', 'josmith@example.com'), 2, 'dots count outside Gmail')
  assert.equal(people('jo@example.com', 'jo@example.org'), 2)
  assert.ok(!JSON.stringify(sql('select * from memory.free_seat')).includes('@'), 'the ledger has no address')
})

test('starting, giving up, retrying and replaying hold no seat', { skip: SKIP }, async () => {
  taken(0)
  const email = newEmail()
  assert.equal((await call('POST', `${SITE}/invite/signup`, { body: { email, turnstile: 'pass' } })).status, 200)
  for (let i = 0; i < 6; i++) assert.equal((await call('POST', `${HOST}/install/check`, { body: { email, claim: `claim-${nonce()}${nonce()}`, computer: 'x' }, ip: '198.18.9.9' })).status, 200)
  assert.equal(given(), 0, 'nothing is held for someone who never finishes')
  assert.equal(emails(email), 1)
  // A session that Supabase Auth hasn't confirmed holds none either.
  assert.match(await opened(session(email, { unconfirmed: true })), /^401/)
  assert.equal(given(), 0)
  assert.equal(await WAYS.website(email), 'in')
  assert.equal(await WAYS['app by email'](email), 'in')
  const code = provided(email, 'google'), trade = () => call('POST', `${SITE}/auth/v1/token?grant_type=pkce`, { body: { auth_code: code, code_verifier: 'v' } })
  const twice = await Promise.all([trade(), trade()])
  await Promise.all(twice.map((r) => opened(r.data.access_token)))
  assert.equal(given(), 1)
})

test("an account made outside Clyde's sign-up gets no seat until it comes through it", { skip: SKIP }, async () => {
  taken(0)
  const email = newEmail()
  assert.match(await opened(session(email)), /wasn't made on Clyde's own sign-up page/)
  assert.equal(given(), 0)
  assert.equal(await WAYS.website(email), 'in')
  assert.equal(given(), 1)
})

test('a provider callback counts as sign-up only when an enabled provider vouched for the session', { skip: SKIP }, async () => {
  taken(0)
  const stands = (email: string) => sql(`select checked, free_slot from memory.account where email = '${email}'`)[0]
  /** A provider sign-in in one browser, from its start to the address the provider sends it back to. */
  const started = async (provider = 'google') => {
    const b = door.browser(US, from()), there = await b.open(`/oauth/provider?authorization_id=${authorization()}&provider=${provider}`)
    assert.equal(there.status, 302, there.text)
    return { b, back: new URL(new URL(there.url).searchParams.get('redirect_to')!) }
  }
  const landed = async (session: string, change = (_: URL) => {}) => {
    const email = newEmail(), { b, back } = await started()
    change(back)
    back.searchParams.set('code', provided(email, session))
    const page = await b.open(back.pathname + back.search)
    assert.match(h1(page), /^Allow /, page.text)
    return email
  }
  for (const provider of ['google', 'github']) assert.deepEqual(stands(await landed(provider)), { checked: true, free_slot: true }, provider)
  assert.equal(given(), 2)
  // A session no provider vouched for, with and without `direct`.
  assert.deepEqual(stands(await landed('email')), { checked: false, free_slot: false })
  assert.deepEqual(stands(await landed('email', (to) => to.searchParams.delete('direct'))), { checked: false, free_slot: false })
  assert.equal(given(), 2)

  const main = memory.url, google = await startSibling(memory, { MEMORY_OAUTH_PROVIDERS: 'google' }), unread = await startSibling(memory, { MEMORY_OAUTH_PROVIDERS: '' })
  try {
    memory.url = google.url
    assert.deepEqual(stands(await landed('google')), { checked: true, free_slot: true })
    assert.deepEqual(stands(await landed('github')), { checked: false, free_slot: false }, 'a provider that is switched off')
    // With no list of providers to go by, the sign-in waits rather than count for nothing.
    const email = newEmail(), { b, back } = await started()
    back.searchParams.set('code', provided(email, 'google'))
    memory.url = unread.url
    const later = await b.open(back.pathname + back.search)
    assert.equal(later.status, 503, later.text)
    assert.match(later.text, /[Rr]eload this page/)
    memory.url = google.url
    assert.match(h1(await b.open(back.pathname + back.search)), /^Allow /)
    assert.deepEqual(stands(email), { checked: true, free_slot: true })
  } finally {
    memory.url = main
    await Promise.all([google.close(), unread.close()])
  }
})

test('a provider callback works on the next reload once the provider list can be read again', { skip: SKIP }, async () => {
  taken(0)
  const b = door.browser(US, from()), email = newEmail()
  const there = await b.open(`/oauth/provider?authorization_id=${authorization()}&provider=google`)
  const back = new URL(new URL(there.url).searchParams.get('redirect_to')!)
  back.searchParams.set('code', provided(email, 'google'))
  // An instance with no override asks Supabase Auth, and has no list from before.
  const main = memory.url, asks = await startSibling(memory, { MEMORY_OAUTH_PROVIDERS: undefined })
  const trades = () => memory.auth.calls.filter((c) => c.path === '/auth/v1/token').length, before = trades()
  try {
    memory.url = asks.url
    memory.auth.settings = 500
    const down = await b.open(back.pathname + back.search)
    assert.equal(down.status, 503, down.text)
    assert.equal(trades(), before, 'the code is not spent')
    memory.auth.settings = { google: true, github: true }
    const page = await b.open(back.pathname + back.search)
    assert.match(h1(page), /^Allow /, page.text)
    assert.equal(trades(), before + 1)
    assert.deepEqual(sql(`select checked, free_slot from memory.account where email = '${email}'`)[0], { checked: true, free_slot: true })
  } finally {
    memory.url = main
    memory.auth.settings = null
    await asks.close()
  }
})

test('one person signs in to the site, the installer and two apps within the hour', { skip: SKIP }, async () => {
  taken(0)
  const email = newEmail()
  for (const way of ['website', 'install', 'app by email', 'app by email']) assert.equal(await WAYS[way](email), 'in', way)
  assert.equal(emails(email), 4)
})

test('emails asked for at once stay within the limits, whichever door they come by', { skip: SKIP }, async () => {
  taken(0)
  const email = newEmail()
  assert.equal(await WAYS.website(email), 'in')
  const before = emails(email)
  const asked = await Promise.all(Array.from({ length: 12 }, (_, i) => i % 2
    ? call('POST', `${SITE}/auth/v1/otp?redirect_to=${encodeURIComponent(`${SITE}/memories`)}`, { body: { email } })
    : call('POST', `${SITE}/invite/signup`, { body: { email, turnstile: 'pass' } })))
  assert.equal(emails(email) - before, 4, '5 an hour, with the one that made the account')
  for (const r of asked) if (r.status !== 200) assert.match(r.data.error, /Too many sign-in emails to that address/)
  // One computer's address, many people's.
  const one = from(), many = await Promise.all(Array.from({ length: 12 }, () => call('POST', `${SITE}/invite/signup`, { body: { email: newEmail(), turnstile: 'pass' }, ip: one })))
  assert.equal(many.filter((r) => r.status === 200).length, 5)
  assert.match(many.find((r) => r.status === 429)!.data.error, /Too many sign-ins from your address/)
})

test('30 sign-up emails a day to new people, all doors together, and people already in still get theirs', { skip: SKIP }, async () => {
  taken(0)
  const member = newEmail()
  assert.equal(await WAYS['website by GitHub'](member), 'in')
  exec(`insert into memory.signup_attempt (client, email, person, fresh, sent) select 'c' || n, 'n' || n, 'n' || n, true, true from generate_series(1, 27) n;`)
  const mail = emails(), told = await Promise.all(Array.from({ length: 9 }, (_, i) => WAYS[[...byEmail][i % 3]](newEmail())))
  assert.equal(emails() - mail, 3)
  assert.equal(told.filter((t) => t === 'in').length, 3)
  for (const t of told) if (t !== 'in') assert.match(t, /Try again tomorrow/)
  assert.equal(await WAYS['app by email'](member), 'in')
  assert.equal((await call('POST', `${SITE}/auth/v1/otp`, { body: { email: member } })).status, 200)
  const signups = JSON.parse(JSON.stringify(sql('select memory.cost_reading() as r')[0].r)).signups
  assert.deepEqual([signups.seats_given, signups.new_emails_last_day, signups.daily_email_total_reached], [4, 30, 6])
})

test("the installer's sign-up emails stop at its share of the day, and the other doors keep theirs", { skip: SKIP }, async () => {
  taken(0)
  const member = newEmail()
  assert.equal(await WAYS['website by GitHub'](member), 'in')
  exec(`insert into memory.signup_attempt (client, email, person, fresh, sent) select 'c' || n, 'n' || n, 'n' || n, true, true from generate_series(1, 19) n;`)
  assert.equal(await WAYS.install(newEmail()), 'in', 'the 20th')
  const mail = emails(), told = await WAYS.install(newEmail())
  assert.match(told, /installer has sent all .*Try again tomorrow, or sign up at https:\/\/heyclyde\.me\/invite/)
  assert.equal(emails(), mail, 'no email')
  assert.equal(await WAYS.install(member), 'in', 'someone already in')
  assert.equal(await WAYS.website(newEmail()), 'in')
  assert.equal(await WAYS['app by email'](newEmail()), 'in')
})

test("the installer's share of a small daily total is rounded down, so the website keeps some", { skip: SKIP }, async () => {
  try {
    for (const [all, share] of [[1, 0], [2, 1], [3, 2]]) {
      taken(0)
      setSetting('new_email_daily_max', String(all))
      // Settings are kept for a minute, so a fresh instance reads the new one.
      const fresh = await startSibling(memory)
      const send = async (path: string, body: object) => (await request('POST', `${fresh.url}${path}`, {
        headers: { 'x-memory-proxy': PROXY, 'cf-ipcountry': 'US', 'x-memory-client': from() }, body, timeoutMs: 30_000,
      })).status
      const install = async () => {
        const email = newEmail(), claim = `claim-${nonce()}${nonce()}`
        assert.equal(await send('/install/check', { email, claim, computer: 'A laptop' }), 200)
        return await send(`/auth/v1/otp?redirect_to=${encodeURIComponent(`${HOST}/install/approve?claim=${claim}`)}`, { email })
      }
      const website = () => send('/invite/signup', { email: newEmail(), turnstile: 'pass' })
      try {
        const got: number[] = []
        for (let i = 0; i <= share; i++) got.push(await install())
        assert.deepEqual(got, [...Array(share).fill(200), 429], `the installer's, of ${all}`)
        assert.deepEqual([await website(), await website()], [200, 429], `the website's, of ${all}`)
      } finally { await fresh.close() }
    }
  } finally { exec(`delete from memory.setting where name = 'new_email_daily_max';`) }
})

test("the site's sign-in form makes no account and says where to make one", { skip: SKIP }, async () => {
  taken(0)
  const email = newEmail(), r = await call('POST', `${SITE}/auth/v1/otp`, { body: { email, create_user: true, CREATE_USER: true } })
  assert.equal(r.status, 404)
  assert.match(r.data.msg, /heyclyde\.me\/invite/)
  assert.equal(emails(email), 0)
  const fake = await call('POST', `${SITE}/auth/v1/otp?redirect_to=${encodeURIComponent(`${HOST}/install/approve?claim=${'x'.repeat(24)}`)}`, { body: { email, create_user: true } })
  assert.equal(fake.status, 409, 'an install that never asked')
  assert.equal(emails(email), 0)
  assert.equal((await request('POST', `${memory.url}/auth/v1/otp`, { body: { email } })).status, 403, 'only through the Worker')
})

test('deleting and coming back: the same seat and the same month', { skip: SKIP }, async () => {
  taken(8)
  const email = `back${nonce().replace(/\d/g, 'q')}@gmail.com`, id = uid(email)
  assert.equal(await WAYS['app by Google'](email), 'in')
  const month = `date_trunc('month', now() at time zone 'utc')::date`
  exec(`delete from memory.usage where owner_id = '${id}';
    insert into memory.usage (owner_id, period, kind, amount) values ('${id}', ${month}, 'recalls_month', 50), ('${id}', ${month}, 'remembers_month', 7);`)
  const old = session(email)
  assert.equal(await opened(old), 'in')
  assert.equal((await call('DELETE', `${SITE}/me`, { token: old })).status, 200)
  assert.equal(given(), 9, 'the seat stays spent')
  assert.equal(sql(`select count(*)::int as n from memory.account where owner_id = '${id}'`)[0].n, 0)
  assert.ok(!JSON.stringify(sql('select * from memory.free_seat')).includes(email))
  assert.equal(await WAYS.website(newEmail()), 'in', 'the last seat goes to someone else')
  assert.match(await WAYS.website(newEmail()), FULL)
  // Back with another form of the address, which is a new account at Supabase Auth.
  const again = `${email.split('@')[0]}+two@googlemail.com`
  assert.equal(await WAYS.website(again), 'in')
  assert.equal(given(), 10)
  const used = Object.fromEntries(sql(`select kind, amount from memory.usage where owner_id = '${uid(again)}'`).map((r) => [r.kind, Number(r.amount)]))
  assert.deepEqual([used.recalls_month, used.remembers_month], [50, 7])
  const recall = await request('POST', `${memory.url}/mcp`, { headers: bearer(session(again, { client_id: 'c' })), body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: { query: 'tea' } } } })
  assert.match(recall.text, /used all 50 recalls/)
})

test('a deletion racing the same person\'s requests leaves no account and frees no seat', { skip: SKIP }, async () => {
  for (let round = 0; round < 5; round++) {
    taken(0)
    const email = newEmail()
    assert.equal(await WAYS['website by GitHub'](email), 'in')
    const tokens = Array.from({ length: 12 }, () => session(email))
    await Promise.all([call('DELETE', `${SITE}/me`, { token: session(email) }), ...tokens.map((t) => opened(t))])
    await Promise.all(tokens.map((t) => opened(t)))
    assert.equal(sql(`select count(*)::int as n from memory.account where owner_id = '${uid(email)}'`)[0].n, 0, `round ${round}`)
    assert.equal(given(), 1)
    memory.auth.deletedUsers.clear()
  }
})

test('a payment or an invite racing the seat: the plan wins and no account holds both', { skip: SKIP }, async () => {
  for (let round = 0; round < 5; round++) {
    taken(9)
    const email = newEmail(), id = uid(email)
    exec(`insert into memory.account (owner_id, email, email_confirmed, checked) values ('${id}', '${email}', true, true);`)
    const paid = background(`insert into memory.entitlement (owner_id, provider, plan, state, event_at) values ('${id}', 'polar', 'clyde', 'paid', now());`)
    const ask = async () => { for (let i = 0; i < 25; i++) await opened(session(email)) }
    await Promise.all([paid.done, ask(), ask()])
    assert.equal(seatOf(email), false, `payment, round ${round}`)
    assert.equal(await opened(session(email)), 'in')

    const guest = newEmail(), code = `race-${nonce()}`
    exec(`insert into memory.invite (code, plan, label, max_uses) values ('${code}', 'partner', 'Race', 1);
      insert into memory.account (owner_id, email, email_confirmed, checked) values ('${uid(guest)}', '${guest}', true, true);`)
    const [r] = await Promise.all([call('POST', `${SITE}/me/invite/redeem`, { token: session(guest), body: { code } }), ...Array.from({ length: 10 }, () => opened(session(guest)))])
    assert.equal(r.status, 200, r.text)
    assert.equal(seatOf(guest), false, `invite, round ${round}`)
    assert.ok(given() <= 10)
  }
})

test('people already in, paid plans and invites use none of the ten', { skip: SKIP }, async () => {
  taken(10)
  const [owner] = sql(`select email from memory.allowed_email where plan = 'owner' limit 1`)
  assert.equal(await WAYS['app by Google'](owner.email), 'in')
  const guest = newEmail(), code = `seat-${nonce()}`
  exec(`insert into memory.invite (code, plan, label, max_uses) values ('${code}', 'partner', 'Seats', 1);`)
  const sent = await call('POST', `${SITE}/invite/signup`, { body: { email: guest, turnstile: 'pass', code } })
  assert.equal(sent.status, 200, sent.text)
  const token = session(guest)
  assert.equal((await call('POST', `${SITE}/me/invite/redeem`, { token, body: { code } })).status, 200)
  assert.equal(await opened(token), 'in')
  assert.equal(given(), 10)
})

test('with sign-up closed: an invite works, and everyone else hears closed, not full', { skip: SKIP }, async () => {
  taken(0)
  const code = `shut-${nonce()}`
  exec(`insert into memory.invite (code, plan, label, max_uses) values ('${code}', 'partner', 'Shut', 1);`)
  setSetting('open_signup', 'off')
  // Settings are kept for a minute, so a fresh instance reads the new one.
  const shut = await startSibling(memory)
  const to = (method: string, path: string, o: { body?: unknown; token?: string; cookie?: string } = {}) => request(method, `${shut.url}${path}`, {
    headers: { accept: 'application/json', 'x-memory-proxy': PROXY, 'cf-ipcountry': 'US', 'x-memory-client': from(), ...(o.token ? bearer(o.token) : {}), ...(o.cookie ? { cookie: o.cookie } : {}) }, body: o.body, timeoutMs: 30_000,
  })
  try {
    assert.deepEqual(JSON.parse((await to('GET', '/seats')).text), { seats: 'closed' })
    const guest = newEmail(), stranger = newEmail()
    assert.equal((await to('POST', '/invite/signup', { body: { email: guest, turnstile: 'pass', code } })).status, 200)
    const token = session(guest)
    assert.equal((await to('GET', '/me', { token })).status, 403)
    assert.equal((await to('POST', '/me/invite/redeem', { token, body: { code: 'not-a-code' } })).status, 403)
    const redeemed = await to('POST', '/me/invite/redeem', { token, body: { code } })
    assert.equal(redeemed.status, 200, redeemed.text)
    assert.equal((await to('GET', '/me/onboarding', { token: session(guest) })).status, 200)
    for (const [path, body] of [['/invite/signup', { email: stranger, turnstile: 'pass' }], ['/install/check', { email: stranger }]] as const) {
      const r = await to('POST', path, { body })
      assert.equal(r.status, 403)
      assert.match(JSON.parse(r.text).error, /sign-ups are closed/i, path)
    }
    // With Google, in the site and in an app.
    const traded = await to('POST', '/auth/v1/token?grant_type=pkce', { body: { auth_code: provided(stranger, 'google'), code_verifier: 'v' } })
    const site = await to('GET', '/me/onboarding', { token: JSON.parse(traded.text).access_token })
    assert.equal(site.status, 403)
    assert.equal(JSON.parse(site.text).state, 'closed')
    const id = authorization(), start = await to('GET', `/oauth/provider?authorization_id=${id}&provider=google`)
    const cookie = ([] as string[]).concat(start.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ')
    const back = new URL(new URL(String(start.headers.location)).searchParams.get('redirect_to')!)
    const landed = await to('GET', `/oauth/approve${back.search}&code=${provided(stranger, 'google')}`, { cookie })
    assert.equal(JSON.parse(landed.text).state, 'closed', landed.text)
    assert.equal(emails(stranger), 0)
    assert.equal(sql(`select count(*)::int as n from memory.account where email = '${stranger}'`)[0].n, 0)
    assert.equal(given(), 0)
  } finally {
    await shut.close()
    setSetting('open_signup', 'on')
  }
})

test('when mail, sign-in, the count or the key fails, nobody new gets in and they hear to try again', { skip: SKIP }, async () => {
  taken(0)
  const tryAgain = async (what: string, ways: string[]) => {
    for (const way of ways) {
      const email = newEmail()
      assert.match(await WAYS[way](email), /Try again (in a minute|later)|to try again/i, `${what}: ${way}`)
      assert.equal(seatOf(email), false)
    }
    assert.equal(given(), 0, what)
  }
  memory.auth.otpFailure = { status: 500, body: { msg: 'mail is down' } }
  try { await tryAgain('mail', [...byEmail]) } finally { memory.auth.otpFailure = null }
  assert.equal(attempts('sent or fresh'), 0, 'an email that never left counts against nobody')
  // Mail that answers with an error may still have gone out, and its link has to work.
  assert.equal(attempts('passed'), byEmail.size)

  memory.auth.tokenFailure = 503
  try { await tryAgain('sign-in', ['app by Google']) } finally { memory.auth.tokenFailure = null }

  exec(`alter function memory.reserve_email(text, text, text, boolean, boolean, integer, integer, integer) rename to reserve_email_gone;`)
  try { await tryAgain('the count', [...byEmail, 'app by Google']) } finally {
    exec(`alter function memory.reserve_email_gone(text, text, text, boolean, boolean, integer, integer, integer) rename to reserve_email;`)
  }
  exec(`alter table memory.free_seat rename to free_seat_gone;`)
  try {
    assert.match(await WAYS['website by GitHub'](newEmail()), /Try again in a minute|free seat/)
    for (const way of [...byEmail, 'app by Google']) assert.notEqual(await WAYS[way](newEmail()), 'in', way)
  } finally { exec(`alter table memory.free_seat_gone rename to free_seat;`) }
  assert.equal(given(), 0)
  assert.equal(holders(), 0)

  const rename = (was: string, to: string) => exec(`select vault.update_secret(id, null, '${to}') from vault.secrets where name = '${was}';`)
  const mail = emails()
  rename('person_hash_key', 'person_hash_key_gone')
  try { await tryAgain('the key', ways) } finally { rename('person_hash_key_gone', 'person_hash_key') }
  assert.equal(emails(), mail)
})

test('a blocked country is refused while someone is there, and never closes the account', { skip: SKIP }, async () => {
  taken(0)
  const email = newEmail(), DE = { country: 'DE' }
  assert.equal(await WAYS['website by GitHub'](email), 'in')
  const token = session(email), entries = (cf: { country: string }) => call('GET', `${SITE}/me/entries`, { token, cf })
  assert.equal((await entries(US)).status, 200)
  assert.equal((await entries(DE)).status, 451)
  assert.equal((await entries(US)).status, 200)
  assert.equal((await call('GET', `${SITE}/me/export`, { token, cf: DE })).status, 200)
  assert.equal((await call('POST', `${SITE}/auth/v1/token?grant_type=refresh_token`, { body: { refresh_token: 'x' }, cf: DE })).status !== 451, true)
  const other = newEmail()
  for (const [url, body] of [[`${SITE}/invite/signup`, { email: other, turnstile: 'pass' }], [`${SITE}/auth/v1/otp`, { email: other }], [`${HOST}/install/check`, { email: other }]] as const) {
    assert.equal((await call('POST', url, { body, cf: DE })).status, 451, url)
  }
  assert.equal((await call('GET', `${SITE}/me/entries`, { token: session(other), cf: DE })).status, 451)
  assert.equal(sql(`select count(*)::int as n from memory.account where email = '${other}'`)[0].n, 0)
  // Accounts closed the old way open again.
  exec(`update memory.account set country = 'DE' where email = '${email}';`)
  apply(MIGRATION)
  assert.equal(sql(`select country from memory.account where email = '${email}'`)[0].country, null)
  assert.equal((await entries(US)).status, 200)
  assert.equal((await call('DELETE', `${SITE}/me`, { token, cf: DE })).status, 200)
  assert.equal(sql(`select count(*)::int as n from memory.account where email = '${email}'`)[0].n, 0)
})

test('the shared budget stops at $1, and says so', { skip: SKIP }, async () => {
  taken(0)
  const email = newEmail()
  assert.equal(await WAYS['website by GitHub'](email), 'in')
  const spend = (micro: number) => exec(`insert into memory.usage (owner_id, period, kind, amount) values ('${POOL}', date_trunc('month', now() at time zone 'utc')::date, 'free_pool_micro_usd_month', ${micro})
    on conflict (owner_id, period, kind) do update set amount = excluded.amount;`)
  const recall = () => request('POST', `${memory.url}/mcp`, { headers: bearer(session(email, { client_id: 'c' })), body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: { query: 'tea' } } } })
  try {
    spend(900_000)
    assert.doesNotMatch((await recall()).text, /AI budget/)
    spend(1_000_000)
    assert.match((await recall()).text, /free accounts share one monthly AI budget, and it's used up/)
    assert.match(await WAYS.website(newEmail()), FULL)
  } finally {
    exec(`delete from memory.usage where owner_id = '${POOL}';`)
  }
})

test('give_seat_back frees a test seat, and nothing but the database owner may call it', { skip: SKIP }, async () => {
  taken(9)
  const email = newEmail()
  assert.equal(await WAYS['website by GitHub'](email), 'in')
  assert.match(await WAYS.website(newEmail()), FULL)
  assert.equal(sql(`select memory.give_seat_back('${email.toUpperCase()}') as ok`)[0].ok, true)
  assert.equal(given(), 9)
  assert.match(await opened(session(email)), /wasn't made on Clyde's own sign-up page/, 'their open sessions take no seat')
  assert.equal(sql(`select memory.give_seat_back('${email}') as ok`)[0].ok, false)
  assert.equal(await WAYS.website(newEmail()), 'in')
  for (const role of ['anon', 'authenticated', 'memory_tenant', 'memory_console']) {
    const [r] = sql(`select has_function_privilege('${role}', 'memory.give_seat_back(text)', 'execute') as may where exists (select 1 from pg_roles where rolname = '${role}')`)
    if (r) assert.equal(r.may, false, role)
  }
  const [log] = sql(`select target from memory.admin_audit where action = 'free_seat_back' order by id desc limit 1`)
  assert.ok(log && !log.target.includes('@'))
})

test("the installer itself signs a new person up through Clyde's own calls", { skip: SKIP, timeout: 120_000 }, async () => {
  taken(9)
  const served = await serveDoor(door, doorPort), email = newEmail(), run = runInstaller(served.url, email, `pc-${nonce()}`)
  try {
    for (let i = 0; i < 200 && !run.code(); i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(run.code(), run.log())
    for (let i = 0; i < 100 && !emails(email); i++) await new Promise((r) => setTimeout(r, 100))
    const b = door.browser()
    assert.equal(h1(await b.press(await b.open(linkTo(email)), { code: run.code() })), 'Signed in')
    for (let i = 0; i < 300 && !seatOf(email); i++) await new Promise((r) => setTimeout(r, 200))
    assert.ok(seatOf(email), run.log())
    assert.equal(given(), 10)
    const late = runInstaller(served.url, newEmail(), `pc-${nonce()}`)
    try {
      await late.done
      assert.match(late.log(), FULL)
    } finally { await late.stop() }
  } finally {
    await run.stop()
    await served.close()
  }
})

test('no address is in what the function logs', { skip: SKIP }, () => {
  assert.ok(!/s-[0-9a-f]{10}@example\.com/.test(memory.log!()), 'an address was logged')
})
