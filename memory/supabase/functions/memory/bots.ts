import { accessOf, sharedScope, unregisteredScope } from "./access.ts";
import { lockPrincipal } from "./access-answer.ts";
import { newToken } from "./admin.ts";
import type { Principal } from "./auth.ts";
import { parseSlot } from "./core/binding.ts";
import { type Row, type Sql, sql } from "./db.ts";
import { sha256 } from "./embed.ts";
import type { AgentScope } from "./permissions.ts";

export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{1,39}$/;
export const RESERVED_AGENT_NAMES: readonly string[] = ["claude", "codex", "all", "wen", "memory"];
const TOKEN_PREFIX = "clyde_bot_";
const MAX_ACTIVE = 100;
const ROLLBACK_FENCE = "P0001";
const ACTIONS = ["mint", "rotate", "revoke"] as const;
type Action = typeof ACTIONS[number];

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const text = (v: unknown) => typeof v === "string" ? v.trim() : "";
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;
const rowName = (computer: string, bot: string) => `bot:${computer}/${bot}`;

export const mintHelp = (bot: string) =>
  `${bot} needs a bot token of its own first. The person runs ./desk bots setup <bot> --auto-wake yes in Orca, or a program on this computer sends ` +
  `POST /bots/token {"bot": "${bot}"} with the computer's token. Connect ${bot} with the token that comes back, then call register_agent again with auto_wake: true.`;

export const lockAgentName = (db: Sql, name: string) =>
  db`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext(${`agent-name:${name}`}))`;

export async function heldByAnotherBotToken(db: Sql, name: string, principal: string): Promise<boolean> {
  return (await db`select 1 from memory.device where owner_id = memory.owner_default() and bound_agent_name = ${name}
    and computer <> ${principal} and revoked_at is null limit 1`).length > 0;
}

export type BoundAgent = { state: "registered"; row: Row } | { state: "new" } | { state: "taken" };

export async function boundAgent(principal: string, name: string): Promise<BoundAgent> {
  const [found] = await sql`select to_jsonb(a) as row from memory.agent a where a.owner_id = memory.owner_default() and a.name = ${name}`;
  if (!found) return { state: "new" };
  const row = found.row as Row, owner = row.registered_by;
  if (owner === null && row.wake_sender_owner_off) return { state: "new" };
  return owner === principal ? { state: "registered", row: found.row as Row } : { state: "taken" };
}

export async function newBotScope(principal: string, name: string, sessionRepo: string | null = null): Promise<AgentScope> {
  const scope = await unregisteredScope(sql, name, principal, sessionRepo);
  return { ...scope!, ...await accessOf(sql, name, principal) };
}

export async function botScope(principal: string, name: string): Promise<AgentScope> {
  const bound = await boundAgent(principal, name);
  if (bound.state === "taken") return await sharedScope(sql, principal, []);
  if (bound.state === "new") return await newBotScope(principal, name);
  const a = bound.row;
  return {
    name, context: a.context, computer: a.computer ?? null, projects: a.projects ?? [], agentType: a.agent_type ?? a.type ?? "other",
    strictProjects: Boolean(a.strict_projects), sessionRepo: null, principal, ...await accessOf(sql, name, principal),
  };
}

export const namesAnother = (bound: string, asked: unknown): boolean => {
  const name = text(asked).toLowerCase();
  return name !== "" && name !== bound;
};

const OFF_UNTIL_REGISTERED = "Not registered yet. The owner said it may not send wakes.";

export const keepOwnerOff = (tx: Sql, name: string) => tx`insert into memory.agent (name, context, surface, description, wake_sender_owner_off)
  values (${name}, 'both', 'none', ${OFF_UNTIL_REGISTERED}, true) on conflict (owner_id, name) do update set can_send_wake = false, wake_sender_owner_off = true returning *`;

type Caller = { owner: true } | { owner: false; computer: string };

function callerOf(who: Principal): Caller | null {
  if (who.role === "owner" && who.owner) return { owner: true };
  if (who.role === "device" && who.device && !who.device.startsWith("oauth:") && !who.boundAgent) return { owner: false, computer: who.device };
  return null;
}

