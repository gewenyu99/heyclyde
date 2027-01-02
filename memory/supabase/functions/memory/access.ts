// Access groups: which of the person's agents may read a note or a quest. An item is open to all of them while its readers
// is null. A readers value names a group (members are selectors: core/access.ts) or @author. The rule itself is entryReadable,
// questReadable and their SQL (permissions.ts); this file works out what is granted to the caller, and runs the access_group
// tool, which only proposes and asks. The person decides, signed in to their own account (access-owner.ts): no agent accepts a group,
// applies one or reads through one that is still a proposal.
import { type Row, type Sql, sql } from "./db.ts";
import * as asks from "./access-asks.ts";
import { groupForAudience, linkProposal, recordAsk } from "./note-asks.ts";
import { AUTHOR_ONLY, GROUP_RE, MAX_TAGS, parseMembers, TAG_RE } from "./core/access.ts";
import { type CeilingProfile, SHARED_UNREGISTERED_NAME, sharedUnregisteredScope } from "./core/binding.ts";
import { type AgentScope, canReadEntry } from "./permissions.ts";
import { redactText } from "./redact.ts";
import { Refused } from "./core/write-rules.ts";

export { AUTHOR_ONLY };
/** What the owner's answers open to one credential: the groups it is in, and the restricted entries granted to it. */
export type Access = { groupIds: string[]; granted: Set<string>; ownGrants: Set<string>; handed: Set<string>; quarantined: boolean; anonymous: boolean };

/** Where the person answers. */
const ACCESS_PAGE = "https://heyclyde.me/access";
const s = (v: unknown) => typeof v === "string" ? v : "";
// Control characters but newline and tab, NUL included, which Postgres refuses.
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g;
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const REJECTED_DAYS = 7;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The caller as a selector sees it, for the head of a query that then reads `me` (one row: selectors, quarantined) and `mine`
 * (the confirmed groups it is in). Read from the database on every request: a computer's row while its token isn't revoked, and
 * the role tags the owner gave the credential. Nothing here comes from a token's claims or from what the agent registered, so a
 * stored selector of a kind that is gone (agent:, type:, harness:, prefix:) names nobody. A proposal and a deleted group let
 * nobody in, and neither does any group a quarantined credential. */
const callerSql = (db: Sql, principal: string) => db`me as (
    select p.quarantined_at is not null as quarantined, array[${"principal:" + principal}::text]
      || (select coalesce(array_agg('device:' || d.id), '{}') from memory.device d
          where d.owner_id = memory.owner_default() and d.name = ${principal} and d.revoked_at is null)
      || (select coalesce(array_agg('role:' || t), '{}') from unnest(p.role_tags) t) as selectors
    from (select 1) one left join memory.principal_policy p on p.owner_id = memory.owner_default() and p.principal = ${principal}),
  mine as (
    select g.id, g.name from memory.access_group g, me where g.owner_id = memory.owner_default() and g.decided_by = 'human'
      and g.deleted_at is null and not me.quarantined and g.members ?| me.selectors)`;

/** What agentName calls a client that gave no name, every Claude and every Codex client, and every caller on a shared connection that
 * hasn't registered. Any number of chats go by these. */
const NAMELESS = ["agent", "claude", "codex", SHARED_UNREGISTERED_NAME];

/** What this caller's scope carries to every read. `name` counts only for its own @author notes, which it must also have
 * written from this same credential. An unregistered caller only says its name, so one that goes by a name chats share, or by the
 * name of an agent registered on this credential, owns nothing (anonymous). One statement, since every recall runs it. */
export async function accessOf(db: Sql, name: string, principal: string, registered = true): Promise<Access> {
  const [r] = await db`with ${callerSql(db, principal)},
    said as (select not ${registered}::boolean and (${name}::text = any(${NAMELESS}::text[]) or exists (select 1 from memory.agent a
      where a.owner_id = memory.owner_default() and a.name = ${name} and (a.registered_by = ${principal}
        or exists (select 1 from memory.agent_binding b where b.owner_id = a.owner_id and b.principal = ${principal} and (b.agent = a.name or a.name = any(b.agents)))))) as anonymous),
    handed as (
      select jsonb_array_elements_text(h.granted) as entry_id from memory.access_request h cross join me where h.owner_id = memory.owner_default()
        and h.decision_source = 'handoff' and h.state = 'yes' and h.credential = ${"principal:" + principal} and h.agent_name = ${name}
        and ${registered}::boolean and not me.quarantined),
    open as (
      select g.entry_id from memory.entry_grant g, me where g.owner_id = memory.owner_default() and not me.quarantined
        and (g.source = ${"principal:" + principal} or g.source in (select 'group:' || id from mine))
      union select g.entry_id from memory.entry_grant g cross join me cross join said
        join memory.entry_access_policy a on a.owner_id = g.owner_id and a.entry_id = g.entry_id and a.readers = '@author'
        join memory.entry_provenance p on p.owner_id = g.owner_id and p.entry_id = g.entry_id and p.agent = ${name} and p.device = ${principal}
        where g.owner_id = memory.owner_default() and g.source = '@author' and not me.quarantined and not said.anonymous)
    select me.quarantined, said.anonymous, (select coalesce(array_agg(id::text), '{}') from mine) as groups,
      (select coalesce(array_agg(entry_id), '{}') from open) as granted,
      (select coalesce(array_agg(entry_id), '{}') from handed) as handed from me, said`;
  return { groupIds: r.groups, granted: new Set([...r.granted, ...r.handed] as string[]), ownGrants: new Set(r.granted as string[]), handed: new Set(r.handed as string[]), quarantined: r.quarantined, anonymous: r.anonymous };
}

