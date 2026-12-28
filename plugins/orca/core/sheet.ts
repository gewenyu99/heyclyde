// Reads a .clyde file for the page. Agents write these by hand, so every field may be missing or of the wrong type, and a block
// that can't be drawn becomes plain text. SHEET.md describes the format.

export type Line = {
  /** The line's number in its file, when the agent gave one. */
  n: string; code: string; values: string[]; stops: string[]; circle: number;
  /** The trace whose value is wrong here. Its pen turns red from this line on. -1 for none, like circle. */
  wrong: number;
  say: string; isNew: boolean; isOld: boolean; gap: boolean;
};
export type Point = { name: string; code: string };
export type Step = { name: string; state: "done" | "now" | "next"; note: string; stamp: string; points: Point[] };
/** A sheet's first lines: how bad it is, where the work stands, and what the person has to do. Older sheets have none. */
export type Brief = { impact: string; status: string; needs: string };
/** One thing that happened in a step. `file` is its whole output, in the workspace's .clyde/logs. */
export type Entry = { at: string; by: string; says: string; cmd: string; file: string; stamp: string; ok: boolean };
/** One step of the plan. The person can comment on it before it runs. */
export type Stage = {
  id: string; skill: string; why: string; name: string; how: string; /** What has to be true before the next step. */ ends: string;
  /** How many agents run it, and how many are done. 0 is a step the person does. */
  agents: number; ready: number;
  state: "done" | "now" | "next" | "skipped"; note: string; /** What a comment changed in this step. */ changed: string; optional: boolean;
  /** The work it held, kept once it's done, and what happened in it. */
  blocks: Block[]; log: Entry[];
};
export type Agent = { name: string; state: Step["state"]; says: string; stamp: string; ok: boolean; line: string };
export type Finding = { says: string; at: string; by: string[]; stamp: string; ok: boolean };
export type Option = { label: string; text: string };
/** What happened next to what the code reports, one row for each thing compared. `wrong` is the column that's wrong, or -1. */
export type Table = { cols: string[]; rows: { name: string; values: string[]; wrong: number }[] };
/** One comment of a review. `post` is the exact text that would go on the pull request. `lines` are its own few lines, for code outside the diff. */
export type Comment = { id: string; at: string; title: string; stamp: string; ok: boolean; says: string; table: Table | null; post: string; lines: Line[] };
/** A tour the agent is making or has made. A sheet has none until the person asks for one. */
export type Tour = { state: "making" | "ready" | "failed"; url: string; note: string; /** The number of the ask it answers. */ ask: number };
export type Block =
  | { type: "text"; text: string }
  | { type: "code"; name: string; file: string; traces: { name: string; note: string }[]; states: { name: string; lines: Line[] }[]; end: { title: string; text: string } | null; passed: boolean }
  | { type: "strips"; unit: string; items: { name: string; size: number; cut: boolean }[] }
  | { type: "progress"; steps: Step[][] }
  | { type: "agents"; items: Agent[] }
  | { type: "findings"; items: Finding[] }
  | { type: "review"; verdict: string; tour: Tour | null; files: { name: string; lines: Line[] }[]; comments: Comment[] }
  | { type: "decision"; question: string; options: Option[]; at: string; by: string[] }
  | { type: "action"; text: string; tool: string; why: string };
export type Sheet = { kind: "sheet"; quest: number | null; launch: string; title: string; plan: Stage[]; blocks: Block[] } & Brief;
export type File = { kind: "wall" } | Sheet | { kind: "broken"; why: string; wrongQuest?: number };

type Bag = Record<string, unknown>;
const bag = (v: unknown): Bag => (v && typeof v === "object" && !Array.isArray(v) ? v as Bag : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "");

export function readFile(text: string): File {
  if (!text.trim()) return { kind: "wall" };
  let doc: Bag;
  try {
    doc = bag(JSON.parse(text));
  } catch (e) {
    return { kind: "broken", why: (e as Error).message };
  }
  if (doc.kind === "wall") return { kind: "wall" };
  if (doc.kind !== "sheet") return { kind: "broken", why: "Its \"kind\" is neither \"wall\" nor \"sheet\"." };
  const quest = Number(str(doc.quest));
  return { kind: "sheet", quest: Number.isSafeInteger(quest) && quest > 0 ? quest : null, launch: str(doc.launch), title: str(doc.title), impact: str(doc.impact), status: str(doc.status), needs: str(doc.needs), plan: list(doc.plan).map(stageFields).filter((s) => str(s.name)).map(readStage), blocks: list(doc.blocks).map(readBlock) };
}

