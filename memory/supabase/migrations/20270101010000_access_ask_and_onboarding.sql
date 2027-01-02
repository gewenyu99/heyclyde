set lock_timeout = '5s';
set search_path = memory, extensions, public;

alter table memory.device add column if not exists bound_agent_name text
  check (bound_agent_name is null or bound_agent_name ~ '^[a-z0-9][a-z0-9-]{1,39}$');
alter table memory.device add column if not exists label text check (label is null or char_length(label) between 1 and 80);
alter table memory.device drop constraint if exists device_bot_computer;
alter table memory.device add constraint device_bot_computer check (bound_agent_name is null or computer is not null);
alter table memory.device add column if not exists bot_slot text check (bot_slot is null or char_length(bot_slot) between 1 and 64);
create index if not exists device_bots on memory.device (owner_id, bound_agent_name, computer) where bound_agent_name is not null;

alter table memory.agent add column if not exists auto_wake boolean not null default false;
alter table memory.agent add column if not exists can_send_wake boolean not null default false;
alter table memory.agent add column if not exists wake_triggers text[] not null default '{}'
  check (wake_triggers <@ array['urgent_quest', 'handoff', 'urgent_message']::text[]);
alter table memory.agent add column if not exists requested_groups text[] not null default '{}' check (cardinality(requested_groups) <= 10);
alter table memory.agent add column if not exists authority_mode text not null default 'standard'
  check (authority_mode in ('read_only', 'standard', 'autonomous'));
alter table memory.agent add column if not exists setup_confirmed_at timestamptz;
alter table memory.agent add column if not exists wake_sender_owner_off boolean not null default false;
alter table memory.agent drop constraint if exists agent_owner_off;
alter table memory.agent add constraint agent_owner_off check (not (can_send_wake and wake_sender_owner_off));

create or replace function memory.has_bot_token(p_owner uuid, p_agent text, p_computer text) returns boolean language sql stable as $$
  select exists (select 1 from memory.device b
    join memory.device c on c.owner_id = b.owner_id and c.name = b.computer and c.bound_agent_name is null and c.revoked_at is null
    where b.owner_id = p_owner and b.bound_agent_name = p_agent and b.computer = p_computer and b.revoked_at is null) $$;

create or replace function memory.agent_wake_guard() returns trigger language plpgsql as $$
declare
  said text := coalesce(current_setting('memory.decided_by', true), '');
  was_waking boolean := false;
  could_send boolean := false;
  was_off boolean := false;
begin
  if current_user <> 'memory_tenant' then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op = 'DELETE' then
    if old.wake_sender_owner_off and said <> 'owner' then
      raise exception 'only the owner takes back their no to wakes from %', old.name using errcode = '42501';
    end if;
    return old;
  end if;
  if tg_op = 'UPDATE' then
    was_off := old.wake_sender_owner_off;
    if was_off and new.name <> old.name and said <> 'owner' then
      raise exception 'only the owner takes back their no to wakes from %', old.name using errcode = '42501';
    end if;
    was_waking := old.auto_wake;
    could_send := old.can_send_wake;
  end if;
  if new.wake_sender_owner_off is distinct from was_off and said <> 'owner' then
    raise exception 'only the owner says whether % may send wakes', new.name using errcode = '42501';
  end if;
  if new.auto_wake and not was_waking and not memory.has_bot_token(new.owner_id, new.name, new.registered_by) then
    raise exception 'auto_wake needs a bot token for %', new.name using errcode = '42501';
  end if;
  if new.can_send_wake and not could_send and said <> 'owner'
      and not (said = 'bot_token' and new.name = 'clyde' and memory.has_bot_token(new.owner_id, new.name, new.registered_by)) then
    raise exception 'only the owner lets % send wakes', new.name using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists agent_wake_guard on memory.agent;
create trigger agent_wake_guard before insert or update or delete on memory.agent
  for each row execute function memory.agent_wake_guard();

