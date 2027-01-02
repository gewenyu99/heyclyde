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
  knowBatch,
  listBatches,
  readBatches,
  toNdjson,
} from "./archive.ts";
import * as store from "./blobs.ts";
import { AUTHOR_ONLY, SELECTOR_KINDS } from "./core/access.ts";
import { VERDICTS } from "./core/feedback.ts";
import { AGENT_CONTEXTS, AGENT_TYPES, ENTRY_CONTEXTS, TRANSFERABILITIES } from "./core/permissions.ts";
import { AUTHORITY, EVIDENCE_KINDS, LINK_TYPES, PATTERNS, SENSITIVITY } from "./core/write-rules.ts";
import { asTenant, root, type Row, type Sql, sql, wen } from "./db.ts";
import { sha256 } from "./embed.ts";
import {
  bumpEpoch,
  CJK,
  coldRules,
  type ColdRules,
  contentShaOf,
  fileSha,
  idSha,
  inBatch,
  joined,
  ledgerSha,
  maskHits,
  admittedLayers,
  type FileLayer,
  maskLayers,
  maskText,
  messageFileSha,
  nameSha,
  put,
  questFileSha,
  type Range,
  REPLACEMENT,
  settledRecords,
  sourceSha,
  without,
} from "./masks.ts";
import { forgetGraph } from "./search.ts";

/** Job states that still work on something. */
export const ACTIVE = ["confirmed", "running", "needs_attention"];
const JOB_LEASE_MINUTES = 10, PASS_MS = 100_000, RELEASE_MS = 20_000, MAX_ATTEMPTS = 3, LOG_PAGE = 500;
const UNEXPECTED = "An unexpected error stopped the sweep.";
/** Minutes a job waits after this many passes in a row that Storage failed: until the next sweep at first, then longer, an hour at most. */
export const waitAfter = (failed: number) => failed <= 5 ? 0 : Math.min(60, 5 * 2 ** (failed - 5));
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
        and not exists (select 1 from memory.message_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256)
      returning stored, staging_key`;
    if (!row) continue;
    gone.push(sha);
    if (row.stored === "storage") await enqueue(db, owner, sha);
    if (row.staging_key) {
      await db`insert into memory.pending_storage_delete (owner_id, sha256, bucket_which, storage_key) values (${owner}::uuid, ${sha}, 'verified', ${row.staging_key})
        on conflict (owner_id, sha256, bucket_which) do update set storage_key = excluded.storage_key`;
    }
  }
  return gone;
}

const RELEASED_AT_ONCE = 200;
export async function releaseDropped(until: number): Promise<number> {
  let freed = 0;
  for (let after = 0; Date.now() < until;) {
    const page = await root`select owner_id::text as owner, sha256, array_agg(id::text) as ids, max(id) as last from (
        select * from memory.blob_release where id > ${after} order by id limit ${RELEASED_AT_ONCE}) r group by 1, 2 order by 1, 2`;
    if (!page.length) break;
    for (const r of page) {
      try {
        freed += await root.begin(async (tx) => {
          const gone = await releaseFiles(tx, r.owner, [r.sha256]);
          await tx`delete from memory.blob_release where id = any(${r.ids}::bigint[])`;
          return gone.length;
        });
      } catch (e) {
        console.error("released file:", (e as Error).name, (e as { code?: string }).code ?? "");
      }
    }
    after = Math.max(...page.map((r) => Number(r.last)));
  }
  return freed;
}

/** The text of a file, or null when it isn't text. */
export function textOf(bytes: Uint8Array | null): string | null {
  const text = bytes ? store.utf8(new Uint8Array(bytes)) : null;
  return text === null || text.includes("\0") ? null : text;
}
const BINARY = /^(image|video|audio|font)\/|^application\/(pdf|zip|gzip|x-tar|x-7z-compressed|vnd\.)/;
/** Whether a Storage file may hold text, by what its row says. Its bytes have the last word. */
export const maybeText = (f: Row) => (store.isText(f.media_type) || !BINARY.test(f.media_type)) && Number(f.size) <= store.SCAN_MAX;

function fileLayers(db: Sql, alias: "x" | "v") {
  return db`(select coalesce(jsonb_agg(jsonb_build_object('ids', l.ids, 'spans', l.spans, 'all', l.own, 'by', l.by)
    order by l.created_at, l.own, l.by), '[]') from (
      select m.created_at, m.applied_by = 'owner' as own, split_part(m.applied_by, '|', 1) as by,
        array_agg(distinct m.id order by m.id) as ids, jsonb_agg(distinct s.v order by s.v) as spans
      from memory.amnestic_mask m cross join lateral jsonb_array_elements_text(m.spans) s(v)
      where m.owner_id = ${db(alias)}.owner_id and m.entry_id = ${db(alias)}.entry_id
        and m.reverted_at is null and 'artifacts' = any(m.fields)
      group by 1, 2, 3) l)`;
}

/** Makes the masked copies of these live notes' files again from the active masks. Text in Postgres is masked at once. A file in Storage is
 * marked "pending", which keeps it from agents until buildPending has its copy. `hold` keeps files a redact still has to scrub from
 * them too. Says how many files no mask can reach. */
export async function rebuildFiles(db: Sql, owner: string, ids: string[], hold: ReadonlySet<string> = new Set()): Promise<{ pending: number; binary: number }> {
  const out = { pending: 0, binary: 0 };
  if (!ids.length) return out;
  const files = await db`select x.entry_id, x.name, x.sha256, b.media_type, b.size, b.stored, b.content,
      ${fileLayers(db, "x")} as layers, v.admitted_masks, v.stored as was, v.original_sha256 as original, v.masked_sha256 as was_sha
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
    if (f.was && f.was !== "db" && f.was_sha && f.was_sha !== copy?.sha) await enqueue(db, owner, f.was_sha);
    if (!copy) {
      if (f.was) await db`delete from memory.entry_agent_blob where owner_id = ${owner}::uuid and entry_id = ${f.entry_id} and name = ${f.name}`;
      continue;
    }
    const active = new Set<string>(f.layers.flatMap((l: FileLayer) => l.all ? [] : l.ids));
    const admitted = copy.stored === "pending" && f.original === f.sha256
      ? f.admitted_masks.filter((id: string) => active.has(id)) : [];
    await db`insert into memory.entry_agent_blob (owner_id, entry_id, name, original_sha256, masked_sha256, masked_size, media_type, stored, content, admitted_masks)
      values (${owner}::uuid, ${f.entry_id}, ${f.name}, ${f.sha256}, ${copy.sha}, ${copy.content?.byteLength ?? null}, ${f.media_type}, ${copy.stored}, ${copy.content}, ${admitted}::uuid[])
      on conflict (owner_id, entry_id, name) do update set admitted_masks = excluded.admitted_masks, original_sha256 = excluded.original_sha256, masked_sha256 = excluded.masked_sha256,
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
    return (await sql`select v.entry_id, v.name, v.original_sha256, v.admitted_masks, b.media_type, b.stored, b.content,
        ${fileLayers(sql, "v")} as layers
      from memory.entry_agent_blob v join memory.blob b on b.owner_id = v.owner_id and b.sha256 = v.original_sha256
      where v.owner_id = memory.owner_default() and v.stored = 'pending' order by v.updated_at limit 200`).filter((r) => !held.has(r.original_sha256));
  });
  for (const f of waiting) {
    if (Date.now() > until) break;
    try {
      const bytes = f.stored === "storage" ? store.storageOn() ? await store.get(f.original_sha256, owner) : null : f.content as Uint8Array;
      if (!bytes) continue;
      // What a file in Storage says wasn't known when it was masked, so agents' limit on how much of it they may hide is kept here.
      const text = textOf(bytes);
      const admission = text !== null && f.stored === "storage"
        ? admittedLayers(text, f.layers, f.admitted_masks) : { layers: f.layers, ids: [] };
      const masked = text === null ? null : maskLayers(text, admission.layers);
      const same = masked === text;
      const copy = same ? null : new TextEncoder().encode(masked!), sha = copy ? await sha256(copy) : null;
      const large = Boolean(copy && (copy.byteLength > store.INLINE_MAX || f.stored === "storage"));
      const mine = (db: Sql) =>
        db`select masked_sha256 from memory.entry_agent_blob v where owner_id = memory.owner_default() and entry_id = ${f.entry_id} and name = ${f.name}
          and stored = 'pending' and original_sha256 = ${f.original_sha256}
          and ${fileLayers(db, "v")} = ${db.json(f.layers)} for update`;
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
        else await sql`update memory.entry_agent_blob set admitted_masks = ${admission.ids}::uuid[], masked_sha256 = ${sha}, masked_size = ${copy!.byteLength}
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

/** Another pass has the file this one wrote, and may be deleting it. */
class LostFile extends Error {}
/** Says a file is about to be written to Storage: it goes on the list of files to delete, held for as long as the write may take, so what a
 * crash leaves behind is found there. The transaction that starts to use it takes it off (settled). Returns the claim, the exact time it
 * ends as Postgres writes it, since a Date would drop its microseconds, or null while a delete of the same bytes is under way. */
