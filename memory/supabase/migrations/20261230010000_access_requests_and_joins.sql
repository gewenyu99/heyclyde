-- Asking for access. An agent can ask the person for notes it can't read (access_request), and for computers or apps to be added to an
-- access group the person confirmed (access_group_join_request). Both only wait: no query that decides who reads anything looks at these
-- tables. The person's yes writes to entry_grant or access_group, the same places as before, and can be taken back.
--
--   access_hint                what a search found that its caller can't read, under a random ref that lasts minutes. The caller gets the
--                              ref and never what it names.
--   access_hint_probe          how often that was looked for today, for each computer or app.
--   access_request             one ask for up to 20 notes, each with the version of who could read it then, and when a chat was sent its title.
--   access_denial              the notes the person said no to, by credential. An agent names itself, so its name isn't part of the key.
--   access_group_join_request  one ask to add members to a confirmed group.
--   account_access_setting     whether the person lets chats ask them: a search says that something locked matches, and a yes can be given in the
--                              chat itself. No row, and every row until they say so, means no.
--
-- entry_grant.access_request_id  the request whose yes opened the note. A grant the person gave another way has none. Taking the yes back removes
--                                every grant with its request, and a note that replaces another gets none of them.
--
-- A request is answered in one of two ways, and its row says which (decision_source). Signed in, the person answers anything. In the chat,
-- only when they turned that on, and only about one note.
--
-- Additive and idempotent: safe to rerun, and the function before this one never looks at these tables.
set lock_timeout = '5s';
set search_path = memory, extensions, public;

create table if not exists memory.access_hint (
  owner_id uuid not null default memory.owner_default(),
  ref uuid not null default gen_random_uuid(),
  credential text not null check (credential ~ '^principal:.{1,200}$'),
  entry_ids jsonb not null check (jsonb_typeof(entry_ids) = 'array' and jsonb_array_length(entry_ids) between 1 and 20),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 minutes',
  primary key (owner_id, ref));
create index if not exists access_hint_recent on memory.access_hint (owner_id, credential, created_at desc);

create table if not exists memory.access_hint_probe (
  owner_id uuid not null default memory.owner_default(),
  credential text not null check (credential ~ '^principal:.{1,200}$'),
  probes int not null default 1,
  started_at timestamptz not null default now(),
  primary key (owner_id, credential));