create or replace function memory.device_bots_follow() returns trigger language plpgsql as $$
begin
  if new.bound_agent_name is null then
    update memory.device set revoked_at = new.revoked_at
      where owner_id = new.owner_id and computer = new.name and bound_agent_name is not null and revoked_at is null;
  elsif not exists (select 1 from memory.device d where d.owner_id = new.owner_id and d.bound_agent_name = new.bound_agent_name and d.revoked_at is null) then
    update memory.agent set auto_wake = false, can_send_wake = false
      where owner_id = new.owner_id and name = new.bound_agent_name and (auto_wake or can_send_wake);
  end if;
  return null;
end $$;
drop trigger if exists device_bots_follow on memory.device;
create trigger device_bots_follow after update of revoked_at on memory.device
  for each row when (old.revoked_at is null and new.revoked_at is not null) execute function memory.device_bots_follow();

create table if not exists memory.access_note_ask (
  owner_id uuid not null default memory.owner_default(),
  id uuid not null default gen_random_uuid(),
  entry_id text,
  quest_id bigint,
  audience text not null check (audience ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  group_id uuid,
  agent_name text not null check (char_length(agent_name) between 1 and 64),
  principal text not null check (char_length(principal) between 1 and 200),
  state text not null default 'waiting' check (state in ('waiting', 'opened', 'kept')),
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  decided_at timestamptz,
  primary key (owner_id, id),
  check (num_nonnulls(entry_id, quest_id) = 1),
  unique (owner_id, entry_id),
  unique (owner_id, quest_id),
  foreign key (owner_id, entry_id) references memory.entry_access_policy (owner_id, entry_id) on delete cascade,
  foreign key (owner_id, quest_id) references memory.quest (owner_id, id) on delete cascade,
  foreign key (owner_id, group_id) references memory.access_group (owner_id, id) on delete set null (group_id));
create index if not exists access_note_ask_waiting on memory.access_note_ask (owner_id, created_at) where state = 'waiting';
create index if not exists access_note_ask_group on memory.access_note_ask (owner_id, group_id) where state = 'waiting';

create table if not exists memory.access_audience (
  owner_id uuid not null default memory.owner_default(),
  audience text not null check (audience ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  group_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, audience),
  foreign key (owner_id, group_id) references memory.access_group (owner_id, id) on delete cascade);

create or replace function memory.access_note_ask_guard() returns trigger language plpgsql as $$
begin
  if current_user <> 'memory_tenant' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.state <> 'waiting' or new.version <> 1 or new.decided_at is not null then
      raise exception 'a question about who may read something starts out waiting' using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.owner_id, new.id, new.entry_id, new.quest_id, new.audience, new.agent_name, new.principal, new.created_at)
      is distinct from (old.owner_id, old.id, old.entry_id, old.quest_id, old.audience, old.agent_name, old.principal, old.created_at) then
    raise exception 'a question about who may read something keeps what it asked' using errcode = '23514';
  end if;
  if new.state <> old.state and coalesce(current_setting('memory.decided_by', true), '') <> 'owner' then
    raise exception 'only the owner answers who may read something' using errcode = '42501';
  end if;
  new.version := old.version + 1;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists access_note_ask_guard on memory.access_note_ask;
create trigger access_note_ask_guard before insert or update on memory.access_note_ask
  for each row execute function memory.access_note_ask_guard();

create or replace function memory.access_audience_guard() returns trigger language plpgsql as $$
begin
  if current_user = 'memory_tenant' and coalesce(current_setting('memory.decided_by', true), '') <> 'owner' then
    raise exception 'only the owner decides who reads a topic' using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists access_audience_guard on memory.access_audience;
create trigger access_audience_guard before insert or update or delete on memory.access_audience
  for each row execute function memory.access_audience_guard();

alter table memory.access_request add column if not exists closed_at timestamptz;
update memory.access_request set closed_at = updated_at where state = 'taken_back' and closed_at is null;
create or replace function memory.access_request_closed() returns trigger language plpgsql as $$
begin
  if new.state = 'taken_back' and old.state <> 'taken_back' then
    new.closed_at := now();
  else
    new.closed_at := old.closed_at;
  end if;
  return new;
end $$;
drop trigger if exists access_request_closed on memory.access_request;
create trigger access_request_closed before update on memory.access_request for each row execute function memory.access_request_closed();
create index if not exists access_request_taken_back on memory.access_request (owner_id, credential)
  where decision_source = 'handoff' and state = 'taken_back';
