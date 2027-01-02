// What the MCP tools and hook endpoints do, independent of transport, so tests can call it directly.
import { sessionSet, unitOf } from "./allocation.ts";
import { tallied } from "./budget.ts";
import { fileLimits, takeDownload } from "./billing/limits.ts";
import { memoryFull, sizeText, storageFull, textOnly, tooBig } from "./billing/files.ts";
import { fileLines, heldByMessages, type Mailboxes, JUDGED_CHARS, MAX_MESSAGE_CHARS, MAX_MESSAGE_FILES, NAME_CHARS, withFiles } from "./message-files.ts";
import { bindingCandidateAgents, parseSlot, resolveSlotBinding, uniqueStrings } from "./core/binding.ts";
import { attempt, later, type Row, type Sql, sql } from "./db.ts";
import { canTakeOn, type Giver, type HandedItem, handOver, recipient as recipientOf, type Recipient } from "./handoff.ts";
import { sha256 } from "./embed.ts";
import { type Clocked, clocked, features, finalScore, relevanceOf } from "./features.ts";
import { runShadows } from "./shadow.ts";
import { type Params, type ParamSet, paramSet } from "./params.ts";
import { ARMS, fetchEntries, type Frontier, pack, type Ranked, redact as redactPrivate, renderEntry } from "./search.ts";
import { closingLine, deepPool, DEPTHS, nextPage, NOTHING_MORE, PAGE_HEAD } from "./deep.ts";
import { getColdEntry } from "./archive.ts";
import * as store from "./blobs.ts";
import { agentFiles, maskedCopies } from "./masks.ts";
import { artifacts, covers, FileWrite, MEDIA_TYPE_RE, noBlob, policyOf, readyFiles, Refused, SCOPE_RE } from "./write.ts";
import { redact, redactText } from "./redact.ts";
import { screen } from "./judge.ts";
import { drawSplit, judgeSplit, type Split, underVersion } from "./judge-split.ts";
import { config } from "./config.ts";
import { BAD_VERDICT, checkFeedback, feedbackFooter, REMIND_MAX, reminderLine, VERDICTS, verifyCardVoteReceipt } from "./feedback.ts";
import { renderTrialItem, TRIAL_CHANCES } from "./trial.ts";
import { provenanceLines, type Viewer } from "./provenance.ts";
import { stage, staged } from "./stages.ts";
import { classifyPromptShift } from "./nudge.ts";
import { planWake, queueWake, type WakePlan, type WakeSender } from "./wake.ts";
import {
  accessDeniedReason,
  AGENT_CONTEXTS,
  type AgentScope,
  andMessageReadersSql,
  canReadEntry,
  CATEGORY_RE,
  ENTRY_CONTEXTS,
  type EntryFilter,
  entryReadable,
  hasFilter,
  messageAgentMatches,
  normalizeProjectSlug,
  questReadable,
  TRANSFERABILITIES,
} from "./permissions.ts";

const RID = /retrieval ([0-9a-f-]{36})/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_MAX = 100_000;

/** The arm's ranking with dormant entries dropped and every candidate given its final score under the set's score form
 * (features.ts finalScore): by default score × (tiltBase + (1 - tiltBase) × confidence), which tilts the ranking without
 * overriding it. Also the confidences the tilt read, the chances each entry has left, each candidate's relevance, and its
 * temperature and age as of the clock reading `asOf` (the clock now when null). When the feature query fails, the ranking
 * goes on without temperature and age, and `failed` says so. */
async function tilt(db: Sql, ranked: Ranked[], p: Params, asOf: number | null) {
  const ids = ranked.slice(0, p.tiltWindow).map(([id]) => id);
  const found = ids.length ? await db`select id, confidence, chances_left from memory.entry where id = any(${ids}::text[])` : [];
  const conf = new Map(found.map((r) => [r.id as string, r.confidence as number]));
  const chances = new Map(found.map((r) => [r.id as string, r.chances_left as number]));
  const rel = relevanceOf(ranked);
  let clock: Clocked, failed: string | null = null;
  try {
    // In a savepoint, so a failing feature query leaves the request's transaction usable (R49).
    clock = await attempt((sp) => clocked(sp, ranked.map(([id]) => id), asOf, p));
  } catch (e) {
    failed = `features-failed: ${(e as Error).name}`;
    clock = { cNow: 0, temperature: new Map(), age: new Map() };
  }
  const tilted = ranked
    .filter(([id]) => (conf.get(id) ?? 1) >= p.dormant)
    .map(([id, score, line]): Ranked => [id, finalScore({
      armScore: score, relevance: rel.get(id)!, confidence: conf.get(id) ?? null,
      temperature: clock.temperature.get(id) ?? null, age: clock.age.get(id) ?? null,
    }, p), line])
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { tilted, conf, chances, relevance: rel, clock: failed ? null : clock, cNow: failed ? asOf : clock.cNow, failed };
}

/** The judge rankAndPack asks: the probability each item is relevant, in order. A shadow passes one that reads a cache. */
export type Judge = (request: string, items: { id: string; text: string }[]) => Promise<number[]>;

/** What the filter shows the judge for one candidate. Private and confidential entries go by title alone, since their
 * bodies never reach a third-party model. */
function itemText(line: string | null, row: Row | undefined) {
  if (line !== null) return line;
  const r = redactPrivate(row!);
  return `${r.title}. ${r.sensitivity === "normal" ? r.body : ""}`.trim();
}

/** One parameter set's ranking and the packet recall delivers from it. Writes nothing, so the console can preview a set.
 * Every run's entries are candidates. With a scope like run:abc, that run's rank first.
 *
 * Every arm's candidates pass the same relevance filter before packing, so the arms stay comparable. The judge reads the
 * top filterK and drops what it calls irrelevant. When it drops them all, recall says nothing matches rather than
 * serving noise. When it can't answer, the ranking goes out unfiltered and `degraded` says so.
 *
 * With `lane` and a set whose trialItems is above 0, entries that still have chances left leave the main list. The best
 * trialItems of them that the judge rates at or above trialFloor come back in `trial`, ranked by the same arm, for recall
 * to spend a chance on. Previews and the eval pass no lane, so they spend nothing and rank every entry in one list.
 *
 * `split` 2 asks the judge in two parallel calls (R88). `judgeItems` is how many items it was asked about, and `judgePassed` how
 * many reached filterThreshold, null when it didn't answer. */
export async function rankAndPack(
  db: Sql,
  set: ParamSet,
  query: string,
  task = "",
  scope: string | null = null,
  filter = true,
  lane = false,
  viewer: Viewer = null,
  opts: { asOf?: number | null; judge?: Judge; split?: Split; agentScope?: AgentScope; entryFilter?: EntryFilter } = {},
) {
  const p = set.params;
  const agentScope = opts.agentScope ?? null;
  const entryFilter = opts.entryFilter;
  const request = task ? `${task}\n${query}`.trim() : query;
  const [armRanked, armDegraded, trace, frontier] = await ARMS[set.arm](db, request, scope || null, p, agentScope, entryFilter, query);
  const { tilted: ranked, conf: confidence, chances, relevance: rel, clock, cNow, failed } = await stage("features", () => tilt(db, armRanked, p, opts.asOf ?? null));
  const split = lane && (p.trialItems ?? 0) > 0 && set.arm !== "index";
  const onTrial = ([id]: Ranked) => split && (chances.get(id) ?? 0) > 0;
  const settled = ranked.filter((r) => !onTrial(r)), waiting = ranked.filter(onTrial);
  const lines = ranked.every(([, , line]) => line !== null);
  const window = (list: Ranked[]) => list.slice(0, p.rowWindow).map(([id]) => id);
  const fetched = lines ? {} : await stage("entries", () => fetchEntries(db, [...window(settled), ...window(waiting)], agentScope));
  const rows: Record<string, Row> = {};
  for (const [id, row] of Object.entries(fetched)) {
    if (canReadEntry(agentScope, row, entryFilter)) rows[id] = row;
  }
  let candidates = settled, rejected: string[] = [], filterDegraded: string | null = null, trial: string[] = [];
  let judgeVersion: string | undefined, judgeItems = 0, judgePassed: number | null = null;
  const judged = new Map<string, number>(), judgments: { id: string; text: string; p: number; version?: string }[] = [];
  if (filter && ranked.length) {
    const loaded = ([id, , line]: Ranked) => line !== null || id in rows;
    const top = settled.filter(loaded).slice(0, p.filterK), trialTop = waiting.filter(loaded).slice(0, p.filterK);
    try {
      const items = [...top, ...trialTop].map(([id, , line]) => ({ id, text: itemText(line, rows[id]) }));
      judgeItems = items.length;
      let odds: number[], versions: string[] = [];
      if (opts.judge) {
        odds = await opts.judge(request, items);
      } else {
        const res = await stage("judge", () => judgeSplit(request, items.map((i) => i.text), opts.split ?? 1));
        ({ scores: odds, judgeVersion, versions } = res);
      }
      items.forEach((it, i) => {
        judged.set(it.id, odds[i]);
        judgments.push({ ...it, p: odds[i], version: versions[i] });
      });
      judgePassed = odds.filter((o) => o >= p.filterThreshold).length;
      candidates = top.filter(([id]) => judged.get(id)! >= p.filterThreshold);
      rejected = top.filter(([id]) => judged.get(id)! < p.filterThreshold).map(([id]) => id);
      trial = trialTop.filter(([id]) => judged.get(id)! >= (p.trialFloor ?? p.filterThreshold)).slice(0, p.trialItems).map(([id]) => id);
    } catch (e) {
      filterDegraded = `filter-failed: ${(e as Error).name}`;
    }
  }
  // R41: each item says where it came from. Nothing is filtered by it. An index line is its own item, so the line goes on its end.
  const tagged = await stage("provenance", () => provenanceLines(db, [...candidates.map(([id]) => id), ...trial], viewer));
  for (const [id, line] of tagged) if (id in rows) rows[id] = { ...rows[id], provenance: line };
  candidates = candidates.map(([id, score, line]): Ranked => line !== null && tagged.has(id) ? [id, score, `${line} · ${tagged.get(id)}`] : [id, score, line]);
  const [delivered, chunks] = pack(candidates, rows, p);
  const degraded = [armDegraded, filterDegraded, failed].filter(Boolean).join("; ") || null;
  // When the judge rejected every candidate (and nothing waits on trial), the best few it rejected go out as index lines
  // under a line that says they are below the bar, rather than "Nothing in memory matches". Its judgments are already made,
  // so this asks no judge. They are not delivered: the retrieval logs them as context.weak.
  const weak = !delivered.length && !trial.length ? rejected.slice(0, WEAK_MAX) : [];
  const weakLines = weak.map((id) => {
    const [, , line] = ranked.find(([r]) => r === id) ?? [id, 0, null];
    return line ?? `- \`${id}\` ${redactPrivate(rows[id]).title}`;
  });
  return {
    ranked, degraded, delivered, chunks, lines, rejected, trial, rows, frontier, cNow, judgments, judgeVersion, judgeItems, judgePassed, weak, weakLines,
    features: features(ranked, trace, confidence, judged, rel, clock),
  };
}

