// A sheet: the work on one quest, drawn from the file its agent writes, and answered by clicking.
import { type Answer, answerKey, type Answers, type Block, hides, type Line, readFile, type Sheet, type Step, tally, visible } from "../core/sheet.ts";
import type { SheetData } from "../worker.ts";
import { ask, face, h, svg } from "./dom.ts";

type Code = Extract<Block, { type: "code" }>;
type Strips = Extract<Block, { type: "strips" }>;
type Progress = Extract<Block, { type: "progress" }>;
type Action = Extract<Block, { type: "action" }>;
type Decision = Extract<Block, { type: "decision" }>;

const STAMPS: Record<Answer["phase"], [string, string]> = { sending: ["SENDING", "dim"], sent: ["SENT", ""], refused: ["NOT SENT", "bad"], unsure: ["COULDN'T CONFIRM", "bad"] };
const stamp = (text: string, kind = "", more = {}) => h("i", { class: `stamp ${kind}`, ...more, style: `font-style:normal;${(more as { style?: string }).style ?? ""}` }, text);
/** How a step is drawn and said: a pen tick, the pencil that's still writing, or a ring nobody has filled in. */
const STATES: Record<Step["state"], [string, string]> = {
  done: ["Done", "M3 11C5 12.5 7 15 8 17.5C10.5 11 14 6.5 19 3"],
  now: ["Running", "M4 18L5.2 13.6L14.6 3.6C15.6 2.6 18.4 5.2 17.4 6.3L8.2 16.6ZM5.2 13.6L8.2 16.6M13 5.4L15.8 8"],
  next: ["Not started", "M11 3.5C15.5 3.2 18.6 6.6 18.5 11C18.4 15.4 15.2 18.6 10.8 18.5C6.4 18.4 3.4 15 3.5 10.8C3.6 6.8 6.6 3.8 11 3.5"],
};
const mark = (state: Step["state"]) => svg("svg", { class: `mark ${state}`, viewBox: "0 0 22 22", "aria-hidden": "true" }, svg("path", { d: STATES[state][1] }));
/** A pen stroke is never quite straight. */
const WOBBLE = [1.5, -1.6, 1.1, -1.2, 1.7, -1, 1.3, -1.4];

