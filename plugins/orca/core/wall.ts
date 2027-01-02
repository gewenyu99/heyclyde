// What the wall shows, worked out from the board, the desk's launches and Orca's chats. No imports: the page, the plugin and
// the pickup check all use it.

/** A quest as list_quests {show: "board"} gives it. */
export type Quest = {
  id: number; title: string; brief: string; done_when: string; priority: string; state: string; claimed_by: string | null; claim_revision?: string;
  project: string | null; assignee: string; assignee_app?: App | null; tags: string[]; pile_rank: number | null; started_at: string | null;
  started_from: string | null; stopped_at: string | null; lease_until: string | null; only_you: boolean; /** The computer it's meant for, when that isn't this one. */ elsewhere?: string | null; created_at: string; updated_at: string;
};

/** The claim as displayed when a restart was offered. A direct reclaim can keep started_at. */
export const claimVersion = (q: Quest) => JSON.stringify([q.claimed_by, q.updated_at, q.lease_until, q.claim_revision]);

/** One start, saved before Orca is asked for anything. */
export type Launch = {
  id: string; quest: number; title: string; startedAt: string; from: "pile" | "desk";
  /** launching: nobody has heard back yet. started: Orca took it. unconfirmed: Orca's answer was lost and no chat was found. */
  phase: "launching" | "started" | "unconfirmed";
  name: string; workspace?: string; chat?: string; cleared?: boolean;
  /** Its chat started without Clyde's guard, because Codex didn't trust it then. */
  unguarded?: boolean;
  /** When the desk last asked Clyde to start this again for the same chat. It stays until Orca says the chat took the message. */
  carrying?: string;
  /** Its chat took the quest back by itself after a stop, which clears the board's start time. Any later start has one, so it ends this. */
  direct?: boolean;
  /** The workspaces in the quest's other repos. Its chat runs in `workspace` and works in all of them. */
  more?: { repo: string; path: string }[];
};

/** A repo's name without its owner. */
export const bare = (slug: string) => slug.split("/").at(-1)!;
/** Repos a title points at, like wizard#12, acme/wizard#12 or a link to one. */
export const namedIn = (title: string): string[] =>
  [...title.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)|(?<![\w./-])((?:[\w.-]+\/)?[\w.-]+)#\d/gi)].map((m) => m[1] ?? m[2]);

