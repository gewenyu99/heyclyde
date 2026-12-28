// The three ways to take notes, or words in them, away from agents (v4), and the owner's side of each at /me.
//
//   amnestics  an agent masks literal words. Agents read [redacted] from then on. The note and the owner's export stay as they were, and
//              the owner can undo it. It is the only one of the three an agent can finish alone, so it is held to small amounts.
//   forget     hides a note with every note it replaced. An agent asks and the owner confirms. Only the owner can bring it back.
//   redact     takes words, or whole notes, out for good. An agent asks and the owner confirms. redact-sweep.ts finishes the work.
//
// An agent never learns here whether a note it can't read exists: a missing, a private and a hidden note all answer the same.
import {
  type ColdRecord,
  listBatches,
  rawColdRecords,
  type ReadBatch,
  readBatches,
} from "./archive.ts";
import * as store from "./blobs.ts";
import { afterCommit, asTenant, currentOwner, type Row, type Sql, sql } from "./db.ts";
import { sha256 } from "./embed.ts";
import {
  agentRecords,
  coldRules,
  type ColdRules,
  contentShaOf,
  coverage,
  idSha,
  MASK_FIELDS,
  type MaskField,
  maskHits,
  maskText,
  settledRecords,
} from "./masks.ts";
import { type AgentScope, canReadEntry } from "./permissions.ts";
import {
  ACTIVE,
  agentsChanged,
  buildPending,
  dropBatch,
  enqueue,
  heldFiles,
  maybeText,
  needlesOf,
  rebuildFiles,
  releaseFiles,
  swapFile,
  textOf,
  tombstoneFiles,
} from "./redact-sweep.ts";
import { Refused } from "./write.ts";

const OWNER_PAGE = "heyclyde.me/me";
const MAX_IDS = 50, MAX_SPANS = 20, MAX_SPAN = 500, MAX_AGENT_SPANS = 10, MAX_COVERED = 0.35, MASKS_AN_HOUR = 200, MAX_WAITING = 20;
/** The most notes one chain may bring into a forget or a redact. */
const MAX_CHAIN = 1000;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, REASON = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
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
function fieldsOf(v: unknown): MaskField[] {
  if (v === undefined || v === null) return [...MASK_FIELDS];
  if (!Array.isArray(v) || !v.length || v.some((f) => !(MASK_FIELDS as readonly unknown[]).includes(f))) {
    throw new Refused(`fields must be a list of ${MASK_FIELDS.join(", ")}.`);
  }
  return MASK_FIELDS.filter((f) => v.includes(f));
}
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
 * that is forgotten or erased is passed through and left out. `lock` holds the live rows to the end of the transaction. */
async function chain(db: Sql, ids: string[], cold: ColdRecord[], rules: ColdRules, opts: { follow?: boolean; lock?: boolean } = {}): Promise<Chain> {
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
  const rows = await db`select * from memory.entry where owner_id = memory.owner_default() and id = any(${shown}::text[]) order by id
    ${opts.lock ? db`for update` : db``}`;
  const live = new Map(rows.map((r) => [String(r.id), r as Row]));
  const notes = new Map<string, Note>();
  for (const id of shown) {
    const row = live.get(id) ?? coldById.get(id);
    if (row) notes.set(id, { id, row: row as Row, live: live.has(id) });
  }
  return { notes, under };
}

/** Holds every one of these notes against another mask, forget or redact, and against a write of a note in one of them, to the end of the
 * transaction. In one order, so two of them never wait for each other. */
