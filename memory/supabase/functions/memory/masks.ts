// What agents may not see of the owner's notes, and the one rule for taking words out of a text. A mask (amnestics) hides literal words
// from agents and leaves memory.entry as it is. A forgotten note and an erased one aren't there for agents at all. Live notes get this
// from the view memory.entry_agent_live, which every agent read goes through. This file has the same rules for what Postgres can't
// overlay: notes in cold batches, and files.
import { createHash } from "node:crypto";
import { type Row, type Sql, sql } from "./db.ts";

export const REPLACEMENT = "[redacted]";
export const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export const MASK_FIELDS = ["title", "body", "evidence", "project_slug", "artifacts"] as const;
export type MaskField = typeof MASK_FIELDS[number];

const hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
/** How an erased note is named in redact_tombstone: by its id's hash, so the ledger names no note. */
export const idSha = (id: string) => hex(id);
/** How a file whose words were taken out is named there. */
export const fileSha = (sha: string) => hex(`blob:${sha}`);
/** A file only quests may not have again: it quoted an erased note, and another note still holds it. */
export const questFileSha = (sha: string) => hex(`quest_file:${sha}`);
export const messageFileSha = (sha: string) => hex(`message_file:${sha}`);
/** A file's name on one note or quest that a redact changed. */
export const nameSha = (kind: "entry" | "quest" | "message", holder: string, name: string) => hex(`name:${kind}:${holder}:${name}`);
/** A source as it read before a redact took words out of it, or the note it was of. */
export const sourceSha = (s: Row) => hex(JSON.stringify(["source", s.id, s.title ?? null, s.uri ?? null]));
/** One owner's tombstones as one hash, so a restore can tell whether a backup had every one of them. */
export const ledgerSha = (rows: Row[]) => hex(rows.map((r) => `${r.mode}:${r.id_sha256}:${new Date(r.created_at).getTime()}`).sort().join());
/** memory.entry_content_sha256 in the migration. The two must agree. */
export const contentShaOf = (r: Row) => hex([r.title, r.body, r.evidence, r.project_slug].map((v) => v ?? "").join("\x1f"));

export type Range = [number, number];
/** Where any of these literal strings occur in the text, as merged [start, end) ranges. A match that runs into `hidden` counts for nothing.
 * memory.mask_hits in the migration is the same rule, its end for a text cut short included. */
export function maskHits(text: string, spans: readonly string[], hidden: readonly Range[] = []): Range[] {
  const found: Range[] = [];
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
  return joined(clear(found, hidden));
}

export function survivingMasks(spans: string[], words: string[], texts: string[], unread: boolean, transform: (span: string) => string[]): string[] {
  const next = new Set<string>();
  for (const span of spans) {
    for (const candidate of [span, ...transform(span)]) {
      const inRead = texts.some((text) => text.includes(candidate) ||
        (text.endsWith("…") && maskHits(text.slice(-candidate.length), [candidate]).length > 0));
      if (inRead || (unread && !words.some((word) => candidate.includes(word)))) next.add(candidate);
    }
  }
  return [...next];
}

export const joined = (found: readonly Range[]): Range[] => {
  const out: Range[] = [];
  for (const [from, to] of [...found].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
};
/** The ranges that touch none of `hidden`, which is sorted and apart. */
const clear = (found: Range[], hidden: readonly Range[]) => {
  if (!hidden.length) return found;
  return found.filter(([from, to]) => {
    let lo = 0, hi = hidden.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (hidden[mid][1] <= from) lo = mid + 1;
      else hi = mid;
    }
    return lo === hidden.length || hidden[lo][0] >= to;
  });
};

export const put = (text: string, hits: readonly Range[]) => {
  if (!hits.length) return text;
  let out = "", at = 0;
  for (const [from, to] of hits) {
    out += text.slice(at, from) + REPLACEMENT;
    at = to;
  }
  return out + text.slice(at);
};
export const maskText = (text: string, spans: readonly string[]): string => put(text, maskHits(text, spans));

/** The most of one field, or of one file, that agents' masks may take it to. */
export const MAX_COVERED = 0.35;
/** What one call masked. `all` is the owner's, `by` the sign-in it came from. memory.active_masks gives a note's, oldest first. */
export type Layer = { spans: string[]; all: boolean; by?: string; admitted?: boolean };
const size = (hits: readonly Range[]) => hits.reduce((n, [from, to]) => n + to - from, 0);

/** What these masks hide, oldest first. An agent's mask only takes what the ones before it left to see: matched against the raw text, a
 * string that runs into a hidden word would move that word's edge, and agents could spell the word out guess by guess. The owner's take
 * every match. With `capped`, an agent's mask that would hide too much of the text is passed over. memory.mask_layers is the same rule.
 *
 * `part` is how much the last layer takes: of what its sign-in could read, the share it hides now and hid before. What anyone else hid counts
 * for nothing in it, since a limit that moved with the length of a hidden word would give that length away. */
