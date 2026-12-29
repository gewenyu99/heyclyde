// The owner's half of access groups, under /me/access. /me takes only the owner's own sign-in, never a computer's token or an
// app's, so what is decided here was decided by the person. Each change names the version the person was looking at, and one that
// moved since is a 409 that changes nothing. Every change leaves a grant_audit row.
import { type Row, type Sql, sql } from "./db.ts";
import { audit, tags } from "./access.ts";
import { ownerColdRecords } from "./archive.ts";
import { connectedApps } from "./connected-apps.ts";
import { bindingCandidateAgents, uniqueStrings } from "./core/binding.ts";
import { AUTHOR_ONLY, GROUP_RE, MAX_MEMBERS, MAX_ROLES, parseMembers, parseSelector, TAG_RE } from "./core/access.ts";
import { lockNotes } from "./masks.ts";
import { redactText } from "./redact.ts";
import { forgetGraph } from "./search.ts";

/** An answer other than 200. Thrown inside the transaction, so nothing written before it stays. */
export class Answer extends Error {
  constructor(readonly status: number, message: string, readonly more: Record<string, unknown> = {}) {
    super(message);
  }
}
type Body = Record<string, unknown>;
/** Who gave the answer, for the audit: the owner's page, or a chat card (approvals.ts), which also says which app it was in. */
export type By = { actor: string; app?: string };
const OWNER: By = { actor: "owner" };
/** The reason a card's answer is written down with. It has no field for one. */
const why = (body: Body, by: By) => reasonOf(body) ?? (by.app ? `Answered on a card in ${by.app}`.slice(0, 500) : null);
const MAX_ITEMS = 50;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const s = (v: unknown) => typeof v === "string" ? v : "";
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;

const stale = (epoch: number) =>
  new Answer(409, "This group changed since you looked at it. Read it again, then decide.", { code: "stale_epoch", epoch });
const conflict = (message: string, more: Record<string, unknown> = {}) => new Answer(409, message, { code: "policy_conflict", ...more });

function version(v: unknown, name: string): number {
  if (!Number.isSafeInteger(v) || (v as number) < 0) throw new Answer(400, `${name} is required: the number you were shown.`);
  return v as number;
}
function reasonOf(body: Body): string | null {
  const reason = redactText(s(body.reason).replace(CONTROL, " ").trim())[0];
  if (reason.length > 500) throw new Answer(400, "reason is at most 500 characters.");
  return reason || null;
}
function membersOf(raw: unknown): string[] {
  const { members, errs } = parseMembers(raw);
  if (errs.length) throw new Answer(400, errs.join("\n"));
  return members;
}

const view = (g: Row) => ({
  id: String(g.id), name: String(g.name), members: g.members, topic_tags: g.topic_tags ?? [], decided_by: String(g.decided_by),
  reason: g.reason ?? null, created_by: g.created_by, created_principal: g.created_principal ?? null,
  revocation_epoch: Number(g.revocation_epoch), created_at: g.created_at, updated_at: g.updated_at, deleted_at: g.deleted_at ?? null,
});
const state = (g: Row) => {
  const { name, members, topic_tags, decided_by, revocation_epoch, deleted_at } = view(g);
  return { name, members, topic_tags, decided_by, revocation_epoch, deleted: deleted_at !== null };
};

/** The group, locked, if it is still as the owner saw it. */
async function seen(tx: Sql, id: string, body: Body): Promise<Row> {
  const expected = version(body.expected_epoch, "expected_epoch");
  const [g] = UUID.test(id) ? await tx`select * from memory.access_group where id = ${id}::uuid and deleted_at is null for update` : [];
  if (!g) throw new Answer(404, "No such access group.");
  if (Number(g.revocation_epoch) !== expected) throw stale(Number(g.revocation_epoch));
  return g;
}

/** The table takes a confirmed group, and any change to one, from nothing but these routes: access_group_guard refuses it in a
 * transaction that doesn't say so. */
const asOwner = (tx: Sql) => tx`select set_config('memory.decided_by', 'owner', true)`;

