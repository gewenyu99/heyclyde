/**
 * Tier 3: a release never changes who may read what. Two people's answers, made on the schema as access groups were hardened, are the same
 * row for row after every migration since, after all of them again, and still open the note to the agent they let in and to no other.
 */
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { accessDrops } from './access-drops.ts'
import { nonce, sha256 } from './bed.ts'
import { bedOf } from './cleanup-bed.ts'
import { apply, exec, resetDatabase, SKIP, sql, startRealMemory, startSibling, type RealMemory } from './server.ts'

const HARDENED = '20261229000000_harden_access_groups_slice1.sql'
const FILES = readdirSync(join(import.meta.dirname, '../../../memory/supabase/migrations')).filter((f) => f.endsWith('.sql') && f > HARDENED).sort()
const PEOPLE = [{ tag: 'pa', id: 'aaaaaaaa-0000-4000-8000-000000000001' }, { tag: 'pb', id: 'bbbbbbbb-0000-4000-8000-000000000002' }].map((p) => ({
  ...p, member: `tok-${nonce()}${nonce()}`, byDevice: `tok-${nonce()}${nonce()}`, outsider: `tok-${nonce()}${nonce()}`,
}))
const TABLES = ['access_group', 'entry_grant', 'entry_access_policy', 'principal_policy', 'grant_audit']

let memory: RealMemory
before(async () => {
  if (SKIP) return
  memory = await startRealMemory()
  resetDatabase(FILES[0])
  exec(PEOPLE.map(({ tag, id, member, byDevice, outsider }) => `
    insert into memory.allowed_email (email, plan) values ('${tag}@example.com', 'owner');
    insert into memory.account (owner_id, email, email_confirmed) values ('${id}', '${tag}@example.com', true);
    insert into memory.device (name, token_sha256, owner_id) values ('${tag}-desk', '${sha256(member)}', '${id}'), ('${tag}-lap', '${sha256(byDevice)}', '${id}'), ('${tag}-out', '${sha256(outsider)}', '${id}');
    insert into memory.access_group (owner_id, name, members, decided_by, topic_tags, reason, created_by, created_principal)
      select '${id}', 'coaches', jsonb_build_array('principal:${tag}-desk', 'device:' || d.id, 'role:reviewer'), 'human', '{interviews}', 'Coaches only.', 'seed', '${tag}-desk' from memory.device d where d.name = '${tag}-lap';
    insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${id}', 'waiting', '["principal:${tag}-out"]', 'proposed', 'seed'), ('${id}', 'gone', '["principal:${tag}-out"]', 'human', 'seed');
    update memory.access_group set deleted_at = now() where owner_id = '${id}' and name = 'gone';
    insert into memory.entry (owner_id, id, pattern, title, body, readers) values ('${id}', '${tag}-note', 'observations', 'Coach notes', 'The ${tag} answer is seven.', 'coaches'), ('${id}', '${tag}-own', 'observations', 'Own notes', 'Mine.', '@author'),
      ('${id}', '${tag}-asked', 'observations', 'Asked notes', 'The ${tag} gate is green.', 'coaches'), ('${id}', '${tag}-back', 'observations', 'Taken back', 'The ${tag} gate is red.', 'coaches');
    insert into memory.entry_grant (owner_id, entry_id, source) values ('${id}', '${tag}-asked', 'principal:${tag}-out'), ('${id}', '${tag}-back', 'principal:${tag}-out');
    -- A grant the person took back again: its row is gone, and the audit says so.
    delete from memory.entry_grant where owner_id = '${id}' and entry_id = '${tag}-back' and source = 'principal:${tag}-out';
    insert into memory.grant_audit (owner_id, actor, target_type, target_id, action, reason) values ('${id}', 'owner', 'entry', '${tag}-back', 'apply', 'Taken back.');
    insert into memory.principal_policy (owner_id, principal, role_tags, quarantined_at, reason) values ('${id}', '${tag}-out', '{reviewer-once}', null, 'Tagged.'), ('${id}', '${tag}-shut', '{reviewer}', now(), 'Blocked.');`).join('\n'))
})
after(async () => {
  await memory?.close()
})

/** Every row of the five tables, whole but for columns added since. */
const COLUMNS: Record<string, string> = {}
function world(): Record<string, unknown[]> {
  return Object.fromEntries(TABLES.map((t) => {
    COLUMNS[t] ??= sql(`select string_agg(quote_ident(column_name), ', ' order by ordinal_position) as c from information_schema.columns where table_schema = 'memory' and table_name = '${t}'`)[0].c
    return [t, sql(`select to_jsonb(x) as r from (select ${COLUMNS[t]} from memory.${t}) x order by to_jsonb(x)::text`).map((r) => r.r)]
  }))
}

