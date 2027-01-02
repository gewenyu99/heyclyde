import { audit } from "./access.ts";
import { Answer, asOwner, type Body, type By, conflict, UUID, version, why } from "./access-answer.ts";
import { ownerColdRecords } from "./archive.ts";
import { type Row, type Sql } from "./db.ts";

const CHUNK = 50, LISTED = 200;

export type Asked = { entry?: string; quest?: number };
type Writer = { name: string; principal: string; anonymous?: boolean };
export type ApplyReaders = (tx: Sql, body: Body, by: By) => Promise<Body>;

const ownProposal = (db: Sql, who: Writer, audience: string) => db`select id from memory.access_group where owner_id = memory.owner_default()
  and decided_by = 'proposed' and deleted_at is null and created_by = ${who.name} and created_principal = ${who.principal}
  and ${audience} = any(topic_tags) order by updated_at desc, id limit 1 for update`;

const touchGroup = (db: Sql, id: string) => db`update memory.access_group set updated_at = now() where owner_id = memory.owner_default() and id = ${id}::uuid`;

export async function groupForAudience(db: Sql, audience: string): Promise<string | null> {
  const [g] = await db`select g.name from memory.access_audience a join memory.access_group g on g.owner_id = a.owner_id and g.id = a.group_id
    where a.owner_id = memory.owner_default() and a.audience = ${audience} and g.decided_by = 'human' and g.deleted_at is null`;
  return g ? String(g.name) : null;
}

export async function recordAsk(db: Sql, who: Writer, item: Asked, audience: string): Promise<{ state: string; group: string | null }> {
  const [proposal] = who.anonymous ? [] : await ownProposal(db, who, audience);
  const [made] = await db`insert into memory.access_note_ask (entry_id, quest_id, audience, group_id, agent_name, principal)
    values (${item.entry ?? null}, ${item.quest ?? null}, ${audience}, ${proposal?.id ?? null}, ${who.name}, ${who.principal})
    on conflict do nothing returning id`;
  if (made && proposal) await touchGroup(db, String(proposal.id));
  if (made) {
    await audit(db, `agent:${who.name}@${who.principal}`, item.entry ? "entry" : "quest", item.entry ?? String(item.quest), "readers_ask", null, { ask: String(made.id), audience }, null);
  }
  const [row] = await db`select k.state, g.name from memory.access_note_ask k left join memory.access_group g on g.owner_id = k.owner_id and g.id = k.group_id
    where k.owner_id = memory.owner_default() and (k.entry_id = ${item.entry ?? null} or k.quest_id = ${item.quest ?? null})`;
  return { state: String(row.state), group: row.name ?? null };
}

export async function carryAsks(db: Sql, from: string[], to: string): Promise<void> {
  if (!from.length) return;
  const carried = await db`insert into memory.access_note_ask (entry_id, audience, group_id, agent_name, principal)
    select ${to}, k.audience, k.group_id, k.agent_name, k.principal from memory.access_note_ask k
    where k.owner_id = memory.owner_default() and k.entry_id = any(${from}::text[]) and k.state = 'waiting'
      and exists (select 1 from memory.entry_access_policy p where p.owner_id = k.owner_id and p.entry_id = ${to} and p.readers = '@author')
    order by k.created_at limit 1 on conflict do nothing returning group_id`;
  for (const c of carried) if (c.group_id) await touchGroup(db, String(c.group_id));
}

export async function linkProposal(db: Sql, who: Writer, group: string, topics: string[], fresh: boolean): Promise<number> {
  const linked = await db`update memory.access_note_ask set group_id = ${group}::uuid where owner_id = memory.owner_default() and state = 'waiting'
    and agent_name = ${who.name} and principal = ${who.principal} and audience = any(${topics}::text[]) and group_id is distinct from ${group}::uuid returning id`;
  const dropped = await db`update memory.access_note_ask set group_id = null where owner_id = memory.owner_default() and state = 'waiting'
    and group_id = ${group}::uuid and not (audience = any(${topics}::text[])) returning id`;
  if (!fresh && linked.length + dropped.length) await touchGroup(db, group);
  const [{ n }] = await db`select count(*)::int as n from memory.access_note_ask where owner_id = memory.owner_default() and group_id = ${group}::uuid and state = 'waiting'`;
  return n;
}

