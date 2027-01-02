// R47: the quest board. An agent posts a quest, another claims it under a lease, reports progress, and completes it with
// evidence and the entry its work produced. A completed quest becomes a history note, so recall answers "what did agents do
// about X". board() is the at-most-5-line summary the SessionStart hook and the hook inbox print.
import { OverBudget } from "./budget.ts";
import { isReserved, lockQuota, overMissing, quota, SHA_RE } from "./blobs.ts";
import { notText, storageFull } from "./billing/files.ts";
import { fileLimits } from "./billing/limits.ts";
import { attempt, type Row, type Sql, sql } from "./db.ts";
import { screen } from "./judge.ts";
import { maskedCopies, maskLayers } from "./masks.ts";
import { redactText } from "./redact.ts";
import { agentName, claimMessages, INBOX_HEAD, messageLine } from "./service.ts";
import { sha256 } from "./embed.ts";
import { BODY_SHORT, trimAtBoundary } from "./core/write-rules.ts";
import { accessOf, readersNote, resolveReaders, unregisteredScope } from "./access.ts";
import { activeGroup, covers, isStoredText, noBlob, OPEN, policiesOf, type Policy, policyOf, Refused, remember } from "./write.ts";
import {
  AGENT_CONTEXTS,
  AGENT_TYPES,
  type AgentScope,
  allowedRealms,
  andMessageReadersSql,
  andQuestReadersSql,
  canonicalRealm,
  canReadEntry,
  effectiveAllowedRealms,
  entryReadable,
  normalizeComputer,
  normalizeProjectSlug,
  questReadable,
  withoutHandoffs,
} from "./permissions.ts";
import { boundAgent } from "./bots.ts";
import { bindingCandidateAgents, parseSlot, resolveSlotBinding, uniqueStrings } from "./core/binding.ts";
import { fromPile } from "./pile.ts";
import { planWake, queueWake, type WakePlan, type WakeSender } from "./wake.ts";
import { appOf, onlyYou, startable } from "./pile-rules.ts";
import { parseQuestTarget, type QuestAgent, questMatches } from "./quest.ts";
import { canClose, canTakeOn, filing, type Giver, handOver, isHanded, recipient, type Recipient } from "./handoff.ts";
import { appendRecord, checkpoint, chosen, encodeRecord, given, history as recordHistory, type Marks, marksOf, nextStep, type Progress, requireAssignable, type Writer } from "./quest-record.ts";
import { classifyRiskTierFloor, normalizeDedupKey, normalizeRiskTier, realmMatchesScope } from "./core/workflow.ts";

/** The agent calling: the name it writes under, its client family (claude, codex or its own client name), its credential, its
 * MCP session, and its registered context and permission scope, if it has one. */
export type Who = {
  name: string;
  family: string;
  principal: string;
  session: string | null;
  context: string | null;
  profile: string | null;
  computer?: string | null;
  projects?: string[];
  repos?: string[];
  agentType?: string | null;
  harness?: string | null;
  deviceId?: number | null;
  strictProjects?: boolean;
  sessionRepo?: string | null;
  /** Access groups: what the owner's answers open to this credential (accessOf). Nothing when left out. */
  groupIds?: string[];
  granted?: Set<string>;
  quarantined?: boolean;
  anonymous?: boolean;
  /** Full caller permission scope (including strict intersection ceiling for shared unregistered callers). */
  scope?: AgentScope;
  /** True when an unregistered caller operates on a shared connection (never holds claims or @author fallback). */
  sharedUnregistered?: boolean;
  bound?: string | null;
  owner?: boolean;
};

const wakeSender = (who: Who): WakeSender => ({ name: who.name, principal: who.principal, bound: who.bound, owner: who.owner });

const whoToScope = (who: Who): AgentScope => {
  if (who.scope !== undefined) return who.scope;
  return {
    name: who.name,
    // An agent that never registered said no realm, so it reads what unregisteredScope lets it.
    context: who.context ?? "general",
    computer: who.computer ?? null,
    projects: who.repos?.length ? [...new Set([...who.repos, ...(who.projects ?? [])])] : (who.projects ?? []),
    agentType: who.agentType ?? "other",
    strictProjects: who.context === null || Boolean(who.strictProjects),
    sessionRepo: who.sessionRepo ?? null,
    principal: who.principal,
    groupIds: who.groupIds ?? [],
    granted: who.granted ?? new Set(),
    quarantined: Boolean(who.quarantined),
    anonymous: Boolean(who.anonymous),
    noAuthorMatch: Boolean(who.sharedUnregistered),
    sharedUnregistered: Boolean(who.sharedUnregistered),
  };
};

/** Whether this agent may see a quest at all (access groups). A quest it can't is answered as one that doesn't exist. */
export const reads = (who: Pick<Who, "name" | "principal" | "groupIds" | "quarantined" | "anonymous" | "scope" | "sharedUnregistered">, q: Row) =>
  questReadable({
    name: who.name,
    principal: who.principal,
    groupIds: who.groupIds,
    handed: who.scope?.handed,
    quarantined: Boolean(who.quarantined || who.scope?.quarantined),
    anonymous: Boolean(who.anonymous || who.scope?.anonymous),
    noAuthorMatch: Boolean(who.sharedUnregistered || who.scope?.noAuthorMatch),
  }, q);

/** Whether the calling agent's name and device hold the claim. Another chat of the same agent passes this too. */
const named = (who: Who, q: Row) =>
  !who.sharedUnregistered && q.state === "claimed" && q.claimed_by === who.name && q.claimed_device === who.principal;
/** Whether this chat holds the claim. q comes from locked(), which asks memory.same_chat. */
const holds = (who: Who, q: Row) => named(who, q) && Boolean(q.same_chat);
function wayBack(who: Who, q: Row) {
  const call = `abandon_quest {id: ${q.id}, reason, for: "${q.claimed_by}"} moves its claim to this chat.`;
  if (who.context !== null) return named(who, q) ? ` If that chat is over, ${call}` : "";
  const nameable = q.state === "claimed" && q.claimed_device === who.principal && !NOBODY.includes(q.claimed_by);
  return nameable ? ` If you are ${q.claimed_by} and that chat is over, call register_agent with that name first. Then ${call}` : "";
}
/** Who has a claimed quest, to a caller that doesn't hold it. */
const claimedBy = (who: Who, q: Row) => named(who, q) ? `another ${q.claimed_by} chat until ${hhmm(q.lease_until)}.${wayBack(who, q)}` : `${q.claimed_by} until ${hhmm(q.lease_until)}.${wayBack(who, q)}`;

/** The quest's row, with whether this chat is the one its claim names. Locked unless told otherwise, and then to the end of the request: a
 * request is one transaction, and a begin inside it only a savepoint (db.ts). */
async function locked(tx: Sql, id: number, who: Who, lock = true): Promise<Row | undefined> {
  const [q] = await tx`select q.*, memory.same_chat(q.claimed_by, q.claimed_session, ${who.session}) as same_chat
    from memory.quest q where q.id = ${id} ${lock ? tx`for no key update of q` : tx``}`;
  return q;
}

const whoToQuestAgent = (who: Who): QuestAgent => {
  const scopeProjects = who.scope?.projects ?? [];
  const projects = who.sharedUnregistered ? scopeProjects : (who.projects ?? scopeProjects);
  const repos = who.sharedUnregistered ? scopeProjects : (who.repos ?? who.projects ?? scopeProjects);
  return {
    name: who.name,
    family: who.family,
    context: who.context,
    type: who.agentType ?? (who.context === null ? null : "other"),
    agentType: who.agentType ?? (who.context === null ? null : "other"),
    harness: who.harness ?? null,
    deviceId: who.deviceId ?? null,
    principal: who.principal,
    computer: who.computer ?? who.scope?.computer ?? null,
    repos,
    projects,
    strictProjects: Boolean(who.strictProjects || who.scope?.strictProjects),
    sessionRepo: who.sharedUnregistered ? null : (who.sessionRepo ?? null),
    allowedRealmsOverride: who.scope?.allowedRealmsOverride,
    blockComputer: who.scope?.blockComputer,
    blockSessionRepo: who.scope?.blockSessionRepo,
    handed: who.scope?.handed,
  };
};

export const LEASE_MINUTES = 240;
const LEASE_MIN = 15, LEASE_MAX = 480;
/** R86: renewal never carries a lease past this many minutes after the holder's last claim or update_quest note. */
export const RENEW_CAP_MINUTES = 480;
/** R86: with this many minutes or fewer left, every reply to the holder says so. */
export const LEASE_WARN_MINUTES = 15;
export const PRIORITIES = ["urgent", "high", "normal", "low"];
const CONTEXTS: string[] = [...AGENT_CONTEXTS];
const SHOWS = ["open", "mine", "done", "all"];
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// Control characters but newline and tab, NUL included, which Postgres refuses.
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g;
export const BOARD_LINES = 5;

const s = (v: unknown) => typeof v === "string" ? v : "";
const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();
const clip = (t: string, n: number) => t.length > n ? t.slice(0, n - 1) + "…" : t;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const hhmm = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** A text field, trimmed, or an error line. */
function field(errs: string[], v: unknown, name: string, max: number, required = true): string {
  if (v !== undefined && v !== null && typeof v !== "string") {
    errs.push(`${name} must be text.`);
    return "";
  }
  const t = s(v).replace(CONTROL, " ").trim();
  if (required && !t) errs.push(`${name} is required.`);
  if (t.length > max) errs.push(`${name} is ${t.length} characters. The most is ${max}.`);
  return t;
}

/** A quest id from a tool argument: 12, "12" or "#12". */
export function questId(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" && /^#?\d{1,15}$/.test(v.trim()) ? Number(v.trim().replace("#", "")) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) throw new Refused("Need the quest's id, like 12, from list_quests.");
  return n;
}

/** The judge reads what other agents will be shown. Its refusal and its silence both stop the write. */
async function judged(text: string, verb: string) {
  let why: string | null;
  try {
    why = await screen(text);
  } catch (err) {
    if (err instanceof OverBudget) throw new Refused(`Not ${verb}: memory is over its budget this month (${err.message}).`);
    throw new Refused(`Not ${verb}: memory couldn't screen this right now, so it changed nothing. Try again later.`);
  }
  if (why) throw new Refused(`Not ${verb}: ${why}`);
}

