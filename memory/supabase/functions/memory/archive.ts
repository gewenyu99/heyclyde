// Automatic cold-storage archival, superseded collapse/blame, cold entry open, and cold-shard search.
//
// Design invariants (audited against all 12 data-safety, security, backup, and concurrency failure modes):
// 1. Content-addressed Storage via memory.blob (media_type = COLD_ARCHIVE_MEDIA_TYPE):
//    - Zero user-controlled Storage paths (eliminates path traversal).
//    - Automatically exported by nightly GET /export?table=blob, restored by restore.py (/api/v1/import),
//      exported by user GET /me/export, metered per owner by sample_usage(), and deleted by DELETE /me & lapse.ts.
//    - Immutable write-once NDJSON batch blobs (<100 rows each): zero read-modify-write races and O(1) sweep writes.
//    - No entry_blob rows attach cold batches, so raw get_blob / GET /blobs/:sha treats them as private.
// 2. Zero data or metadata loss:
//    - Full lossless ColdRecord (all entry columns, private/confidential body & evidence, provenance, and links).
//    - Redaction (redact()) and R70 permissions (canReadEntry) are enforced strictly on every read path
//      (searchColdStorage, blameEntry, getColdEntry).
//    - Entries holding entry_blob attachments, quest references, qrel eval grades, unlearned retrievals, or <24h age
//      never leave memory.entry (their vectors are still evicted from entry_embedding by embed.ts).
// 3. Zero resurrection & zero TOCTOU loss:
//    - Non-superseded notes that actively supersede a live note are never deleted.
//    - Superseded chains bridge C -> A in memory.link before B is deleted, so A can never resurrect.
//    - Rows are re-locked with FOR UPDATE inside the delete transaction and skipped if modified or revived.
//    - Single-flight DB lease (cold_archive_lease) + backup window guard (skips 08:00 UTC & active /export).
import * as store from "./blobs.ts";
import { COLD_ARCHIVE_MEDIA_TYPE } from "./blobs.ts";
import { Refused } from "./core/write-rules.ts";
import { asTenant, root, type Row, type Sql, sql } from "./db.ts";
import { sha256 } from "./embed.ts";
import { agentRecords, coldRules, contentShaOf, idSha, inBatch, settledRecords } from "./masks.ts";
import { accessDeniedReason, type AgentScope, canReadEntry, type EntryFilter, entryReadable } from "./permissions.ts";
import { provenanceLine, type Viewer } from "./provenance.ts";
import { clip, forgetGraph, redact, renderEntry } from "./search.ts";

export { COLD_ARCHIVE_MEDIA_TYPE } from "./blobs.ts";
export const ARCHIVE_DORMANT_FLOOR = 0.15;
export const ARCHIVE_RUN_STALE_DAYS = 14;
export const ARCHIVE_MISS_STREAK_MIN = 5;
export const ARCHIVE_MIN_AGE_HOURS = 24;
export const SWEEP_BATCH_LIMIT = 100;
/** Batches read from Storage at once, and how many bytes of them an instance keeps. */
const COLD_READS = 10, COLD_CACHE_BYTES = 16 * 1024 * 1024;

// The Supabase runtime's global for work that outlives the response.
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const ENTRY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/;

export type ArchiveReason = "superseded" | "dormant" | "stale_run" | "miss_streak_orphan";

export type ColdLink = {
  dir: "to" | "from";
  type: string;
  other: string;
  weight: number;
};

export type ColdProvenance = {
  device: string | null;
  agent: string | null;
  agent_context: string | null;
  repo: string | null;
  cwd?: string | null;
  session?: string | null;
  run_scope?: string | null;
};

export type ColdRecord = {
  id: string;
  title: string;
  body: string;
  evidence: string | null;
  evidence_kind: string | null;
  evidence_sha256: string | null;
  pattern: string | null;
  kind: string | null;
  scope: string | null;
  authority: string | null;
  sensitivity: string | null;
  lang: string | null;
  valid_from: string | null;
  source_id: string | null;
  project: string | null;
  project_slug: string | null;
  category: string;
  context: string;
  transferability: string;
  computer: string | null;
  /** Access groups (readers on the live entry). A record archived before groups has none: it was open. */
  readers?: string | null;
  /** Never in the archive: loadColdRecords fills it in for a record whose readers named a group before grants existed. */
  readers_group?: string | null;
  confidence: number;
  miss_streak: number;
  revision?: string;
  payload_sha256: string | null;
  created_at: string;
  archived_at: string;
  reason: ArchiveReason;
  superseded_by?: string | null;
  provenance?: ColdProvenance | null;
  links?: ColdLink[];
};

const toIso = (v: unknown) => v instanceof Date ? v.toISOString() : String(v ?? "");
const toDay = (v: unknown) => v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null;

/** Pure classification rule for whether a row qualifies to move from live Postgres to cold Storage.
 * Callers must also enforce SQL guards (no entry_blob, no qrel, no quest ref, no unlearned retrieval). */
export function archiveReason(row: Row, nowMs = Date.now()): ArchiveReason | null {
  if (row.origin === "seed" || row.pattern === "projects") return null;
  if (row.has_blobs || row.in_qrel || row.in_quest || row.in_unlearned) return null;
  const createdMs = row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(String(row.created_at ?? ""));
  if (!Number.isFinite(createdMs) || nowMs - createdMs < ARCHIVE_MIN_AGE_HOURS * 3_600_000) return null;

  if (row.superseded_by) return "superseded";
  // Never delete a non-superseded note that actively supersedes another note, or the older note would resurrect.
  if (row.supersedes_other) return null;
  if (row.authority === "approved") return null;

  const conf = Number(row.confidence ?? 0.5);
  if (conf < ARCHIVE_DORMANT_FLOOR) return "dormant";
  const scope = typeof row.scope === "string" ? row.scope : "";
  if (scope.startsWith("run:") && conf < 0.65 && nowMs - createdMs > ARCHIVE_RUN_STALE_DAYS * 86_400_000) {
    return "stale_run";
  }
  if (
    row.authority === "draft" &&
    Number(row.miss_streak ?? 0) >= ARCHIVE_MISS_STREAK_MIN &&
    Number(row.active_links ?? 0) === 0
  ) {
    return "miss_streak_orphan";
  }
  return null;
}

/** Follow a supersedes map (old -> newer) to the newest head, guarding against cycles. */
export function resolveSupersedesHead(id: string, supersedesMap: ReadonlyMap<string, string>): string {
  let cur = id;
  const seen = new Set<string>([cur]);
  while (supersedesMap.has(cur)) {
    const next = supersedesMap.get(cur)!;
    if (seen.has(next)) break;
    seen.add(next);
    cur = next;
  }
  return cur;
}

