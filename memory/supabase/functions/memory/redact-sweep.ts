// What a redact leaves for after the owner's confirm, and the files masks need: swapping scrubbed files, rewriting cold batches, taking
// words out of the logs, and deleting files nothing uses. cleanup.ts has the three tools and the confirm. pg_cron calls sweep() every five
// minutes (POST /redact/sweep).
//
// No transaction is open while Storage is asked anything: each step reads in one, talks to Storage in none, and writes in another.
// A job ends "completed" only once every batch was read whole and holds none of it, and every file it freed is deleted. What can't be read
// is named and waits for the owner ("needs_attention"). A backup under way only puts the archive off.
import {
  type Batch,
  COLD_ARCHIVE_MEDIA_TYPE,
  type ColdRecord,
  forgetBatch,
  listBatches,
  readBatches,
  toNdjson,
} from "./archive.ts";
import * as store from "./blobs.ts";
import { asTenant, root, type Row, type Sql, sql, wen } from "./db.ts";
import { sha256 } from "./embed.ts";
import {
  bumpEpoch,
  CJK,
  coldRules,
  type ColdRules,
  contentShaOf,
  deepMap,
  fileSha,
  idSha,
  maskLayers,
  maskText,
  nameSha,
  questFileSha,
  REPLACEMENT,
  settledRecords,
  without,
} from "./masks.ts";
import { forgetGraph } from "./search.ts";

/** Job states that still work on something. */
export const ACTIVE = ["confirmed", "running", "needs_attention"];
const JOB_LEASE_MINUTES = 10, PASS_MS = 100_000, MAX_ATTEMPTS = 3, LOG_PAGE = 500;
/** An id this long is looked for inside other text. A shorter one only counts when it is all the text there is. */
const ID_CONTAINED = 8;

const inOwner = <T>(owner: string, fn: () => Promise<T>) => asTenant(owner, fn, { background: true });

// ---------------------------------------------------------------- files
/** Holds one of an owner's files to the end of the transaction, against a write or a delete of the same bytes (write.ts, reclaim). */
const lockFile = (db: Sql, owner: string, sha: string) => db`select pg_advisory_xact_lock(hashtext(${owner}::uuid::text), hashtext(${sha}))`;

/** Puts a Storage file on the list of files to delete. The drain checks again that nothing uses it. */
export const enqueue = (db: Sql, owner: string, sha: string) =>
  db`insert into memory.pending_storage_delete (owner_id, sha256) values (${owner}::uuid, ${sha}) on conflict (owner_id, sha256, bucket_which) do nothing`;

/** Deletes the rows of files no note and no quest holds any more, and lists their objects for deletion. Returns which. */
export async function releaseFiles(db: Sql, owner: string, shas: string[]): Promise<string[]> {
  const gone: string[] = [];
  for (const sha of [...new Set(shas)].sort()) {
    await lockFile(db, owner, sha);
    const [row] = await db`delete from memory.blob b where b.owner_id = ${owner}::uuid and b.sha256 = ${sha}
        and not exists (select 1 from memory.entry_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256)
        and not exists (select 1 from memory.quest_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256)
      returning stored`;
    if (!row) continue;
    gone.push(sha);
    if (row.stored === "storage") await enqueue(db, owner, sha);
  }
  return gone;
}

/** The text of a file, or null when it isn't text. */
export function textOf(bytes: Uint8Array | null): string | null {
  const text = bytes ? store.utf8(new Uint8Array(bytes)) : null;
  return text === null || text.includes("\0") ? null : text;
}
const BINARY = /^(image|video|audio|font)\/|^application\/(pdf|zip|gzip|x-tar|x-7z-compressed|vnd\.)/;
/** Whether a Storage file may hold text, by what its row says. Its bytes have the last word. */
export const maybeText = (f: Row) => (store.isText(f.media_type) || !BINARY.test(f.media_type)) && Number(f.size) <= store.SCAN_MAX;

/** Makes the masked copies of these live notes' files again from the active masks. Text in Postgres is masked at once. A file in Storage is
 * marked "pending", which keeps it from agents until buildPending has its copy. `hold` keeps files a redact still has to scrub from
 * them too. Says how many files no mask can reach. */
export async function rebuildFiles(db: Sql, owner: string, ids: string[], hold: ReadonlySet<string> = new Set()): Promise<{ pending: number; binary: number }> {
  const out = { pending: 0, binary: 0 };
  if (!ids.length) return out;
  const files = await db`select x.entry_id, x.name, x.sha256, b.media_type, b.size, b.stored, b.content,
      memory.active_masks(x.owner_id, x.entry_id, 'artifacts') as layers, v.stored as was, v.masked_sha256 as was_sha
    from memory.entry_blob x join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256
    left join memory.entry_agent_blob v on v.owner_id = x.owner_id and v.entry_id = x.entry_id and v.name = x.name
    where x.owner_id = ${owner}::uuid and x.entry_id = any(${ids}::text[]) order by x.entry_id, x.name`;
  for (const f of files) {
    let copy: { stored: "db" | "pending"; sha: string | null; content: Uint8Array | null } | null = null;
    if (hold.has(f.sha256)) copy = { stored: "pending", sha: null, content: null };
    else if (f.layers.length && f.stored === "db") {
      const text = textOf(f.content);
      if (text === null) out.binary++;
      else {
        const masked = maskLayers(text, f.layers);
        if (masked !== text) {
          const bytes = new TextEncoder().encode(masked);
          copy = bytes.byteLength <= store.INLINE_MAX
            ? { stored: "db", sha: await sha256(bytes), content: bytes }
            : { stored: "pending", sha: null, content: null };
        }
      }
    } else if (f.layers.length) {
      if (maybeText(f)) copy = { stored: "pending", sha: null, content: null };
      else out.binary++;
    }
    if (copy?.stored === "pending") out.pending++;
    if (f.was && f.was !== "db" && f.was_sha) await enqueue(db, owner, f.was_sha);
    if (!copy) {
      if (f.was) await db`delete from memory.entry_agent_blob where owner_id = ${owner}::uuid and entry_id = ${f.entry_id} and name = ${f.name}`;
      continue;
    }
    await db`insert into memory.entry_agent_blob (owner_id, entry_id, name, original_sha256, masked_sha256, masked_size, media_type, stored, content)
      values (${owner}::uuid, ${f.entry_id}, ${f.name}, ${f.sha256}, ${copy.sha}, ${copy.content?.byteLength ?? null}, ${f.media_type}, ${copy.stored}, ${copy.content})
      on conflict (owner_id, entry_id, name) do update set original_sha256 = excluded.original_sha256, masked_sha256 = excluded.masked_sha256,
        masked_size = excluded.masked_size, media_type = excluded.media_type, stored = excluded.stored, content = excluded.content, updated_at = now()`;
  }
  const orphans = await db`delete from memory.entry_agent_blob v where v.owner_id = ${owner}::uuid and v.entry_id = any(${ids}::text[])
      and not exists (select 1 from memory.entry_blob x where x.owner_id = v.owner_id and x.entry_id = v.entry_id and x.name = v.name)
    returning stored, masked_sha256`;
  for (const v of orphans) if (v.stored !== "db" && v.masked_sha256) await enqueue(db, owner, v.masked_sha256);
  return out;
}