/** Artifacts a quest links: [{name, sha256}] of blobs memory already holds on some entry that isn't private. */
async function artifacts(errs: string[], raw: unknown, agentScope: AgentScope = null, policy: Policy = OPEN): Promise<{ name: string; sha256: string }[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 8) {
    errs.push("artifacts must be a list of at most 8 {name, sha256}.");
    return [];
  }
  const out: { name: string; sha256: string }[] = [];
  for (const a of raw) {
    const name = redactText(s(a?.name).replace(CONTROL, " ").trim())[0], sha = s(a?.sha256).trim().toLowerCase();
    if (!name || name.length > 200 || !SHA_RE.test(sha)) {
      errs.push("Each artifact needs a name of up to 200 characters and the sha256 of a blob memory holds.");
      return [];
    }
    if (out.some((o) => o.name === name)) {
      errs.push(`Two artifacts are named ${name}.`);
      return [];
    }
    out.push({ name, sha256: sha });
  }
  // A private entry's blob can't be cited by hash: that would tell anyone who guessed the file that memory has it.
  const rows = await sql`select x.sha256, e.id, e.readers, e.sensitivity, e.category, e.context, e.transferability, e.project_slug, e.access_project, e.computer, e.pattern, e.scope
    from memory.entry_blob x join memory.entry_agent_live e on e.owner_id = x.owner_id and e.id = x.entry_id
    where x.owner_id = memory.owner_default() and x.sha256 = any(${out.map((o) => o.sha256)}::text[]) and e.sensitivity <> 'private'`;
  // Nor can a file a mask covers: a quest would hand its original to every agent.
  const covered = await maskedCopies(sql, out.map((o) => o.sha256));
  // Nor can one that only notes with fewer readers than this quest hold: the quest would show it to the rest.
  const readable = rows.filter((r) => canReadEntry(agentScope, r) && !covered.has(r.sha256));
  const policies = await policiesOf(sql, readable.map((r) => String(r.id)));
  const under = new Map<string, Policy[]>();
  for (const r of readable) under.set(r.sha256, [...(under.get(r.sha256) ?? []), policies.get(String(r.id)) ?? OPEN]);
  const held = new Set([...under].filter(([, p]) => covers(p, policy)).map(([sha]) => sha));
  for (const o of out) if (!held.has(o.sha256)) errs.push(`memory holds no artifact ${o.sha256}. Attach the file to a note with remember first.`);
  const limits = fileLimits();
  if (!limits.anyFile) for (const o of out) if (held.has(o.sha256) && !await isStoredText(o.sha256)) errs.push(notText(o.name, limits));
  return out;
}

/** Quest contexts an agent of this context works in. null is every context. */
const contextsFor = (ctx: string | null) => {
  const realms = allowedRealms(ctx);
  return realms === null ? CONTEXTS : [...realms, "both"];
};
/** Who may claim a quest: anyone, the agent's family, or the agent by name. */
const claimants = (who: Pick<Who, "name" | "family">) => [...new Set(["any", who.name, who.family])];
const mayClaim = (q: Row, who: Who) => claimants(who).includes(q.assignee);

const handedTo = (who: Who, q: Row) =>
  who.context !== null && !who.sharedUnregistered && Boolean(who.scope?.handed?.has(`quest:${q.id}`));
const giverOf = (who: Who): Giver => ({ name: who.name, principal: who.principal, registered: Boolean(who.owner) || who.context !== null && !who.sharedUnregistered });
const NOBODY = ["any", "claude", "codex"];
/** Whether a quest's record is within the projects this scope is held to (strict_projects). Its realm doesn't count: a quest is open to all the
 * person's agents unless it has readers, and list_quests {context: "all"} shows it to them. */
const inProjects = (scope: AgentScope, q: Row) =>
  canReadEntry(scope, { context: "general", transferability: q.project ? "project" : "general", project_slug: q.project, readers: null });
/** The note a quest's result is filed as, in the quest's own words. */
const resultNote = (q: Row) => `${q.context === "both" ? "general" : q.context} note${q.project ? ` for ${q.project}` : ""}`;

/** The person's registered agents, by what each may read. One held to its projects that named none goes by the folder it is in, which
 * isn't known here, so only its realm counts. */
async function agentScopes(): Promise<NonNullable<AgentScope>[]> {
  const rows = await sql`select name, context, computer, projects, agent_type, strict_projects, registered_by from memory.agent
    where owner_id = memory.owner_default()`;
  return rows.map((a) => ({
    name: a.name, context: a.context, computer: a.computer, projects: a.projects ?? [], agentType: a.agent_type ?? "other",
    strictProjects: Boolean(a.strict_projects) && a.projects?.length > 0, principal: a.registered_by,
  }));
}

export async function reopenExpired(db: Sql = sql) {
  await db`select memory.reopen_expired_quests()`;
}

/** post_quest */
export async function postQuest(who: Who, args: Record<string, unknown>, onPosted?: (tx: Sql, quest: Row) => Promise<unknown>) {
  const errs: string[] = [];
  const title = oneLine(field(errs, args.title, "title", 120));
  // R42 (amended 2026-12-19): a brief over 500 characters, up to 4,000, keeps its first 500 at a boundary, and the whole
  // brief becomes the quest's brief.md artifact.
  const brief = field(errs, args.brief, "brief", 4000);
  const doneWhen = field(errs, args.done_when, "done_when", 300);
  const priority = s(args.priority).trim().toLowerCase() || "normal";
  if (!PRIORITIES.includes(priority)) errs.push("priority must be urgent, high, normal or low.");
  const { target, errs: targetErrs } = parseQuestTarget(args.target);
  errs.push(...targetErrs);
  const context = s(args.context).trim().toLowerCase() || target.context || (who.context ?? "both");
  if (!CONTEXTS.includes(context)) errs.push("context must be work, home, hobby, personal or both.");
  const assignee = s(args.for ?? args.assignee).trim().toLowerCase() || "any";
  if (!NAME.test(assignee)) errs.push("for must be any, claude, codex or an agent's name.");
  let project: string | null = target.repo ?? null;
  if (args.project !== undefined && args.project !== null && args.project !== "") {
    project = normalizeProjectSlug(args.project);
    if (!project) errs.push("project must be a valid project slug like clyde or owner/repo.");
  }
  let computer: string | null = target.device ?? null;
  if (args.computer !== undefined && args.computer !== null && args.computer !== "") {
    computer = normalizeComputer(args.computer);
    if (!computer) errs.push("computer must be 1 to 64 characters.");
  }
  let agentType: string | null = target.types?.length === 1 ? target.types[0] : null;
  if (args.agent_type !== undefined && args.agent_type !== null && args.agent_type !== "") {
    const t = s(args.agent_type).trim().toLowerCase();
    if (!(AGENT_TYPES as readonly string[]).includes(t)) {
      errs.push(`agent_type must be one of ${AGENT_TYPES.join(", ")}.`);
    } else {
      agentType = t;
    }
  }
  let tags: string[] = [];
  if (args.tags !== undefined && args.tags !== null) {
    const raw = Array.isArray(args.tags) ? args.tags : [args.tags];
    tags = [...new Set(raw.map((t) => s(t).trim().toLowerCase()))];
    if (tags.length > 8 || !tags.every((t) => NAME.test(t))) errs.push("tags: at most 8, each lowercase letters, digits, - and _, up to 40 characters.");
  }
  // Agents are matched on target.context and the result is filed under context, so two realms would send it to one that can't finish it.
  if (target.context && target.context !== "both" && context !== "both" && canonicalRealm(target.context) !== canonicalRealm(context)) {
    errs.push(`context ${context} and target.context ${target.context} are different realms, so pass the same one in both.`);
  }
  const parsedDedup = normalizeDedupKey(args.dedup_key);
  if (parsedDedup === null) errs.push("dedup_key must be 1 to 200 characters.");
  const dedupKey = parsedDedup ? redactText(parsedDedup)[0] : null;
  if (dedupKey && dedupKey.length > 200) errs.push("dedup_key must be 1 to 200 characters.");
  const parsedRisk = normalizeRiskTier(args.risk_tier);
  if (!parsedRisk) errs.push("risk_tier must be low, medium or high.");
  const riskTier = parsedRisk ? classifyRiskTierFloor({ realm: context, requested: parsedRisk }) : "low";
  if (errs.length) throw new Refused(errs.join("\n"));
  const asked = await resolveReaders(sql, args.readers, args.audience);
  const readers = asked.readers ?? null;
  if (who.sharedUnregistered && readers === "@author") {
    throw new Refused("Register with register_agent before posting restricted @author quests on a shared connection.");
  }
  // Refused before anyone starts. It says only what the poster passed, and that the agent it named can't read that.
  const wanted = { context, project };
  const agents = await agentScopes();
  // None goes by that name when the quest is for anyone, a family, or an agent yet to register.
  const forAgent = NOBODY.includes(assignee) ? null : await recipient(sql, assignee);
  // Only its poster may claim an @author quest. One that asks the person who should read it waits for their answer instead.
  if (readers === "@author" && !asked.asked && !forAgent && who.context !== null && !canClose(whoToScope(who), wanted)) {
    throw new Refused(`Not posted: only you could claim this @author quest, and its result is filed as a ${resultNote(wanted)}, which you can't read, ` +
      "so name the agent that should do it in for, or give it other readers.");
  }
  const group = await activeGroup(sql, readers);
  const files = await artifacts(errs, args.artifacts, whoToScope(who), policyOf(readers, group));
  if (errs.length) throw new Refused(errs.join("\n"));
  const posted = { ...wanted, readers, readers_group: group, posted_by: who.name, posted_device: who.principal };
  const handing = forAgent && !asked.asked && !canTakeOn(forAgent.scope, posted) ? forAgent : null;
  if (handing && !questReadable(whoToScope(who), posted)) {
    throw new Refused(`Not posted: you aren't in access group ${readers}, so you can't hand this quest to ${assignee}, which isn't in it either. ` +
      `Post it with readers "@author" and for "${assignee}", so only you two read it, or leave out for.`);
  }
  const [t, fullBrief, d] = [title, brief, doneWhen].map((x) => redactText(x)[0]);
  await judged([t, fullBrief, d].join("\n\n"), "posted");
  const b = trimAtBoundary(fullBrief, BODY_SHORT);
  const briefName = b === fullBrief ? null : files.some((f) => f.name === "brief.md") ? "brief-full.md" : "brief.md";
  const briefBytes = briefName ? new TextEncoder().encode(fullBrief) : null;
  const briefSha = briefBytes ? await sha256(briefBytes) : null;
  // Urgent work starts by itself, unless only the person can do it, it's for an agent the pile doesn't start, or a chat the pile
  // started is asking for more. A restricted quest never does: the pile would hand it to a chat that may not read it.
  const pile = priority === "urgent" && readers === null && !onlyYou(tags) && startable(assignee) && !await fromPile(who);
  const postedResult = await sql.begin(async (tx) => {
    let q: Row | undefined;
    const wake: WakePlan | null = priority === "urgent" && !NOBODY.includes(assignee)
      ? await planWake(tx, wakeSender(who), { agent: assignee, trigger: "urgent_quest", readable: Boolean(handing) || Boolean(forAgent && questReadable(forAgent.scope, posted)) })
      : null;
    const onPile = pile && !wake?.queue;
    try {
      const explicitWorkflowCols = dedupKey !== null || (args.risk_tier !== undefined && args.risk_tier !== null && args.risk_tier !== "");
      const useWorkflowCols = explicitWorkflowCols || riskTier !== "low";
      const insertLegacy = (sp: Sql) => sp`insert into memory.quest (title, brief, done_when, tags, priority, context, assignee, project, computer, agent_type,
            target, posted_by, posted_device, posted_session, readers, readers_group, pile_rank)
          values (${t}, ${b}, ${d}, ${tags}::text[], ${priority}, ${context}, ${assignee}, ${project}, ${computer}, ${agentType},
            ${sp.json(target)}, ${who.name}, ${who.principal}, ${who.session}, ${readers}, ${group},
            case when ${onPile} then (select coalesce(min(pile_rank), 1) - 1 from memory.quest where state = 'open') end)
          returning *`;
      const insertWorkflow = (sp: Sql) => sp`insert into memory.quest (title, brief, done_when, tags, priority, context, assignee, project, computer, agent_type,
            target, posted_by, posted_device, posted_session, readers, readers_group, pile_rank, dedup_key, risk_tier)
          values (${t}, ${b}, ${d}, ${tags}::text[], ${priority}, ${context}, ${assignee}, ${project}, ${computer}, ${agentType},
            ${sp.json(target)}, ${who.name}, ${who.principal}, ${who.session}, ${readers}, ${group},
            case when ${onPile} then (select coalesce(min(pile_rank), 1) - 1 from memory.quest where state = 'open') end,
            ${dedupKey}, ${riskTier})
          returning *`;
      try {
        [q] = await tx.savepoint((sp) => useWorkflowCols ? insertWorkflow(sp) : insertLegacy(sp));
      } catch (colErr) {
        if (useWorkflowCols && !explicitWorkflowCols && (colErr as { code?: string }).code === "42703") {
          [q] = await tx.savepoint((sp) => insertLegacy(sp));
        } else {
          throw colErr;
        }
      }
    } catch (err) {
      const pgErr = err as { code?: string; constraint_name?: string };
      if (dedupKey && pgErr.code === "23505" && pgErr.constraint_name === "quest_active_dedup") {
        const normalizedRealm = context === "home" ? "personal" : context;
        const [existing] = await tx`select * from memory.quest
          where owner_id = memory.owner_default()
            and coalesce(case when lower(context) = 'home' then 'personal' else lower(context) end, 'personal') = ${normalizedRealm}
            and coalesce(lower(project), '') = ${project ? project.toLowerCase() : ""}
            and dedup_key = ${dedupKey}
            and state not in ('done', 'abandoned')
          limit 1`;
        if (existing) return { id: null as number | null, existing, wake: null, onPile: false };
      }
      throw err;
    }
    await tx`insert into memory.quest_note (quest_id, author, device, kind) values (${q!.id}, ${who.name}, ${who.principal}, 'post')`;
    await tx.savepoint((sp) => sp`select memory.quest_emit_event(
      ${q!.id}::bigint,
      ${context},
      ${readers},
      ${group},
      'quest_created',
      ${who.name},
      ${sp.json({ dedup_key: dedupKey, risk_tier: riskTier, epoch: 1, directive_seq: 1 })}::jsonb
    )`).catch((err) => {
      if ((err as { code?: string }).code !== "42883") throw err;
    });
    if (handing) await handOver(tx, giverOf(who), handing, { id: `quest:${q!.id}`, version: Number(q!.policy_version) }, "post_quest");
    for (const f of files) await tx`insert into memory.quest_blob (quest_id, name, sha256, role) values (${q!.id}, ${f.name}, ${f.sha256}, 'brief')`;
    if (briefName && briefBytes && briefSha) {
      await lockQuota(tx);
      const limits = fileLimits(), { used, cap } = await quota(tx, limits);
      if (limits.total !== null && used + briefBytes.length > cap) throw new Refused(storageFull(briefBytes.length, used, limits));
      await tx`insert into memory.blob (sha256, media_type, size, content, stored)
        values (${briefSha}, 'text/markdown', ${briefBytes.length}, ${briefBytes}, 'db') ${overMissing(tx)}`;
      // A batch a quest held would no longer count as one (archive.ts), and its notes would be gone.
      const [kept] = await tx`select media_type from memory.blob where sha256 = ${briefSha}`;
      if (isReserved(kept?.media_type)) throw new Refused(noBlob(briefSha));
      await tx`insert into memory.quest_blob (quest_id, name, sha256, role) values (${q!.id}, ${briefName}, ${briefSha}, 'brief')`;
    }
    if (wake) await queueWake(tx, wake, { id: Number(q!.id), epoch: Number(q!.epoch) });
    await onPosted?.(tx, q!);
    return { id: Number(q!.id), existing: null as Row | null, wake, onPile };
  });
  if (postedResult.existing) {
    const existing = postedResult.existing;
    if (!reads(who, existing) || !realmMatchesScope(whoToScope(who), existing.context)) {
      throw new Refused("An active quest with that dedup_key already exists.");
    }
    return `Active quest #${existing.id} already exists for dedup_key ${dedupKey}: ${existing.title} ` +
      `(${existing.state}, epoch ${existing.epoch}, directive ${existing.current_directive_seq}, risk ${existing.risk_tier}).`;
  }
  const id = postedResult.id!;
  return `Posted quest #${id}: ${t}. It's open on the board for ${assignee === "any" ? "any agent" : assignee} (${context}, ${priority}). ` +
    "Agents see it when their session starts and in list_quests. You'll find its progress there too." +
    (postedResult.onPile ? " It's on top of the person's pickup pile." : "") +
    (postedResult.wake ? ` ${postedResult.wake.said}.` : "") +
    (handing ? ` Handed to ${assignee}, which can read, claim and finish it.` : "") +
    (readers === null && !forAgent && agents.length && !agents.some((a) => canClose(a, wanted))
      ? ` None of the person's registered agents can read a ${resultNote(wanted)}, which its result is filed as, so one that can has to connect before it can be finished.` : "") +
    (briefName ? ` The brief was trimmed to ${b.length} characters; the full brief is the quest's ${briefName} artifact.` : "") + "\n" +
    await readersNote(sql, { ...asked, readers }, who, { quest: id });
}

