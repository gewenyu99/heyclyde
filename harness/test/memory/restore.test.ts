/**
 * Tier 3: the restore drill. A database with a row in every table, two people's worth, goes out through memory/backup/export.py,
 * is encrypted the way the nightly job does it, and comes back through memory/backup/restore.py into a database that holds only
 * what the migrations wrote. Every table must then hold the same rows. The nightly export, under the backup token, must carry
 * nothing of anyone but the owner.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { repoRoot } from '../../src/config.ts'
import { request } from '../../src/request.ts'
import { bearer, idOf, sha256 } from './bed.ts'
import { tableCounts } from './billing.ts'
import { bedOf, newOwner } from './cleanup-bed.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'
import { GLOBAL_TABLES, NOT_EXPORTED, OWNED_TABLES, seedEveryTable, WEN_ID } from './tenants.ts'

const BACKUP = `backup-${randomBytes(6).toString('hex')}`
const STRANGER = '5a000000-0000-4000-8000-0000000000aa'
const WHOLE = [...GLOBAL_TABLES, ...OWNED_TABLES].sort()
// Every table a backup carries. The others hold what the server works out again, and requests that are still open.
const EVERY = WHOLE.filter((t) => !NOT_EXPORTED.includes(t))
// What a migration writes into a new database, which a restore then finds there.
const SEEDED = ['allowed_email', 'param_set', 'plan', 'setting']

/** A row in every global table, and values that are easy to lose on the way: microseconds, small floats, big numbers, quotes,
 * other scripts, a recall's further page, an id made of digits, and text that was redacted before. */
const seedGlobals = `
  insert into memory.question (id, text, lang, qtype, split, origin) values ('q1', 'what temperature', 'en', 'lookup', 'train', 'test');
  insert into memory.qrel (question_id, entry_id, grade) values ('q1', 'tea-oolong-temp', 2);
  insert into memory.link_type_weight (src_pattern, link_type, dst_pattern, n_links, weight) values ('decisions', 'part_of', 'projects', 3, 1.1);
  insert into memory.allocation (param_set, role, weight) values ('hybrid.v1', 'live', 0.25);
  insert into memory.param_set (id, arm, params, created_by) select 'drill.v1', arm, params, 'drill' from memory.param_set where id = 'hybrid.v1';
  insert into memory.embed_usage (month, tokens) values ('2026-12-01', 9007199254740991);
  insert into memory.openai_usage (month, kind, tokens) values ('2026-12-01', 'judge_write', 12);
  insert into memory.auth_miss (kind, client, misses, last_miss) values ('agent', '203.0.113.1', 3, now());
  insert into memory.signup_attempt (client, email, at) values ('203.0.113.1', 'someone@example.com', now());
  insert into memory.signup_count (kind, n) values ('full', 2);
  insert into memory.free_seat (person, usage, usage_period) values ('someone-who-left', '{"recalls_month": 3}', '2026-12-01');
  insert into memory.deleted_account (owner_id) values ('5a000000-0000-4000-8000-0000000000bb');
  insert into memory.billing_event (provider, event_id, type, owner_id) values ('polar', 'msg_1', 'subscription.active', '${STRANGER}');
  insert into memory.billing_action (provider, action, target) values ('polar', 'cancel', 'sub_1');
  insert into memory.oauth_consent (authorization_id, code_verifier, pending_jwt, decision_token) values ('auth-1', 'live-verifier', 'live-jwt', 'live-decision');
  insert into memory.install_claim (id, auth_code, computer) values ('claim-1', 'live-auth-code', 'kettle');
  insert into memory.invite (code, plan, label) values ('restore-invite', 'partner', 'Restore');
  insert into memory.invite_redemption (code, owner_id, email) values ('restore-invite', '${STRANGER}', 'seed-stranger@example.com');
  update memory.plan set seats = 10 where id = 'free';
  insert into memory.setting (name, value) values ('open_signup', 'on') on conflict (name) do update set value = 'on';
  update memory.entry set title = 'Tea: "oolong"\\ 乌龙茶', body = 'password=[redacted:secret] and' || chr(10) || 'a second line', confidence = 0.123456 where id = 'seed-a';
  update memory.entry set readers = '@author' where id = 'seed-a';
  update memory.account set free_slot = true, oauth_apps = '{"claude": {"name": "Claude", "revoked_at": null}}' where owner_id = '${STRANGER}';
  insert into memory.retrieval (id, mcp_session, arm, query, parent_id, owner_id, created_at, context)
    select '41111111-1111-4111-8111-111111111111', mcp_session, arm, 'page two', id, owner_id, created_at + interval '1 microsecond', '{"p": 0.1, "list": ["a", null]}'
    from memory.retrieval where owner_id = '${STRANGER}';
  update memory.quest set tags = array['a "b"', 'c,d', null], target = '{"type": "coding"}' where owner_id = '${STRANGER}';
`
const seedAs = (owner: string, tag: string) => `select set_config('memory.owner', '${owner}', false); ${seedEveryTable(tag)} select set_config('memory.owner', '', false);`

