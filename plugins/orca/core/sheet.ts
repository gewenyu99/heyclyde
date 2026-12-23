// Reads a .clyde file for the page. Agents write these by hand, so every field may be missing or of the wrong type, and a block
// that can't be drawn becomes plain text. SHEET.md describes the format.

export type Line = { code: string; values: string[]; stops: string[]; circle: number; say: string; isNew: boolean; gap: boolean };
export type Point = { name: string; code: string };
export type Step = { name: string; state: "done" | "now" | "next"; note: string; stamp: string; points: Point[] };
/** A sheet's first lines: how bad it is, where the work stands, and what the person has to do. Older sheets have none. */
export type Brief = { impact: string; status: string; needs: string };
export type Option = { label: string; text: string };
export type Block =
  | { type: "text"; text: string }
  | { type: "code"; name: string; file: string; traces: { name: string; note: string }[]; states: { name: string; lines: Line[] }[]; end: { title: string; text: string } | null; passed: boolean }
  | { type: "strips"; unit: string; items: { name: string; size: number; cut: boolean }[] }
  | { type: "progress"; steps: Step[][] }
  | { type: "decision"; question: string; options: Option[] }
  | { type: "action"; text: string; tool: string; why: string };
export type Sheet = { kind: "sheet"; quest: number | null; launch: string; title: string; blocks: Block[] } & Brief;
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
  return { kind: "sheet", quest: Number.isSafeInteger(quest) && quest > 0 ? quest : null, launch: str(doc.launch), title: str(doc.title), impact: str(doc.impact), status: str(doc.status), needs: str(doc.needs), blocks: list(doc.blocks).map(readBlock) };
}

const plain = (v: unknown): Block => ({ type: "text", text: typeof v === "string" ? v : str(bag(v).text) || JSON.stringify(v, null, 2) });

export function readBlock(v: unknown): Block {
  const b = bag(v);
  if (b.type === "code") {
    const traces = list(b.traces).slice(0, 3).map((t) => ({ name: str(bag(t).name) || str(t), note: str(bag(t).note) }));
    const lines = (rows: unknown): Line[] =>
      list(rows).map((r) => {
        const l = typeof r === "string" ? { code: r } as Bag : bag(r);
        const each = (x: unknown) => traces.map((_, i) => str(list(x)[i]));
        return { code: str(l.code), values: each(l.values), stops: each(l.stops), circle: traces.findIndex((t) => t.name === l.circle), say: str(l.say), isNew: l.new === true, gap: l.gap === true };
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
      name: str(s.name), state: s.state === "done" || s.state === "now" ? s.state : "next", note: str(s.note), stamp: str(s.stamp),
      points: list(s.points).map(bag).map((p) => ({ name: str(p.name), code: str(p.code) })).filter((p) => p.name).slice(0, 12),
    });
    const steps = list(b.steps).map((s) => (Array.isArray(s) ? s : [s]).map(bag).map(step).filter((x) => x.name).slice(0, 4)).filter((s) => s.length);
    return steps.length ? { type: "progress", steps } : plain(v);
  }
  if (b.type === "decision") {
    const options = list(b.options).map((o) => ({ label: str(bag(o).label) || str(o), text: str(bag(o).text) })).filter((o) => o.label);
    return options.length ? { type: "decision", question: str(b.question), options } : plain(v);
  }
  if (b.type === "action") {
    const tool = str(b.tool), command = str(b.command).trim();
    if (tool) return { type: "action", tool, text: toolText(tool, b.input), why: str(b.why) };
    return command ? { type: "action", tool: "", text: command, why: str(b.why) } : plain(v);
  }
  return b.type === "text" || typeof v === "string" ? { type: "text", text: str(b.text) || str(v) } : plain(v);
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
export const answerKey = (kind: "decision" | "action" | "note" | "strips", ...wording: string[]): string => JSON.stringify([kind, ...wording]);

export type Answer = {
  said: string; at: string;
  /** sent only once Orca said the chat took it. unsure means Orca's answer was lost. */
  phase: "sending" | "sent" | "refused" | "unsure";
  error?: string;
};
export type Answers = Record<string, Answer>;
