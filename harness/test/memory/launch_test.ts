/**
 * The free launch: no public page asks for money, the free plan's numbers match memory.plan, "Get Clyde" leads to sign-up,
 * and the site says whether accounts are open from GET /seats.
 */
import assert from 'node:assert/strict'
import { FREE, FREE_TOKENS, SEATS_SAY, WORK_INSTALL } from '../../../memory/proxy/plan.js'
import { homePage, statePage } from '../../../memory/proxy/pages.js'
import { INDEXED } from '../../../memory/proxy/site.js'
import worker from '../../../memory/proxy/worker.js'
import { asksForMoney, asksNothing } from './asks.ts'

const ENV = { PROXY_SECRET: 'test-proxy-secret' }
const APP = ['/memories', '/entries/note-1', '/graph', '/quests', '/agents', '/apps', '/usage', '/settings', '/invite', '/invite?step=signup', '/auth/callback']
const get = async (url: string) => await worker.fetch(new Request(url, { headers: { accept: 'text/html' } }), ENV)
const page = async (path: string) => await (await get(`https://heyclyde.me${path}`)).text()
const text = (html: string) => html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const pricing = (html: string) => /<section[^>]*id="pricing"[\s\S]*?<\/section>/.exec(html)?.[0] ?? ''

Deno.test('no public page, llms.txt or sign-in page asks for money', async () => {
  for (const path of [...INDEXED, ...APP, '/nope', '/llms.txt']) asksNothing(await page(path), path)
  asksNothing(homePage('n0nce0000000000000000'), 'memory.heyclyde.me')
  for (const state of ['check_email', 'waiting', 'connected', 'refused', 'ask_email', 'closed', 'blocked', 'expired', 'error']) {
    // An older function still sends the link, and the page leaves it out.
    asksNothing(statePage({ state, client: 'Claude', free_full: true, checkout_url: 'https://memory.heyclyde.me/billing/checkout?owner=x' }, 'n0nce'), state)
  }
  // The check itself catches what the site used to say.
  for (const said of ['Starter is $2.99 USD/month', 'a $5/month API pool', 'Upgrade at https://x', 'Upgrade to Clyde at https://x', '"price":"12.99"', '14-day refund window']) {
    assert.ok(asksForMoney(said), said)
  }
  for (const fine of ['$0', '"price":"0"', 'echo "$1"', '$HOME']) assert.equal(asksForMoney(fine), null, fine)
})

Deno.test("the site's free limits are memory.plan's", () => {
  const dir = new URL('../../../memory/supabase/migrations/', import.meta.url)
  const all = [...Deno.readDirSync(dir)].map((f) => f.name).filter((n) => n.endsWith('.sql')).sort().map((n) => Deno.readTextFileSync(new URL(n, dir))).join('\n')
  // The last value any migration sets on the free row.
  const free = [...all.matchAll(/update memory\.plan\s+set([^;]*?)where id = 'free'/g)].map((m) => m[1]).join('\n')
  const last = (column: string) => Number([...free.matchAll(new RegExp(`\\b${column} = (\\d+)`, 'g'))].at(-1)?.[1])
  assert.deepEqual(
    { seats: FREE.seats, notes: FREE.notes, recalls: FREE.recalls, writes: FREE.writes, tokens: FREE.tokens, computers: FREE.computers },
    { seats: last('seats'), notes: last('entries_total'), recalls: last('recalls_month'), writes: last('remembers_month'), tokens: last('openai_tokens_month'), computers: last('connected_agents') },
  )
})

Deno.test("the site doesn't promise that a seat reopens, and says what a deleted account leaves behind", async () => {
  assert.doesNotMatch(await page('/terms'), /until one opens/)
  assert.match(text(await page('/terms')), /When every seat is taken, no new free accounts open/)
  assert.match(text(await page('/privacy')), /we keep a code made from your email address, not the address itself/)
  for (const [state, title] of [['no_seat', 'No free seat'], ['closed', 'Sign-ups are closed']]) assert.match(statePage({ state, message: 'memory: no free accounts are open right now.' }, 'n0nce'), new RegExp(`<h1[^>]*>${title}</h1>`))
})

Deno.test('the free plan is said in full, and the other plans are coming soon', async () => {
  for (const path of ['/', '/faq', '/terms', '/llms.txt']) {
    const t = text(await page(path))
    for (const w of [`first ${FREE.seats} accounts`, `${FREE.notes} stored notes`, `${FREE.recalls} recalls`, `${FREE.writes} writes`, `${FREE_TOKENS} tokens`, `${FREE.computers} computers`]) {
      assert.ok(t.includes(w), `${path} says ${w}`)
    }
    assert.match(t, /one seat per person/i, path)
    assert.match(t, /coming soon/i, path)
  }
  const plans = pricing(await page('/'))
  assert.equal((plans.match(/Coming soon/g) ?? []).length, 2, 'Starter and Clyde')
  assert.ok(!/<a\b|<button/.test(plans), 'nothing to press on a plan')
})

