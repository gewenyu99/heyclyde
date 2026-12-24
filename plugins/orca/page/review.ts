// A review: the parts of the diff that have a comment, each comment under its line, and one answer for each comment.
import { type Answer, type Answers, type Block, type Comment, decisionOf, type Hunk, type Line, nextUndecided, noteKey as noteKeyOf, postSaid, reviewCount, reviewKey, reviewMessage, reviewNote, reviewParts, tourAsk, tourOf, visible } from "../core/sheet.ts";
import { ask, h } from "./dom.ts";

type Review = Extract<Block, { type: "review" }>;
/** What the sheet lends a review: its answers, its pens and stamps, and its status line. */
export type ReviewView = {
  /** Which comment of each review is open ("" for none), every text the person is writing by its key, and why a tour didn't open. */
  open: Map<number, string>; drafts: Map<string, string>; down: Map<number, string>;
  answers: () => Answers; live: () => boolean; launch: () => string;
  answer: (key: string, said: string, message: string) => Promise<void>;
  draw: () => void; say: (text: string) => void;
  stamp: (text: string, kind?: string) => Node; delivery: (a: Answer) => Node; circle: (red: boolean) => Node; nr: (n: number) => Node; pencil: () => Node;
  saidEl: (key: string) => Node | null;
};

const STATE = { undecided: "Undecided", post: "To post", dropped: "Dropped" };
const short = (file: string) => file.split("/").at(-1)!;
const count = (n: number, word: string) => `${n} ${word}`;