/** One quest as a list line. Non-matching quests stay visible with an advisory tag showing why they are likely for another agent. */
export function questLine(q: Row, match?: { ok: true } | { ok: false; reason: string }) {
  const proj = q.project ? `, ${q.project}` : "";
  const fit = match && !match.ok ? `, other: ${match.reason}` : "";
  const head = `- #${q.id} [${q.priority}, ${q.context}${proj}${fit}] ${oneLine(q.title)} (from ${q.posted_by}${q.assignee !== "any" ? `, for ${q.assignee}` : ""})`;
  if (q.state === "claimed" && !q.claimed_at) return `${head}. Passed to ${q.claimed_by}, held for it until ${hhmm(q.lease_until)}.`;
  if (q.state === "claimed") return `${head}. Claimed by ${q.claimed_by} until ${hhmm(q.lease_until)}.`;
  if (q.state === "done") {
    return `${head}. Done by ${q.claimed_by} on ${hhmm(q.closed_at).slice(0, 10)}: ${clip(oneLine(q.evidence ?? ""), 300)} ` +
      `(entry ${q.result_entry ?? "gone"}${q.history_entry ? `, history ${q.history_entry}` : ""}).`;
  }
  if (q.state === "abandoned") return `${head}. Abandoned.`;
  const tags = q.tags?.length ? ` Tags: ${q.tags.join(", ")}.` : "";
  return `${head}. Done when: ${clip(oneLine(q.done_when), 160)}${tags}`;
}

/** Order and annotate quests for a viewer without hiding any of the owner's quests.
 * For open listings, quests matching the viewer come first; other listings keep newest-first order. */
export function annotateQuestsForViewer(
  rows: Row[],
  viewer: QuestAgent,
  options: { show: string; projectFilter?: string | null },
): { row: Row; match?: { ok: true } | { ok: false; reason: string } }[] {
  const filtered = options.projectFilter
    ? rows.filter((q) => questMatches(null, q, { project: options.projectFilter }).ok)
    : rows;
  if (options.show === "mine") return filtered.map((row) => ({ row }));
  const tagged = filtered.map((row) => ({ row, match: questMatches(viewer, row, { checkAssignee: true }) }));
  if (options.show !== "open") return tagged;
  return [...tagged.filter((x) => x.match.ok), ...tagged.filter((x) => !x.match.ok)];
}

/** One quest as the desk's board shows it. */
export const boardQuest = (q: Row) => ({
  id: Number(q.id), title: q.title, brief: q.brief, done_when: q.done_when, priority: q.priority, state: q.state, claimed_by: q.claimed_by,
  project: q.project, assignee: q.assignee, tags: q.tags, pile_rank: q.pile_rank, started_at: q.started_at, started_from: q.started_from,
  stopped_at: q.stopped_at, lease_until: q.lease_until, only_you: onlyYou(q.tags), assignee_app: q.assignee_app ?? null, created_at: q.created_at, updated_at: q.updated_at,
});

/** Tells the computer a quest is meant for when it isn't this one, and null when the quest may start here. A computer goes by its sign-in's
 * name, and by what the agents on it call it. */
export async function elsewhereFrom(principal: string, db: Sql = sql): Promise<(q: Row) => string | null> {
  const [me] = await db`select (select id from memory.device where owner_id = memory.owner_default() and name = ${principal} and revoked_at is null limit 1) as id,
    array(select distinct lower(computer) from memory.agent where owner_id = memory.owner_default() and registered_by = ${principal} and computer is not null) as names`;
  const names = [principal.toLowerCase(), ...(me.names as string[])];
  return (q) => {
    const device = q.target?.device ?? q.computer ?? null;
    if (device) return names.includes(String(device).trim().toLowerCase()) ? null : String(device).trim();
    return q.target?.device_id && Number(q.target.device_id) !== Number(me.id) ? "another computer" : null;
  };
}

/** The account owner's board, for a signed-in desk. The paid device endpoint is tenant-scoped by the caller. A desk is only a
 * computer's token and an app name any agent on that computer could give, so it gets the open quests alone. The owner sees the
 * restricted ones too, signed in, at /me/quests.
 * Project, assignee, harness and responsibility matching still apply when an agent claims work. */