/** The line a degraded recall leads with, so the caller knows the results are weaker than usual. */
function degradedLine(degraded: string) {
  const how = [degraded.includes("embed-failed") && "keyword-only", degraded.includes("filter-failed") && "unfiltered"];
  return `Degraded: ${degraded}; results are ${how.filter(Boolean).join(" and ") || "partial"}.`;
}

/** How many rejected candidates an otherwise empty packet shows as weak matches (R29, 2026-12-19). */
export const WEAK_MAX = 3;
export const WEAK_HEAD = "Weak matches (below the relevance bar). Open any with get_entry(id).";
/** What an empty packet says. It names no one: the agent decides by best practice when memory has nothing (R83). */
export const EMPTY_PACKET =
  "Nothing in memory matches. Call recall_more with this retrieval id to dig deeper, or decide by common best practice and remember the decision.";

/** What the agent reads under the retrieval id. The console's preview shows the same text. Entries on trial come last, under
 * a line that is exactly "On trial". A packet the judge emptied shows its weak matches instead of nothing. */
export function packetText(chunks: string[], lines: boolean, degraded: string | null = null, trial: string[] = [], weak: string[] = []) {
  const head = degraded ? degradedLine(degraded) + "\n\n" : "";
  if (!chunks.length && !trial.length) {
    return head + (weak.length ? WEAK_HEAD + "\n" + weak.join("\n") : EMPTY_PACKET);
  }
  const main = !chunks.length ? "" : lines ? "Index lines that match. Open any with get_entry(id).\n" + chunks.join("\n") : chunks.join("\n\n");
  if (!trial.length) return head + main;
  return head + (main ? main + "\n\n" : "") + "On trial\n" + trial.join("\n\n");
}

/** Search memory. Every run's entries are candidates. With a scope like run:abc, that run's rank first.
 *
 * An MCP recall without a scope also serves the trial lane of a set that has one: entries with chances left come under "On
 * trial", and each one shown spends a chance. The spend, the packet and the retrieval row are one transaction, so a recall that
 * fails spends nothing, and an entry whose last chance a concurrent recall took is dropped from this packet. A scoped recall
 * serves its run's notes in the main list, and an HTTP recall (clyde-flow) has no way to give feedback or see a trial list.
 *
 * With depth "deep" (R29), the packet is followed by the page recall_more would give next, and the one row logs both.
 *
 * Without `keepWords` the search is the same, but the query and task are never written: the row has "" and null for them, and
 * context.words says why. No shadow ranks it either, since a shadow asks the judge again and caches answers by the request's hash. */
function cleanFilter(raw?: EntryFilter): EntryFilter | undefined {
  if (!raw) return undefined;
  const out: EntryFilter = {};
  if (raw.category !== undefined && raw.category !== null && raw.category !== "") {
    const cat = String(raw.category).trim().toLowerCase();
    if (!CATEGORY_RE.test(cat)) throw new Refused("category must be 1 to 40 lowercase letters, digits or dashes.");
    out.category = cat;
  }
  if (raw.context !== undefined && raw.context !== null && raw.context !== "") {
    const ctx = String(raw.context).trim().toLowerCase();
    if (ctx !== "all" && ctx !== "both" && !(ENTRY_CONTEXTS as readonly string[]).includes(ctx)) {
      throw new Refused("context must be general, work, home, hobby, personal or all.");
    }
    out.context = ctx === "both" ? "all" : ctx;
  }
  if (raw.project !== undefined && raw.project !== null && raw.project !== "") {
    const proj = normalizeProjectSlug(raw.project);
    if (!proj) throw new Refused("project must be a valid project slug like clyde or owner/repo.");
    out.project = proj;
  }
  if (raw.transferability !== undefined && raw.transferability !== null && raw.transferability !== "") {
    const tr = String(raw.transferability).trim().toLowerCase();
    if (!(TRANSFERABILITIES as readonly string[]).includes(tr)) {
      throw new Refused("transferability must be general, context, project or computer.");
    }
    out.transferability = tr;
  }
  return hasFilter(out) ? out : undefined;
}

export function recall(session: string, query: string, task = "", client: string | null = null,
  scope: string | null = null, principal = "anyone", agent: string = agentName(client), depth: unknown = "packet",
  agentScope: AgentScope = null, entryFilter?: EntryFilter, keepWords = true) {
  // The retrieval row logs what the recall spent at OpenAI and which unit it was, for the guardrails (R34), and where its time
  // went (R87).
  return tallied((spent) => staged((times) => recallOnce(spent, times, session, query, task, client, scope, principal, agent, depth, agentScope, entryFilter, keepWords)));
}

/** context.words of a recall whose query and task weren't saved. */
const UNSAVED = "unsaved";
/** How the last page of such a recall ends. recall_more finds dormant and replaced notes by the recall's words, and it has none. */
export const UNSAVED_END =
  "Nothing more from that recall. Its words weren't saved, so dormant and replaced notes weren't searched. To see them, call recall again with depth \"deep\".";

// How cold this isolate is (R87): when it loaded, and whether it has finished a recall, which leaves its caches and connections open.
const loaded = performance.now();
let warm = false;

async function recallOnce(spent: { tokens: number }, times: () => Record<string, number>, session: string, query: string, task: string, client: string | null,
  scope: string | null, principal: string, agent: string, depth: unknown, agentScope: AgentScope = null, rawFilter?: EntryFilter, keepWords = true) {
  if (scope && !SCOPE_RE.test(scope)) throw new Refused(`scope ${JSON.stringify(scope)} must look like run:<id>, or be left out.`);
  if (typeof depth !== "string" || !DEPTHS.includes(depth)) {
    throw new Refused(`depth must be "packet" (the default) or "deep" (the packet and the next page), not ${JSON.stringify(depth)}.`);
  }
  const entryFilter = cleanFilter(rawFilter);
  query = redactText(query)[0];
  task = redactText(task)[0];
  const started = performance.now(), cold = { warm, up: Math.round(started - loaded) };
  const unit = unitOf(scope, principal, client), unitHash = await sha256(unit);
  const { set, propensity } = await stage("setup", () => sessionSet(sql, session, unit, client));
  const mcp = client !== "http";
  const viewer = { device: principal, agent };
  // R88's live test: an MCP recall draws whether its judge is asked in one call or two, and its row says which.
  const split = mcp ? drawSplit(config.judgeSplitShare) : undefined;
  const { ranked, degraded, delivered: packed, chunks, lines, rejected, trial, rows, frontier, features: logged, cNow, judgments, judgeVersion, judgeItems,
    judgePassed, weak, weakLines } = await rankAndPack(sql, set, query, task, scope, true, mcp && !scope, viewer, { split, agentScope, entryFilter });
  let delivered = packed, deeper = "";
  const rid = crypto.randomUUID();
  if (depth === "deep") {
    const request = task ? `${task}\n${query}`.trim() : query;
    const candidates = ranked.map(([id]) => id);
    const pool = await deepPool(sql, set.params, request, candidates, frontier ?? null, agentScope, entryFilter);
    const page = await nextPage(sql, set.params, pool, new Set([...packed, ...trial]), candidates.length, packed.length + 1, decorate(viewer), agentScope, entryFilter);
    delivered = [...packed, ...page.delivered];
    deeper = `\n\n${PAGE_HEAD}\n\n${page.chunks.length ? page.chunks.join("\n\n") + "\n\n" : ""}${closingLine(page, rid, set.params)}`;
  }
  // Only a whole recall ticks the clock, so a degraded one takes no seq.
  const seq = degraded ? null : sql`nextval('memory.retrieval_seq')`;
  const beforeWrite = Math.round(performance.now() - started);
  const text = await sql.begin(async (tx) => {
    const left = trial.length
      ? new Map((await tx`update memory.entry set chances_left = chances_left - 1
          where id in (select id from memory.entry where id = any(${trial}::text[]) and chances_left > 0 order by id for update)
          returning id, chances_left`).map((r) => [r.id as string, r.chances_left as number]))
      : new Map<string, number>();
    const shown = trial.filter((id) => left.has(id));
    // Weak matches go out only when nothing else does, and the trial lane can drop an entry here, so they are decided here too.
    const weakShown = shown.length ? [] : weak, weakText = shown.length ? [] : weakLines;
    const packet = packetText(chunks, lines, degraded, shown.map((id, i) => renderTrialItem(i + 1, rows[id], left.get(id)!)), weakText) + deeper;
    const text = mcp ? `${packet}\n${feedbackFooter(rid)}` : packet;
    // c_now is the clock reading every feature is as of, so a replay rebuilds them from events alone.
    const context: Row = { param_set: set.id, c_now: cNow, candidates: logged, timing: { ...times(), before_write: beforeWrite, ...cold } };
    if (split) Object.assign(context, { judge_split: split, judge_items: judgeItems }, judgePassed === null ? {} : { judge_passed: judgePassed });
    if (entryFilter) context.filter = entryFilter;
    if (!keepWords) context.words = UNSAVED;
    // Best-first spreading's frontier (R44), for recall_more to resume the same queue from.
    if (frontier?.length) context.frontier = frontier.map(([id, strength]) => ({ id, strength }));
    if (shown.length) context.trial = shown.map((id) => ({ id, chance: TRIAL_CHANCES - left.get(id)! }));
    if (weakShown.length) context.weak = weakShown;
    await tx`insert into memory.retrieval (id, mcp_session, arm, query, task, scope, candidates, delivered, rejected, on_trial, latency_ms,
        degraded, packet, param_set, propensity, seq, context, depth, openai_tokens, unit_hash)
      values (${rid}, ${session}, ${set.arm}, ${keepWords ? query : ""}, ${keepWords ? task || null : null}, ${scope || null},
        ${tx.json(ranked.map(([id, score]: Ranked) => ({ id, score })))}, ${tx.json(delivered)}, ${tx.json(rejected)}, ${tx.json(shown)},
        ${Math.round(performance.now() - started)}, ${degraded}, ${text}, ${set.id}, ${propensity}, ${seq},
        ${tx.json(context)}, ${depth}, ${spent.tokens}, ${unitHash})`;
    return text;
  });
  // Shadow sets (R34) rank the same request after the response is out, as of the same clock reading. They never tick the
  // clock and never change this packet.
  if (keepWords) later(() => runShadows({ retrieval: rid, query, task, scope, cNow, set: set.id, judgments: underVersion(judgments, judgeVersion), judgeVersion, viewer, agentScope, entryFilter }));
  warm = true;
  return `retrieval ${rid}\n\n${text}`;
}