/** The scope of a caller that never registered. It said nothing of its realm, so it reads what is general, the project of the
 * folder its hook reported, and its own computer's notes. `service` is the owner's own runtime token, which serves every realm;
 * the readers rule holds it like anyone. */
export async function unregisteredScope(db: Sql, name: string, principal: string, sessionRepo: string | null = null, service = false): Promise<AgentScope> {
  return {
    name, context: service ? "both" : "general", computer: null, projects: [], agentType: "other", strictProjects: !service, sessionRepo, principal,
    ...await accessOf(db, name, principal, false),
  };
}

/** The scope of a caller on a connection that registered agents share, which isn't one of them. It reads what all of them may read
 * (sharedUnregisteredScope), and of the restricted items only what the owner opened to the credential they are all on. With no
 * agent to compare with, it is any unregistered caller's. */
export async function sharedScope(db: Sql, principal: string, profiles: CeilingProfile[]): Promise<AgentScope> {
  if (profiles.length) return sharedUnregisteredScope(principal, profiles, await accessOf(db, SHARED_UNREGISTERED_NAME, principal, false));
  const scope = await unregisteredScope(db, SHARED_UNREGISTERED_NAME, principal);
  return scope && { ...scope, anonymous: true, noAuthorMatch: true, sharedUnregistered: true };
}

async function group(db: Sql, name: string): Promise<Row | null> {
  const [g] = await db`select * from memory.access_group where owner_id = memory.owner_default() and name = ${name} and deleted_at is null`;
  return g ?? null;
}

/** The writer, as its credential. anonymous: no @author item or proposal under its name is its own (accessOf). */
export type Caller = { name: string; principal: string; anonymous?: boolean };

/** The line every remember and post_quest reply ends with: who can read what was just written. It names the group and never
 * its members, and says so when the writer itself can't read the item back. */
export async function visibleLine(db: Sql, readers: string | null, writer: Caller, asked = false): Promise<string> {
  if (readers === null) return "Visible to: all your agents.";
  if (readers === AUTHOR_ONLY && writer.anonymous) {
    if (writer.name === "agent") return "Visible to: only the person. Your app gave no session or name to tell this chat from another, so you can't read this back.";
    return NAMELESS.includes(writer.name) ? `Visible to: only the person. Every chat of this app that hasn't registered goes by ${writer.name}, so you can't read this back. register_agent gives you a name of your own.`
      : `Visible to: only the registered agent ${writer.name} on this credential. You haven't registered as it, so you can't read this back.`;
  }
  // Whoever connects with the same credential and gives this name is the writer too, so it says so rather than "only you".
  if (readers === AUTHOR_ONLY) return `Visible to: only ${writer.name} on this credential${asked ? " until the person answers" : ""}.`;
  const g = await group(db, readers);
  if (!g) return `Visible to: only the person: group ${readers} no longer exists.`;
  if (g.decided_by !== "human") return `Visible to: only the person until they confirm access group ${readers}. Then the agents in it read this.`;
  const [mine] = await db`with ${callerSql(db, writer.principal)} select 1 from mine where id = ${g.id}`;
  return `Visible to: the agents in access group ${readers}${mine ? "" : ". You aren't in it, so you can't read this back"}.`;
}

/** Who an open note reaches: everyone, unless it was saved for one part of the person's life or one computer. It says so too when the writer is
 * outside that itself, as when an agent registered for work saves something personal. */
