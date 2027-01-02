set lock_timeout = '5s';
set search_path = memory, extensions, public;

alter table memory.plan add column if not exists egress_bytes_month bigint check (egress_bytes_month >= 0);
alter table memory.plan add column if not exists max_file_bytes bigint check (max_file_bytes > 0);
alter table memory.plan add column if not exists allow_binary_blobs boolean not null default true;

update memory.plan p set blob_bytes_total = t.total, egress_bytes_month = t.egress, max_file_bytes = 15000000,
    allow_binary_blobs = t.any_file, updated_at = now()
  from (values ('free', 0::bigint, 0::bigint, false), ('starter', 100000000, 1000000000, false),
    ('clyde', 5000000000, 10000000000, true), ('partner', 5000000000, 10000000000, true),
    ('owner', null, null, true)) t (id, total, egress, any_file)
  where p.id = t.id
    and (p.blob_bytes_total, p.egress_bytes_month, p.max_file_bytes, p.allow_binary_blobs)
      is distinct from (t.total, t.egress, 15000000::bigint, t.any_file);

alter table memory.usage drop constraint if exists usage_kind_check;
alter table memory.usage add constraint usage_kind_check
  check (kind in (
    'recalls_month', 'remembers_month', 'openai_tokens_month', 'blob_bytes_total',
    'overage_micro_usd_month', 'overage_reported_micro_usd_month', 'free_pool_micro_usd_month',
    'ai', 'storage_gb_hours', 'egress_bytes', 'egress_bytes_month', 'requests', 'db_bytes', 'hook_bytes_month'
  ));

alter table memory.blob add column if not exists state text not null default 'stored';
alter table memory.blob add column if not exists staging_key text;
alter table memory.blob drop constraint if exists blob_state_check;
alter table memory.blob add constraint blob_state_check
  check (state in ('pending', 'stored', 'missing') and (state = 'pending') = (staging_key is not null));
create index if not exists blob_pending on memory.blob (created_at) where state = 'pending';
create index if not exists blob_owner_size on memory.blob (owner_id, size desc, sha256) include (media_type);

alter table memory.upload add column if not exists upload_id uuid;

alter table memory.pending_storage_delete add column if not exists storage_key text;
alter table memory.pending_storage_delete drop constraint if exists pending_storage_delete_bucket_which_check;
alter table memory.pending_storage_delete add constraint pending_storage_delete_bucket_which_check
  check (bucket_which in ('final', 'incoming') or (bucket_which = 'verified' and storage_key is not null));

create table if not exists memory.message_blob (
  owner_id uuid not null default memory.owner_default(),
  message_id bigint not null,
  name text not null check (char_length(name) between 1 and 200),
  sha256 text not null,
  kind text not null check (kind in ('image', 'video', 'audio', 'document', 'skill', 'artifact', 'data', 'other')),
  created_at timestamptz not null default now(),
  primary key (owner_id, message_id, name),
  foreign key (owner_id, message_id) references memory.message (owner_id, id) on delete cascade,
  foreign key (owner_id, sha256) references memory.blob (owner_id, sha256));
create index if not exists message_blob_sha256 on memory.message_blob (owner_id, sha256);

create table if not exists memory.blob_release (
  id bigserial primary key,
  owner_id uuid not null,
  sha256 text not null,
  created_at timestamptz not null default now());

create table if not exists memory.account_limit_override (
  owner_id uuid primary key,
  blob_bytes_total bigint check (blob_bytes_total >= 0),
  egress_bytes_month bigint check (egress_bytes_month >= 0),
  max_file_bytes bigint check (max_file_bytes between 1 and 500000000),
  allow_binary_blobs boolean,
  unlimited_storage boolean not null default false,
  unlimited_egress boolean not null default false,
  entries_total integer check (entries_total >= 0),
  recalls_month integer check (recalls_month >= 0),
  writes_month integer check (writes_month >= 0),
  ai_tokens_month bigint check (ai_tokens_month >= 0),
  computers_max integer check (computers_max >= 0),
  reason text not null default '' check (char_length(reason) <= 500),
  updated_at timestamptz not null default now());

do $$
declare
  t text;
  roles text := 'memory_tenant';
