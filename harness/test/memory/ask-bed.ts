import assert from 'node:assert/strict'
import { bearer, idOf, nonce, sha256 } from './bed.ts'
import type { bedOf, Owner } from './cleanup-bed.ts'
import { exec, sql } from './server.ts'

export type Json = Record<string, any>
type Bed = ReturnType<typeof bedOf>

export function connect(o: Owner, box: string): string {
  const token = `tok-${nonce()}${nonce()}`
  exec(`insert into memory.device (name, token_sha256, owner_id) values ('${box}', '${sha256(token)}', '${o.id}')`)
  return token
}

export async function chat(bed: Bed, o: Owner, token: string, opts: { client?: string; slot?: string } = {}) {
  const slot = opts.slot ? { 'x-clyde-slot': opts.slot } : {}
  const init = await bed.call('POST', '/mcp', { ...bearer(token), ...slot }, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: opts.client ?? 'claude-code', version: '1' } } })
  assert.equal(init.status, 200, init.text)
  const session = String(init.headers['mcp-session-id'])
  const send = async (name: string, args: Json = {}, headers: Record<string, string> = {}) => {
    const r = await bed.call('POST', '/mcp', { ...bearer(token), ...slot, 'mcp-session-id': session, ...headers }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
    const body = r.text ? JSON.parse(r.text) : {}, all = ((body.result?.content ?? []) as { text: string }[]).map((c) => c.text)
    return { status: r.status, all: all.join('\n'), text: all[0] ?? body.error?.message ?? '', error: Boolean(body.error || body.result?.isError) }
  }
  return { o, token, session, send }
}
export type Chat = Awaited<ReturnType<typeof chat>>

export async function agentOn(bed: Bed, o: Owner, box: string, opts: { name?: string; token?: string; more?: Json } = {}) {
  const token = opts.token ?? connect(o, box), name = opts.name ?? `${box}-agent`, c = await chat(bed, o, token, { client: `${name}-app` })
  const r = await c.send('register_agent', { name, context: 'both', surface: 'test', description: 'Keeps the harbor notes.', ...opts.more })
  assert.ok(!r.error, r.text)
  return { ...c, name, box }
}

export async function save(c: Chat, title: string, body: string, more: Json = {}) {
  const r = await c.send('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', ...more })
  assert.ok(!r.error, r.text)
  return { id: idOf(r.text), said: r.text }
}
export const reads = async (c: Chat, id: string, words: string) => (await c.send('get_entry', { id })).all.includes(words)
export const groupWith = (o: Owner, name: string, boxes: string[]) =>
  exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', '${name}', '${JSON.stringify(boxes.map((b) => `principal:${b}`))}', 'human', 'seed')`)
export const readersOf = (o: Owner, id: string) => sql(`select readers from memory.entry where owner_id = '${o.id}' and id = '${id}'`)[0]?.readers
export const versionOf = (o: Owner, id: string) => Number(sql(`select policy_version from memory.entry where owner_id = '${o.id}' and id = '${id}'`)[0].policy_version)
