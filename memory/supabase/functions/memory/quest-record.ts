// Clyde keeps the history in its ordinary quest progress notes. Only rows with a
// server-assigned record_no count. Pasting JSON in a comment cannot alter a check.
import { Refused } from "./core/write-rules.ts";
import { redactText } from "./core/redact.ts";

export const catalog = "2cb3854a1c0e";
const families = { A: 22, B: 4, C: 40, D: 30, E: 18, G: 34, L: 16, N: 14, P: 16, R: 12, S: 31, T: 20, U: 10, X: 9 };
const idsIn = (sizes: Record<string, number>) => Object.entries(sizes).flatMap(([letter, n]) =>
  Array.from({ length: n }, (_, i) => letter + String(i + 1).padStart(2, "0"))
);
export const ids = idsIn(families);
const familiesOf266 = { ...families, G: 33, L: 11, N: 10 };
const idsByCatalog = new Map([
  [catalog, ids],
  ["ef2c848b1b7a", idsIn(familiesOf266)],
  ["c0d7bd5fc610", idsIn({ ...familiesOf266, E: 11, X: 8 })],
]);
/** Events one quest's record may hold, since every read and write goes through all of them. One more may follow if it leaves the record ready. */
export const MAX_EVENTS = 500;
const fields = ["stage", "next", "risk", "decision", "idea", "evidence", "solo", "verify"] as const;
type Field = typeof fields[number];
export const ACTIVITIES = ["specify", "investigate", "design", "implement", "verify", "review", "reproduce", "rollout"] as const;
type Activity = typeof ACTIVITIES[number];
const CERTIFYING: readonly Activity[] = ["verify", "review"];
const CODE_FROZEN: readonly Activity[] = ["verify", "review", "reproduce"];
const RESOLVING = ["supported", "irrelevant", "skip"];
const OBSERVED = ["supported", "contradicted"];
type Change = {
  base: number; rev: string; source: string; from?: string; checks?: string[]; activity?: Activity; handoff?: Activity;
  repo?: string; paths?: string[]; changed?: string[];
} & Partial<Record<Field, string>>;
export type Marks = { run?: string; key?: string };
type Event = Change & Marks & { note: string; catalog: string };
export type Seat = { chat?: string; claim?: number; passed?: boolean };
export type Writer = Marks & Seat & { name: string };
type Turn = { activity: Activity; since: number; recheck: boolean; takenOver?: boolean; acted?: boolean; writer?: Writer; handedBy?: Writer };
type Round = { done: Activity[]; rechecked: boolean };
type Pin = { repo?: string; commit?: string; paths?: string[]; verify?: string };
type Proof = "solo" | "apart" | "unknown";
type Result = { result: string; version: number; proof: Proof; pin: Pin };
/** What an erase leaves where words were (REPLACEMENT in masks.ts, which needs a database to import). A secret masked on its way in reads
 * [redacted:kind], which is another string. */
export const ERASED = "[redacted]";
export type Progress = Seat & { version: number; author: string; body: string };
const placeholder = /^(?:todo|pending|n\/?a|none|skipped|[-?]*)[.!?]*$/i;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;
/** Whether an optional argument was sent. Some clients send null for the ones they leave out. */
export const given = (v: unknown) => v !== undefined && v !== null;
export const chosen = (v: unknown) => given(v) && v !== "";
type Fact = { version: number; source: string; text: string; rev: string; by: string };
type Evidence = Fact & { counts: boolean };

export const ACTIVITY_HELP = "Send activity: one agent does one. For code: activity implement, rev the full commit ID (with from the current rev, when one is set) and handoff verify. " +
  "Then another agent claims the quest and sends activity verify with its evidence and checks. If only one session can run, it sends activity verify with solo and the reason.";

const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const COMMIT_LIKE = /^[0-9a-f]{7,64}$|[0-9a-f]{40}/i;
const COMMIT_LABEL = /^(?:git|commit|sha)[-:]/i;
const RERUN = /\/run\d{1,3}$/;
const workOf = (rev: string) => rev.replace(RERUN, "");
function canonicalRevision(rev: string) {
  const work = workOf(rev), unlabelled = work.replace(COMMIT_LABEL, "");
  return COMMIT_LIKE.test(unlabelled) ? unlabelled.toLowerCase() + rev.slice(work.length) : rev;
}
const commitOf = (rev: string) => COMMIT.exec(workOf(rev))?.[1];
const canonicalName = (name: string) => name.trim().toLowerCase();
const provenApart = (a: Writer, b: Writer) => !!a.key && !!b.key && a.key !== b.key || !!a.chat && !!b.chat && a.chat !== b.chat;
function sameWork(before: string, after: string) {
  const [a, b] = [workOf(before), workOf(after)];
  return a === b || COMMIT_LIKE.test(a) && !commitOf(a) && !!commitOf(b)?.startsWith(a);
}
const sameWriter = (a: Writer | undefined, b: Writer) =>
  !!a && (canonicalName(a.name) === canonicalName(b.name) || !!a.run && a.run === b.run || !!a.chat && a.chat === b.chat);