begin
  if exists (select 1 from pg_roles where rolname = 'memory_console') then
    roles := 'memory_tenant, memory_console';
  end if;
  foreach t in array array['message_blob', 'blob_release', 'account_limit_override'] loop
    execute format('revoke all on memory.%I from public', t);
    execute format('alter table memory.%I enable row level security', t);
    execute format('alter table memory.%I force row level security', t);
    execute format('drop policy if exists tenant on memory.%I', t);
  end loop;
  execute format('create policy tenant on memory.message_blob for all to %s using (owner_id = (select memory.tenant())) '
    'with check (owner_id = (select memory.tenant()))', roles);
  execute format('grant select, insert, update, delete on memory.message_blob to %s', roles);
  foreach t in array array['blob_release', 'account_limit_override'] loop
    execute format('create policy tenant on memory.%I for select to %s using (owner_id = (select memory.tenant()))', t, roles);
    execute format('grant select on memory.%I to %s', t, roles);
  end loop;
end $$;

create or replace function memory.note_released_blob() returns trigger language plpgsql security definer
  set search_path = memory, pg_temp as $$
begin
  insert into memory.blob_release (owner_id, sha256) values (old.owner_id, old.sha256);
  return null;
end $$;
revoke all on function memory.note_released_blob() from public;

do $$
declare t text;
begin
  foreach t in array array['entry_blob', 'quest_blob', 'message_blob'] loop
    execute format('drop trigger if exists released_by_delete on memory.%I', t);
    execute format('drop trigger if exists released_by_update on memory.%I', t);
    execute format('create trigger released_by_delete after delete on memory.%I for each row execute function memory.note_released_blob()', t);
    execute format('create trigger released_by_update after update of sha256 on memory.%I for each row '
      'when (old.sha256 is distinct from new.sha256) execute function memory.note_released_blob()', t);
  end loop;
end $$;

create or replace function memory.purge_messages() returns jsonb language plpgsql as $$
declare exhausted integer; aged integer; removed integer; capped integer;
begin
  exhausted := memory.drop_exhausted(null);
  delete from memory.message m where (m.expires_at <= now() and not exists (
      select 1 from memory.message_delivery d where d.owner_id = m.owner_id and d.message_id = m.id
        and d.state = 'needs_human' and d.acked_at is null and d.dropped_at is null)) or (
    exists (select 1 from memory.message_delivery d where d.owner_id = m.owner_id and d.message_id = m.id) and not exists (
      select 1 from memory.message_delivery d where d.owner_id = m.owner_id and d.message_id = m.id
        and d.acked_at is null and d.dropped_at is null) and not exists (
      select 1 from memory.message_blob f where f.owner_id = m.owner_id and f.message_id = m.id));
  get diagnostics removed = row_count;
  delete from memory.message_delivery d where (d.acked_at < now() - interval '7 days' or d.dropped_at < now() - interval '7 days')
    and not exists (select 1 from memory.message_blob f where f.owner_id = d.owner_id and f.message_id = d.message_id);
  get diagnostics aged = row_count;
  with ranked as (
    select d.id, d.owner_id, d.message_id, d.recipient,
      row_number() over (partition by d.owner_id, d.recipient order by d.id desc) as rn
    from memory.message_delivery d join memory.message m on m.owner_id = d.owner_id and m.id = d.message_id
    where d.acked_at is null and d.dropped_at is null and d.state <> 'needs_human' and m.sender <> 'memory'),
  over_cap as (
    update memory.message_delivery d set dropped_at = now() from ranked r where d.id = r.id and r.rn > 100
    returning r.owner_id, r.recipient, r.message_id),
  notes as (
    insert into memory.message (owner_id, sender, recipient, body)
    select owner_id, 'memory', recipient, 'Dropped ' || count(*) || ' of your oldest unread messages to keep your queue at 100: ' ||
      string_agg('#' || message_id, ', ' order by message_id)
    from over_cap group by owner_id, recipient
    returning owner_id, id, recipient),
  note_deliveries as (
    insert into memory.message_delivery (owner_id, message_id, recipient) select owner_id, id, recipient from notes)
  select count(*) into capped from over_cap;
  return jsonb_build_object('exhausted', exhausted, 'aged_deliveries', aged, 'removed_messages', removed, 'capped', capped);
end $$;

create or replace function memory.allow_bucket_size(bytes bigint) returns void language plpgsql security definer
  set search_path = memory, pg_temp as $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'storage' and table_name = 'buckets' and column_name = 'file_size_limit') then
    execute 'update storage.buckets set file_size_limit = $1 where id = ''memory-blobs''' using bytes;
  end if;