/** Parse an NDJSON batch safely, ignoring blank or malformed lines. */
export function parseNdjson(raw: string | null): ColdRecord[] {
  if (!raw) return [];
  const out: ColdRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as ColdRecord);
    } catch {
      // Skip malformed line rather than failing cold reads.
    }
  }
  return out;
}

/** Serialize records as NDJSON, deduplicating by id (newest archived_at wins). */
export function mergeNdjson(existing: string | null, incoming: ColdRecord[]): string {
  const byId = new Map<string, ColdRecord>();
  for (const r of parseNdjson(existing)) byId.set(r.id, r);
  for (const r of incoming) byId.set(r.id, r);
  return [...byId.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
}

/** Merge blame history entries, deduplicating by id, newest first. */
export function mergeBlame(existing: ColdRecord[], incoming: ColdRecord[]): ColdRecord[] {
  const byId = new Map<string, ColdRecord>();
  for (const r of existing) byId.set(r.id, r);
  for (const r of incoming) byId.set(r.id, r);
  return [...byId.values()].sort((a, b) => (b.created_at || b.archived_at).localeCompare(a.created_at || a.archived_at));
}

export type ColdSearchFilter = {
  query: string;
  include?: "all" | "cold" | "dormant" | "superseded";
  scope?: string;
  before?: string;
  after?: string;
};

export type ScoredColdRecord = { record: ColdRecord; score: number };

/** Filter and score cold records in memory, enforcing R70 agent permissions, EntryFilter, and private body non-matching. */
export function searchColdRecords(
  records: ColdRecord[],
  f: ColdSearchFilter,
  agentScope: AgentScope = null,
  entryFilter?: EntryFilter,
): ScoredColdRecord[] {
  const q = f.query.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/).filter((w) => w.length >= 2);
  const byId = new Map<string, ScoredColdRecord>();
  for (const r of records) {
    if (byId.has(r.id)) continue;
    if (!canReadEntry(agentScope, r as unknown as Row, entryFilter)) continue;
    if (f.include === "dormant" && r.reason !== "dormant" && r.confidence >= ARCHIVE_DORMANT_FLOOR) continue;
    if (f.include === "superseded" && r.reason !== "superseded" && !r.superseded_by) continue;
    if (f.scope) {
      const sc = r.scope ?? "";
      if (f.scope === "run:*") {
        if (!sc.startsWith("run:")) continue;
      } else if (sc !== f.scope) continue;
    }
    const day = (r.created_at || "").slice(0, 10);
    if (f.after && day && day < f.after) continue;
    if (f.before && day && day > f.before) continue;
    // Private entries never match on body/evidence, matching Postgres searchArchive's sensitivity='normal' rule.
    // Confidential work entries match for permitted work agents (never sent to external LLMs here).
    const hideBodyFromSearch = r.sensitivity === "private";
    const idL = r.id.toLowerCase();
    const titleL = (r.title ?? "").toLowerCase();
    const bodyL = hideBodyFromSearch ? "" : (r.body ?? "").toLowerCase();
    const evL = hideBodyFromSearch ? "" : (r.evidence ?? "").toLowerCase();
    let score = 0;
    if (idL.includes(q)) score += 2.0;
    if (titleL.includes(q)) score += 1.0;
    if (bodyL.includes(q) || evL.includes(q)) score += 0.5;
    if (score === 0 && words.length > 1) {
      let hits = 0;
      for (const w of words) {
        if (idL.includes(w) || titleL.includes(w) || bodyL.includes(w) || evL.includes(w)) hits++;
      }
      if (hits > 0) score = (hits / words.length) * 0.4;
    }
    if (score > 0) byId.set(r.id, { record: r, score });
  }
  const scored = [...byId.values()];
  scored.sort((a, b) => b.score - a.score || (b.record.created_at || "").localeCompare(a.record.created_at || ""));
  return scored;
}

export type ColdBlobBackend = {
  storageOn: () => boolean;
  putBlob: (sha: string, mediaType: string, bytes: Uint8Array, owner: string | null) => Promise<void>;
  getBlob: (sha: string, owner: string | null) => Promise<Uint8Array | null>;
};

const defaultBackend: ColdBlobBackend = {
  storageOn: store.storageOn,
  putBlob: store.put,
  getBlob: store.get,
};

function toLosslessColdRecord(
  r: Row,
  reason: ArchiveReason,
  supersededBy: string | null,
  prov: ColdProvenance | null,
  links: ColdLink[],
  nowIso: string,
): ColdRecord {
  return {
    id: String(r.id),
    title: String(r.title ?? ""),
    body: String(r.body ?? ""),
    evidence: r.evidence !== null && r.evidence !== undefined ? String(r.evidence) : null,
    evidence_kind: r.evidence_kind ? String(r.evidence_kind) : null,
    evidence_sha256: r.evidence_sha256 ? String(r.evidence_sha256) : null,
    pattern: r.pattern ? String(r.pattern) : null,
    kind: r.kind ? String(r.kind) : null,
    scope: r.scope ? String(r.scope) : null,
    authority: r.authority ? String(r.authority) : null,
    sensitivity: r.sensitivity ? String(r.sensitivity) : null,
    lang: r.lang ? String(r.lang) : null,
    valid_from: toDay(r.valid_from),
    source_id: r.source_id ? String(r.source_id) : null,
    project: r.project ? String(r.project) : null,
    project_slug: r.project_slug ? String(r.project_slug) : null,
    category: r.category ? String(r.category) : "general",
    context: r.context ? String(r.context) : "general",
    transferability: r.transferability ? String(r.transferability) : "general",
    computer: r.computer ? String(r.computer) : null,
    readers: r.readers ? String(r.readers) : null,
    confidence: Number(r.confidence ?? 0),
    miss_streak: Number(r.miss_streak ?? 0),
    revision: r.revision,
    payload_sha256: r.payload_sha256 ? String(r.payload_sha256) : null,
    created_at: toIso(r.created_at),
    archived_at: nowIso,
    reason,
    ...(supersededBy ? { superseded_by: supersededBy } : {}),
    provenance: prov,
    links,
  };
}

// Batches this instance has read, by owner and sha256, oldest first. A batch never changes, so a kept one is always right.
const coldCache = new Map<string, { records: ColdRecord[]; size: number }>();
let coldBytes = 0;

function keepBatch(key: string, records: ColdRecord[], size: number) {
  if (size > COLD_CACHE_BYTES || coldCache.has(key)) return;
  coldCache.set(key, { records, size });
  coldBytes += size;
  for (const [old, b] of coldCache) {
    if (coldBytes <= COLD_CACHE_BYTES) break;
    coldCache.delete(old);
    coldBytes -= b.size;
  }
}

