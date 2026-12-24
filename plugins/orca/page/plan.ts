// The plan: every step in full before it starts, then one pen line across the top. A step is a stop on the line, and each agent on
// it is a stroke. Ink is done, dots haven't run.
import type { Stage } from "../core/sheet.ts";
import { h, svg } from "./dom.ts";

const H = 40, MID = H / 2, WOBBLE = [0, .9, -1, .6, -.7, 1.1, -.5, .8, -.9, 1, -.6];
const path = (d: string, c = "") => svg("path", { d, class: c });
const pic = (box: string, size: number, ...paths: SVGElement[]) => svg("svg", { viewBox: box, width: size, height: size, "aria-hidden": "true" }, ...paths);
const BLOB = "M13 1Q22 0 25 9Q27 19 18 24Q8 28 2 19Q-2 8 6 3Q9 1 13 1Z";
const RING = "M12 2Q20 1 22 9Q24 18 16 22Q7 24 3 17Q0 8 6 4Q8 2 13 2.5";
const SIGN = "M13 2L33 1.5Q35 2 44 13L44.5 28Q43 31 33 40L14 41Q11 40 2 29L1.5 14Q2 11 13 2Z";
const nib = () => pic("0 0 44 44", 32, path("M20 14L33 1Q37 -1 41 3Q45 7 43 11L30 24Z", "b"), path("M1 43L10 21Q13 16 20 14L30 24Q28 31 23 34Z", "n"), path("M2 42L15 29", "l"));

/** One stroke for each agent or run. The first `done` are ink. */
export function tally(n: number, done = n) {
  const lean = [[0, 1], [1, -1], [-1, 0], [1, 1], [0, 0]], strokes: SVGElement[] = [];
  let x = 4;
  for (let i = 0; i < n; i++) {
    const [a, b] = lean[i % 5];
    strokes.push(path(`M${x + a} ${2 + b}Q${x - 1} 8 ${x + b} ${15 - a}`, i < done ? "" : "left"));
    x += (i + 1) % 5 ? 6 : 11;
  }
  return svg("svg", { class: "tally", viewBox: `0 0 ${x} 17`, width: x, height: 17, "aria-hidden": "true" }, ...strokes);
}

const at = (kind: string, x: string, y: number, ...inside: Node[]) => h("span", { class: `mk ${kind}`, style: `left:${x};top:${y}px` }, ...inside);
const you = (kind: string, x: string) => at(kind, x, MID, svg("svg", { viewBox: "0 0 46 42", preserveAspectRatio: "none", "aria-hidden": "true" }, path(SIGN)), h("i", null, "you"));

function strokes(s: Stage, k: number, asks: boolean): Node {
  const n = Math.max(1, s.agents), done = s.state === "done" ? n : s.state === "now" ? (asks ? n : s.ready) : 0, gap = Math.min(10, (H - 8) / Math.max(1, n - 1)), top = MID - gap * (n - 1) / 2;
  const lines: SVGElement[] = [], marks: Node[] = [];
  for (let i = 0; i < n; i++) {
    const a = WOBBLE[(i + k) % 8], b = WOBBLE[(i + k) % 8 + 3], y = top + i * gap, x = 60;
    const from = n > 1 ? `M0 ${MID}C7 ${MID} 6 ${y} 13 ${y}` : `M0 ${y}`, to = n > 1 ? `86 ${y}C93 ${y} 93 ${MID} 100 ${MID}` : `100 ${y}`;
    if (s.state === "now" && i === done) {
      lines.push(path(`${from}C30 ${y + a} 40 ${y + b} ${x} ${y}`), path(`M${x + 3} ${y}C70 ${y} 80 ${y} ${to}`, "dot"));
      marks.push(at("nib", `${x}%`, y, nib()));
    } else lines.push(path(`${from}C35 ${y + a * 1.6} 60 ${y + b * 1.6} ${to}`, i < done ? "" : "dot"));
  }
  const line = s.agents ? svg("svg", { class: "line", viewBox: `0 0 100 ${H}`, preserveAspectRatio: "none", "aria-hidden": "true" }, ...lines) : null;
  const stop = !s.agents ? you("you", "0") : at(s.state, "0", MID, s.state === "skipped" ? pic("0 0 24 24", 18, path("M4 5Q12 12 20 20M20 4Q12 11 5 20", "x"))
    : s.state === "next" ? pic("0 0 24 24", 19, path(RING, "o")) : pic("0 0 26 26", 21, path(BLOB, "f"), ...(s.state === "done" ? [path("M7 13.5L11.5 18L19.5 8", "t")] : [])));
  return h("span", { class: "pens" }, line, stop, ...marks, asks && s.agents ? you("you on", "calc(100% - 44px)") : null);
}

