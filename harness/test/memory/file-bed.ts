import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from '../../src/request.ts'
import { waitFor } from '../helpers.ts'
import { jwt } from './auth.ts'
import { bearer, nonce, raw, sha256, uploadUrl } from './bed.ts'
import { bedOf } from './cleanup-bed.ts'
import { exec, sql, type RealMemory } from './server.ts'

export type Plan = 'free' | 'starter' | 'clyde' | 'partner' | 'owner'
export type Person = { id: string; email: string; token: string; signIn: () => string }

export function personOn(plan: Plan): Person {
  const id = randomUUID(), email = `files-${nonce()}@example.com`, token = `device-${nonce()}${nonce()}`
  if (plan === 'owner') exec(`insert into memory.allowed_email (email, plan) values ('${email}', 'owner')`)
  exec(`insert into memory.account (owner_id, email, email_confirmed, free_slot) values ('${id}', '${email}', true, ${plan === 'free'});
    insert into memory.device (name, token_sha256, owner_id) values ('box-${nonce()}', '${sha256(token)}', '${id}');`)
  if (plan !== 'free' && plan !== 'owner') {
    exec(`insert into memory.entitlement (owner_id, provider, plan, state, event_at, current_period_end)
      values ('${id}', '${plan === 'partner' ? 'invite' : 'polar'}', '${plan}', '${plan === 'partner' ? 'comp' : 'paid'}', now(), now() + interval '20 days');`)
  }
  return { id, email, token, signIn: () => jwt({ sub: id, email, jti: randomUUID() }) }
}

export const held = (o: { id: string }) => Number(sql(`select coalesce(sum(size), 0)::bigint as n from memory.blob where owner_id = '${o.id}'`)[0].n)
export const capOf = (plan: Plan) => Number(sql(`select blob_bytes_total from memory.plan where id = '${plan}'`)[0].blob_bytes_total)
export const mb = (n: number) => Math.round(n * 1_000_000)
export const text = (bytes: number, seed = nonce()) => `The harbor crew checks the ropes at dawn ${seed}. `.repeat(Math.ceil(bytes / 40)).slice(0, bytes)

export function fill(o: { id: string }, bytes: number) {
  const sha = sha256(nonce()), size = Math.trunc(bytes)
  const parts = Array.from({ length: Math.ceil(size / 2_000_000_000) }, (_, i) => Math.min(2_000_000_000, size - i * 2_000_000_000))
  for (const [i, n] of parts.entries()) {
    exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${o.id}', '${sha256(`${sha}${i}`)}', 'text/plain', ${n}, null, 'storage')`)
  }
}

export function filesBed(memory: RealMemory) {
  const bed = bedOf(memory)
  const agent = async (o: Person, name = `bot-${nonce()}`) => {
    const s = await bed.open(o, { name })
    return { name, ...s }
  }
  const put = async (s: { send: Awaited<ReturnType<typeof bed.open>>['send'] }, bytes: Buffer, mediaType: string) => {
    const sha = sha256(bytes), r = await s.send('upload_blob', { sha256: sha, size: bytes.length, media_type: mediaType })
    if (r.error) return { sha, refused: r.text, url: '' }
    const url = uploadUrl(r.text)
    assert.equal((await raw('PUT', url, bytes, { 'content-type': mediaType })).status, 200)
    return { sha, refused: null, url }
  }
  const settled = (o: { id: string }) => waitFor(() => sql(`select count(*)::int as n from memory.blob b where owner_id = '${o.id}' and to_jsonb(b)->>'state' = 'pending'`)[0].n === 0, 10_000)
  const admin = (method: string, token: string, body?: unknown) => request(method, `${memory.url}/admin/overrides`, { headers: bearer(token), body })
  return { ...bed, agent, put, settled, admin }
}

export const note = (title: string, artifacts?: unknown[]) => ({ pattern: 'observations', title, body: 'A short body.', evidence: 'Tier 3 made it.', ...(artifacts ? { artifacts } : {}) })
