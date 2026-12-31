// Pure permission, realm, project, computer, and category filtering engine.

export const AGENT_CONTEXTS = ["work", "home", "hobby", "personal", "both"] as const;
export const ENTRY_CONTEXTS = ["general", "work", "home", "hobby", "personal"] as const;
export const TRANSFERABILITIES = ["general", "context", "project", "computer"] as const;
export const AGENT_TYPES = ["coding", "exploration", "research", "review", "ops", "assistant", "other"] as const;

export const CATEGORY_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9._/-]{0,99}$/;
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;

export type AgentScope = {
  name: string;
  context: string;
  computer: string | null;
  projects: string[];
  agentType: string;
  strictProjects: boolean;
  sessionRepo?: string | null;
  principal?: string | null;
  /** Access groups: the ids of the groups this caller is in, and the restricted entries a grant opens to it. Absent means none:
   * a scope reads restricted items only through these. The owner's console has no scope and reads everything. */
  groupIds?: string[];
  granted?: Set<string>;
  handed?: Set<string>;
  ownGrants?: Set<string>;
  /** The owner shut this credential out of everything restricted, its own items included. */
  quarantined?: boolean;
  /** Its name is one another chat on this credential could go by just as well: it gave none, or it gave a registered agent's
   * without being it. No @author item is its own. */
  anonymous?: boolean;
  /** Explicit realm intersection ceiling (e.g. empty Set for disjoint sharing bots). When defined, overrides allowedRealms(context). */
  allowedRealmsOverride?: Set<string> | null;
  /** Blocks all computer-scoped items (checked before falling back to principal). */
  blockComputer?: boolean;
  /** Prevents agentProjectsOf from falling back to sessionRepo when declared projects are empty. */
  blockSessionRepo?: boolean;
  /** Disables provenance/poster name+principal fallback for @author entries and quests (shared unregistered callers). */
  noAuthorMatch?: boolean;
  /** True when an unregistered caller is operating on a shared connection. */
  sharedUnregistered?: boolean;
} | null;

export type EntryMeta = {
  id?: string | null;
  readers?: string | null;
  /** The group a restricted item names, by id. A quest or message carries it, and a cold record archived before grants. */
  readers_group?: string | null;
  /** A cold record's provenance object. A live row's is a rendered line and never counts here. */
  provenance?: unknown;
  category?: string | null;
  context?: string | null;
  transferability?: string | null;
  project_slug?: string | null;
  computer?: string | null;
  pattern?: string | null;
  scope?: string | null;
};

export type EntryFilter = {
  category?: string | null;
  context?: string | null;
  project?: string | null;
  transferability?: string | null;
};

export type QuestMeta = {
  id?: unknown;
  readers?: string | null;
  readers_group?: string | null;
  posted_by?: string | null;
  posted_device?: string | null;
  context?: string | null;
  project?: string | null;
  computer?: string | null;
  agent_type?: string | null;
};

export function normalizeProjectSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(CONTROL, "").trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  if (!s || s.includes("..") || s.includes("//") || !PROJECT_SLUG_RE.test(s)) return null;
  return s;
}

export function normalizeComputer(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(CONTROL, " ").trim();
  if (!s || s.length > 64) return null;
  return s;
}

/** 'home' and 'personal' share one equivalence realm; 'work' and 'hobby' are distinct. */
export function canonicalRealm(ctx: string | null | undefined): string {
  const c = (ctx ?? "general").trim().toLowerCase();
  return c === "personal" ? "home" : c;
}

/** Set of entry/quest context values permitted for an agent context, or null when unrestricted ('both' / null). */
export function allowedRealms(ctx: string | null | undefined): Set<string> | null {
  const c = (ctx ?? "both").trim().toLowerCase();
  if (!c || c === "both") return null;
  if (c === "home" || c === "personal") return new Set(["home", "personal"]);
  return new Set([c]);
}

