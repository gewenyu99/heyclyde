set lock_timeout = '5s';
set search_path = memory, extensions, public;

alter table memory.quest add column if not exists dedup_key text
  check (dedup_key is null or char_length(dedup_key) between 1 and 200);
alter table memory.quest add column if not exists epoch bigint not null default 1
  check (epoch >= 1);
alter table memory.quest add column if not exists current_directive_seq integer not null default 1
  check (current_directive_seq >= 1);
alter table memory.quest add column if not exists risk_tier text not null default 'low'
  check (risk_tier in ('low', 'medium', 'high'));

create unique index if not exists quest_active_dedup
  on memory.quest (
    owner_id,
    coalesce(case when lower(context) = 'home' then 'personal' else lower(context) end, 'personal'),
    coalesce(lower(project), ''),
    dedup_key
  )
  where dedup_key is not null and state not in ('done', 'abandoned');

create table if not exists memory.quest_transcript_turn (
  owner_id uuid not null default memory.owner_default(),
  turn_id text not null check (char_length(turn_id) between 1 and 120),
  parent_turn_id text,
  quest_id bigint not null,
  actor text not null check (char_length(actor) between 1 and 120),
  realm text not null check (realm in ('work', 'home', 'hobby', 'personal', 'both')),
  readers text check (readers is null or readers = '@author' or readers ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  readers_group uuid,
  sensitivity text not null default 'normal' check (sensitivity in ('normal', 'private', 'confidential')),
  content text not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  redacted_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (owner_id, turn_id),
  unique (owner_id, quest_id, turn_id),
  foreign key (owner_id, quest_id) references memory.quest (owner_id, id) on delete cascade,
  foreign key (owner_id, quest_id, parent_turn_id) references memory.quest_transcript_turn (owner_id, quest_id, turn_id) on delete set null (parent_turn_id)
);
create index if not exists quest_transcript_turn_quest
  on memory.quest_transcript_turn (owner_id, quest_id, created_at, turn_id);

create or replace function memory.quest_transcript_turn_immutable() returns trigger language plpgsql as $$
declare
  v_redacted_sha text := encode(sha256(convert_to('[redacted]', 'UTF8')), 'hex');
  v_allowed boolean := current_user <> 'memory_tenant'
    or coalesce(current_setting('memory.redact_scrub', true), '') = 'on'
    or coalesce(current_setting('memory.decided_by', true), '') = 'owner';
begin
  if old.parent_turn_id is not null
    and new.parent_turn_id is null
    and (new.owner_id, new.turn_id, new.quest_id, new.actor, new.realm, new.readers, new.readers_group, new.sensitivity, new.content, new.content_sha256, new.redacted_at, new.created_at)
      is not distinct from (old.owner_id, old.turn_id, old.quest_id, old.actor, old.realm, old.readers, old.readers_group, old.sensitivity, old.content, old.content_sha256, old.redacted_at, old.created_at)
  then
    return new;
  end if;
  if v_allowed
    and new.redacted_at is not null
    and new.content = '[redacted]'
    and new.content_sha256 = v_redacted_sha
    and (new.owner_id, new.turn_id, new.parent_turn_id, new.quest_id, new.actor, new.realm, new.readers, new.readers_group, new.sensitivity, new.created_at)
      is not distinct from (old.owner_id, old.turn_id, old.parent_turn_id, old.quest_id, old.actor, old.realm, old.readers, old.readers_group, old.sensitivity, old.created_at)
  then
    return new;
  end if;
  raise exception 'quest_transcript_turn rows are append-only and may only transition to a redaction tombstone' using errcode = '23514';
end $$;
drop trigger if exists quest_transcript_turn_immutable on memory.quest_transcript_turn;
create trigger quest_transcript_turn_immutable before update on memory.quest_transcript_turn
  for each row execute function memory.quest_transcript_turn_immutable();

create table if not exists memory.quest_directive (
  owner_id uuid not null default memory.owner_default(),
  directive_id text not null check (char_length(directive_id) between 1 and 120),
  quest_id bigint not null,
  seq integer not null check (seq >= 1),
  status text not null check (status in ('active', 'superseded')),
  supersedes_directive_id text,
  source_turn_id text not null,
  summary text not null check (char_length(summary) between 1 and 500),
  spec_json jsonb not null default '{}'::jsonb check (jsonb_typeof(spec_json) = 'object'),
  realm text not null check (realm in ('work', 'home', 'hobby', 'personal', 'both')),
  readers text check (readers is null or readers = '@author' or readers ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  readers_group uuid,
  created_at timestamptz not null default now(),
  primary key (owner_id, directive_id),
  unique (owner_id, quest_id, directive_id),
  unique (owner_id, quest_id, seq),
  foreign key (owner_id, quest_id) references memory.quest (owner_id, id) on delete cascade,
  foreign key (owner_id, quest_id, supersedes_directive_id) references memory.quest_directive (owner_id, quest_id, directive_id) on delete set null (supersedes_directive_id),
  foreign key (owner_id, quest_id, source_turn_id) references memory.quest_transcript_turn (owner_id, quest_id, turn_id)
);
create unique index if not exists quest_directive_one_active
  on memory.quest_directive (owner_id, quest_id)
  where status = 'active';
create index if not exists quest_directive_quest_seq
  on memory.quest_directive (owner_id, quest_id, seq desc);

create table if not exists memory.quest_side_effect (
  owner_id uuid not null default memory.owner_default(),
  quest_id bigint not null,
  effect_key text not null check (char_length(effect_key) between 1 and 200),
  operation_id text not null check (char_length(operation_id) between 1 and 120),
  attempt_id text not null check (char_length(attempt_id) between 1 and 120),
  epoch bigint not null check (epoch >= 1),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  reconcilable boolean not null default true,
  status text not null check (status in (
    'in_flight',
    'committed',
    'ambiguous_pending_verification',
    'committed_under_superseded_epoch',
    'compensated'
  )),
  receipt_id text check (receipt_id is null or char_length(receipt_id) between 1 and 200),
  in_flight_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, quest_id, effect_key),
  unique (owner_id, operation_id),
  foreign key (owner_id, quest_id) references memory.quest (owner_id, id) on delete cascade,
  check (status not in ('committed', 'committed_under_superseded_epoch') or receipt_id is not null)
);
create index if not exists quest_side_effect_in_flight
  on memory.quest_side_effect (owner_id, status, in_flight_expires_at)
  where status = 'in_flight';

create or replace function memory.quest_side_effect_reconcilable_guard() returns trigger language plpgsql as $$
begin
  if old.reconcilable = false and new.reconcilable = true then
    raise exception 'reconcilable cannot be relaxed from false to true' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists quest_side_effect_reconcilable_guard on memory.quest_side_effect;
create trigger quest_side_effect_reconcilable_guard before update on memory.quest_side_effect
  for each row execute function memory.quest_side_effect_reconcilable_guard();

create table if not exists memory.quest_event (
  seq bigserial primary key,
  commit_xid xid8 not null default pg_current_xact_id(),
  owner_id uuid not null default memory.owner_default(),
  quest_id bigint not null,
  realm text not null check (realm in ('work', 'home', 'hobby', 'personal', 'both')),
  readers text check (readers is null or readers = '@author' or readers ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  readers_group uuid,
  kind text not null check (char_length(kind) between 1 and 80),
  actor text not null check (char_length(actor) between 1 and 120),
  payload_json jsonb not null default '{}'::jsonb check (jsonb_typeof(payload_json) = 'object'),
  created_at timestamptz not null default now(),
  foreign key (owner_id, quest_id) references memory.quest (owner_id, id) on delete cascade
);
create index if not exists quest_event_realm_seq
  on memory.quest_event (owner_id, realm, seq);
create index if not exists quest_event_quest_seq
  on memory.quest_event (owner_id, quest_id, seq);

create table if not exists memory.observer_cursor (
  owner_id uuid not null default memory.owner_default(),
  observer_id text not null check (char_length(observer_id) between 1 and 120),
  realm text not null check (realm in ('work', 'home', 'hobby', 'personal', 'both')),
  acl_scope text not null default 'open' check (char_length(acl_scope) between 1 and 80),
  last_seq bigint not null default 0 check (last_seq >= 0),
  updated_at timestamptz not null default now(),
  primary key (owner_id, observer_id, realm, acl_scope)
);

create table if not exists memory.observer_alert (
  owner_id uuid not null default memory.owner_default(),
  alert_id uuid not null default gen_random_uuid(),
  observer_id text not null check (char_length(observer_id) between 1 and 120),
  quest_id bigint not null,
  realm text not null check (realm in ('work', 'home', 'hobby', 'personal', 'both')),
  acl_scope text not null default 'open' check (char_length(acl_scope) between 1 and 80),
  readers text check (readers is null or readers = '@author' or readers ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  readers_group uuid,
  event_seq bigint not null check (event_seq >= 1),
  severity text not null check (severity in ('info', 'warn', 'critical')),
  code text not null check (char_length(code) between 1 and 80),
  detail text not null check (char_length(detail) between 1 and 1000),
  created_at timestamptz not null default now(),
  primary key (owner_id, alert_id),
  unique (owner_id, observer_id, event_seq, code),
  foreign key (owner_id, observer_id, realm, acl_scope) references memory.observer_cursor (owner_id, observer_id, realm, acl_scope) on delete cascade,
  foreign key (owner_id, quest_id) references memory.quest (owner_id, id) on delete cascade
);
create index if not exists observer_alert_recent
  on memory.observer_alert (owner_id, observer_id, realm, event_seq desc);

do $$
declare
  t text;
  roles text := case when exists (select 1 from pg_roles where rolname = 'memory_console') then 'memory_tenant, memory_console' else 'memory_tenant' end;
begin
  foreach t in array array['quest_transcript_turn', 'quest_directive', 'quest_side_effect', 'quest_event', 'observer_cursor', 'observer_alert'] loop
    execute format('alter table memory.%I enable row level security', t);
    execute format('alter table memory.%I force row level security', t);
    execute format('drop policy if exists tenant on memory.%I', t);
    execute format('create policy tenant on memory.%I for all to %s using (owner_id = (select memory.tenant())) with check (owner_id = (select memory.tenant()))', t, roles);
    execute format('revoke all on memory.%I from %s', t, roles);
    execute format('grant select, insert, update, delete on memory.%I to %s', t, roles);
  end loop;
  execute format('grant usage, select on sequence memory.quest_event_seq_seq to %s', roles);
end $$;

create or replace function memory.quest_emit_event(
  p_quest_id bigint,
  p_realm text,
  p_readers text,
  p_readers_group uuid,
  p_kind text,
  p_actor text,
  p_payload jsonb default '{}'::jsonb
) returns bigint language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_seq bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('memory.quest_event:' || v_owner::text, 0));
  insert into memory.quest_event (owner_id, quest_id, realm, readers, readers_group, kind, actor, payload_json)
  values (v_owner, p_quest_id, p_realm, p_readers, p_readers_group, p_kind, p_actor, coalesce(p_payload, '{}'::jsonb))
  returning seq into v_seq;
  return v_seq;
end $$;

create or replace function memory.quest_record_initial_directive(
  p_quest_id bigint,
  p_actor text,
  p_turn_id text,
  p_content text,
  p_summary text,
  p_spec_json jsonb,
  p_directive_id text default null,
  p_sensitivity text default 'normal'
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_quest record;
  v_dir_id text;
  v_sha text;
  v_ev_seq bigint;
begin
  select * into v_quest
  from memory.quest
  where owner_id = v_owner and id = p_quest_id
  for update;

  if not found then
    raise exception 'No quest %', p_quest_id using errcode = 'P0404';
  end if;

  if v_quest.state in ('done', 'abandoned') then
    raise exception 'Quest % is terminal (%)', p_quest_id, v_quest.state using errcode = 'P0409';
  end if;

  v_sha := encode(sha256(convert_to(p_content, 'UTF8')), 'hex');

  insert into memory.quest_transcript_turn (
    owner_id, turn_id, parent_turn_id, quest_id, actor, realm, readers, readers_group, sensitivity, content, content_sha256
  ) values (
    v_owner, p_turn_id, null, p_quest_id, p_actor, v_quest.context, v_quest.readers, v_quest.readers_group, p_sensitivity, p_content, v_sha
  );

  v_dir_id := coalesce(nullif(btrim(p_directive_id), ''), 'dir_' || replace(gen_random_uuid()::text, '-', ''));

  insert into memory.quest_directive (
    owner_id, directive_id, quest_id, seq, status, supersedes_directive_id, source_turn_id, summary, spec_json, realm, readers, readers_group
  ) values (
    v_owner, v_dir_id, p_quest_id, 1, 'active', null, p_turn_id, p_summary, coalesce(p_spec_json, '{}'::jsonb),
    v_quest.context, v_quest.readers, v_quest.readers_group
  );

  v_ev_seq := memory.quest_emit_event(
    p_quest_id,
    v_quest.context,
    v_quest.readers,
    v_quest.readers_group,
    'directive_recorded',
    p_actor,
    jsonb_build_object(
      'directive_id', v_dir_id,
      'directive_seq', 1,
      'epoch', v_quest.epoch,
      'source_turn_id', p_turn_id
    )
  );

  return jsonb_build_object(
    'quest_id', p_quest_id,
    'turn_id', p_turn_id,
    'directive_id', v_dir_id,
    'directive_seq', 1,
    'epoch', v_quest.epoch,
    'event_seq', v_ev_seq
  );
end $$;

create or replace function memory.quest_record_correction(
  p_quest_id bigint,
  p_actor text,
  p_turn_id text,
  p_parent_turn_id text,
  p_content text,
  p_summary text,
  p_spec_json jsonb,
  p_directive_id text default null,
  p_sensitivity text default 'normal'
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_quest record;
  v_prev record;
  v_next_seq integer;
  v_next_epoch bigint;
  v_dir_id text;
  v_sha text;
  v_ev_seq bigint;
  v_fenced_claimer text;
  v_fenced_session text;
begin
  select * into v_quest
  from memory.quest
  where owner_id = v_owner and id = p_quest_id
  for update;

  if not found then
    raise exception 'No quest %', p_quest_id using errcode = 'P0404';
  end if;

  if v_quest.state in ('done', 'abandoned') then
    raise exception 'Quest % is terminal (%)', p_quest_id, v_quest.state using errcode = 'P0409';
  end if;

  v_sha := encode(sha256(convert_to(p_content, 'UTF8')), 'hex');

  insert into memory.quest_transcript_turn (
    owner_id, turn_id, parent_turn_id, quest_id, actor, realm, readers, readers_group, sensitivity, content, content_sha256
  ) values (
    v_owner, p_turn_id, p_parent_turn_id, p_quest_id, p_actor, v_quest.context, v_quest.readers, v_quest.readers_group, p_sensitivity, p_content, v_sha
  );

  select directive_id, seq into v_prev
  from memory.quest_directive
  where owner_id = v_owner and quest_id = p_quest_id and status = 'active'
  for update;

  if found then
    update memory.quest_directive
    set status = 'superseded'
    where owner_id = v_owner and directive_id = v_prev.directive_id;
    v_next_seq := greatest(v_quest.current_directive_seq, v_prev.seq) + 1;
  else
    v_next_seq := v_quest.current_directive_seq + 1;
  end if;

  v_dir_id := coalesce(nullif(btrim(p_directive_id), ''), 'dir_' || replace(gen_random_uuid()::text, '-', ''));
  v_next_epoch := v_quest.epoch + 1;
  v_fenced_claimer := v_quest.claimed_by;
  v_fenced_session := v_quest.claimed_session;

  insert into memory.quest_directive (
    owner_id, directive_id, quest_id, seq, status, supersedes_directive_id, source_turn_id, summary, spec_json, realm, readers, readers_group
  ) values (
    v_owner, v_dir_id, p_quest_id, v_next_seq, 'active', v_prev.directive_id, p_turn_id, p_summary, coalesce(p_spec_json, '{}'::jsonb),
    v_quest.context, v_quest.readers, v_quest.readers_group
  );

  update memory.quest
  set
    epoch = v_next_epoch,
    current_directive_seq = v_next_seq,
    state = 'open',
    claimed_by = null,
    claimed_device = null,
    claimed_session = null,
    claimed_at = null,
    dispatch_id = null,
    dispatch_run = null,
    lease_until = null,
    updated_at = now()
  where owner_id = v_owner and id = p_quest_id;

  v_ev_seq := memory.quest_emit_event(
    p_quest_id,
    v_quest.context,
    v_quest.readers,
    v_quest.readers_group,
    'directive_superseded',
    p_actor,
    jsonb_build_object(
      'old_directive_id', v_prev.directive_id,
      'old_directive_seq', coalesce(v_prev.seq, v_quest.current_directive_seq),
      'new_directive_id', v_dir_id,
      'new_directive_seq', v_next_seq,
      'old_epoch', v_quest.epoch,
      'new_epoch', v_next_epoch,
      'source_turn_id', p_turn_id,
      'fenced_claimer', v_fenced_claimer,
      'fenced_session', v_fenced_session
    )
  );

  return jsonb_build_object(
    'quest_id', p_quest_id,
    'turn_id', p_turn_id,
    'old_directive_id', v_prev.directive_id,
    'directive_id', v_dir_id,
    'directive_seq', v_next_seq,
    'epoch', v_next_epoch,
    'fenced_claimer', v_fenced_claimer,
    'fenced_session', v_fenced_session,
    'event_seq', v_ev_seq
  );
end $$;

create or replace function memory.quest_check_fence(
  p_quest_id bigint,
  p_expected_epoch bigint,
  p_expected_directive_seq integer default null,
  p_actor text default 'worker',
  p_kind text default 'result_rejected_stale',
  p_attempt_id text default null
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_quest record;
  v_reasons text[] := '{}'::text[];
  v_ev_seq bigint;
begin
  select * into v_quest
  from memory.quest
  where owner_id = v_owner and id = p_quest_id
  for update;

  if not found then
    raise exception 'No quest %', p_quest_id using errcode = 'P0404';
  end if;

  if v_quest.epoch <> p_expected_epoch then
    v_reasons := array_append(v_reasons, format('epoch mismatch (submitted=%s, current=%s)', p_expected_epoch, v_quest.epoch));
  end if;
  if p_expected_directive_seq is not null and v_quest.current_directive_seq <> p_expected_directive_seq then
    v_reasons := array_append(v_reasons, format('directive_seq mismatch (submitted=%s, current=%s)', p_expected_directive_seq, v_quest.current_directive_seq));
  end if;
  if v_quest.state in ('done', 'abandoned') then
    v_reasons := array_append(v_reasons, format('quest is terminal (%s)', v_quest.state));
  end if;

  if cardinality(v_reasons) > 0 then
    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      p_kind,
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'submitted_epoch', p_expected_epoch,
        'current_epoch', v_quest.epoch,
        'submitted_directive_seq', p_expected_directive_seq,
        'current_directive_seq', v_quest.current_directive_seq,
        'state', v_quest.state,
        'reasons', to_jsonb(v_reasons)
      )
    );
    return jsonb_build_object(
      'ok', false,
      'code', case when p_kind = 'result_rejected_stale' then 'STALE_RESULT_REJECTED' else 'STALE_FENCING_TOKEN' end,
      'current_epoch', v_quest.epoch,
      'current_directive_seq', v_quest.current_directive_seq,
      'state', v_quest.state,
      'reasons', to_jsonb(v_reasons),
      'event_seq', v_ev_seq
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'epoch', v_quest.epoch,
    'current_directive_seq', v_quest.current_directive_seq,
    'state', v_quest.state
  );
end $$;

create or replace function memory.quest_side_effect_begin(
  p_quest_id bigint,
  p_effect_key text,
  p_operation_id text,
  p_attempt_id text,
  p_epoch bigint,
  p_expected_directive_seq integer,
  p_payload_sha256 text,
  p_reconcilable boolean default true,
  p_actor text default 'worker',
  p_ttl_seconds integer default 300
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_quest record;
  v_existing record;
  v_effective_reconcilable boolean;
  v_reasons text[] := '{}'::text[];
  v_ev_seq bigint;
  v_expires timestamptz;
begin
  select * into v_quest
  from memory.quest
  where owner_id = v_owner and id = p_quest_id
  for update;

  if not found then
    raise exception 'No quest %', p_quest_id using errcode = 'P0404';
  end if;

  if v_quest.epoch <> p_epoch then
    v_reasons := array_append(v_reasons, format('epoch mismatch (submitted=%s, current=%s)', p_epoch, v_quest.epoch));
  end if;
  if p_expected_directive_seq is not null and v_quest.current_directive_seq <> p_expected_directive_seq then
    v_reasons := array_append(v_reasons, format('directive_seq mismatch (submitted=%s, current=%s)', p_expected_directive_seq, v_quest.current_directive_seq));
  end if;
  if v_quest.state in ('done', 'abandoned') then
    v_reasons := array_append(v_reasons, format('quest is terminal (%s)', v_quest.state));
  end if;

  if cardinality(v_reasons) > 0 then
    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      'side_effect_rejected_stale',
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'epoch', p_epoch,
        'current_epoch', v_quest.epoch,
        'effect_key', p_effect_key,
        'operation_id', p_operation_id,
        'reasons', to_jsonb(v_reasons)
      )
    );
    return jsonb_build_object(
      'outcome', 'stale',
      'code', 'STALE_FENCING_TOKEN',
      'current_epoch', v_quest.epoch,
      'current_directive_seq', v_quest.current_directive_seq,
      'reasons', to_jsonb(v_reasons),
      'event_seq', v_ev_seq
    );
  end if;

  select * into v_existing
  from memory.quest_side_effect
  where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key
  for update;

  if not found then
    v_expires := now() + make_interval(secs => greatest(coalesce(p_ttl_seconds, 300), 1));
    insert into memory.quest_side_effect (
      owner_id, quest_id, effect_key, operation_id, attempt_id, epoch, payload_sha256, reconcilable, status, in_flight_expires_at
    ) values (
      v_owner, p_quest_id, p_effect_key, p_operation_id, p_attempt_id, p_epoch, p_payload_sha256, p_reconcilable, 'in_flight', v_expires
    );
    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      'side_effect_in_flight',
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'epoch', p_epoch,
        'effect_key', p_effect_key,
        'operation_id', p_operation_id,
        'reconcilable', p_reconcilable
      )
    );
    return jsonb_build_object(
      'outcome', 'proceed',
      'status', 'in_flight',
      'operation_id', p_operation_id,
      'reconcilable', p_reconcilable,
      'payload_sha256', p_payload_sha256,
      'in_flight_expires_at', v_expires,
      'event_seq', v_ev_seq
    );
  end if;

  v_effective_reconcilable := v_existing.reconcilable and p_reconcilable;

  if v_existing.status in ('committed', 'committed_under_superseded_epoch', 'compensated') then
    if v_existing.payload_sha256 <> p_payload_sha256 then
      v_ev_seq := memory.quest_emit_event(
        p_quest_id,
        v_quest.context,
        v_quest.readers,
        v_quest.readers_group,
        'side_effect_payload_conflict',
        p_actor,
        jsonb_build_object(
          'attempt_id', p_attempt_id,
          'epoch', p_epoch,
          'effect_key', p_effect_key,
          'operation_id', v_existing.operation_id,
          'existing_payload_sha256', v_existing.payload_sha256,
          'incoming_payload_sha256', p_payload_sha256,
          'status', v_existing.status
        )
      );
      return jsonb_build_object(
        'outcome', 'payload_conflict',
        'code', 'SIDE_EFFECT_PAYLOAD_CONFLICT',
        'operation_id', v_existing.operation_id,
        'existing_payload_sha256', v_existing.payload_sha256,
        'incoming_payload_sha256', p_payload_sha256,
        'status', v_existing.status,
        'event_seq', v_ev_seq
      );
    end if;
    if v_existing.status = 'compensated' then
      return jsonb_build_object(
        'outcome', 'compensated',
        'operation_id', v_existing.operation_id,
        'receipt_id', v_existing.receipt_id,
        'status', v_existing.status
      );
    end if;
    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      'side_effect_deduplicated',
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'epoch', p_epoch,
        'effect_key', p_effect_key,
        'operation_id', v_existing.operation_id,
        'original_receipt_id', v_existing.receipt_id,
        'original_attempt_id', v_existing.attempt_id,
        'original_epoch', v_existing.epoch
      )
    );
    return jsonb_build_object(
      'outcome', 'deduplicated',
      'operation_id', v_existing.operation_id,
      'receipt_id', v_existing.receipt_id,
      'status', v_existing.status,
      'original_attempt_id', v_existing.attempt_id,
      'original_epoch', v_existing.epoch,
      'event_seq', v_ev_seq
    );
  end if;

  if v_existing.status = 'ambiguous_pending_verification' then
    if v_existing.payload_sha256 <> p_payload_sha256 then
      v_ev_seq := memory.quest_emit_event(
        p_quest_id,
        v_quest.context,
        v_quest.readers,
        v_quest.readers_group,
        'side_effect_payload_conflict',
        p_actor,
        jsonb_build_object(
          'attempt_id', p_attempt_id,
          'epoch', p_epoch,
          'effect_key', p_effect_key,
          'operation_id', v_existing.operation_id,
          'existing_payload_sha256', v_existing.payload_sha256,
          'incoming_payload_sha256', p_payload_sha256,
          'status', v_existing.status
        )
      );
      return jsonb_build_object(
        'outcome', 'payload_conflict',
        'code', 'SIDE_EFFECT_PAYLOAD_CONFLICT',
        'operation_id', v_existing.operation_id,
        'existing_payload_sha256', v_existing.payload_sha256,
        'incoming_payload_sha256', p_payload_sha256,
        'event_seq', v_ev_seq
      );
    end if;
    return jsonb_build_object(
      'outcome', 'ambiguous_hold',
      'code', 'SIDE_EFFECT_AMBIGUOUS_PENDING',
      'operation_id', v_existing.operation_id,
      'reconcilable', v_effective_reconcilable
    );
  end if;

  if not v_effective_reconcilable then
    if v_existing.payload_sha256 <> p_payload_sha256 then
      v_ev_seq := memory.quest_emit_event(
        p_quest_id,
        v_quest.context,
        v_quest.readers,
        v_quest.readers_group,
        'side_effect_payload_conflict',
        p_actor,
        jsonb_build_object(
          'attempt_id', p_attempt_id,
          'epoch', p_epoch,
          'effect_key', p_effect_key,
          'operation_id', v_existing.operation_id,
          'existing_payload_sha256', v_existing.payload_sha256,
          'incoming_payload_sha256', p_payload_sha256,
          'status', v_existing.status
        )
      );
      return jsonb_build_object(
        'outcome', 'payload_conflict',
        'code', 'SIDE_EFFECT_PAYLOAD_CONFLICT',
        'operation_id', v_existing.operation_id,
        'existing_payload_sha256', v_existing.payload_sha256,
        'incoming_payload_sha256', p_payload_sha256,
        'event_seq', v_ev_seq
      );
    end if;
    update memory.quest_side_effect
    set status = 'ambiguous_pending_verification', reconcilable = false, updated_at = now()
    where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key;
    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      'side_effect_ambiguous_pending',
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'epoch', p_epoch,
        'effect_key', p_effect_key,
        'operation_id', v_existing.operation_id
      )
    );
    return jsonb_build_object(
      'outcome', 'ambiguous_hold',
      'code', 'SIDE_EFFECT_AMBIGUOUS_PENDING',
      'operation_id', v_existing.operation_id,
      'reconcilable', false,
      'event_seq', v_ev_seq
    );
  end if;

  return jsonb_build_object(
    'outcome', 'reconcile_required',
    'operation_id', v_existing.operation_id,
    'existing_attempt_id', v_existing.attempt_id,
    'existing_epoch', v_existing.epoch,
    'existing_payload_sha256', v_existing.payload_sha256,
    'in_flight_expires_at', v_existing.in_flight_expires_at,
    'expired', (v_existing.in_flight_expires_at is not null and v_existing.in_flight_expires_at <= now()),
    'reconcilable', true
  );
