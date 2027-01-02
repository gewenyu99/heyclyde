import { accessOf, audit } from "./access.ts";
import { lockPrincipal } from "./access-answer.ts";
import { Refused } from "./core/write-rules.ts";
import { type Row, type Sql } from "./db.ts";
import { type AgentScope, canReadEntry, questReadable, withoutHandoffs } from "./permissions.ts";

export type Giver = { name: string; principal: string; registered: boolean };
export type Recipient = { scope: NonNullable<AgentScope>; reachable: boolean };
export type HandedItem = { id: string; version: number };

const QUEST_ITEM = /^quest:(\d+)$/;

/** How a quest's work is filed: the realm and reach of the history note complete_quest writes, and of a result note saved to match. */
export const filing = (q: { context?: unknown; project?: unknown }) => {
  const context = q.context === "both" ? "general" : String(q.context);
  return { context, transferability: q.project ? "project" : context === "general" ? "general" : "context", project_slug: q.project ? String(q.project) : null };
};
/** Whether this scope could finish the quest: complete_quest refuses a result note its caller can't read, so this asks canReadEntry the
 * same about one filed as the quest is. Who may read the quest itself (its readers) is `reads`, asked first. */
export const canClose = (scope: AgentScope, q: Row) => canReadEntry(scope, { ...filing(q), readers: null });
export const canTakeOn = (scope: AgentScope, q: Row) => questReadable(scope, q) && canClose(scope, q);

export async function recipient(db: Sql, name: string): Promise<Recipient | null> {
  const [a] = await db`select a.name, a.context, a.computer, a.projects, a.agent_type, a.strict_projects, a.registered_by,
      a.registered_by = 'runtime' or (a.registered_by like 'oauth:%' and not exists (select 1 from memory.account ac where ac.owner_id = a.owner_id
        and to_jsonb(ac) -> 'oauth_apps' -> substr(a.registered_by, 7) ->> 'revoked_at' is not null)) or exists (select 1 from memory.device d
        where d.owner_id = a.owner_id and d.name = a.registered_by and d.revoked_at is null) as connected
    from memory.agent a where a.owner_id = memory.owner_default() and a.name = ${name} and a.registered_by is not null`;
  if (!a) return null;
  const access = await accessOf(db, a.name, a.registered_by);
  return {
    reachable: Boolean(a.connected) && !access.quarantined,
    scope: {
      name: a.name, context: a.context, computer: a.computer, projects: a.projects ?? [], agentType: a.agent_type ?? "other",
      strictProjects: Boolean(a.strict_projects), principal: a.registered_by, ...access,
    },
  };
}

async function holdVersion(db: Sql, item: HandedItem) {
  const quest = QUEST_ITEM.exec(item.id)?.[1];
  const [now] = quest
    ? await db`select policy_version from memory.quest where owner_id = memory.owner_default() and id = ${Number(quest)} for share`
    : await db`select policy_version from memory.entry where owner_id = memory.owner_default() and id = ${item.id} for share`;
  if (Number(now?.policy_version) !== item.version) throw new Refused(`Who can read ${item.id} changed just now, so nothing was handed over. Send this again.`);
}