/** The files a redact under way still has to scrub. Their masked copies wait, since a copy made now would hold the words. */
export async function heldFiles(db: Sql, owner: string): Promise<Set<string>> {
  const rows = await db`select distinct unnest(candidate_blob_shas_temp) as sha from memory.redact_job
    where owner_id = ${owner}::uuid and state = any(${ACTIVE}::text[])`;
  return new Set(rows.map((r) => String(r.sha)));
}

/** Masks the Storage files marked "pending". Each is read and written outside any transaction, and shown only if its masks are still the
 * ones its copy was made with. What fails stays hidden, and the next sweep tries again. */
export async function buildPending(owner: string, until = Date.now() + PASS_MS): Promise<number> {
  let made = 0;
  const waiting = await inOwner(owner, async () => {
    const held = await heldFiles(sql, owner);
    return (await sql`select v.entry_id, v.name, v.original_sha256, v.masked_sha256, b.media_type, b.stored, b.content,
        memory.active_masks(v.owner_id, v.entry_id, 'artifacts') as layers
      from memory.entry_agent_blob v join memory.blob b on b.owner_id = v.owner_id and b.sha256 = v.original_sha256
      where v.owner_id = memory.owner_default() and v.stored = 'pending' order by v.updated_at limit 200`).filter((r) => !held.has(r.original_sha256));
  });
  for (const f of waiting) {
    if (Date.now() > until) break;
    try {
      const bytes = f.stored === "storage" ? store.storageOn() ? await store.get(f.original_sha256, owner) : null : f.content as Uint8Array;
      if (!bytes) continue;
      // What a file in Storage says wasn't known when it was masked, so agents' limit on how much of it they may hide is kept here.
      const text = textOf(bytes), masked = text === null ? null : maskLayers(text, f.layers, f.stored === "storage");
      const same = masked === text;
      const copy = same ? null : new TextEncoder().encode(masked!), sha = copy ? await sha256(copy) : null;
      const large = Boolean(copy && copy.byteLength > store.INLINE_MAX);
      const mine = (db: Sql) =>
        db`select masked_sha256 from memory.entry_agent_blob v where owner_id = memory.owner_default() and entry_id = ${f.entry_id} and name = ${f.name}
          and stored = 'pending' and original_sha256 = ${f.original_sha256}
          and memory.active_masks(v.owner_id, v.entry_id, 'artifacts') = ${db.json(f.layers)} for update`;
      // The row names the copy before it is written, so the drain knows the object is in use.
      const ready = await inOwner(owner, async () => {
        if (sha) await lockFile(sql, owner, sha);
        const [row] = await mine(sql);
        if (!row) return false;
        if (large) {
          const [listed] = await sql`select id, claimed_until > now() as claimed from memory.pending_storage_delete
            where owner_id = memory.owner_default() and sha256 = ${sha} and bucket_which = 'final'`;
          if (listed?.claimed) return false;
          if (listed) await sql`delete from memory.pending_storage_delete where id = ${listed.id}`;
        }
        if (row.masked_sha256 && row.masked_sha256 !== sha) await enqueue(sql, owner, row.masked_sha256);
        if (same) await sql`delete from memory.entry_agent_blob where owner_id = memory.owner_default() and entry_id = ${f.entry_id} and name = ${f.name}`;
        else await sql`update memory.entry_agent_blob set masked_sha256 = ${sha}, masked_size = ${copy!.byteLength}
            ${large ? sql`` : sql`, stored = 'db', content = ${copy}`}
          where owner_id = memory.owner_default() and entry_id = ${f.entry_id} and name = ${f.name}`;
        return true;
      });
      if (!ready) continue;
      if (large) {
        await store.put(sha!, f.media_type, copy!, owner);
        await inOwner(owner, async () => {
          const [row] = await mine(sql);
          if (row?.masked_sha256 === sha) {
            await sql`update memory.entry_agent_blob set stored = 'storage', updated_at = now()
              where owner_id = memory.owner_default() and entry_id = ${f.entry_id} and name = ${f.name}`;
          }
        });
      }
      made++;
    } catch (e) {
      console.error("masked copy:", (e as Error).message);
    }
  }
  return made;
}

/** Says a file is about to be written to Storage: it goes on the list of files to delete, held for as long as the write may take, so what a
 * crash leaves behind is found there. The transaction that starts to use it takes it off (settled). False while a delete of the same bytes
 * is under way. */
const announce = (owner: string, sha: string): Promise<boolean> =>
  inOwner(owner, async () => {
    await lockFile(sql, owner, sha);
    return (await sql`insert into memory.pending_storage_delete (sha256, claimed_until) values (${sha}, now() + interval '10 minutes')
      on conflict (owner_id, sha256, bucket_which) do update set claimed_until = excluded.claimed_until
        where memory.pending_storage_delete.claimed_until is null or memory.pending_storage_delete.claimed_until < now() returning 1`).length > 0;
  });
const settled = (db: Sql, sha: string) => db`delete from memory.pending_storage_delete where owner_id = memory.owner_default() and sha256 = ${sha} and bucket_which = 'final'`;
/** Nothing came of the write, so the next drain may delete what it left. */
const abandon = (owner: string, sha: string) =>
  inOwner(owner, () => sql`update memory.pending_storage_delete set claimed_until = null where owner_id = memory.owner_default() and sha256 = ${sha}`).catch(() => {});

/** Puts a scrubbed file in the place of the original everywhere the owner has it, in the caller's transaction, or on quests alone.
 * Returns whether the original is gone. */
export async function swapFile(db: Sql, owner: string, old: string, file: { sha: string; bytes: Uint8Array; stored: "db" | "storage" }, questsOnly = false): Promise<boolean> {
  for (const sha of [old, file.sha].sort()) await lockFile(db, owner, sha);
  await db`insert into memory.blob (owner_id, sha256, media_type, size, content, stored, created_at)
    select owner_id, ${file.sha}, media_type, ${file.bytes.byteLength}, ${file.stored === "db" ? file.bytes : null}, ${file.stored}, created_at
      from memory.blob where owner_id = ${owner}::uuid and sha256 = ${old}
    on conflict (owner_id, sha256) do nothing`;
  if (!questsOnly) await db`update memory.entry_blob set sha256 = ${file.sha} where owner_id = ${owner}::uuid and sha256 = ${old}`;
  await db`update memory.quest_blob set sha256 = ${file.sha} where owner_id = ${owner}::uuid and sha256 = ${old}`;
  const gone = await releaseFiles(db, owner, [old]);
  if (questsOnly) await mark(db, owner, [questFileSha(old)]);
  if (!questsOnly || gone.length) await tombstoneFiles(db, owner, [old]);
  return gone.length > 0;
}

/** Keeps these files out of a later restore. */
export const tombstoneFiles = (db: Sql, owner: string, shas: string[]) => mark(db, owner, shas.map(fileSha));
export const mark = async (db: Sql, owner: string, hashes: string[]) => {
  if (hashes.length) {
    await db`insert into memory.redact_tombstone (owner_id, id_sha256, mode) select ${owner}::uuid, h, 'entry' from unnest(${hashes}::text[]) h on conflict do nothing`;
  }
};

/** Deletes the Storage objects on one owner's list, each in three steps: claim it once nothing uses it, delete it with no transaction open,
 * and take it off the list. Returns how many failed. */