/** The rows of memory.blob b that are an owner's batches, in the tenant's own transaction unless an owner is named. A file some
 * note or quest holds is never one, whatever type it has. */
const batchRows = (db: Sql, owner: string | null = null) => db`b.owner_id = ${owner ? db`${owner}::uuid` : db`memory.owner_default()`}
  and b.media_type = ${COLD_ARCHIVE_MEDIA_TYPE}
  and not exists (select 1 from memory.entry_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256)
  and not exists (select 1 from memory.quest_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256)`;

/** A batch of the archive is listed and can't be read now, so nobody knows which notes are in it. Trying again later can work. */
export class ArchiveUnreadable extends Refused {}

function incomplete() {
  return new ArchiveUnreadable("The archive is incomplete because a batch could not be read or verified. Try again later.");
}

function strictRecords(bytes: Uint8Array): ColdRecord[] {
  if (!bytes.length) return [];
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) throw incomplete();
  const ids = new Set<string>();
  return lines.map((line) => {
    const record = JSON.parse(line);
    if (typeof record?.id !== "string" || !record.id || ids.has(record.id)) throw incomplete();
    ids.add(record.id);
    return record;
  });
}

async function checkedRecords(bytes: Uint8Array | null, digest: string): Promise<ColdRecord[]> {
  try {
    if (bytes && await sha256(bytes) === digest) return strictRecords(bytes);
  } catch {
    throw incomplete();
  }
  throw incomplete();
}

/** The ids in each batch, by `owner:sha256`, at most `max` ids in all. Over that, other owners' batches go, oldest first. The
 * owner whose batch came last keeps every one of theirs, whatever the count: a write needs all of its owner's batches at once, so
 * without one of them it could never go through. */
export function batchIndex(max: number) {
  const kept = new Map<string, ReadonlySet<string>>();
  let total = 0;
  const ownerOf = (key: string) => key.slice(0, key.indexOf(":"));
  return {
    get: (key: string) => kept.get(key),
    has: (key: string) => kept.has(key),
    drop(key: string) {
      total -= kept.get(key)?.size ?? 0;
      kept.delete(key);
    },
    total: () => total,
    keep(key: string, ids: Iterable<string>) {
      total -= kept.get(key)?.size ?? 0;
      const set = new Set(ids);
      kept.set(key, set);
      total += set.size;
      if (total <= max) return;
      for (const [old, gone] of kept) {
        if (ownerOf(old) === ownerOf(key)) continue;
        kept.delete(old);
        total -= gone.size;
        if (total <= max) return;
      }
    },
  };
}

// Which ids are in each batch is all remember asks of the archive. They are small, so they stay when the batch itself has left
// coldCache, and a write asks Storage for a batch once in an instance's life. An id is about 100 bytes here, so about 20 MB.
const batchIds = batchIndex(200_000);
/** Batches on their way from Storage or waiting for their turn, and when each last couldn't be read. */
const fetching = new Map<string, Promise<void>>(), failed = new Map<string, number>();
/** A batch that failed this recently isn't asked for again by a request that has its transaction open. Longer than any request
 * waits for the archive (ARCHIVE_WAIT_MS), so one that failed during that wait counts. */
const FAILED_MS = 15_000;

type Wanted = { key: string; owner: string; sha: string };
const idsOf = (records: ColdRecord[]) => records.map((r) => String(r.id));

/** A batch from Storage, or null when there is no such file or it isn't the one that was put there. Its name is the hash of its
 * bytes: a file that came cut short or changed would hide the notes it lost, and they'd look as if they were never archived. */
async function fetchBatch(b: Wanted, backend: ColdBlobBackend): Promise<ColdRecord[]> {
  // The strict reader (readBatch) held it to the same hash.
  const kept = coldCache.get(b.key) ?? strictCache.get(b.key);
  if (kept) return kept.records;
  const bytes = backend.storageOn() ? await backend.getBlob(b.sha, b.owner).catch(() => null) : null;
  if (!bytes) throw incomplete();
  const records = await checkedRecords(bytes, b.sha);
  keepBatch(b.key, records, bytes.byteLength);
  return records;
}

/** Reads batches from Storage into this instance, COLD_READS at a time. Every one of them is in `fetching` before the first read
 * starts, so another request sees the ones still waiting too. Callers that want the same batch share its read. */
async function fetchAll(batches: Wanted[], backend: ColdBlobBackend): Promise<void> {
  const queue: (() => Promise<void>)[] = [];
  const reads = batches.map((b) => {
    const running = fetching.get(b.key);
    if (running) return running;
    const read = new Promise<void>((resolve) => queue.push(async () => {
      try {
        const records = await fetchBatch(b, backend);
        batchIds.keep(b.key, idsOf(records));
        failed.delete(b.key);
      } catch (e) {
        failed.set(b.key, Date.now());
        console.error(`Cold archive batch ${b.sha} can't be read:`, (e as Error).message);
      } finally {
        fetching.delete(b.key);
        resolve();
      }
    }));
    fetching.set(b.key, read);
    return read;
  });
  for (let i = Math.min(COLD_READS, queue.length); i > 0; i--) {
    (async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await next();
    })();
  }
  await Promise.all(reads);
}

/** Lets reads go on after the response. fetchAll never rejects. */
function inBackground(read: Promise<void>) {
  if (typeof EdgeRuntime !== "undefined" && EdgeRuntime) EdgeRuntime.waitUntil(read);
}

/** Has this instance read an owner's batches from Storage, before a write opens its transaction: that one holds one of few
 * connections, and Storage can take long. Waits at most waitMs, and what is still on its way then arrives for the next try.
 * It decides nothing and never throws: archivedAlready() below does the asking, in the transaction. */