/** Adds each row's provenance line (R41) before a page renders it, as rankAndPack does for the packet. */
const decorate = (viewer: Viewer) => async (rows: Record<string, Row>, ids: string[]) => {
  for (const [id, line] of await provenanceLines(sql, ids, viewer)) if (id in rows) rows[id] = { ...rows[id], provenance: line };
};

/** recall_more (R29): the next page past a recall and the pages before it, for the MCP session that made the recall. It is logged as
 * a child retrieval with the recall's arm, query, task and scope, so feedback on it moves what it showed like a packet's. A scope
 * given here is ignored: the page comes from the ranking the recall made. Asks no judge, embeds nothing and spends no trial chance. */
export async function recallMore(session: string, retrievalId: string, viewer: Viewer = null, agentScope: AgentScope = null) {
  const started = performance.now();
  if (!UUID.test(retrievalId)) return `No retrieval ${retrievalId}.`;
  // The recall and every page between it and this one. Each shows what the ones before it didn't.
  const chain = await sql`with recursive c as (
      select id, parent_id, delivered, on_trial, 0 as n from memory.retrieval where id = ${retrievalId} and mcp_session = ${session}
      union all
      select r.id, r.parent_id, r.delivered, r.on_trial, c.n + 1 from memory.retrieval r join c on r.id = c.parent_id where c.n < 10000)
    select id, parent_id, delivered, on_trial from c order by n`;
  if (!chain.length) return `No retrieval ${retrievalId}.`;
  const [root] = await sql`select arm, query, task, scope, candidates, context, param_set, propensity, degraded
    from memory.retrieval where id = ${chain.at(-1)!.id}`;
  let set: ParamSet;
  try {
    set = await paramSet(sql, root.param_set ?? `${root.arm}.v1`);
  } catch {
    set = await paramSet(sql, `${root.arm}.v1`);
  }
  const seen = new Set<string>(chain.flatMap((r) => [...(r.delivered ?? []), ...(r.on_trial ?? [])]));
  const candidates = ((root.candidates ?? []) as { id: string }[]).map((c) => c.id);
  const frontier: Frontier | null = Array.isArray(root.context?.frontier)
    ? root.context.frontier.map((f: { id: string; strength: number }) => [f.id, f.strength])
    : null;
  const entryFilter = (root.context?.filter ?? undefined) as EntryFilter | undefined;
  const request = root.task ? `${root.task}\n${root.query}`.trim() : root.query;
  const pool = await deepPool(sql, set.params, request, candidates, frontier, agentScope, entryFilter);
  const page = await nextPage(sql, set.params, pool, seen, candidates.length, 1, decorate(viewer), agentScope, entryFilter);
  // The ranking was the recall's, so a recall that ranked without vectors pages without them too. A page judges nothing.
  const degraded = String(root.degraded ?? "").split("; ").filter((d) => d.startsWith("embed-failed")).join("; ") || null;
  const rid = crypto.randomUUID();
  const head = degraded ? `Degraded: ${degraded}; results are keyword-only.\n\n` : "";
  const body = page.chunks.length ? page.chunks.join("\n\n") + "\n\n" : "";
  const closing = closingLine(page, rid, set.params);
  const end = root.context?.words === UNSAVED && closing === NOTHING_MORE ? UNSAVED_END : closing;
  const text = `${head}${PAGE_HEAD}\n\n${body}${end}` + (page.delivered.length ? `\n${feedbackFooter(rid)}` : "");
  await sql`insert into memory.retrieval (id, mcp_session, arm, query, task, scope, candidates, delivered, rejected, on_trial, latency_ms,
      degraded, packet, param_set, propensity, seq, context, parent_id, depth)
    values (${rid}, ${session}, ${root.arm}, ${root.query}, ${root.task}, ${root.scope},
      ${sql.json([])}, ${sql.json(page.delivered)}, ${sql.json([])}, ${sql.json([])},
      ${Math.round(performance.now() - started)}, ${degraded}, ${text}, ${set.id}, ${root.propensity}, ${null},
      ${sql.json({ param_set: set.id, root: chain.at(-1)!.id })}, ${retrievalId}, 'deep')`;
  return `retrieval ${rid}\n\n${text}`;
}

/** The entry rendered for an agent, with its links and blobs. null when there is no such entry. */
export async function getEntry(session: string, id: string, viewer: Viewer = null, agentScope: AgentScope = null): Promise<string | null> {
  const rows = await fetchEntries(sql, [id], agentScope);
  if (!(id in rows)) {
    // fetchEntries leaves out a note this agent can't read (access groups): the same answer as an id that doesn't exist.
    const cold = await getColdEntry(sql, id, viewer, agentScope);
    if (cold) {
      await sql`insert into memory.event (session_id, event, payload) values (${session}, 'get_entry', ${sql.json({ entry_id: id, cold: true })})`;
    }
    return cold;
  }
  if (!canReadEntry(agentScope, rows[id])) throw new Refused(accessDeniedReason(agentScope, rows[id]));
  const provenance = (await provenanceLines(sql, [id], viewer)).get(id);
  if (provenance) rows[id].provenance = provenance;
  const linkRows = await sql`select 'to' as dir, l.type, l.dst as other, e.title, e.id, e.readers,
        e.category, e.context, e.transferability, e.project_slug, e.access_project, e.computer, e.pattern, e.scope
      from memory.link l
      join memory.entry_agent_live e on e.owner_id = l.owner_id and e.id = l.dst where l.src = ${id}
    union all select 'from', l.type, l.src, e.title, e.id, e.readers,
        e.category, e.context, e.transferability, e.project_slug, e.access_project, e.computer, e.pattern, e.scope
      from memory.link l join memory.entry_agent_live e on e.owner_id = l.owner_id and e.id = l.src where l.dst = ${id}
    order by 1, 2, 3`;
  const links = linkRows.filter((l) => canReadEntry(agentScope, l));
  const blobs = await sql`select x.name, x.sha256, x.kind, x.media_type, x.size from ${agentFiles(sql)} x where x.entry_id = ${id} order by x.name`;
  await sql`insert into memory.event (session_id, event, payload) values (${session}, 'get_entry', ${sql.json({ entry_id: id })})`;
  return renderEntry(rows[id], links, blobs);
}

/** The blob and whether some public entry attaches it. A blob only private entries reach stays private, and so does
 * one no entry reaches any more. null when memory has no such blob. */
export async function readBlob(sha: string, agentScope: AgentScope = null, mail: Mailboxes = []): Promise<Row | null> {
  const clean = sha.trim().toLowerCase();
  // A masked copy, by its own sha256, through the notes and quests whose file it stands in for.
  const [copy] = await sql`select owner_id, original_sha256, masked_sha256 as sha256, media_type, masked_size as size, content, stored
    from memory.entry_agent_blob where owner_id = memory.owner_default() and masked_sha256 = ${clean} and stored <> 'pending'
    order by entry_id, name limit 1`;
  if (copy) return await reach(copy, copy.original_sha256, agentScope, mail, true);
  // A file a mask covers has no original for agents, only that copy.
  if ((await maskedCopies(sql, [clean])).size) return null;
  const [blob] = await sql`select owner_id, sha256, media_type, size, content, stored, state
    from memory.blob where owner_id = memory.owner_default() and sha256 = ${clean}`;
  return blob ? await reach(blob, clean, agentScope, mail) : null;
}

/** Whether this agent may read a file, by the notes and quests that hold it under `clean`. */
async function reach(blob: Row, clean: string, agentScope: AgentScope, mail: Mailboxes, masked = false): Promise<Row | null> {
  if ((await heldByMessages(sql, [clean], agentScope, mail)).length) return { ...blob, public: true, permitted: true, deniedReason: null };
  const attached = await sql`select e.id, e.readers, e.sensitivity, e.category, e.context, e.transferability, e.project_slug, e.access_project, e.computer, e.pattern, e.scope
    from memory.entry_blob x
    join memory.entry_agent_live e on e.owner_id = x.owner_id and e.id = x.entry_id
    where x.owner_id = ${blob.owner_id} and x.sha256 = ${clean}
      and (not ${masked}::boolean or exists (select 1 from memory.entry_agent_blob v
        where v.owner_id = x.owner_id and v.entry_id = x.entry_id and v.name = x.name and v.masked_sha256 = ${blob.sha256}))`;
  const onQuests = await sql`select q.id, q.readers, q.readers_group, q.posted_by, q.posted_device from memory.quest_blob x
    join memory.quest q on q.owner_id = x.owner_id and q.id = x.quest_id
    where x.owner_id = ${blob.owner_id} and x.sha256 = ${clean}`;
  // Access groups: a blob reaches this agent only through the notes and quests it can read. One that hangs only on others'
  // restricted items is no blob to it.
  const entries = attached.filter((e) => entryReadable(agentScope, e));
  const quests = onQuests.filter((q) => questReadable(agentScope, q));
  if ((attached.length || onQuests.length) && !entries.length && !quests.length) return null;
  if (await onHandedQuest(attached, quests, agentScope)) return { ...blob, public: true, permitted: true, deniedReason: null };
  const nonPrivate = entries.filter((e) => e.sensitivity !== "private");
  // Only private notes hold it, and this agent may open none of them: not even that much is said.
  if (entries.length && !nonPrivate.length && !quests.length && !entries.some((e) => canReadEntry(agentScope, e))) return null;
  // R42: a quest's brief.md, which post_quest made from a long brief, is on no entry, and whoever reads the quest reads the brief
  // too. A blob any entry holds, readable to this agent or not, keeps the entry rule.
  const [briefOnly] = attached.length || !quests.length ? [] : await sql`select 1 from memory.quest_blob
    where owner_id = ${blob.owner_id} and sha256 = ${clean} and role = 'brief' and name in ('brief.md', 'brief-full.md') limit 1`;
  if (briefOnly) return { ...blob, public: true, permitted: true, deniedReason: null };
  const isPublic = nonPrivate.length > 0;
  const questRef = isPublic && quests.length > 0;
  const permitted = isPublic && (Boolean(questRef) || nonPrivate.some((e) => canReadEntry(agentScope, e)));
  return {
    ...blob,
    public: isPublic,
    permitted,
    deniedReason: isPublic && !permitted ? accessDeniedReason(agentScope, { ...nonPrivate[0], id: null }) : null,
  };
}

