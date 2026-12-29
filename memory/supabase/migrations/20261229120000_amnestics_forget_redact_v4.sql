-- amnestics, forget and redact (v4): three ways to take words or notes away from agents.
--
--   amnestics  masks literal words in what agents read. memory.entry and memory.blob never change, so /me/export stays as it was.
--   forget     hides a note and every note it replaced, until the owner restores them.
--   redact     removes words, or whole notes, for good: live rows, cold batches, files, masks, logs and exports.
--
-- Give up on a lock after 5 seconds rather than make every request queue behind this one (R94).
set lock_timeout = '5s';
set search_path = memory, extensions, public;

-- None of the tables below references memory.entry. A note leaves that table for cold storage every day, and a cascade would drop its
-- mask or its hide with it, which would show agents what was taken from them.

-- ---------------------------------------------------------------- tables
create table if not exists memory.amnestic_mask (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default memory.owner_default(),
  entry_id text not null,
  fields text[] not null check (cardinality(fields) between 1 and 5
    and fields <@ array['title', 'body', 'evidence', 'project_slug', 'artifacts']),
  spans jsonb not null check (jsonb_typeof(spans) = 'array' and jsonb_array_length(spans) between 1 and 20),
  -- One fixed replacement. Words an agent could choose here would reach every other agent as part of the note.
  replacement text not null default '[redacted]' check (replacement = '[redacted]'),
  applied_by text not null check (char_length(applied_by) between 1 and 200),
  reason_code text check (reason_code ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  created_at timestamptz not null default now(),
  -- When a redact last went over this mask's own strings. A restore drops a mask from before that (redact-sweep.ts).
  checked_at timestamptz,
  reverted_at timestamptz,
  reverted_by text);
create index if not exists amnestic_mask_active on memory.amnestic_mask (owner_id, entry_id) where reverted_at is null;
create index if not exists amnestic_mask_entry on memory.amnestic_mask (owner_id, entry_id);
create index if not exists amnestic_mask_recent on memory.amnestic_mask (owner_id, created_at);

-- What agents read in place of a masked note's text, and of every note in a masked project (its title is in their search text).
create sequence if not exists memory.mask_version_seq;
create table if not exists memory.entry_agent_view (
  owner_id uuid not null default memory.owner_default(),
  entry_id text not null,
  masked_title text,
  masked_body text,
  masked_evidence text,
  masked_project_slug text,
  masked_search_text text,
  masked_tsv_en tsvector generated always as (to_tsvector('english'::regconfig, coalesce(masked_search_text, ''))) stored,
  -- From a sequence, so a mask that is reverted and applied again never repeats a version an embedding was made under.
  mask_version bigint not null default nextval('memory.mask_version_seq'),
  updated_at timestamptz not null default now(),
  primary key (owner_id, entry_id));
create index if not exists entry_agent_view_tsv_en on memory.entry_agent_view using gin (masked_tsv_en);
create index if not exists entry_agent_view_search_zh on memory.entry_agent_view using pgroonga (masked_search_text)
  with (tokenizer = 'TokenBigram', normalizers = 'NormalizerNFKC150');

-- A masked copy of each text file a mask changes. 'pending' is a file still to be masked: agents get nothing until it is.
create table if not exists memory.entry_agent_blob (
  owner_id uuid not null default memory.owner_default(),
  entry_id text not null,
  name text not null,
  original_sha256 text not null,
  masked_sha256 text,
  masked_size integer,
  media_type text not null,
  stored text not null default 'db' check (stored in ('db', 'storage', 'pending')),
  content bytea,
  updated_at timestamptz not null default now(),
  primary key (owner_id, entry_id, name),
  check (stored = 'pending' or (masked_sha256 is not null and masked_size is not null)),
  check ((stored = 'db') = (content is not null)));
create index if not exists entry_agent_blob_original on memory.entry_agent_blob (owner_id, original_sha256);
create index if not exists entry_agent_blob_masked on memory.entry_agent_blob (owner_id, masked_sha256);

create table if not exists memory.forgotten_entry (
  id bigserial primary key,
  owner_id uuid not null default memory.owner_default(),
  forget_group_id uuid not null,
  entry_id text not null,
  actor text not null,
  reason_code text check (reason_code ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  forgotten_at timestamptz not null default now(),
  restored_at timestamptz);
create unique index if not exists forgotten_entry_active on memory.forgotten_entry (owner_id, entry_id) where restored_at is null;
create index if not exists forgotten_entry_group on memory.forgotten_entry (owner_id, forget_group_id);

-- What a permanent redact leaves behind: hashes only. 'entry' keeps a note from coming back, from an agent or from a backup.
-- 'spans' holds the hash of the scrubbed text, so a backup from before the scrub is told apart. A scrubbed file's row is
-- keyed by sha256('blob:' || its sha256).
create table if not exists memory.redact_tombstone (
  owner_id uuid not null default memory.owner_default(),
  id_sha256 text not null check (id_sha256 ~ '^[0-9a-f]{64}$'),
  mode text not null check (mode in ('entry', 'spans')),
  expected_content_sha256 text check (expected_content_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  primary key (owner_id, id_sha256, mode));

create table if not exists memory.cleanup_request (
  request_id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default memory.owner_default(),
  kind text not null default 'forget' check (kind = 'forget'),
  state text not null default 'pending_confirmation' check (state in ('pending_confirmation', 'confirmed', 'canceled')),
  chain_hash text not null,
  target_ids_temp text[],
  entry_count integer not null default 0,
  reason_code text check (reason_code ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  requested_by text not null,
  confirmed_by text,
  expires_at timestamptz not null default now() + interval '24 hours',
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  check (state = 'pending_confirmation' or target_ids_temp is null));
create index if not exists cleanup_request_state on memory.cleanup_request (owner_id, state, expires_at);

create table if not exists memory.redact_job (
  job_id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default memory.owner_default(),
  mode text not null check (mode in ('spans', 'entry')),
  state text not null default 'pending_confirmation'
    check (state in ('pending_confirmation', 'confirmed', 'running', 'needs_attention', 'completed', 'canceled')),
  chain_hash text not null,
  fields text[] not null default '{}',
  -- What the job works on. Gone the moment it ends.
  target_ids_temp text[],
  spans_temp jsonb,
  candidate_blob_shas_temp text[],
  -- Where a sweep picks up, and what it found. Neither ever holds a note's words or id.
  batch_cursor jsonb,
  failed_batches jsonb not null default '[]',
  counts jsonb not null default '{}',
  attempts integer not null default 0,
  last_error text,
  lease_until timestamptz,
  step_version integer not null default 1,
  reason_code text check (reason_code ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  requested_by text not null,
  confirmed_by text,
  confirmed_at timestamptz,
  expires_at timestamptz not null default now() + interval '24 hours',
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  check (state not in ('completed', 'canceled')
    or (target_ids_temp is null and spans_temp is null and candidate_blob_shas_temp is null)));
create unique index if not exists redact_job_active on memory.redact_job (owner_id, chain_hash) where state in ('confirmed', 'running');
create index if not exists redact_job_state on memory.redact_job (owner_id, state, expires_at);

-- A cold note after its scrub, read in place of the one still in its batch until the batch is rewritten.
create table if not exists memory.cold_redact_overlay (
  owner_id uuid not null default memory.owner_default(),
  entry_id text not null,
  scrubbed_record jsonb not null,
  -- The batches it stands in for, the ones there were at the confirm. A note archived after that is newer than this copy.
  batches text[] not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (owner_id, entry_id));

create table if not exists memory.pending_storage_delete (
  id bigserial primary key,
  owner_id uuid not null default memory.owner_default(),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bucket_which text not null default 'final' check (bucket_which in ('final', 'incoming')),
  attempts integer not null default 0,
  last_error text,
  -- Set while a drain is deleting the file, so a write of the same bytes waits for it instead of losing them.
  claimed_until timestamptz,
  created_at timestamptz not null default now());
create unique index if not exists pending_storage_delete_file on memory.pending_storage_delete (owner_id, sha256, bucket_which);

create table if not exists memory.owner_cache_epoch (
  owner_id uuid primary key default memory.owner_default(),
  epoch bigint not null default 1,
  updated_at timestamptz not null default now());

-- The mask a note's vector was made under, 0 for none. Search skips a vector whose mask has changed since.
alter table memory.entry_embedding add column if not exists mask_version bigint not null default 0;

-- ---------------------------------------------------------------- who may touch them
-- Owned like every table an owner's agents write (R48): forced row-level security, one policy for the tenant and console roles.
do $$
declare
  t text;
  roles text := 'memory_tenant';
begin
  if exists (select 1 from pg_roles where rolname = 'memory_console') then
    roles := 'memory_tenant, memory_console';
  end if;
  foreach t in array array['amnestic_mask', 'entry_agent_view', 'entry_agent_blob', 'forgotten_entry', 'redact_tombstone',
    'cleanup_request', 'redact_job', 'cold_redact_overlay', 'pending_storage_delete', 'owner_cache_epoch'] loop
    execute format('alter table memory.%I enable row level security', t);
    execute format('alter table memory.%I force row level security', t);
    execute format('drop policy if exists tenant on memory.%I', t);
    execute format('create policy tenant on memory.%I for all to %s using (owner_id = (select memory.tenant())) '
      'with check (owner_id = (select memory.tenant()))', t, roles);
    execute format('grant select, insert, update, delete on memory.%I to %s', t, roles);
  end loop;
  execute format('grant usage, select on sequence memory.mask_version_seq, memory.forgotten_entry_id_seq, '
    'memory.pending_storage_delete_id_seq to %s', roles);
end $$;

-- A request adds to the audit and never rewrites it. Only the redact sweep, as postgres, takes erased words out of it.
revoke update, delete on memory.admin_audit from memory_tenant;

-- ---------------------------------------------------------------- masking
/* Where any of these literal strings occur in t, overlaps and neighbours joined. A match that runs into what is hidden already counts
   for nothing. */
create or replace function memory.mask_hits(t text, spans text[], hidden int4multirange default '{}') returns int4multirange language plpgsql immutable as $$
declare hits int4multirange := '{}'; s text; at integer; p integer;
begin
  if t is null or t = '' or spans is null then return hits; end if;
  foreach s in array spans loop
    continue when s is null or s = '' or strpos(t, s) = 0;
    at := 1;
    loop
      p := strpos(substr(t, at), s);
      exit when p = 0;
      p := at + p - 1;
      if not int4range(p, p + char_length(s)) && hidden then
        hits := hits + int4multirange(int4range(p, p + char_length(s)));
      end if;
      at := p + 1;
    end loop;
  end loop;
  -- A body cut short ends in "…". A span the cut went through still shows its first characters there.
  if right(t, 1) = '…' then
    foreach s in array spans loop
      for k in reverse least(char_length(s), char_length(t)) - 1 .. 2 loop
        if right(left(t, -1), k) = left(s, k) then
          if not int4range(char_length(t) - k, char_length(t)) && hidden then
            hits := hits + int4multirange(int4range(char_length(t) - k, char_length(t)));
          end if;
          exit;
        end if;
      end loop;
    end loop;
  end if;
  return hits;
end $$;

/* t with the masks on it, oldest first. An agent's mask only takes what the masks before it left to see: were it matched against the raw
   text, a string that runs into a hidden word would move that word's edge, and agents could spell the word out guess by guess. The
   owner's masks ("all") take every match. masks.ts has the same rule. */
create or replace function memory.mask_layers(t text, layers jsonb) returns text language plpgsql immutable as $$
declare hits int4multirange := '{}'; l jsonb; r int4range; out text := ''; last integer := 1;
begin
  if t is null or t = '' or layers is null then return t; end if;
  for l in select value from jsonb_array_elements(layers) loop
    hits := hits + memory.mask_hits(t, array(select jsonb_array_elements_text(l->'spans')), case when (l->>'all')::boolean then '{}' else hits end);
  end loop;
  if isempty(hits) then return t; end if;
  for r in select unnest(hits) loop
    out := out || substr(t, last, lower(r) - last) || '[redacted]';
    last := upper(r);
  end loop;
  return out || substr(t, last);
end $$;

/* A note's words as one hash: what a scrub leaves behind to tell its own text from an older backup's. masks.ts has the same rule. */
create or replace function memory.entry_content_sha256(title text, body text, evidence text, project_slug text) returns text
  language sql immutable as $$
  select encode(sha256(convert_to(coalesce(title, '') || chr(31) || coalesce(body, '') || chr(31) || coalesce(evidence, '')
    || chr(31) || coalesce(project_slug, ''), 'UTF8')), 'hex')
$$;

/* The active masks on one field of a note, oldest first, for mask_layers. What one call masked is one layer. */
create or replace function memory.active_masks(o uuid, e text, field text) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object('spans', l.spans, 'all', l.own, 'by', l.by) order by l.created_at, l.own, l.by), '[]') from (
    select m.created_at, m.applied_by = 'owner' as own, split_part(m.applied_by, '|', 1) as by, jsonb_agg(distinct s.v order by s.v) as spans
    from memory.amnestic_mask m cross join lateral jsonb_array_elements_text(m.spans) s(v)
    where m.owner_id = o and m.entry_id = e and m.reverted_at is null and field = any(m.fields)
    group by 1, 2, 3) l
$$;

/* Makes one live note's agent view again from its raw row and the active masks on it and on its project. No mask, no view. */
create or replace function memory.refresh_agent_view(o uuid, e_id text) returns void language plpgsql as $$
declare e record; m_title text; m_body text; m_evidence text; m_slug text; m_project text; m_search text; same boolean;
begin
  select id, title, body, evidence, project, project_slug, search_text into e from memory.entry where owner_id = o and id = e_id;
  if not found or not exists (select 1 from memory.amnestic_mask m
      where m.owner_id = o and m.reverted_at is null and (m.entry_id = e.id or m.entry_id = e.project)) then
    delete from memory.entry_agent_view where owner_id = o and entry_id = e_id;
    return;
  end if;
  m_title := memory.mask_layers(e.title, memory.active_masks(o, e.id, 'title'));
  m_body := memory.mask_layers(e.body, memory.active_masks(o, e.id, 'body'));
  m_evidence := memory.mask_layers(e.evidence, memory.active_masks(o, e.id, 'evidence'));
  m_slug := memory.mask_layers(e.project_slug, memory.active_masks(o, e.id, 'project_slug')
    || case when e.project is null or e.project = e.id then '[]'::jsonb else memory.active_masks(o, e.project, 'project_slug') end);
  -- The project's title, as entry_search_text() adds it, but masked.
  if e.project is not null and e.project <> e.id then
    select memory.mask_layers(x.title, memory.active_masks(o, x.id, 'title')) into m_project
      from memory.entry x where x.owner_id = o and x.id = e.project;
  end if;
  m_search := concat_ws(' ', m_title, m_body, m_evidence, m_project);
  -- Version 0 is the raw text's. A mask that leaves everything a vector is made of as it was, like one on a project's slug, keeps the vector.
  same := (m_title, m_body, m_evidence, m_search) is not distinct from (e.title, e.body, e.evidence, e.search_text);
  insert into memory.entry_agent_view as v (owner_id, entry_id, masked_title, masked_body, masked_evidence, masked_project_slug, masked_search_text, mask_version)
    values (o, e.id, m_title, m_body, m_evidence, m_slug, m_search, case when same then 0 else nextval('memory.mask_version_seq') end)
  on conflict (owner_id, entry_id) do update set masked_title = excluded.masked_title, masked_body = excluded.masked_body,
      masked_evidence = excluded.masked_evidence, masked_project_slug = excluded.masked_project_slug,
      masked_search_text = excluded.masked_search_text, mask_version = excluded.mask_version, updated_at = now()
    where (v.masked_title, v.masked_body, v.masked_evidence, v.masked_project_slug, v.masked_search_text)
      is distinct from (excluded.masked_title, excluded.masked_body, excluded.masked_evidence, excluded.masked_project_slug, excluded.masked_search_text);
end $$;

/* One lock per note, held to the end of the transaction. A write of a member takes its project's shared, and a mask of the project takes
   it whole, so neither can miss the other. */
create or replace function memory.entry_lock_key(o uuid, e text) returns bigint language sql immutable as $$
  select hashtextextended(o::text || ':' || e, 0)
$$;

/* Every insert or edit of a note makes its agent view in the same transaction, whoever writes it. */
create or replace function memory.entry_agent_sync() returns trigger language plpgsql as $$
begin
  if new.project is not null and new.project <> new.id then
    perform pg_advisory_xact_lock_shared(memory.entry_lock_key(new.owner_id, new.project));
  end if;
  perform memory.refresh_agent_view(new.owner_id, new.id);
  -- An edit after a scrub is the note's text now, so a backup of it is not an old one.
  if tg_op = 'UPDATE' then
    update memory.redact_tombstone t set expected_content_sha256 = memory.entry_content_sha256(new.title, new.body, new.evidence, new.project_slug)
      where t.owner_id = new.owner_id and t.mode = 'spans' and t.id_sha256 = encode(sha256(convert_to(new.id, 'UTF8')), 'hex');
  end if;
  return null;
end $$;
drop trigger if exists entry_agent_sync on memory.entry;
create trigger entry_agent_sync after insert or update of title, body, evidence, project, project_slug, search_text on memory.entry
  for each row execute function memory.entry_agent_sync();

/* A note erased for good can't be written again, by a resend or by a restore. */
create or replace function memory.entry_tombstone() returns trigger language plpgsql as $$
begin
  if exists (select 1 from memory.redact_tombstone t where t.owner_id = new.owner_id and t.mode = 'entry'
      and t.id_sha256 = encode(sha256(convert_to(new.id, 'UTF8')), 'hex')) then
    raise exception 'This note cannot be saved.' using errcode = 'P0410';
  end if;
  return new;
end $$;
drop trigger if exists entry_tombstone on memory.entry;
create trigger entry_tombstone before insert on memory.entry for each row execute function memory.entry_tombstone();

/* 20261229000000's guard of access groups, with one more thing let through: the sweep of a redact takes its words out of a reason, of a
   deleted group too. Only as postgres, only in a transaction that says so, and only when nothing but the reason changes, the version
   included. Nothing else says so, and memory_tenant, which every agent's and owner's request runs as, gains nothing by saying it. */
create or replace function memory.access_group_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and current_user = 'postgres' and coalesce(current_setting('memory.redact_scrub', true), '') = 'on'
      and to_jsonb(new) - 'reason' is not distinct from to_jsonb(old) - 'reason' then
    return new;
  end if;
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

/* The nightly reseed puts the store reviewers' sample notes back whatever was done to them (R55), so what these tools left on that one
   account goes first: a sample note erased for good would otherwise stop the reseed. */
create or replace function memory.clear_reviewer_cleanup() returns void language plpgsql security definer set search_path = memory, pg_temp as $$
declare o uuid := nullif((select value from memory.setting where name = 'reviewer_owner_id'), '')::uuid; t text;
begin
  if o is null then return; end if;
  foreach t in array array['amnestic_mask', 'entry_agent_view', 'entry_agent_blob', 'forgotten_entry', 'redact_tombstone', 'cleanup_request',
    'redact_job', 'cold_redact_overlay'] loop
    execute format('delete from memory.%I where owner_id = $1', t) using o;
  end loop;
end $$;
revoke execute on function memory.clear_reviewer_cleanup() from public;
select cron.unschedule('memory-reviewer-reseed') where exists (select 1 from cron.job where jobname = 'memory-reviewer-reseed');
select cron.schedule('memory-reviewer-reseed', '23 6 * * *', $$select memory.clear_reviewer_cleanup(); select memory.reseed_reviewer()$$);

-- ---------------------------------------------------------------- what agents read
/* memory.entry as an agent may see it: masked text in place of the raw, and nothing that is forgotten or erased. Every agent read goes
   through this view. Two halves rather than a coalesce, so each keyword index still serves its half. A note with an active mask and no
   view row yet (a restore under way) is left out rather than shown raw. access_project is the raw project, last of the columns: a mask
   changes what agents are shown, never what they may read (permissions.ts). It is for those rules alone and goes in no answer. */
do $$
declare
  cols text;
  masked text;
  visible text := 'not exists (select 1 from memory.forgotten_entry f where f.owner_id = e.owner_id and f.entry_id = e.id and f.restored_at is null) '
    'and not exists (select 1 from memory.redact_tombstone t where t.owner_id = e.owner_id and t.mode = ''entry'' '
    'and t.id_sha256 = encode(sha256(convert_to(e.id, ''UTF8'')), ''hex''))';
begin
  select string_agg(format('e.%I', attname), ', ' order by attnum),
    string_agg(case attname
      when 'title' then 'v.masked_title as title'
      when 'body' then 'v.masked_body as body'
      when 'evidence' then 'v.masked_evidence as evidence'
      when 'project_slug' then 'v.masked_project_slug as project_slug'
      when 'search_text' then 'v.masked_search_text as search_text'
      when 'tsv_en' then 'v.masked_tsv_en as tsv_en'
      -- Hashes of the raw words would let a guess be checked.
      when 'evidence_sha256' then 'case when v.masked_evidence is not distinct from e.evidence then e.evidence_sha256 end as evidence_sha256'
      when 'payload_sha256' then 'null::text as payload_sha256'
      else format('e.%I', attname) end, ', ' order by attnum)
  into cols, masked
  from pg_attribute where attrelid = 'memory.entry'::regclass and attnum > 0 and not attisdropped;

  execute format('create or replace view memory.entry_agent_live with (security_invoker = true) as
    select %s, e.project_slug as access_project from memory.entry e
      where not exists (select 1 from memory.entry_agent_view v where v.owner_id = e.owner_id and v.entry_id = e.id)
        and not exists (select 1 from memory.amnestic_mask m where m.owner_id = e.owner_id and m.entry_id = e.id and m.reverted_at is null)
        and not exists (select 1 from memory.amnestic_mask m where m.owner_id = e.owner_id and m.entry_id = e.project and m.reverted_at is null)
        and %s
    union all
    select %s, e.project_slug from memory.entry e join memory.entry_agent_view v on v.owner_id = e.owner_id and v.entry_id = e.id
      where %s', cols, visible, masked, visible);
  grant select on memory.entry_agent_live to memory_tenant;
  if exists (select 1 from pg_roles where rolname = 'memory_console') then
    grant select on memory.entry_agent_live to memory_console;
  end if;
end $$;

-- The ones nothing replaced. Search reads entry_agent_current, for the raw project in it. entry_current keeps the columns it always had, since
-- the migrations that made it may run again.
create or replace view memory.entry_agent_current with (security_invoker = true) as select e.* from memory.entry_agent_live e
  where not exists (select 1 from memory.link l where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes');
do $$
declare cols text;
begin
  select string_agg(format('e.%I', attname), ', ' order by attnum) into cols
    from pg_attribute where attrelid = 'memory.entry'::regclass and attnum > 0 and not attisdropped;
  execute format('create or replace view memory.entry_current with (security_invoker = true) as select %s from memory.entry_agent_current e', cols);
  grant select on memory.entry_agent_current to memory_tenant;
  if exists (select 1 from pg_roles where rolname = 'memory_console') then
    grant select on memory.entry_agent_current to memory_console;
  end if;
end $$;

-- ---------------------------------------------------------------- the sweep
-- Every 5 minutes pg_cron asks the function to carry on with confirmed redacts, delete files nothing uses and drop requests nobody
-- confirmed in a day (cleanup.ts, /redact/sweep). It carries the cron secret from Vault.
select cron.unschedule('memory-redact-sweep') where exists (select 1 from cron.job where jobname = 'memory-redact-sweep');
select cron.schedule('memory-redact-sweep', '*/5 * * * *', $$
  select net.http_post(
    url := 'https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory/redact/sweep',
    headers := jsonb_build_object('Authorization',
      'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 60000)
$$);