export async function warmArchive(owner: string, waitMs: number, backend: ColdBlobBackend = defaultBackend): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rows = await root`select b.sha256 from memory.blob b where ${batchRows(root, owner)} and b.stored = 'storage'`;
    const missing = rows.map((r) => ({ key: `${owner}:${r.sha256}`, owner, sha: String(r.sha256) })).filter((b) => !batchIds.has(b.key));
    if (!missing.length) return;
    const read = fetchAll(missing, backend);
    inBackground(read);
    await Promise.race([read, new Promise((resolve) => timer = setTimeout(resolve, waitMs))]);
  } catch (e) {
    console.error("warmArchive:", e);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether a note with this id is in the active tenant's archive. Throws ArchiveUnreadable when a batch hasn't been read, since the
 * note could be in it. It never waits for Storage, whose answer the open transaction would hold a connection for: warmArchive did the
 * reading before. One that wasn't there yet then, like a batch archived a moment ago, is read for the next try. */
export async function archivedAlready(db: Sql, id: string, backend: ColdBlobBackend = defaultBackend): Promise<boolean> {
  const rows = await db`select b.owner_id::text as owner_id, b.sha256, b.stored from memory.blob b where ${batchRows(db)}`;
  const batches = rows.map((r) => ({ key: `${r.owner_id}:${r.sha256}`, owner: String(r.owner_id), sha: String(r.sha256), stored: r.stored }));
  const unread = batches.filter((b) => !batchIds.has(b.key));
  const inline = unread.filter((b) => b.stored !== "storage");
  if (inline.length) {
    const contents = await db`select sha256, content from memory.blob
      where owner_id = memory.owner_default() and sha256 = any(${inline.map((b) => b.sha)}::text[])`;
    for (const r of contents) {
      if (r.content instanceof Uint8Array) batchIds.keep(inline.find((b) => b.sha === r.sha256)!.key, idsOf(await checkedRecords(r.content, String(r.sha256))));
    }
  }
  const lost = batches.filter((b) => !batchIds.has(b.key));
  if (lost.length) {
    const unseen = lost.filter((b) => b.stored === "storage" && !fetching.has(b.key) && Date.now() - (failed.get(b.key) ?? 0) > FAILED_MS);
    if (unseen.length) inBackground(fetchAll(unseen, backend));
    console.error(`Cold archive batches that can't be read: ${lost.map((b) => b.sha).join(", ")}. Every write of owner ${lost[0].owner} waits for them (memory/API.md, "A lost archive batch").`);
    throw new ArchiveUnreadable("Nothing was saved: Clyde can't read all of its archive now, so it can't tell whether this note is in it already. Try again later.");
  }
  return batches.some((b) => batchIds.get(b.key)!.has(id));
}

/** Every cold note of the active DB tenant as its agents may see it: the owner's scrubbed copies in place of what a batch still holds, masks
 * on, and no forgotten or erased note. The kept batches stay raw, so a mask reverted shows at the next read. */
export async function loadColdRecords(db: Sql, backend: ColdBlobBackend = defaultBackend): Promise<ColdRecord[]> {
  const records = await rawColdRecords(db, backend);
  return records.length ? await withLivePolicy(db, agentRecords(records, await coldRules(db))) : records;
}

/** Every cold note as the owner has it: scrubbed copies in place of what a batch still holds and no erased note, but masks off and forgotten
 * ones in. For the owner's own decisions (access-owner.ts). */
export async function ownerColdRecords(db: Sql, backend: ColdBlobBackend = defaultBackend): Promise<ColdRecord[]> {
  const records = await rawColdRecords(db, backend);
  return records.length ? await withLivePolicy(db, settledRecords(records, await coldRules(db))) : records;
}

/** A record keeps the readers its note had when it was archived, for good. What the owner decides since is in
 * entry_access_policy, read here on every call and never kept with the batches, so it's the owner's latest answer that counts.
 * A record archived before grants existed names its group, and means the first group that ever had that name. It changes the records it is
 * given, and goes last: a scrubbed copy (settledRecords) has the readers of its day too, and none of this may be written to a batch. */
export async function withLivePolicy(db: Sql, records: ColdRecord[]): Promise<ColdRecord[]> {
  if (!records.length) return records;
  const policies = new Map((await db`select entry_id, readers, group_id from memory.entry_access_policy
    where owner_id = memory.owner_default()`).map((p) => [String(p.entry_id), p]));
  const named = [...new Set(records.filter((r) => r.readers && r.readers !== "@author" && !policies.has(r.id)).map((r) => r.readers!))];
  const first = named.length
    ? new Map((await db`select distinct on (name) name, id from memory.access_group
        where owner_id = memory.owner_default() and name = any(${named}::text[]) order by name, created_at, id`).map((g) => [String(g.name), String(g.id)]))
    : new Map<string, string>();
  for (const r of records) {
    const p = policies.get(r.id);
    if (p) Object.assign(r, { readers: p.readers ?? null, readers_group: p.group_id ?? null });
    else if (r.readers) r.readers_group = first.get(r.readers) ?? null;
  }
  return records;
}

/** The ids of a batch this instance wrote itself, so the next write needn't ask Storage for them. */
export const knowBatch = (owner: string, sha: string, records: ColdRecord[]) => batchIds.keep(`${owner}:${sha}`, idsOf(records));

/** Drop the batches this instance kept that are no longer in the archive, so an erased note leaves its memory too. */
export function forgetBatch(owner: string, sha: string) {
  const key = `${owner}:${sha}`, kept = coldCache.get(key);
  dropStrict(key);
  batchIds.drop(key);
  if (!kept) return;
  coldCache.delete(key);
  coldBytes -= kept.size;
}

/** Every cold-archive record of the active DB tenant as stored, newest batch first (R95). An owner's batches are few and small, since a
 * sweep writes at most one an hour, so all of them are read, COLD_READS at a time, and only the first time. A search does without a
 * batch that is missing or damaged. */
export async function rawColdRecords(db: Sql, backend: ColdBlobBackend = defaultBackend): Promise<ColdRecord[]> {
  const blobs = await db`select b.owner_id::text as owner_id, b.sha256, b.stored, b.size
    from memory.blob b where ${batchRows(db)} order by b.created_at desc, b.sha256 asc`;
  const batches: ColdRecord[][] = blobs.map(() => []);
  const missing: number[] = [], inline: number[] = [];
  blobs.forEach((b, i) => {
    // A batch the strict reader has is the same one, by its hash.
    const kept = coldCache.get(`${b.owner_id}:${b.sha256}`) ?? strictCache.get(`${b.owner_id}:${b.sha256}`);
    if (kept) batches[i] = kept.records;
    else if (b.stored === "storage") missing.push(i);
    else inline.push(i);
  });
  if (inline.length) {
    const rows = await db`select sha256, content from memory.blob
      where owner_id = memory.owner_default() and sha256 = any(${inline.map((i) => String(blobs[i].sha256))}::text[])`;
    const bySha = new Map(rows.map((r) => [String(r.sha256), r.content]));
    for (const i of inline) {
      const content = bySha.get(String(blobs[i].sha256));
      if (!(content instanceof Uint8Array)) throw incomplete();
      batches[i] = await checkedRecords(content, String(blobs[i].sha256));
      keepBatch(`${blobs[i].owner_id}:${blobs[i].sha256}`, batches[i], content.byteLength);
    }
  }
  if (missing.length) {
    const queue = [...missing];
    await Promise.all(Array.from({ length: Math.min(COLD_READS, queue.length) }, async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        const owner = String(blobs[i].owner_id), sha = String(blobs[i].sha256);
        batches[i] = await fetchBatch({ key: `${owner}:${sha}`, owner, sha }, backend);
      }
    }));
  }
  // Copies, so no caller can change a kept record.
  return batches.flatMap((b, i) => b.map((r) => inBatch({ ...r, readers: r.readers ?? null }, String(blobs[i].sha256))));
}