create index if not exists access_group_rejected on memory.access_group (owner_id, created_principal, name, deleted_at)
  where decided_by = 'proposed' and deleted_at is not null;

do $$
declare
  t text;
  roles text := case when exists (select 1 from pg_roles where rolname = 'memory_console') then 'memory_tenant, memory_console' else 'memory_tenant' end;
begin
  foreach t in array array['access_note_ask', 'access_audience'] loop
    execute format('alter table memory.%I enable row level security', t);
    execute format('alter table memory.%I force row level security', t);
    execute format('drop policy if exists tenant on memory.%I', t);
    execute format('create policy tenant on memory.%I for all to %s using (owner_id = (select memory.tenant())) '
      'with check (owner_id = (select memory.tenant()))', t, roles);
    execute format('revoke all on memory.%I from %s', t, roles);
    execute format('grant select, insert, update%s on memory.%I to %s', case t when 'access_audience' then ', delete' else '' end, t, roles);
  end loop;
end $$;

do $$
declare
  c record;
begin
  if not exists (select 1 from pg_attribute where attrelid = 'memory.observer_cursor'::regclass and attname = 'agent_name' and not attisdropped) then
    alter table memory.observer_cursor add column agent_name text not null default '' check (char_length(agent_name) <= 64);
    alter table memory.observer_alert add column agent_name text not null default '' check (char_length(agent_name) <= 64);
    for c in select conname from pg_constraint where conrelid = 'memory.observer_alert'::regclass
        and (contype = 'u' or (contype = 'f' and confrelid = 'memory.observer_cursor'::regclass)) loop
      execute format('alter table memory.observer_alert drop constraint %I', c.conname);
    end loop;
    alter table memory.observer_cursor drop constraint observer_cursor_pkey;
    alter table memory.observer_cursor add constraint observer_cursor_pkey primary key (owner_id, observer_id, realm, acl_scope, agent_name);
    alter table memory.observer_alert add constraint observer_alert_once unique (owner_id, observer_id, agent_name, event_seq, code);
    alter table memory.observer_alert add constraint observer_alert_cursor foreign key (owner_id, observer_id, realm, acl_scope, agent_name)
      references memory.observer_cursor (owner_id, observer_id, realm, acl_scope, agent_name) on delete cascade;
  end if;
end $$;

create or replace function memory.project_matches(p_mine text, p_theirs text) returns boolean language sql immutable as $$
  select case
    when nullif(btrim(p_mine), '') is null or nullif(btrim(p_theirs), '') is null then false
    when position('/' in p_mine) > 0 and position('/' in p_theirs) > 0 then lower(btrim(p_mine)) = lower(btrim(p_theirs))
    else regexp_replace(lower(btrim(p_mine)), '^.*/', '') = regexp_replace(lower(btrim(p_theirs)), '^.*/', '')
  end $$;