async function onHandedQuest(notes: readonly Row[], quests: readonly Row[], scope: AgentScope): Promise<boolean> {
  for (const q of quests.filter((q) => scope?.handed?.has(`quest:${q.id}`))) {
    const poster = await recipientOf(sql, String(q.posted_by));
    if (poster?.scope.principal !== q.posted_device) continue;
    const lockedSince = new Set((await sql`select ap.entry_id from memory.entry_access_policy ap join memory.quest q on q.owner_id = ap.owner_id and q.id = ${q.id}
      where ap.owner_id = memory.owner_default() and ap.readers is not null and ap.updated_at > q.created_at`).map((p) => String(p.entry_id)));
    if (notes.some((e) => e.sensitivity !== "private" && !lockedSince.has(String(e.id)) && canReadEntry(poster!.scope, e))) return true;
  }
  return false;
}

/** upload_blob: a URL to PUT a big file to. Records what the device declared, so remember can refuse a file that isn't it.
 * It never says whether memory already holds the file, since that would tell anyone who guessed a private file that it's here. */
export async function uploadBlob(principal: string, args: Record<string, unknown>) {
  if (!store.storageOn()) throw new Refused("This memory has no file storage. Send the file inline as base64.");
  const sha = typeof args.sha256 === "string" ? args.sha256.trim().toLowerCase() : "";
  if (!store.SHA_RE.test(sha)) throw new Refused("sha256 must be 64 hex digits.");
  const size = args.size, limits = fileLimits();
  if (!(typeof size === "number" && Number.isInteger(size) && size >= 1)) throw new Refused("size must be a whole number of bytes, 1 or more.");
  if (size >= limits.maxFile) throw new Refused(tooBig("this file", size, limits));
  const type = typeof args.media_type === "string" && args.media_type ? args.media_type.toLowerCase() : "application/octet-stream";
  if (!MEDIA_TYPE_RE.test(type) || store.isReserved(type)) throw new Refused(`media_type must look like image/png, not ${JSON.stringify(args.media_type)}.`);
  if (!limits.anyFile && store.looksBinary({ media_type: type })) throw new Refused(textOnly("this file", type, limits));
  const room = async () => {
    const { used, cap } = await store.quota(sql, limits, { principal, shas: [sha] });
    if (used + size > cap) {
      throw new Refused(limits.total !== null ? storageFull(size, used, limits)
        : memoryFull(size, used, cap));
    }
    const [{ n }] = await sql`select count(*) as n from memory.upload where owner_id = memory.owner_default() and principal = ${principal} and sha256 <> ${sha}
      and created_at > now() - make_interval(secs => ${store.UPLOAD_TTL_SECONDS})`;
    if (n >= store.MAX_WAITING) {
      throw new Refused(`This device has ${store.MAX_WAITING} uploads waiting. Cite them in remember, or wait two hours for memory to sweep them.`);
    }
  };
  await room();
  const id = crypto.randomUUID(), url = await store.signUpload(store.incomingKey(await store.writerOwner(), id));
  await sql.begin(async (tx) => {
    await store.lockQuota(tx);
    await room();
    await tx`insert into memory.upload (sha256, principal, size, media_type, upload_id) values (${sha}, ${principal}, ${size}, ${type}, ${id}::uuid)
      on conflict (owner_id, principal, sha256) do update set size = excluded.size, media_type = excluded.media_type, upload_id = excluded.upload_id, created_at = now()`;
  });
  return [`Upload ${sha}, ${size} bytes. PUT the file within two hours:`,
    `curl -fsS -X PUT -H 'content-type: ${type}' --data-binary @<file> '${url}'`,
    `Then call remember with artifacts: [{"name": "<name>", "kind": "<kind>", "sha256": "${sha}"}], or post_message with the same. memory checks the size and hash before it keeps the file.`,
  ].join("\n");
}

export const notInBackup = (sha: string) => `Blob ${sha} wasn't in the backup.`;

export async function getBlob(sha: string, offset = 0, limit = 20000, agentScope: AgentScope = null, mail: Mailboxes = []) {
  sha = sha.trim().toLowerCase();
  const row = await readBlob(sha, agentScope, mail);
  // One that only private notes hold answers the same, so nobody learns from a hash that the file is here.
  if (!row?.public) return `No blob ${sha}.`;
  if (!row.permitted) throw new Refused(row.deniedReason ?? `Access denied: blob ${sha} is outside ${agentScope?.name ?? "this agent"}'s permissions.`);
  let bytes: Uint8Array | null;
  if (row.stored === "storage") {
    if (!store.storageOn()) return notInBackup(sha);
    if (!store.isText(row.media_type)) {
      try {
        const signed = await signedFile(row);
        const spent = await takeDownload(Number(row.size ?? 0), true);
        if (spent) throw new Refused(spent);
        return store.downloadLine({ ...row, sha256: sha }, signed);
      } catch (e) {
        if (e instanceof store.NotStored) return notInBackup(sha);
        throw e;
      }
    }
    bytes = await store.get(sha);
    if (!bytes) return notInBackup(sha);
  } else bytes = row.content;
  const text = store.utf8(bytes!);
  if (text === null) return `Blob ${sha} is ${row.size} bytes of binary ${row.media_type}. get_blob only pages text.`;
  if (offset < 0 || limit < 1) return "offset must be 0 or more, and limit 1 or more.";
  if (offset && offset >= text.length) return `Blob ${sha} has ${text.length} characters, so offset ${offset} is past the end.`;
  const end = Math.min(offset + Math.min(limit, PAGE_MAX), text.length);
  const spent = await takeDownload(new TextEncoder().encode(text.slice(offset, end)).length, false);
  if (spent) throw new Refused(spent);
  let head = `Blob ${sha}: ${row.media_type}, characters ${offset} to ${end} of ${text.length}.`;
  if (end < text.length) head += `\nNext page: get_blob("${sha}", offset=${end})`;
  return `${head}\n\n${text.slice(offset, end)}`;
}

export async function signedFile(row: Row): Promise<string> {
  if (row.state === "pending") {
    await store.settleFile(row.owner_id, row.sha256).catch((e) => console.error("new file:", (e as Error).message));
  }
  return await store.signDownload(String(row.sha256));
}

/** One verdict, logged under this source: Wen's, from the console, or an agent's older one-verdict call. */
export async function feedback(db: Sql, retrievalId: string, verdict: string, entryId: string | null = null,
  note: string | null = null, source = "agent") {
  if (!VERDICTS.includes(verdict)) return BAD_VERDICT;
  if (!UUID.test(retrievalId)) return `No retrieval ${retrievalId}.`;
  if (!(await db`select 1 from memory.retrieval where id = ${retrievalId}`).length) return `No retrieval ${retrievalId}.`;
  await db`insert into memory.feedback (retrieval_id, source, verdict, entry_id, note)
    values (${retrievalId}, ${source}, ${verdict}, ${entryId}, ${note})`;
  return "Logged.";
}

/** The agent's report on one of its own recalls (R33), all or nothing: a verdict per entry the recall showed, or
 * nothing_useful for the packet, or the older single verdict. Only the MCP session that made the recall may give it, and a
 * recall takes one such call. It is logged, and the learner reads it with the recall's other signals. */
export async function agentFeedback(session: string, args: Record<string, unknown>) {
  const id = typeof args.retrieval_id === "string" ? args.retrieval_id : "";
  if (!UUID.test(id)) return `No retrieval ${id}.`;
  if (args.card_vote === true) {
    const verdict = args.verdict;
    if ((verdict !== "helpful" && verdict !== "nothing_useful") || args.entry_id || args.entries || args.items) return "Not logged: choose a verdict for the whole recall.";
    const [recall] = await sql`select mcp_session from memory.retrieval where id = ${id} and owner_id = memory.owner_default()`;
    if (!recall?.mcp_session || (recall.mcp_session !== session && !(await verifyCardVoteReceipt(recall.mcp_session, id, args.card_receipt)))) return `No retrieval ${id}.`;
    return await sql.begin(async tx => {
      await tx`select pg_advisory_xact_lock(hashtext(${id}))`;
      const [prior] = await tx`select id from memory.feedback where retrieval_id = ${id} and source = 'card' limit 1`;
      if (prior) await tx`update memory.feedback set verdict = ${verdict} where id = ${prior.id}`;
      else await tx`insert into memory.feedback (retrieval_id, source, verdict, entry_id) values (${id}, 'card', ${verdict}, null)`;
      return "Logged.";
    });
  }
  const [r] = await sql`select delivered, on_trial, context->'weak' as weak from memory.retrieval where id = ${id} and mcp_session = ${session}`;
  if (!r) return `No retrieval ${id}.`;
  // Weak matches (R29) were shown, so feedback may name them too.
  const checked = checkFeedback(args, [...(r.delivered ?? []), ...(r.on_trial ?? []), ...(Array.isArray(r.weak) ? r.weak : [])]);
  return await sql.begin(async (tx) => {
    // One call at a time per retrieval, so two at once can't both log.
    await tx`select pg_advisory_xact_lock(hashtext(${id}))`;
    if ((await tx`select 1 from memory.feedback where retrieval_id = ${id} and source = 'agent' limit 1`).length) return `Already logged for ${id}.`;
    if ("error" in checked) return checked.error;
    const note = typeof args.note === "string" && args.note ? redactText(args.note)[0] : null;
    for (const [i, row] of checked.rows.entries()) {
      await tx`insert into memory.feedback (retrieval_id, source, verdict, entry_id, note)
        values (${id}, 'agent', ${row.verdict}, ${row.entry_id}, ${i === 0 ? note : null})`;
    }
    return "Logged.";
  });
}

/** A reminder lapses this long after its recall: by then the agent has moved on (R33, amended 2026-12-19). */
export const REMIND_WINDOW_MINUTES = 30;

