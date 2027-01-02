// Where artifact bytes live. Small text stays in Postgres, in memory.blob.content, so recall and backups read it directly.
// Everything else (images, video, audio, PDFs, zipped skills, long text) goes to the private Storage bucket memory-blobs
// under its sha256. An agent with a shell sends a big file straight to Storage through upload_blob, and the write that
// cites it moves it into place once its size and hash check out. Without Storage (the CI tier), everything stays in
// Postgres under the old 4 MiB limit. This is the only file that talks to Storage.
import { createHash } from "node:crypto";
import { currentOwner, root, type Row, type Sql, sql, wen } from "./db.ts";
import { sha256 } from "./embed.ts";

const num = (name: string, fallback: number) => {
  const v = Number(Deno.env.get(name));
  return Deno.env.get(name) && Number.isFinite(v) && v > 0 ? v : fallback;
};

export const BUCKET = "memory-blobs";
/** Text up to this size stays in Postgres. */
export const INLINE_MAX = 256 * 1024;
export const FILE_BYTES_UNDER = 15_000_000;
export const MAX_ITEM_FILE_BYTES = 50_000_000;
/** Text this big is read to scan it for secrets. A bigger text file is refused: zip it. */
export const SCAN_MAX = 16 * 1024 * 1024;
/** An export carries a Storage blob only up to this size. */
export const EXPORT_BLOB_MAX = 15_000_000;
/** How long a download link works. */
export const LINK_SECONDS = 60;
/** An upload that nothing cites is swept after this long. */
export const UPLOAD_TTL_SECONDS = 7200;
export const ORPHAN_SECONDS = 86_400;
/** One device's uploads waiting to be cited. */
export const MAX_WAITING = 10;
/** One export carries at most this many bytes of Storage blobs. */
export const EXPORT_STORED_TOTAL = num("MEMORY_EXPORT_STORED_TOTAL", 2 * 1024 * 1024 * 1024);
/** A Storage request that takes longer fails the write. */
export const STORAGE_TIMEOUT_MS = num("MEMORY_STORAGE_TIMEOUT_MS", 120_000);
export const KIND_LIST = "image, video, audio, document, skill, artifact, data, other";
export const KINDS = new Set(KIND_LIST.split(", "));
export const SHA_RE = /^[0-9a-f]{64}$/;
/** The type of a batch of archived notes (archive.ts). Only the archive writes one: a file under this type would be read as notes. */
export const COLD_ARCHIVE_MEDIA_TYPE = "application/x-clyde-cold-archive";
/** Whether a caller's media type is one memory keeps for itself. */
export const isReserved = (mediaType: unknown) => typeof mediaType === "string" && mediaType.trim().toLowerCase().startsWith(COLD_ARCHIVE_MEDIA_TYPE);

const KEY = () => Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const BASE = () => `${Deno.env.get("SUPABASE_URL")}/storage/v1`;

export function storageOn() {
  return Boolean(Deno.env.get("SUPABASE_URL") && KEY());
}

/** A blob problem the caller can fix. */
export class BlobError extends Error {}

/** A kind from the media type and name, for an artifact that didn't say. */
export function kindOf(mediaType: string, name: string) {
  const top = mediaType.split("/")[0];
  if (top === "image" || top === "video" || top === "audio") return top;
  if (/(^|\/)skill\.md$/i.test(name)) return "skill";
  if (mediaType === "text/html") return "artifact";
  if (mediaType === "application/pdf") return "document";
  if (mediaType === "application/json" || mediaType === "text/csv") return "data";
  if (top === "text") return "document";
  return "other";
}

