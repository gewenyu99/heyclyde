/**
 * The Cleanup page (heyclyde.me/cleanup), run with `deno test`: the Worker serves it like the Access page, holding no data, what it
 * draws from the owner's data can't become markup, and each press sends one request, on the preview it was drawn with.
 * cleanup_page.test.ts drives it against the real routes.
 */
import assert from 'node:assert/strict'
import { agentNames } from '../../../memory/proxy/agent-names.js'
import { cleanupClient } from '../../../memory/proxy/cleanup-app.js'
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
const textOf = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ')

Deno.test('/cleanup is a page of the workspace that holds no data and loads nothing from elsewhere', async () => {
  const r = await at('/cleanup', HTML), html = await r.text()
  assert.equal(r.status, 200)
  assert.equal(sent.length, 0, 'the page is the same for everyone: the function is asked for nothing')
  assert.match(String(r.headers.get('content-type')), /^text\/html/)
  assert.match(String(r.headers.get('cache-control')), /\bno-store\b/)
  const csp = String(r.headers.get('content-security-policy')), nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1]
  assert.ok(nonce)
  assert.doesNotMatch(csp, /https:|unsafe-inline|unsafe-eval/)
  assert.equal([...html.matchAll(/<(?:script|style)\b[^>]*>/g)].filter(([tag]) => !tag.includes(`nonce="${nonce}"`)).length, 0)
  assert.doesNotMatch(html, /<script[^>]*\ssrc=|<link[^>]*rel="stylesheet"|<[^>]+\sstyle\s*=|<[a-z][^>]*\son[a-z]+\s*=/i)
  assert.match(html, /<title>Cleanup · Clyde<\/title>/)
  assert.match(html, /<a class="cl-nav__item is-current" href="\/cleanup" aria-current="page">Cleanup<\/a>/)
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
  assert.doesNotMatch(text, /\bmemory\b/i)
  new Function(scriptOf(html))
  // The other pages lead to it.
  assert.match(await (await at('/access', HTML)).text(), /<a class="cl-nav__item" href="\/cleanup">Cleanup<\/a>/)
})

Deno.test('a browser at /me/cleanup lands on the page, and every call that carries a token or asks for data goes to the function', async () => {
  for (const path of ['/me/cleanup', '/me/cleanup/']) {
    const r = await at(path, HTML)
    assert.deepEqual([r.status, r.headers.get('location'), sent.length], [302, '/cleanup', 0])
  }
  for (const [path, init] of [['/me/cleanup', { headers: { accept: 'text/html', authorization: 'Bearer x' } }], ['/me/cleanup', {}], ['/me/cleanup/archive', HTML], ['/me/amnestics', HTML], ['/me/forgotten', HTML],
    ['/me/cleanup/1/confirm', { method: 'POST', body: '{}', ...HTML }], ['/me/cleanup', { method: 'POST', body: '{}', ...HTML }]] as [string, RequestInit][]) {
    assert.equal((await at(path, init)).status, 401, path)
    assert.equal(sent.length, 1, path)
  }
  // The sign-in brings the owner back to it, and to no other site that looks like it.
  let to = ''
  const store: Record<string, string> = {}
  const win = {
    crypto, fetch, location: { origin: 'https://heyclyde.me', assign: (u: string) => (to = u) },
    sessionStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => (store[k] = v), removeItem: (k: string) => delete store[k] },
  }
  const social = socialClient(win)
  await social.begin('google', '/cleanup')
  assert.ok(to)
  assert.ok(Object.values(store)[0].includes('/cleanup'), Object.values(store)[0])
  assert.equal(social.next('/cleanup'), '/cleanup')
  for (const bad of ['//cleanup', '/cleanup@evil.example', '/cleanup.evil.example', 'https://evil.example/cleanup', '/cleanup\n//evil.example', '/cleanupx']) assert.equal(social.next(bad), '/memories', bad)
})

