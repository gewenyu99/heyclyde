// The wall: bins of notes, the pickup pile, and what's being worked on.
import { agentFor, startsHere, bare, claimVersion, type Bin, Board, missingFor, moved, newsOf, type Note, type Quest, repoIn, type Stamp, wallOf } from "../core/wall.ts";
import { needText } from "../core/need.ts";
import { type Answer, visible } from "../core/sheet.ts";
import type { BotsData, DisplayData, DisplayIdentity, DisplayRole, OrcaLayoutPreset, OrcaLayoutResult, RestoreResult, WallData } from "../core/views.ts";
import { botsNews, drawBots } from "./bots.ts";
import { displaysNews, drawDisplays } from "./displays.ts";
import { basket, spikeFoot, spikeTip } from "./doodles.ts";
import { ask, clock, day, face, h, svg } from "./dom.ts";
import { createScaleController } from "./scale.ts";

const TITLES: Record<Exclude<Bin, "pile">, string> = { high: "High", normal: "Normal", low: "Low", you: "Only you" };
const BAD: Stamp[] = ["DIDN'T START", "COULDN'T CONFIRM"];
const KEYS: Record<string, Bin> = { p: "pile", h: "high", n: "normal", l: "low" };
const HINTS: Partial<Record<Stamp, string>> = {
  "STOPPED EARLY": "Its chat let go of it, or its claim ran out.",
  "DIDN'T START": "Its chat never claimed it.",
  "COULDN'T CONFIRM": "Orca didn't say whether the chat started. Look for it in Orca before you start another.",
};
/** A start makes a workspace and a chat, which can take a while in a big repo. */
const START_MS = 120_000;

/** Reading every bot's chats, items and tools across Orca can take longer than a wall read. */
const BOTS_MS = 60_000;