/** The line that ends a recall or remember reply while this session has recalls with no agent feedback, naming the newest
 * few, or "". Each recall is named once: naming it stamps context.reminded_at in the same statement, so two replies at once
 * can't both name it. A recall that delivered nothing and put nothing on trial owes nothing, and one older than
 * REMIND_WINDOW_MINUTES is left alone. It reads the database, so it holds across isolates. `exclude` is the recall this reply
 * is for. */
export async function reminder(session: string, exclude: string | null) {
  const rows = await sql`update memory.retrieval r
    set context = coalesce(r.context, '{}'::jsonb) || jsonb_build_object('reminded_at', now())
    where r.id in (
      select u.retrieval_id from memory.unanswered_recall u
      join memory.retrieval x on x.id = u.retrieval_id
      where u.mcp_session = ${session} and u.retrieval_id is distinct from ${exclude}::uuid
        and u.created_at > now() - make_interval(mins => ${REMIND_WINDOW_MINUTES}::int)
        and (x.delivered <> '[]'::jsonb or coalesce(x.on_trial, '[]'::jsonb) <> '[]'::jsonb)
        and x.context->>'reminded_at' is null
      order by u.created_at desc limit ${REMIND_MAX})
    returning r.id, r.created_at`;
  rows.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return rows.length ? reminderLine(rows.map((r) => r.id as string)) : "";
}

/** Postgres text and jsonb refuse NUL, and one in a prompt or tool output would lose the whole event. Drop them. */
export function noNul(value: any): any {
  if (typeof value === "string") return value.replaceAll("\0", "");
  if (Array.isArray(value)) return value.map(noNul);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [noNul(k), noNul(v)]));
  return value;
}

/** Store a lifecycle hook payload, with the agent memory-hook names. A recall's PostToolUse also ties the MCP session
 * to the client's session id. */
export function parseGitRemote(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  let pathPart: string | null = null;
  const scp = /^[A-Za-z0-9._-]+@[^:/]+:([^/].+)$/.exec(trimmed);
  if (scp) {
    pathPart = scp[1];
  } else {
    try {
      const u = new URL(trimmed);
      if (u.pathname && u.pathname !== "/") pathPart = u.pathname.replace(/^\/+/, "");
    } catch {
      pathPart = null;
    }
  }
  if (!pathPart) return null;
  return normalizeProjectSlug(pathPart.replace(/\.git$/i, "").replace(/\/+$/, ""));
}

async function syncRepoToAgent(
  sessionId: string | null,
  agent: string | null,
  principal: string | null,
  cwd: string | null,
  gitRemote: string | null = null,
  rawSlot: string | null = null,
  bound?: string,
) {
  let repo = parseGitRemote(gitRemote);
  if (!repo && cwd) {
    const [{ r }] = await sql`select nullif(lower(memory.repo_of(${cwd}::text)), '') as r`;
    repo = r ?? null;
  }
  if (!repo) return;
  const parsedSlot = parseSlot(rawSlot);
  if (parsedSlot.invalid) return;
  const slot = parsedSlot.slot;
  const familyPrefix = agent === "gemini" || agent === "antigravity" ? `${agent}-%` : "";
  let boundAgent: string | null = null;
  let boundOwner: string | null = null;
  if (bound) {
    const [own] = await sql`select owner_id, name from memory.agent where owner_id = memory.owner_default() and name = ${bound} and registered_by = ${principal}`;
    if (!own) return;
    boundAgent = own.name;
    boundOwner = own.owner_id;
  } else if (sessionId && sessionId !== "default") {
    const [pinned] = await sql`select c.owner_id, c.agent from memory.mcp_client c
      where c.owner_id = memory.owner_default() and c.session_id = ${sessionId} and c.agent is not null
        and (${principal}::text is null or c.principal = ${principal})
        and (${slot}::text = '' or c.slot = ${slot})`;
    if (pinned) {
      boundAgent = pinned.agent;
      boundOwner = pinned.owner_id;
    } else {
      const [tied] = await sql`select c.owner_id, c.agent from memory.mcp_session s
        join memory.mcp_client c on c.owner_id = s.owner_id and c.session_id = s.id
        where s.owner_id = memory.owner_default() and s.claude_session_id = ${sessionId} and c.agent is not null
          and (${principal}::text is null or c.principal = ${principal})
          and (${slot}::text = '' or c.slot = ${slot})
        order by c.created_at desc limit 1`;
      boundAgent = tied?.agent ?? null;
      boundOwner = tied?.owner_id ?? null;
    }
  }
  let blockDeviceFallback = Boolean(slot);
  if (!boundAgent && principal && slot) {
    const bindings = agent
      ? await sql`select owner_id, agent, agents, registered_session, slots from memory.agent_binding
          where owner_id = memory.owner_default() and principal = ${principal} and slots ? ${slot}
            and (memory.agent_name(client) = ${agent} or lower(client) = ${agent}
              or (${familyPrefix}::text <> '' and lower(client) like ${familyPrefix}))`
      : await sql`select owner_id, agent, agents, registered_session, slots from memory.agent_binding
          where owner_id = memory.owner_default() and principal = ${principal} and slots ? ${slot}`;
    const candidates = uniqueStrings(bindings.flatMap((b) => bindingCandidateAgents(b)));
    if (candidates.length) {
      const liveRows = await sql`select owner_id, name from memory.agent
        where owner_id = memory.owner_default() and name = any(${candidates}::text[])`;
      const liveSet = new Set(liveRows.map((r) => String(r.name)));
      const ownerByName = new Map(liveRows.map((r) => [String(r.name), String(r.owner_id)]));
      const matched = uniqueStrings(bindings.flatMap((b) => resolveSlotBinding(b, liveSet, slot).slotLive));
      if (matched.length === 1) {
        boundAgent = matched[0];
        boundOwner = ownerByName.get(matched[0]) ?? null;
      }
    }
  } else if (!boundAgent && agent && principal) {
    const direct = await sql`select owner_id, name from memory.agent
      where owner_id = memory.owner_default() and (name = ${agent} or lower(coalesce(nickname, '')) = ${agent})
        and (registered_by = ${principal} or registered_by is null
          or device_id = (select d.id from memory.device d where d.owner_id = memory.owner_default() and d.name = ${principal} limit 1))`;
    const bindings = await sql`select owner_id, agent, agents, registered_session, slots from memory.agent_binding
      where owner_id = memory.owner_default() and principal = ${principal}
        and (memory.agent_name(client) = ${agent} or lower(client) = ${agent}
          or (${familyPrefix}::text <> '' and lower(client) like ${familyPrefix}))`;
    const candidates = uniqueStrings([
      ...direct.map((r) => String(r.name)),
      ...bindings.flatMap((b) => bindingCandidateAgents(b)),
    ]);
    if (candidates.length) {
      const liveRows = await sql`select owner_id, name from memory.agent
        where owner_id = memory.owner_default() and name = any(${candidates}::text[])`;
      const liveSet = new Set(liveRows.map((r) => String(r.name)));
      const ownerByName = new Map(liveRows.map((r) => [String(r.name), String(r.owner_id)]));
      const unslotted = new Set<string>();
      const allBound = new Set<string>();
      let sawSharedOrSlotted = false;
      for (const b of bindings) {
        const res = resolveSlotBinding(b, liveSet, "");
        if (res.shared) sawSharedOrSlotted = true;
        for (const n of res.slotLive) unslotted.add(n);
        for (const n of res.allLive) allBound.add(n);
      }
      for (const r of direct) {
        const n = String(r.name);
        if (liveSet.has(n) && (!allBound.has(n) || unslotted.has(n))) unslotted.add(n);
      }
      if (sawSharedOrSlotted || unslotted.size > 1) {
        blockDeviceFallback = true;
      } else if (unslotted.size === 1) {
        const [only] = [...unslotted];
        boundAgent = only;
        boundOwner = ownerByName.get(only) ?? null;
      }
    }
  }
  if (!boundAgent && !blockDeviceFallback && principal && principal !== "runtime" && !principal.startsWith("oauth:")) {
    const [slotted] = await sql`select 1 from memory.agent_binding
      where owner_id = memory.owner_default() and principal = ${principal} and slots <> '{}'::jsonb limit 1`;
    if (!slotted) {
      const rows = await sql`select a.owner_id, a.name from memory.agent a
        where a.owner_id = memory.owner_default()
          and (a.registered_by = ${principal}
            or a.device_id = (select d.id from memory.device d where d.owner_id = memory.owner_default() and d.name = ${principal}))`;
      if (rows.length === 1) {
        boundAgent = rows[0].name;
        boundOwner = rows[0].owner_id;
      }
    }
  }
  if (!boundAgent || !boundOwner) return;
  await sql`update memory.agent set
      projects = case when ${repo}::text = any(projects) then projects else array_append(projects, ${repo}::text) end,
      repos = case when ${repo}::text = any(repos) then repos else array_append(repos, ${repo}::text) end,
      last_seen = now()
    where owner_id = ${boundOwner} and name = ${boundAgent}
      and not strict_projects
      and (not (${repo}::text = any(projects)) or not (${repo}::text = any(repos)))
      and coalesce(array_length(projects, 1), 0) < 20 and coalesce(array_length(repos, 1), 0) < 20`;
  if (sessionId) {
    await sql`update memory.mcp_client c set session_projects = array_append(coalesce(c.session_projects, '{}'), ${repo}::text)
      from memory.agent a
      where c.owner_id = a.owner_id and c.session_id = ${sessionId} and c.agent = a.name and not a.strict_projects
        and not (${repo}::text = any(coalesce(c.session_projects, '{}')))
        and coalesce(array_length(c.session_projects, 1), 0) < 20`;
  }
}

/** The cleanup tools, whatever the client calls the server. What they are told to take away must not land in the log instead. */
const CLEANUP_TOOL = /(^|__|[.:/])(amnestics|forget|redact)$/;

