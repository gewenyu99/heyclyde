// The pickup pile. The person sorts quests on the desk, and the desk starts an agent on the one at the top. Every start goes
// through startQuest, whether the person accepted the quest or the pile's turn came, so one quest never gets two chats.
import { type Row, type Sql, sql } from "./db.ts";
import { normalizeProjectSlug } from "./permissions.ts";
import { boardQuest, elsewhereFrom, PRIORITIES, questId, reads, reopenExpired, type Who } from "./quests.ts";
import { appOf, ONLY_YOU_TAGS, onlyYou, startable } from "./pile-rules.ts";
import { Refused } from "./write.ts";

/** Picked-up quests that may work at once, and that may wait on the person at once. A waiting one frees its place. */
export const PLACES = 2, WAITING = 5;
/** How long a started quest has for its chat to claim it. After that the start counts as failed. */
export const START_MINUTES = 10;

/** Who is moving or starting: the desk (the person, at a signed-in computer) or an agent the person asked. */
export type Mover = { desk: boolean; who: Who };

/** Started, and its chat hasn't claimed it yet but still may. */
const starting = (q: Row) => q.state === "open" && q.started_at && !q.stopped_at && Date.now() - new Date(q.started_at).getTime() < START_MINUTES * 60_000;
const reply = (q: Row | null, extra: Record<string, unknown> = {}) => JSON.stringify({ quest: q && boardQuest(q), ...extra });

export async function wakeableApp(name: string, db: Sql = sql): Promise<string | null> {
  const [a] = await db`select harness from memory.agent where owner_id = memory.owner_default() and name = ${name} and auto_wake`;
  return appOf(a?.harness);
}
const withApp = async (tx: Sql, q: Row): Promise<Row> => ({ ...q, assignee_app: await wakeableApp(q.assignee, tx) });

/** One owner's pile changes one at a time, so its order and its places are always counted on settled rows. */
const lockPile = (tx: Sql) => tx`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext('pile'))`;

const log = (tx: Sql, id: number, { desk, who }: Mover, kind: string, body: string) =>
  tx`insert into memory.quest_note (quest_id, author, device, kind, body)
    values (${id}, ${desk ? "desk" : who.name}, ${who.principal}, ${kind}, ${body})`;

/** Whether this chat works, or worked, on a quest the pile started. Such a chat never adds to the pile. */
export async function fromPile(who: Who, db: Sql = sql): Promise<boolean> {
  const [row] = await db`select 1 from memory.quest where started_from = 'pile' and state in ('claimed', 'done')
    and claimed_by = ${who.name} and claimed_device = ${who.principal} and memory.same_chat(claimed_by, claimed_session, ${who.session}) limit 1`;
  return Boolean(row);
}

async function row(tx: Sql, id: number, { desk, who }: Mover): Promise<Row> {
  const [q] = await tx`select *, xmin::text as revision from memory.quest where id = ${id} for no key update`;
  // The desk is a computer's token, not the owner's sign-in, so a restricted quest is no quest to it.
  if (!q || (desk ? q.readers !== null : !reads(who, q))) throw new Refused(`No quest #${id}.`);
  return q;
}

function repo(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  const slug = normalizeProjectSlug(v);
  if (!slug) throw new Refused("project must be a valid project slug like clyde or owner/repo.");
  return slug;
}

async function release(tx: Sql, id: number, mover: Mover) {
  const [open] = await tx`update memory.quest set state = 'open', claimed_by = null, claimed_device = null, claimed_session = null,
    claimed_at = null, dispatch_id = null, dispatch_run = null, lease_until = null, updated_at = now() where id = ${id} returning *`;
  await log(tx, id, mover, "release", "The person took it back.");
  return open;
}

/** move_quest: into the pile, out of it, or into another bin. On a claimed quest, wall is the person taking it back. The desk can
 * also throw an open quest away, and wall takes it out of the trash again. */
