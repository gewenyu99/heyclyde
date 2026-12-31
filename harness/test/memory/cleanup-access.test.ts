/**
 * Tier 3: amnestics, forget and redact on notes that only an access group reads, live and archived. Who may read a note is one question
 * and what they read of it another: a member sees the masked or forgotten view, everyone else the same `No entry` as for a note that was
 * never there, and an erased note leaves no policy, no grant and no name behind.
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { request } from '../../src/request.ts'
import { bearer, idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner, secretWord } from './cleanup-bed.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

const BACKUP = 'access-backup-token-0000000000000000000'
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

/** An owner with the group `evals`, confirmed at /me/access: the writer and the member are in it, the outsider isn't. */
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
    return { name, device, token, send, ok }
  }
  const writer = await agent('writer'), member = await agent('member'), outsider = await agent('outsider')
  await writer.ok('access_group', { action: 'propose', name: 'evals', members: [writer, member].map((a) => `principal:${a.device}`), reason: 'Graders.' })
  const owns = async (path: string, body?: unknown, status = 200) => {
    const r = await bed.me(o, body === undefined ? 'GET' : 'POST', `/me${path}`, body)
    assert.equal(r.status, status, `${path}: ${r.text}`)
    return r.data
  }
  const [group] = (await owns('/access/groups')).groups
  await owns(`/access/groups/${group.id}/accept`, { expected_epoch: group.revocation_epoch })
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
  /** What the owner is shown, confirmed. */
  const confirm = async (id: string) => await owns(`/cleanup/${id}/confirm`, { expected_chain_hash: (await owns(`/cleanup/${id}`)).chain_hash })
  /** Nothing the outsider can call says that the note is there. */
  const shut = async (id: string, words: string[], why: string) => {
    const none = `never-${nonce()}`, same = (text: string, i: string) => text.replaceAll(i, '<ID>')
    for (const [tool, args] of [['get_entry', {}], ['blame', {}], ['amnestics', { ids: 1, spans: ['harbor'] }], ['forget', { ids: 1 }], ['redact', { ids: 1, mode: 'entry' }]] as [string, Record<string, unknown>][]) {
      const of = (i: string) => ({ ...args, ...(args.ids ? { ids: [i] } : { id: i }) })
      const [real, fake] = [await outsider.send(tool, of(id)), await outsider.send(tool, of(none))]
      assert.equal(same(real.text, id), same(fake.text, none), `${why}: ${tool}`)
    }
    const found = [await outsider.send('recall', { query: 'harbor lamp' }), await outsider.send('search_archive', { query: 'harbor lamp', include: 'all' }), await outsider.send('check_messages')].map((r) => r.raw).join('\n')
    for (const w of [id, ...words]) assert.ok(!found.includes(w), `${why}: ${w}`)
  }
  const policy = (id: string) => sql(`select readers, (select json_agg(source) from memory.entry_grant g where g.owner_id = p.owner_id and g.entry_id = p.entry_id) as grants
    from memory.entry_access_policy p where owner_id = '${o.id}' and entry_id = '${id}'`)
  return { o, writer, member, outsider, group: String(group.id), owns, save, archive, confirm, shut, policy }
}
const count = (statement: string) => Number(sql(`select count(*)::int as n from ${statement}`)[0].n)
const LONG = 'The harbor lamp is checked at dawn and again at dusk by the crew.'

