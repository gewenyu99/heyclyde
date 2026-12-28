// Pure shared-connection slot & binding resolution + strict intersection ceiling helpers.
// Shared across mcp.ts, quests.ts, and service.ts so all routes agree on slot syntax and shared-binding rules.
import { type AgentScope, allowedRealms, projectMatches } from "./permissions.ts";

/** Non-registerable name used when an unregistered caller operates on a shared connection.
 * Parentheses guarantee it can never collide with any registered AGENT_NAME (/^[a-z0-9][a-z0-9-]{1,39}$/). */
export const SHARED_UNREGISTERED_NAME = "(unregistered)";

/** Stored in memory.mcp_client.slot when initialize received a malformed non-empty X-Clyde-Slot header. */
export const INVALID_SLOT_MARKER = "__invalid__";

/** Valid opaque slot identifier (header X-Clyde-Slot or query ?slot=). Empty string means un-slotted. */
export const SLOT_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;

export function parseSlot(raw: unknown): { slot: string; invalid: boolean } {
  if (raw === null || raw === undefined) return { slot: "", invalid: false };
  if (typeof raw !== "string") return { slot: "", invalid: true };
  const s = raw.trim().toLowerCase();
  if (!s) return { slot: "", invalid: false };
  if (s === INVALID_SLOT_MARKER || !SLOT_RE.test(s)) return { slot: "", invalid: true };
  return { slot: s, invalid: false };
}

export function normalizeSlot(raw: unknown): string {
  const parsed = parseSlot(raw);
  return parsed.invalid ? "" : parsed.slot;
}

export type SlotEntry = { agents: string[]; session: string | null };
export type SlotMap = Record<string, SlotEntry>;

export type BindingRow = {
  agent?: string | null;
  agents?: string[] | null;
  registered_session?: string | null;
  slots?: unknown;
};

