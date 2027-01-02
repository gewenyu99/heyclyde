set lock_timeout = '5s';
set search_path = memory, extensions, public;

alter table memory.message add column if not exists wake boolean not null default false;

create table if not exists memory.wake_host (
  owner_id uuid not null default memory.owner_default(),
  host_id uuid not null,
  principal text not null check (char_length(principal) between 1 and 200),
  state text not null default 'active' check (state in ('active', 'paused')),
  token_sha256 text not null check (token_sha256 ~ '^[0-9a-f]{64}$'),
  last_poll_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, host_id)
);

create table if not exists memory.wake_endpoint (
  owner_id uuid not null default memory.owner_default(),
  endpoint_id uuid not null default gen_random_uuid(),
  agent_name text not null check (char_length(agent_name) between 1 and 64),
  host_id uuid not null,
  state text not null default 'active' check (state in ('active', 'paused', 'retired')),
  triggers text[] not null default array['urgent_quest', 'handoff', 'urgent_message']
    check (triggers <@ array['urgent_quest', 'handoff', 'urgent_message']::text[]),
  max_per_hour integer not null default 12 check (max_per_hour between 1 and 60),
  generation bigint not null default 1 check (generation >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, endpoint_id),
  unique (owner_id, agent_name, host_id),
  foreign key (owner_id, host_id) references memory.wake_host (owner_id, host_id)
);
create unique index if not exists wake_endpoint_one_live
  on memory.wake_endpoint (owner_id, agent_name) where state <> 'retired';
create index if not exists wake_endpoint_host on memory.wake_endpoint (owner_id, host_id);

create table if not exists memory.wake (
  owner_id uuid not null default memory.owner_default(),
  wake_id uuid not null default gen_random_uuid(),
  agent_name text not null check (char_length(agent_name) between 1 and 64),
  subject text not null check (subject = 'inbox' or subject ~ '^quest:[1-9][0-9]*$'),
  quest_id bigint,
  quest_epoch bigint,
  reason text not null check (reason in ('urgent_quest', 'passed', 'message')),
  requested_as text not null check (requested_as in ('owner', 'agent')),
  requested_by text not null check (char_length(requested_by) between 1 and 64),
  requested_principal text not null check (char_length(requested_principal) between 1 and 200),
  parent_wake_id uuid,
  state text not null default 'queued' check (state in (
    'queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner', 'settled', 'cancelled', 'expired', 'failed')),
  code text check (code is null or code ~ '^[a-z][a-z_]{0,39}$'),
  endpoint_id uuid,
  endpoint_generation bigint,
  attempt integer not null default 0 check (attempt >= 0),
  refusals integer not null default 0 check (refusals >= 0),
  redelivered boolean not null default false,
  lease_token uuid,
  lease_until timestamptz,
  begun_at timestamptz[] not null default '{}',
  delivery_id text check (delivery_id is null or char_length(delivery_id) between 1 and 200),
  not_before timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  primary key (owner_id, wake_id),
  foreign key (owner_id, endpoint_id) references memory.wake_endpoint (owner_id, endpoint_id),
  check ((subject = 'inbox') = (quest_id is null)),
  check ((subject = 'inbox') = (reason = 'message')),
  check (state not in ('leased', 'dispatching') or (lease_token is not null and lease_until is not null and endpoint_id is not null))
);
create unique index if not exists wake_one_active on memory.wake (owner_id, agent_name, subject)
  where state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner');
create index if not exists wake_due on memory.wake (owner_id, agent_name, not_before) where state = 'queued';
create index if not exists wake_history on memory.wake (owner_id, created_at desc, wake_id desc);
create index if not exists wake_agent_recent on memory.wake (owner_id, agent_name, created_at desc);
create index if not exists wake_endpoint_recent on memory.wake (owner_id, endpoint_id, updated_at);
create index if not exists wake_in_flight on memory.wake (updated_at)
  where state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner');
create index if not exists wake_quest on memory.wake (owner_id, quest_id) where quest_id is not null;

do $$
declare
  t text;
  roles text := case when exists (select 1 from pg_roles where rolname = 'memory_console') then 'memory_tenant, memory_console' else 'memory_tenant' end;