/** accept: the owner confirms a proposal, as it stands or with other members or topics. */
async function accept(tx: Sql, id: string, body: Body, by = OWNER) {
  const g = await seen(tx, id, body);
  if (g.decided_by === "human") {
    throw new Answer(409, "You already confirmed this group. Change its members instead.", { code: "human_group_protected", epoch: Number(g.revocation_epoch) });
  }
  // A proposal from before selectors named credentials can hold ones that match nobody, so what is stored is checked too.
  const members = membersOf(body.members ?? g.members), errs: string[] = [];
  const topics = body.topic_tags === undefined ? g.topic_tags as string[] : tags(errs, body.topic_tags);
  if (errs.length) throw new Answer(400, errs.join("\n"));
  await asOwner(tx);
  const [after] = await tx`update memory.access_group set decided_by = 'human', members = ${tx.json(members)}, topic_tags = ${topics}::text[], updated_at = now()
    where id = ${g.id} returning *`;
  await audit(tx, by.actor, "group", String(g.id), "accept", state(g), state(after), why(body, by));
  return { group: view(after) };
}

/** members: who is in a confirmed group from now on. An agent left out loses what the group reads at its next request. */
async function members(tx: Sql, id: string, body: Body, by = OWNER) {
  const g = await seen(tx, id, body);
  if (g.decided_by !== "human") throw conflict("This group is still a proposal. Accept it, with the members you want.");
  const list = membersOf(body.members);
  await asOwner(tx);
  const [after] = await tx`update memory.access_group set members = ${tx.json(list)}, updated_at = now() where id = ${g.id} returning *`;
  await audit(tx, by.actor, "group", String(g.id), "members", state(g), state(after), why(body, by));
  return { group: view(after) };
}

/** delete: for good. The row stays, so its name can be used again without the new group reading what this one could. */
async function remove(tx: Sql, id: string, body: Body, by = OWNER) {
  const g = await seen(tx, id, body);
  await asOwner(tx);
  const [after] = await tx`update memory.access_group set deleted_at = now(), updated_at = now() where id = ${g.id} returning *`;
  await audit(tx, by.actor, "group", String(g.id), "delete", state(g), state(after), why(body, by));
  return { group: view(after) };
}

/** expected is null for what is changed along with something the owner named: they were shown no version of it. */
type Item = { id: string; expected: number | null };
function items(raw: unknown, what: string, ok: RegExp): Item[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) throw new Answer(400, `${what} must be a list of at most ${MAX_ITEMS} {id, expected_policy_version}.`);
  const out = raw.map((x) => {
    const id = typeof x?.id === "number" ? String(x.id) : s(x?.id).trim();
    if (!ok.test(id)) throw new Answer(400, `${JSON.stringify(x?.id ?? null)} in ${what} isn't an id.`);
    return { id, expected: version(x.expected_policy_version, "expected_policy_version") };
  });
  if (new Set(out.map((x) => x.id)).size !== out.length) throw new Answer(400, `${what} names an id twice.`);
  return out;
}

/** What may read an entry now, live or archived, and that policy's version. null when there is no such entry. The caller has its locks. */
async function entryPolicy(tx: Sql, id: string) {
  const [live] = await tx`select readers, policy_version from memory.entry where id = ${id} for update`;
  const [kept] = await tx`select readers, group_id, policy_version from memory.entry_access_policy where entry_id = ${id} for update`;
  const cold = live ? null : (await ownerColdRecords(tx)).find((r) => r.id === id);
  if (!live && !cold) return null;
  const sources = (await tx`select source from memory.entry_grant where entry_id = ${id} order by source`).map((r) => String(r.source));
  return {
    live: Boolean(live), version: Number((live ?? kept)?.policy_version ?? 1),
    state: { readers: (live ?? kept ?? cold!).readers ?? null, grants: sources },
  };
}

