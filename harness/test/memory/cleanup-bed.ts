/** Tier 3 support for amnestics, forget and redact: an owner of its own per test, MCP sessions that give back a whole answer (cards
 * included), hand-made cold batches, every surface an agent reads, and a scan of everything an owner's rows and files hold. */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { request } from '../../src/request.ts'
import { jwt } from './auth.ts'
import { bearer, bedFor, nonce, sha256 } from './bed.ts'
import { exec, sql, type RealMemory } from './server.ts'
import { WEN_ID } from './tenants.ts'

export const COLD = 'application/x-clyde-cold-archive'
/** Letters only, so no secret pattern matches it, and short, so it stays under the share of a field an agent may mask. */
export const secretWord = (n = 12) => 'z' + [...randomBytes(n - 1)].map((b) => 'bcdfghjklmnpqrstvwxz'[b % 20]).join('')
export const lit = (s: string) => `'${s.replaceAll("'", "''")}'`

export type Owner = ReturnType<typeof newOwner>
export function newOwner(tag: string) {
  const id = randomUUID(), email = `cl-${tag}-${nonce()}@example.com`, token = `device-${tag}-${nonce()}${nonce()}`
  exec(`insert into memory.allowed_email (email, plan) values ('${email}', 'owner');
    insert into memory.account (owner_id, email, email_confirmed) values ('${id}', '${email}', true);
    insert into memory.device (name, token_sha256, owner_id) values ('${tag}-box', '${sha256(token)}', '${id}');`)
  return { id, email, token, signIn: () => jwt({ sub: id, email, jti: randomUUID() }) }
}