async function openLine(db: Sql, id: string, scope: AgentScope): Promise<string> {
  const [e] = await db`select id, readers, category, context, transferability, project_slug, access_project, computer, pattern, scope from memory.entry_agent_live where id = ${id}`;
  if (!e || e.transferability === "general") return "Visible to: all your agents.";
  const realm = e.context === "general" ? null : e.context === "home" || e.context === "personal" ? "home and personal" : String(e.context);
  const who = e.transferability === "computer" ? `your ${realm ? `${realm} ` : ""}agents on ${e.computer}` : realm ? `your ${realm} agents, and those registered for both` : "all your agents";
  return `Visible to: ${who}${e.transferability === "project" ? ", but not agents kept to other projects" : ""}.${canReadEntry(scope, e) ? "" : " You aren't one of them, so you can't read this back."}`;
}

/** What a remember or post_quest asked for in readers and audience: the readers value to store (undefined when none was
 * asked for, so a replacement keeps the old note's), and whether the agent asked and still waits on the person. A topic never
 * picks a group: "ask" keeps the item to its writer until the person decides. */
export async function resolveReaders(db: Sql, raw: unknown, audienceRaw: unknown): Promise<{ readers?: string | null; asked: boolean; audience?: string }> {
  if (raw === undefined || raw === null || raw === "") return { asked: false };
  const r = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (r === "open") return { readers: null, asked: false };
  if (r === AUTHOR_ONLY) return { readers: AUTHOR_ONLY, asked: false };
  if (r === "ask") {
    const audience = s(audienceRaw).trim().toLowerCase();
    if (!TAG_RE.test(audience)) {
      throw new Refused('readers "ask" needs audience: a short lowercase topic tag (letters, digits and dashes), like evals or reviews.');
    }
    const decided = await groupForAudience(db, audience);
    return decided ? { readers: decided, asked: false, audience } : { readers: AUTHOR_ONLY, asked: true, audience };
  }
  if (!GROUP_RE.test(r) || !(await group(db, r))) {
    throw new Refused(`No access group ${r || JSON.stringify(raw)}. Create it with access_group {action: "propose"}, or pass readers "@author", "ask" or "open".`);
  }
  return { readers: r, asked: false };
}

/** The lines after a remember or post_quest reply: what to ask the person, then who can read it. */
export async function readersNote(db: Sql, r: { readers: string | null; asked: boolean; audience?: string },
  writer: Caller, item: { entry?: string; quest?: number }, scope: AgentScope = null) {
  const lines: string[] = [];
  const named = item.entry ? `entry ${item.entry}` : `quest #${item.quest}`;
  if (r.asked && r.audience) {
    const ask = await recordAsk(db, writer, item, r.audience);
    if (ask.state === "waiting") {
      lines.push(`Ask the person who should read notes about ${r.audience}. ${cap(named)} waits for their answer in Orca, on the Approvals tab of Clyde's wall, ` +
        `and signed in at ${ACCESS_PAGE}. ` + (ask.group
        ? `Approving access group ${ask.group}, which you proposed, opens it to that group.`
        : `Propose a grouping: access_group {action: "propose", name, members, topic_tags: ["${r.audience}"], reason} gives you the question to put to them. ` +
          `Only they can confirm it, and that opens ${named} to the group and sets who reads later notes you ask about ${r.audience}.`));
    } else if (ask.state === "kept") lines.push(`The person was asked about ${named} before and kept it locked.`);
  } else if (r.audience && r.readers && r.readers !== AUTHOR_ONLY) {
    lines.push(`The person already decided that access group ${r.readers} reads notes about ${r.audience}, so there is nothing to ask.`);
  }
  lines.push(r.readers === null && item.entry ? await openLine(db, item.entry, scope) : await visibleLine(db, r.readers, writer, r.asked));
  return lines.join("\n");
}