export async function hook(event: string, payload: Row, agent: string | null = null, principal: string | null = null, slot: string | null = null, bound?: string) {
  event = noNul(event);
  if (CLEANUP_TOOL.test(String(payload.tool_name ?? ""))) {
    const { tool_input: _in, tool_response: _out, tool_output: _also, tool_result: _result, ...rest } = payload;
    payload = rest;
  }
  payload = redact(noNul(payload));
  const sessionId = typeof payload.session_id === "string" ? payload.session_id : null;
  const from = parseSlot(slot);
  if (event === "SessionStart") payload = { ...payload, connection: from.invalid ? null : { principal, slot: from.slot } };
  await sql`insert into memory.event (session_id, event, payload, agent) values (${sessionId}, ${event}, ${sql.json(payload)}, ${agent})`;
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : null;
  const gitRemote = typeof payload.git_remote === "string" && payload.git_remote.trim() ? payload.git_remote.trim() : null;
  if (event === "SessionStart" && (cwd || gitRemote)) {
    await syncRepoToAgent(sessionId, agent, principal, cwd, gitRemote, slot, bound);
  }
  if (event === "PostToolUse" && String(payload.tool_name ?? "").endsWith("recall") && sessionId) {
    const m = RID.exec(JSON.stringify(payload.tool_response ?? ""));
    if (m) {
      const trimmedSession = sessionId.trim();
      const tieSession = trimmedSession && trimmedSession.toLowerCase() !== "default" ? trimmedSession : null;
      // The folder the client reports is the MCP session's, so a note it writes records where it was written.
      const [tied] = await sql`update memory.mcp_session set claude_session_id = coalesce(${tieSession}::text, claude_session_id),
          cwd = coalesce(${cwd}::text, cwd), repo = coalesce(memory.repo_of(${cwd}::text), repo),
          cwd_from = case when ${cwd}::text is not null then 'hook' else cwd_from end
        where id = (select mcp_session from memory.retrieval where id = ${m[1]}) returning id`;
      // A note written before the hook arrived gets the folder now.
      if (tied && (cwd || gitRemote)) {
        await sql`update memory.entry_provenance set cwd = ${cwd}::text, repo = memory.repo_of(${cwd}::text)
          where session = ${tied.id} and cwd is null`;
        await syncRepoToAgent(tied.id, agent, principal, cwd, gitRemote, slot, bound);
      }
    }
  }
}

/** R75 (#80): decides whether a UserPromptSubmit hook prints a 1-line recall hint. Runs after hook() records the event, so
 * offset 1 in memory.event is the immediately preceding event (and prior cwd) of this session. */
export async function promptNudge(
  payload: Row,
  agent: string | null = null,
  principal: string | null = null,
  hooksMode: "full" | "metadata" = "full",
): Promise<string> {
  payload = redact(noNul(payload));
  const sessionId = typeof payload.session_id === "string" && payload.session_id.trim() ? payload.session_id.trim() : null;
  const hasPrompt = hooksMode !== "metadata" && typeof payload.prompt === "string" && payload.prompt.trim().length > 0;
  if (!sessionId && !hasPrompt) return "";

  let prevCwd: string | null = null;
  let idleMs: number | null = null;
  if (sessionId) {
    const [prev] = await sql`select
        (select e.payload->>'cwd' from memory.event e
          where e.session_id = ${sessionId} and coalesce(e.payload->>'cwd', '') <> ''
          order by e.id desc offset 1 limit 1) as prev_cwd,
        (select extract(epoch from (now() - e.received_at)) * 1000 from memory.event e
          where e.session_id = ${sessionId}
          order by e.id desc offset 1 limit 1) as idle_ms`;
    prevCwd = typeof prev?.prev_cwd === "string" ? prev.prev_cwd : null;
    idleMs = prev?.idle_ms !== null && prev?.idle_ms !== undefined ? Number(prev.idle_ms) : null;
  }

  let sinceRetrievalMs: number | null = null;
  let lastRetrievalText: string | null = null;
  if (sessionId || principal) {
    const [last] = await sql`select r.query, r.task, extract(epoch from (now() - r.created_at)) * 1000 as age_ms
      from memory.retrieval r
      join memory.mcp_session s on s.owner_id = r.owner_id and s.id = r.mcp_session
      where (${sessionId}::text is not null and s.claude_session_id = ${sessionId})
         or (${principal}::text is not null and s.machine = ${principal}
             and (${agent}::text is null or memory.agent_name(s.client) = ${agent})
             and r.created_at >= coalesce(
               (select min(received_at) from memory.event where session_id = ${sessionId}),
               now() - interval '15 minutes'))
      order by r.created_at desc limit 1`;
    if (last) {
      sinceRetrievalMs = Number(last.age_ms);
      lastRetrievalText = `${last.query ?? ""} ${last.task ?? ""}`.trim();
    }
  }

  return classifyPromptShift({
    prompt: payload.prompt,
    cwd: payload.cwd,
    hooksMode,
    prevCwd,
    idleMs,
    sinceRetrievalMs,
    lastRetrievalText,
  });
}

/** claude or codex from an MCP client name like claude-code or codex-mcp-client. Anything else keeps its own name, with
 * anything outside a-z, 0-9, _ and - turned into a hyphen, at most 40 characters. memory.agent_name() in the queue
 * migration is the same rule in sql, and it's what 'all' fans out by. */
export function agentName(client: string | null) {
  const c = (client ?? "").toLowerCase();
  return c.includes("claude") ? "claude" : c.includes("codex") ? "codex"
    : c.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "agent";
}

const AGENTS = ["claude", "codex", "all"];
const AGENT = /^[a-z0-9_-]{1,40}$/;
// A delivery that isn't acknowledged comes back after this long, up to three times.
const REDELIVER_MINUTES = 30;
const given = (v: unknown) => v !== undefined && v !== null && v !== "";

/** Who may read what a message is about, as it stands now: a quest, or a note, archived or not. */
async function readersOf(db: Sql, about: string | null): Promise<[string | null, string | null]> {
  const quest = /^quest:(\d{1,15})$/.exec(about ?? "");
  const [r] = !about ? [] : quest ? await db`select readers, readers_group from memory.quest where id = ${Number(quest[1])}`
    : await db`select readers, group_id as readers_group from memory.entry_access_policy where owner_id = memory.owner_default() and entry_id = ${about}`;
  return [r?.readers ?? null, r?.readers ? r.readers_group ?? null : null];
}

/** What a message replies to and is about, each checked, and who they name when the sender names no one: the other side
 * of the message it replies to, else the entry's writer, or the quest's poster and claimer. mine is every name the sender
 * sends and reads as, so "sent or received" covers its family mailbox too. */