end $$;

create or replace function memory.quest_side_effect_commit(
  p_quest_id bigint,
  p_effect_key text,
  p_operation_id text,
  p_attempt_id text,
  p_epoch bigint,
  p_receipt_id text,
  p_payload_sha256 text,
  p_reconciled boolean default false,
  p_actor text default 'worker',
  p_expected_payload_sha256 text default null
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_quest record;
  v_existing record;
  v_ev_seq bigint;
begin
  select * into v_quest
  from memory.quest
  where owner_id = v_owner and id = p_quest_id
  for update;

  if not found then
    raise exception 'No quest %', p_quest_id using errcode = 'P0404';
  end if;

  select * into v_existing
  from memory.quest_side_effect
  where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key and operation_id = p_operation_id
  for update;

  if not found then
    raise exception 'No side effect % for quest %', p_effect_key, p_quest_id using errcode = 'P0404';
  end if;

  if v_existing.status <> 'in_flight' then
    return jsonb_build_object(
      'outcome', 'already_settled',
      'status', v_existing.status,
      'receipt_id', v_existing.receipt_id,
      'payload_sha256', v_existing.payload_sha256,
      'epoch', v_existing.epoch,
      'attempt_id', v_existing.attempt_id,
      'operation_id', v_existing.operation_id
    );
  end if;

  if v_existing.attempt_id <> p_attempt_id or v_existing.epoch <> p_epoch then
    return jsonb_build_object(
      'outcome', 'ownership_mismatch',
      'status', v_existing.status,
      'receipt_id', v_existing.receipt_id,
      'epoch', v_existing.epoch,
      'attempt_id', v_existing.attempt_id,
      'operation_id', v_existing.operation_id
    );
  end if;

  if v_quest.epoch <> p_epoch or v_quest.state in ('done', 'abandoned') then
    update memory.quest_side_effect
    set
      status = 'committed_under_superseded_epoch',
      receipt_id = p_receipt_id,
      attempt_id = p_attempt_id,
      epoch = p_epoch,
      payload_sha256 = p_payload_sha256,
      in_flight_expires_at = null,
      updated_at = now()
    where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key;

    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      'post_correction_in_flight_effect',
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'epoch', p_epoch,
        'current_epoch', v_quest.epoch,
        'effect_key', p_effect_key,
        'operation_id', p_operation_id,
        'receipt_id', p_receipt_id,
        'reconciled', p_reconciled
      )
    );

    return jsonb_build_object(
      'outcome', 'committed_under_superseded_epoch',
      'code', 'POST_CORRECTION_IN_FLIGHT_EFFECT',
      'operation_id', p_operation_id,
      'receipt_id', p_receipt_id,
      'epoch', p_epoch,
      'current_epoch', v_quest.epoch,
      'event_seq', v_ev_seq
    );
  end if;

  update memory.quest_side_effect
  set
    status = 'committed',
    receipt_id = p_receipt_id,
    attempt_id = p_attempt_id,
    epoch = p_epoch,
    payload_sha256 = p_payload_sha256,
    in_flight_expires_at = null,
    updated_at = now()
  where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key;

  if p_expected_payload_sha256 is not null and p_expected_payload_sha256 <> p_payload_sha256 then
    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      'side_effect_payload_conflict',
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'epoch', p_epoch,
        'effect_key', p_effect_key,
        'operation_id', p_operation_id,
        'receipt_id', p_receipt_id,
        'existing_payload_sha256', p_payload_sha256,
        'incoming_payload_sha256', p_expected_payload_sha256
      )
    );
    return jsonb_build_object(
      'outcome', 'payload_conflict',
      'code', 'SIDE_EFFECT_PAYLOAD_CONFLICT',
      'operation_id', p_operation_id,
      'receipt_id', p_receipt_id,
      'existing_payload_sha256', p_payload_sha256,
      'incoming_payload_sha256', p_expected_payload_sha256,
      'event_seq', v_ev_seq
    );
  end if;

  v_ev_seq := memory.quest_emit_event(
    p_quest_id,
    v_quest.context,
    v_quest.readers,
    v_quest.readers_group,
    case when p_reconciled then 'side_effect_reconciled' else 'side_effect_committed' end,
    p_actor,
    jsonb_build_object(
      'attempt_id', p_attempt_id,
      'epoch', p_epoch,
      'effect_key', p_effect_key,
      'operation_id', p_operation_id,
      'receipt_id', p_receipt_id
    )
  );

  return jsonb_build_object(
    'outcome', case when p_reconciled then 'reconciled' else 'committed' end,
    'operation_id', p_operation_id,
    'receipt_id', p_receipt_id,
    'epoch', p_epoch,
    'event_seq', v_ev_seq
  );