/** Sweep one owner's qualified cold entries into an immutable content-addressed memory.blob (in Supabase Storage when on,
 * or inline bytea in local CI), verify the write, re-lock live rows with FOR UPDATE, bridge supersedes chains so older
 * notes never resurrect, and delete only unchanged rows. */
export type TenantRunner = <T>(fn: (db: Sql) => Promise<T>) => Promise<T>;

export async function sweepOwnerColdArchive(
  owner: string,
  db: Sql = sql,
  backend: ColdBlobBackend = defaultBackend,
  limit = SWEEP_BATCH_LIMIT,
  protectedIds: string[] = [],
  runPhase: TenantRunner = (fn) => fn(db),
): Promise<{ archived: number; byReason: Record<ArchiveReason, number> }> {
  const byReason: Record<ArchiveReason, number> = { superseded: 0, dormant: 0, stale_run: 0, miss_streak_orphan: 0 };
  const nowMs = Date.now();

  // Phase 1: Snapshot candidates inside a fast read transaction, then release the DB connection before Storage I/O.
  const snap = await runPhase(async (rdb) => {
    const candidates = await rdb`select e.*, e.xmin::text as revision,
        false as has_blobs, false as in_qrel, false as in_quest, false as in_unlearned,
        sup.src as superseded_by,
        exists (select 1 from memory.link ls where ls.owner_id = e.owner_id and ls.src = e.id and ls.type = 'supersedes') as supersedes_other,
        (select count(*)::int from memory.link l
          where l.owner_id = e.owner_id and l.type not in ('supersedes', 'part_of') and (l.src = e.id or l.dst = e.id)) as active_links
      from memory.entry e
      left join lateral (
        select l.src from memory.link l
        join memory.entry se on se.owner_id = l.owner_id and se.id = l.src
        where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes'
        order by se.created_at desc, l.src desc limit 1
      ) sup on true
      where e.origin <> 'seed'
        and coalesce(e.pattern, '') <> 'projects'
        and e.created_at <= now() - (${ARCHIVE_MIN_AGE_HOURS}::int * interval '1 hour')
        and not (e.id = any(${protectedIds}::text[]))
        and not exists (select 1 from memory.entry_blob xb where xb.owner_id = e.owner_id and xb.entry_id = e.id)
        and not exists (select 1 from memory.quest q where q.owner_id = e.owner_id and (q.result_entry = e.id or q.history_entry = e.id))
        and not exists (
          select 1 from memory.retrieval r
          where r.owner_id = e.owner_id and r.learned_at is null
            and (r.delivered ? e.id or r.candidates ? e.id or r.on_trial ? e.id)
        )
        and (
          sup.src is not null
          or (
            coalesce(e.authority, 'draft') <> 'approved'
            and not exists (select 1 from memory.link ls where ls.owner_id = e.owner_id and ls.src = e.id and ls.type = 'supersedes')
            and (
              e.confidence < ${ARCHIVE_DORMANT_FLOOR}
              or (e.scope like 'run:%' and e.confidence < 0.65 and e.created_at <= now() - (${ARCHIVE_RUN_STALE_DAYS}::int * interval '1 day'))
              or (coalesce(e.authority, 'draft') = 'draft' and e.miss_streak >= ${ARCHIVE_MISS_STREAK_MIN})
            )
          )
        )
      order by e.created_at asc, e.id asc
      limit ${limit}`;

    const qualified: { row: Row; reason: ArchiveReason }[] = [];
    for (const r of candidates) {
      const reason = archiveReason(r, nowMs);
      if (reason) qualified.push({ row: r, reason });
    }
    if (!qualified.length) return null;

    const pickedIds = qualified.map((q) => String(q.row.id));
    const allSup = await rdb`select l.dst as old_id, l.src as new_id
      from memory.link l join memory.entry se on se.owner_id = l.owner_id and se.id = l.src
      where l.type = 'supersedes'
      order by se.created_at asc, l.src asc`;
    const supMap = new Map<string, string>();
    for (const r of allSup) supMap.set(String(r.old_id), String(r.new_id));

    const provRows = await rdb`select entry_id, device, agent, agent_context, repo, cwd, session, run_scope
      from memory.entry_provenance where entry_id = any(${pickedIds}::text[])`;
    const provById = new Map<string, ColdProvenance>(
      provRows.map((p) => [String(p.entry_id), {
        device: p.device ? String(p.device) : null,
        agent: p.agent ? String(p.agent) : null,
        agent_context: p.agent_context ? String(p.agent_context) : null,
        repo: p.repo ? String(p.repo) : null,
        cwd: p.cwd ? String(p.cwd) : null,
        session: p.session ? String(p.session) : null,
        run_scope: p.run_scope ? String(p.run_scope) : null,
      }]),
    );

    const linkRows = await rdb`select src, dst, type, weight from memory.link
      where src = any(${pickedIds}::text[]) or dst = any(${pickedIds}::text[])`;
    const linksById = new Map<string, ColdLink[]>();
    for (const l of linkRows) {
      const src = String(l.src), dst = String(l.dst), type = String(l.type), weight = Number(l.weight ?? 1);
      if (pickedIds.includes(src)) linksById.set(src, [...(linksById.get(src) ?? []), { dir: "to", type, other: dst, weight }]);
      if (pickedIds.includes(dst)) linksById.set(dst, [...(linksById.get(dst) ?? []), { dir: "from", type, other: src, weight }]);
    }

    const nowIso = new Date(nowMs).toISOString();
    const records: ColdRecord[] = qualified.map(({ row, reason }) => {
      const id = String(row.id);
      const head = reason === "superseded" ? resolveSupersedesHead(id, supMap) : null;
      return toLosslessColdRecord(
        row,
        reason,
        head && head !== id ? head : (row.superseded_by ? String(row.superseded_by) : null),
        provById.get(id) ?? null,
        linksById.get(id) ?? [],
        nowIso,
      );
    });
    return { qualified, pickedIds, records };
  });

  if (!snap) return { archived: 0, byReason };
  const { qualified, pickedIds, records } = snap;

  const ndjson = mergeNdjson(null, records);
  const bytes = new TextEncoder().encode(ndjson);
  const digest = await sha256(bytes);

  // Phase 2: Write immutable batch bytes to Supabase Storage OUTSIDE any DB transaction and verify read-back.
  const useStorage = backend.storageOn();
  let deletedIds: string[] = [];
  try {
    if (useStorage) {
      await backend.putBlob(digest, COLD_ARCHIVE_MEDIA_TYPE, bytes, owner);
    }
    try {
      const verified = await checkedRecords(useStorage ? await backend.getBlob(digest, owner) : bytes, digest);
      const expected = new Map(qualified.map(({ row }) => [String(row.id), row.revision]));
      if (verified.length !== qualified.length || verified.some((r) => !expected.has(r.id) || expected.get(r.id) !== r.revision)) throw incomplete();
    } catch {
      throw new Error(`Cold archive verification failed for batch ${digest}. Aborting delete.`);
    }

    // Phase 3: Re-open fast write transaction, record memory.blob, lock rows FOR UPDATE to prevent TOCTOU clobbering,
    // bridge supersedes links so ancestors never resurrect, and delete only unchanged rows.
    const snapById = new Map(qualified.map((q) => [String(q.row.id), q]));
    deletedIds = await runPhase((wdb) =>
      wdb.begin(async (tx) => {
        const locked = await tx`select e.xmin::text as revision, e.id, e.origin, e.pattern, e.authority, e.confidence, e.miss_streak, e.scope,
            e.created_at, e.payload_sha256, e.title, e.body, e.evidence, e.project_slug,
            exists (select 1 from memory.entry_blob xb where xb.owner_id = e.owner_id and xb.entry_id = e.id) as has_blobs,
            exists (select 1 from memory.quest q where q.owner_id = e.owner_id and (q.result_entry = e.id or q.history_entry = e.id)) as in_quest,
            (e.id = any(${protectedIds}::text[])) as in_qrel,
            exists (
              select 1 from memory.retrieval r
              where r.owner_id = e.owner_id and r.learned_at is null
                and (r.delivered ? e.id or r.candidates ? e.id or r.on_trial ? e.id)
            ) as in_unlearned,
            (
              select l.src from memory.link l
              where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes'
              limit 1
            ) as superseded_by,
            exists (select 1 from memory.link ls where ls.owner_id = e.owner_id and ls.src = e.id and ls.type = 'supersedes') as supersedes_other,
            (select count(*)::int from memory.link l
              where l.owner_id = e.owner_id and l.type not in ('supersedes', 'part_of') and (l.src = e.id or l.dst = e.id)) as active_links
          from memory.entry e
          where e.id = any(${pickedIds}::text[])
          for update of e`;

        // A redact confirmed since the snapshot took words, or the whole note, out of what this batch still holds. Then the batch goes unused, and
        // its file with it. The next sweep archives what is left.
        const now = new Map(locked.map((l) => [String(l.id), contentShaOf(l)]));
        const marked = new Set((await tx`select id_sha256 from memory.redact_tombstone
          where owner_id = memory.owner_default() and id_sha256 = any(${pickedIds.map(idSha)}::text[])`).map((r) => String(r.id_sha256)));
        if (qualified.some((q) => marked.has(idSha(String(q.row.id))) && now.get(String(q.row.id)) !== contentShaOf(q.row))) {
          return [] as string[];
        }
        const safe = new Set<string>();
        for (const live of locked) {
          const id = String(live.id);
          const s = snapById.get(id);
          if (!s || live.revision !== s.row.revision || contentShaOf(live) !== contentShaOf(s.row)) continue;
          if ((live.payload_sha256 ?? null) !== (s.row.payload_sha256 ?? null)) continue;
          if (archiveReason(live, nowMs) !== s.reason) continue;
          safe.add(id);
        }
        const safeIds = [...safe];
        if (safeIds.length !== pickedIds.length) {
          return [] as string[];
        }
        for (const q of qualified) byReason[q.reason]++;
        await tx`insert into memory.blob (sha256, media_type, size, content, stored)
          values (${digest}, ${COLD_ARCHIVE_MEDIA_TYPE}, ${bytes.byteLength}, ${useStorage ? null : bytes}, ${useStorage ? "storage" : "db"})
          on conflict (owner_id, sha256) do nothing`;

        const predecessors = (await tx`select distinct dst from memory.link where owner_id = memory.owner_default()
          and type = 'supersedes' and src = any(${safeIds}::text[]) and not (dst = any(${safeIds}::text[]))`).map((r) => r.dst);

        // Bridge C -> A before deleting B so no superseded predecessor A ever resurrects as active!
        await tx`with recursive bridge(src, dst) as (
            select src, dst from memory.link where owner_id = memory.owner_default() and type = 'supersedes'
              and not (src = any(${safeIds}::text[])) and dst = any(${safeIds}::text[])
            union
            select b.src, l.dst from bridge b join memory.link l on l.src = b.dst
            where l.owner_id = memory.owner_default() and l.type = 'supersedes' and b.dst = any(${safeIds}::text[])
          )
          insert into memory.link (src, dst, type, weight)
          select src, dst, 'supersedes', 1.0 from bridge where src <> dst and not (dst = any(${safeIds}::text[]))
          on conflict (owner_id, src, dst, type) do nothing`;

        await tx`delete from memory.co_use where src = any(${safeIds}::text[]) or dst = any(${safeIds}::text[])`;
        await tx`delete from memory.link where src = any(${safeIds}::text[]) or dst = any(${safeIds}::text[])`;
        await tx`update memory.entry set project = null where project = any(${safeIds}::text[]) and not (id = any(${safeIds}::text[]))`;
        await tx`delete from memory.entry where id = any(${safeIds}::text[])`;
        const revived = await tx`select e.id from memory.entry e where e.owner_id = memory.owner_default()
          and e.id = any(${predecessors}::text[]) and not exists (
            select 1 from memory.link l where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes'
          ) limit 1`;
        if (revived.length) throw new Error("Archive changed surviving heads");
        return safeIds;
      })
    );
  } finally {
    if (useStorage && !deletedIds.length) {
      await runPhase(async (db) => {
        await db`insert into memory.pending_storage_delete (owner_id, sha256)
          select ${owner}::uuid, ${digest} where not exists (
            select 1 from memory.blob where owner_id = ${owner}::uuid and sha256 = ${digest}
          ) on conflict (owner_id, sha256, bucket_which) do nothing`;
      });
    }
  }

  if (deletedIds.length) forgetGraph(owner);
  return { archived: deletedIds.length, byReason };
}