export async function moveQuest(mover: Mover, args: Record<string, unknown>) {
  const id = questId(args.id), to = String(args.to ?? "").trim().toLowerCase(), project = repo(args.project);
  const bin = to !== "urgent" && PRIORITIES.includes(to);
  if (to !== "pile" && to !== "wall" && !bin && !(to === "trash" && mover.desk)) throw new Refused("to must be pile, wall, high, normal or low.");
  const before = args.before === undefined || args.before === null ? null : questId(args.before);
  await reopenExpired();
  return await sql.begin(async (tx) => {
    await lockPile(tx);
    if (!mover.desk && await fromPile(mover.who, tx)) throw new Refused("This chat came from the pickup pile, so it can't move quests. Leave it on the wall for the person.");
    const q = await row(tx, id, mover);
    if (q.state === "abandoned" && mover.desk && to === "wall") {
      const [back] = await tx`update memory.quest set state = 'open', closed_at = null, started_at = null, started_from = null, stopped_at = null,
        updated_at = now() where id = ${id} returning *`;
      await log(tx, id, mover, "reopen", "The person took it out of the trash.");
      return reply(back);
    }
    if (q.state === "done" || q.state === "abandoned") throw new Refused(`Quest #${id} is ${q.state}.`);
    if (q.state === "claimed") {
      if (!mover.desk || to !== "wall") throw new Refused(`Quest #${id} is claimed by ${q.claimed_by}.`);
      return reply(await release(tx, id, mover));
    }
    if (to === "trash") {
      if (starting(q)) throw new Refused(`Quest #${id} is starting now.`);
      const [gone] = await tx`update memory.quest set state = 'abandoned', closed_at = now(), updated_at = now() where id = ${id} returning *`;
      await log(tx, id, mover, "abandon", "The person threw it away.");
      return reply(gone);
    }
    if (to !== "pile") {
      const [moved] = await tx`update memory.quest set pile_rank = null, priority = ${bin ? to : q.priority},
        project = coalesce(${project}, project), updated_at = now() where id = ${id} returning *`;
      await log(tx, id, mover, "move", `To ${to}.`);
      return reply(moved);
    }
    if (starting(q)) throw new Refused(`Quest #${id} is starting now.`);
    if (q.readers !== null) throw new Refused(`Quest #${id} is for some agents only, so the pile doesn't start it. One of them can claim it.`);
    if (onlyYou(q.tags)) throw new Refused(`Quest #${id} is tagged ${q.tags.find((t: string) => ONLY_YOU_TAGS.includes(t))}: only the person can do it.`);
    if (!startable(q.assignee, await wakeableApp(q.assignee, tx) !== null)) throw new Refused(`Quest #${id} is for ${q.assignee}, which the pile doesn't start.`);
    const others = (await tx`select id from memory.quest where state = 'open' and pile_rank is not null and id <> ${id} order by pile_rank, id`)
      .map((r) => Number(r.id));
    const at = before === null ? others.length : others.indexOf(before);
    if (at < 0) throw new Refused(`Quest #${before} isn't in the pile.`);
    others.splice(at, 0, id);
    // Moving it in by hand asks for a new try, so what an earlier start left is cleared.
    await tx`update memory.quest set started_at = null, started_from = null, stopped_at = null, project = coalesce(${project}, project), updated_at = now() where id = ${id}`;
    await tx`update memory.quest q set pile_rank = o.place from unnest(${others}::bigint[]) with ordinality o(id, place) where q.id = o.id`;
    await log(tx, id, mover, "move", "To the pickup pile.");
    return reply((await tx`select * from memory.quest where id = ${id}`)[0]);
  });
}

/** The quest at the top of the pile that can start now, or why none can. The desk has no checkout for those in skip. */
async function next(tx: Sql, waiting: number[], skip: number[], elsewhere: (q: Row) => string | null): Promise<Row | string> {
  const live = (await tx`select id from memory.quest where started_from = 'pile'
    and (state = 'claimed' or (state = 'open' and stopped_at is null and started_at > now() - make_interval(mins => ${START_MINUTES}::int)))`).map((r) => Number(r.id));
  const idle = live.filter((id) => waiting.includes(id)).length;
  const pile = await tx`select * from memory.quest where state = 'open' and pile_rank is not null and readers is null
    order by pile_rank, id for no key update`;
  if (!pile.length) return "empty";
  if (live.length - idle >= PLACES || idle >= WAITING) return "full";
  return pile.find((q) => q.project && !skip.includes(Number(q.id)) && !elsewhere(q)) ?? "needs_repo";
}