const sameRun = (a: Writer | undefined, b: Writer) => sameWriter(a, b) && a!.claim === b.claim;
const canonicalPath = (path: string) => path.normalize("NFC").toLowerCase();
function overlaps(a: string, b: string) {
  const [x, y] = [canonicalPath(a), canonicalPath(b)];
  return x === y || x.startsWith(y + "/") || y.startsWith(x + "/");
}

function text(value: unknown, field: string, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new Refused(`Record needs one line of ${field} (1–${limit} characters).`);
  }
  return redactText(value.trim())[0];
}

function revision(value: unknown) {
  const rev = text(value, "revision", 80);
  if (!REVISION.test(rev)) throw new Refused("Use one revision identifier as rev: a full commit ID, or a label like draft-1.");
  return canonicalRevision(rev);
}

function activity(value: unknown, field: string): Activity {
  if (!ACTIVITIES.includes(value as Activity)) throw new Refused(`${field} is one of ${ACTIVITIES.join(", ")}.`);
  return value as Activity;
}

function repository(value: unknown) {
  const repo = text(value, "repo", 120);
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(repo)) throw new Refused("Name repo like owner/name, not by a folder on this computer.");
  return repo;
}

function filePaths(value: unknown, field: string) {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Refused(`Send ${field} as 1–100 file paths.`);
  return value.map((item) => {
    const path = text(item, field, 300);
    if (/[\\*?]/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Refused(`${field} takes plain paths from the top of the repository, like src/retry.ts.`);
    }
    return path;
  });
}

function requirePins(entry: Event) {
  const commit = commitOf(entry.rev);
  if ((entry.paths || entry.changed) && !(commit && entry.repo)) throw new Refused("paths and changed need repo and a full commit ID as rev.");
  if (entry.paths && !entry.verify) throw new Refused("paths need verify, a short way to check the claim again.");
  const observed = entry.evidence || [...marks(entry).values()].some((result) => OBSERVED.includes(result));
  if (commit && observed && !entry.paths) {
    throw new Refused("Evidence and supported or contradicted checks on a commit need repo, paths (the files they rest on) and verify (a short way to check again).");
  }
}

function marks({ catalog, checks = [] }: Pick<Event, "catalog" | "checks">, prior?: Map<string, unknown>) {
  const covered = new Map<string, string>(), ids = idsByCatalog.get(catalog);
  if (!ids) return covered;
  for (const line of checks) {
    const m = /^([A-Z](?:\d{2}(?:[-–][A-Z]\d{2})?)?)\s+(supported|contradicted|open|irrelevant|skip)\s+(.+)$/.exec(line);
    if (!m || placeholder.test(m[3].trim())) {
      throw new Refused("Give each check an ID, result and concrete evidence or skip reason, like B01 supported run 7.");
    }
    const [, target, result] = m;
    const [lo, hi] = target.split(/[-–]/);
    const family = lo.length === 1;
    if ((hi || family) && result !== "skip") throw new Refused("Only explicit skips can cover a range or family. Send the others one ID at a time.");
    if (hi && (lo[0] !== hi[0] || lo >= hi || !ids.includes(hi))) throw new Refused(`Invalid range ${target}. A range goes up within one family, like B01-B03.`);
    const keys = family ? ids.filter(k => k[0] === lo) : hi ? ids.slice(ids.indexOf(lo), ids.indexOf(hi) + 1) : [lo];
    if (!keys.length || (!family && !ids.includes(lo))) throw new Refused(`Unknown check ${target}. list_quests {record} names the ones still missing.`);
    for (const key of keys) {
      if (covered.has(key)) throw new Refused(`Duplicate check ${key} in one update. Send it once.`);
      if ((family || hi) && prior?.has(key)) throw new Refused(`${key} has a result. Amend it individually or use a narrower range.`);
      covered.set(key, result);
    }
  }
  return covered;
}