/** True for a media type that holds text: it can be scanned for secrets and paged by get_blob. */
export function isText(mediaType: string) {
  return mediaType.startsWith("text/") || TEXT_MEDIA.test(mediaType);
}
const TEXT_MEDIA = /\/(json|x-ndjson|jsonl|xml|yaml|x-yaml|csv|javascript|typescript|toml|sql|x-sh|x-python|markdown)$|\+(json|xml)$/;
const MEDIA_KINDS = new Set(["image", "video", "audio", "font"]);
const BINARY_NAME = new RegExp("\\.(" + [
  "png|jpe?g|gif|webp|avif|heic|heif|bmp|ico|icns|tiff?|psd|svg|mp4|m4v|mov|avi|mkv|webm|mp3|m4a|wav|flac|ogg|opus|aac",
  "pdf|docx?|xlsx?|pptx?|odt|ods|odp|epub|zip|gz|tgz|bz2|xz|zst|7z|rar|tar|jar|war|apk|ipa|dmg|iso|pkg|deb|rpm",
  "exe|dll|so|dylib|bin|o|a|class|pyc|wasm|woff2?|ttf|otf|eot|sqlite3?|db|parquet|pkl|npy|npz|onnx|safetensors",
].join("|") + ")$", "i");

export function looksBinary(f: { name?: string | null; kind?: string | null; media_type: string }) {
  return MEDIA_KINDS.has(f.kind ?? "") || MEDIA_KINDS.has(f.media_type.split("/")[0]) || !isText(f.media_type) || BINARY_NAME.test(f.name ?? "");
}

export function plainText(bytes: Uint8Array): string | null {
  const text = utf8(bytes);
  return text === null || text.includes("\0") ? null : text;
}

export function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