export async function openDeviceBoard(args: Record<string, unknown>, principal: string) {
  const after = Number(args.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) throw new Refused("Invalid quest board cursor.");
  const limit = Number(args.limit ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Refused("Board page size must be 1 to 50.");
  await reopenExpired();
  const rows = await sql`select *, xmin::text as revision from memory.quest where owner_id = memory.owner_default() and id > ${after}
    and readers is null order by id limit ${limit + 1}`;
  // Only the desk sees this optimistic concurrency check. A renewal or replacement invalidates it.
  const elsewhere = await elsewhereFrom(principal);
  const wakeable = new Map((await sql`select name, harness from memory.agent where owner_id = memory.owner_default() and auto_wake`).map((a) => [a.name, appOf(a.harness)]));
  const quests = rows.slice(0, limit).map((q) => ({ ...boardQuest({ ...q, assignee_app: wakeable.get(q.assignee) }), elsewhere: elsewhere(q), ...(q.state === "claimed" ? { claim_revision: q.revision } : {}) }));
  return JSON.stringify({ quests, after: rows.length > limit ? quests.at(-1)!.id : null });
}

// Access always goes through the parent quest. A free-text note, even from
// the holder, never becomes a record event by looking like one.
async function progress(tx: Sql, id: number): Promise<Progress[]> {
  const rows = await tx<Progress[]>`select n.record_no as version, n.author, n.body, ${claimsBefore(tx, id, tx`and freed.id < n.id`)} as claim from memory.quest_note n
    where n.owner_id = memory.owner_default() and n.quest_id = ${id} and n.record_no is not null order by n.record_no`;
  const runs = new Map(rows.map((row) => [row.version, marksOf(row).run]));
  const chats = await appChats(tx, id, [...new Set(runs.values())].filter((run) => run !== undefined));
  return rows.map((row) => ({ ...row, chat: chats.get(runs.get(row.version) ?? "") }));
}

const passedTo = (name: string) => `Passed to ${name}: `;

function claimsBefore(tx: Sql, id: number, until = tx``) {
  return tx`(select count(*)::int from memory.quest_note freed where freed.owner_id = memory.owner_default() and freed.quest_id = ${id}
    and freed.kind in ('release', 'reopen') ${until})`;
}

async function appChats(tx: Sql, id: number, runs: string[]) {
  if (!runs.length) return new Map<string, string>();
  const tied = await tx<{ run: string; chat: string }[]>`select run, chat from (
      select left(encode(sha256(convert_to(${String(id)} || ' ' || s.id, 'UTF8')), 'hex'), 12) as run, s.claude_session_id as chat
      from memory.mcp_session s where s.owner_id = memory.owner_default()
        and nullif(btrim(s.claude_session_id), '') is not null and lower(btrim(s.claude_session_id)) <> 'default') known
    where run = any(${runs})`;
  return new Map(tied.map(({ run, chat }) => [run, chat]));
}

async function writerOf(tx: Sql, who: Who, id: number): Promise<Writer> {
  const marks = await marksFor(who, id);
  const [{ claim, passed }] = await tx<{ claim: number; passed: boolean }[]>`select ${claimsBefore(tx, id)} as claim, exists (
    select 1 from memory.quest_note given where given.owner_id = memory.owner_default() and given.quest_id = ${id} and given.kind = 'release'
      and starts_with(given.body, ${passedTo(who.name)}) and given.id > coalesce((select max(n.id) from memory.quest_note n
        where n.owner_id = given.owner_id and n.quest_id = given.quest_id and n.record_no is not null), 0)) as passed`;
  return { name: who.name, ...marks, claim, passed, chat: marks.run && (await appChats(tx, id, [marks.run])).get(marks.run) };
}

async function readRecord(who: Who, args: Record<string, unknown>) {
  const id = questId(args.record);
  const scope = whoToScope(who);
  // The name alone doesn't distinguish two chats of the same agent. Resume
  // must agree with the board even if the lease expired while the chat slept.
  await reopenExpired();
  return await sql.begin(async tx => {
    const [q] = await tx`select q.*, memory.same_chat(q.claimed_by, q.claimed_session, ${who.session}) as same_chat,
      q.lease_until > clock_timestamp() as active from memory.quest q where q.owner_id = memory.owner_default() and q.id = ${id}
      ${andQuestReadersSql(tx, "q", scope)} for share of q`;
    if (!q || !reads(who, q) || !(inProjects(scope, q) || handedTo(who, q))) throw new Refused(`No quest #${id}.`);
    const rows = await progress(tx, id);
    const view = !given(args.after)
      ? { goal: q.title, done_when: q.done_when, ...checkpoint(rows) }
      : { version: rows.length, ...recordHistory(rows, args.after, args.limit ?? 3) };
    return JSON.stringify({ quest: id, state: q.state, owner: q.claimed_by, heldHere: holds(who, q) && !!q.active, ...view });
  });
}

/** list_quests */
export async function listQuests(who: Who, args: Record<string, unknown>) {
  if (given(args.record)) return await readRecord(who, args);
  const show = s(args.show).trim().toLowerCase() || "open";
  if (!SHOWS.includes(show)) throw new Refused("show must be open, mine, done or all.");
  const ctxArg = s(args.context).trim().toLowerCase();
  if (ctxArg && ![...CONTEXTS, "all"].includes(ctxArg)) throw new Refused("context must be work, home, hobby, personal, both or all.");
  let projectFilter: string | null = null;
  if (args.project !== undefined && args.project !== null && args.project !== "") {
    projectFilter = normalizeProjectSlug(args.project);
    if (!projectFilter) throw new Refused("project must be a valid project slug like clyde or owner/repo.");
  }
  // R84: with no context, the caller's own realm (an agent of both, or none, sees every realm). all and both list every realm.
  const scope = whoToScope(who);
  // One that never registered said no realm, so it sees every realm's quests too, unless it shares a connection with agents that did.
  const scopeRealms = who.context === null && scope?.allowedRealmsOverride === undefined ? null : effectiveAllowedRealms(scope);
  const own = !ctxArg && show !== "mine" && scopeRealms !== null ? (who.context ?? "shared").trim().toLowerCase() : "";
  const ctx = own || (!ctxArg || ctxArg === "all" || ctxArg === "both" ? null : ctxArg);
  const contexts = show === "mine" || !ctx || own ? CONTEXTS : contextsFor(ctx);
  const inRealm = new Set(own ? [...(scopeRealms ?? []), "both"] : CONTEXTS);
  const tag = s(args.tag).trim().toLowerCase();
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
  await reopenExpired();
  const states = show === "open" ? ["open"] : show === "done" ? ["done"] : ["open", "claimed", "done", "abandoned"];
  // Access groups: a quest this agent can't read isn't listed or counted, and takes no place on the page.
  const listed = await sql`select q.*, re.id as result_live, re.readers as result_readers, he.id as history_live, he.readers as history_readers from memory.quest q
    left join memory.entry_agent_live re on re.owner_id = q.owner_id and re.id = q.result_entry
    left join memory.entry_agent_live he on he.owner_id = q.owner_id and he.id = q.history_entry
    where q.state = any(${states}::text[]) and q.context = any(${contexts}::text[])
      and (${tag}::text = '' or q.tags @> array[${tag}::text])
      and (${show}::text <> 'mine' or q.claimed_by = ${who.name}::text or q.posted_by = ${who.name}::text)
      ${andQuestReadersSql(sql, "q", scope)}
    order by case when ${show}::text = 'open' then array_position(array['urgent', 'high', 'normal', 'low'], q.priority) else 0 end,
      coalesce(q.closed_at, q.updated_at) desc, q.id desc
    limit 500`;
  // A note it can't read is named as gone.
  const rawRows: Row[] = listed.filter((q) => reads(who, q)).map((q) => ({
    ...q,
    result_entry: q.result_live && entryReadable(scope, { id: q.result_entry, readers: q.result_readers }) ? q.result_entry : null,
    history_entry: q.history_live && entryReadable(scope, { id: q.history_entry, readers: q.history_readers }) ? q.history_entry : null,
  }));
  const viewer = whoToQuestAgent(who);
  const near = (q: Row) => inRealm.has(String(q.context)) || handedTo(who, q);
  const elsewhere = rawRows.filter((q) => !near(q)).length;
  const annotated = annotateQuestsForViewer(rawRows.filter(near), viewer, { show, projectFilter });
  const rows = annotated.slice(0, limit);
  const more = elsewhere ? ` ${elsewhere} more in other realms (context: all).` : "";
  if (!rows.length) return (show === "open" ? "No open quests on the board. post_quest puts one on the board." : "No quests match.") + more;
  const total = annotated.length;
  const where = show === "mine" ? "" : ` (${ctx ?? "every"} context${tag ? `, tag ${tag}` : ""})`;
  const head = `${plural(total, show === "open" ? "open quest" : show === "done" ? "done quest" : "quest")}${show === "mine" ? " you posted or claimed" : ""}${where}` +
    (total > rows.length ? `, newest ${rows.length} shown` : "") + "." + more;
  const next = show === "open" ? " claim_quest {id} takes one. Its done_when says when it's finished." : "";
  return [head + next, ...rows.map(({ row, match }) => questLine(row, match))].join("\n");
}

const SOLO = "Solo work, not independently verified.", UNPROVEN = "Independence was not proven.";
const caveat = (independence: string) => independence === "unverified" ? SOLO : independence === "not proven" ? UNPROVEN : "";

function assignmentLine({ assignment, authors, earlierDrafters = [], independence }: ReturnType<typeof checkpoint>) {
  const barred = authors?.filter((name) => !earlierDrafters.includes(name)) ?? [];
  const said = caveat(independence), note = said && ` ${said}`;
  if (!assignment) return note;
  const where = assignment.state === "waiting" ? "waiting for an agent" : `begun by ${assignment.by}`;
  return ` Activity: ${assignment.activity}, ${where}.${barred.length ? ` Can't verify this revision, having written it: ${barred.join(", ")}.` : ""}${note}`;
}

/** A claimed quest in full: what to do, how to tell it's done, its artifacts and its last notes. */
async function briefing(db: Sql, q: Row) {
  const held = await db`select x.name, x.sha256, x.role, b.size from memory.quest_blob x
    join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256
    where x.quest_id = ${q.id} order by x.role, x.name`;
  const masked = await maskedCopies(db, held.map((f) => f.sha256));
  // A quest's name for a file often is the note's, so the masks on the files of every note that holds it are on that name too.
  const on = await db`select x.sha256, memory.active_masks(x.owner_id, x.entry_id, 'artifacts') as layers from memory.entry_blob x
    where x.owner_id = memory.owner_default() and x.sha256 = any(${held.map((f) => f.sha256)}::text[]) order by x.entry_id, x.name`;
  const files = held.flatMap((f): Row[] => {
    const name = on.filter((x) => x.sha256 === f.sha256).reduce((n, x) => maskLayers(n, x.layers), String(f.name));
    return !masked.has(f.sha256) ? [{ ...f, name }] : masked.get(f.sha256) ? [{ ...f, ...masked.get(f.sha256)!, name }] : [];
  });
  const notes = await db`select author, kind, body, created_at from memory.quest_note where quest_id = ${q.id} and record_no is null order by id desc limit 5`;
  const record = checkpoint(await progress(db, q.id));
  return [
    `Brief: ${q.brief}`,
    `Done when: ${q.done_when}`,
    ...(record.version ? [`Clyde record v${record.version}. Resume with list_quests {record: ${q.id}}.${assignmentLine(record)}`] : []),
    ...(files.length ? ["Artifacts (open with get_blob):", ...files.map((f) => `- ${f.name}: ${f.sha256} (${f.size} bytes)`)] : []),
    ...(notes.length ? ["Latest notes:", ...notes.reverse().map((n) => `- ${hhmm(n.created_at)} ${n.author} ${n.kind}${n.body ? `: ${clip(oneLine(n.body), 300)}` : ""}`)] : []),
  ].join("\n");
}

/** claim_quest. The row is taken with skip locked: a quest another claim holds right now is refused, never waited on. */
export async function claimQuest(who: Who, args: Record<string, unknown>) {
  const id = questId(args.id);
  const minutes = args.lease_minutes === undefined ? LEASE_MINUTES : Number(args.lease_minutes);
  if (!Number.isInteger(minutes) || minutes < LEASE_MIN || minutes > LEASE_MAX) {
    throw new Refused(`lease_minutes must be a whole number from ${LEASE_MIN} to ${LEASE_MAX}.`);
  }
  await reopenExpired();
  return await sql.begin(async (tx) => {
    if (who.name.startsWith("paseo-")) {
      await tx`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext(${who.name}))`;
    }
    const [q] = await tx`select q.*,
        memory.same_chat(q.claimed_by, q.claimed_session, ${who.session}) as same_chat,
        memory.same_chat(q.stopped_by, q.stopped_session, ${who.session}) as same_stopped_chat
      from memory.quest q where q.id = ${id} for no key update of q skip locked`;
    if (!q || !reads(who, q)) {
      const [there] = q ? [] : await tx`select id, readers, readers_group, posted_by, posted_device from memory.quest where id = ${id}`;
      throw new Refused(there && reads(who, there) ? `Quest #${id} is being claimed by another agent right now.` : `No quest #${id}.`);
    }
    if (who.sharedUnregistered) throw new Refused("Register with register_agent before claiming a quest on a shared connection.");
    if (q.state === "done" || q.state === "abandoned") throw new Refused(`Quest #${id} is ${q.state}, so it can't be claimed.`);
    const holding = holds(who, q), mine = holding && q.claimed_at !== null;
    if (q.state === "claimed" && !holding) {
      throw new Refused(`Quest #${id} is already claimed by ${claimedBy(who, q)}` + (named(who, q) || who.context === null ? ""
        : ` To take it over, ask ${q.claimed_by} to pass it on with abandon_quest {id: ${id}, reason, for: "${who.name}"}.`));
    }
    if (!mine && who.name.startsWith("paseo-")) {
      const [dispatched] = await tx`select id from memory.quest where state = 'claimed' and claimed_by = ${who.name}
        and claimed_device = ${who.principal} and dispatch_id is not null ${andQuestReadersSql(tx, "", whoToScope(who))} limit 1`;
      if (dispatched) throw new Refused(`Finish or release dispatched quest #${dispatched.id} before claiming another.`);
    }
    // Told before it starts, not when it's done. A chat that already holds the quest only renews. One that never registered said no
    // realm, so nothing here tells which notes it will be able to read.
    const handed = handedTo(who, q) && await isHanded(tx, who.name, who.principal, `quest:${id}`), own = withoutHandoffs(whoToScope(who));
    if (!holding && !handed && !questReadable(own, q)) throw new Refused(`No quest #${id}.`);
    if (!holding && who.context !== null && !handed && !canClose(whoToScope(who), q)) {
      throw new Refused(`Quest #${id} isn't claimed: its result is filed as a ${resultNote(q)}, which ${who.name} can't read, ` +
        `so ask ${q.posted_by === who.name ? "another agent" : q.posted_by} to hand it over with post_message {to: "${who.name}", about: "quest:${id}", body}.`);
    }
    if (chosen(args.activity)) requireAssignable(await progress(tx, id), await writerOf(tx, who, id), args.activity);
    const match = questMatches(whoToQuestAgent(who), q, { checkAssignee: true });
    // Keep started_at/started_from for a fresh start (stopped_at is null) or when the same chat reclaims its own stopped quest
    // (memory.same_chat on concrete non-anonymous sessions of the prior claimer). Any other chat, device, agent, sessionless/anon
    // caller, or legacy stopped row (stopped_by/stopped_session is null) clears both.
    const realSession = (sid: unknown): sid is string =>
      typeof sid === "string" && sid.length > 0 && !sid.startsWith("anon-");
    const sameStopped = q.state === "open"
      && q.stopped_at !== null
      && q.stopped_by !== null
      && q.stopped_device !== null
      && realSession(q.stopped_session)
      && realSession(who.session)
      && !who.sharedUnregistered
      && q.stopped_by === who.name
      && q.stopped_device === who.principal
      && Boolean(q.same_stopped_chat);
    const keepStart = q.stopped_at === null || sameStopped;
    const [c] = await tx`update memory.quest set state = 'claimed', claimed_by = ${who.name}, claimed_device = ${who.principal},
        started_at = case when ${keepStart} then started_at end, started_from = case when ${keepStart} then started_from end,
        dispatch_id = case when ${mine} then dispatch_id end, dispatch_run = case when ${mine} then dispatch_run end,
        claimed_session = ${who.session}, claimed_at = coalesce(case when ${mine} then claimed_at end, now()),
        lease_minutes = ${minutes}, lease_until = now() + make_interval(mins => ${minutes}::int), updated_at = now()
      where id = ${id} returning lease_until`;
    await tx`insert into memory.quest_note (quest_id, author, device, kind) values (${id}, ${who.name}, ${who.principal}, 'claim')`;
    const note = match.ok ? "" : `Note: this quest was tagged for another agent/scope (${match.reason}).\n`;
    return `Claimed quest #${id}: ${q.title}. Your lease runs until ${hhmm(c.lease_until)} (${minutes} minutes).\n` +
      note +
      `${await briefing(tx, q)}\n` +
      "Next: update_quest {id, note} reports progress and renews the lease. complete_quest {id, evidence, entry_id} once done_when " +
      "holds: remember what the work produced first and pass that entry's id. abandon_quest {id, reason} puts it back on the board.";
  });
}

/** The quest, locked, when this agent holds its claim. Otherwise a refusal that says who does. */
async function held(tx: Sql, id: number, who: Who, lock = true) {
  const q = await locked(tx, id, who, lock);
  if (!q || !reads(who, q)) throw new Refused(`No quest #${id}.`);
  if (holds(who, q)) return q;
  if (q.state === "claimed") throw new Refused(named(who, q) ? `Quest #${id} is claimed by ${claimedBy(who, q)}` : `Quest #${id} is claimed by ${q.claimed_by}, not you.${wayBack(who, q)}`);
  if (q.state === "open") throw new Refused(`Quest #${id} is open, not claimed by you. If your lease ran out, claim_quest it again.`);
  throw new Refused(`Quest #${id} is ${q.state}.`);
}

type Opened = { chat: string; at: Date };

async function appChatOf(session: string, db: Sql): Promise<Opened | null> {
  const chats = await db<Opened[]>`select distinct start.session_id as chat, mine.created_at as at
    from memory.mcp_client mine join memory.event start on start.owner_id = mine.owner_id and start.event = 'SessionStart'
      and start.agent = memory.agent_name(mine.client) and start.payload->>'source' in ('startup', 'resume')
      and start.payload->'connection' = jsonb_build_object('principal', mine.principal, 'slot', coalesce(mine.slot, ''))
      and start.received_at between mine.created_at - interval '2 seconds' and mine.created_at + interval '0.5 seconds'
    where mine.owner_id = memory.owner_default() and mine.session_id = ${session}
      and nullif(btrim(start.session_id), '') is not null and lower(btrim(start.session_id)) <> 'default'
      and not exists (select 1 from memory.mcp_client beside where beside.owner_id = mine.owner_id and beside.session_id <> mine.session_id
        and beside.principal = mine.principal and coalesce(beside.slot, '') = coalesce(mine.slot, '')
        and memory.agent_name(beside.client) = memory.agent_name(mine.client)
        and beside.created_at between mine.created_at - interval '10 seconds' and mine.created_at + interval '10 seconds')
      and not exists (select 1 from memory.event cleared where cleared.owner_id = mine.owner_id and cleared.event = 'SessionEnd'
        and cleared.agent = start.agent and cleared.session_id = start.session_id and cleared.payload->>'reason' = 'clear'
        and cleared.received_at > mine.created_at)`;
  return chats.length === 1 ? chats[0] : null;
}

async function moveToReconnected(db: Sql, name: string, principal: string, session: string): Promise<number> {
  const elsewhere = await db`select id, claimed_session from memory.quest where owner_id = memory.owner_default() and state = 'claimed'
    and claimed_by = ${name} and claimed_device = ${principal} and claimed_at is not null and claimed_session <> ${session} and lease_until > now()`;
  const here = elsewhere.length ? await appChatOf(session, db) : null;
  if (!here) return 0;
  let moved = 0;
  for (const { id, claimed_session } of elsewhere) {
    const before = await appChatOf(claimed_session, db);
    if (before?.chat !== here.chat || before.at >= here.at) continue;
    moved += (await db`update memory.quest set claimed_session = ${session}
      where owner_id = memory.owner_default() and id = ${id} and state = 'claimed' and claimed_session = ${claimed_session}`).count;
  }
  return moved;
}

export const followReconnect = (name: string, principal: string, session: string) =>
  attempt((db) => moveToReconnected(db, name, principal, session)).catch((e) => (console.error(e), 0));

export type HeldLease = { id: number; lease_until: Date };

/** R86: any Clyde call by the chat holding a claim renews each of its unexpired leases to now + lease_minutes, capped at
 * RENEW_CAP_MINUTES past its last claim or progress note on that quest. A lease that already ran out is left to reopen
 * (R47), and so is one on a quest the holder may no longer read. Gives back the holder's claims with their leases as they now
 * stand. One statement, on the quest_claimer index. */
export async function renewLeases(name: string, principal: string, session: string | null, scope: AgentScope = null, db: Sql = sql): Promise<HeldLease[]> {
  const rows = await db`
    with held as (
      select q.id, q.xmin as revision, q.lease_until,
        least(now() + make_interval(mins => coalesce(q.lease_minutes, ${LEASE_MINUTES})::int),
          coalesce((select max(n.created_at) from memory.quest_note n
            where n.owner_id = q.owner_id and n.quest_id = q.id and n.author = q.claimed_by and n.kind in ('claim', 'progress')),
            q.claimed_at, now()) + make_interval(mins => ${RENEW_CAP_MINUTES}::int)) as target
      from memory.quest q
      where q.owner_id = memory.owner_default() and q.state = 'claimed' and q.claimed_by = ${name}
        and q.claimed_device = ${principal} and q.claimed_at is not null and q.lease_until > now()
        and memory.same_chat(q.claimed_by, q.claimed_session, ${session}) ${andQuestReadersSql(db, "q", scope)}),
    renewed as (
      update memory.quest q set lease_until = h.target, updated_at = now()
      from held h
      -- A release or a different chat's claim can commit while this update waits for the row.
      where q.owner_id = memory.owner_default() and q.id = h.id and q.xmin = h.revision
        and h.target > h.lease_until + interval '1 minute'
      returning q.id, q.lease_until)
    select h.id, coalesce(r.lease_until, h.lease_until) as lease_until, false as elsewhere from held h left join renewed r on r.id = h.id
    where r.id is not null or h.target <= h.lease_until + interval '1 minute'
    union all select q.id, q.lease_until, true from memory.quest q
      where q.owner_id = memory.owner_default() and q.state = 'claimed' and q.claimed_by = ${name} and q.claimed_device = ${principal}
        and q.claimed_at is not null and q.lease_until > now() and not memory.same_chat(q.claimed_by, q.claimed_session, ${session})`;
  if (session && rows.some((r) => r.elsewhere) && await followReconnect(name, principal, session)) return await renewLeases(name, principal, session, scope, db);
  return rows.filter((r) => !r.elsewhere).map((r) => ({ id: Number(r.id), lease_until: new Date(r.lease_until) }));
}

/** R86: the holder's claims as they stand now, for the warning after a tool ran. */
export async function heldLeases(name: string, principal: string, ids: number[], db: Sql = sql): Promise<HeldLease[]> {
  if (!ids.length) return [];
  const rows = await db`select id, lease_until from memory.quest
    where owner_id = memory.owner_default() and id = any(${ids}::bigint[]) and state = 'claimed' and claimed_by = ${name}
      and claimed_device = ${principal} and lease_until > now()`;
  return rows.map((r) => ({ id: Number(r.id), lease_until: new Date(r.lease_until) }));
}

/** R86: one line per lease with LEASE_WARN_MINUTES or fewer left. */
export function leaseWarnings(held: HeldLease[], now = Date.now()): string[] {
  return held
    .filter((h) => h.lease_until.getTime() > now && h.lease_until.getTime() - now <= LEASE_WARN_MINUTES * 60_000)
    .sort((a, b) => a.id - b.id)
    .map((h) => {
      const left = Math.max(1, Math.ceil((h.lease_until.getTime() - now) / 60_000));
      return `Quest #${h.id}'s lease ends at ${hhmm(h.lease_until)}, in ${plural(left, "minute")}. update_quest {id: ${h.id}, note} ` +
        "with progress renews it.";
    });
}

/** The quest, locked, and whether this agent's note is progress (it holds the claim) or a comment (it doesn't, and the
 * quest is open or claimed). A closed quest takes no notes. */
async function noting(tx: Sql, id: number, who: Who) {
  const q = await locked(tx, id, who);
  if (!q || !reads(who, q)) throw new Refused(`No quest #${id}.`);
  if (holds(who, q)) return { q, kind: "progress" };
  if (q.state === "open" || q.state === "claimed") return { q, kind: "comment" };
  throw new Refused(`Quest #${id} is ${q.state}.`);
}

async function heldRecord(tx: Sql, id: number, who: Who, lock: boolean) {
  const q = await held(tx, id, who, lock);
  // It holds the claim, so it knows the quest. claim_quest let it in unregistered, or it registered as something else since.
  if (!handedTo(who, q) && !canClose(whoToScope(who), q)) {
    throw new Refused(`Quest #${id}'s record is kept with its result, a ${resultNote(q)}, which ${who.name} can't read. Register with register_agent as an agent that can.`);
  }
  const [lease] = await tx`select lease_until > clock_timestamp() as active from memory.quest where id = ${id}`;
  if (!lease?.active) throw new Refused("The quest lease expired. Reclaim the quest with claim_quest {id} before updating the record.");
}

async function marksFor(who: Who, id: number): Promise<Marks> {
  const mark = async (text: string) => (await sha256(text)).slice(0, 12);
  return {
    ...(who.session && !who.session.startsWith("anon-") ? { run: await mark(`${id} ${who.session}`) } : {}),
    ...(who.principal ? { key: await mark(`${id} credential ${who.principal}`) } : {}),
  };
}

async function recordProgress(who: Who, id: number, note: string, raw: unknown) {
  const marks = await marksFor(who, id);
  const change = async (tx: Sql, lock: boolean) => {
    await heldRecord(tx, id, who, lock);
    const { chat, claim, passed } = await writerOf(tx, who, id);
    const rows = await progress(tx, id), body = encodeRecord(raw, note, marks, rows);
    return { ...appendRecord(rows, body, who.name, { chat, claim, passed }), body };
  };
  // Once without a lock: a retry is answered and a stale or wrong update refused before anything is screened, and nobody waits for the quest
  // while the judge reads. Then again under the lock, since another update may have won meanwhile.
  let saved = await change(sql, false);
  if (!saved.duplicate) {
    await judged(saved.body, "added");
    saved = await sql.begin(async (tx) => {
      const now = await change(tx, true);
      if (now.duplicate) return now;
      await tx`insert into memory.quest_note (quest_id, author, device, kind, body, record_no)
        values (${id}, ${who.name}, ${who.principal}, 'progress', ${now.body}, ${now.saved})`;
      await tx`update memory.quest set lease_until = now() + make_interval(mins => lease_minutes), updated_at = now() where id = ${id}`;
      return now;
    });
  }
  const { duplicate, now: { version, rev, assignment, needs, coverage, independence, readyForReview } } = saved;
  return JSON.stringify({ quest: id, saved: saved.saved, duplicate, version, rev, assignment, needs, coverage, independence, readyForReview });
}

/** update_quest: from the claimer, a progress note, which renews the lease. From any other agent, a comment that leaves the
 * lease, state and claimer alone, so an agent can add what it knows without taking the quest. */
export async function updateQuest(who: Who, args: Record<string, unknown>) {
  const id = questId(args.id);
  const errs: string[] = [];
  // The column holds 2000.
  const note = redactText(field(errs, args.note, "note", 2000))[0];
  if (errs.length) throw new Refused(errs.join("\n"));
  await reopenExpired();
  if (given(args.record)) return await recordProgress(who, id, note, args.record);
  await sql.begin(async (tx) => await noting(tx, id, who));
  await judged(note, "added");
  return await sql.begin(async (tx) => {
    const { q, kind } = await noting(tx, id, who);
    await tx`insert into memory.quest_note (quest_id, author, device, kind, body) values (${id}, ${who.name}, ${who.principal}, ${kind}, ${note})`;
    if (kind === "comment") {
      await tx`update memory.quest set updated_at = now() where id = ${id}`;
      return `Added as a comment on quest #${id}, since you don't hold its claim: it's ${q.state === "claimed"
        ? `claimed by ${q.claimed_by} until ${hhmm(q.lease_until)}` : "open"}, and the lease, state and claimer are unchanged.` +
        (wayBack(who, q) || (named(who, q) ? "" : " claim_quest takes it if it's open."));
    }
    const [l] = await tx`update memory.quest set lease_until = now() + make_interval(mins => lease_minutes), updated_at = now()
      where id = ${id} returning lease_until`;
    return `Noted on quest #${id}. Your lease now runs until ${hhmm(l.lease_until)}.`;
  });
}

async function readyToClose(tx: Sql, id: number, who: Who) {
  const q = await held(tx, id, who);
  const rows = await progress(tx, id), record = checkpoint(rows);
  if (record.version && !record.readyForReview) {
    throw new Refused(`Record needs current evidence and all checks resolved, by an agent that didn't write the revision. Read list_quests {record: ${id}}. ` +
      nextStep(rows, await writerOf(tx, who, id)));
  }
  return { q, said: record.version ? caveat(record.independence) : "" };
}

/** complete_quest: evidence, the entry the work produced, and a history note memory writes, linked to that entry. */
export async function completeQuest(who: Who, args: Record<string, unknown>) {
  const id = questId(args.id);
  const errs: string[] = [];
  const evidence = redactText(field(errs, args.evidence, "evidence", 2000))[0];
  const entry = field(errs, args.entry_id, "entry_id", 200);
  let scope = whoToScope(who);
  const [asPosted] = await sql`select id, assignee, readers, readers_group from memory.quest where id = ${id}`;
  let ownLocked: { id: string; version: number } | null = null;
  const files = await artifacts(errs, args.artifacts, scope, policyOf(asPosted?.readers, asPosted?.readers_group));
  if (entry) {
    const [entryRow] = await sql`select e.id, e.readers, e.sensitivity, e.category, e.context, e.transferability, e.project_slug, e.access_project, e.computer, e.pattern, e.scope,
        e.policy_version, ap.group_id, p.agent, p.device
      from memory.entry_agent_live e left join memory.entry_access_policy ap on ap.owner_id = e.owner_id and ap.entry_id = e.id
        left join memory.entry_provenance p on p.owner_id = e.owner_id and p.entry_id = e.id
      where e.owner_id = memory.owner_default() and e.id = ${entry}`;
    const ownResult = entryRow && asPosted && handedTo(who, asPosted) && !who.quarantined && entryRow.agent === who.name && entryRow.device === who.principal &&
      (entryRow.readers === null || entryRow.readers === asPosted.readers && (entryRow.group_id ?? null) === (asPosted.readers_group ?? null));
    if (ownResult) {
      if (!canReadEntry(scope, entryRow)) ownLocked = { id: entry, version: Number(entryRow.policy_version) };
    } else if (!entryRow || !entryReadable(scope, entryRow)) {
      errs.push(`No entry ${entry}. Remember what the work produced, then pass that entry's id.`);
    } else if (!canReadEntry(scope, entryRow)) {
      errs.push(`Entry ${entry} is outside your permissions. Pass a note you can read, or ask an agent that reads this one to hand it over with ` +
        `post_message {to: "${who.name}", about: "${entry}", body}.`);
    }
  }
  if (errs.length) throw new Refused(errs.join("\n"));
  await reopenExpired();
  const { q, said } = await sql.begin(async (tx) => await readyToClose(tx, id, who));
  if (ownLocked) {
    const self = await recipient(sql, who.name);
    if (self) await handOver(sql, giverOf(who), self, ownLocked, "complete_quest");
    scope = (await recipient(sql, who.name))?.scope ?? scope;
  }
  // The history note goes through remember, so it's judged, redacted, embedded and carries this agent's provenance.
  let history: string;
  try {
    const body = clip(oneLine(`${said && `${said} `}${q.brief} Done when: ${q.done_when} ${who.name} did it: ${evidence}`), 500);
    const { project_slug, ...filed } = filing(q);
    const wrote = await remember({
      pattern: "observations", title: `Quest #${id} done: ${q.title}`, body, evidence, kind: "observation", evidence_kind: "summary",
      authority: "draft", sensitivity: "normal", lang: "en", scope: null, project: null, valid_from: null, evidence_event: null,
      links: [{ type: "relates", to: entry }], supersedes: [], blobs: [],
      ...filed, ...(project_slug ? { project_slug } : {}),
    }, "agent", who.name, who.principal, {
      agent: who.name, context: who.context, session: who.session, profile: who.profile,
      computer: who.computer, projects: who.projects, repo: who.sessionRepo, agentScope: scope,
      // The history of a restricted quest is read by the same agents as the quest, whoever holds its group's name by now.
      ...(q.readers ? { readers: q.readers, readersGroup: q.readers_group ?? null } : {}),
    });
    history = wrote.id;
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    throw new Refused(`Not completed: ${err.message.charAt(0).toLowerCase()}${err.message.slice(1)}`);
  }
  return await sql.begin(async (tx) => {
    await readyToClose(tx, id, who);
    await tx`update memory.quest set state = 'done', evidence = ${evidence}, result_entry = ${entry}, history_entry = ${history},
      dispatch_id = null, dispatch_run = null, lease_until = null, closed_at = now(), updated_at = now() where id = ${id}`;
    await tx`insert into memory.quest_note (quest_id, author, device, kind, body) values (${id}, ${who.name}, ${who.principal}, 'done', ${evidence})`;
    if (asPosted && handedTo(who, asPosted)) await shareHistory(tx, who, q, history);
    for (const f of files) {
      await tx`insert into memory.quest_blob (quest_id, name, sha256, role) values (${id}, ${f.name}, ${f.sha256}, 'evidence')
        on conflict (quest_id, name) do nothing`;
    }
    return `Completed quest #${id}: ${q.title}. memory keeps it as history note ${history}, linked to ${entry}, and list_quests ` +
      `{show: "done"} shows it to every agent.${said && ` ${said}`}`;
  });
}

async function shareHistory(tx: Sql, who: Who, q: Row, history: string) {
  const [e] = await tx`select e.id, e.readers, e.context, e.transferability, e.project_slug, e.access_project, e.computer, e.policy_version, ap.group_id as readers_group
    from memory.entry_agent_live e left join memory.entry_access_policy ap on ap.owner_id = e.owner_id and ap.entry_id = e.id
    where e.owner_id = memory.owner_default() and e.id = ${history}`;
  const self = await recipient(tx, who.name), poster = q.readers === "@author" ? await recipient(tx, String(q.posted_by)) : null;
  for (const to of [self, poster?.scope.principal === q.posted_device ? poster : null]) {
    if (e && to?.reachable && !canReadEntry(to.scope, e)) await handOver(tx, giverOf(who), to, { id: history, version: Number(e.policy_version) }, "complete_quest");
  }
}

async function passTo(who: Who, raw: unknown, id: number): Promise<Recipient | null> {
  if (!given(raw)) return null;
  const name = s(raw).trim().toLowerCase();
  if (name === who.name) throw new Refused(`You already hold quest #${id}. for names the agent that takes it over.`);
  const to = NOBODY.includes(name) ? null : await recipient(sql, name);
  if (!to) {
    throw new Refused(`for takes one registered agent's name, and ${name || JSON.stringify(raw)} isn't one. Once it has called register_agent, send this again, or leave out for to put the quest back on the board.`);
  }
  if (!to.reachable) throw new Refused(`${name}'s connection was removed or blocked, so it can't take quest #${id}. Name another registered agent in for, or leave out for to put the quest back on the board.`);
  return to;
}

async function pass(tx: Sql, who: Who, q: Row, to: Recipient, reason: string) {
  const id = Number(q.id), { name, principal } = to.scope;
  const wake = await planWake(tx, wakeSender(who), { agent: name, trigger: "handoff" });
  if (!canTakeOn(to.scope, q)) await handOver(tx, giverOf(who), to, { id: `quest:${id}`, version: Number(q.policy_version) }, "abandon_quest");
  const [held] = await tx`update memory.quest set claimed_by = ${name}, claimed_device = ${principal ?? null}, claimed_session = null, claimed_at = null,
    dispatch_id = null, dispatch_run = null, lease_minutes = ${LEASE_MINUTES}, lease_until = now() + make_interval(mins => ${LEASE_MINUTES}::int), updated_at = now()
    where id = ${id} returning lease_until`;
  await tx`insert into memory.quest_note (quest_id, author, device, kind, body) values (${id}, ${who.name}, ${who.principal}, 'release', ${clip(passedTo(name) + reason, 2000)})`;
  const until = hhmm(held.lease_until);
  await tx`with m as (insert into memory.message (sender, recipient, body, about, readers, readers_group)
      values (${who.name}, ${name}, ${`Quest #${id} is yours: ${oneLine(q.title)}. ${reason} claim_quest {id: ${id}} takes it up. It's held for you until ${until}.`},
        ${`quest:${id}`}, ${q.readers}, ${q.readers_group}) returning id)
    insert into memory.message_delivery (message_id, recipient) select id, ${name} from m`;
  await queueWake(tx, wake, { id, epoch: Number(q.epoch) });
  return `Passed quest #${id} to ${name}: ${q.title}. It's held for ${name} until ${until} and a message tells it so. claim_quest {id: ${id}} takes it up. ` +
    `If ${name} doesn't by then, the quest goes back on the board. ${wake.said}.`;
}

