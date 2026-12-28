// Access groups: which of the person's agents may read a note or a quest. An item is open to all of them while its readers
// is null. A readers value names a group (members are selectors: core/access.ts) or @author. The rule itself is
// entryReadable/questReadable and readersSql (permissions.ts); this file works out who the caller is in, and runs the
// access_group tool, which proposes a grouping for the person to confirm and records their answer.
import { type Row, type Sql, sql } from "./db.ts";
import { AUTHOR_ONLY, GROUP_RE, inGroup, MAX_TAGS, type Member, parseMembers, TAG_RE } from "./core/access.ts";
import type { AgentScope } from "./permissions.ts";
import { forgetGraph } from "./search.ts";
import { redactText } from "./redact.ts";
import { Refused } from "./core/write-rules.ts";

export { AUTHOR_ONLY };
export type Access = { groups: string[]; authored: Set<string> };

const s = (v: unknown) => typeof v === "string" ? v : "";
// Control characters but newline and tab, NUL included, which Postgres refuses.
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The groups this caller is in, and the restricted entries it wrote: what its scope carries to every read. The author is
 * the agent and device in the entry's provenance, the way provenanceLine says "(you wrote this)". */
export async function accessOf(db: Sql, member: Member, device: string): Promise<Access> {
  const groups = (await db`select name, members from memory.access_group where owner_id = memory.owner_default()`)
    .filter((g) => inGroup(g.members, member)).map((g) => String(g.name));
  const authored = await db`select p.entry_id from memory.entry_provenance p
    join memory.entry e on e.owner_id = p.owner_id and e.id = p.entry_id
    where p.owner_id = memory.owner_default() and e.readers is not null and p.agent = ${member.name} and p.device = ${device}`;
  return { groups, authored: new Set(authored.map((r) => String(r.entry_id))) };
}

/** The scope of a caller that never registered: no realm, project or computer rule binds it, but the readers rule does. */
export async function unregisteredScope(db: Sql, name: string, principal: string, sessionRepo: string | null = null): Promise<AgentScope> {
  return {
    name, context: "both", computer: null, projects: [], agentType: "other", strictProjects: false, sessionRepo, principal,
    unregistered: true, ...await accessOf(db, { name, registered: false }, principal),
  };
}

/** The registered agents, each with the device it runs on, for naming a group's members. */
async function agents(db: Sql) {
  return (await db`select a.name, a.type, a.harness, a.device_id, d.name as device
      from memory.agent a left join memory.device d on d.owner_id = a.owner_id and d.id = a.device_id
      where a.owner_id = memory.owner_default() order by a.name`)
    .map((a) => ({
      member: { name: String(a.name), type: a.type, harness: a.harness, deviceId: a.device_id === null ? null : Number(a.device_id), registered: true } as Member,
      label: a.device ? `${a.name}@${a.device}` : String(a.name),
    }));
}

/** Names, the first few and how many more. */
const shortened = (names: string[], n = 4) =>
  !names.length ? "none" : names.length <= n ? names.join(", ") : `${names.slice(0, n).join(", ")} and ${names.length - n} more`;

async function group(db: Sql, name: string): Promise<Row | null> {
  const [g] = await db`select * from memory.access_group where owner_id = memory.owner_default() and name = ${name}`;
  return g ?? null;
}

/** The registered agents a group lets in and leaves out. */
async function split(db: Sql, members: unknown) {
  const all = await agents(db);
  return { in: all.filter((a) => inGroup(members, a.member)), out: all.filter((a) => !inGroup(members, a.member)) };
}

/** The line every remember and post_quest reply ends with: who can read what was just written. */
export async function visibleLine(db: Sql, readers: string | null, writer: string, asked = false): Promise<string> {
  if (readers === null) return "Visible to: all your agents.";
  if (readers === AUTHOR_ONLY) return `Visible to: only you (${writer})${asked ? " until the person answers" : ""}.`;
  const g = await group(db, readers);
  if (!g) return `Visible to: only you (${writer}): group ${readers} no longer exists.`;
  const { in: inside, out } = await split(db, g.members);
  const shut = out.filter((a) => a.member.name !== writer).length;
  return `Visible to: ${readers} (${shortened(inside.map((a) => a.label))}); ${plural(shut, "registered agent")} can't read it.` +
    (g.decided_by === "proposed" ? " Proposed, not yet confirmed by the person." : "");
}

/** What a remember or post_quest asked for in readers and audience: the readers value to store (undefined when none was
 * asked for, so a replacement keeps the old note's), and whether the agent asked and still waits on the person. */