/** Fixed key order makes retries independent of a client's JSON property order. */
export function encodeRecord(raw: unknown, note: string, marked: Marks = {}, rows: Progress[] = []): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Refused("record must be an object, like {base, rev, source, activity}.");
  const obj = raw as Record<string, unknown>;
  const allowed = ["base", "rev", "from", "source", "checks", "activity", "handoff", "repo", "paths", "changed", ...fields];
  if (Object.keys(obj).some(k => !allowed.includes(k))) throw new Refused(`Unknown record field. Send only ${allowed.join(", ")}.`);
  if (typeof obj.base !== "number" || !Number.isSafeInteger(obj.base) || obj.base < 0) {
    throw new Refused("Give the current record version as base, starting at 0.");
  }
  const pinned = pinnedCatalog(rows.map(decode).findLast((event) => event !== null)), ids = idsByCatalog.get(pinned)!;
  const entry: Event = { catalog: pinned, base: obj.base, rev: revision(obj.rev), source: text(obj.source, "source", 120), note, ...marked };
  if (given(obj.from)) entry.from = revision(obj.from);
  for (const key of fields) {
    if (given(obj[key])) entry[key] = text(obj[key], key, key === "stage" ? 80 : 500);
  }
  if (entry.evidence && placeholder.test(entry.evidence)) throw new Refused("Give the observed result and evidence reference.");
  if (given(obj.checks)) {
    if (!Array.isArray(obj.checks) || !obj.checks.length || obj.checks.length > ids.length) throw new Refused("Send a nonempty array of check rows.");
    entry.checks = obj.checks.map(row => text(row, "check", 500));
    marks(entry);
  }
  if (chosen(obj.activity)) entry.activity = activity(obj.activity, "activity");
  if (chosen(obj.handoff)) entry.handoff = activity(obj.handoff, "handoff");
  if (given(obj.repo)) entry.repo = repository(obj.repo);
  if (given(obj.paths)) entry.paths = filePaths(obj.paths, "paths");
  if (given(obj.changed)) entry.changed = filePaths(obj.changed, "changed");
  if (entry.solo && placeholder.test(entry.solo)) throw new Refused("Say in solo why one session does this alone.");
  requirePins(entry);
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
    marks(e);
    if (typeof e?.rev === "string") e.rev = canonicalRevision(e.rev);
  } catch {
    return null;
  }
  const line = (v: unknown) => v === undefined || typeof v === "string";
  const lines = (v: unknown) => v === undefined || Array.isArray(v) && v.every((item) => typeof item === "string");
  const known = (v: unknown) => v === undefined || ACTIVITIES.includes(v as Activity);
  return e?.base === row.version - 1 && typeof e.rev === "string" && REVISION.test(e.rev) && typeof e.source === "string" &&
      typeof e.note === "string" && typeof e.catalog === "string" && line(e.from) && fields.every((k) => line(e[k])) &&
      [e.checks, e.paths, e.changed].every(lines) && [e.activity, e.handoff].every(known) && [e.repo, e.run, e.key].every(line)
    ? e : null;
}