/** The notes that say the same as these and are still open: every other version of one, older or newer, archived or not. */
async function openCopies(tx: Sql, ids: string[]): Promise<{ id: string; policy_version: number }[]> {
  if (!ids.length) return [];
  const cold = await ownerColdRecords(tx), family = new Set(ids);
  for (let from = ids; from.length;) {
    const near = (await tx`select src, dst from memory.link where type = 'supersedes' and (src = any(${from}::text[]) or dst = any(${from}::text[]))`)
      .flatMap((l) => [String(l.src), String(l.dst)]);
    // The archive drops a note's links and keeps the note that replaced it, and the ones it replaced, in its record.
    for (const r of cold) {
      const next = [r.superseded_by, ...(r.links ?? []).filter((l) => l.type === "supersedes").map((l) => l.other)].filter((x): x is string => Boolean(x));
      if (from.includes(r.id)) near.push(...next);
      else if (next.some((x) => from.includes(x))) near.push(r.id);
    }
    from = [...new Set(near)].filter((id) => !family.has(id));
    for (const id of from) family.add(id);
  }
  const all = [...family];
  const live = new Map((await tx`select id, readers, policy_version from memory.entry where id = any(${all}::text[])`).map((r) => [String(r.id), r]));
  const kept = new Map((await tx`select entry_id, policy_version from memory.entry_access_policy where entry_id = any(${all}::text[])`)
    .map((r) => [String(r.entry_id), Number(r.policy_version)]));
  const records = new Map(cold.map((r) => [r.id, r]));
  return all.filter((id) => live.has(id) ? live.get(id)!.readers === null : records.has(id) && !records.get(id)!.readers).sort()
    .map((id) => ({ id, policy_version: Number(live.get(id)?.policy_version ?? kept.get(id) ?? 1) }));
}

/** apply: sets who reads these notes and quests, archived notes included. All of them, or none. A quest that gets restricted takes
 * the history note of its completion along, which repeats its text, while that note is open. One the owner restricted already
 * stays as it is and is named in already_restricted. What else repeats one of them and is still open (another version of a note, a
 * quest's result) is named in also_open, for the owner to decide. */