/** Some chats write a step as title/status. Preserve the canonical fields when both are present. */
function stageFields(value: unknown): Bag {
  const s = bag(value);
  if (str(s.name) || typeof s.title !== "string" || !s.title.trim()) return s;
  return { ...s, name: s.title.trim(), state: s.state ?? s.status };
}

/** A count past this is a mistake in the file. */
const AGENTS = 99;
function readStage(s: Bag): Stage {
  const count = (v: unknown, most: number, other: number) => (Number.isSafeInteger(v) && (v as number) >= 0 ? Math.min(v as number, most) : other);
  const name = str(s.name), agents = count(s.agents, AGENTS, 1);
  return {
    id: str(s.id) || name, skill: str(s.skill), why: str(s.why), name, how: str(s.how), ends: str(s.ends), agents, ready: count(s.agents_done, agents, 0),
    state: s.state === "done" || s.state === "now" || s.state === "skipped" ? s.state : "next", note: str(s.note), changed: str(s.changed), optional: s.optional === true, blocks: list(s.blocks).map(readBlock),
    log: list(s.log).map((e) => (typeof e === "string" ? { says: e } : bag(e))).map((e: Bag) => ({ at: str(e.at), by: str(e.by), says: str(e.says) || str(e.cmd), cmd: str(e.cmd), file: str(e.file), stamp: str(e.stamp), ok: e.ok === true })).filter((e) => e.says),
  };
}
const stateOf = (v: unknown): Step["state"] => (v === "done" || v === "now" ? v : "next");
const names = (v: unknown) => list(v).map(str).filter(Boolean);

const plain = (v: unknown): Block => ({ type: "text", text: typeof v === "string" ? v : str(bag(v).text) || JSON.stringify(v, null, 2) });

function readLines(rows: unknown, traces: { name: string }[] = []): Line[] {
  return list(rows).map((r) => {
    const l = typeof r === "string" ? { code: r } as Bag : bag(r);
    const each = (x: unknown) => traces.map((_, i) => str(list(x)[i]));
    const trace = (x: unknown) => traces.findIndex((t) => t.name === x);
    return { n: str(l.n), code: str(l.code), values: each(l.values), stops: each(l.stops), circle: trace(l.circle), wrong: trace(l.wrong), say: str(l.say), isNew: l.new === true, isOld: l.old === true, gap: l.gap === true };
  });
}

/** Up to three columns fit beside the row's name at 600px. */
const COLS = 3;
function readComment(c: Bag): Comment {
  const t = bag(c.table), cols = names(t.cols).slice(0, COLS);
  const rows = list(t.rows).map(bag).filter((r) => str(r.name)).map((r) => ({ name: str(r.name), values: cols.map((_, i) => str(list(r.values)[i])), wrong: Number.isInteger(r.wrong) && cols[r.wrong as number] !== undefined ? r.wrong as number : cols.indexOf(str(r.wrong)) }));
  const title = str(c.title);
  return { id: str(c.id) || title, at: str(c.at), title, stamp: str(c.stamp), ok: c.ok === true, says: str(c.says), table: cols.length && rows.length ? { cols, rows } : null, post: str(c.post), lines: readLines(c.lines) };
}
function readTour(v: unknown): Tour | null {
  const t = bag(v), url = str(t.url), ask = Number.isSafeInteger(t.ask) && (t.ask as number) > 0 ? t.ask as number : 1;
  if (t.state === "ready") return url ? { state: "ready", url, note: str(t.note), ask } : null;
  return t.state === "making" || t.state === "failed" ? { state: t.state, url: "", note: str(t.note), ask } : null;
}

