-- Access groups: who among the person's agents may read a note or a quest.
--
-- A note or quest is open to every one of the person's agents, as before, while its readers is null. Otherwise readers names
-- an access group, or is '@author' (only the agent that wrote it). The function enforces it on every read: an agent reads a
-- restricted item when it wrote it or is in the group, and the owner's console reads everything. A readers value naming a
-- group that no longer exists lets no agent but the author read the item.
--
-- A group's members are selector strings (agent:<name>, type:<type>, harness:<harness>, device:<id>, prefix:<name prefix>)
-- matched against the registered agent. decided_by says whether an agent proposed the group or the person confirmed it, and
-- topic_tags lets one answer of the person's settle the next note on the same topic without asking again.
--
-- Additive: the function before this one ignores the new columns and table. Idempotent: safe to rerun.
set search_path = memory, extensions, public;

create table if not exists memory.access_group (
  owner_id uuid not null default memory.owner_default(),
  name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  members jsonb not null default '[]' check (jsonb_typeof(members) = 'array' and jsonb_array_length(members) <= 50),
  decided_by text not null default 'proposed' check (decided_by in ('proposed', 'human')),
  topic_tags text[] not null default '{}' check (cardinality(topic_tags) <= 8),
  reason text check (char_length(reason) <= 500),
  created_by text not null check (char_length(created_by) between 1 and 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, name));

-- Owned like every table an owner's agents write (R48): forced row-level security, one policy for the tenant and console roles.
alter table memory.access_group enable row level security;
alter table memory.access_group force row level security;
drop policy if exists tenant on memory.access_group;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'memory_console') then
    execute 'create policy tenant on memory.access_group for all to memory_tenant, memory_console '
      'using (owner_id = (select memory.tenant())) with check (owner_id = (select memory.tenant()))';
    execute 'grant select, insert, update, delete on memory.access_group to memory_console';
  else
    execute 'create policy tenant on memory.access_group for all to memory_tenant '
      'using (owner_id = (select memory.tenant())) with check (owner_id = (select memory.tenant()))';
  end if;
end $$;
grant select, insert, update, delete on memory.access_group to memory_tenant;

alter table memory.entry add column if not exists readers text
  check (readers is null or readers = '@author' or readers ~ '^[a-z0-9][a-z0-9-]{0,39}$');
alter table memory.quest add column if not exists readers text
  check (readers is null or readers = '@author' or readers ~ '^[a-z0-9][a-z0-9-]{0,39}$');
-- Every agent read asks which restricted items it may see; restricted items are few, so these stay small.
create index if not exists entry_readers on memory.entry (owner_id, readers) where readers is not null;
create index if not exists quest_readers on memory.quest (owner_id, readers) where readers is not null;

-- entry_current expands e.* when it's created, so it's rebuilt to carry readers. As in R48: it runs as whoever reads it.
create or replace view memory.entry_current with (security_invoker = true) as select e.* from memory.entry e
  where not exists (select 1 from memory.link l where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes');