Deno.test('"Get Clyde" and the docs lead a new person to sign-up', async () => {
  for (const path of [...INDEXED, '/nope']) {
    const links = [...(await page(path)).matchAll(/<a [^>]*href="([^"]+)"[^>]*>(?:Get|Try) Clyde<\/a>/g)].map((m) => m[1])
    assert.ok(links.length && links.every((h) => h === '/invite'), `${path}: ${links}`)
  }
  const docs = await page('/docs'), account = docs.indexOf('<a class="cl-btn cl-btn--primary" href="/invite">Create your account</a>')
  assert.ok(account > 0 && account < docs.indexOf('Coding apps, one command'), 'the docs start with an account')
  assert.ok(homePage('n0nce').includes('href="https://heyclyde.me/invite"'), 'so does the connect page')
})

Deno.test('the work-computer command gives the installer the setting', async () => {
  // The documented command with a stand-in for the installer it downloads.
  const ran = await new Deno.Command('sh', { args: ['-c', WORK_INSTALL.replace(/^curl .* \|/, `printf 'echo "mode=$MEMORY_HOOKS"' |`)] }).output()
  assert.equal(new TextDecoder().decode(ran.stdout).trim(), 'mode=metadata')
  const said: string[] = []
  for (const path of [...INDEXED, '/llms.txt']) {
    const html = await page(path)
    assert.ok(!/MEMORY_HOOKS=metadata\s+curl/.test(html), `${path} gives the setting to curl`)
    // Every mention of the setting on a page comes with the whole command.
    if (html.includes('MEMORY_HOOKS=metadata')) {
      said.push(path)
      assert.equal(html.split('MEMORY_HOOKS=metadata').length, html.split(WORK_INSTALL).length, `${path} names the setting without the command`)
    }
  }
  assert.ok(said.includes('/docs') && said.includes('/faq') && said.includes('/llms.txt'), said.join())
})

Deno.test('/seats says open or full and nothing else, for a minute, and nothing when it cannot be read', async () => {
  const realFetch = globalThis.fetch, realNow = Date.now
  let now = realNow(), calls = 0, reply: () => Response = () => Response.json({ seats: 'open', taken: 7 })
  Date.now = () => now
  globalThis.fetch = (() => { calls++; return Promise.resolve(reply()) }) as typeof fetch
  try {
    const open = await get('https://heyclyde.me/seats')
    assert.equal(open.headers.get('cache-control'), 'public, max-age=60')
    assert.deepEqual(await open.json(), { seats: 'open' })
    reply = () => Response.json({ seats: 'full' })
    assert.deepEqual(await (await get('https://heyclyde.me/seats')).json(), { seats: 'open' })
    assert.equal(calls, 1, 'one call a minute')
    now += 61_000
    assert.deepEqual(await (await get('https://heyclyde.me/seats')).json(), { seats: 'full' })
    now += 61_000
    reply = () => Response.json({ seats: 'closed' })
    assert.deepEqual(await (await get('https://heyclyde.me/seats')).json(), { seats: 'closed' })
    for (const bad of [() => Response.json({ seats: 3 }), () => new Response('no', { status: 500 }), () => { throw new Error('down') }]) {
      now += 61_000
      reply = bad
      const r = await get('https://heyclyde.me/seats')
      assert.equal(r.status, 503)
      assert.equal(r.headers.get('cache-control'), 'no-store')
      assert.equal((await r.json()).seats, undefined)
    }
  } finally {
    globalThis.fetch = realFetch
    Date.now = realNow
  }
})

Deno.test('the home page says what /seats says', async () => {
  const html = await page('/')
  const script = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("'/seats'"))
  assert.ok(script, 'the page asks /seats')
  const run = async (fetched: () => Promise<unknown>) => {
    const el = { textContent: '' }
    new Function('document', 'fetch', 'AbortSignal', script.slice(script.indexOf('/*seats*/')))(
      { getElementById: (id: string) => id === 'seats' ? el : null }, fetched, { timeout: () => undefined })
    await new Promise((r) => setTimeout(r, 5))
    return el.textContent
  }
  const says = (seats: unknown, ok = true) => () => Promise.resolve({ ok, json: () => Promise.resolve({ seats }) })
  assert.equal(await run(says('open')), SEATS_SAY.open)
  assert.equal(await run(says('full')), SEATS_SAY.full)
  assert.match(await run(says('closed')), /^Sign-ups are closed/)
  assert.equal(await run(says('constructor')), SEATS_SAY.unknown)
  assert.equal(await run(says(undefined, false)), SEATS_SAY.unknown)
  assert.equal(await run(() => Promise.reject(new Error('down'))), SEATS_SAY.unknown)
  assert.match(SEATS_SAY.unknown, /not available right now/)
})