export async function drain(owner: string, until = Date.now() + PASS_MS): Promise<number> {
  let after = 0, failed = 0;
  while (Date.now() < until) {
    const next = await inOwner(owner, async () => {
      const [item] = await sql`select id, sha256, bucket_which from memory.pending_storage_delete
        where owner_id = memory.owner_default() and id > ${after} and (claimed_until is null or claimed_until < now()) order by id limit 1`;
      if (!item) return null;
      await lockFile(sql, owner, item.sha256);
      const [used] = item.bucket_which === "final"
        ? await sql`select 1 from memory.blob where owner_id = memory.owner_default() and sha256 = ${item.sha256}
            union all select 1 from memory.entry_agent_blob where owner_id = memory.owner_default() and masked_sha256 = ${item.sha256} limit 1`
        : [];
      if (used) {
        await sql`delete from memory.pending_storage_delete where id = ${item.id}`;
        return { ...item, used: true };
      }
      const claimed = await sql`update memory.pending_storage_delete set claimed_until = now() + interval '3 minutes' where id = ${item.id} returning id`;
      return { ...item, used: !claimed.length };
    }) as Row | null;
    if (!next) break;
    after = Number(next.id);
    if (next.used) continue;
    let error: string | null = null;
    try {
      if (!store.storageOn()) throw new Error("This memory has no file storage to delete from.");
      await store.remove(next.sha256, owner, next.bucket_which);
    } catch (e) {
      error = (e as Error).message.slice(0, 200);
      failed++;
    }
    await inOwner(owner, async () => {
      if (error === null) await sql`delete from memory.pending_storage_delete where id = ${next.id}`;
      else await sql`update memory.pending_storage_delete set claimed_until = null, attempts = attempts + 1, last_error = ${error} where id = ${next.id}`;
    });
  }
  return failed;
}

// ---------------------------------------------------------------- logs
/** What a job takes out of the logs. words go wherever they stand in a text. A text that has one of the pieces quotes an erased note, and goes
 * whole. whole are too short to look for inside a text, and only count as all of it. */
export type JobRules = { mode: "spans" | "entry"; ids: ReadonlySet<string>; words: string[]; whole: ReadonlySet<string>; pieces: string[]; index: ReadonlyMap<string, string[]> };

const escaped = (s: string) => JSON.stringify(s).slice(1, -1);
/** A string as it stands, and as it reads inside JSON text and inside JSON in JSON text. */
const variants = (s: string) => [...new Set([s, escaped(s), escaped(escaped(s))])];

/** How long a quote has to be. A sentence or line counts from the first length. Past that, any stretch of the note counts: it is cut into
 * windows that overlap by half, so a quote of a window and a half holds one whole, wherever in the note it is from. */
