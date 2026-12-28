// What stands on a sheet when its chat stopped and asked nothing: the chat's last words, "Carry on", and a line to write on.
import type { Answer } from "../core/sheet.ts";
import { visible } from "../core/sheet.ts";
import { h } from "./dom.ts";

export type StuckView = {
  /** The quest went back on the board, and this chat can take it again. */
  lapsed?: boolean;
  /** The chat's last words. */
  said: string;
  /** The chat may be gone, so a new one is offered too. */
  lost: boolean;
  /** The last reply, shown while it isn't certain that it arrived. */
  last?: Answer;
  stamp: (a: Answer) => HTMLElement;
  field: (go: (said: string) => void) => HTMLElement;
  /** Empty words carry on. */
  reply: (said: string) => void;
  restart: () => void;
};
export function stuckEl({ lapsed, said, lost, last, stamp, field, reply, restart }: StuckView): HTMLElement {
  const missed = last && last.phase !== "sent" ? last : null, carry = missed?.said === "Carry on";
  return h("section", { class: "s ask stuck" }, h("h2", null, lapsed ? "The chat no longer has this quest." : "The chat stopped. What should it do?"),
    said ? h("blockquote", { tabindex: "0", "data-log": "said" }, visible(said)) : null,
    h("div", { class: "opts" },
      h("button", { class: "opt", "data-focus": "carry", onclick: () => reply("") }, h("b", null, "Carry on"), h("span", null, lapsed ? "It takes the quest back, then goes on from where it stopped." : "It goes on from where it stopped."), carry ? stamp(missed) : null),
      lost ? h("button", { class: "opt", "data-focus": "restart", onclick: restart }, h("b", null, "Start it again"), h("span", null, "A new chat takes the quest. This workspace stays.")) : null),
    missed && !carry ? h("div", { class: `said ${missed.phase}` }, h("p", null, visible(missed.said)), stamp(missed)) : null,
    field(reply));
}