const view = (r: Row) => ({
  bot: String(r.bound_agent_name), bound_agent_name: String(r.bound_agent_name), computer: String(r.computer), label: r.label ?? null, slot: r.bot_slot ?? null,
  created_at: r.created_at, last_seen: r.last_seen ?? null, revoked_at: r.revoked_at ?? null,
});

async function list(caller: Caller): Promise<Response> {
  const only = caller.owner ? null : caller.computer;
  const rows = await sql`select bound_agent_name, computer, label, bot_slot, created_at, last_seen, revoked_at from memory.device
    where owner_id = memory.owner_default() and bound_agent_name is not null and (${only}::text is null or computer = ${only})
    order by revoked_at nulls first, bound_agent_name, computer`;
  return json({ tokens: rows.map(view) });
}

async function botInSlot(computer: string, slot: string): Promise<string | null> {
  const [kept] = await sql`select bound_agent_name as name from memory.device where owner_id = memory.owner_default() and computer = ${computer}
    and bound_agent_name is not null and bot_slot = ${slot} order by revoked_at desc nulls first, created_at desc limit 1`;
  if (kept) return String(kept.name);
  const rows = await sql`select distinct a.name from memory.agent_binding b
    cross join lateral jsonb_array_elements_text(b.slots -> ${slot} -> 'agents') s(name)
    join memory.agent a on a.owner_id = b.owner_id and a.name = s.name
    where b.owner_id = memory.owner_default() and b.principal = ${computer} and b.slots ? ${slot}`;
  return rows.length === 1 ? String(rows[0].name) : null;
}

const inAnotherSlot = async (tx: Sql, computer: string, bot: string, slot: string): Promise<boolean> =>
  (await tx`select 1 from memory.agent_binding b cross join lateral jsonb_each(b.slots) s(slot, held)
    where b.owner_id = memory.owner_default() and b.principal = ${computer} and s.slot not in ('', ${slot}) and s.held -> 'agents' ? ${bot}
      and not exists (select 1 from memory.agent_binding own where own.owner_id = b.owner_id and own.principal = b.principal and own.slots -> ${slot} -> 'agents' ? ${bot}) limit 1`).length > 0;

