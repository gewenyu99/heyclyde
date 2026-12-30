// Clyde keeps the history in its ordinary quest progress notes. Only rows with a
// server-assigned record_no count. Pasting JSON in a comment cannot alter a check.
import { Refused } from "./core/write-rules.ts";
import { redactText } from "./core/redact.ts";

// The first 12 characters of the hash that ADHDao's scripts/checks.py start REV
// prints for all groups, and how many checks each family has (258 in all). Bump
// both if the inventory or guides change. A changed catalogue invalidates
// previous coverage.
export const catalog = "c0d7bd5fc610";
const families = { A: 22, B: 4, C: 40, D: 30, E: 11, G: 33, L: 11, N: 10, P: 16, R: 12, S: 31, T: 20, U: 10, X: 8 };
export const ids = Object.entries(families).flatMap(([letter, n]) =>
  Array.from({ length: n }, (_, i) => letter + String(i + 1).padStart(2, "0"))
);
/** Events one quest's record may hold, since every read and write goes through all of them. One more may follow if it leaves the record ready. */
export const MAX_EVENTS = 500;
const fields = ["stage", "next", "risk", "decision", "idea", "evidence"] as const;
type Field = typeof fields[number];
type Change = {
  base: number; rev: string; source: string; from?: string; checks?: string[];
} & Partial<Record<Field, string>>;
type Event = Change & { note: string; catalog: string };
/** What an erase leaves where words were (REPLACEMENT in masks.ts, which needs a database to import). A secret masked on its way in reads
 * [redacted:kind], which is another string. */
export const ERASED = "[redacted]";
export type Progress = { version: number; author: string; body: string };
const placeholder = /^(?:todo|pending|n\/?a|none|skipped|[-?]*)[.!?]*$/i;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;
/** Whether an optional argument was sent. Some clients send null for the ones they leave out. */
export const given = (v: unknown) => v !== undefined && v !== null;
type Fact = { version: number; source: string; text: string; rev: string };

function text(value: unknown, field: string, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new Refused(`Record needs one line of ${field} (1–${limit} characters).`);
  }
  return redactText(value.trim())[0];
}

function revision(value: unknown) {
  const rev = text(value, "revision", 80);
  if (!REVISION.test(rev)) throw new Refused("Use one revision identifier.");
  return rev;
}

function marks(lines: string[], prior?: Map<string, string>) {
  const covered = new Map<string, string>();
  for (const line of lines) {
    const m = /^([A-Z](?:\d{2}(?:[-–][A-Z]\d{2})?)?)\s+(supported|contradicted|open|irrelevant|skip)\s+(.+)$/.exec(line);
    if (!m || placeholder.test(m[3].trim())) {
      throw new Refused("Give each check an ID, result and concrete evidence or skip reason.");
    }
    const [, target, result] = m;
    const [lo, hi] = target.split(/[-–]/);
    const family = lo.length === 1;
    if ((hi || family) && result !== "skip") throw new Refused("Only explicit skips can cover a range or family.");
    if (hi && (lo[0] !== hi[0] || lo >= hi || !ids.includes(hi))) throw new Refused(`Invalid range ${target}.`);
    const keys = family ? ids.filter(k => k[0] === lo) : hi ? ids.slice(ids.indexOf(lo), ids.indexOf(hi) + 1) : [lo];
    if (!keys.length || (!family && !ids.includes(lo))) throw new Refused(`Unknown check ${target}.`);
    for (const key of keys) {
      if (covered.has(key)) throw new Refused(`Duplicate check ${key} in one update.`);
      if ((family || hi) && prior?.has(key)) throw new Refused(`${key} has a result. Amend it individually or use a narrower range.`);
      covered.set(key, result);
    }
  }
  return covered;
}

/** Fixed key order makes retries independent of a client's JSON property order. */
export function encodeRecord(raw: unknown, note: string): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Refused("record must be an object.");
  const obj = raw as Record<string, unknown>;
  const allowed = ["base", "rev", "from", "source", "checks", ...fields];
  if (Object.keys(obj).some(k => !allowed.includes(k))) throw new Refused("Unknown record field.");
  if (typeof obj.base !== "number" || !Number.isSafeInteger(obj.base) || obj.base < 0) {
    throw new Refused("Give the current record version as base, starting at 0.");
  }
  const entry: Event = { catalog, base: obj.base, rev: revision(obj.rev), source: text(obj.source, "source", 120), note };
  if (given(obj.from)) entry.from = revision(obj.from);
  for (const key of fields) {
    if (given(obj[key])) entry[key] = text(obj[key], key, key === "stage" ? 80 : 500);
  }
  if (entry.evidence && placeholder.test(entry.evidence)) throw new Refused("Give the observed result and evidence reference.");
  if (given(obj.checks)) {
    if (!Array.isArray(obj.checks) || !obj.checks.length || obj.checks.length > ids.length) throw new Refused("Send a nonempty array of check rows.");
    entry.checks = obj.checks.map(row => text(row, "check", 500));
    marks(entry.checks);
  }
  const body = JSON.stringify(entry);
  if (body.includes(ERASED)) throw new Refused(`A record can't hold ${ERASED}, the mark left where words were erased. Say it in other words.`);
  if (body.length > 2000) throw new Refused("This progress note and its record exceed 2000 characters. Split the checks into batches.");
  return body;
}

/** The event in a row, or null when it can't be read any more: the owner may erase words from a note, or restore a backup from before that.
 * An erase goes through the body as text, so it can blank it, or cut from one check row into the next and leave valid JSON. Any event it
 * touched is unreadable. */