async function apply(tx: Sql, body: Body) {
  const raw = s(body.readers).trim().toLowerCase();
  if (raw !== "open" && raw !== AUTHOR_ONLY && !GROUP_RE.test(raw)) throw new Answer(400, "readers must be open, @author or an access group's name.");
  const readers = raw === "open" ? null : raw;
  const entries = items(body.entries, "entries", ENTRY_ID), quests = items(body.quests, "quests", /^[1-9]\d{0,14}$/);
  if (!entries.length && !quests.length) throw new Answer(400, "Name entries or quests to apply it to.");
  const principals = body.principals === undefined || body.principals === null ? [] : body.principals;
  if (!Array.isArray(principals) || principals.length > MAX_MEMBERS) throw new Answer(400, `principals must be a list of at most ${MAX_MEMBERS} credentials.`);
  const direct = [...new Set(principals.map((p) => {
    const parsed = parseSelector(s(p).startsWith("principal:") ? p : `principal:${s(p)}`);
    if ("error" in parsed) throw new Answer(400, parsed.error);
    return parsed.selector;
  }))];
  if (direct.length && (readers === null || quests.length)) throw new Answer(400, "principals go with restricted entries only.");
  const reason = reasonOf(body);

  let groupId: string | null = null;
  if (readers && readers !== AUTHOR_ONLY) {
    const [g] = await tx`select id, decided_by from memory.access_group where name = ${readers} and deleted_at is null for share`;
    if (!g) throw new Answer(404, `No access group ${readers}.`);
    if (g.decided_by !== "human") throw conflict(`Access group ${readers} is still a proposal. Accept it first.`);
    groupId = String(g.id);
  }
  const sources = [...(groupId ? [`group:${groupId}`] : readers ? [AUTHOR_ONLY] : []), ...direct];

  // Quests first, as completing one does, then notes, each in id order, so two of these at once can't each hold what the other waits for.
  const board = new Map((quests.length ? await tx`select id, readers, readers_group, policy_version, posted_by, posted_device,
        history_entry, result_entry from memory.quest
      where id = any(${quests.map((q) => q.id)}::bigint[]) order by id for update` : []).map((q) => [String(q.id), q]));
  const history = new Map((readers ? [...board.values()] : []).filter((q) => q.history_entry).map((q) => [String(q.history_entry), q]));
  const along: Item[] = [...history.keys()].filter((id) => !entries.some((e) => e.id === id)).map((id) => ({ id, expected: null }));
  const already: { id: string; policy_version: number }[] = [];
  const changed: Record<string, unknown>[] = [], done: Record<string, unknown>[] = [];
  const named = [...entries, ...along].sort((a, b) => a.id < b.id ? -1 : 1), ids = named.map((e) => e.id);
  // All the rows, then all the notes' own locks, as a mask, a forget and a redact take them (lockNotes). An archived note has no row, so
  // going note by note would hold its lock while waiting for the next one's row. A note erased while this waited has no policy to write.
  await tx`select 1 from memory.entry where id = any(${ids}::text[]) order by id for update`;
  await lockNotes(tx, ids);
  for (const { id, expected } of named) {
    const now = await entryPolicy(tx, id);
    if (!now && expected === null) continue;
    if (!now) throw new Answer(404, `No entry ${id}.`);
    if (expected !== null && now.version !== expected) throw conflict(`Who can read entry ${id} changed since you looked at it.`, { entry: id, policy_version: now.version });
    // @author is a quest's poster and a note's writer. When another agent completed the quest, those are two agents: the one that
    // lost the quest would keep its text, and the one that keeps the quest couldn't read it.
    const quest = readers === AUTHOR_ONLY ? history.get(id) : undefined;
    if (quest && !(await tx`select 1 from memory.entry_provenance where entry_id = ${id} and agent = ${quest.posted_by} and device = ${quest.posted_device}`).length) {
      throw conflict(`Quest #${quest.id} was completed by another agent than the one that posted it, so @author can't cover both it and ` +
        `its history note ${id}. Apply an access group instead.`, { quest: Number(quest.id), entry: id, policy_version: Number(quest.policy_version) });
    }
    if (expected === null && now.state.readers !== null) {
      already.push({ id, policy_version: now.version });
      continue;
    }
    const next = now.version + 1;
    if (now.live) await tx`update memory.entry set readers = ${readers}, policy_version = ${next} where id = ${id}`;
    // The triggers keep up with readers by name. This says which group, and what is granted besides.
    await tx`insert into memory.entry_access_policy (entry_id, readers, group_id, policy_version) values (${id}, ${readers}, ${groupId}, ${next})
      on conflict (owner_id, entry_id) do update set readers = excluded.readers, group_id = excluded.group_id,
        policy_version = excluded.policy_version, updated_at = now()`;
    await tx`delete from memory.entry_grant where entry_id = ${id}`;
    for (const source of sources) await tx`insert into memory.entry_grant (entry_id, source) values (${id}, ${source})`;
    await audit(tx, OWNER.actor, "entry", id, "apply", { ...now.state, policy_version: now.version }, { readers, grants: sources, policy_version: next }, reason);
    changed.push({ entry: id, policy_version: next });
  }
  for (const { id, expected } of [...quests].sort((a, b) => Number(a.id) - Number(b.id))) {
    const q = board.get(id);
    if (!q) throw new Answer(404, `No quest #${id}.`);
    if (Number(q.policy_version) !== expected) {
      throw conflict(`Who can read quest #${id} changed since you looked at it.`, { quest: Number(id), policy_version: Number(q.policy_version) });
    }
    const next = Number(q.policy_version) + 1;
    // A restricted quest leaves the pickup pile, which starts agents without asking who may read it.
    await tx`update memory.quest set readers = ${readers}, readers_group = ${groupId}, policy_version = ${next}, updated_at = now(),
      pile_rank = case when ${readers}::text is null then pile_rank end where id = ${id}`;
    await audit(tx, OWNER.actor, "quest", id, "apply", { readers: q.readers, group_id: q.readers_group, policy_version: expected },
      { readers, group_id: groupId, policy_version: next }, reason);
    done.push({ quest: Number(id), policy_version: next });
  }
  // The notes the owner named come first, then the quests, then what those took along.
  const taken = new Set(along.map((e) => e.id));
  const applied = [...changed.filter((c) => !taken.has(String(c.entry))), ...done, ...changed.filter((c) => taken.has(String(c.entry)))];
  if (!readers) return { readers: "open", applied };
  const results = [...board.values()].map((q) => q.result_entry).filter(Boolean).map(String);
  return { readers, applied, already_restricted: already, also_open: await openCopies(tx, [...new Set([...entries, ...along].map((e) => e.id).concat(results))]) };
}

