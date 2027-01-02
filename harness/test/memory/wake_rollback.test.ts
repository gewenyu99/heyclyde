import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { bearer, bedFor, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner } from './cleanup-bed.ts'
import { exec, SKIP, sql, startSibling, startStorageBed, type RealMemory } from './server.ts'

const BEFORE = 'bfa572cba7cdde496e481486373444c0cabb583b', FN = 'memory/supabase/functions/memory'
const NO_HISTORY = spawnSync('git', ['cat-file', '-e', `${BEFORE}^{commit}`], { cwd: repoRoot() }).status !== 0 && `${BEFORE} isn't in this clone`
const END_BOTS = readFileSync(join(repoRoot(), 'memory/backup/rollback-bot-tokens.sql'), 'utf8')
const FENCE_OFF = 'drop trigger if exists bot_tokens_rollback_fence on memory.device; drop function if exists memory.block_bot_tokens_rollback();'
let memory: RealMemory
before(async () => {
  if (!SKIP) memory = await startStorageBed({})
})
after(async () => {
  await memory?.close()
})

function withWakes(tag: string) {
  const o = newOwner(tag), host = randomUUID(), token = `device-${nonce()}`
  exec(`insert into memory.device (name, token_sha256, owner_id) values ('${tag}-mac', '${sha256(token)}', '${o.id}');
    insert into memory.device (name, token_sha256, owner_id, bound_agent_name, computer) values ('bot:${tag}-mac/engineer', '${sha256(nonce())}', '${o.id}', 'engineer', '${tag}-mac');
    insert into memory.agent (owner_id, name, context, surface, description, registered_by, auto_wake, can_send_wake) values ('${o.id}', 'engineer', 'both', 'test', 'Waits.', '${tag}-mac', true, true);
    insert into memory.wake_host (owner_id, host_id, principal, token_sha256) values ('${o.id}', '${host}', '${tag}-mac', '${'0'.repeat(64)}');
    with e as (insert into memory.wake_endpoint (owner_id, agent_name, host_id) values ('${o.id}', 'engineer', '${host}') returning endpoint_id),
      q as (insert into memory.quest (owner_id, title, brief, done_when, posted_by, posted_device, assignee, priority) values ('${o.id}', 'Fix', 'It.', 'Done.', 'owner', 'site', 'engineer', 'urgent') returning id)
    insert into memory.wake (owner_id, agent_name, subject, quest_id, quest_epoch, reason, requested_as, requested_by, requested_principal, endpoint_id, state)
      select '${o.id}', 'engineer', 'quest:' || q.id, q.id, 1, 'urgent_quest', 'owner', 'owner', 'site', e.endpoint_id, 'delivered' from e, q;`)
  return { o, token }
}

function leftOf(owner: string) {
  const tables = sql(`select table_name as t from information_schema.columns join information_schema.tables using (table_schema, table_name)
    where table_schema = 'memory' and column_name = 'owner_id' and table_type = 'BASE TABLE'`).map((r) => String(r.t))
  for (const t of ['wake', 'wake_host', 'wake_endpoint']) assert.ok(tables.includes(t), t)
  return sql(tables.map((t) => `select '${t}' as t, count(*)::int as n from memory.${t} where owner_id = '${owner}'`).join(' union all ')).filter((r) => r.n > 0)
}

async function leaves(url: string, tag: string) {
  const { o } = withWakes(tag)
  assert.ok(leftOf(o.id).some((r) => r.t === 'wake'))
  const gone = await bedOf({ ...memory, url }).me(o, 'DELETE', '/me', { confirm: 'DELETE' })
  assert.equal(gone.status, 200, gone.text)
  assert.deepEqual(leftOf(o.id), [{ t: 'deleted_account', n: 1 }])
}

test('deleting an account leaves no row of its wakes, before and after bot tokens are ended', { skip: SKIP }, async () => {
  await leaves(memory.url, 'wr-now')
  const { o, token } = withWakes('wr-kept')
  try {
    exec(END_BOTS), exec(END_BOTS)
    assert.deepEqual(sql(`select auto_wake, can_send_wake from memory.agent where owner_id = '${o.id}'`), [{ auto_wake: false, can_send_wake: false }])
    exec('select memory.reconcile_wakes()')
    const { call } = bedFor(memory)
    assert.equal((await call('POST', '/mcp', bearer(token), { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200, 'the computer itself goes on')
  } finally {
    exec(FENCE_OFF)
  }
  const gone = await bedOf(memory).me(o, 'DELETE', '/me', { confirm: 'DELETE' })
  assert.equal(gone.status, 200, gone.text)
  assert.deepEqual(leftOf(o.id), [{ t: 'deleted_account', n: 1 }])
})

test('a release that never heard of wakes runs on this schema, and its account deletion leaves none either', { skip: SKIP || NO_HISTORY }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clyde-before-wakes-')), entry = join(dir, 'edge.ts')
  execFileSync('sh', ['-c', `git archive ${BEFORE} ${FN} | tar -xf - -C '${dir}'`], { cwd: repoRoot() })
  writeFileSync(entry, `;(globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => void p.catch(console.error) }\nawait import('./${FN}/index.ts')\n`)
  const old = await startSibling(memory, {}, entry)
  try {
    await leaves(old.url, 'wr-old')
  } finally {
    await old.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
