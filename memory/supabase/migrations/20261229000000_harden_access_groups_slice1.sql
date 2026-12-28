set lock_timeout = '5s';
-- Access groups, hardened (slice 1). Who may read a restricted note is a set of typed grants, not a group's name.
--
-- A group has an immutable id. A grant names that id, so a deleted group's name can be used again without handing the new group
-- what the old one could read. revocation_epoch goes up with every change, so an owner's answer is checked against the group as
-- the owner saw it. A deleted group keeps its row for good (deleted_at).
--
-- memory.entry_grant says who may read an entry: group:<group id>, principal:<credential>, or @author. @author counts only for a
-- note whose readers is '@author'. memory.entry_access_policy holds a restricted entry's readers and version on their own, so a
-- note in the cold archive, whose record never changes, still follows the owner's latest answer. memory.principal_policy holds
-- what the owner says about one credential: its role tags, and whether it is quarantined. memory.grant_audit keeps every decision.
--
-- Until now an agent could confirm a group itself, so 'human' on a row from before says nothing about who decided. Those groups go
-- back to proposed, once, and wait for the owner at /me/access. From here on the table takes 'human', and any change to a group that
-- has it, from no other route.
--
-- Deploy order: this migration, then the function, straight after. Triggers write the grants from readers, so the function before
-- this one keeps them right in between. What it can't do is propose a group, since the key it names in on conflict is gone, or
-- confirm one, or change one the owner confirmed: those calls fail and write nothing. That key is dropped here and not in a later migration, because a deleted
-- group's name can be used again only without it. Going back to that function is safe only while no group is deleted: it doesn't
-- read deleted_at, and it matches groups by name.
--
-- Idempotent: safe to rerun.
set search_path = memory, extensions, public;

-- ---------------------------------------------------------------- groups
alter table memory.access_group add column if not exists id uuid not null default gen_random_uuid();
alter table memory.access_group add column if not exists revocation_epoch bigint not null default 1;
alter table memory.access_group add column if not exists deleted_at timestamptz;
-- The credential that proposed it: only that agent may change its proposal.
alter table memory.access_group add column if not exists created_principal text;

do $$
begin
  if exists (select 1 from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
      where c.conrelid = 'memory.access_group'::regclass and c.contype = 'p' and a.attname = 'name') then
    alter table memory.access_group drop constraint access_group_pkey;
    alter table memory.access_group add constraint access_group_pkey primary key (owner_id, id);
  end if;
end $$;
create unique index if not exists access_group_active_name on memory.access_group (owner_id, name) where deleted_at is null;

create or replace function memory.access_group_guard() returns trigger language plpgsql as $$
begin
  -- The function's own role confirms a group, or changes a confirmed one in any way, only on the owner's route, which says so for
  -- that one transaction. A restore runs as postgres and brings the answers it has.
  if current_user = 'memory_tenant' and coalesce(current_setting('memory.decided_by', true), '') <> 'owner'
      and (new.decided_by = 'human' or (tg_op = 'UPDATE' and old.decided_by = 'human')) then
    raise exception 'only the owner confirms access group % or changes it once confirmed', new.name using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    return new;
  end if;
  if new.id <> old.id or new.owner_id <> old.owner_id or new.name <> old.name then
    raise exception 'an access group keeps its id, owner and name' using errcode = '23514';
  end if;
  if old.deleted_at is not null then
    raise exception 'access group % is deleted for good', old.name using errcode = '23514';
  end if;
  if old.decided_by = 'human' and new.decided_by <> 'human' then
    raise exception 'access group % was decided by the owner', old.name using errcode = '23514';
  end if;
  new.revocation_epoch := greatest(new.revocation_epoch, old.revocation_epoch + 1);
  return new;
end $$;
-- The trigger is made further down, once the groups an agent may have confirmed are proposals again: it forbids that change.