const QUOTE = 16, WINDOW = 32, CJK_QUOTE = 8, CJK_WINDOW = 12;
const letters = (s: string) => s.match(/\p{L}/gu)?.length ?? 0;
const cjk = (s: string) => s.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
const wordy = (s: string) => (s.match(/\p{L}{2,}/gu)?.length ?? 0) >= 3;
/** A key or a password: long, letters and digits mixed. A commit, a uuid, a path and a link aren't one, since other texts name those too. */
const keyLike = (s: string) => s.length >= 20 && /\d/.test(s) && /[a-z]/i.test(s) && !/[/\\]/.test(s) && !/^[0-9a-f-]+$/i.test(s);
/** Whether a line says something of its own, and isn't a heading or a rule that any text may have. */
const tells = (s: string) => cjk(s) >= CJK_QUOTE || s.length >= QUOTE && (wordy(s) || /[:=]\s*\S*\d/.test(s) && !/:\/\//.test(s));
/** Every piece starts with this many characters, which the index finds it by. */
const KEY = 8;

/** The pieces of an erased note's texts that give a quote of it away, whole of each: its sentences and lines, and windows over all of it. */
export function piecesOf(texts: (string | null | undefined)[]): { pieces: string[]; whole: string[] } {
  const pieces = new Set<string>(), whole = new Set<string>();
  for (const raw of texts) {
    const t = (raw ?? "").trim();
    if (t.length < 2) continue;
    if (t.length < (CJK.test(t) ? CJK_QUOTE : QUOTE)) {
      whole.add(t);
      continue;
    }
    if (t.length <= 80) pieces.add(t);
    for (const line of t.split(/\n+|(?<=[.!?;])\s+|(?<=[。！？；])/)) {
      const s = line.replace(/^[\s\-*#>|]+/, "").replace(/[\s.!?;。！？；]+$/, "");
      if (s.length >= KEY && tells(s)) pieces.add(s);
      for (const w of s.split(/[\s"'`<>()]+/)) if (keyLike(w)) pieces.add(w);
    }
    for (let i = 0; i + WINDOW <= t.length; i += WINDOW / 2) {
      const w = t.slice(i, i + WINDOW);
      if (wordy(w) && letters(w) * 2 >= WINDOW) pieces.add(w);
    }
    if (CJK.test(t)) {
      for (let i = 0; i + CJK_WINDOW <= t.length; i += CJK_WINDOW / 2) {
        const w = t.slice(i, i + CJK_WINDOW);
        if (cjk(w) >= CJK_QUOTE) pieces.add(w);
      }
    }
  }
  return { pieces: [...pieces], whole: [...whole] };
}

export function rulesOf(job: Row): JobRules {
  const ids = new Set<string>(job.target_ids_temp ?? []), none = { pieces: [], index: new Map<string, string[]>() };
  // A note deleted at /me leaves the archive the same way, and the logs keep what they said of it.
  if (job.spans_temp?.archive_only) return { mode: "spans", ids: new Set(), words: [], whole: new Set(), ...none };
  if (job.mode === "spans") return { mode: "spans", ids, words: (job.spans_temp?.spans ?? []).flatMap(variants), whole: new Set(), ...none };
  const { pieces, whole } = piecesOf(job.spans_temp?.texts ?? []), index = new Map<string, string[]>();
  for (const p of pieces) {
    const at = index.get(p.slice(0, KEY));
    if (at) at.push(p);
    else index.set(p.slice(0, KEY), [p]);
  }
  return { mode: "entry", ids, words: [...ids].filter((i) => i.length >= ID_CONTAINED), whole: new Set([...ids, ...whole]), pieces, index };
}

/** A string, and what it reads as when it is JSON text, or JSON in JSON text. */
function readings(s: string): string[] {
  const out = [s];
  for (let k = 0; k < 2 && out[k].includes("\\"); k++) {
    out.push(out[k].replace(/\\(["\\/nrt])/g, (_, c) => ({ n: "\n", r: "\r", t: "\t" } as Record<string, string>)[c] ?? c));
  }
  return out;
}
/** Whether a text quotes the erased notes. */
export const quotes = (r: JobRules, s: string): boolean =>
  r.whole.has(s.trim()) || r.index.size > 0 && readings(s).some((t) => {
    for (let i = 0; i + KEY <= t.length; i++) if (r.index.get(t.slice(i, i + KEY))?.some((p) => t.startsWith(p, i))) return true;
    return false;
  });
/** A text as the job leaves it: without its words, or gone whole when it quotes an erased note. */
export const cleaned = (r: JobRules, s: string): string => r.mode === "entry" && quotes(r, s) ? REPLACEMENT : maskText(s, r.words);

type LogTable = { text?: Record<string, number>; json?: string[]; whole?: boolean };
/** Every table that logs what agents and the owner did, its text columns with their length limits (0 for none) and its JSON ones. `whole`
 * blanks a text that holds a piece of an erased note, rather than only the piece. */
const LOGS: Record<string, LogTable> = {
  admin_audit: { json: ["before", "after"], whole: true },
  retrieval: { text: { query: 0, task: 0, packet: 0, degraded: 0, scope: 0 }, json: ["candidates", "delivered", "rejected", "context", "reaction", "on_trial"], whole: true },
  shadow_retrieval: { json: ["ranking", "delivered"], whole: true },
  event: { json: ["payload"], whole: true },
  message: { text: { body: 0 } },
  quest: { text: { title: 120, brief: 500, done_when: 300, evidence: 2000, project: 0 } },
  quest_note: { text: { body: 2000 } },
  feedback: { text: { note: 0 } },
  confidence_log: { text: { reason: 0 } },
};

const holds = (r: JobRules, s: string) => r.words.some((w) => s.includes(w)) || quotes(r, s);

/** A JSON value without what the job erases. An erased note's own entries in a list go with it. */
function scrubJson(v: unknown, r: JobRules): unknown {
  if (r.mode === "spans") return deepMap(v, (s) => r.ids.has(s) ? s : maskText(s, r.words));
  if (typeof v === "string") return holds(r, v) ? REPLACEMENT : v;
  if (Array.isArray(v)) {
    const erased = (x: unknown) => typeof x === "string" ? r.ids.has(x)
      : Boolean(x) && typeof x === "object" && Object.values(x as Row).some((y) => typeof y === "string" && r.ids.has(y));
    return v.filter((x) => !erased(x)).map((x) => scrubJson(x, r));
  }
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => !holds(r, k)).map(([k, x]) => [k, scrubJson(x, r)]));
  return v;
}

/** What to change in one log row: the new values of its columns, {} for nothing, or null when the whole row goes. */
export function scrubRow(table: string, row: Row, r: JobRules): Row | null {
  const t = LOGS[table], patch: Row = {};
  if (!t) return patch;
  const target = typeof row.target === "string" && row.target.startsWith("entry:") ? row.target.slice(6) : null;
  if (r.mode === "entry") {
    if (table === "feedback" && r.ids.has(row.entry_id)) return null;
    if (table === "confidence_log" && target !== null && r.ids.has(target)) return null;
    if (table === "admin_audit" && target !== null && r.ids.has(target)) return { target: `entry:${REPLACEMENT}`, before: null, after: null };
    if (table === "message" && r.ids.has(row.about)) patch.about = null;
  }
  for (const [col, max] of Object.entries(t.text ?? {})) {
    const was = row[col];
    if (typeof was !== "string") continue;
    let now = r.mode === "entry" && t.whole ? holds(r, was) ? REPLACEMENT : was
      // The name of a project is no quote of a note about it.
      : col === "project" ? r.ids.has(was) ? REPLACEMENT : maskText(was, r.words)
      : cleaned(r, was);
    if (max) now = [...now].slice(0, max).join("");
    if (now !== was) patch[col] = now;
  }
  for (const col of t.json ?? []) {
    if (row[col] === null || row[col] === undefined) continue;
    let now = scrubJson(row[col], r) as Row;
    if (JSON.stringify(now) === JSON.stringify(row[col])) continue;
    // A tool call that wrote or read an erased note holds more of it than its first words.
    if (table === "event" && r.mode === "entry") {
      now = { ...now };
      for (const k of ["tool_input", "tool_response"]) if (k in now) now[k] = REPLACEMENT;
    }
    patch[col] = now;
  }
  return patch;
}

class LostLease extends Error {}
/** Writes to a job this pass holds. Another pass that took it over since makes this one stop. */
async function save(db: Sql, job: Row, set: Row) {
  const done = await db`update memory.redact_job set ${db(set)}, lease_until = now() + make_interval(mins => ${JOB_LEASE_MINUTES})
    where job_id = ${job.job_id} and step_version = ${job.step_version} and state = 'running' returning 1`;
  if (!done.length) throw new LostLease();
}

/** The next rows of a log that may hold what a job takes out. Postgres looks for it, in the rows as JSON, so one escaping covers text and
 * JSON columns, and a short piece is looked for with its quotes, as a whole value. For a long note that is too much to look for row by row,
 * so every row comes, fewer at a time, and scrubRow decides. */
const MAX_FIND = 400;
export const findIn = (r: JobRules): string[] | null =>
  r.pieces.length > MAX_FIND ? null : [...new Set([
    ...r.words.flatMap(variants), ...r.pieces.flatMap(variants).flatMap(variants), ...[...r.whole].map((w) => JSON.stringify(w)), ...[...r.ids].map((i) => escaped(`entry:${i}`)),
  ])];
async function logPage(db: Sql, name: string, owner: string, find: string[] | null, after: string | number | null): Promise<{ rows: Row[]; last: boolean }> {
  const limit = find ? LOG_PAGE : LOG_PAGE / 5;
  const rows = await db`select t.* from ${db("memory." + name)} t where t.owner_id = ${owner}::uuid
      ${after === null ? db`` : name === "retrieval" ? db`and t.id > ${after}::uuid` : db`and t.id > ${after}::bigint`}
      ${find ? db`and exists (select 1 from unnest(${find}::text[]) n where strpos(to_jsonb(t)::text, n) > 0)` : db``}
    order by t.id limit ${limit}`;
  return { rows, last: rows.length < limit };
}

/** How many messages and quests a redact would change, for the owner to see before the yes. */
export async function affected(db: Sql, owner: string, r: JobRules): Promise<{ messages: number; quests: number }> {
  const find = findIn(r), hit = { message: new Set<string>(), quest: new Set<string>(), quest_note: new Set<string>() };
  for (const name of ["message", "quest", "quest_note"] as const) {
    for (let id: string | number | null = null;;) {
      const { rows, last }: { rows: Row[]; last: boolean } = await logPage(db, name, owner, find, id);
      for (const row of rows) if (Object.keys(scrubRow(name, row, r) ?? { gone: 1 }).length) hit[name].add(String(name === "quest_note" ? row.quest_id : row.id));
      if (last) break;
      id = rows[rows.length - 1].id;
    }
  }
  return { messages: hit.message.size, quests: new Set([...hit.quest, ...hit.quest_note]).size };
}

/** Takes the job's words out of every log, a page at a time, as postgres, since no request may rewrite the audit. Returns false when it
 * ran out of time. */
async function scrubLogs(job: Row, until: number): Promise<boolean> {
  const r = rulesOf(job), owner: string = job.owner_id, tables = Object.keys(LOGS), find = findIn(r);
  if (find && !find.length) return true;
  let { table = 0, id = null } = (job.batch_cursor?.logs ?? {}) as { table?: number; id?: string | number | null };
  for (; table < tables.length; table++, id = null) {
    const name = tables[table];
    for (;;) {
      if (Date.now() > until) return false;
      const { rows, last } = await logPage(root, name, owner, find, id);
      if (rows.length) id = rows[rows.length - 1].id;
      await root.begin(async (tx) => {
        for (const row of rows) {
          const patch = scrubRow(name, row, r);
          if (patch === null) await tx`delete from ${tx("memory." + name)} where id = ${row.id} and owner_id = ${owner}::uuid`;
          else if (Object.keys(patch).length) {
            const set = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v !== null && LOGS[name].json?.includes(k) ? tx.json(v) : v]));
            await tx`update ${tx("memory." + name)} set ${tx(set)} where id = ${row.id} and owner_id = ${owner}::uuid`;
          }
        }
        const at = last ? { table: table + 1, id: null } : { table, id };
        job.batch_cursor = { ...(job.batch_cursor ?? {}), logs: at };
        await save(tx, job, { batch_cursor: tx.json(job.batch_cursor) });
      });
      if (last) break;
    }
  }
  if (r.mode === "entry") {
    // Grades are shared by every owner of the eval's notes, so one goes only when no one else has the note.
    await root`delete from memory.qrel g where g.entry_id = any(${[...r.ids]}::text[])
      and not exists (select 1 from memory.entry e where e.id = g.entry_id and e.owner_id <> ${owner}::uuid)`;
  }
  return true;
}

// ---------------------------------------------------------------- the job
type Fault = { sha256: string; fault: string };
/** A step that couldn't finish: what is wrong with which batch or file. Only "storage" is worth trying again. */
class Faults extends Error {
  constructor(readonly faults: Fault[], message: string) {
    super(message);
  }
}

/** Reads the erased notes' files that Storage wouldn't give at the confirm. What they say is looked for everywhere from then on, in the logs
 * gone over already too. */
async function readErased(job: Row): Promise<Fault[]> {
  const owner: string = job.owner_id, faults: Fault[] = [];
  for (const sha of [...(job.spans_temp?.unread ?? [])] as string[]) {
    let text: string | null;
    try {
      text = store.storageOn() ? textOf(await store.get(sha, owner)) : null;
    } catch (e) {
      console.error("redact file:", (e as Error).message);
      faults.push({ sha256: sha, fault: "storage" });
      continue;
    }
    const next = { ...job.spans_temp, unread: job.spans_temp.unread.filter((s: string) => s !== sha), texts: [...job.spans_temp.texts, ...(text ? [text] : [])] };
    const cursor = { ...(job.batch_cursor ?? {}), logs: undefined };
    await root.begin(async (tx) => {
      await save(tx, job, { spans_temp: tx.json(next), batch_cursor: tx.json(cursor) });
      await tx`update memory.pending_storage_delete set claimed_until = null where owner_id = ${owner}::uuid and sha256 = ${sha} and claimed_until = 'infinity'`;
    });
    job.spans_temp = next;
    job.batch_cursor = cursor;
  }
  return faults;
}

/** Scrubs the files a job left for after the confirm, one at a time. One that Storage won't give keeps waiting, hidden, and stops no other. */
async function scrubFiles(job: Row, until: number): Promise<{ done: boolean; faults: Fault[] }> {
  const owner: string = job.owner_id, ids: string[] = job.target_ids_temp ?? [], entry = job.mode === "entry", faults: Fault[] = [];
  const r = rulesOf(job), erased = new Set<string>(job.spans_temp?.files ?? []);
  let done = true;
  // A mask's words, as they stand in a file: no JSON reading of them.
  const clean = (text: string, sha: string) => !entry ? maskText(text, job.spans_temp?.spans ?? []) : erased.has(sha) ? REPLACEMENT : cleaned(r, text);
  for (const sha of [...(job.candidate_blob_shas_temp ?? [])] as string[]) {
    if (Date.now() > until) return { done: false, faults };
    const [row] = await inOwner(owner, () => sql`select media_type, stored, content from memory.blob where owner_id = memory.owner_default() and sha256 = ${sha}`);
    let bytes: Uint8Array | null = null;
    if (row) {
      try {
        bytes = row.stored === "storage" ? await store.get(sha, owner) : row.content;
      } catch (e) {
        console.error("redact file:", (e as Error).message);
        faults.push({ sha256: sha, fault: "storage" });
        continue;
      }
    }
    // A file that isn't there any more, or isn't text, holds nothing to scrub.
    const text = textOf(bytes), next = text === null ? null : clean(text, sha);
    let file: Parameters<typeof swapFile>[3] | null = null;
    if (next !== null && next !== text) {
      const out = new TextEncoder().encode(next);
      file = { sha: await sha256(out), bytes: out, stored: out.byteLength > store.INLINE_MAX && row.stored === "storage" ? "storage" : "db" };
      if (file.stored === "storage") {
        if (!await announce(owner, file.sha)) {
          done = false;
          continue;
        }
        try {
          await store.put(file.sha, row.media_type, out, owner);
        } catch (e) {
          await abandon(owner, file.sha);
          console.error("redact file:", (e as Error).message);
          faults.push({ sha256: sha, fault: "storage" });
          continue;
        }
      }
    }
    const left = (job.candidate_blob_shas_temp as string[]).filter((s) => s !== sha);
    await inOwner(owner, async () => {
      if (file) await swapFile(sql, owner, sha, file, entry);
      if (file?.stored === "storage") await settled(sql, file.sha);
      const changed = await sql`update memory.redact_job set candidate_blob_shas_temp = ${left}::text[]
        where job_id = ${job.job_id} and step_version = ${job.step_version} and state = 'running' returning 1`;
      if (!changed.length) throw new LostLease();
      const holding = await sql`select distinct entry_id from memory.entry_blob where owner_id = memory.owner_default() and sha256 = ${file?.sha ?? sha}`;
      await rebuildFiles(sql, owner, [...new Set([...ids, ...holding.map((h) => String(h.entry_id))])], await heldFiles(sql, owner));
    }).catch(async (e) => {
      if (file?.stored === "storage") await abandon(owner, file.sha);
      throw e;
    });
    job.candidate_blob_shas_temp = left;
  }
  await buildPending(owner, until);
  return { done, faults };
}

/** Whether a backup is being taken. The archive can't change under it. */
async function exporting() {
  const [r] = await root`select value from memory.setting where name = 'export_active_until'`;
  return Boolean(r?.value) && Date.parse(String(r.value)) > Date.now();
}

/** Rewrites every cold batch that still holds something the owner scrubbed or erased. Reads each batch from Storage itself, never this
 * instance's copy. "wait" puts it off for a backup, for the archive's own sweep, or for time. */
async function rewriteBatches(job: Row, until: number): Promise<"done" | "wait"> {
  const owner: string = job.owner_id;
  if (await exporting()) return "wait";
  const [lease] = await root`insert into memory.setting (name, value) values ('cold_archive_lease', (now() + interval '5 minutes')::text)
    on conflict (name) do update set value = excluded.value where memory.setting.value::timestamptz < now() returning value`;
  if (!lease) return "wait";
  try {
    const clean = new Set<string>(job.batch_cursor?.clean ?? []);
    const [rules, batches] = await inOwner(owner, async () => [await coldRules(sql), await listBatches(sql)] as [ColdRules, Batch[]]);
    const faults: Fault[] = [];
    const todo = batches.filter((b) => !clean.has(b.sha256));
    for (let i = 0; i < todo.length; i += 10) {
      if (Date.now() > until || await exporting()) return "wait";
      for (const read of await readBatches(owner, todo.slice(i, i + 10))) {
        const { batch } = read;
        if ("fault" in read) {
          faults.push({ sha256: batch.sha256, fault: read.fault });
          continue;
        }
        const settled = settledRecords(read.records, rules), bytes = toNdjson(settled);
        if (settled.length === read.records.length && JSON.stringify(settled) === JSON.stringify(read.records)) {
          clean.add(batch.sha256);
          continue;
        }
        try {
          const sha = await replaceBatch(owner, batch, settled.length ? bytes : null);
          if (sha) clean.add(sha);
        } catch (e) {
          faults.push({ sha256: batch.sha256, fault: "storage" });
          console.error("cold batch rewrite:", (e as Error).message);
        }
      }
      job.batch_cursor = { ...(job.batch_cursor ?? {}), clean: [...clean] };
      await save(root, job, { batch_cursor: root.json(job.batch_cursor) });
    }
    if (faults.length) throw new Faults(faults, `${faults.length} archived batches couldn't be read or rewritten.`);
    // Batches the archive wrote before this pass took its lease are all in the list, and it can't write one while the lease is held.
    const ids: string[] = job.target_ids_temp ?? [];
    await inOwner(owner, async () => {
      const used = Object.fromEntries(ids.filter((i) => rules.overlay.has(i)).map((i) => [i, rules.overlay.get(i)!]));
      await sql`delete from memory.cold_redact_overlay o using jsonb_each(${sql.json(used)}) j
        where o.owner_id = memory.owner_default() and o.entry_id = j.key and o.scrubbed_record = j.value`;
    });
    return "done";
  } finally {
    await root`update memory.setting set value = now()::text where name = 'cold_archive_lease' and value = ${lease.value}`.catch(() => {});
  }
}

/** Puts new bytes in a batch's place, or nothing when no note is left in it. The new one is read back before the old one goes. */
async function replaceBatch(owner: string, batch: Batch, bytes: Uint8Array | null): Promise<string | null> {
  const sha = bytes ? await sha256(bytes) : null, inStorage = batch.stored === "storage";
  if (bytes && sha && inStorage) {
    if (!await announce(owner, sha)) throw new Error("An older copy of this batch is still being deleted.");
  }
  try {
    if (bytes && sha && inStorage) {
      await store.put(sha, COLD_ARCHIVE_MEDIA_TYPE, bytes, owner);
      const back = await store.get(sha, owner);
      if (!back || await sha256(back) !== sha) throw new Error("A rewritten batch didn't read back.");
    }
    await inOwner(owner, async () => {
      if (bytes && sha) {
        await sql`insert into memory.blob (sha256, media_type, size, content, stored, created_at)
          values (${sha}, ${COLD_ARCHIVE_MEDIA_TYPE}, ${bytes.byteLength}, ${inStorage ? null : bytes}, ${batch.stored}, ${batch.created_at})
          on conflict (owner_id, sha256) do nothing`;
        if (inStorage) await settled(sql, sha);
      }
      await dropBatch(sql, owner, batch.sha256);
    });
  } catch (e) {
    if (sha && inStorage) await abandon(owner, sha);
    throw e;
  }
  forgetBatch(owner, batch.sha256);
  return sha;
}

/** Takes one batch out of the archive. Its object goes with the next drain. */
export async function dropBatch(db: Sql, owner: string, sha: string) {
  await lockFile(db, owner, sha);
  const [gone] = await db`delete from memory.blob where owner_id = ${owner}::uuid and sha256 = ${sha} and media_type = ${COLD_ARCHIVE_MEDIA_TYPE} returning stored`;
  if (gone?.stored === "storage") await enqueue(db, owner, sha);
  return Boolean(gone);
}

/** One pass over one job. Returns the state it leaves it in. */
async function runJob(job: Row, until: number): Promise<string> {
  const owner: string = job.owner_id;
  const settle = async (set: Row) => {
    await root`update memory.redact_job set ${root(set)}, lease_until = null where job_id = ${job.job_id} and step_version = ${job.step_version} and state = 'running'`;
    return String(set.state ?? "running");
  };
  try {
    // The logs need no Storage, so they come before the files. A file Storage won't give stops neither the other files nor the archive.
    const unread = await readErased(job);
    if (!await scrubLogs(job, until)) return await settle({ last_error: null });
    // Which quest files quote the notes is only known once every one of the notes' own is read.
    const files = unread.length ? { done: false, faults: unread } : await scrubFiles(job, until);
    let batches: "done" | "wait" | Faults;
    try {
      batches = await rewriteBatches(job, until);
    } catch (e) {
      if (!(e instanceof Faults)) throw e;
      batches = e;
    }
    const faults = [...files.faults, ...(batches instanceof Faults ? batches.faults : [])];
    if (faults.length) throw new Faults(faults, `${faults.length} files or archived batches couldn't be read or rewritten.`);
    if (!files.done || batches === "wait") return await settle({ last_error: null });
    if (await drain(owner, until)) throw new Faults([], "Storage didn't delete every file.");
    const [{ n }] = await root`select count(*)::int as n from memory.pending_storage_delete
      where owner_id = ${owner}::uuid and claimed_until is distinct from 'infinity'`;
    if (n) return await settle({ last_error: null });
    return await root.begin(async (tx) => {
      const done = await tx`update memory.redact_job set state = 'completed', finished_at = now(), lease_until = null, target_ids_temp = null, spans_temp = null,
          candidate_blob_shas_temp = null, batch_cursor = null, failed_batches = '[]', last_error = null
        where job_id = ${job.job_id} and step_version = ${job.step_version} and state = 'running' returning counts`;
      if (!done.length) return "running";
      await tx`insert into memory.admin_audit (owner_id, action, target, before, after)
        values (${owner}::uuid, 'redact_completed', ${"redact:" + job.job_id}, null, ${tx.json({ mode: job.mode, ...done[0].counts })})`;
      return "completed";
    });
  } catch (e) {
    if (e instanceof LostLease) return "running";
    const faults = e instanceof Faults ? e.faults : [], lasting = faults.some((f) => f.fault !== "storage");
    const attempts = Number(job.attempts) + 1;
    // The words of an unexpected error may quote a row, so only what is known to be safe is kept.
    const why = e instanceof Faults ? e.message : "An unexpected error stopped the sweep.";
    if (!(e instanceof Faults)) console.error("redact sweep:", e);
    return await settle({
      attempts, last_error: why, failed_batches: root.json(faults), ...(lasting || attempts >= MAX_ATTEMPTS ? { state: "needs_attention" } : {}),
    });
  }
}

/** Requests nobody confirmed in time end here, and what they named goes with them. */
const expire = async () => {
  await root`update memory.cleanup_request set state = 'canceled', target_ids_temp = null, finished_at = now()
    where state = 'pending_confirmation' and expires_at < now()`;
  await root`update memory.redact_job set state = 'canceled', target_ids_temp = null, spans_temp = null, candidate_blob_shas_temp = null, finished_at = now()
    where state = 'pending_confirmation' and expires_at < now()`;
};

/** Everything that waits, for every owner: confirmed redacts, masked copies to make, files to delete. One owner's failure never stops the
 * next. */
export async function sweep(): Promise<Row> {
  const until = Date.now() + PASS_MS, states: Record<string, number> = {};
  await expire();
  // In no order, so an owner whose work fills a pass can't keep the same others waiting every time.
  const owners = await root`select owner_id::text as owner from (
      select owner_id from memory.redact_job where state in ('confirmed', 'running')
      union select owner_id from memory.pending_storage_delete
      union select owner_id from memory.entry_agent_blob where stored = 'pending') x order by random()`;
  let failed = 0;
  for (const { owner } of owners) {
    if (Date.now() > until) break;
    try {
      const jobs = await root`select job_id from memory.redact_job where owner_id = ${owner}::uuid and state in ('confirmed', 'running') order by confirmed_at`;
      for (const { job_id } of jobs) {
        // One pass at a time holds a job. A pass that died gives it up when its lease ends.
        const [job] = await root`update memory.redact_job set state = 'running', step_version = step_version + 1,
            lease_until = now() + make_interval(mins => ${JOB_LEASE_MINUTES})
          where job_id = ${job_id} and state in ('confirmed', 'running') and (lease_until is null or lease_until < now()) returning *`;
        if (!job) continue;
        const state = await runJob(job, until);
        states[state] = (states[state] ?? 0) + 1;
      }
      await buildPending(owner, until);
      failed += await drain(owner, until);
    } catch (e) {
      console.error("redact sweep: an owner's pass failed, going on to the next.", owner, e);
      failed++;
    }
  }
  return { owners: owners.length, jobs: states, failed };
}

// ---------------------------------------------------------------- exports
/** What an export of one owner leaves out: erased and scrubbed notes in cold batches, and what a redact under way has yet to reach. Masks are
 * for agents and never change it. null when there is nothing. */
export type ExportRules = { cold: ColdRules | null; jobs: JobRules[]; held: Set<string> };
export async function exportRules(db: Sql, owner: string): Promise<ExportRules | null> {
  const [has] = await db`select exists (select 1 from memory.redact_tombstone where owner_id = ${owner}::uuid) as marks,
    exists (select 1 from memory.cold_redact_overlay where owner_id = ${owner}::uuid) as overlay`;
  const jobs = await db`select * from memory.redact_job where owner_id = ${owner}::uuid and state = any(${ACTIVE}::text[])`;
  if (!has.marks && !has.overlay && !jobs.length) return null;
  const rules = await coldRules(db, owner);
  return { cold: rules.erased.size || rules.overlay.size ? rules : null, jobs: jobs.map(rulesOf), held: await heldFiles(db, owner) };
}

/** A log row as the export shows it, or null when it is left out. */
export function exportRow(table: string, row: Row, rules: ExportRules | null): Row | null {
  let out: Row = row;
  for (const r of rules?.jobs ?? []) {
    const patch = scrubRow(table, out, r);
    if (patch === null) return null;
    if (Object.keys(patch).length) out = { ...out, ...patch };
  }
  return out;
}

/** A blob row and its bytes as the export shows them. A batch is given without what was erased or scrubbed, under the hash of what it holds
 * then. Bytes that may still hold it and can't be cleaned here are left out, as a file missing from Storage is. */
export async function exportBlob(row: Row, bytes: Uint8Array | null, rules: ExportRules | null): Promise<[Row, Uint8Array | null]> {
  if (!rules || !bytes) return [row, bytes];
  if (rules.held.has(row.sha256)) return [row, null];
  if (!rules.cold || row.media_type !== COLD_ARCHIVE_MEDIA_TYPE) return [row, bytes];
  const records = parseStrict(bytes);
  if (!records) return [row, null];
  const settled = settledRecords(records, rules.cold);
  if (JSON.stringify(settled) === JSON.stringify(records)) return [row, bytes];
  const out = settled.length ? toNdjson(settled) : new Uint8Array();
  return [{ ...row, sha256: await sha256(out), size: out.byteLength }, out];
}

function parseStrict(bytes: Uint8Array): ColdRecord[] | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- restores
type Marks = { entry: Set<string>; spans: Map<string, { sha: string | null; at: number }>; since: number };
const blank = (r: Row, cols: string[]) => Object.fromEntries(cols.filter((c) => r[c]).map((c) => [c, REPLACEMENT]));
/** Rows of the tables that hang on a note, which a restore must skip with it, by the columns that name one. */
const CHILD: Record<string, string[]> = { entry_blob: ["entry_id"], entry_provenance: ["entry_id"], link: ["src", "dst"], co_use: ["src", "dst"], feedback: ["entry_id"] };

/** Keeps what was erased or scrubbed from coming back with an older backup. Rows go in through filter() a table at a time, and settle() makes
 * the agents' copies once a chunk has landed. An owner with no tombstone is loaded as ever. */
export class RestoreGuard {
  private marks = new Map<string, Marks | null>();
  private sources: { owner: string; id: string }[] = [];
  private owners = new Set<string>();
  /** Rows left out. */
  withheld = 0;
  constructor(private readonly db: Sql) {}

  private async of(owner: string): Promise<Marks | null> {
    if (!this.marks.has(owner)) {
      const rows = await this.db`select id_sha256, mode, expected_content_sha256, created_at from memory.redact_tombstone where owner_id = ${owner}::uuid`;
      this.marks.set(owner, rows.length ? {
        entry: new Set(rows.filter((r) => r.mode === "entry").map((r) => String(r.id_sha256))),
        spans: new Map(rows.filter((r) => r.mode === "spans").map((r) => [String(r.id_sha256), { sha: r.expected_content_sha256, at: new Date(r.created_at).getTime() }])),
        since: Math.max(...rows.map((r) => new Date(r.created_at).getTime())),
      } : null);
    }
    return this.marks.get(owner)!;
  }

  async filter(table: string, rows: Row[]): Promise<Row[]> {
    const main = await wen(), out: Row[] = [];
    if (table === "redact_tombstone") this.marks.clear();
    for (const row of rows) {
      const owner = String(row.owner_id ?? main);
      this.owners.add(owner);
      const marks = table === "redact_tombstone" ? null : await this.of(owner);
      const kept = marks ? await this.one(table, row, owner, marks) : row;
      if (kept) out.push(kept);
      else this.withheld++;
    }
    return out;
  }

  private async one(table: string, r: Row, owner: string, marks: Marks): Promise<Row | null> {
    const db = this.db, erased = (id: unknown) => typeof id === "string" && marks.entry.has(idSha(id));
    const old = (at: unknown) => !at || new Date(at as string).getTime() < marks.since;
    // A note scrubbed since this backup was made. Which words went is known to nobody, so the whole older text stays out.
    const stale = (e: Row) => marks.spans.has(idSha(e.id)) && marks.spans.get(idSha(e.id))!.sha !== contentShaOf(e);
    if (table === "entry") {
      if (erased(r.id) || stale(r)) {
        if (r.source_id) this.sources.push({ owner, id: r.source_id });
        return null;
      }
      return erased(r.project) ? { ...r, project: null } : r;
    }
    if (table === "blob") {
      if (marks.entry.has(fileSha(r.sha256))) return null;
      if (r.media_type !== COLD_ARCHIVE_MEDIA_TYPE || !(r.content instanceof Uint8Array)) return r;
      const records = parseStrict(r.content);
      // It can't be told what an unreadable batch holds.
      if (!records) return null;
      const kept = records.filter((c) => !erased(c.id) && !stale(c)).map((c) => without(c, (id) => erased(id)));
      if (!kept.length && records.length) return null;
      if (JSON.stringify(kept) === JSON.stringify(records)) return r;
      const bytes = toNdjson(kept);
      return { ...r, content: bytes, size: bytes.byteLength, sha256: await sha256(bytes) };
    }
    if (table === "forgotten_entry" && erased(r.entry_id)) return null;
    if (table === "amnestic_mask") {
      // A mask quotes what it hides. One that no scrub of its note has gone over since may quote what the scrub took out.
      const time = (at: unknown) => at ? new Date(at as string).getTime() : 0, scrub = marks.spans.get(idSha(r.entry_id));
      return erased(r.entry_id) || scrub && Math.max(time(r.created_at), time(r.checked_at)) < scrub.at ? null : r;
    }
    const there = async (id: string) => (await db`select 1 from memory.entry where owner_id = ${owner}::uuid and id = ${id}`).length > 0;
    if (CHILD[table]) {
      for (const col of CHILD[table]) {
        if (!r[col]) continue;
        // Feedback names notes that may be in the archive, so only an erased one takes it along.
        if (table === "feedback" ? erased(r[col]) : !await there(r[col])) return null;
      }
      if (table === "co_use") {
        const linked = await db`select 1 from memory.link where owner_id = ${owner}::uuid and src = ${r.src} and dst = ${r.dst} and type = ${r.type ?? "co_used"}`;
        if (!linked.length) return null;
      }
    }
    if (table === "entry_blob" || table === "quest_blob") {
      if (!(await db`select 1 from memory.blob where owner_id = ${owner}::uuid and sha256 = ${r.sha256}`).length) return null;
      if (table === "quest_blob" && marks.entry.has(questFileSha(r.sha256))) return null;
      const [kind, holder] = table === "quest_blob" ? ["quest" as const, r.quest_id] : ["entry" as const, r.entry_id];
      return marks.entry.has(nameSha(kind, String(holder), r.name)) ? { ...r, name: `${REPLACEMENT}-${r.sha256.slice(0, 8)}` } : r;
    }
    if (table === "qrel" && erased(r.entry_id)) return null;
    if (table === "quest") {
      const out = { ...r };
      for (const col of ["result_entry", "history_entry"]) if (out[col] && !await there(out[col])) out[col] = null;
      return old(r.created_at) ? { ...out, ...blank(r, ["title", "brief", "done_when", "evidence"]) } : out;
    }
    // What was written before the last redact may quote what it took out, and no hash can find that inside a text. Its text stays out.
    if (table === "message") return { ...r, ...(erased(r.about) ? { about: null } : {}), ...(old(r.created_at) ? blank(r, ["body"]) : {}) };
    if (table === "quest_note" && old(r.created_at)) return { ...r, ...blank(r, ["body"]) };
    if (table === "feedback" && old(r.created_at)) return { ...r, ...blank(r, ["note"]) };
    if (table === "retrieval" && old(r.created_at)) {
      const ids = (v: unknown) => Array.isArray(v) ? v.filter((x) => typeof x === "string" && !erased(x)) : [];
      return { ...r, query: REPLACEMENT, task: r.task ? REPLACEMENT : r.task, packet: null, candidates: [], reaction: null, context: null,
        delivered: ids(r.delivered), rejected: ids(r.rejected), on_trial: ids(r.on_trial) };
    }
    if (table === "event" && old(r.received_at)) return { ...r, payload: {} };
    if (table === "admin_audit") {
      const id = typeof r.target === "string" && r.target.startsWith("entry:") ? r.target.slice(6) : null;
      const target = id !== null && erased(id) ? `entry:${REPLACEMENT}` : r.target;
      return old(r.at) ? { ...r, target, before: null, after: null } : { ...r, target };
    }
    return r;
  }

  /** After a chunk: the masked notes and files agents read, before the transaction shows any of it, and no source only a withheld note had. */
  async settle(): Promise<string[]> {
    const db = this.db, waiting: string[] = [];
    for (const { owner, id } of this.sources) {
      await db`delete from memory.source s where s.owner_id = ${owner}::uuid and s.id = ${id}
        and not exists (select 1 from memory.entry e where e.owner_id = s.owner_id and e.source_id = s.id)`;
    }
    for (const owner of this.owners) {
      const masked = await db`select e.id from memory.entry e where e.owner_id = ${owner}::uuid and exists (select 1 from memory.amnestic_mask m
        where m.owner_id = e.owner_id and m.reverted_at is null and (m.entry_id = e.id or m.entry_id = e.project))`;
      if (!masked.length) continue;
      const ids = masked.map((r) => String(r.id));
      await db`select memory.refresh_agent_view(${owner}::uuid, i) from unnest(${ids}::text[]) i`;
      if ((await rebuildFiles(db, owner, ids)).pending) waiting.push(owner);
    }
    return waiting;
  }
}

/** Tells every instance that what agents see has changed, and drops this one's copy at once. */
export async function agentsChanged(db: Sql, owner: string) {
  await bumpEpoch(db);
  forgetGraph(owner);
}

// ---------------------------------------------------------------- the older delete routes
/** Before a note is deleted on its own: what it replaced is replaced by whatever replaced it, or, when nothing did, goes out of agents' sight
 * with every older note under it. Else deleting the newest of a chain would bring the one before it back. Returns the ids it hid, which
 * the owner can restore at /me. */
export async function keepReplaced(db: Sql, owner: string, id: string): Promise<string[]> {
  const above = await db`select src from memory.link where owner_id = ${owner}::uuid and dst = ${id} and type = 'supersedes'`;
  if (above.length) {
    await db`insert into memory.link (owner_id, src, dst, type) select l.owner_id, u.src, l.dst, 'supersedes' from memory.link l
        join memory.link u on u.owner_id = l.owner_id and u.dst = l.src and u.type = 'supersedes'
      where l.owner_id = ${owner}::uuid and l.src = ${id} and l.type = 'supersedes' and u.src <> l.dst on conflict do nothing`;
    return [];
  }
  const older = await db`with recursive down as (
      select l.dst from memory.link l where l.owner_id = ${owner}::uuid and l.src = ${id} and l.type = 'supersedes'
      union select l.dst from down d join memory.link l on l.owner_id = ${owner}::uuid and l.src = d.dst and l.type = 'supersedes')
    select dst from down where dst <> ${id}
      -- A note something else still replaces is out of sight already.
      and not exists (select 1 from memory.link o where o.owner_id = ${owner}::uuid and o.dst = down.dst and o.type = 'supersedes'
        and o.src <> ${id} and o.src not in (select dst from down))`;
  if (!older.length) return [];
  const group = crypto.randomUUID(), ids = older.map((r) => String(r.dst));
  await db`insert into memory.forgotten_entry (owner_id, forget_group_id, entry_id, actor, reason_code)
    select ${owner}::uuid, ${group}::uuid, i, 'owner', 'newer_note_deleted' from unnest(${ids}::text[]) i on conflict (owner_id, entry_id) where restored_at is null do nothing`;
  await db`delete from memory.entry_embedding where owner_id = ${owner}::uuid and entry_id = any(${ids}::text[])`;
  await bumpEpoch(db);
  return ids;
}

/** The masks of a deleted note, and what they made of it. Its masks quote its words. */
export async function dropCopies(db: Sql, owner: string, id: string) {
  await db`delete from memory.amnestic_mask where owner_id = ${owner}::uuid and entry_id = ${id}`;
  await db`delete from memory.entry_agent_view where owner_id = ${owner}::uuid and entry_id = ${id}`;
  for (const v of await db`delete from memory.entry_agent_blob where owner_id = ${owner}::uuid and entry_id = ${id} returning stored, masked_sha256`) {
    if (v.stored !== "db" && v.masked_sha256) await enqueue(db, owner, v.masked_sha256);
  }
}