/** One at a time for each credential until the transaction ends: who changes what the owner decided about it, and what it changes for them on
 * a card (approvals.ts). A credential nothing was decided about has no row to lock. */
export const lockPrincipal = async (tx: Sql, principal: string): Promise<void> =>
  void await tx`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext(${"principal:" + principal}))`;

/** principals: the role tags the owner gives one credential, and whether it is shut out of everything restricted. */
async function setPrincipal(tx: Sql, body: Body, by = OWNER) {
  const parsed = parseSelector(`principal:${s(body.principal)}`);
  if ("error" in parsed) throw new Answer(400, "principal must be a computer's name or oauth:<client id>.");
  const principal = parsed.selector.slice("principal:".length);
  if (!principal.startsWith("oauth:") && !(await tx`select 1 from memory.device where name = ${principal}`).length) {
    throw new Answer(404, `No computer ${principal}.`);
  }
  const roles = body.role_tags;
  if (roles !== undefined && !(Array.isArray(roles) && roles.length <= MAX_ROLES && roles.every((t) => TAG_RE.test(s(t))))) {
    throw new Answer(400, `role_tags must be at most ${MAX_ROLES} tags of lowercase letters, digits and dashes.`);
  }
  if (body.quarantined !== undefined && typeof body.quarantined !== "boolean") throw new Answer(400, "quarantined must be true or false.");
  if (roles === undefined && body.quarantined === undefined) throw new Answer(400, "Pass role_tags or quarantined.");
  const reason = why(body, by);
  // Two first answers at once would both find no row, so they take turns.
  await lockPrincipal(tx, principal);
  const [old] = await tx`select * from memory.principal_policy where principal = ${principal} for update`;
  const have = Number(old?.policy_version ?? 0);
  if ((body.expected_policy_version === undefined ? 0 : version(body.expected_policy_version, "expected_policy_version")) !== have) {
    throw conflict(`What you decided about ${principal} changed since you looked at it.`, { policy_version: have });
  }
  const shut = body.quarantined === undefined ? Boolean(old?.quarantined_at) : body.quarantined as boolean;
  const [row] = await tx`insert into memory.principal_policy (principal, role_tags, quarantined_at, reason, policy_version)
    values (${principal}, ${[...new Set((roles ?? old?.role_tags ?? []) as string[])]}::text[], ${shut ? old?.quarantined_at ?? new Date() : null}, ${reason}, ${have + 1})
    on conflict (owner_id, principal) do update set role_tags = excluded.role_tags, quarantined_at = excluded.quarantined_at,
      reason = excluded.reason, policy_version = excluded.policy_version, updated_at = now() returning *`;
  const short = (r: Row | undefined) => r ? { role_tags: r.role_tags, quarantined: r.quarantined_at !== null, policy_version: Number(r.policy_version) } : null;
  await audit(tx, by.actor, "principal", principal, shut !== Boolean(old?.quarantined_at) ? (shut ? "quarantine" : "release") : "roles", short(old), short(row), reason);
  return { principal, ...short(row) };
}

/** Every credential the owner let in, a computer or an app, with what they decided about it and the selectors that name it.
 * `agents` are the names the agents on it gave themselves, there to recognise it by: no selector goes by them. */