const announce = (owner: string, sha: string): Promise<string | null> =>
  inOwner(owner, async () => {
    await lockFile(sql, owner, sha);
    const [row] = await sql`insert into memory.pending_storage_delete (sha256, claimed_until) values (${sha}, clock_timestamp() + interval '10 minutes')
      on conflict (owner_id, sha256, bucket_which) do update set claimed_until = excluded.claimed_until
        where memory.pending_storage_delete.claimed_until is null or memory.pending_storage_delete.claimed_until < now() returning claimed_until::text as claim`;
    return row ? String(row.claim) : null;
  });
/** Takes a written file off the list, in the transaction that starts to use it. If the claim isn't this pass's any more, a drain may have
 * deleted the file, so nothing may point at it. */
async function settled(db: Sql, sha: string, claim: string) {
  const mine = await db`delete from memory.pending_storage_delete where owner_id = memory.owner_default() and sha256 = ${sha} and bucket_which = 'final'
    and claimed_until = ${claim}::text::timestamptz returning 1`;
  if (!mine.length) throw new LostFile("Another pass took over a file this one wrote.");
}
/** Nothing came of the write, so the next drain may delete what it left. */
const abandon = (owner: string, sha: string, claim: string) =>
  inOwner(owner, () => sql`update memory.pending_storage_delete set claimed_until = null
    where owner_id = memory.owner_default() and sha256 = ${sha} and claimed_until = ${claim}::text::timestamptz`).catch(() => {});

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
  await db`update memory.message_blob set sha256 = ${file.sha} where owner_id = ${owner}::uuid and sha256 = ${old}`;
  const gone = await releaseFiles(db, owner, [old]);
  if (questsOnly) await mark(db, owner, [questFileSha(old), messageFileSha(old)]);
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
      const [item] = await sql`select id, sha256, bucket_which, storage_key from memory.pending_storage_delete
        where owner_id = memory.owner_default() and id > ${after} and (claimed_until is null or claimed_until < now()) order by id limit 1`;
      if (!item) return null;
      await lockFile(sql, owner, item.sha256);
      const [used] = item.bucket_which === "final"
        ? await sql`select 1 from memory.blob where owner_id = memory.owner_default() and sha256 = ${item.sha256}
            union all select 1 from memory.entry_agent_blob where owner_id = memory.owner_default() and masked_sha256 = ${item.sha256} limit 1`
        : item.bucket_which === "verified"
        ? await sql`select 1 from memory.blob where owner_id = memory.owner_default() and staging_key = ${item.storage_key}` : [];
      if (used) {
        await sql`delete from memory.pending_storage_delete where id = ${item.id}`;
        return { ...item, used: true };
      }
      // The row was read before the lock, and another pass may have claimed it for a file it is writing meanwhile.
      const claimed = await sql`update memory.pending_storage_delete set claimed_until = now() + interval '3 minutes'
        where id = ${item.id} and (claimed_until is null or claimed_until < now()) returning id`;
      return { ...item, used: !claimed.length };
    }) as Row | null;
    if (!next) break;
    after = Number(next.id);
    if (next.used) continue;
    let error: string | null = null;
    try {
      if (!store.storageOn()) throw new Error("This memory has no file storage to delete from.");
      if (next.bucket_which === "verified") await store.removeStaged(owner, next.storage_key);
      else await store.remove(next.sha256, owner, next.bucket_which);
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
/** What a job takes out of the logs. words go wherever they stand in a text, and secrets where they aren't part of a longer word or number. A
 * sentence or line with one of the pieces in it quotes an erased note, and goes. whole are too short to look for inside a text, and only count
 * as all of it. names are the erased notes' files', which only the logs of tool calls are searched for. */
export type JobRules = { mode: "spans" | "entry"; ids: ReadonlySet<string>; words: string[]; secrets: string[]; whole: ReadonlySet<string>; names: string[]; pieces: string[]; index: Index };
/** Pieces by how many of their first characters are the key, then by those. Most keys have one piece. */
type Index = Map<number, Map<string, string | { lengths: number[]; all: Set<string> }>>;

const escaped = (s: string) => JSON.stringify(s).slice(1, -1);
/** A string as it stands, and as it reads inside JSON text and inside JSON in JSON text. */
const variants = (s: string) => [...new Set([s, escaped(s), escaped(escaped(s))])];
/** A secret as it stands, and as it reads in a URL. */
const urlForms = (s: string) => {
  try {
    const coded = encodeURIComponent(s);
    return [...new Set([s, coded, coded.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase()), coded.replaceAll("%20", "+")])];
  } catch {
    // Half of a character pair has no form in a URL.
    return [s];
  }
};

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
/** The index finds a piece by its first 16 characters, or 8 for the short ones Chinese has. A line longer than LINE is looked for by its start. */
const KEY = 16, SHORT_KEY = 8, LINE = 400;

/** What a text calls a password, a token or a code: the label when it can only name a secret, what is between, and the value, in quotes or not. */
const NAMED = new RegExp("(?<![a-z])(?:(pass(?:wd|word|phrase|code)?|pwd?|secret|(?:api|access|private|secret)[ _-]?key|credentials?|密码|密碼|口令)|(pin|token|code))" +
  "[\"'`]?\\s*((?:\\b(?:is|are)\\b|是|为)?\\s*(?:-+>|=+>|→|[:=：]+)|\\b(?:is|are)\\b|是|为)\\s*(?:(?:Bearer|Basic)\\s+)?" +
  "(?:([\"'`])(.{1,200}?)\\4|“([^”\\n]{1,200})”|[\"'`]?([^\\s\"'`,;，。；]+))", "giu");