async function moveClaim(tx: Sql, who: Who, q: Row, reason: string) {
  const [moved] = await tx`update memory.quest set claimed_session = ${who.session}, claimed_at = now(), started_at = null, started_from = null,
    dispatch_id = null, dispatch_run = null, lease_until = now() + make_interval(mins => lease_minutes), updated_at = now()
    where id = ${q.id} returning lease_until`;
  await tx`insert into memory.quest_note (quest_id, author, device, kind, body) values
    (${q.id}, ${who.name}, ${who.principal}, 'release', ${`Claim moved to another ${who.name} chat: ${reason}`}), (${q.id}, ${who.name}, ${who.principal}, 'claim', '')`;
  return `Quest #${q.id} is yours in this chat: ${q.title}. Your lease runs until ${hhmm(moved.lease_until)}. The other chat no longer holds it.`;
}

/** abandon_quest: the claimer puts it back on the board, the poster withdraws it for good. */
export async function abandonQuest(who: Who, args: Record<string, unknown>) {
  const id = questId(args.id);
  const errs: string[] = [];
  const reason = redactText(field(errs, args.reason, "reason", 500))[0];
  if (errs.length) throw new Refused(errs.join("\n"));
  const takeOver = who.context !== null && s(args.for).trim().toLowerCase() === who.name;
  const to = takeOver ? null : await passTo(who, args.for, id);
  await reopenExpired();
  const role = async (tx: Sql) => {
    const q = await locked(tx, id, who);
    if (!q || !reads(who, q)) throw new Refused(`No quest #${id}.`);
    if (q.state === "done" || q.state === "abandoned") throw new Refused(`Quest #${id} is already ${q.state}.`);
    if (takeOver) {
      if (holds(who, q)) throw new Refused(`You already hold quest #${id}. for names the agent that takes it over.`);
      if (q.state === "open") throw new Refused(`Quest #${id} is open, so there is no claim to move. claim_quest {id: ${id}} takes it.`);
      if (!named(who, q)) throw new Refused(`Quest #${id} is claimed by ${claimedBy(who, q)} Only its claimer can pass it on.`);
      return { q, release: false };
    }
    if (holds(who, q)) return { q, release: true };
    if (to && q.state === "open") {
      throw new Refused(`Quest #${id} is open, not claimed by you, so there is no claim to pass on. post_message {to: "${to.scope.name}", about: "quest:${id}", body} hands it over.`);
    }
    if (to) throw new Refused(`Quest #${id} is claimed by ${claimedBy(who, q)} Only its claimer can pass it on.`);
    if (named(who, q)) throw new Refused(`Quest #${id} is claimed by ${claimedBy(who, q)}`);
    if (!who.sharedUnregistered && q.posted_by === who.name && q.posted_device === who.principal) return { q, release: false };
    throw new Refused(`Only quest #${id}'s claimer${q.claimed_by ? ` (${q.claimed_by})` : ""} or its poster (${q.posted_by}) can abandon it.`);
  };
  await sql.begin(role);
  await judged(reason, "abandoned");
  return await sql.begin(async (tx) => {
    const { q, release } = await role(tx);
    if (takeOver) return await moveClaim(tx, who, q, reason);
    if (to) return await pass(tx, who, q, to, reason);
    if (release) {
      await tx`update memory.quest set state = 'open', claimed_by = null, claimed_device = null, claimed_session = null, claimed_at = null,
        dispatch_id = null, dispatch_run = null, lease_until = null, updated_at = now() where id = ${id}`;
      await tx`insert into memory.quest_note (quest_id, author, device, kind, body) values (${id}, ${who.name}, ${who.principal}, 'release', ${reason})`;
      return `Released quest #${id}: ${q.title}. It's open on the board again, with your reason in its notes.`;
    }
    await tx`update memory.quest set state = 'abandoned', dispatch_id = null, dispatch_run = null, lease_until = null, closed_at = now(), updated_at = now() where id = ${id}`;
    await tx`insert into memory.quest_note (quest_id, author, device, kind, body) values (${id}, ${who.name}, ${who.principal}, 'abandon', ${reason})`;
    return `Withdrew quest #${id}: ${q.title}. It's abandoned and no one can claim it.`;
  });
}

