// A sheet: the work on one quest, drawn from the file its agent writes, and answered by clicking.
import { type Answer, answerKey, type Answers, type Block, hides, type Line, readFile, type Sheet, visible } from "../core/sheet.ts";
import type { SheetData } from "../worker.ts";
import { ask, h, svg } from "./dom.ts";

type Code = Extract<Block, { type: "code" }>;
type Strips = Extract<Block, { type: "strips" }>;
type Progress = Extract<Block, { type: "progress" }>;
type Action = Extract<Block, { type: "action" }>;
type Decision = Extract<Block, { type: "decision" }>;

const STAMPS: Record<Answer["phase"], [string, string]> = { sending: ["SENDING", "dim"], sent: ["SENT", ""], refused: ["NOT SENT", "bad"], unsure: ["COULDN'T CONFIRM", "bad"] };
const stamp = (text: string, kind = "", more = {}) => h("i", { class: `stamp ${kind}`, ...more, style: `font-style:normal;${(more as { style?: string }).style ?? ""}` }, text);
/** A pen stroke is never quite straight. */
const WOBBLE = [1.5, -1.6, 1.1, -1.2, 1.7, -1, 1.3, -1.4];

export function showSheet(root: HTMLElement, first: string) {
  let sheet: Sheet | null = null, broken = "", raw = "";
  let data: SheetData = { linked: false, stamp: null, answers: {} };
  /** Which state each code block shows, which line is being written on, the person's own marks on strips, and the point shown. */
  const shown = new Map<number, number>(), marks = new Map<string, boolean>(), points = new Map<number, string>();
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
    const tracks = (px: number) => block.traces.map(() => `${px}px`).join(" ");
    const box = h("div", { class: `sheet${at ? " fix" : ""}`, style: `--traces: ${tracks(104)}; --narrow: ${tracks(78)};` });
    if (block.name || block.file || block.traces.length) {
      box.append(h("div", { class: "hd" }, h("div", null, h("b", null, block.name), h("small", null, block.file)),
        ...block.traces.map((t, i) => h("div", { style: i ? `color:var(${i === 1 ? "--blue" : "--vio"})` : undefined }, h("b", null, t.name), h("small", null, t.note)))));
    }
    lines.forEach((line, i) => {
      const key = answerKey("note", block.file || block.name, line.code), note = answered(key), stops = line.stops.some(Boolean);
      box.append(h("button", { class: `l${line.isNew ? " new" : ""}${line.gap ? " sp" : ""}`, "data-i": i, disabled: !live() || !line.code, onclick: () => (writing = { key, draft: "" }, draw()) },
        h("code", null, visible(line.code) || " "),
        ...line.values.map((v, t) => h("i", { "data-t": t }, v ? h("span", { class: line.circle === t ? "key" : undefined }, visible(v)) : null)),
        h("div", { class: `say${stops ? " after" : ""}` }, line.say ? h("span", null, line.say) : null)));
      if (writing?.key === key) {
        const input = h("input", { "aria-label": "Your note on this line", placeholder: "Write on this line, then press Enter" }) as HTMLInputElement;
        input.value = writing.draft;
        input.oninput = () => void (writing = { key, draft: input.value });
        input.onkeydown = (e) => {
          if (e.key === "Escape") writing = null, draw();
          if (e.key !== "Enter" || e.isComposing || !input.value.trim()) return;
          const said = input.value.trim(), where = block.file || block.name;
          writing = null;
          void answer(key, said, `a note on this line${where ? ` of ${where}` : ""}:\n\n    ${line.code.trim()}\n\n${said}`);
        };
        box.append(h("div", { class: "s mine" }, input));
      } else if (note) {
        const [text, kind] = STAMPS[note.phase];
        box.append(h("div", { class: "s mine", style: "padding:8px 12px 14px" }, note.said, stamp(text, kind)));
      }
    });
    if (block.end) box.append(h("div", { class: "s goal" }, h("b", null, block.end.title), block.end.text ? h("span", null, block.end.text) : null));
    (box as HTMLElement & { lines?: Line[] }).lines = lines;
    const pick = block.states.length > 1 ? h("div", { class: "pick" }, ...block.states.map((s, i) =>
      h("button", { "aria-pressed": String(i === at), onclick: () => (shown.set(n, i), fresh = true, draw()) }, s.name || `State ${i + 1}`))) : null;
    return h("div", null, pick, box);
  }

  /** Draws the pen over a code block: one stroke for each trace, a circle around the value that matters, and stamps where a
   * trace stops. It measures the lines, so it runs again whenever they move. */
  function ink(box: HTMLElement, move: boolean) {
    box.querySelectorAll(".inks, :scope > .stamp").forEach((e) => e.remove());
    const lines = (box as HTMLElement & { lines?: Line[] }).lines ?? [], rows = [...box.querySelectorAll<HTMLElement>(".l")];
    let floor = -1;
    for (const row of rows) {
      const say = row.querySelector<HTMLElement>(".say")!, text = say.firstElementChild;
      say.classList.remove("flow");
      if (!text) continue;
      if (text.getBoundingClientRect().top < floor) say.classList.add("flow");
      floor = text.getBoundingClientRect().bottom;
    }
    const count = rows[0]?.querySelectorAll("i").length ?? 0;
    if (!count) return;
    const o = box.getBoundingClientRect(), mid = (e: Element) => (e.getBoundingClientRect().top + e.getBoundingClientRect().bottom) / 2 - o.top;
    // The pen passes a row at its first line, where the values are. Long code or a note can make the row taller.
    const half = parseFloat(getComputedStyle(rows[0]).lineHeight) / 2, first = (row: Element) => row.getBoundingClientRect().top - o.top + half;
    const cells = rows.map((r) => [...r.querySelectorAll("i")]), xs = cells[0].map((c) => c.getBoundingClientRect().left - o.left + 22);
    const past = xs[count - 1] - 22 + cells[0][count - 1].offsetWidth, head = box.querySelector<HTMLElement>(".hd")!, top = head.offsetTop + head.offsetHeight + 3;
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
        d += `C${px} ${y} ${px + 14} ${y} ${past + 6} ${y}`;
        stamps.push(stamp(lines[stop].stops[t], "ok", { style: `left:${past + 12}px;top:${y - 12}px` }));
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
    // Each step is as wide as its words need, so names never run into each other.
    const need = (s: Progress["steps"][number][number]) => Math.max(120, s.name.length * 8 + (s.stamp ? s.stamp.length * 7.6 + 34 : 0) + 56, s.note.length * 6.8 + 56,
      (s.points.reduce((a, p) => a + p.name.length * 7.4 + 20, 0) + 30) / (s.state === "now" ? .72 : 1) + 50);
    const widths = block.steps.map((s) => Math.max(...s.map(need))), W = widths.reduce((a, b) => a + b, 16), H = 48 + Math.max(...block.steps.map((s) => s.length)) * 88;
    const pens = ["--blue", "--vio", "--ok", "--ink2"], map = svg("svg", { class: "map", style: `max-width:${Math.round(W * 1.15)}px`, viewBox: `0 0 ${W} ${H}`, role: "group", "aria-label": "What's done, running and still to come" });
    const y = (count: number, i: number) => H / 2 + (i - (count - 1) / 2) * 88;
    let from: [number, number][] = [[8, H / 2]], snip = "", x1 = 8;
    block.steps.forEach((steps, c) => {
      const x0 = x1, w = widths[c], ends: [number, number][] = [];
      x1 += w;
      steps.forEach((s, i) => {
        const at = y(steps.length, i), pen = `var(${steps.length > 1 ? pens[i] : "--ink"})`, stop = s.state === "now" ? x0 + w * .72 : x1;
        const starts = steps.length > 1 && from.length === steps.length ? [from[i]] : from;
        starts.forEach(([fx, fy], k) => {
          const bend = c ? 44 : 0, main = k === 0;
          const d = `M${fx} ${fy}C${fx + bend * .6} ${fy} ${x0 + bend * .4} ${at} ${x0 + bend} ${at}` + (main ? `C${x0 + bend + w * .2} ${at - 4} ${stop - w * .2} ${at + 4} ${stop} ${at}` : "");
          map.append(svg("path", s.state === "next" ? { class: "pc", d } : { class: "ln", stroke: pen, d }));
        });
        const tx = x0 + (c ? 40 : 0);
        map.append(svg("text", { class: `name${s.state === "next" ? " q" : ""}`, x: tx, y: at - 16 }, s.name));
        if (s.note) map.append(svg("text", { class: "q", x: tx, y: at + (s.points.length ? 42 : 24) }, s.note));
        if (s.stamp) {
          const sw = s.stamp.length * 7.6 + 16;
          map.append(svg("g", { transform: `translate(${x1 - sw - 4} ${at - 36}) rotate(-4)` }, svg("rect", { width: sw, height: 22, rx: 3, fill: "var(--p0)", stroke: "var(--ok)", "stroke-width": 2 }), svg("text", { class: "st", x: sw / 2, y: 15.5, "text-anchor": "middle" }, s.stamp)));
        }
        if (s.state === "now") {
          map.append(svg("g", { transform: `translate(${stop} ${at})` }, svg("path", { d: "M0 0L5 -13L12 -9Z", fill: pen }), svg("path", { d: "M5 -13L28 -57C30 -61 39 -56 37 -52L12 -9Z", fill: "var(--p1)", stroke: pen, "stroke-width": 2, "stroke-linejoin": "round" }), svg("path", { d: "M23 -48L32 -43", stroke: pen, "stroke-width": 2 })));
        }
        const room = stop - tx - 10, letters = s.points.reduce((a, p) => a + p.name.length + 2.7, 0);
        let left = tx + 6;
        s.points.forEach((p, k) => {
          const id = `${c}.${i}.${k}`, on = points.get(n) === id, wide = room * (p.name.length + 2.7) / letters, px = left + wide / 2;
          left += wide;
          if (on) snip = p.code;
          const pick = () => (on ? points.delete(n) : points.set(n, id), draw());
          map.append(svg("g", { class: `pt${on ? " on" : ""}`, tabindex: 0, role: "button", "aria-pressed": String(on), "data-focus": `${n}.${id}`, onclick: pick, onkeydown: (e: KeyboardEvent) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), pick()) },
            svg("circle", { cx: px, cy: at, r: 5, stroke: pen, style: on ? `fill:${pen}` : undefined }), svg("text", { class: "m", x: px, y: at + 24, "text-anchor": "middle" }, p.name)));
        });
        ends.push([stop, at]);
      });
      from = ends;
    });
    return h("div", null, map, snip ? h("pre", { class: "snip" }, visible(snip)) : null);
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
    const top = h("div", { class: "top" }, h("span", { class: "word" }, "clyde"), sheet?.quest ? h("span", { class: "num" }, `#${sheet.quest}`) : null, data.stamp ? stamp(data.stamp, data.stamp === "DONE" ? "ok" : data.stamp === "WAITING FOR YOU" ? "" : "dim") : null);
    if (!sheet) return root.replaceChildren(top, h("h1", null, "This sheet can't be read."), h("p", { class: "says" }, broken), h("pre", { class: "snip", style: "max-width:none" }, raw));
    const main: HTMLElement[] = [], call: HTMLElement[] = [];
    sheet.blocks.forEach((b, n) => {
      if (b.type === "text") main.push(h("p", null, visible(b.text)));
      else if (b.type === "code") main.push(codeEl(b, n));
      else if (b.type === "strips") main.push(stripsEl(b));
      else if (b.type === "progress") main.push(progressEl(b, n));
      else call.push(b.type === "decision" ? decisionEl(b) : actionEl(b));
    });
    if (!data.linked && call.length) call.push(h("p", { class: "aside" }, "This sheet isn't linked to a chat the desk started, so it can't be answered."));
    else if (data.linked && sheet.blocks.some((b) => b.type === "code")) call.push(h("p", { class: "aside" }, "Click a line to write on it."));
    root.replaceChildren(top, h("h1", null, sheet.title || "Untitled sheet"), says ? h("p", { class: "says", role: "status" }, says) : "", broken ? h("p", { class: "says" }, `The file can't be read right now, so this is the last version that could. ${broken}`) : "",
      h("div", { class: `work${call.length && main.length ? " two" : ""}` }, h("div", { class: "main" }, ...main), call.length ? h("div", { class: "call" }, ...call) : null));
    wide.disconnect();
    root.querySelectorAll<HTMLElement>(".sheet").forEach((el) => (ink(el, fresh), wide.observe(el)));
    fresh = false;
    root.querySelector<HTMLInputElement>(".mine input")?.focus({ preventScroll: true });
    if (focus) root.querySelector<SVGElement>(`[data-focus="${focus}"]`)?.focus({ preventScroll: true });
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