export const unlinkGroup = (tx: Sql, group: string) =>
  tx`update memory.access_note_ask set group_id = null where owner_id = memory.owner_default() and group_id = ${group}::uuid and state = 'waiting'`;

export const forgetGroupAudiences = (tx: Sql, group: string) =>
  tx`delete from memory.access_audience where owner_id = memory.owner_default() and group_id = ${group}::uuid`;

const rememberAudience = (tx: Sql, audience: string, group: string) => tx`insert into memory.access_audience (audience, group_id) values (${audience}, ${group}::uuid)
  on conflict (owner_id, audience) do update set group_id = excluded.group_id, updated_at = now()`;

export async function settleApplied(tx: Sql, entries: string[], quests: number[], readers: string | null, group: string | null): Promise<void> {
  const kept = readers === "@author";
  const settled = await tx`update memory.access_note_ask set state = ${kept ? "kept" : "opened"}, decided_at = now()
    where owner_id = memory.owner_default() and state in ('waiting', 'kept') and (entry_id = any(${entries}::text[]) or quest_id = any(${quests}::bigint[]))
    returning audience`;
  if (group) for (const audience of [...new Set(settled.map((a) => String(a.audience)))].sort()) await rememberAudience(tx, audience, group);
}

async function openAll(tx: Sql, asks: Row[], readers: string, apply: ApplyReaders, by: By, reason: unknown): Promise<number> {
  for (let i = 0; i < asks.length; i += CHUNK) {
    const some = asks.slice(i, i + CHUNK);
    await apply(tx, {
      readers, reason,
      entries: some.filter((a) => a.entry_id !== null).map((a) => ({ id: String(a.entry_id), expected_policy_version: Number(a.entry_version) })),
      quests: some.filter((a) => a.quest_id !== null).map((a) => ({ id: Number(a.quest_id), expected_policy_version: Number(a.quest_version) })),
    }, by);
  }
  return asks.length;
}

const withVersions = (tx: Sql, where: ReturnType<Sql>) => tx`select k.*, p.policy_version as entry_version, q.policy_version as quest_version,
    coalesce(p.readers, q.readers) as now_for
  from memory.access_note_ask k
  left join memory.entry_access_policy p on p.owner_id = k.owner_id and p.entry_id = k.entry_id
  left join memory.quest q on q.owner_id = k.owner_id and q.id = k.quest_id
  where k.owner_id = memory.owner_default() and ${where} order by k.created_at, k.id`;

export async function openLinked(tx: Sql, group: Row, apply: ApplyReaders, by: By, reason: unknown): Promise<number> {
  const topics = group.topic_tags as string[];
  const linked = (await withVersions(tx, tx`k.state = 'waiting' and k.group_id = ${group.id}::uuid`)).filter((k) => k.now_for === "@author");
  await tx`update memory.access_note_ask set group_id = null where owner_id = memory.owner_default() and state = 'waiting' and group_id = ${group.id}::uuid
    and not (audience = any(${topics}::text[]))`;
  return await openAll(tx, linked.filter((k) => topics.includes(String(k.audience))), String(group.name), apply, by, reason);
}

