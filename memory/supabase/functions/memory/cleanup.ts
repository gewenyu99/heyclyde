// The three ways to take notes, or words in them, away from agents (v4), and the owner's side of each at /me.
//
//   amnestics  an agent masks literal words. Agents read [redacted] from then on. The note and the owner's export stay as they were, and
//              the owner can undo it. It is the only one of the three an agent can finish alone, so it is held to small amounts.
//   forget     hides a note with every note it replaced. An agent asks and the owner confirms. Only the owner can bring it back.
//   redact     takes words, or whole notes, out for good. An agent asks and the owner confirms. redact-sweep.ts finishes the work.
//
// An agent never learns here whether a note it can't read exists: a missing, a private and a hidden note all answer the same.
import {
  type Batch,
  type ColdRecord,
  forgetBatch,
  listBatches,
  type ReadBatch,
  readBatches,
  withLivePolicy,
} from "./archive.ts";
import * as store from "./blobs.ts";
import { afterCommit, asTenant, currentOwner, type Row, type Sql, sql } from "./db.ts";
import { sha256 } from "./embed.ts";
import {
  agentRecords,
  CJK,
  coldRules,
  type ColdRules,
  contentShaOf,
  coverage,
  idSha,
  type Layer,
  layersOn,
  MASK_FIELDS,
  type MaskField,
  lockNotes,
  lockRows,
  maskHits,
  survivingMasks,
  maskLayers,
  maskText,
  MAX_COVERED,
  messageFileSha,
  nameSha,
  REPLACEMENT,
  settledRecords,
  sourceSha,
} from "./masks.ts";
import { type AgentScope, canReadEntry } from "./permissions.ts";
import {
  ACTIVE,
  type Affected,
  affected,
  agentsChanged,
  buildPending,
  cleaned,
  dropBatch,
  dropCopies,
  dropPolicies,
  enqueue,
  heldFiles,
  type JobRules,
  keepReplaced,
  lockCleanup,
  mark,
  maybeText,
  type QuestFile,
  questFiles,
  rebuildFiles,
  releaseFiles,
  rulesOf,
  saidElsewhere,
  swapFile,
  textOf,
  tombstoneFiles,
} from "./redact-sweep.ts";
import { Refused } from "./write.ts";

const OWNER_PAGE = "https://heyclyde.me/cleanup";
const MAX_IDS = 50, MAX_SPANS = 20, MAX_SPAN = 500, MAX_AGENT_SPANS = 10, MASKS_AN_HOUR = 200;
/** Requests that may wait for the owner: from all agents together, and from one computer or app. */
const MAX_WAITING = 20, MAX_WAITING_EACH = 5;
/** How much text of the notes to erase is looked for elsewhere. The largest files over this are only counted. */
const MAX_TEXT = 2_000_000;
/** The most notes one chain may bring into a forget or a redact. */
const MAX_CHAIN = 1000;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, REASON = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const TEXT_FIELDS = ["title", "body", "evidence", "project_slug"] as const;

const notFound = (id: string) => new Refused(`Not found: ${id}.`);
const BUSY = "redact_in_progress: a permanent redact of one of these notes is still running. Try again once it is done.";

// ---------------------------------------------------------------- arguments
function onlyKnown(args: Row, known: string[]) {
  const unknown = Object.keys(args).filter((k) => !known.includes(k)).sort();
  if (unknown.length) throw new Refused(`Unknown arguments: ${unknown.map((k) => k.slice(0, 40)).join(", ")}. It takes ${known.join(", ")}.`);
}
function idsOf(v: unknown): string[] {
  if (!Array.isArray(v) || !v.length || v.length > MAX_IDS || v.some((x) => typeof x !== "string" || !ENTRY_ID.test(x.trim()))) {
    throw new Refused(`ids must be a list of 1 to ${MAX_IDS} entry ids.`);
  }
  return [...new Set(v.map((x: string) => x.trim()))];
}
function spansOf(v: unknown): string[] {
  if (!Array.isArray(v) || !v.length || v.length > MAX_SPANS || v.some((x) => typeof x !== "string")) {
    throw new Refused(`spans must be a list of 1 to ${MAX_SPANS} exact strings.`);
  }
  const spans = [...new Set(v.map((x: string) => x.trim()))];
  for (const s of spans) {
    const n = [...s].length;
    if (n < (CJK.test(s) ? 2 : 4) || n > MAX_SPAN || s.includes("\0")) {
      throw new Refused(`Each span is an exact string of 4 to ${MAX_SPAN} characters, or from 2 in Chinese, Japanese or Korean. There are no wildcards.`);
    }
  }
  return spans;
}
function fieldsOf(v: unknown, known: readonly MaskField[] = MASK_FIELDS): MaskField[] {
  if (v === undefined || v === null) return [...known];
  if (!Array.isArray(v) || !v.length || v.some((f) => !(known as readonly unknown[]).includes(f))) {
    throw new Refused(`fields must be a list of ${known.join(", ")}.${known.length < MASK_FIELDS.length ? ` Only the person can mask a project's name, with their own sign-in at POST /me/amnestics.` : ""}`);
  }
  return known.filter((f) => v.includes(f));
}
/** A project's name decides what agents read, so masking it is no small thing. */
const AGENT_FIELDS = MASK_FIELDS.filter((f) => f !== "project_slug");
function reasonOf(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !REASON.test(v)) throw new Refused("reason_code is 1 to 40 lowercase letters, digits, dashes and underscores. It is kept, so it says nothing of the note.");
  return v;
}

// ---------------------------------------------------------------- chains
type Note = { id: string; row: Row; live: boolean };
type Chain = {
  /** The asked notes and all they replaced, oldest replacement included, live or archived. */
  notes: Map<string, Note>;
  /** Every id under one asked note, itself first, whether or not its note is still there. */
  under: Map<string, string[]>;
};

/** Follows "supersedes" down from each id, across live links and what archived notes say of theirs, until nothing older turns up. A note
 * that is forgotten or erased is passed through and left out. `lock` holds the live rows to the end of the transaction, and "all" the quests
 * that name them and the notes in them too, which an erase changes (lockRows). */
async function chain(db: Sql, ids: string[], cold: ColdRecord[], rules: ColdRules, opts: { follow?: boolean; lock?: boolean | "all" } = {}): Promise<Chain> {
  const older = new Map<string, Set<string>>();
  const edge = (newer: unknown, old: unknown) => {
    if (typeof newer !== "string" || typeof old !== "string" || newer === old) return;
    older.set(newer, (older.get(newer) ?? new Set()).add(old));
  };
  const coldById = new Map<string, ColdRecord>();
  for (const r of cold) if (!coldById.has(r.id)) coldById.set(r.id, r);
  if (opts.follow !== false) {
    for (const l of await db`select src, dst from memory.link where owner_id = memory.owner_default() and type = 'supersedes'`) edge(l.src, l.dst);
    for (const r of cold) {
      edge(r.superseded_by, r.id);
      for (const l of r.links ?? []) if (l.type === "supersedes") l.dir === "to" ? edge(r.id, l.other) : edge(l.other, r.id);
    }
  }
  const under = new Map<string, string[]>(), all = new Set<string>();
  for (const id of ids) {
    const seen = new Set([id]);
    for (const at of seen) for (const next of older.get(at) ?? []) seen.add(next);
    under.set(id, [...seen]);
    for (const x of seen) all.add(x);
  }
  const shown = [...all].filter((id) => !rules.forgotten.has(id) && !rules.erased.has(idSha(id))).sort();
  const rows = opts.lock === "all" ? (await lockRows(db, shown)).filter((r) => shown.includes(String(r.id)))
    : await db`select * from memory.entry where owner_id = memory.owner_default() and id = any(${shown}::text[]) order by id ${opts.lock ? db`for update` : db``}`;
  const live = new Map(rows.map((r) => [String(r.id), r as Row]));
  // An archived note says who could read it on the day it was archived. What the owner decided since counts (authorize).
  const kept = new Map((await withLivePolicy(db, shown.filter((id) => !live.has(id) && coldById.has(id)).map((id) => ({ ...coldById.get(id)! })))).map((r) => [r.id, r]));
  const notes = new Map<string, Note>();
  for (const id of shown) {
    const row = live.get(id) ?? kept.get(id);
    if (row) notes.set(id, { id, row: row as Row, live: live.has(id) });
  }
  return { notes, under };
}

async function busy(db: Sql, ids: string[], except: string | null = null) {
  return (await db`select 1 from memory.redact_job where owner_id = memory.owner_default() and state = any(${ACTIVE}::text[])
    and target_ids_temp && ${ids}::text[] and (${except}::uuid is null or job_id <> ${except}::uuid) limit 1`).length > 0;
}

/** Refuses unless the agent may read every note under every id it asked for. One it can't read refuses the id it asked for, in the words a
 * missing note gets, so the answer never says that a hidden note is down there. */
function authorize(c: Chain, ids: string[], scope: AgentScope) {
  for (const id of ids) {
    const readable = (n: Note) => n.row.sensitivity !== "private" && canReadEntry(scope, n.row);
    if (!c.notes.has(id) || !c.under.get(id)!.every((x) => !c.notes.has(x) || readable(c.notes.get(x)!))) throw notFound(id);
  }
}

const hashOf = async (kind: string, notes: Iterable<Note>, extra: unknown[] = []) =>
  await sha256(JSON.stringify([kind, ...extra, [...notes].map((n) => `${n.id}:${contentShaOf(n.row)}`).sort()]));
const entries = (n: number) => `${n} ${n === 1 ? "note" : "notes"}`;
const archivedIn = (c: Chain) => [...c.notes.values()].filter((n) => !n.live).length;
const chainOf = (c: Chain) => [...c.notes.keys()];

// ---------------------------------------------------------------- amnestics
/** Whether a span is part of an id. An id can't change, so the reply says so. */
const inId = (id: string, spans: string[]) => spans.some((s) => id.toLowerCase().includes(s.toLowerCase()) || id.toLowerCase().includes(slug(s)));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || s.toLowerCase();

type Masked = { notes: number; archived: number; skipped: number; pending: number; binary: number; idHolds: boolean };

/** Rows one computer or app made, whatever names its agents took: applied_by and requested_by are "principal" or "principal|name". */
const byPrincipal = (col: string, principal: string) => sql`(${sql(col)} = ${principal} or starts_with(${sql(col)}, ${principal + "|"}))`;

const REFUSED = "amnestics_refused";
class TooMany extends Refused {
  constructor(n: number) {
    super(`Agents here have used ${n} of the ${MASKS_AN_HOUR} notes they may mask in an hour, and a refused call counts too. Try again later.`);
  }
}
/** The notes one sign-in masked in the last hour, and the ones it named in calls that were refused. A new name is no new allowance. */
async function usedThisHour(principal: string): Promise<number> {
  const [{ n }] = await sql`select (select count(distinct (entry_id, created_at)) from memory.amnestic_mask where owner_id = memory.owner_default()
      and ${byPrincipal("applied_by", principal)} and created_at > now() - interval '1 hour')
    + (select coalesce(sum((after->>'notes')::int), 0) from memory.admin_audit where owner_id = memory.owner_default()
      and action = ${REFUSED} and target = ${`amnestics:${principal}`} and at > now() - interval '1 hour') as n`;
  return Number(n);
}

