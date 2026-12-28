// Access groups: what a group's selectors may name. Pure, so the server and the tests share one parser. access.ts matches them.
//
// A selector matches only what the server itself verified: the credential the request came in on, that credential's device row,
// or a role tag the owner put on it. What an agent says of itself (its name, type, harness, client name) names nobody.
export const GROUP_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const TAG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The readers value that lets only the writer read an item. Group names can't start with @, so it never names one. */
export const AUTHOR_ONLY = "@author";
export const MAX_MEMBERS = 50;
export const MAX_TAGS = 8;
export const MAX_ROLES = 16;
export const SELECTOR_KINDS = ["principal", "device", "role"] as const;

/** A credential as the server names one: a device name or oauth:<client id>. */
// deno-lint-ignore no-control-regex
export const PRINCIPAL_RE = /^[^\s\u0000-\u001f\u007f-\u009f]{1,190}$/;

/** A selector, checked, or the reason it isn't one. A principal keeps its case, since a client id can have any. */
export function parseSelector(raw: unknown): { selector: string } | { error: string } {
  const s = typeof raw === "string" ? raw.trim() : "";
  const i = s.indexOf(":");
  const kind = i > 0 ? s.slice(0, i).toLowerCase() : "", value = i > 0 ? s.slice(i + 1).trim() : "";
  // A computer can be named runtime too, so that word doesn't tell one credential from the other. device:<id> does.
  if (kind === "principal" && PRINCIPAL_RE.test(value) && value !== "runtime") return { selector: `principal:${value}` };
  if (kind === "device" && /^[1-9]\d{0,14}$/.test(value)) return { selector: `device:${value}` };
  if (kind === "role" && TAG_RE.test(value.toLowerCase())) return { selector: `role:${value.toLowerCase()}` };
  return {
    error: `${JSON.stringify(raw ?? null)} isn't a selector. Use principal:<computer name or oauth:client id>, device:<id> or role:<tag>. ` +
      "What an agent says of itself (its name, type or harness) can't be one.",
  };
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