create table if not exists memory.access_request (
  owner_id uuid not null default memory.owner_default(),
  id uuid not null default gen_random_uuid(),
  credential text not null check (credential ~ '^principal:.{1,200}$'),
  agent_name text not null check (char_length(agent_name) between 1 and 64),
  -- [{"id": a note's id, "version": its policy_version when the agent asked}]. Erasing a note takes it out, so a list can end up empty.
  entry_ids jsonb not null check (jsonb_typeof(entry_ids) = 'array' and jsonb_array_length(entry_ids) <= 20),
  reason text not null check (char_length(reason) between 1 and 500),
  state text not null default 'waiting' check (state in ('waiting', 'yes', 'no', 'expired', 'taken_back')),
  version bigint not null default 1,
  -- The notes this request's yes opened that are open by a yes now. Two yeses can cover one note, which has one grant. Taking either back closes
  -- it, and takes it off the other's list.
  granted jsonb not null default '[]' check (jsonb_typeof(granted) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  decided_at timestamptz,
  decision_source text check (decision_source in ('owner_signed', 'in_chat_elicit', 'card')),
  -- When the title of its note first went out to be shown in a chat, whether or not anyone answered.
  title_shown_at timestamptz,
  expires_at timestamptz not null default now() + interval '24 hours',
  primary key (owner_id, id));
create index if not exists access_request_open on memory.access_request (owner_id, credential) where state = 'waiting';
create index if not exists access_request_recent on memory.access_request (owner_id, updated_at desc);

-- A grant goes with its request. Null, as every row from before has it, is the person's own.
alter table memory.entry_grant add column if not exists access_request_id uuid;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'entry_grant_request' and connamespace = 'memory'::regnamespace) then
    alter table memory.entry_grant add constraint entry_grant_request foreign key (owner_id, access_request_id)
      references memory.access_request (owner_id, id) on delete cascade;
  end if;
end $$;
create index if not exists entry_grant_request on memory.entry_grant (owner_id, access_request_id) where access_request_id is not null;

create table if not exists memory.access_denial (
  owner_id uuid not null default memory.owner_default(),
  credential text not null check (credential ~ '^principal:.{1,200}$'),
  entry_id text not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, credential, entry_id));

create table if not exists memory.access_group_join_request (
  owner_id uuid not null default memory.owner_default(),
  id uuid not null default gen_random_uuid(),
  group_id uuid not null,
  -- Selectors, sorted and without repeats, so the same ask is the same value.
  members jsonb not null check (jsonb_typeof(members) = 'array' and jsonb_array_length(members) between 1 and 50),
  reason text not null check (char_length(reason) between 1 and 500),
  state text not null default 'pending' check (state in ('pending', 'approved', 'rejected', 'canceled')),
  version bigint not null default 1,
  created_by text not null check (char_length(created_by) between 1 and 64),
  created_principal text not null check (char_length(created_principal) between 1 and 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  decided_at timestamptz,
  expires_at timestamptz not null default now() + interval '14 days',
  primary key (owner_id, id),
  foreign key (owner_id, group_id) references memory.access_group (owner_id, id) on delete cascade);
create unique index if not exists access_group_join_request_open
  on memory.access_group_join_request (owner_id, group_id, created_by, created_principal) where state = 'pending';
create index if not exists access_group_join_request_recent on memory.access_group_join_request (owner_id, created_at desc);

create table if not exists memory.account_access_setting (
  owner_id uuid not null default memory.owner_default() primary key,
  in_chat_yes_enabled boolean not null default false,
  updated_at timestamptz not null default now());

create or replace function memory.account_access_setting_guard() returns trigger language plpgsql as $$
begin
  if current_user = 'memory_tenant' and coalesce(current_setting('memory.decided_by', true), '') <> 'owner' then
    raise exception 'only the owner changes how access may be answered' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists account_access_setting_guard on memory.account_access_setting;
create trigger account_access_setting_guard before insert or update on memory.account_access_setting
  for each row execute function memory.account_access_setting_guard();

/* Whether this transaction may record an answer given in the chat: it says it is one, and the owner has that turned on. */
create or replace function memory.answers_in_chat(owner uuid) returns boolean language sql stable as $$
  select coalesce(current_setting('memory.decided_by', true), '') = 'in_chat'
    and coalesce((select s.in_chat_yes_enabled from memory.account_access_setting s where s.owner_id = owner), false) $$;

/* The function's own role answers a request only on the owner's route, which says so for that one transaction (memory.decided_by, as
   access_group_guard has it). What was asked for never changes afterwards, and every change raises the version. Erasing and restoring
   run as postgres, which this leaves alone. */
create or replace function memory.access_request_guard() returns trigger language plpgsql as $$
declare owner_said boolean := coalesce(current_setting('memory.decided_by', true), '') = 'owner';
begin
  if current_user <> 'memory_tenant' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.state <> 'waiting' or new.version <> 1 or new.decided_at is not null or new.decision_source is not null or new.granted <> '[]'::jsonb
        or new.title_shown_at is not null then
      raise exception 'a request for access starts out waiting' using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.owner_id, new.id, new.credential, new.agent_name, new.entry_ids, new.reason, new.created_at, new.expires_at)
      is distinct from (old.owner_id, old.id, old.credential, old.agent_name, old.entry_ids, old.reason, old.created_at, old.expires_at) then
    raise exception 'a request for access keeps what it asked for' using errcode = '23514';
  end if;
  if new.title_shown_at is distinct from old.title_shown_at then
    -- Written down once, by itself, before the title goes out.
    if old.title_shown_at is not null or old.state <> 'waiting' or (new.state, new.version, new.granted, new.decided_at, new.decision_source)
        is distinct from (old.state, old.version, old.granted, old.decided_at, old.decision_source) then
      raise exception 'when a title was shown is written down once' using errcode = '23514';
    end if;
    return new;
  end if;
  if old.state = 'waiting' and new.state = 'expired' and old.expires_at <= now() then
    null;
  elsif owner_said and old.state = 'yes' and new.state = 'yes' and old.granted @> new.granted and new.granted <> '[]'::jsonb
      and (new.decided_at, new.decision_source) is not distinct from (old.decided_at, old.decision_source) then
    -- Another yes for some of its notes was taken back, and the rest stays open.
    null;
  elsif not owner_said and not (memory.answers_in_chat(old.owner_id) and old.state = 'waiting' and old.expires_at > now()
      and jsonb_array_length(old.entry_ids) = 1 and new.decision_source = 'in_chat_elicit') then
    raise exception 'only the owner answers a request for access' using errcode = '42501';
  elsif owner_said and new.state <> 'taken_back' and new.decision_source is not distinct from 'in_chat_elicit' then
    raise exception 'an answer given signed in isn''t one given in the chat' using errcode = '23514';
  elsif not ((old.state = 'waiting' and new.state in ('yes', 'no')) or (old.state = 'no' and new.state = 'yes') or (old.state = 'yes' and new.state = 'taken_back')) then
    raise exception 'a request for access can''t go from % to %', old.state, new.state using errcode = '23514';
  end if;
  new.version := old.version + 1;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists access_request_guard on memory.access_request;
create trigger access_request_guard before insert or update on memory.access_request for each row execute function memory.access_request_guard();

/* A no is the owner's word too, and so is forgetting one, unless the note itself is gone. */
create or replace function memory.access_denial_guard() returns trigger language plpgsql as $$
begin
  if current_user = 'memory_tenant' and coalesce(current_setting('memory.decided_by', true), '') <> 'owner'
      and not (tg_op = 'INSERT' and memory.answers_in_chat(new.owner_id))
      and not (tg_op = 'DELETE' and not exists (select 1 from memory.entry_access_policy p where p.owner_id = old.owner_id and p.entry_id = old.entry_id)) then
    raise exception 'only the owner says no to a request for access, or takes that back' using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists access_denial_guard on memory.access_denial;
create trigger access_denial_guard before insert or update or delete on memory.access_denial for each row execute function memory.access_denial_guard();

create or replace function memory.access_group_join_request_guard() returns trigger language plpgsql as $$
begin
  if current_user <> 'memory_tenant' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.state <> 'pending' or new.version <> 1 or new.decided_at is not null then
      raise exception 'a request to join a group starts out pending' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.state <> 'pending' then
    raise exception 'this request to join a group was answered' using errcode = '23514';
  end if;
  if (new.owner_id, new.id, new.group_id, new.created_by, new.created_principal, new.created_at)
      is distinct from (old.owner_id, old.id, old.group_id, old.created_by, old.created_principal, old.created_at) then
    raise exception 'a request to join a group keeps its group and who asked' using errcode = '23514';
  end if;
  if new.state <> 'pending' and coalesce(current_setting('memory.decided_by', true), '') <> 'owner'
      and not (new.state = 'canceled' and old.expires_at <= now()) then
    raise exception 'only the owner answers a request to join a group' using errcode = '42501';
  end if;
  new.version := old.version + 1;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists access_group_join_request_guard on memory.access_group_join_request;
create trigger access_group_join_request_guard before insert or update on memory.access_group_join_request
  for each row execute function memory.access_group_join_request_guard();

-- Owned like every table an owner's agents write (R48): forced row-level security, one policy for the tenant and console roles. An answered
-- request stays, so only the deletion of the account, which runs as postgres, removes one.
do $$
declare
  t text;
  roles text := case when exists (select 1 from pg_roles where rolname = 'memory_console') then 'memory_tenant, memory_console' else 'memory_tenant' end;
begin
  foreach t in array array['access_hint', 'access_hint_probe', 'access_request', 'access_denial', 'access_group_join_request', 'account_access_setting'] loop
    execute format('alter table memory.%I enable row level security', t);
    execute format('alter table memory.%I force row level security', t);
    execute format('drop policy if exists tenant on memory.%I', t);
    execute format('create policy tenant on memory.%I for all to %s using (owner_id = (select memory.tenant())) '
      'with check (owner_id = (select memory.tenant()))', t, roles);
    -- A project's default privileges may already have given more.
    execute format('revoke all on memory.%I from %s', t, roles);
    execute format('grant select, insert%s on memory.%I to %s', case t when 'access_hint' then ', delete' when 'access_denial' then ', delete' else ', update' end, t, roles);
  end loop;
end $$;