export function readBlock(v: unknown): Block {
  const b = bag(v);
  if (b.type === "code") {
    const traces = list(b.traces).slice(0, 3).map((t) => ({ name: str(bag(t).name) || str(t), note: str(bag(t).note) }));
    const lines = (rows: unknown) => readLines(rows, traces);
    const states = (list(b.states).length ? list(b.states) : [{ name: "", lines: b.lines }]).map((s) => ({ name: str(bag(s).name), lines: lines(bag(s).lines) })).filter((s) => s.lines.length);
    if (!states.length) return plain(v);
    const end = bag(b.end);
    return { type: "code", name: str(b.name), file: str(b.file), traces, states, end: traces.length && (end.title || end.text) ? { title: str(end.title), text: str(end.text) } : null, passed: b.passed === true };
  }
  if (b.type === "strips") {
    const items = list(b.items).map(bag).map((i) => ({ name: str(i.name), size: Number(str(i.size)), cut: i.cut === true })).filter((i) => i.name && Number.isFinite(i.size) && i.size > 0);
    return items.length ? { type: "strips", unit: str(b.unit), items } : plain(v);
  }
  if (b.type === "progress") {
    const step = (s: Bag): Step => ({
      name: str(s.name), state: stateOf(s.state), note: str(s.note), stamp: str(s.stamp),
      points: list(s.points).map(bag).map((p) => ({ name: str(p.name), code: str(p.code) })).filter((p) => p.name).slice(0, 12),
    });
    const steps = list(b.steps).map((s) => (Array.isArray(s) ? s : [s]).map(bag).map(step).filter((x) => x.name).slice(0, 4)).filter((s) => s.length);
    return steps.length ? { type: "progress", steps } : plain(v);
  }
  if (b.type === "agents") {
    const items = list(b.items).map(bag).filter((a) => str(a.name)).map((a) => ({ name: str(a.name), state: stateOf(a.state), says: str(a.says), stamp: str(a.stamp), ok: a.ok === true, line: str(a.line) }));
    return items.length ? { type: "agents", items } : plain(v);
  }
  if (b.type === "findings") {
    const items = list(b.items).map(bag).filter((f) => str(f.says)).map((f) => ({ says: str(f.says), at: str(f.at), by: names(f.by), stamp: str(f.stamp), ok: f.ok === true }));
    return items.length ? { type: "findings", items } : plain(v);
  }
  if (b.type === "review") {
    const comments = list(b.comments).map(bag).filter((c) => str(c.title)).map(readComment), ids = new Set<string>();
    // Each answer is kept by its comment's id, so two comments never share one.
    for (const c of comments) {
      for (let k = 2, id = c.id; ids.has(c.id); k++) c.id = `${id} ${k}`;
      ids.add(c.id);
    }
    const files = list(b.files).map(bag).map((f) => ({ name: str(f.name), lines: readLines(f.lines) })).filter((f) => f.name && f.lines.length);
    return comments.length ? { type: "review", verdict: str(b.verdict), tour: readTour(b.tour), files, comments } : plain(v);
  }
  if (b.type === "decision") {
    const options = list(b.options).map((o) => ({ label: str(bag(o).label) || str(o), text: str(bag(o).text) })).filter((o) => o.label);
    return options.length || str(b.question).trim() ? { type: "decision", question: str(b.question), options, at: str(b.at), by: names(b.by) } : plain(v);
  }
  if (b.type === "action") {
    const tool = str(b.tool), command = str(b.command).trim();
    if (tool) return { type: "action", tool, text: toolText(tool, b.input), why: str(b.why) };
    return command ? { type: "action", tool: "", text: command, why: str(b.why) } : plain(v);
  }
  return b.type === "text" || typeof v === "string" ? { type: "text", text: str(b.text) || str(v) } : plain(v);
}

/** Which line of a code block "claims.ts:41" or "41" means, or -1. Lines without numbers are counted from 1. */
export function placeOf(block: Block, at: string, state = 0): number {
  return block.type === "code" ? lineOf(block.file, block.states[Math.min(state, block.states.length - 1)].lines, at) : -1;
}
function lineOf(name: string, lines: Line[], at: string): number {
  const m = /^(?:(.+):)?(\d+)$/.exec(at.trim());
  if (!m) return -1;
  const [, file, n] = m;
  if (file && name !== file && !name.endsWith(`/${file}`)) return -1;
  if (!lines.some((l) => l.n)) return Number(n) <= lines.length ? Number(n) - 1 : -1;
  // A diff shows the removed line 41 above the added one. A place means the line the change leaves.
  const kept = lines.findIndex((l) => l.n === n && !l.isOld);
  return kept >= 0 ? kept : lines.findIndex((l) => l.n === n);
}

// ---- A review

type Review = Extract<Block, { type: "review" }>;
/** A run of lines the diff shows together, and under each line the numbers of the comments on it, counted from 0. */
export type Hunk = { lines: Line[]; under: number[][] };
/**
 * What a review draws. Only a part of the diff with a comment on it is here: a line with `gap` starts a new part. A comment
 * whose place isn't in any file is in `body`, by its number from 0, and is drawn with its own lines.
 */