async function call(path: string, init: RequestInit = {}) {
  try {
    return await fetch(`${BASE()}${path}`, {
      ...init, headers: { authorization: `Bearer ${KEY()}`, apikey: KEY(), ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`Storage didn't answer ${init.method ?? "GET"} ${path.split("?")[0].split("/").slice(0, 3).join("/")}: ${(e as Error).name}.`);
  }
}

/** Where a blob lives in Storage (R49). Wen's objects keep the flat keys they had before tenancy, <sha256> and
 * incoming/<sha256>. Every other owner's live under its id, <owner>/<sha256> and incoming/<owner>/<sha256>, so one owner's
 * delete never touches another's file, and holding a file reveals nothing about who else does. owner is the running
 * request's unless named. */
export async function keyOf(sha: string, where: "final" | "incoming" = "final", owner: string | null = currentOwner()) {
  const prefix = owner && owner !== await wen() ? `${owner}/` : "";
  return where === "final" ? `${prefix}${sha}` : `incoming/${prefix}${sha}`;
}
export const incomingKey = (owner: string, uploadId: string) => `incoming/${owner}/${uploadId}`;
export const verifiedKey = (owner: string, uploadId: string) => `verified/${owner}/${uploadId}`;

export function storageCode(status: number, body: string): number {
  if (status !== 400) return status;
  try {
    return Number(JSON.parse(body)?.statusCode) || status;
  } catch {
    return status;
  }
}

async function isGone(r: Response): Promise<boolean> {
  return (r.status === 400 || r.status === 404) && storageCode(r.status, await r.text()) === 404;
}

async function write(key: string, mediaType: string, bytes: Uint8Array) {
  const r = await call(`/object/${BUCKET}/${key}`, {
    method: "POST", body: bytes as BodyInit, headers: { "content-type": mediaType, "x-upsert": "true" },
  });
  const said = await r.text();
  if (!r.ok) throw new Error(`Storage refused a file: ${r.status} ${said.slice(0, 200)}`);
}

async function read(key: string): Promise<Uint8Array | null> {
  const r = await call(`/object/${BUCKET}/${key}`);
  if (await isGone(r)) return null;
  if (!r.ok) throw new Error(`Storage couldn't read a file (${r.status}).`);
  return new Uint8Array(await r.arrayBuffer());
}

/** Put a blob's bytes at its key. */
export const put = async (sha: string, mediaType: string, bytes: Uint8Array, owner = currentOwner()) =>
  write(await keyOf(sha, "final", owner), mediaType, bytes);

export async function stage(owner: string, mediaType: string, bytes: Uint8Array): Promise<string> {
  const key = verifiedKey(owner, crypto.randomUUID());
  await write(key, mediaType, bytes);
  return key;
}

const stagingOf = async (db: Sql, sha: string, owner: string | null): Promise<string | null> =>
  (await db`select staging_key from memory.blob where owner_id = ${owner ?? await wen()}::uuid and sha256 = ${sha} and state = 'pending'`)[0]?.staging_key ?? null;

async function whereverItIs<T>(sha: string, owner: string | null, at: (key: string) => Promise<T | null>): Promise<T | null> {
  const final = await keyOf(sha, "final", owner), found = await at(final);
  if (found !== null) return found;
  const staging = await stagingOf(sql, sha, owner);
  return staging ? await at(staging) ?? await at(final) : null;
}

/** The bytes at <sha256>. null when the object isn't there (a restore leaves some out). */
export const get = (sha: string, owner = currentOwner()): Promise<Uint8Array | null> => whereverItIs(sha, owner, read);

/** An object's size from its info, without reading it. null when there is no such object. */
async function size(name: string): Promise<number | null> {
  const r = await call(`/object/info/${BUCKET}/${name}`);
  if (await isGone(r)) return null;
  if (!r.ok) throw new Error(`Storage couldn't read info for ${name} (${r.status}).`);
  const info = await r.json();
  const n = Number(info.size ?? info.metadata?.size);
  if (!Number.isFinite(n)) throw new Error(`Storage gave no size for ${name}.`);
  return n;
}

/** A link that downloads the blob for the next `seconds`. Throws NotStored when the object isn't in Storage. */
export class NotStored extends Error {}
export async function signDownload(sha: string, seconds = LINK_SECONDS) {
  const url = await whereverItIs(sha, currentOwner(), async (key) => {
    const r = await call(`/object/sign/${BUCKET}/${key}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expiresIn: seconds }),
    });
    if (await isGone(r)) return null;
    if (!r.ok) throw new Error(`Storage couldn't sign blob ${sha} (${r.status}).`);
    return `${BASE()}${(await r.json()).signedURL}`;
  });
  if (!url) throw new NotStored(sha);
  return url;
}

export async function signUpload(key: string) {
  const r = await call(`/object/upload/sign/${BUCKET}/${key}`, { method: "POST" });
  if (!r.ok) throw new Error(`Storage couldn't make an upload URL (${r.status}).`);
  const url: string = (await r.json()).url;
  return url.startsWith("http") ? url : `${BASE()}${url}`;
}

async function removeKeys(prefixes: string[]) {
  const r = await call(`/object/${BUCKET}`, {
    method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ prefixes }),
  });
  const body = await r.text();
  if (r.status === 404) return;
  if (!r.ok) throw new Error(`Storage refused to delete a file (${r.status}).`);
  let done: unknown;
  try {
    done = JSON.parse(body);
  } catch {
    done = null;
  }
  if (!Array.isArray(done)) throw new Error("Storage didn't confirm a delete.");
}

export async function removeStaged(owner: string, ...keys: string[]) {
  const mine = [`incoming/${owner}/`, `verified/${owner}/`];
  if (!owner || keys.some((k) => !mine.some((p) => k.startsWith(p) && !k.slice(p.length).includes("/")))) {
    throw new Error("A staged file is deleted from its owner's own folder.");
  }
  if (keys.length) await removeKeys(keys);
}

/** Delete one owner's objects at <sha256>, incoming/<sha256> or both. The owner is always named: with none, a key falls back to
 * Wen's flat one, and a sweep would delete Wen's file for another owner's. Throws when Storage doesn't say it is done. An object that
 * was already gone is done. */
export async function remove(sha: string, owner: string, ...which: ("final" | "incoming")[]) {
  if (!owner) throw new Error("A Storage delete names its owner.");
  if (!SHA_RE.test(sha)) throw new Error("A Storage delete names one file by its sha256.");
  const prefixes = await Promise.all((which.length ? which : ["final", "incoming"] as const).map((w) => keyOf(sha, w, owner)));
  await removeKeys(prefixes);
}

/** The owner a write runs for: its request's, or Wen outside one (postgres itself). */
export async function writerOwner(): Promise<string> {
  const owner = currentOwner() ?? await wen();
  if (!owner) throw new Error("No owner to write files for.");
  return owner;
}

export type Upload = { sha256: string; size: number; media_type: string; upload_id: string; legacy?: boolean };
export type Checked = { sha256: string; media_type: string; size: number; text: string | null; staging: string };
export type FileRules = { maxFile: number; anyFile: boolean };

async function bringIn(from: string, to: string): Promise<"moved" | "there" | "missing"> {
  const r = await call(`/object/move`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ bucketId: BUCKET, sourceKey: from, destinationKey: to }),
  });
  const code = storageCode(r.status, await r.text());
  if (r.ok) return "moved";
  if (code !== 404 && code !== 409) throw new Error(`Storage couldn't move a file (${code}).`);
  if (await size(to) !== null) return "there";
  if (code === 409) throw new Error("Storage says a file is already there and can't find it.");
  return "missing";
}