/** start_quest, for the desk alone. Takes the quest before any chat exists: a crash after this leaves a quest that says it
 * didn't start, never two chats on it. Asked again for a quest already started, it gives the same start back. */
export async function startQuest(mover: Mover, args: Record<string, unknown>) {
  const from = args.from === "pile" ? "pile" : "desk", project = repo(args.project);
  const ids = (v: unknown) => Array.isArray(v) ? v.map(Number).filter(Number.isSafeInteger) : [];
  await reopenExpired();
  return await sql.begin(async (tx) => {
    await lockPile(tx);
    if (args.refused === true) return await putBack(tx, mover, questId(args.id), String(args.started_at ?? ""));
    const elsewhere = await elsewhereFrom(mover.who.principal, tx);
    const q = from === "pile" ? await next(tx, ids(args.waiting), ids(args.skip), elsewhere) : await row(tx, questId(args.id), mover);
    if (typeof q === "string") return reply(null, { reason: q });
    if (q.state === "done" || q.state === "abandoned") throw new Refused(`Quest #${q.id} is ${q.state}.`);
    if (q.state === "claimed" || starting(q)) return reply(await withApp(tx, q), { again: true });
    // The person may start it here anyway, and a chat that already runs here may carry on. Carrying on isn't a new start by hand.
    if (elsewhere(q) && args.here !== true && args.carry !== true) return reply(null, { reason: "elsewhere" });
    if (!q.project && !project) return reply(null, { reason: "needs_repo" });
    return await reserve(tx, mover, q, args.carry === true && q.started_from === "pile" ? "pile" : from, project);
  });
}

/** Replace just the claim the person saw. The release trigger stamps stopped_at, so reserve in a second
 * statement under the same locks. Neither the open row nor a partial audit trail can escape on failure. */
export async function restartQuest(mover: Mover, args: Record<string, unknown>) {
  if (!mover.desk) throw new Refused("Only the signed-in desk restarts quests.");
  const id = questId(args.id);
  await reopenExpired();
  return await sql.begin(async (tx) => {
    await lockPile(tx);
    const q = await row(tx, id, mover);
    if (q.state !== "claimed" || !q.started_at || q.dispatch_id || q.revision !== args.revision ||
        new Date(q.started_at).toISOString() !== args.started_at)
      throw new Refused(`Quest #${id} changed. Refresh the wall before restarting.`);
    if (!q.project) return reply(null, { reason: "needs_repo" });
    await release(tx, id, mover);
    return await reserve(tx, mover, q, "desk", null);
  });
}

async function reserve(tx: Sql, mover: Mover, q: Row, from: "desk" | "pile", project: string | null) {
  if (onlyYou(q.tags)) throw new Refused(`Quest #${q.id} is for the person alone.`);
  // Even starts in the same millisecond need different stamps, so a late refusal can't undo a later start.
  const [started] = await tx`update memory.quest set pile_rank = null, started_at = greatest(date_trunc('milliseconds', now()), started_at + interval '1 millisecond'), started_from = ${from}, stopped_at = null,
    project = coalesce(${project}, project), updated_at = now() where id = ${q.id} returning *`;
  await log(tx, Number(q.id), mover, "start", from === "pile" ? "From the pickup pile." : "Accepted by the person.");
  return reply(await withApp(tx, started), { again: false });
}

/** The host refused to start the chat, so nothing ran: the quest goes back on top of the pile, or stays on the wall. */
async function putBack(tx: Sql, mover: Mover, id: number, startedAt: string) {
  const q = await row(tx, id, mover);
  if (q.state !== "open" || q.stopped_at || !q.started_at || new Date(q.started_at).toISOString() !== startedAt) throw new Refused(`Quest #${id} has no such start.`);
  const [back] = await tx`update memory.quest set started_at = null, started_from = null, updated_at = now(),
      pile_rank = case when ${q.started_from === "pile"} then (select coalesce(min(pile_rank), 1) - 1 from memory.quest where state = 'open') end
    where id = ${id} returning *`;
  await log(tx, id, mover, "move", "The app refused to start it.");
  return reply(back);
}