/** owner/repo out of what the person typed: the name itself or a GitHub link. Null when it's neither. */
export function repoIn(text: string): string | null {
  const slug = text.trim().replace(/^(https?:\/\/(www\.)?github\.com\/|git@github\.com:)/i, "").split(/[?#]/)[0].split("/").slice(0, 2).join("/").replace(/\.git$/, "");
  return /^[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[\w.-]+$/i.test(slug) ? slug.toLowerCase() : null;
}

/** Repos the board names that aren't on this computer, for a quest that needs one. Its own comes first, then the ones its title points at. */
export function missingFor(quest: Pick<Quest, "project" | "title">, quests: Quest[], here: string[]): string[] {
  const known = quests.filter((q) => q.state !== "abandoned").flatMap((q) => [q.project ?? "", ...namedIn(q.title)]);
  // A title often says only wizard#12. Another quest may know whose it is.
  const named = namedIn(quest.title).flatMap((n) => (n.includes("/") ? [n] : known.filter((k) => k.includes("/") && bare(k).toLowerCase() === n.toLowerCase())));
  return [...new Set([quest.project ?? "", ...named, ...known].map(repoIn).filter((r) => r !== null))].filter((r) => !here.includes(r));
}

/** Orca's chats by session id. Null when Orca couldn't be asked. */
export type Chats = Record<string, string> | null;

export type Stamp = "STARTED" | "WORKING" | "WAITING FOR YOU" | "STOPPED EARLY" | "DIDN'T START" | "COULDN'T CONFIRM";
export type Bin = "high" | "normal" | "low" | "you" | "pile";

export const START_MINUTES = 10;

const same = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b) && Date.parse(a!) === Date.parse(b!);

/** The launch behind a quest's latest start, if this desk made it. */
export const launchOf = (q: Quest, launches: Launch[]): Launch | undefined =>
  launches.find((l) => l.quest === q.id && !l.cleared && (same(l.startedAt, q.started_at) || (l.direct === true && q.started_at === null)));

export function stampOf(q: Quest, launch: Launch | undefined, chats: Chats, now: number): Stamp | null {
  if (q.state === "claimed") {
    // Only a chat this desk launched can be asked. Any other agent holds its claim, and that's all the desk knows.
    if (launch?.chat && chats && chats[launch.chat] !== "working") return "WAITING FOR YOU";
    return "WORKING";
  }
  if (q.state !== "open") return null;
  if (q.stopped_at) return "STOPPED EARLY";
  if (!q.started_at) return null;
  if (launch?.phase === "unconfirmed") return "COULDN'T CONFIRM";
  return now - Date.parse(q.started_at) < START_MINUTES * 60_000 ? "STARTED" : "DIDN'T START";
}

/** Whether this start's own chat can take the quest back: the board has it open again, and nobody started or claimed it since.
 * One whose message never arrived may be told again right away. */
export const canCarryOn = (q: Quest, launch: Launch, chats: Chats, now: number): boolean =>
  Boolean(launchOf(q, [launch]) && launch.chat && chats && launch.chat in chats && (q.state === "claimed" ? launch.carrying : q.state === "open" && ["STOPPED EARLY", "DIDN'T START", ...(launch.carrying ? ["STARTED"] : [])].includes(stampOf(q, launch, chats, now)!)));

/** Claimed quests from the pile whose chat has ended its turn. Each frees its place until the person answers. */
export function waitingIds(quests: Quest[], launches: Launch[], chats: Chats, now: number): number[] {
  return quests.filter((q) => stampOf(q, launchOf(q, launches), chats, now) === "WAITING FOR YOU").map((q) => q.id);
}

export type Note = { quest: Quest; bin: Bin; urgent: boolean; stamp: Stamp | null; launch?: Launch };
export type Wall = { bins: Record<Bin, Note[]>; busy: Note[]; finished: Launch[]; /** Thrown away, the last one first. */ trash: Quest[] };

export const binOf = (q: Quest): Bin =>
  q.only_you ? "you" : q.pile_rank !== null ? "pile" : q.priority === "urgent" || q.priority === "high" ? "high" : q.priority === "low" ? "low" : "normal";

export type App = "claude" | "codex" | "antigravity";
export const forClaude = (q: Pick<Quest, "assignee">): boolean => /^(any|claude(-.*)?)$/.test(q.assignee);
export const agentFor = (q: Pick<Quest, "assignee" | "assignee_app">): App | null =>
  forClaude(q) ? "claude" : /^codex(-.*)?$/.test(q.assignee) ? "codex" : /^antigravity(-.*)?$/.test(q.assignee) ? "antigravity" : q.assignee_app ?? null;

/** Whether the desk on this computer may start it. */
export const startsHere = (q: Quest): boolean => Boolean(agentFor(q)) && !q.elsewhere;

export const latest = (a: Quest, b: Quest) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.id - a.id;
const PRIORITIES = ["urgent", "high", "normal", "low"];
/** Highest priority first, and within one the latest update first. */
export const byPriority = (a: Quest, b: Quest) =>
  PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || latest(a, b);

export function wallOf(quests: Quest[], launches: Launch[], chats: Chats, now: number): Wall {
  const wall: Wall = { bins: { high: [], normal: [], low: [], you: [], pile: [] }, busy: [], finished: [], trash: [] };
  for (const quest of quests) {
    const launch = launchOf(quest, launches), stamp = stampOf(quest, launch, chats, now);
    const note: Note = { quest, bin: binOf(quest), urgent: quest.priority === "urgent", stamp, launch };
    if (quest.state === "claimed" || stamp === "STARTED") wall.busy.push(note);
    else if (quest.state === "open") wall.bins[note.bin].push(note);
    else {
      if (launch?.workspace) wall.finished.push(launch);
      if (quest.state === "abandoned") wall.trash.push(quest);
    }
  }
  wall.trash.sort(latest);
  wall.bins.pile.sort((a, b) => a.quest.pile_rank! - b.quest.pile_rank! || a.quest.id - b.quest.id);
  for (const bin of ["high", "normal", "low", "you"] as const) {
    wall.bins[bin].sort((a, b) => byPriority(a.quest, b.quest));
  }
  return wall;
}

/** What Clyde says about the board. The wall's header and Orca's status bar both use it, so they always agree. */
export type News = { short: string; lead: string; rest: string; tone: "neutral" | "accent" | "warning" };
export function newsOf({ bins, busy }: Wall): News {
  const open = Object.values(bins).flat(), n = (count: number, one: string, more: string) => (count ? `${count} ${count === 1 ? one : more}` : "");
  const waits = busy.filter((x) => x.stamp === "WAITING FOR YOU").length, stuck = open.filter((x) => x.stamp).length;
  const urgent = open.filter((x) => x.urgent && !x.stamp).length;
  const parts = [n(waits, "quest waits for you", "quests wait for you"), n(stuck, "quest stopped or didn't start", "quests stopped or didn't start"), n(urgent, "is urgent", "are urgent"), n(busy.length - waits, "is being worked on", "are being worked on")].filter(Boolean);
  const total = `${n(open.length, "quest is", "quests are")} on the wall`;
  if (!parts.length) return { short: "Clyde", lead: open.length ? "Nothing needs you." : "No quests. Enjoy it.", rest: open.length ? `${total}.` : "", tone: "neutral" };
  const [lead, ...rest] = open.length ? [...parts, total] : parts;
  const short = waits ? n(waits, "waits for you", "wait for you") : stuck ? `${stuck} stopped` : urgent ? `${urgent} urgent` : `${busy.length} working`;
  return { short: `Clyde: ${short}`, lead: `${lead}.`, rest: rest.map((x) => `${x}.`).join(" "), tone: waits ? "accent" : stuck ? "warning" : "neutral" };
}

/** The board as it will look once Clyde has taken a move, so a dropped note stays where it was dropped. */
export function moved(quests: Quest[], id: number, to: Bin | "wall" | "trash", before?: number, project?: string): Quest[] {
  const it = quests.find((q) => q.id === id);
  if (!it) return quests;
  const next = { ...it, project: project ?? it.project, updated_at: new Date().toISOString() };
  if (to === "pile") {
    const pile = quests.filter((q) => q.state === "open" && q.pile_rank !== null && q.id !== id).sort((a, b) => a.pile_rank! - b.pile_rank! || a.id - b.id);
    const at = before === undefined ? -1 : pile.findIndex((q) => q.id === before);
    pile.splice(at < 0 ? pile.length : at, 0, Object.assign(next, { started_at: null, started_from: null, stopped_at: null }));
    const rank = new Map(pile.map((q, i) => [q.id, i + 1]));
    return quests.map((q) => rank.has(q.id) ? { ...(q.id === id ? next : q), pile_rank: rank.get(q.id)! } : q);
  }
  if (to === "trash") Object.assign(next, { state: "abandoned", pile_rank: null });
  else if (it.state === "abandoned") Object.assign(next, { state: "open", started_at: null, started_from: null, stopped_at: null });
  else if (it.state === "claimed") Object.assign(next, { state: "open", claimed_by: null, lease_until: null, stopped_at: it.stopped_at ?? new Date().toISOString() });
  else Object.assign(next, { pile_rank: null, priority: to === "wall" || to === "you" ? it.priority : to });
  return quests.map((q) => (q.id === id ? next : q));
}

/** The board as the page holds it. A read that began before the latest move ended is dropped, since it may show the note where
 * it was. The move's own read follows it. A read that failed keeps the last board. */
export class Board<T extends { quests: Quest[] }> {
  value: T | null = null;
  /** When the board on show was read. */
  at = 0;
  error = "";
  #moves = 0;
  #open = 0;
  #read: () => Promise<T>;
  #draw: () => void;
  constructor(read: () => Promise<T>, draw: () => void) {
    this.#read = read;
    this.#draw = draw;
  }
  async refresh(): Promise<void> {
    const moves = this.#moves, began = Date.now();
    try {
      const value = await this.#read();
      if (moves !== this.#moves || this.#open) return;
      this.value = value, this.at = began, this.error = "";
    } catch (e) {
      if (moves !== this.#moves || this.#open) return;
      this.error = (e as Error).message;
    }
    this.#draw();
  }
  /** Shows the move at once, then sends it. A refused move puts the board back as Clyde has it. */
  async move(change: (quests: Quest[]) => Quest[], send: () => Promise<unknown>): Promise<void> {
    this.#moves++, this.#open++;
    if (this.value) this.value = { ...this.value, quests: change(this.value.quests) };
    this.#draw();
    try {
      await send();
    } finally {
      this.#moves++, this.#open--;
      await this.refresh();
    }
  }
}