/** Puts a mask on each note that shows one of these words to agents. Only what agents see is searched and answered on, so a word another mask
 * covers counts as absent and nobody can feel for it. `raw` is the archive, read whole. `agent` is null for the owner, whom the limits
 * don't bind. */
async function mask(ids: string[], spans: string[], fields: MaskField[], raw: ColdRecord[], key: string,
  opts: { follow: boolean; by: string; reason: string | null; agent: { scope: AgentScope; principal: string } | null }): Promise<Masked> {
  const owner = currentOwner()!, limited = opts.agent !== null;
  const first = await coldRules(sql), c = await chain(sql, ids, settledRecords(raw, first), first, { follow: opts.follow, lock: true });
  if (opts.agent) authorize(c, ids, opts.agent.scope);
  else for (const id of ids) if (!c.notes.has(id)) throw notFound(id);
  const all = chainOf(c);
  if (all.length > MAX_IDS) throw new Refused(`These notes and the ones they replaced are ${all.length}. One mask covers ${MAX_IDS} at most.`);
  if (limited && [...c.notes.values()].some((n) => n.row.authority === "approved")) {
    throw new Refused(`One of these notes, or one they replaced, is approved, so only the person can mask it, with their own sign-in at POST /me/amnestics. ${OWNER_PAGE} shows what is masked.`);
  }
  await lockNotes(sql, all);
  if (await busy(sql, all)) throw new Refused(BUSY);
  // A note that went to the archive while its row was waited for is in neither place that was read.
  await unmoved(key);

  // Read again under the locks, so a mask made a moment ago counts.
  const rules = await coldRules(sql), seen = new Map<string, Row>();
  for (const r of await sql`select id, title, body, evidence, project_slug from memory.entry_agent_live where id = any(${all}::text[])`) seen.set(r.id, r);
  for (const r of agentRecords(settledRecords(raw, rules).filter((r) => c.notes.has(r.id) && !c.notes.get(r.id)!.live), rules)) if (!seen.has(r.id)) seen.set(r.id, r);
  const files = fields.includes("artifacts")
    ? await sql`select x.entry_id, x.name, x.sha256, b.media_type, b.size, b.stored, b.content
        from memory.entry_blob x join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256
        where x.owner_id = memory.owner_default() and x.entry_id = any(${all}::text[])`
    : [];

  // How many strings this sign-in has on each note, and one it gave twice counts twice. Were they held against what others masked, a guess
  // that makes no new string would be a right one.
  const given = new Map(opts.agent ? (await sql`select entry_id, sum(n)::int as n from (
      select m.entry_id, m.created_at, count(distinct s.v) as n from memory.amnestic_mask m cross join lateral jsonb_array_elements_text(m.spans) s(v)
      where m.owner_id = memory.owner_default() and m.entry_id = any(${all}::text[]) and m.reverted_at is null and ${byPrincipal("m.applied_by", opts.agent.principal)}
      group by 1, 2) c group by 1`).map((r) => [String(r.entry_id), Number(r.n)] as const) : []);
  const add: { id: string; fields: MaskField[]; spans: string[] }[] = [];
  for (const id of all) {
    const text = seen.get(id);
    if (!text) continue;
    const hits = new Map<MaskField, Set<string>>();
    const hit = (field: MaskField, s: string) => hits.set(field, (hits.get(field) ?? new Set()).add(s));
    const look = (field: MaskField, value: string | null | undefined) => {
      for (const s of spans) if (value && maskHits(value, [s]).length) hit(field, s);
    };
    for (const f of TEXT_FIELDS) if (fields.includes(f)) look(f, text[f]);
    const had = layersOn(rules, id, "artifacts"), texts: string[] = [];
    for (const f of files.filter((f) => f.entry_id === id)) {
      texts.push(f.name);
      look("artifacts", maskLayers(f.name, had));
      if (f.stored === "db") {
        const value = textOf(f.content);
        if (value === null) continue;
        look("artifacts", maskLayers(value, had));
        texts.push(value);
        // What a file in Storage says is only known once it is read, after this answers. The strings go on the note's files alone, in case.
      } else if (maybeText(f)) spans.forEach((s) => hit("artifacts", s));
    }
    if (!hits.size) continue;
    if (opts.agent) {
      const by = opts.agent.principal;
      if ((given.get(id) ?? 0) + new Set([...hits.values()].flatMap((s) => [...s])).size > MAX_AGENT_SPANS) {
        throw new Refused(`An agent may mask ${MAX_AGENT_SPANS} strings in one note, repeats included, and this would make more. Ask the person: forget and redact take whole notes, once they confirm.`);
      }
      // One answer whatever it is that would lose too much. Which one it was is a thing to learn from.
      const over = (field: MaskField, value: string | null | undefined, on: Layer[]) =>
        Boolean(value) && hits.has(field) && coverage(value!, [...on, { spans: [...hits.get(field)!], all: false, by }]) > MAX_COVERED;
      if (TEXT_FIELDS.some((f) => over(f, c.notes.get(id)!.row[f], layersOn(rules, id, f))) || texts.some((t) => over("artifacts", t, had))) {
        throw new Refused(`That would hide more than ${MAX_COVERED * 100}% of what one of these notes says. Ask the person: forget and redact take whole notes, once they confirm.`);
      }
    }
    // One row for the fields that take the same strings. What one call made counts as one mask (memory.active_masks).
    const rows = new Map<string, MaskField[]>();
    for (const f of MASK_FIELDS) if (hits.has(f)) {
      const key = JSON.stringify(spans.filter((s) => hits.get(f)!.has(s)));
      rows.set(key, [...(rows.get(key) ?? []), f]);
    }
    for (const [key, on] of rows) add.push({ id, fields: on, spans: JSON.parse(key) });
  }
  if (!add.length) throw new Refused("None of these strings is in what agents can read of these notes. Spans match exactly, letter case included.");
  const notes = [...new Set(add.map((m) => m.id))];
  if (opts.agent) {
    const n = await usedThisHour(opts.agent.principal);
    if (n + notes.length > MASKS_AN_HOUR) throw new TooMany(n);
  }
  for (const m of add) {
    await sql`insert into memory.amnestic_mask (entry_id, fields, spans, applied_by, reason_code)
      values (${m.id}, ${m.fields}::text[], ${sql.json(m.spans)}, ${opts.by}, ${opts.reason})`;
  }
  const made = await remask(owner, notes);
  await sql`insert into memory.admin_audit (action, target, before, after, actor)
    values ('amnestics', 'amnestics', null, ${sql.json({ notes: notes.length, reason_code: opts.reason })}, ${limited ? "agent" : "owner"})`;
  return {
    notes: notes.length, archived: notes.filter((id) => !c.notes.get(id)!.live).length, skipped: all.length - notes.length, ...made,
    idHolds: add.some((m) => inId(m.id, m.spans)),
  };
}

/** Makes what agents read of these notes again: their text, the text of every note in a project among them, their files and vectors. */
async function remask(owner: string, ids: string[]) {
  const members = await sql`select id from memory.entry where owner_id = memory.owner_default() and project = any(${ids}::text[])`;
  await refreshLive([...new Set([...ids, ...members.map((r) => String(r.id))])]);
  // A note that went to the archive reads through its masks from there, so what was made of it here is of no use.
  await sql`delete from memory.entry_agent_view v where v.owner_id = memory.owner_default()
    and not exists (select 1 from memory.entry e where e.owner_id = v.owner_id and e.id = v.entry_id)`;
  const files = await rebuildFiles(sql, owner, ids, await heldFiles(sql, owner));
  if (files.pending) afterCommit(() => buildPending(owner));
  await agentsChanged(sql, owner);
  return files;
}

/** The agent views of these live notes, and no vector that was made from another view. */
async function refreshLive(ids: string[]) {
  for (let i = 0; i < ids.length; i += 500) {
    const page = ids.slice(i, i + 500);
    await sql`select memory.refresh_agent_view(memory.owner_default(), i) from unnest(${page}::text[]) i`;
    await sql`delete from memory.entry_embedding x where x.owner_id = memory.owner_default() and x.entry_id = any(${page}::text[]) and x.mask_version is distinct from
      coalesce((select v.mask_version from memory.entry_agent_view v where v.owner_id = x.owner_id and v.entry_id = x.entry_id), 0)`;
  }
}

/** Who asks, for the tools below. `own` is whether the call came in an MCP session of the caller's own. */
export type Caller = { args: Row; principal: string; agent: string; scope: AgentScope; own: boolean; archive: Archive | null };
const callerName = (c: Caller) => `${c.principal}|${c.agent}`.slice(0, 200);
function inSession(c: Caller) {
  if (!c.own) throw new Refused("This tool needs a session of its own: connect again and send the mcp-session-id header the server gave at initialize.");
}

export async function amnesticsTool(c: Caller): Promise<string> {
  inSession(c);
  onlyKnown(c.args, ["ids", "spans", "fields", "include_chain", "reason_code"]);
  const { args } = c, follow = args.include_chain ?? true;
  if (typeof follow !== "boolean") throw new Refused("include_chain must be true or false.");
  const ids = idsOf(args.ids), spans = spansOf(args.spans), fields = fieldsOf(args.fields, AGENT_FIELDS), reason = reasonOf(args.reason_code);
  // One call at a time for a sign-in, up to its commit, so no two count the same hour and both fit. Before any note is locked.
  await sql`select pg_advisory_xact_lock(hashtextextended('amnestics:' || memory.owner_default()::text || ':' || ${c.principal}::text, 0))`;
  const used = await usedThisHour(c.principal);
  if (used >= MASKS_AN_HOUR) throw new TooMany(used);
  const raw = await archived(c);
  let r: Masked;
  try {
    r = await mask(ids, spans, fields, raw, c.archive!.key, { follow, by: callerName(c), reason, agent: { scope: c.scope, principal: c.principal } });
  } catch (e) {
    if (e instanceof Moved) throw new Refused(MOVING);
    // What a refusal says is worth guesses, so each costs what a mask does. A refusal is an answer, and the call's transaction still commits.
    if (e instanceof Refused && !(e instanceof TooMany) && e.message !== BUSY) {
      await sql`insert into memory.admin_audit (action, target, before, after, actor) values (${REFUSED}, ${`amnestics:${c.principal}`}, null, ${sql.json({ notes: ids.length })}, 'agent')`;
    }
    throw e;
  }
  return [
    `Masked ${entries(r.notes)}${r.archived ? ` (${r.archived} archived)` : ""}. Every agent now reads [redacted] there. The notes themselves are unchanged.`,
    r.skipped ? `${entries(r.skipped)} in the chain had none of these strings.` : "",
    r.pending ? `${r.pending} larger ${r.pending === 1 ? "file is" : "files are"} hidden from agents until the masked copy is ready. One that would lose more than ${MAX_COVERED * 100}% of its text stays as it was.` : "",
    r.binary ? `${r.binary} ${r.binary === 1 ? "file isn't" : "files aren't"} text and can't be masked, so agents still get ${r.binary === 1 ? "it" : "them"} as before.` : "",
    r.idHolds ? "id_slug_contains_span: true. A note's id has one of these strings in it, and a mask can't change an id. A redact of the whole note removes it." : "",
    `The person sees every mask and can undo it at ${OWNER_PAGE}.`,
  ].filter(Boolean).join("\n");
}

