-- R90 (#95): only what a person saves may grow. Every log and cache expires, hook events are capped per plan, and the free
-- tier is 100 flat seats that can use what the plan promises.
--
-- memory.plan gains log_days, how long that plan's hook events, confidence log and recall details are kept, and
-- hook_bytes_month, how many bytes of hook events it stores a month (null: no cap; billing/limits.ts takeHookBytes). One
-- daily job, memory.purge_logs(), replaces purge_events() and variant_retention(). Wen's own history keeps its 180 days.
-- Worst case for 100 free accounts: 10 MB of events each inside a 7-day window is 1 GB of Supabase Pro's 8, and 300,000 tokens
-- each at $0.15 a million is $4.50 of the $5 pool. Idempotent: safe to rerun.
-- Give up on a lock after 5 seconds rather than make every request queue behind this one (R94).
set lock_timeout = '5s';
set search_path = memory, extensions, public;

alter table memory.plan
  add column if not exists log_days integer not null default 30 check (log_days between 1 and 180),
  add column if not exists hook_bytes_month bigint check (hook_bytes_month >= 0);

update memory.plan set log_days = 180, hook_bytes_month = null where id in ('owner', 'partner');
update memory.plan set log_days = 30, hook_bytes_month = 500000000 where id = 'clyde';
update memory.plan set log_days = 30, hook_bytes_month = 100000000 where id = 'starter';
update memory.plan set log_days = 7, hook_bytes_month = 10000000, openai_tokens_month = 300000,
  seats = 100, free_per_paid_n = null, free_per_paid_m = null where id = 'free';

alter table memory.usage drop constraint if exists usage_kind_check;
alter table memory.usage add constraint usage_kind_check
  check (kind in (
    'recalls_month', 'remembers_month', 'openai_tokens_month', 'blob_bytes_total',
    'overage_micro_usd_month', 'overage_reported_micro_usd_month', 'free_pool_micro_usd_month',
    'ai', 'storage_gb_hours', 'egress_bytes', 'requests', 'db_bytes', 'hook_bytes_month'
  ));

-- The days each account's logs are kept: its plan's, or the free plan's once it has none. Wen's are named here rather than
-- read from his plan row, so no change to an entitlement can shorten his history.
create or replace function memory.log_windows() returns table (owner_id uuid, days integer)
  language sql stable security definer set search_path = memory, pg_temp as $$
  select a.owner_id, case when a.owner_id = memory.wen() then 180 else p.log_days end
  from memory.account a
  left join memory.entitlement e on e.owner_id = a.owner_id
  join memory.plan p on p.id = case
    when e.state = 'comp' then e.plan
    when e.state in ('paid', 'past_due') and (not e.cancel_at_period_end or e.current_period_end is null or e.current_period_end > now()) then e.plan
    else 'free' end
$$;

create or replace function memory.purge_logs() returns jsonb language plpgsql security definer set search_path = memory, pg_temp as $$
declare events bigint; aged bigint; confidence bigint; recalls bigint; judged bigint; shadows bigint; claims bigint; runs bigint := 0;
begin
  delete from memory.event e using memory.log_windows() w
    where w.owner_id = e.owner_id and e.received_at < now() - make_interval(days => w.days);
  get diagnostics events = row_count;
  -- Nothing outlives 180 days, whoever it belongs to.
  delete from memory.event where received_at < now() - interval '180 days';
  get diagnostics aged = row_count;
  delete from memory.confidence_log c using memory.log_windows() w
    where w.owner_id = c.owner_id and c.at < now() - make_interval(days => w.days);
  get diagnostics confidence = row_count;
  -- A recall's row stays, since feedback and the learner's counts point at it. What it goes without is the text it served and
  -- the ranking behind it, four fifths of its size. The filter stays, because recall_more reads it.
  update memory.retrieval r set packet = null, candidates = '[]', rejected = '[]',
      context = case when r.context ? 'filter' then jsonb_build_object('filter', r.context->'filter') end
    from memory.log_windows() w
    where w.owner_id = r.owner_id and r.created_at < now() - make_interval(days => w.days)
      and r.learned_at is not null and r.packet is not null;
  get diagnostics recalls = row_count;
  -- Derived: losing one costs a shadow one more judge call.
  delete from memory.judge_cache where created_at < now() - interval '14 days';
  get diagnostics judged = row_count;
  delete from memory.shadow_retrieval where created_at < now() - interval '180 days';
  get diagnostics shadows = row_count;
  delete from memory.install_claim where created_at < now() - interval '1 day';
  get diagnostics claims = row_count;
  if to_regclass('cron.job_run_details') is not null then
    delete from cron.job_run_details where start_time < now() - interval '7 days';
    get diagnostics runs = row_count;
  end if;
  return jsonb_build_object('event', events + aged, 'confidence_log', confidence, 'retrieval', recalls, 'judge_cache', judged,
    'shadow_retrieval', shadows, 'install_claim', claims, 'job_run_details', runs);
end $$;

do $$
declare r text;
begin
  revoke all on function memory.log_windows() from public;
  revoke all on function memory.purge_logs() from public;
  foreach r in array array['memory_tenant', 'memory_console'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function memory.log_windows() from %I', r);
      execute format('revoke all on function memory.purge_logs() from %I', r);
    end if;
  end loop;
end $$;

select cron.unschedule(jobname) from cron.job where jobname in ('memory-event-retention', 'memory-variant-retention', 'memory-log-retention');
select cron.schedule('memory-log-retention', '29 4 * * *', $$select memory.purge_logs()$$);
drop function if exists memory.purge_events(interval);
drop function if exists memory.variant_retention();

-- What the cost guard reads. An owner whose requests are metered (memory.usage kind 'requests') is counted from the meter,
-- since their hook events now expire inside the month. Wen isn't metered, so he's counted from the rows his requests left.
create or replace function memory.cost_reading() returns jsonb language plpgsql stable security definer
  set search_path = memory, pg_temp as $$
declare
  month timestamptz := date_trunc('month', now());
  month_utc date := date_trunc('month', now() at time zone 'utc')::date;
  storage bigint := 0;
  mau bigint := 0;
  calls bigint;
  egress bigint;
  pool_spent bigint := 0;
  seats_taken integer := 0;
  seats_cap integer;
  ratio_n integer;
  ratio_m integer;
  paid_subs integer;
  metered uuid[];
begin
  if to_regclass('storage.objects') is not null then
    execute $q$select coalesce(sum((metadata->>'size')::bigint), 0) from storage.objects$q$ into storage;
  end if;
  if to_regclass('auth.users') is not null and exists (select 1 from information_schema.columns
      where table_schema = 'auth' and table_name = 'users' and column_name = 'last_sign_in_at') then
    execute $q$select count(*) from auth.users where last_sign_in_at >= $1$q$ into mau using month;
  end if;
  select coalesce(array_agg(owner_id), '{}') into metered from memory.usage where period = month_utc and kind = 'requests';
  select (select count(*) from memory.event where received_at >= month and owner_id <> all(metered))
    + (select count(*) from memory.retrieval where created_at >= month and owner_id <> all(metered))
    + (select count(*) from memory.entry where created_at >= month and owner_id <> all(metered))
    + (select count(*) from memory.mcp_client where created_at >= month and owner_id <> all(metered))
    + (select coalesce(sum(quantity), 0) from memory.usage where period = month_utc and kind = 'requests') into calls;
  select coalesce(sum(b.size), 0) into egress from memory.event e
    join memory.blob b on b.owner_id = e.owner_id and b.sha256 = e.payload->>'sha256'
    where e.event = 'get_blob' and e.received_at >= month and e.owner_id <> all(metered);
  egress := egress + (select coalesce(sum(quantity), 0) from memory.usage where period = month_utc and kind = 'egress_bytes');
  select coalesce((select amount from memory.usage
    where owner_id = '00000000-0000-0000-0000-00000000f4ee'::uuid
      and period = month_utc and kind = 'free_pool_micro_usd_month'), 0) into pool_spent;
  select count(*)::int into seats_taken from memory.account where free_slot;
  select seats, free_per_paid_n, free_per_paid_m into seats_cap, ratio_n, ratio_m from memory.plan where id = 'free';
  if ratio_n is not null and ratio_m is not null then
    select count(*)::int into paid_subs
    from memory.entitlement
    where state = 'paid'
      and (not cancel_at_period_end or current_period_end is null or current_period_end > now());
    seats_cap := case when seats_cap is null then ((1 + paid_subs) * ratio_n) / ratio_m
      else least(seats_cap, ((1 + paid_subs) * ratio_n) / ratio_m) end;
  end if;
  return jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'storage_bytes', storage,
    'mau', mau,
    'invocations', calls,
    'egress_bytes', egress,
    'free_pool_micro_usd', pool_spent,
    'free_seats_taken', seats_taken,
    'free_seats_cap', seats_cap,
    'month_fraction', extract(epoch from now() - month) / extract(epoch from (month + interval '1 month') - month)
  );
end $$;
