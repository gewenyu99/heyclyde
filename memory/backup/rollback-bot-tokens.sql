begin;
set local lock_timeout = '5s';
set local search_path = memory, extensions, public;

create or replace function memory.block_bot_tokens_rollback() returns trigger language plpgsql as $$
begin
  raise exception 'Bot tokens are disabled during rollback.' using errcode = 'P0001';
end $$;
drop trigger if exists bot_tokens_rollback_fence on memory.device;
create trigger bot_tokens_rollback_fence before insert or update on memory.device
  for each row when (new.bound_agent_name is not null and new.revoked_at is null) execute function memory.block_bot_tokens_rollback();

do $$
declare n int;
begin
  update memory.device set revoked_at = now() where bound_agent_name is not null and revoked_at is null;
  get diagnostics n = row_count;
  raise notice 'ended % bot token(s)', n;
  update memory.agent set auto_wake = false, can_send_wake = false where auto_wake or can_send_wake;
  if exists (select 1 from memory.device where bound_agent_name is not null and revoked_at is null) then
    raise exception 'a bot token still works';
  end if;
end $$;
commit;