// ---------------------------------------------------------------- the archive, read whole
/** A batch that can't be read, so nobody can say what is in it. */
class Unreadable extends Error {
  constructor(readonly batches: { sha256: string; fault: string }[]) {
    super("Archived notes couldn't be read.");
  }
}
const faultsIn = (read: ReadBatch[]) => read.flatMap((r) => "fault" in r ? [{ sha256: r.batch.sha256, fault: r.fault as string }] : []);
const recordsIn = (read: ReadBatch[]) => read.flatMap((r) => "records" in r ? r.records : []);

/** The text of the Storage files a step needs, by sha256. null for one that isn't there or isn't text, undefined for one Storage won't give now. */
type Files = Map<string, string | null | undefined>;
class NeedFiles extends Error {
  constructor(readonly shas: string[]) {
    super("Files have to be read first.");
  }
}
const keyOf = (batches: Batch[]) => batches.map((b) => b.sha256).join();
/** A batch was written after the archive was read. */
class Moved extends Error {}
const MOVING = "Notes are moving to the archive this moment. Try again.";
/** Fails unless the archive is still what was read. Asked again once the notes' rows are held, since the archive may have moved one of them
 * while they were waited for. */
async function unmoved(key: string) {
  if (keyOf(await listBatches(sql)) !== key) throw new Moved();
}

/** Runs fn in a transaction for the owner with every archived note, read in none. If the archive changed while it was read, or fn finds it
 * moved since (unmoved), it is read again. When fn throws NeedFiles, those files are read the same way, and fn runs again with them. */
async function withArchive<T>(owner: string, fn: (cold: ColdRecord[], files: Files, key: string) => Promise<T>): Promise<T> {
  const files: Files = new Map();
  for (let tries = 0; tries < 6; tries++) {
    const batches = await asTenant(owner, () => listBatches(sql));
    const read = await readBatches(owner, batches, { kept: true }), faults = faultsIn(read);
    if (faults.length) throw new Unreadable(faults);
    try {
      const done = await asTenant(owner, async () => keyOf(await listBatches(sql)) === keyOf(batches) ? { value: await fn(recordsIn(read), files, keyOf(batches)) } : null);
      if (done) return done.value;
    } catch (e) {
      if (e instanceof Moved) continue;
      if (!(e instanceof NeedFiles)) throw e;
      for (const sha of e.shas) {
        try {
          files.set(sha, store.storageOn() ? textOf(await store.get(sha, owner)) : null);
        } catch {
          files.set(sha, undefined);
        }
      }
    }
  }
  throw new Problem(503, "The archive is changing right now. Try again in a minute.");
}

/** The archive as it was read for an agent's call, before the call's own transaction opened. */
export type Archive = { key: string; records: ColdRecord[]; unreadable: boolean };
const NEEDS_ARCHIVE = new Set(["amnestics", "forget", "redact"]), MAX_PEEK = 512 * 1024;
/** Reads the archive for a request that calls one of the three tools, and null for any other. No transaction is open here, so a slow Storage
 * holds none of the few connections agents share. */
export async function archiveAhead(req: Request, owner: string): Promise<Archive | null> {
  if (req.method !== "POST" || !(Number(req.headers.get("content-length") ?? 0) <= MAX_PEEK)) return null;
  let calls: Row[];
  try {
    const body = JSON.parse(await req.clone().text());
    calls = (Array.isArray(body) ? body : [body]).filter((m) => m?.method === "tools/call" && NEEDS_ARCHIVE.has(m.params?.name));
  } catch {
    return null;
  }
  if (!calls.some((m) => !["status", "restore"].includes(m.params.arguments?.action))) return null;
  const batches = await asTenant(owner, () => listBatches(sql)), read = await readBatches(owner, batches, { kept: true });
  return { key: keyOf(batches), records: recordsIn(read), unreadable: faultsIn(read).length > 0 };
}

/** What archiveAhead read, once it is sure that the archive is still the same. */
async function archived(c: Caller): Promise<ColdRecord[]> {
  if (!c.archive) throw new Refused("Send this call on its own.");
  if (c.archive.unreadable) {
    throw new Refused(`Some archived notes can't be read right now, so nobody can say what this note replaced. Try again later, or ask the person to look at ${OWNER_PAGE}.`);
  }
  if (keyOf(await listBatches(sql)) !== c.archive.key) throw new Refused(MOVING);
  return c.archive.records;
}

// ---------------------------------------------------------------- requests
type Ask = { kind: "forget" | "redact"; mode: "spans" | "entry"; spans: string[]; fields: MaskField[]; reason: string | null; by: string; principal: string | null };
const askHash = (a: Pick<Ask, "kind" | "mode" | "spans" | "fields">, c: Chain) =>
  a.kind === "forget" ? hashOf("forget", c.notes.values())
    : hashOf("redact", c.notes.values(), [a.mode, ...(a.mode === "spans" ? [[...a.spans].sort(), [...a.fields].sort()] : [])]);

/** Files a chain's live notes hold, by their rows alone. */
const filesOf = (ids: string[]) =>
  sql`select x.entry_id, x.name, x.sha256, b.media_type, b.size, b.stored from memory.entry_blob x
    join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256
    where x.owner_id = memory.owner_default() and x.entry_id = any(${ids}::text[]) order by x.entry_id, x.name`;

/** Keeps a request for the owner to confirm. Nothing changes yet. */
async function request(a: Ask, ids: string[], cold: ColdRecord[], scope: AgentScope | "owner") {
  // One at a time, so the same request twice is one, and no two slip under a limit together.
  await lockCleanup(sql);
  const rules = await coldRules(sql), c = await chain(sql, ids, settledRecords(cold, rules), rules);
  if (scope === "owner") {
    for (const id of ids) if (!c.notes.has(id)) throw notFound(id);
  } else authorize(c, ids, scope);
  const all = chainOf(c);
  if (all.length > MAX_CHAIN) throw new Refused(`These notes and the ones they replaced are ${all.length}. ${MAX_CHAIN} is the most for one request.`);
  if (await busy(sql, all)) throw new Refused(BUSY);
  const hash = await askHash(a, c), files = a.kind === "redact" && a.fields.includes("artifacts") ? await filesOf(all) : [];
  const counts = { notes: all.length, archived: archivedIn(c), files: files.length };
  const [same] = a.kind === "forget"
    ? await sql`select request_id as id from memory.cleanup_request where owner_id = memory.owner_default() and state = 'pending_confirmation' and expires_at > now() and chain_hash = ${hash} limit 1`
    : await sql`select job_id as id from memory.redact_job where owner_id = memory.owner_default() and state = 'pending_confirmation' and expires_at > now() and chain_hash = ${hash} limit 1`;
  if (same) return { id: String(same.id), counts };
  if (scope !== "owner") {
    const [{ mine }] = await sql`select (select count(*)::int from memory.cleanup_request where owner_id = memory.owner_default() and state = 'pending_confirmation' and expires_at > now()
        and ${byPrincipal("requested_by", a.principal ?? "")})
      + (select count(*)::int from memory.redact_job where owner_id = memory.owner_default() and state = 'pending_confirmation' and expires_at > now()
        and ${byPrincipal("requested_by", a.principal ?? "")}) as mine`;
    if (mine >= MAX_WAITING_EACH) throw new Refused(`${mine} requests from here already wait for the person at ${OWNER_PAGE}. Ask again once they have answered some.`);
    const [{ n }] = await sql`select (select count(*)::int from memory.cleanup_request where owner_id = memory.owner_default() and state = 'pending_confirmation' and expires_at > now())
      + (select count(*)::int from memory.redact_job where owner_id = memory.owner_default() and state = 'pending_confirmation' and expires_at > now()) as n`;
    if (n >= MAX_WAITING) throw new Refused(`${n} requests already wait for the person at ${OWNER_PAGE}. Ask again once they have answered some.`);
  }
  const [row] = a.kind === "forget"
    ? await sql`insert into memory.cleanup_request (chain_hash, target_ids_temp, entry_count, reason_code, requested_by)
        values (${hash}, ${all}::text[], ${all.length}, ${a.reason}, ${a.by}) returning request_id as id`
    : await sql`insert into memory.redact_job (mode, chain_hash, fields, target_ids_temp, spans_temp, candidate_blob_shas_temp, counts, reason_code, requested_by)
        values (${a.mode}, ${hash}, ${a.mode === "spans" ? a.fields : []}::text[], ${all}::text[], ${a.mode === "spans" ? sql.json({ spans: a.spans }) : null},
          ${[...new Set(files.map((f) => String(f.sha256)))]}::text[], ${sql.json(counts)}, ${a.reason}, ${a.by}) returning job_id as id`;
  return { id: String(row.id), counts };
}

export async function forgetTool(c: Caller): Promise<string> {
  inSession(c);
  const action = c.args.action ?? "forget";
  // The same words for every id, and no look at any, so it can't be used to ask what is hidden.
  if (action === "restore") throw new Refused(`Only the person can bring a forgotten note back, at ${OWNER_PAGE}.`);
  onlyKnown(c.args, ["action", "ids", "id", "reason_code"]);
  if (action === "status") return await status("forget", c.args.id);
  if (action !== "forget") throw new Refused("action must be forget, restore or status.");
  const ids = idsOf(c.args.ids ?? (c.args.id === undefined ? undefined : [c.args.id])), reason = reasonOf(c.args.reason_code);
  const r = await request({ kind: "forget", mode: "entry", spans: [], fields: [], reason, by: callerName(c), principal: c.principal }, ids, await archived(c), c.scope);
  return waits("Forget", r);
}

export async function redactTool(c: Caller): Promise<string> {
  inSession(c);
  onlyKnown(c.args, ["action", "mode", "ids", "spans", "fields", "reason_code", "id"]);
  const action = c.args.action ?? "preview";
  if (action === "status") return await status("redact", c.args.id);
  if (action !== "preview") throw new Refused(`action must be preview or status. Only the person can confirm a redact, at ${OWNER_PAGE}.`);
  const ask = redactAsk(c.args, callerName(c), c.principal), ids = idsOf(c.args.ids);
  return waits("Redact", await request(ask, ids, await archived(c), c.scope));
}
function redactAsk(args: Row, by: string, principal: string | null = null): Ask {
  const mode = args.mode;
  if (mode !== "spans" && mode !== "entry") throw new Refused("mode must be spans, for words in a note, or entry, for whole notes.");
  if (mode === "entry" && (args.spans?.length || args.fields?.length)) throw new Refused("mode entry takes whole notes, so it has no spans or fields.");
  return { kind: "redact", mode, spans: mode === "spans" ? spansOf(args.spans) : [], fields: fieldsOf(args.fields), reason: reasonOf(args.reason_code), by, principal };
}

const waits = (what: string, r: { id: string; counts: Row }) =>
  `${what} request ${r.id} waits for the person. It covers ${entries(r.counts.notes)}, the ones they replaced included${r.counts.archived ? ` (${r.counts.archived} archived)` : ""}` +
  `${r.counts.files ? `, and ${r.counts.files} ${r.counts.files === 1 ? "file" : "files"}` : ""}. Nothing has changed yet. They can see it and confirm it at ${OWNER_PAGE} within 24 hours.`;

