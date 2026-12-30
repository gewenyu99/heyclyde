/**
 * Tier 3: going back to the release from before agents could ask for access (803b11a). memory/backup/rollback-access-requests.sql closes what
 * every yes opened and leaves what the person gave another way, and that release's own function then runs on this schema. Its account deletion
 * doesn't know the new tables, so memory/backup/rollback-deleted-accounts.sql clears those.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner, type Owner } from './cleanup-bed.ts'
import { exec, SKIP, sql, startSibling, startStorageBed, type RealMemory } from './server.ts'

const BEFORE = '803b11a', FN = 'memory/supabase/functions/memory'
/** The ways back need that release's files, which a clone cut short doesn't have. */
const NO_HISTORY = spawnSync('git', ['cat-file', '-e', `${BEFORE}^{commit}`], { cwd: repoRoot() }).status !== 0 && `${BEFORE} isn't in this clone`
const NEW = ['access_hint', 'access_hint_probe', 'access_request', 'access_denial', 'access_group_join_request', 'account_access_setting', 'card_approval_use']
const script = (name: string) => readFileSync(join(repoRoot(), 'memory/backup', name), 'utf8')

let memory: RealMemory, dir: string
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({})
  dir = mkdtempSync(join(tmpdir(), 'clyde-before-'))
  if (!NO_HISTORY) execFileSync('sh', ['-c', `git archive ${BEFORE} ${FN} | tar -xf - -C '${dir}'`], { cwd: repoRoot() })
})
after(async () => {
  await memory?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

/** A person with a writer in a group and a reader outside it, on the function at `on`. */
async function person(tag: string) {
  const o = newOwner(tag), tokens = ['desk', 'lap'].map((box) => {
    const token = `tok-${nonce()}${nonce()}`
    exec(`insert into memory.device (name, token_sha256, owner_id) values ('${tag}-${box}', '${sha256(token)}', '${o.id}')`)
    return token
  })
  exec(`insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', 'coaches', '["principal:${tag}-desk"]', 'human', 'seed');
    insert into memory.account_access_setting (owner_id, in_chat_yes_enabled) values ('${o.id}', true)`)
  const on = async (url: string, i: number) => (await bedOf({ ...memory, url }).open({ id: o.id, token: tokens[i] }, { client: `${tag}-${i}`, name: `${tag}-agent-${i}` })).send
  return { o, on, source: `principal:${tag}-lap` }
}
type Send = Awaited<ReturnType<Awaited<ReturnType<typeof person>>['on']>>
const save = async (send: Send, title: string, body: string, more = {}) => {
  const r = await send('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', ...more })
  assert.ok(!r.error, r.text)
  return idOf(r.text)
}
const reads = async (send: Send, id: string, words: string) => (await send('get_entry', { id })).text.includes(words)
const grants = (o: Owner, source: string) => sql(`select entry_id from memory.entry_grant where owner_id = '${o.id}' and source = '${source}' order by 1`).map((g) => g.entry_id)
async function yes(o: Owner, send: Send, id: string) {
  const me = bedOf(memory).me, ref = /ref: \\"([0-9a-f-]{36})/.exec((await send('get_entry', { id })).raw)![1]
  await send('access_group', { action: 'request_access', ref, reason: 'To plan.' })
  const [q] = (await me(o, 'GET', '/me/access/groups')).data.access_requests
  assert.equal((await me(o, 'POST', `/me/access/requests/${q.id}/approve`, { expected_version: q.version })).status, 200)
  return q.id as string
}

test('the way back closes every note a yes opened, copies of it included, keeps what the person gave by hand, and turns the switch off', { skip: SKIP || NO_HISTORY }, async () => {
  const { o, on, source } = await person('ba'), writer = await on(memory.url, 0), reader = await on(memory.url, 1), me = bedOf(memory).me
  const opened = await save(writer, 'Harbor timetable', 'The ferry leaves at seven.', { readers: 'coaches' }), mine = await save(writer, 'Pier keys', 'Under the mat.', { readers: 'coaches' })
  const both = await save(writer, 'Lighthouse hours', 'Nine to five.', { readers: 'coaches' }), waits = await save(writer, 'Buoy colours', 'Red.', { readers: 'coaches' })
  const give = async (id: string, principals = [source.slice(10)]) => {
    const [{ v }] = sql(`select policy_version::int as v from memory.entry where owner_id = '${o.id}' and id = '${id}'`)
    assert.equal((await me(o, 'POST', '/me/access/apply', { readers: 'coaches', principals, entries: [{ id, expected_policy_version: v }] })).status, 200)
  }
  await yes(o, reader, opened)
  await give(mine)
  await yes(o, reader, both), await give(both)
  // Given by hand once and taken away again, and opened by a yes only later: what replaces it was never the person's own to keep.
  const was = await save(writer, 'Ferry prices', 'Two coins.', { readers: 'coaches' })
  await give(was), await give(was, []), await yes(o, reader, was)
  const ref = /ref: \\"([0-9a-f-]{36})/.exec((await reader('get_entry', { id: waits })).raw)![1]
  await reader('access_group', { action: 'request_access', ref, reason: 'Later.' })

  // The older function runs on this schema, still honours the yes, and copies it to a note that replaces the opened one.
  const old = await startSibling(memory, {}, join(dir, FN, 'index.ts'))
  try {
    const w = await on(old.url, 0), r = await on(old.url, 1)
    assert.ok(await reads(r, opened, 'leaves at seven'))
    const copy = await save(w, 'Harbor timetable, new', 'NEWER: at eight.', { supersedes: [opened] }), hers = await save(w, 'Pier keys, new', 'NEWER: on the hook.', { supersedes: [mine] })
    const wasCopy = await save(w, 'Ferry prices, new', 'NEWER: three coins.', { supersedes: [was] }), bothCopy = await save(w, 'Lighthouse hours, new', 'NEWER: ten to six.', { supersedes: [both] })
    // Given by hand and copied, and only then taken away from the older note: the copy was the person's.
    const later = await save(w, 'Pier keys, newest', 'NEWER: in the box.', { supersedes: [hers] })
    await give(mine, [])
    assert.ok(await reads(r, copy, 'NEWER'), 'the older function spreads it')
    assert.deepEqual(grants(o, source), [opened, copy, was, wasCopy, ...[hers, later, both, bothCopy]].sort())
    assert.equal((await bedOf({ ...memory, url: old.url }).me(o, 'POST', `/me/access/requests/x/revoke`, { expected_version: 1 })).status, 404, 'and has no way to take one back')

    const theirs = [hers, later, both, bothCopy].sort(), groups = () => sql(`select id, name, members, decided_by from memory.access_group where owner_id = '${o.id}'`), groupsWere = groups()
    exec(script('rollback-access-requests.sql'))
    assert.deepEqual(grants(o, source), theirs)
    for (const [id, words, open] of [[opened, 'leaves at seven', false], [copy, 'NEWER', false], [was, 'Two coins', false], [wasCopy, 'NEWER', false],
      [hers, 'NEWER', true], [later, 'NEWER', true], [both, 'Nine to five', true], [bothCopy, 'NEWER', true]] as const) {
      assert.equal(await reads(r, id, words), open, id)
      assert.ok(await reads(w, id, words), 'its group reads it all along')
    }
    assert.deepEqual(groups(), groupsWere)
    assert.deepEqual(sql(`select state from memory.access_request where owner_id = '${o.id}' order by created_at`).map((x) => x.state), ['taken_back', 'taken_back', 'taken_back', 'expired'])
    assert.deepEqual(sql('select 1 from memory.account_access_setting where in_chat_yes_enabled'), [])
    const audit = () => sql(`select action, target_id from memory.grant_audit where owner_id = '${o.id}' and actor = 'migration' order by action, target_id`)
    assert.deepEqual(audit().map((a) => a.action), ['access_back', 'access_back', 'access_back', 'chat_off', ...Array(4).fill('ungrant')])
    assert.deepEqual(audit().filter((a) => a.action === 'ungrant').map((a) => a.target_id), [opened, copy, was, wasCopy].sort())
    const once = audit()
    exec(script('rollback-access-requests.sql'))
    assert.deepEqual([audit(), grants(o, source)], [once, theirs], 'a second run changes nothing')
  } finally {
    await old.close()
  }
  // Forward again: nothing is open, the switch is off, and it all still works.
  assert.equal((await me(o, 'GET', '/me/access/groups')).data.in_chat_yes, false)
  assert.equal(await reads(reader, opened, 'leaves at seven'), false)
})

test("the older function's account deletion leaves the new tables' rows, and the clean-up takes those and nobody else's", { skip: SKIP || NO_HISTORY }, async () => {
  const fill = async (tag: string) => {
    const p = await person(tag), writer = await p.on(memory.url, 0), reader = await p.on(memory.url, 1)
    await yes(p.o, reader, await save(writer, `Harbor ${tag}`, 'The ferry leaves at seven.', { readers: 'coaches' }))
    await reader('access_group', { action: 'request_join', name: 'coaches', reason: 'To help.' })
    exec(`insert into memory.access_denial (owner_id, credential, entry_id) values ('${p.o.id}', 'principal:x', 'x'); insert into memory.card_approval_use (owner_id, jti, kind, expires_at) values ('${p.o.id}', gen_random_uuid(), 'x', now() + interval '1 hour')`)
    return p
  }
  const gone = await fill('bb'), stays = await fill('bc')
  const rows = (o: Owner) => Object.fromEntries(sql(NEW.map((t) => `select '${t}' as t, count(*)::int as n from memory.${t} where owner_id = '${o.id}'`).join(' union all ')).map((r) => [r.t, r.n]))
  const old = await startSibling(memory, {}, join(dir, FN, 'index.ts'))
  try {
    const bye = await bedOf({ ...memory, url: old.url }).me(gone.o, 'DELETE', '/me', { confirm: gone.o.email })
    assert.ok(bye.status < 300, bye.text)
  } finally {
    await old.close()
  }
  assert.deepEqual(sql(`select 1 from memory.account where owner_id = '${gone.o.id}'`), [])
  assert.deepEqual(sql(`select 1 from memory.entry_grant where owner_id = '${gone.o.id}'`), [])
  const left = rows(gone.o)
  assert.ok(left.access_request > 0 && left.access_denial > 0 && left.account_access_setting > 0, JSON.stringify(left))
  // Joining a group goes with the group, which the older function does delete.
  assert.equal(left.access_group_join_request, 0)
  const was = rows(stays.o)
  assert.ok(Object.values(was).every((n) => n > 0), JSON.stringify(was))
  exec(script('rollback-deleted-accounts.sql'))
  assert.ok(Object.values(rows(gone.o)).every((n) => n === 0), JSON.stringify(rows(gone.o)))
  assert.deepEqual(rows(stays.o), was)
})