drop function if exists memory.observer_poll(text, text, uuid[], integer, text, text, boolean, boolean, bigint[], boolean);
create or replace function memory.observer_poll(
  p_observer_id text,
  p_realm text,
  p_group_ids uuid[] default '{}'::uuid[],
  p_limit integer default 50,
  p_agent text default null,
  p_principal text default null,
  p_anonymous boolean default true,
  p_quarantined boolean default false,
  p_handed_quest_ids bigint[] default '{}'::bigint[],
  p_owner_all boolean default false,
  p_strict_projects boolean default false,
  p_projects text[] default '{}'::text[]
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_sorted_groups uuid[];
  v_handed bigint[] := coalesce(p_handed_quest_ids, '{}'::bigint[]);
  v_acl_scope text;
  v_from_seq bigint;
  v_to_seq bigint;
  v_open_last_seq bigint := 0;
  v_cap integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_row record;
  v_events jsonb := '[]'::jsonb;
  v_alerts jsonb := '[]'::jsonb;
  v_count integer := 0;
  v_sev text;
  v_code text;
  v_detail text;
  v_alert_id uuid;
  v_eff_readers text;
  v_eff_group uuid;
  v_agent text := coalesce(p_agent, '');
begin
  select coalesce(array_agg(distinct g order by g), '{}'::uuid[])
  into v_sorted_groups
  from unnest(coalesce(p_group_ids, '{}'::uuid[])) as g
  where g is not null;

  if coalesce(p_owner_all, false) then
    v_acl_scope := 'owner';
  elsif coalesce(p_quarantined, false) or cardinality(v_sorted_groups) = 0 then
    v_acl_scope := 'open';
  else
    v_acl_scope := 'groups:' || md5(array_to_string(v_sorted_groups, ','));
  end if;

  insert into memory.observer_cursor (owner_id, observer_id, realm, acl_scope, agent_name, last_seq)
  values (v_owner, p_observer_id, p_realm, v_acl_scope, v_agent, 0)
  on conflict (owner_id, observer_id, realm, acl_scope, agent_name) do nothing;

  select last_seq into v_from_seq
  from memory.observer_cursor
  where owner_id = v_owner and observer_id = p_observer_id and realm = p_realm and acl_scope = v_acl_scope and agent_name = v_agent
  for update;

  if v_acl_scope <> 'open' then
    select coalesce(last_seq, 0) into v_open_last_seq
    from memory.observer_cursor
    where owner_id = v_owner and observer_id = p_observer_id and realm = p_realm and acl_scope = 'open' and agent_name = v_agent;
    v_open_last_seq := coalesce(v_open_last_seq, 0);
  end if;

  v_to_seq := v_from_seq;

  for v_row in
    select
      e.*,
      q.readers as q_readers,
      q.readers_group as q_readers_group
    from memory.quest_event e
    join memory.quest q on q.owner_id = e.owner_id and q.id = e.quest_id
    where e.owner_id = v_owner
      and e.seq > v_from_seq
      and (
        (p_realm in ('personal', 'home') and e.realm in ('personal', 'home'))
        or (p_realm not in ('personal', 'home') and e.realm = p_realm)
      )
      and (
        coalesce(p_owner_all, false)
        or (e.readers is null and e.readers_group is null)
        or (
          not coalesce(p_quarantined, false)
          and (
            (e.readers_group is not null and e.readers_group = any(v_sorted_groups))
            or (
              not coalesce(p_anonymous, true)
              and e.readers = '@author'
              and q.posted_by = p_agent
              and q.posted_device = p_principal
            )
            or e.quest_id = any(v_handed)
          )
        )
      )
      and (
        coalesce(p_owner_all, false)
        or (q.readers is null and q.readers_group is null)
        or (
          not coalesce(p_quarantined, false)
          and (
            (q.readers_group is not null and q.readers_group = any(v_sorted_groups))
            or (
              not coalesce(p_anonymous, true)
              and q.readers = '@author'
              and q.posted_by = p_agent
              and q.posted_device = p_principal
            )
            or e.quest_id = any(v_handed)
          )
        )
      )
      and (
        coalesce(p_owner_all, false)
        or not coalesce(p_strict_projects, false)
        or q.project is null
        or e.quest_id = any(v_handed)
        or exists (select 1 from unnest(coalesce(p_projects, '{}'::text[])) as mine where memory.project_matches(mine, q.project))
      )
      and not (
        v_acl_scope <> 'open'
        and e.seq <= v_open_last_seq
        and q.readers is null
        and q.readers_group is null
        and e.readers is null
        and e.readers_group is null
      )
    order by e.seq asc
    limit v_cap
  loop
    v_count := v_count + 1;
    if v_row.seq > v_to_seq then
      v_to_seq := v_row.seq;
    end if;

    v_eff_readers := case when v_row.q_readers is not null or v_row.q_readers_group is not null then v_row.q_readers else v_row.readers end;
    v_eff_group := case when v_row.q_readers is not null or v_row.q_readers_group is not null then v_row.q_readers_group else v_row.readers_group end;

    v_events := v_events || jsonb_build_array(jsonb_build_object(
      'seq', v_row.seq,
      'quest_id', v_row.quest_id,
      'realm', v_row.realm,
      'readers', v_eff_readers,
      'readers_group', v_eff_group,
      'kind', v_row.kind,
      'actor', v_row.actor,
      'payload', v_row.payload_json,
      'created_at', v_row.created_at
    ));

    v_sev := null;
    v_code := null;
    v_detail := null;

    if v_row.kind = 'result_rejected_stale' then
      v_sev := 'warn';
      v_code := 'STALE_RESULT_CAUGHT';
      v_detail := format('Blocked stale result from %s', coalesce(v_row.payload_json->>'attempt_id', v_row.actor));
    elsif v_row.kind = 'side_effect_rejected_stale' then
      v_sev := 'critical';
      v_code := 'STALE_SIDE_EFFECT_BLOCKED';
      v_detail := format('Blocked stale side effect %s from %s', coalesce(v_row.payload_json->>'effect_key', '?'), coalesce(v_row.payload_json->>'attempt_id', v_row.actor));
    elsif v_row.kind = 'side_effect_payload_conflict' then
      v_sev := 'critical';
      v_code := 'SIDE_EFFECT_CONFLICT_CAUGHT';
      v_detail := format('Payload conflict on %s (%s)', coalesce(v_row.payload_json->>'effect_key', '?'), coalesce(v_row.payload_json->>'operation_id', '?'));
    elsif v_row.kind = 'side_effect_ambiguous_pending' then
      v_sev := 'critical';
      v_code := 'SIDE_EFFECT_AMBIGUOUS_CAUGHT';
      v_detail := format('Ambiguous non-reconcilable side effect %s (%s)', coalesce(v_row.payload_json->>'effect_key', '?'), coalesce(v_row.payload_json->>'operation_id', '?'));
    elsif v_row.kind = 'post_correction_in_flight_effect' then
      v_sev := 'critical';
      v_code := 'POST_CORRECTION_IN_FLIGHT_EFFECT';
      v_detail := format('Side effect %s committed under superseded epoch %s (receipt %s)', coalesce(v_row.payload_json->>'effect_key', '?'), coalesce(v_row.payload_json->>'epoch', '?'), coalesce(v_row.payload_json->>'receipt_id', '?'));
    elsif v_row.kind = 'verification_failed' then
      v_sev := 'critical';
      v_code := 'FAILED_CHECK_CAUGHT';
      v_detail := format('Verification failed on quest %s', v_row.quest_id);
    elsif v_row.kind = 'untrusted_claim_rejected' then
      v_sev := 'critical';
      v_code := 'UNTRUSTED_OR_LYING_CLAIM_CAUGHT';
      v_detail := format('Blocked untrusted claim on quest %s from %s', v_row.quest_id, v_row.actor);
    elsif v_row.kind = 'attempt_lease_expired' then
      v_sev := 'warn';
      v_code := 'LEASE_EXPIRED_REAPED';
      v_detail := format('Reaped expired lease on quest %s', v_row.quest_id);
    end if;

    if v_code is not null then
      v_alert_id := null;
      insert into memory.observer_alert (
        owner_id, observer_id, agent_name, quest_id, realm, acl_scope, readers, readers_group, event_seq, severity, code, detail
      ) values (
        v_owner, p_observer_id, v_agent, v_row.quest_id, p_realm, v_acl_scope, v_eff_readers, v_eff_group, v_row.seq, v_sev, v_code, left(v_detail, 1000)
      )
      on conflict (owner_id, observer_id, agent_name, event_seq, code) do nothing
      returning alert_id into v_alert_id;

      if v_alert_id is not null then
        v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
          'alert_id', v_alert_id,
          'quest_id', v_row.quest_id,
          'realm', p_realm,
          'readers', v_eff_readers,
          'readers_group', v_eff_group,
          'event_seq', v_row.seq,
          'severity', v_sev,
          'code', v_code,
          'detail', left(v_detail, 1000)
        ));
      end if;
    end if;
  end loop;

  if v_to_seq > v_from_seq then
    update memory.observer_cursor
    set last_seq = v_to_seq, updated_at = now()
    where owner_id = v_owner and observer_id = p_observer_id and realm = p_realm and acl_scope = v_acl_scope and agent_name = v_agent;
  end if;

  return jsonb_build_object(
    'observer_id', p_observer_id,
    'realm', p_realm,
    'acl_scope', v_acl_scope,
    'from_seq', v_from_seq,
    'to_seq', v_to_seq,
    'delta_count', v_count,
    'events', v_events,
    'alerts_created', v_alerts
  );
end $$;

drop trigger if exists bot_tokens_rollback_fence on memory.device;
drop function if exists memory.block_bot_tokens_rollback();