export async function resolveReaders(db: Sql, raw: unknown, audienceRaw: unknown): Promise<{ readers?: string | null; asked: boolean; applied?: string; audience?: string }> {
  if (raw === undefined || raw === null || raw === "") return { asked: false };
  const r = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (r === "open") return { readers: null, asked: false };
  if (r === AUTHOR_ONLY) return { readers: AUTHOR_ONLY, asked: false };
  if (r === "ask") {
    const audience = s(audienceRaw).trim().toLowerCase();
    if (!TAG_RE.test(audience)) {
      throw new Refused('readers "ask" needs audience: a short lowercase topic tag (letters, digits and dashes), like evals or reviews.');
    }
    // One answer of the person's settles every later note on the same topic, so the question is never asked twice.
    const [g] = await db`select name from memory.access_group where owner_id = memory.owner_default() and decided_by = 'human'
      and topic_tags @> array[${audience}::text] order by updated_at desc, name limit 1`;
    return g ? { readers: String(g.name), asked: false, applied: String(g.name), audience } : { readers: AUTHOR_ONLY, asked: true, audience };
  }
  if (!GROUP_RE.test(r) || !(await group(db, r))) {
    throw new Refused(`No access group ${r || JSON.stringify(raw)}. Create it with access_group {action: "propose"}, or pass readers "@author", "ask" or "open".`);
  }
  return { readers: r, asked: false };
}

/** The lines after a remember or post_quest reply: how an "ask" was settled or what to ask the person, then who can read it. */
export async function readersNote(db: Sql, r: { readers: string | null; asked: boolean; applied?: string; audience?: string },
  writer: string, item: { entry?: string; quest?: number }) {
  const lines: string[] = [];
  if (r.applied) lines.push(`Applied access group ${r.applied}: the person chose it for ${r.audience}.`);
  if (r.asked) {
    const target = item.entry ? `entries: ["${item.entry}"]` : `quests: [${item.quest}]`;
    lines.push(`Ask the person who should read notes about ${r.audience}, and propose a grouping: access_group ` +
      `{action: "propose", name, members, topic_tags: ["${r.audience}"], reason} gives you the question to put to them. ` +
      `Once they answer, access_group {action: "accept", name} records it, and access_group {action: "apply", name, ${target}} ` +
      "opens this to the group.");
  }
  lines.push(await visibleLine(db, r.readers, writer, r.asked));
  return lines.join("\n");
}

/** The agent the tool acts as: its name and credential, which make it the author of what it wrote. */
export type Caller = { name: string; principal: string; sharedUnregistered?: boolean };

function tags(errs: string[], raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [...new Set(list.map((t) => s(t).trim().toLowerCase()))];
  if (out.length > MAX_TAGS || !out.every((t) => TAG_RE.test(t))) errs.push(`topic_tags: at most ${MAX_TAGS}, each lowercase letters, digits and dashes, up to 40 characters.`);
  return out;
}

function groupName(raw: unknown): string {
  const name = s(raw).trim().toLowerCase();
  if (!GROUP_RE.test(name)) throw new Refused("name must be 1 to 40 lowercase letters, digits and dashes, starting with a letter or digit.");
  return name;
}

/** access_group {action: list | propose | accept | apply}. */
export async function accessGroup(who: Caller, args: Record<string, unknown>): Promise<string> {
  const action = s(args.action).trim().toLowerCase();
  if (action === "list") return await list(sql);
  if (action === "propose") return await propose(sql, who, args);
  if (action === "accept") return await accept(sql, args);
  if (action === "apply") return await apply(sql, who, args);
  throw new Refused("action must be list, propose, accept or apply.");
}

async function list(db: Sql) {
  const groups = await db`select * from memory.access_group where owner_id = memory.owner_default() order by name`;
  const all = await agents(db);
  if (!groups.length) {
    return `No access groups. Notes and quests are open to all ${plural(all.length, "registered agent")}. ` +
      'access_group {action: "propose"} drafts one for the person to confirm.';
  }
  return [`${plural(groups.length, "access group")}, ${plural(all.length, "registered agent")}:`, ...groups.map((g) => {
    const inside = all.filter((a) => inGroup(g.members, a.member)).map((a) => a.label);
    const topics = g.topic_tags?.length ? ` Topics: ${g.topic_tags.join(", ")}.` : "";
    return `- ${g.name} [${g.decided_by === "human" ? "confirmed by the person" : "proposed"}] members ${(g.members as string[]).join(", ")}: ` +
      `${inside.length} of ${all.length} agents (${shortened(inside)}).${topics}`;
  })].join("\n");
}