export async function answerNoteAsk(tx: Sql, id: string, act: "approve" | "reject", body: Body, by: By,
  apply: ApplyReaders, acceptGroup: (tx: Sql, id: string, body: Body, by: By) => Promise<Body>): Promise<Body> {
  const expected = version(body.expected_version, "expected_version");
  const [at] = UUID.test(id) ? await tx`select group_id from memory.access_note_ask where owner_id = memory.owner_default() and id = ${id}::uuid` : [];
  if (!at) throw new Answer(404, "No such request.");
  const named = typeof body.group === "string" ? body.group.trim().toLowerCase() : "";
  const [g] = named
    ? await tx`select * from memory.access_group where owner_id = memory.owner_default() and name = ${named} and deleted_at is null for update`
    : await tx`select * from memory.access_group where owner_id = memory.owner_default() and id = ${at.group_id} and deleted_at is null for update`;
  const [k] = await tx`select * from memory.access_note_ask where owner_id = memory.owner_default() and id = ${id}::uuid for update`;
  if (k.state === "opened" || Number(k.version) !== expected) throw conflict("This request changed since you looked at it.", { version: Number(k.version) });
  await asOwner(tx);
  const reason = why(body, by), target = k.entry_id ?? String(k.quest_id), type = k.entry_id ? "entry" as const : "quest" as const;
  if (act === "reject") {
    await tx`update memory.access_note_ask set state = 'kept', group_id = null, decided_at = now() where owner_id = memory.owner_default() and id = ${k.id}`;
    await audit(tx, by.actor, type, target, "readers_kept", null, { ask: String(k.id), audience: k.audience }, reason);
  } else {
    const readers = body.readers === "open" && !named ? "open" : g ? String(g.name) : "";
    if (!readers) throw new Answer(named ? 404 : 400, named ? `No access group ${named}.` : 'Name the access group that may read it, or pass readers "open".');
    if (readers !== "open" && g.decided_by !== "human") {
      await acceptGroup(tx, String(g.id), { expected_epoch: body.expected_epoch, reason: body.reason }, by);
      await asOwner(tx);
    }
    const [still] = await withVersions(tx, tx`k.id = ${k.id}::uuid and k.state <> 'opened'`);
    if (still) await openAll(tx, [still], readers, apply, by, body.reason);
  }
  const [after] = await tx`select id, state, version from memory.access_note_ask where owner_id = memory.owner_default() and id = ${k.id}`;
  return { request: { id: String(after.id), state: String(after.state), version: Number(after.version) } };
}

export type NoteAskView = {
  id: string; version: number; kind: "note" | "quest"; title: string | null; audience: string; group_id: string | null; group: string | null; group_epoch: number | null;
  group_confirmed: boolean; agent: string; principal: string; created_at: unknown;
};

export async function waitingAsks(db: Sql): Promise<{ asks: NoteAskView[]; more: number }> {
  const rows = await db`select k.*, count(*) over ()::int as total, g.name, g.decided_by, g.revocation_epoch, e.title as entry_title, q.title as quest_title
    from memory.access_note_ask k
    left join memory.access_group g on g.owner_id = k.owner_id and g.id = k.group_id and g.deleted_at is null
    left join memory.entry e on e.owner_id = k.owner_id and e.id = k.entry_id
    left join memory.quest q on q.owner_id = k.owner_id and q.id = k.quest_id
    where k.owner_id = memory.owner_default() and k.state = 'waiting' order by k.created_at, k.id limit ${LISTED}`;
  const archived = rows.some((r) => r.entry_id !== null && r.entry_title === null) ? new Map((await ownerColdRecords(db)).map((r) => [r.id, r.title])) : new Map<string, string>();
  return {
    more: Math.max(0, Number(rows[0]?.total ?? 0) - rows.length),
    asks: rows.map((r) => ({
      id: String(r.id), version: Number(r.version), kind: r.entry_id === null ? "quest" : "note",
      title: r.entry_id === null ? `Quest #${r.quest_id}: ${r.quest_title}` : r.entry_title ?? archived.get(String(r.entry_id)) ?? null,
      audience: String(r.audience), group_id: r.name ? String(r.group_id) : null, group: r.name ?? null, group_epoch: r.name ? Number(r.revocation_epoch) : null,
      group_confirmed: r.decided_by === "human", agent: String(r.agent_name), principal: String(r.principal), created_at: r.created_at,
    })),
  };
}