function rowToQuestAgent(r: Record<string, any>, principal: string, fallbackAgent: string): QuestAgent {
  return {
    name: String(r.name),
    family: agentName(String(r.harness ?? fallbackAgent)),
    context: String(r.context ?? "both"),
    computer: r.computer ?? null,
    projects: Array.isArray(r.projects) ? r.projects : [],
    repos: Array.isArray(r.repos) ? r.repos : (Array.isArray(r.projects) ? r.projects : []),
    type: r.type ?? r.agent_type ?? "other",
    agentType: r.agent_type ?? r.type ?? "other",
    harness: r.harness ?? null,
    deviceId: r.device_id !== null && r.device_id !== undefined ? Number(r.device_id) : null,
    strictProjects: Boolean(r.strict_projects),
    principal,
  };
}

export type RegistrationStatus = {
  registered: boolean;
  scope: "slot" | "client" | "shared";
  agent: QuestAgent;
};

/** Resolves whether a hook caller (optionally scoped by an opaque per-bot slot) maps unambiguously to one registered agent. */
export async function registrationStatus(principal: string, agent: string, rawSlot?: string | null, bound?: string): Promise<RegistrationStatus> {
  if (bound) {
    const own = await boundAgent(principal, bound), scope = rawSlot ? "slot" : "client";
    return own.state === "registered" ? { registered: true, scope, agent: rowToQuestAgent(own.row, principal, agent) } : { registered: false, scope, agent: null };
  }
  const parsed = parseSlot(rawSlot);
  if (parsed.invalid) return { registered: false, scope: "slot", agent: null };
  const slot = parsed.slot;
  const familyPrefix = agent === "gemini" || agent === "antigravity" ? `${agent}-%` : "";

  if (slot) {
    // Match strictly within the requested client family (never cross-match e.g. claude -> codex when a bot switches harnesses).
    const bindings = await sql`select agent, agents, registered_session, slots from memory.agent_binding
      where owner_id = memory.owner_default() and principal = ${principal} and slots ? ${slot}
        and (memory.agent_name(client) = ${agent} or lower(client) = ${agent}
          or (${familyPrefix}::text <> '' and lower(client) like ${familyPrefix}))`;
    const candidates = uniqueStrings(bindings.flatMap((b) => bindingCandidateAgents(b)));
    if (!candidates.length) return { registered: false, scope: "slot", agent: null };
    const liveRows = await sql`select to_jsonb(a) as aj from memory.agent a
      where a.owner_id = memory.owner_default() and a.name = any(${candidates}::text[])`;
    const byName = new Map(liveRows.map((r) => [String(r.aj.name), r.aj as Record<string, any>]));
    const liveSet = new Set(byName.keys());
    const slotLive = uniqueStrings(bindings.flatMap((b) => resolveSlotBinding(b, liveSet, slot).slotLive));
    if (slotLive.length === 1) {
      return { registered: true, scope: "slot", agent: rowToQuestAgent(byName.get(slotLive[0])!, principal, agent) };
    }
    if (slotLive.length > 1) return { registered: false, scope: "shared", agent: null };
    return { registered: false, scope: "slot", agent: null };
  }

  // Scope direct-name lookup to this principal so another device can never drain a bot's inbox by naming ?agent=<bot>.
  const direct = await sql`select to_jsonb(a) as aj from memory.agent a
    where a.owner_id = memory.owner_default() and a.name = ${agent}
      and (a.registered_by = ${principal} or a.registered_by is null
        or a.device_id = (select d.id from memory.device d where d.owner_id = a.owner_id and d.name = ${principal} limit 1))`;
  const bindings = await sql`select agent, agents, registered_session, slots from memory.agent_binding
    where owner_id = memory.owner_default() and principal = ${principal}
      and (memory.agent_name(client) = ${agent} or lower(client) = ${agent}
        or (${familyPrefix}::text <> '' and lower(client) like ${familyPrefix}))`;
  const candidates = uniqueStrings([
    ...direct.map((r) => String(r.aj.name)),
    ...bindings.flatMap((b) => bindingCandidateAgents(b)),
  ]);
  if (!candidates.length) return { registered: false, scope: "client", agent: null };
  const liveRows = await sql`select to_jsonb(a) as aj from memory.agent a
    where a.owner_id = memory.owner_default() and a.name = any(${candidates}::text[])`;
  const byName = new Map(liveRows.map((r) => [String(r.aj.name), r.aj as Record<string, any>]));
  const liveSet = new Set(byName.keys());

  const unslotted = new Set<string>();
  const allBound = new Set<string>();
  let sawShared = false;
  for (const b of bindings) {
    const res = resolveSlotBinding(b, liveSet, "");
    if (res.shared) sawShared = true;
    for (const n of res.slotLive) unslotted.add(n);
    for (const n of res.allLive) allBound.add(n);
  }
  // Only include direct name match if it isn't already bound exclusively under a non-empty slot.
  for (const r of direct) {
    const n = String(r.aj.name);
    if (liveSet.has(n) && (!allBound.has(n) || unslotted.has(n))) unslotted.add(n);
  }

  if (sawShared || unslotted.size > 1 || (unslotted.size === 0 && allBound.size >= 1)) {
    return { registered: false, scope: "shared", agent: null };
  }
  if (unslotted.size === 1) {
    const [only] = [...unslotted];
    return { registered: true, scope: "client", agent: rowToQuestAgent(byName.get(only)!, principal, agent) };
  }
  return { registered: false, scope: "client", agent: null };
}