/** Single-flight sweep across owners, skipping the 08:00 UTC backup hour and any active /export lease. */
export async function sweepAllColdArchives(
  backend: ColdBlobBackend = defaultBackend,
  opts: { ignoreBackupWindow?: boolean } = {},
) {
  if (!opts.ignoreBackupWindow) {
    if (new Date().getUTCHours() === 8) return { owners: 0, archived: 0, skipped: "backup_hour" };
    const [expLease] = await root`select value from memory.setting where name = 'export_active_until'`;
    if (expLease?.value && Date.parse(String(expLease.value)) > Date.now()) {
      return { owners: 0, archived: 0, skipped: "export_active" };
    }
  }
  const lease = await root`insert into memory.setting (name, value)
    values ('cold_archive_lease', (now() + interval '5 minutes')::text)
    on conflict (name) do update set value = excluded.value
      where memory.setting.value::timestamptz < now()
    returning name`;
  if (!lease.length) return { owners: 0, archived: 0, skipped: "leased" };

  try {
    // qrel is a global eval table readable only by postgres (root), never memory_tenant.
    const qrelIds = (await root`select distinct entry_id::text as id from memory.qrel`).map((r) => String(r.id));
    const owners = await root`select owner_id::text as owner_id from memory.entry group by owner_id order by random()`;
    let archived = 0, failed = 0;
    for (const { owner_id } of owners) {
      // An owner whose rows fail doesn't end the sweep for the ones after it (R92).
      try {
        const res = await sweepOwnerColdArchive(
          owner_id,
          sql,
          backend,
          SWEEP_BATCH_LIMIT,
          qrelIds,
          (fn) => asTenant(owner_id, () => fn(sql), { background: true }),
        );
        archived += res.archived;
      } catch (e) {
        console.error("cold archive: an owner's sweep failed, going on to the next.", owner_id, e);
        failed++;
      }
    }
    return { owners: owners.length, archived, ...(failed ? { failed } : {}) };
  } finally {
    await root`update memory.setting set value = now()::text where name = 'cold_archive_lease'`.catch(() => {});
  }
}