/** Effective permitted realms for a scope, honoring explicit allowedRealmsOverride (including empty Set). */
export function effectiveAllowedRealms(
  agent: { context?: string | null; allowedRealmsOverride?: Set<string> | null } | null | undefined,
): Set<string> | null {
  if (!agent) return null;
  if (agent.allowedRealmsOverride !== undefined) return agent.allowedRealmsOverride;
  return allowedRealms(agent.context);
}

/** Symmetric match for project slugs: exact lowercase match, or short slug matching 'owner/repo' basename.
 * Two distinct 'owner/repo' paths with different owners never collide. */
export function projectMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? "").trim().toLowerCase();
  const y = (b ?? "").trim().toLowerCase();
  if (!x || !y) return false;
  if (x === y) return true;
  const xHasSlash = x.includes("/");
  const yHasSlash = y.includes("/");
  if (xHasSlash && !yHasSlash) return x.split("/").pop() === y;
  if (yHasSlash && !xHasSlash) return y.split("/").pop() === x;
  return false;
}

export function agentProjectsOf(agent: AgentScope): string[] {
  if (!agent) return [];
  const declared = (agent.projects ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean);
  const useSessionRepo = !agent.blockSessionRepo && !(agent.strictProjects && declared.length > 0);
  const repos = useSessionRepo && agent.sessionRepo ? [...declared, agent.sessionRepo.trim().toLowerCase()] : declared;
  return [...new Set(repos.filter(Boolean))];
}

export const withoutHandoffs = (agent: AgentScope): AgentScope =>
  agent && { ...agent, granted: agent.ownGrants ?? agent.granted, handed: undefined };

const inItsGroup = (agent: { groupIds?: string[] }, item: { readers_group?: string | null }) =>
  Boolean(item.readers_group) && Boolean(agent.groupIds?.includes(String(item.readers_group)));

/** The access-group rule for an entry: open (readers null), or a grant opens it to the caller. Writing a note is no grant,
 * except on one whose readers is @author. Every query whose rows reach this must select id and readers: a row without readers
 * reads as open, like a cold record archived before groups. */
export function entryReadable(agent: AgentScope, entry: EntryMeta): boolean {
  if (!agent || entry.readers === null || entry.readers === undefined) return true;
  if (agent.quarantined) return false;
  if (entry.id && agent.granted?.has(String(entry.id))) return true;
  if (entry.readers !== "@author") return inItsGroup(agent, entry);
  if (agent.noAuthorMatch) return false;
  const p = entry.provenance as { agent?: string | null; device?: string | null } | null | undefined;
  return !agent.anonymous && typeof p === "object" && p !== null && p.agent === agent.name && Boolean(p.device) && p.device === agent.principal;
}

/** The access-group rule for a quest: open, or the caller is in the group it names, or posted it when it's @author. Every query
 * whose rows reach this must select readers, readers_group, posted_by and posted_device. */
export function questReadable(
  agent: { name: string; principal?: string | null; groupIds?: string[]; handed?: Set<string>; quarantined?: boolean; anonymous?: boolean; noAuthorMatch?: boolean } | null,
  quest: QuestMeta,
): boolean {
  if (!agent || quest.readers === null || quest.readers === undefined) return true;
  if (agent.quarantined) return false;
  if (agent.handed?.has(`quest:${quest.id}`)) return true;
  if (quest.readers !== "@author") return inItsGroup(agent, quest);
  return !agent.anonymous && !agent.noAuthorMatch && quest.posted_by === agent.name && Boolean(quest.posted_device) && quest.posted_device === agent.principal;
}

/** Whether an agent may read an entry under optional explicit recall filters.
 * Explicit filters never bypass hard realm, strict_projects, or computer ceilings, nor the readers rule. */