/** Whether the agent a hook speaks for has registered (R78): unambiguously one registered agent for this slot/client. */
export async function registered(principal: string, agent: string, rawSlot?: string | null): Promise<boolean> {
  return (await registrationStatus(principal, agent, rawSlot)).registered;
}

/** What the agent a hook speaks for may read. A hook names its agent itself, so its grants go by the computer's credential, and it
 * owns no @author item of a registered agent: any program on the computer can ask for that agent's board. */
const hookScope = async (name: string, principal: string, agent: QuestAgent): Promise<AgentScope> => agent
  ? {
    name, context: agent.context ?? "both", computer: agent.computer ?? null, projects: agent.projects ?? [], agentType: agent.agentType ?? "other",
    strictProjects: Boolean(agent.strictProjects), sessionRepo: null, principal, ...await accessOf(sql, name, principal, false),
  }
  : await unregisteredScope(sql, name, principal);

export async function board(principal: string, agent: string, mode: "start" | "prompt", rawSlot?: string | null, bound?: string): Promise<string> {
  const parsed = parseSlot(rawSlot);
  if (parsed.invalid) return "";
  const slot = parsed.slot;
  const reg = await registrationStatus(principal, agent, slot, bound);
  // On a shared connection or an unregistered non-empty bot slot, never leak another bot's quests, ack its inbox, or advance board_seen.
  if (reg.scope === "shared" || ((slot !== "" || bound) && !reg.registered)) return "";
  const scope = reg.agent;
  const ctx = scope?.context ?? null;
  const seenKey = bound ? `bot:${bound}` : slot ? `${agent}:${slot}` : agent;
  await reopenExpired();
  const [seen] = await sql`select last_quest from memory.board_seen where principal = ${principal} and agent = ${seenKey}`;
  const after = mode === "prompt" ? Number(seen?.last_quest ?? 0) : 0;
  const who = { name: scope?.name ?? agent, family: scope?.family ?? agentName(agent) };
  const assignees = [...new Set([...claimants(who), agent])];
  const handed = scope ? (await accessOf(sql, who.name, principal)).handed : new Set<string>();
  const matcher = scope ? { ...scope, handed } : { name: who.name, family: who.family, principal };
  // Access groups: the board shows and counts only the quests and messages this agent can read.
  const reader = await hookScope(who.name, principal, scope);
  const rawQuests = await sql`select q.* from memory.quest q
    where q.state = 'open' and q.id > ${after} and (q.context = any(${contextsFor(ctx)}::text[]) or 'quest:' || q.id = any(${[...handed]}::text[])) and q.assignee = any(${assignees}::text[])
      ${andQuestReadersSql(sql, "q", reader)}
    order by array_position(array['urgent', 'high', 'normal', 'low'], q.priority), q.id desc limit 100`;
  const matchedQuests = rawQuests.filter((q) => questMatches(matcher, q, { checkAssignee: true }).ok);
  const quests = matchedQuests.slice(0, BOARD_LINES);
  // The mailboxes check_messages reads: the registered agent's own name, plus claude/codex only when its family is one of those.
  const boxes: string[] = scope
    ? [...new Set([scope.name ?? agent, ...(agent === "claude" || agent === "codex" ? [agent] : [])])]
    : [agent];
  const [{ n }] = await sql`select count(distinct d.message_id)::int as n from memory.message_delivery d
    join memory.message m on m.owner_id = d.owner_id and m.id = d.message_id
    where d.recipient = any(${boxes}::text[]) and d.acked_at is null and d.dropped_at is null and d.visible_after <= now()
      and m.expires_at > now() ${andMessageReadersSql(sql, reader)}`;
  // This agent's messages that were set aside for the person, on the start board only. A database the replies migration hasn't reached
  // has none, and the board goes on without them.
  const [{ h }] = mode === "start"
    ? await attempt((db) => db`select count(distinct d.message_id)::int as h from memory.message_delivery d
        join memory.message m on m.owner_id = d.owner_id and m.id = d.message_id
        where d.state = 'needs_human' and d.acked_at is null and d.dropped_at is null
          and (d.recipient = any(${boxes}::text[]) or m.sender = any(${boxes}::text[])) ${andMessageReadersSql(db, reader)}`).catch(() => [{ h: 0 }])
    : [{ h: 0 }];
  const M = Number(n), Q = matchedQuests.length, H = Number(h);
  const [{ top }] = await sql`select coalesce(max(id), 0) as top from memory.quest`;
  await sql`insert into memory.board_seen (principal, agent, last_quest) values (${principal}, ${seenKey}, ${top})
    on conflict (owner_id, principal, agent) do update set last_quest = greatest(memory.board_seen.last_quest, excluded.last_quest), seen_at = now()`;
  if (!M && !Q && !H) return "";
  const human = H ? [`- ${plural(H, "message")} ${H === 1 ? "waits" : "wait"} on the person: check_messages {needs_human: true} ` +
    "lists them, so you can ask."] : [];
  // Headers first, then items, messages before quests, and a last line for what didn't fit.
  const headers = (mode === "start" ? 1 : (M ? 1 : 0) + (Q ? 1 : 0)) + human.length;
  let slots = BOARD_LINES - headers, sm = M, sq = Q;
  if (M + Q > slots) {
    slots -= 1;
    sm = Math.min(M, Q ? slots - 1 : slots);
    sq = Math.min(Q, slots - sm);
  }
  const seenIds = new Set<string>();
  const msgs = (sm ? await claimMessages(boxes, sm, reader) : []).filter((r: Row) =>
    !seenIds.has(String(r.message_id)) && seenIds.add(String(r.message_id))
  );
  const more = M - msgs.length + Q - sq;
  const mLines = msgs.map((r: Row) => messageLine({ ...r, body: oneLine(r.body) }, r.message_id));
  const qLines = quests.slice(0, sq).map((q) =>
    `- quest #${q.id} [${q.priority}, ${q.context}] ${oneLine(q.title)} (from ${q.posted_by}${q.assignee !== "any" ? `, for ${q.assignee}` : ""}). ` +
    `Done when: ${clip(oneLine(q.done_when), 120)}`
  );
  const tail = more > 0 ? [`- and ${more} more: check_messages reads your messages, list_quests shows the board.`] : [];
  if (mode === "start") {
    return [`memory board: ${plural(M, "unread message")}, ${plural(Q, "open quest")} for you${ctx ? ` (${ctx})` : ""}. ` +
      `claim_quest takes a quest.${mLines.length ? " ack_messages closes a message you've handled." : ""}`, ...human, ...mLines, ...qLines, ...tail].join("\n") + "\n";
  }
  return [
    ...(mLines.length || M ? [INBOX_HEAD, ...mLines] : []),
    ...(Q ? ["New on memory's quest board (claim_quest takes one):", ...qLines] : []),
    ...tail,
  ].join("\n") + "\n";
}

