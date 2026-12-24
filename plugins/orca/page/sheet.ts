// A sheet: the work on one quest, drawn from the file its agent writes, and answered by clicking.
import { type Answer, answerKey, type Answers, type Block, type Entry, hides, type Made, placeOf, readFile, type Sheet, type Stage, type Step, stepsMessage, tally, visible } from "../core/sheet.ts";
import type { SheetData } from "../worker.ts";
import type { Commit, Piece } from "../core/made.ts";
import type { Did } from "../core/record.ts";
import { ask, clock, face, h, svg } from "./dom.ts";
import { planEl } from "./plan.ts";
import { reviewEl, type ReviewView } from "./review.ts";

type Code = Extract<Block, { type: "code" }>;
type Strips = Extract<Block, { type: "strips" }>;
type Progress = Extract<Block, { type: "progress" }>;
type Action = Extract<Block, { type: "action" }>;
type Decision = Extract<Block, { type: "decision" }>;
type Agents = Extract<Block, { type: "agents" }>;
type Findings = Extract<Block, { type: "findings" }>;
/** Whose log it is: these steps', or one agent's. */
type Of = { steps: string[] } | { agent: string };

const STAMPS: Record<Answer["phase"], [string, string]> = { held: ["NOT SENT YET", "dim"], sending: ["SENDING", "dim"], sent: ["SENT", ""], refused: ["NOT SENT", "bad"], unsure: ["COULDN'T CONFIRM", "bad"] };
const stamp = (text: string, kind = "", more = {}) => h("i", { class: `stamp ${kind}`, ...more, style: `font-style:normal;${(more as { style?: string }).style ?? ""}` }, text);
/** How a step is drawn and said: a pen tick, the pencil that's still writing, or a ring nobody has filled in. */
const STATES: Record<Step["state"], [string, string]> = {
  done: ["Done", "M3 11C5 12.5 7 15 8 17.5C10.5 11 14 6.5 19 3"],
  now: ["Running", "M4 18L5.2 13.6L14.6 3.6C15.6 2.6 18.4 5.2 17.4 6.3L8.2 16.6ZM5.2 13.6L8.2 16.6M13 5.4L15.8 8"],
  next: ["Not started", "M11 3.5C15.5 3.2 18.6 6.6 18.5 11C18.4 15.4 15.2 18.6 10.8 18.5C6.4 18.4 3.4 15 3.5 10.8C3.6 6.8 6.6 3.8 11 3.5"],
};
const mark = (state: Step["state"]) => svg("svg", { class: `mark ${state}`, viewBox: "0 0 22 22", "aria-hidden": "true" }, svg("path", { d: STATES[state][1] }));
const bubble = () => svg("svg", { class: "bubble", viewBox: "0 0 20 19", "aria-hidden": "true" }, svg("path", { d: "M3 2Q10 1 17 2Q19 7 17.5 13Q13 14 9 13.5L4.5 17.5L5 13.3L2.5 13Q1 7 3 2Z" }));
/** A pen circle around one value. It stretches with the value, so nothing has to be measured. */
const circle = (red: boolean) => svg("svg", { class: `pen circ${red ? " red" : ""}`, viewBox: "0 0 100 42", preserveAspectRatio: "none", "aria-hidden": "true" }, svg("path", { d: "M50 5C24 1 4 9 5 21C6 34 28 39 54 37C80 35 97 28 95 17C93 6 66 1 38 6" }));
/** Text with a name too long for a column may wrap anywhere. Other text keeps its words whole. */
const unbroken = (text: string) => (text.split(/\s+/).some((w) => w.length > 16) ? " any" : "");
/** The number that ties a finding to its line of code. */
const nr = (n: number) => h("i", { class: "nr" }, String(n));
/** Beside the chat there's less room, so a step that hasn't started is one line until it's opened. */
const NARROW = matchMedia("(max-width: 860px)");