const pinnedCatalog = (last?: Event | null) => last && idsByCatalog.has(last.catalog) ? last.catalog : catalog;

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
  let coverage = new Map<string, Result>();
  const facts: { idea?: Fact; decision?: Fact; evidence?: Evidence } = {};
  const coders: Writer[] = [], drafters: Writer[] = [], checkers: Writer[] = [], rounds = new Map<string, Round>();
  let settledAt = new Map<string, number>();
  let stage = "", next = "", risk = "", rev = "", unreadable = 0, last: Event | undefined;
  let turn: Turn | undefined, broughtBy: Writer | undefined, evidencePin: Pin = {}, evidenceProof: Proof = "unknown", certifies = false;
  let failed = false, reviewed = false, sentBack = false;
  const forget = () => {
    coverage = new Map();
    settledAt = new Map();
    delete facts.evidence;
  };
  const authorsNow = () => [...coders, ...(broughtBy ? [broughtBy] : [])];
  const wrote = (writer: Writer) => authorsNow().some((author) => sameWriter(author, writer));
  const round = () => rounds.get(workOf(rev)) ?? { done: [], rechecked: false };
  const contradicted = () => [...coverage.values()].some(({ result }) => result === "contradicted");
  const isRecheck = (doing: Activity) => doing === "verify" && (failed || round().done.includes("verify"));
  const endTurn = () => {
    if (!turn?.writer || !CERTIFYING.includes(turn.activity)) return;
    const { done, rechecked } = round();
    rounds.set(workOf(rev), { done: [...done, turn.activity], rechecked: rechecked || turn.recheck });
    reviewed ||= turn.activity === "review";
  };
  for (const [i, row] of rows.entries()) {
    if (row.version !== i + 1) throw new Refused("Missing quest record version. Post a new quest for the rest of the work with post_quest.");
    const event = decode(row);
    if (!event) {
      const writer: Writer = { name: row.author, ...marksOf(row), chat: row.chat };
      const wasChecking = !wrote(writer) && checkers.some((checker) => sameWriter(checker, writer)) && followsUp(row, rev);
      if (!onlyChecked(row) && !wasChecking) coders.push(writer);
      forget();
      unreadable++;
      rounds.delete(workOf(rev));
      failed = sentBack = false;
      turn = undefined;
      continue;
    }
    const writer: Writer = { name: row.author, run: event.run, key: event.key, chat: row.chat, claim: row.claim };
    const doing = event.activity ?? (sameWriter(turn?.writer, writer) ? turn!.activity : undefined);
    const newWork = !last || !sameWork(rev, event.rev), checksOnly = !!doing && CODE_FROZEN.includes(doing) && !event.solo;
    if (newWork || last?.catalog !== event.catalog) {
      if (last && newWork) {
        failed = contradicted() || sentBack || failed && !round().done.length;
        sentBack = false;
      }
      if (last?.catalog !== event.catalog) rounds.delete(workOf(rev));
      const kept = last?.catalog === event.catalog ? unaffected(coverage, event) : new Map();
      forget();
      coverage = kept;
      settledAt = new Map([...kept].filter(([, { result }]) => RESOLVING.includes(result)).map(([id, { version }]) => [id, version]));
    } else if (workOf(rev) !== workOf(event.rev)) {
      rounds.set(workOf(event.rev), round());
    }
    if (newWork && !checksOnly) broughtBy = writer;
    if (newWork && !checksOnly && !commitOf(event.rev)) drafters.push(writer);
    if (doing === "implement" || newWork && (!doing || !!last && !!commitOf(event.rev))) coders.push(writer);
    if (doing && turn?.activity !== doing) {
      endTurn();
      rev = event.rev;
      turn = { activity: doing, since: row.version, recheck: isRecheck(doing), writer };
    } else if (doing && !sameRun(turn!.writer, writer)) {
      const acted = CERTIFYING.includes(doing) && !!turn!.acted, recheck = turn!.recheck || acted && contradicted();
      turn = { activity: doing, since: row.version, recheck, takenOver: turn!.takenOver || acted, writer };
    }
    if (turn?.writer && CODE_FROZEN.includes(turn.activity)) checkers.push(writer);
    if (turn && (event.evidence || event.checks || event.decision || event.idea)) turn.acted = true;
    certifies = !!event.solo || !!doing && CERTIFYING.includes(doing) && !wrote(writer);
    last = event;
    rev = event.rev;
    stage = event.stage ?? stage;
    next = event.next ?? next;
    risk = event.risk ?? risk;
    const authors = authorsNow(), draftedBySame = !commitOf(rev) && drafters.some((drafter) => sameWriter(drafter, writer) || !provenApart(drafter, writer));
    const proof: Proof = event.solo ? "solo" : authors.length && !unreadable && !draftedBySame && authors.every((author) => provenApart(author, writer)) ? "apart" : "unknown";
    const pin: Pin = event.paths ? { repo: event.repo, commit: commitOf(rev), paths: event.paths, verify: event.verify } : {};
    const fact = (value: string): Fact => ({ version: row.version, rev, source: event.source, text: value, by: row.author });
    for (const key of ["idea", "decision"] as const) if (event[key]) facts[key] = fact(event[key]);
    if (event.evidence && (certifies || !facts.evidence?.counts)) {
      facts.evidence = { ...fact(event.evidence), counts: certifies };
      evidencePin = pin;
      evidenceProof = proof;
    }
    for (const [id, result] of marks(event)) {
      if (certifies || !RESOLVING.includes(result)) {
        coverage.set(id, { result, version: row.version, proof, pin });
        if (RESOLVING.includes(result) && !settledAt.has(id)) settledAt.set(id, row.version);
      }
    }
    if (event.handoff) {
      sentBack ||= event.handoff === "implement" && !!turn && CERTIFYING.includes(turn.activity);
      endTurn();
      turn = { activity: event.handoff, since: row.version, recheck: isRecheck(event.handoff), handedBy: writer };
    }
  }
  const pinned = pinnedCatalog(last), ids = idsByCatalog.get(pinned)!;
  const settled = [...coverage.values()].filter(({ result }) => RESOLVING.includes(result)).map(({ proof }) => proof);
  const proofs = facts.evidence?.counts ? [evidenceProof, ...settled] : settled;
  const independence = proofs.includes("solo") ? "unverified" : !facts.evidence?.counts ? "none yet" : proofs.includes("unknown") ? "not proven" : "separate agent";
  const earlierDrafters = commitOf(rev) ? [] : [...new Set(drafters.filter((drafter) => !wrote(drafter)).map((drafter) => drafter.name))];
  const authors = [...new Set([...authorsNow().map((author) => author.name), ...earlierDrafters])];
  const ready = !!facts.evidence?.counts && ids.every((id) => RESOLVING.includes(coverage.get(id)?.result ?? ""));
  const failedSince = (since: number) => [...coverage.values()].some(({ result, version }) => result === "contradicted" && version >= since);
  const passClosed = !!turn?.writer && !!turn.acted && CERTIFYING.includes(turn.activity) &&
    (ready || turn.activity === "review" || turn.recheck && failedSince(turn.since));
  const roundSpent = (doing: Activity) => {
    if (!CERTIFYING.includes(doing)) return "";
    const { done, rechecked } = round();
    const leftOpen = passClosed && turn!.activity === "review";
    if (doing === "review" && failed && reviewed) return "The review ran before this repair, and verify rechecks only what is open.";
    if (!done.includes(doing) || doing === "verify" && !rechecked && (contradicted() || leftOpen)) return "";
    return `This revision had its one ${doing}${rechecked ? " and its one recheck" : ""}.`;
  };
  return { catalog: pinned, ids, coverage, facts, stage, next, risk, rev, unreadable, last, turn, wrote, authors, earlierDrafters, certifies, independence, evidencePin, roundSpent, ready, passClosed, settledAt };
}

