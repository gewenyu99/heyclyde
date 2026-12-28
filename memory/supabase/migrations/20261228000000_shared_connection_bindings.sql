-- Clyde #129: one Clyde connection for every bot.
-- Additive migration extending memory.agent_binding and memory.mcp_client for shared connections and per-bot slots.
-- Safe under the currently deployed Edge Function and rollback: preserves PK (owner_id, principal, client) and FK to memory.agent.
set lock_timeout = '5s';

alter table memory.agent_binding
  add column if not exists agents text[] not null default '{}'::text[],
  add column if not exists registered_session text,
  add column if not exists slots jsonb not null default '{}'::jsonb;

alter table memory.mcp_client
  add column if not exists slot text;

-- Idempotent backfill for pre-existing single-agent bindings.
update memory.agent_binding
set agents = array[agent]
where agents = '{}'::text[];

-- Coexistence trigger: if the old Edge Function inserts or updates agent_binding (touching only agent/updated_at),
-- keep agents[] in sync so roll-forward fails safe to shared rather than guessing a stale agent.
-- Skips internal updates triggered from prune_agent_binding_on_delete (pg_trigger_depth() > 1).
create or replace function memory.sync_agent_binding_legacy() returns trigger language plpgsql as $$
begin
  if pg_trigger_depth() > 1 then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if coalesce(cardinality(new.agents), 0) = 0 and new.agent is not null then
      new.agents := array[new.agent];
    end if;
    return new;
  end if;

  if new.agent is distinct from old.agent
     and new.agents is not distinct from old.agents
     and new.slots is not distinct from old.slots then
    if coalesce(old.slots, '{}'::jsonb) = '{}'::jsonb and coalesce(cardinality(old.agents), 0) <= 1 then
      if old.agent is not null then
        new.agents := array[old.agent, new.agent];
      else
        new.agents := array[new.agent];
      end if;
    elsif not (new.agent = any(coalesce(new.agents, '{}'::text[]))) then
      new.agents := array_append(coalesce(new.agents, '{}'::text[]), new.agent);
    end if;
    new.registered_session := null;
  elsif coalesce(cardinality(new.agents), 0) = 0 and new.agent is not null then
    new.agents := array[new.agent];
  end if;
  return new;
end;
$$;

drop trigger if exists agent_binding_sync_legacy on memory.agent_binding;
create trigger agent_binding_sync_legacy
  before insert or update on memory.agent_binding
  for each row execute function memory.sync_agent_binding_legacy();

-- Sibling-preserving delete trigger: deleting one agent from a shared binding prunes it from agents/slots
-- and repoints agent_binding.agent to a surviving live agent so FK ON DELETE CASCADE does not wipe sibling bot slots.
-- When 0 live agents remain (single-agent delete or bulk delete), leaves agent untouched so ON DELETE CASCADE removes the row.
create or replace function memory.prune_agent_binding_on_delete() returns trigger language plpgsql as $$
declare
  b record;
  next_agents text[];
  next_slots jsonb;
  k text;
  v jsonb;
  slot_agents text[];
begin
  for b in
    select principal, client, agent, agents, slots, registered_session
    from memory.agent_binding
    where owner_id = old.owner_id
      and (
        agent = old.name
        or old.name = any(agents)
        or (
          jsonb_typeof(slots) = 'object'
          and exists (
            select 1
            from jsonb_each(slots) e
            where jsonb_typeof(e.value) = 'object'
              and jsonb_typeof(e.value->'agents') = 'array'
              and (e.value->'agents') @> to_jsonb(old.name)
          )
        )
      )
    order by principal, client
    for update
  loop
    select coalesce(array_agg(s.x order by s.ord), '{}'::text[]) into next_agents
    from (
      select distinct on (u.x) u.x, u.ord
      from unnest(array_append(coalesce(b.agents, '{}'::text[]), b.agent)) with ordinality as u(x, ord)
      join memory.agent a on a.owner_id = old.owner_id and a.name = u.x
      where u.x is not null and u.x <> old.name
      order by u.x, u.ord
    ) s;

    next_slots := '{}'::jsonb;
    if b.slots is not null and jsonb_typeof(b.slots) = 'object' then
      for k, v in select key, value from jsonb_each(b.slots) loop
        if jsonb_typeof(v) = 'object' and jsonb_typeof(v->'agents') = 'array' then
          select coalesce(array_agg(elem), '{}'::text[]) into slot_agents
          from jsonb_array_elements_text(v->'agents') as elem
          join memory.agent a on a.owner_id = old.owner_id and a.name = elem
          where elem <> old.name;

          if coalesce(cardinality(slot_agents), 0) > 0 then
            next_slots := next_slots || jsonb_build_object(
              k,
              jsonb_build_object(
                'agents', to_jsonb(slot_agents),
                'session', case when cardinality(slot_agents) = 1 then coalesce(v->'session', 'null'::jsonb) else 'null'::jsonb end
              )
            );
          end if;
        end if;
      end loop;
    end if;

    if coalesce(cardinality(next_agents), 0) > 0 then
      update memory.agent_binding
      set agent = case when b.agent = old.name then next_agents[1] else b.agent end,
          agents = next_agents,
          slots = next_slots,
          registered_session = case when b.agent = old.name then null else b.registered_session end,
          updated_at = now()
      where owner_id = old.owner_id and principal = b.principal and client = b.client;
    end if;
  end loop;
  return old;
end;
$$;

drop trigger if exists agent_prune_binding_on_delete on memory.agent;
create trigger agent_prune_binding_on_delete
  before delete on memory.agent
  for each row execute function memory.prune_agent_binding_on_delete();