async function status(kind: "forget" | "redact", id: unknown): Promise<string> {
  if (typeof id !== "string" || !UUID.test(id.trim())) throw new Refused("id must be the request id the tool gave.");
  const [r] = kind === "forget"
    ? await sql`select state, expires_at, '[]'::jsonb as failed_batches from memory.cleanup_request where owner_id = memory.owner_default() and request_id = ${id.trim()}`
    : await sql`select state, expires_at, failed_batches from memory.redact_job where owner_id = memory.owner_default() and job_id = ${id.trim()}`;
  if (!r) throw notFound(id.trim());
  const late = r.state === "pending_confirmation" && new Date(r.expires_at).getTime() < Date.now();
  return `${kind === "forget" ? "Forget" : "Redact"} request ${id.trim()}: ${late ? "canceled" : r.state}.` +
    (r.state === "needs_attention" ? ` The person has to look at it at ${OWNER_PAGE}.` : "");
}

// ---------------------------------------------------------------- the owner
/** An answer for the owner's page that isn't a success. */
class Problem extends Error {
  constructor(readonly status: number, message: string, readonly more: Row = {}) {
    super(message);
  }
}
/** Who gave the owner's answer. The page at /me leaves it out. A chat card (approvals.ts) names itself, and `claim` uses up its receipt inside
 * the transaction that makes the change, before anything is looked at. Both happen, or neither. */
export type By = { actor: string; app?: string; claim?: () => Promise<void> };
const PAGE: By = { actor: "admin" };
const stale = () => new Problem(409, "stale_job_state: this changed since you looked at it. Look again, then confirm.");
const json = (body: unknown, code = 200) => Response.json(body, { status: code });

/** Whether a path is one of this file's. index.ts sends these here without a transaction, since they wait on Storage between two. */
export const isOwnerPath = (method: string, path: string) =>
  /^\/me\/(cleanup|amnestics|forgotten)(\/|$)/.test(path) || method === "DELETE" && /^\/me\/entries\/[^/]+$/.test(path);

function partsOf(path: string): string[] {
  try {
    return path.split("/").slice(2).map(decodeURIComponent);
  } catch {
    throw new Problem(400, "That address isn't valid.");
  }
}

/** The signed-in owner's side: see and undo masks, confirm what agents asked for or ask directly, and bring forgotten notes back. */
export async function handle(req: Request, path: string, owner: string): Promise<Response> {
  try {
    const m = req.method, part = partsOf(path), id = part[1] ?? "";
    if (part[0] === "entries") return json(await deleteEntry(owner, id));
    if (m === "POST" && part.length === 2 && part[0] === "cleanup" && id === "quarantine") return json(await quarantine(owner, await body(req)));
    if (m === "GET" && part.length === 2 && part[0] === "cleanup" && id === "archive") return json(await unreadable(owner));
    if (id && !UUID.test(id)) throw new Problem(404, "No such request.");
    if (part[0] === "amnestics") {
      if (m === "GET" && part.length === 1) return json(await listMasks(owner));
      if (m === "POST" && part.length === 1) return json(await ownMask(owner, await body(req)));
      if (m === "POST" && part.length === 3 && part[2] === "revert") return json(await revert(owner, id));
    }
    if (part[0] === "forgotten") {
      if (m === "GET" && part.length === 1) return json(await listForgotten(owner));
      if (m === "POST" && part.length === 3 && part[2] === "restore") return json(await restore(owner, id));
    }
    if (part[0] === "cleanup") {
      if (m === "GET" && part.length === 1) return json(await listRequests(owner));
      if (m === "POST" && part.length === 1) return json(await ask(owner, await body(req)));
      if (m === "GET" && part.length === 2) return json(await view(owner, id));
      if (m === "POST" && part[2] === "confirm") return json(await confirm(owner, id, (await body(req)).expected_chain_hash));
      if (m === "POST" && part[2] === "cancel") return json(await cancel(owner, id));
      if (m === "POST" && part[2] === "retry") return json(await retry(owner, id, (await body(req)).quarantine));
    }
    return json({ error: "No such endpoint." }, 404);
  } catch (e) {
    const said = answerOf(e);
    if (!said) throw e;
    return json({ error: said.error, ...said.more }, said.status);
  }
}

/** What the owner is told when a step was refused, or null for an error that is nobody's answer. */
export function answerOf(e: unknown): { status: number; error: string; more: Row } | null {
  if (e instanceof Problem) return { status: e.status, error: e.message, more: e.more };
  if (e instanceof Refused) return { status: e.message === BUSY ? 409 : e.message.startsWith("Not found") ? 404 : 400, error: e.message, more: {} };
  if (e instanceof Unreadable) {
    const lost = e.batches.filter((b) => b.fault !== "storage");
    return lost.length
      ? { status: 409, error: `${lost.length} archived ${lost.length === 1 ? "batch" : "batches"} can't be read, so nobody can say what is in ${lost.length === 1 ? "it" : "them"}: ${lost.map((b) => b.sha256).join(", ")}.`, more: { failed_batches: e.batches } }
      : { status: 503, error: "File storage isn't answering, so the archive can't be read. Try again in a few minutes.", more: { failed_batches: e.batches } };
  }
  return null;
}

async function body(req: Request): Promise<Row> {
  const text = await req.text();
  if (text.length > 256 * 1024) throw new Problem(413, "The body is too large.");
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    // Falls through to the refusal.
  }
  throw new Problem(400, "Body must be a JSON object.");
}

export const listMasks = (owner: string) =>
  asTenant(owner, async () => ({
    masks: await sql`select m.id, m.entry_id, e.title, m.fields, m.spans, m.applied_by, m.reason_code, m.created_at from memory.amnestic_mask m
      left join memory.entry e on e.owner_id = m.owner_id and e.id = m.entry_id
      where m.owner_id = memory.owner_default() and m.reverted_at is null order by m.created_at desc, m.id limit 1000`,
  }));

const ownMask = (owner: string, b: Row) =>
  withArchive(owner, async (cold, _files, key) => {
    const r = await mask(idsOf(b.ids), spansOf(b.spans), fieldsOf(b.fields), cold, key, { follow: b.include_chain !== false, by: "owner", reason: reasonOf(b.reason_code), agent: null });
    return { masked: r.notes, archived: r.archived, files_pending: r.pending, files_unmasked: r.binary, id_slug_contains_span: r.idHolds };
  });

const revert = (owner: string, id: string) =>
  asTenant(owner, async () => {
    const [found] = await sql`select entry_id, reverted_at from memory.amnestic_mask where owner_id = memory.owner_default() and id = ${id}`;
    if (!found) throw new Problem(404, "No such mask.");
    if (found.reverted_at) return { reverted: id };
    await sql`select 1 from memory.entry where owner_id = memory.owner_default() and id = ${found.entry_id} for update`;
    await lockNotes(sql, [found.entry_id]);
    if (await busy(sql, [found.entry_id])) throw new Refused(BUSY);
    await sql`update memory.amnestic_mask m set reverted_at = now(), reverted_by = 'owner'
      from memory.amnestic_mask target where target.owner_id = memory.owner_default() and target.id = ${id}
        and m.owner_id = target.owner_id and m.entry_id = target.entry_id and m.created_at = target.created_at
        and m.applied_by = target.applied_by and m.fields = target.fields
        and m.reason_code is not distinct from target.reason_code and m.reverted_at is null`;
    await remask(owner, [found.entry_id]);
    await audit("amnestics_revert", `mask:${id}`, {});
    return { reverted: id };
  });

const audit = (action: string, target: string, after: Row, by = PAGE) =>
  sql`insert into memory.admin_audit (action, target, before, after, actor)
    values (${action}, ${target}, null, ${sql.json(by.app ? { ...after, app: by.app } : after)}, ${by.actor})`;

export const listForgotten = (owner: string) =>
  asTenant(owner, async () => ({
    groups: await sql`select f.forget_group_id as id, min(f.forgotten_at) as forgotten_at, min(f.actor) as requested_by, min(f.reason_code) as reason_code,
        jsonb_agg(jsonb_build_object('id', f.entry_id, 'title', e.title) order by f.entry_id) as entries
      from memory.forgotten_entry f left join memory.entry e on e.owner_id = f.owner_id and e.id = f.entry_id
      where f.owner_id = memory.owner_default() and f.restored_at is null group by 1 order by 2 desc limit 500`,
  }));

const restore = (owner: string, group: string) =>
  asTenant(owner, async () => {
    const back = await sql`update memory.forgotten_entry set restored_at = now()
      where owner_id = memory.owner_default() and forget_group_id = ${group} and restored_at is null returning entry_id`;
    if (!back.length) throw new Problem(404, "Nothing forgotten under that id.");
    await agentsChanged(sql, owner);
    await audit("forget_restore", `forget:${group}`, { notes: back.length });
    return { restored: back.map((r) => r.entry_id) };
  });

export const listRequests = (owner: string) =>
  asTenant(owner, async () => ({
    requests: await sql`select request_id as id, 'forget' as kind, null as mode, state, entry_count as notes, reason_code, requested_by, created_at, expires_at, finished_at
        from memory.cleanup_request where owner_id = memory.owner_default()
      union all select job_id, 'redact', mode, state, (counts->>'notes')::int, reason_code, requested_by, created_at, expires_at, finished_at
        from memory.redact_job where owner_id = memory.owner_default()
      order by created_at desc limit 200`,
  }));

/** The row of a request, a forget's or a redact's, with one shape. */
async function find(id: string, lock = false): Promise<Row> {
  const [f] = await sql`select *, request_id as id, 'entry' as mode, '{}'::jsonb as counts, '[]'::jsonb as failed_batches, '{}'::text[] as fields, null::jsonb as spans_temp
    from memory.cleanup_request where owner_id = memory.owner_default() and request_id = ${id} ${lock ? sql`for update` : sql``}`;
  if (f) return f;
  const [j] = await sql`select *, job_id as id, 'redact' as kind from memory.redact_job where owner_id = memory.owner_default() and job_id = ${id} ${lock ? sql`for update` : sql``}`;
  if (!j) throw new Problem(404, "No such request.");
  return j;
}
const expired = (r: Row) => r.state === "pending_confirmation" && new Date(r.expires_at).getTime() < Date.now();
const base = (r: Row) => ({
  id: r.id, kind: r.kind, mode: r.kind === "forget" ? null : r.mode, state: expired(r) ? "canceled" : r.state, chain_hash: r.chain_hash, counts: r.counts,
  failed_batches: r.failed_batches, last_error: r.last_error ?? null, reason_code: r.reason_code, requested_by: r.requested_by, created_at: r.created_at,
  expires_at: r.expires_at, finished_at: r.finished_at,
});
const askOf = (r: Row) => ({ kind: r.kind, mode: r.mode, spans: (r.spans_temp?.spans ?? []) as string[], fields: r.fields as MaskField[] });

/** A request as the owner sees it. While it waits, the chain and its hash are worked out from the notes as they are now, so confirming that
 * hash confirms what was on the page. */