export function reviewParts(block: Review): { body: number[]; files: { name: string; hunks: Hunk[] }[] } {
  const fileOf = (at: string) => at.slice(0, Math.max(0, at.lastIndexOf(":"))).trim();
  // A comment has one place: the file its place names in full, or else the first one whose path ends with it.
  const places = block.comments.map((c) => {
    const found = block.files.map((f, k) => ({ k, i: lineOf(f.name, f.lines, c.at) })).filter((p) => p.i >= 0);
    return found.find((p) => block.files[p.k].name === fileOf(c.at)) ?? found[0] ?? null;
  });
  const files = block.files.map((f, at) => {
    const hunks: Hunk[] = [];
    f.lines.forEach((line, i) => {
      if (!i || line.gap) hunks.push({ lines: [], under: [] });
      hunks.at(-1)!.lines.push(line), hunks.at(-1)!.under.push(places.flatMap((p, k) => (p?.k === at && p.i === i ? [k] : [])));
    });
    return { name: f.name, hunks: hunks.filter((k) => k.under.some((u) => u.length)) };
  }).filter((f) => f.hunks.length);
  return { body: places.flatMap((p, k) => (p ? [] : [k])), files };
}
/** The comments' numbers from 0 in the order the page shows them: the review body, then each file from its top. */
export function reviewOrder(block: Review): number[] {
  const { body, files } = reviewParts(block);
  return [...body, ...files.flatMap((f) => f.hunks.flatMap((k) => k.under.flat()))];
}

/** Names a comment by its id and the words to post, so an answer never counts for words the agent wrote after it. */
export const reviewKey = (c: Comment): string => answerKey("review", c.id, c.post);
/** What the desk keeps for a comment the person wants posted: the word, then their text. A dropped one is kept as "drop". */
export const postSaid = (text: string): string => `post\n${text}`;
/** A comment's state, from the desk's answer for it. An answer Orca refused never reached the chat, so nothing is decided. */
export function decisionOf(answer: Answer | undefined): { state: "undecided" | "post" | "dropped"; text: string } {
  if (!answer || answer.phase === "refused" || answer.phase === "held") return { state: "undecided", text: "" };
  if (answer.said === "drop") return { state: "dropped", text: "" };
  return answer.said.startsWith("post\n") ? { state: "post", text: answer.said.slice(5) } : { state: "undecided", text: "" };
}
export function reviewCount(block: Review, answers: Answers): { post: number; dropped: number; undecided: number } {
  const count = { post: 0, dropped: 0, undecided: 0 };
  for (const c of block.comments) count[decisionOf(answers[reviewKey(c)]).state]++;
  return count;
}
/** The id of the next comment with no answer, looking down the page from the one with id `after` and round to the top. "" when all have one. */
export function nextUndecided(block: Review, answers: Answers, after: string): string {
  const all = reviewOrder(block).map((i) => block.comments[i]), from = all.findIndex((c) => c.id === after) + 1;
  return [...all.slice(from), ...all.slice(0, from)].find((c) => decisionOf(answers[reviewKey(c)]).state === "undecided")?.id ?? "";
}
const named = (block: Review, i: number) => `review comment ${i + 1}, "${block.comments[i].title}"${block.comments[i].at ? ` (${block.comments[i].at})` : ""}`;
/** What the chat is told about one comment. `said` is what the desk keeps: "drop", or `postSaid` of the text. */
export const reviewMessage = (block: Review, i: number, said: string): string =>
  (said === "drop" ? `${named(block, i)}: drop it. Don't post it.` : `${named(block, i)}: post it with exactly this text:\n\n${said.slice(5)}`);
export const reviewNote = (block: Review, i: number, said: string): string => `my note on ${named(block, i)}. Change the comment on the sheet, and don't post it yet:\n\n${said}`;
/** Names a note by the comment's words, so the same note on a rewritten comment is a new one. */
export const noteKey = (c: Comment): string => answerKey("note", "review", c.id, c.post);

/** What the chat is told when the person asks for a tour. `ask` counts the asks, so the page knows which one a tour answers. */
export const tourAsk = (ask: number): string => `make a tour of this pull request, all on this computer. SHEET.md says how, under "A tour". Set the review block's "tour" to { "state": "making", "ask": ${ask} } before you start, and keep "ask": ${ask} in it when it's ready or failed.`;
/**
 * Where a review's tour stands. The agent writes making, ready and failed in the file, with the number of the ask it answers.
 * "asked" means an ask reached the chat and the file doesn't answer it yet. `key` and `ask` are for the next ask: one that
 * was refused or lost keeps its number, so it can be sent again.
 */
