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
export type Block =
  | { type: "text"; text: string }
  | { type: "code"; name: string; file: string; traces: { name: string; note: string }[]; states: { name: string; lines: Line[] }[]; end: { title: string; text: string } | null; passed: boolean }
  | { type: "strips"; unit: string; items: { name: string; size: number; cut: boolean }[] }
  | { type: "progress"; steps: Step[][] }
  | { type: "agents"; items: Agent[] }
  | { type: "findings"; items: Finding[] }
  | { type: "decision"; question: string; options: Option[]; at: string; by: string[] }
  | { type: "action"; text: string; tool: string; why: string };
export type Sheet = { kind: "sheet"; quest: number | null; launch: string; title: string; plan: Stage[]; blocks: Block[] } & Brief;
export type File = { kind: "wall" } | Sheet | { kind: "broken"; why: string };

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
  const quest = Number(doc.quest);
  return { kind: "sheet", quest: Number.isSafeInteger(quest) && quest > 0 ? quest : null, launch: str(doc.launch), title: str(doc.title), impact: str(doc.impact), status: str(doc.status), needs: str(doc.needs), plan: list(doc.plan).map(bag).filter((s) => str(s.name)).map(readStage), blocks: list(doc.blocks).map(readBlock) };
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

export function readBlock(v: unknown): Block {
  const b = bag(v);
  if (b.type === "code") {
    const traces = list(b.traces).slice(0, 3).map((t) => ({ name: str(bag(t).name) || str(t), note: str(bag(t).note) }));
    const lines = (rows: unknown): Line[] =>
      list(rows).map((r) => {
        const l = typeof r === "string" ? { code: r } as Bag : bag(r);
        const each = (x: unknown) => traces.map((_, i) => str(list(x)[i]));
        const trace = (x: unknown) => traces.findIndex((t) => t.name === x);
        return { n: str(l.n), code: str(l.code), values: each(l.values), stops: each(l.stops), circle: trace(l.circle), wrong: trace(l.wrong), say: str(l.say), isNew: l.new === true, isOld: l.old === true, gap: l.gap === true };
      });
    const states = (list(b.states).length ? list(b.states) : [{ name: "", lines: b.lines }]).map((s) => ({ name: str(bag(s).name), lines: lines(bag(s).lines) })).filter((s) => s.lines.length);
    if (!states.length) return plain(v);
    const end = bag(b.end);
    return { type: "code", name: str(b.name), file: str(b.file), traces, states, end: traces.length && (end.title || end.text) ? { title: str(end.title), text: str(end.text) } : null, passed: b.passed === true };
  }
  if (b.type === "strips") {
    const items = list(b.items).map(bag).map((i) => ({ name: str(i.name), size: Number(i.size), cut: i.cut === true })).filter((i) => i.name && i.size > 0);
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
  if (b.type === "decision") {
    const options = list(b.options).map((o) => ({ label: str(bag(o).label) || str(o), text: str(bag(o).text) })).filter((o) => o.label);
    return options.length ? { type: "decision", question: str(b.question), options, at: str(b.at), by: names(b.by) } : plain(v);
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
  const m = /^(?:(.+):)?(\d+)$/.exec(at.trim());
  if (!m || block.type !== "code") return -1;
  const [, file, n] = m, lines = block.states[Math.min(state, block.states.length - 1)].lines;
  if (file && block.file !== file && !block.file.endsWith(`/${file}`)) return -1;
  return lines.some((l) => l.n) ? lines.findIndex((l) => l.n === n) : Number(n) <= lines.length ? Number(n) - 1 : -1;
}

/** The one message that carries every comment on the plan, and the start when `go` is set. `said` is by step id. */
export function stepsMessage(plan: Stage[], said: Record<string, string>, go: boolean): string {
  const notes = plan.flatMap((s, i) => (said[s.id] ? [`Step ${i + 1}, ${s.name}: ${said[s.id]}`] : []));
  if (!notes.length) return "start.";
  return `${go ? "start, with these comments." : "my comments on the plan. Change the plan on the sheet, and don't start yet."}\n\n${notes.join("\n")}`;
}

/** The key of a Start click. It changes with the step names and with each step that gets done, so a plan that stops halfway can be started again. */
export function startKey(plan: Stage[]): string {
  const done = plan.filter((s) => s.state === "done").length;
  return answerKey("step", "start", ...plan.map((s) => s.name), ...(done ? [`${done} done`] : []));
}

/** How long a sent Start is given to get the chat going before it can be pressed again. */
export const START_WAIT_MS = 60_000;

/**
 * What the header offers for a plan: Start, the stamp that Start was sent, or nothing.
 * A plan that hasn't begun always has Start. Once a step is done or a Start went out, it comes back whenever the chat isn't working
 * with steps left and nothing asked, so "Waiting for you" always has something to click. A Start the chat took and then sat on
 * can be pressed again after a minute.
 */
export function startOf(plan: Stage[], answers: Answers, stamp: string | null, asked: number, now = Date.now()): "start" | "sent" | null {
  if (!plan.some((s) => s.state === "next") || plan.some((s) => s.state === "now")) return null;
  const sent = (a?: Answer) => a?.phase === "sent" || a?.phase === "sending", mine = answers[startKey(plan)];
  const stopped = stamp !== "WORKING" && stamp !== "DONE" && !asked;
  if (mine?.phase === "sending" || (mine?.phase === "sent" && !(stopped && now - Date.parse(mine.at) >= START_WAIT_MS))) return "sent";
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
export const answerKey = (kind: "decision" | "action" | "note" | "strips" | "step", ...wording: string[]): string => JSON.stringify([kind, ...wording]);

export type Answer = {
  said: string; at: string;
  /** held waits on the sheet until the person sends it. sent only once Orca said the chat took it. unsure means Orca's answer was lost. */
  phase: "held" | "sending" | "sent" | "refused" | "unsure";
  error?: string;
};
export type Answers = Record<string, Answer>;