begin
  foreach t in array array['wake_host', 'wake_endpoint', 'wake'] loop
    execute format('alter table memory.%I enable row level security', t);
    execute format('alter table memory.%I force row level security', t);
    execute format('drop policy if exists tenant on memory.%I', t);
    execute format('create policy tenant on memory.%I for all to %s using (owner_id = (select memory.tenant())) with check (owner_id = (select memory.tenant()))', t, roles);
    execute format('revoke all on memory.%I from %s', t, roles);
    execute format('grant select, insert, update on memory.%I to %s', t, roles);
  end loop;
end $$;

create or replace function memory.wake_bound(p_owner uuid, p_agent text) returns boolean language sql stable as $$
  select exists (select 1 from memory.agent a
    where a.owner_id = p_owner and a.name = p_agent and memory.has_bot_token(a.owner_id, a.name, a.registered_by)) $$;

create or replace function memory.lock_owner_events(p_owner uuid) returns void language sql volatile as $$
  select pg_advisory_xact_lock(hashtextextended('memory.quest_event:' || p_owner::text, 0)) $$;

create or replace function memory.wake_event(w memory.wake, p_kind text) returns void language plpgsql as $$
declare
  q record;
begin
  if w.quest_id is null then
    return;
  end if;
  select context, readers, readers_group into q from memory.quest where owner_id = w.owner_id and id = w.quest_id;
  if not found then
    return;
  end if;
  perform memory.lock_owner_events(w.owner_id);
  insert into memory.quest_event (owner_id, quest_id, realm, readers, readers_group, kind, actor, payload_json)
  values (w.owner_id, w.quest_id, q.context, q.readers, q.readers_group, p_kind, 'memory', jsonb_strip_nulls(jsonb_build_object(
    'wake_id', w.wake_id, 'agent', w.agent_name, 'reason', w.reason, 'state', w.state, 'code', w.code, 'attempt', w.attempt)));
end $$;

create or replace function memory.wake_tell_sender(w memory.wake) returns void language plpgsql as $$
declare
  v_id bigint;
  v_what text := case when w.quest_id is null then 'your message' else 'quest #' || w.quest_id end;
begin
  if w.requested_as = 'owner' then
    return;
  end if;
  insert into memory.message (owner_id, sender, recipient, body)
  values (w.owner_id, 'memory', w.requested_by, 'Clyde could not wake ' || w.agent_name || ' for ' || v_what || ' (' || w.state
    || coalesce(', ' || w.code, '') || '). It is still saved, and ' || w.agent_name || ' sees it in its next session.')
  returning id into v_id;
  insert into memory.message_delivery (owner_id, message_id, recipient) values (w.owner_id, v_id, w.requested_by);
end $$;

create or replace function memory.quest_settles_wakes() returns trigger language plpgsql as $$
declare
  w memory.wake;