test('every migration since leaves each group, grant, tag and block as the person left it, and running them again does too', { skip: SKIP }, async () => {
  const was = world()
  assert.equal(was.access_group.length, 6)
  assert.ok(TABLES.every((t) => was[t].length >= 2))
  assert.ok(FILES.length >= 7, FILES.join())
  for (const round of ['once', 'again']) for (const file of FILES) {
    apply(file)
    assert.deepEqual(world(), was, `${file}, ${round}`)
  }
  // An instance that starts on the schema as it is now.
  const now = await startSibling(memory, {})
  try {
    const bed = bedOf({ ...memory, url: now.url })
    for (const p of PEOPLE) {
      const read = async (token: string, id: string) => (await (await bed.open({ id: p.id, token })).send('get_entry', { id })).text
      assert.match(await read(p.member, `${p.tag}-note`), new RegExp(`The ${p.tag} answer is seven`), 'let in by name')
      assert.match(await read(p.byDevice, `${p.tag}-note`), new RegExp(`The ${p.tag} answer is seven`), 'let in as this one device')
      assert.match(await read(p.outsider, `${p.tag}-asked`), new RegExp(`The ${p.tag} gate is green`), 'let in to one note')
      for (const id of [`${p.tag}-note`, `${p.tag}-back`]) assert.equal(await read(p.outsider, id), `No entry ${id}.`, 'and to no other')
      const other = PEOPLE.find((x) => x !== p)!
      assert.equal(await read(p.member, `${other.tag}-note`), `No entry ${other.tag}-note.`)
    }
  } finally {
    await now.close()
  }
})

test('a migration that took access away, or gave some, would not get past this', { skip: SKIP }, () => {
  const was = world(), a = PEOPLE[0]
  const bad: [string, string][] = [
    ['the reset an older release made', "alter table memory.access_group disable trigger access_group_guard; update memory.access_group set decided_by = 'proposed' where decided_by = 'human' and deleted_at is null; alter table memory.access_group enable trigger access_group_guard"],
    ['the same with its guard on', "update memory.access_group set decided_by = 'proposed' where decided_by = 'human' and deleted_at is null"],
    ['members left out', `update memory.access_group set members = '["principal:x"]' where name = 'coaches'`], ['a grant lost', 'delete from memory.entry_grant'],
    ['a grant nobody gave', `insert into memory.entry_grant (owner_id, entry_id, source) values ('${a.id}', '${a.tag}-back', 'principal:${a.tag}-out')`],
    ['a block lifted', 'update memory.principal_policy set quarantined_at = null'], ['notes opened', 'update memory.entry set readers = null'], ['a proposal confirmed', "update memory.access_group set decided_by = 'human' where name = 'waiting'"],
  ]
  for (const [what, statement] of bad) {
    // It runs for real and is undone: an error at the end carries what the tables looked like then.
    let seen = ''
    try {
      exec(`begin; ${statement}; do $$ begin raise exception 'WORLD % END', (select string_agg(md5(r), ',') from (${TABLES.map((t) => `select coalesce(string_agg(to_jsonb(x)::text, '|' order by to_jsonb(x)::text), '') as r from (select ${COLUMNS[t]} from memory.${t}) x`).join(' union all ')}) w); end $$;`)
    } catch (err) {
      seen = /WORLD (.*?) END/.exec((err as Error).message)?.[1] ?? 'refused by the database'
    }
    const now = sql(`select string_agg(md5(r), ',') as h from (${TABLES.map((t) => `select coalesce(string_agg(to_jsonb(x)::text, '|' order by to_jsonb(x)::text), '') as r from (select ${COLUMNS[t]} from memory.${t}) x`).join(' union all ')}) w`)[0].h
    assert.notEqual(seen, now, `${what} leaves a difference`)
    assert.ok(seen, what)
    assert.ok(accessDrops(statement).length, `${what}: the check that reads migrations sees it too`)
    if (process.env.CLYDE_TABLE) console.log(`| ${what} | ${seen === 'refused by the database' ? 'refused by the database guard' : 'tables differ'} | caught |`)
  }
  assert.deepEqual(world(), was, 'and none of it stayed')
})