export async function view(owner: string, id: string): Promise<Row> {
  const now = await asTenant(owner, () => find(id));
  if (now.state !== "pending_confirmation" || expired(now)) return { ...base(now), entries: [] };
  return await withArchive(owner, async (raw, files) => {
    const r = await find(id);
    if (r.state !== "pending_confirmation") return { ...base(r), entries: [] };
    const rules = await coldRules(sql), cold = settledRecords(raw, rules), c = await chain(sql, r.target_ids_temp, cold, rules);
    return await shownTo(r, c, cold, files);
  });
}

/** What a chain's notes say, archived copies and text files included, to look for in what quotes them. */
async function wordsOf(c: Chain, cold: ColdRecord[], known: Files): Promise<{ texts: string[]; unsearched: number; unread: string[] }> {
  const said = [...[...c.notes.values()].map((n) => n.row), ...cold.filter((r) => c.notes.has(r.id)) as Row[]].flatMap((r) => [r.title, r.body, r.evidence]);
  const texts = new Set<string>(said.filter((t) => typeof t === "string" && t.trim())), need: string[] = [], unread: string[] = [];
  let left = MAX_TEXT, unsearched = 0;
  const files = (await filesOf(chainOf(c))).filter((f) => f.stored === "db" || maybeText(f)).sort((a, b) => a.size - b.size || (a.sha256 < b.sha256 ? -1 : 1));
  const inDb = new Map((await sql`select sha256, content from memory.blob where owner_id = memory.owner_default() and stored = 'db'
    and sha256 = any(${files.map((f) => String(f.sha256))}::text[])`).map((b) => [String(b.sha256), b.content as Uint8Array]));
  for (const sha of new Set(files.map((f) => String(f.sha256)))) {
    const f = files.find((x) => x.sha256 === sha)!;
    if (f.size > left) {
      unsearched++;
      continue;
    }
    left -= f.size;
    if (f.stored === "storage" && !known.has(sha)) {
      need.push(sha);
      continue;
    }
    const text = f.stored === "storage" ? known.get(sha) : textOf(inDb.get(sha) ?? null);
    if (text === undefined) unread.push(sha);
    else if (text) texts.add(text);
  }
  if (need.length) throw new NeedFiles(need);
  return { texts: [...texts], unsearched, unread };
}

/** Files Clyde names itself, which every quest may have. */
const PLAIN_NAME = /^(brief(-full)?|history|result|readme|notes)(-\d+)?\.[a-z0-9]+$/i;
type NameOf = (f: Row) => string;
/** What a redact does outside its notes: to messages, quests and the files quests hold. The owner is shown it, and confirms it with the notes. */
type Plan = Affected & { rules: JobRules; files: QuestFile[]; names: Row[]; unsent: Row[]; nameOf: NameOf; kept: Row; unread: string[]; unsearched: number };
async function planOf(a: ReturnType<typeof askOf>, c: Chain, cold: ColdRecord[], known: Files): Promise<Plan> {
  const owner = currentOwner()!, ids = chainOf(c);
  let rules: JobRules, files: QuestFile[], nameOf: NameOf, kept: Row = {}, unread: string[] = [], unsearched = 0, unsent: Row[] = [];
  if (a.mode === "entry") {
    // Before anything is written, since this may ask for files that have to be read first.
    const said = await wordsOf(c, cold, known), held = await filesOf(ids), own = new Set(held.map((f) => String(f.sha256)));
    const others = await sql`select name, sha256 from memory.entry_blob where owner_id = memory.owner_default() and not (entry_id = any(${ids}::text[]))`;
    const theirs = new Set(others.map((f) => String(f.name).toLowerCase()));
    const names = [...new Set(held.map((f) => String(f.name)))].filter((n) => n.replace(/\.[^.]*$/, "").length >= 8 && !PLAIN_NAME.test(n) && !theirs.has(n.toLowerCase()));
    const spans_temp = { texts: said.texts, names }, job = { mode: "entry", target_ids_temp: ids, spans_temp };
    ({ unread, unsearched } = said);
    kept = { ...spans_temp, unread, common: await saidElsewhere(sql, owner, job, cold) };
    rules = rulesOf({ ...job, spans_temp: kept });
    const mine = new Set(names.map((n) => n.toLowerCase()));
    nameOf = (f) => (own.has(f.sha256) && !PLAIN_NAME.test(f.name)) || mine.has(String(f.name).toLowerCase())
      ? REPLACEMENT + (/\.[A-Za-z0-9]{1,8}$/.exec(f.name)?.[0] ?? "") : cleaned(rules, f.name);
    const elsewhere = new Set(others.map((f) => String(f.sha256)));
    files = await questFiles(sql, owner, (text) => cleaned(rules, text), { own, kept: elsewhere, later: unread.length > 0 });
    unsent = await sql`select message_id::text as message_id, name, sha256 from memory.message_blob where owner_id = memory.owner_default()
      and sha256 = any(${[...own].filter((sha) => !elsewhere.has(sha))}::text[]) order by message_blob.message_id, name`;
  } else {
    rules = rulesOf({ mode: a.mode, target_ids_temp: ids, spans_temp: { spans: a.spans } });
    nameOf = (f) => a.fields.includes("artifacts") ? maskText(f.name, a.spans) : f.name;
    files = await questFiles(sql, owner, (text) => maskText(text, a.spans));
  }
  const gone = new Set(unsent.map((f) => `${f.message_id}:${f.name}`));
  const names = (await sql`select quest_id::text as quest_id, null as message_id, name, sha256 from memory.quest_blob where owner_id = memory.owner_default()
      union all select null, message_id::text, name, sha256 from memory.message_blob where owner_id = memory.owner_default() order by 1, 2, 3`)
    .filter((f) => nameOf(f) !== f.name && !(f.message_id && gone.has(`${f.message_id}:${f.name}`)));
  return { ...await affected(sql, owner, rules), rules, files, names, nameOf, kept, unread, unsearched, unsent };
}
/** The hash the owner confirms: the notes as they are, and what a redact changes beside them. */
const boundHash = async (a: ReturnType<typeof askOf>, c: Chain, plan: Plan | null) =>
  !plan ? await askHash(a, c) : await sha256(JSON.stringify([
    await askHash(a, c), plan.messages.map((m) => m.id), plan.quests.map((q) => q.id), plan.files.map((f) => [f.sha256, f.how, f.on, ...(f.sent.length ? [f.sent] : [])]),
    plan.names.map((f) => [f.quest_id ?? `message:${f.message_id}`, f.name]), ...(plan.unsent.length ? [plan.unsent.map((f) => [f.message_id, f.name, f.sha256])] : []), plan.all, plan.unread.length + plan.unsearched,
  ]));
const MAX_SHOWN = 100;
const QUOTES = "Only a sentence or line that quotes these notes word for word goes, from 16 characters. A shorter or reworded quote stays, and so does a word of theirs " +
  "by itself in another sentence, or a password that is an ordinary word or that the note names in an unusual way. To take one of those out everywhere, first redact the words themselves (mode spans).";

async function shownTo(r: Row, c: Chain, cold: ColdRecord[], known: Files): Promise<Row> {
  const a = askOf(r), ids = chainOf(c);
  const files = a.kind === "redact" ? await filesOf(ids) : [], plan = a.kind === "redact" ? await planOf(a, c, cold, known) : null;
  let more: Row = {}, beside: Row = {};
  if (plan) {
    const renamed = new Set(plan.names.filter((f) => f.quest_id).map((f) => `${f.quest_id}:${f.name}`)), how = new Map(plan.files.flatMap((f) => f.on.map((q) => [`${q.quest_id}:${q.name}`, f.how])));
    const questFilesShown = [...new Set([...how.keys(), ...renamed])].map((key) => {
      const at = key.indexOf(":");
      return { quest_id: key.slice(0, at), name: key.slice(at + 1), change: how.get(key) ?? "name_only", name_changes: renamed.has(key) };
    });
    const sentFiles = [
      ...plan.unsent.map((f) => ({ message_id: f.message_id, name: f.name, change: "removed" })),
      ...plan.files.flatMap((f) => f.sent.map((m) => ({ ...m, change: f.how as string }))),
    ];
    for (const f of plan.names) {
      if (f.message_id && !sentFiles.some((m) => m.message_id === f.message_id && m.name === f.name)) sentFiles.push({ message_id: f.message_id, name: f.name, change: "name_only" });
    }
    more = {
      ...(sentFiles.length ? { message_files: sentFiles.length } : {}),
      messages: plan.messages.length, quests: plan.quests.length, quest_files: questFilesShown.length,
      ...(plan.unsearched + plan.unread.length ? { files_not_searched: plan.unsearched + plan.unread.length } : {}),
    };
    beside = {
      also_changes: { messages: plan.messages.slice(0, MAX_SHOWN), quests: plan.quests.slice(0, MAX_SHOWN), quest_files: questFilesShown, ...(sentFiles.length ? { message_files: sentFiles } : {}), ...(plan.all ? {} : { not_all_searched: true }) },
      ...(a.mode === "entry" ? { quotes: QUOTES } : {}),
    };
  }
  const text = (n: Note) => TEXT_FIELDS.filter((f) => a.fields.includes(f)).map((f) => n.row[f] ?? "").join("\n");
  let elsewhere = 0;
  if (a.mode === "spans" && a.kind === "redact") {
    [{ n: elsewhere }] = await sql`select count(*)::int as n from memory.entry e where e.owner_id = memory.owner_default() and not (e.id = any(${ids}::text[]))
      and exists (select 1 from unnest(${a.spans}::text[]) s where strpos(concat_ws(' ', e.title, e.body, e.evidence, e.project_slug), s) > 0)`;
  }
  return {
    ...base(r),
    chain_hash: await boundHash(a, c, plan),
    ...beside,
    counts: { ...r.counts, notes: ids.length, archived: archivedIn(c), files: files.length, ...more },
    ...(a.mode === "spans" && a.kind === "redact"
      ? { spans: a.spans, fields: a.fields, other_notes_with_these_words: elsewhere, id_slug_contains_span: ids.some((id) => inId(id, a.spans)) }
      : {}),
    entries: [...c.notes.values()].map((n) => ({
      id: n.id, title: n.row.title, archived: !n.live, sensitivity: n.row.sensitivity, created_at: n.row.created_at,
      ...(a.mode === "spans" && a.kind === "redact" ? { matches: maskHits(text(n), a.spans).length } : {}),
    })),
    files: files.map((f) => ({ entry_id: f.entry_id, name: f.name, media_type: f.media_type, size: f.size, can_scrub: f.stored === "db" ? store.isText(f.media_type) : maybeText(f),
      name_matches: a.mode === "spans" && maskHits(f.name, a.spans).length > 0 })),
  };
}

/** The owner asks directly, for private and approved notes too. */
async function ask(owner: string, b: Row): Promise<Row> {
  const reason = reasonOf(b.reason_code), ids = idsOf(b.ids);
  if (b.kind !== "forget" && b.kind !== "redact") throw new Problem(400, "kind must be forget or redact.");
  const a: Ask = b.kind === "forget" ? { kind: "forget", mode: "entry", spans: [], fields: [], reason, by: "owner", principal: null } : redactAsk(b, "owner");
  const id = await withArchive(owner, async (cold) => (await request(a, ids, cold, "owner")).id);
  return await view(owner, id);
}

