-- R92 (#97): the hourly usage sample still counts Storage every hour, since GB-hours add up, and weighs the database once a UTC
-- day. Only that part changes; the rest is 20261117000000_metering_r59.sql's. Idempotent: safe to rerun.
--
-- Give up on a lock after 5 seconds rather than make every request queue behind this one (R94).
set lock_timeout = '5s';
set search_path = memory, extensions, public;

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
        where bucket_id = 'memory-blobs' and name not like 'incoming/%'
      ) s
      where owner_id is not null and bytes > 0
      group by owner_id
    $q$;
  end if;

  insert into _clyde_storage_sample (owner_id, bytes)
  select owner_id, sum(size)::bigint
  from memory.blob
  where stored = 'storage' and size > 0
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

  -- Weighing the database reads every row of these tables, 7.7 s an hour by 2026-12-23. A size is good for a day.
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