export async function handOver(db: Sql, giver: Giver, to: Recipient, item: HandedItem, tool: string): Promise<void> {
  const { name, principal } = to.scope, credential = `principal:${principal}`, target = JSON.stringify([{ id: item.id }]);
  if (!giver.registered) {
    throw new Refused(`Nothing was handed over. Call register_agent {name, context, surface, description} first, so the person sees who hands ${item.id} over, then send this again.`);
  }
  if (!to.reachable) {
    throw new Refused(`Nothing was handed over: ${name}'s connection was removed, or the person blocked it from restricted items. Name another registered agent, ` +
      "or ask the person to reconnect or unblock it at https://heyclyde.me/access.");
  }
  await holdVersion(db, item);
  await lockPrincipal(db, String(principal));
  const [had] = await db`with past as (select state, agent_name, decision_source, decided_at, closed_at, updated_at, state = 'yes' and closed_at is null and granted ? ${item.id} as opens
      from memory.access_request where owner_id = memory.owner_default() and credential = ${credential} and entry_ids @> ${target}::text::jsonb and state in ('yes', 'taken_back')),
    ended as (select max(coalesce(closed_at, updated_at)) as at from past where not opens)
    select coalesce(bool_or(opens and decision_source = 'handoff' and agent_name = ${name}), false) as open,
      ended.at is not null and not coalesce(bool_or(opens and decision_source <> 'handoff' and decided_at > ended.at), false)
        and not exists (select 1 from memory.entry_grant g where g.owner_id = memory.owner_default() and g.source = ${credential} and g.entry_id = ${item.id}) as closed
    from ended left join past on true group by ended.at`;
  if (had?.open) return;
  const [denied] = await db`select 1 from memory.access_denial where owner_id = memory.owner_default() and credential = ${credential} and entry_id = ${item.id}`;
  if (denied || had?.closed) {
    throw new Refused(`Nothing was handed over: the person said no to ${item.id} on ${principal}, where ${name} runs, or took it back. ` + (QUEST_ITEM.test(item.id)
      ? "Name another registered agent on another computer or app instead." : `Only they can open it again: ask them, signed in at https://heyclyde.me/access, or have ${name} call access_group {action: "request_access", ref, reason} with the ref its own search gives.`));
  }
  await db`select set_config('memory.decided_by', 'handoff', true)`;
  const [made] = await db`insert into memory.access_request (credential, agent_name, entry_ids, reason, state, granted, decided_at, decision_source, handed_by)
    values (${credential}, ${name}, ${db.json([item])}, ${`Handed over with ${tool}.`}, 'yes', ${db.json([item.id])}, now(), 'handoff', ${`${giver.name}@${giver.principal}`})
    returning id`;
  await db`select set_config('memory.decided_by', '', true)`;
  const quest = QUEST_ITEM.exec(item.id)?.[1];
  await audit(db, `agent:${giver.name}@${giver.principal}`, quest ? "quest" : "entry", quest ?? item.id, "handoff", null,
    { to: name, principal, request: String(made.id) }, null);
}

export async function isHanded(db: Sql, name: string, principal: string, item: string): Promise<boolean> {
  return (await db`select 1 from memory.access_request where owner_id = memory.owner_default() and decision_source = 'handoff' and state = 'yes'
    and credential = ${`principal:${principal}`} and agent_name = ${name} and granted @> ${JSON.stringify([item])}::text::jsonb limit 1`).length > 0;
}

const questsIn = (r: Row) => (r.granted as string[]).flatMap((id) => QUEST_ITEM.exec(id)?.[1] ?? []).map(Number);

export const lockQuestsOf = (tx: Sql, r: Row) =>
  tx`select 1 from memory.quest where owner_id = memory.owner_default() and id = any(${questsIn(r)}::bigint[]) order by id for update`;

async function releaseClaims(tx: Sql, r: Row): Promise<void> {
  const claimed = await tx`select * from memory.quest where owner_id = memory.owner_default() and id = any(${questsIn(r)}::bigint[]) and state = 'claimed'
    and claimed_by = ${r.agent_name} and claimed_device = ${String(r.credential).slice("principal:".length)}`;
  if (!claimed.length) return;
  const holder = await recipient(tx, r.agent_name);
  for (const q of claimed) {
    if (holder && canTakeOn(withoutHandoffs(holder.scope), q)) continue;
    await tx`update memory.quest set state = 'open', claimed_by = null, claimed_device = null, claimed_session = null, claimed_at = null,
      dispatch_id = null, dispatch_run = null, lease_until = null, updated_at = now() where owner_id = memory.owner_default() and id = ${q.id}`;
    await tx`insert into memory.quest_note (quest_id, author, kind, body)
      values (${q.id}, 'memory', 'reopen', 'The person ended the handoff to its claimer, so the quest is open again.')`;
  }
}

export async function endHandoffs(tx: Sql, actor: string, items: string[], reason: string | null): Promise<void> {
  const ended = await tx`update memory.access_request set state = 'taken_back' where owner_id = memory.owner_default() and decision_source = 'handoff'
    and state = 'yes' and granted ?| ${items}::text[] returning id, credential, agent_name, granted`;
  for (const r of ended) await closeHandoff(tx, actor, r, reason);
}

export async function closeHandoff(tx: Sql, actor: string, r: Row, reason: string | null): Promise<void> {
  await releaseClaims(tx, r);
  for (const id of r.granted as string[]) {
    const quest = QUEST_ITEM.exec(id)?.[1];
    await audit(tx, actor, quest ? "quest" : "entry", quest ?? id, "handoff_back",
      { to: r.agent_name, principal: String(r.credential).slice("principal:".length), request: String(r.id) }, null, reason);
  }
}