export function bedOf(memory: RealMemory) {
  const bed = bedFor(memory)

  /** An MCP session for the owner's computer, on one arm. ui: true gets the cards too. `raw` is the whole JSON-RPC answer. */
  async function open(o: { id: string; token: string }, opts: { client?: string; ui?: boolean; arm?: string; name?: string } = {}) {
    const params: Record<string, unknown> = { protocolVersion: '2025-11-25', clientInfo: { name: opts.client ?? 'claude-code', version: '1' } }
    if (opts.ui) params.capabilities = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }
    const init = await bed.call('POST', '/mcp', bearer(o.token), { jsonrpc: '2.0', id: 1, method: 'initialize', params })
    assert.equal(init.status, 200, init.text)
    const session = String(init.headers['mcp-session-id'])
    if (opts.arm) {
      exec(`insert into memory.mcp_session (owner_id, id, arm, param_set, unit) values ('${o.id}', '${session}', '${opts.arm}', '${opts.arm}.v1', '${session}')
        on conflict (owner_id, id) do update set arm = excluded.arm, param_set = excluded.param_set, unit = excluded.unit;`)
    }
    const send = async (name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = { 'mcp-session-id': session }) => {
      const r = await bed.call('POST', '/mcp', { ...bearer(o.token), ...headers }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
      const body = JSON.parse(r.text)
      return { status: r.status, raw: r.text, text: String(body.result?.content?.[0]?.text ?? body.error?.message ?? ''), error: Boolean(body.result?.isError ?? body.error) }
    }
    if (opts.name) {
      const reg = await send('register_agent', { name: opts.name, context: 'both', surface: 'test', description: 'A cleanup test agent.' })
      assert.ok(!reg.error, reg.text)
    }
    return { session, send }
  }

  /** The signed-in owner's own route. */
  async function me(o: Owner, method: string, path: string, body?: unknown) {
    const r = await request(method, `${memory.url}${path}`, { headers: bearer(o.signIn()), body, timeoutMs: 120_000 })
    let data: any = null
    try {
      data = JSON.parse(r.text)
    } catch { /* NDJSON or empty */ }
    return { status: r.status, text: r.text, data }
  }

  /** /me/export as rows by table. */
  async function exported(o: Owner) {
    const r = await me(o, 'GET', '/me/export')
    assert.equal(r.status, 200, r.text.slice(0, 300))
    const rows: Record<string, any[]> = {}
    for (const line of r.text.split('\n').filter(Boolean)) {
      const { table, row } = JSON.parse(line)
      ;(rows[table] ??= []).push(row)
    }
    return { text: r.text, rows }
  }

  const cron = async (path: string) => {
    const r = await request('POST', `${memory.url}${path}`, { headers: bearer(memory.cronSecret), timeoutMs: 120_000 })
    assert.equal(r.status, 200, r.text)
    return JSON.parse(r.text)
  }
  /** Ages an owner's notes past the archive's day of grace and archives what qualifies. */
  async function archiveNow(o: { id: string }) {
    exec(`update memory.entry set created_at = created_at - interval '3 days' where owner_id = '${o.id}';
      update memory.retrieval set learned_at = now() where owner_id = '${o.id}' and learned_at is null;
      delete from memory.setting where name = 'cold_archive_lease';`)
    return cron('/blobs/sweep?sync=1')
  }
  /** Runs the redact sweep until the job settles, or `passes` times. */
  async function sweepUntil(o: Owner, job: string, states: string[], passes = 12) {
    let state = ''
    for (let i = 0; i < passes; i++) {
      await cron('/redact/sweep?sync=1')
      state = sql(`select state from memory.redact_job where owner_id = '${o.id}' and job_id = '${job}'`)[0]?.state
      if (states.includes(state)) return state
    }
    return state
  }

  /** A cold batch as the archive writes one. Returns its sha256. */
  function coldBatch(owner: string, records: Record<string, unknown>[], text?: string) {
    const lines = text ?? records.map((r) => JSON.stringify({
      title: 'Archived', body: 'Archived body.', evidence: null, evidence_kind: null, evidence_sha256: null, pattern: 'observations', kind: 'observation',
      scope: 'global', authority: 'draft', sensitivity: 'normal', lang: 'en', valid_from: null, source_id: null, project: null, project_slug: null, category: 'general',
      context: 'general', transferability: 'general', computer: null, readers: null, confidence: 0.05, miss_streak: 0, payload_sha256: null,
      created_at: '2026-11-01T00:00:00.000Z', archived_at: '2026-11-20T00:00:00.000Z', reason: 'superseded', links: [], ...r,
    })).join('\n') + '\n'
    const bytes = Buffer.from(lines), sha = sha256(bytes)
    memory.storage!.put(owner === WEN_ID ? sha : `${owner}/${sha}`, bytes, { contentType: COLD })
    exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${owner}', '${sha}', '${COLD}', ${bytes.length}, null, 'storage')`)
    return sha
  }

  /** Every place an agent reads notes, as [name, whole answer]. `safe` is a query that never holds the masked words. */
  async function surfaces(o: Owner, ids: string[], safe: string): Promise<[string, string][]> {
    const out: [string, string][] = []
    for (const arm of ['hybrid', 'index', 'spreading']) {
      const s = await open(o, { ui: true, arm, client: `chat-${arm}` })
      const first = await s.send('recall', { query: safe })
      out.push([`recall ${arm}`, first.raw])
      const rid = /retrieval ([0-9a-f-]{36})/.exec(first.text)?.[1]
      if (rid) out.push([`recall_more ${arm}`, (await s.send('recall_more', { retrieval_id: rid })).raw])
    }
    const s = await open(o, { ui: true, client: 'chat-open' })
    out.push(['search_archive', (await s.send('search_archive', { query: safe, include: 'all' })).raw])
    out.push(['search_archive cold', (await s.send('search_archive', { query: safe, include: 'cold' })).raw])
    out.push(['list_quests', (await s.send('list_quests', { context: 'all', state: 'all' })).raw])
    for (const id of ids) {
      out.push([`get_entry ${id}`, (await s.send('get_entry', { id })).raw])
      out.push([`blame ${id}`, (await s.send('blame', { id })).raw])
      out.push([`GET /entries/${id}`, (await bed.call('GET', `/entries/${encodeURIComponent(id)}`, bearer(o.token))).text])
    }
    return out
  }

  /** Every owned table row, and every Storage object, of one owner that holds `word`, as text or as the bytes of a file. */
  function hits(owner: string, word: string): string[] {
    const tables = sql(`select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attname = 'owner_id'
      where n.nspname = 'memory' and c.relkind = 'r' order by 1`).map((r) => r.t as string)
    const like = `%${word}%`, hex = `%${Buffer.from(word).toString('hex')}%`
    const found = sql(tables.map((t) => `select '${t}' as t, count(*)::int as n from memory.${t} x where x.owner_id = '${owner}'
      and (x::text ilike ${lit(like)} or x::text like ${lit(hex)})`).join(' union all ')).filter((r) => r.n > 0).map((r) => `${r.t}: ${r.n}`)
    for (const [name, object] of memory.storage!.objects) {
      const mine = owner === WEN_ID ? !name.includes('/') : name.includes(owner)
      if (mine && object.bytes.includes(word)) found.push(`Storage ${name}`)
    }
    return found
  }

  /** Every row of these tables through /export. The admin token gets everybody's, the backup token the owner's own. */
  async function backup(token: string, tables: string[]) {
    const lines: string[] = []
    for (const table of tables) {
      for (let offset = 0;;) {
        const r = await bed.call('GET', `/export?table=${table}&offset=${offset}`, bearer(token))
        assert.equal(r.status, 200, r.text)
        const rows = r.text.split('\n').filter(Boolean)
        lines.push(...rows)
        // Lines a redact withholds still count, so the next page starts after them.
        const passed = Number(r.headers['x-rows'])
        offset += passed
        if (!passed || (!r.headers['x-truncated'] && passed < 500)) break
      }
    }
    exec(`delete from memory.setting where name = 'export_active_until'`)
    return lines
  }

  return { ...bed, open, me, exported, cron, archiveNow, sweepUntil, coldBatch, surfaces, hits, backup }
}