export function showWall(root: HTMLElement): () => void {
  const startView = new URLSearchParams(location.search).get("view");
  let activeTab: "wall" | "bots" | "displays" = startView === "bots" ? "bots" : startView === "displays" ? "displays" : "wall";
  let stopped = false, viewGen = 0, botsReq = 0, botsData: BotsData | null = null, botsAt = 0, botsError = "";
  let displaysReq = 0, displaysOp = 0, displaysData: DisplayData | null = null, displaysAt = 0, displaysError = "", displaysBusy = "", displaysNotice = "";
  const age = h("span", { class: "age" }), says = h("div", { class: "told", role: "status" }), body = h("div", { class: activeTab });
  const news = h("div", { class: "news" }), talk = h("button", { class: "lift", hidden: true, onclick: () => (board.value?.bot ? act("bot.chat", {})() : makeBot()) });
  const wallTab = h("button", { role: "tab", "data-view": "wall", "aria-selected": String(activeTab === "wall"), onclick: () => switchTab("wall") }, "Wall");
  const botsTab = h("button", { role: "tab", "data-view": "bots", "aria-selected": String(activeTab === "bots"), onclick: () => switchTab("bots") }, "Bots");
  const displaysTab = h("button", { role: "tab", "data-view": "displays", "aria-selected": String(activeTab === "displays"), onclick: () => switchTab("displays") }, "Displays");
  const tabs = h("nav", { class: "tabs", role: "tablist", "aria-label": "Clyde views" }, wallTab, botsTab, displaysTab);
  const tell = (text = "") => says.replaceChildren(...(text ? [h("p", { class: "says" }, text)] : []));
  const fail = (e: unknown) => tell((e as Error).message);
  const scaleCtrl = createScaleController(root, {
    onScaleChange: (scale) => {
      if (displaysData) {
        displaysData = { ...displaysData, prefs: { ...displaysData.prefs, fontScale: scale } };
        if (activeTab === "displays") drawDisplaysView();
      }
    },
    onBusyChange: () => {
      if (activeTab === "displays") drawDisplaysView();
    },
    onError: fail,
  });
  root.replaceChildren(h("div", { class: "top" }, face(), news, tabs, scaleCtrl.el, h("div", { class: "side" }, talk, age)), says, body);

  let open: number | null = null, dragging = false;
  /** Whether the trash shows what's in it, and the last quest thrown there, until something else moves. */
  let rummaging = false, thrown: number | null = null;
  /** The quest whose repos are being picked, and the ones picked so far. `first` stand on top while it's open. `start` starts it with them. In the pile each press counts at once. */
  let asking: { id: number; picked: string[]; first: string[]; start: boolean } | null = null;
  const pickRepos = (id: number, start: boolean, picked: string[] = []) => ({ id, picked, first: picked, start });
  const homes = (id: number) => board.value?.homes[id] ?? [];
  const starting = new Set<number>();
  /** What's being written in "another repo", and the clones asked for here, each with the quest it's for. */
  let another = "";
  const cloning = new Map<string, number>();
  /** What's being written to each chat that stopped, and the ones it's on its way to. By launch. */
  const drafts = new Map<string, string>(), replying = new Set<string>();
  const board = new Board<WallData>(() => ask<WallData>("wall.read"), () => {
    cloned();
    if (activeTab === "wall") draw();
    else if (board.value) talk.hidden = false, talk.textContent = board.value.bot ? "Talk to Clyde" : "Make Clyde a bot";
  });

  function switchTab(next: "wall" | "bots" | "displays") {
    if (next === activeTab) return;
    activeTab = next;
    viewGen++;
    dragging = false;
    tell();
    wallTab.setAttribute("aria-selected", String(next === "wall"));
    botsTab.setAttribute("aria-selected", String(next === "bots"));
    displaysTab.setAttribute("aria-selected", String(next === "displays"));
    body.className = next;
    if (next === "bots") {
      drawBotsView();
      void refreshBots();
    } else if (next === "displays") {
      drawDisplaysView();
      void refreshDisplays();
    } else {
      draw();
      void board.refresh();
    }
  }

  async function refreshDisplays() {
    const gen = viewGen, req = ++displaysReq, began = Date.now();
    try {
      const value = await ask<DisplayData>("display.read", {}, 20_000);
      if (gen !== viewGen || req !== displaysReq || activeTab !== "displays") return;
      displaysData = value, displaysAt = began, displaysError = "";
      scaleCtrl.sync(value.prefs);
    } catch (e) {
      if (gen !== viewGen || req !== displaysReq || activeTab !== "displays") return;
      displaysError = (e as Error).message;
    }
    if (gen === viewGen && req === displaysReq && activeTab === "displays") drawDisplaysView();
  }

  async function bindDisplayRole(role: DisplayRole, identity: DisplayIdentity | null) {
    const gen = viewGen, op = ++displaysOp;
    displaysBusy = `Saving ${role} display binding…`, displaysNotice = "", drawDisplaysView();
    try {
      await ask("display.setRole", { role, identity });
      if (stopped || op !== displaysOp) return;
      displaysNotice = identity ? `Bound ${role} role to ${identity.name || identity.uuid || "selected display"}.` : `Reset ${role} role to Auto.`;
    } catch (e) {
      if (!stopped && op === displaysOp && gen === viewGen && activeTab === "displays") fail(e);
    } finally {
      if (op === displaysOp) displaysBusy = "";
      if (!stopped && activeTab === "displays") {
        drawDisplaysView();
        if (op === displaysOp) void refreshDisplays();
      }
    }
  }

  async function restoreDisplayApp(app: string, role: DisplayRole) {
    const gen = viewGen, op = ++displaysOp;
    displaysBusy = `Restoring ${app} to ${role} display…`, displaysNotice = "", tell(), drawDisplaysView();
    try {
      const res = await ask<RestoreResult>("display.restore", { app, role }, 30_000);
      if (stopped || op !== displaysOp) return;
      displaysNotice = res.ok
        ? `${res.app}: ${res.status}${res.after ? ` (${res.after.x}, ${res.after.y} · ${res.after.width}×${res.after.height})` : ""}.`
        : `${res.app} (${res.status}): ${res.actionNeeded || res.error || "Could not move window."}`;
    } catch (e) {
      if (!stopped && op === displaysOp && gen === viewGen && activeTab === "displays") fail(e);
    } finally {
      if (op === displaysOp) displaysBusy = "";
      if (!stopped && activeTab === "displays") {
        drawDisplaysView();
        if (op === displaysOp) void refreshDisplays();
      }
    }
  }

  async function applyOrcaLayout(preset: OrcaLayoutPreset) {
    const gen = viewGen, op = ++displaysOp;
    displaysBusy = `Applying Orca ${preset} pane layout…`, displaysNotice = "", tell(), drawDisplaysView();
    try {
      const res = await ask<OrcaLayoutResult>("display.layout", { preset }, 30_000);
      if (stopped || op !== displaysOp) return;
      displaysNotice = res.ok
        ? `Orca ${preset} layout: ${res.status}${res.actionsTaken.length ? ` (${res.actionsTaken.join(", ")})` : ""}.`
        : `Orca ${preset} layout (${res.status}): ${res.error || "Could not update panes."}`;
    } catch (e) {
      if (!stopped && op === displaysOp && gen === viewGen && activeTab === "displays") fail(e);
    } finally {
      if (op === displaysOp) displaysBusy = "";
      if (!stopped && activeTab === "displays") {
        drawDisplaysView();
        if (op === displaysOp) void refreshDisplays();
      }
    }
  }

  function drawDisplaysView() {
    if (stopped || activeTab !== "displays") return;
    const old = displaysAt > 0 && Date.now() - displaysAt > 90_000;
    age.className = `age${displaysData && (displaysError || old) ? " old" : ""}`;
    age.textContent = !displaysData ? "" : displaysError ? `Read at ${clock(displaysAt)}. Couldn't refresh displays.` : `Read at ${clock(displaysAt)}`;
    age.title = displaysError;
    const liveScale = scaleCtrl.value();
    const viewData = displaysData ? { ...displaysData, prefs: { ...displaysData.prefs, fontScale: liveScale } } : null;
    const { lead, rest } = displaysNews(viewData, displaysError);
    news.replaceChildren(h("b", null, lead), rest ? h("span", null, rest) : "");
    if (board.value) talk.hidden = false, talk.textContent = board.value.bot ? "Talk to Clyde" : "Make Clyde a bot";
    drawDisplays(body, viewData, displaysError, displaysBusy, displaysNotice, {
      onSetScale: (input) => void scaleCtrl.set(input),
      onBindRole: (role, identity) => void bindDisplayRole(role, identity),
      onRestoreApp: (app, role) => void restoreDisplayApp(app, role),
      onApplyOrcaLayout: (preset) => void applyOrcaLayout(preset),
      onRefresh: () => void refreshDisplays(),
    }, liveScale, scaleCtrl.busy());
  }

  async function refreshBots() {
    const gen = viewGen, req = ++botsReq, began = Date.now();
    try {
      const value = await ask<BotsData>("bots.read", {}, BOTS_MS);
      if (gen !== viewGen || req !== botsReq || activeTab !== "bots") return;
      botsData = value, botsAt = began, botsError = "";
    } catch (e) {
      if (gen !== viewGen || req !== botsReq || activeTab !== "bots") return;
      botsError = (e as Error).message;
    }
    if (gen === viewGen && req === botsReq && activeTab === "bots") drawBotsView();
  }

  function openBotChat(bot: string, chatId: string) {
    tell();
    ask("bots.openChat", { bot, chatId }).catch(fail);
  }

  function drawBotsView() {
    if (activeTab !== "bots") return;
    const old = botsAt > 0 && Date.now() - botsAt > 90_000;
    age.className = `age${botsData && (botsError || old) ? " old" : ""}`;
    age.textContent = !botsData ? "" : botsError ? `Read at ${clock(botsAt)}. Orca couldn't be reached now.` : `Read at ${clock(botsAt)}`;
    age.title = botsError;
    const { lead, rest } = botsNews(botsData, botsError);
    news.replaceChildren(h("b", null, lead), rest ? h("span", null, rest) : "");
    if (board.value) talk.hidden = false, talk.textContent = board.value.bot ? "Talk to Clyde" : "Make Clyde a bot";
    drawBots(body, botsData, botsError, openBotChat);
  }

  function move(note: Note, to: Bin, before?: number) {
    const { quest } = note;
    if (note.bin === "you" || to === "you") return draw();
    tell(), open = null, thrown = null;
    // A note always goes where it's put. One with no repo here is asked for it in the pile, since pickup passes it over until then.
    const homeless = to === "pile" && board.value!.homeless.includes(quest.id);
    asking = homeless ? pickRepos(quest.id, false) : null;
    // High holds urgent notes too. Dropping one where it already is changes nothing.
    if (to === note.bin && to !== "pile") return draw();
    board.move((quests) => moved(quests, quest.id, to, before), () => ask("quest.move", { id: quest.id, to, before })).catch((e) => (asking?.id === quest.id && (asking = null, draw()), fail(e)));
    if (homeless) body.querySelector(`[data-id="${quest.id}"]`)?.scrollIntoView({ block: "nearest" });
  }
  function throwAway({ quest }: Note) {
    tell(), open = null, asking = null, thrown = quest.id;
    board.move((quests) => moved(quests, quest.id, "trash"), () => ask("quest.move", { id: quest.id, to: "trash" })).catch((e) => (thrown = null, fail(e)));
  }
  function takeBack(id: number) {
    tell(), thrown = null;
    board.move((quests) => moved(quests, id, "wall"), () => ask("quest.move", { id, to: "wall" })).catch(fail);
  }
  function begin(note: Note, repos?: string[]) {
    // "Start here anyway" is the one start a note for another computer offers.
    const { id, elsewhere } = note.quest;
    if (starting.has(id)) return;
    if (!repos && board.value?.homeless.includes(id)) {
      asking = pickRepos(id, true);
      return draw();
    }
    asking = null, open = null, tell();
    starting.add(id);
    draw();
    ask<{ state: string; reason: string }>("quest.start", { id, repos, ...(elsewhere ? { here: true } : {}) }, START_MS)
      .then(({ state, reason }) => state === "started" || tell(reason), fail)
      .finally(() => (starting.delete(id), board.refresh()));
  }
  const act = (name: string, input: object) => () => (tell(), ask(name, input, START_MS).then(() => board.refresh(), fail));
  /** Tells a chat that stopped what to do. Empty words mean "Carry on". */
  function reply(launch: string, said: string) {
    if (replying.has(launch)) return;
    tell(), replying.add(launch), draw();
    ask<Answer>("quest.reply", { launch, said }, START_MS).then((a) => {
      if (a.phase === "sent" && a.said === drafts.get(launch)?.trim()) drafts.delete(launch);
      tell(a.error);
    }, fail).finally(() => (replying.delete(launch), board.refresh()));
  }
  /** Gives a quest whose chat is gone a new one. */
  function restart(quest: Quest, launch: string) {
    const { id } = quest;
    if (starting.has(id)) return;
    tell(), starting.add(id), draw();
    ask<{ state: string; reason: string }>("quest.restart", { launch, claim: claimVersion(quest) }, START_MS).then(({ state, reason }) => state === "started" || tell(reason), fail).finally(() => (starting.delete(id), board.refresh()));
  }
  /** Turns the bot called Clyde into Clyde. Only the person can make the bot itself, in Orca's Bots. */
  function makeBot() {
    talk.setAttribute("disabled", "");
    ask<{ said: string }>("bot.setup", {}, START_MS).then(({ said }) => (tell(said), board.refresh(), activeTab === "bots" && void refreshBots()), fail).finally(() => talk.removeAttribute("disabled"));
  }
  const button = (text: string, onclick: () => void) => h("button", { onclick: (e: Event) => (e.stopPropagation(), onclick()) }, text);

  /** The quest under this one in the pile, so it can keep its place. */
  const after = (id: number) => {
    const pile = wallOf(board.value!.quests, [], null, 0).bins.pile.map((n) => n.quest.id);
    return pile[pile.indexOf(id) + 1];
  };

  /** Adds a repo to the ones a quest works in, or takes it away. */
  function pick(id: number, repo: string) {
    if (asking?.id !== id) return;
    const picked = asking.picked.includes(repo) ? asking.picked.filter((r) => r !== repo) : [...asking.picked, repo];
    asking = { ...asking, picked };
    if (asking.start || !picked.length) return draw();
    const before = after(id);
    tell(), board.move((quests) => moved(quests, id, "pile", before, picked[0]), () => ask("quest.move", { id, to: "pile", before, repos: picked })).catch(fail);
  }
  /** Clones a repo that isn't here, for this quest. */
  function clone(id: number, text: string) {
    const repo = repoIn(text);
    if (!repo) return tell("Write it as owner/repo, or paste its GitHub link.");
    if (cloning.has(repo)) return;
    tell(), another = "", cloning.set(repo, id), draw();
    ask("repo.clone", { repo }).then(() => board.refresh(), (e) => (cloning.delete(repo), draw(), fail(e)));
  }
  let soon: ReturnType<typeof setTimeout> | undefined;
  /** After each read: a clone that's done is picked for its quest, and one that failed says why. */
  function cloned() {
    const { value } = board;
    if (!value || board.error) return;
    for (const [repo, id] of cloning) {
      if (value.clones[repo]) cloning.delete(repo), tell(value.clones[repo]!);
      else if (value.repos.includes(repo)) {
        cloning.delete(repo);
        if (asking?.id === id && !asking.picked.includes(repo)) pick(id, repo);
      }
    }
    clearTimeout(soon);
    if (cloning.size) soon = setTimeout(() => void board.refresh(), 2000);
  }
  function cloneEl({ quest }: Note) {
    const going = [...cloning].filter(([, id]) => id === quest.id).map(([repo]) => repo), offers = [...new Set([...going, ...missingFor(quest, board.value!.quests, board.value!.repos)])], runs = (r: string) => cloning.has(r) || board.value!.clones[r] === null;
    // Named like a reply, so a redraw leaves the cursor where it is.
    const input = h("input", { type: "text", placeholder: "owner/repo or a GitHub link", "aria-label": "Another repo to clone", "data-reply": "clone" }) as HTMLInputElement;
    input.value = another, input.oninput = () => void (another = input.value);
    return h("div", { class: "get" },
      h("em", null, "Not on this computer? Clyde can clone it into ~/.clyde/projects."),
      ...offers.map((r) => h("button", { disabled: runs(r), onclick: (e: Event) => (e.stopPropagation(), clone(quest.id, r)) }, runs(r) ? `Cloning ${r}` : `Clone ${r}`)),
      h("form", { class: "field", onsubmit: (e: Event) => (e.preventDefault(), input.value.trim() ? clone(quest.id, input.value) : input.focus()) }, input, h("button", null, "Clone")));
  }
  function whichRepos(note: Note) {
    // The ones it has come first, then the ones its title names, since the list is long and its box is short. A press moves nothing.
    const { picked, first, start } = asking!, names = (r: string) => note.quest.title.toLowerCase().includes(bare(r)), all = board.value?.repos ?? [], rest = all.filter((r) => !first.includes(r));
    const repos = [...first, ...rest.filter(names), ...rest.filter((r) => !names(r))], only = !start && picked.length === 1;
    return h("div", { class: "repo" },
      h("em", null, picked.length ? "It works in these. Press more to add them." : !all.length ? "There are no repos on this computer yet." : `${note.quest.project ? `There's no checkout of ${note.quest.project} here. ` : ""}Which repos? Pick every one it needs.`),
      h("div", { class: "list" }, ...repos.map((r) => h("button", { "aria-pressed": String(picked.includes(r)), disabled: only && r === picked[0], title: only && r === picked[0] ? "Add another before you take this one away" : undefined, onclick: (e: Event) => (e.stopPropagation(), pick(note.quest.id, r)) }, r))),
      cloneEl(note),
      picked.length ? h("div", { class: "do" }, start ? button("Start it", () => begin(note, picked)) : button("Done", () => (asking = null, draw()))) : null);
  }

  function noteEl(note: Note, next = false): HTMLElement {
    const { quest, stamp } = note, isOpen = open === quest.id;
    // Pickup passes these over, so the pile says which ones they are.
    const away = note.bin === "pile" && !stamp && board.value!.homeless.includes(quest.id);
    // The chat it had can take it again, with its workspace and its sheet.
    const carry = Boolean(note.launch && !replying.has(note.launch.id) && board.value!.carry.includes(note.launch.id));
    const el = h("div", { class: `s n${isOpen ? " open" : ""}${stamp || away ? " stamped" : ""}`, tabindex: 0, role: "button", "aria-expanded": String(isOpen), "data-id": quest.id },
      h("div", { class: "from" }, `#${quest.id}`, h("span", null, [(homes(quest.id).length ? homes(quest.id) : quest.project ? [quest.project] : []).map(bare).join(", "), agentFor(quest) === "claude" ? "" : `for ${quest.assignee}`, quest.elsewhere ? `on ${quest.elsewhere}` : ""].filter(Boolean).join(", ")), next ? h("em", null, "NEXT") : note.urgent ? h("em", { class: "red" }, "URGENT") : null),
      h("b", null, quest.title),
      isOpen ? h("div", { class: "more" }, h("strong", null, "Done when "), quest.done_when) : null,
      isOpen && quest.brief ? h("div", { class: "more" }, quest.brief) : null,
      isOpen && stamp && HINTS[stamp] ? h("div", { class: "more" }, HINTS[stamp]!) : null,
      isOpen && away ? h("div", { class: "more" }, `Pickup passes it over: ${quest.project ? `there's no checkout of ${quest.project} here` : "it names no repo"}.`) : null,
      isOpen ? h("div", { class: "when" }, `Posted ${day(quest.created_at)}. Changed ${day(quest.updated_at)}.`) : null,
      isOpen ? h("div", { class: "do" },
        note.bin === "pile" && agentFor(quest) ? button(away ? "Pick its repos" : "Change repos", () => (asking = pickRepos(quest.id, false, homes(quest.id)), open = null, draw())) : null,
        carry ? button("Carry on", () => reply(note.launch!.id, "")) : null,
        note.bin !== "you" && startsHere(quest) ? button(carry ? "Start a new chat" : "Start now", () => begin(note)) : null,
        note.bin !== "you" && quest.elsewhere && agentFor(quest) ? button("Start here anyway", () => begin(note)) : null,
        note.bin !== "you" && note.bin !== "pile" && startsHere(quest) ? button("Move to the pile", () => move(note, "pile")) : null,
        note.launch?.workspace ? button("Look for its chat", act("quest.open", { launch: note.launch.id })) : null,
        button("Throw away", () => throwAway(note))) : null,
      asking?.id === quest.id ? whichRepos(note) : null,
      starting.has(quest.id) ? h("i", { class: "stamp dim", style: "font-style:normal" }, "STARTING") : stamp ? h("i", { class: `stamp ${BAD.includes(stamp) ? "bad" : "dim"}`, style: "font-style:normal" }, stamp) : away ? h("i", { class: "stamp dim", style: "font-style:normal" }, "NEEDS A REPO") : null);
    el.onkeydown = (e) => {
      if (e.target !== el || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Enter" || e.key === " ") e.preventDefault(), toggle(quest.id);
      else if (e.key === "Backspace" || e.key === "Delete") throwAway(note);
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
          el.style.width = `${w}px`, el.style.transformOrigin = `${dx}px ${dy}px`;
        }
        el.style.left = `${m.clientX - dx}px`, el.style.top = `${m.clientY - dy}px`;
        const under = document.elementsFromPoint(m.clientX, m.clientY) as HTMLElement[];
        // A quest only the person can do stays in its bin, but it can be thrown away.
        const over = under.find((x) => x.dataset.bin === "trash" || (note.bin !== "you" && x.dataset.bin && x.dataset.bin !== "you"));
        body.querySelectorAll("[data-bin]").forEach((x) => x.classList.toggle("over", x === over));
        el.classList.toggle("going", over?.dataset.bin === "trash");
        if (over?.dataset.bin === "trash") return gap.remove();
        if (!gap.isConnected) el.before(gap);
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
        if (!gap.isConnected) return throwAway(note);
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
  /** A line to write to a chat that stopped. What's written stays through every redraw. */
  function replyEl(launch: string, id: number, off: boolean) {
    const input = h("input", { type: "text", placeholder: "Tell it what to do", "aria-label": `Tell #${id} what to do`, "data-reply": launch, disabled: off }) as HTMLInputElement;
    input.value = drafts.get(launch) ?? "";
    input.oninput = () => void drafts.set(launch, input.value);
    return h("form", { class: "field", onsubmit: (e: Event) => (e.preventDefault(), input.value.trim() ? reply(launch, input.value.trim()) : input.focus()) }, input, h("button", { class: "lift", disabled: off }, off ? "Sending" : "Send"));
  }
  function busyRow(note: Note) {
    const { quest, stamp, launch } = note, you = stamp === "WAITING FOR YOU", isOpen = open === quest.id;
    // What it waits for can be pressed right here. With nothing asked on its sheet, that's a reply to its chat.
    const need = you && launch ? board.value!.waits[launch.id] : undefined, stuck = need?.kind === "reply", off = Boolean(launch && replying.has(launch.id)) || starting.has(quest.id);
    const sheet = launch ? act("quest.open", { launch: launch.id }) : () => {};
    const carry = Boolean(launch && board.value!.carry.includes(launch.id));
    const go = (text: string, does: () => void) => h("button", { class: "go", disabled: off, onclick: does }, text);
    return h("div", { class: "row", "data-row": String(quest.id) },
      h("button", { "aria-expanded": String(isOpen), onclick: () => (need?.sheet ? sheet() : stuck ? body.querySelector<HTMLElement>(`[data-reply="${CSS.escape(launch!.id)}"]`)?.focus() : toggle(quest.id)) },
        squiggle(you ? "--blue" : stamp === "STARTED" ? "--ink3" : "--vio"),
        h("b", null, tag(quest.id), quest.title),
        h("small", { class: you ? "you" : stamp === "STARTED" ? "dim" : undefined }, stamp!, launch || !quest.claimed_by ? "" : ` · ${quest.claimed_by}`, launch?.unguarded ? " · NO GUARD" : "")),
      stuck && need.said ? h("blockquote", { tabindex: 0, "data-said": launch!.id }, visible(need.said)) : null,
      isOpen || you || carry ? h("div", { class: "do" },
        carry && !stuck ? go("Carry on", () => reply(launch!.id, "")) : null,
        need && !stuck ? go(needText(need), sheet) : null,
        stuck ? go("Carry on", () => reply(launch!.id, "")) : null,
        need?.lost ? go("Start it again", () => restart(quest, launch!.id)) : null,
        launch && !you ? button("Open", act("quest.open", { launch: launch.id })) : null,
        quest.state === "claimed" ? button("Put back", () => {
          tell(), open = null;
          board.move((quests) => moved(quests, quest.id, "wall"), () => ask("quest.move", { id: quest.id, to: "wall" })).catch(fail);
        }) : null) : null,
      stuck ? replyEl(launch!.id, quest.id, off) : null);
  }

  function pickupEl({ on, paused, last }: WallData["pickup"]) {
    const top = h("div", { class: "cap" }, h("h2", null, "Pickup pile"),
      h("button", { class: "switch", role: "switch", "aria-checked": String(on), "aria-label": "Pickup", title: on ? "Turn pickup off" : "Turn pickup on", onclick: act("pickup.set", { on: !on }) }));
    if (!on) return [top, h("p", null, "Off. Nothing here starts by itself.")];
    if (paused) return [top, h("p", null, `Paused. ${paused} `, button("Try again", act("pickup.set", { on: true })))];
    const late = last && Date.now() - Date.parse(last.at) > 25 * 60_000;
    return [
      top,
      h("p", null, last ? `${late ? "The last check was at" : "Checked at"} ${clock(last.at)}. ${last.reason}${late ? " Orca checks every 10 minutes while this computer is awake." : ""}` : "Orca checks the pile every 10 minutes. The first check hasn't run yet."),
    ];
  }

  function trashEl(trash: Quest[]) {
    return h("section", { class: "trash", "data-bin": "trash" },
      h("button", { class: "can", "aria-expanded": String(rummaging), onclick: () => (rummaging = !rummaging, draw()) },
        basket(trash.length), h("span", null, h("b", null, "Trash"), h("small", null, trash.length ? `${trash.length === 1 ? "1 quest" : `${trash.length} quests`} in it` : "Empty. Drop a note here."))),
      thrown !== null && !rummaging ? h("p", null, `#${thrown} is in the trash. `, button("Take it back", () => takeBack(thrown!))) : null,
      rummaging && trash.length ? h("div", { class: "scraps" }, ...trash.map((q) =>
        h("div", null, h("span", null, tag(q.id), q.title), button("Take it back", () => takeBack(q.id))))) : null);
  }

  function draw() {
    // Redrawing under the pointer would drop the note being dragged. The drop draws again.
    if (dragging || activeTab !== "wall") return;
    const { value, at, error } = board;
    const old = Date.now() - at > 90_000;
    age.className = `age${value && (error || old) ? " old" : ""}`;
    age.textContent = !value ? "" : error ? `Read at ${clock(at)}. Clyde can't be reached now.` : `Read at ${clock(at)}`;
    age.title = error;
    if (!value) return news.replaceChildren(h("b", null, error ? "I can't reach the board." : "Reading the board.")), body.replaceChildren(h("p", { class: "none" }, error ? `Clyde's board can't be read. ${error}` : ""));
    const wall = wallOf(value.quests, value.launches, value.chats, Date.now()), { bins, busy, finished, trash } = wall, { lead, rest } = newsOf(wall);
    news.replaceChildren(h("b", null, lead), rest ? h("span", null, rest) : "");
    talk.hidden = false, talk.textContent = value.bot ? "Talk to Clyde" : "Make Clyde a bot";
    // A bin with nothing in it is only its tape, so it takes no room from the notes but still takes a drop.
    const named = Object.keys(TITLES) as (keyof typeof TITLES)[], full = named.filter((b) => bins[b].length), bare = named.filter((b) => !bins[b].length);
    const binEl = (bin: keyof typeof TITLES) => h("section", { class: `bin ${bin}`, "data-bin": bin, style: `--notes:${bins[bin].length}` },
      h("div", { class: "tape" }, TITLES[bin], bins[bin].length ? h("small", null, String(bins[bin].length)) : null), h("div", { class: "zone" }, ...bins[bin].map((n) => noteEl(n))));
    const pickup = value.pickup.on && !value.pickup.paused, first = pickup && bins.pile.find((n) => !value.homeless.includes(n.quest.id) && startsHere(n.quest));
    // The top note lies over the ones under it.
    const stack = bins.pile.map((n, i) => {
      const el = noteEl(n, n === first);
      el.style.zIndex = String(bins.pile.length - i);
      return el;
    });
    const read = new Map([...body.querySelectorAll<HTMLElement>("[data-said]")].map((e) => [e.dataset.said!, e.scrollTop]));
    const listed = body.querySelector(".repo .list")?.scrollTop ?? 0, active = document.activeElement, keep = active instanceof HTMLElement ? active.dataset.id : undefined, at0 = active instanceof HTMLInputElement && active.dataset.reply ? { launch: active.dataset.reply, from: active.selectionStart, to: active.selectionEnd } : null;
    body.replaceChildren(
      h("div", { class: "bins" }, ...full.map(binEl), bare.length ? h("div", { class: "bare-bins" }, ...bare.map(binEl)) : null),
      h("aside", null, h("section", { class: "pile", "data-bin": "pile" }, ...pickupEl(value.pickup),
        busy.length || finished.length ? h("div", { class: "rows" }, ...busy.map(busyRow), ...finished.map((l) =>
          h("div", { class: "row" }, h("button", { onclick: act("quest.open", { launch: l.id }) }, squiggle("--ok"), h("b", null, tag(l.quest), l.title), h("small", { class: "dim" }, "CLOSED")),
            h("div", { class: "do" }, button("Clear away its workspace", act("quest.clear", { launch: l.id })))))) : null,
        h("div", { class: `spike${stack.length ? "" : " bare"}` }, spikeTip(),
          h("div", { class: "zone" }, ...(stack.length ? stack : [h("p", { class: "none" }, "Stick notes here.")])), spikeFoot())), trashEl(trash)));
    if (keep) body.querySelector<HTMLElement>(`[data-id="${keep}"]`)?.focus({ preventScroll: true });
    body.querySelector(".repo .list")?.scrollTo(0, listed);
    // A chat's question stands at the end of what it said.
    body.querySelectorAll<HTMLElement>("[data-said]").forEach((e) => void (e.scrollTop = read.get(e.dataset.said!) ?? e.scrollHeight));
    // The board is read every 30 seconds, and someone may be in the middle of a word.
    const input = at0 && body.querySelector<HTMLInputElement>(`[data-reply="${CSS.escape(at0.launch)}"]`);
    if (input) input.focus({ preventScroll: true }), input.setSelectionRange(at0.from, at0.to);
  }

  const look = () => document.hidden || void (activeTab === "bots" ? refreshBots() : activeTab === "displays" ? refreshDisplays() : board.refresh());
  const timer = setInterval(look, 30_000);
  document.addEventListener("visibilitychange", look);
  if (activeTab === "bots") {
    drawBotsView();
    void refreshBots();
  } else if (activeTab === "displays") {
    drawDisplaysView();
    void refreshDisplays();
  } else {
    draw();
    void board.refresh();
  }
  return () => (stopped = true, viewGen++, clearInterval(timer), clearTimeout(soon), scaleCtrl.stop(), document.removeEventListener("visibilitychange", look));
}
