/** The workspace page's own script, run as the Worker serves it, over a small stand-in page: what it asks before it acts. */
import assert from 'node:assert/strict'
import worker from '../../../memory/proxy/worker.js'

type Call = { method: string; path: string; body: any; token: string }
type Answer = (c: Call) => { status?: number; data?: unknown } | undefined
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
  const els: Record<string, any> = {}, calls: Call[] = []
  const el = (attrs: Record<string, string> = {}) => ({
    innerHTML: '', textContent: '', className: '', value: '', disabled: false, on: {} as Record<string, () => unknown>,
    addEventListener(ev: string, fn: () => unknown) { this.on[ev] = fn },
    getAttribute: (k: string) => attrs[k] ?? null, setAttribute(k: string, v: string) { attrs[k] = v }, removeAttribute(k: string) { delete attrs[k] },
    classList: { add() {}, remove() {}, toggle: () => false },
  })
  els['app-root'] = el({ 'data-view': 'settings', 'data-id': '' })
  const location = { origin: 'https://heyclyde.me', pathname: '/settings', search: o.search ?? '', hash: o.hash ?? '' }
  const storage = () => ({ getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v }, removeItem: (k: string) => { delete store[k] } })
  const document = { body: el(), getElementById: (id: string) => (els[id] ??= el()), querySelectorAll: () => [], addEventListener() {} }
  const history = { replaceState: (_: unknown, __: string, to: string) => { const u = new URL(to, location.origin); location.search = u.search; location.hash = u.hash } }
  const fetch = async (url: string, init: RequestInit = {}) => {
    const call = { method: init.method ?? 'GET', path: url, body: init.body ? JSON.parse(String(init.body)) : null, token: String((init.headers as any)?.authorization ?? '').slice(7) }
    calls.push(call)
    const { status = 200, data = {} } = o.answer?.(call) ?? {}
    return new Response(JSON.stringify(data), { status })
  }
  new Function('document', 'window', 'location', 'localStorage', 'sessionStorage', 'history', 'fetch', script)(document, { location }, location, storage(), storage(), history, fetch)
  await settle()
  return {
    location, calls, els, store,
    saved: () => store[INVITE] ?? '',
    session: () => JSON.parse(store.clyde_session_v1 ?? 'null'),
    redeems: () => calls.filter((c) => c.path === '/me/invite/redeem'),
    press: async (id: string) => { assert.ok(els[id]?.on.click, `#${id} is on the page`); await els[id].on.click(); await settle() },
  }
}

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