function decode(row: Progress): Event | null {
  if (row.body.includes(ERASED)) return null;
  let e: Event;
  try {
    e = JSON.parse(row.body);
    // The rows of another catalogue name checks this one may not have. None of them count.
    if (e?.catalog === catalog && e.checks !== undefined) marks(e.checks);
  } catch {
    return null;
  }
  const line = (v: unknown) => v === undefined || typeof v === "string";
  return e?.base === row.version - 1 && typeof e.rev === "string" && REVISION.test(e.rev) && typeof e.source === "string" &&
      typeof e.note === "string" && typeof e.catalog === "string" && line(e.from) && fields.every((k) => line(e[k])) &&
      (e.checks === undefined || Array.isArray(e.checks) && e.checks.every((c) => typeof c === "string"))
    ? e : null;
}

function ranges(keys: string[]) {
  const out: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const first = keys[i];
    while (keys[i + 1]?.[0] === first[0] && Number(keys[i + 1].slice(1)) === Number(keys[i].slice(1)) + 1) i++;
    out.push(first === keys[i] ? first : first + "-" + keys[i]);
  }
  return out.join(" ");
}

/** The record as its events leave it. An event that can't be read takes the evidence and every result before it along, since it may have
 * been the one that contradicted them. */
function replay(rows: Progress[]) {
  const coverage = new Map<string, string>();
  const facts: Partial<Record<"idea" | "decision" | "evidence", Fact>> = {};
  let stage = "", next = "", risk = "", rev = "", unreadable = 0, last: Event | undefined;
  const forget = () => {
    coverage.clear();
    delete facts.evidence;
  };
  for (const [i, row] of rows.entries()) {
    if (row.version !== i + 1) throw new Refused("Missing quest record version. Check the history.");
    const event = decode(row);
    if (!event) {
      forget();
      unreadable++;
      continue;
    }
    if (rev !== event.rev || last?.catalog !== event.catalog) forget();
    last = event;
    rev = event.rev;
    stage = event.stage ?? stage;
    next = event.next ?? next;
    risk = event.risk ?? risk;
    for (const key of ["idea", "decision", "evidence"] as const) {
      const value = event[key];
      if (value) facts[key] = { version: row.version, rev, source: event.source, text: value };
    }
    if (event.catalog === catalog) for (const [id, result] of marks(event.checks ?? [])) coverage.set(id, result);
  }
  return { coverage, facts, stage, next, risk, rev, unreadable, last };
}

export function checkpoint(rows: Progress[]) {
  const { coverage, facts, stage, next, risk, rev, unreadable, last } = replay(rows);
  const pending = (result?: string) => ranges(ids.filter(key => coverage.get(key) === result));
  const missing = pending(), open = pending("open"), contradicted = pending("contradicted");
  return {
    version: rows.length, rev, stage, next, risk, catalog, source: last?.source, last: last?.note.slice(0, 240), ...facts,
    ...(unreadable ? { unreadable } : {}),
    coverage: { total: ids.length, accounted: coverage.size, missing, open, contradicted },
    // This is accounting, never a judgment that work is correct or approved.
    readyForReview: !!facts.evidence && !missing && !open && !contradicted,
  };
}

/** Caller holds the quest row lock. A lost acknowledgement can be retried even after newer events. */
export function appendRecord(rows: Progress[], body: string, author: string) {
  const entry = JSON.parse(body) as Event;
  const existing = rows[entry.base];
  if (existing?.body === body && existing.author === author) {
    return { duplicate: true, saved: existing.version, now: checkpoint(rows) };
  }
  if (entry.base !== rows.length) throw new Refused(`Stale record. Current version is ${rows.length}. Read list_quests with record before retrying.`);
  // The last event that can be read. When a later one can't, what it said is unknown, so the work goes on under a fresh revision.
  const events = rows.map(decode), last = events.findLast((e) => e !== null);
  if (!last && !(entry.stage && entry.risk && entry.next)) throw new Refused("Start with stage, risk and next.");
  const changed = last && (last.rev !== entry.rev || last.catalog !== catalog || !events.at(-1));
  if (changed ? entry.from !== last.rev || last.rev === entry.rev : entry.from !== undefined) {
    throw new Refused("For a changed revision or checklist, or after an event that can't be read, send from equal to the current revision and a new rev.");
  }
  if (changed && events.some((e) => e?.rev === entry.rev)) throw new Refused("Use a fresh revision identifier.");
  // A skip of a whole family or range never covers a result that is there. A new revision starts with none.
  marks(entry.checks ?? [], changed ? undefined : replay(rows).coverage);
  const saved = rows.length + 1;
  const now = checkpoint([...rows, { version: saved, author, body }]);
  if (saved > MAX_EVENTS + 1 || saved > MAX_EVENTS && !now.readyForReview) {
    throw new Refused(`This record is full at ${MAX_EVENTS} events. ` + (saved > MAX_EVENTS + 1 ? "Post a new quest for the rest of the work."
      : "One more fits only if it leaves nothing open: current evidence and every check still missing, in one update."));
  }
  return { duplicate: false, saved, now };
}

export function history(rows: Progress[], after: unknown, limit: unknown) {
  if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0 || after > rows.length ||
    typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10) throw new Refused("Use a record cursor from 0 to the current version and limit 1–10.");
  const events = rows.slice(after, after + limit).map((row) => ({ ...(decode(row) ?? { unreadable: true }), version: row.version, author: row.author }));
  return { events, after: after + events.length < rows.length ? after + events.length : null };
}