export function showSheet(root: HTMLElement, first: string) {
  let sheet: Sheet | null = null, broken = "", raw = "";
  let data: SheetData = { linked: false, stamp: null, answers: {} };
  /** Which state each code block shows, which line is being written on, the person's own marks on strips, and the point shown. */
  const shown = new Map<number, number>(), marks = new Map<string, boolean>(), points = new Map<number, string>(), unfolded = new Set<number>(), flipped = new Set<string>(), logs = new Map<string, { cmd?: string; text: string; cut: boolean }>();
  /** The logs from the chat's record: how long each is, and the ones that were opened. */
  const lists = new Map<string, { did: Did[]; error?: string }>(), reading = new Set<string>();
  let counts: Record<string, number> = {}, commits: Commit[] = [], agents: { id: string; name: string; step: string }[] = [];
  /** The pictures on the page. Each keeps its element, so a redraw doesn't make it blink. */
  const pictures = new Map<string, { img: HTMLImageElement; fresh: boolean; error: string }>();
  let writing: { key: string; draft: string } | null = null, says = "", later = true;
  const live = () => data.linked && Boolean(sheet?.launch);
  const answered = (key: string) => data.answers[key];

  async function reply(key: string, said: string, send: () => Promise<Answer>) {
    if (!live() || answered(key)?.phase === "sending") return;
    data.answers = { ...data.answers, [key]: { said, at: "", phase: "sending" } };
    says = "";
    draw();
    try {
      data.answers = { ...data.answers, [key]: await send() };
    } catch (e) {
      data.answers = { ...data.answers, [key]: { said, at: "", phase: "refused", error: (e as Error).message } };
    }
    says = answered(key)?.error ?? "";
    draw();
  }
  const answer = (key: string, said: string, message: string) => reply(key, said, () => ask<Answer>("sheet.answer", { launch: sheet!.launch, key, said, message }));

  /** Answers to click. The one that was chosen carries the stamp. */
  const choices = (key: string, options: { said: string; label: string; text: string; go?: () => void }[]) => {
    const now = answered(key);
    return options.map((o) => {
      const on = now?.said === o.said, [text, kind] = now ? STAMPS[now.phase] : ["", ""];
      return h("button", { class: `opt${now && !on ? " off" : ""}`, disabled: !live() || !o.go, "aria-pressed": String(on), onclick: o.go }, h("b", null, o.label), o.text ? h("span", null, o.text) : null, on ? stamp(text, kind) : null);
    });
  };

  /** A line to write on. What's written stays through every redraw, and Enter or the button sends it. */
  function field(key: string, id: string, label: string, button: string, go: (said: string) => void, more: Node | null = null) {
    const input = h("input", { type: "text", "aria-label": label, placeholder: label, "data-focus": id }) as HTMLInputElement;
    if (writing?.key === key) input.value = writing.draft;
    input.oninput = () => void (writing = { key, draft: input.value });
    input.onkeydown = (e) => void (e.key === "Escape" && (writing = null, draw()));
    return h("form", { class: "field", onsubmit: (e: Event) => {
      e.preventDefault();
      const said = input.value.trim();
      if (said) writing = null, go(said);
      else input.focus();
    } }, input, more, h("button", { class: "lift" }, button));
  }
  const write = (key: string, id: string) => {
    writing = { key, draft: "" }, draw();
    root.querySelector<HTMLInputElement>(`[data-focus="${CSS.escape(id)}"]`)?.focus();
  };
  /** The person's words on a line, a step or an agent, with whether they arrived. */
  const saidEl = (key: string, ...more: (Node | null)[]) => {
    const note = answered(key);
    return note ? h("div", { class: `said ${note.phase}` }, h("p", null, note.said), stamp(...STAMPS[note.phase]), ...more) : null;
  };

  // ---- Plan

  const stepKey = (s: Stage) => answerKey("step", s.id);
  const started = () => sheet!.plan.some((s) => s.state === "now" || s.state === "done");
  const waitingNotes = () => sheet!.plan.filter((s) => answered(stepKey(s))?.phase === "held");
  const startKey = () => answerKey("step", "start", ...sheet!.plan.map((s) => s.name));

  /** Before the start a comment waits on the sheet. After it, a comment goes at once and says when to read it. */
  async function comment(s: Stage, said: string) {
    const key = stepKey(s), { plan, launch } = sheet!, now = plan.findIndex((x) => x.state === "now");
    if (started()) {
      const when = later && now >= 0 ? `Read this after step ${now + 1}, ${plan[now].name}, is done.` : "Read this now.";
      return answer(key, said, `my comment on step ${plan.indexOf(s) + 1}, ${s.name}:\n\n${said}\n\n${when}`);
    }
    try {
      const held = await ask<Answer>("sheet.hold", { launch, key, said });
      const { [key]: _, ...rest } = data.answers;
      data.answers = said ? { ...rest, [key]: held } : rest, says = "";
    } catch (e) {
      // Nothing was kept, so the words go back where they were typed.
      writing = { key, draft: said }, says = (e as Error).message;
    }
    draw();
  }
  /** Sends every waiting comment, and the start with them when `go` is set. */
  function sendPlan(go: boolean) {
    const notes = waitingNotes(), said = Object.fromEntries(notes.map((s) => [s.id, answered(stepKey(s)).said])), message = stepsMessage(sheet!.plan, said, go);
    const key = go ? startKey() : answerKey("step", "send", message);
    void reply(key, go ? "start" : "send", () => ask<Answer>("sheet.answer", { launch: sheet!.launch, key, said: go ? "start" : "send", message, held: notes.map(stepKey) }));
  }
  const whenEl = () => h("span", { class: "when", role: "radiogroup", "aria-label": "When it's read" }, ...([[false, "Now"], [true, "After this step"]] as const).map(([v, text]) =>
    h("label", null, h("input", { type: "radio", name: "when", checked: later === v, onchange: () => void (later = v) }), text)));
  const running = () => sheet!.plan.some((s) => s.state === "now");

  /** What the person said on a step, and what they can do about it. */
  function stepTools(s: Stage): (Node | null)[] {
    const key = stepKey(s), note = answered(key), id = `step.${s.id}`, skip = s.state === "skipped" ? ["Put it back", "Put this step back."] : s.optional && s.state === "next" ? ["Skip", "Skip this step."] : null;
    const open = writing?.key === key, link = (text: string, go: () => void) => h("button", { class: "link", onclick: go }, text);
    const held = note?.phase === "held" && live() ? [link("Edit", () => (write(key, id), writing = { key, draft: note.said }, draw())), link("Remove", () => void comment(s, ""))] : [];
    return [open ? null : saidEl(key, ...held), s.changed && !started() ? h("small", null, s.changed) : null,
      !live() ? null : open ? field(key, id, `Comment on step ${sheet!.plan.indexOf(s) + 1}`, "Add", (said) => void comment(s, said), started() && running() ? whenEl() : null) : null,
      !live() || open || held.length ? null : h("span", { class: "tools" }, skip ? link(skip[0], () => void comment(s, skip[1])) : null,
        h("button", { class: "talk", title: "Comment on this step", "aria-label": `Comment on ${s.name}`, "data-focus": `talk.${s.id}`, onclick: () => write(key, id) }, bubble()))];
  }

  // ---- Code

  /** `tags` are the numbers of the findings on each line. */
  function codeEl(block: Code, n: number, tags = new Map<number, number[]>()): HTMLElement {
    const at = Math.min(shown.get(n) ?? 0, block.states.length - 1), { lines } = block.states[at];
    // The code is as wide as its longest line, up to half the panel, and a value's column is never narrower than its longest word.
    // A note always has room for a sentence. `need` is the width all of that takes, in ems. A panel with less puts the values and the notes under their line.
    const numbered = lines.some((l) => l.n), longest = Math.max(...lines.map((l) => l.code.length)) + (numbered ? 9 : 5), notes = lines.some((l) => l.say && l.wrong < 0);
    const values = block.traces.map((t, i) => Math.min(24, Math.max(t.name.length, ...lines.map((l) => (l.values[i] ?? "").length))) * .6 + 2);
    const need = values.length || notes ? Math.ceil(Math.min(longest, 46) * .6 + values.reduce((a, b) => a + b, 0) + (notes ? 16 : 2)) : 0;
    const cols = values.length ? `minmax(min(${longest}ch, 38%), min(${longest}ch, 50%))${" minmax(min-content, max-content)".repeat(values.length)} minmax(${notes ? "13em" : "0"}, 1fr)` : notes ? "fit-content(60%) minmax(14em, 1fr)" : "minmax(0, max-content) minmax(0, 1fr)";
    const box = h("div", { class: `sheet${at ? " fix" : ""}${numbered ? " nums" : ""}`, style: `--wide: ${cols}; --need: ${need}` }), grid = h("div", { class: "grid" });
    if (block.name || block.file || block.traces.length) {
      grid.append(h("div", { class: "hd" }, h("div", null, h("b", null, block.name), h("small", null, block.file ? h("span", null, block.file) : null, " ", live() ? h("span", { class: "hint" }, "Click a line to comment") : null)),
        ...block.traces.map((t) => h("div", { class: `tr${unbroken(t.name)}` }, h("b", null, t.name), h("small", null, t.note)))));
    }
    lines.forEach((line, i) => {
      const key = answerKey("note", block.file || block.name, line.code), note = answered(key);
      const where = block.file || block.name, id = `line.${n}.${i}`;
      const mine = writing?.key === key
        ? field(key, id, "Your comment on this line", "Send", (said) => void answer(key, said, `a note on this line${where ? ` of ${where}` : ""}:\n\n    ${line.code.trim()}\n\n${said}`))
        : note ? saidEl(key) : null;
      // The person's comment stands under its line, where there's room for it at any width.
      grid.append(h("div", { class: `l${line.isNew ? " new" : ""}${line.gap ? " sp" : ""}${line.wrong >= 0 ? " first" : ""}${line.isOld ? " old" : ""}` },
        h("button", { class: "ln", disabled: !live() || !line.code, onclick: () => write(key, id) },
          h("code", { style: `--tab: ${Math.min(12, /^\s*/.exec(line.code)![0].replaceAll("\t", "  ").length)}ch` }, numbered ? h("em", null, line.n) : null, line.isNew || line.isOld ? h("del", { class: "op" }, line.isNew ? "+" : "−") : null, visible(line.code) || " "),
          ...line.values.map((v, t) => h("i", { class: `v${unbroken(v)}`, "data-case": block.traces[t]?.name }, v ? h("span", { class: line.wrong === t ? "key wrong" : line.circle === t ? "key" : undefined }, visible(v), line.wrong === t || line.circle === t ? circle(line.wrong === t) : null) : null, line.stops[t] ? stamp(line.stops[t], "ok") : null))),
        h("div", { class: "say" }, line.say ? h("span", null, visible(line.say)) : null, ...(tags.get(i) ?? []).map(nr)), mine ? h("div", { class: "own" }, mine) : null));
    });
    // The note at the end is where the cases that weren't stopped arrive.
    if (block.end && (!block.traces.length || block.traces.some((_, t) => !lines.some((l) => l.stops[t])))) grid.append(h("div", { class: "s goal" }, h("b", null, block.end.title), block.end.text ? h("span", null, block.end.text) : null));
    box.append(grid);
    const pick = block.states.length > 1 ? h("div", { class: "pick" }, ...block.states.map((s, i) =>
      h("button", { "aria-pressed": String(i === at), onclick: () => (shown.set(n, i), draw()) }, s.name || `State ${i + 1}`))) : null;
    const el = h("div", null, pick, box);
    if (!block.passed) return el;
    // A check that passed is one line until the person opens it. Only what's wrong gets a full panel.
    const fold = h("details", { class: "passed", open: unfolded.has(n) },
      h("summary", null, mark("done"), h("b", null, "Passed"), h("span", null, block.name || block.file), block.name && block.file ? h("small", null, block.file) : null), el);
    fold.addEventListener("toggle", () => void ((fold as HTMLDetailsElement).open ? unfolded.add(n) : unfolded.delete(n)));
    return fold;
  }

  // ---- Agents and findings

  const count = (text: string, state: Step["state"], ok: boolean) => {
    const c = tally(text);
    return c ? h("span", { class: "count" }, `${c.done.toLocaleString("en")} of ${c.of.toLocaleString("en")}`) : text ? stamp(text, ok ? "ok" : "dim") : h("span", { class: "count" }, state === "next" ? "Waiting" : STATES[state][0]);
  };
  function agentsEl(block: Agents, code: Code | null, n: number) {
    const numbered = code?.states.some((s) => s.lines.some((l) => l.n));
    return h("section", { class: "crew" }, h("h2", null, `${block.items.length} agent${block.items.length > 1 ? "s" : ""}`), h("ol", null, ...block.items.map((a, i) => {
      const key = answerKey("note", "agent", a.name), id = `agent.${n}.${i}`;
      return h("li", { class: `ag ${a.state}` }, mark(a.state), h("b", null, visible(a.name)), count(a.stamp, a.state, a.ok), a.says || a.line ? h("p", null, visible(a.says), numbered && a.line ? h("small", null, ` Line ${a.line}`) : null) : null,
        live() ? h("button", { class: "talk", title: "Comment on this agent", "aria-label": `Comment on ${a.name}`, onclick: () => write(key, id) }, bubble()) : null,
        writing?.key === key ? field(key, id, `Comment on ${a.name}`, "Send", (said) => void answer(key, said, `my comment on the agent "${a.name}":\n\n${said}`)) : saidEl(key));
    })));
  }
  /** `from` is the number of the first one, or 0 when no code is on the sheet to point at. */
  const findingsEl = (block: Findings, others: boolean, from: number) => h("section", { class: "finds" }, h("h2", null, others ? "Other findings" : "Findings"), h("ul", null, ...block.items.map((f, i) =>
    h("li", null, from && f.at ? nr(from + block.items.slice(0, i).filter((x) => x.at).length) : null, h("div", null, h("p", null, visible(f.says)), h("span", { class: "by" }, f.at ? h("code", null, visible(f.at)) : null, " ", f.by.join(", "))), f.stamp ? stamp(f.stamp, f.ok ? "ok" : "dim") : null))));

  // ---- Strips

  function stripsEl(block: Strips) {
    const key = answerKey("strips", block.unit, ...block.items.map((i) => `${i.name} ${i.size}`)), total = block.items.reduce((a, i) => a + i.size, 0);
    const cut = (i: Strips["items"][number]) => marks.get(`${key} ${i.name}`) ?? i.cut;
    const changed = block.items.some((i) => cut(i) !== i.cut), said = block.items.map((i) => `${cut(i) ? "cut" : "keep"} ${i.name}`).join(", ");
    return h("div", null,
      h("div", { class: "cut" }, ...block.items.map((i) => h("button", { class: cut(i) ? "gone" : "", "aria-pressed": String(cut(i)), onclick: () => (marks.set(`${key} ${i.name}`, !cut(i)), draw()) },
        h("div", { class: "blk", style: `height:${Math.max(16, Math.round(i.size / total * 520))}px` },
          svg("svg", { viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": "true" }, svg("path", { class: "pen", "vector-effect": "non-scaling-stroke", d: "M6 14C30 34 66 62 95 88M93 10C70 36 34 60 5 90" }))),
        h("div", { class: "lab" }, h("b", null, i.name), h("span", null, `${i.size.toLocaleString("en")}${block.unit ? ` ${block.unit}` : ""}`))))),
      changed || answered(key) ? h("div", { class: "call" }, h("div", { class: "s ask" }, ...choices(key, [{ said, label: "Send my marks", text: "As crossed out here", go: () => void answer(key, said, `my marks on the strips: ${said}.`) }]))) : null);
  }

  // ---- Progress

  function progressEl(block: Progress, n: number) {
    const step = (s: Step, id: string) => {
      const count = tally(s.stamp), open = points.get(n)?.startsWith(`${id}.`) ? s.points[Number(points.get(n)!.slice(id.length + 1))] : null;
      return h("div", { class: `step ${s.state}` }, mark(s.state),
        h("div", { class: "what" }, h("b", null, s.name), s.stamp && !count ? stamp(s.stamp, s.state === "done" ? "ok" : "") : null),
        s.state === "done" && !count ? null : h("div", { class: "how" }, h("em", null, STATES[s.state][0]), count ? h("span", null, `${count.done.toLocaleString("en")} of ${count.of.toLocaleString("en")}`) : null,
          count ? h("div", { class: "bar", "aria-hidden": "true" }, h("i", { style: `width:${Math.round(count.done / count.of * 100)}%` })) : null),
        s.note ? h("p", null, s.note) : null,
        s.points.length ? h("div", { class: "pts" }, ...s.points.map((p, k) => {
          const key = `${id}.${k}`, on = points.get(n) === key;
          return h("button", { "aria-pressed": String(on), "data-focus": `${n}.${key}`, onclick: () => (on ? points.delete(n) : points.set(n, key), draw()) }, p.name);
        })) : null,
        open?.code ? h("pre", { class: "snip" }, visible(open.code)) : null);
    };
    // A group's line is solid ink once it's done, blue while it runs and dotted until it starts.
    const state = (g: Step[]) => (g.every((s) => s.state === "done") ? "done" : g.some((s) => s.state !== "next") ? "now" : "next");
    return h("div", { class: "prog" }, h("ol", { class: "steps", "aria-label": "What's done, running and still to come" }, ...block.steps.map((g, c) =>
      h("li", { class: `grp ${state(g)}` }, g.length > 1 ? h("small", null, "At the same time") : null, ...g.map((s, i) => step(s, `${c}.${i}`))))));
  }

  // ---- Questions

  const decisionKey = (b: Decision) => answerKey("decision", b.question, ...b.options.flatMap((o) => [o.label, o.text]));
  function decisionEl(block: Decision, n: number, num = 0) {
    const key = decisionKey(block), now = answered(key), asked = block.question ? `"${block.question}" ` : "";
    const own = now && !block.options.some((o) => o.label === now.said);
    return h("div", { class: "s ask" }, block.question ? h("h2", null, num ? nr(num) : null, visible(block.question)) : null,
      block.at || block.by.length ? h("p", { class: "by" }, block.at ? h("code", null, visible(block.at)) : null, block.by.length ? `Found by ${block.by.join(" and ")}` : null) : null,
      ...choices(key, block.options.map((o) => ({ said: o.label, label: o.label, text: o.text, go: () => void answer(key, o.label, `${asked}My answer: ${o.label}${o.text ? ` (${o.text})` : ""}.`) }))),
      own ? saidEl(key) : null, live() ? field(key, `own.${n}`, "Another answer", "Send", (said) => void answer(key, said, `${asked}My answer: ${said}`)) : null);
  }
  function actionEl(block: Action) {
    const key = answerKey("action", block.text), odd = hides(block.text);
    return h("div", { class: "s ask" }, h("h2", null, block.tool ? "Approve this?" : "Approve this command?"), h("p", null, odd ? "It has characters that don't show, so it can't be approved." : block.why || "It leaves your computer."), h("pre", { class: "cmd" }, visible(block.text)),
      ...choices(key, [
        { said: "approve", label: "Approve once", text: "", go: odd ? undefined : () => void reply(key, "approve", () => ask<Answer>("sheet.approve", { launch: sheet!.launch, key, text: block.text })) },
        { said: "no", label: "Don't run it", text: "", go: () => void answer(key, "no", `don't run this:\n\n${block.text}`) },
      ]));
  }

  /** Start, and the comments that wait. Once the run goes, comments go by themselves and neither is needed. */
  function planButtons(): (Node | null)[] {
    if (!live() || !sheet!.plan.length || started()) return [];
    const n = waitingNotes().length, go = answered(startKey()), busy = Object.values(data.answers).some((a) => a.phase === "sending");
    const sent = go && (go.phase === "sent" || go.phase === "sending");
    return [n ? h("button", { class: "lift", disabled: busy, onclick: () => sendPlan(false) }, `Send ${n} comment${n > 1 ? "s" : ""}`) : null,
      go ? stamp(go.phase === "sent" ? "START SENT" : STAMPS[go.phase][0], STAMPS[go.phase][1]) : null,
      // A start that may not have arrived can be pressed again.
      sent ? null : h("button", { class: "lift go", disabled: busy, onclick: () => sendPlan(true) }, "Start")];
  }

  /** What a review needs from the sheet. Which comment is open and what's being written stay here through every redraw. */
  const reviews: ReviewView = {
    open: new Map(), drafts: new Map(), down: new Map(), answers: () => data.answers, live, launch: () => sheet?.launch ?? "", answer, draw: () => draw(), say: (text) => (says = text, draw()),
    stamp, delivery: (a) => stamp(...STAMPS[a.phase]), circle, nr, pencil: () => mark("now"), saidEl,
  };

  // ---- Laying it out

  type Laid = Record<"pairs" | "call" | "main" | "side", HTMLElement[]>;
  /** `base` keeps the ids of one step's blocks apart from another's. In a finished step nothing can be answered any more. */
  function layout(blocks: Block[], base: number, past: boolean): Laid {
    const main: HTMLElement[] = [], side: HTMLElement[] = [], folded: HTMLElement[] = [], call: HTMLElement[] = [], pairs: HTMLElement[] = [], used = new Set<Block>();
    // Questions and findings about lines of one code block stand beside it. The same number is on the finding and on its line.
    const about = blocks.flatMap((b, n) => (b.type === "decision" && b.at && !past ? [{ b, n, at: [b.at] }] : b.type === "findings" ? [{ b, n, at: b.items.map((f) => f.at).filter(Boolean) }] : []));
    const c = blocks.findIndex((x) => x.type === "code" && !x.passed && about.some((a) => a.at.some((p) => x.states.some((_, k) => placeOf(x, p, k) >= 0))));
    if (c >= 0) {
      const code = blocks[c] as Code, tags = new Map<number, number[]>(), left: HTMLElement[] = [], asks = about.some((a) => a.b.type === "decision");
      let num = 1;
      for (const { b, n, at } of about.sort((x, y) => Number(x.b.type === "findings") - Number(y.b.type === "findings"))) {
        left.push(b.type === "decision" ? decisionEl(b, base + n, num) : findingsEl(b as Findings, asks, num));
        at.forEach((p, k) => {
          const i = placeOf(code, p, shown.get(base + c) ?? 0);
          if (i >= 0) tags.set(i, [...(tags.get(i) ?? []), num + k]);
        });
        num += at.length, used.add(b);
      }
      used.add(code), pairs.push(h("div", { class: "pair asks" }, h("div", null, ...left), codeEl(code, base + c, tags)));
    }
    blocks.forEach((b, n) => {
      if (used.has(b)) return;
      const next = blocks[n + 1];
      if (b.type === "code" && next?.type === "agents" && !b.passed) used.add(next), main.push(h("div", { class: "pair" }, codeEl(b, base + n), agentsEl(next, b, base + n + 1)));
      else if (b.type === "text") main.push(h("p", null, visible(b.text)));
      else if (b.type === "code") (b.passed ? folded : main).push(codeEl(b, base + n));
      else if (b.type === "agents") main.push(agentsEl(b, null, base + n));
      else if (b.type === "findings") main.push(findingsEl(b, false, 0));
      else if (b.type === "strips") main.push(stripsEl(b));
      else if (b.type === "progress") side.push(progressEl(b, base + n));
      // A review in the running step is answered like one under the plan.
      else if (b.type === "review") main.push(reviewEl(b, base + n, past && sheet!.plan[base / 1000 - 1]?.state !== "now", reviews));
      else if (past) main.push(askedEl(b));
      else call.push(b.type === "decision" ? decisionEl(b, base + n) : actionEl(b));
    });
    main.push(...folded);
    return { pairs, call, main, side };
  }
  const laid = ({ pairs, call, main, side }: Laid) => [...pairs, call.length ? h("div", { class: "call" }, ...call) : null,
    main.length || side.length ? h("div", { class: `work${side.length && main.length ? " two" : ""}` }, side.length ? h("div", { class: "rail" }, ...side) : null, main.length ? h("div", { class: "main" }, ...main) : null) : null].filter((e) => e !== null);

  /** A question or an action from a finished step, with what the person said. */
  function askedEl(b: Decision | Action) {
    const said = answered(b.type === "decision" ? decisionKey(b) : answerKey("action", b.text))?.said;
    return h("div", { class: "asked" }, b.type === "decision" ? h("p", null, visible(b.question)) : h("code", null, visible(b.text)), h("p", { class: said ? "mine" : "" }, !said ? "No answer on this sheet" : b.type === "decision" ? said : said === "approve" ? "You approved it" : "You said no"));
  }

  // ---- What a step made

  const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
  const commitOf = (hash: string) => commits.find((c) => hash && c.hash.startsWith(hash));
  /** What the agent put on the sheet, then the reports and commits it left out. */
  function madeOf(s: Stage): (Made & { agent?: string })[] {
    const named = new Set(sheet!.plan.flatMap((p) => p.made.map((m) => commitOf(m.commit)?.hash)));
    return [...s.made, ...agents.filter((a) => a.step === s.id).map((a) => ({ name: a.name, says: "", file: "", url: "", commit: "", agent: a.id })), ...commits.filter((c) => c.step === s.id && !named.has(c.hash)).map((c) => ({ name: "", says: "", file: "", url: "", commit: c.hash }))];
  }
  function madeLabel(s: Stage) {
    const all = madeOf(s), n = all.length, word = all.every((m) => PICTURE.test(m.file)) ? "picture" : all.every((m) => m.commit) ? "commit" : all.every((m) => m.agent) ? "report" : "result";
    return n ? `${n} ${word}${n > 1 ? "s" : ""}` : "";
  }
  const open = (what: { file: string } | { link: string }) => void ask("sheet.open", { launch: sheet!.launch, ...what }).catch((e: Error) => (says = e.message, draw()));
  /** Pictures first, side by side. Then a line for each document, commit and link. */
  function madeEl(s: Stage): HTMLElement {
    const all = madeOf(s), pics = all.filter((m) => PICTURE.test(m.file)), rest = all.filter((m) => !pics.includes(m));
    return h("section", { class: "made" },
      pics.length ? h("div", { class: "pics" }, ...pics.map((m) => {
        const got = pictureOf(m.file), name = visible(m.name || m.file.split("/").at(-1)!);
        got.img.alt = name;
        return h("button", { class: "pic", "data-focus": `pic.${s.id}.${m.file}`, title: "Open it in Orca", onclick: () => open({ file: m.file }) }, got.error ? h("p", null, got.error) : got.img, h("b", null, name), m.says ? h("span", null, visible(m.says)) : null);
      })) : null,
      rest.length ? h("ol", null, ...rest.map((m) => {
        const c = commitOf(m.commit), id = `made.${s.id}.${m.agent || m.commit || m.file || m.url}`, shown = flipped.has(id), out = logs.get(id);
        const [kind, name] = m.agent ? ["Report", m.name] : m.commit ? ["Commit", m.name || c?.says || m.commit] : m.file ? ["File", m.name || m.file.split("/").at(-1)!] : ["Link", m.name || m.url];
        const line = [h("small", null, kind), h("span", null, h("b", null, visible(name)), m.says ? ` ${visible(m.says)}` : null), h("small", null, m.agent ? "" : m.commit ? c ? `${c.files} file${c.files === 1 ? "" : "s"}, +${c.added} −${c.removed}` : "" : m.file ? "" : "Opens in Orca")];
        if (m.url && !m.file && !m.commit) return h("li", null, h("button", { class: "en", "data-focus": id, title: m.url, onclick: () => open({ link: m.url }) }, ...line));
        return h("li", null, h("button", { class: "en nm", "aria-expanded": String(shown), "data-focus": id, onclick: () => (flip(id), shown ? null : void readLog(id, m.agent ? ["sheet.output", { id: m.agent }] : m.commit ? ["sheet.diff", { commit: m.commit }] : ["sheet.file", { file: m.file }])) }, ...line),
          shown ? h("div", { class: "out" }, m.file ? h("button", { class: "peek", onclick: () => open({ file: m.file }) }, "Open it in Orca") : null,
            h("pre", { class: `text${m.agent || /\.(md|txt)$/i.test(m.file) ? " doc" : ""}`, tabindex: "0", "data-log": id }, ...(!out ? ["Reading it."] : m.commit ? diffEl(out.text) : m.agent || /\.md$/i.test(m.file) ? docEl(out.text) : [out.text || "It's empty."]), out?.cut ? "\n\nThe rest is too long to show here." : null)) : null);
      })) : null);
  }
  /** A document without its marks: headings and bold are bold, a link is its words, and a table keeps its columns. */
  const docEl = (text: string) => text.split("\n").flatMap((l) => {
    const head = /^#{1,6}\s+(.*)$/.exec(l), row = head?.[1] ?? l;
    if (/^\s*\|/.test(l)) return [h("code", null, `${l}\n`)];
    const words = row.replace(/^(\s*)[-*] /, "$1• ").replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1").split(/(\*\*[^*]+\*\*|`[^`]+`)/).map((w) => (/^\*\*.+\*\*$/.test(w) ? h("b", null, w.slice(2, -2)) : /^`.+`$/.test(w) ? h("code", null, w.slice(1, -1)) : w));
    return [...(head ? [h("b", { class: "h" }, ...words)] : words), "\n"];
  });
  const diffEl = (text: string) => text.split("\n").map((l) => (l.startsWith("diff --git") ? h("b", null, `${l.replace(/^diff --git a\/.* b\//, "")}\n`) : /^(index |--- |\+\+\+ |new file|deleted file|similarity)/.test(l) ? null : l[0] === "+" ? h("ins", null, `${l}\n`) : l[0] === "-" ? h("del", null, `${l}\n`) : `${l}\n`)).filter((l) => l !== null);
  function pictureOf(file: string) {
    const got = pictures.get(file) ?? { img: h("img", {}) as HTMLImageElement, fresh: false, error: "" };
    pictures.set(file, got);
    if (!got.fresh) got.fresh = true, turn = turn.then(() => readPicture(file, got));
    return got;
  }
  /** One part after another: Orca refuses a page that asks for too much at once. */
  let turn: Promise<void> = Promise.resolve();
  async function readPicture(file: string, got: { img: HTMLImageElement; error: string }) {
    const { launch } = sheet!;
    let data = "", type = "", error = "";
    try {
      for (let from = 0, more = true; more;) {
        const part = await ask<Piece>("sheet.file", { launch, file, from });
        if (launch !== sheet?.launch) return;
        if (part.kind !== "picture") throw new Error("It's too large to show here. Click to open it.");
        data += part.data, type = part.type, from = part.next, more = from > 0;
        if (more) await new Promise((r) => setTimeout(r, 90));
      }
      got.img.src = `data:${type};base64,${data}`;
    } catch (e) {
      error = (e as Error).message;
    }
    if (error !== got.error) got.error = error, draw();
  }

  // ---- Logs

  type Row = Omit<Entry, "file"> & { id: string; agent: string; /** What to ask for when it's opened. */ ask: [string, object] | null };
  /** An agent can keep a log on the sheet itself. Without one, the log comes from the chat's record. */
  const countOf = (s: Stage) => s.log.length || (counts[s.id] ?? 0);
  function logEl(s: Stage) {
    return s.log.length ? rowsEl("Log", s.log.map((e, i) => ({ ...e, id: `${s.id}.${i}`, agent: "", ask: e.file ? ["sheet.log", { file: e.file }] : null }))) : didEl("Log", { steps: [s.id] });
  }
  function didEl(title: string, of: Of): HTMLElement {
    const key = JSON.stringify(of), got = lists.get(key);
    if (!got) void readList(of);
    if (!got || got.error) return h("section", { class: "log" }, h("h2", null, title), h("p", null, got?.error ?? "Reading the log."));
    return rowsEl(title, got.did.map((d) => ({ ...d, at: clock(d.at), ok: false, ask: ["sheet.output", { id: d.id }] })));
  }
  /** One line for each thing that happened. A line opens on the command and its output, and an agent's on its own log too. */
  function rowsEl(title: string, rows: Row[]): HTMLElement {
    return h("section", { class: "log" }, h("h2", null, title), rows.length ? h("ol", null, ...rows.map((e) => {
      const id = `log.${e.id}`, open = flipped.has(id), out = logs.get(id);
      const line = [h("time", null, e.at), h("span", null, e.by ? h("b", { class: e.by === "You" ? "mine" : undefined }, `${visible(e.by)}: `) : null, visible(e.says)), e.stamp ? stamp(e.stamp, e.ok ? "ok" : "dim") : null];
      return h("li", null, e.cmd || e.ask ? h("button", { class: "en nm", "aria-expanded": String(open), "data-focus": id, onclick: () => (flip(id), !open && e.ask ? void readLog(id, e.ask) : null) }, ...line) : h("div", { class: "en" }, ...line),
        open ? h("div", { class: "out" }, e.cmd ? h("pre", null, h("b", null, "$ "), visible(out?.cmd || e.cmd)) : null,
          e.ask ? h("pre", { class: "text", tabindex: "0", "data-log": id }, out ? (out.cut ? "This is the end of a long output.\n\n" : "") + (out.text || "It's empty.") : "Reading it.") : null,
          e.agent ? didEl("What it did", { agent: e.agent }) : null) : null);
    })) : h("p", null, "Nothing is recorded."));
  }
  /** Read again each time it's opened, since a running command still writes to it. */
  async function readLog(id: string, [name, of]: [string, object]) {
    const { launch } = sheet!;
    const got = await ask<{ cmd?: string; text: string; cut: boolean }>(name, { launch, ...of }).catch((e: Error) => ({ text: e.message, cut: false }));
    if (launch !== sheet?.launch) return;
    logs.set(id, { ...got, text: visible(got.text ?? "This can only be opened in Orca.") });
    draw();
  }
  async function readList(of: Of) {
    const { launch } = sheet!, key = JSON.stringify(of);
    if (reading.has(key)) return;
    reading.add(key);
    const did: Did[] = [];
    let error: string | undefined;
    try {
      for (let more = true; more && launch === sheet?.launch;) {
        const part = await ask<{ did: Did[]; more: boolean }>("sheet.did", { launch, ...of, from: did.length });
        did.push(...part.did), more = part.more;
      }
    } catch (e) {
      error = (e as Error).message;
    }
    reading.delete(key);
    if (launch !== sheet?.launch) return;
    lists.set(key, { did, error });
    draw();
  }
  /** Counts each step's log, and reads the lists again that are on the page and grew. */
  async function recount() {
    const { launch } = sheet!;
    const next = await ask<{ counts: Record<string, number> }>("sheet.steps", { launch }).catch(() => null);
    // A redraw would drop the text the person is selecting.
    if (!next || launch !== sheet?.launch || getSelection()?.isCollapsed === false || JSON.stringify(next.counts) === JSON.stringify(counts)) return;
    const old = counts;
    counts = next.counts;
    for (const key of lists.keys()) {
      const of: Of = JSON.parse(key);
      if (!("steps" in of) || of.steps.some((s) => counts[s] !== old[s])) void readList(of);
    }
    draw();
  }
  /** A log stays closed until it's asked for. */
  const logLink = (id: string, n: number, el: () => HTMLElement) => (n ? h("div", { class: "rest" }, h("button", { class: "peek", "aria-expanded": String(flipped.has(id)), "data-focus": id, onclick: () => flip(id) }, `Log (${n})`), flipped.has(id) ? el() : null) : null);
  async function readMade() {
    const { launch, plan } = sheet!;
    if (!plan.length) return;
    const next = await ask<{ commits: Commit[]; agents: typeof agents }>("sheet.made", { launch, named: plan.flatMap((s) => s.made.map((m) => m.commit)).filter(Boolean) }).catch(() => null);
    if (!next || launch !== sheet?.launch || JSON.stringify([next.commits, next.agents]) === JSON.stringify([commits, agents])) return;
    ({ commits, agents } = next);
    draw();
  }
  const flip = (id: string) => (flipped.has(id) ? flipped.delete(id) : flipped.add(id), draw());
  /** The rest of a step: what it was, and what happened in it. */
  function insideEl(s: Stage): Node[] {
    const base = (sheet!.plan.indexOf(s) + 1) * 1000;
    return [madeOf(s).length ? madeEl(s) : null, ...laid(layout(s.blocks, base, true)), logLink(`log.${s.id}`, countOf(s), () => logEl(s))].filter((e) => e !== null);
  }

  function draw() {
    const focus = document.activeElement?.getAttribute("data-focus"), scrolled = [...root.querySelectorAll<HTMLElement>("[data-log]")].map((e) => [e.dataset.log!, e.scrollTop] as const);
    const state = data.stamp && !(sheet?.plan.length && !started()) ? stamp(data.stamp, data.stamp === "DONE" ? "ok" : data.stamp === "WAITING FOR YOU" ? "" : "dim") : null;
    if (!sheet) return root.replaceChildren(h("div", { class: "paper" }, h("header", { class: "mast" }, face(), h("div", { class: "what" }, h("h1", null, "This sheet can't be read."), h("p", null, broken))), h("pre", { class: "snip" }, raw)));
    const { plan, blocks } = sheet, going = started(), current = layout(blocks, 0, false), { pairs, call, main, side } = current;
    const waiting = [...pairs, ...call].flatMap((e) => (e.matches(".ask") ? [e] : [...e.querySelectorAll(".ask")])).filter((e) => !e.querySelector(".opt .stamp:not(.bad), .said:not(.refused)")).length;
    if (!data.linked && (call.length || pairs.length || plan.length)) call.push(h("p", { class: "aside" }, "This sheet isn't linked to a chat the desk started, so it can't be answered."));
    const needs = sheet.needs || (waiting ? `${waiting > 1 ? `${waiting} questions need` : "1 question needs"} your answer.` : "");
    const now = plan.find((s) => s.state === "now");
    const work = [...laid(current), now && madeOf(now).length ? madeEl(now) : null,
      now && live() && !waiting ? field(stepKey(now), "now", "Comment on this step", "Add", (said) => void comment(now, said), whenEl()) : null].filter((e) => e !== null);
    if (now?.blocks.length) work.unshift(...laid(layout(now.blocks, (plan.indexOf(now) + 1) * 1000, true)));
    root.replaceChildren(h("div", { class: "paper" },
      h("header", { class: "mast" }, face(), h("div", { class: "what" }, h("h1", null, sheet.title || "Untitled sheet"),
        h("p", null, sheet.quest ? `Quest ${sheet.quest}. ` : null, [sheet.impact, sheet.status].filter(Boolean).map(visible).join(" "), " ", needs ? h("b", { class: waiting ? "mine" : undefined }, visible(needs)) : null)), h("div", { class: "side" }, state, ...planButtons())),
      says ? h("p", { class: "says", role: "status" }, says) : "", broken ? h("p", { class: "says" }, `The file can't be read right now, so this is the last version that could. ${broken}`) : "",
      plan.length ? planEl(plan, { started: going, asks: waiting > 0, work, open: (s) => flipped.has(s.id) !== (s.state === "next" && !NARROW.matches), toggle: (s) => flip(s.id), log: (s) => ({ open: flipped.has(`log.${s.id}`), toggle: () => flip(`log.${s.id}`), el: logEl }), inside: insideEl, count: countOf, made: madeLabel, more: (s) => (s === now && !waiting ? [saidEl(stepKey(s))] : stepTools(s)) }) : null,
      // The running step holds the work. With no step running, it stands under the list.
      ...(now ? [] : work), plan.length ? null : logLink("log.", counts[""] ?? 0, () => didEl("Log", { steps: [""] }))));
    for (const [id, top] of scrolled) root.querySelector<HTMLElement>(`[data-log="${CSS.escape(id)}"]`)?.scrollTo(0, top);
    if (focus) root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }

  async function look() {
    if (document.hidden || !sheet?.launch) return;
    const { launch } = sheet;
    void recount(), void readMade();
    try {
      const next = await ask<SheetData>("sheet.read", { launch });
      if (launch !== sheet?.launch || JSON.stringify(next) === JSON.stringify(data)) return;
      // A click made while this was being read is newer than what it says.
      for (const [key, a] of Object.entries(data.answers)) if (a.phase === "sending") next.answers[key] = a;
      data = next;
      draw();
    } catch { /* The next look tries again. */ }
  }
  function update(text: string) {
    const file = readFile(text);
    raw = text;
    if (file.kind === "sheet") {
      if (file.launch !== sheet?.launch) data = { linked: false, stamp: null, answers: {} }, counts = {}, commits = [], agents = [], lists.clear(), logs.clear(), pictures.clear();
      // An agent that made a picture again changes its sheet too.
      for (const p of pictures.values()) p.fresh = false;
      sheet = file, broken = "";
    } else if (file.kind === "broken") broken = file.why;
    draw();
    void look();
  }
  const heard = orca.plugin.on("answers", (p) => {
    const { launch, answers } = p as { launch: string; answers: Answers };
    if (launch === sheet?.launch) data.answers = answers, draw();
  });
  NARROW.addEventListener("change", draw);
  const timer = setInterval(look, 15_000);
  document.addEventListener("visibilitychange", look);
  update(first);
  return { update, stop: () => (clearInterval(timer), heard.dispose(), NARROW.removeEventListener("change", draw), document.removeEventListener("visibilitychange", look)) };
}