/** The host serializes local delivery. This transaction serializes assignment across hosts. */
export async function dispatchQuest(who: Who, args: Record<string, unknown>) {
  if (!who.profile || !who.name.startsWith("paseo-")) throw new Refused("Register this Paseo agent first.");
  const action = s(args.action);
  if (!["peek", "claim", "ack", "renew"].includes(action)) throw new Refused("Unknown dispatch action.");
  const areas = Array.isArray(args.areas) ? args.areas.map(s).map(a => a.trim().toLowerCase()).filter(Boolean).slice(0, 32) : [];
  const passed = Array.isArray(args.passed) ? args.passed.map(Number).filter(Number.isSafeInteger).slice(-100) : [];
  await reopenExpired();
  const lock = (tx: Sql) => tx`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext(${who.name}))`;
  const claimsOf = (tx: Sql) => tx`select * from memory.quest where state = 'claimed' and claimed_by = ${who.name}
      and claimed_device = ${who.principal} order by (dispatch_id is not null) desc, id asc for no key update`;
  // The person took a quest away from this agent after it was claimed. It's told nothing of it, and the quest goes back on the
  // board for the agents that may still read it. Its own transaction, so no refusal below takes that back.
  await sql.begin(async (tx) => {
    await lock(tx);
    for (const q of (await claimsOf(tx)).filter((q) => !reads(who, q))) {
      await tx`update memory.quest set state = 'open', claimed_by = null, claimed_device = null, claimed_session = null, claimed_at = null,
        dispatch_id = null, dispatch_run = null, lease_until = null, updated_at = now() where id = ${q.id}`;
      await tx`insert into memory.quest_note (quest_id, author, kind, body) values (${q.id}, 'memory', 'reopen', 'Its claimer may no longer read it, so the quest is open again.')`;
    }
  });
  return await sql.begin(async tx => {
    await lock(tx);
    const mine = (await claimsOf(tx)).find((q) => reads(who, q) && q.claimed_at !== null);
    const describe = (q: Row) => JSON.stringify({ id: Number(q.id), title: q.title, brief: q.brief, done_when: q.done_when,
      priority: q.priority, assignment: q.state === "claimed" ? q.dispatch_id : null, run: q.state === "claimed" ? q.dispatch_run : null });
    if (action === "ack" || action === "renew") {
      if (!mine || !mine.dispatch_id || mine.dispatch_id !== args.assignment || mine.id.toString() !== String(args.id)) throw new Refused("Assignment lease lost.");
      const run = s(args.run);
      if (!/^r-[a-z0-9-]{8,64}$/.test(run) || (mine.dispatch_run && mine.dispatch_run !== run)) throw new Refused("Run does not match the assignment.");
      await tx`update memory.quest set dispatch_run = ${run}, lease_until = now() + interval '2 hours' where id = ${mine.id}`;
      return describe({ ...mine, dispatch_run: run });
    }
    if (mine) {
      if (mine.dispatch_id) return describe(mine);
      if (action === "peek") return "null";
      throw new Refused(`Finish or release claimed quest #${mine.id} before auto-dispatching another.`);
    }
    const rows = await tx`select *, xmin::text as revision from memory.quest where state = 'open'
      and (assignee = ${who.name} or tags && ${areas}::text[])
      and not (id = any(${passed}::bigint[]) and priority in ('normal','low'))
      order by array_position(array['urgent','high','normal','low'], priority), id`;
    const candidate = rows.find(q => reads(who, q) && mayClaim(q, who) && questMatches(whoToQuestAgent(who), q, { checkAssignee: true }).ok &&
      (handedTo(who, q) || canClose(whoToScope(who), q)));
    if (!candidate || action === "peek") return candidate ? describe(candidate) : "null";
    if (Number(candidate.id) !== questId(args.id)) throw new Refused("Offer changed. Refresh the board.");
    if (handedTo(who, candidate)) {
      await tx`select 1 from memory.quest where id = ${candidate.id} for no key update`;
      if (!await isHanded(tx, who.name, who.principal, `quest:${candidate.id}`)) throw new Refused("Offer changed. Refresh the board.");
    }
    const [claimed] = await tx`update memory.quest set state = 'claimed', claimed_by = ${who.name}, claimed_device = ${who.principal},
      started_at = null, started_from = null, claimed_session = ${who.session}, claimed_at = now(), lease_minutes = 120, lease_until = now() + interval '2 hours',
      updated_at = now(), dispatch_id = gen_random_uuid(), dispatch_run = null
      where id = ${candidate.id} and state = 'open' and xmin::text = ${candidate.revision} returning *`;
    if (!claimed) throw new Refused("Quest changed or was already claimed.");
    await tx`insert into memory.quest_note (quest_id, author, device, kind) values (${claimed.id}, ${who.name}, ${who.principal}, 'claim')`;
    return describe(claimed);
  });
}