export function tags(errs: string[], raw: unknown): string[] {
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

/** What asking for access needs besides: whether the caller is a registered agent, and how a question reaches the chat (access-asks.ts). */
export type Asking = { registered: boolean; quarantined: boolean; chat: Parameters<typeof asks.requestAccess>[2] };

/** access_group {action: list | propose | request_access | request_join}. */
export async function accessGroup(who: Caller, args: Record<string, unknown>, asking: Asking): Promise<string> {
  const action = s(args.action).trim().toLowerCase();
  if (action === "list") return await list(sql, who);
  if (action === "propose") return await propose(sql, who, args);
  const asker = { name: who.name, principal: who.principal, known: asking.registered && !who.anonymous, quarantined: asking.quarantined };
  if (action === "request_access") return await asks.requestAccess(asker, args, asking.chat);
  if (action === "request_join") {
    const [me] = await sql`with ${callerSql(sql, who.principal)} select selectors from me`;
    return await asks.requestJoin(asker, args, { selectors: me.selectors });
  }
  if (action === "accept" || action === "apply") {
    throw new Refused(`Only the person can ${action} an access group, signed in to their own Clyde account. Nothing changed.`);
  }
  throw new Refused("action must be list, propose, request_access or request_join.");
}

/** The confirmed groups the caller is in and the proposals it made, by name. Who else is in one, and what it's about, is the
 * person's to tell. */
async function list(db: Sql, who: Caller) {
  const mine = await db`with ${callerSql(db, who.principal)} select name from mine order by name`;
  const proposed = await db`select name from memory.access_group where owner_id = memory.owner_default() and decided_by = 'proposed'
    and deleted_at is null and created_by = ${who.name} and created_principal = ${who.principal} and not ${Boolean(who.anonymous)}::boolean order by name`;
  if (!mine.length && !proposed.length) {
    return 'You are in no access group. access_group {action: "propose"} drafts one for the person to confirm.';
  }
  return [`You are in ${plural(mine.length, "access group")}:`, ...mine.map((g) => `- ${g.name}`),
    ...proposed.map((g) => `- ${g.name} [your proposal: nobody reads through it until the person confirms it]`)].join("\n");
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
  const [no] = await db`select 1 from memory.access_group where owner_id = memory.owner_default() and created_principal = ${who.principal} and name = ${name}
    and decided_by = 'proposed' and deleted_at > now() - make_interval(days => ${REJECTED_DAYS}) limit 1`;
  if (no) throw new Refused(`The person said no to access group ${name}. This computer or app can propose it again ${REJECTED_DAYS} days after that.`);
  // One statement, so two proposals at once can't both take the name. Only the agent that proposed a group, on the credential it
  // used then, changes it, and nobody changes one the person decided. The same proposal again writes nothing.
  const [row] = await db`insert into memory.access_group (name, members, decided_by, topic_tags, reason, created_by, created_principal)
    values (${name}, ${db.json(members)}, 'proposed', ${topics}::text[], ${reason}, ${who.name}, ${who.principal})
    on conflict (owner_id, name) where deleted_at is null do update set members = excluded.members, topic_tags = excluded.topic_tags,
      reason = excluded.reason, updated_at = now()
      where memory.access_group.decided_by = 'proposed' and memory.access_group.created_by = excluded.created_by
        and memory.access_group.created_principal = excluded.created_principal and not ${Boolean(who.anonymous)}::boolean
        and (memory.access_group.members, memory.access_group.topic_tags, memory.access_group.reason)
          is distinct from (excluded.members, excluded.topic_tags, excluded.reason)
    returning id, revocation_epoch, (xmax = 0) as created`;
  let group_id = row ? String(row.id) : "";
  if (!row) {
    const [same] = who.anonymous ? [] : await db`select id from memory.access_group where owner_id = memory.owner_default() and name = ${name}
      and deleted_at is null and decided_by = 'proposed' and created_by = ${who.name} and created_principal = ${who.principal}
      and members = ${db.json(members)} and topic_tags = ${topics}::text[] and reason = ${reason}`;
    if (!same) throw new Refused(`Access group ${name} is taken: the person decided it, or another agent proposed it. Propose another name.` +
      ((await group(db, name))?.decided_by === "human" ? ' To ask for members to be added to a confirmed group, use action "request_join".' : ""));
    group_id = String(same.id);
  } else await audit(db, `agent:${who.name}@${who.principal}`, "group", String(row.id), "propose", null,
    { name, members, topic_tags: topics, decided_by: "proposed", revocation_epoch: Number(row.revocation_epoch) }, reason);
  const waiting = who.anonymous ? 0 : await linkProposal(db, who, group_id, topics, Boolean(row?.created));
  const what = topics.length ? `notes and quests about ${topics.join(", ")}` : "some notes and quests";
  return `Proposed access group ${name}. Nobody reads through it until the person confirms it. Ask them this, word for word:\n\n` +
    `"I'd like ${what} to be readable only by ${name}: ${members.join(", ")}. Your other agents would not be able to read them. ` +
    `Why: ${reason} Yes, or name changes?"\n\n` +
    (waiting ? `Their yes also opens ${plural(waiting, "item")} you saved with readers "ask" to this group.\n` : "") +
    `Only they can confirm it, signed in to their own Clyde account at ${ACCESS_PAGE}`;
}

/** One line of the audit, which nobody can change afterwards. */
export async function audit(db: Sql, actor: string, type: "group" | "entry" | "quest" | "principal", id: string, action: string,
  before: Record<string, unknown> | null, after: Record<string, unknown> | null, reason: string | null) {
  await db`insert into memory.grant_audit (actor, target_type, target_id, action, old_state, new_state, reason)
    values (${actor.slice(0, 300)}, ${type}, ${id}, ${action}, ${before ? db.json(before as never) : null}, ${after ? db.json(after as never) : null}, ${reason})`;
}