const MARK = /[{,]"(run|key)":"([0-9a-f]{12})"/g;
export function marksOf(row: Progress): Marks {
  return Object.fromEntries([...row.body.matchAll(MARK)].map(([, name, value]) => [name, value]));
}

function onlyChecked({ body }: Progress) {
  return /[{,]"activity":"(?:verify|review|reproduce)"/.test(body) && !/[{,]"solo":"/.test(body);
}

function followsUp({ body }: Progress, rev: string) {
  try {
    const event = JSON.parse(body);
    return typeof event.rev === "string" && canonicalRevision(event.rev) === rev && event.activity === undefined && event.solo === undefined;
  } catch {
    return false;
  }
}

function unaffected(coverage: Map<string, Result>, event: Event) {
  const { changed, repo } = event;
  if (!changed) return new Map<string, Result>();
  return new Map([...coverage].filter(([, { result, pin }]) =>
    result !== "skip" && result !== "irrelevant" && pin.paths && pin.repo === repo && pin.commit !== commitOf(event.rev) &&
    !pin.paths.some((path) => changed.some((other) => overlaps(path, other)))
  ));
}

function claimsOf({ ids, coverage, facts, evidencePin }: ReturnType<typeof replay>) {
  const byEvent = new Map<string, { result: string; pin: Pin; ids: string[] }>();
  for (const id of ids) {
    const found = coverage.get(id);
    if (!found || !OBSERVED.includes(found.result)) continue;
    const key = `${found.version} ${found.result}`;
    byEvent.set(key, { ...found, ids: [...(byEvent.get(key)?.ids ?? []), id] });
  }
  return [
    ...(facts.evidence ? [{ claim: facts.evidence.text, ...evidencePin }] : []),
    ...[...byEvent.values()].map(({ result, pin, ids }) => ({ claim: `${ranges(ids)} ${result}`, ...pin })),
  ];
}

export function checkpoint(rows: Progress[]) {
  const state = replay(rows);
  const { catalog, ids, coverage, facts, stage, next, risk, rev, unreadable, last, turn, authors, earlierDrafters, independence, ready } = state;
  const pending = (result?: string) => ranges(ids.filter(key => coverage.get(key)?.result === result));
  const missing = pending(), open = pending("open"), contradicted = pending("contradicted");
  const claims = claimsOf(state);
  return {
    version: rows.length, rev, stage, next, risk, catalog, source: last?.source, last: last?.note.slice(0, 240), ...facts,
    assignment: turn && { activity: turn.activity, state: turn.writer ? "active" : "waiting", by: turn.writer?.name, since: turn.since, ...(turn.recheck ? { recheck: true } : {}) },
    needs: rows.length && !turn ? ACTIVITY_HELP : undefined,
    ...(authors.length ? { authors } : {}),
    ...(earlierDrafters.length ? { earlierDrafters } : {}),
    ...(claims.length ? { claims } : {}),
    ...(unreadable ? { unreadable } : {}),
    coverage: { total: ids.length, accounted: coverage.size, missing, open, contradicted },
    independence,
    // This is accounting, never a judgment that work is correct or approved.
    readyForReview: ready,
  };
}

type State = ReturnType<typeof replay>;
const PASS_ON = 'pass the quest on with abandon_quest {id, reason, for: "<agent>"}';
const ALONE = 'solo: "<why no other agent can>"';

function repairOf({ rev }: State) {
  return commitOf(rev)
    ? { by: "implement", brings: "a new commit", call: `activity "implement" with a new full commit ID as rev and from: "${rev}"` }
    : { by: "design", brings: "a new label", call: `activity "design" with a new label as rev and from: "${rev}", or activity "implement" with a full commit ID as rev and the same from if the work is now code` };
}

function callFor({ rev, wrote }: State, writer: Writer, doing: Activity, alone = false) {
  const commit = doing === "implement" && !commitOf(rev) ? ` with a full commit ID as rev and from: "${rev}"` : "";
  return `activity "${doing}"${commit}${alone || CERTIFYING.includes(doing) && wrote(writer) ? ` and ${ALONE}` : ""}`;
}

function wayOn(state: State, writer: Writer): string {
  const { turn, rev, ready, passClosed, roundSpent } = state;
  if (!turn) return ACTIVITY_HELP;
  if (ready) return "Claim the quest without activity and complete it with complete_quest.";
  const take = (doing: Activity, alone = false) => callFor(state, writer, doing, alone);
  const repair = repairOf(state);
  if (passClosed && !sameRun(turn.writer, writer)) {
    const settle = turn.activity === "review" && !roundSpent("verify") ? `${take("verify")} to settle what is open, or ` : "";
    return `Send ${settle}${repair.call}.`;
  }
  if (sameWriter(turn.writer, writer)) return `Go on with ${take(turn.activity)}, or send handoff with the next activity and ${PASS_ON}.`;
  const alone = !turn.writer && sameWriter(turn.handedBy, writer);
  const label = turn.activity === "implement" && !commitOf(rev) ? `, or activity "design" with a new label as rev and from: "${rev}"${alone ? ` and ${ALONE}` : ""}` : "";
  if (turn.writer) return `Take it over with ${take(turn.activity)}${label}, or ${PASS_ON}.`;
  return `Send ${take(turn.activity, alone)}${label}, or ${PASS_ON}.`;
}

function requireRound(state: State, writer: Writer, doing: Activity) {
  const spent = state.roundSpent(doing);
  if (!spent) return;
  const passedOn = !!state.turn?.writer && !!writer.passed && !sameWriter(state.turn.writer, writer);
  throw new Refused(`${spent} ${passedOn && !state.passClosed ? `Send ${repairOf(state).call}.` : wayOn(state, writer)}`);
}

function requireRoundLeft(during: State, after: State, handoff: Activity) {
  const spent = after.roundSpent(handoff), { turn, ready } = during, repair = repairOf(during);
  if (!spent || ready) return;
  if (handoff === "review" && !after.roundSpent("verify")) throw new Refused(`${spent} Send handoff: "verify".`);
  throw new Refused(`${spent} ` + (turn && CERTIFYING.includes(turn.activity)
    ? `Settle what is still open in this run and complete the quest, or send handoff: "${repair.by}", which brings ${repair.brings}.`
    : turn?.activity === repair.by
    ? `A repair brings ${repair.brings}: send it as rev with from: "${during.rev}", and then handoff: "verify".`
    : `Send handoff: "${repair.by}", which brings ${repair.brings}.`));
}

function requireNext(state: State, writer: Writer, doing: Activity) {
  const { turn, ready, rev, roundSpent } = state, { activity: finished, writer: by } = turn!;
  if (ready) {
    if (CERTIFYING.includes(doing)) throw new Refused(`${by!.name} finished ${finished} on this revision, and nothing is left to check. ${wayOn(state, writer)}`);
    return;
  }
  if (doing === "implement" || doing === "design" && !commitOf(rev)) return;
  if (doing === "verify" && finished === "review" && !roundSpent(doing)) return;
  throw new Refused(`${finished === "review" ? `${by!.name} already reviewed this revision, and it gets one review.`
    : "This revision had its one verify and its one recheck, and a check still fails."} ${wayOn(state, writer)}`);
}

function requireTurn(state: State, writer: Writer, doing: Activity, solo = false, newWork = false) {
  const { turn, wrote, passClosed, rev } = state;
  const closed = passClosed && !sameRun(turn!.writer, writer);
  if (closed) requireNext(state, writer, doing);
  if (solo && (!turn || sameWriter(turn.writer ?? turn.handedBy, writer))) {
    if (!closed && turn?.activity !== doing && !newWork) requireRound(state, writer, doing);
    return;
  }
  const passedOn = !!turn?.writer && !!writer.passed && !sameWriter(turn.writer, writer);
  const repairsLabel = doing === "design" && turn?.activity === "implement" && !commitOf(rev);
  if (!closed && passedOn && turn!.activity !== doing) requireRound(state, writer, doing);
  else if (!closed && turn && turn.activity !== doing && !repairsLabel) {
    throw new Refused((!turn.writer ? `This record waits for ${turn.activity}, handed on by ${turn.handedBy?.name}. ${doing} would repeat or skip work.`
      : sameWriter(turn.writer, writer) ? `This agent does ${turn.activity} here, and one agent does one activity.`
      : `${turn.writer.name} left ${turn.activity} unfinished at version ${turn.since}.`) + ` ${wayOn(state, writer)}` +
      (sameWriter(turn.writer ?? turn.handedBy, writer) && !state.roundSpent(doing) ? ` Alone, send ${callFor(state, writer, doing, true)}.` : ""));
  }
  if (sameWriter(turn?.writer, writer)) return;
  if (sameWriter(turn?.handedBy, writer)) throw new Refused(`${turn!.handedBy!.name} handed ${turn!.activity} on, so another agent takes it. ${wayOn(state, writer)}`);
  if (!solo && CERTIFYING.includes(doing) && wrote(writer)) throw new Refused(selfCertified(writer, doing));
}

const selfCertified = (writer: Writer, doing: Activity) =>
  `${writer.name} wrote or brought in this revision, so another agent verifies it. To let one, ${PASS_ON}. If no other session can, send activity "${doing}" and ${ALONE}, and the record says independence is unverified.`;

export function requireAssignable(rows: Progress[], writer: Writer, wanted: unknown) {
  const doing = activity(wanted, "activity");
  if (!rows.length) return;
  try {
    requireTurn(replay(rows), writer, doing);
  } catch (err) {
    if (!(err instanceof Refused) || err.message.includes("without activity")) throw err;
    throw new Refused(`${err.message} To send an update, claim the quest without activity first.`);
  }
}

export const nextStep = (rows: Progress[], writer: Writer) => wayOn(replay(rows), writer);

function draftInstead(state: State, writer: Writer) {
  if (state.last && commitOf(state.rev)) return "";
  const alone = [false, true].find((solo) => {
    try {
      requireTurn(state, writer, "design", solo, true);
      return true;
    } catch {
      return false;
    }
  });
  if (alone === undefined) return "";
  return ` For work without code, send activity "design" with a new label as rev${state.last ? ` and from: "${state.last.rev}"` : ""}${alone ? ` and ${ALONE}` : ""}.`;
}

function requireAllowed(before: State, entry: Event, writer: Writer) {
  const doing = entry.activity ?? (sameWriter(before.turn?.writer, writer) ? before.turn!.activity : undefined);
  const newWork = !!before.last && !sameWork(before.rev, entry.rev);
  if ((!before.last || newWork) && COMMIT_LIKE.test(workOf(entry.rev)) && !commitOf(entry.rev)) throw new Refused("Use the full commit ID as rev, with nothing added but /run2, or for work without code a label like draft-1.");
  if (!doing) {
    if (before.turn) throw new Refused(ACTIVITY_HELP);
    return;
  }
  requireTurn(before, writer, doing, !!entry.solo, newWork);
  if (doing === "implement" && !commitOf(entry.rev)) {
    throw new Refused(`implement needs the full commit ID as rev${before.last ? `, with from: "${before.last.rev}"` : ". Start from the base commit"}.${draftInstead(before, writer)}`);
  }
  if (newWork && !entry.solo && CODE_FROZEN.includes(doing)) {
    throw new Refused(`${doing} leaves the work as it is. To look at a check again, mark it open. For a repair, send handoff: "${repairOf(before).by}".`);
  }
  if (entry.changed && !(newWork && commitOf(before.rev))) throw new Refused("changed lists the files that differ between two commits, so it goes with a new one. Send this again without changed.");
}

function withoutMarks(body: string) {
  try {
    return JSON.stringify({ ...JSON.parse(body), run: undefined, key: undefined });
  } catch {
    return body;
  }
}

/** Caller holds the quest row lock. A lost acknowledgement can be retried even after newer events. */
export function appendRecord(rows: Progress[], body: string, author: string, seat: Seat = {}) {
  const entry = JSON.parse(body) as Event;
  const writer: Writer = { name: author, run: entry.run, key: entry.key, ...seat };
  const existing = rows[entry.base];
  if (existing?.author === author && withoutMarks(existing.body) === withoutMarks(body)) {
    return { duplicate: true, saved: existing.version, now: checkpoint(rows) };
  }
  if (entry.base !== rows.length) throw new Refused(`Stale record. Current version is ${rows.length}. Read list_quests with record before retrying.`);
  // The last event that can be read. When a later one can't, what it said is unknown, so the work goes on under a fresh revision.
  const events = rows.map(decode), last = events.findLast((e) => e !== null);
  if (!last && !(entry.stage && entry.risk && entry.next)) throw new Refused("Start with stage, risk and next.");
  const changed = last && (last.rev !== entry.rev || last.catalog !== entry.catalog || !events.at(-1));
  if (changed ? entry.from !== last.rev || last.rev === entry.rev : entry.from !== undefined) {
    throw new Refused("For a changed revision or checklist, or after an event that can't be read, send from equal to the current revision and a new rev. " +
      (changed ? `Here from is "${last.rev}".` : "Here rev is the current one, so leave from out."));
  }
  if (changed && events.some((e) => e?.rev === entry.rev)) throw new Refused(`Use a fresh revision identifier. "${entry.rev}" was used before, so send a new label, or add /run2 or the next number to a commit ID.`);
  const before = replay(rows);
  requireAllowed(before, entry, writer);
  // A skip of a whole family or range never covers a result that is there. A new revision starts with none.
  const results = marks(entry, before.last && sameWork(before.rev, entry.rev) ? before.coverage : undefined);
  const saved = rows.length + 1;
  const after = [...rows, { version: saved, author, body, ...seat }];
  const resolves = [...results].filter(([, result]) => RESOLVING.includes(result)).map(([id]) => id);
  const during = replay([...rows, { version: saved, author, body: JSON.stringify({ ...entry, handoff: undefined }), ...seat }]);
  const { certifies, turn } = during;
  if (!turn && resolves.length) throw new Refused(ACTIVITY_HELP);
  if (!certifies && resolves.length) {
    const doing = entry.activity ?? before.turn?.activity ?? "implement";
    throw new Refused(CERTIFYING.includes(doing) ? selfCertified(writer, doing)
      : "Only verify or review resolves a check. Mark it open or contradicted, and send handoff: \"verify\".");
  }
  const sameRevision = sameWork(before.rev, entry.rev);
  const settledBefore = (id: string) => sameRevision && !!turn && (before.settledAt.get(id) ?? Infinity) < turn.since;
  const isSettled = (id: string) => RESOLVING.includes(before.coverage.get(id)?.result ?? "");
  const failedBefore = (id: string) => !isSettled(id) && (before.coverage.get(id)?.version ?? Infinity) < turn!.since;
  const kept = (id: string) => settledBefore(id) && (turn!.takenOver ? !failedBefore(id) : turn!.recheck && isSettled(id));
  const settled = resolves.filter(kept);
  if (settled.length) throw new Refused(`This run covers only what is still open. ${ranges(settled)} already has a result, so leave it out.`);
  const reopened = turn?.takenOver ? [...results].filter(([id, result]) => result === "open" && kept(id)).map(([id]) => id) : [];
  if (reopened.length) throw new Refused(`${ranges(reopened)} already has a result. Mark it contradicted with what you saw, or leave it.`);
  const now = checkpoint(after);
  if (now.readyForReview && entry.handoff && CERTIFYING.includes(entry.handoff)) {
    throw new Refused("Nothing is left to check, so another review round isn't handed on. Complete the quest with complete_quest.");
  }
  if (entry.handoff) requireRoundLeft(during, replay(after), entry.handoff);
  if (saved > MAX_EVENTS + 1 || saved > MAX_EVENTS && !now.readyForReview) {
    throw new Refused(`This record is full at ${MAX_EVENTS} events. ` + (saved > MAX_EVENTS + 1 ? "Post a new quest for the rest of the work with post_quest."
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
