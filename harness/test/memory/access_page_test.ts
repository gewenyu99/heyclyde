/**
 * The Access page (heyclyde.me/access), run with `deno test`: the Worker serves it like the workspace's other pages, holding no
 * data, and what it draws from the owner's data can't become markup. access_page.test.ts drives it against the real routes.
 */
import assert from 'node:assert/strict'
import { accessClient } from '../../../memory/proxy/access-app.js'
import { socialClient } from '../../../memory/proxy/social.js'
import worker from '../../../memory/proxy/worker.js'

const ENV = { PROXY_SECRET: 'test-proxy-secret' }
let sent: string[] = []
const at = (path: string, init: RequestInit = {}) => {
  sent = []
  globalThis.fetch = ((input: string) => {
    sent.push(String(input))
    return Promise.resolve(Response.json({ error: 'Sign in to use /me.' }, { status: 401 }))
  }) as typeof fetch
  return worker.fetch(new Request(`https://heyclyde.me${path}`, init), ENV)
}
const HTML = { headers: { accept: 'text/html,application/xhtml+xml' } }
const scriptOf = (html: string) => /<script nonce="[^"]+">([\s\S]*?)<\/script>\s*<\/body>/.exec(html)?.[1] ?? ''
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

Deno.test('/access is a page of the workspace that holds no data and loads nothing from elsewhere', async () => {
  const r = await at('/access', HTML), html = await r.text()
  assert.equal(r.status, 200)
  assert.equal(sent.length, 0, 'the page is the same for everyone: the function is asked for nothing')
  assert.match(String(r.headers.get('content-type')), /^text\/html/)
  assert.match(String(r.headers.get('cache-control')), /\bno-store\b/)
  const csp = String(r.headers.get('content-security-policy'))
  assert.match(csp, /script-src 'nonce-/)
  assert.doesNotMatch(csp, /https:|unsafe-inline/)
  assert.doesNotMatch(html, /<script[^>]*\ssrc=|<link[^>]*rel="stylesheet"|\bstyle\s*=/i)
  assert.match(html, /<title>Access · Clyde<\/title>/)
  assert.match(html, /<a class="cl-nav__item is-current" href="\/access" aria-current="page">Access<\/a>/)
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
  assert.doesNotMatch(text, /\bmemory\b/i)
  new Function(scriptOf(html))
})

Deno.test('a browser at /me/access lands on the page, and every call that carries a token or asks for data goes to the function', async () => {
  const r = await at('/me/access', HTML)
  assert.deepEqual([r.status, r.headers.get('location'), sent.length], [302, '/access', 0])
  for (const [path, init] of [['/me/access', { headers: { accept: 'text/html', authorization: 'Bearer x' } }], ['/me/access', {}], ['/me/access/groups', HTML],
    ['/me/access/groups/1/accept', { method: 'POST', body: '{}', ...HTML }]] as [string, RequestInit][]) {
    assert.equal((await at(path, init)).status, 401, path)
    assert.equal(sent.length, 1, path)
  }
  // The sign-in brings the owner back to it.
  let to = ''
  const store: Record<string, string> = {}
  const win = {
    crypto, fetch, location: { origin: 'https://heyclyde.me', assign: (u: string) => (to = u) },
    sessionStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => (store[k] = v), removeItem: (k: string) => delete store[k] },
  }
  await socialClient(win).begin('google', '/access')
  assert.ok(to)
  assert.ok(Object.values(store)[0].includes('/access'), Object.values(store)[0])
})

Deno.test('signed out, the page asks for a sign-in and calls no route', async () => {
  const script = scriptOf(await (await at('/access', HTML)).text())
  const els: Record<string, any> = {}, asked: string[] = []
  const mk = () => ({ innerHTML: '', textContent: '', className: '', value: '', setAttribute() {}, getAttribute: () => null, removeAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], focus() {} })
  const doc = { getElementById: (id: string) => (els[id] ??= { ...mk(), getAttribute: (k: string) => id === 'app-root' && k === 'data-view' ? 'access' : null }), querySelectorAll: () => [], addEventListener() {}, createElement: mk, body: { appendChild() {} } }
  const location = { origin: 'https://heyclyde.me', pathname: '/access', search: '', hash: '' }
  const win = { location, addEventListener() {}, crypto, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } }
  new Function('window', 'document', 'localStorage', 'sessionStorage', 'location', 'history', 'fetch', script)(win, doc, { getItem: () => null, setItem() {}, removeItem() {} },
    win.sessionStorage, location, { replaceState() {} }, (u: string) => { asked.push(u); return Promise.resolve(Response.json({})) })
  await new Promise((r) => setTimeout(r, 20))
  assert.match(els['app-root'].innerHTML, /signin-box/)
  assert.deepEqual(asked.filter((u) => u.startsWith('/me')), [])
})