-- ---------------------------------------------------------------- new owned tables
-- A restricted entry's readers, live or archived. No foreign key to entry: the archive deletes the entry and this row stays.
create table if not exists memory.entry_access_policy (
  owner_id uuid not null default memory.owner_default(),
  entry_id text not null,
  readers text check (readers is null or readers = '@author' or readers ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  group_id uuid,
  policy_version bigint not null default 1,
  updated_at timestamptz not null default now(),
  primary key (owner_id, entry_id));

create table if not exists memory.entry_grant (
  owner_id uuid not null default memory.owner_default(),
  entry_id text not null,
  source text not null check (source = '@author' or source ~ '^principal:.{1,200}$'
    or source ~ '^group:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  created_at timestamptz not null default now(),
  primary key (owner_id, entry_id, source),
  foreign key (owner_id, entry_id) references memory.entry_access_policy (owner_id, entry_id) on delete cascade);
create index if not exists entry_grant_source on memory.entry_grant (owner_id, source);

create table if not exists memory.principal_policy (
  owner_id uuid not null default memory.owner_default(),
  principal text not null check (char_length(principal) between 1 and 200),
  role_tags text[] not null default '{}' check (cardinality(role_tags) <= 16),
  quarantined_at timestamptz,
  reason text check (char_length(reason) <= 500),
  policy_version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, principal));

create table if not exists memory.grant_audit (
  owner_id uuid not null default memory.owner_default(),
  id uuid not null default gen_random_uuid(),
  actor text not null check (char_length(actor) between 1 and 300),
  target_type text not null check (target_type in ('group', 'entry', 'quest', 'principal')),
  target_id text not null,
  action text not null check (char_length(action) between 1 and 40),
  old_state jsonb,
  new_state jsonb,
  reason text check (char_length(reason) <= 500),
  -- The clock and not now(), so the rows of one request keep their order.
  created_at timestamptz not null default clock_timestamp(),
  primary key (owner_id, id));
create index if not exists grant_audit_recent on memory.grant_audit (owner_id, created_at desc);

create or replace function memory.grant_audit_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'grant_audit rows never change' using errcode = '23514';
end $$;
drop trigger if exists grant_audit_immutable on memory.grant_audit;
create trigger grant_audit_immutable before update on memory.grant_audit for each row execute function memory.grant_audit_immutable();

/* The guard's trigger marks that this ran. Without it no owner has answered at /me/access yet, so every 'human' is an agent's word.
   With it, each is the owner's and stays. */
do $$
begin
  if not exists (select 1 from pg_trigger where tgrelid = 'memory.access_group'::regclass and tgname = 'access_group_guard') then
    with was as (select owner_id, id, name, members, topic_tags, revocation_epoch from memory.access_group where decided_by = 'human' for update),
      back as (update memory.access_group g set decided_by = 'proposed', revocation_epoch = g.revocation_epoch + 1, updated_at = now()
        from was where g.owner_id = was.owner_id and g.id = was.id)
    insert into memory.grant_audit (owner_id, actor, target_type, target_id, action, old_state, new_state, reason)
      select owner_id, 'migration', 'group', id::text, 'reset',
        jsonb_build_object('name', name, 'members', members, 'topic_tags', to_jsonb(topic_tags), 'decided_by', 'human', 'revocation_epoch', revocation_epoch, 'deleted', false),
        jsonb_build_object('name', name, 'members', members, 'topic_tags', to_jsonb(topic_tags), 'decided_by', 'proposed', 'revocation_epoch', revocation_epoch + 1, 'deleted', false),
        'Confirmed before only the owner could confirm a group.'
      from was;
  end if;
end $$;
drop trigger if exists access_group_guard on memory.access_group;
create trigger access_group_guard before insert or update on memory.access_group for each row execute function memory.access_group_guard();

-- Owned like every table an owner's agents write (R48). An audit row can be added and read, never changed, and only the deletion
-- of the whole account, which runs as postgres, removes one.
do $$
declare
  t text;
  roles text := case when exists (select 1 from pg_roles where rolname = 'memory_console') then 'memory_tenant, memory_console' else 'memory_tenant' end;
begin
  foreach t in array array['entry_access_policy', 'entry_grant', 'principal_policy', 'grant_audit'] loop
    execute format('alter table memory.%I enable row level security', t);
    execute format('alter table memory.%I force row level security', t);
    execute format('drop policy if exists tenant on memory.%I', t);
    execute format('create policy tenant on memory.%I for all to %s using (owner_id = (select memory.tenant())) '
      'with check (owner_id = (select memory.tenant()))', t, roles);
    -- A project's default privileges may already have given more.
    execute format('revoke all on memory.%I from %s', t, roles);
    execute format('grant select, insert%s on memory.%I to %s', case when t = 'grant_audit' then '' else ', update, delete' end, t, roles);
  end loop;
end $$;

-- ---------------------------------------------------------------- columns
alter table memory.entry add column if not exists policy_version bigint not null default 1;
alter table memory.quest add column if not exists policy_version bigint not null default 1;
-- The group a quest's or message's readers named when it was set, so the name's next owner doesn't inherit it.
alter table memory.quest add column if not exists readers_group uuid;
alter table memory.message add column if not exists readers text
  check (readers is null or readers = '@author' or readers ~ '^[a-z0-9][a-z0-9-]{0,39}$');
alter table memory.message add column if not exists readers_group uuid;

-- As in R48, with its argument named in full: message.readers would be read in its place.
create or replace function memory.deliver_legacy(mid bigint, readers text[]) returns void language sql as $$
  insert into memory.message_delivery (owner_id, message_id, recipient, delivered_count, acked_at)
  select m.owner_id, m.id, r.name, case when r.name = any(deliver_legacy.readers) then 1 else 0 end,
    case when r.name = any(deliver_legacy.readers) then now() end
  from memory.message m
  cross join lateral (
    select x.name from (
      select unnest(deliver_legacy.readers) as name
      union select m.recipient where m.recipient <> 'all'
      union select a from memory.board_agents() a where m.recipient = 'all') x
    where x.name <> m.sender) r
  where m.owner_id = memory.owner_default() and m.id = mid
    and not exists (select 1 from memory.message_delivery d where d.owner_id = m.owner_id and d.message_id = m.id)
  on conflict do nothing $$;

-- ---------------------------------------------------------------- readers to grants
/* The version goes up whenever readers does, whoever changes it. */
create or replace function memory.bump_policy_version() returns trigger language plpgsql as $$
begin
  if new.readers is distinct from old.readers and new.policy_version <= old.policy_version then
    new.policy_version := old.policy_version + 1;
  end if;
  return new;
end $$;
drop trigger if exists entry_policy_version on memory.entry;
create trigger entry_policy_version before update of readers, policy_version on memory.entry
  for each row execute function memory.bump_policy_version();
drop trigger if exists quest_policy_version on memory.quest;
create trigger quest_policy_version before update of readers, policy_version on memory.quest
  for each row execute function memory.bump_policy_version();

create or replace function memory.sync_entry_policy() returns trigger language plpgsql as $$
declare gid uuid;
begin
  if tg_op = 'UPDATE' and new.readers is not distinct from old.readers then
    update memory.entry_access_policy set policy_version = new.policy_version
      where owner_id = new.owner_id and entry_id = new.id and policy_version <> new.policy_version;
    return null;
  end if;
  -- A policy that is there before its entry stands: a restore brought it, or the owner's answer outlived the note in the archive.
  if tg_op = 'INSERT' and (new.readers is null
      or exists (select 1 from memory.entry_access_policy where owner_id = new.owner_id and entry_id = new.id)) then
    return null;
  end if;
  if new.readers is not null and new.readers <> '@author' then
    select g.id into gid from memory.access_group g where g.owner_id = new.owner_id and g.name = new.readers and g.deleted_at is null;
  end if;
  insert into memory.entry_access_policy (owner_id, entry_id, readers, group_id, policy_version)
    values (new.owner_id, new.id, new.readers, gid, new.policy_version)
    on conflict (owner_id, entry_id) do update set readers = excluded.readers, group_id = excluded.group_id,
      policy_version = greatest(excluded.policy_version, memory.entry_access_policy.policy_version), updated_at = now();
  delete from memory.entry_grant where owner_id = new.owner_id and entry_id = new.id
    and (new.readers is null or source = '@author' or source like 'group:%');
  if new.readers = '@author' or gid is not null then
    insert into memory.entry_grant (owner_id, entry_id, source)
      values (new.owner_id, new.id, coalesce('group:' || gid, '@author')) on conflict do nothing;
  end if;
  return null;
end $$;
drop trigger if exists entry_policy_sync on memory.entry;
create trigger entry_policy_sync after insert or update of readers, policy_version on memory.entry
  for each row execute function memory.sync_entry_policy();

/* An entry written under an id that has a policy takes that policy's readers and version, whatever the write says. */
create or replace function memory.keep_entry_policy() returns trigger language plpgsql as $$
declare kept record;
begin
  select readers, policy_version into kept from memory.entry_access_policy where owner_id = new.owner_id and entry_id = new.id;
  if found then
    new.readers := kept.readers;
    new.policy_version := kept.policy_version;
  end if;
  return new;
end $$;
drop trigger if exists entry_policy_kept on memory.entry;
create trigger entry_policy_kept before insert on memory.entry for each row execute function memory.keep_entry_policy();

create or replace function memory.bind_readers_group() returns trigger language plpgsql as $$
begin
  if new.readers is null or new.readers = '@author' then
    new.readers_group := null;
  elsif new.readers_group is null or (tg_op = 'UPDATE' and new.readers is distinct from old.readers
      and new.readers_group is not distinct from old.readers_group) then
    select g.id into new.readers_group from memory.access_group g
      where g.owner_id = new.owner_id and g.name = new.readers and g.deleted_at is null;
  end if;
  return new;
end $$;
drop trigger if exists quest_readers_group on memory.quest;
create trigger quest_readers_group before insert or update of readers, readers_group on memory.quest
  for each row execute function memory.bind_readers_group();
drop trigger if exists message_readers_group on memory.message;
create trigger message_readers_group before insert or update of readers, readers_group on memory.message
  for each row execute function memory.bind_readers_group();

/* Binds what names a group and was never bound to one: rows from before this migration, and a restore whose entries came in ahead
   of their groups. A name's first holder is who those rows meant, since a name couldn't be reused then. */
create or replace function memory.bind_unbound_readers() returns void language plpgsql as $$
begin
  insert into memory.entry_access_policy (owner_id, entry_id, readers, policy_version)
    select e.owner_id, e.id, e.readers, e.policy_version from memory.entry e where e.readers is not null
    on conflict (owner_id, entry_id) do nothing;
  update memory.entry_access_policy p set group_id = g.id
    from (select distinct on (owner_id, name) owner_id, name, id from memory.access_group order by owner_id, name, created_at, id) g
    where p.group_id is null and g.owner_id = p.owner_id and g.name = p.readers;
  insert into memory.entry_grant (owner_id, entry_id, source)
    select p.owner_id, p.entry_id, case when p.readers = '@author' then '@author' else 'group:' || p.group_id end
    from memory.entry_access_policy p where p.readers = '@author' or (p.readers is not null and p.group_id is not null)
    on conflict do nothing;
  update memory.quest q set readers_group = g.id
    from (select distinct on (owner_id, name) owner_id, name, id from memory.access_group order by owner_id, name, created_at, id) g
    where q.readers_group is null and g.owner_id = q.owner_id and g.name = q.readers;
end $$;
revoke all on function memory.bind_unbound_readers() from public;
select memory.bind_unbound_readers();

-- ---------------------------------------------------------------- one chat per quest
-- As 20261228010000 has it (a blank or `default` Claude session names no chat), without the wildcard: a session made up for a
-- caller that sent none is that one call's, and no other call's.
create or replace function memory.same_chat(agent text, claimed text, caller text) returns boolean language sql stable as $$
  select agent like 'paseo-%' or claimed is null or caller is null
    or claimed = caller
    or exists (select 1 from memory.mcp_session a join memory.mcp_session b
      on b.owner_id = a.owner_id and b.claude_session_id = a.claude_session_id
      where a.owner_id = memory.owner_default() and a.id = claimed and b.id = caller
        and nullif(btrim(a.claude_session_id), '') is not null
        and lower(btrim(a.claude_session_id)) <> 'default') $$;

-- entry_current expands e.* when it's created, so it's rebuilt to carry policy_version. As in R48: it runs as whoever reads it.
create or replace view memory.entry_current with (security_invoker = true) as select e.* from memory.entry e
  where not exists (select 1 from memory.link l where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes');