/** `n` keeps this review's state apart from another's. In a finished step (`past`) it's read, not answered. */
export function reviewEl(block: Review, n: number, past: boolean, v: ReviewView): HTMLElement {
  const answers = v.answers(), parts = reviewParts(block), can = v.live() && !past;
  // Until the person opens or answers one, the first comment without an answer is open.
  const open = v.open.get(n) ?? (past ? "" : nextUndecided(block, answers, ""));
  const show = (file: string, line: number) => void ask("sheet.open", { launch: v.launch(), file, line: line || undefined }).catch((e: Error) => v.say(e.message));
  const opener = (file: string, line: number, cls: string, text: string) =>
    h("button", { class: cls, disabled: !v.launch(), title: `Open ${short(file)}${line ? ` at line ${line}` : ""}`, "data-focus": `rv.${n}.${cls}.${file}.${line}`, onclick: () => show(file, line) }, text);

  function decide(i: number, said: string) {
    const c = block.comments[i], key = reviewKey(c);
    void v.answer(key, said, reviewMessage(block, i, said)).then(() => {
      const now = v.answers()[key];
      if (!now || now.said !== said || now.phase === "refused") return;
      if (said !== "drop") v.drafts.delete(key);
      // The person may have opened another comment while this one was sent. Then that one stays.
      if ((v.open.get(n) ?? c.id) !== c.id) return v.draw();
      const next = nextUndecided(block, v.answers(), c.id);
      v.open.set(n, next), v.draw();
      const to = next && document.querySelector<HTMLElement>(`[data-focus="${CSS.escape(`rv.${n}.${next}.text`)}"]`);
      if (to) to.closest(".rc")?.scrollIntoView({ block: "nearest" }), to.focus({ preventScroll: true });
    });
  }

  function commentEl(i: number, file: string, line: number, placed: boolean): HTMLElement {
    const c = block.comments[i], key = reviewKey(c), now = answers[key], { state, text } = decisionOf(now), on = open === c.id, id = `rv.${n}.${c.id}`;
    const row = h("button", { class: "rr", "aria-expanded": String(on), "data-focus": id, onclick: () => (v.open.set(n, on ? "" : c.id), v.draw()) },
      v.nr(i + 1), h("b", null, visible(c.title)), c.stamp ? v.stamp(c.stamp, c.ok ? "ok" : "dim") : h("span"),
      h("span", { class: `rs ${state}` }, STATE[state], now && now.phase !== "sent" ? v.delivery(now) : null), h("i", { class: "chev", "aria-hidden": "true" }));
    if (!on) return h("div", { class: `rc ${state}` }, row);

    const area = h("textarea", { "aria-label": `The text to post for comment ${i + 1}`, "data-focus": `${id}.text`, readonly: !can, rows: "2" }) as HTMLTextAreaElement;
    area.value = v.drafts.get(key) ?? (state === "post" ? text : c.post);
    const post = h("button", { class: "lift", "aria-pressed": String(state === "post"), disabled: !can || !area.value.trim(), onclick: () => decide(i, postSaid(area.value)) }, "Post this") as HTMLButtonElement;
    area.oninput = () => (v.drafts.set(key, area.value), v.open.set(n, c.id), post.disabled = !can || !area.value.trim());

    const noteKey = noteKeyOf(c), note = h("input", { type: "text", "aria-label": "Tell the agent what to change", placeholder: "Tell the agent what to change", "data-focus": `${id}.note` }) as HTMLInputElement;
    note.value = v.drafts.get(noteKey) ?? "";
    note.oninput = () => (v.drafts.set(noteKey, note.value), v.open.set(n, c.id));
    const tell = h("form", { class: "field", onsubmit: (e: Event) => {
      e.preventDefault();
      const said = note.value.trim();
      if (!said) return note.focus();
      v.drafts.delete(noteKey), void v.answer(noteKey, said, reviewNote(block, i, said));
    } }, note, h("button", { class: "lift" }, "Send"));

    const table = c.table ? h("table", { class: "rvt" },
      h("thead", null, h("tr", null, h("td"), ...c.table.cols.map((name) => h("th", { scope: "col" }, visible(name))))),
      h("tbody", null, ...c.table.rows.map((r) => h("tr", null, h("th", { scope: "row" }, visible(r.name)),
        ...r.values.map((value, k) => h("td", null, r.wrong === k ? h("span", { class: "key wrong" }, visible(value), v.circle(true)) : visible(value))))))) : null;
    return h("div", { class: `rc on ${state}` }, row, h("div", { class: "rvb" },
      c.says ? h("p", null, visible(c.says)) : null, table,
      file ? opener(file, line, "link", `Open ${short(file)}${line ? ` at line ${line}` : ""}`) : null,
      h("div", { class: "s rvs" },
        h("div", { class: "rvw" }, h("span", null, !placed ? "Goes in the review body" : line ? `Goes on line ${line}` : "Goes on this line"), can ? h("span", null, "Click the text to edit it") : null),
        area, h("div", { class: "rva" }, post, h("button", { class: "lift", "aria-pressed": String(state === "dropped"), disabled: !can, onclick: () => decide(i, "drop") }, "Drop it"))),
      v.saidEl(noteKey), can ? tell : null));
  }

  /** A commented line's number opens the file there, so a closed comment can be followed to its code too. */
  const lineEl = (l: Line, hit: boolean, file: string) => h("div", { class: `rl${l.isNew ? " new" : ""}${l.isOld ? " old" : ""}${hit ? " hit" : ""}` },
    hit && file && Number(l.n) ? opener(file, Number(l.n), "rln", l.n) : h("em", null, l.n), h("del", null, l.isNew ? "+" : l.isOld ? "−" : ""), h("code", null, visible(l.code) || " "));
  /** One file's parts, with each comment under its line. */
  function boxEl(file: string, hunks: Hunk[], placed: boolean): HTMLElement {
    const at = (k: Hunk, i: number) => Number(k.lines[i].n) || 0;
    const first = hunks.flatMap((k) => k.under.flatMap((u, i) => (u.length ? [at(k, i)] : [])))[0] ?? 0;
    return h("div", { class: "rvf" }, file ? opener(file, first, "rvn", visible(file)) : null,
      ...hunks.flatMap((k, j) => [j ? h("div", { class: "rgap" }) : null, ...k.lines.flatMap((l, i) => [lineEl(l, k.under[i].length > 0, file), ...k.under[i].map((c) => commentEl(c, file, at(k, i), placed))])]));
  }
  /** A comment on code outside the diff brings its own lines. It stands under the line its place names, or under the last one. */
  function bodyEl(i: number): HTMLElement {
    const c = block.comments[i], m = /^(.+?)(?::(\d+))?$/.exec(c.at.trim()), file = m?.[1] ?? "", line = Number(m?.[2] ?? 0);
    if (!c.lines.length) return h("div", { class: "rvf" }, commentEl(i, file, line, false));
    const hunks: Hunk[] = [];
    c.lines.forEach((l, k) => {
      if (!k || l.gap) hunks.push({ lines: [], under: [] });
      hunks.at(-1)!.lines.push(l), hunks.at(-1)!.under.push([]);
    });
    const home = hunks.find((k) => k.lines.some((l) => l.n === String(line))) ?? hunks.at(-1)!, row = home.lines.findIndex((l) => l.n === String(line));
    home.under[row < 0 ? home.lines.length - 1 : row] = [i];
    return boxEl(file, hunks, false);
  }

  // The tour: nothing is made until the person asks for one.
  const t = tourOf(block, answers), down = v.down.get(n), again = (text: string) => h("button", { class: "link", disabled: !can, "data-focus": `rv.${n}.tour`, onclick: () => (v.down.delete(n), void v.answer(t.key, "tour", tourAsk(t.ask))) }, text);
  const tour = t.state === "none" ? again("Take the tour")
    : t.state === "asked" || t.state === "making" ? h("span", { class: "rvm", role: "status" }, v.pencil(), "The tour is being made")
    : t.state === "failed" ? h("span", { class: "rvm" }, h("span", null, visible(t.note) || "The tour couldn't be made."), again("Try again"))
    : down ? h("span", { class: "rvm" }, h("span", null, down), again("Make it again"))
    : h("button", { class: "link", disabled: !v.launch(), "data-focus": `rv.${n}.tour`, onclick: () => void ask("sheet.open", { launch: v.launch(), url: t.url }).catch((e: Error) => (v.down.set(n, e.message), v.draw())) }, "Open the tour");

  const c = reviewCount(block, answers);
  return h("section", { class: "rv" },
    h("header", { class: "rvh" }, h("h2", null, "Review comments"), block.verdict ? h("span", { class: "mine" }, visible(block.verdict)) : null, h("div", { class: "rvtour" }, tour)),
    h("div", { class: "rvg" },
      parts.body.length ? h("h3", null, "In the review body") : null, ...parts.body.map(bodyEl),
      parts.files.length ? h("h3", null, "On the code") : null, ...parts.files.map((f) => boxEl(f.name, f.hunks, true))),
    h("footer", { class: "rvz" }, h("b", null, [count(c.post, "to post"), count(c.dropped, "dropped"), count(c.undecided, "undecided")].join(" · ")),
      c.undecided ? null : h("span", null, "Posting waits for your approval.")));
}
