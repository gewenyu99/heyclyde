-- The pickup pile, and one chat per quest.
--
-- pile_rank is a quest's place in the pile (lowest is taken first), null on the wall. started_at and started_from say when the
-- desk last started an agent on it and whether that was the pile or the person. stopped_at says when a chat last let go of it
-- unfinished. A quest that is started leaves the pile, and nothing but the person or a refused start puts it back, so work that
-- dies is never restarted by itself.
--
-- Additive: the function before this one ignores the new columns. Idempotent: safe to rerun.
set search_path = memory, extensions, public;

alter table memory.quest add column if not exists pile_rank double precision;
alter table memory.quest add column if not exists started_at timestamptz;
alter table memory.quest add column if not exists started_from text check (started_from in ('pile', 'desk'));
alter table memory.quest add column if not exists stopped_at timestamptz;
create index if not exists quest_pile on memory.quest (owner_id, pile_rank) where pile_rank is not null;

-- Only an open quest is in the pile or stopped, and one that goes from claimed to open has stopped. A trigger, so every path that
-- claims, releases, reopens or closes a quest keeps this true, the function before this one included.
create or replace function memory.quest_place() returns trigger language plpgsql as $$
begin
  if new.state <> 'open' then
    new.pile_rank := null;
    new.stopped_at := null;
  elsif tg_op = 'UPDATE' and old.state = 'claimed' then
    new.stopped_at := now();
  end if;
  return new;
end $$;
drop trigger if exists quest_place on memory.quest;
create trigger quest_place before insert or update on memory.quest for each row execute function memory.quest_place();

-- Whether the session calling is the chat that holds a claim. Every Claude Code chat on a computer shares one agent name, so a
-- claim's name and device can't tell two chats apart, and its session can. A reopened chat connects with a new session, and is
-- known by the app's own chat id, which its hook ties to the session at its first recall. A Paseo agent's name is its own
-- already, and a client that sends no session can only be known by its name.
create or replace function memory.same_chat(agent text, claimed text, caller text) returns boolean language sql stable as $$
  select agent like 'paseo-%' or claimed is null or caller is null or claimed like 'anon-%' or caller like 'anon-%'
    or claimed = caller
    or exists (select 1 from memory.mcp_session a join memory.mcp_session b
      on b.owner_id = a.owner_id and b.claude_session_id = a.claude_session_id
      where a.owner_id = memory.owner_default() and a.id = claimed and b.id = caller) $$;

-- A quest's notes also say who moved it and when it was started.
do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'memory.quest_note'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%kind%'
  loop
    execute format('alter table memory.quest_note drop constraint if exists %I', c);
  end loop;
  alter table memory.quest_note add constraint quest_note_kind_check
    check (kind in ('post', 'claim', 'progress', 'comment', 'release', 'reopen', 'done', 'abandon', 'move', 'start'));
end $$;