for (const cold of [false, true]) {
  const kind = cold ? 'an archived' : 'a live'

  test(`amnestics on ${kind} restricted note: a member reads it masked, an outsider still finds nothing, and the owner keeps the words`, { skip: SKIP }, async () => {
    const w = await world('ma'), word = secretWord()
    const id = await w.save(`Harbor lamp ${nonce()}`, `${LONG} The key is ${word}.`, { readers: 'evals' })
    if (cold) await w.archive(id)
    assert.ok((await w.member.ok('get_entry', { id })).includes(word))
    await w.shut(id, [word], 'before')
    assert.match(await w.member.ok('amnestics', { ids: [id], spans: [word] }), /masked|hidden/i)
    const read = await w.member.ok('get_entry', { id })
    assert.ok(read.includes('[redacted]') && !read.includes(word), read)
    assert.ok(!(await w.member.send('search_archive', { query: 'harbor lamp', include: 'all' })).raw.includes(word))
    await w.shut(id, [word], 'masked')
    assert.deepEqual(w.policy(id), [{ readers: 'evals', grants: [`group:${w.group}`] }], 'a mask leaves who reads it alone')

    // The owner's export has the note as it is.
    const mine = await bed.exported(w.o), bytes = [...memory.storage!.objects].filter(([name]) => name.startsWith(w.o.id)).map(([, x]) => x.bytes.toString()).join('\n')
    if (cold) assert.ok(bytes.includes(word), 'the batch is as it was')
    else assert.ok(mine.rows.entry.find((e) => e.id === id).body.includes(word))
    assert.ok(mine.rows.entry_access_policy.some((p) => p.entry_id === id))

    // Who is in the group decides after the mask as before it, and undoing the mask lets nobody new in.
    const g = (await w.owns('/access/groups')).groups[0]
    await w.owns(`/access/groups/${g.id}/members`, { expected_epoch: g.revocation_epoch, members: [`principal:${w.writer.device}`] })
    assert.match((await w.member.send('get_entry', { id })).text, /^No entry /)
    const [m] = (await w.owns('/amnestics')).masks
    await w.owns(`/amnestics/${m.id}/revert`, {})
    assert.ok((await w.writer.ok('get_entry', { id })).includes(word))
    assert.match((await w.member.send('get_entry', { id })).text, /^No entry /)
    await w.shut(id, [word], 'undone')
  })

  test(`forget on ${kind} restricted note: gone for its members too, and back for them alone`, { skip: SKIP }, async () => {
    const w = await world('fo'), word = secretWord()
    const id = await w.save(`Harbor lamp ${nonce()}`, `${LONG} The key is ${word}.`, { readers: 'evals' })
    // One that was open when it was forgotten, which the owner restricts meanwhile.
    const open = await w.save(`Harbor lamp open ${nonce()}`, `${LONG} The other key is under the mat.`)
    if (cold) await w.archive(id, open)
    const asked = /request ([0-9a-f-]{36})/i.exec(await w.member.ok('forget', { ids: [id] }))![1]
    assert.ok((await w.member.ok('get_entry', { id })).includes(word), 'nothing is hidden before the owner says so')
    await w.confirm(asked)
    await w.confirm((await w.owns('/cleanup', { kind: 'forget', ids: [open] })).id)
    for (const a of [w.writer, w.member]) assert.match((await a.send('get_entry', { id })).text, /^No entry /)
    assert.ok(!(await w.member.send('search_archive', { query: 'harbor lamp', include: 'all' })).raw.includes(word))
    await w.shut(id, [word], 'forgotten')
    assert.equal(w.policy(id).length, 1, 'who reads it is kept for when it comes back')
    await w.owns('/access/apply', { readers: 'evals', entries: [{ id: open, expected_policy_version: 1 }] })
    for (const g of (await w.owns('/forgotten')).groups) await w.owns(`/forgotten/${g.id}/restore`, {})
    for (const x of [id, open]) await w.member.ok('get_entry', { id: x })
    await w.shut(id, [word], 'restored')
    await w.shut(open, [], 'restored under the policy it got meanwhile')
  })

  test(`redact on ${kind} restricted note leaves no policy, no grant and no trace in the audit, and what was about it stays shut`, { skip: SKIP }, async () => {
    const w = await world('re'), word = secretWord()
    const id = await w.save(`Harbor lamp ${nonce()}`, `${LONG} The key is ${word} until the spring.`)
    const other = await w.save(`Harbor rope ${nonce()}`, 'The rope is by the door of the shed.', { readers: 'evals' })
    // The owner restricts it, and says why in its own words.
    await w.owns('/access/apply', { readers: 'evals', entries: [{ id, expected_policy_version: 1 }], reason: `The key is ${word} until the spring.` })
    await w.member.ok('post_message', { to: 'outsider', about: id, body: 'Please look at the lamp note.' })
    const [handoff] = (await w.owns('/access/groups')).access_log
    assert.match(handoff.handed_by, /^member@/)
    await w.owns(`/access/requests/${handoff.id}/revoke`, { expected_version: handoff.version })
    if (cold) await w.archive(id)
    await w.shut(id, [word, 'lamp note'], 'before')
    const audit = () => sql(`select id, target_type, target_id, action, new_state, reason, created_at::text from memory.grant_audit where owner_id = '${w.o.id}' order by created_at`)
    const was = audit()
    assert.ok(was.some((a) => a.target_id === id && a.reason.includes(word)))

    const seen = await w.owns('/cleanup', { kind: 'redact', mode: 'entry', ids: [id] })
    await w.confirm(seen.id)
    // At once: the policy goes with the note, and the message about it keeps to the note's readers.
    assert.deepEqual([w.policy(id), count(`memory.entry_grant where owner_id = '${w.o.id}' and entry_id = '${id}'`)], [[], 0])
    assert.deepEqual(w.policy(other), [{ readers: 'evals', grants: [`group:${w.group}`] }], "another note's stays")
    for (const a of [w.writer, w.member]) assert.match((await a.send('get_entry', { id })).text, /^No entry /)
    await w.shut(id, [word, 'lamp note'], 'erased')
    assert.equal(await bed.sweepUntil(w.o, seen.id, ['completed', 'needs_attention']), 'completed')
    await w.shut(id, [word, 'lamp note'], 'swept')

    // Every line of the audit is still there, under its id and its time. The erased note's says neither which note nor its words.
    const now = audit()
    assert.deepEqual(now.map((a) => [a.id, a.created_at, a.action]), was.map((a) => [a.id, a.created_at, a.action]))
    was.forEach((a, i) => a.target_id === id
      ? assert.deepEqual([now[i].target_id, String(now[i].reason).includes(word), now[i].new_state?.readers], ['[redacted]', false, a.action === 'apply' ? 'evals' : undefined])
      : assert.deepEqual(now[i], a))
    assert.throws(() => exec(`update memory.grant_audit set reason = 'x' where owner_id = '${w.o.id}'`), /never change/)
    assert.deepEqual([bed.hits(w.o.id, word), bed.hits(w.o.id, id)], [[], []])

    // Nothing gives the id a policy again: there is no note to restrict, and none comes back under it.
    await w.owns('/access/apply', { readers: 'evals', entries: [{ id, expected_policy_version: 1 }] }, 404)
    assert.deepEqual(w.policy(id), [])
  })
}