async function change(caller: Caller, action: Action, computer: string, bot: string, label: string | null, slot: string | null): Promise<Response> {
  const token = action === "revoke" ? null : TOKEN_PREFIX + newToken(), hash = token && await sha256(token);
  const out = await sql.begin(async (tx): Promise<{ status: number; body: Row }> => {
    await lockPrincipal(tx, computer);
    await lockAgentName(tx, bot);
    const [home] = await tx`select hooks from memory.device where owner_id = memory.owner_default() and name = ${computer}
      and bound_agent_name is null and revoked_at is null for share`;
    if (!home) return { status: 404, body: { error: `No connected computer ${computer}.` } };
    const [had] = await tx`select id, revoked_at, bot_slot from memory.device where owner_id = memory.owner_default() and name = ${rowName(computer, bot)} for update`;
    const active = Boolean(had) && had.revoked_at === null;
    if (action !== "mint" && !active) return { status: 404, body: { error: `${bot} has no active bot token on ${computer}.` } };
    const kept = active ? had.bot_slot : null;
    if (action === "mint" && slot && (kept ? kept !== slot : await inAnotherSlot(tx, computer, bot, slot))) {
      return { status: 409, body: { error: `${bot} is another bot's name on ${computer}. Pick another name.`, code: "slot_conflict" } };
    }
    if (action === "mint" && active) {
      if (slot && !kept) await tx`update memory.device set bot_slot = ${slot} where id = ${had.id}`;
      return { status: 409, body: { error: `${bot} has a bot token on ${computer} already. Send action "rotate" to replace it, which ends the old one.`, code: "has_token" } };
    }
    const audit = (row: Row) => tx`insert into memory.admin_audit (action, target, before, after, actor)
      values (${`bot_token.${action}`}, ${`bot:${bot}`}, null, ${tx.json(row)}, ${caller.owner ? "owner" : `device:${computer}`})`;
    if (action === "revoke") {
      const [gone] = await tx`update memory.device set revoked_at = now() where id = ${had.id} and revoked_at is null returning *`;
      await audit({ bot, computer });
      return { status: 200, body: { revoked: true, ...view(gone) } };
    }
    const [other] = await tx`select registered_by from memory.agent where owner_id = memory.owner_default() and name = ${bot}
      and registered_by is distinct from ${computer} and not (registered_by is null and wake_sender_owner_off)`;
    if (other || await heldByAnotherBotToken(tx, bot, computer)) {
      return { status: 409, body: { error: `${bot} belongs to another computer or app. Pick another name, or make its token there.`, code: "name_taken" } };
    }
    const [{ n }] = await tx`select count(*)::int as n from memory.device where owner_id = memory.owner_default() and bound_agent_name is not null and revoked_at is null`;
    if (!active && n >= MAX_ACTIVE) return { status: 409, body: { error: `At most ${MAX_ACTIVE} bot tokens can be active. Revoke one first.`, code: "too_many" } };
    const [row] = await tx`insert into memory.device (name, token_sha256, hooks, bound_agent_name, computer, label, bot_slot)
      values (${rowName(computer, bot)}, ${hash}, ${home.hooks}, ${bot}, ${computer}, ${label}, ${slot})
      on conflict (owner_id, name) do update set token_sha256 = excluded.token_sha256, hooks = excluded.hooks, revoked_at = null,
        label = coalesce(excluded.label, memory.device.label), bot_slot = coalesce(excluded.bot_slot, memory.device.bot_slot), created_at = now(), last_seen = null returning *`;
    await audit({ bot, computer, label: row.label });
    return { status: active ? 200 : 201, body: { token, ...view(row) } };
  }).catch((e) => {
    if ((e as { code?: string }).code !== ROLLBACK_FENCE) throw e;
    return { status: 503, body: { error: "Bot tokens are off while Clyde goes back to an older version. Try again later.", code: "rollback" } };
  });
  return json(out.body, out.status);
}

export async function handle(req: Request, path: string, who: Principal): Promise<Response> {
  const caller = callerOf(who);
  if (!caller) return json({ error: "Bot tokens are managed with the owner's own sign-in or a computer's token." }, 403);
  if (path === "/bots/tokens") return req.method === "GET" ? await list(caller) : json({ error: "No such endpoint." }, 404);
  if (req.method !== "POST") return json({ error: "No such endpoint." }, 404);
  const body = await req.json().catch(() => null) as Row | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Body must be a JSON object." }, 400);
  const action = (text(body.action) || "mint") as Action;
  if (!ACTIONS.includes(action)) return json({ error: `action must be one of ${ACTIONS.join(", ")}.` }, 400);
  const asked = text(body.computer);
  if (!caller.owner && asked && asked !== caller.computer) return json({ error: "A computer's token manages only the bots on that computer." }, 403);
  const computer = caller.owner ? asked : caller.computer;
  if (!computer) return json({ error: "computer is required: the name of a connected computer." }, 400);
  const { slot, invalid } = parseSlot(text(body.slot));
  if (invalid) return json({ error: "slot must be an X-Clyde-Slot value." }, 400);
  const bot = text(body.bot ?? body.bound_agent_name).toLowerCase() || (slot && await botInSlot(computer, slot)) || "";
  if (!bot && slot) return json({ error: "No agent is registered in that slot.", code: "slot_empty" }, 404);
  if (!AGENT_NAME.test(bot) || RESERVED_AGENT_NAMES.includes(bot)) {
    return json({ error: "bot must be 2 to 40 lowercase letters, digits and dashes, and not a reserved name." }, 400);
  }
  const label = text(body.label).replace(CONTROL, " ").trim().slice(0, 80).trim() || null;
  return await change(caller, action, computer, bot, label, slot || null);
}
