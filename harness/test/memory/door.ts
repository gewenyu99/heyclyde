/**
 * Tier 3 support for the sign-in tests: the real Worker in front of the real function and the fake Supabase Auth, and
 * browsers that keep cookies, so a test walks the pages a person does. Nothing leaves this computer: the Worker's two
 * upstream addresses are answered by the local function and the fake.
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { request } from '../../src/request.ts'
import { repoRoot } from '../../src/config.ts'
import { tempDir } from '../helpers.ts'
import worker from '../../../memory/proxy/worker.js'
import { nonce } from './bed.ts'
import type { RealMemory } from './server.ts'

export const HOST = 'https://memory.heyclyde.me'
const FUNCTION = 'https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory'
const AUTH = 'https://wlhlncmgjqyidosunugv.supabase.co'

export type Page = { status: number; url: string; text: string; headers: Headers }
type Cf = { country: string; regionCode?: string }

/** What the page's one form would send: its hidden fields, and where it goes. */
export function formOf(page: Page) {
  const form = /<form[^>]*method="post"[^>]*>[\s\S]*?<\/form>/.exec(page.text)?.[0] ?? ''
  const plain = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const fields: Record<string, string> = {}
  for (const [tag] of form.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) fields[/name="([^"]*)"/.exec(tag)![1]] = plain(/value="([^"]*)"/.exec(tag)?.[1] ?? '')
  return { html: form, action: plain(/action="([^"]*)"/.exec(form)?.[1] ?? ''), fields, asksCode: /name="code"/.test(form) }
}

export const h1 = (page: Page) => (/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(page.text)?.[1] ?? '').replace(/<[^>]+>/g, '').trim()
/** The code a waiting page shows, or ''. */
export const codeOn = (page: Page) => /<code[^>]*id="code"[^>]*>([^<]+)<\/code>/.exec(page.text)?.[1] ?? ''

export function startDoor(memory: RealMemory, secret: string) {
  const env = { PROXY_SECRET: secret, SUPABASE_ANON_KEY: 'fake-anon-key' }
  const real = globalThis.fetch
  /** Everything the Worker asked Supabase Auth itself. */
  const verified: string[] = []
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input)
    const to = url.startsWith(FUNCTION) ? memory.url + url.slice(FUNCTION.length) : url.startsWith(AUTH) ? memory.auth.url + url.slice(AUTH.length) : ''
    if (!to) throw new Error(`the Worker asked for ${url}`)
    if (url.startsWith(`${AUTH}/auth/v1/verify`)) verified.push(url)
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    delete headers['content-length']
    const body = init.body === undefined || init.body === null ? undefined : await new Response(init.body).text()
    const r = await request(init.method ?? 'GET', to, { headers, body, timeoutMs: 30_000 })
    const out = new Headers()
    for (const [k, v] of Object.entries(r.headers)) if (!['content-length', 'transfer-encoding', 'connection'].includes(k)) for (const one of ([] as string[]).concat(v ?? [])) out.append(k, one)
    return new Response([204, 302, 303].includes(r.status) ? null : r.text, { status: r.status, headers: out })
  }) as typeof fetch

  const ask = async (method: string, url: string, headers: Record<string, string>, body: string | undefined, cf: Cf): Promise<Page> => {
    const req = new Request(url, { method, headers, body, redirect: 'manual' })
    Object.defineProperty(req, 'cf', { value: cf })
    const r = await worker.fetch(req, env)
    return { status: r.status, url, text: await r.text(), headers: r.headers }
  }

  let last = 0
  /** A browser with cookies of its own. go() follows redirects on Clyde's hosts, and stops at anyone else's address. */
  const browser = (cf: Cf = { country: 'US' }, ip = `198.51.100.${++last % 250}`) => {
    const jar = new Map<string, string>()
    const once = async (method: string, url: string, form?: Record<string, string>) => {
      const host = new URL(url).host
      const cookie = [...jar].filter(([k]) => k.startsWith(`${host} `)).map(([k, v]) => `${k.slice(host.length + 1)}=${v}`).join('; ')
      const page = await ask(method, url, {
        accept: 'text/html', 'cf-connecting-ip': ip, ...(cookie ? { cookie } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      }, form ? new URLSearchParams(form).toString() : undefined, cf)
      for (const set of page.headers.getSetCookie()) {
        const [pair] = set.split(';'), at = pair.indexOf('='), key = `${host} ${pair.slice(0, at)}`
        if (/Max-Age=0\b/.test(set)) jar.delete(key)
        else jar.set(key, pair.slice(at + 1))
      }
      return page
    }
    const go = async (method: string, path: string, form?: Record<string, string>): Promise<Page> => {
      let page = await once(method, new URL(path, HOST).toString(), form)
      for (let i = 0; i < 5; i++) {
        // The one page that moves on at once: the bounce after Allow. The waiting page's own refresh is left to the test.
        const next = [301, 302, 303].includes(page.status) ? page.headers.get('location') : /^0; url=(.+)$/.exec(page.headers.get('refresh') ?? '')?.[1]
        if (!next) break
        const to = new URL(next, page.url)
        if (!['memory.heyclyde.me', 'heyclyde.me'].includes(to.host)) return { ...page, url: to.toString() }
        page = await once('GET', to.toString())
      }
      return page
    }
    return {
      jar, once,
      open: (path: string) => go('GET', path),
      post: (path: string, form: Record<string, string>) => go('POST', path, form),
      /** Press a button on this page, with what the person typed. */
      press: (page: Page, typed: Record<string, string> = {}) => {
        const form = formOf(page)
        if (!form.action) throw new Error(`no form on ${page.url}: ${h1(page)}\n${page.text.slice(-1500)}`)
        return go('POST', form.action, { ...form.fields, ...typed })
      },
    }
  }

  /** The link in the last email Supabase Auth was asked to send, for this address, as the email template writes it. */
  const emailed = (email: string) => {
    const url = memory.auth.otpUrls.at(-1)
    if (!url) throw new Error('no email was asked for')
    const token = `tok${nonce()}`, to = new URL(url, 'http://fake').searchParams.get('redirect_to') ?? ''
    memory.auth.links[token] = email
    // The installer names this computer's own test address, where the emailed link would name Clyde's.
    const landing = new URL(to)
    return `${HOST}/auth/v1/verify?token=${token}&type=magiclink&redirect_to=${encodeURIComponent(HOST + landing.pathname + landing.search)}`
  }

  return { browser, emailed, verified, ask, close: () => { globalThis.fetch = real } }
}
export type Door = ReturnType<typeof startDoor>

