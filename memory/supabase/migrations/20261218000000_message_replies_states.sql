-- Messages that reply and point, deliveries that wait, and quest comments from agents that don't hold the claim.
--
-- A message may name the message it replies to (reply_to) and what it is about (about: an entry id, or quest:<n>). Neither
-- has a foreign key: the purge deletes old messages and entries can be replaced, and a dangling pointer is still worth
-- printing. A delivery gains a state: waiting, handled, deferred (comes back at defer_until without using up one of its
-- three deliveries) or needs_human (only the person can answer it: never redelivered, never dropped, never expired while it
-- waits). acked_at, dropped_at and visible_after keep their meaning. A needs_human delivery's visible_after is 'infinity',
-- so the redelivery query, the board's unread count and drop_exhausted pass it over, in this function and the one before.
--
-- Additive: the function before this one keeps working on it. Idempotent: safe to rerun.
set search_path = memory, extensions, public;

alter table memory.message add column if not exists reply_to bigint;
alter table memory.message add column if not exists about text check (char_length(about) <= 200);
-- check_messages {sent: true} reads a sender's newest messages.
create index if not exists message_sender on memory.message (owner_id, sender, id);

alter table memory.message_delivery add column if not exists state text not null default 'waiting';
alter table memory.message_delivery add column if not exists defer_until timestamptz;
alter table memory.message_delivery drop constraint if exists message_delivery_state_check;
alter table memory.message_delivery add constraint message_delivery_state_check
  check (state in ('waiting', 'handled', 'deferred', 'needs_human'));
update memory.message_delivery set state = 'handled' where acked_at is not null and state = 'waiting';
-- The start board counts these for the owner, and check_messages {needs_human: true} lists them.
create index if not exists message_delivery_needs_human on memory.message_delivery (owner_id, id)
  where state = 'needs_human' and acked_at is null and dropped_at is null;

-- update_quest from an agent that doesn't hold the claim leaves a comment.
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
    check (kind in ('post', 'claim', 'progress', 'comment', 'release', 'reopen', 'done', 'abandon'));
end $$;

-- As before, and a delivery waiting on the person is never dropped.
create or replace function memory.drop_exhausted(who text default null) returns integer language plpgsql as $$
declare n integer;
begin
  with gone as (
    update memory.message_delivery d set dropped_at = now()
    where d.acked_at is null and d.dropped_at is null and d.delivered_count >= 3 and d.visible_after <= now()
      and d.state <> 'needs_human' and (who is null or d.recipient = who)
    returning d.owner_id, d.message_id, d.recipient),
  notes as (
    insert into memory.message (owner_id, sender, recipient, body)
    select m.owner_id, 'memory', m.sender, 'Message #' || m.id || ' to ' || g.recipient ||
      ' was not acknowledged after 3 deliveries, so memory dropped it: ' || left(m.body, 80)
    from gone g join memory.message m on m.owner_id = g.owner_id and m.id = g.message_id
    where m.sender not in ('wen', 'memory')
    returning owner_id, id, recipient),
  note_deliveries as (
    insert into memory.message_delivery (owner_id, message_id, recipient) select owner_id, id, recipient from notes)
  select count(*) into n from gone;
  return n;
end $$;

-- As before, and a message with a delivery waiting on the person neither expires nor counts toward the 100-message cap.
create or replace function memory.purge_messages() returns jsonb language plpgsql as $$
declare exhausted integer; aged integer; removed integer; capped integer;
begin
  exhausted := memory.drop_exhausted(null);
  delete from memory.message m where (m.expires_at <= now() and not exists (
      select 1 from memory.message_delivery d where d.owner_id = m.owner_id and d.message_id = m.id
        and d.state = 'needs_human' and d.acked_at is null and d.dropped_at is null)) or (
    exists (select 1 from memory.message_delivery d where d.owner_id = m.owner_id and d.message_id = m.id) and not exists (
      select 1 from memory.message_delivery d where d.owner_id = m.owner_id and d.message_id = m.id
        and d.acked_at is null and d.dropped_at is null));
  get diagnostics removed = row_count;
  delete from memory.message_delivery where acked_at < now() - interval '7 days' or dropped_at < now() - interval '7 days';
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