export function uniqueStrings(items: Iterable<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (typeof raw !== "string" || !raw) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

/** All candidate agent names mentioned anywhere on a binding row (unioning agents[] and FK agent for rollback safety). */
export function bindingCandidateAgents(row: BindingRow): string[] {
  const names: string[] = [];
  if (Array.isArray(row.agents)) names.push(...row.agents);
  if (row.agent) names.push(row.agent);
  if (row.slots && typeof row.slots === "object" && !Array.isArray(row.slots)) {
    for (const v of Object.values(row.slots as Record<string, unknown>)) {
      if (v && typeof v === "object" && Array.isArray((v as { agents?: unknown }).agents)) {
        for (const a of (v as { agents: unknown[] }).agents) {
          if (typeof a === "string" && a) names.push(a);
        }
      }
    }
  }
  return uniqueStrings(names);
}

/** Materializes a binding row's slots map filtered to `liveSet`, preserving legacy rows (`slots = {}`) in `slots[""]`
 * and capturing any live agents added during rollback by the old Edge Function. */
export function materializeSlots(row: BindingRow, liveSet: Set<string>): SlotMap {
  const out: SlotMap = {};
  const rawSlots = row.slots && typeof row.slots === "object" && !Array.isArray(row.slots)
    ? row.slots as Record<string, unknown>
    : {};
  const rawKeys = Object.keys(rawSlots);

  if (rawKeys.length === 0) {
    const legacy = uniqueStrings([...(Array.isArray(row.agents) ? row.agents : []), row.agent]).filter((n) => liveSet.has(n));
    if (legacy.length) {
      out[""] = {
        agents: legacy,
        session: legacy.length === 1 && typeof row.registered_session === "string" ? row.registered_session : null,
      };
    }
    return out;
  }

  const placed = new Set<string>();
  for (const [key, val] of Object.entries(rawSlots)) {
    const normKey = key === "" ? "" : normalizeSlot(key);
    if (key !== "" && !normKey) continue;
    if (!val || typeof val !== "object") continue;
    const rawAgents = Array.isArray((val as { agents?: unknown }).agents) ? (val as { agents: unknown[] }).agents : [];
    const live = uniqueStrings(rawAgents.filter((x): x is string => typeof x === "string" && liveSet.has(x)));
    if (!live.length) continue;
    for (const a of live) placed.add(a);
    const rawSess = (val as { session?: unknown }).session;
    const prev = out[normKey];
    if (prev) {
      const merged = uniqueStrings([...prev.agents, ...live]);
      out[normKey] = { agents: merged, session: merged.length === 1 ? (prev.session ?? (typeof rawSess === "string" ? rawSess : null)) : null };
    } else {
      out[normKey] = { agents: live, session: live.length === 1 && typeof rawSess === "string" ? rawSess : null };
    }
  }

  // Any live agent recorded in agents[] or agent (e.g. written during rollback to the old Edge Function)
  // that isn't placed in any slot goes into slots[""] so roll-forward fails safe to shared.
  const extras = uniqueStrings([...(Array.isArray(row.agents) ? row.agents : []), row.agent]).filter((n) => liveSet.has(n) && !placed.has(n));
  if (extras.length) {
    const existing = out[""]?.agents ?? [];
    const merged = uniqueStrings([...existing, ...extras]);
    out[""] = { agents: merged, session: null };
  }

  return out;
}

/** Resolves which single agent (if any) a target slot on a binding row uniquely names, and whether the binding is shared. */
export function resolveSlotBinding(
  row: BindingRow | null | undefined,
  liveSet: Set<string>,
  targetSlot: string,
  slotInvalid = false,
): { agent: string | null; shared: boolean; allLive: string[]; slotLive: string[]; slotMap: SlotMap } {
  if (!row) return { agent: null, shared: false, allLive: [], slotLive: [], slotMap: {} };
  const slotMap = materializeSlots(row, liveSet);
  const allLive = uniqueStrings([
    ...Object.values(slotMap).flatMap((e) => e.agents),
    ...(Array.isArray(row.agents) ? row.agents : []),
    row.agent,
  ]).filter((n) => liveSet.has(n));
  if (slotInvalid) {
    return { agent: null, shared: allLive.length >= 1, allLive, slotLive: [], slotMap };
  }
  const slotLive = slotMap[targetSlot]?.agents ?? [];
  if (slotLive.length === 1) {
    return { agent: slotLive[0], shared: false, allLive, slotLive, slotMap };
  }
  return { agent: null, shared: allLive.length >= 1, allLive, slotLive, slotMap };
}

export type CeilingProfile = {
  context: string;
  computer: string | null;
  projects: string[];
  strict_projects: boolean;
};

/** Computes the strict intersection read ceiling over a set of sharing profiles.
 * Order-independent across mixed bare/qualified project slugs (never widens past any strict profile's wall).
 * `opts` carries what the owner's answers open to the credential itself (accessOf): its groups, its grants and its quarantine. An
 * access group names credentials, so every bot on the connection has the same ones. Left out, nothing restricted is open. Its name is
 * no one's, so it is anonymous and matches no @author item. */
export function sharedUnregisteredScope(
  principal: string,
  profiles: CeilingProfile[],
  opts?: {
    name?: string; groupIds?: string[]; granted?: Set<string>; quarantined?: boolean; anonymous?: boolean;
    noAuthorMatch?: boolean; sharedUnregistered?: boolean;
  },
): AgentScope {
  let realms: Set<string> | null = null;
  for (const p of profiles) {
    const r = allowedRealms(p.context);
    if (r === null) continue;
    if (realms === null) {
      realms = new Set(r);
    } else {
      const next = new Set<string>();
      for (const x of realms) if (r.has(x)) next.add(x);
      realms = next;
    }
  }

  const strictOnes = profiles.filter((p) => p.strict_projects);
  const strictProjects = strictOnes.length > 0;
  let projects: string[] = [];
  if (strictProjects) {
    const lists = strictOnes.map((p) => uniqueStrings((p.projects ?? []).map((x) => x.trim().toLowerCase())));
    if (lists.every((l) => l.length > 0)) {
      const allSlugs = uniqueStrings(lists.flat());
      const qualifiedBasenames = new Set(
        allSlugs.filter((s) => s.includes("/")).map((s) => s.split("/").pop()!),
      );
      const common: string[] = [];
      // Qualified owner/repo slugs survive iff every strict profile matches that exact owner/repo.
      for (const q of allSlugs) {
        if (!q.includes("/")) continue;
        if (lists.every((l) => l.some((op) => projectMatches(op, q)))) {
          common.push(q);
        }
      }
      // Bare repo slugs survive iff no strict profile restricts that basename to a qualified owner/repo
      // and every strict profile matches that bare slug.
      for (const b of allSlugs) {
        if (b.includes("/") || qualifiedBasenames.has(b)) continue;
        if (lists.every((l) => l.some((op) => projectMatches(op, b)))) {
          common.push(b);
        }
      }
      projects = uniqueStrings(common);
    }
  }

  const computers = uniqueStrings(profiles.map((p) => (p.computer ?? principal)?.trim().toLowerCase() ?? ""));
  const commonComputer = computers.length === 1 ? computers[0] : null;

  return {
    name: opts?.name ?? SHARED_UNREGISTERED_NAME,
    context: "both",
    allowedRealmsOverride: realms,
    computer: commonComputer,
    blockComputer: commonComputer === null,
    projects,
    agentType: "other",
    strictProjects,
    sessionRepo: null,
    blockSessionRepo: true,
    principal,
    groupIds: opts?.groupIds ?? [],
    granted: opts?.granted ?? new Set(),
    quarantined: opts?.quarantined ?? false,
    anonymous: opts?.anonymous ?? true,
    noAuthorMatch: opts?.noAuthorMatch ?? true,
    sharedUnregistered: opts?.sharedUnregistered ?? true,
  };
}