/** The password in "credentials: name / password". */
const LOGIN = /(?<![a-z])credentials?["'`]?\s*(?:[:=：]+|\b(?:is|are)\b)\s*["'`]?[^\s:/|"'`]{1,80}\s*[:/|]\s*([^\s"'`,;]+)/giu;
/** The one in "login: name / password". A path or an address after "login:" has no spaces around its slash. */
const SIGN_IN = /(?<![a-z])(?:log-?in|sign-?in|account|user(?:name)?)["'`]?\s*(?:[:=：]+|\bis\b)\s*["'`]?[^\s:/|"'`]{1,80}["'`]?\s+[/|]\s+["'`]?([^\s"'`,;]+)/giu;
/** A PIN is digits alone, and shorter than any other secret. In capitals it needs nothing between it and them. */
const PIN = /(?<![a-z])(?:pin|passcode)(?:[ _-]?(?:code|number))?["'`]?\s*(?:(?:\bis\b\s*)?(?:-+>|=+>|→|[:=：]+)|\bis\b|是|为)\s*["'`“]?(\d{4,12})(?!\w|[-/:.]\d)/giu;
const PIN_BARE = /\bPIN\s+(\d{4,12})(?!\w|[-/:.]\d)/g;
/** A password right after its label: "wifi password hunter22x", "user bob, pass hunter22x". "pass" is a verb too. */
const BARE = /(?<![a-z])(pass(?:wd|word|phrase|code)?|pwd)\s+["'`“]?([^\s"'`“”,;，。；]+)/giu;
const VERB_BEFORE = /\b(?:tests?|checks?|suites?|jobs?|runs?|must|should|to|we|you|I|can|could|will|would|that|all|they|now|don't|not|never|always|then|every|each|first|second|one)\s+$/i, VERB_AFTER = /^["'`]?\s+(?:to|into|through)\b/i;
/** Chinese puts no space there. What is counted after it ("密码12345次") is no password. */
const CJK_BARE = /(?:密码|密碼|口令)\s*["'`“「]?([\x21-\x7e]{4,200})/gu, COUNTED = /^[位次年月日天个個]/u;
/** What is said about passwords, and other words with a digit in them that a text may have after one. */
const ABOUT = /^(argon2\w*|bcrypt\w*|scrypt\w*|pbkdf2\w*|aes[-\d]*|sha.*|md5|[0-9a-f]{7,40}|(19|20)\d{6}(\d{6})?|\d+[-_]?(st|nd|rd|th|bits?|chars?|x|ms|s|min|h|d|days?|times)|.*\.[a-z]{1,4}\d?)$/i;
/** Whether a word right after "password" is one. Nothing else says so there, so it has to look more like a secret than after a colon. */
const bareSecret = (s: string, sure: boolean) =>
  s.length >= 6 && !/^[-$*]|[/=\\<>|(){}[\]]/.test(s) && !ABOUT.test(s) && !COMMON_NAME.test(s) &&
  (/^\d+$/.test(s) ? sure && s.length >= 8 : /[a-z]/i.test(s) && /[\d@#$%^&]/.test(s)) && secretLike(s, true, false);
/** Versions, languages and models, which any text may name after "code:" or "token:". */
const COMMON_NAME = /^(v?\d+(\.\d+)+([-+][\w.]+)?|(es|ecma|python|py|node|deno|java|go|php|ruby|swift|rust|kotlin|c|gcc|net|ubuntu|debian|windows|macos|ios|android|postgres|pg|mysql|tls|ipv|iso|rfc)[-_]?v?\d[\d.]*|(gpt|claude|gemini|gemma|llama|mistral|qwen|deepseek|grok)[-_][\w.-]+)$/i;
const KEY_START = /^(sk|pk|rk|gh[opsu]|github_pat|glpat|xox[abprs]|whsec)[_-].{6}/i, PLACEHOLDER = /(^|[_-])(your|example|placeholder|change|not|none|todo|required|optional|missing|env)([_-]|$)/i;
/** Whether it looks like a secret. An ordinary word after "password:" isn't one: it would be taken out of every text that has it. `sure` is for
 * a label that can only name a secret, and `given` for a value right after a colon, not in a sentence about it. */
function secretLike(s: string, sure: boolean, given: boolean) {
  if (s.length < (sure ? 5 : 6) || s.length > 4000 || /:\/\/|^[\/~$<{[]|[(){}]|@.+\./.test(s) || /^(sha-?\d+|md5|base64|utf-?\d+|u?int\d+|oauth2?|http\d?)$/i.test(s)) return false;
  if (/^\d{1,4}([-./:]\d{1,4})+$/.test(s) || !sure && COMMON_NAME.test(s)) return false;
  return /\d|[!@#$%^&*+~?]/.test(s) || /[b-df-hj-np-tv-xz]{6}/i.test(s) || KEY_START.test(s) || sure && given && /^[a-z]+([_-][a-z]+)+$/i.test(s) && s.length >= 12 && !PLACEHOLDER.test(s);
}
/** A value without the end of its sentence or bracket. */
const unended = (s: string) => s.replace(/[.!?:)\]}>]+$/, "");
/** The secrets a text names, each as it stands there. */
function secretsIn(t: string): string[] {
  const out: string[] = [];
  for (const [, sure, label, between, , quoted, curly, bare] of t.matchAll(NAMED)) {
    const said = (quoted ?? curly)?.trim().replace(/^(Bearer|Basic)\s+/i, "");
    // Words in quotes are a passphrase. Without quotes nothing says where one ends.
    if (said && /\s/.test(said)) {
      if (sure && said.length >= 5) out.push(said);
      continue;
    }
    const s = said ?? unended(bare);
    // A commit is a code any text may name.
    if (label?.toLowerCase() === "code" && /^(?=.*[a-f])[0-9a-f]{7,40}$/i.test(s)) continue;
    // An arrow gives a password, and only maps a "code" or a "token" to something.
    const arrow = /->|→/.test(between);
    if (!(arrow && !sure) && secretLike(s, Boolean(sure), !arrow && /[:=：]/.test(between))) out.push(s);
  }
  for (const [, said] of [...t.matchAll(LOGIN), ...t.matchAll(SIGN_IN)]) {
    const s = unended(said);
    if (secretLike(s, true, false)) out.push(s);
  }
  for (const [, digits] of [...t.matchAll(PIN), ...t.matchAll(PIN_BARE)]) out.push(digits);
  for (const m of t.matchAll(BARE)) {
    const sure = m[1].toLowerCase() !== "pass", s = unended(m[2]);
    if (!sure && (VERB_BEFORE.test(t.slice(Math.max(0, m.index - 20), m.index)) || VERB_AFTER.test(t.slice(m.index + m[0].length, m.index + m[0].length + 12)))) continue;
    if (bareSecret(s, sure)) out.push(s);
  }
  for (const m of t.matchAll(CJK_BARE)) {
    const s = unended(m[1].replace(/["'`,;].*$/, ""));
    if (/^[:=\-]/.test(s) || COUNTED.test(t.slice(m.index + m[0].length, m.index + m[0].length + 1)) || ABOUT.test(s) && !/^\d+$/.test(s)) continue;
    if (/^\d{4,}$/.test(s) || secretLike(s, true, false)) out.push(s);
  }
  return out;
}

/** The pieces of an erased note's texts that give a quote of it away, whole of each: its sentences and lines, and windows over all of it. And
 * the secrets it names, which are looked for by themselves. */
export function piecesOf(texts: (string | null | undefined)[]): { pieces: string[]; whole: string[]; secrets: string[] } {
  const pieces = new Set<string>(), whole = new Set<string>(), secrets = new Set<string>();
  for (const raw of texts) {
    const t = (raw ?? "").trim();
    if (t.length < 2) continue;
    for (const s of secretsIn(t)) secrets.add(s);
    if (t.length < (CJK.test(t) ? CJK_QUOTE : QUOTE)) {
      whole.add(t);
      continue;
    }
    // A title like "Deployment checklist" says too little to be a quote.
    if (t.length <= 80) (tells(t) ? pieces : whole).add(t);
    for (const line of t.split(/\n+|(?<=[.!?;])\s+|(?<=[。！？；])/)) {
      const s = line.replace(/^[\s\-*#>|]+/, "").replace(/[\s.!?;。！？；]+$/, "");
      if (tells(s)) pieces.add(s.slice(0, LINE));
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
  return { pieces: [...pieces], whole: [...whole], secrets: [...secrets] };
}

function indexOf(pieces: string[]): Index {
  const index: Index = new Map();
  for (const p of pieces.flatMap((p) => /["\\\u0000-\u001f]/.test(p) ? variants(p) : [p])) {
    const key = p.length < KEY ? SHORT_KEY : KEY, at = p.slice(0, key);
    if (!index.has(key)) index.set(key, new Map());
    const had = index.get(key)!.get(at);
    if (had === undefined) index.get(key)!.set(at, p);
    else if (typeof had !== "string") had.all.add(p);
    else if (had !== p) index.get(key)!.set(at, { lengths: [], all: new Set([had, p]) });
  }
  for (const starts of index.values()) {
    for (const b of starts.values()) if (typeof b !== "string") b.lengths = [...new Set([...b.all].map((p) => p.length))].sort((x, y) => y - x);
  }
  return index;
}

export function rulesOf(job: Row): JobRules {
  const ids = new Set<string>(job.target_ids_temp ?? []), none = { secrets: [], pieces: [], names: [], index: new Map() as Index };
  // A note deleted at /me leaves the archive the same way, and the logs keep what they said of it.
  if (job.spans_temp?.archive_only) return { mode: "spans", ids: new Set(), words: [], whole: new Set(), ...none };
  if (job.mode === "spans") return { mode: "spans", ids, words: (job.spans_temp?.spans ?? []).flatMap(variants), whole: new Set(), ...none };
  // What the notes that stay say too (saidElsewhere) is no sign of a quote of this one.
  const said = piecesOf(job.spans_temp?.texts ?? []), common = new Set<string>(job.spans_temp?.common ?? []), own = (s: string) => !common.has(s);
  const pieces = said.pieces.filter(own);
  return {
    mode: "entry", ids, words: [...ids].filter((i) => i.length >= ID_CONTAINED), secrets: [...new Set(said.secrets.filter(own).flatMap(urlForms).flatMap(variants))],
    whole: new Set([...ids, ...said.whole.filter(own)]), names: job.spans_temp?.names ?? [], pieces, index: indexOf(pieces),
  };
}

/** Gives every piece that stands in a text, as it is or as JSON text has it, until `found` says it has enough. The text is gone over once,
 * whatever number of pieces share a start. */
function eachPiece(r: JobRules, s: string, found: (at: number, piece: string) => boolean | void) {
  for (const [key, starts] of r.index) {
    for (let i = 0; i + key <= s.length; i++) {
      const hit = starts.get(s.slice(i, i + key));
      if (hit === undefined) continue;
      if (typeof hit === "string") {
        if (s.startsWith(hit, i) && found(i, hit)) return;
        continue;
      }
      for (const n of hit.lengths) {
        const p = s.slice(i, i + n);
        if (p.length === n && hit.all.has(p) && found(i, p)) return;
      }
    }
  }
}
const word = (c: string | undefined) => c !== undefined && /[A-Za-z0-9]/.test(c);
/** The end of a terminal's colour code, as it is or as a program or JSON writes it, and of a character as a URL writes it, once or twice over. */
const CODE_END = /(?:(?:\x1b|\\+(?:u001b|u\{1b\}|x1b|033|e))\[[0-9;:?]*[A-Za-z]|%(?:25)*([0-9A-F]{2}))$/i;
/** Whether what comes before i ends in a letter or digit of a longer word. The m of a colour code, the 0 of %20 and the n of a line break in
 * JSON text are none. The A of %41 is one. */
function joinedBefore(s: string, i: number): boolean {
  if (!word(s[i - 1]) || /[nrt]/.test(s[i - 1]) && s[i - 2] === "\\") return false;
  const code = CODE_END.exec(s.slice(Math.max(0, i - 40), i));
  return !code || code[1] !== undefined && word(String.fromCharCode(parseInt(code[1], 16)));
}
/** Where a secret stands by itself. 471108 is in "the code 471108" and not in "invoice 9471108" or "471108.50". */
function standing(s: string, secret: string): Range[] {
  const number = /^\d+$/.test(secret), short = number && secret.length < 6;
  return maskHits(s, [secret]).filter(([from, to]) => {
    if (word(s[from]) && joinedBefore(s, from) || word(s[to]) && word(s[to - 1])) return false;
    const before = s.slice(Math.max(0, from - 2), from), after = s.slice(to, to + 2);
    // A PIN of four digits is no year in a date and no port in an address.
    return !(number && (/^\.\d/.test(after) || /\d\.$/.test(before)) || short && (/^[-/:]\d/.test(after) || /\d[-/:]$/.test(before)));
  });
}
/** A text without the job's words and secrets. */
const worded = (r: JobRules, s: string): string =>
  r.secrets.length ? put(s, joined([...maskHits(s, r.words), ...r.secrets.flatMap((w) => standing(s, w))])) : maskText(s, r.words);
/** Whether a text quotes the erased notes. */
export function quotes(r: JobRules, s: string): boolean {
  let any = r.whole.has(s.trim());
  if (!any) eachPiece(r, s, () => any = true);
  return any;
}

/** How far a sentence or line is followed from a quote in it, and how much of a neighbour a quote may touch by chance. */
const REACH = 300, TOUCH = 4;
/** Whether a sentence or a line starts at i. A line may end in the two characters JSON text has for it. */
const startsAt = (s: string, i: number) =>
  i <= 0 || i >= s.length || s[i - 1] === "\n" || /[。！？；]/.test(s[i - 1]) || s[i - 1] === "n" && s[i - 2] === "\\" ||
  /\s/.test(s[i - 1]) && /[.!?;]/.test(s[i - 2] ?? "");
/** A quote with the rest of the sentence or line it is in. In one with no end near, only the words around it. */
function around(s: string, [from, to]: Range): Range {
  let a = from, b = to;
  for (let i = Math.min(from + TOUCH, to - 1); i > from && !startsAt(s, a); i--) if (startsAt(s, i)) a = i;
  for (let i = Math.max(to - TOUCH, a + 1); i < to && !startsAt(s, b); i++) if (startsAt(s, i)) b = i;
  while (!startsAt(s, a) && a > from - REACH) a--;
  while (!startsAt(s, b) && b < to + REACH) b++;
  if (!startsAt(s, a)) a = from - (/\s(.*)$/s.exec(s.slice(a, from))?.[1].length ?? 0);
  if (!startsAt(s, b)) b = to + (/^(.*)\s/s.exec(s.slice(to, b))?.[1].length ?? 0);
  const said = s.slice(a, b), end = said.replace(/(\s|\\n)+$/, "").length;
  return [a + said.search(/\S/), a + end];
}
/** A text without the sentences and lines that quote the erased notes. */
function withoutQuotes(r: JobRules, s: string): string {
  const hits: Range[] = [];
  eachPiece(r, s, (at, p) => {
    hits.push([at, at + p.length]);
  });
  if (!hits.length) return s;
  const out: Range[] = [];
  for (const next of joined(joined(hits).map((h) => around(s, h)))) {
    const last = out[out.length - 1];
    // Sentences next to each other leave one mark. Lines stay lines.
    if (last && /^[ \t]*$/.test(s.slice(last[1], next[0]))) last[1] = next[1];
    else out.push(next);
  }
  return put(s, out);
}
/** A text as the job leaves it: without its words, and without what quotes an erased note. The rest of it stays. */
export const cleaned = (r: JobRules, s: string): string =>
  r.mode === "spans" ? maskText(s, r.words) : r.whole.has(s.trim()) ? REPLACEMENT : worded(r, withoutQuotes(r, s));

/** How much of the files of the notes that stay is gone over, smallest first. */
const COMMON_FILES = 8_000_000;
/** Which of an erase's pieces the notes that stay say too, archived ones included. A licence's lines, or how every report starts, are in many
 * notes, and a message that has them quotes none. Files in Storage aren't read for this. */
export async function saidElsewhere(db: Sql, owner: string, job: Row, cold: Row[]): Promise<string[]> {
  const r = rulesOf(job), ids: string[] = job.target_ids_temp ?? [], common = new Set<string>();
  if (!r.pieces.length && !r.secrets.length && r.whole.size === r.ids.size) return [];
  const see = (s: string | null | undefined) => {
    if (!s) return;
    if (r.whole.has(s.trim())) common.add(s.trim());
    for (const w of r.secrets) if (standing(s, w).length) common.add(w);
    eachPiece(r, s, (_, p) => {
      common.add(p);
    });
  };
  for (const c of cold) if (!r.ids.has(c.id)) [c.title, c.body, c.evidence].forEach(see);
  for (let after = "";;) {
    const rows = await db`select id, title, body, evidence from memory.entry where owner_id = ${owner}::uuid and id > ${after} and not (id = any(${ids}::text[])) order by id limit 1000`;
    for (const e of rows) [e.title, e.body, e.evidence].forEach(see);
    if (rows.length < 1000) break;
    after = rows[rows.length - 1].id;
  }
  const files = await db`select b.sha256, b.size from memory.blob b where b.owner_id = ${owner}::uuid and b.stored = 'db'
    and exists (select 1 from memory.entry_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256 and not (x.entry_id = any(${ids}::text[]))) order by b.size, b.sha256`;
  let left = COMMON_FILES;
  for (let i = 0; i < files.length && left > 0; i += 50) {
    const page = files.slice(i, i + 50).filter((f) => (left -= Number(f.size)) >= 0).map((f) => String(f.sha256));
    for (const b of await db`select content from memory.blob where owner_id = ${owner}::uuid and sha256 = any(${page}::text[])`) see(textOf(b.content));
  }
  return [...common];
}

/** What a job does to one file that quests hold. */
export type QuestFile = { sha256: string; on: { quest_id: string; name: string }[]; sent: { message_id: string; name: string }[]; how: "replaced" | "lines_removed" | "read_later"; text?: string };
/** What a job does to the files quests hold. Only a file in `own`, the erased notes' own, goes whole. One a note that stays holds too is that
 * note's, and stays. A file in Storage, every one with `later`, and what is over the size gone through at once are left to the sweep. */
export async function questFiles(db: Sql, owner: string, clean: (text: string) => string,
  opts: { own?: ReadonlySet<string>; kept?: ReadonlySet<string>; later?: boolean } = {}): Promise<QuestFile[]> {
  const out: QuestFile[] = [];
  let left = MAX_SCAN;
  for (const f of await db`select b.sha256, b.media_type, b.size, b.stored, b.content, coalesce(q.held, '[]') as held, coalesce(m.sent, '[]') as sent from memory.blob b
      left join (select owner_id, sha256, jsonb_agg(jsonb_build_object('quest_id', quest_id::text, 'name', name) order by quest_id, name) as held
        from memory.quest_blob where owner_id = ${owner}::uuid group by 1, 2) q on q.owner_id = b.owner_id and q.sha256 = b.sha256
      left join (select owner_id, sha256, jsonb_agg(jsonb_build_object('message_id', message_id::text, 'name', name) order by message_id, name) as sent
        from memory.message_blob where owner_id = ${owner}::uuid group by 1, 2) m on m.owner_id = b.owner_id and m.sha256 = b.sha256
      where b.owner_id = ${owner}::uuid and (q.sha256 is not null or m.sha256 is not null) order by b.sha256`) {
    const own = opts.own?.has(f.sha256), at = { sha256: String(f.sha256), on: f.held, sent: own ? [] : f.sent };
    if (own && !f.held.length) continue;
    if (!own && opts.kept?.has(f.sha256)) continue;
    if (f.stored === "storage" || opts.later || f.size > left) {
      if (maybeText(f)) out.push({ ...at, how: "read_later" });
      continue;
    }
    left -= f.size;
    const text = textOf(f.content), next = text === null ? null : own ? REPLACEMENT : clean(text);
    if (next !== null && next !== text) out.push({ ...at, how: own ? "replaced" : "lines_removed", text: next });
  }
  return out;
}

type LogTable = { text?: Record<string, number>; json?: string[]; whole?: boolean };
/** Every table that logs what agents and the owner did, its text columns with their length limits (0 for none) and its JSON ones. `whole`
 * blanks a text that holds a piece of an erased note, rather than only the piece. */
const LOGS: Record<string, LogTable> = {
  admin_audit: { json: ["before", "after"], whole: true },
  retrieval: { text: { query: 0, task: 0, packet: 0, degraded: 0, scope: 0 }, json: ["candidates", "delivered", "rejected", "context", "reaction", "on_trial"], whole: true },
  shadow_retrieval: { json: ["ranking", "delivered"], whole: true },
  event: { json: ["payload"], whole: true },
  message: { text: { body: 0 } },
  quest: { text: { title: 120, brief: 500, done_when: 300, evidence: 2000, project: 0, dedup_key: 200 } },
  quest_note: { text: { body: 2000 } },
  feedback: { text: { note: 0 } },
  confidence_log: { text: { reason: 0 } },
  grant_audit: { text: { reason: 500 }, json: ["old_state", "new_state"], whole: true },
  // Not logs, but a reason stands in them as grant_audit has it. Their names and tags stay: agents and rules go by those.
  access_group: { text: { reason: 500 }, whole: true },
  principal_policy: { text: { reason: 500 }, whole: true },
  access_request: { text: { reason: 500 }, json: ["entry_ids", "granted"], whole: true },
  access_group_join_request: { text: { reason: 500 }, whole: true },
  quest_transcript_turn: { text: { content: 0 }, whole: true },
  quest_directive: { text: { summary: 500 }, json: ["spec_json"] },
  quest_event: { json: ["payload_json"], whole: true },
  observer_alert: { text: { detail: 1000 }, whole: true },
};
export const LOG_TABLES = Object.keys(LOGS);
/** What a table's rows are gone through by. */
const REDACTED_CONTENT_SHA256 = "017ad73325fcf108a972edac618f9edfc957c5b1de10f8b371b0a8bfa4f59e2d";
const keyOf = (table: string) =>
  table === "principal_policy" ? "principal"
  : table === "quest_transcript_turn" ? "turn_id"
  : table === "quest_directive" ? "directive_id"
  : table === "quest_event" ? "seq"
  : table === "observer_alert" ? "alert_id"
  : "id";
/** The tables whose rows the owner still changes while a sweep is at them. */
const REASONS = new Set(["access_group", "principal_policy", "access_request", "access_group_join_request"]);

const holds = (r: JobRules, s: string) => r.words.some((w) => s.includes(w)) || r.secrets.some((w) => standing(s, w).length > 0) || r.names.some((n) => s.includes(n)) || quotes(r, s);

/** Values that are Clyde's own words, under the properties that take them. They say nothing of a note, and a line of the audit means something
 * else without them. */
const FIXED: Record<string, ReadonlySet<string>> = {
  decided_by: new Set(["proposed", "human"]), readers: new Set([AUTHOR_ONLY, "open"]), grants: new Set([AUTHOR_ONLY]), authority: AUTHORITY, sensitivity: SENSITIVITY, pattern: PATTERNS,
  type: new Set([...LINK_TYPES, ...AGENT_TYPES]), evidence_kind: EVIDENCE_KINDS, context: new Set([...ENTRY_CONTEXTS, ...AGENT_CONTEXTS]), transferability: new Set(TRANSFERABILITIES),
  verdict: new Set(VERDICTS), mode: new Set(["entry", "spans"]),
};
/** The kind in front of who a group or a grant names: principal:studio-mac, group:<its id>. */
const SELECTOR = new RegExp(`^(?:group:[0-9a-f-]{36}$|(?:${SELECTOR_KINDS.join("|")}):)`);

/** A JSON value without what the job erases. An erased note's own entries in a list go with it. Only free text is scrubbed: the names of
 * properties are Clyde's, and so are the FIXED values. `foreign` is for what an agent's tool was given or gave back, where the names are the
 * agent's text too: an object with the words in one goes whole. */
function scrubJson(v: unknown, r: JobRules, key = "", foreign = false): unknown {
  if (typeof v === "string") {
    if (!foreign && FIXED[key]?.has(v)) return v;
    if (r.mode === "entry") return holds(r, v) ? REPLACEMENT : v;
    if (r.ids.has(v)) return v;
    const kind = !foreign && (key === "members" || key === "grants") ? SELECTOR.exec(v)?.[0].length ?? 0 : 0;
    return put(v, maskHits(v, r.words).filter(([, to]) => to > kind));
  }
  if (Array.isArray(v)) {
    const erased = (x: unknown) => typeof x === "string" ? r.ids.has(x)
      : Boolean(x) && typeof x === "object" && Object.values(x as Row).some((y) => typeof y === "string" && r.ids.has(y));
    return (r.mode === "entry" ? v.filter((x) => !erased(x)) : v).map((x) => scrubJson(x, r, key, foreign));
  }
  if (v && typeof v === "object") {
    const all = Object.entries(v);
    if (foreign && all.some(([k]) => holds(r, k))) return REPLACEMENT;
    // What is listed by a note's id goes with the note.
    const kept = r.mode === "entry" ? all.filter(([k]) => !r.ids.has(k) && !r.words.some((w) => k.includes(w))) : all;
    return Object.fromEntries(kept.map(([k, x]) => [k, scrubJson(x, r, k, foreign)]));
  }
  return v;
}
function scrubKeyedJson(v: unknown, r: JobRules): unknown {
  if (typeof v === "string") {
    if (r.mode === "entry") return holds(r, v) ? REPLACEMENT : v;
    if (r.ids.has(v)) return v;
    return put(v, maskHits(v, r.words));
  }
  if (Array.isArray(v)) {
    const erased = (x: unknown) => typeof x === "string" ? r.ids.has(x)
      : Boolean(x) && typeof x === "object" && Object.values(x as Row).some((y) => typeof y === "string" && r.ids.has(y));
    return (r.mode === "entry" ? v.filter((x) => !erased(x)) : v).map((x) => scrubKeyedJson(x, r));
  }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [rawKey, val] of Object.entries(v)) {
      let nextKey = r.mode === "entry"
        ? (holds(r, rawKey) || r.ids.has(rawKey) ? REPLACEMENT : rawKey)
        : put(rawKey, maskHits(rawKey, r.words));
      if (nextKey in out) {
        let idx = 2;
        while (`${nextKey}#${idx}` in out) idx++;
        nextKey = `${nextKey}#${idx}`;
      }
      out[nextKey] = scrubKeyedJson(val, r);
    }
    return out;
  }
  return v;
}

/** The payload of a hook: its own properties are the hook's, and what is in them the agent's. */
const scrubPayload = (v: Row, r: JobRules) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubJson(x, r, k, true)])) : scrubJson(v, r, "", true);

/** The notes a line of confidence_log is about: entry:<id>, or link:<src>|<type>|<dst>. */
export function targetsOf(target: unknown): string[] {
  if (typeof target !== "string") return [];
  if (target.startsWith("entry:")) return [target.slice(6)];
  const link = /^link:(.*)\|[^|]*\|(.*)$/s.exec(target);
  return link ? [link[1], link[2]] : [];
}

/** What to change in one log row: the new values of its columns, {} for nothing, or null when the whole row goes. */
export function scrubRow(table: string, row: Row, r: JobRules): Row | null {
  const t = LOGS[table], patch: Row = {};
  if (!t) return patch;
  const target = typeof row.target === "string" && row.target.startsWith("entry:") ? row.target.slice(6) : null;
  if (r.mode === "entry") {
    if (table === "feedback" && r.ids.has(row.entry_id)) return null;
    if (table === "confidence_log" && targetsOf(row.target).some((id) => r.ids.has(id))) return null;
    if (table === "admin_audit" && target !== null && r.ids.has(target)) return { target: `entry:${REPLACEMENT}`, before: null, after: null };
    if (table === "message" && r.ids.has(row.about)) patch.about = null;
    if (table === "grant_audit" && row.target_type === "entry" && r.ids.has(row.target_id)) patch.target_id = REPLACEMENT;
  }
  for (const [col, max] of Object.entries(t.text ?? {})) {
    const was = row[col];
    if (typeof was !== "string") continue;
    let now = r.mode === "entry" && t.whole ? holds(r, was) ? REPLACEMENT : was
      // The name of a project is no quote of a note about it.
      : col === "project" ? r.ids.has(was) ? REPLACEMENT : worded(r, was)
      : cleaned(r, was);
    if (max) now = [...now].slice(0, max).join("");
    if (now !== was) patch[col] = now;
  }
  if (table === "quest" && patch.dedup_key !== undefined) {
    patch.dedup_key = null;
  }
  if (table === "quest_transcript_turn" && patch.content !== undefined) {
    patch.content = REPLACEMENT;
    patch.content_sha256 = REDACTED_CONTENT_SHA256;
    patch.redacted_at = row.redacted_at ?? new Date().toISOString();
  }
  for (const col of t.json ?? []) {
    if (row[col] === null || row[col] === undefined) continue;
    let now = (table === "event"
      ? scrubPayload(row[col], r)
      : (table === "quest_directive" || table === "quest_event")
      ? scrubKeyedJson(row[col], r)
      : scrubJson(row[col], r)) as Row;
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
    ...[...r.words, ...r.secrets, ...r.names].flatMap(variants), ...r.pieces.flatMap(variants).flatMap(variants), ...[...r.whole].map((w) => JSON.stringify(w)), ...[...r.ids].map(escaped).flatMap((i) => [`entry:${i}`, `link:${i}|`, `|${i}"`]),
  ])];
async function logPage(db: Sql, name: string, owner: string, find: string[] | null, after: string | number | null): Promise<{ rows: Row[]; last: boolean }> {
  const limit = find ? LOG_PAGE : LOG_PAGE / 5, key = keyOf(name);
  const past = ["principal", "turn_id", "directive_id"].includes(key)
    ? db`and ${db("t." + key)} > ${after}`
    : ["retrieval", "grant_audit", "access_group", "access_request", "access_group_join_request", "observer_alert"].includes(name)
    ? db`and ${db("t." + key)} > ${after}::uuid`
    : db`and ${db("t." + key)} > ${after}::bigint`;
  const rows = await db`select t.* from ${db("memory." + name)} t where t.owner_id = ${owner}::uuid
      ${after === null ? db`` : past}
      ${find ? db`and exists (select 1 from unnest(${find}::text[]) n where strpos(to_jsonb(t)::text, n) > 0)` : db``}
    order by ${db("t." + key)} limit ${limit}`;
  return { rows, last: rows.length < limit };
}

/** How much text a preview goes through, and a confirm in its transaction. The same rows stop at the same place, so both see the same. */
const MAX_SCAN = 30_000_000;
export type Affected = { messages: Row[]; quests: Row[]; all: boolean };
/** The messages and quests a redact would change, for the owner to see before the yes. `all` is false when there was too much to go through. */
export async function affected(db: Sql, owner: string, r: JobRules): Promise<Affected> {
  const find = findIn(r), out: Affected = { messages: [], quests: [], all: true }, quests = new Set<string>();
  const present = new Set((await db`select tablename from pg_tables where schemaname = 'memory'`).map((x) => String(x.tablename)));
  let left = MAX_SCAN;
  for (const name of ["message", "quest", "quest_note", "quest_transcript_turn", "quest_directive", "quest_event", "observer_alert"] as const) {
    if (!present.has(name)) continue;
    const key = keyOf(name);
    for (let id: string | number | null = null; out.all;) {
      const { rows, last }: { rows: Row[]; last: boolean } = await logPage(db, name, owner, find, id);
      for (const row of rows) {
        left -= Object.keys(LOGS[name].text ?? {}).reduce((n, col) => n + String(row[col] ?? "").length, 0);
        left -= (LOGS[name].json ?? []).reduce((n, col) => n + JSON.stringify(row[col] ?? "").length, 0);
        if (!Object.keys(scrubRow(name, row, r) ?? { gone: 1 }).length) continue;
        if (name === "message") out.messages.push({ id: String(row.id), from: row.sender, to: row.recipient, created_at: row.created_at, body: [...String(row.body)].slice(0, 160).join("") });
        else quests.add(String(name === "quest" ? row.id : row.quest_id));
      }
      if (last) break;
      if (left < 0) out.all = false;
      id = rows[rows.length - 1][key];
    }
  }
  if (quests.size) out.quests = [...await db`select id::text as id, title from memory.quest where owner_id = ${owner}::uuid and id = any(${[...quests]}::bigint[]) order by quest.id`];
  return out;
}

/** One line of grant_audit under its own id and time, with these of its columns changed. Only postgres may take a line out. */
const rewriteAudit = (tx: Sql, owner: string, id: string, p: Row) => {
  const to = (col: string) => col in p ? tx`${p[col] === null ? null : col.endsWith("_state") ? tx.json(p[col]) : p[col]}` : tx`o.${tx(col)}`;
  return tx`with o as (delete from memory.grant_audit where owner_id = ${owner}::uuid and id = ${id}::uuid returning *)
    insert into memory.grant_audit (owner_id, id, actor, target_type, target_id, action, old_state, new_state, reason, created_at)
      select o.owner_id, o.id, o.actor, o.target_type, ${to("target_id")}, o.action, ${to("old_state")}, ${to("new_state")}, ${to("reason")}, o.created_at from o`;
};

/** Takes the job's words out of every log, a page at a time, as postgres, since no request may rewrite the audit. Returns false when it
 * ran out of time. */
async function scrubLogs(job: Row, until: number): Promise<boolean> {
  const r = rulesOf(job), owner: string = job.owner_id, tables = Object.keys(LOGS), find = findIn(r);
  if (find && !find.length) return true;
  const present = new Set((await root`select tablename from pg_tables where schemaname = 'memory'`).map((x) => String(x.tablename)));
  let { table = 0, id = null } = (job.batch_cursor?.logs ?? {}) as { table?: number; id?: string | number | null };
  for (; table < tables.length; table++, id = null) {
    const name = tables[table], key = keyOf(name);
    if (!present.has(name)) continue;
    for (;;) {
      if (Date.now() > until) return false;
      const { rows, last } = await logPage(root, name, owner, find, id);
      if (rows.length) id = rows[rows.length - 1][key];
      await root.begin(async (tx) => {
        // access_group_guard lets this transaction change a reason and nothing else, on a deleted group too.
        if ((name === "access_group" || name === "quest_transcript_turn") && rows.length) await tx`select set_config('memory.redact_scrub', 'on', true)`;
        for (const read of rows) {
          // The owner may have given another reason since the page was read.
          const [row] = REASONS.has(name) ? await tx`select * from ${tx("memory." + name)} where owner_id = ${owner}::uuid and ${tx(key)} = ${read[key]} for update` : [read];
          if (!row) continue;
          const patch = scrubRow(name, row, r);
          if (patch === null) await tx`delete from ${tx("memory." + name)} where id = ${row.id} and owner_id = ${owner}::uuid`;
          else if (Object.keys(patch).length) {
            const set = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v !== null && LOGS[name].json?.includes(k) ? tx.json(v) : v]));
            // A line of the grants' audit can't be changed, only written again as it was, without the words.
            if (name === "grant_audit") await rewriteAudit(tx, owner, row.id, patch);
            else await tx`update ${tx("memory." + name)} set ${tx(set)} where ${tx(key)} = ${row[key]} and owner_id = ${owner}::uuid`;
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
    let common: string[] = [];
    if (text) {
      const cold = await readBatches(owner, await inOwner(owner, () => listBatches(sql)), { kept: true });
      common = await inOwner(owner, () => saidElsewhere(sql, owner, { ...job, spans_temp: { texts: [text] } }, cold.flatMap((b) => "records" in b ? b.records : [])));
    }
    const next = {
      ...job.spans_temp, unread: job.spans_temp.unread.filter((s: string) => s !== sha), texts: [...job.spans_temp.texts, ...(text ? [text] : [])],
      common: [...new Set([...(job.spans_temp.common ?? []), ...common])],
    };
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

type PreparedMask = { entry: string; name: string; layers: FileLayer[]; ids: string[]; sha: string; size: number };

async function prepareMasks(owner: string, original: string, mediaType: string, text: string, next: string, claims: Map<string, string>) {
  const files = await inOwner(owner, () => sql`select x.entry_id, x.name, v.admitted_masks,
    ${fileLayers(sql, "x")} as layers
    from memory.entry_blob x left join memory.entry_agent_blob v on v.owner_id = x.owner_id
      and v.entry_id = x.entry_id and v.name = x.name and v.original_sha256 = x.sha256
    where x.owner_id = memory.owner_default() and x.sha256 = ${original}`);
  const copies: PreparedMask[] = [];
  for (const f of files) {
    if (!f.layers.length) continue;
    const admission = admittedLayers(text, f.layers, f.admitted_masks ?? []);
    const masked = maskLayers(next, admission.layers);
    if (masked === next) continue;
    const bytes = new TextEncoder().encode(masked), sha = await sha256(bytes);
    if (!claims.has(sha)) {
      const claim = await announce(owner, sha);
      if (!claim) throw new LostFile();
      claims.set(sha, claim);
      await store.put(sha, mediaType, bytes, owner);
    }
    copies.push({ entry: f.entry_id, name: f.name, layers: f.layers, ids: admission.ids, sha, size: bytes.byteLength });
  }
  return copies;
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
    let file: Parameters<typeof swapFile>[3] | null = null, claim: string | null = null;
    if (next !== null && next !== text) {
      const out = new TextEncoder().encode(next);
      file = { sha: await sha256(out), bytes: out, stored: row.stored === "storage" && (!entry || out.byteLength > store.INLINE_MAX) ? "storage" : "db" };
      if (file.stored === "storage") {
        claim = await announce(owner, file.sha);
        if (!claim) {
          done = false;
          continue;
        }
        try {
          await store.put(file.sha, row.media_type, out, owner);
        } catch (e) {
          await abandon(owner, file.sha, claim);
          console.error("redact file:", (e as Error).message);
          faults.push({ sha256: sha, fault: "storage" });
          continue;
        }
      }
    }
    const claims = new Map<string, string>();
    let copies: PreparedMask[] = [];
    if (!entry && file?.stored === "storage" && text !== null && next !== null) {
      try {
        copies = await prepareMasks(owner, sha, row.media_type, text, next, claims);
      } catch (e) {
        if (claim) await abandon(owner, file.sha, claim);
        for (const [digest, token] of claims) await abandon(owner, digest, token);
        if (!(e instanceof LostFile)) faults.push({ sha256: sha, fault: "storage" });
        done = false;
        continue;
      }
    }
    const left = (job.candidate_blob_shas_temp as string[]).filter((s) => s !== sha);
    const lost = await inOwner(owner, async () => {
      if (file && claim) await settled(sql, file.sha, claim);
      if (file) await swapFile(sql, owner, sha, file, entry);
      const changed = await sql`update memory.redact_job set candidate_blob_shas_temp = ${left}::text[]
        where job_id = ${job.job_id} and step_version = ${job.step_version} and state = 'running' returning 1`;
      if (!changed.length) throw new LostLease();
      const holding = await sql`select distinct entry_id from memory.entry_blob where owner_id = memory.owner_default() and sha256 = ${file?.sha ?? sha}`;
      await rebuildFiles(sql, owner, [...new Set([...ids, ...holding.map((h) => String(h.entry_id))])], await heldFiles(sql, owner));
      for (const [digest, token] of claims) await settled(sql, digest, token);
      for (const copy of copies) {
        const updated = await sql`update memory.entry_agent_blob v set stored = 'storage', content = null,
          admitted_masks = ${copy.ids}::uuid[], masked_sha256 = ${copy.sha}, masked_size = ${copy.size}, updated_at = now()
          where owner_id = memory.owner_default() and entry_id = ${copy.entry} and name = ${copy.name}
            and original_sha256 = ${file!.sha} and ${fileLayers(sql, "v")} = ${sql.json(copy.layers)}
          returning 1`;
        if (!updated.length) throw new LostFile();
      }
      return false;
    }).catch(async (e) => {
      for (const [digest, token] of claims) await abandon(owner, digest, token);
      if (file && claim) await abandon(owner, file.sha, claim);
      if (e instanceof LostFile) return true;
      throw e;
    });
    if (lost) {
      done = false;
      continue;
    }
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
          if (sha) {
            clean.add(sha);
            knowBatch(owner, sha, settled);
          }
        } catch (e) {
          faults.push({ sha256: batch.sha256, fault: "storage" });
          console.error("cold batch rewrite:", (e as Error).message);
        }
      }
      job.batch_cursor = { ...(job.batch_cursor ?? {}), clean: [...clean] };
      await save(root, job, { batch_cursor: root.json(job.batch_cursor) });
    }
    if (faults.length) throw new Faults(faults, `${faults.length} archived ${faults.length === 1 ? "batch" : "batches"} couldn't be read or rewritten.`);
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

/** One at a time for an owner, for the whole transaction: a request, its confirm, and a batch put in another's place. Taken before any other
 * lock, and never held while Storage is read or written. */
export const lockCleanup = (db: Sql) => db`select pg_advisory_xact_lock(hashtextextended('cleanup:' || memory.owner_default()::text, 0))`;

/** Puts new bytes in a batch's place, or nothing when no note is left in it. The new one is read back before the old one goes. */
async function replaceBatch(owner: string, batch: Batch, bytes: Uint8Array | null): Promise<string | null> {
  const sha = bytes ? await sha256(bytes) : null, inStorage = batch.stored === "storage";
  const claim = sha && inStorage ? await announce(owner, sha) : null;
  if (sha && inStorage && !claim) throw new Error("An older copy of this batch is still being deleted.");
  try {
    if (bytes && sha && inStorage) {
      await store.put(sha, COLD_ARCHIVE_MEDIA_TYPE, bytes, owner);
      const back = await store.get(sha, owner);
      if (!back || await sha256(back) !== sha) throw new Error("A rewritten batch didn't read back.");
    }
    await inOwner(owner, async () => {
      // The new batch was made from what was redacted when this pass began. A redact confirmed since has a scrubbed copy that stands in for the
      // old batch, so it stands in for the new one too, or its words would be read from there. A confirm under way is waited for.
      await lockCleanup(sql);
      if (bytes && sha) {
        await sql`update memory.cold_redact_overlay set batches = array_append(batches, ${sha}::text)
          where owner_id = memory.owner_default() and ${batch.sha256} = any(batches) and not (${sha} = any(batches))`;
        if (claim) await settled(sql, sha, claim);
        await sql`insert into memory.blob (sha256, media_type, size, content, stored, created_at)
          values (${sha}, ${COLD_ARCHIVE_MEDIA_TYPE}, ${bytes.byteLength}, ${inStorage ? null : bytes}, ${batch.stored}, ${batch.created_at})
          on conflict (owner_id, sha256) do nothing`;
      }
      // A pass that took over from this one replaced it already.
      if (!await dropBatch(sql, owner, batch.sha256)) throw new Error("This batch is gone.");
    });
  } catch (e) {
    if (sha && claim) await abandon(owner, sha, claim);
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
  const settle = async (set: Row, wait = 0) => {
    await root`update memory.redact_job set ${root(set)}, lease_until = case when ${wait}::int > 0 then now() + make_interval(mins => ${wait}::int) end where job_id = ${job.job_id} and step_version = ${job.step_version} and state = 'running'`;
    return String(set.state ?? "running");
  };
  try {
    // The logs need no Storage, so they come before the files. A file Storage won't give stops neither the other files nor the archive.
    const unread = await readErased(job);
    if (!await scrubLogs(job, until)) return await settle({ last_error: null, attempts: 0 });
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
    if (faults.length) throw new Faults(faults, `${faults.length} ${faults.length === 1 ? "file or archived batch" : "files or archived batches"} couldn't be read or rewritten.`);
    if (!files.done || batches === "wait") return await settle({ last_error: null, attempts: 0 });
    if (await drain(owner, until)) throw new Faults([], "Storage didn't delete every file.");
    const [{ n }] = await root`select count(*)::int as n from memory.pending_storage_delete
      where owner_id = ${owner}::uuid and claimed_until is distinct from 'infinity'`;
    if (n) return await settle({ last_error: null, attempts: 0 });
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
    // The words of an unexpected error may quote a row, so only what is known to be safe is kept.
    const faults = e instanceof Faults ? e.faults : [], why = e instanceof Faults ? e.message : UNEXPECTED;
    if (!(e instanceof Faults)) console.error("redact sweep:", e);
    // Storage comes back by itself, so a job waits for it however long that takes. What won't mend needs the owner.
    const attempts = (job.last_error === UNEXPECTED) === (why === UNEXPECTED) ? Number(job.attempts) + 1 : 1;
    const stuck = faults.some((f) => f.fault !== "storage") || why === UNEXPECTED && attempts >= MAX_ATTEMPTS;
    return await settle({ attempts, last_error: why, failed_batches: root.json(faults), ...(stuck ? { state: "needs_attention" } : {}) }, stuck ? 0 : waitAfter(attempts));
  }
}

/** Requests nobody confirmed in time end here, and what they named goes with them. */
const expire = async () => {
  await root`update memory.cleanup_request set state = 'canceled', target_ids_temp = null, finished_at = now()
    where state = 'pending_confirmation' and expires_at < now()`;
  await root`update memory.redact_job set state = 'canceled', target_ids_temp = null, spans_temp = null, candidate_blob_shas_temp = null, finished_at = now()
    where state = 'pending_confirmation' and expires_at < now()`;
  // A used receipt is refused for its age from here on, so its nonce has done its work (approvals.ts).
  await root`delete from memory.card_approval_use where expires_at < now()`.catch((e) => console.error("used receipts:", e));
  // A ref lasts minutes, and a day's count starts over with the next look (locked.ts).
  await root`delete from memory.access_hint where created_at < now() - interval '1 day'`.catch((e) => console.error("access hints:", e));
  await root`delete from memory.access_hint_probe where started_at < now() - interval '1 day'`.catch((e) => console.error("access hint count:", e));
};

/** Everything that waits, for every owner: confirmed redacts, masked copies to make, files to delete. One owner's failure never stops the
 * next. */
export async function sweep(): Promise<Row> {
  const until = Date.now() + PASS_MS, states: Record<string, number> = {};
  await expire();
  const released = await releaseDropped(Date.now() + RELEASE_MS);
  const unsettled = store.storageOn() ? await store.settleStragglers(Date.now() + RELEASE_MS) : 0;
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
  return { owners: owners.length, jobs: states, failed: failed + unsettled, released };
}

// ---------------------------------------------------------------- exports
/** What an export of one owner leaves out: erased and scrubbed notes in cold batches, and what a redact under way has yet to reach. Masks are
 * for agents and never change it. null when there is nothing. */
export type ExportRules = { cold: ColdRules | null; jobs: JobRules[]; held: Set<string>; mark: ExportMark };
/** What a restore has to know of the export a line is from, to tell whether the line may quote what a redact took out: when it was made, how
 * many redacts were at work, and which tombstones the owner had, as one hash. */
export type ExportMark = { exported_at: string; active_redact_jobs: number; tombstones: string };
export async function exportRules(db: Sql, owner: string): Promise<ExportRules | null> {
  const [has] = await db`select exists (select 1 from memory.redact_tombstone where owner_id = ${owner}::uuid) as marks,
    exists (select 1 from memory.cold_redact_overlay where owner_id = ${owner}::uuid) as overlay`;
  const jobs = await db`select * from memory.redact_job where owner_id = ${owner}::uuid and state = any(${ACTIVE}::text[])`;
  if (!has.marks && !has.overlay && !jobs.length) return null;
  const rules = await coldRules(db, owner);
  const ledger = await db`select id_sha256, mode, created_at from memory.redact_tombstone where owner_id = ${owner}::uuid`, [{ now }] = await db`select clock_timestamp() as now`;
  return {
    cold: rules.erased.size || rules.overlay.size ? rules : null, jobs: jobs.map(rulesOf), held: await heldFiles(db, owner),
    mark: { exported_at: new Date(now).toISOString(), active_redact_jobs: jobs.filter((j) => !j.spans_temp?.archive_only).length, tombstones: ledgerSha(ledger) },
  };
}

/** The tables whose rows may quote a note, which a restore blanks unless the export was made after the last redact. */
export const MAY_QUOTE = new Set(["message", "quest", "quest_note", "quest_transcript_turn", "quest_directive", "quest_event", "observer_alert", "feedback", "retrieval", "shadow_retrieval", "event", "admin_audit", "confidence_log", "grant_audit",
  "access_group", "principal_policy", "access_request"]);
/** One line of an export. The mark goes on each line that needs it, since a restore may load a backup in pieces and in several calls. */
export const exportLine = (table: string, row: Row, rules: ExportRules | null) =>
  JSON.stringify({ table, row, ...(rules && MAY_QUOTE.has(table) ? { export: rules.mark } : {}) }) + "\n";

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
  const records = parseStrict(bytes)?.map((r) => inBatch(r, row.sha256));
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
type Marks = { entry: Set<string>; spans: Map<string, { sha: string | null; at: number }>; since: number; ledger: string };
const blank = (r: Row, cols: string[]) => Object.fromEntries(cols.filter((c) => r[c]).map((c) => [c, REPLACEMENT]));
/** Rows of the tables that hang on a note, which a restore must skip with it, by the columns that name one. */
const CHILD: Record<string, string[]> = { entry_blob: ["entry_id"], entry_provenance: ["entry_id"], link: ["src", "dst"], co_use: ["src", "dst"], feedback: ["entry_id"] };
/** Who may read a note, archived ones too. These rows come before the notes, so what is there yet says nothing. */
const ACCESS = new Set(["entry_access_policy", "entry_grant", "access_denial", "access_note_ask"]);

/** Keeps what was erased or scrubbed from coming back with an older backup. Rows go in through filter() a table at a time, and settle() makes
 * the agents' copies once a chunk has landed. An owner with no tombstone is loaded as ever. */
export class RestoreGuard {
  private marks = new Map<string, Marks | null>();
  private sources: { owner: string; id: string }[] = [];
  /** Sources that archived notes of this chunk still have. */
  private used = new Set<string>();
  private owners = new Set<string>();
  /** Rows left out. */
  withheld = 0;
  /** `from` has the export mark of each row that came with one. */
  constructor(private readonly db: Sql, private readonly from: WeakMap<Row, ExportMark> = new WeakMap()) {}

  private async of(owner: string): Promise<Marks | null> {
    if (!this.marks.has(owner)) {
      const rows = await this.db`select id_sha256, mode, expected_content_sha256, created_at from memory.redact_tombstone where owner_id = ${owner}::uuid`;
      this.marks.set(owner, rows.length ? {
        entry: new Set(rows.filter((r) => r.mode === "entry").map((r) => String(r.id_sha256))),
        spans: new Map(rows.filter((r) => r.mode === "spans").map((r) => [String(r.id_sha256), { sha: r.expected_content_sha256, at: new Date(r.created_at).getTime() }])),
        since: Math.max(...rows.map((r) => new Date(r.created_at).getTime())),
        ledger: ledgerSha(rows),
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
    // A backup made after the last redact, with none at work and with every tombstone there is, was clean when it was written.
    const mark = this.from.get(r), clean = mark?.active_redact_jobs === 0 && mark.tombstones === marks.ledger && Date.parse(mark.exported_at) >= marks.since;
    const old = (at: unknown) => !clean && (!at || new Date(at as string).getTime() < marks.since);
    // A note scrubbed since this backup was made. Which words went is known to nobody, so the whole older text stays out.
    const stale = (e: Row) => marks.spans.has(idSha(e.id)) && marks.spans.get(idSha(e.id))!.sha !== contentShaOf(e);
    if (table === "entry") {
      if (erased(r.id) || stale(r)) {
        if (r.source_id) this.sources.push({ owner, id: r.source_id });
        return null;
      }
      return erased(r.project) ? { ...r, project: null } : r;
    }
    // Words of a redact, or the title of what an erased note was from. Another note may name the source, so its row stays, blank.
    if (table === "source" && marks.entry.has(sourceSha(r))) return { ...r, title: r.title && REPLACEMENT, uri: null };
    if (table === "blob") {
      if (marks.entry.has(fileSha(r.sha256))) return null;
      if (r.media_type !== COLD_ARCHIVE_MEDIA_TYPE || !(r.content instanceof Uint8Array)) return r;
      const records = parseStrict(r.content);
      // It can't be told what an unreadable batch holds.
      if (!records) return null;
      const stays = (c: Row) => !erased(c.id) && !stale(c);
      for (const c of records as Row[]) {
        if (!c.source_id) continue;
        if (stays(c)) this.used.add(`${owner}:${c.source_id}`);
        else this.sources.push({ owner, id: c.source_id });
      }
      const kept = records.filter(stays).map((c) => without(c, (id) => erased(id)));
      if (!kept.length && records.length) return null;
      if (JSON.stringify(kept) === JSON.stringify(records)) return r;
      const bytes = toNdjson(kept);
      return { ...r, content: bytes, size: bytes.byteLength, sha256: await sha256(bytes) };
    }
    if ((table === "forgotten_entry" || ACCESS.has(table)) && erased(r.entry_id)) return null;
    if (table === "grant_audit") {
      const target = r.target_type === "entry" && erased(r.target_id) ? { target_id: REPLACEMENT } : {};
      return { ...r, ...target, ...(old(r.created_at) ? { ...blank(r, ["reason"]), old_state: null, new_state: null } : {}) };
    }
    // A request keeps its place and what else it asked for, as when the note was erased.
    if (table === "access_request") {
      const kept = (list: unknown, id: (x: unknown) => unknown) => Array.isArray(list) ? list.filter((x) => !erased(id(x))) : [];
      r = { ...r, entry_ids: kept(r.entry_ids, (x) => (x as Row)?.id), granted: kept(r.granted, (x) => x) };
    }
    // What was decided stays, and the why goes.
    if (REASONS.has(table)) return old(r.created_at) ? { ...r, ...blank(r, ["reason"]) } : r;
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
    if (table === "entry_blob" || table === "quest_blob" || table === "message_blob") {
      if (!(await db`select 1 from memory.blob where owner_id = ${owner}::uuid and sha256 = ${r.sha256}`).length) return null;
      if (table === "quest_blob" && marks.entry.has(questFileSha(r.sha256))) return null;
      if (table === "message_blob" && marks.entry.has(messageFileSha(r.sha256))) return null;
      const [kind, holder] = table === "quest_blob" ? ["quest" as const, r.quest_id] : table === "message_blob" ? ["message" as const, r.message_id] : ["entry" as const, r.entry_id];
      return marks.entry.has(nameSha(kind, String(holder), r.name)) ? { ...r, name: `${REPLACEMENT}-${r.sha256.slice(0, 8)}` } : r;
    }
    if (table === "qrel" && erased(r.entry_id)) return null;
    // What a note meant before a scrub, as numbers. Clyde makes them again from what is left.
    if (["entry_embedding", "judge_cache"].includes(table) && (erased(r.entry_id) || marks.spans.has(idSha(r.entry_id)))) return null;
    if (table === "upload" && marks.entry.has(fileSha(r.sha256))) return null;
    if (table === "confidence_log") return targetsOf(r.target).some(erased) ? null : old(r.at) ? { ...r, ...blank(r, ["reason"]) } : r;
    if (table === "quest") {
      const out = { ...r };
      for (const col of ["result_entry", "history_entry"]) if (out[col] && !await there(out[col])) out[col] = null;
      return old(r.created_at) ? { ...out, ...blank(r, ["title", "brief", "done_when", "evidence"]), ...("dedup_key" in r ? { dedup_key: null } : {}) } : out;
    }
    // What was written before the last redact may quote what it took out, and no hash can find that inside a text. Its text stays out.
    if (table === "message") return { ...r, ...(erased(r.about) ? { about: null } : {}), ...(old(r.created_at) ? blank(r, ["body"]) : {}) };
    if (table === "quest_note" && old(r.created_at)) return { ...r, ...blank(r, ["body"]) };
    if (table === "quest_transcript_turn" && old(r.created_at)) {
      return { ...r, content: REPLACEMENT, content_sha256: REDACTED_CONTENT_SHA256, redacted_at: r.redacted_at ?? new Date().toISOString() };
    }
    if (table === "quest_directive" && old(r.created_at)) return { ...r, ...blank(r, ["summary"]), spec_json: {} };
    if (table === "quest_event" && old(r.created_at)) return { ...r, payload_json: {} };
    if (table === "observer_alert" && old(r.created_at)) return { ...r, ...blank(r, ["detail"]) };
    if (table === "feedback" && old(r.created_at)) return { ...r, ...blank(r, ["note"]) };
    if (table === "retrieval" && old(r.created_at)) {
      const ids = (v: unknown) => Array.isArray(v) ? v.filter((x) => typeof x === "string" && !erased(x)) : [];
      return { ...r, query: REPLACEMENT, task: r.task ? REPLACEMENT : r.task, packet: null, candidates: [], reaction: null, context: null,
        delivered: ids(r.delivered), rejected: ids(r.rejected), on_trial: ids(r.on_trial) };
    }
    // Its rankings name notes and nothing else, unless something went wrong in them.
    if (table === "shadow_retrieval" && old(r.created_at)) {
      return { ...r, ranking: [], delivered: Array.isArray(r.delivered) ? r.delivered.filter((x: unknown) => typeof x === "string" && !erased(x)) : [] };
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
      if (this.used.has(`${owner}:${id}`)) continue;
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

/** Who may read a note that is gone for good: its policy, and its grants with it (they cascade). A message about it keeps to the note's last
 * readers from then on, whatever it was sent under: nothing says any more that it was about something restricted, or that the owner took
 * the note from some of those who could read it then. */
export async function dropPolicies(db: Sql, owner: string, ids: string[]) {
  await db`update memory.message m set readers = p.readers, readers_group = p.group_id from memory.entry_access_policy p
    where p.owner_id = ${owner}::uuid and p.entry_id = any(${ids}::text[]) and p.readers is not null
      and m.owner_id = p.owner_id and m.about = p.entry_id and (m.readers, m.readers_group) is distinct from (p.readers, p.group_id)`;
  await db`delete from memory.entry_access_policy where owner_id = ${owner}::uuid and entry_id = any(${ids}::text[])`;
  // What was found of it and never opened, and a no about it. A request that named it keeps its place and can't be approved.
  await db`delete from memory.access_denial where owner_id = ${owner}::uuid and entry_id = any(${ids}::text[])`;
  await db`delete from memory.access_hint h where h.owner_id = ${owner}::uuid
    and exists (select 1 from jsonb_array_elements(h.entry_ids) x where x->>'id' = any(${ids}::text[]))`;
}

/** The masks of a deleted note, and what they made of it. Its masks quote its words. */
export async function dropCopies(db: Sql, owner: string, id: string) {
  await db`delete from memory.amnestic_mask where owner_id = ${owner}::uuid and entry_id = ${id}`;
  await db`delete from memory.entry_agent_view where owner_id = ${owner}::uuid and entry_id = ${id}`;
  for (const v of await db`delete from memory.entry_agent_blob where owner_id = ${owner}::uuid and entry_id = ${id} returning stored, masked_sha256`) {
    if (v.stored !== "db" && v.masked_sha256) await enqueue(db, owner, v.masked_sha256);
  }
}