export const cancel = (owner: string, id: string, by = PAGE, expected: string | null = null) =>
  asTenant(owner, async () => {
    await by.claim?.();
    const r = await find(id, true);
    if (expected !== null && r.chain_hash !== expected) throw stale();
    if (r.state !== "pending_confirmation") throw new Problem(409, `stale_job_state: this is ${r.state}, so it can't be canceled.`);
    await end(r);
    await audit(`${r.kind}_cancel`, `${r.kind}:${id}`, {}, by);
    return { id, state: "canceled" };
  });
/** Cancels a waiting request and drops what it named. */
const end = (r: Row) =>
  r.kind === "forget"
    ? sql`update memory.cleanup_request set state = 'canceled', target_ids_temp = null, finished_at = now() where request_id = ${r.id} and owner_id = memory.owner_default()`
    : sql`update memory.redact_job set state = 'canceled', target_ids_temp = null, spans_temp = null, candidate_blob_shas_temp = null, finished_at = now()
        where job_id = ${r.id} and owner_id = memory.owner_default()`;

/** Starts a job that needs attention again, or one that waits for Storage before its time. quarantine names batches nobody can read, which then
 * go for good: that is the only way past them, and the owner's to choose. */
const retry = (owner: string, id: string, quarantine: unknown) =>
  asTenant(owner, async () => {
    const r = await find(id, true);
    if (r.kind !== "redact" || r.state !== "needs_attention" && !(r.state === "running" && r.last_error)) throw new Problem(409, `stale_job_state: this is ${r.state}, so there is nothing to retry.`);
    const drop = quarantine === undefined || quarantine === null ? [] : quarantine;
    const failed = new Set((r.failed_batches as Row[]).filter((f) => f.fault !== "storage").map((f) => f.sha256));
    if (!Array.isArray(drop) || drop.some((s) => !failed.has(s))) throw new Problem(400, "quarantine is a list of batches from failed_batches that can't be read.");
    let dropped = 0;
    for (const sha of [...new Set(drop as string[])].sort()) if (await dropBatch(sql, owner, sha)) dropped++;
    await sql`update memory.redact_job set state = 'running', attempts = 0, failed_batches = '[]', last_error = null, batch_cursor = null, lease_until = null,
      step_version = step_version + 1 where job_id = ${id} and owner_id = memory.owner_default()`;
    await audit("redact_retry", `redact:${id}`, { batches_deleted: dropped });
    return { id, state: "running", batches_deleted: dropped };
  });

/** What is wrong with each of these batches, those that read fine left out. */
const faultsOf = async (owner: string, batches: Batch[]) =>
  batches.some((x) => x.stored === "storage") && !store.storageOn()
    ? batches.map((x) => ({ sha256: x.sha256, fault: "storage" })) : faultsIn(await readBatches(owner, batches));

/** The batches that can't be read, for the owner's page: they stop every forget and redact, whether one is waiting or not. */
export const unreadable = async (owner: string) => ({ failed_batches: await faultsOf(owner, await asTenant(owner, () => listBatches(sql))) });

/** Gives up archived batches nobody can read, which then go for good with whatever they held. Until then they stop every forget and redact, so
 * this needs no request. Each is read once more first: one that reads, or that Storage only won't give right now, stays. */
async function quarantine(owner: string, b: Row): Promise<Row> {
  const named = b.batches, NO = "batches is a list of archived batches that can't be read, from failed_batches.";
  if (!Array.isArray(named) || !named.length || named.length > 200 || named.some((s) => typeof s !== "string" || !store.SHA_RE.test(s))) throw new Problem(400, NO);
  const want = new Set(named as string[]), batches = (await asTenant(owner, () => listBatches(sql))).filter((x) => want.has(x.sha256));
  if (batches.length !== want.size) throw new Problem(400, NO);
  const faults = await faultsOf(owner, batches);
  if (faults.some((f) => f.fault === "storage")) throw new Unreadable(faults.filter((f) => f.fault === "storage"));
  if (faults.length !== want.size) throw new Problem(400, NO);
  return await asTenant(owner, async () => {
    let dropped = 0;
    for (const sha of [...want].sort()) {
      if (await dropBatch(sql, owner, sha)) dropped++;
      forgetBatch(owner, sha);
    }
    await agentsChanged(sql, owner);
    await audit("archive_quarantine", "archive", { batches_deleted: dropped });
    return { batches_deleted: dropped };
  });
}

/** Deletes one note, its archived copy too. The copy is out of sight at once, and the sweep rewrites its batch. */
async function deleteEntry(owner: string, id: string): Promise<Row> {
  if (!ENTRY_ID.test(id)) throw new Problem(400, "That isn't an entry id.");
  // With an archive that can't be read, nothing is deleted: a copy in there would be read in the note's place.
  const gone = await withArchive(owner, (cold, _files, key) => deleteNow(owner, id, cold, key));
  if (!gone) throw new Problem(404, `No entry ${id}.`);
  return gone;
}
async function deleteNow(owner: string, id: string, raw: ColdRecord[], key: string): Promise<Row | null> {
  const row = (await lockRows(sql, [id])).find((r) => r.id === id);
  // The archive may have taken it while its row was waited for.
  await unmoved(key);
  const rules = await coldRules(sql), cold = settledRecords(raw, rules), copies = cold.filter((r) => r.id === id);
  if (!row && !copies.length) return null;
  await lockNotes(sql, [id]);
  if (copies.length && await busy(sql, [id])) throw new Refused(BUSY);
  const c = copies.length ? await chain(sql, [id], cold, rules) : null;
  let hidden: string[] = [];
  if (row) {
    // Notes it replaced stay replaced: by the note that replaced it, or hidden, which the owner can undo.
    hidden = await keepReplaced(sql, owner, id);
    const files = await sql`select sha256 from memory.entry_blob where owner_id = memory.owner_default() and entry_id = ${id}`;
    await sql`delete from memory.co_use where owner_id = memory.owner_default() and (src = ${id} or dst = ${id})`;
    await sql`delete from memory.link where owner_id = memory.owner_default() and (src = ${id} or dst = ${id})`;
    await sql`update memory.entry set project = null where owner_id = memory.owner_default() and project = ${id} and id <> ${id}`;
    await sql`delete from memory.entry where owner_id = memory.owner_default() and id = ${id}`;
    await releaseFiles(sql, owner, files.map((f) => String(f.sha256)));
  }
  await dropCopies(sql, owner, id);
  await dropPolicies(sql, owner, [id]);
  if (c) {
    await mark(sql, owner, [idSha(id)]);
    await sql`delete from memory.redact_tombstone where owner_id = memory.owner_default() and mode = 'spans' and id_sha256 = ${idSha(id)}`;
    await sql`delete from memory.forgotten_entry where owner_id = memory.owner_default() and entry_id = ${id}`;
    await sql`delete from memory.cold_redact_overlay where owner_id = memory.owner_default() and entry_id = ${id}`;
    await endOverlapping([id], null);
    // An archived note says itself what replaced it, and what it says of a deleted one counts for nothing.
    const under = c.under.get(id)!, older = chainOf(c).filter((x) => x !== id);
    const kept = new Set((await sql`select dst from memory.link where owner_id = memory.owner_default() and type = 'supersedes' and dst = any(${older}::text[])
      and not (src = any(${under}::text[]))`).map((l) => String(l.dst)));
    const hide = older.filter((x) => !kept.has(x));
    await sql`insert into memory.forgotten_entry (forget_group_id, entry_id, actor, reason_code)
      select ${crypto.randomUUID()}::uuid, i, 'owner', 'newer_note_deleted' from unnest(${hide}::text[]) i on conflict (owner_id, entry_id) where restored_at is null do nothing`;
    await sql`delete from memory.entry_embedding where owner_id = memory.owner_default() and entry_id = any(${hide}::text[])`;
    hidden = [...new Set([...hidden, ...hide])];
    await sql`insert into memory.redact_job (mode, state, chain_hash, target_ids_temp, spans_temp, counts, requested_by, confirmed_by, confirmed_at)
      values ('entry', 'running', ${await sha256(`delete:${id}`)}, ${[id]}::text[], ${sql.json({ archive_only: true })}, ${sql.json({ notes: 1, archived: 1 })}, 'owner', 'owner', now())`;
  }
  await agentsChanged(sql, owner);
  await audit("entry_delete", `entry:${id}`, { entry_id: id, hidden: hidden.length });
  return { deleted: id, ...(hidden.length ? { hidden_older: hidden } : {}) };
}

/** The owner's yes. It counts for the notes exactly as they were shown: anything that changed since gives another hash, and a 409. */
async function confirm(owner: string, id: string, expected: unknown): Promise<Row> {
  if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) throw new Problem(400, "expected_chain_hash must be the chain_hash you were shown.");
  try {
    return await withArchive(owner, async (raw, files, key) => {
      // One confirm at a time for an owner. Each ends the requests that overlap it, so two at once would wait for each other's rows. The sweep
      // puts no batch in another's place meanwhile, so the batches found next are the ones there are when this commits.
      await lockCleanup(sql);
      const r = await find(id, true);
      if (r.state !== "pending_confirmation" || expired(r)) throw stale();
      const rules = await coldRules(sql), cold = settledRecords(raw, rules);
      const c = await chain(sql, r.target_ids_temp, cold, rules, { lock: "all" }), a = askOf(r);
      await unmoved(key);
      if (!c.notes.size) throw stale();
      const plan = a.kind === "redact" ? await planOf(a, c, cold, files) : null;
      if (await boundHash(a, c, plan) !== expected) throw stale();
      const ids = chainOf(c);
      // Rows before the notes' own locks, the order every write of a note takes them in. A note may have joined one of these projects since.
      await sql`select 1 from memory.entry where owner_id = memory.owner_default() and project = any(${ids}::text[]) order by id for update`;
      await lockNotes(sql, ids);
      if (await busy(sql, ids, id)) throw new Refused(BUSY);
      if (a.kind === "forget") return await forgetNow(owner, r, c);
      return a.mode === "entry" ? await eraseNow(owner, r, c, cold, plan!, expected) : await scrubNow(owner, r, c, cold, key ? key.split(",") : [], a.spans, a.fields, expected, files);
    });
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new Refused(BUSY);
    throw e;
  }
}

async function forgetNow(owner: string, r: Row, c: Chain): Promise<Row> {
  const ids = chainOf(c), group = crypto.randomUUID();
  await sql`insert into memory.forgotten_entry (forget_group_id, entry_id, actor, reason_code)
    select ${group}::uuid, i, ${r.requested_by}, ${r.reason_code} from unnest(${ids}::text[]) i on conflict (owner_id, entry_id) where restored_at is null do nothing`;
  await sql`delete from memory.entry_embedding where owner_id = memory.owner_default() and entry_id = any(${ids}::text[])`;
  await sql`update memory.cleanup_request set state = 'confirmed', confirmed_by = 'owner', target_ids_temp = null, entry_count = ${ids.length}, finished_at = now()
    where owner_id = memory.owner_default() and request_id = ${r.id}`;
  await agentsChanged(sql, owner);
  await audit("forget", `forget:${group}`, { notes: ids.length, reason_code: r.reason_code });
  return { id: r.id, kind: "forget", state: "confirmed", group, counts: { notes: ids.length, archived: archivedIn(c) } };
}