function hiddenBy(text: string, layers: readonly Layer[], capped = false, accepted?: Set<Layer>): { hits: Range[]; part: number } {
  let hits: Range[] = [], part = 0;
  const hid = new Map<string, number>();
  for (const l of layers) {
    part = 0;
    const more = maskHits(text, l.spans, l.all ? [] : hits);
    if (!more.length) continue;
    const next = joined([...hits, ...more]), by = l.all ? "owner" : `agent:${l.by ?? ""}`, before = hid.get(by) ?? 0, mine = before + size(next) - size(hits);
    part = mine / (text.length - size(hits) + before);
    if (capped && !l.admitted && !l.all && part > MAX_COVERED) continue;
    accepted?.add(l);
    hits = next;
    hid.set(by, mine);
  }
  return { hits, part };
}
export type FileLayer = Layer & { ids: string[] };

export function admittedLayers(text: string, layers: FileLayer[], previous: string[]) {
  const known = new Set(previous);
  const agents = layers.filter((l) => !l.all).map((l) => ({ ...l, admitted: l.ids.every((id) => known.has(id)) }));
  const accepted = new Set<Layer>();
  hiddenBy(text, agents, true, accepted);
  const ids = agents.filter((l) => accepted.has(l) || l.admitted).flatMap((l) => l.ids);
  const active = new Set(ids);
  return { ids, layers: layers.filter((l) => l.all || l.ids.every((id) => active.has(id))) };
}

export const maskLayers = (text: string, layers: readonly Layer[], capped = false): string => put(text, hiddenBy(text, layers, capped).hits);
const layersOr = <T>(v: T, layers: readonly Layer[]): T => typeof v === "string" && layers.length ? maskLayers(v, layers) as T : v;

/** The share of what its sign-in could read of a text that the last of these masks takes it to, 0 to 1. */
export const coverage = (text: string, layers: readonly Layer[]): number => hiddenBy(text, layers).part;

/** Holds every one of these notes against another mask, forget or redact, against a change of who reads it, and against a write of a note in
 * one of them, to the end of the transaction. Rows come first, quests before notes, all in id order, and these locks after them, in one order
 * too. Everything that takes several goes by that, so no two wait for each other (chain in cleanup.ts, apply in access-owner.ts). */
export async function lockNotes(db: Sql, ids: string[]) {
  for (const id of [...ids].sort()) await db`select pg_advisory_xact_lock(memory.entry_lock_key(memory.owner_default(), ${id}))`;
}
/** The rows for that: the quests that name one of these notes, the notes, and the notes in them. Gives the notes' rows. */
export async function lockRows(db: Sql, ids: string[]): Promise<Row[]> {
  await db`select 1 from memory.quest where owner_id = memory.owner_default() and (history_entry = any(${ids}::text[]) or result_entry = any(${ids}::text[])) order by id for update`;
  return await db`select * from memory.entry where owner_id = memory.owner_default() and (id = any(${ids}::text[]) or project = any(${ids}::text[])) order by id for update`;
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
  /** Active masks by note, oldest first. */
  masks: Map<string, { fields: string[]; spans: string[]; all: boolean; by?: string; at: string }[]>;
  overlay: Map<string, Cold>;
  /** The batches each scrubbed copy stands in for: the ones there were at its confirm. A note archived since is newer, and has no words left. */
  overlayIn?: Map<string, Set<string>>;
};

const batchOf = new WeakMap<object, string>();
/** Notes which batch a cold record was read from. */
export const inBatch = <T extends object>(r: T, sha: string | undefined): T => {
  if (sha) batchOf.set(r, sha);
  return r;
};

/** The running owner's rules for notes in cold batches, or the named one's. One query. */
export async function coldRules(db: Sql = sql, owner: string | null = null): Promise<ColdRules> {
  const o = owner ? db`${owner}::uuid` : db`memory.owner_default()`;
  const [r] = await db`select
    (select coalesce(jsonb_agg(entry_id), '[]') from memory.forgotten_entry where owner_id = ${o} and restored_at is null) as forgotten,
    (select coalesce(jsonb_agg(id_sha256), '[]') from memory.redact_tombstone where owner_id = ${o} and mode = 'entry') as erased,
    (select coalesce(jsonb_agg(jsonb_build_object('id', entry_id, 'fields', fields, 'spans', spans, 'all', applied_by = 'owner',
        'by', split_part(applied_by, '|', 1), 'at', created_at)
        order by created_at, applied_by = 'owner', id), '[]')
      from memory.amnestic_mask where owner_id = ${o} and reverted_at is null) as masks,
    (select coalesce(jsonb_agg(jsonb_build_object('record', scrubbed_record, 'batches', batches)), '[]') from memory.cold_redact_overlay where owner_id = ${o}) as overlay`;
  const masks: ColdRules["masks"] = new Map();
  for (const m of r.masks) masks.set(m.id, [...(masks.get(m.id) ?? []), { fields: m.fields, spans: m.spans, all: m.all, by: m.by, at: m.at }]);
  return {
    forgotten: new Set(r.forgotten), erased: new Set(r.erased), masks, overlay: new Map(r.overlay.map((o: Row) => [o.record.id, o.record])),
    overlayIn: new Map(r.overlay.filter((o: Row) => o.batches.length).map((o: Row) => [o.record.id, new Set(o.batches)])),
  };
}