Deno.test('signed out, the page asks for a sign-in and calls no route', async () => {
  const script = scriptOf(await (await at('/cleanup', HTML)).text())
  const els: Record<string, any> = {}, asked: string[] = []
  const mk = () => ({ innerHTML: '', textContent: '', className: '', value: '', setAttribute() {}, getAttribute: () => null, removeAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], focus() {} })
  const doc = { getElementById: (id: string) => (els[id] ??= { ...mk(), getAttribute: (k: string) => id === 'app-root' && k === 'data-view' ? 'cleanup' : null }), querySelectorAll: () => [], addEventListener() {}, createElement: mk, body: { appendChild() {} } }
  const location = { origin: 'https://heyclyde.me', pathname: '/cleanup', search: '', hash: '' }
  const win = { location, addEventListener() {}, crypto, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } }
  new Function('window', 'document', 'localStorage', 'sessionStorage', 'location', 'history', 'fetch', script)(win, doc, { getItem: () => null, setItem() {}, removeItem() {} },
    win.sessionStorage, location, { replaceState() {} }, (u: string) => { asked.push(u); return Promise.resolve(Response.json({})) })
  await new Promise((r) => setTimeout(r, 20))
  assert.match(els['app-root'].innerHTML, /signin-box/)
  assert.deepEqual(asked.filter((u) => u.startsWith('/me')), [])
})

// ---------------------------------------------------------------- the page over made-up answers
type Answer = unknown | (() => unknown)
const refuse = (status: number, error: string, data: Record<string, unknown> = {}) => () => { throw Object.assign(new Error(error), { status, data: { error, ...data } }) }
/** The page over these answers by path. `posts` gets what it sends. An answer that is a function is called. */
const pageOver = (data: Record<string, Answer>, posts: unknown[] = [], state: { broken?: boolean } = {}) => cleanupClient({
  esc, time: (t: string) => `<time>${esc(t)}</time>`,
  api: async (path: string, opts?: { method?: string; body?: string }) => {
    if (opts?.method === 'POST') posts.push([path, JSON.parse(opts.body!)])
    else if (state.broken) throw new Error('Failed to fetch')
    const a = data[(opts?.method === 'POST' ? 'POST ' : '') + path] ?? {}
    return typeof a === 'function' ? a() : a
  },
})
const HASH = 'a1'.repeat(32), NEWER = 'b2'.repeat(32), SHA = 'c3'.repeat(32)
const listed = (over: Record<string, unknown> = {}) => ({ id: 'r-1', kind: 'forget', mode: null, state: 'pending_confirmation', notes: 1, reason_code: 'outdated', requested_by: 'studio|au', created_at: '2026-12-28T00:00:00Z', expires_at: '2026-12-29T00:00:00Z', finished_at: null, ...over })
const shown = (over: Record<string, unknown> = {}) => ({ ...listed(), chain_hash: HASH, counts: { notes: 1, archived: 0, files: 0 }, failed_batches: [], last_error: null, files: [],
  entries: [{ id: 'obs-1', title: 'Tea notes', archived: false, sensitivity: 'normal', created_at: '2026-12-01T00:00:00Z' }], ...over })
const redactOf = (over: Record<string, unknown> = {}) => ({ kind: 'redact', mode: 'entry', also_changes: { messages: [], quests: [], quest_files: [] }, quotes: 'Only a sentence that quotes goes.', ...over })
const one = (l: Record<string, unknown> = {}, v: Record<string, unknown> = {}) => ({ '/me/cleanup': { requests: [listed(l)] }, '/me/cleanup/r-1': shown({ ...l, ...v }) })
const button = (html: string, act: string) => new RegExp(`<button [^>]*data-act="${act}"[^>]*>`).exec(html)?.[0] ?? ''