/** Requests that wait on any of these notes end, since what they would act on is changing. */
async function endOverlapping(ids: string[], except: string | null) {
  await sql`update memory.cleanup_request set state = 'canceled', target_ids_temp = null, finished_at = now()
    where owner_id = memory.owner_default() and state = 'pending_confirmation' and target_ids_temp && ${ids}::text[]`;
  await sql`update memory.redact_job set state = 'canceled', target_ids_temp = null, spans_temp = null, candidate_blob_shas_temp = null, finished_at = now()
    where owner_id = memory.owner_default() and state = 'pending_confirmation' and job_id is distinct from ${except}::uuid and target_ids_temp && ${ids}::text[]`;
}
const start = (r: Row, hash: string, set: Row) =>
  sql`update memory.redact_job set ${sql(set)}, state = 'running', chain_hash = ${hash}, confirmed_by = 'owner', confirmed_at = now()
    where owner_id = memory.owner_default() and job_id = ${r.id}`;

/** Takes the words out of the names of these notes' files, and of every quest's. Two names that come out the same get a number. */
async function scrubNames(owner: string, ids: string[], nameOf: NameOf) {
  const rows = await sql`select 'entry' as kind, entry_id as holder, name, sha256 from memory.entry_blob where owner_id = memory.owner_default() and entry_id = any(${ids}::text[])
    union all select 'quest', quest_id::text, name, sha256 from memory.quest_blob where owner_id = memory.owner_default()
    union all select 'message', message_id::text, name, sha256 from memory.message_blob where owner_id = memory.owner_default() order by 1, 2, 3`;
  const taken = new Set(rows.map((f) => `${f.kind}:${f.holder}:${f.name}`)), was: string[] = [];
  for (const f of rows) {
    const base = nameOf(f);
    if (base === f.name) continue;
    let name = base;
    for (let i = 2; taken.has(`${f.kind}:${f.holder}:${name}`); i++) name = base.replace(/(\.[A-Za-z0-9]{1,8})?$/, `-${i}$1`);
    taken.add(`${f.kind}:${f.holder}:${name}`);
    was.push(nameSha(f.kind as "entry" | "quest" | "message", f.holder, f.name));
    if (f.kind === "entry") {
      await sql`update memory.entry_blob set name = ${name} where owner_id = memory.owner_default() and entry_id = ${f.holder} and name = ${f.name}`;
      await sql`update memory.entry_agent_blob set name = ${name} where owner_id = memory.owner_default() and entry_id = ${f.holder} and name = ${f.name}`;
    } else if (f.kind === "message") await sql`update memory.message_blob set name = ${name} where owner_id = memory.owner_default() and message_id = ${f.holder}::bigint and name = ${f.name}`;
    else await sql`update memory.quest_blob set name = ${name} where owner_id = memory.owner_default() and quest_id = ${f.holder}::bigint and name = ${f.name}`;
  }
  await mark(sql, owner, was);
}

/** Puts the files quests hold as the plan has them, for a whole note's erase. Another note's own copy of such a file stays. The ones still to
 * be read are returned, for the sweep. */
async function scrubQuestFiles(owner: string, files: QuestFile[]): Promise<{ held: string[]; changed: number; gone: string[] }> {
  const out = { held: [] as string[], changed: 0, gone: [] as string[] };
  for (const f of files) {
    if (f.text === undefined) {
      out.held.push(f.sha256);
      continue;
    }
    const bytes = new TextEncoder().encode(f.text);
    if (await swapFile(sql, owner, f.sha256, { sha: await sha256(bytes), bytes, stored: "db" }, true)) out.gone.push(f.sha256);
    out.changed++;
  }
  return out;
}

/** mode entry, the part agents see at once: the notes, their files, masks and vectors go now. The sweep takes them out of cold batches, logs and
 * Storage. */
async function eraseNow(owner: string, r: Row, c: Chain, cold: ColdRecord[], plan: Plan, hash: string): Promise<Row> {
  const ids = chainOf(c), live = [...c.notes.values()].filter((n) => n.live), erased = new Set(ids), { unread, unsearched } = plan;
  const shas = [...new Set((await filesOf(ids)).map((f) => String(f.sha256)))];

  await sql`insert into memory.redact_tombstone (id_sha256, mode) select h, 'entry' from unnest(${ids.map(idSha)}::text[]) h on conflict do nothing`;
  await sql`delete from memory.redact_tombstone where owner_id = memory.owner_default() and mode = 'spans' and id_sha256 = any(${ids.map(idSha)}::text[])`;
  await sql`delete from memory.forgotten_entry where owner_id = memory.owner_default() and entry_id = any(${ids}::text[])`;
  await sql`delete from memory.amnestic_mask where owner_id = memory.owner_default() and entry_id = any(${ids}::text[])`;
  await sql`delete from memory.entry_agent_view where owner_id = memory.owner_default() and entry_id = any(${ids}::text[])`;
  await sql`delete from memory.cold_redact_overlay where owner_id = memory.owner_default() and entry_id = any(${ids}::text[])`;
  for (const v of await sql`delete from memory.entry_agent_blob where owner_id = memory.owner_default() and entry_id = any(${ids}::text[]) returning stored, masked_sha256`) {
    if (v.stored !== "db" && v.masked_sha256) await enqueue(sql, owner, v.masked_sha256);
  }
  await endOverlapping(ids, r.id);

  // Notes in an erased project stay and leave it. A slug they took from it goes too, and theirs alone is kept.
  const slugs = live.map((n) => n.row.project_slug).filter(Boolean);
  const members = await sql`update memory.entry set project = null, project_slug = case when project_slug = any(${slugs}::text[]) then null else project_slug end
    where owner_id = memory.owner_default() and project = any(${ids}::text[]) and not (id = any(${ids}::text[])) returning id`;
  await refreshLive(members.map((m) => String(m.id)));
  await sql`delete from memory.entry_embedding where owner_id = memory.owner_default() and entry_id = any(${members.map((m) => String(m.id))}::text[])`;

  await sql`delete from memory.judge_cache where owner_id = memory.owner_default() and entry_id = any(${ids}::text[])`;
  await sql`delete from memory.co_use where owner_id = memory.owner_default() and (src = any(${ids}::text[]) or dst = any(${ids}::text[]))`;
  await sql`delete from memory.link where owner_id = memory.owner_default() and (src = any(${ids}::text[]) or dst = any(${ids}::text[]))`;
  await sql`delete from memory.entry where owner_id = memory.owner_default() and id = any(${ids}::text[])`;
  await dropPolicies(sql, owner, ids);
  const kept = new Set(cold.filter((x) => !erased.has(x.id)).map((x) => x.source_id));
  const sources = [...new Set([...c.notes.values()].map((n) => n.row.source_id))].filter((s) => s && !kept.has(s));
  const lost = await sql`delete from memory.source s where s.owner_id = memory.owner_default() and s.id = any(${sources}::text[])
    and not exists (select 1 from memory.entry e where e.owner_id = s.owner_id and e.source_id = s.id) returning id, title, uri`;
  await mark(sql, owner, lost.map(sourceSha));
  for (const f of plan.unsent) await sql`delete from memory.message_blob where owner_id = memory.owner_default() and message_id = ${f.message_id}::bigint and name = ${f.name}`;
  await mark(sql, owner, plan.unsent.map((f) => messageFileSha(f.sha256)));
  await scrubNames(owner, [], plan.nameOf);
  const quests = await scrubQuestFiles(owner, plan.files), freed = await releaseFiles(sql, owner, shas);
  await tombstoneFiles(sql, owner, freed);
  // The sweep still has to read these to know what quotes them, so no drain may delete them first.
  await sql`update memory.pending_storage_delete set claimed_until = 'infinity' where owner_id = memory.owner_default() and sha256 = any(${unread}::text[])`;

  const gone = freed.length + quests.gone.filter((s) => shas.includes(s)).length;
  const counts = {
    notes: ids.length, archived: archivedIn(c), files: gone, files_kept_by_other_notes: shas.length - gone, quest_files_changed: quests.changed,
    files_waiting: quests.held.length, ...(unsearched ? { files_not_searched: unsearched } : {}),
  };
  await start(r, hash, {
    target_ids_temp: ids, spans_temp: sql.json({ ...plan.kept, files: quests.held.filter((s) => shas.includes(s)) }), candidate_blob_shas_temp: quests.held, counts: sql.json(counts),
  });
  await agentsChanged(sql, owner);
  await audit("redact", `redact:${r.id}`, { mode: "entry", notes: ids.length, reason_code: r.reason_code });
  return { id: r.id, kind: "redact", mode: "entry", state: "running", counts };
}

/** What is left of a mask's string once the redacted words are out of it: the pieces around them, and nothing where the string is itself part
 * of a redacted word or runs into one. */
export function residue(span: string, words: string[]): string[] {
  return maskPieces(span, words, false);
}

function maskPieces(span: string, words: string[], anchorShort: boolean): string[] {
  const contained = words.some((w) => w.includes(span));
  if (!anchorShort && contained) return [];
  let from = 0, to = span.length;
  for (const w of words) {
    // A few letters in common are chance, and cutting them off would show agents the end of a masked word.
    if (anchorShort && span.includes(w)) continue;
    const least = anchorShort ? 1 : CJK.test(w) ? 2 : 4;
    for (let k = Math.min(w.length, span.length) - 1; k >= least; k--) if (span.startsWith(w.slice(-k))) { from = Math.max(from, k); break; }
    for (let k = Math.min(w.length, span.length) - 1; k >= least; k--) if (span.endsWith(w.slice(0, k))) { to = Math.min(to, span.length - k); break; }
  }
  const out = new Set<string>();
  function collect(start: number, end: number) {
    const inner = span.slice(start, end);
    let at = 0;
    for (const [a, b] of [...maskHits(inner, words), [inner.length, inner.length] as [number, number]]) {
      const raw = inner.slice(at, a), trimmed = raw.trim();
      const short = [...trimmed].length < (CJK.test(trimmed) ? 2 : 4);
      const left = at === 0 && start > 0, right = a === inner.length && end < span.length;
      if (anchorShort && trimmed && (short || left || right || at > 0 || a < inner.length)) {
        const prefix = at > 0 || left ? REPLACEMENT : "";
        const suffix = a < inner.length || right ? REPLACEMENT : "";
        out.add((prefix + raw + suffix).trim());
      } else if (!short) out.add(trimmed);
      at = b;
    }
  }
  if (anchorShort) {
    if (!contained) collect(0, span.length);
    if (from) collect(from, span.length);
    if (to < span.length) collect(0, to);
    if (from && to < span.length && from < to) collect(from, to);
  } else collect(from, to);
  return [...out];
}

/** mode spans, the part agents see at once: the words go from live rows, text files in Postgres, masks and what cold notes read as. The sweep
 * does Storage files, cold batches and logs. */
