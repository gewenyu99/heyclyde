import type { Principal } from "./auth.ts";
import { type Row, type Sql, sql } from "./db.ts";
import { sha256 } from "./embed.ts";
import { recipient } from "./handoff.ts";
import { questReadable } from "./permissions.ts";

export const TRIGGERS = ["urgent_quest", "handoff", "urgent_message"] as const;
export type Trigger = typeof TRIGGERS[number];
export const WAKE_HEADER = "x-clyde-wake-token";
const REASON: Record<Trigger, string> = { urgent_quest: "urgent_quest", handoff: "passed", urgent_message: "message" };
const LEASE_SECONDS = 60, DELIVERY_SECONDS = 25, LEASE_BATCH = 5, ENROLL_MAX = 50, MAX_PER_HOUR = 12, MAX_REFUSALS = 3, PAUSED_MINUTES = 10;
const ACTIVE = ["queued", "leased", "dispatching", "delivered", "uncertain", "needs_owner"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CODE = /^[a-z][a-z_]{0,39}$/;
const FAMILIES = ["any", "all", "claude", "codex"];

export type WakeSender = { name: string; principal: string; owner?: boolean; bound?: string | null };
type Ask = { agent: string; trigger: Trigger; readable?: boolean };
export type WakePlan = { queue: false; said: string } | { queue: true; said: string; agent: string; trigger: Trigger; sender: WakeSender; parent: string | null };

const NOT_ALLOWED = "Saved without auto-wake: only the owner and Clyde may trigger automatic wakes";
const unsent = (said: string): WakePlan => ({ queue: false, said });

async function mayWake(db: Sql, name: string, principal: string): Promise<boolean> {
  const [a] = await db`select memory.wake_bound(owner_id, name) as bound from memory.agent
    where owner_id = memory.owner_default() and name = ${name} and registered_by = ${principal} and can_send_wake and not wake_sender_owner_off`;
  return Boolean(a?.bound);
}

const lockEvents = (tx: Sql) => tx`select memory.lock_owner_events(memory.owner_default())`;

async function wakeThatStarted(db: Sql, agent: string): Promise<string | null> {
  const [w] = await db`select w.wake_id from memory.wake w left join memory.quest q on q.owner_id = w.owner_id and q.id = w.quest_id
    where w.owner_id = memory.owner_default() and w.agent_name = ${agent} and w.created_at > now() - interval '7 days' and cardinality(w.begun_at) > 0 and (
      w.updated_at > now() - interval '1 hour'
      or (q.state = 'claimed' and q.claimed_by = ${agent} and q.claimed_at is not null)
      or exists (select 1 from memory.quest_note n where n.owner_id = w.owner_id and n.quest_id = w.quest_id and n.author = ${agent} and n.created_at > now() - interval '1 hour'))
    order by w.created_at desc limit 1`;
  return w?.wake_id ?? null;
}

const overridesLoops = (sender: { owner?: boolean; name: string }) => Boolean(sender.owner) || sender.name === "clyde";

export async function planWake(db: Sql, sender: WakeSender, { agent, trigger, readable = true }: Ask): Promise<WakePlan> {
  const [target] = FAMILIES.includes(agent) ? [] : await db`select a.auto_wake and ${trigger} = any(a.wake_triggers) and memory.wake_bound(a.owner_id, a.name)
      and exists (select 1 from memory.wake_endpoint e where e.owner_id = a.owner_id and e.agent_name = a.name and e.state = 'active'
        and ${trigger} = any(e.triggers)) as wakeable
    from memory.agent a where a.owner_id = memory.owner_default() and a.name = ${agent} and a.registered_by is not null`;
  if (!target) return unsent(`No registered agent named ${agent}`);
  if (!sender.owner && !(sender.bound === sender.name && await mayWake(db, sender.name, sender.principal))) return unsent(NOT_ALLOWED);
  if (!target.wakeable) return unsent(`${agent} is registered without auto-wake`);
  if (!readable) return unsent(`Saved without auto-wake: ${agent} can't read it yet`);
  if (!sender.owner && sender.name === agent) return unsent("Saved without auto-wake: you are already awake");
  const parent = sender.owner ? null : await wakeThatStarted(db, sender.name);
  if (parent && !overridesLoops(sender)) return unsent("Saved without auto-wake: a wake started your own work within the last hour, so you can't wake another agent");
  return { queue: true, said: `Wake queued for ${agent}`, agent, trigger, sender, parent };
}

export async function queueWake(tx: Sql, plan: WakePlan, quest: { id: number; epoch: number } | null): Promise<void> {
  if (!plan.queue) return;
  const { agent, trigger, sender, parent } = plan;
  await lockEvents(tx);
  await tx`with put as (
      insert into memory.wake as w (agent_name, subject, quest_id, quest_epoch, reason, requested_as, requested_by, requested_principal, parent_wake_id)
      values (${agent}, ${quest ? `quest:${quest.id}` : "inbox"}, ${quest?.id ?? null}, ${quest?.epoch ?? null}, ${REASON[trigger]},
        ${sender.owner ? "owner" : "agent"}, ${sender.name}, ${sender.principal}, ${parent})
      on conflict (owner_id, agent_name, subject) where state in ('queued', 'leased', 'dispatching', 'delivered', 'uncertain', 'needs_owner')
      do update set updated_at = now(), expires_at = excluded.expires_at, quest_epoch = excluded.quest_epoch,
        requested_as = excluded.requested_as, requested_by = excluded.requested_by, requested_principal = excluded.requested_principal, parent_wake_id = excluded.parent_wake_id,
        state = case when w.state in ('delivered', 'needs_owner') then 'queued' else w.state end,
        not_before = case when w.state in ('delivered', 'needs_owner') then now() else w.not_before end,
        refusals = case when w.state = 'needs_owner' then 0 else w.refusals end,
        redelivered = w.redelivered and w.state <> 'needs_owner'
      returning w)
    select memory.wake_event(w, 'wake_queued') from put`;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const text = (v: unknown) => typeof v === "string" ? v.trim() : "";
const uuid = (v: unknown) => {
  const t = text(v).toLowerCase();
  return UUID.test(t) ? t : null;
};
const no = (code: string, error: string, status: number) => json({ ok: false, code, error }, status);

async function bodyOf(req: Request): Promise<Row | null> {
  const raw = await req.text();
  if (raw.length > 64_000) return null;
  try {
    const body = JSON.parse(raw);
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

const newToken = () => `clyde_wake_${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

async function provesBot(computer: string, bound: string | undefined, agent: string, token: unknown): Promise<boolean> {
  if (bound === agent) return true;
  if (typeof token !== "string" || !token) return false;
  return (await sql`select 1 from memory.device where owner_id = memory.owner_default() and token_sha256 = ${await sha256(token)}
    and bound_agent_name = ${agent} and computer = ${computer} and revoked_at is null`).length > 0;
}

type Receipt = { index: number; agent_name: string; ok: boolean; [more: string]: unknown };
type Enrolled = { index: number; agent: string; triggers: Trigger[]; cap: number };

async function readItem(raw: unknown, index: number, computer: string, bound: string | undefined, seen: Set<string>): Promise<Enrolled | Receipt> {
  const item = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Row : {};
  const agent = text(item.agent_name).toLowerCase();
  const refuse = (code: string, error: string): Receipt => ({ index, agent_name: agent, ok: false, code, error });
  if (!AGENT_NAME.test(agent) || FAMILIES.includes(agent)) return refuse("invalid", "agent_name must be one registered agent's name.");
  if (seen.has(agent)) return refuse("duplicate", `${agent} is in this list twice.`);
  seen.add(agent);
  const triggers = item.triggers === undefined ? [...TRIGGERS] : item.triggers;
  if (!Array.isArray(triggers) || !triggers.length || !triggers.every((t) => TRIGGERS.includes(t))) return refuse("invalid", `triggers must be some of ${TRIGGERS.join(", ")}.`);
  const cap = item.max_per_hour === undefined ? MAX_PER_HOUR : item.max_per_hour;
  if (!Number.isInteger(cap) || cap < 1 || cap > 60) return refuse("invalid", "max_per_hour must be a whole number from 1 to 60.");
  if (!await provesBot(computer, bound, agent, item.bot_token)) {
    return refuse("needs_bot_token", `${agent} needs its own bot token. A computer's shared token can't enroll an agent for wakes.`);
  }
  const [known] = await sql`select 1 from memory.agent where owner_id = memory.owner_default() and name = ${agent} and registered_by = ${computer}`;
  if (!known) return refuse("unknown_agent", `No agent named ${agent} is registered on this computer.`);
  return { index, agent, triggers: [...new Set(triggers)] as Trigger[], cap };
}

async function enrollOne(tx: Sql, host: string, { index, agent, triggers, cap }: Enrolled): Promise<Receipt> {
  await tx`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext(${`wake-endpoint:${agent}`}))`;
  const [live] = await tx`select endpoint_id, host_id, state from memory.wake_endpoint
    where owner_id = memory.owner_default() and agent_name = ${agent} and state <> 'retired' for no key update`;
  const moves = live && live.host_id !== host;
  if (moves) await tx`update memory.wake_endpoint set state = 'retired', updated_at = now() where owner_id = memory.owner_default() and endpoint_id = ${live.endpoint_id}`;
  const [e] = await tx`insert into memory.wake_endpoint as e (agent_name, host_id, triggers, max_per_hour, state)
    values (${agent}, ${host}, ${triggers}::text[], ${cap}, ${live?.state ?? "active"})
    on conflict (owner_id, agent_name, host_id) do update set triggers = excluded.triggers, max_per_hour = excluded.max_per_hour, state = excluded.state,
      generation = e.generation + case when e.state = 'retired' then 1 else 0 end, updated_at = now()
    returning endpoint_id, generation, state`;
  return { index, agent_name: agent, ok: true, endpoint_id: e.endpoint_id, generation: Number(e.generation), state: e.state };
}

async function cancelRetired(tx: Sql, agents: string[]): Promise<void> {
  await tx`with gone as (
      update memory.wake w set state = 'cancelled', code = 'endpoint_retired', closed_at = now(), updated_at = now()
      where owner_id = memory.owner_default() and agent_name = any(${agents}::text[]) and state = any(${ACTIVE}::text[])
        and not exists (select 1 from memory.wake_endpoint e where e.owner_id = w.owner_id and e.agent_name = w.agent_name and e.state <> 'retired')
      returning w)
    select memory.wake_event(w, 'wake_cancelled') from gone`;
}

async function enroll(req: Request, who: Principal, computer: string): Promise<Response> {
  const body = await bodyOf(req);
  const host = uuid(body?.host_id);
  const items = body?.endpoints;
  if (!body || !host || !Array.isArray(items) || !items.length || items.length > ENROLL_MAX) {
    return no("invalid", `Send host_id, a UUID this computer keeps, and endpoints, a list of 1 to ${ENROLL_MAX} {agent_name}.`, 400);
  }
  const seen = new Set<string>(), read: (Enrolled | Receipt)[] = [];
  for (const [index, item] of items.entries()) read.push(await readItem(item, index, computer, who.boundAgent, seen));
  const proven = read.filter((r): r is Enrolled => "agent" in r);
  const refused = read.filter((r): r is Receipt => "ok" in r);
  if (!proven.length) return json({ host_id: host, wake_token: null, endpoints: refused }, 403);
  const given = req.headers.get(WAKE_HEADER) ?? "", givenHash = given ? await sha256(given) : "";
  const fresh = newToken(), freshHash = await sha256(fresh);
  const out = await sql.begin(async (tx) => {
    await lockEvents(tx);
    const [had] = await tx`select principal, token_sha256 from memory.wake_host where owner_id = memory.owner_default() and host_id = ${host} for update`;
    if (had && had.principal !== computer) return null;
    const known = Boolean(had) && had.token_sha256 === givenHash;
    await tx`insert into memory.wake_host as h (host_id, principal, token_sha256, state, last_poll_at) values (${host}, ${computer}, ${freshHash},
        case when exists (select 1 from memory.wake_host p where p.owner_id = memory.owner_default() and p.principal = ${computer} and p.state = 'paused') then 'paused' else 'active' end, now())
      on conflict (owner_id, host_id) do update set token_sha256 = ${known ? givenHash : freshHash}, last_poll_at = now(), updated_at = now()`;
    const made: Receipt[] = [];
    for (const item of [...proven].sort((a, b) => a.agent < b.agent ? -1 : 1)) made.push(await enrollOne(tx, host, item));
    if (body.replace === true && known) {
      const left = await tx`update memory.wake_endpoint set state = 'retired', updated_at = now()
        where owner_id = memory.owner_default() and host_id = ${host} and state <> 'retired' and agent_name <> all(${[...seen]}::text[]) returning agent_name`;
      if (left.length) await cancelRetired(tx, left.map((r) => r.agent_name));
    }
    return { token: known ? given : fresh, made };
  });
  if (!out) return no("other_computer", "That host_id belongs to another computer.", 403);
  return json({ host_id: host, wake_token: out.token, endpoints: [...out.made, ...refused].sort((a, b) => a.index - b.index) });
}

async function hostOf(req: Request, raw: unknown, computer: string): Promise<Row | Response> {
  const id = uuid(raw), token = req.headers.get(WAKE_HEADER) ?? "";
  const [host] = id && token ? await sql`select host_id, state from memory.wake_host where owner_id = memory.owner_default() and host_id = ${id}
    and principal = ${computer} and token_sha256 = ${await sha256(token)}` : [];
  return host ?? no("not_enrolled", "This computer isn't enrolled for wakes with that host_id and wake token. Enroll again with POST /wake/enroll.", 403);
}

async function check(req: Request, url: URL, computer: string): Promise<Response> {
  const host = await hostOf(req, url.searchParams.get("host_id"), computer);
  if (host instanceof Response) return host;
  const due = host.state === "active" ? await sql`select 1 from memory.wake_endpoint e
    join memory.wake w on w.owner_id = e.owner_id and w.agent_name = e.agent_name and w.state = 'queued' and w.not_before <= now() and w.expires_at > now()
    where e.owner_id = memory.owner_default() and e.host_id = ${host.host_id} and e.state = 'active' limit 1` : [];
  return json({ due: due.length > 0, state: host.state });
}

async function lease(req: Request, computer: string): Promise<Response> {
  const body = await bodyOf(req);
  const limit = body?.limit === undefined ? LEASE_BATCH : body.limit;
  if (!body || !Number.isInteger(limit) || limit < 1 || limit > LEASE_BATCH) return no("invalid", `limit must be a whole number from 1 to ${LEASE_BATCH}.`, 400);
  const host = await hostOf(req, body.host_id, computer);
  if (host instanceof Response) return host;
  if (host.state !== "active") return json({ wakes: [], state: host.state });
  const wakes = await sql`with due as (
      select w.owner_id, w.wake_id, e.endpoint_id, e.generation from memory.wake w
      join memory.wake_endpoint e on e.owner_id = w.owner_id and e.agent_name = w.agent_name and e.state = 'active'
      where w.owner_id = memory.owner_default() and e.host_id = ${host.host_id} and w.state = 'queued' and w.not_before <= now() and w.expires_at > now()
      order by w.not_before, w.created_at, w.wake_id limit ${limit} for update of w skip locked)
    update memory.wake w set state = 'leased', code = null, endpoint_id = due.endpoint_id, endpoint_generation = due.generation, attempt = w.attempt + 1,
      lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => ${LEASE_SECONDS}), updated_at = now()
    from due where w.owner_id = due.owner_id and w.wake_id = due.wake_id
    returning w.wake_id, w.agent_name, w.endpoint_id, w.endpoint_generation, w.lease_token, w.lease_until, w.attempt, w.reason, w.quest_id`;
  await sql`update memory.wake_host set last_poll_at = now() where owner_id = memory.owner_default() and host_id = ${host.host_id}`;
  return json({ state: host.state, wakes: wakes.map((w) => ({ ...w, ok: true, quest_id: w.quest_id === null ? null : Number(w.quest_id), endpoint_generation: Number(w.endpoint_generation) })) });
}

type Verdict = { state: "dispatching" } | { state: "queued" | "cancelled" | "settled"; code: string; notBefore?: Date; epoch?: number };

async function senderStill(tx: Sql, w: Row): Promise<boolean> {
  if (w.requested_as === "owner" || await mayWake(tx, w.requested_by, w.requested_principal)) return true;
  if (w.quest_id !== null) return false;
  return (await tx`select 1 from memory.message_delivery d join memory.message m on m.owner_id = d.owner_id and m.id = d.message_id
    join memory.agent a on a.owner_id = m.owner_id and a.name = m.sender and a.can_send_wake and not a.wake_sender_owner_off and memory.wake_bound(a.owner_id, a.name)
    where d.owner_id = memory.owner_default() and d.recipient = ${w.agent_name} and m.wake and d.state = 'waiting' and d.acked_at is null and d.dropped_at is null
      and m.expires_at > now() limit 1`).length > 0;
}

async function questStill(tx: Sql, w: Row): Promise<Verdict> {
  const [q] = await tx`select * from memory.quest where owner_id = memory.owner_default() and id = ${w.quest_id}`;
  if (!q || q.state === "done" || q.state === "abandoned") return { state: "cancelled", code: "quest_closed" };
  if (q.state === "claimed" && q.claimed_by !== w.agent_name) return { state: "cancelled", code: "quest_taken" };
  if (q.state === "claimed" && q.claimed_at !== null) return { state: "settled", code: "claimed" };
  if (w.reason === "urgent_quest" && q.priority !== "urgent") return { state: "cancelled", code: "not_urgent" };
  const target = await recipient(tx, w.agent_name);
  if (!target?.reachable || !questReadable(target.scope, q as Parameters<typeof questReadable>[1])) return { state: "cancelled", code: "not_readable" };
  if (Number(q.epoch) !== Number(w.quest_epoch)) return { state: "queued", code: "quest_changed", epoch: Number(q.epoch) };
  return { state: "dispatching" };
}

async function weigh(tx: Sql, w: Row, endpoint: Row | undefined, hostState: string): Promise<Verdict> {
  if (!endpoint || endpoint.state === "retired") return { state: "queued", code: "endpoint_retired" };
  if (Number(endpoint.generation) !== Number(w.endpoint_generation)) return { state: "queued", code: "endpoint_changed" };
  if (endpoint.state !== "active") return { state: "queued", code: "endpoint_paused" };
  if (hostState !== "active") return { state: "queued", code: "host_paused" };
  const [agent] = await tx`select auto_wake and memory.wake_bound(owner_id, name) as wakeable from memory.agent where owner_id = memory.owner_default() and name = ${w.agent_name}`;
  if (!agent?.wakeable) return { state: "cancelled", code: "not_wakeable" };
  if (!await senderStill(tx, w)) return { state: "cancelled", code: "sender_not_allowed" };
  if (w.parent_wake_id && !overridesLoops({ owner: w.requested_as === "owner", name: w.requested_by })) return { state: "cancelled", code: "wake_loop" };
  if (w.quest_id !== null) {
    const quest = await questStill(tx, w);
    if (quest.state !== "dispatching") return quest;
  } else if (!(await tx`select memory.wakes_inbox(memory.owner_default(), ${w.agent_name}) as waiting`)[0].waiting) return { state: "settled", code: "acknowledged" };
  const begun = await tx`select at from memory.wake k, unnest(k.begun_at) at
    where k.owner_id = memory.owner_default() and k.endpoint_id = ${w.endpoint_id} and k.updated_at > now() - interval '1 hour' and at > now() - interval '1 hour' order by at desc
    limit ${endpoint.max_per_hour}`;
  if (begun.length >= endpoint.max_per_hour) {
    return { state: "queued", code: "hourly_cap", notBefore: new Date(new Date(begun[begun.length - 1].at).getTime() + 3_600_000) };
  }
  return { state: "dispatching" };
}

async function begin(req: Request, computer: string): Promise<Response> {
  const body = await bodyOf(req);
  const id = uuid(body?.wake_id), token = uuid(body?.lease_token);
  if (!body || !id || !token) return no("invalid", "Send host_id, wake_id and lease_token.", 400);
  const host = await hostOf(req, body.host_id, computer);
  if (host instanceof Response) return host;
  return await sql.begin(async (tx) => {
    await lockEvents(tx);
    const [at] = await tx`select endpoint_id from memory.wake where owner_id = memory.owner_default() and wake_id = ${id}`;
    const [endpoint] = at?.endpoint_id ? await tx`select * from memory.wake_endpoint where owner_id = memory.owner_default() and endpoint_id = ${at.endpoint_id}
      and host_id = ${host.host_id} for no key update` : [];
    const [w] = at ? await tx`select *, lease_until > clock_timestamp() + make_interval(secs => ${DELIVERY_SECONDS}) as in_time from memory.wake
      where owner_id = memory.owner_default() and wake_id = ${id} for update` : [];
    if (!w || !endpoint) return no("unknown_wake", "No such wake on this computer.", 404);
    if (!ACTIVE.includes(w.state)) return json({ ok: false, code: "already_terminal", state: w.state });
    if (w.lease_token !== token || w.endpoint_id !== endpoint.endpoint_id || !["leased", "dispatching"].includes(w.state) || !w.in_time) return json({ ok: false, code: "lease_lost", state: w.state });
    if (w.state === "dispatching") return json({ ok: false, code: "already_begun", state: w.state });
    const verdict = await weigh(tx, w, endpoint, host.state);
    if (verdict.state === "dispatching") {
      await tx`update memory.wake set state = 'dispatching', begun_at = array_append(begun_at, clock_timestamp()), updated_at = now()
        where owner_id = memory.owner_default() and wake_id = ${id}`;
      return json({ ok: true, state: "dispatching", wake_id: id, agent_name: w.agent_name, endpoint_id: w.endpoint_id, reason: w.reason,
        quest_id: w.quest_id === null ? null : Number(w.quest_id), attempt: w.attempt, lease_until: w.lease_until });
    }
    const closed = verdict.state !== "queued";
    await tx`with now_at as (
        update memory.wake w set state = ${verdict.state}, code = ${verdict.code}, quest_epoch = coalesce(${verdict.epoch ?? null}::bigint, quest_epoch),
          not_before = coalesce(${verdict.notBefore ?? null}::timestamptz, now()), closed_at = case when ${closed} then now() end, updated_at = now()
        where owner_id = memory.owner_default() and wake_id = ${id} returning w)
      select memory.wake_event(w, ${closed ? `wake_${verdict.state}` : "wake_held"}) from now_at`;
    return json({ ok: false, code: verdict.code, state: verdict.state });
  });
}

const OUTCOMES = ["delivered", "refused", "uncertain"];

async function receipt(req: Request, computer: string): Promise<Response> {
  const body = await bodyOf(req);
  const id = uuid(body?.wake_id), token = uuid(body?.lease_token), outcome = text(body?.outcome), code = text(body?.code) || null, delivery = text(body?.delivery_id) || null;
  if (!body || !id || !token || !OUTCOMES.includes(outcome)) return no("invalid", `Send host_id, wake_id, lease_token and outcome, one of ${OUTCOMES.join(", ")}.`, 400);
  if (code && !CODE.test(code)) return no("invalid", "code must be up to 40 lowercase letters and underscores.", 400);
  if (delivery && !/^[\w:.-]{1,200}$/.test(delivery)) return no("invalid", "delivery_id must be up to 200 letters, digits, :, ., _ and -.", 400);
  const host = await hostOf(req, body.host_id, computer);
  if (host instanceof Response) return host;
  return await sql.begin(async (tx) => {
    await lockEvents(tx);
    const [w] = await tx`select w.* from memory.wake w join memory.wake_endpoint e on e.owner_id = w.owner_id and e.endpoint_id = w.endpoint_id
      where w.owner_id = memory.owner_default() and w.wake_id = ${id} and e.host_id = ${host.host_id} for update of w`;
    if (!w) return no("unknown_wake", "No such wake on this computer.", 404);
    if (!ACTIVE.includes(w.state)) return json({ ok: true, code: "already_terminal", state: w.state });
    const lateDelivery = outcome === "delivered" && (w.state === "uncertain" || ["retry_once", "unconfirmed"].includes(w.code));
    if (w.lease_token !== token || !(w.state === "dispatching" || lateDelivery)) {
      return json({ ok: w.lease_token === token && w.state === outcome, code: w.state === outcome ? "already_recorded" : "lease_lost", state: w.state });
    }
    const paused = outcome === "refused" && code === "target_paused";
    const refusals = w.refusals + (outcome === "refused" && !paused ? 1 : 0), failed = refusals >= MAX_REFUSALS;
    const state = outcome === "refused" ? (failed ? "failed" : "queued") : outcome;
    const wait = paused ? PAUSED_MINUTES * 60 : outcome === "refused" ? 30 * 4 ** (refusals - 1) + Math.random() * 10 : 0;
    await tx`with now_at as (
        update memory.wake w set state = ${state}, code = ${code}, delivery_id = coalesce(${delivery}, delivery_id), refusals = ${refusals},
          begun_at = case when ${outcome === "refused"} then trim_array(begun_at, 1) else begun_at end,
          not_before = now() + make_interval(secs => ${wait}), closed_at = case when ${failed} then now() end, updated_at = now()
        where owner_id = memory.owner_default() and wake_id = ${id} returning w)
      select memory.wake_event(w, ${failed ? "WAKE_STUCK" : `wake_${outcome}`}), case when ${failed} then memory.wake_tell_sender(w) end from now_at`;
    return json({ ok: true, state });
  });
}

export async function handle(req: Request, path: string, url: URL, who: Principal): Promise<Response> {
  if (who.role !== "device" || !who.device || who.device.startsWith("oauth:")) return no("needs_computer", "Wakes are collected with a computer's token or a bot's own token.", 403);
  if (path === "/wake/check" && req.method === "GET") return await check(req, url, who.device);
  if (req.method === "POST") {
    if (path === "/wake/enroll") return await enroll(req, who, who.device);
    if (path === "/wake/lease") return await lease(req, who.device);
    if (path === "/wake/begin") return await begin(req, who.device);
    if (path === "/wake/receipt") return await receipt(req, who.device);
  }
  return no("not_found", "No such endpoint.", 404);
}

const HISTORY_PAGE = 50;

export async function history(url: URL): Promise<Response> {
  const [, at, id] = /^([0-9TZ:.+-]{20,40})_([0-9a-f-]{36})$/.exec(url.searchParams.get("before") ?? "") ?? [];
  const limit = Number(url.searchParams.get("limit") ?? HISTORY_PAGE);
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE) return json({ error: `limit must be a whole number from 1 to ${HISTORY_PAGE}.` }, 400);
  if (url.searchParams.has("before") && (!uuid(id) || isNaN(Date.parse(at)))) return json({ error: "before must be the next value of an earlier page." }, 400);
  const rows = await sql`select wake_id, agent_name, subject, reason, requested_as, requested_by, state, code, attempt, redelivered, created_at, updated_at, closed_at, expires_at,
      to_char(created_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as place
    from memory.wake where owner_id = memory.owner_default() ${at ? sql`and (created_at, wake_id) < (${at}::text::timestamptz, ${id}::uuid)` : sql``}
    order by created_at desc, wake_id desc limit ${limit + 1}`;
  const page = rows.slice(0, limit), last = page.at(-1);
  const hosts = await sql`select host_id, principal, state, last_poll_at from memory.wake_host where owner_id = memory.owner_default() order by created_at`;
  const endpoints = await sql`select endpoint_id, agent_name, host_id, state, triggers, max_per_hour, generation from memory.wake_endpoint where owner_id = memory.owner_default() order by agent_name, created_at`;
  const [{ oldest }] = await sql`select extract(epoch from now() - min(created_at))::int as oldest from memory.wake where owner_id = memory.owner_default() and state = 'queued'`;
  return json({ hosts, endpoints: endpoints.map((e) => ({ ...e, generation: Number(e.generation) })), oldest_queued_seconds: oldest,
    wakes: page.map(({ place: _place, ...w }) => w), next: rows.length > limit ? `${last!.place}_${last!.wake_id}` : null });
}

export async function control(req: Request): Promise<Response> {
  const body = await bodyOf(req);
  const host = uuid(body?.host_id), endpoint = uuid(body?.endpoint_id), state = text(body?.state);
  const states = host ? ["active", "paused"] : ["active", "paused", "retired"];
  if (!body || Boolean(host) === Boolean(endpoint) || !states.includes(state)) {
    return json({ error: "Send host_id or endpoint_id, and state: active, paused, or for an endpoint retired." }, 400);
  }
  return await sql.begin(async (tx) => {
    await lockEvents(tx);
    const [row] = host
      ? await tx`update memory.wake_host set state = ${state}, updated_at = now() where owner_id = memory.owner_default() and host_id = ${host} returning host_id, state`
      : await tx`update memory.wake_endpoint set state = ${state}, updated_at = now() where owner_id = memory.owner_default() and endpoint_id = ${endpoint}
          and state <> 'retired' returning endpoint_id, agent_name, state`;
    if (!row) return json({ error: "No such host or endpoint." }, 404);
    if (state === "retired") await cancelRetired(tx, [row.agent_name]);
    await tx`insert into memory.admin_audit (action, target, before, after) values ('wake_control', ${host ? `wake_host:${host}` : `wake_endpoint:${endpoint}`}, null, ${tx.json({ state })})`;
    return json(row);
  });
}
