/** The workspace page's own script, run as the Worker serves it, over a small stand-in page: what it asks before it acts. */
import assert from 'node:assert/strict'
import * as app from '../../../memory/proxy/app.js'
import worker from '../../../memory/proxy/worker.js'

const { DELETED_NOW = '(unset)', KEPT_AFTER = [] } = app as unknown as { DELETED_NOW?: string; KEPT_AFTER?: string[] }

type Call = { method: string; path: string; body: any; token: string }
// res: the whole answer as it is, a promise for one that is still on its way, or a throw for none at all.
type Answer = (c: Call) => { status?: number; data?: unknown; res?: () => Response | Promise<Response> } | undefined
type Saved = { name: string; href: string; blob: Blob; revoked: boolean }
const html = await (await worker.fetch(new Request('https://heyclyde.me/settings', { headers: { accept: 'text/html' } }), { PROXY_SECRET: 'test' })).text()
const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]
const INVITE = 'clyde_pending_invite_v1'
const settle = () => new Promise((r) => setTimeout(r, 20))
const ADA = { access_token: 'ada-1', refresh_token: 'ada-r', user_id: 'u-ada', email: 'ada@example.com', expires_at: Date.now() + 600_000 }
const BEA = { id: 'u-bea', email: 'bea@example.com' }

/** Opens /settings as this browser, signed in as session, at an address ending in search and hash. store: what the browser
 * already keeps. */
async function open(o: { session?: object | null; search?: string; hash?: string; answer?: Answer; store?: Record<string, string> }) {
  const store = o.store ?? {}
  if (o.session) store.clyde_session_v1 = JSON.stringify(o.session)
  const els: Record<string, any> = {}, calls: Call[] = [], saved: Saved[] = [], timers: (() => void)[] = []
  // The files the page made addresses for, and the ones it had the browser save.
  const files: { href: string; blob: Blob; revoked: boolean }[] = [], fileAt = (href: string) => files.find((f) => f.href === href)!
  class PageURL extends URL {
    static override createObjectURL(blob: Blob) { files.push({ href: `blob:clyde/${files.length}`, blob, revoked: false }); return files.at(-1)!.href }
    static override revokeObjectURL(href: string) { fileAt(href).revoked = true }
  }
  const link = () => ({
    href: '', download: '', remove() {}, setAttribute() {},
    click() { const f = fileAt(this.href); assert.ok(!f.revoked, 'the address still works'); saved.push(Object.assign(f, { name: this.download })) },
  })
  const el = (attrs: Record<string, string> = {}) => ({
    innerHTML: '', textContent: '', className: '', value: '', disabled: false, on: {} as Record<string, () => unknown>,
    addEventListener(ev: string, fn: () => unknown) { this.on[ev] = fn },
    getAttribute: (k: string) => attrs[k] ?? null, setAttribute(k: string, v: string) { attrs[k] = v }, removeAttribute(k: string) { delete attrs[k] },
    classList: { add() {}, remove() {}, toggle: () => false },
    buttons: [] as any[],
    querySelectorAll(this: any, q: string) {
      const name = /^button\[(data-[a-z]+)\]$/.exec(q)?.[1]
      if (!name) return []
      return this.buttons = [...String(this.innerHTML).matchAll(new RegExp(`<button[^>]* ${name}="([^"]*)"[^>]*>`, 'g'))].map((m) => el({ [name]: m[1] }))
    },
  })
  els['app-root'] = el({ 'data-view': 'settings', 'data-id': '' })
  const location = { origin: 'https://heyclyde.me', pathname: '/settings', search: o.search ?? '', hash: o.hash ?? '' }
  const storage = () => ({ getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v }, removeItem: (k: string) => { delete store[k] } })
  const document = { body: { ...el(), appendChild() {} }, createElement: link, getElementById: (id: string) => (els[id] ??= el()), querySelectorAll: () => [], addEventListener() {} }
  const history = { replaceState: (_: unknown, __: string, to: string) => { const u = new URL(to, location.origin); location.search = u.search; location.hash = u.hash } }
  const fetch = async (url: string, init: RequestInit = {}) => {
    const call = { method: init.method ?? 'GET', path: url, body: init.body ? JSON.parse(String(init.body)) : null, token: String((init.headers as any)?.authorization ?? '').slice(7) }
    calls.push(call)
    const { status = 200, data = {}, res } = o.answer?.(call) ?? {}
    if (res) return await res()
    return new Response(JSON.stringify(data), { status })
  }
  new Function('document', 'window', 'location', 'localStorage', 'sessionStorage', 'history', 'fetch', 'URL', 'setTimeout', script)(document, { location }, location, storage(), storage(), history, fetch,
    PageURL, (fn: () => void) => timers.push(fn))
  await settle()
  return {
    location, calls, els, store, files, downloads: saved,
    later: () => { for (const fn of timers.splice(0)) fn() },
    sent: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path),
    saved: () => store[INVITE] ?? '',
    session: () => JSON.parse(store.clyde_session_v1 ?? 'null'),
    redeems: () => calls.filter((c) => c.path === '/me/invite/redeem'),
    press: async (id: string) => { assert.ok(els[id]?.on.click, `#${id} is on the page`); await els[id].on.click(); await settle() },
    /** A click whose work is still going on afterwards. */
    tap: async (id: string) => { assert.ok(els[id]?.on.click, `#${id} is on the page`); void els[id].on.click(); await settle() },
  }
}