export function canReadEntry(agent: AgentScope, entry: EntryMeta, explicitFilter?: EntryFilter): boolean {
  if (!entryReadable(agent, entry)) return false;
  // 1. Explicit filters (narrowing only).
  if (explicitFilter) {
    const fc = explicitFilter.category?.trim().toLowerCase();
    if (fc) {
      const ec = (entry.category ?? "general").trim().toLowerCase();
      const ep = (entry.pattern ?? "").trim().toLowerCase();
      if (ec !== fc && ep !== fc) return false;
    }
    const fctx = explicitFilter.context?.trim().toLowerCase();
    if (fctx && fctx !== "all") {
      const ec = (entry.context ?? "general").trim().toLowerCase();
      if (canonicalRealm(ec) !== canonicalRealm(fctx)) return false;
    }
    const fproj = explicitFilter.project?.trim().toLowerCase();
    if (fproj) {
      if (!entry.project_slug || !projectMatches(entry.project_slug, fproj)) return false;
    }
    const ftr = explicitFilter.transferability?.trim().toLowerCase();
    if (ftr) {
      if ((entry.transferability ?? "general").trim().toLowerCase() !== ftr) return false;
    }
  }

  if (entry.id && agent?.handed?.has(String(entry.id))) return true;

  const t = (entry.transferability ?? "general").trim().toLowerCase();
  const ec = (entry.context ?? "general").trim().toLowerCase();

  // 2. Hard realm ceiling (transferability === 'general' is universally readable; non-general binds to realm).
  if (t !== "general" && ec !== "general" && agent) {
    const realms = effectiveAllowedRealms(agent);
    if (realms !== null && !realms.has(ec)) return false;
  }

  // 3. Project labels are advisory context by default; only strict_projects enforces a project read wall.
  if (t === "project" && agent) {
    if (!entry.project_slug) return false;
    if (agent.strictProjects) {
      const mine = agentProjectsOf(agent);
      if (!mine.some((ap) => projectMatches(ap, entry.project_slug))) return false;
    }
  }

  // 4. Computer isolation (fail closed if computer-transferable entry lacks computer or caller is computer-blocked).
  if (t === "computer" && agent) {
    if (!entry.computer || agent.blockComputer) return false;
    const myComp = (agent.computer ?? agent.principal)?.trim().toLowerCase();
    if (!myComp || entry.computer.trim().toLowerCase() !== myComp) return false;
  }

  return true;
}

export function accessDeniedReason(agent: AgentScope, entry: EntryMeta): string {
  const ec = entry.context ?? "general";
  const t = entry.transferability ?? "general";
  const who = agent?.name ?? "this agent";
  const fix = agent && entry.id && !agent.anonymous && !agent.sharedUnregistered
    ? ` An agent that reads it can hand it over: post_message {to: "${who}", about: "${entry.id}", body}.` : "";
  if (t === "project" && entry.project_slug) {
    return `Access denied: entry belongs to project ${entry.project_slug} (${ec}) and is outside ${who}'s permissions.${fix}`;
  }
  if (t === "computer" && entry.computer) {
    return `Access denied: entry belongs to computer ${entry.computer} (${ec}) and is outside ${who}'s permissions.${fix}`;
  }
  return `Access denied: entry belongs to ${ec} (${t}) and is outside ${who}'s permissions.${fix}`;
}

/** Whether a registered agent matches a scoped broadcast to 'all'. */
export function messageAgentMatches(
  agent: { name: string; context: string; projects: string[] },
  targetContext?: string | null,
  targetProject?: string | null,
): boolean {
  const tc = targetContext?.trim().toLowerCase();
  if (tc && tc !== "both" && tc !== "all") {
    const realms = allowedRealms(agent.context);
    if (realms !== null && !realms.has(tc)) return false;
  }
  const tp = targetProject?.trim().toLowerCase();
  if (tp) {
    if (!agent.projects?.some((p) => projectMatches(p, tp))) return false;
  }
  return true;
}

export function hasFilter(filter?: EntryFilter): boolean {
  if (!filter) return false;
  return Boolean(
    filter.category?.trim() ||
      (filter.context?.trim() && filter.context.trim().toLowerCase() !== "all") ||
      filter.project?.trim() ||
      filter.transferability?.trim(),
  );
}
