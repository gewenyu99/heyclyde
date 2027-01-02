/**
 * Tier 3: the Cleanup page against the real /me/cleanup, /me/amnestics and /me/forgotten. As in access_page.test.ts, a press here is what
 * one is in the browser: a control the page drew, found by its label, with the data it carries.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { cleanupClient } from '../../../memory/proxy/cleanup-app.js'
import { jwt } from './auth.ts'
import { bearer, idOf, nonce } from './bed.ts'
import { bedOf, newOwner, secretWord, type Owner } from './cleanup-bed.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

let memory: RealMemory
let bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({ MEMORY_STORAGE_TIMEOUT_MS: '15000' })
  bed = bedOf(memory)
})
after(async () => {
  await memory?.close()
})

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const plain = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, c) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[c as string]!)
/** An address of its own for a request that is to be refused: too many from one address would lock it out. */
let refused = 0
const elsewhere = () => ({ 'x-forwarded-for': `203.0.113.${++refused % 250}` })
const count = (statement: string) => Number(sql(`select count(*)::int as n from ${statement}`)[0].n)
const LONG = 'The harbor crew checks the ropes on every boat at dawn.'

function pageOf(o: Owner, token = o.signIn(), headers: () => Record<string, string> = () => ({})) {
  const posts: string[] = []
  const client = cleanupClient({
    esc, time: (t: string) => esc(t),
    // What app.js's api() does with an answer.
    api: async (path: string, opts: { method?: string; body?: string } = {}) => {
      if (opts.method === 'POST') posts.push(path)
      const r = await bed.call(opts.method ?? 'GET', path, { ...bearer(token), ...headers() }, opts.body === undefined ? undefined : JSON.parse(opts.body))
      const data = JSON.parse(r.text)
      if (r.status >= 400) throw Object.assign(new Error(data.error), { status: r.status, data })
      return data
    },
  })
  /** Presses the button with this name, as a screen reader would say it, or its label. */
  const press = async (name: string) => {
    const buttons = [...client.html().matchAll(/<button ([^>]*)>([^<]*)<\/button>/g)].map(([, attrs, label]) => {
      const a = Object.fromEntries([...attrs.matchAll(/([a-z-]+)="([^"]*)"/g)].map((m) => [m[1], plain(m[2])]))
      return { a, name: a['aria-label'] ?? plain(label) }
    })
    const found = buttons.filter((b) => b.name === name)
    assert.equal(found.length, 1, `one button "${name}" among: ${buttons.map((b) => b.name).join(' | ')}`)
    return (await client.act(found[0].a['data-act'], Object.fromEntries(Object.entries(found[0].a).map(([k, v]) => [k.replace(/^data-/, ''), v]))))!
  }
  const text = () => plain(client.html().replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ')
  return { ...client, press, text, posts }
}
async function agentOf(o: Owner) {
  const s = await bed.open(o, { name: `cp-${nonce()}` })
  const ok = async (tool: string, args: Record<string, unknown> = {}) => {
    const r = await s.send(tool, args)
    assert.ok(!r.error, `${tool}: ${r.text}`)
    return r.text
  }
  const save = async (title: string, body: string, more: Record<string, unknown> = {}) => idOf(await ok('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', ...more }))
  return { ...s, ok, save }
}

test("only the owner's own sign-in fills the page or decides on it: a computer, an app, the runtime, the console, cron, another owner and nobody don't", { skip: SKIP }, async () => {
  const o = newOwner('pa'), a = await agentOf(o), word = secretWord(), title = `Harbor lamp ${nonce()}`
  exec(`update memory.account set oauth_apps = '{"client-x": {"id": "client-x", "name": "Claude"}}' where owner_id = '${o.id}'`)
  const id = await a.save(title, `${LONG} The key is ${word} in the spring.`), gone = await a.save(`Harbor rope ${nonce()}`, LONG)
  await a.ok('amnestics', { ids: [id], spans: ['at dawn'] })
  const hide = (await bed.me(o, 'POST', '/me/cleanup', { kind: 'forget', ids: [gone] })).data
  await bed.me(o, 'POST', `/me/cleanup/${hide.id}/confirm`, { expected_chain_hash: hide.chain_hash })
  const seen = (await bed.me(o, 'POST', '/me/cleanup', { kind: 'redact', mode: 'spans', ids: [id], spans: [word] })).data
  const broken = bed.coldBatch(o.id, [], '{"id": "half\n')
  const mask = (await bed.me(o, 'GET', '/me/amnestics')).data.masks[0].id, group = (await bed.me(o, 'GET', '/me/forgotten')).data.groups[0].id

  const reads = ['/me/cleanup', '/me/cleanup/archive', `/me/cleanup/${seen.id}`, '/me/amnestics', '/me/forgotten']
  const writes: [string, unknown][] = [[`/me/cleanup/${seen.id}/confirm`, { expected_chain_hash: seen.chain_hash }], [`/me/cleanup/${seen.id}/cancel`, {}], [`/me/cleanup/${seen.id}/retry`, {}],
    ['/me/cleanup/quarantine', { batches: [broken] }], ['/me/cleanup', { kind: 'forget', ids: [id] }], [`/me/amnestics/${mask}/revert`, {}], ['/me/amnestics', { ids: [id], spans: ['crew'] }], [`/me/forgotten/${group}/restore`, {}]]
  const state = () => JSON.stringify([sql(`select state from memory.redact_job where owner_id = '${o.id}'`), count(`memory.cleanup_request where owner_id = '${o.id}'`), count(`memory.amnestic_mask where owner_id = '${o.id}' and reverted_at is null`),
    count(`memory.forgotten_entry where owner_id = '${o.id}' and restored_at is null`), count(`memory.blob where owner_id = '${o.id}' and sha256 = '${broken}'`)])
  const was = state(), app = jwt({ sub: o.id, email: o.email, client_id: 'client-x', jti: randomUUID() })
  for (const [who, token] of [['a computer', o.token], ['an app', app], ['the runtime', memory.runtimeToken], ['the console', memory.adminToken], ['research', memory.researchToken], ['cron', memory.cronSecret], ['a made-up token', 'nope'], ['nobody', '']]) {
    const as = () => ({ ...(token ? bearer(token) : {}), ...elsewhere() })
    if (token) await assert.rejects(pageOf(o, token, elsewhere).load(), (e: any) => e.status === 401 || e.status === 403, who)
    for (const path of reads) {
      const r = await bed.call('GET', path, as())
      assert.ok(r.status === 401 || r.status === 403, `${who} ${path}: ${r.status}`)
      for (const s of [title, word, id, broken]) assert.ok(!r.text.includes(s), `${who} ${path}`)
    }
    for (const [path, body] of writes) {
      const r = await bed.call('POST', path, as(), body)
      assert.ok(r.status === 401 || r.status === 403, `${who} ${path}: ${r.status}`)
    }
  }
  assert.equal(state(), was)

  // Another owner's sign-in gets a page of its own with none of it, and what it names isn't there.
  const other = newOwner('pb'), theirs = pageOf(other)
  await theirs.load()
  assert.match(theirs.text(), /Waiting on you Nothing\./)
  for (const s of [title, word, id, broken]) assert.ok(!theirs.html().includes(s))
  for (const [path, body] of writes) {
    const r = await bed.me(other, 'POST', path, body)
    assert.ok([400, 404].includes(r.status), `${path}: ${r.status} ${r.text}`)
    assert.ok(!r.text.includes(title) && !r.text.includes(word))
  }
  assert.equal((await bed.me(other, 'GET', `/me/cleanup/${seen.id}`)).status, 404)
  assert.deepEqual((await bed.me(other, 'GET', '/me/cleanup/archive')).data, { failed_batches: [] })
  assert.equal(state(), was)
})

test('an agent asks, and the owner forgets and restores from the page', { skip: SKIP }, async () => {
  const o = newOwner('pf'), a = await agentOf(o), old = await a.save(`Harbor lamp ${nonce()}`, LONG), title = `Harbor lamp <b>new</b> ${nonce()}`
  const id = await a.save(title, `${LONG} It is new.`, { supersedes: [old] })
  await a.ok('forget', { ids: [id], reason_code: 'outdated' })
  const p = pageOf(o)
  await p.load()
  assert.match(p.text(), /Waiting on you 1 Forget 2 notes Can be undone Asked for by .*Reason: outdated.*2 notes, the replaced versions included/)
  assert.ok(p.text().includes(title) && !p.html().includes('<b>'))
  assert.equal((await p.press('Reject: Forget 2 notes')).text, 'Rejected. Nothing was changed.')
  assert.match(p.text(), /Waiting on you Nothing\..*Earlier requests Forget 2 notes: canceled/)
  await a.ok('get_entry', { id })

  await a.ok('forget', { ids: [id] })
  await p.load()
  assert.equal((await p.press('Confirm: Forget 2 notes')).kind, 'ok')
  assert.match((await a.send('get_entry', { id })).text, /^No entry /)
  assert.match(p.text(), /Forgotten notes 1 .*2 notes Forgotten /)
  assert.equal((await p.press(/Restore 2 notes with [^|]*?(?=")/.exec(plainNames(p.html()))![0])).kind, 'ok')
  await a.ok('get_entry', { id })
  assert.match(p.text(), /Forgotten notes .* None\./)
})
const plainNames = (html: string) => plain([...html.matchAll(/aria-label="([^"]*)"/g)].map((m) => `${m[1]}"`).join('\n')).replace(/<\/?b>/g, (t) => t)

test('an erase shows what it changes, is confirmed only as shown, and is followed to its end', { skip: SKIP }, async () => {
  const o = newOwner('pr'), a = await agentOf(o), word = secretWord(), id = await a.save(`Harbor lamp ${nonce()}`, `${LONG} The key is ${word} in the spring.`)
  await a.ok('post_message', { to: 'claude', body: `As noted: The key is ${word} in the spring. Bring gloves.` })
  await a.ok('redact', { action: 'preview', mode: 'entry', ids: [id] })
  const p = pageOf(o), tab = pageOf(o)
  await p.load()
  await tab.load()
  assert.match(p.text(), new RegExp(`Erase 1 note Permanent .*Changes in 1 message As noted: The key is ${word}.*Only a sentence or line that quotes.*Nobody can bring this back`))
  await p.press('Confirm: Erase 1 note')
  // Someone quotes it once more before the second press: that isn't what was on the page.
  await a.ok('post_message', { to: 'claude', body: `Again: The key is ${word} in the spring. Thanks.` })
  const late = await p.press('Erase for good')
  assert.match(late.text, /^This changed since you opened the page\. Check the refreshed state/)
  assert.equal(p.posts.length, 1, 'and it is not sent again')
  assert.equal(count(`memory.entry where owner_id = '${o.id}' and id = '${id}'`), 1)
  assert.match(p.text(), /Changes in 2 messages .*Again: /)
  await p.press('Confirm: Erase 1 note')
  assert.equal((await p.press('Erase for good')).kind, 'ok')
  assert.equal(count(`memory.entry where owner_id = '${o.id}' and id = '${id}'`), 0)
  assert.match(p.text(), /Erasing now 1 Erase 1 note Running/)
  // The other tab still offers it.
  await tab.press('Confirm: Erase 1 note')
  assert.equal((await tab.press('Erase for good')).kind, 'warn')
  assert.match(tab.text(), /Erasing now 1/)

  const job = sql(`select job_id from memory.redact_job where owner_id = '${o.id}'`)[0].job_id
  assert.equal(await bed.sweepUntil(o, job, ['completed', 'needs_attention']), 'completed')
  assert.equal(await p.press('Check again'), null)
  assert.match(p.text(), /Waiting on you Nothing\..*Earlier requests Erase 1 note: done/)
  assert.doesNotMatch(p.text(), /Erasing now/)
  assert.deepEqual(bed.hits(o.id, word), [])
})

test('a mask is listed with its words and undone from the page', { skip: SKIP }, async () => {
  const o = newOwner('pm'), a = await agentOf(o), title = `Harbor lamp ${nonce()}`, id = await a.save(title, LONG)
  await a.ok('amnestics', { ids: [id], spans: ['at dawn'], reason_code: 'private_time' })
  await a.ok('amnestics', { ids: [id], spans: ['ropes'], fields: ['body'] })
  const p = pageOf(o)
  await p.load()
  assert.match(p.text(), new RegExp(`Hidden words 2 .*${title} ${id} .*1 word or phrase hidden in body.*Show the words ropes Revert.*private_time Show the words at dawn Revert`))
  assert.match(await a.ok('get_entry', { id }), /\[redacted\] on every boat \[redacted\]/)
  // Two masks on one note, each with its own way back.
  const [, first] = /data-act="revert" data-id="([^"]+)"/.exec(p.html())!
  assert.equal((await p.act('revert', { id: first }))!.kind, 'ok')
  assert.match(await a.ok('get_entry', { id }), /ropes on every boat \[redacted\]/)
  assert.equal((await p.act('revert', { id: first }))!.kind, 'ok')
  assert.match(await a.ok('get_entry', { id }), /ropes on every boat \[redacted\]/)
  assert.equal((await p.press(`Revert what is hidden in ${title}`)).kind, 'ok')
  assert.match(await a.ok('get_entry', { id }), /on every boat at dawn/)
  assert.match(p.text(), /Hidden words Agents read .*None\./)
})

test('a batch of the archive nobody can read is on the page with no request waiting, and goes when the owner says so twice', { skip: SKIP }, async () => {
  const o = newOwner('pq'), a = await agentOf(o), id = await a.save(`Harbor lamp ${nonce()}`, LONG)
  const fine = bed.coldBatch(o.id, [{ id: `fine-${nonce()}`, title: 'Fine' }]), p = pageOf(o)
  await p.load()
  assert.match(p.text(), /Waiting on you Nothing\./)
  const broken = bed.coldBatch(o.id, [], '{"id": "half\n'), missing = bed.coldBatch(o.id, [{ id: `lost-${nonce()}` }])
  memory.storage!.objects.delete(`${o.id}/${missing}`)
  assert.match((await a.send('forget', { ids: [id] })).text, /can't be read right now.*heyclyde\.me\/cleanup/)
  await p.load()
  assert.match(p.text(), /Waiting on you 1 2 archived batches can't be read/)
  assert.ok(p.text().includes(`${broken} its file can't be understood`) && p.text().includes(`${missing} its file is gone`) && !p.text().includes(fine))
  await p.press("Delete what can't be read")
  assert.equal(p.posts.length, 0, 'the first press only asks')
  assert.equal((await p.press('Delete for good')).kind, 'ok')
  assert.match(p.text(), /Waiting on you Nothing\./)
  assert.deepEqual(sql(`select sha256 from memory.blob where owner_id = '${o.id}'`), [{ sha256: fine }])
  await a.ok('forget', { ids: [id] })
})

test('an erase that a broken batch stopped is on the page with its reason, and goes on once that is dealt with', { skip: SKIP }, async () => {
  const o = newOwner('ps'), a = await agentOf(o), id = await a.save(`Harbor lamp ${nonce()}`, LONG)
  await a.ok('redact', { action: 'preview', mode: 'entry', ids: [id] })
  const p = pageOf(o)
  await p.load()
  await p.press('Confirm: Erase 1 note')
  assert.equal((await p.press('Erase for good')).kind, 'ok')
  bed.coldBatch(o.id, [], '{"id": "half\n')
  const job = sql(`select job_id from memory.redact_job where owner_id = '${o.id}'`)[0].job_id
  assert.equal(await bed.sweepUntil(o, job, ['completed', 'needs_attention']), 'needs_attention')
  await p.load()
  assert.match(p.text(), /Waiting on you 2 1 archived batch can't be read .*Erase 1 note Stopped .*Archived notes that can't be read stop it/)
  await p.press("Delete what can't be read")
  await p.press('Delete for good')
  assert.equal((await p.press('Try again: Erase 1 note')).text, 'Started again.')
  assert.match(p.text(), /Erasing now 1/)
  assert.equal(await bed.sweepUntil(o, job, ['completed', 'needs_attention']), 'completed')
})
