// A sheet: the work on one quest, drawn from the file its agent writes, and answered by clicking.
import { type Answer, answerKey, type Answers, type Block, hides, type Line, placeOf, readFile, type Sheet, type Stage, type Step, stepsMessage, tally, visible } from "../core/sheet.ts";
import type { SheetData } from "../worker.ts";
import { ask, face, h, svg } from "./dom.ts";
import { planEl, tally as strokes, trackEl } from "./plan.ts";

type Code = Extract<Block, { type: "code" }>;
type Strips = Extract<Block, { type: "strips" }>;
type Progress = Extract<Block, { type: "progress" }>;
type Action = Extract<Block, { type: "action" }>;
type Decision = Extract<Block, { type: "decision" }>;
type Agents = Extract<Block, { type: "agents" }>;
type Findings = Extract<Block, { type: "findings" }>;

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
/** A pen stroke is never quite straight. */
const WOBBLE = [1.5, -1.6, 1.1, -1.2, 1.7, -1, 1.3, -1.4];

export function showSheet(root: HTMLElement, first: string) {
  let sheet: Sheet | null = null, broken = "", raw = "";
  let data: SheetData = { linked: false, stamp: null, answers: {} };
  /** Which state each code block shows, which line is being written on, the person's own marks on strips, and the point shown. */
  const shown = new Map<number, number>(), marks = new Map<string, boolean>(), points = new Map<number, string>(), unfolded = new Set<number>();
  let writing: { key: string; draft: string } | null = null, fresh = true, says = "", opened = "", later = true;
  const wide = new ResizeObserver(() => redraw(false));
  /** The pens measure the page, so they're drawn after everything else is in place. */
  const redraw = (move: boolean) => {
    root.querySelectorAll<HTMLElement>(".sheet").forEach((el) => ink(el, move));
    root.querySelectorAll<HTMLElement>(".pair").forEach(leads);
  };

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
    input.onkeydown = (e) => void (e.key === "Escape" && (writing = null, opened = "", draw()));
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

  function codeEl(block: Code, n: number): HTMLElement {
    const at = Math.min(shown.get(n) ?? 0, block.states.length - 1), { lines } = block.states[at];
    // Each column is as wide as its longest value, so nothing is cut off. What's left of the width is the margin for notes.
    // The code is as wide as its longest line, up to half the panel. In a narrow panel the values go under their line.
    const numbered = lines.some((l) => l.n), values = block.traces.map(() => " minmax(0, max-content)").join(""), longest = Math.max(...lines.map((l) => l.code.length)) + (numbered ? 9 : 5);
    const cols = block.traces.length ? `minmax(min(${longest}ch, 38%), min(${longest}ch, 50%))${values} minmax(${lines.some((l) => l.say && l.wrong < 0) ? "9em" : "0"}, 1fr)` : "minmax(0, max-content) minmax(0, 1fr)";
    const box = h("div", { class: `sheet${at ? " fix" : ""}${numbered ? " nums" : ""}`, style: `--wide: ${cols}; --narrow: ${block.traces.length > 1 ? "minmax(0, .6fr) " : ""}repeat(${Math.max(1, block.traces.length - 1)}, minmax(0, 1fr));` }), grid = h("div", { class: "grid" });
    if (block.name || block.file || block.traces.length) {
      grid.append(h("div", { class: "hd" }, h("div", null, h("b", null, block.name), h("small", null, block.file ? h("span", null, block.file) : null, live() ? h("span", { class: "hint" }, "Click a line to comment") : null)),
        ...block.traces.map((t, i) => h("div", { style: i ? `color:var(${i === 1 ? "--blue" : "--vio"})` : undefined }, h("b", null, t.name), h("small", null, t.note)))));
    }
    /** A trace is wrong from its first wrong value down. */
    const bad = (t: number, i: number) => lines.slice(0, i + 1).some((l) => l.wrong === t);
    lines.forEach((line, i) => {
      const key = answerKey("note", block.file || block.name, line.code), note = answered(key), stops = line.stops.some(Boolean);
      const where = block.file || block.name, id = `line.${n}.${i}`;
      const mine = writing?.key === key
        ? field(key, id, "Your comment on this line", "Send", (said) => void answer(key, said, `a note on this line${where ? ` of ${where}` : ""}:\n\n    ${line.code.trim()}\n\n${said}`))
        : note ? saidEl(key) : null;
      // The person's comment stands under its line, where there's room for it at any width.
      grid.append(h("div", { class: `l${line.isNew ? " new" : ""}${line.gap ? " sp" : ""}${stops ? " halt" : ""}${line.isOld ? " old" : ""}`, "data-i": i },
        h("button", { class: "ln", disabled: !live() || !line.code, onclick: () => write(key, id) },
          h("code", null, numbered ? h("em", null, line.n) : null, line.isNew || line.isOld ? h("del", { class: "op" }, line.isNew ? "+" : "−") : null, visible(line.code) || " "),
          ...line.values.map((v, t) => h("i", { class: bad(t, i) ? "bad" : undefined }, v ? h("span", { class: line.wrong === t ? "key wrong" : line.circle === t ? "key" : undefined }, visible(v)) : null, line.wrong === t && line.say ? h("small", null, visible(line.say)) : null))),
        h("div", { class: `say${stops ? " after" : ""}` }, line.say && line.wrong < 0 ? h("span", null, visible(line.say)) : null), mine ? h("div", { class: "own" }, mine) : null));
    });
    if (block.end) grid.append(h("div", { class: "s goal" }, h("b", null, block.end.title), block.end.text ? h("span", null, block.end.text) : null));
    box.append(grid);
    (box as HTMLElement & { lines?: Line[] }).lines = lines;
    const pick = block.states.length > 1 ? h("div", { class: "pick" }, ...block.states.map((s, i) =>
      h("button", { "aria-pressed": String(i === at), onclick: () => (shown.set(n, i), fresh = true, draw()) }, s.name || `State ${i + 1}`))) : null;
    const el = h("div", null, pick, box);
    if (!block.passed) return el;
    // A check that passed is one line until the person opens it. Only what's wrong gets a full panel.
    const fold = h("details", { class: "passed", open: unfolded.has(n) },
      h("summary", null, mark("done"), h("b", null, "Passed"), h("span", null, block.name || block.file), block.name && block.file ? h("small", null, block.file) : null), el);
    fold.addEventListener("toggle", () => void ((fold as HTMLDetailsElement).open ? unfolded.add(n) : unfolded.delete(n)));
    return fold;
  }

  /** Draws the pen over a code block: one stroke for each trace, a circle around the value that matters, and stamps where a
   * trace stops. It measures the lines, so it runs again whenever they move. */
  function ink(box: HTMLElement, move: boolean) {
    box.querySelectorAll(".inks, :scope > .stamp").forEach((e) => e.remove());
    const lines = (box as HTMLElement & { lines?: Line[] }).lines ?? [], rows = [...box.querySelectorAll<HTMLElement>(".l")];
    const count = rows[0]?.querySelectorAll("i").length ?? 0;
    if (!count || !box.clientWidth) return;
    const o = box.getBoundingClientRect(), mid = (e: Element) => (e.getBoundingClientRect().top + e.getBoundingClientRect().bottom) / 2 - o.top;
    // The pen passes a row at the first line of its value. Long code or a comment can make the row taller.
    const half = parseFloat(getComputedStyle(rows[0]).lineHeight) / 2, first = (cell: Element) => cell.getBoundingClientRect().top - o.top + half;
    const cells = rows.map((r) => [...r.querySelectorAll("i")]), xs = cells[0].map((c) => c.getBoundingClientRect().left - o.left + parseFloat(getComputedStyle(c).paddingLeft) - 12);
    const past = cells[0][count - 1].getBoundingClientRect().right - o.left, head = box.querySelector<HTMLElement>(".hd")!, top = head.offsetTop + head.offsetHeight + 3;
    // With the values under their line, one long stroke would cross the code. Each value gets its own piece instead.
    const under = cells[0][0].getBoundingClientRect().top > rows[0].querySelector("code")!.getBoundingClientRect().top + 4;
    const goal = box.querySelector<HTMLElement>(".goal"), stopAt = xs.map((_, t) => lines.findIndex((l) => l.stops[t])), alive = xs.filter((_, t) => stopAt[t] < 0);
    const goalX = alive.reduce((a, b) => a + b, 0) / alive.length;
    if (goal) {
      goal.hidden = !alive.length;
      if (alive.length) goal.style.marginLeft = `${Math.max(12, Math.min(goalX - goal.offsetWidth / 2, box.clientWidth - goal.offsetWidth - 12))}px`;
    }
    const layer = svg("svg", { class: "inks", "aria-hidden": "true" }), stamps: HTMLElement[] = [];
    xs.forEach((x, t) => {
      const stop = stopAt[t];
      let d = under ? "" : `M${x} ${top}`, px = x, py = top, red = "";
      rows.forEach((row, i) => {
        if (stop >= 0 && i >= stop) return;
        const wrong = cells[i][t].querySelector(".wrong"), y = wrong ? mid(wrong) : first(cells[i][t]), nx = x + WOBBLE[(i + t * 3) % 8], cell = cells[i][t].getBoundingClientRect();
        if (under && !cell.height) return;
        if (under) px = x, py = cell.top - o.top, d += red ? "" : `M${x} ${py}`, red &&= `${red}M${x} ${py}`;
        if (red) for (let k = 1, n = Math.max(2, Math.round((y - py) / 11)); k <= n; k++) red += `L${k === n ? nx : x + (k % 2 ? 3.4 : -3.4)} ${py + (y - py) * k / n}`;
        else d += `C${px} ${(py + y) / 2} ${nx} ${(py + y) / 2} ${nx} ${y}`;
        if (wrong) red = `M${nx} ${y}`;
        if (under) (red ? red += `L${x} ${cell.bottom - o.top}` : d += `L${x} ${cell.bottom - o.top}`);
        px = nx, py = y;
        if (cells[i][t].textContent) layer.append(svg("circle", { cx: nx, cy: y, r: 3.6, class: red ? "" : `t${t}`, style: `fill:var(${red ? "--bad" : ["--ink2", "--blue", "--vio"][t]})` }));
      });
      if (red) layer.append(svg("path", { class: "pen red", d: red }));
      else if (stop >= 0) {
        const y = first(cells[stop][t]);
        // Where there's no margin, the stamp goes under the value it stops at.
        const room = box.clientWidth - past > 110, end = room ? past + 6 : Math.min(px + 30, box.clientWidth - 8);
        d += under ? `M${x} ${y}L${end} ${y}` : `C${px} ${y} ${px + 14} ${y} ${end} ${y}`;
        stamps.push(stamp(lines[stop].stops[t], "ok", { style: room ? `left:${past + 12}px;top:${y - 12}px` : `right:8px;top:${y + 8}px` }));
      } else if (goal) {
        const at = goalX + (alive.length > 1 ? (alive.indexOf(x) / (alive.length - 1) - .5) * 32 : 0), gy = goal.offsetTop + 2;
        d += `C${px} ${py + 26} ${at} ${gy - 28} ${at} ${gy}`;
      }
      layer.append(svg("path", { class: `pen t${t}${move ? " draw" : ""}`, pathLength: move ? 1 : undefined, d }));
    });
    box.querySelectorAll(".key").forEach((k) => {
      const r = k.getBoundingClientRect(), l = r.left - o.left - 9, y = mid(k), w = r.width + 18, tall = Math.max(1, r.height / 24);
      const p = (fx: number, dy: number) => `${l + w * fx} ${y + dy * tall}`;
      layer.append(svg("path", { class: `pen${k.classList.contains("wrong") ? " red" : ""}`, d: `M${p(.12, -11)}C${p(.36, -18)} ${p(.92, -16)} ${p(.98, -2)}C${p(1, 10)} ${p(.64, 14)} ${p(.36, 13)}C${p(0, 12)} ${p(-.09, 2)} ${p(.02, -6)}C${p(.13, -13)} ${p(.43, -15)} ${p(.64, -13)}` }));
    });
    box.append(layer, ...stamps);
  }

  // ---- Agents and findings

  const count = (text: string, state: Step["state"], ok: boolean) => {
    const c = tally(text);
    return c ? h("span", { class: "count" }, c.of <= 12 ? strokes(c.of, c.done) : null, `${c.done.toLocaleString("en")} of ${c.of.toLocaleString("en")}`) : text ? stamp(text, ok ? "ok" : "dim") : h("span", { class: "count" }, state === "next" ? "Waiting" : STATES[state][0]);
  };
  function agentsEl(block: Agents, code: Block | null, n: number) {
    // In the order of their lines, so the pen lines don't cross.
    const inOrder = block.items.map((a) => ({ a, line: code ? placeOf(code, a.line, shown.get(n - 1) ?? 0) : -1 })).sort((x, y) => x.line - y.line);
    return h("section", { class: "crew" }, h("h2", null, `${block.items.length} agent${block.items.length > 1 ? "s" : ""}`), h("ol", null, ...inOrder.map(({ a, line }, i) => {
      const key = answerKey("note", "agent", a.name), id = `agent.${n}.${i}`;
      return h("li", { class: `s ag ${a.state}`, "data-lead": line < 0 ? undefined : line }, h("b", null, visible(a.name)), count(a.stamp, a.state, a.ok), a.says ? h("p", null, visible(a.says)) : null,
        live() ? h("button", { class: "talk", title: "Comment on this agent", "aria-label": `Comment on ${a.name}`, onclick: () => write(key, id) }, bubble()) : null,
        writing?.key === key ? field(key, id, `Comment on ${a.name}`, "Send", (said) => void answer(key, said, `my comment on the agent "${a.name}":\n\n${said}`)) : saidEl(key));
    })));
  }
  const findingsEl = (block: Findings, others: boolean) => h("section", { class: "finds" }, h("h2", null, others ? "Other findings" : "Findings"), h("ul", null, ...block.items.map((f) =>
    h("li", null, h("span", null, f.stamp ? stamp(f.stamp, f.ok ? "ok" : "dim") : null), h("p", null, visible(f.says)), h("span", { class: "by" }, f.at ? h("code", null, visible(f.at)) : null, f.by.join(", "))))));

  /** Pen lines from each note to the line of code it's about. */
  function leads(pair: HTMLElement) {
    pair.querySelector(":scope > .leads")?.remove();
    const o = pair.getBoundingClientRect(), layer = svg("svg", { class: "leads", "aria-hidden": "true" }), used = new Map<string, number>();
    pair.querySelectorAll<HTMLElement>("[data-lead]").forEach((note) => {
      const to = note.dataset.lead!, row = pair.querySelector(`.l[data-i="${to}"]`), sheet = pair.querySelector(".sheet");
      if (!row || !sheet) return;
      const a = note.getBoundingClientRect(), b = sheet.getBoundingClientRect(), left = a.right <= b.left;
      if (!left && a.left < b.right) return;
      const k = used.get(to) ?? 0, r = row.getBoundingClientRect(), y = (r.top + r.bottom) / 2 - o.top + k * 9, own = Math.max(a.top + 16, Math.min((r.top + r.bottom) / 2, a.bottom - 14)) - o.top;
      used.set(to, k + 1);
      const [x1, y1, x2, y2] = left ? [a.right - o.left + 2, own, b.left - o.left - 2, y] : [b.right - o.left + 2, y, a.left - o.left - 2, own], m = (x1 + x2) / 2;
      layer.append(svg("path", { class: `pen${note.matches(".next") ? " dots" : ""}`, d: `M${x1} ${y1}C${m + 5} ${y1 - 2} ${m - 5} ${y2 + 3} ${x2} ${y2}` }));
    });
    pair.append(layer);
  }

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

  function decisionEl(block: Decision, n: number, line = -1) {
    const key = answerKey("decision", block.question, ...block.options.flatMap((o) => [o.label, o.text])), now = answered(key), asked = block.question ? `"${block.question}" ` : "";
    const own = now && !block.options.some((o) => o.label === now.said);
    return h("div", { class: "s ask", "data-lead": line < 0 ? undefined : line }, block.question ? h("h2", null, visible(block.question)) : null,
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

  function draw() {
    const focus = document.activeElement?.getAttribute("data-focus");
    const state = data.stamp && !(sheet?.plan.length && !started()) ? stamp(data.stamp, data.stamp === "DONE" ? "ok" : data.stamp === "WAITING FOR YOU" ? "" : "dim") : null;
    if (!sheet) return root.replaceChildren(h("div", { class: "paper" }, h("header", { class: "mast" }, face(), h("div", { class: "what" }, h("h1", null, "This sheet can't be read."), h("p", null, broken))), h("pre", { class: "snip" }, raw)));
    const { plan, blocks } = sheet, going = started();
    const main: HTMLElement[] = [], side: HTMLElement[] = [], folded: HTMLElement[] = [], call: HTMLElement[] = [], pairs: HTMLElement[] = [], used = new Set<Block>();
    // A question about one line stands beside the code that shows it.
    blocks.forEach((b, n) => {
      if (b.type !== "decision" || !b.at) return;
      const c = blocks.findIndex((x) => !used.has(x) && x.type === "code" && x.states.some((_, k) => placeOf(x, b.at, k) >= 0));
      if (c < 0) return;
      used.add(b).add(blocks[c]);
      pairs.push(h("div", { class: "pair asks" }, decisionEl(b, n, placeOf(blocks[c], b.at, shown.get(c) ?? 0)), codeEl(blocks[c] as Code, c)));
    });
    blocks.forEach((b, n) => {
      if (used.has(b)) return;
      const next = blocks[n + 1];
      if (b.type === "code" && next?.type === "agents" && !b.passed) used.add(next), main.push(h("div", { class: "pair" }, codeEl(b, n), agentsEl(next, b, n + 1)));
      else if (b.type === "text") main.push(h("p", null, visible(b.text)));
      else if (b.type === "code") (b.passed ? folded : main).push(codeEl(b, n));
      else if (b.type === "agents") main.push(agentsEl(b, null, n));
      else if (b.type === "findings") main.push(findingsEl(b, pairs.length > 0));
      else if (b.type === "strips") main.push(stripsEl(b));
      else if (b.type === "progress") side.push(progressEl(b, n));
      else call.push(b.type === "decision" ? decisionEl(b, n) : actionEl(b));
    });
    const waiting = [...pairs, ...call].filter((c) => !c.querySelector(".ask > .opt .stamp:not(.bad), .ask > .said:not(.refused)")).length;
    if (!data.linked && (call.length || pairs.length || plan.length)) call.push(h("p", { class: "aside" }, "This sheet isn't linked to a chat the desk started, so it can't be answered."));
    const needs = sheet.needs || (waiting ? `${waiting > 1 ? `${waiting} questions need` : "1 question needs"} your answer.` : "");
    const now = plan.find((s) => s.state === "now");
    main.push(...folded);
    root.replaceChildren(h("div", { class: "paper" },
      h("header", { class: "mast" }, face(), h("div", { class: "what" }, h("h1", null, sheet.title || "Untitled sheet"),
        h("p", null, sheet.quest ? `Quest ${sheet.quest}. ` : null, [sheet.impact, sheet.status].filter(Boolean).map(visible).join(" "), " ", needs ? h("b", { class: waiting ? "mine" : undefined }, visible(needs)) : null)), h("div", { class: "side" }, state, ...planButtons())),
      says ? h("p", { class: "says", role: "status" }, says) : "", broken ? h("p", { class: "says" }, `The file can't be read right now, so this is the last version that could. ${broken}`) : "",
      going ? trackEl(plan, { asks: waiting > 0, open: opened, said: (s) => answered(stepKey(s))?.said ?? "", more: (s) => (s === now && !waiting ? [saidEl(stepKey(s))] : stepTools(s)), toggle: (id) => (opened = opened === id ? "" : id, draw()) }) : plan.length ? planEl(plan, stepTools) : null,
      ...pairs, call.length ? h("div", { class: "call" }, ...call) : null,
      main.length || side.length ? h("div", { class: `work${side.length && main.length ? " two" : ""}` }, side.length ? h("div", { class: "rail" }, ...side) : null, main.length ? h("div", { class: "main" }, ...main) : null) : null,
      now && live() && !waiting ? field(stepKey(now), "now", "Comment on this step", "Add", (said) => void comment(now, said), whenEl()) : null));
    wide.disconnect();
    redraw(fresh);
    root.querySelectorAll<HTMLElement>(".sheet, .pair").forEach((el) => wide.observe(el));
    fresh = false;
    if (focus) root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }

  async function look() {
    if (document.hidden || !sheet?.launch) return;
    const { launch } = sheet;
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
      if (file.launch !== sheet?.launch) data = { linked: false, stamp: null, answers: {} }, fresh = true;
      sheet = file, broken = "";
    } else if (file.kind === "broken") broken = file.why;
    draw();
    void look();
  }
  const heard = orca.plugin.on("answers", (p) => {
    const { launch, answers } = p as { launch: string; answers: Answers };
    if (launch === sheet?.launch) data.answers = answers, draw();
  });
  const away = (e: Event) => void (opened && !(e.target as Element).closest?.(".track") && (opened = "", draw()));
  document.addEventListener("click", away);
  const timer = setInterval(look, 15_000);
  document.addEventListener("visibilitychange", look);
  void document.fonts?.ready.then(() => redraw(false));
  update(first);
  return { update, stop: () => (clearInterval(timer), wide.disconnect(), heard.dispose(), document.removeEventListener("click", away), document.removeEventListener("visibilitychange", look)) };
}