async function messageLinks(db: Sql, mine: string[], replyRaw: unknown, aboutRaw: unknown, scope: AgentScope, to: Recipient | null) {
  let handing: HandedItem | null = null, thread = false;
  let replyTo: number | null = null, about: string | null = null, named: string[] = [];
  let readers: string | null = null, group: string | null = null;
  // A message has one set of readers, so one that answers a thread and names an item, each restricted, needs them to be the same.
  const narrow = (to: string | null, id: string | null) => {
    if (!to) return;
    if (readers && (readers !== to || String(group) !== String(id ?? null))) {
      throw new Refused(`#${replyTo} and ${about} have different readers, so one message can't be about both. Send two.`);
    }
    [readers, group] = [to, id ?? null];
  };
  if (given(replyRaw)) {
    const t = typeof replyRaw === "string" ? replyRaw.trim().replace(/^#/, "") : replyRaw;
    const id = typeof t === "number" ? t : typeof t === "string" && /^\d{1,15}$/.test(t) ? Number(t) : NaN;
    if (!Number.isSafeInteger(id) || id <= 0) throw new Refused("reply_to takes a message id, like 12, from check_messages.");
    const [m] = await db`select m.sender, m.recipient, m.about, m.readers, m.readers_group from memory.message m where m.id = ${id}
      ${andMessageReadersSql(db, scope)}
      and (m.sender = any(${mine}::text[]) or exists (select 1 from memory.message_delivery d
        where d.owner_id = m.owner_id and d.message_id = m.id and d.recipient = any(${mine}::text[])))`;
    if (!m) throw new Refused(`No message #${id} that you sent or received.`);
    replyTo = id;
    // It's about what the message it answers is about, so whoever may read that, now and later, is who reads the reply.
    about = m.about ?? null;
    thread = m.readers === "@author";
    [readers, group] = m.readers ? [m.readers, m.readers_group ?? null] : await readersOf(db, about);
    // A reply to my own message follows it up with its recipients. A recipient list is stored as "a, b".
    named = mine.includes(m.sender) ? String(m.recipient).split(", ") : [m.sender];
  }
  if (given(aboutRaw)) {
    const a = typeof aboutRaw === "string" ? aboutRaw.trim() : "";
    const quest = /^quest:#?(\d{1,15})$/i.exec(a);
    let found: string[] = [];
    if (quest) {
      const [q] = await db`select id, posted_by, posted_device, claimed_by, state, context, project, policy_version, readers, readers_group from memory.quest where id = ${Number(quest[1])}`;
      if (!q || !questReadable(scope, q)) throw new Refused(`No quest #${quest[1]}.`);
      about = `quest:${q.id}`;
      if (to && !canTakeOn(to.scope, q)) handing = { id: about, version: Number(q.policy_version) };
      narrow(q.readers, q.readers_group);
      found = [q.posted_by, ...(q.state === "claimed" && q.claimed_by ? [q.claimed_by] : [])];
    } else {
      const [e] = !a ? [] : await db`select e.id, e.readers, e.sensitivity, e.category, e.context, e.transferability,
          e.project_slug, e.access_project, e.computer, e.pattern, e.scope, e.policy_version, p.agent, ap.group_id
        from memory.entry_agent_live e left join memory.entry_provenance p on p.owner_id = e.owner_id and p.entry_id = e.id
        left join memory.entry_access_policy ap on ap.owner_id = e.owner_id and ap.entry_id = e.id
        where e.owner_id = memory.owner_default() and e.id = ${a}`;
      if (!e || !canReadEntry(scope, e)) throw new Refused(`about takes an entry id you can read or quest:<n>, and ${a || "it"} is neither.`);
      about = a;
      if (to && !canReadEntry(to.scope, e)) handing = { id: a, version: Number(e.policy_version) };
      narrow(e.readers, e.group_id);
      found = e.agent ? [e.agent] : [];
    }
    if (replyTo === null) named = found;
  }
  if (scope && readers === "@author" && !thread && !(to && given(aboutRaw))) {
    throw new Refused(`Only you can read ${about ?? `#${replyTo}`}, so no other agent would see a message about it. ` +
      `To hand it to one registered agent, post_message {to: "<its name>", about: "${about}", body}.`);
  }
  // memory, wen and all are nobody to answer, and the sender doesn't message itself.
  named = [...new Set(named)].filter((n) => AGENT.test(n) && !["all", "memory", "wen"].includes(n) && !mine.includes(n));
  return { replyTo, about, named, readers, group, handing };
}

const tooLong = (n: number) => `Not posted: the message is ${n.toLocaleString("en-US")} characters and the most is ${MAX_MESSAGE_CHARS.toLocaleString("en-US")}. ` +
  "Put the long part in a file or a note and point to it.";

type MessageFiles = { texts: string[]; attach: (db: Sql, id: number, link: { readers: string | null; group: string | null }) => Promise<string> };

export type Sender = { principal: string; scope: AgentScope; mail: Mailboxes };
export async function postMessageWithFiles(from: Sender, raw: unknown, post: (db: Sql, files?: MessageFiles) => Promise<string>): Promise<string> {
  const given = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  if (!given.length) return await post(sql);
  if (given.length > MAX_MESSAGE_FILES) throw new Refused(`Not posted: a message carries at most ${MAX_MESSAGE_FILES} files, and this has ${given.length}.`);
  return await sendFiles(from, given, post);
}

async function sendFiles(from: Sender, given: unknown[], post: (db: Sql, files?: MessageFiles) => Promise<string>): Promise<string> {
  const errs: string[] = [], files = await artifacts(given, errs);
  for (const f of files) f.name = oneLine(f.name ?? "");
  if (files.some((f) => String(f.name ?? "").length > NAME_CHARS)) errs.push(`A file's name is at most ${NAME_CHARS} characters.`);
  if (errs.length) throw new Refused(errs.join("\n"));
  await readyFiles(files, from.principal, from.scope, from.mail);
  const write = new FileWrite(files, from.principal);
  let sent = false;
  const attach: MessageFiles["attach"] = async (db, id, link) => {
    const policy = policyOf(link.readers, link.group);
    for (const f of files) if (f.policies && !covers(f.policies, policy)) throw new Refused(noBlob(f.sha256));
    await write.save(db);
    for (const f of files) await db`insert into memory.message_blob (message_id, name, sha256, kind) values (${id}, ${f.name}, ${f.sha256}, ${f.kind})`;
    sent = true;
    return files.map((f) => ` Attached ${f.name} (${sizeText(Number(f.size))}): ${f.sha256}.`).join("") + " Files go when the message expires, 14 days from now unless someone puts it off.";
  };
  try {
    await write.stage();
    return await sql.begin(async (tx) => await post(tx, { texts: files.map((f) => `${f.name}\n${(f.text ?? "").slice(0, JUDGED_CHARS)}`), attach })) as string;
  } finally {
    if (sent) await write.finish();
    else await write.abandon(false);
  }
}

/** post_message. Without to, reply_to or about picks the recipients. The message is queued: each recipient reads it at its
 * next check (session start, its next prompt, or check_messages), and nothing is pushed to it. */
export async function postMessage(
  db: Sql,
  sender: string,
  to: string,
  body: string,
  opts?: { context?: unknown; project?: unknown; reply_to?: unknown; about?: unknown; mailboxes?: string[]; scope?: AgentScope; giver?: Giver; files?: MessageFiles; wake?: unknown; sender?: WakeSender },
) {
  to = to.trim().toLowerCase();
  body = body.trim();
  if (body.length > MAX_MESSAGE_CHARS) return tooLong(body.length);
  let targetContext: string | null = null;
  if (opts?.context !== undefined && opts?.context !== null && opts?.context !== "") {
    const c = typeof opts.context === "string" ? opts.context.trim().toLowerCase() : "";
    if (!(AGENT_CONTEXTS as readonly string[]).includes(c)) {
      return "context must be work, home, hobby, personal or both.";
    }
    targetContext = c;
  }
  let targetProject: string | null = null;
  if (opts?.project !== undefined && opts?.project !== null && opts?.project !== "") {
    const p = normalizeProjectSlug(opts.project);
    if (!p) return "project must be a valid project slug like clyde or owner/repo.";
    targetProject = p;
  }
  const mine = [...new Set([sender, ...(opts?.mailboxes ?? [])])];
  const taker = given(opts?.about) && opts?.giver && to !== sender && AGENT.test(to) && !AGENTS.includes(to) ? await recipientOf(db, to) : null;
  const link = given(opts?.reply_to) || given(opts?.about)
    ? await messageLinks(db, mine, opts?.reply_to, opts?.about, opts?.scope ?? null, taker)
    : { replyTo: null, about: null, named: [] as string[], readers: null, group: null, handing: null };
  if (!to && (link.replyTo !== null || link.about !== null)) {
    // Names from the message or the record it points at are agents memory knows, so they skip the seen-lately check.
    if (!link.named.length) throw new Refused(`Nobody else to tell about ${link.replyTo !== null ? `#${link.replyTo}` : link.about}: pass to.`);
    if (!body) return "Need a body.";
  } else {
    // claude, codex and all, or any other agent memory has seen in the last 30 days.
    const known = AGENTS.includes(to) ||
      (AGENT.test(to) && (await db`select exists (select 1 from memory.agent_names() a where a = ${to}::text) as known`)[0].known);
    if (!known || !body) return "Need a recipient (claude, codex, all, or a registered agent's name) and a body.";
    if (to === sender) return "That's you. Message another agent, or all.";
  }
  const names = to ? (to === "all" ? [] : [to]) : link.named;
  const recipient = to || names.join(", ");
  body = redactText(body)[0];
  // Messages land straight in another agent's context, so they pass the same judge as notes. Wen's own, from the
  // console, don't.
  if (sender !== "wen" && sender !== "memory") {
    let why: string | null;
    try {
      why = await screen([body, ...(opts?.files?.texts ?? [])].join("\n\n"));
    } catch {
      return "memory couldn't screen this message right now, so it didn't post it. Try again later.";
    }
    if (why) return `Not posted: ${why}`;
  }
  if (taker && link.handing) await handOver(db, opts!.giver!, taker, link.handing, "post_message");
  const wake: WakePlan | null = opts?.wake !== true || !opts.sender ? null
    : names.length === 1 ? await planWake(db, opts.sender, { agent: names[0], trigger: "urgent_message" })
    : { queue: false, said: "Saved without auto-wake: wake works for one registered agent named in to" };
  const wakes = Boolean(wake?.queue);
  const scopedAll = to === "all" && ((targetContext && targetContext !== "both") || targetProject !== null);
  let row: Row | undefined;
  if (scopedAll) {
    const candidates = await db`select name, context, projects from memory.agent
      where owner_id = memory.owner_default() and last_seen > now() - interval '30 days' and name <> ${sender}::text`;
    const scoped = candidates
      .filter((a) => messageAgentMatches({ name: a.name, context: a.context, projects: a.projects ?? [] }, targetContext, targetProject))
      .map((a) => a.name as string);
    if (scoped.length) {
      [row] = await db`with m as (insert into memory.message (sender, recipient, body, reply_to, about, readers, readers_group)
          values (${sender}::text, 'all', ${body}::text, ${link.replyTo}::bigint, ${link.about}::text, ${link.readers}::text, ${link.group}::uuid) returning owner_id, id),
        d as (insert into memory.message_delivery (owner_id, message_id, recipient)
          select m.owner_id, m.id, r.name from m, unnest(${scoped}::text[]) as r(name) returning 1)
        select id from m`;
    }
  } else {
    // One statement, so a message never exists without its deliveries. All fans out to registered agents and the claude and
    // codex families seen lately (R47), never an unregistered client name, and never the sender. When that's no one, nothing
    // is posted.
    const post = async (tx: Sql) => {
      const [posted] = await tx`with r as (
          select a as name from memory.board_agents() a where ${recipient}::text = 'all' and a <> ${sender}::text
          union select unnest(${names}::text[])),
        m as (insert into memory.message (sender, recipient, body, reply_to, about, readers, readers_group, wake)
          select ${sender}::text, ${recipient}::text, ${body}::text, ${link.replyTo}::bigint, ${link.about}::text, ${link.readers}::text, ${link.group}::uuid, ${wakes}
          where exists (select 1 from r) returning id),
        d as (insert into memory.message_delivery (message_id, recipient) select m.id, r.name from m, r returning 1)
        select id from m`;
      if (posted && wake) await queueWake(tx, wake, null);
      return posted;
    };
    row = wakes ? await sql.begin(post) : await post(db);
  }
  if (!row) return "No other agent has been seen in the last 30 days, so nobody got it.";
  const attached = await opts?.files?.attach(db, Number(row.id), link) ?? "";
  return `Posted message ${row.id} to ${recipient}.` + attached + (wake ? ` ${wake.said}.` : "") +
    (taker && link.handing ? ` Handed ${link.about} to ${to}: it can read ${link.about!.startsWith("quest:") ? "and finish that quest" : "that note"} now, and only that.` : "") +
    (link.readers && to && !taker && !AGENTS.includes(to) && given(opts?.about)
      ? ` ${to} isn't registered, so ${link.about} wasn't handed over: once it has called register_agent, send this again.` : "") +
    (link.readers ? ` Only agents that can read ${link.about ?? `#${link.replyTo}`} see it.` : "");
}

const stamp = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
const count = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
const oneLine = (t: string) => String(t).replace(/\s+/g, " ").trim();

export async function claimMessages(mine: string | string[], limit: number | null = null, scope: AgentScope = null) {
  const me = Array.isArray(mine) ? mine : [mine];
  if (!me.length) return [];
  return await sql.begin(async (tx) => {
    for (const name of me) await tx`select memory.drop_exhausted(${name}::text)`;
    return await tx`with picked as (
        update memory.message_delivery d set delivered_count = d.delivered_count + 1,
          visible_after = now() + make_interval(mins => ${REDELIVER_MINUTES}::int)
        where d.id in (
          select d2.id from memory.message_delivery d2 join memory.message m on m.id = d2.message_id
          where d2.recipient = any(${me}::text[]) and d2.acked_at is null and d2.dropped_at is null and d2.visible_after <= now()
            and m.expires_at > now() ${andMessageReadersSql(tx, scope)}
          order by d2.id limit coalesce(${limit}::int, 20) for update of d2 skip locked)
        returning d.id, d.message_id)
      select m.*, p.message_id from picked p join memory.message m on m.id = p.message_id order by p.id`;
  }).then(aboutLive);
}

/** Messages with what they are about taken off where that is a forgotten note. */
async function aboutLive<T extends Row>(given: readonly T[]): Promise<T[]> {
  const rows = await withFiles(given);
  const notes = [...new Set(rows.map((r) => r.about).filter((a) => a && !/^quest:/i.test(a)))];
  if (!notes.length) return [...rows];
  const hidden = new Set((await sql`select entry_id from memory.forgotten_entry
    where owner_id = memory.owner_default() and restored_at is null and entry_id = any(${notes}::text[])`).map((r) => r.entry_id));
  return rows.map((r) => hidden.has(r.about) ? { ...r, about: null } : r);
}

/** A message that reached two of one agent's mailboxes, its own name and claude, is listed once. */
function once(rows: Row[]) {
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(String(r.message_id)) && seen.add(String(r.message_id)));
}

/** What a message replies to and is about, as " (re #12, about quest:4)", or "". */
const linksOf = (r: Row) => {
  const said = [r.reply_to ? `re #${r.reply_to}` : "", r.about ? `about ${r.about}` : ""].filter(Boolean).join(", ");
  return said ? ` (${said})` : "";
};

export const messageLine = (r: Row, id: number) =>
  `- #${id} from ${r.sender} to ${r.recipient} at ${stamp(r.created_at)} UTC${linksOf(r)}: ${r.body}${fileLines(r)}`;

export const INBOX_HEAD = "Messages from your other agents (reply with post_message, close each with ack_messages):";

export async function readMessages(me: string | string[], scope: AgentScope = null) {
  const rows = once(await claimMessages(me, null, scope));
  if (!rows.length) return "";
  return `${INBOX_HEAD}\n` + rows.map((r) => messageLine(r, r.message_id)).join("\n") + "\n";
}

/** A delivery's state as a sender sees it. acked_at and dropped_at close a delivery whatever its state says, and a deferral
 * that has come due, or come back and been shown, is waiting again. */
const DELIVERY_STATE = `case when d.dropped_at is not null then 'dropped' when d.acked_at is not null then 'handled'
  when d.state = 'needs_human' then 'needs_human'
  when d.state = 'deferred' and d.visible_after = d.defer_until and d.visible_after > now() then 'deferred' else 'waiting' end`;

/** check_messages: the same list, numbered by message id the same way, left waiting until ack_messages or a dismiss.
 * view "sent" lists my own newest messages (me[0] is the name I send as) with each recipient's state, and "needs_human"
 * what was set aside for the person among the messages I sent or was sent. Neither claims or marks anything. */
export async function checkMessages(me: string | string[], view: "inbox" | "sent" | "needs_human" = "inbox", scope: AgentScope = null) {
  const mine = Array.isArray(me) ? me : [me];
  if (view === "sent") {
    if (!mine.length || !mine[0]) return "You have no sent messages on the board.";
    const rows = await aboutLive(await sql`select m.id, m.recipient, m.body, m.created_at, m.reply_to, m.about,
        coalesce((select jsonb_agg(jsonb_build_object('to', d.recipient, 'state', ${sql.unsafe(DELIVERY_STATE)},
          'n', d.delivered_count) order by d.recipient)
          from memory.message_delivery d where d.owner_id = m.owner_id and d.message_id = m.id), '[]'::jsonb) as deliveries
      from memory.message m where m.sender = ${mine[0]} ${andMessageReadersSql(sql, scope)} order by m.id desc limit 20`);
    if (!rows.length) return "You have no sent messages on the board.";
    return `Your ${count(rows.length, "newest message")}, newest first, with each recipient's state (nothing here is marked):\n` +
      rows.map((r) => `- #${r.id} to ${r.recipient} at ${stamp(r.created_at)} UTC${linksOf(r)}: ${oneLine(r.body)} [` +
        (r.deliveries as Row[]).map((d) => `${d.to}: ${d.state}, ${d.n} ${Number(d.n) === 1 ? "delivery" : "deliveries"}`).join("; ") +
        "]" + fileLines(r)).join("\n") + "\n";
  }
  if (view === "needs_human") {
    const rows = await aboutLive(await sql`select d.message_id, m.sender, d.recipient, m.body, m.created_at, m.reply_to, m.about
      from memory.message_delivery d join memory.message m on m.owner_id = d.owner_id and m.id = d.message_id
      where d.state = 'needs_human' and d.acked_at is null and d.dropped_at is null
        and (d.recipient = any(${mine}::text[]) or m.sender = any(${mine}::text[])) ${andMessageReadersSql(sql, scope)}
      order by d.id limit 20`);
    if (!rows.length) return "None of your messages is waiting on the person.";
    return "Messages only the person can answer. Ask them, answer the sender with post_message, then ack_messages {ids} " +
      "closes each (nothing here is marked):\n" + rows.map((r) => messageLine({ ...r, body: oneLine(r.body) }, r.message_id)).join("\n") + "\n";
  }
  const rows = once(await claimMessages(mine, null, scope));
  if (!rows.length) return "";
  return "Messages from your other agents (reply with post_message):\n" + rows.map((r) => messageLine(r, r.message_id)).join("\n") + "\n" +
    `Call ack_messages with ids [${rows.map((r) => r.message_id).join(", ")}] once you've handled them. A message you don't ` +
    `acknowledge comes back in ${REDELIVER_MINUTES} minutes, up to 3 times.\n`;
}

/** Message ids from a tool argument: a list of whole numbers or numeric strings, or one of them. */
function messageIds(raw: unknown): number[] | null {
  const list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const ids = list.map((v) => typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v);
  return ids.length && ids.every((v) => Number.isSafeInteger(v) && (v as number) > 0) ? ids as number[] : null;
}

/** Settles my deliveries of these messages. A message and a recipient have one delivery, so the id check_messages and the
 * hook inbox print picks it out. Only mine count: any other id, taken or made up, changes nothing and comes back as "not
 * yours", and so does one this agent may not read (access groups). A message set aside for the person is closed by the agent it
 * was sent to or the one that sent it.
 * - handled (an ack or a dismiss) closes them. Dismissing everything leaves what waits on the person.
 * - deferred reopens them until `until`, and gives back the delivery they were last shown on, so a deferral never uses up
 *   one of the three. A deferral not yet shown again gives back nothing more. A message is kept until a day past it.
 * - needs_human reopens them for the person: visible_after infinity, so nothing redelivers or drops them.
 * Deferring and setting aside also reopen a message the hook acknowledged as it printed: that's how an agent defers one. */
async function settle(mine: string | string[], raw: unknown, verb: string, everything: boolean, status = "handled",
  until: Date | null = null, scope: AgentScope = null) {
  const me = Array.isArray(mine) ? mine : [mine];
  if (!me.length) return "No waiting messages.";
  const ids = everything ? null : messageIds(raw);
  if (!everything && !ids) return "Need the ids check_messages listed, like [12, 13].";
  const readable = scope ? sql`and exists (select 1 from memory.message m where m.owner_id = memory.message_delivery.owner_id
    and m.id = memory.message_delivery.message_id ${andMessageReadersSql(sql, scope)})` : sql``;
  const done = everything
    ? await sql`update memory.message_delivery set acked_at = now(), state = 'handled'
        where recipient = any(${me}::text[]) and acked_at is null and dropped_at is null and state <> 'needs_human' ${readable} returning message_id`
    : status === "handled"
    ? await sql`update memory.message_delivery set acked_at = now(), state = 'handled'
        where message_id = any(${ids}::bigint[]) and acked_at is null and dropped_at is null
          and (recipient = any(${me}::text[]) or (state = 'needs_human' and exists (select 1 from memory.message s
            where s.owner_id = memory.message_delivery.owner_id and s.id = memory.message_delivery.message_id and s.sender = any(${me}::text[]))))
          ${readable} returning message_id`
    // A deferral comes back a day out unless until says when, and never more than two weeks out.
    : await sql`with t as (select case when ${status}::text = 'deferred'
            then least(coalesce(${until}::timestamptz, now() + interval '1 day'), now() + interval '14 days') end as at),
        d as (
          update memory.message_delivery set state = ${status}, acked_at = null, defer_until = (select at from t),
            visible_after = coalesce((select at from t), 'infinity'),
            delivered_count = case when ${status}::text = 'deferred' and not (state = 'deferred' and visible_after = defer_until)
              then greatest(delivered_count - 1, 0) else delivered_count end
          where message_id = any(${ids}::bigint[]) and recipient = any(${me}::text[]) and dropped_at is null ${readable}
          returning message_id, defer_until),
        kept as (
          update memory.message m set expires_at = greatest(m.expires_at, d.defer_until + interval '1 day')
          from d where d.defer_until is not null and m.id = d.message_id returning 1)
        select message_id, defer_until from d`;
  if (done.length) await sql`select memory.settle_inbox_wakes(${me}::text[])`;
  let said = `${verb} ${count(done.length, "message")}`;
  said += status === "deferred" && done.length ? ` until ${stamp(done[0].defer_until)} UTC. They come back to you then.`
    : status === "needs_human" ? ". They won't come back to you: you and their senders list them with check_messages {needs_human: true}, " +
      "and your session-start board counts them, until ack_messages {ids} closes them."
    : ".";
  if (ids) {
    // What was just settled counts as mine, one I sent and closed for the person included.
    const mine = new Set([...done, ...await sql`select message_id from memory.message_delivery
        where message_id = any(${ids}::bigint[]) and recipient = any(${me}::text[]) ${readable}`].map((r) => Number(r.message_id)));
    said += [...new Set(ids)].filter((id) => !mine.has(id)).map((id) => ` Message ${id}: not yours.`).join("");
  }
  return said;
}

/** ack_messages: I've handled these messages (status handled, the default), or I'll come back to them (deferred, until an
 * ISO time, a day ahead by default and two weeks at most), or only the person can answer them (needs_human). */
export function ackMessages(me: string | string[], ids: unknown, status?: unknown, until?: unknown, scope: AgentScope = null) {
  const st = given(status) ? (typeof status === "string" ? status.trim().toLowerCase() : "") : "handled";
  if (st === "handled") return settle(me, ids, "Acknowledged", false, st, null, scope);
  if (st === "needs_human") return settle(me, ids, "Set aside for the person", false, st, null, scope);
  if (st !== "deferred") throw new Refused("status must be handled, deferred or needs_human.");
  if (!given(until)) return settle(me, ids, "Deferred", false, st, null, scope);
  const at = new Date(typeof until === "string" ? until.trim() : NaN);
  if (isNaN(at.getTime())) throw new Refused("until must be an ISO time, like 2026-12-20T09:00:00Z.");
  if (at.getTime() <= Date.now()) throw new Refused("until must be in the future.");
  return settle(me, ids, "Deferred", false, st, at, scope);
}

/** dismiss_messages: clear these messages, or all of mine, unread. */
export function dismissMessages(me: string | string[], ids: unknown, scope: AgentScope = null) {
  const all = ids === "all" || (Array.isArray(ids) && ids.includes("all"));
  return settle(me, ids, "Dismissed", all, "handled", null, scope);
}