async function scrubNow(owner: string, r: Row, c: Chain, cold: ColdRecord[], batches: string[], spans: string[], fields: MaskField[], hash: string, known: Files): Promise<Row> {
  const ids = chainOf(c), touched = new Set(ids);
  const scrubEntry = (row: Row, on: readonly string[]) => {
    const out: Row = {};
    for (const f of TEXT_FIELDS) if (on.includes(f) && typeof row[f] === "string" && maskHits(row[f], spans).length) out[f] = maskText(row[f], spans);
    return out;
  };
  // A project's slug and title are part of its members' text.
  const memberIds = (await sql`select id from memory.entry where owner_id = memory.owner_default() and project = any(${ids}::text[]) and not (id = any(${ids}::text[])) for update`)
    .map((m) => String(m.id));
  const members = fields.includes("project_slug")
    ? await sql`select id, project_slug from memory.entry where owner_id = memory.owner_default() and id = any(${memberIds}::text[])` : [];
  const edits: { id: string; row: Row; set: Row }[] = [];
  for (const n of c.notes.values()) if (n.live) edits.push({ id: n.id, row: n.row, set: scrubEntry(n.row, fields) });
  for (const m of members) edits.push({ id: m.id, row: m as Row, set: scrubEntry(m as Row, ["project_slug"]) });
  const scrubbed = new Set<string>();
  for (const { id, row, set } of edits) {
    if (!Object.keys(set).length) continue;
    if (c.notes.has(id)) scrubbed.add(id);
    else touched.add(id);
    const more: Row = { payload_sha256: null };
    if ("evidence" in set && row.evidence_sha256) more.evidence_sha256 = await sha256(set.evidence);
    await sql`update memory.entry set ${sql({ ...set, ...more })} where owner_id = memory.owner_default() and id = ${id}`;
    await sql`delete from memory.entry_embedding where owner_id = memory.owner_default() and entry_id = ${id}`;
  }
  // Writing the title again has the trigger make the members' search text from the project's new one.
  await sql`update memory.entry set title = title where owner_id = memory.owner_default() and id = any(${memberIds}::text[])`;
  await sql`delete from memory.entry_embedding where owner_id = memory.owner_default() and entry_id = any(${memberIds}::text[])`;
  await sql`delete from memory.judge_cache where owner_id = memory.owner_default() and entry_id = any(${ids}::text[])`;

  // Every archived copy, of a live note too, which would read in its place once it is gone. Batches come newest first, and the newest copy is
  // the note: it takes the place of every older one, so one overlay cleans them all, also when only an older one has the words.
  const newest = new Map<string, ColdRecord>(), dirty = new Set<string>();
  const on = (rec: ColdRecord) => c.notes.has(rec.id) ? fields : rec.project && c.notes.has(rec.project) && fields.includes("project_slug") ? ["project_slug"] : [];
  for (const rec of cold) {
    if (!newest.has(rec.id)) newest.set(rec.id, rec);
    if (Object.keys(scrubEntry(rec as Row, on(rec))).length) dirty.add(rec.id);
  }
  for (const id of dirty) {
    const rec = newest.get(id)!, set = scrubEntry(rec as Row, on(rec));
    if (c.notes.has(id)) scrubbed.add(id);
    touched.add(id);
    const next = { ...rec, ...set, payload_sha256: null, ...("evidence" in set && rec.evidence_sha256 ? { evidence_sha256: await sha256(set.evidence) } : {}) };
    // It stands in for the copies there are now. A live note archived before the sweep gets here is newer, and was scrubbed above.
    await sql`insert into memory.cold_redact_overlay (entry_id, scrubbed_record, batches) values (${rec.id}, ${sql.json(next as Row)}, ${batches}::text[])
      on conflict (owner_id, entry_id) do update set scrubbed_record = excluded.scrubbed_record, batches = excluded.batches, updated_at = now()`;
  }
  const sources = [...new Set([...c.notes.values()].map((n) => n.row.source_id).filter(Boolean))];
  for (const s of await sql`select id, title, uri from memory.source where owner_id = memory.owner_default() and id = any(${sources}::text[])`) {
    const title = s.title && maskText(s.title, spans), uri = s.uri && maskText(s.uri, spans);
    if (title === s.title && uri === s.uri) continue;
    // Another note may name this source, and then an old backup would bring the words back with it.
    await mark(sql, owner, [sourceSha(s)]);
    await sql`update memory.source set title = ${title}, uri = ${uri} where owner_id = memory.owner_default() and id = ${s.id}`;
  }

  if (fields.includes("artifacts")) await scrubNames(owner, ids, (f) => maskText(f.name, spans));
  // Files: the notes' own, and any quest's that quotes the words. Text in Postgres is swapped here. A file in Storage waits for the sweep, hidden.
  const wanted = fields.includes("artifacts") ? [...new Set((await filesOf(ids)).map((f) => String(f.sha256)))] : [];
  const held: string[] = [];
  let files = 0, binary = 0;
  for (const f of await sql`select b.sha256, b.media_type, b.size, b.stored, b.content from memory.blob b where b.owner_id = memory.owner_default()
      and (b.sha256 = any(${wanted}::text[]) or ((exists (select 1 from memory.quest_blob q where q.owner_id = b.owner_id and q.sha256 = b.sha256)
          or exists (select 1 from memory.message_blob m where m.owner_id = b.owner_id and m.sha256 = b.sha256))
        and (b.stored = 'storage' or exists (select 1 from unnest(${spans}::text[]) s where position(convert_to(s, 'UTF8') in b.content) > 0)))) order by b.sha256`) {
    const mine = wanted.includes(f.sha256);
    if (f.stored === "storage") {
      if (maybeText(f)) held.push(f.sha256);
      else if (mine) binary++;
      continue;
    }
    const text = textOf(f.content);
    if (text === null) {
      if (mine) binary++;
      continue;
    }
    const clean = maskText(text, spans);
    if (clean === text) continue;
    const bytes = new TextEncoder().encode(clean);
    await swapFile(sql, owner, f.sha256, { sha: await sha256(bytes), bytes, stored: "db" });
    files++;
  }

  // The masks on these notes quote what they hide, undone ones too.
  const masks = await sql`select id, entry_id, spans, reverted_at from memory.amnestic_mask where owner_id = memory.owner_default() and entry_id = any(${[...touched]}::text[])`;
  const texts: string[] = [];
  let unread = false;
  if (masks.some((m) => !m.reverted_at)) {
    const collect = (row: Row) => {
      for (const key of TEXT_FIELDS) if (typeof row[key] === "string") texts.push(row[key]);
    };
    const related = [...new Set([...touched, ...memberIds])];
    for (const row of await sql`select title, body, evidence, project_slug from memory.entry
      where owner_id = memory.owner_default() and id = any(${related}::text[])`) collect(row);
    for (const rec of cold) if (touched.has(rec.id) || (rec.project && touched.has(rec.project))) collect({ ...rec, ...scrubEntry(rec, on(rec)) });
    const attachments = await filesOf(related);
    const need: string[] = [], inline: string[] = [];
    let left = MAX_TEXT;
    for (const file of attachments) {
      texts.push(file.name);
      if (file.stored === "storage" && !maybeText(file)) continue;
      left -= Number(file.size);
      if (left < 0) unread = true;
      else if (file.stored === "db") inline.push(file.sha256);
      else if (!known.has(file.sha256)) need.push(file.sha256);
      else {
        const text = known.get(file.sha256);
        if (text == null) unread = true;
        else texts.push(held.includes(file.sha256) ? maskText(text, spans) : text);
      }
    }
    if (need.length) throw new NeedFiles([...new Set(need)]);
    if (inline.length) {
      for (const file of await sql`select content from memory.blob where owner_id = memory.owner_default() and sha256 = any(${inline}::text[])`) {
        texts.push(textOf(file.content) ?? "");
      }
    }
  }
  for (const m of masks) {
    if (m.reverted_at && !m.spans.some((s: string) =>
      spans.some((word) => s.includes(word) || word.includes(s)) || JSON.stringify(residue(s, spans)) !== JSON.stringify([s])
    )) continue;
    const next = m.reverted_at ? [] : survivingMasks(m.spans, spans, texts, unread, (s) => maskPieces(s, spans, true));
    if (JSON.stringify(next) === JSON.stringify(m.spans)) continue;
    if (!next.length) await sql`delete from memory.amnestic_mask where id = ${m.id} and owner_id = memory.owner_default()`;
    else {
      await sql`update memory.amnestic_mask set spans = ${sql.json(next.slice(0, MAX_SPANS))} where id = ${m.id} and owner_id = memory.owner_default()`;
      for (let i = MAX_SPANS; i < next.length; i += MAX_SPANS) {
        const [chunk] = await sql`insert into memory.amnestic_mask (entry_id, fields, spans, applied_by, reason_code, created_at)
          select entry_id, fields, ${sql.json(next.slice(i, i + MAX_SPANS))}, applied_by, reason_code, created_at
          from memory.amnestic_mask where owner_id = memory.owner_default() and id = ${m.id} returning id`;
        await sql`update memory.entry_agent_blob set admitted_masks = array_append(admitted_masks, ${chunk.id}::uuid)
          where owner_id = memory.owner_default() and entry_id = ${m.entry_id} and ${m.id}::uuid = any(admitted_masks)`;
      }
    }
  }

  // What is left of them has been gone over, which tells them from an old backup's (RestoreGuard).
  await sql`update memory.amnestic_mask set checked_at = now() where owner_id = memory.owner_default() and entry_id = any(${[...touched]}::text[])`;

  const all = [...touched];
  await endOverlapping(all, r.id);
  const now = new Map<string, Row>();
  for (const rec of newest.values()) if (touched.has(rec.id)) now.set(rec.id, { ...rec, ...scrubEntry(rec as Row, on(rec)) });
  for (const e of await sql`select id, title, body, evidence, project_slug from memory.entry where owner_id = memory.owner_default() and id = any(${all}::text[])`) now.set(e.id, e);
  for (const [id, row] of now) {
    await sql`insert into memory.redact_tombstone (id_sha256, mode, expected_content_sha256) values (${idSha(id)}, 'spans', ${contentShaOf(row)})
      on conflict (owner_id, id_sha256, mode) do update set expected_content_sha256 = excluded.expected_content_sha256, created_at = now()`;
  }

  const counts = { notes: ids.length, archived: archivedIn(c), notes_changed: scrubbed.size, files_changed: files, files_waiting: held.length, files_unscrubbed: binary };
  await start(r, hash, { target_ids_temp: all, spans_temp: sql.json({ spans }), candidate_blob_shas_temp: held, counts: sql.json(counts) });
  await refreshLive([...new Set([...all, ...memberIds])]);
  const holding = await sql`select distinct entry_id from memory.entry_blob where owner_id = memory.owner_default() and sha256 = any(${held}::text[])`;
  const rebuilt = await rebuildFiles(sql, owner, [...new Set([...ids, ...holding.map((h) => String(h.entry_id))])], new Set(held));
  if (rebuilt.pending > held.length) afterCommit(() => buildPending(owner));
  await agentsChanged(sql, owner);
  await audit("redact", `redact:${r.id}`, { mode: "spans", notes: ids.length, reason_code: r.reason_code });
  return { id: r.id, kind: "redact", mode: "spans", state: "running", counts, id_slug_contains_span: ids.some((id) => inId(id, spans)) };
}