end $$;
revoke all on function memory.allow_bucket_size(bigint) from public;

create or replace function memory.set_account_override(
  p_owner uuid,
  p_blob_bytes_total bigint default null,
  p_egress_bytes_month bigint default null,
  p_max_file_bytes bigint default null,
  p_allow_binary_blobs boolean default null,
  p_unlimited_storage boolean default false,
  p_unlimited_egress boolean default false,
  p_entries_total integer default null,
  p_recalls_month integer default null,
  p_writes_month integer default null,
  p_ai_tokens_month bigint default null,
  p_computers_max integer default null,
  p_reason text default ''
) returns memory.account_limit_override language plpgsql security definer set search_path = memory, pg_temp as $$
declare saved memory.account_limit_override;
begin
  if not exists (select 1 from memory.account where owner_id = p_owner) then
    raise exception 'No account %', p_owner using errcode = 'P0002';
  end if;
  insert into memory.account_limit_override as o (owner_id, blob_bytes_total, egress_bytes_month, max_file_bytes, allow_binary_blobs,
      unlimited_storage, unlimited_egress, entries_total, recalls_month, writes_month, ai_tokens_month, computers_max, reason)
    values (p_owner, p_blob_bytes_total, p_egress_bytes_month, p_max_file_bytes, p_allow_binary_blobs, coalesce(p_unlimited_storage, false),
      coalesce(p_unlimited_egress, false), p_entries_total, p_recalls_month, p_writes_month, p_ai_tokens_month, p_computers_max, coalesce(p_reason, ''))
  on conflict (owner_id) do update set blob_bytes_total = excluded.blob_bytes_total, egress_bytes_month = excluded.egress_bytes_month,
    max_file_bytes = excluded.max_file_bytes, allow_binary_blobs = excluded.allow_binary_blobs, unlimited_storage = excluded.unlimited_storage,
    unlimited_egress = excluded.unlimited_egress, entries_total = excluded.entries_total, recalls_month = excluded.recalls_month,
    writes_month = excluded.writes_month, ai_tokens_month = excluded.ai_tokens_month, computers_max = excluded.computers_max,
    reason = excluded.reason, updated_at = now()
  returning * into saved;
  perform memory.allow_bucket_size(greatest(15000000, (select max(max_file_bytes) from memory.account_limit_override)) - 1);
  return saved;
end $$;
revoke all on function memory.set_account_override(uuid, bigint, bigint, bigint, boolean, boolean, boolean, integer, integer, integer, bigint, integer, text) from public;

create or replace function memory.queue_orphan_objects(older interval default interval '24 hours') returns jsonb language plpgsql security definer
  set search_path = memory, pg_temp as $$
declare queued integer := 0; missing integer := 0;
begin
  if to_regclass('storage.objects') is null then
    return jsonb_build_object('orphans', 0, 'missing', 0);
  end if;
  execute $q$
    insert into memory.pending_storage_delete (owner_id, sha256)
    select f.owner_id, f.sha256 from (
      select case when o.name like '%/%' then substring(o.name from '^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/')::uuid else memory.wen() end as owner_id,
        right(o.name, 64) as sha256, o.name like '%/%' as filed
      from storage.objects o
      where o.bucket_id = 'memory-blobs' and o.created_at < now() - $1
        and o.name ~ '^([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/)?[0-9a-f]{64}$'
        and coalesce(o.metadata->>'mimetype', '') not like 'application/x-clyde-cold-archive%') f
    where f.owner_id is not null and not (f.filed and f.owner_id = memory.wen())
      and not exists (select 1 from memory.blob b where b.owner_id = f.owner_id and b.sha256 = f.sha256)
      and not exists (select 1 from memory.entry_agent_blob v where v.owner_id = f.owner_id and v.masked_sha256 = f.sha256)
    on conflict (owner_id, sha256, bucket_which) do nothing
  $q$ using older;
  get diagnostics queued = row_count;
  execute $q$
    select count(*)::int from memory.blob b
    where b.stored = 'storage' and b.state <> 'pending' and b.created_at < now() - $1
      and not exists (select 1 from storage.objects o where o.bucket_id = 'memory-blobs'
        and o.name = case when b.owner_id = memory.wen() then b.sha256 else b.owner_id || '/' || b.sha256 end)
  $q$ into missing using older;
  return jsonb_build_object('orphans', queued, 'missing', missing);
