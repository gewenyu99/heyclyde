// What agents may not see of the owner's notes, and the one rule for taking words out of a text. A mask (amnestics) hides literal words
// from agents and leaves memory.entry as it is. A forgotten note and an erased one aren't there for agents at all. Live notes get this
// from the view memory.entry_agent_live, which every agent read goes through. This file has the same rules for what Postgres can't
// overlay: notes in cold batches, and files.
import { createHash } from "node:crypto";
import { type Row, type Sql, sql } from "./db.ts";

export const REPLACEMENT = "[redacted]";
export const MASK_FIELDS = ["title", "body", "evidence", "project_slug", "artifacts"] as const;
export type MaskField = typeof MASK_FIELDS[number];

const hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
/** How an erased note is named in redact_tombstone: by its id's hash, so the ledger names no note. */
export const idSha = (id: string) => hex(id);
/** How a file whose words were taken out is named there. */
export const fileSha = (sha: string) => hex(`blob:${sha}`);
/** memory.entry_content_sha256 in the migration. The two must agree. */
export const contentShaOf = (r: Row) => hex([r.title, r.body, r.evidence, r.project_slug].map((v) => v ?? "").join("\x1f"));

/** Where any of these literal strings occur in the text, as merged [start, end) ranges. The original text is matched once for every
 * span, so their order changes nothing. memory.mask_hits in the migration is the same rule, its end for a text cut short included. */
export function maskHits(text: string, spans: readonly string[]): [number, number][] {
  const found: [number, number][] = [];
  for (const s of spans) {
    if (!s) continue;
    for (let at = text.indexOf(s); at >= 0; at = text.indexOf(s, at + 1)) found.push([at, at + s.length]);
  }
  if (text.endsWith("…")) {
    const head = text.slice(0, -1);
    for (const s of spans) {
      for (let k = Math.min(s.length, text.length) - 1; k >= 2; k--) {
        if (head.endsWith(s.slice(0, k))) {
          found.push([head.length - k, head.length]);
          break;
        }
      }
    }
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const [from, to] of found) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

export function maskText(text: string, spans: readonly string[]): string {
  const hits = maskHits(text, spans);
  if (!hits.length) return text;
  let out = "", at = 0;
  for (const [from, to] of hits) {
    out += text.slice(at, from) + REPLACEMENT;
    at = to;
  }
  return out + text.slice(at);
}
export const maskOr = <T>(v: T, spans: readonly string[]): T => typeof v === "string" ? maskText(v, spans) as T : v;

/** The share of a text these spans cover, 0 to 1. */
export function coverage(text: string, spans: readonly string[]): number {
  return text.length ? maskHits(text, spans).reduce((n, [from, to]) => n + to - from, 0) / text.length : 0;
}

/** Every string in a JSON value, keys included, through `f`. */
export function deepMap(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => deepMap(x, f));
  if (v && typeof v === "object" && !(v instanceof Date) && !(v instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [f(k), deepMap(x, f)]));
  }
  return v;
}

/** Shows agents nothing they had cached of an owner's graph: every instance compares the epoch it kept (search.ts). */
export const bumpEpoch = (db: Sql) =>
  db`insert into memory.owner_cache_epoch (owner_id) values (memory.owner_default())
    on conflict (owner_id) do update set epoch = memory.owner_cache_epoch.epoch + 1, updated_at = now()`;

// ---------------------------------------------------------------- cold notes
type Cold = Row & { id: string };
export type ColdRules = {
  forgotten: Set<string>;
  /** Hashes of erased ids. */
  erased: Set<string>;
  masks: Map<string, { fields: string[]; spans: string[] }[]>;
  overlay: Map<string, Cold>;
};

/** The running owner's rules for notes in cold batches, or the named one's. One query. */
export async function coldRules(db: Sql = sql, owner: string | null = null): Promise<ColdRules> {
  const o = owner ? db`${owner}::uuid` : db`memory.owner_default()`;
  const [r] = await db`select
    (select coalesce(jsonb_agg(entry_id), '[]') from memory.forgotten_entry where owner_id = ${o} and restored_at is null) as forgotten,
    (select coalesce(jsonb_agg(id_sha256), '[]') from memory.redact_tombstone where owner_id = ${o} and mode = 'entry') as erased,
    (select coalesce(jsonb_agg(jsonb_build_object('id', entry_id, 'fields', fields, 'spans', spans) order by created_at, id), '[]')
      from memory.amnestic_mask where owner_id = ${o} and reverted_at is null) as masks,
    (select coalesce(jsonb_agg(scrubbed_record), '[]') from memory.cold_redact_overlay where owner_id = ${o}) as overlay`;
  const masks: ColdRules["masks"] = new Map();
  for (const m of r.masks) masks.set(m.id, [...(masks.get(m.id) ?? []), { fields: m.fields, spans: m.spans }]);
  return { forgotten: new Set(r.forgotten), erased: new Set(r.erased), masks, overlay: new Map(r.overlay.map((o: Cold) => [o.id, o])) };
}

