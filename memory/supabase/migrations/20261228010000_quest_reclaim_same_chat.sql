-- Quest #131: keep a stopped quest's start time when the same chat reclaims it, so its Orca sheet keeps working.
--
-- memory.reopen_expired_quests() and releases clear claimed_by/claimed_device/claimed_session when a claimed quest opens again,
-- so claimQuest had no record of which chat stopped it and cleared started_at unconditionally. Snapshot the prior claimer's
-- identity (stopped_by, stopped_device, stopped_session) in memory.quest_place() whenever a row leaves 'claimed' for 'open',
-- and clear those columns when the quest leaves 'open' or when stopped_at is cleared (fresh desk start, pile move, restart).
-- Also harden memory.same_chat() so blank, whitespace, or fallback 'default' claude_session_id values never equate two chats.
--
-- Additive and idempotent: safe under the currently deployed Edge Function and on rollback.
set lock_timeout = '5s';
set search_path = memory, extensions, public;

alter table memory.quest add column if not exists stopped_by text;
alter table memory.quest add column if not exists stopped_device text;
alter table memory.quest add column if not exists stopped_session text;

create or replace function memory.quest_place() returns trigger language plpgsql as $$
begin
  if new.state <> 'open' then
    new.pile_rank := null;
    new.stopped_at := null;
    new.stopped_by := null;
    new.stopped_device := null;
    new.stopped_session := null;
  elsif tg_op = 'UPDATE' and old.state = 'claimed' then
    new.stopped_at := now();
    new.stopped_by := old.claimed_by;
    new.stopped_device := old.claimed_device;
    new.stopped_session := old.claimed_session;
  elsif new.stopped_at is null then
    new.stopped_by := null;
    new.stopped_device := null;
    new.stopped_session := null;
  end if;
  return new;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'memory.quest'::regclass and tgname = 'quest_place' and not tgisinternal
  ) then
    create trigger quest_place before insert or update on memory.quest for each row execute function memory.quest_place();
  end if;
end $$;

create or replace function memory.same_chat(agent text, claimed text, caller text) returns boolean language sql stable as $$
  select agent like 'paseo-%' or claimed is null or caller is null or claimed like 'anon-%' or caller like 'anon-%'
    or claimed = caller
    or exists (select 1 from memory.mcp_session a join memory.mcp_session b
      on b.owner_id = a.owner_id and b.claude_session_id = a.claude_session_id
      where a.owner_id = memory.owner_default() and a.id = claimed and b.id = caller
        and nullif(btrim(a.claude_session_id), '') is not null
        and lower(btrim(a.claude_session_id)) <> 'default') $$;