end $$;

create or replace function memory.quest_side_effect_reclaim_phantom(
  p_quest_id bigint,
  p_effect_key text,
  p_operation_id text,
  p_attempt_id text,
  p_epoch bigint,
  p_expected_directive_seq integer,
  p_payload_sha256 text,
  p_actor text default 'worker',
  p_ttl_seconds integer default 300,
  p_force_pre_expiry boolean default false
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_quest record;
  v_existing record;
  v_ev_seq bigint;
  v_expires timestamptz;
begin
  select * into v_quest
  from memory.quest
  where owner_id = v_owner and id = p_quest_id
  for update;

  if not found then
    raise exception 'No quest %', p_quest_id using errcode = 'P0404';
  end if;

  select * into v_existing
  from memory.quest_side_effect
  where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key and operation_id = p_operation_id
  for update;

  if not found then
    raise exception 'No side effect % for quest %', p_effect_key, p_quest_id using errcode = 'P0404';
  end if;

  if v_existing.status <> 'in_flight' then
    return jsonb_build_object(
      'outcome', 'already_settled',
      'status', v_existing.status,
      'receipt_id', v_existing.receipt_id,
      'payload_sha256', v_existing.payload_sha256,
      'epoch', v_existing.epoch,
      'attempt_id', v_existing.attempt_id,
      'operation_id', v_existing.operation_id
    );
  end if;

  if v_existing.reconcilable = false then
    update memory.quest_side_effect
    set status = 'ambiguous_pending_verification', updated_at = now()
    where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key;

    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      'side_effect_ambiguous_pending',
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'epoch', p_epoch,
        'effect_key', p_effect_key,
        'operation_id', v_existing.operation_id
      )
    );
    return jsonb_build_object(
      'outcome', 'ambiguous_hold',
      'code', 'SIDE_EFFECT_AMBIGUOUS_PENDING',
      'operation_id', v_existing.operation_id,
      'event_seq', v_ev_seq
    );
  end if;

  if v_quest.epoch <> p_epoch
    or (p_expected_directive_seq is not null and v_quest.current_directive_seq <> p_expected_directive_seq)
    or v_quest.state in ('done', 'abandoned')
  then
    if v_existing.attempt_id = p_attempt_id and v_existing.epoch = p_epoch then
      delete from memory.quest_side_effect
      where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key and status = 'in_flight' and reconcilable = true;
    end if;
    v_ev_seq := memory.quest_emit_event(
      p_quest_id,
      v_quest.context,
      v_quest.readers,
      v_quest.readers_group,
      'side_effect_rejected_stale',
      p_actor,
      jsonb_build_object(
        'attempt_id', p_attempt_id,
        'epoch', p_epoch,
        'current_epoch', v_quest.epoch,
        'effect_key', p_effect_key,
        'operation_id', p_operation_id,
        'phase', 'phantom_reclaim'
      )
    );
    return jsonb_build_object(
      'outcome', 'stale',
      'code', 'STALE_FENCING_TOKEN',
      'current_epoch', v_quest.epoch,
      'event_seq', v_ev_seq
    );
  end if;

  if not p_force_pre_expiry
    and v_existing.in_flight_expires_at is not null
    and v_existing.in_flight_expires_at > now()
  then
    return jsonb_build_object(
      'outcome', 'wait_in_flight_ttl',
      'operation_id', v_existing.operation_id,
      'in_flight_expires_at', v_existing.in_flight_expires_at
    );
  end if;

  v_expires := now() + make_interval(secs => greatest(coalesce(p_ttl_seconds, 300), 1));
  update memory.quest_side_effect
  set
    attempt_id = p_attempt_id,
    epoch = p_epoch,
    payload_sha256 = p_payload_sha256,
    in_flight_expires_at = v_expires,
    updated_at = now()
  where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key;

  v_ev_seq := memory.quest_emit_event(
    p_quest_id,
    v_quest.context,
    v_quest.readers,
    v_quest.readers_group,
    'side_effect_phantom_reclaimed',
    p_actor,
    jsonb_build_object(
      'attempt_id', p_attempt_id,
      'epoch', p_epoch,
      'previous_attempt_id', v_existing.attempt_id,
      'previous_epoch', v_existing.epoch,
      'effect_key', p_effect_key,
      'operation_id', p_operation_id
    )
  );

  return jsonb_build_object(
    'outcome', 'reclaimed',
    'reclaimed', true,
    'operation_id', p_operation_id,
    'in_flight_expires_at', v_expires,
    'event_seq', v_ev_seq
  );