export function showSheet(root: HTMLElement, first: string) {
  let sheet: Sheet | null = null, broken = "", raw = "";
  let data: SheetData = { linked: false, stamp: null, answers: {} };
  /** Which state each code block shows, which line is being written on, the person's own marks on strips, and the point shown. */
  const shown = new Map<number, number>(), marks = new Map<string, boolean>(), points = new Map<number, string>(), unfolded = new Set<number>();
  let writing: { key: string; draft: string } | null = null, fresh = true, says = "";
  const wide = new ResizeObserver(() => root.querySelectorAll<HTMLElement>(".sheet").forEach((el) => ink(el, false)));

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

  /** Sticky notes to click. The one that was chosen carries the stamp. */
  const choices = (key: string, options: { said: string; label: string; text: string; go?: () => void }[]) => {
    const now = answered(key);
    return options.map((o) => {
      const on = now?.said === o.said, [text, kind] = now ? STAMPS[now.phase] : ["", ""];
      return h("button", { class: `s${now && !on ? " off" : ""}`, disabled: !live() || !o.go, "aria-pressed": String(on), onclick: o.go }, h("b", null, o.label), o.text ? h("span", null, o.text) : null, on ? stamp(text, kind) : null);
    });
  };

  // ---- Code

  function codeEl(block: Code, n: number): HTMLElement {
    const at = Math.min(shown.get(n) ?? 0, block.states.length - 1), { lines } = block.states[at];
    // Each column is as wide as its longest value, so nothing is cut off. What's left of the width is the margin for notes.
    // The code is as wide as its longest line, up to half the panel. Long lines wrap there, so the values keep their room.
    const values = block.traces.map(() => " minmax(0, max-content)").join(""), longest = Math.max(...lines.map((l) => l.code.length)) + 5;
    const box = h("div", { class: `sheet${at ? " fix" : ""}`, style: `--wide: minmax(0, min(${longest}ch, 50%))${values} minmax(10em, 1fr); --narrow: minmax(38%, 1fr)${values};` }), grid = h("div", { class: "grid" });
    if (block.name || block.file || block.traces.length) {
      grid.append(h("div", { class: "hd" }, h("div", null, h("b", null, block.name), h("small", null, block.file)),
        ...block.traces.map((t, i) => h("div", { style: i ? `color:var(${i === 1 ? "--blue" : "--vio"})` : undefined }, h("b", null, t.name), h("small", null, t.note))),
        h("div", { class: "hint" }, live() ? "Click a line to write on it." : null)));
    }
    lines.forEach((line, i) => {
      const key = answerKey("note", block.file || block.name, line.code), note = answered(key), stops = line.stops.some(Boolean);
      let mine: HTMLElement | null = null;
      if (writing?.key === key) {
        const input = h("input", { "aria-label": "Your note on this line", placeholder: "Write, then press Enter" }) as HTMLInputElement;
        input.value = writing.draft;
        input.oninput = () => void (writing = { key, draft: input.value });
        input.onkeydown = (e) => {
          if (e.key === "Escape") writing = null, draw();
          if (e.key !== "Enter" || e.isComposing || !input.value.trim()) return;
          const said = input.value.trim(), where = block.file || block.name;
          writing = null;
          void answer(key, said, `a note on this line${where ? ` of ${where}` : ""}:\n\n    ${line.code.trim()}\n\n${said}`);
        };
        mine = h("div", { class: "s mine" }, input);
      } else if (note) {
        const [text, kind] = STAMPS[note.phase];
        mine = h("div", { class: "s mine said" }, note.said, stamp(text, kind));
      }
      // The person's note sits in the margin beside its line, so the code stays in one piece.
      grid.append(h("div", { class: `l${line.isNew ? " new" : ""}${line.gap ? " sp" : ""}${stops ? " halt" : ""}`, "data-i": i },
        h("button", { class: "ln", disabled: !live() || !line.code, onclick: () => (writing = { key, draft: "" }, draw()) },
          h("code", null, visible(line.code) || " "),
          ...line.values.map((v, t) => h("i", { "data-t": t }, v ? h("span", { class: line.circle === t ? "key" : undefined }, visible(v)) : null))),
        h("div", { class: `say${stops ? " after" : ""}` }, line.say ? h("span", null, line.say) : null, mine)));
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
    // The pen passes a row at its first line, where the values are. Long code or a note can make the row taller.
    const half = parseFloat(getComputedStyle(rows[0]).lineHeight) / 2, first = (row: Element) => row.getBoundingClientRect().top - o.top + half;
    const cells = rows.map((r) => [...r.querySelectorAll("i")]), xs = cells[0].map((c) => c.getBoundingClientRect().left - o.left + parseFloat(getComputedStyle(c).paddingLeft) - 12);
    const past = cells[0][count - 1].getBoundingClientRect().right - o.left, head = box.querySelector<HTMLElement>(".hd")!, top = head.offsetTop + head.offsetHeight + 3;
    const goal = box.querySelector<HTMLElement>(".goal"), stopAt = xs.map((_, t) => lines.findIndex((l) => l.stops[t])), alive = xs.filter((_, t) => stopAt[t] < 0);
    const goalX = alive.reduce((a, b) => a + b, 0) / alive.length;
    if (goal) {
      goal.hidden = !alive.length;
      if (alive.length) goal.style.marginLeft = `${Math.max(12, Math.min(goalX - goal.offsetWidth / 2, box.clientWidth - goal.offsetWidth - 12))}px`;
    }
    const layer = svg("svg", { class: "inks", "aria-hidden": "true" }), stamps: HTMLElement[] = [];
    xs.forEach((x, t) => {
      const stop = stopAt[t];
      let d = `M${x} ${top}`, px = x, py = top;
      rows.forEach((row, i) => {
        if (stop >= 0 && i >= stop) return;
        const y = first(row), nx = x + WOBBLE[(i + t * 3) % 8];
        d += `C${px} ${(py + y) / 2} ${nx} ${(py + y) / 2} ${nx} ${y}`;
        px = nx, py = y;
        if (cells[i][t].textContent) layer.append(svg("circle", { cx: nx, cy: y, r: 3.6, class: `t${t}`, style: `fill:var(${["--ink2", "--blue", "--vio"][t]})` }));
      });
      if (stop >= 0) {
        const y = first(rows[stop]);
        // Where there's no margin, the stamp goes under the value it stops at.
        const room = box.clientWidth - past > 110, end = room ? past + 6 : Math.min(px + 30, box.clientWidth - 8);
        d += `C${px} ${y} ${px + 14} ${y} ${end} ${y}`;
        stamps.push(stamp(lines[stop].stops[t], "ok", { style: room ? `left:${past + 12}px;top:${y - 12}px` : `right:8px;top:${y + 8}px` }));
      } else if (goal) {
        const at = goalX + (alive.length > 1 ? (alive.indexOf(x) / (alive.length - 1) - .5) * 32 : 0), gy = goal.offsetTop + 2;
        d += `C${px} ${py + 26} ${at} ${gy - 28} ${at} ${gy}`;
      }
      layer.append(svg("path", { class: `pen t${t}${move ? " draw" : ""}`, pathLength: move ? 1 : undefined, d }));
    });
    box.querySelectorAll(".key").forEach((k) => {
      const r = k.getBoundingClientRect(), l = r.left - o.left - 9, y = mid(k), w = r.width + 18;
      const p = (fx: number, dy: number) => `${l + w * fx} ${y + dy}`;
      layer.append(svg("path", { class: "pen", d: `M${p(.12, -11)}C${p(.36, -18)} ${p(.92, -16)} ${p(.98, -2)}C${p(1, 10)} ${p(.64, 14)} ${p(.36, 13)}C${p(0, 12)} ${p(-.09, 2)} ${p(.02, -6)}C${p(.13, -13)} ${p(.43, -15)} ${p(.64, -13)}` }));
    });
    box.append(layer, ...stamps);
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
      changed || answered(key) ? h("div", { class: "call" }, h("div", { class: "ask" }, ...choices(key, [{ said, label: "Send my marks", text: "As crossed out here", go: () => void answer(key, said, `my marks on the strips: ${said}.`) }]))) : null);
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

  function decisionEl(block: Decision) {
    const key = answerKey("decision", block.question, ...block.options.flatMap((o) => [o.label, o.text]));
    return h("div", { class: "ask" }, block.question ? h("h2", null, block.question) : null,
      ...choices(key, block.options.map((o) => ({ said: o.label, label: o.label, text: o.text, go: () => void answer(key, o.label, `${block.question ? `"${block.question}" ` : ""}My answer: ${o.label}${o.text ? ` (${o.text})` : ""}.`) }))));
  }
  function actionEl(block: Action) {
    const key = answerKey("action", block.text), odd = hides(block.text);
    return h("div", { class: "ask" }, h("h2", null, "This would leave your computer"), h("pre", { class: "cmd" }, visible(block.text)),
      odd ? h("p", null, "It has characters that don't show, so it can't be approved.") : block.why ? h("p", null, block.why) : null,
      ...choices(key, [
        { said: "approve", label: "Approve once", text: "These exact words", go: odd ? undefined : () => void reply(key, "approve", () => ask<Answer>("sheet.approve", { launch: sheet!.launch, key, text: block.text })) },
        { said: "no", label: "Don't run it", text: "", go: () => void answer(key, "no", `don't run this:\n\n${block.text}`) },
      ]));
  }

  function draw() {
    const focus = document.activeElement?.getAttribute("data-focus");
    const top = h("div", { class: "top" }, face(), sheet?.quest ? h("span", { class: "num" }, `#${sheet.quest}`) : null, data.stamp ? stamp(data.stamp, data.stamp === "DONE" ? "ok" : data.stamp === "WAITING FOR YOU" ? "" : "dim") : null);
    if (!sheet) return root.replaceChildren(h("div", { class: "paper" }, top, h("h1", null, "This sheet can't be read."), h("p", { class: "says" }, broken), h("pre", { class: "snip" }, raw)));
    const main: HTMLElement[] = [], rail: HTMLElement[] = [], folded: HTMLElement[] = [], call: HTMLElement[] = [];
    sheet.blocks.forEach((b, n) => {
      if (b.type === "text") main.push(h("p", null, visible(b.text)));
      else if (b.type === "code") (b.passed ? folded : main).push(codeEl(b, n));
      else if (b.type === "strips") main.push(stripsEl(b));
      else if (b.type === "progress") rail.push(progressEl(b, n));
      else call.push(b.type === "decision" ? decisionEl(b) : actionEl(b));
    });
    const waiting = call.filter((c) => !c.querySelector(".stamp:not(.bad)")).length;
    if (!data.linked && call.length) call.push(h("p", { class: "aside" }, "This sheet isn't linked to a chat the desk started, so it can't be answered."));
    // What the person reads first: how bad it is, where the work stands, and whether it waits for them.
    const needs = sheet.needs || (waiting ? `Your answer to ${waiting > 1 ? `the ${waiting} questions` : "the question"} below.` : "");
    const brief = [["How bad", sheet.impact, ""], ["Where it stands", sheet.status, ""], ["What I need from you", needs, waiting ? " on" : ""]].filter(([, text]) => text);
    main.push(...folded);
    root.replaceChildren(h("div", { class: "paper" }, top, h("h1", null, sheet.title || "Untitled sheet"), says ? h("p", { class: "says", role: "status" }, says) : "", broken ? h("p", { class: "says" }, `The file can't be read right now, so this is the last version that could. ${broken}`) : "",
      brief.length ? h("dl", { class: "brief" }, ...brief.map(([name, text, on]) => h("div", { class: `cell${on}` }, h("dt", null, name), h("dd", null, visible(text))))) : null,
      call.length ? h("div", { class: "call" }, ...call) : null,
      h("div", { class: `work${rail.length && main.length ? " two" : ""}` }, rail.length ? h("div", { class: "rail" }, ...rail) : null, main.length ? h("div", { class: "main" }, ...main) : null)));
    wide.disconnect();
    root.querySelectorAll<HTMLElement>(".sheet").forEach((el) => (ink(el, fresh), wide.observe(el)));
    fresh = false;
    root.querySelector<HTMLInputElement>(".mine input")?.focus({ preventScroll: true });
    if (focus) root.querySelector<HTMLElement>(`[data-focus="${focus}"]`)?.focus({ preventScroll: true });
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
  const timer = setInterval(look, 15_000);
  document.addEventListener("visibilitychange", look);
  void document.fonts?.ready.then(() => root.querySelectorAll<HTMLElement>(".sheet").forEach((el) => ink(el, false)));
  update(first);
  return { update, stop: () => (clearInterval(timer), wide.disconnect(), heard.dispose(), document.removeEventListener("visibilitychange", look)) };
}