test("an archived note is masked and forgotten under the owner's newest policy, not the one in its record", { skip: SKIP }, async () => {
  const w = await world('np'), id = await w.save(`Harbor lamp ${nonce()}`, LONG)
  await w.archive(id)
  await w.outsider.ok('get_entry', { id })
  await w.owns('/access/apply', { readers: 'evals', entries: [{ id, expected_policy_version: 1 }] })
  await w.shut(id, [], 'its record still says that everyone reads it')
  await w.member.ok('forget', { ids: [id] })
  await w.owns('/access/apply', { readers: 'open', entries: [{ id, expected_policy_version: 2 }] })
  await w.outsider.ok('amnestics', { ids: [id], spans: ['at dawn'] })
  assert.match(await w.outsider.ok('get_entry', { id }), /checked \[redacted\] and again/)
})

test('redacting words of a restricted note changes the words and not who reads it', { skip: SKIP }, async () => {
  const w = await world('sp'), word = secretWord(), hot = await w.save(`Harbor lamp ${nonce()}`, `${LONG} The key is ${word}.`, { readers: 'evals' })
  const cold = await w.save(`Harbor lamp cold ${nonce()}`, `${LONG} The old key is ${word}.`, { readers: 'evals' })
  await w.archive(cold)
  const seen = await w.owns('/cleanup', { kind: 'redact', mode: 'spans', ids: [hot, cold], spans: [word] })
  await w.confirm(seen.id)
  assert.equal(await bed.sweepUntil(w.o, seen.id, ['completed', 'needs_attention']), 'completed')
  for (const id of [hot, cold]) {
    assert.match(await w.member.ok('get_entry', { id }), /key is \[redacted\]/)
    assert.deepEqual(w.policy(id), [{ readers: 'evals', grants: [`group:${w.group}`] }])
    await w.shut(id, [word], 'scrubbed')
  }
  assert.deepEqual(bed.hits(w.o.id, word), [])
})