// Every string an agent, an app, a person or a file can choose, as markup that would run.
const BAD = `"><img src=x onerror=alert(1)><script>alert(2)</script>'`
Deno.test('nothing an agent, an app, a person or a file says becomes markup, in any state of the page', async () => {
  const bad = { reason_code: BAD, requested_by: BAD, created_at: BAD, expires_at: BAD, finished_at: BAD, notes: BAD }
  const entries = Array.from({ length: 12 }, () => ({ id: BAD, title: BAD, archived: false, sensitivity: BAD, created_at: BAD, matches: BAD })).concat([{ id: BAD, title: BAD, archived: true, sensitivity: BAD, created_at: BAD, matches: BAD }])
  const files = [{ entry_id: BAD, name: BAD, media_type: BAD, size: 1, can_scrub: false, name_matches: true }]
  const also = { not_all_searched: true, messages: [{ id: BAD, from: BAD, to: BAD, created_at: BAD, body: BAD }], quests: [{ id: BAD, title: BAD }],
    quest_files: [{ quest_id: BAD, name: BAD, change: BAD, name_changes: true }, { quest_id: BAD, name: BAD, change: 'replaced', name_changes: true }] }
  const counts = { notes: BAD, messages: 300, quests: 300, files_not_searched: BAD }
  const spans = { ...bad, kind: 'redact', mode: 'spans' }, whole = { ...bad, kind: 'redact', mode: 'entry' }
  const c = pageOver({
    '/me/cleanup': { requests: [listed({ id: BAD, ...bad }), listed({ id: 'r-2', ...spans }), listed({ id: 'r-3', ...whole }), listed({ id: 'r-4', ...whole, state: 'running' }), listed({ id: 'r-5', ...spans, state: 'needs_attention' }),
      listed({ id: 'r-6', ...bad }), listed({ id: 'r-7', ...bad, state: 'canceled' }), listed({ id: 'r-8', ...bad, state: BAD })] },
    [`/me/cleanup/${encodeURIComponent(BAD)}`]: shown({ id: BAD, ...bad, entries, files, counts, chain_hash: BAD }),
    '/me/cleanup/r-2': shown({ id: 'r-2', ...spans, entries, files, counts, chain_hash: BAD, spans: [BAD], fields: [BAD, 'title'], other_notes_with_these_words: BAD, id_slug_contains_span: true, also_changes: also }),
    '/me/cleanup/r-3': shown({ id: 'r-3', ...whole, entries, files, counts, chain_hash: BAD, quotes: BAD, also_changes: also }),
    '/me/cleanup/r-4': shown({ id: 'r-4', ...whole, state: 'running', entries: [], counts, last_error: BAD }),
    '/me/cleanup/r-5': shown({ id: 'r-5', ...spans, state: 'needs_attention', entries: [], counts, last_error: BAD, failed_batches: [{ sha256: BAD, fault: BAD }] }),
    '/me/cleanup/r-6': refuse(409, BAD, { failed_batches: [{ sha256: BAD, fault: BAD }] }),
    '/me/cleanup/archive': { failed_batches: [{ sha256: BAD, fault: BAD }] },
    '/me/amnestics': { masks: [{ id: BAD, entry_id: BAD, title: BAD, fields: [BAD], spans: [BAD], applied_by: BAD, reason_code: BAD, created_at: BAD }, { id: 'm-2', entry_id: BAD, title: null, fields: ['project_slug'], spans: [BAD], applied_by: 'owner', reason_code: null, created_at: BAD }] },
    '/me/forgotten': { groups: [{ id: BAD, forgotten_at: BAD, requested_by: BAD, reason_code: BAD, entries: [{ id: BAD, title: BAD }, { id: BAD, title: null }] }] },
  })
  await c.load()
  const safe = (what: string) => {
    const html = c.html()
    assert.ok(html.includes('&lt;img src=x'), what)
    assert.doesNotMatch(html, /<img|<script|onerror=alert\(1\)>[^&]*</i, what)
    // No attribute was closed early: every tag is one this page writes, with the attributes it writes.
    for (const [, tag, attrs] of html.matchAll(/<([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>/gi)) {
      assert.match(tag, /^(section|div|h2|h3|span|p|article|button|ul|li|small|strong|details|summary|code|a|time)$/, what)
      for (const [name] of attrs.replace(/="[^"]*"/g, '').matchAll(/[a-z-]+/gi)) assert.match(name, /^(class|id|title|type|role|href|aria-[a-z]+|data-[a-z]+)$/, `${what}: <${tag} ${name}>`)
      for (const [, href] of attrs.matchAll(/ href="([^"]*)"/g)) assert.match(href, /^\/entries\/[^/]+$/, what)
    }
    assert.equal((html.match(/</g) ?? []).length, (html.match(/<\/?[a-z0-9]+(?:\s+[a-z-]+(?:="[^"]*")?)*\s*>/gi) ?? []).length, `${what}: every < opens a tag of the page's own`)
    assert.doesNotMatch(textOf(html), /\bmemory\b/i)
  }
  safe('as loaded')
  for (const key of ['confirm:r-2', 'confirm:r-3', 'archive']) {
    await c.act('ask', { key })
    safe(key)
  }
})

Deno.test('a forget takes one press and an erase two, and each sends the hash of the preview on the page', async () => {
  const posts: unknown[] = []
  let c = pageOver(one(), posts)
  await c.load()
  assert.match(textOf(c.html()), /Waiting on you 1 Forget 1 note Can be undone Asked for by au on studio, .*Reason: outdated.*Tea notes obs-1.*version a1a1a1a1a1a1/)
  assert.ok(button(c.html(), 'confirm').includes(`data-hash="${HASH}"`))
  assert.deepEqual(await c.act('confirm', { id: 'r-1', hash: HASH }), { kind: 'ok', text: "Forgotten. Your agents don't see it any more." })
  assert.deepEqual(posts, [['/me/cleanup/r-1/confirm', { expected_chain_hash: HASH }]])

  posts.length = 0
  c = pageOver(one(redactOf(), {}), posts)
  await c.load()
  assert.match(textOf(c.html()), /Erase 1 note Permanent .*Only a sentence that quotes goes\. Permanent\. Nobody can bring this back/)
  assert.equal(button(c.html(), 'confirm'), '', 'no way to erase with one press')
  await c.act('ask', { key: 'confirm:r-1' })
  assert.match(textOf(c.html()), /Erase 1 note for good\? This can't be undone\. Erase for good Go back/)
  assert.ok(button(c.html(), 'confirm').includes(`data-hash="${HASH}"`))
  await c.act('unask', {})
  assert.equal(button(c.html(), 'confirm'), '')
  assert.deepEqual(posts, [])
  await c.act('ask', { key: 'confirm:r-1' })
  assert.equal((await c.act('confirm', { id: 'r-1', hash: HASH }))!.kind, 'ok')
  assert.deepEqual(posts, [['/me/cleanup/r-1/confirm', { expected_chain_hash: HASH }]])
})

Deno.test('what an erase changes beside its notes is listed, with how much is left out', async () => {
  const c = pageOver(one(redactOf({ mode: 'spans' }), {
    spans: ['hunter2pass'], fields: ['title', 'body', 'project_slug', 'artifacts'], quotes: undefined, other_notes_with_these_words: 2, id_slug_contains_span: true,
    counts: { notes: 1, files: 1, messages: 140, quests: 1, quest_files: 1 }, files: [{ entry_id: 'obs-1', name: 'scan.png', media_type: 'image/png', size: 9, can_scrub: false, name_matches: true }],
    entries: [{ id: 'obs-1', title: 'Tea notes', archived: true, sensitivity: 'private', created_at: '', matches: 3 }],
    also_changes: { messages: [{ id: '9', from: 'au', to: 'be', created_at: '', body: 'Use hunter2pass.' }], quests: [{ id: '4', title: 'Rotate it' }], quest_files: [{ quest_id: '4', name: 'log.txt', change: 'read_later', name_changes: true }] },
  }))
  await c.load()
  const text = textOf(c.html())
  for (const part of [/Words, in title, body, project name, files hunter2pass/, /Tea notes obs-1 3 matches Archived private/, /scan\.png image\/png, its name has these words Can't be searched/, /What one file says can't be searched/,
    /Changes in 140 messages Use hunter2pass\. au to be/, /139 more aren't listed here/, /Changes in 1 quest Rotate it quest #4/, /log\.txt quest #4, it is searched after you confirm, and its name changes/,
    /2 other notes have these words too, and keep them/, /An id never changes/]) assert.match(text, part)
})

Deno.test('a preview that changed is not confirmed: the page shows the new one, says so, and sends nothing again', async () => {
  for (const kind of [{}, redactOf()]) {
    const posts: unknown[] = []
    let hash = HASH
    const c = pageOver({ ...one(kind), '/me/cleanup/r-1': () => shown({ ...kind, chain_hash: hash }), 'POST /me/cleanup/r-1/confirm': refuse(409, 'stale_job_state: this changed since you looked at it. Look again, then confirm.') }, posts)
    await c.load()
    await c.act('ask', { key: 'confirm:r-1' })
    hash = NEWER
    const said = await c.act('confirm', { id: 'r-1', hash: HASH })
    assert.equal(said!.kind, 'warn')
    assert.equal(said!.text, 'This changed since you opened the page. Check the refreshed state before trying again.')
    assert.equal(posts.length, 1)
    assert.match(c.html(), /version <code class="cu-code" title="(b2){32}">/)
    assert.doesNotMatch(c.html(), new RegExp(HASH), 'the old hash can’t be sent again')
    if ('mode' in kind) assert.equal(button(c.html(), 'confirm'), '', 'and it asks from the start')
  }
  // The other reasons for a 409 are said as the server says them, and one that is gone as gone.
  for (const [answer, text] of [
    [refuse(409, 'redact_in_progress: a permanent redact of one of these notes is still running. Try again once it is done.'), 'Nothing was changed. A permanent redact of one of these notes is still running. Try again once it is done.'],
    [refuse(409, "1 archived batch can't be read.", { failed_batches: [{ sha256: SHA, fault: 'missing' }] }), "Nothing was changed. 1 archived batch can't be read."],
    [refuse(503, "File storage isn't answering.", { failed_batches: [{ sha256: SHA, fault: 'storage' }] }), "Nothing was changed. File storage isn't answering."],
    [refuse(404, 'No such request.'), 'That is gone. This is what is there now.'],
  ] as const) {
    const c = pageOver({ ...one(), 'POST /me/cleanup/r-1/confirm': answer })
    await c.load()
    assert.deepEqual(await c.act('confirm', { id: 'r-1', hash: HASH }), { kind: 'warn', text })
  }
  // What the page can't make sense of is said as it came.
  const c = pageOver({ ...one(), 'POST /me/cleanup/r-1/confirm': refuse(400, 'expected_chain_hash must be the chain_hash you were shown.') })
  await c.load()
  await assert.rejects(c.act('confirm', { id: 'r-1', hash: HASH }), /expected_chain_hash must be/)
})

Deno.test('when no clear answer comes back, the page loads what is there now and claims neither', async () => {
  const lost = () => { throw new TypeError('Failed to fetch') }
  for (const answer of [lost, refuse(500, 'Internal error.'), refuse(502, 'Bad gateway'), refuse(546, 'WORKER_LIMIT')]) {
    // The server did it, and only its answer was lost.
    const posts: unknown[] = [], state: { broken?: boolean } = {}
    let done = false
    const c = pageOver({
      '/me/cleanup': () => ({ requests: [listed({ ...redactOf(), state: done ? 'running' : 'pending_confirmation' })] }), '/me/cleanup/r-1': () => shown({ ...redactOf(), state: done ? 'running' : 'pending_confirmation' }),
      'POST /me/cleanup/r-1/confirm': () => { done = true; return answer() },
    }, posts, state)
    await c.load()
    await c.act('ask', { key: 'confirm:r-1' })
    const said = await c.act('confirm', { id: 'r-1', hash: HASH })
    assert.deepEqual(said, { kind: 'warn', text: 'No clear answer came back, so this may have gone through or not. Check the refreshed state before trying again.' })
    assert.equal(posts.length, 1, 'it is not sent again')
    assert.match(textOf(c.html()), /Erasing now 1 Erase 1 note Running/)
    for (const act of ['confirm', 'ask', 'cancel']) assert.equal(button(c.html(), act), '', `no stale ${act} button is left`)
    // With the connection still gone it says that too.
    state.broken = true
    assert.deepEqual(await c.act('cancel', { id: 'r-1' }).then(() => c.act('confirm', { id: 'r-1', hash: HASH })), { kind: 'warn', text: "No clear answer came back, so this may have gone through or not. The page couldn't refresh. Reload it." })
  }
  // A sign-in that ended sent nothing, and app.js shows the sign-in.
  for (const message of ['Unauthorized', 'Sign in required.']) {
    const c = pageOver({ ...one(), 'POST /me/cleanup/r-1/confirm': () => { throw new Error(message) } })
    await c.load()
    await assert.rejects(c.act('confirm', { id: 'r-1', hash: HASH }), new RegExp(message))
  }
})

Deno.test('the card of a redact says what is not searched, and the card of a forget has no need to', async () => {
  for (const mode of ['entry', 'spans']) {
    const c = pageOver(one(redactOf({ mode }), { spans: ['hunter2pass'], fields: ['body'] }))
    await c.load()
    assert.match(textOf(c.html()), /Access group names, their topic tags, and agents' names and descriptions aren't searched\. If they are there, they stay\./)
  }
  const c = pageOver(one())
  await c.load()
  assert.doesNotMatch(textOf(c.html()), /aren't searched/)
})

const full = () => ({
  '/me/cleanup': { requests: [listed(), listed({ id: 'r-2', ...redactOf(), state: 'needs_attention' }), listed({ id: 'r-3', ...redactOf(), state: 'running' })] },
  '/me/cleanup/r-1': shown(), '/me/cleanup/r-2': shown({ id: 'r-2', ...redactOf(), state: 'needs_attention', last_error: 'A batch is broken.', failed_batches: [{ sha256: SHA, fault: 'corrupt' }] }),
  '/me/cleanup/r-3': shown({ id: 'r-3', ...redactOf(), state: 'running' }), '/me/cleanup/archive': { failed_batches: [{ sha256: SHA, fault: 'corrupt' }] },
  '/me/amnestics': { masks: [{ id: 'm-1', entry_id: 'obs-1', title: 'Tea notes', fields: ['body'], spans: ['hunter2pass'], applied_by: 'au', reason_code: null, created_at: '' }] },
  '/me/forgotten': { groups: [{ id: 'g-1', forgotten_at: '', requested_by: 'au', reason_code: null, entries: [{ id: 'obs-2', title: 'Old tea' }] }] },
})
const PRESSES = [
  ['confirm', { id: 'r-1', hash: HASH }, ['/me/cleanup/r-1/confirm', { expected_chain_hash: HASH }]], ['cancel', { id: 'r-1' }, ['/me/cleanup/r-1/cancel', {}]], ['retry', { id: 'r-2' }, ['/me/cleanup/r-2/retry', {}]],
  ['revert', { id: 'm-1' }, ['/me/amnestics/m-1/revert', {}]], ['restore', { id: 'g-1' }, ['/me/forgotten/g-1/restore', {}]], ['quarantine', { batches: SHA }, ['/me/cleanup/quarantine', { batches: [SHA] }]],
] as const

Deno.test('reject, retry, revert, restore and deleting a broken batch each send one request', async () => {
  const posts: unknown[] = [], c = pageOver(full(), posts)
  await c.load()
  const text = textOf(c.html())
  assert.match(text, /Waiting on you 3 1 archived batch can't be read .*its file is damaged.*Erase 1 note Stopped.*A batch is broken\..*Forget 1 note/)
  assert.match(text, /Erasing now 1 Erase 1 note Running/)
  assert.match(text, /Hidden words 1 .*Tea notes obs-1 1 word or phrase hidden in body by au,.*Revert/)
  assert.match(text, /Forgotten notes 1 .*Old tea obs-2 Restore/)
  // One still at work has nothing to retry. One that stopped has.
  assert.deepEqual([...c.html().matchAll(/data-act="retry" data-id="([^"]+)"/g)].map((m) => m[1]), ['r-2'])
  // The words stay folded away until the owner opens them.
  assert.match(c.html(), /<details class="ac-more" data-keep="mask:m-1"><summary>Show the words<\/summary><ul[^>]*><li[^>]*><span>hunter2pass</)
  assert.equal(button(c.html(), 'quarantine'), '')
  await c.act('ask', { key: 'archive' })
  assert.ok(button(c.html(), 'quarantine').includes(`data-batches="${SHA}"`))
  for (const [name, d, want] of PRESSES) {
    posts.length = 0
    assert.equal((await c.act(name, d))!.kind, 'ok', name)
    assert.deepEqual(posts, [want], name)
  }
})

Deno.test('a redact that waits for file storage can be tried again before its time', async () => {
  const c = pageOver(one(redactOf({ state: 'running' }), { last_error: "File storage isn't answering." }))
  await c.load()
  assert.match(textOf(c.html()), /Running .*File storage isn't answering\. .*Retry now/)
  assert.ok(button(c.html(), 'retry'))
})

Deno.test('a decision that went through is never reported as failed because the page could not load again', async () => {
  const posts: unknown[] = [], state: { broken?: boolean } = {}, c = pageOver(full(), posts, state)
  await c.load()
  state.broken = true
  for (const [name, d] of PRESSES) assert.deepEqual(await c.act(name, d), { kind: 'warn', text: "Saved, but the page couldn't refresh. Reload it." }, name)
  assert.equal(posts.length, PRESSES.length)
  // And one that didn't is never reported as saved.
  const late: { broken?: boolean } = {}, d = pageOver({ ...full(), 'POST /me/cleanup/r-1/confirm': refuse(409, 'stale_job_state: x') }, [], late)
  await d.load()
  late.broken = true
  assert.deepEqual(await d.act('confirm', { id: 'r-1', hash: HASH }), { kind: 'warn', text: "This changed since you opened the page. The page couldn't refresh. Reload it." })
  const busy: { broken?: boolean } = {}, e = pageOver({ ...full(), 'POST /me/cleanup/r-1/confirm': refuse(409, 'redact_in_progress: x') }, [], busy)
  await e.load()
  busy.broken = true
  assert.deepEqual(await e.act('confirm', { id: 'r-1', hash: HASH }), { kind: 'warn', text: "Nothing was changed, and the page couldn't refresh. Reload it." })
})

Deno.test('one request that can’t be opened, or an archive that can’t be checked, leaves the rest of the page working', async () => {
  const c = pageOver({ ...full(), '/me/cleanup/r-1': refuse(503, "File storage isn't answering."), '/me/cleanup/archive': refuse(500, 'Internal error.') })
  await c.load()
  const text = textOf(c.html())
  assert.match(text, /The archive couldn't be checked: Internal error\./)
  assert.match(text, /Forget 1 note Can be undone .*File storage isn't answering\. You can confirm it once this page can show what it takes\. Reject/)
  assert.equal(button(c.html(), 'confirm'), '', 'nothing is confirmed unseen')
  assert.match(text, /Old tea obs-2 Restore/)
  // One the server says has ended isn't offered any more.
  const e = pageOver(one({}, { state: 'canceled', entries: [] }))
  await e.load()
  assert.match(textOf(e.html()), /Waiting on you Nothing\..*Earlier requests Forget 1 note: canceled/)
})

Deno.test('who asked is said in words, and long ids wait behind a press', async () => {
  const hex = '0123456789abcdef'.repeat(2), answers: Record<string, any> = {
    '/me/cleanup': { requests: [listed({ requested_by: `studio|paseo-${hex}` }), listed({ id: 'r-2', requested_by: 'oauth:7c1d2e3f-4a5b-4c6d-8e7f-901234567890|au' })] },
    '/me/cleanup/r-1': shown(), '/me/cleanup/r-2': shown({ id: 'r-2' }), '/me/cleanup/archive': { failed_batches: [{ sha256: SHA, fault: 'missing' }] },
  }
  const c = cleanupClient({ esc, names: agentNames, time: (t: string) => esc(t), api: async (path: string) => answers[path] ?? {} })
  await c.load()
  const seen = textOf(c.html().replace(/(<\/summary>)[\s\S]*?<\/details>/g, '$1'))
  assert.match(seen, /Asked for by a Paseo session on studio,/)
  assert.match(seen, /Asked for by au in a connected app,/)
  assert.doesNotMatch(seen, /[0-9a-f]{12}/)
  assert.ok(textOf(c.html()).includes(SHA))
  assert.match(c.html(), /aria-label="Confirm: Forget 1 note">Forget 1 note</, 'the button says what it does')
})