const spansOn = (rules: ColdRules, id: string | null | undefined, field: MaskField) =>
  id ? (rules.masks.get(id) ?? []).filter((m) => m.fields.includes(field)).flatMap((m) => m.spans) : [];

/** Cold records as they are for good: scrubbed ones in place of what their batch still holds, and erased ones gone, from other notes'
 * links too. What the owner's export and a backup carry. */
export function settledRecords<T extends Cold>(records: T[], rules: ColdRules): T[] {
  if (!rules.overlay.size && !rules.erased.size) return records;
  const gone = (id: string | null | undefined) => Boolean(id) && rules.erased.size > 0 && rules.erased.has(idSha(id!));
  return records.filter((r) => !gone(r.id)).map((r) => without({ ...(rules.overlay.get(r.id) ?? r) } as T, gone));
}

/** A cold record that names none of the notes `gone` says are gone. */
export function without<T extends Cold>(r: T, gone: (id: string | null | undefined) => boolean): T {
  const links = (r.links ?? []) as { other: string }[];
  if (!gone(r.superseded_by) && !gone(r.project) && !links.some((l) => gone(l.other))) return r;
  const out: Row = { ...r, links: links.filter((l) => !gone(l.other)) };
  if (gone(r.superseded_by)) delete out.superseded_by;
  if (gone(r.project)) out.project = null;
  return out as T;
}

/** Cold records as agents see them: settled, then masked, with the forgotten ones left out. */
export function agentRecords<T extends Cold>(records: T[], rules: ColdRules): T[] {
  let out = settledRecords(records, rules);
  if (rules.forgotten.size) {
    const hidden = (id: string | null | undefined) => Boolean(id) && rules.forgotten.has(id!);
    out = out.filter((r) => !hidden(r.id)).map((r) => without(r, hidden));
  }
  if (!rules.masks.size) return out;
  return out.map((r) => {
    if (!rules.masks.has(r.id) && !(r.project && rules.masks.has(r.project))) return r;
    const evidence = maskOr(r.evidence, spansOn(rules, r.id, "evidence"));
    return {
      ...r,
      title: maskOr(r.title, spansOn(rules, r.id, "title")),
      body: maskOr(r.body, spansOn(rules, r.id, "body")),
      evidence,
      evidence_sha256: evidence === r.evidence ? r.evidence_sha256 : null,
      project_slug: maskOr(r.project_slug, [...spansOn(rules, r.id, "project_slug"), ...spansOn(rules, r.project, "project_slug")]),
      payload_sha256: null,
    };
  });
}

// ---------------------------------------------------------------- files
/** The files notes hold as agents see them, as a subquery: a masked copy under its own sha256 in place of the original, and none that
 * still waits to be masked. */
export const agentFiles = (db: Sql) => db`(select x.owner_id, x.entry_id, x.name, x.kind, coalesce(v.masked_sha256, x.sha256) as sha256,
    coalesce(v.media_type, b.media_type) as media_type, coalesce(v.masked_size, b.size) as size, v.entry_id is not null as masked
  from memory.entry_blob x join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256
  left join memory.entry_agent_blob v on v.owner_id = x.owner_id and v.entry_id = x.entry_id and v.name = x.name
  where v.stored is distinct from 'pending')`;

/** Of these files, the ones a mask covers, each with its masked copy, or null while that is being made. Agents can't read or cite a covered
 * file by its own sha256. */
export async function maskedCopies(db: Sql, shas: string[]): Promise<Map<string, Row | null>> {
  if (!shas.length) return new Map();
  const rows = await db`select original_sha256, masked_sha256 as sha256, masked_size as size, media_type, stored from memory.entry_agent_blob
    where owner_id = memory.owner_default() and original_sha256 = any(${shas}::text[]) order by entry_id, name`;
  const out = new Map<string, Row | null>();
  for (const { original_sha256, ...copy } of rows) if (!out.get(original_sha256)) out.set(original_sha256, copy.stored === "pending" ? null : copy);
  return out;
}