/** Every table's rows as Postgres prints them, sorted. */
function contents(): Record<string, string[]> {
  return Object.fromEntries(EVERY.map((t) => [t, sql(`select row_to_json(x)::text as r from memory.${t} x order by 1`).map((r) => r.r as string)]))
}

function run(command: string, args: string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(command, args, { env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', ...env } })
    let out = '', err = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    child.on('close', (code) => resolve({ code, out, err }))
  })
}
const script = (name: string) => join(repoRoot(), 'memory', 'backup', name)
const exported = (memory: RealMemory, token: string) => run('python3', [script('export.py')], { MEMORY_URL: memory.url, MEMORY_BACKUP_TOKEN: token })
const importRows = (memory: RealMemory, rows: { table: string; row: unknown }[]) =>
  request('POST', `${memory.url}/api/v1/import`, { headers: bearer(memory.adminToken), body: rows.map((r) => JSON.stringify(r)).join('\n') + '\n', timeoutMs: 60_000 })

/** The database as a new project has it: the migrations' rows and the new project's own tokens. */
function empty() {
  exec(`truncate ${WHOLE.filter((t) => !SEEDED.includes(t)).map((t) => `memory.${t}`).join(', ')} cascade;`)
}

test('a full export restores into an empty database with every table\'s rows the same', { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clyde-restore-'))
  let ndjson = '', nightly = '', before: Record<string, string[]>, counts: Record<string, number>
  const small = randomBytes(300_000), big = sha256('a file over 4 MiB')
  const first = await startStorageBed()
  try {
    exec(`${seedAs(WEN_ID, 'wen').replace(/insert into memory\.(account|entitlement) [^;]*;/g, '')} ${seedAs(STRANGER, 'stranger')} ${seedGlobals}
      insert into memory.setting (name, value) values ('backup_token_sha256', '${sha256(BACKUP)}');
      insert into memory.blob (owner_id, sha256, media_type, size, content, stored) values
        ('${STRANGER}', '${sha256(small)}', 'image/png', ${small.length}, null, 'storage'), ('${STRANGER}', '${big}', 'video/mp4', 9000000, null, 'storage');`)
    first.storage!.put(`${STRANGER}/${sha256(small)}`, small)

    const night = await exported(first, BACKUP)
    assert.equal(night.code, 0, `${night.err}\n${first.log!().slice(-3000)}`)
    nightly = night.out
    const all = await exported(first, first.adminToken)
    assert.equal(all.code, 0, `${all.err}\n${first.log!().slice(-3000)}`)
    ndjson = all.out
    before = contents()
    counts = tableCounts()
    assert.deepEqual(Object.keys(counts).sort(), WHOLE)
    assert.deepEqual(Object.entries(counts).filter(([, n]) => !n), [], 'every table has a row to lose')
  } finally {
    await first.close()
  }

  const lines = (text: string) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { table: string; row: Record<string, any> })
  assert.deepEqual([...new Set(lines(ndjson).map((l) => l.table))].sort(), EVERY, 'the full export has every table')
  for (const live of ['live-verifier', 'live-jwt', 'live-decision', 'live-auth-code']) assert.ok(!ndjson.includes(live), `${live} is a sign-in in progress`)

  // The nightly copy is the owner's alone.
  for (const theirs of [STRANGER, 'stranger', 'someone@example.com', '203.0.113.1', sha256(small)]) assert.ok(!nightly.includes(theirs), `the nightly export has ${theirs}`)
  const own = lines(nightly)
  for (const table of ['account', 'entitlement', 'entry', 'link', 'access_group', 'blob', 'message', 'quest', 'retrieval', 'device']) assert.ok(own.some((l) => l.table === table), table)
  assert.deepEqual([...new Set(own.filter((l) => 'owner_id' in l.row).map((l) => l.row.owner_id))], [WEN_ID])

  const second = await startStorageBed()
  try {
    empty()
    // Encrypted as memory-backup.yml does it, since restore.py takes the job's artifact.
    const plain = join(dir, 'memory.ndjson.gz'), file = `${plain}.enc`
    writeFileSync(plain, gzipSync(ndjson))
    const sealed = await run('openssl', ['enc', '-aes-256-cbc', '-pbkdf2', '-iter', '600000', '-salt', '-pass', 'env:KEY', '-in', plain, '-out', file], { KEY: 'drill' })
    assert.equal(sealed.code, 0, sealed.err)
    const restore = () => run('python3', [script('restore.py'), file, '--to', second.url], { MEMORY_ADMIN_TOKEN: second.adminToken, MEMORY_BACKUP_KEY: 'drill' })
    const r = await restore()
    assert.equal(r.code, 0, `${r.err}\n${second.log!().slice(-3000)}`)
    const carried = (all: Record<string, number>) => Object.fromEntries(Object.entries(all).filter(([t]) => EVERY.includes(t)))
    assert.deepEqual(carried(tableCounts()), carried(counts), 'every table has as many rows as it had')

    const after = contents()
    // Left out: a sign-in in progress, and when each database's own migration wrote its parameter sets.
    const live = { param_set: ['created_at'], oauth_consent: ['code_verifier', 'pending_jwt', 'decision_token'], install_claim: ['auth_code'], quest_event: ['commit_xid'] } as Record<string, string[]>
    for (const table of EVERY) {
      if (table === 'setting') continue
      const strip = (rows: string[]) => rows.map((x) => ({ ...JSON.parse(x), ...Object.fromEntries((live[table] ?? []).map((c) => [c, null])) })).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
      assert.deepEqual(strip(after[table]), strip(before[table]), table)
    }
    // The settings are the backup's, bar the export's own lease, and the tokens the new database's own.
    const settings = (rows: string[]) => Object.fromEntries(rows.map((x) => JSON.parse(x)).filter((s) => !/_token_sha256$|^export_active_until$/.test(s.name)).map((s) => [s.name, s.value]))
    assert.deepEqual(settings(after.setting), settings(before.setting))
    assert.equal(sql(`select value from memory.setting where name = 'admin_token_sha256'`)[0].value, sha256(second.adminToken))
    assert.ok(second.storage!.objects.get(`${STRANGER}/${sha256(small)}`)!.bytes.equals(small), 'the stored file is back under its owner')

    // The next rows go after the restored ones.
    exec(`insert into memory.event (event, payload) values ('after', '{}'); insert into memory.confidence_log (target, reason) values ('entry:x', 'after');
      insert into memory.signup_attempt (client, email) values ('x', 'x@example.com');`)
    // A second run changes nothing: every key is taken.
    const again = await restore()
    assert.equal(again.code, 0, again.err)
    assert.ok(Object.values(JSON.parse(again.out).imported as Record<string, number>).every((n) => n === 0), again.out)

    // Over a database in use, its own plans and settings stay.
    exec(`update memory.plan set seats = 7 where id = 'free';`)
    assert.equal((await importRows(second, lines(ndjson).filter((l) => l.table === 'plan'))).status, 200)
    assert.equal(sql(`select seats from memory.plan where id = 'free'`)[0].seats, 7)

    // A row written during the export can name one the export had already passed. It's left out and counted, and the rest lands.
    const entry = lines(ndjson).find((l) => l.table === 'entry' && l.row.id === 'seed-a')!
    const late = async (id: string) => {
      const r = await importRows(second, [{ table: 'entry', row: { ...entry.row, id } },
        { table: 'link', row: { owner_id: entry.row.owner_id, src: id, dst: 'nowhere', type: 'relates', weight: 1 } },
        { table: 'link', row: { owner_id: entry.row.owner_id, src: id, dst: 'seed-a', type: 'relates', weight: 1 } }])
      return [r.status, JSON.parse(r.text)]
    }
    // Whoever has erased a note has it held back before Postgres refuses it, since the note it names may be the erased one.
    assert.deepEqual(await late('late'), [200, { imported: { entry: 1, link: 1 }, withheld: 1 }])
    exec(`delete from memory.redact_tombstone where owner_id = '${entry.row.owner_id}';`)
    assert.deepEqual(await late('later'), [200, { imported: { entry: 1, link: 1 }, skipped: { link: 1 } }])
  } finally {
    await second.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('after a restore, a note opened by a yes is still listed, and one press takes it back', { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clyde-restore-')), word = 'leaves at seven'
  let backup = '', id = '', no = '', refused = '', first = await startStorageBed(), o: ReturnType<typeof newOwner>
  const devices = ['desk', 'lap'].map((name) => ({ name, token: `tok-${randomBytes(16).toString('hex')}` }))
  const on = async (memory: RealMemory, i: number) => bedOf(memory).open({ id: o.id, token: devices[i].token }, { client: `${devices[i].name}-app`, name: `${devices[i].name}-agent` })
  const log = async (memory: RealMemory) => (await bedOf(memory).me(o, 'GET', '/me/access/groups')).data
  try {
    o = newOwner('restored')
    exec(devices.map((d) => `insert into memory.device (name, token_sha256, owner_id) values ('${d.name}', '${sha256(d.token)}', '${o.id}');`).join('') +
      `insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', 'coaches', '["principal:desk"]', 'human', 'seed');
      insert into memory.account_access_setting (owner_id, in_chat_yes_enabled) values ('${o.id}', true);`)
    const writer = await on(first, 0), reader = await on(first, 1), me = bedOf(first).me
    const save = async (title: string, body: string) => idOf((await writer.send('remember', { pattern: 'observations', title, body, evidence: 'Tier 3 made it.', readers: 'coaches' })).text)
    const ask = async (x: string) => {
      const ref = /ref: "([0-9a-f-]{36})"/.exec(JSON.parse((await reader.send('get_entry', { id: x })).raw).result.content.map((c: { text: string }) => c.text).join('\n'))![1]
      await reader.send('access_group', { action: 'request_access', ref, reason: 'To plan the trip.' })
      return (await me(o, 'GET', '/me/access/groups')).data.access_requests[0]
    }
    id = await save('Harbor timetable', `The ferry ${word}.`), no = await save('Pier keys', 'Under the mat.')
    const yes = await ask(id)
    assert.equal((await me(o, 'POST', `/me/access/requests/${yes.id}/approve`, { expected_version: yes.version })).status, 200)
    const not = await ask(no)
    refused = not.id
    assert.equal((await me(o, 'POST', `/me/access/requests/${refused}/reject`, { expected_version: not.version })).status, 200)
    assert.ok((await reader.send('get_entry', { id })).text.includes(word))
    const own = (await bedOf(first).exported(o)).rows
    assert.deepEqual([own.access_request?.length, own.access_denial?.length, own.account_access_setting], [2, 1, undefined], "the person's own export has them too")
    const out = await exported(first, first.adminToken)
    assert.equal(out.code, 0, out.err)
    assert.ok(!out.out.includes('account_access_setting'))
    backup = out.out
  } finally {
    await first.close()
  }
  const second = await startStorageBed()
  try {
    empty()
    const plain = join(dir, 'memory.ndjson.gz'), file = `${plain}.enc`
    writeFileSync(plain, gzipSync(backup))
    assert.equal((await run('openssl', ['enc', '-aes-256-cbc', '-pbkdf2', '-iter', '600000', '-salt', '-pass', 'env:KEY', '-in', plain, '-out', file], { KEY: 'drill' })).code, 0)
    const back = await run('python3', [script('restore.py'), file, '--to', second.url], { MEMORY_ADMIN_TOKEN: second.adminToken, MEMORY_BACKUP_KEY: 'drill' })
    assert.equal(back.code, 0, `${back.err}\n${second.log!().slice(-3000)}`)

    const reader = await on(second, 1), p = await log(second)
    assert.ok((await reader.send('get_entry', { id })).text.includes(word), 'still open')
    assert.equal(p.in_chat_yes, false, 'and answering in the chat is off again')
    const row = p.access_log.find((l: { state: string }) => l.state === 'yes')
    assert.deepEqual([row.notes, row.principal, p.access_log.length], [[{ title: 'Harbor timetable' }], 'lap', 2])
    assert.ok(!(await reader.send('get_entry', { id: no })).raw.includes('is locked'), 'the no is remembered')
    assert.equal((await bedOf(second).me(o!, 'POST', `/me/access/requests/${row.id}/revoke`, { expected_version: row.version })).status, 200)
    assert.ok(!(await reader.send('get_entry', { id })).text.includes(word), 'locked on the next read')
    assert.deepEqual(sql(`select source from memory.entry_grant where owner_id = '${o!.id}' and source like 'principal:%'`), [])
    // The same backup again, over the store as it is now: what was taken back since stays taken back.
    const over = await run('python3', [script('restore.py'), file, '--to', second.url], { MEMORY_ADMIN_TOKEN: second.adminToken, MEMORY_BACKUP_KEY: 'drill' })
    assert.equal(over.code, 0, `${over.err}\n${second.log!().slice(-3000)}`)
    assert.ok(!(await reader.send('get_entry', { id })).text.includes(word), 'still locked')
    assert.equal((await log(second)).access_log.find((l: { id: string }) => l.id === row.id).state, 'taken_back')
  } finally {
    await second.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rows deleted during an export never make it miss others', { skip: SKIP }, async () => {
  const memory = await startStorageBed({ MEMORY_EXPORT_PAGE_BYTES: '20000' })
  try {
    // Each table is read by the columns its rows are ordered by, so those must name one row and never be empty.
    const source = readFileSync(join(repoRoot(), 'memory/supabase/functions/memory/export.ts'), 'utf8')
    const keys = [...source.matchAll(/^  (\w+): \["(?:own|shared|none)", ("[^\]]+")\],$/gm)].map((m) => [m[1], m[2].replaceAll('"', '').split(', ')] as const)
    assert.deepEqual(keys.map(([table]) => table).sort(), EVERY)
    for (const [table, key] of keys) {
      const unique = sql(`select 1 from pg_index i where indrelid = 'memory.${table}'::regclass and indisunique and indpred is null
        and (select array_agg(attname::text) from pg_attribute a where a.attrelid = indrelid and a.attnum = any(i.indkey)) <@ array[${key.map((k) => `'${k}'`).join(', ')}]`)
      assert.ok(unique.length, `${table}'s order can hold two rows alike`)
      const empty = sql(`select attname from pg_attribute where attrelid = 'memory.${table}'::regclass and not attnotnull and attname in (${key.map((k) => `'${k}'`).join(', ')})`)
      assert.deepEqual(empty, [], table)
    }

    exec(`insert into memory.setting (name, value) values ('backup_token_sha256', '${sha256(BACKUP)}');
      insert into memory.event (event, payload) select 'Stop', jsonb_build_object('n', g, 'text', repeat('x', 1000)) from generate_series(1, 60) g;
      insert into memory.mcp_session (id, arm) values ('s', 'hybrid');
      insert into memory.retrieval (id, mcp_session, arm, query, created_at)
        select gen_random_uuid(), 's', 'hybrid', repeat('x', 1000), '2026-12-01 00:00:00.000001+00'::timestamptz + g * interval '1 microsecond' from generate_series(1, 60) g;
      insert into memory.blob (sha256, media_type, size, content)
        select encode(sha256(g::text::bytea), 'hex'), 'text/plain', 3000000, decode(repeat('00', 3000000), 'hex') from generate_series(1, 4) g;`)
    for (const [table, key] of [['event', 'id'], ['retrieval', 'id'], ['blob', 'sha256']]) {
      const want = sql(`select ${key}::text as k from memory.${table}`).map((r) => r.k as string)
      const got: string[] = []
      let next = ''
      for (let steps = 0; ; steps++) {
        const r = await request('GET', `${memory.url}/export?table=${table}${next && `&after=${next}`}`, { headers: bearer(BACKUP), timeoutMs: 60_000 })
        assert.equal(r.status, 200, r.text)
        const keys = r.text.split('\n').filter(Boolean).map((l) => String(JSON.parse(l).row[key]))
        got.push(...keys)
        if (!r.headers['x-truncated']) {
          assert.ok(steps > 0, `${table} took more than one step`)
          break
        }
        next = String(r.headers['x-next'])
        // The step's own rows go, the last one included.
        exec(`delete from memory.${table} where ${key}::text in (${keys.map((k) => `'${k}'`).join(', ')});`)
      }
      assert.deepEqual(got.toSorted(), want.toSorted(), table)
    }
    for (const bad of ['x', '%5B%5D', '%5B1%5D', '%5B%22x%22%5D']) {
      assert.equal((await request('GET', `${memory.url}/export?table=event&after=${bad}`, { headers: bearer(BACKUP), timeoutMs: 30_000 })).status, 400, bad)
    }
  } finally {
    await memory.close()
  }
})

test('the owner can name more accounts of theirs for the nightly export', { skip: SKIP }, async () => {
  const memory = await startStorageBed()
  try {
    exec(`${seedAs(STRANGER, 'second')}
      insert into memory.setting (name, value) values ('backup_token_sha256', '${sha256(BACKUP)}'), ('backup_owners', ' ${STRANGER}, not-an-id');`)
    const out = await exported(memory, BACKUP)
    assert.equal(out.code, 0, out.err)
    assert.ok(out.out.includes(`"owner_id":"${STRANGER}"`))
  } finally {
    await memory.close()
  }
})
