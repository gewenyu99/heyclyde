-- R90 (#95), continued: the small rows every sign-in and session leaves behind expire too. A session's client name goes 90 days
-- after the session was last used, wrong-token counts and sign-up tries after a day. Idempotent: safe to rerun.
--
-- Give up on a lock after 5 seconds rather than make every request queue behind this one (R94).
set lock_timeout = '5s';
set search_path = memory, extensions, public;

create or replace function memory.purge_small_logs() returns jsonb language plpgsql security definer set search_path = memory, pg_temp as $$
declare sessions bigint; misses bigint; tries bigint;
begin
  delete from memory.mcp_client c where c.created_at < now() - interval '90 days'
    and not exists (select 1 from memory.retrieval r
      where r.owner_id = c.owner_id and r.mcp_session = c.session_id and r.created_at >= now() - interval '90 days');
  get diagnostics sessions = row_count;
  delete from memory.auth_miss where last_miss < now() - interval '1 day' and (locked_until is null or locked_until < now());
  get diagnostics misses = row_count;
  delete from memory.signup_attempt where at < now() - interval '1 day';
  get diagnostics tries = row_count;
  return jsonb_build_object('mcp_client', sessions, 'auth_miss', misses, 'signup_attempt', tries);
end $$;

do $$
declare r text;
begin
  revoke all on function memory.purge_small_logs() from public;
  foreach r in array array['memory_tenant', 'memory_console'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function memory.purge_small_logs() from %I', r);
    end if;
  end loop;
end $$;

select cron.unschedule(jobname) from cron.job where jobname = 'memory-log-retention';
select cron.schedule('memory-log-retention', '29 4 * * *', $$select memory.purge_logs(), memory.purge_small_logs()$$);