const isStagingOfAFile = async (owner: string, staging: string) =>
  (await root`select 1 from memory.blob where owner_id = ${owner}::uuid and staging_key = ${staging}`).length > 0;

export async function inspectUpload(up: Upload, rules: FileRules): Promise<Checked | null> {
  const owner = await writerOwner(), sha = up.sha256, staging = verifiedKey(owner, up.upload_id);
  const incoming = up.legacy ? await keyOf(sha, "incoming") : incomingKey(owner, up.upload_id);
  let movedHere = false;
  const refuse = async (message: string): Promise<never> => {
    const keys = movedHere && !await isStagingOfAFile(owner, staging) ? [incoming, staging] : [incoming];
    await removeKeys(keys).catch((e) => console.error("refused upload:", e));
    throw new BlobError(message);
  };
  const checkSize = async (found: number) => {
    if (found >= rules.maxFile) await refuse(`The upload for ${sha} is ${found} bytes. Clyde takes files under ${rules.maxFile}.`);
    if (found !== up.size) await refuse(`The upload for ${sha} is ${found} bytes, but upload_blob was told ${up.size}. Upload it again.`);
  };
  let found = await size(staging);
  if (found === null) {
    const sent = await size(incoming);
    if (sent !== up.size) found = await size(staging);
    if (found === null && sent === null) return null;
    if (found === null) await checkSize(sent!);
  }
  if (found === null) {
    const how = await bringIn(incoming, staging);
    if (how === "missing") return null;
    movedHere = how === "moved";
    found = await size(staging);
    if (found === null) return null;
  }
  await checkSize(found);
  const texty = isText(up.media_type);
  if ((texty || !rules.anyFile) && found > SCAN_MAX) {
    await refuse(`The upload for ${sha} is ${found} bytes of text, which is too much text to scan for secrets. Split it first.`);
  }
  const r = await call(`/object/${BUCKET}/${staging}`);
  if (await isGone(r)) return null;
  if (!r.ok) throw new Error(`Storage couldn't read the upload for ${sha} (${r.status}).`);
  let hash: string, text: string | null = null;
  if (found <= SCAN_MAX) {
    const bytes = new Uint8Array(await r.arrayBuffer());
    hash = await sha256(bytes);
    if (hash === sha) {
      const plain = plainText(bytes);
      if (plain === null && !rules.anyFile) await refuse(`The file uploaded for ${sha} isn't plain UTF-8 text, so Clyde deleted it. ${TEXT_ONLY}`);
      text = plain ?? (texty ? utf8(bytes) : null);
    }
  } else {
    const h = createHash("sha256");
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) h.update(chunk);
    hash = h.digest("hex");
  }
  if (hash !== sha) await refuse(`The file uploaded for ${sha} has a different sha256, so memory deleted it. Upload the file again.`);
  return { sha256: sha, media_type: up.media_type, size: found, text, staging };
}
export const TEXT_ONLY = "This plan stores Markdown and text files only. Put other files in Google Drive, S3 or R2 and save the link.";