/** A note's active masks on one field, as memory.active_masks gives them. */
export function layersOn(rules: ColdRules, id: string | null | undefined, field: MaskField): Layer[] {
  const out: (Layer & { at: string })[] = [];
  for (const m of id ? rules.masks.get(id) ?? [] : []) {
    if (!m.fields.includes(field)) continue;
    const last = out[out.length - 1];
    if (last && last.at === m.at && last.all === m.all && last.by === m.by) last.spans.push(...m.spans);
    else out.push({ spans: [...m.spans], all: m.all, by: m.by, at: m.at });
  }
  return out;
}

/** Cold records as they are for good: scrubbed ones in place of what their batch still holds, and erased ones gone, from other notes'
 * links too. What the owner's export and a backup carry. */
export function settledRecords<T extends Cold>(records: T[], rules: ColdRules): T[] {
  if (!rules.overlay.size && !rules.erased.size) return records;
  const gone = (id: string | null | undefined) => Boolean(id) && rules.erased.size > 0 && rules.erased.has(idSha(id!));
  const now = (r: T) => {
    const from = batchOf.get(r), on = rules.overlayIn?.get(r.id);
    return from && on && !on.has(from) ? r : rules.overlay.get(r.id) ?? r;
  };
  return records.filter((r) => !gone(r.id)).map((r) => inBatch(without({ ...now(r) } as T, gone), batchOf.get(r)));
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
    const evidence = layersOr(r.evidence, layersOn(rules, r.id, "evidence"));
    return {
      ...r,
      title: layersOr(r.title, layersOn(rules, r.id, "title")),
      body: layersOr(r.body, layersOn(rules, r.id, "body")),
      evidence,
      evidence_sha256: evidence === r.evidence ? r.evidence_sha256 : null,
      project_slug: layersOr(r.project_slug, [...layersOn(rules, r.id, "project_slug"), ...(r.project === r.id ? [] : layersOn(rules, r.project, "project_slug"))]),
      // For the access rules alone, as in the view.
      access_project: r.project_slug,
      payload_sha256: null,
    };
  });
}

// ---------------------------------------------------------------- files
/** The files notes hold as agents see them, as a subquery: a masked copy under its own sha256 in place of the original, none that still
 * waits to be masked, and masked names. */
export const agentFiles = (db: Sql) => db`(select x.owner_id, x.entry_id, x.kind,
    memory.mask_layers(x.name, memory.active_masks(x.owner_id, x.entry_id, 'artifacts')) as name, coalesce(v.masked_sha256, x.sha256) as sha256,
    coalesce(v.media_type, b.media_type) as media_type, coalesce(v.masked_size, b.size) as size, v.entry_id is not null as masked
  from memory.entry_blob x join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256
  left join memory.entry_agent_blob v on v.owner_id = x.owner_id and v.entry_id = x.entry_id and v.name = x.name
  where v.stored is distinct from 'pending')`;

/** Of these files, the ones a mask covers or a redact still has to scrub, each with its masked copy, or null while there is none. Agents
 * can't read or cite one of these by its own sha256. */
export async function maskedCopies(db: Sql, shas: string[]): Promise<Map<string, Row | null>> {
  if (!shas.length) return new Map();
  const rows = await db`select original_sha256, masked_sha256 as sha256, masked_size as size, media_type, stored from memory.entry_agent_blob
    where owner_id = memory.owner_default() and original_sha256 = any(${shas}::text[]) order by entry_id, name`;
  const out = new Map<string, Row | null>();
  for (const { original_sha256, ...copy } of rows) if (!out.get(original_sha256)) out.set(original_sha256, copy.stored === "pending" ? null : copy);
  for (const { sha } of await db`select distinct s.sha from memory.redact_job j cross join lateral unnest(j.candidate_blob_shas_temp) s(sha)
    where j.owner_id = memory.owner_default() and j.state in ('confirmed', 'running', 'needs_attention') and s.sha = any(${shas}::text[])`) out.set(sha, null);
  return out;
}