export async function principals(owner: string) {
  // One after the other: they share the request's one connection.
  const policies = new Map((await sql`select principal, role_tags, quarantined_at, reason, policy_version, updated_at from memory.principal_policy`)
    .map((r) => [String(r.principal), r]));
  // Bots that share a connection share one row, which lists them all.
  const live = new Set((await sql`select name from memory.agent`).map((r) => String(r.name)));
  const agents = new Map<string, string[]>();
  for (const b of await sql`select principal, agent, agents, slots from memory.agent_binding`) {
    const names = [...agents.get(String(b.principal)) ?? [], ...bindingCandidateAgents(b).filter((n) => live.has(n))];
    agents.set(String(b.principal), uniqueStrings(names).sort());
  }
  const devices = await sql`select id, name, last_seen, revoked_at from memory.device order by revoked_at nulls first, name`;
  const apps = await connectedApps(owner);
  const known = new Map<string, Row>();
  for (const d of devices) {
    if (!known.has(d.name)) known.set(String(d.name), { kind: "computer", name: String(d.name), device_id: Number(d.id), last_seen: d.last_seen, revoked: d.revoked_at !== null });
  }
  for (const a of apps) known.set(`oauth:${a.id}`, { kind: "app", name: a.name, device_id: null, last_seen: null, revoked: false });
  // One the owner decided about stays listed after it was disconnected.
  for (const p of policies.keys()) {
    if (!known.has(p)) known.set(p, { kind: p.startsWith("oauth:") ? "app" : "computer", name: p.replace(/^oauth:/, ""), device_id: null, last_seen: null, revoked: true });
  }
  return [...known].map(([principal, about]) => {
    const p = policies.get(principal);
    const selectors = [`principal:${principal}`, ...(about.device_id ? [`device:${about.device_id}`] : [])].filter((x) => !("error" in parseSelector(x)));
    return {
      principal, ...about, selectors, agents: agents.get(principal) ?? [], role_tags: (p?.role_tags ?? []) as string[],
      quarantined_at: p?.quarantined_at ?? null, reason: p?.reason ?? null, policy_version: Number(p?.policy_version ?? 0), updated_at: p?.updated_at ?? null,
    };
  });
}

/** Every group that isn't deleted, as the owner sees it. */
export const groups = async () => (await sql`select * from memory.access_group where deleted_at is null order by name, created_at`).map(view);

/** One change a card's receipt allows, in the caller's transaction: the same functions the routes below run. */
export const answer = (tx: Sql, what: "accept" | "members" | "delete" | "principal", id: string, body: Body, by: By): Promise<Body> =>
  what === "principal" ? setPrincipal(tx, { ...body, principal: id }, by) : { accept, members, delete: remove }[what](tx, id, body, by);

/** Every /me/access route, or null for a path that isn't one. */
export async function handle(req: Request, path: string, owner: string, read: () => Promise<Body | null>): Promise<Response | null> {
  if (!path.startsWith("/me/access/")) return null;
  const route = path.slice("/me/access/".length);
  if (req.method === "GET") {
    if (route === "groups") {
      // ?deleted=1 adds the ones deleted for good, whose names what they closed still carries.
      const all = new URL(req.url).searchParams.get("deleted") === "1";
      return Response.json({ groups: (await sql`select * from memory.access_group where deleted_at is null or ${all} order by deleted_at nulls first, name, created_at`).map(view) });
    }
    if (route === "principals") {
      return Response.json({ principals: await principals(owner) });
    }
    if (route === "audit") {
      const n = Number(new URL(req.url).searchParams.get("limit") ?? 100);
      return Response.json({
        audit: await sql`select id, actor, target_type, target_id, action, old_state, new_state, reason, created_at from memory.grant_audit
          order by created_at desc, id limit ${Number.isInteger(n) ? Math.min(Math.max(n, 1), 500) : 100}`,
      });
    }
    return null;
  }
  const on = /^groups\/([^/]+)\/(accept|members|delete)$/.exec(route);
  if (req.method !== "POST" || !(on || route === "apply" || route === "principals")) return null;
  const body = await read();
  if (!body) return Response.json({ error: "Body must be a JSON object." }, { status: 400 });
  try {
    const out = await sql.begin(async (tx): Promise<Body> =>
      on ? await { accept, members, delete: remove }[on[2] as "accept" | "members" | "delete"](tx, on[1], body)
        : route === "apply" ? await apply(tx, body) : await setPrincipal(tx, body)
    );
    forgetGraph(owner);
    return Response.json(out);
  } catch (e) {
    if (e instanceof Answer) return Response.json({ error: e.message, ...e.more }, { status: e.status });
    throw e;
  }
}
