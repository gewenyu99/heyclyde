set lock_timeout = '5s';
set search_path = memory, extensions, public;

alter table memory.access_request add column if not exists handed_by text check (char_length(handed_by) between 1 and 300);
alter table memory.access_request drop constraint if exists access_request_decision_source_check;
alter table memory.access_request add constraint access_request_decision_source_check
  check (decision_source in ('owner_signed', 'in_chat_elicit', 'card', 'handoff'));
alter table memory.access_request drop constraint if exists access_request_handed_by;
alter table memory.access_request add constraint access_request_handed_by
  check ((handed_by is not null) = (decision_source is not distinct from 'handoff'));
create index if not exists access_request_handed on memory.access_request (owner_id, credential, agent_name)
  where decision_source = 'handoff' and state = 'yes';

create or replace function memory.access_request_guard() returns trigger language plpgsql as $$
declare owner_said boolean := coalesce(current_setting('memory.decided_by', true), '') = 'owner';
begin
  if current_user <> 'memory_tenant' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.decision_source = 'handoff' then
      if new.state <> 'yes' or new.version <> 1 or new.decided_at is null or new.title_shown_at is not null
          or jsonb_array_length(new.entry_ids) <> 1 or new.granted <> jsonb_build_array(new.entry_ids -> 0 -> 'id')
          or coalesce(current_setting('memory.decided_by', true), '') <> 'handoff' then
        raise exception 'a handoff opens the one item it names' using errcode = '42501';
      end if;
      return new;
    end if;
    if new.state <> 'waiting' or new.version <> 1 or new.decided_at is not null or new.decision_source is not null or new.granted <> '[]'::jsonb
        or new.title_shown_at is not null then
      raise exception 'a request for access starts out waiting' using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.owner_id, new.id, new.credential, new.agent_name, new.entry_ids, new.reason, new.created_at, new.expires_at, new.handed_by)
      is distinct from (old.owner_id, old.id, old.credential, old.agent_name, old.entry_ids, old.reason, old.created_at, old.expires_at, old.handed_by) then
    raise exception 'a request for access keeps what it asked for' using errcode = '23514';
  end if;
  if new.title_shown_at is distinct from old.title_shown_at then
    if old.title_shown_at is not null or old.state <> 'waiting' or (new.state, new.version, new.granted, new.decided_at, new.decision_source)
        is distinct from (old.state, old.version, old.granted, old.decided_at, old.decision_source) then
      raise exception 'when a title was shown is written down once' using errcode = '23514';
    end if;
    return new;
  end if;
  if old.state = 'waiting' and new.state = 'expired' and old.expires_at <= now() then
    null;
  elsif owner_said and old.state = 'yes' and new.state = 'yes' and old.granted @> new.granted and new.granted <> '[]'::jsonb
      and (new.decided_at, new.decision_source) is not distinct from (old.decided_at, old.decision_source) then
    null;
  elsif not owner_said and not (memory.answers_in_chat(old.owner_id) and old.state = 'waiting' and old.expires_at > now()
      and jsonb_array_length(old.entry_ids) = 1 and new.decision_source = 'in_chat_elicit') then
    raise exception 'only the owner answers a request for access' using errcode = '42501';
  elsif owner_said and new.state <> 'taken_back' and new.decision_source is not distinct from 'in_chat_elicit' then
    raise exception 'an answer given signed in isn''t one given in the chat' using errcode = '23514';
  elsif not ((old.state = 'waiting' and new.state in ('yes', 'no')) or (old.state = 'no' and new.state = 'yes') or (old.state = 'yes' and new.state = 'taken_back')) then
    raise exception 'a request for access can''t go from % to %', old.state, new.state using errcode = '23514';
  end if;
  new.version := old.version + 1;
  new.updated_at := now();
  return new;
end $$;