/** The Worker behind a local address, for install.sh to talk to. Its sign-in calls (/auth/v1) reach heyclyde.me, as they do for
 * real when the function was started with MEMORY_SITE_AUTH_URL at this address. */
export async function serveDoor(door: Door, port = 0) {
  // Every call comes from an address of its own, so the hourly limits on one address stay out of these tests.
  let from = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const headers: Record<string, string> = { 'cf-connecting-ip': `203.0.${100 + (++from >> 8)}.${from & 255}` }
      for (const [k, v] of Object.entries(req.headers)) if (!['host', 'connection', 'content-length', 'expect'].includes(k)) headers[k] = String(v)
      try {
        const page = await door.ask(req.method!, (req.url!.startsWith('/auth/v1/') ? 'https://heyclyde.me' : HOST) + req.url, headers, chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined, { country: 'US' })
        res.writeHead(page.status, { 'content-type': page.headers.get('content-type') ?? 'text/plain' })
        res.end(page.text)
      } catch (e) {
        res.writeHead(500)
        res.end(String(e))
      }
    })
  })
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }) }
}

/** The checkout's own install.sh in an empty HOME, signing in by email with no terminal. */
export function runInstaller(url: string, email: string, device: string) {
  const home = tempDir('clyde-door-')
  const script = join(repoRoot(), 'memory', 'supabase', 'functions', 'memory', 'client', 'install.sh')
  const child = spawn('/bin/sh', [script], {
    env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', MEMORY_URL: url, MEMORY_EMAIL: email, MEMORY_DEVICE: device, NO_PROXY: '*', no_proxy: '*' },
    stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  })
  let out = ''
  child.stdout.on('data', (c) => (out += c))
  child.stderr.on('data', (c) => (out += c))
  const done = new Promise<number | null>((r) => child.once('close', (code) => r(code)))
  return {
    home, done, log: () => out,
    code: () => /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(out)?.[1] ?? '',
    stop: async () => {
      if (child.exitCode === null) try { process.kill(-child.pid!) } catch { /* gone */ }
      await done
      rmSync(home, { recursive: true, force: true })
    },
  }
}
