/**
 * Tier 3 support: a local stand-in for the two Supabase Auth routes the memory function calls without a browser, so CI
 * never reaches Supabase. The function reads its address from SUPABASE_URL. /auth/v1/user answers for any token jwt()
 * made, as the user its email claim names, confirmed. /auth/v1/otp takes every sign-in email and only records it.
 * For /oauth/approve (R45): /auth/v1/token?grant_type=pkce trades a code in `signIns` for a session as that email, and
 * /auth/v1/oauth/authorizations/<id> describes the request in `authorizations`, whose /consent answers with a redirect to
 * its redirect_uri carrying a code (approve) or error=access_denied (deny). GET /auth/v1/verify spends an emailed link's
 * token from `links` once, and sends the browser on with a code or with Supabase Auth's error.
 */
import { createHash } from 'node:crypto'
import http from 'node:http'
import { request, type Response } from '../../src/request.ts'
import { hashOf, randomToken, startCode } from '../../../memory/supabase/functions/memory/codes.ts'

export type FakeAuth = {
  url: string
  calls: { method: string; path: string; body: any }[]
  /** A PKCE auth code and the email it signs in. */
  signIns: Record<string, string>
  /** PKCE auth codes that came from Google or GitHub, by which. Any other came from an emailed link. */
  providers: Record<string, string>
  /** PKCE auth codes whose user has no verified email, like a GitHub account with none (provider sign-in). */
  unverified: Set<string>
  /** An email and its password, for password sign-in (R55). */
  passwords: Record<string, string>
  /** An authorization request by id: where its code goes and the client that asked. */
  authorizations: Record<string, { redirect_uri: string; client: { id: string; name: string } }>
  /** An authorization the person approved before: Supabase Auth answers with only where to go, and asks for no consent. */
  settled: Record<string, string>
  /** An emailed link's token and the email it signs in. Opening it at /auth/v1/verify spends it. */
  links: Record<string, string>
  /** The full address of every /auth/v1/otp call, with the redirect_to its email would carry. */
  otpUrls: string[]
  /** When non-null, POST /auth/v1/otp replies with this status and JSON body instead of 200. */
  otpFailure: { status: number; body: unknown } | null
  /** When non-null, GET /auth/v1/user answers this status, as an outage or a refusal would. */
  userFailure: number | null
  /** When non-null, these calls answer this status, as an outage would. */
  verifyFailure: number | null
  authorizationFailure: number | null
  consentFailure: number | null
  tokenFailure: number | null
  /** What GET /auth/v1/settings answers: the providers that are on, or a status, as an outage would. When null there is no such route. */
  settings: Record<string, boolean> | number | null
  deletedUsers: Set<string>
  close: () => Promise<void>
}

const b64url = (text: string) => Buffer.from(text).toString('base64url')

/** A Supabase Auth access token for these claims. Only the fake reads it, so the signature is made up. Give each test
 * its own jti, since memory caches a token's answer for a minute. */
export function jwt(claims: Record<string, unknown>): string {
  // iat: when it was signed, as Supabase Auth has it. Memory reads it to tell a sign-in from before an account was deleted.
  return `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: Date.now() / 1000, ...claims }))}.fake-signature`
}