const SAID: Record<Stage["state"], string> = { done: "Done", now: "Running", next: "Not started", skipped: "Skipped" };
export const crew = (s: Stage) => (s.agents ? `${s.agents} agent${s.agents > 1 ? "s" : ""}` : "You");

/** The plan while it runs. `said` is the person's comment on a step, and `more` draws what opens under it. */
export function trackEl(plan: Stage[], o: { asks: boolean; open: string; toggle: (id: string) => void; said: (s: Stage) => string; more: (s: Stage) => (Node | null)[] }) {
  const i = plan.findIndex((s) => s.state === "now"), next = plan.find((s, k) => k > i && s.state === "next");
  return h("nav", { class: "track", "aria-label": "Steps" },
    ...plan.map((s, k) => {
      const open = o.open === s.id, words = s.name.split(" "), last = words.pop()!;
      return h("div", { class: `stop ${s.state}${s.agents ? "" : " person"}${k > plan.length / 2 ? " end" : ""}` },
        h("button", { "aria-expanded": String(open), "aria-label": `Step ${k + 1}, ${s.name}. ${SAID[s.state]}. ${s.note}`, "data-focus": `stop.${s.id}`, onclick: () => o.toggle(s.id) },
          strokes(s, k, o.asks && s.state === "now"),
          h("span", { class: "nm" }, words.length ? `${words.join(" ")} ` : null, h("span", { class: "last" }, last)),
          h("span", { class: `ft${o.said(s) ? " mine" : ""}` }, o.said(s) || s.note || (s.state === "next" ? crew(s) : SAID[s.state]))),
        open ? h("div", { class: "drop" }, h("b", null, s.name), s.how ? h("p", null, s.how) : null, s.ends ? h("p", null, h("b", null, "Done when "), s.ends[0].toLowerCase() + s.ends.slice(1)) : null,
          s.note ? h("p", null, h("b", null, s.state === "done" ? "Result " : "Now "), s.note) : null, s.changed ? h("p", null, s.changed) : null, ...o.more(s)) : null);
    }),
    h("p", { class: "here" }, h("b", null, i < 0 ? (next ? "Between steps" : "Every step is done") : `Step ${i + 1} of ${plan.length}: ${plan[i].name}`), next ? h("span", null, `Next: ${next.name}`) : null));
}

/** The plan before it starts: what each step does, when it's done, who runs it, and the person's comments. */
export function planEl(plan: Stage[], more: (s: Stage) => (Node | null)[]) {
  const groups: { skill: string; why: string; steps: [Stage, number][] }[] = [];
  plan.forEach((s, i) => {
    const skill = s.skill || (s.agents ? "" : "you"), g = groups.at(-1);
    if (g && g.skill === skill) g.steps.push([s, i]);
    else groups.push({ skill, why: s.why, steps: [[s, i]] });
  });
  const pin = (s: Stage, i: number) => h("span", { class: `pin ${s.agents ? s.state : "person"}` },
    s.state === "skipped" ? pic("0 0 24 24", 24, path("M6 7Q12 12 18 18M18 6Q12 11 7 18", "x")) : pic(s.agents ? "0 0 24 24" : "0 0 46 42", 24, path(s.agents ? RING : SIGN)), s.state === "skipped" ? null : h("i", null, String(i + 1)));
  return h("div", { class: "plan" },
    h("div", { class: "cols", "aria-hidden": "true" }, ...["Skill", "", "Step", "Done when", "Who", "Your comments"].map((t) => h("span", null, t))),
    ...groups.map((g) => h("section", { class: "part" }, h("h2", null, h("code", null, g.skill), g.why ? h("span", null, g.why) : null),
      h("ol", null, ...g.steps.map(([s, i]) => h("li", { class: `st ${s.state}` }, pin(s, i), h("div", { class: "do" }, h("b", null, s.name), s.how ? h("p", null, s.how) : null), h("p", { class: "ends" }, s.ends),
        h("p", { class: `who${s.agents ? "" : " mine"}` }, s.agents ? tally(s.agents) : null, crew(s)), h("div", { class: "nt" }, ...more(s))))))));
}