export function tourOf(block: Review, answers: Answers): { state: "none" | "asked" | Tour["state"]; url: string; note: string; key: string; ask: number } {
  const key = (n: number) => answerKey("review", "tour", String(n)), arrived = (a: Answer | undefined) => a?.phase === "sent" || a?.phase === "sending";
  let asks = 0;
  while (arrived(answers[key(asks + 1)])) asks++;
  const { tour } = block, waits = asks > (tour?.ask ?? 0);
  return { state: waits ? "asked" : tour?.state ?? "none", url: waits ? "" : tour?.url ?? "", note: waits ? "" : tour?.note ?? "", key: key(asks + 1), ask: asks + 1 };
}

/** The one message that carries every comment on the plan, and the start when `go` is set. `said` is by step id. */
export function stepsMessage(plan: Stage[], said: Record<string, string>, go: boolean, begun = false): string {
  const notes = plan.flatMap((s, i) => (said[s.id] ? [`Step ${i + 1}, ${s.name}: ${said[s.id]}`] : []));
  if (!notes.length) return "start.";
  return `${go ? "start, with these comments." : begun ? "updated comments on the plan." : "my comments on the plan. Change the plan on the sheet, and don't start yet."}\n\n${notes.join("\n")}`;
}

/** What the person reviewed. The separate receipt key stays stable across edits and upgrades. */
export const planVersion = (plan: Stage[]) => JSON.stringify(plan.map(({ blocks, log, ...step }) => step));

/** The key of a Start click. It changes with the step names and with each step that gets done, so a plan that stops halfway can be started again. */
export function startKey(plan: Stage[]): string {
  const done = plan.filter((s) => s.state === "done").length;
  return answerKey("step", "start", ...plan.map((s) => s.name), ...(done ? [`${done} done`] : []));
}

/** How long a sent Start is given to get the chat going before it can be pressed again. */
export const START_WAIT_MS = 60_000;

/**
 * What the header offers for a plan: Start, the stamp that Start was sent, or nothing.
 * A plan that hasn't begun has Start once its questions are answered. Once a step is done or a Start went out, it comes back whenever the chat isn't working
 * with steps left and nothing asked, so "Waiting for you" always has something to click. A Start the chat took and then sat on
 * can be pressed again after a minute.
 */
export function startOf(plan: Stage[], answers: Answers, stamp: string | null, asked: number, now = Date.now()): "start" | "sent" | null {
  if (!plan.some((s) => s.state === "next") || plan.some((s) => s.state === "now")) return null;
  const sent = (a?: Answer) => a?.phase === "sent" || a?.phase === "sending", mine = answers[startKey(plan)];
  const stopped = stamp !== "WORKING" && stamp !== "DONE" && !asked;
  if (mine?.phase === "sending" || (mine?.phase === "sent" && !(stopped && now - Date.parse(mine.at) >= START_WAIT_MS))) return "sent";
  if (asked) return null;
  const begun = plan.some((s) => s.state === "done") || Object.entries(answers).some(([key, a]) => key.startsWith('["step","start",') && sent(a));
  return begun && !stopped ? null : "start";
}

/** A stamp that counts, like "110/222", is shown in words with a bar. */
export function tally(stamp: string): { done: number; of: number } | null {
  const m = /^\s*([\d,]+)\s*(?:\/|of)\s*([\d,]+)\s*$/.exec(stamp);
  if (!m) return null;
  const [done, of] = [m[1], m[2]].map((n) => Number(n.replaceAll(",", "")));
  return of > 0 && done <= of ? { done, of } : null;
}

/** The exact text a person approves for an MCP tool. Keys are sorted, so the same input always gives the same text. */
export function toolText(tool: string, input: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v;
  return `${tool} ${JSON.stringify(sorted(input ?? {}))}`;
}

/** Characters that show as nothing, or turn the text around, could make the person approve something they didn't see. */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;
export const hides = (text: string): boolean => text.search(HIDDEN) >= 0;
export const visible = (text: string): string => text.replace(HIDDEN, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** Names a question by its words, so an answer never counts for a question that was reworded after it. */
export const answerKey = (kind: "decision" | "action" | "note" | "strips" | "step" | "review" | "chat", ...wording: string[]): string => JSON.stringify([kind, ...wording]);

export type Answer = {
  said: string; at: string;
  /** held waits on the sheet until the person sends it. sent only once Orca said the chat took it. unsure means Orca's answer was lost. */
  phase: "held" | "sending" | "sent" | "refused" | "unsure";
  error?: string;
};
export type Answers = Record<string, Answer>;