end $$;
revoke all on function memory.queue_orphan_objects(interval) from public;

select memory.allow_bucket_size(greatest(15000000, (select max(max_file_bytes) from memory.account_limit_override)) - 1);

create or replace function memory.sample_usage() returns jsonb language plpgsql security definer
  set search_path = memory, pg_temp as $$
declare
  month_utc date := date_trunc('month', now() at time zone 'utc')::date;
  today text := to_char(now() at time zone 'utc', 'YYYY-MM-DD');
  storage_owners integer := 0;
  db_owners integer := 0;
begin
  create temp table if not exists _clyde_storage_sample (
    owner_id uuid primary key,
    bytes bigint not null
  ) on commit drop;
  truncate _clyde_storage_sample;

  if to_regclass('storage.objects') is not null then
    execute $q$
      insert into _clyde_storage_sample (owner_id, bytes)
      select owner_id, sum(bytes)::bigint
      from (
        select
          case
            when split_part(name, '/', 1) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then split_part(name, '/', 1)::uuid
            else memory.wen()
          end as owner_id,
          coalesce((metadata->>'size')::bigint, 0) as bytes
        from storage.objects
        where bucket_id = 'memory-blobs' and name not like 'incoming/%' and name not like 'verified/%'
      ) s
      where owner_id is not null and bytes > 0
      group by owner_id
    $q$;
  end if;

  insert into _clyde_storage_sample (owner_id, bytes)
  select owner_id, sum(size)::bigint
  from memory.blob
  where stored = 'storage' and state <> 'missing' and size > 0
  group by owner_id
  on conflict (owner_id) do nothing;

  insert into memory.usage as u (owner_id, period, kind, amount, quantity, cost_micro_usd)
  select
    s.owner_id,
    month_utc,
    'storage_gb_hours',
    s.bytes,
    ceil(s.bytes::numeric / 1000000000.0)::bigint,
    ceil((s.bytes::numeric / 1000000000.0) * (21300.0 / 730.0))::bigint
  from _clyde_storage_sample s
  where s.bytes > 0
  on conflict (owner_id, period, kind) do update set
    amount = u.amount + excluded.amount,
    quantity = ceil(((u.amount + excluded.amount)::numeric) / 1000000000.0)::bigint,
    cost_micro_usd = ceil((((u.amount + excluded.amount)::numeric) / 1000000000.0) * (21300.0 / 730.0))::bigint;
  get diagnostics storage_owners = row_count;

  if coalesce((select value from memory.setting where name = 'db_sampled_on'), '') = today then
    return jsonb_build_object('ok', true, 'storage_owners', storage_owners, 'db_owners', 0);
  end if;
  insert into memory.usage as u (owner_id, period, kind, amount, quantity, cost_micro_usd)
  select
    d.owner_id,
    month_utc,
    'db_bytes',
    sum(d.bytes)::bigint,
    sum(d.bytes)::bigint,
    ceil((sum(d.bytes)::numeric / 1000000000.0) * 125000.0)::bigint
  from (
    select owner_id, coalesce(sum(pg_column_size(t.*)), 0)::bigint as bytes from memory.entry t group by owner_id
    union all
    select owner_id, coalesce(sum(pg_column_size(t.*)), 0)::bigint as bytes from memory.entry_embedding t group by owner_id
    union all
    select owner_id, coalesce(sum(pg_column_size(t.*)), 0)::bigint as bytes from memory.blob t where stored = 'db' group by owner_id
    union all
    select owner_id, coalesce(sum(pg_column_size(t.*)), 0)::bigint as bytes from memory.retrieval t group by owner_id
    union all
    select owner_id, coalesce(sum(pg_column_size(t.*)), 0)::bigint as bytes from memory.message t group by owner_id
    union all
    select owner_id, coalesce(sum(pg_column_size(t.*)), 0)::bigint as bytes from memory.quest t group by owner_id
  ) d
  where d.bytes > 0
  group by d.owner_id
  on conflict (owner_id, period, kind) do update set
    amount = excluded.amount,
    quantity = excluded.quantity,
    cost_micro_usd = excluded.cost_micro_usd;
  get diagnostics db_owners = row_count;
  insert into memory.setting (name, value) values ('db_sampled_on', today)
    on conflict (name) do update set value = excluded.value;

  return jsonb_build_object('ok', true, 'storage_owners', storage_owners, 'db_owners', db_owners);
end $$;