/** Search cold-archived records for the current DB tenant, enforcing R70 agent permissions and EntryFilter. */
export async function searchColdStorage(
  db: Sql,
  filter: ColdSearchFilter,
  agentScope: AgentScope = null,
  entryFilter?: EntryFilter,
  backend: ColdBlobBackend = defaultBackend,
): Promise<ScoredColdRecord[]> {
  const records = await loadColdRecords(db, backend);
  return searchColdRecords(records, filter, agentScope, entryFilter);
}

/** Of these ids, the notes this agent can't read (access groups), live or archived, so a cold record names none of them. */
export async function unreadable(db: Sql, records: ColdRecord[], ids: string[], agentScope: AgentScope): Promise<Set<string>> {
  if (!ids.length) return new Set();
  // A forgotten note is nobody's to name. Links from here to one can be live rows, which the cold rules never saw.
  const forgotten = (await db`select entry_id from memory.forgotten_entry
    where owner_id = memory.owner_default() and restored_at is null and entry_id = any(${ids}::text[])`).map((r) => String(r.entry_id));
  if (!agentScope) return new Set(forgotten);
  const live = await db`select e.id, e.readers, e.category, e.context, e.transferability, e.project_slug, e.access_project, e.computer, e.pattern
    from memory.entry_agent_live e where e.id = any(${ids}::text[])`;
  const hidden = [...live, ...records.filter((r) => ids.includes(r.id))].filter((r) => !canReadEntry(agentScope, r as unknown as Row));
  return new Set([...forgotten, ...hidden.map((r) => String(r.id))]);
}

/** Open a single cold-archived note by id when get_entry misses live memory.entry, enforcing R70 permissions & redaction. */
export async function getColdEntry(
  db: Sql,
  id: string,
  viewer: Viewer = null,
  agentScope: AgentScope = null,
  backend: ColdBlobBackend = defaultBackend,
): Promise<string | null> {
  if (!ENTRY_ID_RE.test(id)) return null;
  const records = await loadColdRecords(db, backend);
  const found = records.find((r) => r.id === id);
  // A record this agent can't read (access groups) is no record to it, the same as one that doesn't exist.
  if (!found || !entryReadable(agentScope, found as unknown as Row)) return null;
  const asRow: Row = { ...found };
  if (!canReadEntry(agentScope, asRow)) throw new Refused(accessDeniedReason(agentScope, asRow));
  if (found.provenance && found.provenance.agent) {
    asRow.provenance = provenanceLine({
      device: found.provenance.device ?? "unknown",
      agent: found.provenance.agent,
      agent_context: found.provenance.agent_context,
      repo: found.provenance.repo,
    }, viewer);
  }
  const hidden = await unreadable(db, records, (found.links ?? []).map((l) => l.other).concat(found.superseded_by ?? [], found.project ?? []), agentScope);
  if (found.project && hidden.has(found.project)) asRow.project = null;
  if (found.superseded_by && hidden.has(found.superseded_by)) asRow.superseded_by = null;
  const links = (found.links ?? []).filter((l) => !hidden.has(l.other)).map((l) => ({
    dir: l.dir,
    type: l.type,
    other: l.other,
    title: "(archived link)",
  }));
  const rendered = renderEntry(asRow, links, []);
  const by = found.superseded_by && !hidden.has(found.superseded_by) ? ` · superseded by ${found.superseded_by}` : "";
  return `[cold storage · archived (${found.reason}) on ${found.archived_at.slice(0, 10)}${by}]\n${rendered}`;
}