function claimsOf(header: string): Record<string, any> | null {
  try {
    return JSON.parse(Buffer.from(header.replace(/^Bearer /, '').split('.')[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

/** extra answers first: a route table mounted on the same origin, like the fake Storage under /storage/v1. */
export async function startFakeAuth(extra?: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => boolean): Promise<FakeAuth> {
  const calls: FakeAuth['calls'] = []
  const signIns: FakeAuth['signIns'] = {}
  const providers: FakeAuth['providers'] = {}
  const passwords: FakeAuth['passwords'] = {}
  const authorizations: FakeAuth['authorizations'] = {}
  const settled: FakeAuth['settled'] = {}
  const links: FakeAuth['links'] = {}
  const otpUrls: string[] = []
  const deletedUsers = new Set<string>()
  const unverified = new Set<string>()
  const state: FakeAuth = {
    url: '',
    calls,
    signIns,
    providers,
    unverified,
    passwords,
    authorizations,
    settled,
    links,
    otpUrls,
    otpFailure: null,
    userFailure: null,
    verifyFailure: null,
    authorizationFailure: null,
    consentFailure: null,
    tokenFailure: null,
    settings: null,
    deletedUsers,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (extra?.(req, res, Buffer.concat(chunks))) return
      const path = new URL(req.url ?? '/', 'http://fake').pathname
      let body: any = null
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      } catch {
        // Not JSON. Recorded as null.
      }
      calls.push({ method: req.method ?? '', path, body })
      const reply = (status: number, out: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out))
      }
      if (req.method === 'GET' && path === '/auth/v1/verify') {
        if (state.verifyFailure) return reply(state.verifyFailure, { msg: 'fake Supabase Auth is down' })
        const query = new URL(req.url ?? '/', 'http://fake').searchParams
        const token = query.get('token') ?? '', to = new URL(query.get('redirect_to') ?? 'https://memory.heyclyde.me')
        const email = links[token]
        if (email) {
          delete links[token]
          signIns[`code-${token}`] = email
          to.searchParams.set('code', `code-${token}`)
        } else {
          for (const [k, v] of [['error', 'access_denied'], ['error_code', 'otp_expired'], ['error_description', 'Email link is invalid or has expired']]) to.searchParams.set(k, v)
        }
        res.writeHead(303, { location: to.toString() })
        return res.end()
      }
      if (!req.headers.apikey) return reply(401, { msg: 'No API key found in request' })
      if (req.method === 'GET' && path === '/auth/v1/settings' && state.settings !== null) {
        return typeof state.settings === 'number' ? reply(state.settings, { msg: 'fake Supabase Auth is down' }) : reply(200, { external: state.settings })
      }
      if (req.method === 'GET' && path === '/auth/v1/user') {
        if (state.userFailure) return reply(state.userFailure, { msg: 'fake Supabase Auth says no' })
        const claims = claimsOf(req.headers.authorization ?? '')
        if (!claims?.email) return reply(401, { msg: 'invalid JWT' })
        if (claims.sub && deletedUsers.has(String(claims.sub).toLowerCase())) return reply(401, { msg: 'user deleted' })
        // A token with unconfirmed: true is a user who never clicked their confirmation link.
        return reply(200, { id: claims.sub ?? 'fake-user', email: claims.email, email_confirmed_at: claims.unconfirmed ? null : '2026-11-01T00:00:00Z' })
      }
      const adminDel = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(path)
      if (req.method === 'DELETE' && adminDel) {
        const uid = decodeURIComponent(adminDel[1]).toLowerCase()
        deletedUsers.add(uid)
        return reply(200, { id: uid, deleted: true })
      }
      if (req.method === 'POST' && path === '/auth/v1/otp') {
        otpUrls.push(req.url ?? '')
        if (state.otpFailure) return reply(state.otpFailure.status, state.otpFailure.body)
        return reply(200, {})
      }
      if (req.method === 'POST' && path === '/auth/v1/token' && new URL(req.url ?? '/', 'http://fake').searchParams.get('grant_type') === 'password') {
        const email = String(body?.email ?? '')
        if (!email || passwords[email] === undefined || passwords[email] !== body?.password) return reply(400, { msg: 'Invalid login credentials' })
        const h = createHash('sha256').update(email).digest('hex')
        const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
        return reply(200, { access_token: jwt({ sub: id, email }), user: { id, email, email_confirmed_at: '2026-11-01T00:00:00Z', factors: [] } })
      }
      if (req.method === 'POST' && path === '/auth/v1/token') {
        if (state.tokenFailure) return reply(state.tokenFailure, { msg: 'fake Supabase Auth is down' })
        const email = signIns[body?.auth_code]
        if (!email || !body?.code_verifier) return reply(400, { msg: 'invalid flow state' })
        // A stable uuid per email, as Supabase Auth gives each user one.
        const h = createHash('sha256').update(email).digest('hex')
        const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
        const confirmed = unverified.has(body.auth_code) ? null : '2026-11-01T00:00:00Z'
        return reply(200, { access_token: jwt({ sub: id, email }), user: { id, email, email_confirmed_at: confirmed, app_metadata: { provider: providers[body.auth_code] ?? 'email' } } })
      }
      const oauth = /^\/auth\/v1\/oauth\/authorizations\/([^/]+)(\/consent)?$/.exec(path)
      if (oauth) {
        const found = authorizations[decodeURIComponent(oauth[1])]
        const claims = claimsOf(req.headers.authorization ?? '')
        if (!claims?.email) return reply(401, { msg: 'invalid JWT' })
        if (claims.sub && deletedUsers.has(String(claims.sub).toLowerCase())) return reply(401, { msg: 'user deleted' })
        if (!oauth[2] && state.authorizationFailure) return reply(state.authorizationFailure, { msg: 'fake Supabase Auth is down' })
        if (oauth[2] && state.consentFailure) return reply(state.consentFailure, { msg: 'fake Supabase Auth is down' })
        if (settled[decodeURIComponent(oauth[1])]) return reply(200, { redirect_url: settled[decodeURIComponent(oauth[1])] })
        if (!found) return reply(404, { msg: 'authorization not found' })
        if (req.method === 'GET' && !oauth[2]) return reply(200, { authorization_id: oauth[1], ...found })
        if (req.method === 'POST' && oauth[2]) {
          const to = new URL(found.redirect_uri)
          if (body?.action === 'approve') to.searchParams.set('code', `code-${oauth[1]}`)
          else to.searchParams.set('error', 'access_denied')
          return reply(200, { redirect_url: to.toString() })
        }
      }
      reply(404, { msg: `fake Supabase Auth has no ${req.method} ${path}` })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  state.url = `http://127.0.0.1:${port}`
  return state
}

/** A sign-in under way, as the browser that asked has it: the statement that puts its row in, that browser's cookie and the
 * code its window shows. */
export async function startedSignIn(id: string, verifier: string): Promise<{ row: string; cookie: string; code: string }> {
  const secret = randomToken(), { code, kept } = await startCode(id, secret)
  return {
    row: `insert into memory.oauth_consent (authorization_id, code_verifier, starter, code_hash, sent_to)
      values ('${id}', '${verifier}', '${await hashOf(secret)}', '${kept}', 's•••@example.com');`,
    cookie: `__Host-clyde_start_${id}=${secret}`,
    code,
  }
}

/** The code a waiting window shows, off its text or its JSON. */
export const shownCode = (text: string) => /\b[2-9A-Z]{4}-[2-9A-Z]{4}\b/.exec(text)?.[0] ?? ''

export function cookiePair(headers: Record<string, string | string[] | undefined>, name: string): string {
  const raw = headers['set-cookie']
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  for (const item of list) {
    const part = item.split(';', 1)[0]?.trim() ?? ''
    // A cookie for one sign-in carries its id after the name, so two tabs keep one each.
    if ((part.startsWith(`${name}=`) || part.startsWith(`${name}_`)) && !part.endsWith('=')) return part
  }
  return ''
}

const decodeHtml = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')

export function extractAllow(res: Pick<Response, 'status' | 'text' | 'headers'>): {
  token: string; cookie: string; action: string | null; json: Record<string, any> | null
} {
  const cookie = cookiePair(res.headers, '__Host-clyde_allow')
  try {
    const json = JSON.parse(res.text)
    if (json && typeof json === 'object' && json.state === 'confirm_allow') {
      return { token: String(json.decision_token ?? ''), cookie, action: null, json }
    }
  } catch { /* HTML response */ }
  const actionMatch = /<form[^>]*\baction="([^"]+)"/i.exec(res.text)
  const tokenMatch = /name="decision_token"\s+value="([^"]+)"/i.exec(res.text)
  return {
    token: tokenMatch ? decodeHtml(tokenMatch[1]) : '',
    cookie,
    action: actionMatch ? decodeHtml(actionMatch[1]) : null,
    json: null,
  }
}

export async function submitAllow(
  baseUrl: string,
  promptRes: Pick<Response, 'status' | 'text' | 'headers'>,
  id: string,
  opts: { decision?: 'allow' | 'deny'; headers?: Record<string, string>; token?: string; cookie?: string; code?: string } = {},
): Promise<Response> {
  const parsed = extractAllow(promptRes)
  const target = parsed.action
    ? new URL(parsed.action, `${baseUrl}/oauth/`).toString()
    : `${baseUrl}/oauth/approve?authorization_id=${encodeURIComponent(id)}`
  const token = opts.token ?? parsed.token
  const cookie = opts.cookie ?? parsed.cookie
  const headers: Record<string, string> = {
    ...(opts.headers ?? {}),
    'content-type': 'application/x-www-form-urlencoded',
  }
  if (cookie) headers.cookie = headers.cookie ? `${headers.cookie}; ${cookie}` : cookie
  return await request('POST', target, {
    headers,
    body: new URLSearchParams({ decision: opts.decision ?? 'allow', decision_token: token, ...(opts.code ? { code: opts.code } : {}) }).toString(),
    timeoutMs: 30_000,
  })
}
