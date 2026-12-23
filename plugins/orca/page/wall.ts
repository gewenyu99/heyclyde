// The wall: bins of notes, the pickup pile, and what's being worked on.
import { type Bin, Board, moved, type Note, type Stamp, wallOf } from "../core/wall.ts";
import type { WallData } from "../worker.ts";
import { ask, clock, h, svg } from "./dom.ts";

const TITLES: Record<Exclude<Bin, "pile">, string> = { high: "High", normal: "Normal", low: "Low", you: "Only you" };
const BAD: Stamp[] = ["DIDN'T START", "COULDN'T CONFIRM"];
const KEYS: Record<string, Bin> = { p: "pile", h: "high", n: "normal", l: "low" };
const HINTS: Partial<Record<Stamp, string>> = {
  "STOPPED EARLY": "Its chat let go before it was done.",
  "DIDN'T START": "Its chat never claimed it.",
  "COULDN'T CONFIRM": "Orca didn't say whether the chat started. Look for it in Orca before you start another.",
};
/** A start makes a workspace and a chat, which can take a while in a big repo. */
const START_MS = 120_000;

export function showWall(root: HTMLElement): () => void {
  const age = h("span", { class: "age" }), says = h("div", { role: "status" }), body = h("div", { class: "wall" });
  root.replaceChildren(h("div", { class: "top" }, h("span", { class: "word" }, "clyde"), age), says, body);

  let open: number | null = null, dragging = false;
  /** The quest being asked "Which repo?", and what to do with the answer. */
  let asking: { id: number; then: (repo: string) => void } | null = null;
  const starting = new Set<number>();
  const board = new Board<WallData>(() => ask<WallData>("wall.read"), draw);

  const tell = (text = "") => says.replaceChildren(...(text ? [h("p", { class: "says" }, text)] : []));
  const fail = (e: unknown) => tell((e as Error).message);

  function move(note: Note, to: Bin, before?: number, project?: string) {
    const { quest } = note;
    if (note.bin === "you" || to === "you") return draw();
    tell(), open = null;
    if (to === "pile" && !project && board.value?.homeless.includes(quest.id)) {
      asking = { id: quest.id, then: (repo) => move(note, "pile", before, repo) };
      return draw();
    }
    asking = null;
    // High holds urgent notes too. Dropping one where it already is changes nothing.
    if (to === note.bin && to !== "pile") return draw();
    board.move((quests) => moved(quests, quest.id, to, before, project), () => ask("quest.move", { id: quest.id, to, before, project })).catch(fail);
  }
  function begin(note: Note, project?: string) {
    const { id } = note.quest;
    if (starting.has(id)) return;
    if (!project && board.value?.homeless.includes(id)) {
      asking = { id, then: (repo) => begin(note, repo) };
      return draw();
    }
    asking = null, open = null, tell();
    starting.add(id);
    draw();
    ask<{ state: string; reason: string }>("quest.start", { id, project }, START_MS)
      .then(({ state, reason }) => state === "started" || tell(reason), fail)
      .finally(() => (starting.delete(id), board.refresh()));
  }
  const act = (name: string, input: object) => () => (tell(), ask(name, input, START_MS).then(() => board.refresh(), fail));
  const button = (text: string, onclick: () => void) => h("button", { onclick: (e: Event) => (e.stopPropagation(), onclick()) }, text);

  /** The quest under this one in the pile, so it can keep its place. */
  const after = (id: number) => {
    const pile = wallOf(board.value!.quests, [], null, 0).bins.pile.map((n) => n.quest.id);
    return pile[pile.indexOf(id) + 1];
  };

  function whichRepo(note: Note) {
    const repos = board.value?.repos ?? [];
    return h("div", { class: "repo" },
      h("em", null, note.quest.project ? `There's no checkout of ${note.quest.project} here. Which repo?` : repos.length ? "Which repo?" : "Orca knows no repos yet. Add a project first."),
      h("div", null, ...repos.map((r) => button(r, () => asking?.then(r)))));
  }

  function noteEl(note: Note): HTMLElement {
    const { quest, stamp } = note, isOpen = open === quest.id;
    // Pickup passes these over, so the pile says which ones they are.
    const away = note.bin === "pile" && !stamp && board.value!.homeless.includes(quest.id);
    const el = h("div", { class: `s n${isOpen ? " open" : ""}${stamp || away ? " stamped" : ""}`, tabindex: 0, role: "button", "aria-expanded": String(isOpen), "data-id": quest.id },
      h("b", null, tag(quest.id), h("span", { class: note.urgent ? "red" : undefined, style: "color:inherit" }, quest.title)),
      h("span", { class: "done" }, quest.done_when),
      isOpen && quest.brief ? h("div", { class: "more" }, quest.brief) : null,
      isOpen && stamp && HINTS[stamp] ? h("div", { class: "more" }, HINTS[stamp]!) : null,
      isOpen && away ? h("div", { class: "more" }, `Pickup passes it over: ${quest.project ? `there's no checkout of ${quest.project} here` : "it names no repo"}.`) : null,
      isOpen ? h("div", { class: "do" },
        away ? button("Pick a repo", () => move(note, "pile", after(quest.id))) : null,
        note.bin !== "you" ? button("Start now", () => begin(note)) : null,
        note.bin !== "you" && note.bin !== "pile" ? button("Move to the pile", () => move(note, "pile")) : null,
        note.launch?.workspace ? button("Look for its chat", act("quest.open", { launch: note.launch.id })) : null) : null,
      asking?.id === quest.id ? whichRepo(note) : null,
      starting.has(quest.id) ? h("i", { class: "stamp dim", style: "font-style:normal" }, "STARTING") : stamp ? h("i", { class: `stamp ${BAD.includes(stamp) ? "bad" : "dim"}`, style: "font-style:normal" }, stamp) : away ? h("i", { class: "stamp dim", style: "font-style:normal" }, "NEEDS A REPO") : null);
    el.onkeydown = (e) => {
      if (e.target !== el || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Enter" || e.key === " ") e.preventDefault(), toggle(quest.id);
      else if (KEYS[e.key]) move(note, KEYS[e.key]);
    };
    if (!isOpen) drag(el, note);
    else el.onclick = (e) => (e.target as Element).closest(".more, .do, .repo") || toggle(quest.id);
    return el;
  }
  const toggle = (id: number) => (open = open === id ? null : id, asking = null, draw(), body.querySelector<HTMLElement>(`[data-id="${id}"]`)?.focus({ preventScroll: true }));

  /** Follows the pointer from the press. A press that doesn't move opens the note. */
  function drag(el: HTMLElement, note: Note) {
    el.onpointerdown = (e) => {
      if (e.button || (e.target as Element).closest(".repo")) return;
      const box = el.getBoundingClientRect(), dx = e.clientX - box.left, dy = e.clientY - box.top, w = el.offsetWidth, tall = el.offsetHeight;
      let gap: HTMLElement | undefined;
      el.setPointerCapture(e.pointerId);
      const stop = () => {
        el.onpointermove = el.onpointerup = el.onpointercancel = null;
        dragging = false;
        body.querySelectorAll(".over").forEach((x) => x.classList.remove("over"));
      };
      el.onpointermove = (m) => {
        if (!gap) {
          if (Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 5) return;
          dragging = true;
          gap = h("div", { class: "gap", style: `height:${tall}px` });
          el.before(gap);
          el.classList.add("drag");
          el.style.width = `${w}px`;
        }
        el.style.left = `${m.clientX - dx}px`, el.style.top = `${m.clientY - dy}px`;
        const under = document.elementsFromPoint(m.clientX, m.clientY) as HTMLElement[];
        const over = note.bin === "you" ? undefined : under.find((x) => x.dataset.bin && x.dataset.bin !== "you");
        body.querySelectorAll("[data-bin]").forEach((x) => x.classList.toggle("over", x === over));
        if (!over) return;
        const zone = over.querySelector(".zone")!, near = under.find((x) => x.classList.contains("n") && x !== el);
        if (near && zone.contains(near)) {
          const r = near.getBoundingClientRect();
          m.clientY > r.top + r.height / 2 ? near.after(gap) : near.before(gap);
        } else if (gap.parentNode !== zone) zone.append(gap);
      };
      el.onpointercancel = () => (stop(), draw());
      el.onpointerup = () => {
        stop();
        if (!gap) return toggle(note.quest.id);
        const to = (gap.closest("[data-bin]") as HTMLElement).dataset.bin as Bin;
        let next = gap.nextElementSibling as HTMLElement | null;
        if (next === el) next = next.nextElementSibling as HTMLElement | null;
        move(note, to, to === "pile" && next?.dataset.id ? Number(next.dataset.id) : undefined);
      };
    };
  }

  /** The number agents and messages call a quest by. */
  const tag = (id: number) => h("span", { class: "no" }, `#${id} `);
  const squiggle = (color: string) => svg("svg", { viewBox: "0 0 26 20", "aria-hidden": "true" }, svg("path", { class: "pen", style: `stroke:var(${color})`, d: "M2 14C7 9 9 17 14 12S20 7 24 9" }));
  function busyRow(note: Note) {
    const { quest, stamp, launch } = note, you = stamp === "WAITING FOR YOU", isOpen = open === quest.id;
    return h("div", { class: "row" },
      h("button", { "aria-expanded": String(isOpen), onclick: () => (you && launch ? act("quest.open", { launch: launch.id })() : toggle(quest.id)) },
        squiggle(you ? "--blue" : stamp === "STARTED" ? "--ink3" : "--vio"),
        h("b", null, tag(quest.id), quest.title),
        h("small", { class: you ? "you" : stamp === "STARTED" ? "dim" : undefined }, stamp!, launch || !quest.claimed_by ? "" : ` · ${quest.claimed_by}`)),
      isOpen || you ? h("div", { class: "do" },
        launch && !you ? button("Open", act("quest.open", { launch: launch.id })) : null,
        quest.state === "claimed" ? button("Put back", () => {
          tell(), open = null;
          board.move((quests) => moved(quests, quest.id, "wall"), () => ask("quest.move", { id: quest.id, to: "wall" })).catch(fail);
        }) : null) : null);
  }

  function pickupEl({ on, paused, last }: WallData["pickup"]) {
    const set = (text: string, to: boolean) => h("button", { class: "tiny", onclick: act("pickup.set", { on: to }) }, text);
    if (!on) return [h("p", null, "Pickup is off, so nothing here starts by itself."), set("Turn pickup on", true)];
    if (paused) return [h("p", null, `Pickup is paused. ${paused}`), set("Try again", true)];
    const late = last && Date.now() - Date.parse(last.at) > 25 * 60_000;
    return [
      h("p", null, last ? `${late ? "The last check was at" : "Checked at"} ${clock(last.at)}. ${last.reason}${late ? " Orca checks every 10 minutes while this computer is awake." : ""}` : "Orca checks the pile every 10 minutes. The first check hasn't run yet."),
      set("Turn pickup off", false),
    ];
  }

  function draw() {
    // Redrawing under the pointer would drop the note being dragged. The drop draws again.
    if (dragging) return;
    const { value, at, error } = board;
    const old = Date.now() - at > 90_000;
    age.className = `age${value && (error || old) ? " old" : ""}`;
    age.textContent = !value ? "" : error ? `Read at ${clock(at)}. Clyde can't be reached now.` : `Read at ${clock(at)}`;
    age.title = error;
    if (!value) return body.replaceChildren(h("p", { class: "none" }, error ? `Clyde's board can't be read. ${error}` : "Reading the board."));
    const { bins, busy, finished } = wallOf(value.quests, value.launches, value.chats, Date.now());
    const zone = (bin: Bin, empty: string) => h("div", { class: "zone" }, ...(bins[bin].length ? bins[bin].map(noteEl) : [h("p", { class: "none" }, empty)]));
    const keep = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.id : undefined;
    body.replaceChildren(
      h("div", { class: "bins" }, ...(Object.keys(TITLES) as (keyof typeof TITLES)[]).map((bin) =>
        h("section", { class: `bin ${bin}`, "data-bin": bin }, h("div", { class: "tape" }, TITLES[bin]), zone(bin, "Nothing here.")))),
      h("aside", { class: "pile", "data-bin": "pile" }, h("h2", null, "Pickup pile"), ...pickupEl(value.pickup),
        busy.length || finished.length ? h("div", { class: "rows" }, ...busy.map(busyRow), ...finished.map((l) =>
          h("div", { class: "row" }, h("button", { onclick: act("quest.open", { launch: l.id }) }, squiggle("--ok"), h("b", null, tag(l.quest), l.title), h("small", { class: "dim" }, "CLOSED")),
            h("div", { class: "do" }, button("Clear away its workspace", act("quest.clear", { launch: l.id })))))) : null,
        zone("pile", "Drag notes here. Urgent ones arrive by themselves.")));
    if (keep) body.querySelector<HTMLElement>(`[data-id="${keep}"]`)?.focus({ preventScroll: true });
  }

  const look = () => document.hidden || void board.refresh();
  const timer = setInterval(look, 30_000);
  document.addEventListener("visibilitychange", look);
  draw();
  void board.refresh();
  return () => (clearInterval(timer), document.removeEventListener("visibilitychange", look));
}