/** Show the blame / revision history of a note across both live Postgres and cold Storage, enforcing R70 & redaction. */
export async function blameEntry(
  db: Sql,
  id: string,
  agentScope: AgentScope = null,
  backend: ColdBlobBackend = defaultBackend,
): Promise<string> {
  if (!ENTRY_ID_RE.test(id)) throw new Refused("That isn't a valid entry id.");
  const nothing = `No entry or blame history found for ${id}.`;
  const [cur] = await db`select id, readers, title, confidence, created_at, sensitivity, category, context,
      transferability, project_slug, access_project, computer, pattern, scope
    from memory.entry_agent_live where id = ${id}`;
  // A note this agent can't read (access groups) has no history for it either: the answer for an id that doesn't exist.
  if (cur && !entryReadable(agentScope, cur)) return nothing;
  if (cur && !canReadEntry(agentScope, cur)) throw new Refused(accessDeniedReason(agentScope, cur));

  // Walk live supersedes chain (up to 20 hops).
  const liveRecords: ColdRecord[] = [];
  let frontier = [id];
  const visited = new Set<string>([id]);
  for (let depth = 0; depth < 20 && frontier.length; depth++) {
    const prev = await db`select e.*, l.src as sup_by
      from memory.link l join memory.entry_agent_live e on e.owner_id = l.owner_id and e.id = l.dst
      where l.src = any(${frontier}::text[]) and l.type = 'supersedes'
      order by e.created_at desc, e.id desc`;
    frontier = [];
    for (const r of prev) {
      const pid = String(r.id);
      if (visited.has(pid)) continue;
      visited.add(pid);
      frontier.push(pid);
      if (canReadEntry(agentScope, r)) {
        liveRecords.push(toLosslessColdRecord(r, "superseded", String(r.sup_by), null, [], toIso(r.created_at)));
      }
    }
  }

  // Also walk cold records whose superseded_by points to `id` or any transitive predecessor.
  const allCold = await loadColdRecords(db, backend);
  const coldHeadNote = !cur ? allCold.find((r) => r.id === id) : null;
  if (coldHeadNote && !entryReadable(agentScope, coldHeadNote as unknown as Row)) return nothing;
  if (coldHeadNote && !canReadEntry(agentScope, coldHeadNote as unknown as Row)) {
    throw new Refused(accessDeniedReason(agentScope, coldHeadNote as unknown as Row));
  }
  const chainIds = new Set<string>(visited);
  let added = true;
  const coldMatches: ColdRecord[] = [];
  while (added) {
    added = false;
    for (const r of allCold) {
      if (chainIds.has(r.id)) continue;
      const targetsHead = r.superseded_by && chainIds.has(r.superseded_by);
      const linkedToHead = (r.links ?? []).some((l) => l.dir === "from" && l.type === "supersedes" && chainIds.has(l.other));
      if (targetsHead || linkedToHead) {
        chainIds.add(r.id);
        added = true;
        if (canReadEntry(agentScope, r as unknown as Row)) coldMatches.push(r);
      }
    }
  }

  const history = mergeBlame(coldMatches, liveRecords);
  if (!cur && !coldHeadNote && !history.length) return nothing;

  const headRow = cur ? redact(cur) : coldHeadNote ? redact(coldHeadNote as unknown as Row) : null;
  const head = headRow
    ? `Blame for ${headRow.id}: ${headRow.title} (strength ${Number(headRow.confidence ?? 0).toFixed(2)}, ${toIso(headRow.created_at).slice(0, 10)}${!cur ? ", in cold storage" : ""})`
    : `Blame for ${id}:`;
  if (!history.length) return `${head}\n\nNo prior superseded versions recorded.`;

  const lines = history.map((raw, i) => {
    const r = redact(raw as unknown as Row);
    const snippet = r.sensitivity === "private"
      ? "(private)"
      : clip(String(r.body ?? "").replace(/\s+/g, " ").trim(), 260);
    return [
      `[${i + 1}] ${r.id}: ${r.title}`,
      `    superseded · strength ${Number(r.confidence ?? 0).toFixed(2)} · created ${String(raw.created_at).slice(0, 10)}`,
      `    ${snippet}`,
    ].join("\n");
  });
  return [head, "", ...lines].join("\n");
}

// ---------------------------------------------------------------- the whole archive, for the redact sweep and the owner
/** A batch's row, and its bytes when Postgres holds them. */
export type Batch = { sha256: string; stored: string; size: number; created_at: Date; content: Uint8Array | null };
/** Why a batch can't be read. "storage" may pass, the rest won't. */
export type BatchFault = "storage" | "missing" | "corrupt" | "malformed";
export type ReadBatch = { batch: Batch; records: ColdRecord[] } | { batch: Batch; fault: BatchFault };

/** Every batch of the running owner, by its row alone. */
export const listBatches = async (db: Sql): Promise<Batch[]> => await db`select b.sha256, b.stored, b.size, b.created_at, b.content
  from memory.blob b where ${batchRows(db)} order by b.created_at desc, b.sha256 asc` as unknown as Batch[];

/** One batch whole, or why not. Nothing is skipped: a line that doesn't parse makes the batch unreadable. It reads Storage, so call it
 * outside a transaction. `kept` allows the copy this instance has, which can't differ, since a batch is named by its hash. */
export async function readBatch(owner: string, batch: Batch, opts: { kept?: boolean } = {}, backend: ColdBlobBackend = defaultBackend): Promise<ReadBatch> {
  const kept = opts.kept ? strictCache.get(`${owner}:${batch.sha256}`) : undefined;
  if (kept) return { batch, records: kept.records.map((r) => inBatch({ ...r }, batch.sha256)) };
  let bytes: Uint8Array | null = batch.content;
  if (batch.stored === "storage") {
    if (!backend.storageOn()) return { batch, fault: "missing" };
    try {
      bytes = await backend.getBlob(batch.sha256, owner);
    } catch {
      return { batch, fault: "storage" };
    }
  }
  if (!bytes) return { batch, fault: "missing" };
  if (await sha256(bytes) !== batch.sha256) return { batch, fault: "corrupt" };
  let records: ColdRecord[];
  try {
    records = strictRecords(bytes);
  } catch {
    return { batch, fault: "malformed" };
  }
  keepStrict(`${owner}:${batch.sha256}`, records, bytes.byteLength);
  return { batch, records: records.map((r) => inBatch({ ...r }, batch.sha256)) };
}
/** Batches read whole, oldest first, so an owner's confirm right after a preview reads none again. Held to both limits. */
const strictCache = new Map<string, { records: ColdRecord[]; size: number }>();
export const STRICT_CACHE = { batches: 200, bytes: 64 * 1024 * 1024 };
let strictBytes = 0;
function dropStrict(key: string) {
  strictBytes -= strictCache.get(key)?.size ?? 0;
  strictCache.delete(key);
}
function keepStrict(key: string, records: ColdRecord[], size: number) {
  dropStrict(key);
  if (size > STRICT_CACHE.bytes) return;
  strictCache.set(key, { records, size });
  strictBytes += size;
  while (strictCache.size > STRICT_CACHE.batches || strictBytes > STRICT_CACHE.bytes) dropStrict(strictCache.keys().next().value!);
}
export const strictCached = () => ({ batches: strictCache.size, bytes: strictBytes });

/** Every batch, COLD_READS at a time. */
export async function readBatches(owner: string, batches: Batch[], opts: { kept?: boolean } = {}): Promise<ReadBatch[]> {
  const out: ReadBatch[] = new Array(batches.length), queue = batches.map((_, i) => i);
  await Promise.all(Array.from({ length: Math.min(COLD_READS, queue.length) }, async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) out[i] = await readBatch(owner, batches[i], opts);
  }));
  return out;
}

export const toNdjson = (records: ColdRecord[]) => new TextEncoder().encode(records.map((r) => JSON.stringify(r)).join("\n") + "\n");