async function propose(db: Sql, who: Caller, args: Record<string, unknown>) {
  const name = groupName(args.name);
  const errs: string[] = [];
  const { members, errs: memberErrs } = parseMembers(args.members);
  errs.push(...memberErrs);
  const topics = tags(errs, args.topic_tags);
  const reason = redactText(s(args.reason).replace(CONTROL, " ").trim())[0];
  if (!reason) errs.push("reason is required: why these agents, in a sentence the person will read.");
  if (reason.length > 500) errs.push(`reason is ${reason.length} characters. The most is 500.`);
  if (errs.length) throw new Refused(errs.join("\n"));
  // The person's answer is never overwritten by a proposal.
  const [row] = await db`insert into memory.access_group (name, members, decided_by, topic_tags, reason, created_by)
    values (${name}, ${db.json(members)}, 'proposed', ${topics}::text[], ${reason}, ${who.name})
    on conflict (owner_id, name) do update set members = excluded.members, topic_tags = excluded.topic_tags, reason = excluded.reason,
      created_by = excluded.created_by, updated_at = now()
      where memory.access_group.decided_by = 'proposed'
    returning name`;
  if (!row) {
    throw new Refused(`The person already decided access group ${name}, so a proposal can't replace it. Propose another name, ` +
      `or ask them and record changes with access_group {action: "accept", name: "${name}", members}.`);
  }
  const { in: inside, out } = await split(db, members);
  const what = topics.length ? `notes and quests about ${topics.join(", ")}` : "some notes and quests";
  return `Proposed access group ${name}. It counts as soon as an item names it, but ask the person this, word for word:\n\n` +
    `"I'd like ${what} to be readable only by ${name}: ${shortened(inside.map((a) => a.label), 8)}` +
    `${members.some((m) => !inside.some((a) => inGroup([m], a.member))) ? ` (selectors: ${members.join(", ")})` : ""}. ` +
    `${out.length ? `${shortened(out.map((a) => a.label), 8)} would not be able to read them.` : "Every registered agent is in it."} ` +
    `Why: ${reason} Yes, or name changes?"\n\n` +
    `When they answer, access_group {action: "accept", name: "${name}"} records it, with members if they changed them.`;
}

async function accept(db: Sql, args: Record<string, unknown>) {
  const name = groupName(args.name);
  const errs: string[] = [];
  const members = args.members === undefined || args.members === null ? null : parseMembers(args.members);
  if (members) errs.push(...members.errs);
  const topics = args.topic_tags === undefined || args.topic_tags === null ? null : tags(errs, args.topic_tags);
  if (errs.length) throw new Refused(errs.join("\n"));
  const [g] = await db`update memory.access_group set decided_by = 'human',
      members = coalesce(${members ? db.json(members.members) : null}::jsonb, members),
      topic_tags = coalesce(${topics}::text[], topic_tags), updated_at = now()
    where owner_id = memory.owner_default() and name = ${name} returning members`;
  if (!g) throw new Refused(`No access group ${name}. access_group {action: "propose"} drafts one.`);
  const { in: inside } = await split(db, g.members);
  return `Recorded the person's answer: access group ${name} is confirmed, with ${shortened(inside.map((a) => a.label), 8)}.`;
}

const ENTRY_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/;

async function apply(db: Sql, who: Caller, args: Record<string, unknown>) {
  if (who.sharedUnregistered) {
    throw new Refused("Register with register_agent before changing access on notes or quests.");
  }
  const raw = s(args.name).trim().toLowerCase();
  const readers = raw === "open" ? null : raw === AUTHOR_ONLY ? AUTHOR_ONLY : groupName(raw);
  if (readers && readers !== AUTHOR_ONLY && !(await group(db, readers))) {
    throw new Refused(`No access group ${readers}. Create it with access_group {action: "propose"}.`);
  }
  const list = (v: unknown, what: string) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > 50) throw new Refused(`${what} must be a list of at most 50 ids.`);
    return [...new Set(v.map((x) => s(x).trim() || String(x)))];
  };
  const entries = list(args.entries, "entries");
  const quests = list(args.quests, "quests").map((q) => q.replace(/^#/, ""));
  if (!entries.length && !quests.length) throw new Refused("Name entries or quests to apply it to.");
  // Only what this agent wrote. Anything else gets the same answer as an id that doesn't exist.
  const mine = new Set((await db`select p.entry_id from memory.entry_provenance p
      join memory.entry e on e.owner_id = p.owner_id and e.id = p.entry_id
      where p.owner_id = memory.owner_default() and p.entry_id = any(${entries.filter((e) => ENTRY_ID.test(e))}::text[])
        and p.agent = ${who.name} and p.device = ${who.principal}`).map((r) => String(r.entry_id)));
  const questIds = quests.filter((q) => /^\d{1,15}$/.test(q)).map(Number);
  const posted = new Set((await db`select id from memory.quest where owner_id = memory.owner_default() and id = any(${questIds}::bigint[])
      and posted_by = ${who.name} and posted_device = ${who.principal}`).map((r) => String(r.id)));
  const missing = [...entries.filter((e) => !mine.has(e)).map((e) => `No entry ${e} that you wrote.`),
    ...quests.filter((q) => !posted.has(q)).map((q) => `No quest #${q} that you posted.`)];
  if (missing.length) throw new Refused(missing.join("\n"));
  if (entries.length) await db`update memory.entry set readers = ${readers} where owner_id = memory.owner_default() and id = any(${entries}::text[])`;
  if (quests.length) {
    await db`update memory.quest set readers = ${readers}, updated_at = now() where owner_id = memory.owner_default() and id = any(${questIds}::bigint[])`;
  }
  forgetGraph();
  const what = [entries.length ? `${entries.length} ${entries.length === 1 ? "entry" : "entries"}` : "",
    quests.length ? plural(quests.length, "quest") : ""].filter(Boolean).join(" and ");
  return `Set readers to ${readers ?? "open"} on ${what}.\n${await visibleLine(db, readers, who.name)}`;
}