test('a backup from before an erase brings back the other policies and grants, and nothing of the erased note', { skip: SKIP }, async () => {
  const TABLES = ['redact_tombstone', 'forgotten_entry', 'amnestic_mask', 'source', 'access_group', 'entry_access_policy', 'entry_grant', 'principal_policy', 'grant_audit', 'entry', 'link', 'blob', 'entry_blob', 'entry_provenance']
  const w = await world('ba'), word = secretWord()
  const gone = await w.save(`Harbor lamp ${nonce()}`, `${LONG} The key is ${word} until the spring.`), kept = await w.save(`Harbor rope ${nonce()}`, 'The rope is by the door of the shed.', { readers: 'evals' })
  await w.owns('/access/apply', { readers: 'evals', entries: [{ id: gone, expected_policy_version: 1 }], reason: `The key is ${word} until the spring.` })
  const lines = async () => (await bed.backup(memory.adminToken, TABLES)).filter((l) => JSON.parse(l).row.owner_id === w.o.id)
  const old = await lines()
  assert.ok(old.some((l) => l.startsWith('{"table":"entry_grant"') && l.includes(gone)))
  const seen = await w.owns('/cleanup', { kind: 'redact', mode: 'entry', ids: [gone] })
  await w.confirm(seen.id)
  assert.equal(await bed.sweepUntil(w.o, seen.id, ['completed', 'needs_attention']), 'completed')
  const ledger = (await lines()).filter((l) => l.startsWith('{"table":"redact_tombstone"'))
  assert.ok(ledger.length)
  exec(`set session_replication_role = replica;
    ${TABLES.map((t) => `delete from memory.${t} where owner_id = '${w.o.id}';`).join(' ')} set session_replication_role = default;`)
  // In one call, then again with every line in a call of its own, as a restore in small parts does.
  for (const parts of [[[...ledger, ...old]], [ledger, ...old.map((l) => [l])]]) {
    for (const part of parts) {
      const r = await request('POST', `${memory.url}/api/v1/import`, { headers: { ...bearer(memory.adminToken), 'content-type': 'application/x-ndjson' }, body: part.join('\n') + '\n', timeoutMs: 120_000 })
      assert.equal(r.status, 200, r.text)
    }
    assert.deepEqual([w.policy(gone), w.policy(kept)], [[], [{ readers: 'evals', grants: [`group:${w.group}`] }]])
    assert.deepEqual([bed.hits(w.o.id, word), bed.hits(w.o.id, gone)], [[], []])
    const audit = sql(`select target_id, reason from memory.grant_audit where owner_id = '${w.o.id}' and target_type = 'entry'`)
    assert.ok(audit.some((a) => a.target_id === '[redacted]') && !audit.some((a) => a.target_id === gone), JSON.stringify(audit))
    // Whoever the owner let in before is in still, once the group is confirmed.
    assert.match((await w.outsider.send('get_entry', { id: kept })).text, /^No entry /)
    await w.member.ok('get_entry', { id: kept })
  }
})
