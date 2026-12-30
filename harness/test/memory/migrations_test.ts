/** Tier 3's unit test of R94 (#99): a release never makes every request wait behind a migration's lock. Run with `deno test`. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { accessDrops } from './access-drops.ts'

const DIR = new URL('../../../memory/supabase/migrations/', import.meta.url)

Deno.test('R94: a migration never waits long for a lock', () => {
  let read = 0
  for (const { name } of Deno.readDirSync(DIR)) {
    if (!name.endsWith('.sql') || name < '20261224') continue
    read++
    const first = Deno.readTextFileSync(new URL(name, DIR)).replace(/--.*$/gm, '').trim().split(';')[0].trim()
    const seconds = /^set (?:local )?lock_timeout = '(\d+)s'$/i.exec(first)?.[1]
    assert.ok(seconds && Number(seconds) <= 5, `${name} starts with: ${first.slice(0, 80)}`)
  }
  assert.ok(read >= 1)
})

Deno.test('no two migrations share a version: Supabase records only the version, so the second one would never be applied', () => {
  const byVersion = new Map<string, string[]>()
  for (const { name } of Deno.readDirSync(DIR)) {
    if (!name.endsWith('.sql')) continue
    const version = /^(\d{14})_/.exec(name)?.[1]
    assert.ok(version, `${name} has no 14-digit version`)
    byVersion.set(version, [...(byVersion.get(version) ?? []), name].sort())
  }
  assert.ok(byVersion.size >= 1)
  assert.deepEqual([...byVersion.values()].filter((names) => names.length > 1), [])
})

/** Migrations that touch what the person decided about access on purpose, by the hash of what was read when they were allowed. A change to
 * one of them has to be read again. */
const READ: Record<string, string> = {
  // Defines access_group_guard again, with the erase that may change a reason. It drops no trigger and changes no row.
  '20261229120000_amnestics_forget_redact_v4.sql': 'a28c5361255cfe987f2569cac5a8b2090567024f8460ff1f13fc79778bf9cd46',
}

Deno.test('no migration takes back access the person gave: what is confirmed, granted, tagged or blocked is theirs to change', () => {
  let read = 0
  for (const { name } of Deno.readDirSync(DIR)) {
    if (!name.endsWith('.sql') || name <= '20261229000000_harden_access_groups_slice1.sql') continue
    read++
    const text = Deno.readTextFileSync(new URL(name, DIR))
    if (READ[name]) assert.equal(createHash('sha256').update(text).digest('hex'), READ[name], `${name} changed since it was read for what it does to access`)
    else assert.deepEqual(accessDrops(text), [], name)
  }
  assert.ok(read >= 7)
  for (const name of Object.keys(READ)) assert.ok(accessDrops(Deno.readTextFileSync(new URL(name, DIR))).length, `${name} needs no exception`)
})

Deno.test('what the check catches, and what it lets through', () => {
  const caught = [
    "update memory.access_group set decided_by = 'proposed'", "UPDATE  only memory . access_group g SET members = '[]'", 'update "memory"."entry_grant" set source = \'x\'', 'update access_group set reason = null',
    'delete from memory.entry_grant', 'delete from only memory.principal_policy where true', 'truncate memory.link, memory.entry_access_policy', 'truncate table memory.entry_grant cascade',
    'drop table if exists memory.principal_policy', 'drop table memory.link, memory.access_group', 'alter table memory.access_group drop column decided_by', 'alter table memory.access_group disable trigger all', 'alter table only memory.entry_grant disable row level security',
    'drop trigger if exists access_group_guard on memory.access_group', 'drop trigger entry_policy_sync on memory.entry', 'alter table memory.entry disable trigger entry_policy_sync', 'create or replace function memory.access_group_guard() returns trigger as $$ begin return new; end $$ language plpgsql',
    'drop function memory.keep_entry_policy() cascade', "set session_replication_role = 'replica'", 'drop schema memory cascade', "do $$ begin execute 'delete from memory.entry_grant'; end $$", "do $$ begin execute format('update memory.%I set readers = null', 'entry_access_policy'); end $$",
    "do $$ begin execute format('insert into memory.%I (owner_id, entry_id, source) select owner_id, id, %L from memory.entry', 'entry_grant', 'principal:everyone'); end $$",
    "do $$ declare t text := 'principal_policy'; begin execute 'insert into memory.' || quote_ident(t) || ' (principal) values (1)'; end $$",
    ...['entry_grant', 'entry_access_policy', 'principal_policy', 'access_group'].flatMap((t) => [`do $$ begin execute format('insert into memory.%I default values', '${t}'); end $$`, `do $$ begin execute format('merge into memory.%I x using memory.link l on false when not matched then insert default values', '${t}'); end $$`]),
    "with x as (delete from memory.entry_grant returning *) select 1", "merge into memory.entry_grant g using memory.link l on false when matched then delete", 'update memory.entry set readers = null', "insert into memory.entry_grant values ('x') on conflict (owner_id) do update set source = 'y'",
    "insert into memory.entry_grant (owner_id, entry_id, source) select owner_id, id, 'principal:everyone' from memory.entry", "select 1; /* fine */ delete /* not */ from memory.entry_grant",
  ]
  for (const sql of caught) assert.ok(accessDrops(sql).length, sql)
  const fine = [
    '-- delete from memory.entry_grant\nselect 1', '/* truncate memory.access_group; /* nested */ drop table memory.entry_grant */ select 1', 'create table if not exists memory.access_request (id uuid)', "update memory.setting set value = 'x'",
    'create trigger access_request_guard before insert on memory.access_request for each row execute function memory.access_request_guard()', 'foreign key (owner_id, group_id) references memory.access_group (owner_id, id) on delete cascade', 'drop trigger if exists access_request_guard on memory.access_request',
    'select * from memory.entry_grant', 'create index if not exists x on memory.access_group (owner_id)', 'delete from memory.access_group_join_request', 'drop policy if exists tenant on memory.access_request',
  ]
  for (const sql of fine) assert.deepEqual(accessDrops(sql), [], sql)
})
