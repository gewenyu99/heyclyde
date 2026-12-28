// Access groups: which of the person's agents a group's selectors name. Pure, so the server and the tests share one matcher.
import { AGENT_TYPES } from "./permissions.ts";

export const GROUP_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const TAG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The readers value that lets only the writer read an item. Group names can't start with @, so it never names one. */
export const AUTHOR_ONLY = "@author";
export const MAX_MEMBERS = 50;
export const MAX_TAGS = 8;
export const SELECTOR_KINDS = ["agent", "type", "harness", "device", "prefix"] as const;

/** The caller a selector is matched against: its registered profile, or only its client name when it never registered. */
export type Member = {
  name: string;
  type?: string | null;
  harness?: string | null;
  deviceId?: number | null;
  registered: boolean;
};

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** A selector, lowercased and checked, or the reason it isn't one. */
export function parseSelector(raw: unknown): { selector: string } | { error: string } {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const i = s.indexOf(":");
  const kind = i > 0 ? s.slice(0, i) : "", value = i > 0 ? s.slice(i + 1).trim() : "";
  const bad = { error: `${JSON.stringify(raw)} isn't a selector. Use agent:<name>, type:<type>, harness:<harness>, device:<id> or prefix:<name start>.` };
  if (!value) return bad;
  if (kind === "agent" && NAME_RE.test(value)) return { selector: `agent:${value}` };
  if (kind === "prefix" && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(value)) return { selector: `prefix:${value}` };
  if (kind === "type") {
    return (AGENT_TYPES as readonly string[]).includes(value) ? { selector: `type:${value}` } : { error: `type must be one of ${AGENT_TYPES.join(", ")}.` };
  }
  if (kind === "harness" && value.length <= 64) return { selector: `harness:${value}` };
  if (kind === "device" && /^[1-9]\d{0,14}$/.test(value)) return { selector: `device:${value}` };
  return bad;
}

/** Members as stored: deduplicated selectors, or the errors. At most MAX_MEMBERS, at least one. */
export function parseMembers(raw: unknown): { members: string[]; errs: string[] } {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_MEMBERS) {
    return { members: [], errs: [`members must be a list of 1 to ${MAX_MEMBERS} selectors.`] };
  }
  const members: string[] = [], errs: string[] = [];
  for (const r of raw) {
    const p = parseSelector(r);
    if ("error" in p) errs.push(p.error);
    else if (!members.includes(p.selector)) members.push(p.selector);
  }
  return { members, errs };
}

/** Whether one selector names this caller. An unregistered caller has only its client name, so only agent: and prefix: can. */
export function selectorMatches(selector: string, m: Member): boolean {
  const i = selector.indexOf(":");
  const kind = selector.slice(0, i), value = selector.slice(i + 1);
  const name = m.name.toLowerCase();
  if (kind === "agent") return name === value;
  if (kind === "prefix") return name.startsWith(value);
  if (!m.registered) return false;
  if (kind === "type") return (m.type ?? "other").toLowerCase() === value;
  if (kind === "harness") return Boolean(m.harness) && m.harness!.trim().toLowerCase() === value;
  if (kind === "device") return m.deviceId !== null && m.deviceId !== undefined && String(m.deviceId) === value;
  return false;
}

/** Whether any of a group's selectors names this caller. */
export const inGroup = (members: unknown, m: Member) =>
  Array.isArray(members) && members.some((s) => typeof s === "string" && selectorMatches(s, m));