async function lockNotes(db: Sql, ids: string[]) {
  for (const id of [...ids].sort()) await db`select pg_advisory_xact_lock(memory.entry_lock_key(memory.owner_default(), ${id}))`;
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

/** Puts a mask on each note that shows one of these words to agents. Only what agents see is searched, so a word another mask already covers
 * counts as absent and nobody can feel for it. `agent` is null for the owner, whom the limits don't bind. */
async function mask(ids: string[], spans: string[], fields: MaskField[], opts: { follow: boolean; by: string; reason: string | null; agent: AgentScope | "owner" }): Promise<Masked> {
  const owner = currentOwner()!, limited = opts.agent !== "owner";
  const rules = await coldRules(sql), cold = settledRecords(await rawColdRecords(sql), rules);
  const c = await chain(sql, ids, cold, rules, { follow: opts.follow, lock: true });
  if (limited) authorize(c, ids, opts.agent as AgentScope);
  else for (const id of ids) if (!c.notes.has(id)) throw notFound(id);
  const all = chainOf(c);
  if (all.length > MAX_IDS) throw new Refused(`These notes and the ones they replaced are ${all.length}. One mask covers ${MAX_IDS} at most.`);
  if (limited && [...c.notes.values()].some((n) => n.row.authority === "approved")) {
    throw new Refused(`One of these notes, or one they replaced, is approved, so only the person can mask it, at ${OWNER_PAGE}.`);
  }
  await lockNotes(sql, all);
  if (await busy(sql, all)) throw new Refused(BUSY);

  const seen = new Map<string, Row>();
  for (const r of await sql`select id, title, body, evidence, project_slug from memory.entry_agent_live where id = any(${all}::text[])`) seen.set(r.id, r);
  for (const r of agentRecords(cold.filter((r) => c.notes.has(r.id) && !c.notes.get(r.id)!.live), rules)) if (!seen.has(r.id)) seen.set(r.id, r);
  const files = fields.includes("artifacts")
    ? await sql`select x.entry_id, x.name, x.sha256, b.media_type, b.size, b.stored, b.content, v.content as shown, v.stored as covered
        from memory.entry_blob x join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256
        left join memory.entry_agent_blob v on v.owner_id = x.owner_id and v.entry_id = x.entry_id and v.name = x.name
        where x.owner_id = memory.owner_default() and x.entry_id = any(${all}::text[])`
    : [];
  const active = await sql`select entry_id, fields, spans, applied_by from memory.amnestic_mask
    where owner_id = memory.owner_default() and entry_id = any(${all}::text[]) and reverted_at is null`;

  const add: { id: string; fields: MaskField[]; spans: string[] }[] = [];
  for (const id of all) {
    const text = seen.get(id);
    if (!text) continue;
    const hitFields = new Set<MaskField>(), hitSpans = new Set<string>();
    const look = (field: MaskField, value: string | null | undefined) => {
      for (const s of spans) if (value && maskHits(value, [s]).length) hitFields.add(field), hitSpans.add(s);
    };
    for (const f of TEXT_FIELDS) if (fields.includes(f)) look(f, text[f]);
    for (const f of files.filter((f) => f.entry_id === id)) {
      if (f.stored === "db") look("artifacts", textOf(f.shown ?? f.content));
      // What a file in Storage holds is only known once it is read, after this answers. It is masked in case.
      else if (maybeText(f)) hitFields.add("artifacts"), spans.forEach((s) => hitSpans.add(s));
    }
    if (!hitSpans.size) continue;
    const mine = active.filter((m) => m.entry_id === id);
    if (limited) {
      const distinct = new Set([...mine.filter((m) => m.applied_by !== "owner").flatMap((m) => m.spans as string[]), ...hitSpans]);
      if (distinct.size > MAX_AGENT_SPANS) {
        throw new Refused(`Agents may mask ${MAX_AGENT_SPANS} different strings in one note, and this would make more. Ask the person: forget and redact take whole notes, once they confirm.`);
      }
      const total = (field: MaskField, value: string | null | undefined) => {
        const on = [...mine.filter((m) => m.fields.includes(field)).flatMap((m) => m.spans as string[]), ...(hitFields.has(field) ? hitSpans : [])];
        if (value && hitFields.has(field) && coverage(value, on) > MAX_COVERED) {
          throw new Refused(`That would hide more than ${MAX_COVERED * 100}% of the ${field === "artifacts" ? "text of a file" : field}. Ask the person: forget and redact take whole notes, once they confirm.`);
        }
      };
      for (const f of TEXT_FIELDS) total(f, c.notes.get(id)!.row[f]);
      for (const f of files.filter((f) => f.entry_id === id && f.stored === "db")) total("artifacts", textOf(f.content));
    }
    add.push({ id, fields: MASK_FIELDS.filter((f) => hitFields.has(f)), spans: [...hitSpans] });
  }
  if (!add.length) throw new Refused("None of these strings is in what agents can read of these notes. Spans match exactly, letter case included.");
  if (limited) {
    const [{ n }] = await sql`select count(*)::int as n from memory.amnestic_mask where owner_id = memory.owner_default() and applied_by = ${opts.by}
      and created_at > now() - interval '1 hour'`;
    if (n + add.length > MASKS_AN_HOUR) throw new Refused(`This agent has masked ${n} notes in the last hour, and ${MASKS_AN_HOUR} is the most. Try again later.`);
  }
  for (const m of add) {
    await sql`insert into memory.amnestic_mask (entry_id, fields, spans, applied_by, reason_code)
      values (${m.id}, ${m.fields}::text[], ${sql.json(m.spans)}, ${opts.by}, ${opts.reason})`;
  }
  const made = await remask(owner, add.map((m) => m.id));
  await sql`insert into memory.admin_audit (action, target, before, after, actor)
    values ('amnestics', 'amnestics', null, ${sql.json({ notes: add.length, reason_code: opts.reason })}, ${limited ? "agent" : "owner"})`;
  return {
    notes: add.length, archived: add.filter((m) => !c.notes.get(m.id)!.live).length, skipped: all.length - add.length, ...made,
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
export type Caller = { args: Row; principal: string; agent: string; scope: AgentScope; own: boolean };
const callerName = (c: Caller) => `${c.principal}|${c.agent}`.slice(0, 200);
function inSession(c: Caller) {
  if (!c.own) throw new Refused("This tool needs a session of its own: connect again and send the mcp-session-id header the server gave at initialize.");
}

export async function amnesticsTool(c: Caller): Promise<string> {
  inSession(c);
  onlyKnown(c.args, ["ids", "spans", "fields", "include_chain", "reason_code"]);
  const { args } = c, follow = args.include_chain ?? true;
  if (typeof follow !== "boolean") throw new Refused("include_chain must be true or false.");
  const r = await mask(idsOf(args.ids), spansOf(args.spans), fieldsOf(args.fields), { follow, by: callerName(c), reason: reasonOf(args.reason_code), agent: c.scope });
  return [
    `Masked ${entries(r.notes)}${r.archived ? ` (${r.archived} archived)` : ""}. Every agent now reads [redacted] there. The notes themselves are unchanged.`,
    r.skipped ? `${entries(r.skipped)} in the chain had none of these strings.` : "",
    r.pending ? `${r.pending} larger ${r.pending === 1 ? "file is" : "files are"} hidden from agents until the masked copy is ready.` : "",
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

/** Runs fn in a transaction for the owner with every archived note, read in none. If the archive changed while it was read, it is read again. */
async function withArchive<T>(owner: string, fn: (cold: ColdRecord[]) => Promise<T>): Promise<T> {
  for (let tries = 0; tries < 4; tries++) {
    const batches = await asTenant(owner, () => listBatches(sql));
    const read = await readBatches(owner, batches, { kept: true }), faults = faultsIn(read);
    if (faults.length) throw new Unreadable(faults);
    const done = await asTenant(owner, async () => {
      const now = (await listBatches(sql)).map((b) => b.sha256).join();
      return now === batches.map((b) => b.sha256).join() ? { value: await fn(recordsIn(read)) } : null;
    });
    if (done) return done.value;
  }
  throw new Problem(503, "The archive is changing right now. Try again in a minute.");
}

/** The same for an agent's call, which already runs in its request's transaction. */
async function archiveFor(owner: string): Promise<ColdRecord[]> {
  const read = await readBatches(owner, await listBatches(sql), { kept: true });
  if (faultsIn(read).length) {
    throw new Refused(`Some archived notes can't be read right now, so nobody can say what this note replaced. Try again later, or ask the person to look at ${OWNER_PAGE}.`);
  }
  return recordsIn(read);
}

// ---------------------------------------------------------------- requests
type Ask = { kind: "forget" | "redact"; mode: "spans" | "entry"; spans: string[]; fields: MaskField[]; reason: string | null; by: string };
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
  const rules = await coldRules(sql), c = await chain(sql, ids, settledRecords(cold, rules), rules);
  if (scope === "owner") {
    for (const id of ids) if (!c.notes.has(id)) throw notFound(id);
  } else authorize(c, ids, scope);
  const all = chainOf(c);
  if (all.length > MAX_CHAIN) throw new Refused(`These notes and the ones they replaced are ${all.length}. ${MAX_CHAIN} is the most for one request.`);
  if (await busy(sql, all)) throw new Refused(BUSY);
  const hash = await askHash(a, c), files = a.kind === "redact" && a.fields.includes("artifacts") ? await filesOf(all) : [];
  const counts = { notes: all.length, archived: archivedIn(c), files: files.length };
  if (scope !== "owner") {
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
  const r = await request({ kind: "forget", mode: "entry", spans: [], fields: [], reason, by: callerName(c) }, ids, await archiveFor(currentOwner()!), c.scope);
  return waits("Forget", r);
}

export async function redactTool(c: Caller): Promise<string> {
  inSession(c);
  onlyKnown(c.args, ["action", "mode", "ids", "spans", "fields", "reason_code", "id"]);
  const action = c.args.action ?? "preview";
  if (action === "status") return await status("redact", c.args.id);
  if (action !== "preview") throw new Refused(`action must be preview or status. Only the person can confirm a redact, at ${OWNER_PAGE}.`);
  const ask = redactAsk(c.args, callerName(c));
  return waits("Redact", await request(ask, idsOf(c.args.ids), await archiveFor(currentOwner()!), c.scope));
}
function redactAsk(args: Row, by: string): Ask {
  const mode = args.mode;
  if (mode !== "spans" && mode !== "entry") throw new Refused("mode must be spans, for words in a note, or entry, for whole notes.");
  if (mode === "entry" && (args.spans?.length || args.fields?.length)) throw new Refused("mode entry takes whole notes, so it has no spans or fields.");
  return { kind: "redact", mode, spans: mode === "spans" ? spansOf(args.spans) : [], fields: fieldsOf(args.fields), reason: reasonOf(args.reason_code), by };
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
const stale = () => new Problem(409, "stale_job_state: this changed since you looked at it. Look again, then confirm.");
const json = (body: unknown, code = 200) => Response.json(body, { status: code });

/** Whether a path is one of this file's. index.ts sends these here without a transaction, since they wait on Storage between two. */
export const isOwnerPath = (path: string) => /^\/me\/(cleanup|amnestics|forgotten)(\/|$)/.test(path);

/** The signed-in owner's side: see and undo masks, confirm what agents asked for or ask directly, and bring forgotten notes back. */
export async function handle(req: Request, path: string, owner: string): Promise<Response> {
  try {
    const m = req.method, part = path.split("/").slice(2).map(decodeURIComponent), id = part[1] ?? "";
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
    if (e instanceof Problem) return json({ error: e.message, ...e.more }, e.status);
    if (e instanceof Refused) return json({ error: e.message }, e.message === BUSY ? 409 : e.message.startsWith("Not found") ? 404 : 400);
    if (e instanceof Unreadable) {
      const lost = e.batches.filter((b) => b.fault !== "storage");
      return lost.length
        ? json({ error: `${lost.length} archived ${lost.length === 1 ? "batch" : "batches"} can't be read, so nobody can say what is in them: ${lost.map((b) => b.sha256).join(", ")}.`, failed_batches: e.batches }, 409)
        : json({ error: "File storage isn't answering, so the archive can't be read. Try again in a few minutes.", failed_batches: e.batches }, 503);
    }
    throw e;
  }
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

const listMasks = (owner: string) =>
  asTenant(owner, async () => ({
    masks: await sql`select m.id, m.entry_id, e.title, m.fields, m.spans, m.applied_by, m.reason_code, m.created_at from memory.amnestic_mask m
      left join memory.entry e on e.owner_id = m.owner_id and e.id = m.entry_id
      where m.owner_id = memory.owner_default() and m.reverted_at is null order by m.created_at desc, m.id limit 1000`,
  }));

const ownMask = (owner: string, b: Row) =>
  asTenant(owner, async () => {
    const r = await mask(idsOf(b.ids), spansOf(b.spans), fieldsOf(b.fields), { follow: b.include_chain !== false, by: "owner", reason: reasonOf(b.reason_code), agent: "owner" });
    return { masked: r.notes, archived: r.archived, files_pending: r.pending, files_unmasked: r.binary, id_slug_contains_span: r.idHolds };
  });

const revert = (owner: string, id: string) =>
  asTenant(owner, async () => {
    const [found] = await sql`select entry_id from memory.amnestic_mask where owner_id = memory.owner_default() and id = ${id} and reverted_at is null`;
    if (!found) throw new Problem(404, "No such mask, or it was undone already.");
    await sql`select 1 from memory.entry where owner_id = memory.owner_default() and id = ${found.entry_id} for update`;
    await lockNotes(sql, [found.entry_id]);
    if (await busy(sql, [found.entry_id])) throw new Refused(BUSY);
    await sql`update memory.amnestic_mask set reverted_at = now(), reverted_by = 'owner' where id = ${id} and owner_id = memory.owner_default()`;
    await remask(owner, [found.entry_id]);
    await audit("amnestics_revert", `mask:${id}`, {});
    return { reverted: id };
  });

const audit = (action: string, target: string, after: Row) =>
  sql`insert into memory.admin_audit (action, target, before, after) values (${action}, ${target}, null, ${sql.json(after)})`;

const listForgotten = (owner: string) =>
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

const listRequests = (owner: string) =>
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
async function view(owner: string, id: string): Promise<Row> {
  const now = await asTenant(owner, () => find(id));
  if (now.state !== "pending_confirmation" || expired(now)) return { ...base(now), entries: [] };
  return await withArchive(owner, async (cold) => {
    const r = await find(id);
    if (r.state !== "pending_confirmation") return { ...base(r), entries: [] };
    const rules = await coldRules(sql), c = await chain(sql, r.target_ids_temp, settledRecords(cold, rules), rules);
    return await shownTo(r, c);
  });
}

async function shownTo(r: Row, c: Chain): Promise<Row> {
  const a = askOf(r), ids = chainOf(c);
  const files = a.kind === "redact" ? await filesOf(ids) : [];
  const text = (n: Note) => TEXT_FIELDS.filter((f) => a.fields.includes(f)).map((f) => n.row[f] ?? "").join("\n");
  let elsewhere = 0;
  if (a.mode === "spans" && a.kind === "redact") {
    [{ n: elsewhere }] = await sql`select count(*)::int as n from memory.entry e where e.owner_id = memory.owner_default() and not (e.id = any(${ids}::text[]))
      and exists (select 1 from unnest(${a.spans}::text[]) s where strpos(concat_ws(' ', e.title, e.body, e.evidence, e.project_slug), s) > 0)`;
  }
  return {
    ...base(r),
    chain_hash: await askHash(a, c),
    counts: { ...r.counts, notes: ids.length, archived: archivedIn(c), files: files.length },
    ...(a.mode === "spans" && a.kind === "redact"
      ? { spans: a.spans, fields: a.fields, other_notes_with_these_words: elsewhere, id_slug_contains_span: ids.some((id) => inId(id, a.spans)) }
      : {}),
    entries: [...c.notes.values()].map((n) => ({
      id: n.id, title: n.row.title, archived: !n.live, sensitivity: n.row.sensitivity, created_at: n.row.created_at,
      ...(a.mode === "spans" && a.kind === "redact" ? { matches: maskHits(text(n), a.spans).length } : {}),
    })),
    files: files.map((f) => ({ entry_id: f.entry_id, name: f.name, media_type: f.media_type, size: f.size, can_scrub: f.stored === "db" ? store.isText(f.media_type) : maybeText(f) })),
  };
}

/** The owner asks directly, for private and approved notes too. */
async function ask(owner: string, b: Row): Promise<Row> {
  const reason = reasonOf(b.reason_code), ids = idsOf(b.ids);
  if (b.kind !== "forget" && b.kind !== "redact") throw new Problem(400, "kind must be forget or redact.");
  const a: Ask = b.kind === "forget" ? { kind: "forget", mode: "entry", spans: [], fields: [], reason, by: "owner" } : redactAsk(b, "owner");
  const id = await withArchive(owner, async (cold) => (await request(a, ids, cold, "owner")).id);
  return await view(owner, id);
}

const cancel = (owner: string, id: string) =>
  asTenant(owner, async () => {
    const r = await find(id, true);
    if (r.state !== "pending_confirmation") throw new Problem(409, `stale_job_state: this is ${r.state}, so it can't be canceled.`);
    await end(r);
    await audit(`${r.kind}_cancel`, `${r.kind}:${id}`, {});
    return { id, state: "canceled" };
  });
/** Cancels a waiting request and drops what it named. */
const end = (r: Row) =>
  r.kind === "forget"
    ? sql`update memory.cleanup_request set state = 'canceled', target_ids_temp = null, finished_at = now() where request_id = ${r.id} and owner_id = memory.owner_default()`
    : sql`update memory.redact_job set state = 'canceled', target_ids_temp = null, spans_temp = null, candidate_blob_shas_temp = null, finished_at = now()
        where job_id = ${r.id} and owner_id = memory.owner_default()`;

/** Starts a job that needs attention again. quarantine names batches nobody can read, which then go for good: that is the only way past
 * them, and the owner's to choose. */
const retry = (owner: string, id: string, quarantine: unknown) =>
  asTenant(owner, async () => {
    const r = await find(id, true);
    if (r.kind !== "redact" || r.state !== "needs_attention") throw new Problem(409, `stale_job_state: this is ${r.state}, so there is nothing to retry.`);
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

/** The owner's yes. It counts for the notes exactly as they were shown: anything that changed since gives another hash, and a 409. */
async function confirm(owner: string, id: string, expected: unknown): Promise<Row> {
  if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) throw new Problem(400, "expected_chain_hash must be the chain_hash you were shown.");
  try {
    return await withArchive(owner, async (raw) => {
      // One confirm at a time for an owner. Each ends the requests that overlap it, so two at once would wait for each other's rows.
      await sql`select pg_advisory_xact_lock(hashtextextended('cleanup:' || memory.owner_default()::text, 0))`;
      const r = await find(id, true);
      if (r.state !== "pending_confirmation" || expired(r)) throw stale();
      const rules = await coldRules(sql), cold = settledRecords(raw, rules);
      const c = await chain(sql, r.target_ids_temp, cold, rules, { lock: true }), a = askOf(r);
      if (!c.notes.size || await askHash(a, c) !== expected) throw stale();
      const ids = chainOf(c);
      // Rows before the notes' own locks, the order every write of a note takes them in. The members of a project change with it.
      await sql`select 1 from memory.entry where owner_id = memory.owner_default() and project = any(${ids}::text[]) order by id for update`;
      await lockNotes(sql, ids);
      if (await busy(sql, ids, id)) throw new Refused(BUSY);
      if (a.kind === "forget") return await forgetNow(owner, r, c);
      return a.mode === "entry" ? await eraseNow(owner, r, c, cold, expected) : await scrubNow(owner, r, c, cold, a.spans, a.fields, expected);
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
async function endOverlapping(ids: string[], except: string) {
  await sql`update memory.cleanup_request set state = 'canceled', target_ids_temp = null, finished_at = now()
    where owner_id = memory.owner_default() and state = 'pending_confirmation' and target_ids_temp && ${ids}::text[]`;
  await sql`update memory.redact_job set state = 'canceled', target_ids_temp = null, spans_temp = null, candidate_blob_shas_temp = null, finished_at = now()
    where owner_id = memory.owner_default() and state = 'pending_confirmation' and job_id <> ${except} and target_ids_temp && ${ids}::text[]`;
}
const start = (r: Row, hash: string, set: Row) =>
  sql`update memory.redact_job set ${sql(set)}, state = 'running', chain_hash = ${hash}, confirmed_by = 'owner', confirmed_at = now()
    where owner_id = memory.owner_default() and job_id = ${r.id}`;

/** mode entry, the part agents see at once: the notes, their files, masks and vectors go now. The sweep takes them out of cold batches, logs and
 * Storage. */
async function eraseNow(owner: string, r: Row, c: Chain, cold: ColdRecord[], hash: string): Promise<Row> {
  const ids = chainOf(c), live = [...c.notes.values()].filter((n) => n.live), erased = new Set(ids);
  const files = await sql`select distinct on (x.sha256) x.sha256, case when b.stored = 'db' then b.content end as content from memory.entry_blob x
    join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256 where x.owner_id = memory.owner_default() and x.entry_id = any(${ids}::text[])`;
  const needles = needlesOf([...c.notes.values()].flatMap((n) => [n.row.title, n.row.body, n.row.evidence]).concat(files.map((f) => textOf(f.content))));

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
  const kept = new Set(cold.filter((x) => !erased.has(x.id)).map((x) => x.source_id));
  const sources = [...new Set([...c.notes.values()].map((n) => n.row.source_id))].filter((s) => s && !kept.has(s));
  await sql`delete from memory.source s where s.owner_id = memory.owner_default() and s.id = any(${sources}::text[])
    and not exists (select 1 from memory.entry e where e.owner_id = s.owner_id and e.source_id = s.id)`;
  const shas = files.map((f) => String(f.sha256)), gone = await releaseFiles(sql, owner, shas);
  await tombstoneFiles(sql, owner, gone);

  const counts = { notes: ids.length, archived: archivedIn(c), files: gone.length, files_kept_by_other_notes: shas.length - gone.length };
  await start(r, hash, { target_ids_temp: ids, spans_temp: sql.json({ needles }), candidate_blob_shas_temp: null, counts: sql.json(counts) });
  await agentsChanged(sql, owner);
  await audit("redact", `redact:${r.id}`, { mode: "entry", notes: ids.length, reason_code: r.reason_code });
  return { id: r.id, kind: "redact", mode: "entry", state: "running", counts };
}

/** What is left of a mask's string once the redacted words are out of it: the pieces around them, and nothing where the string is itself part
 * of a redacted word or runs into one. */
export function residue(span: string, words: string[]): string[] {
  if (words.some((w) => w.includes(span))) return [];
  let from = 0, to = span.length;
  for (const w of words) {
    // A few letters in common are chance, and cutting them off would show agents the end of a masked word.
    const least = CJK.test(w) ? 2 : 4;
    for (let k = Math.min(w.length, span.length) - 1; k >= least; k--) if (span.startsWith(w.slice(-k))) { from = Math.max(from, k); break; }
    for (let k = Math.min(w.length, span.length) - 1; k >= least; k--) if (span.endsWith(w.slice(0, k))) { to = Math.min(to, span.length - k); break; }
  }
  const inner = from < to ? span.slice(from, to) : "", out: string[] = [];
  let at = 0;
  for (const [a, b] of [...maskHits(inner, words), [inner.length, inner.length] as [number, number]]) {
    out.push(inner.slice(at, a).trim());
    at = b;
  }
  return out.filter((s) => [...s].length >= (CJK.test(s) ? 2 : 4));
}

/** mode spans, the part agents see at once: the words go from live rows, text files in Postgres, masks and what cold notes read as. The sweep
 * does Storage files, cold batches and logs. */
async function scrubNow(owner: string, r: Row, c: Chain, cold: ColdRecord[], spans: string[], fields: MaskField[], hash: string): Promise<Row> {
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
  let scrubbed = 0;
  for (const { id, row, set } of edits) {
    if (!Object.keys(set).length) continue;
    if (c.notes.has(id)) scrubbed++;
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

  for (const rec of cold) {
    const own = c.notes.has(rec.id) && !c.notes.get(rec.id)!.live, member = !own && Boolean(rec.project && c.notes.has(rec.project)) && fields.includes("project_slug");
    if (!own && !member) continue;
    const set = scrubEntry(rec as Row, own ? fields : ["project_slug"]);
    if (!Object.keys(set).length) continue;
    if (own) scrubbed++;
    touched.add(rec.id);
    const next = { ...rec, ...set, payload_sha256: null, ...("evidence" in set && rec.evidence_sha256 ? { evidence_sha256: await sha256(set.evidence) } : {}) };
    await sql`insert into memory.cold_redact_overlay (entry_id, scrubbed_record) values (${rec.id}, ${sql.json(next as Row)})
      on conflict (owner_id, entry_id) do update set scrubbed_record = excluded.scrubbed_record, updated_at = now()`;
  }
  const sources = [...new Set([...c.notes.values()].map((n) => n.row.source_id).filter(Boolean))];
  for (const s of await sql`select id, title, uri from memory.source where owner_id = memory.owner_default() and id = any(${sources}::text[])`) {
    const title = s.title && maskText(s.title, spans), uri = s.uri && maskText(s.uri, spans);
    if (title !== s.title || uri !== s.uri) await sql`update memory.source set title = ${title}, uri = ${uri} where owner_id = memory.owner_default() and id = ${s.id}`;
  }

  // Files: the notes' own, and any quest's that quotes the words. Text in Postgres is swapped here. A file in Storage waits for the sweep, hidden.
  const wanted = fields.includes("artifacts") ? [...new Set((await filesOf(ids)).map((f) => String(f.sha256)))] : [];
  const held: string[] = [];
  let files = 0, binary = 0;
  for (const f of await sql`select b.sha256, b.media_type, b.size, b.stored, b.content from memory.blob b where b.owner_id = memory.owner_default()
      and (b.sha256 = any(${wanted}::text[]) or (exists (select 1 from memory.quest_blob q where q.owner_id = b.owner_id and q.sha256 = b.sha256)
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
  for (const m of await sql`select id, spans, reverted_at from memory.amnestic_mask where owner_id = memory.owner_default() and entry_id = any(${[...touched]}::text[])`) {
    const next = [...new Set((m.spans as string[]).flatMap((s) => residue(s, spans)))];
    if (JSON.stringify(next) === JSON.stringify(m.spans)) continue;
    if (!next.length || m.reverted_at) await sql`delete from memory.amnestic_mask where id = ${m.id} and owner_id = memory.owner_default()`;
    else await sql`update memory.amnestic_mask set spans = ${sql.json(next.slice(0, MAX_SPANS))} where id = ${m.id} and owner_id = memory.owner_default()`;
  }

  const all = [...touched];
  await endOverlapping(all, r.id);
  const now = new Map<string, Row>();
  for (const rec of cold) if (touched.has(rec.id) && !now.has(rec.id)) now.set(rec.id, { ...rec, ...scrubEntry(rec as Row, c.notes.has(rec.id) ? fields : ["project_slug"]) });
  for (const e of await sql`select id, title, body, evidence, project_slug from memory.entry where owner_id = memory.owner_default() and id = any(${all}::text[])`) now.set(e.id, e);
  for (const [id, row] of now) {
    await sql`insert into memory.redact_tombstone (id_sha256, mode, expected_content_sha256) values (${idSha(id)}, 'spans', ${contentShaOf(row)})
      on conflict (owner_id, id_sha256, mode) do update set expected_content_sha256 = excluded.expected_content_sha256, created_at = now()`;
  }

  const counts = { notes: ids.length, archived: archivedIn(c), notes_changed: scrubbed, files_changed: files, files_waiting: held.length, files_unscrubbed: binary };
  await start(r, hash, { target_ids_temp: all, spans_temp: sql.json({ spans }), candidate_blob_shas_temp: held, counts: sql.json(counts) });
  await refreshLive([...new Set([...all, ...memberIds])]);
  const holding = await sql`select distinct entry_id from memory.entry_blob where owner_id = memory.owner_default() and sha256 = any(${held}::text[])`;
  const rebuilt = await rebuildFiles(sql, owner, [...new Set([...ids, ...holding.map((h) => String(h.entry_id))])], new Set(held));
  if (rebuilt.pending > held.length) afterCommit(() => buildPending(owner));
  await agentsChanged(sql, owner);
  await audit("redact", `redact:${r.id}`, { mode: "spans", notes: ids.length, reason_code: r.reason_code });
  return { id: r.id, kind: "redact", mode: "spans", state: "running", counts, id_slug_contains_span: ids.some((id) => inId(id, spans)) };
}
