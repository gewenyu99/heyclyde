// The plan: one list of steps, the same list before, during and after the run. The running step is a white panel that holds the
// work. A finished step is one line with its result.
import type { Stage } from "../core/sheet.ts";
import { h, svg } from "./dom.ts";

const RING = "M12 2Q20 1 22 9Q24 18 16 22Q7 24 3 17Q0 8 6 4Q8 2 13 2.5";
const SIGN = "M4 3Q12 1.5 20 3Q22.500 12 20.500 21Q12 22.500 3.500 21Q1.500 12 4 3Z";
const TICK = "M4 13.500Q7 15.500 9.400 19.400Q13 10 20.600 4.400";
const CROSS = "M5 6Q12 12 19 19M19 5Q12 11 6 19";

const SAID: Record<Stage["state"], string> = { done: "Done", now: "Running", next: "Not started", skipped: "Skipped" };
export const crew = (s: Stage) => (s.agents ? `${s.agents} agent${s.agents > 1 ? "s" : ""}` : "You");

export type PlanView = {
  /** Whether anything has run yet. */
  started: boolean;
  /** Whether the running step waits for the person. */
  asks: boolean;
  open: (s: Stage) => boolean;
  toggle: (s: Stage) => void;
  /** The person's comment on a step and what they can do about it. */
  more: (s: Stage) => (Node | null)[];
  /** The work of the running step. */
  work: Node[];
  /** How many lines its log has. */
  count: (s: Stage) => number;
  /** What it made, in two words. */
  made: (s: Stage) => string;
  /** What a finished step holds: what it made, its work and its log. */
  inside: (s: Stage) => Node[];
  /** The running step's log, closed until it's asked for. */
  log: (s: Stage) => { open: boolean; toggle: () => void; el: (s: Stage) => Node };
};

export function planEl(plan: Stage[], o: PlanView) {
  const groups: { skill: string; why: string; steps: [Stage, number][] }[] = [];
  plan.forEach((s, i) => {
    const skill = s.skill || (s.agents ? "" : "you"), g = groups.at(-1);
    if (g && g.skill === skill) g.steps.push([s, i]);
    else groups.push({ skill, why: s.why, steps: [[s, i]] });
  });
  const pin = (s: Stage, i: number) => {
    const d = s.state === "done" ? TICK : s.state === "skipped" ? CROSS : s.agents ? RING : SIGN;
    return h("span", { class: `pin ${s.state}${s.agents ? "" : " person"}` }, svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" }, svg("path", { d })), d === RING || d === SIGN ? h("i", null, String(i + 1)) : null);
  };
  const ends = (s: Stage) => (s.ends ? h("p", { class: "ends" }, h("span", null, "Done when: "), s.ends) : null);

  function step(s: Stage, i: number) {
    if (s.state === "now") {
      const progress = s.note || (s.agents > 1 ? `${s.ready} of ${s.agents} agents done` : "");
      return h("li", { class: `st now${o.asks ? " asks" : ""}`, "aria-current": "step" }, pin(s, i), h("div", { class: "panel" },
        h("div", { class: "head" }, h("b", null, s.name), ends(s), progress ? h("span", { class: "result" }, progress) : null, h("div", { class: "nt" }, o.count(s) ? h("button", { class: "peek", "aria-expanded": String(o.log(s).open), "data-focus": `peek.${s.id}`, onclick: o.log(s).toggle }, `Log (${o.count(s)})`) : null, ...o.more(s))),
        ...(o.log(s).open ? [o.log(s).el(s)] : []), ...o.work));
    }
    const open = !o.started || o.open(s), name = h("b", null, s.name);
    // Before the start every step is open, so there's nothing to click.
    const title = o.started ? h("button", { class: "nm", "aria-expanded": String(open), "aria-label": `Step ${i + 1}, ${s.name}. ${SAID[s.state]}.`, "data-focus": `fold.${s.id}`, onclick: () => o.toggle(s) }, name) : name;
    const inside = open && o.started ? o.inside(s) : [];
    const peek = !open && o.made(s) ? h("button", { class: "peek", "data-focus": `peek.${s.id}`, onclick: () => o.toggle(s) }, o.made(s)) : null;
    const result = s.state === "next" ? null : h("span", { class: "result" }, s.note || (s.state === "skipped" ? SAID.skipped : ""));
    return h("li", { class: `st ${s.state}${open ? " open" : ""}` }, pin(s, i), h("div", { class: "does" }, title, open && s.how ? h("p", null, s.how) : null),
      h("div", { class: "to" }, o.started ? result : null, open ? ends(s) : null), h("p", { class: `who${s.agents ? "" : " mine"}` }, crew(s)), h("div", { class: "nt" }, peek, ...o.more(s)), inside.length ? h("div", { class: "past" }, ...inside) : null);
  }
  return h("div", { class: `plan${o.started ? " going" : ""}` }, ...groups.map((g) => h("section", { class: "part" },
    h("h2", null, h("code", null, g.skill), g.why && !o.started ? h("span", null, g.why) : null), h("ol", null, ...g.steps.map(([s, i]) => step(s, i))))));
}