class NeitherCopy extends Error {
  constructor(sha: string, readonly staging: string) {
    super(`Storage has neither copy of a new file ${sha}.`);
  }
}

export async function settleFile(owner: string, sha: string) {
  const staging = await stagingOf(root, sha, owner);
  if (!staging) return;
  const how = await bringIn(staging, await keyOf(sha, "final", owner));
  if (how === "missing") throw new NeitherCopy(sha, staging);
  const done = await root`update memory.blob set state = 'stored', staging_key = null
    where owner_id = ${owner}::uuid and sha256 = ${sha} and staging_key = ${staging} returning 1`;
  if (how === "there") await removeStaged(owner, staging);
  if (done.length) return;
  await root`insert into memory.pending_storage_delete (owner_id, sha256) select ${owner}::uuid, ${sha}
    where not exists (select 1 from memory.blob where owner_id = ${owner}::uuid and sha256 = ${sha})
      and not exists (select 1 from memory.entry_agent_blob where owner_id = ${owner}::uuid and masked_sha256 = ${sha})
    on conflict (owner_id, sha256, bucket_which) do nothing`;
}

async function markMissing(owner: string, sha: string, staging: string) {
  if (await size(staging) !== null || await size(await keyOf(sha, "final", owner)) !== null) return false;
  const marked = await root`update memory.blob set state = 'missing', staging_key = null
    where owner_id = ${owner}::uuid and sha256 = ${sha} and state = 'pending' and staging_key = ${staging} returning 1`;
  return marked.length > 0;
}

export async function settleStragglers(until: number): Promise<number> {
  let failed = 0;
  for (const r of await root`select owner_id::text as owner, sha256 from memory.blob
      where state = 'pending' and created_at < now() - interval '1 minute' order by created_at limit 500`) {
    if (Date.now() > until) break;
    try {
      await settleFile(r.owner, r.sha256).catch(async (e) => {
        if (!(e instanceof NeitherCopy) || !await markMissing(r.owner, r.sha256, e.staging)) throw e;
        console.warn(`${e.message} It is marked missing until someone sends it again.`);
      });
    } catch (e) {
      failed++;
      console.error("new file:", (e as Error).message);
    }
  }
  return failed;
}

export const sweepIncoming = () => sweepFolder("incoming", UPLOAD_TTL_SECONDS, new Set());
export async function sweepVerified() {
  const inUse = new Set((await root`select staging_key from memory.blob where state = 'pending'`).map((r) => String(r.staging_key)));
  return await sweepFolder("verified", ORPHAN_SECONDS, inUse);
}

async function sweepFolder(prefix: string, seconds: number, inUse: ReadonlySet<string>): Promise<number> {
  let deleted = 0;
  let offset = 0;
  for (let page = 0; page < 10_000; page++) {
    const r = await call(`/object/list/${BUCKET}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ prefix, limit: 100, offset }),
    });
    if (!r.ok) throw new Error(`Storage couldn't list ${prefix}/ (${r.status}).`);
    const items: Row[] = await r.json();
    // A folder (an owner's) has no id. Its uploads are swept on their own.
    if (!prefix.includes("/")) {
      for (const f of items.filter((o) => o.name && !o.id && !SHA_RE.test(o.name))) deleted += await sweepFolder(`${prefix}/${f.name}`, seconds, inUse);
    }
    const old = items.filter((o) => o.name && Date.now() - Date.parse(o.created_at) > seconds * 1000).map((o) => `${prefix}/${o.name}`)
      .filter((key) => !inUse.has(key));
    let removedHere = 0;
    if (old.length) {
      const del = await call(`/object/${BUCKET}`, {
        method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ prefixes: old }),
      });
      await del.body?.cancel().catch(() => {});
      if (del.ok) {
        removedHere = old.length;
        deleted += removedHere;
      }
    }
    if (items.length < 100) return deleted;
    offset += Math.max(1, items.length - removedHere);
  }
  return deleted;
}

