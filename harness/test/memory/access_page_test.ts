/**
 * The Access page (heyclyde.me/access), run with `deno test`: the Worker serves it like the workspace's other pages, holding no
 * data, and what it draws from the owner's data can't become markup. access_page.test.ts drives it against the real routes.
 */
import assert from 'node:assert/strict'
import { accessClient } from '../../../memory/proxy/access-app.js'
import { agentNames } from '../../../memory/proxy/agent-names.js'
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
  esc, names: agentNames, time: (t: string) => `<time>${esc(t)}</time>`,
  api: (path: string, opts?: { method?: string; body?: string }) => {
    if (opts?.method === 'POST') posts.push([path, JSON.parse(opts.body!)])
    return Promise.resolve(data[path.split('?')[0]] ?? {})
  },
})
const group = (over: Record<string, unknown> = {}) => ({ id: 'g-1', name: 'evals', members: ['principal:box'], topic_tags: [], decided_by: 'proposed', reason: null, created_by: 'a', created_principal: 'box',
  revocation_epoch: 3, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', deleted_at: null, ...over })
const box = (over: Record<string, unknown> = {}) => ({ principal: 'box', kind: 'computer', name: 'box', device_id: 4, last_seen: null, revoked: false, selectors: ['principal:box', 'device:4'], agents: [], role_tags: [],
  quarantined_at: null, reason: null, policy_version: 0, updated_at: null, ...over })

const ask = (over: Record<string, unknown> = {}) => ({ id: 'r-1', state: 'waiting', version: 2, agent: 'coach', principal: 'box', connected: true, reason: 'To plan.', notes: [{ title: 'Exam timetable' }], in_chat: false, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', ...over })
const joining = (over: Record<string, unknown> = {}) => ({ id: 'j-1', version: 1, group_id: 'g-1', group: 'evals', group_epoch: 3, agent: 'coach', principal: 'box', reason: 'To help.', created_at: '2026-12-01T00:00:00Z', members: [{ selector: 'principal:box', already_in: false, connected: true }], ...over })

Deno.test('a handoff in the log names both agents and is taken back with one press, on the route of any other yes', async () => {
  const posts: [string, Record<string, unknown>][] = []
  const c = clientOver({
    '/me/access/groups': { groups: [], access_requests: [], join_requests: [], access_log: [
      ask({ id: 'h-1', state: 'yes', agent: 'new-tutor', handed_by: 'old-tutor@box', notes: [{ title: 'Lesson plan' }] }),
      ask({ id: 'h-2', state: 'taken_back', agent: 'new-tutor', handed_by: 'old-tutor@box', notes: [{ title: 'Old plan' }] })] },
    '/me/access/principals': { principals: [box()] },
  }, posts)
  await c.load()
  const text = c.html().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  assert.match(text, /Lesson plan Open to new-tutor on box\. Handed over by old-tutor on box,/i)
  assert.match(text, /Old plan Taken back from new-tutor on box\. Handed over by old-tutor on box,/i)
  assert.doesNotMatch(text, /tutor asked/i)
  assert.equal((c.html().match(/Take back: /g) ?? []).length, 1)
})

Deno.test('what agents ask for waits first, with a yes, a no and whose agents it lets in, and each press goes to its own route', async () => {
  const posts: [string, Record<string, unknown>][] = []
  const c = clientOver({
    '/me/access/groups': { groups: [group({ decided_by: 'human' })], in_chat_yes: false, access_requests: [ask(), ask({ id: 'r-2', connected: false })], join_requests: [joining(), joining({ id: 'j-2', members: [{ selector: 'principal:box', already_in: true, connected: true }, { selector: 'principal:gone', already_in: false, connected: false }] })],
      access_log: [ask({ id: 'r-3', state: 'yes', in_chat: true, notes: [{ title: 'Reading list' }] }), ask({ id: 'r-4', state: 'no', notes: [{ title: null }] }), ask({ id: 'r-5', state: 'taken_back' }),
        ask({ id: 'r-6', title_shown_at: '2026-12-01T00:00:00Z', notes: [{ title: 'Diary' }] }), ask({ id: 'r-7', state: 'expired', title_shown_at: '2026-12-01T00:00:00Z', notes: [{ title: 'Plans' }] })] },
    '/me/access/principals': { principals: [box()] },
    '/me/access/audit': { audit: [['group', 'join_ask', 'agent:coach@box'], ['group', 'join_approve', 'owner'], ['group', 'join_reject', 'card'], ['principal', 'access_ask', 'agent:coach@box'], ['principal', 'access_yes', 'chat:box'], ['principal', 'access_no', 'owner'], ['principal', 'access_back', 'owner'], ['principal', 'chat_on', 'owner'], ['principal', 'title_shown', 'chat:box'],
      ['entry', 'grant', 'owner'], ['entry', 'ungrant', 'owner']].map(([target_type, action, actor]) => ({ actor, target_type, target_id: target_type === 'entry' ? 'observations-secret-id' : 'box', action, old_state: { principal: 'box' }, new_state: { principal: 'box', name: 'evals' }, reason: null, created_at: '2026-12-01T00:00:00Z' })) },
  }, posts as unknown[])
  await c.load()
  const html: string = c.html(), text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  assert.match(text, /Waiting for your OK 4 [\s\S]*Coach asks to read a locked note Exam timetable[\s\S]*Lets agents on box read this\. Coach asked\.[\s\S]*Add to evals[\s\S]*Active groups/)
  assert.match(text, /already in/), assert.match(text, /not connected/)
  assert.deepEqual([...html.matchAll(/data-act="(ask-yes|join-yes)" data-id="([^"]+)"/g)].map((m) => m[2]), ['r-1', 'j-1', 'r-4'], 'nothing to say yes to for a computer that is gone')
  assert.match(text, /Reading list Open to agents on box\. Coach asked, answered in a chat[\s\S]*Take back[\s\S]*Yes in the chat Off[\s\S]*isn't proof that it was you/)
  assert.doesNotMatch(text, /observations-secret-id|r-1|principal:/)
  for (const said of ['coach on box asked to add to the group evals', 'You added to the group evals', 'You said no to adding to the group evals', 'coach on box asked to read something locked', 'An answer in a chat on box let agents on box read what they asked for', 'You said no to agents on box', 'You took back what agents on box could read',
    'You turned on yes in the chat', 'You opened a locked note to agents on box', 'You locked a note again for agents on box']) assert.ok(text.includes(said), said)
  for (const [act, d] of [['ask-yes', { id: 'r-1', version: '2' }], ['ask-no', { id: 'r-1', version: '2' }], ['ask-back', { id: 'r-3', version: '2' }], ['join-yes', { id: 'j-1', version: '1', epoch: '3' }], ['join-no', { id: 'j-1', version: '1' }], ['chat-on', {}], ['chat-off', {}]] as const) assert.equal(((await c.act(act, d as Record<string, string>, '')) as { kind: string }).kind, 'ok', act)
  assert.deepEqual(posts, [['/me/access/requests/r-1/approve', { expected_version: 2 }], ['/me/access/requests/r-1/reject', { expected_version: 2 }], ['/me/access/requests/r-3/revoke', { expected_version: 2 }],
    ['/me/access/join-requests/j-1/approve', { expected_version: 1, expected_epoch: 3 }], ['/me/access/join-requests/j-1/reject', { expected_version: 1 }], ['/me/access/in-chat-yes', { enabled: true }], ['/me/access/in-chat-yes', { enabled: false }]])
  assert.match(text, /Diary Title shown in chat · Waiting\. The note stayed locked to box\. Coach asked,/), assert.match(text, /Plans Title shown in chat · Never answered\./)
  assert.ok(text.includes('A chat on box was sent the title of a locked note, to ask you'))
  // One press, under what it means.
  assert.doesNotMatch(html, /Turn it on/)
  assert.match(html, /isn't proof that it was you[\s\S]*data-act="chat-on"/)
})

Deno.test('taking a yes back says it is locked only when it is', async () => {
  let reply: Record<string, unknown> = {}
  const c = accessClient({
    esc, names: agentNames, time: (t: string) => t,
    api: (path: string, opts?: { method?: string }) => Promise.resolve(opts?.method === 'POST' ? reply : path.split('?')[0] === '/me/access/groups' ? { groups: [], access_log: [ask({ id: 'r-3', state: 'yes' })] } : path === '/me/access/principals' ? { principals: [box()] } : {}),
  })
  await c.load()
  const said = async (r: Record<string, unknown>) => (reply = r, ((await c.act('ask-back', { id: 'r-3', version: '2' }, '')) as { text: string }).text)
  assert.equal(await said({ notes: 1, still_open: 0 }), 'Taken back. It is locked again.')
  assert.equal(await said({ notes: 2, still_open: 0 }), 'Taken back. They are locked again.')
  assert.equal(await said({ notes: 1, still_open: 1 }), 'Taken back this Yes. Agents on box can still read it through another grant or group.')
  assert.equal(await said({ notes: 3, still_open: 1 }), 'Taken back this Yes. Agents on box can still read 1 of these notes through another grant or group.')
  assert.equal(await said({}), 'Taken back. It is locked again.', 'a server that says nothing of it')
})

Deno.test('a server from before agents could ask leaves the page as it was', async () => {
  const c = clientOver({ '/me/access/groups': { groups: [group()] }, '/me/access/principals': { principals: [box()] } })
  await c.load()
  assert.doesNotMatch(c.html(), /Opened access|Yes in the chat|undefined/)
  assert.match(c.html(), /Paused until you approve/)
})

Deno.test('nothing an agent, an app or a person wrote becomes markup, in any state of the page', async () => {
  const c = clientOver({
    '/me/access/groups': { groups: [
      group({ id: BAD, name: BAD, reason: BAD, created_by: BAD, created_principal: BAD, topic_tags: [BAD], members: [BAD, `principal:${BAD}`, `role:${BAD}`, `device:${BAD}`, 'principal:box'], created_at: BAD }),
      group({ id: 'g-2', name: BAD, decided_by: 'human' }), group({ id: 'g-3', name: BAD, members: [BAD], deleted_at: BAD }),
    ], in_chat_yes: true,
      access_requests: [ask({ id: BAD, agent: BAD, principal: BAD, reason: BAD, notes: [{ title: BAD }], created_at: BAD }), ask({ id: BAD, connected: false, notes: [{ title: BAD }, { title: null }] })],
      access_log: ['yes', 'no', 'taken_back', 'waiting', 'expired'].map((state) => ask({ id: BAD, state, agent: BAD, principal: `oauth:${BAD}`, notes: [{ title: BAD }], in_chat: true, updated_at: BAD })),
      join_requests: [joining({ id: BAD, group: BAD, agent: BAD, principal: BAD, reason: BAD, members: [{ selector: `principal:${BAD}`, already_in: false, connected: false }, { selector: BAD, already_in: true, connected: true }] })],
    },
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
  await c.act('manage', { principal: `oauth:${BAD}` })
  await c.act('manage', { principal: 'box' })
  safe('settings open')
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
  for (const said of ['You changed who can read note obs-1', 'You changed who can read quest #7', 'You changed the group tags of box', 'You approved the group a group']) assert.ok(html.includes(said), said)
  assert.doesNotMatch(html, /all your agents read|removed the group tags/)
})

Deno.test('a proposal with members of the old kind is confirmed only once they are replaced', async () => {
  const posts: unknown[] = []
  const c = clientOver({ '/me/access/groups': { groups: [group({ members: ['agent:reviewer', 'type:review', 'principal:box'] })] }, '/me/access/principals': { principals: [box(), box({ principal: 'desk', name: 'desk', device_id: 5, selectors: ['principal:desk', 'device:5'], role_tags: ['grader'] })] } }, posts)
  await c.load()
  let html = c.html()
  assert.equal((html.match(/ac-chip--old/g) ?? []).length, 2)
  assert.match(html, /Agent reviewer<\/span><small>no longer works/)
  assert.doesNotMatch(html, /data-act="accept"/, 'no way to confirm it as it stands')
  await c.act('edit', { id: 'g-1' })
  html = c.html()
  assert.match(html, /Left out because they no longer work: Agent reviewer and Agents of type review\./)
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
  await c.act('manage', { principal: 'box' })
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
    esc, names: agentNames, time: (t: string) => esc(t),
    api: (path: string, opts?: { method?: string; body?: string }) => {
      if (opts?.method === 'POST') posts.push([path, JSON.parse(opts.body!)])
      else if (state.broken) return Promise.reject(new Error('Failed to fetch'))
      return Promise.resolve(data[path.split('?')[0]] ?? {})
    },
  })
}

Deno.test('Save and Approve refuse while something is picked and not added, and send nothing', async () => {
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
  const editing = () => /aria-label="Who is in (\w+)"/.exec(c.html())?.[1]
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

const HEX = (i: number) => i.toString(16).padStart(32, '0')
const paseo = (n: number) => Array.from({ length: n }, (_, i) => `paseo-${HEX(i)}`)
/** What is on the screen before anyone opens anything: closed details show their summary only. */
const seen = (html: string) => html.replace(/(<\/summary>)[\s\S]*?<\/details>/g, '$1').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const cardOf = (html: string, principal: string) => html.slice(html.indexOf(`id="who-${principal}"`)).split('</article>')[0]
const page = async (principals: unknown[], groups: unknown[] = [], more: Record<string, unknown> = {}) => {
  const c = clientOver({ '/me/access/groups': { groups }, '/me/access/principals': { principals }, ...more })
  await c.load()
  return c
}

Deno.test('names made from an id are told from names someone chose', () => {
  const made = [`paseo-${HEX(7)}`, `codex-${HEX(7)}`, 'worker_0123456789abcdef', HEX(9).toUpperCase(), '7c1d2e3f-4a5b-4c6d-8e7f-901234567890', 'paseo-7c1d2e3f-4a5b-4c6d-8e7f-901234567890']
  const chosen = ['claude-code-work', 'codex-studio', 'study-coach', 'paseo', 'paseo-reviewer', 'paseo-abc123', 'release-2026-12-28', 'deadbeef', 'x-0123456789abcde', `${HEX(7)}-notes`]
  const got = agentNames([...made, ...chosen])
  assert.deepEqual([got.auto, got.named], [made, chosen])
  assert.equal(got.label, '6 background sessions', 'not all of them are from Paseo')
})

Deno.test('a list of agents in words: none, a few, many sessions, and both', () => {
  const words = (list?: string[], max?: number) => agentNames(list as string[]).text(max)
  assert.equal(words(undefined), '')
  assert.equal(words([]), '')
  assert.equal(words(['ann', 'bob', 'cy']), 'ann, bob and cy')
  assert.equal(words(paseo(1)), 'a Paseo session')
  assert.equal(words(['ann', ...paseo(1)]), 'ann and 1 Paseo session')
  assert.equal(words(paseo(80)), '80 Paseo sessions')
  assert.equal(words(['ann', ...paseo(80), 'bob', 'cy', 'dee', 'ann'], 3), 'ann, bob, cy, 1 more and 80 Paseo sessions')
  assert.equal(agentNames([...paseo(2), ...paseo(2)]).label, '2 Paseo sessions', 'the same one twice counts once')
})

Deno.test('a computer with 80 sessions shows a number, and its names only to someone who asks', async () => {
  const chosen = ['ann', 'bob', 'cy', 'dee', 'eli', 'fay'], many = paseo(80)
  const c = await page([box({ agents: [] }), box({ principal: 'three', name: 'three', agents: ['ann', 'bob', 'cy'] }), box({ principal: 'busy', name: 'busy', agents: many }), box({ principal: 'both', name: 'both', agents: [...many, ...chosen] })])
  const html = c.html(), chips = (p: string) => [...cardOf(html, p).matchAll(/<li class="ac-chip[^"]*"><span>([^<]*)</g)].map((m) => m[1])
  assert.doesNotMatch(seen(html), /[0-9a-f]{16}/)
  assert.match(cardOf(html, 'box'), /No named agents yet/)
  assert.deepEqual([chips('three'), chips('busy'), chips('both')], [['ann', 'bob', 'cy'], ['80 Paseo sessions'], ['ann', 'bob', 'cy', '+3 more', '80 Paseo sessions']])
  assert.doesNotMatch(cardOf(html, 'three'), /<details/, 'nothing is folded, so there is nothing to show')
  for (const p of ['busy', 'both']) assert.match(cardOf(html, p), /<details class="ac-more" data-keep="agents:(busy|both)"><summary>.*Show all/)
  for (const name of [...many, 'dee', 'eli', 'fay']) assert.ok(cardOf(html, 'both').includes(`<li>${name}</li>`), name)
})

Deno.test('no list of names anywhere on the page is a wall of ids', async () => {
  const many = paseo(40), agents = ['ann', 'bob', 'cy', 'dee', ...paseo(80)]
  const c = await page([box({ agents })], [group({ created_by: paseo(1)[0], members: [...many.map((n) => `agent:${n}`), 'principal:box'] }), group({ id: 'g-2', name: 'gone', members: many.map((n) => `agent:${n}`), deleted_at: '2026-12-02T00:00:00Z' })], {
    '/me/messages/needs-human': { messages: many.map((recipient) => ({ id: 1, sender: paseo(1)[0], recipient, body: 'May I?', about: null, created_at: '2026-12-01T00:00:00Z' })) },
    '/me/access/audit': { audit: [{ actor: `agent:${paseo(1)[0]}@box`, target_type: 'group', target_id: 'g-1', action: 'propose', old_state: null, new_state: { name: 'evals' }, reason: null, created_at: '2026-12-01T00:00:00Z' }] },
  })
  const html = c.html()
  assert.doesNotMatch(seen(html), /[0-9a-f]{16}/)
  assert.match(seen(html), /40 Paseo sessions no longer work/)
  assert.match(seen(html), /a Paseo session on box/)
  assert.match(seen(html), /to 40 Paseo sessions/)
  assert.match(html, /A Paseo session on box asked for the group evals/)
  await c.act('edit', { id: 'g-1' })
  assert.doesNotMatch(seen(c.html()), /[0-9a-f]{16}/)
  await c.act('drop', { member: 'principal:box' })
  assert.match(c.html(), />box: ann, bob, cy, 1 more and 80 Paseo sessions</, 'the choice of who to add is short too')
})

Deno.test('who is in a group can be checked before approving it, up to 12 without a press', async () => {
  const members = Array.from({ length: 14 }, (_, i) => `principal:pc-${i}`)
  const html = (await page([], [group({ members })])).html()
  assert.ok(seen(html).includes('pc-11') && !seen(html).includes('pc-12') && seen(html).includes('+2 more Show all'))
  assert.ok(html.includes('<li>pc-12</li><li>pc-13</li>'))
})

Deno.test('what a computer or app can read is said as it is: open notes, its groups, or blocked', async () => {
  const id = '7c1d2e3f-4a5b-4c6d-8e7f-901234567890', twin = '7c1d2e3f-0000-4c6d-8e7f-901234567890'
  const app = (x: string, name: string, over = {}) => box({ principal: `oauth:${x}`, kind: 'app', name, device_id: null, selectors: [`principal:oauth:${x}`], ...over })
  const c = await page([
    box(), box({ principal: 'tagged', name: 'tagged', selectors: ['principal:tagged'], role_tags: ['grader'] }), box({ principal: 'shut', name: 'shut', selectors: ['principal:shut'], quarantined_at: '2026-12-01T00:00:00Z' }),
    box({ principal: 'gone', name: 'gone', selectors: ['principal:gone'], revoked: true, policy_version: 1 }), app(id, 'Claude'),
  ], [group({ decided_by: 'human', members: ['device:4', 'role:grader', 'principal:shut'] }), group({ id: 'g-2', name: 'more', decided_by: 'human' }), group({ id: 'g-3', name: 'asked', members: [`principal:oauth:${id}`] })])
  const pill = (p: string) => /class="ac-pill[^"]*">([^<]*)</.exec(cardOf(c.html(), p))![1]
  assert.deepEqual(['box', 'tagged', 'shut', 'gone', `oauth:${id}`].map(pill), ['Open notes + 2 groups', 'Open notes + 1 group', 'Blocked: open notes only', 'Not connected', 'Open notes'], 'a group that waits lets no one in yet')
  await c.act('manage', { principal: 'box' })
  assert.match(cardOf(c.html(), 'box'), /Open notes, and notes saved to evals and more\./)
  // An app is told from another of the same name by its id, and has none beside it while its name does.
  assert.ok(seen(c.html()).includes('Claude') && !seen(c.html()).includes('7c1d2e3f'))
  const both = seen((await page([app(id, 'Claude'), app(twin, 'Claude')])).html())
  assert.ok(both.includes(`Claude (${id})`) && both.includes(`Claude (${twin})`))
})

Deno.test('the page speaks plainly: none of the words the code uses, and no limit it cannot set', async () => {
  const line = (target_type: string, action: string, actor = 'owner') => ({ actor, target_type, target_id: 'box', action, old_state: null, new_state: { name: 'evals', role_tags: ['grader'] }, reason: null, created_at: '2026-12-01T00:00:00Z' })
  const c = await page([box({ role_tags: ['grader'] }), box({ principal: 'shut', name: 'shut', quarantined_at: '2026-12-01T00:00:00Z' })],
    [group({ members: ['principal:box', 'device:4', 'device:99', 'role:grader', 'type:review'] }), group({ id: 'g-2', name: 'more', decided_by: 'human' })],
    { '/me/access/audit': { audit: [...['accept', 'members', 'delete', 'propose', 'odd'].map((a) => line('group', a)), line('group', 'reset', 'migration'), ...['roles', 'quarantine', 'release'].map((a) => line('principal', a))] } })
  for (const step of [['manage', { principal: 'box' }], ['manage', { principal: 'shut' }], ['ask', { key: 'shut:box' }], ['edit', { id: 'g-1' }]] as const) {
    await c.act(step[0], step[1] as Record<string, string>)
    const said = c.html().replace(/<[^>]*?(?:aria-label="([^"]*)"[^>]*)?>/g, ' $1 ')
    assert.doesNotMatch(said, /principal|proposed|epoch|policy|device:|oauth:|role:|legacy|quarantine|selector|migration|\brole\b|\bmemory\b|work only|personal only|undefined|null/i)
  }
})

const noteAsk = (over: Record<string, unknown> = {}) => ({ id: 'k-1', version: 2, kind: 'note', title: 'Ferry times', audience: 'ferries', group_id: null, group: null, group_epoch: null, group_confirmed: false, agent: 'coach', principal: 'box', connected: true, created_at: '2026-12-01T00:00:00Z', ...over })
Deno.test('a note an agent was unsure about waits with its title, and each answer goes to its own route', async () => {
  const posts: [string, Record<string, unknown>][] = []
  const c = clientOver({
    '/me/access/groups': { groups: [group(), group({ id: 'g-2', name: 'crew', decided_by: 'human' })], note_asks: [noteAsk(), noteAsk({ id: 'k-2', title: 'Answer key', group_id: 'g-1', group: 'evals' }), noteAsk({ id: BAD, title: BAD, audience: BAD, agent: BAD, principal: BAD })], more_note_asks: 2 },
    '/me/access/principals': { principals: [box()] },
    '/me/access/audit': { audit: [['readers_ask', 'agent:coach@box'], ['readers_kept', 'owner']].map(([action, actor]) => ({ actor, target_type: 'entry', target_id: 'note-1', action, old_state: null, new_state: {}, reason: null, created_at: '2026-12-01T00:00:00Z' })) },
  }, posts)
  await c.load()
  const html: string = c.html(), text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  assert.match(text, /Waiting for your OK 5 /)
  assert.match(text, /evals[\s\S]*Opens now Answer key[\s\S]*Who should read this note\? Ferry times Topic ferries/)
  assert.match(text, /2 more wait/)
  assert.ok(!html.includes('<img') && !html.includes('<script'))
  assert.equal((html.match(/data-act="note-yes" data-id="k-2"/g) ?? []).length, 0, 'one that goes with a proposal is answered with it')
  for (const said of ['coach on box asked who should read note note-1', 'You kept note note-1 locked']) assert.ok(text.includes(said), said)
  const at = { id: 'k-1', version: '2' }
  assert.deepEqual(await c.act('note-yes', at, ''), { kind: 'warn', text: 'Choose a group first.', stay: true })
  await c.act('note-yes', at, 'crew'), await c.act('note-open', at, ''), await c.act('note-no', at, '')
  assert.deepEqual(posts, [['/me/access/note-asks/k-1/approve', { expected_version: 2, group: 'crew' }], ['/me/access/note-asks/k-1/approve', { expected_version: 2, readers: 'open' }], ['/me/access/note-asks/k-1/reject', { expected_version: 2 }]])
})