// Every string an agent, an app or a person can choose, as markup that would run.
const BAD = `"><img src=x onerror=alert(1)><script>alert(2)</script>'`
const clientOver = (data: Record<string, unknown>, posts: unknown[] = []) => accessClient({
  esc, time: (t: string) => `<time>${esc(t)}</time>`,
  api: (path: string, opts?: { method?: string; body?: string }) => {
    if (opts?.method === 'POST') posts.push([path, JSON.parse(opts.body!)])
    return Promise.resolve(data[path.split('?')[0]] ?? {})
  },
})
const group = (over: Record<string, unknown> = {}) => ({ id: 'g-1', name: 'evals', members: ['principal:box'], topic_tags: [], decided_by: 'proposed', reason: null, created_by: 'a', created_principal: 'box',
  revocation_epoch: 3, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', deleted_at: null, ...over })
const box = (over: Record<string, unknown> = {}) => ({ principal: 'box', kind: 'computer', name: 'box', device_id: 4, last_seen: null, revoked: false, selectors: ['principal:box', 'device:4'], agents: [], role_tags: [],
  quarantined_at: null, reason: null, policy_version: 0, updated_at: null, ...over })

Deno.test('nothing an agent, an app or a person wrote becomes markup, in any state of the page', async () => {
  const c = clientOver({
    '/me/access/groups': { groups: [
      group({ id: BAD, name: BAD, reason: BAD, created_by: BAD, created_principal: BAD, topic_tags: [BAD], members: [BAD, `principal:${BAD}`, `role:${BAD}`, `device:${BAD}`, 'principal:box'], created_at: BAD }),
      group({ id: 'g-2', name: BAD, decided_by: 'human' }), group({ id: 'g-3', name: BAD, members: [BAD], deleted_at: BAD }),
    ] },
    '/me/access/principals': { principals: [box({ principal: `oauth:${BAD}`, kind: 'app', name: BAD, selectors: [`principal:oauth:${BAD}`], agents: [BAD], role_tags: [BAD] }), box({ quarantined_at: BAD, agents: [BAD] })] },
    '/me/messages/needs-human': { messages: [{ id: 1, sender: BAD, recipient: BAD, body: BAD, about: BAD, created_at: BAD }] },
    '/me/access/audit': { audit: ['accept', 'members', 'delete', 'propose', 'reset', BAD].map((action) => ({ actor: BAD, target_type: 'group', target_id: BAD, action, old_state: null, new_state: { name: BAD, readers: BAD }, reason: BAD, created_at: BAD }))
      .concat(['roles', 'quarantine', 'release'].map((action) => ({ actor: 'owner', target_type: 'principal', target_id: BAD, action, old_state: null, new_state: { role_tags: [BAD] } as any, reason: BAD, created_at: BAD }))) },
  })
  await c.load()
  const safe = (what: string) => {
    const html = c.html()
    assert.ok(html.includes('&lt;img src=x'), what)
    assert.doesNotMatch(html, /<img|<script|onerror=alert\(1\)>[^&]*</i, what)
    // No attribute was closed early: every tag is one this page writes, with the attributes it writes.
    for (const [, tag, attrs] of html.matchAll(/<([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>/gi)) {
      assert.match(tag, /^(section|div|h2|h3|span|p|article|button|ul|li|small|strong|details|summary|label|input|select|optgroup|option|time)$/, what)
      for (const [name] of attrs.replace(/="[^"]*"/g, '').matchAll(/[a-z-]+/gi)) {
        assert.match(name, /^(class|id|title|type|for|value|label|role|disabled|maxlength|autocapitalize|autocomplete|spellcheck|placeholder|aria-[a-z]+|data-[a-z]+)$/, `${what}: <${tag} ${name}>`)
      }
    }
    assert.equal((html.match(/</g) ?? []).length, (html.match(/<\/?[a-z0-9]+(?:\s+[a-z-]+(?:="[^"]*")?)*\s*>/gi) ?? []).length, `${what}: every < opens a tag of the page's own`)
  }
  safe('as loaded')
  await c.act('edit', { id: BAD })
  safe('editing')
  await c.act('ask', { key: `shut:oauth:${BAD}` })
  safe('asking twice')
})

Deno.test('a line of the audit that a restore left without its states claims nothing it no longer knows', async () => {
  const line = (target_type: string, action: string, target_id: string) => ({ actor: 'owner', target_type, target_id, action, old_state: null, new_state: null, reason: '[redacted]', created_at: '2026-12-01T00:00:00Z' })
  const c = clientOver({ '/me/access/audit': { audit: [line('entry', 'apply', 'obs-1'), line('quest', 'apply', '7'), line('principal', 'roles', 'box'), line('group', 'accept', 'g-1')] } })
  await c.load()
  const html = c.html()
  for (const said of ['You changed who reads note obs-1', 'You changed who reads quest #7', 'You changed the roles of box', 'You confirmed the group g-1']) assert.ok(html.includes(said), said)
  assert.doesNotMatch(html, /all your agents read|to none/)
})

Deno.test('a proposal with members of the old kind is confirmed only once they are replaced', async () => {
  const posts: unknown[] = []
  const c = clientOver({ '/me/access/groups': { groups: [group({ members: ['agent:reviewer', 'type:review', 'principal:box'] })] }, '/me/access/principals': { principals: [box(), box({ principal: 'desk', name: 'desk', device_id: 5, selectors: ['principal:desk', 'device:5'], role_tags: ['grader'] })] } }, posts)
  await c.load()
  let html = c.html()
  assert.equal((html.match(/ac-chip--old/g) ?? []).length, 2)
  assert.match(html, /matches no one/)
  assert.doesNotMatch(html, /data-act="accept"/, 'no way to confirm it as it stands')
  await c.act('edit', { id: 'g-1' })
  html = c.html()
  assert.match(html, /Left out, since they match no one: agent:reviewer, type:review/)
  for (const v of ['principal:desk', 'device:5', 'device:4', 'role:grader']) assert.ok(html.includes(`<option value="${v}">`), v)
  assert.ok(!html.includes('<option value="principal:box">'), 'one that is in it already')
  await c.act('drop', { member: 'principal:box' })
  assert.match(c.html(), /data-act="save" data-id="g-1" disabled/)
  assert.equal((await c.act('save', { id: 'g-1' })), null)
  assert.equal((await c.act('add', {}, ''))!.kind, 'warn')
  await c.act('add', {}, 'role:grader')
  await c.act('save', { id: 'g-1' })
  assert.deepEqual(posts, [['/me/access/groups/g-1/accept', { expected_epoch: 3, members: ['role:grader'] }]])
})

Deno.test('what cannot be undone takes a second press', async () => {
  const posts: unknown[] = []
  const c = clientOver({ '/me/access/groups': { groups: [group({ decided_by: 'human' })] }, '/me/access/principals': { principals: [box({ policy_version: 2 })] } }, posts)
  await c.load()
  assert.doesNotMatch(c.html(), /data-act="(delete|quarantine)"/)
  await c.act('ask', { key: 'delete:g-1' })
  assert.match(c.html(), /data-act="delete" data-id="g-1" data-version="3"/)
  await c.act('ask', { key: 'shut:box' })
  assert.doesNotMatch(c.html(), /data-act="delete"/)
  assert.match(c.html(), /data-act="quarantine" data-principal="box" data-version="2"/)
  await c.act('unask', {})
  assert.doesNotMatch(c.html(), /data-act="(delete|quarantine)"/)
  assert.deepEqual(posts, [])
})

/** Two groups and two computers. `broken` makes the next loads fail, as a lost connection does. */
const two = (posts: unknown[] = [], state: { broken?: boolean } = {}) => {
  const data: Record<string, unknown> = {
    '/me/access/groups': { groups: [group({ decided_by: 'human' }), group({ id: 'g-2', name: 'other', decided_by: 'human', members: ['principal:desk'] })] },
    '/me/access/principals': { principals: [box(), box({ principal: 'desk', name: 'desk', device_id: 5, selectors: ['principal:desk', 'device:5'] })] },
  }
  return accessClient({
    esc, time: (t: string) => esc(t),
    api: (path: string, opts?: { method?: string; body?: string }) => {
      if (opts?.method === 'POST') posts.push([path, JSON.parse(opts.body!)])
      else if (state.broken) return Promise.reject(new Error('Failed to fetch'))
      return Promise.resolve(data[path.split('?')[0]] ?? {})
    },
  })
}

Deno.test('Save and Confirm refuse while something is picked and not added, and send nothing', async () => {
  for (const decided_by of ['human', 'proposed']) {
    const posts: unknown[] = []
    const c = clientOver({ '/me/access/groups': { groups: [group({ decided_by })] }, '/me/access/principals': { principals: [box(), box({ principal: 'desk', name: 'desk', device_id: 5, selectors: ['principal:desk'] })] } }, posts)
    await c.load()
    await c.act('edit', { id: 'g-1' })
    const said: any = await c.act('save', { id: 'g-1' }, 'principal:desk')
    assert.deepEqual([said?.kind, said?.stay, posts.length], ['warn', true, 0])
    assert.match(said!.text, /^Press Add first/)
    assert.match(c.html(), /data-act="save"/, 'the editor is still open')
    await c.act('add', {}, 'principal:desk')
    assert.equal((await c.act('save', { id: 'g-1' }, ''))?.kind, 'ok')
    assert.deepEqual(posts, [[`/me/access/groups/g-1/${decided_by === 'human' ? 'members' : 'accept'}`, { expected_epoch: 3, members: ['principal:box', 'principal:desk'] }]])
  }
})

Deno.test("another group's editor doesn't open over changes that aren't saved", async () => {
  const c = two()
  await c.load()
  const editing = () => /aria-label="Who reads (\w+)"/.exec(c.html())?.[1]
  // Nothing changed yet, so nothing is lost.
  await c.act('edit', { id: 'g-1' })
  await c.act('edit', { id: 'g-2' })
  assert.equal(editing(), 'other')
  await c.act('add', {}, 'principal:box')
  const said: any = await c.act('edit', { id: 'g-1' })
  assert.deepEqual([said?.kind, said?.stay, editing()], ['warn', true, 'other'])
  assert.match(said!.text, /changes to other aren't saved/)
  assert.match(c.html(), /data-act="drop" data-member="principal:box"/, 'the pick is still there')
  // Picked and not added counts, and undoing the change by hand clears it.
  await c.act('drop', { member: 'principal:box' })
  assert.equal((await c.act('edit', { id: 'g-1' }, 'principal:box'))?.kind, 'warn')
  assert.equal(await c.act('edit', { id: 'g-1' }, ''), null)
  assert.equal(editing(), 'evals')
  await c.act('drop', { member: 'principal:box' })
  await c.act('close', { id: 'g-1' })
  assert.equal(await c.act('edit', { id: 'g-2' }), null)
})

Deno.test('a change that went through is never reported as failed because the page could not load again', async () => {
  const posts: unknown[] = [], state: { broken?: boolean } = {}
  const c = two(posts, state)
  await c.load()
  await c.act('edit', { id: 'g-1' })
  await c.act('add', {}, 'principal:desk')
  state.broken = true
  const at = { principal: 'box', version: '0' }
  for (const [name, d] of [['save', { id: 'g-1' }], ['delete', { id: 'g-2', version: '3' }], ['quarantine', at], ['release', at], ['handled', { id: '1' }]] as const) {
    const said = await c.act(name, d as Record<string, string>)
    assert.deepEqual(said, { kind: 'warn', text: "Saved, but the page couldn't refresh. Reload it." }, name)
  }
  assert.equal(posts.length, 5)
})

Deno.test('a computer several agents share shows all their names', async () => {
  const agents = ['ann', 'bob', 'cy', 'dee']
  const c = clientOver({ '/me/access/groups': { groups: [group({ members: [] })] }, '/me/access/principals': { principals: [box({ agents })] } })
  await c.load()
  assert.match(c.html(), /Computer: ann, bob, cy, dee</)
  await c.act('edit', { id: 'g-1' })
  assert.match(c.html(), />box: ann, bob, cy and 1 more</)
})