export const overMissing = (db: Sql) => db`on conflict (owner_id, sha256) do update set media_type = excluded.media_type, size = excluded.size,
  content = excluded.content, stored = excluded.stored, state = excluded.state, staging_key = excluded.staging_key, created_at = now()
  where memory.blob.state = 'missing'`;

export const downloadLine = (f: Row, url: string) =>
  `Blob ${f.sha256}: ${f.media_type}, ${f.size} bytes. Download it within ${LINK_SECONDS} seconds: ${url}`;
export const DOWNLOAD_LINE = /^Blob ([0-9a-f]{64}): ([^,]+), (\d+) bytes\. Download it within \d+ seconds: (https:\/\/\S+)$/;

export type StorageCap = { total: number | null; unlimited: boolean };
const NO_PLAN_CAP: StorageCap = { total: null, unlimited: false };
export async function quotaCap(own: StorageCap = NO_PLAN_CAP): Promise<number> {
  if (own.total !== null) return own.total;
  if (own.unlimited) return Infinity;
  const [row] = await root`select value from memory.setting where name = 'blob_quota_bytes'`;
  const v = String(row?.value ?? "").trim();
  return /^\d+$/.test(v) ? Number(v) : Infinity;
}

export const lockQuota = (db: Sql) =>
  db`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext('memory-blob-quota'))`;

export type Reserved = { principal: string; shas: string[] };
export async function heldBytes(db: Sql = sql, owner: string | null = null, except: Reserved = { principal: "", shas: [] }): Promise<number> {
  const o = owner ? db`${owner}::uuid` : db`memory.owner_default()`;
  const [row] = await db`select
    (select coalesce(sum(size), 0) from memory.blob where owner_id = ${o} and state <> 'missing' and media_type not like ${COLD_ARCHIVE_MEDIA_TYPE + "%"})::bigint
    + (select coalesce(sum(size), 0) from memory.upload where owner_id = ${o} and created_at > now() - make_interval(secs => ${UPLOAD_TTL_SECONDS})
        and not (principal = ${except.principal} and sha256 = any(${except.shas}::text[])))::bigint as used`;
  return Number(row.used);
}

export async function quota(db: Sql = sql, own?: StorageCap, except?: Reserved) {
  return { used: await heldBytes(db, null, except), cap: await quotaCap(own) };
}

async function deleteStoragePrefix(prefix: string): Promise<number> {
  if (!storageOn() || !prefix) return 0;
  let removed = 0;
  const attempted = new Set<string>();
  for (let page = 0; page < 10_000; page++) {
    const r = await call(`/object/list/${BUCKET}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ prefix, limit: 100, offset: 0 }),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      throw new Error(`Storage refused to list files to delete (${r.status}).`);
    }
    const items: Row[] = await r.json();
    if (!items.length) return removed;
    const files: string[] = [];
    for (const o of items) {
      const name = String(o.name ?? "");
      if (!name) continue;
      if (o.id === null && o.created_at === null) {
        removed += await deleteStoragePrefix(`${prefix}/${name}`);
      } else {
        const key = `${prefix}/${name}`;
        if (!attempted.has(key)) {
          attempted.add(key);
          files.push(key);
        }
      }
    }
    if (!files.length) return removed;
    const del = await call(`/object/${BUCKET}`, {
      method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ prefixes: files }),
    });
    await del.body?.cancel().catch(() => {});
    if (!del.ok) throw new Error(`Storage refused to delete files (${del.status}).`);
    removed += files.length;
    if (items.length < 100) return removed;
  }
  return removed;
}

/** Delete every Storage object held under this non-Wen owner's prefix (`<owner>/`, `incoming/<owner>/`, and legacy `cold/<owner>/`). */
export async function removeOwner(owner: string): Promise<number> {
  if (!storageOn() || !owner || owner === await wen()) return 0;
  return await deleteStoragePrefix(owner) + await deleteStoragePrefix(`incoming/${owner}`) + await deleteStoragePrefix(`verified/${owner}`) +
    await deleteStoragePrefix(`cold/${owner}`);
}