begin
  if not exists (select 1 from memory.wake k where k.owner_id = new.owner_id and k.quest_id = new.id and k.state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner')) then
    return null;
  end if;
  perform memory.lock_owner_events(new.owner_id);
  for w in
    update memory.wake k set
      state = case when new.state = 'claimed' and k.agent_name = new.claimed_by then 'settled' else 'cancelled' end,
      code = case when new.state <> 'claimed' then 'quest_closed' when k.agent_name = new.claimed_by then 'claimed' else 'quest_taken' end,
      closed_at = now(), updated_at = now()
    where k.owner_id = new.owner_id and k.quest_id = new.id
      and k.state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner')
      and (new.state <> 'claimed' or k.agent_name is distinct from new.claimed_by or new.claimed_at is not null)
    returning k.*
  loop
    perform memory.wake_event(w, case w.state when 'settled' then 'wake_settled' else 'wake_cancelled' end);
  end loop;
  return null;
end $$;
drop trigger if exists quest_settles_wakes on memory.quest;
create trigger quest_settles_wakes after update of state, claimed_by, claimed_at on memory.quest
  for each row when (new.state <> 'open') execute function memory.quest_settles_wakes();

create or replace function memory.settle_inbox_wakes(p_agents text[]) returns integer language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_wake memory.wake;
  n integer := 0;
begin
  if not exists (select 1 from memory.wake where owner_id = v_owner and agent_name = any(p_agents) and subject = 'inbox' and state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner')) then
    return 0;
  end if;
  perform memory.lock_owner_events(v_owner);
  for v_wake in
    select * from memory.wake where owner_id = v_owner and agent_name = any(p_agents) and subject = 'inbox'
      and state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner')
    order by wake_id for update
  loop
    if not memory.wakes_inbox(v_owner, v_wake.agent_name) then
      update memory.wake set state = 'settled', code = 'acknowledged', closed_at = now(), updated_at = now()
        where owner_id = v_owner and wake_id = v_wake.wake_id;
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;

create or replace function memory.wakes_inbox(p_owner uuid, p_agent text) returns boolean language sql volatile as $$
  select exists (select 1 from memory.message_delivery d join memory.message m on m.owner_id = d.owner_id and m.id = d.message_id
    where d.owner_id = p_owner and d.recipient = p_agent and m.wake and d.acked_at is null and d.dropped_at is null
      and d.state = 'waiting' and m.expires_at > now()) $$;

create or replace function memory.account_takes_wakes() returns trigger language plpgsql as $$
begin
  delete from memory.wake where owner_id = old.owner_id;
  delete from memory.wake_endpoint where owner_id = old.owner_id;
  delete from memory.wake_host where owner_id = old.owner_id;
  return null;
end $$;
drop trigger if exists account_takes_wakes on memory.account;
create trigger account_takes_wakes after delete on memory.account for each row execute function memory.account_takes_wakes();

create or replace function memory.reconcile_wakes(p_batch integer default 500) returns jsonb language plpgsql as $$
declare
  v_owner uuid;
  w memory.wake;
  n_expired integer := 0;
  n_requeued integer := 0;
  n_retried integer := 0;
  n_stuck integer := 0;
  n_uncertain integer := 0;
  n_busy integer := 0;
  n_reopened integer := 0;
begin
  for v_owner in
    select distinct owner_id from memory.wake where state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner')
  loop
    if not pg_try_advisory_xact_lock(hashtextextended('memory.quest_event:' || v_owner::text, 0)) then
      n_busy := n_busy + 1;
      continue;
    end if;
    for w in
      select * from memory.wake k where k.owner_id = v_owner and (
          (k.expires_at <= now() and k.state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner')
            and not (k.state in ('leased', 'dispatching') and k.lease_until > now()))
          or (k.state in ('leased', 'dispatching', 'uncertain') and k.lease_until <= now())
          or (k.state = 'delivered' and k.updated_at <= now() - interval '30 minutes'))
        order by k.updated_at limit p_batch for update skip locked
    loop
      if w.quest_id is not null then
        perform 1 from memory.quest where owner_id = v_owner and id = w.quest_id for key share skip locked;
        if not found and exists (select 1 from memory.quest where owner_id = v_owner and id = w.quest_id) then
          continue;
        end if;
      end if;
      if w.expires_at <= now() then
        update memory.wake set state = 'expired', code = null, closed_at = now(), updated_at = now()
          where owner_id = v_owner and wake_id = w.wake_id returning * into w;
        n_expired := n_expired + 1;
        perform memory.wake_event(w, 'wake_expired');
        perform memory.wake_tell_sender(w);
      elsif w.state = 'leased' then
        update memory.wake set state = 'queued', code = 'lease_expired', not_before = now(), updated_at = now()
          where owner_id = v_owner and wake_id = w.wake_id;
        n_requeued := n_requeued + 1;
      elsif w.state = 'dispatching' then
        update memory.wake set state = 'uncertain', code = 'no_receipt', updated_at = now()
          where owner_id = v_owner and wake_id = w.wake_id;
        n_uncertain := n_uncertain + 1;
      elsif w.state = 'uncertain' and not w.redelivered then
        update memory.wake set state = 'queued', code = 'retry_once', redelivered = true, not_before = now(), updated_at = now()
          where owner_id = v_owner and wake_id = w.wake_id;
        n_retried := n_retried + 1;
      else
        update memory.wake set state = 'needs_owner', code = case w.state when 'uncertain' then 'unconfirmed' else 'not_taken' end, updated_at = now()
          where owner_id = v_owner and wake_id = w.wake_id returning * into w;
        n_stuck := n_stuck + 1;
        perform memory.wake_event(w, 'WAKE_STUCK');
      end if;
    end loop;
  end loop;

  n_reopened := memory.reopen_expired_quests();

  return jsonb_build_object('expired', n_expired, 'requeued', n_requeued, 'retried', n_retried, 'stuck', n_stuck,
    'uncertain', n_uncertain, 'busy', n_busy, 'reopened', n_reopened);
end $$;
revoke all on function memory.reconcile_wakes(integer) from public;

select cron.schedule('memory-wake-reconcile', '* * * * *', $$select memory.reconcile_wakes()$$);