end $$;

create or replace function memory.quest_side_effect_abort_pre_dispatch(
  p_quest_id bigint,
  p_effect_key text,
  p_operation_id text,
  p_attempt_id text,
  p_epoch bigint
) returns boolean language plpgsql as $$
declare
  v_deleted integer;
begin
  delete from memory.quest_side_effect
  where owner_id = memory.owner_default()
    and quest_id = p_quest_id
    and effect_key = p_effect_key
    and operation_id = p_operation_id
    and attempt_id = p_attempt_id
    and epoch = p_epoch
    and status = 'in_flight';
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end $$;

create or replace function memory.quest_side_effect_compensate(
  p_quest_id bigint,
  p_effect_key text,
  p_actor text,
  p_reason text default null
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_quest record;
  v_existing record;
  v_ev_seq bigint;
begin
  select * into v_quest
  from memory.quest
  where owner_id = v_owner and id = p_quest_id
  for update;

  if not found then
    raise exception 'No quest %', p_quest_id using errcode = 'P0404';
  end if;

  select * into v_existing
  from memory.quest_side_effect
  where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key
  for update;

  if not found then
    raise exception 'No side effect % for quest %', p_effect_key, p_quest_id using errcode = 'P0404';
  end if;

  if v_existing.status not in ('committed', 'committed_under_superseded_epoch', 'ambiguous_pending_verification') then
    raise exception 'Cannot compensate side effect in status %', v_existing.status using errcode = 'P0409';
  end if;

  update memory.quest_side_effect
  set status = 'compensated', in_flight_expires_at = null, updated_at = now()
  where owner_id = v_owner and quest_id = p_quest_id and effect_key = p_effect_key;

  v_ev_seq := memory.quest_emit_event(
    p_quest_id,
    v_quest.context,
    v_quest.readers,
    v_quest.readers_group,
    'side_effect_compensated',
    p_actor,
    jsonb_build_object(
      'effect_key', p_effect_key,
      'operation_id', v_existing.operation_id,
      'receipt_id', v_existing.receipt_id,
      'previous_status', v_existing.status,
      'reason', p_reason
    )
  );

  return jsonb_build_object(
    'outcome', 'compensated',
    'operation_id', v_existing.operation_id,
    'receipt_id', v_existing.receipt_id,
    'event_seq', v_ev_seq
  );
end $$;

create or replace function memory.quest_redact_transcript_turn(
  p_turn_id text,
  p_actor text default 'owner'
) returns jsonb language plpgsql as $$
declare
  v_owner uuid := memory.owner_default();
  v_turn record;
  v_redacted_sha text := encode(sha256(convert_to('[redacted]', 'UTF8')), 'hex');
  v_now timestamptz := now();
  v_ev_seq bigint;
begin
  select * into v_turn
  from memory.quest_transcript_turn
  where owner_id = v_owner and turn_id = p_turn_id
  for update;

  if not found then
    raise exception 'No transcript turn %', p_turn_id using errcode = 'P0404';
  end if;

  if v_turn.redacted_at is null then
    update memory.quest_transcript_turn
    set content = '[redacted]', content_sha256 = v_redacted_sha, redacted_at = v_now
    where owner_id = v_owner and turn_id = p_turn_id;

    v_ev_seq := memory.quest_emit_event(
      v_turn.quest_id,
      v_turn.realm,
      v_turn.readers,
      v_turn.readers_group,
      'transcript_turn_redacted',
      p_actor,
      jsonb_build_object('turn_id', p_turn_id)
    );
  end if;

  return jsonb_build_object(
    'turn_id', p_turn_id,
    'quest_id', v_turn.quest_id,
    'redacted_at', coalesce(v_turn.redacted_at, v_now),
    'event_seq', v_ev_seq
  );
end $$;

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
  p_owner_all boolean default false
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

  insert into memory.observer_cursor (owner_id, observer_id, realm, acl_scope, last_seq)
  values (v_owner, p_observer_id, p_realm, v_acl_scope, 0)
  on conflict (owner_id, observer_id, realm, acl_scope) do nothing;

  select last_seq into v_from_seq
  from memory.observer_cursor
  where owner_id = v_owner and observer_id = p_observer_id and realm = p_realm and acl_scope = v_acl_scope
  for update;

  if v_acl_scope <> 'open' then
    select coalesce(last_seq, 0) into v_open_last_seq
    from memory.observer_cursor
    where owner_id = v_owner and observer_id = p_observer_id and realm = p_realm and acl_scope = 'open';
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
        owner_id, observer_id, quest_id, realm, acl_scope, readers, readers_group, event_seq, severity, code, detail
      ) values (
        v_owner, p_observer_id, v_row.quest_id, p_realm, v_acl_scope, v_eff_readers, v_eff_group, v_row.seq, v_sev, v_code, left(v_detail, 1000)
      )
      on conflict (owner_id, observer_id, event_seq, code) do nothing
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
    where owner_id = v_owner and observer_id = p_observer_id and realm = p_realm and acl_scope = v_acl_scope;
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