const FILE = { sha256: 'a'.repeat(64), size: 2_340_000, media_type: 'image/png', created_at: '2027-01-01T00:00:00Z', quests: [],
  notes: [{ id: 'n1', name: 'shot <1>.png', title: 'Login <bug>' }], messages: [{ id: 7, name: 'shot.png', expires_at: '2027-01-15T10:00:00Z' }] }
const USE = { plan: 'clyde', stored_bytes: 2_340_000, stored_limit: 5e9, downloaded_bytes: 0, download_limit: 1e10, file_bytes_under: 15e6, text_only: false, allowed: true, files: [FILE], more: false }

Deno.test('Settings lists the biggest files with what holds them, and deletes one only on the second press', async () => {
  let left = [FILE]
  const p = await open({ session: ADA, answer: (c) => c.path === '/me/files' ? { data: { ...USE, files: left } }
    : c.method === 'DELETE' ? (left = [], { data: { deleted: FILE.sha256, freed_bytes: FILE.size } }) : undefined })
  const shown = () => p.els.files.innerHTML as string
  assert.match(shown(), /2\.3 MB of 5 GB stored, 0 bytes of 10 GB downloaded this month\. Each file is under 15 MB\. Daily database backups can include small text files, up to 256 KB, and leave out larger files and files that aren&#39;t text/)
  assert.match(shown(), /shot &lt;1&gt;\.png.*the note Login &lt;bug&gt;, message #7, until 2027-01-15/)
  const [button] = p.els.files.buttons
  await button.on.click()
  await settle()
  assert.equal(p.sent('DELETE', `/me/files/${FILE.sha256}`).length, 0)
  assert.equal(button.textContent, 'Delete for good')
  await button.on.click()
  await settle()
  assert.equal(p.sent('DELETE', `/me/files/${FILE.sha256}`).length, 1)
  assert.match(shown(), /Deleted\. 2\.3 MB is free again\./)
  assert.ok(!shown().includes('data-file'))
})

Deno.test('Settings says where files go on a plan without them, and gives a Partner no total', async () => {
  const on = async (use: object) => (await open({ session: ADA, answer: (c) => c.path === '/me/files' ? { data: { ...USE, files: [], ...use } } : undefined })).els.files.innerHTML as string
  assert.match(await on({ plan: 'free', allowed: false }), /Your plan stores no files\. Keep them in Google Drive, S3 or R2/)
  assert.match(await on({ plan: 'partner' }), /<p class="cl-hint">2\.3 MB stored, 0 bytes downloaded this month/)
  assert.match(await on({ plan: 'starter', text_only: true }), /under 15 MB, Markdown and text only/)
})

/** The function's answer to an invite someone with a paid plan opens, until they agree. */
const paidPlan: Answer = (c) => c.path !== '/me/invite/redeem' ? undefined
  : c.body.end_paid_plan === true ? { data: { redeemed: true, unlimited: true, label: 'Tea <friends>' } }
  : { status: 409, data: { state: 'ends_paid_plan', error: 'This invite would end your Clyde plan.', plan: 'Clyde', label: 'Tea <friends>', invited_by: 'Wen' } }

Deno.test('the page asks before an invite ends a paid plan, and keeping the plan sends nothing', async () => {
  const p = await open({ session: ADA, search: '?invite=tea-invite&tab=1', answer: paidPlan }), banner = p.els['app-invite-banner']
  assert.match(banner.innerHTML, /would end your Clyde plan/)
  assert.ok(banner.innerHTML.includes('Tea &lt;friends&gt;'), 'the label is text')
  assert.deepEqual(p.redeems().map((c) => c.body), [{ code: 'tea-invite' }], 'no yes was sent for them')
  assert.ok(p.els['app-root'].innerHTML.includes('Agent-only workspace'), 'the page works meanwhile')
  await p.press('btn-invite-keep')
  assert.equal(p.redeems().length, 1)
  assert.equal(p.location.search, '?tab=1')
  assert.equal(banner.className, 'is-hidden')
})

Deno.test('the page sends the yes only when the person gives it', async () => {
  const p = await open({ session: ADA, search: '?invite=tea-invite', answer: paidPlan })
  await p.press('btn-invite-use')
  assert.deepEqual(p.redeems().map((c) => c.body), [{ code: 'tea-invite' }, { code: 'tea-invite', end_paid_plan: true }])
  assert.equal(p.location.search, '')
  assert.match(p.els['app-invite-banner'].textContent, /Partner pass active/)
})

Deno.test('an invite that ends nothing is applied without a question', async () => {
  const p = await open({ session: ADA, search: '?invite=tea-invite', answer: (c) => c.path === '/me/invite/redeem' ? { data: { redeemed: true, unlimited: true, label: 'Tea' } } : undefined })
  assert.equal(p.redeems().length, 1)
  assert.match(p.els['app-invite-banner'].textContent, /Partner pass active/)
})

const HASH = '#access_token=bea-1&refresh_token=bea-r&expires_in=3600'
const userIs = (user: unknown, status = 200) => (c: Call) => c.path === '/auth/v1/user' ? { status, data: user } : undefined

Deno.test('a sign-in link for another account asks before it replaces this one', async () => {
  const stay = await open({ session: ADA, search: '?invite=tea-invite', hash: HASH, answer: userIs(BEA) })
  assert.equal(stay.location.hash, '', 'out of the address bar at once')
  assert.equal(stay.session().user_id, 'u-ada')
  const card = stay.els['app-root'].innerHTML
  assert.ok(card.includes('bea@example.com') && card.includes('ada@example.com'), 'it names both')
  assert.equal(stay.redeems().length, 0, 'nothing happens before the answer')
  await stay.press('btn-keep-account')
  assert.equal(stay.session().access_token, 'ada-1')
  assert.equal(stay.redeems().length, 0, "the other account's invite isn't used here")
  assert.equal(stay.location.search, '')
  assert.ok(stay.els['app-root'].innerHTML.includes('ada@example.com'))

  const go = await open({ session: ADA, hash: HASH, answer: userIs(BEA) })
  await go.press('btn-switch-account')
  assert.deepEqual([go.session().access_token, go.session().user_id, go.session().email], ['bea-1', 'u-bea', 'bea@example.com'])
})

Deno.test('a sign-in link that can not be checked leaves the session as it is', async () => {
  for (const status of [401, 503]) {
    const p = await open({ session: ADA, hash: HASH, answer: userIs({}, status) })
    assert.equal(p.session().access_token, 'ada-1')
    assert.match(p.els['app-invite-banner'].textContent, /still signed in as ada@example\.com/)
  }
})

/** Whose link it is, and an invite that would apply to anyone. */
const inviting = (user: unknown, status = 200): Answer => (c) => c.path === '/me/invite/redeem' ? { data: { redeemed: true, unlimited: true, label: 'Tea' } } : userIs(user, status)(c)

Deno.test("a sign-in link that can not be checked keeps this account, and the link's invite isn't used", async () => {
  for (const status of [401, 403, 503]) {
    const p = await open({ session: ADA, search: '?invite=tea-invite&tab=1', hash: HASH, answer: inviting({}, status) })
    assert.equal(p.session().access_token, 'ada-1')
    assert.equal(p.redeems().length, 0, `${status}: no invite was used`)
    assert.match(p.els['app-invite-banner'].textContent, /still signed in as ada@example\.com/)
    assert.deepEqual([p.location.search, p.saved()], ['?tab=1', ''])
    const again = await open({ store: p.store, search: p.location.search, answer: inviting({}) })
    assert.equal(again.redeems().length, 0, `${status}: nor after a reload`)
  }
})

Deno.test("reloading while the page asks about accounts doesn't use the link's invite", async () => {
  const p = await open({ session: ADA, search: '?invite=tea-invite&tab=1', hash: HASH, answer: inviting(BEA) })
  assert.ok(p.els['app-root'].innerHTML.includes('Switch accounts?'))
  const again = await open({ store: { ...p.store }, search: p.location.search, hash: p.location.hash, answer: inviting(BEA) })
  assert.equal(again.session().user_id, 'u-ada')
  assert.equal(again.redeems().length, 0)
  assert.deepEqual([p.location.search, p.saved()], ['?tab=1', ''])
  // Answered instead, the invite goes to the account it came for.
  await p.press('btn-switch-account')
  assert.deepEqual(p.redeems().map((c) => [c.token, c.body]), [['bea-1', { code: 'tea-invite' }]])
})

Deno.test('staying signed in clears a saved invite and sends none', async () => {
  const p = await open({ session: ADA, store: { [INVITE]: 'tea-invite' }, hash: HASH, answer: inviting(BEA) })
  assert.equal(p.saved(), '', 'none is kept while the page asks')
  // Another tab opened an invite meanwhile.
  p.store[INVITE] = 'oolong-invite'
  await p.press('btn-keep-account')
  assert.deepEqual([p.session().access_token, p.saved(), p.redeems().length], ['ada-1', '', 0])
})

Deno.test('a sign-in link for the same account still brings its invite', async () => {
  const p = await open({ session: ADA, search: '?invite=tea-invite', hash: '#access_token=ada-2', answer: inviting({ id: 'u-ada', email: 'ada@example.com' }) })
  assert.deepEqual(p.redeems().map((c) => [c.token, c.body]), [['ada-2', { code: 'tea-invite' }]])
  assert.equal(p.location.search, '')
})

Deno.test('a sign-in link signs in without a question when nobody is in, or for the same account', async () => {
  const fresh = await open({ session: null, hash: HASH, answer: userIs(BEA) })
  assert.deepEqual([fresh.session().access_token, fresh.session().email], ['bea-1', 'bea@example.com'])
  const again = await open({ session: ADA, hash: '#access_token=ada-2&refresh_token=ada-r2', answer: userIs({ id: 'u-ada', email: 'ada@example.com' }) })
  assert.equal(again.session().access_token, 'ada-2')
})

// ---- Export and delete, on Settings ----

const LINES = ['{"table":"device","row":{"name":"laptop"}}', '{"table":"entry","row":{"title":"Oolong at 90C"}}', '{"table":"message","row":{"text":"tea?"}}'].map((l) => l + '\n')
const NDJSON = { 'content-type': 'application/x-ndjson; charset=utf-8' }
/** The export as the function sends it, a piece at a time. breaks: it stops with an error after the first piece. */
const streamed = (breaks = false) => () => {
  let n = 0
  return new Response(new ReadableStream({
    async pull(c) {
      await new Promise((r) => setTimeout(r, 1))
      if (breaks && n === 1) c.error(new TypeError('network error'))
      else if (n < LINES.length) c.enqueue(new TextEncoder().encode(LINES[n++]))
      else c.close()
    },
  }), { headers: NDJSON })
}
const exports = (res: () => Response | Promise<Response>): Answer => (c) => c.path === '/me/export' ? { res } : undefined
const deletes = (a: ReturnType<Answer>): Answer => (c) => c.path === '/me' && c.method === 'DELETE' ? a : undefined
const errorIn = (el: any) => { assert.match(el.className, /app-banner--bad/); return String(el.textContent) }

Deno.test('Settings no longer says there is nothing to do here', async () => {
  const p = await open({ session: ADA }), page = p.els['app-root'].innerHTML
  assert.ok(page.includes('Export my notes') && page.includes('Delete my account'))
  assert.ok(!/no settings forms/i.test(html) && !/Clyde is read-only on the web|web UI is read-only|Read-only web UI/i.test(html))
})

Deno.test('the export is saved once all of it has arrived', async () => {
  const p = await open({ session: ADA, answer: exports(streamed()) })
  await p.press('btn-export')
  assert.deepEqual(p.sent('GET', '/me/export').map((c) => c.token), ['ada-1'])
  assert.deepEqual(p.downloads.map((d) => d.name), ['clyde-export.ndjson'])
  assert.equal(await p.downloads[0].blob.text(), LINES.join(''))
  assert.match(p.els['export-msg'].className, /app-banner--ok/)
  assert.equal(p.els['btn-export'].disabled, false)
  p.later()
  assert.ok(p.files.every((f) => f.revoked), 'the address is given back')
})

Deno.test('a second click while the export runs asks for nothing more', async () => {
  let go = () => {}
  const p = await open({ session: ADA, answer: exports(() => new Promise((r) => { go = () => r(streamed()()) })) })
  await p.tap('btn-export')
  assert.equal(p.els['btn-export'].disabled, true)
  await p.tap('btn-export')
  assert.equal(p.downloads.length, 0, 'nothing is saved before the answer')
  go()
  await settle()
  assert.deepEqual([p.sent('GET', '/me/export').length, p.downloads.length], [1, 1])
})

Deno.test('an export that fails says so and saves nothing', async () => {
  const json = (status: number, error: string) => () => Response.json({ error }, { status })
  const cases: [string, () => Response | Promise<Response>, RegExp][] = [
    ['500', json(500, 'The tea <b>spilled</b>.'), /The tea <b>spilled<\/b>\./],
    ['503', json(503, 'Try the kettle again in a minute.'), /kettle/],
    ['a gateway page', () => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }), /HTTP 502/],
    ['a page that says 200', () => new Response('<html>Sign in to the wifi</html>', { headers: { 'content-type': 'text/html' } }), /wasn't an export/],
    ['a stream that breaks off', streamed(true), /stopped before it finished/],
    ['no answer', () => { throw new TypeError('Failed to fetch') }, /couldn't be reached/],
  ]
  for (const [name, res, says] of cases) {
    const p = await open({ session: ADA, answer: exports(res) })
    await p.press('btn-export')
    const said = errorIn(p.els['export-msg'])
    assert.match(said, says, name)
    assert.match(said, /nothing was downloaded/, name)
    assert.equal(p.els['export-msg'].innerHTML, '', `${name}: it is text`)
    assert.deepEqual([p.files.length, p.downloads.length], [0, 0], `${name}: no file`)
    assert.equal(p.session().access_token, 'ada-1', name)
    assert.equal(p.els['btn-export'].disabled, false, `${name}: it can be tried again`)
  }
})

Deno.test('an export whose session has ended asks for a sign-in and saves nothing', async () => {
  const p = await open({ session: { ...ADA, refresh_token: '' }, answer: exports(() => Response.json({ error: 'no' }, { status: 401 })) })
  await p.press('btn-export')
  assert.match(p.els['app-root'].innerHTML, /Your session expired/)
  assert.deepEqual([p.files.length, p.session()], [0, null])
})

Deno.test('deleting asks first, says what stays, and keeping the account sends nothing', async () => {
  const p = await open({ session: { ...ADA, email: 'ada<img src=x>@example.com' }, answer: deletes({ data: { deleted: 'u-ada' } }) })
  const before = p.calls.length
  await p.press('btn-delete')
  const card = p.els['delete-ask'].innerHTML
  assert.ok(card.includes('ada&lt;img src=x&gt;@example.com') && !card.includes('<img'), 'the address is text')
  for (const says of [DELETED_NOW, ...KEPT_AFTER]) assert.ok(card.includes(says.replaceAll("'", '&#39;')), says)
  assert.ok(card.includes('Keep my account') && card.includes('Yes, delete my account'))
  assert.equal(p.calls.length, before, 'asking sends nothing')
  await p.press('btn-delete-keep')
  assert.equal(p.calls.length, before, 'nor does keeping it')
  assert.match(p.els['delete-ask'].className, /is-hidden/)
  assert.equal(p.session().access_token, 'ada-1')
})

Deno.test('what the page says stays covers every kind of record that does', () => {
  const said = KEPT_AFTER.join('\n')
  for (const kind of [/database backups, for up to 7 days/, /free seat: we keep a code made from your email address, not the address itself \(a keyed hash\), and that month's use counts/, /sign-up attempt and token-revocation records.*24 hours/,
    /anonymous log entry.*no email address or notes/, /paid plan: a record to cancel your subscription/, /allowlist/]) assert.match(said, kind)
})

Deno.test('what the page says stays names the network address, failed sign-ins, returned seats and OAuth apps', async () => {
  const short = KEPT_AFTER.find((k) => k.includes('token-revocation')) ?? '', log = KEPT_AFTER.find((k) => k.includes('log entry')) ?? ''
  for (const w of [/failed sign-in/i, /network \(IP\) address/, /one-way code replaces your email address/, /24 hours and the next cleanup/]) assert.match(short, w)
  for (const w of [/your account was deleted/, /free seat was returned/, /one-way code/, /no email address or notes/, /name, ID, and callback address of any app you approved or denied through OAuth/,
    /not who did it/, /don't expire/]) assert.match(log, w)
  const p = await open({ session: ADA })
  await p.press('btn-delete')
  for (const says of [short, log]) assert.ok(p.els['delete-ask'].innerHTML.includes(says.replaceAll("'", '&#39;')), says)
})

Deno.test('a yes deletes once, and signs this browser out', async () => {
  let go = () => {}
  const p = await open({ session: ADA, search: '?tab=1', answer: deletes({ res: () => new Promise((r) => { go = () => r(Response.json({ deleted: 'u-ada' })) }) }) })
  await p.press('btn-delete')
  p.store[INVITE] = 'tea-invite'
  for (const id of ['btn-delete-yes', 'btn-delete-yes', 'btn-delete-keep', 'btn-export']) await p.tap(id)
  assert.equal(p.sent('GET', '/me/export').length, 0)
  assert.equal(p.session().access_token, 'ada-1', 'still signed in until it is done')
  go()
  await settle()
  assert.deepEqual(p.sent('DELETE', '/me').map((c) => c.token), ['ada-1'])
  assert.deepEqual(p.store, {}, 'nothing of it is left in the browser')
  assert.equal(p.location.search, '')
  const page = p.els['app-root'].innerHTML
  assert.match(page, /Your account is deleted/)
  assert.ok(!page.includes('btn-delete'))
  assert.ok(p.els['app-user-bar'].innerHTML.includes('Sign in'), 'the bar is signed out')
})

Deno.test('an empty 204 is a yes too', async () => {
  const p = await open({ session: ADA, answer: deletes({ res: () => new Response(null, { status: 204 }) }) })
  await p.press('btn-delete')
  await p.press('btn-delete-yes')
  assert.equal(p.session(), null)
  assert.match(p.els['app-root'].innerHTML, /Your account is deleted/)
})

Deno.test("a deletion that is refused or fails keeps the session and says why", async () => {
  const cases: [string, ReturnType<Answer>, RegExp][] = [
    ['403', { status: 403, data: { error: 'This <b>account</b> cannot be deleted.' } }, /wasn't deleted\. This <b>account<\/b> cannot be deleted\./],
    ['500', { status: 500, data: { error: 'The kettle broke.' } }, /couldn't confirm.*The kettle broke\./],
    ['no answer', { res: () => { throw new TypeError('Failed to fetch') } }, /couldn't confirm.*couldn't be reached/],
  ]
  for (const [name, a, says] of cases) {
    const p = await open({ session: ADA, answer: deletes(a) })
    await p.press('btn-delete')
    await p.press('btn-delete-yes')
    assert.match(errorIn(p.els['delete-msg']), says, name)
    assert.equal(p.els['delete-msg'].innerHTML, '', `${name}: it is text`)
    assert.equal(p.session().access_token, 'ada-1', name)
    assert.ok(!p.els['app-root'].innerHTML.includes('Your account is deleted'), name)
    assert.deepEqual([p.els['btn-delete-yes'].disabled, p.els['btn-delete-keep'].disabled, p.els['btn-export'].disabled], [false, false, false], name)
  }
})

Deno.test('an account this page was not drawn for is never deleted or exported', async () => {
  const p = await open({ session: ADA, answer: deletes({ data: { deleted: 'u-bea' } }) })
  await p.press('btn-delete')
  // Another tab signs in to a different account.
  p.store.clyde_session_v1 = JSON.stringify({ ...ADA, access_token: 'bea-1', user_id: BEA.id, email: BEA.email })
  await p.press('btn-delete-yes')
  await p.press('btn-export')
  assert.deepEqual([p.sent('DELETE', '/me').length, p.sent('GET', '/me/export').length], [0, 0])
  assert.match(errorIn(p.els['delete-msg']), /different account/)
  assert.equal(p.session().access_token, 'bea-1')
})

Deno.test('a running export holds the deletion back', async () => {
  const p = await open({ session: ADA, answer: (c) => c.path === '/me/export' ? { res: () => new Promise(() => {}) } : undefined })
  await p.press('btn-delete')
  await p.tap('btn-export')
  await p.press('btn-delete-yes')
  assert.equal(p.sent('DELETE', '/me').length, 0)
  assert.match(p.els['delete-msg'].textContent, /export is still running/)
})

const BEAS = { ...ADA, access_token: 'bea-1', refresh_token: 'bea-r', user_id: BEA.id, email: BEA.email }

Deno.test('an export that arrives empty or stops inside a line is not saved', async () => {
  const cases: [string, string][] = [['empty', ''], ['cut inside a line', LINES.join('').slice(0, -9)], ['cut just before the last line ends', LINES.join('').slice(0, -1)]]
  for (const [name, body] of cases) {
    const p = await open({ session: ADA, answer: exports(() => new Response(body, { headers: NDJSON })) })
    await p.press('btn-export')
    assert.match(errorIn(p.els['export-msg']), /nothing was downloaded.*incomplete.*support@heyclyde\.me/, name)
    assert.deepEqual([p.files.length, p.downloads.length], [0, 0], `${name}: no file`)
    assert.equal(p.els['btn-export'].disabled, false, `${name}: it can be tried again`)
  }
})

Deno.test('every failed export says where to get help', async () => {
  for (const res of [() => Response.json({ error: 'The kettle broke.' }, { status: 500 }), streamed(true), () => { throw new TypeError('Failed to fetch') }]) {
    const p = await open({ session: ADA, answer: exports(res) })
    await p.press('btn-export')
    assert.match(errorIn(p.els['export-msg']), /support@heyclyde\.me/)
  }
})

Deno.test('only an answer that names this account counts as deleted', async () => {
  const cases: [string, () => Response][] = [
    ['a page', () => new Response('<html>Sign in to the wifi</html>', { headers: { 'content-type': 'text/html' } })],
    ['another account', () => Response.json({ deleted: BEA.id })],
    ['no account', () => Response.json({ ok: true })],
    ['null', () => Response.json(null)],
    ['nothing', () => new Response('', { status: 200 })],
  ]
  for (const [name, res] of cases) {
    const p = await open({ session: ADA, answer: deletes({ res }) })
    await p.press('btn-delete')
    await p.press('btn-delete-yes')
    assert.match(errorIn(p.els['delete-msg']), /couldn't confirm.*wasn't the one this page expected/, name)
    assert.equal(p.session()?.access_token, 'ada-1', `${name}: still signed in`)
    assert.ok(!p.els['app-root'].innerHTML.includes('Your account is deleted'), name)
    assert.equal(p.els['btn-delete-yes'].disabled, false, name)
  }
})

Deno.test('an account the page can not name is not deleted', async () => {
  const p = await open({ session: { ...ADA, user_id: '' }, answer: (c) => c.path === '/auth/v1/user' ? { status: 503 } : deletes({ data: { deleted: 'u-ada' } })(c) })
  await p.press('btn-delete')
  await p.press('btn-delete-yes')
  assert.equal(p.sent('DELETE', '/me').length, 0)
  assert.match(errorIn(p.els['delete-msg']), /which account this is/)
})

Deno.test('a different account signed in while the deletion ran keeps its session and its invite', async () => {
  let go = () => {}
  const p = await open({ session: ADA, answer: deletes({ res: () => new Promise((r) => { go = () => r(Response.json({ deleted: 'u-ada' })) }) }) })
  await p.press('btn-delete')
  await p.tap('btn-delete-yes')
  // Another tab signs in to a different account and opens an invite for it.
  const theirs = { clyde_session_v1: JSON.stringify({ ...BEAS, email: 'bea<img src=x>@example.com' }), [INVITE]: 'oolong-invite' }
  Object.assign(p.store, theirs)
  go()
  await settle()
  assert.deepEqual(p.store, theirs)
  const page = p.els['app-root'].innerHTML, bar = p.els['app-user-bar'].innerHTML
  assert.match(page, /Your account is deleted/)
  assert.match(page, /now signed in to a different account.*bea&lt;img src=x&gt;@example\.com/)
  assert.match(page, /href="\/settings"[^>]*>Open Settings for that account/)
  assert.ok(!/signed out/.test(page) && !page.includes('<img'), page)
  assert.ok(!bar.includes('ada@example.com') && bar.includes('bea&lt;img'), bar)
})

Deno.test('a switch of accounts while a refused request is sorted out stops it, and the other account is left alone', async () => {
  const refreshed = { access_token: 'ada-2', refresh_token: 'ada-r2', expires_in: 3600, user: { id: 'u-ada', email: 'ada@example.com' } }
  for (const [method, path, button, msg] of [['GET', '/me/export', 'btn-export', 'export-msg'], ['DELETE', '/me', 'btn-delete-yes', 'delete-msg']]) {
    // When the other tab signs in: while the first request is out, or while the token is renewed, which then works or doesn't.
    for (const [when, renewed] of [['request', 200], ['renewal', 200], ['renewal', 400]] as const) {
      const at = `${method}, switched during the ${when} (${renewed})`, store: Record<string, string> = {}
      const other = () => { store.clyde_session_v1 = JSON.stringify(BEAS) }
      const p = await open({ session: ADA, store, answer: (c) => {
        if (c.path === path && c.method === method) {
          if (when === 'request') other()
          return c.token === 'ada-1' ? { status: 401 } : path === '/me' ? { data: { deleted: c.token.startsWith('bea') ? BEA.id : 'u-ada' } } : { res: streamed() }
        }
        if (c.path.startsWith('/auth/v1/token')) { other(); return { status: renewed, data: renewed === 200 ? refreshed : {} } }
      } })
      await p.press('btn-delete')
      await p.press(button)
      assert.deepEqual(p.sent(method, path).map((c) => c.token), ['ada-1'], `${at}: not sent again`)
      assert.ok(!p.calls.some((c) => c.token.startsWith('bea')), `${at}: nothing goes out as the other account`)
      assert.deepEqual(p.session(), BEAS, `${at}: its session is untouched`)
      assert.match(errorIn(p.els[msg]), /different account/, at)
      assert.equal(p.files.length, 0, at)
    }
  }
})

Deno.test('a renewal that ends after a sign-out does not sign back in', async () => {
  const store: Record<string, string> = {}
  const p = await open({ session: ADA, store, answer: (c) => {
    if (c.path === '/me/export') return { status: 401 }
    if (c.path.startsWith('/auth/v1/token')) { delete store.clyde_session_v1; return { data: { access_token: 'ada-2', refresh_token: 'ada-r2', user: { id: 'u-ada' } } } }
  } })
  await p.press('btn-export')
  assert.equal(p.session(), null)
  assert.equal(p.sent('GET', '/me/export').length, 1)
})

Deno.test("the page after a deletion has the one line that takes Clyde off a computer, whoever is signed in now", async () => {
  const LINE = 'curl -fsSL https://heyclyde.me/uninstall | sh'
  for (const other of [false, true]) {
    const store: Record<string, string> = {}
    const p = await open({ session: ADA, store, answer: deletes({ res: () => {
      if (other) store.clyde_session_v1 = JSON.stringify(BEAS)
      return Response.json({ deleted: 'u-ada' })
    } }) })
    await p.press('btn-delete')
    await p.press('btn-delete-yes')
    const page = p.els['app-root'].innerHTML
    assert.match(page, /Your account is deleted/)
    assert.equal(/signed in to a different account/.test(page), other)
    assert.ok(page.includes(`<code>${LINE}</code>`) && page.includes(`data-copy="${LINE}"`), 'the line, with a Copy button')
    assert.match(page, /removes only what the installer added and restores your apps' own settings/)
    assert.ok(page.includes("If an older installer kept no record of a setting, it goes back to the app's default."), 'what an older install gets')
    assert.doesNotMatch(page.replaceAll(LINE, ''), /\bmemory\b/i)
  }
})

Deno.test('what the page says stays covers sign-in records, app registrations and links nobody opened', async () => {
  const p = await open({ session: ADA })
  await p.press('btn-delete')
  const card = p.els['delete-ask'].innerHTML
  for (const w of [/started and never finished, by email link, Google, or GitHub\. Supabase Auth may keep a record of these, which can include a user ID and, if Google or GitHub had already answered, their token\./, /network \(IP\) address and your browser or app name with each one, and deletes those when your account is deleted/,
    /registration of every app.*name, its callback address, and the dates, with no person or email address attached.*don&#39;t expire/,
    /nobody opened it, or it was opened after sign-ups closed: no Clyde account was created.*if it was opened, the sign-in record.*until you email support@heyclyde\.me.*24 hours and the next cleanup/]) assert.match(card, w)
  assert.doesNotMatch(card, /\bmemory\b|\u2014/i)
})

Deno.test('what the page says stays covers a new person refused while closed, and one who came when the seats were full', async () => {
  const p = await open({ session: ADA })
  await p.press('btn-delete')
  const card = p.els['delete-ask'].innerHTML
  for (const w of [/GitHub username that Google or GitHub sent are deleted then too/,
    /sign in with Google or GitHub while sign-ups are closed: no Clyde account is made.*name, profile picture, and Google or GitHub account ID.*network \(IP\) address and browser or app name, until you email support@heyclyde\.me.*Neither has your email address\. Both expire after 24 hours\. The next cleanup clears the sign-up attempt, and the next app sign-in request from anyone clears/,
    /no free seat is left.*opened after the last one was taken: a Clyde account with your email address and no seat.*sign in to Settings \(heyclyde\.me\/settings\) to export or delete.*masked version of your email address.*the terminal finishes connecting.*The installer, when it&#39;s refused before a link is sent: a sign-up attempt.*No email is sent.*email form with a password, leaves the same attempt.*email form without a password: only a daily count, with nothing tied to you/,
    /Once your account is deleted, a one-way code replaces your email address in sign-up attempts/]) assert.match(card, w)
  // Plain text, so the card and /privacy hold the same words.
  assert.ok(KEPT_AFTER.every((k) => !/[<>&\u2014]/.test(k)))
  assert.doesNotMatch(card, /\bmemory\b|\u2014/i)
})
