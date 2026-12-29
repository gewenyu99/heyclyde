/** Tier 3: what the last pair of reviews of amnestics, forget and redact found (D-030), one test per finding. Each failed on the code they read. */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { waitFor } from '../helpers.ts'
import { bearer, idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner, secretWord } from './cleanup-bed.ts'
import { asTenant, background, exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

const BACKUP = 'final-backup-token-00000000000000000000'
let memory: RealMemory
let bed: ReturnType<typeof bedOf>
before(async () => {
  if (SKIP) return
  memory = await startStorageBed({ MEMORY_STORAGE_TIMEOUT_MS: '15000' })
  bed = bedOf(memory)
  exec(`insert into memory.setting (name, value) values ('backup_token_sha256', '${sha256(BACKUP)}') on conflict (name) do update set value = excluded.value`)
})
after(async () => {
  await memory?.close()
})

const count = (statement: string) => Number(sql(`select count(*)::int as n from ${statement}`)[0].n)
const LONG = 'The harbor lamp is checked at dawn and again at dusk by the crew.'
const TABLES = ['redact_tombstone', 'forgotten_entry', 'amnestic_mask', 'source', 'access_group', 'entry_access_policy', 'entry_grant', 'principal_policy', 'grant_audit', 'entry', 'link', 'blob', 'entry_blob', 'entry_provenance', 'message']

/** An owner with agents of its own, each on its own computer, and the owner's routes. */
async function world(tag: string) {
  const o = newOwner(tag)
  const agent = async (name: string) => {
    const device = `${name}-${nonce()}`, token = `tok-${nonce()}${nonce()}`
    exec(`insert into memory.device (name, token_sha256, owner_id) values ('${device}', '${sha256(token)}', '${o.id}')`)
    const { send } = await bed.open({ id: o.id, token }, { name, client: `${name}-app` })
    const ok = async (tool: string, args: Record<string, unknown> = {}) => {
      const r = await send(tool, args)
      assert.ok(!r.error, `${tool}: ${r.text}`)
      return r.text
    }
    return { name, device, send, ok }
  }
  const writer = await agent('writer')
  const owns = async (path: string, body?: unknown, status = 200) => {
    const r = await bed.me(o, body === undefined ? 'GET' : 'POST', `/me${path}`, body)
    assert.equal(r.status, status, `${path}: ${r.text}`)
    return r.data
  }
  /** A group an agent proposed and the owner confirmed. */
  const group = async (name: string, members: { device: string }[], more: Record<string, unknown> = {}) => {
    await writer.ok('access_group', { action: 'propose', name, members: members.map((a) => `principal:${a.device}`), reason: 'Graders.', ...more })
    const g = (await owns('/access/groups')).groups.find((x: any) => x.name === name)
    return (await owns(`/access/groups/${g.id}/accept`, { expected_epoch: g.revocation_epoch })).group
  }
  const save = async (title: string, body: string, more: Record<string, unknown> = {}) => idOf(await writer.ok('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', ...more }))
  /** Moves notes to the archive, as the nightly sweep does with old weak ones. */
  const archive = async (...ids: string[]) => {
    const list = ids.map((id) => `'${id}'`).join(',')
    exec(`alter table memory.entry disable trigger user;
      update memory.entry set created_at = now() - interval '60 days', confidence = 0.05 where owner_id = '${o.id}' and id in (${list});
      alter table memory.entry enable trigger user;
      delete from memory.setting where name = 'cold_archive_lease';`)
    await bed.cron('/blobs/sweep?sync=1')
    assert.equal(count(`memory.entry where owner_id = '${o.id}' and id in (${list})`), 0, 'archived')
  }
  const ask = (body: Record<string, unknown>) => owns('/cleanup', { kind: 'redact', ...body })
  const yes = (seen: { id: string; chain_hash: string }) => bed.me(o, 'POST', `/me/cleanup/${seen.id}/confirm`, { expected_chain_hash: seen.chain_hash })
  const redact = async (body: Record<string, unknown>) => {
    const seen = await ask(body), done = await yes(seen)
    assert.equal(done.status, 200, done.text)
    return seen.id as string
  }
  const finish = async (id: string) => assert.equal(await bed.sweepUntil(o, id, ['completed', 'needs_attention']), 'completed')
  const lines = async () => (await bed.backup(memory.adminToken, TABLES)).filter((l) => JSON.parse(l).row.owner_id === o.id)
  /** Empties the owner's rows and loads an older backup, after the tombstones there are now. */
  const restore = async (old: string[]) => {
    const ledger = (await lines()).filter((l) => l.startsWith('{"table":"redact_tombstone"'))
    assert.ok(ledger.length)
    exec(`set session_replication_role = replica; ${TABLES.map((t) => `delete from memory.${t} where owner_id = '${o.id}';`).join(' ')} set session_replication_role = default;`)
    const r = await request('POST', `${memory.url}/api/v1/import`, { headers: { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson' }, body: [...ledger, ...old].join('\n') + '\n', timeoutMs: 120_000 })
    assert.equal(r.status, 200, r.text)
  }
  return { o, agent, writer, owns, group, save, archive, ask, yes, redact, finish, lines, restore }
}

for (const mode of ['spans', 'entry'] as const) {
  test(`1: ${mode} takes its words out of the reasons on groups, a deleted one too, and on a computer, out of exports, and out of a restore`, { skip: SKIP }, async () => {
    const w = await world(mode === 'spans' ? 'rs' : 're'), word = secretWord(), why = `Only ops may see that the gate password is ${word}.`
    const id = await w.save(`Harbor gate ${nonce()}`, `${LONG} The gate password is ${word}.`)
    await w.group('live', [w.writer], { reason: why })
    const gone = await w.group('gone', [w.writer], { reason: why })
    await w.owns(`/access/groups/${gone.id}/delete`, { expected_epoch: gone.revocation_epoch, reason: why })
    await w.writer.ok('access_group', { action: 'propose', name: 'asked', members: [`principal:${w.writer.device}`], reason: why })
    await w.group('other', [w.writer])
    await w.owns('/access/principals', { principal: w.writer.device, role_tags: ['ops'], reason: why })
    await w.writer.ok('post_message', { to: 'claude', body: `See https://harbor.example/?q=%20${word} for it.` })
    const groups = () => sql(`select id, name, members, decided_by, topic_tags, reason, created_by, created_at::text, updated_at::text, deleted_at::text, revocation_epoch::text from memory.access_group where owner_id = '${w.o.id}' order by name`)
    const people = () => sql(`select principal, role_tags, quarantined_at, reason, policy_version::text, created_at::text, updated_at::text from memory.principal_policy where owner_id = '${w.o.id}'`)
    const audit = () => sql(`select id, actor, action, old_state, new_state, reason, created_at::text from memory.grant_audit where owner_id = '${w.o.id}' order by created_at`)
    const was = { groups: groups(), people: people(), audit: audit() }, old = await w.lines()
    assert.deepEqual(was.groups.map((g) => [g.name, g.reason.includes(word), g.deleted_at !== null]), [['asked', true, false], ['gone', true, true], ['live', true, false], ['other', false, false]])
    assert.ok(was.people[0].reason.includes(word) && was.audit.filter((a) => a.reason?.includes(word)).length >= 5)

    const job = await w.redact({ mode, ids: [id], ...(mode === 'spans' ? { spans: [word] } : {}) })
    // Before the sweep has been anywhere, neither export has it.
    const mine = await bed.exported(w.o)
    assert.equal(mine.rows.access_group.length, 4)
    assert.ok(!mine.text.includes(word), '/me/export')
    const all = await w.lines()
    assert.ok(all.some((l) => l.startsWith('{"table":"principal_policy"')) && !all.some((l) => l.includes(word)), '/export')
    await w.finish(job)

    // The reasons go as the audit of them does, and nothing else of the rows changes, the versions included.
    const left = mode === 'spans' ? why.replace(word, '[redacted]') : '[redacted]', cleaned = (r: Record<string, any>) => ({ ...r, reason: r.reason?.includes(word) ? left : r.reason })
    assert.deepEqual(groups(), was.groups.map(cleaned))
    assert.deepEqual(people(), was.people.map(cleaned))
    assert.deepEqual(audit(), was.audit.map(cleaned))
    assert.deepEqual(bed.hits(w.o.id, word), [])
    const shown = JSON.stringify([await w.owns('/access/groups?deleted=1'), await w.owns('/access/principals'), await w.owns('/access/audit')])
    assert.ok(shown.includes('[redacted]') && !shown.includes(word))
    // A decision still goes by the version the owner saw before.
    const live = was.groups.find((g) => g.name === 'live')!
    await w.owns(`/access/groups/${live.id}/members`, { expected_epoch: Number(live.revocation_epoch), members: [`principal:${w.writer.device}`] })

    await w.restore(old)
    assert.deepEqual(bed.hits(w.o.id, word), [], 'an older backup brings none back')
    assert.deepEqual(groups().map((g) => [g.name, g.deleted_at !== null, g.decided_by]), was.groups.map((g) => [g.name, g.deleted_at !== null, g.decided_by]), 'and it brings what was decided')
    assert.deepEqual([groups().find((g) => g.name === 'gone')!.reason, people()[0].reason, people()[0].role_tags], ['[redacted]', '[redacted]', ['ops']])
  })
}

test("1: the guard of access groups lets the sweep's scrub through and nobody else's", { skip: SKIP }, async () => {
  const w = await world('gu'), live = await w.group('live', [w.writer]), dead = await w.group('dead', [w.writer])
  await w.owns(`/access/groups/${dead.id}/delete`, { expected_epoch: dead.revocation_epoch })
  await w.writer.ok('access_group', { action: 'propose', name: 'asked', members: [`principal:${w.writer.device}`], reason: 'Graders.' })
  const asked = sql(`select id from memory.access_group where owner_id = '${w.o.id}' and name = 'asked'`)[0].id
  const rows = () => sql(`select * from memory.access_group where owner_id = '${w.o.id}' order by name`), was = rows()
  const epoch = (id: string) => Number(rows().find((g) => g.id === id)!.revocation_epoch)
  /** As the function's own role, which says that it scrubs, and that the owner decided it if `owner`. */
  const tenant = (id: string, set: string, owner = false) => asTenant(w.o.id, `update memory.access_group set ${set}
    from (select set_config('memory.redact_scrub', 'on', true) as scrub, set_config('memory.decided_by', '${owner ? 'owner' : ''}', true) as by) s where s.scrub = 'on' and s.by is not null and id = '${id}' returning id`) as any
  for (const set of ["reason = 'x'", "reason = 'x', members = '[]'", "deleted_at = null"]) {
    assert.equal(tenant(live.id, set).code, '42501', `an agent, a confirmed group: ${set}`)
    assert.ok(['42501', '23514'].includes(tenant(dead.id, set).code), `an agent, a deleted group: ${set}`)
    assert.equal(tenant(dead.id, set, true).code, '23514', `the owner's route, a deleted group: ${set}`)
  }
  assert.deepEqual(rows(), was)
  assert.equal(tenant(asked, "reason = 'x'").length, 1)
  assert.equal(epoch(asked), Number(was.find((g) => g.id === asked)!.revocation_epoch) + 1, 'and what it may change moves the version, whatever it says')

  const scrub = "select set_config('memory.redact_scrub', 'on', true);"
  for (const set of ["reason = 'x', members = '[]'", "reason = 'x', updated_at = now()", 'deleted_at = null', "topic_tags = '{x}'"]) assert.throws(() => exec(`${scrub} update memory.access_group set ${set} where id = '${dead.id}'`), /deleted for good/, set)
  assert.throws(() => exec(`${scrub} update memory.access_group set reason = 'x', name = 'y' where id = '${live.id}'`), /keeps its id, owner and name/)
  assert.throws(() => exec(`update memory.access_group set reason = 'x' where id = '${dead.id}'`), /deleted for good/, 'nor does postgres without saying so')
  exec(`${scrub} update memory.access_group set reason = 'x', updated_at = now() where id = '${live.id}'`)
  assert.equal(epoch(live.id), Number(live.revocation_epoch) + 1, 'a change of anything else counts as ever')
  exec(`${scrub} update memory.access_group set reason = 'y' where id in ('${live.id}', '${dead.id}')`)
  assert.deepEqual([epoch(live.id), epoch(dead.id)], [Number(live.revocation_epoch) + 1, Number(was.find((g) => g.id === dead.id)!.revocation_epoch)])
})

test('2: a redact confirmed while /me/export is under way is gone from every table that comes after', { skip: SKIP }, async () => {
  const w = await world('ex'), word = secretWord(), id = await w.save(`Harbor gate ${nonce()}`, `${LONG} The gate password is ${word}.`)
  await w.writer.ok('post_message', { to: 'claude', body: `Try ${word} at the gate.` })
  await w.writer.ok('access_group', { action: 'propose', name: 'asked', members: [`principal:${w.writer.device}`], reason: `They know ${word}.` })
  const bytes = Buffer.from(`A file ${nonce()}`), sha = sha256(bytes)
  memory.storage!.put(`${w.o.id}/${sha}`, bytes, { contentType: 'text/plain' })
  exec(`insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values ('${w.o.id}', '${sha}', 'text/plain', ${bytes.length}, null, 'storage')`)
  const seen = await w.ask({ mode: 'spans', ids: [id], spans: [word] }), from = memory.storage!.requests.length
  memory.storage!.mode.readDelayMs = 4000
  const exporting = bed.exported(w.o)
  await waitFor(() => memory.storage!.count(w.o.id, ['GET'], from) || null, 20_000, 'the export to read the file')
  delete memory.storage!.mode.readDelayMs
  const done = await w.yes(seen)
  assert.equal(done.status, 200, done.text)
  const { rows } = await exporting
  assert.ok(rows.message.some((m) => m.body === 'Try [redacted] at the gate.'), JSON.stringify(rows.message))
  for (const table of ['message', 'entry', 'event', 'retrieval', 'access_group', 'grant_audit', 'admin_audit']) assert.ok(!JSON.stringify(rows[table] ?? []).includes(word), table)
  await w.finish(seen.id)
})

test("5: a message about an erased note is for the note's last readers, not for those it was sent under", { skip: SKIP }, async () => {
  for (const how of ['erase', 'delete']) {
    const w = await world('ms'), first = await w.agent('first'), second = await w.agent('second')
    await w.group('group-a', [w.writer, first, second])
    const b = await w.group('group-b', [w.writer, second])
    const id = await w.save(`Harbor gate ${nonce()}`, LONG, { readers: 'group-a' }), body = `Look at the hinge ${nonce()}.`
    for (const to of ['first', 'second']) await w.writer.ok('post_message', { to, about: id, body })
    await w.owns('/access/apply', { readers: 'group-b', entries: [{ id, expected_policy_version: 1 }] })
    if (how === 'erase') await w.finish(await w.redact({ mode: 'entry', ids: [id] }))
    else assert.equal((await bed.me(w.o, 'DELETE', `/me/entries/${id}`)).status, 200)
    assert.deepEqual(sql(`select distinct readers, readers_group::text from memory.message where owner_id = '${w.o.id}'`), [{ readers: 'group-b', readers_group: b.id }], how)
    assert.ok(!(await first.ok('check_messages')).includes(body), `${how}: the one the owner took the note from`)
    assert.ok((await second.ok('check_messages')).includes(body), `${how}: the one it stayed with`)
  }
})

test('6: a restore blanks the states of older lines of the audit, where a topic had the word', { skip: SKIP }, async () => {
  const w = await world('st'), word = secretWord(), id = await w.save(`Harbor gate ${nonce()}`, `${LONG} The gate password is ${word}.`)
  await w.group('evals', [w.writer], { topic_tags: [word] })
  const old = await w.lines(), audit = () => sql(`select action, old_state, new_state from memory.grant_audit where owner_id = '${w.o.id}' order by created_at`)
  assert.ok(audit().some((a) => a.new_state.topic_tags.includes(word)))
  await w.finish(await w.redact({ mode: 'spans', ids: [id], spans: [word] }))
  assert.ok(audit().length === 2 && audit().every((a) => a.new_state.topic_tags[0] === '[redacted]' && a.new_state.name === 'evals'))
  await w.restore(old)
  assert.deepEqual(audit(), [{ action: 'propose', old_state: null, new_state: null }, { action: 'accept', old_state: null, new_state: null }])
})

/** Two requests that both want what a lock taken here holds, each started once the one before it waits. */
const waiting = (n: number) => waitFor(() => count(`pg_stat_activity where wait_event_type = 'Lock' and usename = 'postgres'`) >= n || null, 20_000, `${n} to wait`)
const locked = async (statement: string, race: () => Promise<{ status: number; text: string }[]>) => {
  const mark = nonce(), work = background(`${statement}; select pg_sleep(5) /* ${mark} */`)
  await waitFor(() => count(`pg_stat_activity where wait_event = 'PgSleep' and query like '%${mark}%'`) > 0 || null, 20_000, 'the lock')
  const got = await race()
  await work.done
  return got
}

test('9: who reads notes is changed while a redact of the same ones is confirmed, and neither waits for the other', { skip: SKIP }, async () => {
  const w = await world('lo')
  await w.group('evals', [w.writer])
  // An archived note that comes before a live one in the order: it has a lock of its own and no row.
  for (let i = 0; i < 2; i++) {
    const cold = await w.save(`Aa harbor ${nonce()}`, LONG), hot = await w.save(`Zz harbor ${nonce()}`, LONG)
    assert.ok(cold < hot)
    await w.archive(cold)
    const seen = await w.ask({ mode: 'entry', ids: [cold, hot] })
    const [applied, confirmed] = await locked(`select pg_advisory_xact_lock(memory.entry_lock_key('${w.o.id}', '${cold}'))`, async () => {
      const apply = bed.me(w.o, 'POST', '/me/access/apply', { readers: 'evals', entries: [cold, hot].map((id) => ({ id, expected_policy_version: 1 })) })
      await waiting(1)
      const confirm = w.yes(seen)
      await waiting(2)
      return await Promise.all([apply, confirm])
    })
    assert.deepEqual([applied.status, confirmed.status], [200, 200], `${applied.text} ${confirmed.text}`)
    assert.equal(count(`memory.entry_access_policy where owner_id = '${w.o.id}' and entry_id in ('${cold}', '${hot}')`), 0)
    await w.finish(seen.id)
  }
})

// A quest takes the note of its completion along, and an erase of that note changes the quest.
test('9: who reads a quest is changed while an erase of its history note is confirmed, and neither waits for the other', { skip: SKIP }, async () => {
  const w = await world('lq')
  await w.group('evals', [w.writer])
  await w.writer.ok('post_quest', { title: `Oil the hinge ${nonce()}`, brief: 'It squeaks.', done_when: 'It is quiet.' })
  const quest = sql(`select id::text from memory.quest where owner_id = '${w.o.id}'`)[0].id
  await w.writer.ok('claim_quest', { id: Number(quest) })
  await w.writer.ok('complete_quest', { id: Number(quest), evidence: 'It is quiet now.', entry_id: await w.save(`Hinge oil ${nonce()}`, 'The hinge takes the thin oil.') })
  const note = sql(`select history_entry from memory.quest where id = ${quest}`)[0].history_entry
  assert.ok(note)
  const seen = await w.ask({ mode: 'entry', ids: [note] })
  const [confirmed, applied] = await locked(`select pg_advisory_xact_lock(memory.entry_lock_key('${w.o.id}', '${note}'))`, async () => {
    const confirm = w.yes(seen)
    await waiting(1)
    const apply = bed.me(w.o, 'POST', '/me/access/apply', { readers: 'evals', quests: [{ id: Number(quest), expected_policy_version: 1 }] })
    await waiting(2)
    return await Promise.all([confirm, apply])
  })
  assert.deepEqual([confirmed.status, applied.status], [200, 200], `${confirmed.text} ${applied.text}`)
  assert.deepEqual(sql(`select readers, history_entry from memory.quest where id = ${quest}`), [{ readers: 'evals', history_entry: null }])
  await w.finish(seen.id)
})

test('10: a path that is no valid address is a 400', { skip: SKIP }, async () => {
  const w = await world('ur')
  for (const [method, path] of [['GET', '/me/cleanup/%E0%A4%A'], ['GET', '/me/cleanup/%zz'], ['POST', '/me/cleanup/%zz/confirm'], ['POST', '/me/amnestics/%zz/revert'], ['POST', '/me/forgotten/%/restore'], ['DELETE', '/me/entries/%zz']] as const) {
    const r = await bed.me(w.o, method, path, method === 'POST' ? {} : undefined)
    assert.deepEqual([r.status, r.data], [400, { error: "That address isn't valid." }], `${method} ${path}`)
  }
  assert.equal((await bed.me(w.o, 'GET', '/me/cleanup/%6eo')).status, 404)
})
