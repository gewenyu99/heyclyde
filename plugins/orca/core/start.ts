// Starts one chat on one quest. Accept on the wall and the pickup check both come through here.
import { randomBytes } from "node:crypto";
import { statfsSync } from "node:fs";
import type { Orca, Reply } from "./cli.ts";
import type { Clyde } from "./clyde.ts";
import { codexNeeds, guardCodex } from "./codex.ts";
import type { Home } from "./home.ts";
import { questPrompt } from "./prompt.ts";
import { type Checkout, checkouts, homeless, reposOf } from "./repos.ts";
import { agentFor, type App, type Chats, type Launch, launchOf, type Quest, stampOf, START_MINUTES, startsHere, waitingIds } from "./wall.ts";
import { guardWorkspace } from "./workspace.ts";

export const MIN_FREE_GB = 10, REFUSALS = 3, CODEX_MODEL = "gpt-6.3-astra";
export const CLAUDE_MODEL = "claude-opus-5-6", CLAUDE_EFFORT = "medium";

export type Deps = {
  clyde: Clyde; orca: Orca; home: Home;
  freeGb?: () => number;
  repos?: () => Promise<Checkout[]>;
  guard?: (workspace: string, agent: App) => void;
  /** Why a Codex chat would run without the guard, or null when it has it. */
  codex?: () => Promise<string | null>;
  now?: () => Date;
};
export type Outcome = { state: "started" | "again" | "nothing" | "refused" | "unconfirmed"; reason: string; launch?: Launch };

const freeGb = (dir: string) => {
  const disk = statfsSync(dir);
  return disk.bavail * disk.bsize / 1e9;
};

export async function readBoard(clyde: Clyde): Promise<Quest[]> {
  const quests: Quest[] = [];
  for (let after: number | null = 0; after !== null;) {
    const page: { quests: Quest[]; after: number | null } = await clyde("list_quests", { show: "board", after, limit: 50 });
    if (!Array.isArray(page?.quests)) throw new Error("Clyde's board couldn't be read.");
    quests.push(...page.quests);
    after = page.after ?? null;
  }
  return quests;
}

/** Orca's chats, whether each is working, and the start of what it said last. Null when Orca didn't answer, or left some out. */
export async function readChats(orca: Orca): Promise<{ chats: Chats; at: (workspace: string) => string | undefined; said: Record<string, string> }> {
  const reply = await orca(["agent", "list"]);
  if (!reply.ok || !Array.isArray(reply.result?.agents) || reply.result.truncated) return { chats: null, at: () => undefined, said: {} };
  const list = reply.result.agents as { orcaSessionId: string; kind: string; state: string; worktreeId?: string; lastAssistantMessage?: string }[];
  return {
    said: Object.fromEntries(list.map((a) => [a.orcaSessionId, a.lastAssistantMessage ?? ""])),
    chats: Object.fromEntries(list.map((a) => [a.orcaSessionId, a.state])),
    // With two chats in one workspace there's no telling which one the desk started.
    at: (workspace) => {
      const there = list.filter((a) => a.kind === "chat" && a.worktreeId?.endsWith(`::${workspace}`));
      return there.length === 1 ? there[0].orcaSessionId : undefined;
    },
  };
}

/** Ties launches whose chat was never confirmed to the chat that stands in their workspace now. Reading the wall or a sheet does this too. */
export function findChats(home: Home, at: (workspace: string) => string | undefined) {
  const found = (l: Launch | undefined) => (l && !l.chat && !l.cleared && l.workspace ? at(l.workspace) : undefined);
  if (!Object.values(home.read().launches).some(found)) return;
  home.change((s) => {
    for (const launch of Object.values(s.launches)) {
      const chat = found(launch);
      if (chat) Object.assign(launch, { phase: "started", chat });
    }
  });
}

const forget = (home: Home, quest: number) => {
  if (Object.values(home.read().launches).some((l) => l.quest === quest && l.carrying))
    home.change((s) => Object.values(s.launches).forEach((l) => void (l.quest === quest && delete l.carrying)));
};

/** Ties a launch to the start the desk made for it when Clyde's answer to that was lost. A start in the same minute was that one. */
export function findStarts(home: Home, quests: Quest[]) {
  const launches = Object.values(home.read().launches);
  const theirs = (l: Launch) => {
    const at = l.carrying && !l.cleared ? quests.find((q) => q.id === l.quest)?.started_at : undefined;
    return at && Date.parse(at) > Date.parse(l.startedAt) && Math.abs(Date.parse(at) - Date.parse(l.carrying!)) < 60_000 &&
      !launches.some((other) => other.quest === l.quest && Date.parse(other.startedAt) === Date.parse(at)) ? at : undefined;
  };
  if (!launches.some(theirs)) return;
  home.change((s) => Object.values(s.launches).forEach((l) => (l.startedAt = theirs(l) ?? l.startedAt)));
}

/**
 * Gives a quest that went back on the board to the chat this desk started for it. The server starts it again first: only one
 * asker gets that, and a claim after it keeps the start's time, which is what ties the quest to its sheet.
 */
export async function carryOn({ clyde, orca, home }: Pick<Deps, "clyde" | "orca" | "home">, id: string): Promise<void> {
  await home.locked(async () => {
    const [board, { chats }] = await Promise.all([readBoard(clyde), readChats(orca)]);
    findStarts(home, board);
    const launch = home.read().launches[id];
    const it = board.find((q) => q.id === launch?.quest);
    if (!launch || !it || !launchOf(it, [launch])) throw new Error(MOVED_ON);
    if (it.state === "claimed") return;
    if (!chats) throw new Error("Orca didn't say which chats are open. Try again.");
    if (!launch.chat || !(launch.chat in chats)) throw new Error("Its chat is gone. Start the quest again from the wall.");
    // A start that's still good only needs its message.
    if (stampOf(it, launch, chats, Date.now()) === "STARTED") return;
    // Saved first, so a lost answer or a crash can't cut the chat off from its quest.
    home.change((s) => void (s.launches[id].carrying = new Date().toISOString()));
    const { quest, again } = await clyde("start_quest", { from: "desk", id: it.id, carry: true });
    if (!quest?.started_at || again) throw new Error(quest?.claimed_by ? `${quest.claimed_by} has this quest now.` : MOVED_ON);
    home.change((s) => void (s.launches[id].startedAt = quest.started_at));
  });
}
export const MOVED_ON = "This isn't the current chat for the quest. Open the wall to see its latest start.";

/** Looks for the chat of every launch nobody heard back about. It only ever looks. It never launches again. */
async function settle({ orca, home }: Deps) {
  const open = Object.values(home.read().launches).filter((l) => l.phase !== "started" && !l.cleared);
  if (!open.length) return;
  const { chats, at } = await readChats(orca);
  if (!chats) return;
  home.change((s) => {
    for (const { id } of open) {
      const launch = s.launches[id], chat = launch.workspace && at(launch.workspace);
      if (chat) Object.assign(launch, { phase: "started", chat });
      // The workspace is saved before the chat is asked for, so without one there never was a chat.
      else if (!launch.workspace) launch.cleared = true;
      else launch.phase = "unconfirmed";
    }
  });
}

/** `repos` are the ones the person picked just now, the one the chat starts in first. */
type Ask = { from: "pile" } | { from: "desk"; id: number; repos?: string[]; /** Start it though it's meant for another computer. */ here?: boolean; restart?: { started_at: string; revision: string; checkChat: () => Promise<void> } };
export async function start(deps: Deps, ask: Ask): Promise<Outcome> {
  return await deps.home.locked(() => startLocked(deps, ask));
}

async function startLocked(deps: Deps, ask: Ask): Promise<Outcome> {
  const { clyde, orca, home } = deps, now = deps.now ?? (() => new Date());
  await settle(deps);
  const free = (deps.freeGb ?? (() => freeGb(home.dir)))();
  if (free < MIN_FREE_GB) return { state: "nothing", reason: `Only ${free.toFixed(1)} GB is free. Nothing starts below ${MIN_FREE_GB} GB.` };

  const repos = await (deps.repos ?? (() => checkouts(orca)))();
  if (ask.from === "desk" && ask.repos?.length) home.change((s) => void ((s.repos ??= {})[ask.id] = ask.repos!));
  const picked = home.read().repos;
  let taken: { quest: Quest | null; again?: boolean; reason?: string };
  if (ask.from === "pile") {
    const [{ chats }, board] = await Promise.all([readChats(orca), readBoard(clyde)]);
    const waiting = waitingIds(board, Object.values(home.read().launches), chats, now().getTime());
    const cant = board.filter((q) => q.state === "open" && !startsHere(q)).map((q) => q.id);
    // Clyde passes over a quest with no repo. When its title or the person says where it works, it's told that first.
    const pile = board.filter((q) => q.state === "open" && q.pile_rank !== null).sort((a, b) => a.pile_rank! - b.pile_rank! || a.id - b.id);
    for (const [i, q] of pile.entries()) {
      const main = !q.project && !cant.includes(q.id) && reposOf(repos, q, picked)[0];
      if (main) await clyde("move_quest", { id: q.id, to: "pile", project: main.slug, ...(pile[i + 1] ? { before: pile[i + 1].id } : {}) });
    }
    taken = await clyde("start_quest", { from: "pile", waiting, skip: [...new Set([...homeless(repos, board, picked), ...cant])] });
  } else {
    // Asked before the quest is taken, so it keeps its place in the pile.
    const board = await readBoard(clyde), it = board.find((q) => q.id === ask.id);
    findStarts(home, board);
    // What starts next is a new chat's, so an earlier Carry on that never got through must not take it for its own.
    if (it?.state === "open" && (!it.started_at || it.stopped_at || now().getTime() - Date.parse(it.started_at) >= START_MINUTES * 60_000)) forget(home, it.id);
    const not = (why: string): Outcome => ({ state: "nothing", reason: `#${it!.id} ${it!.title} didn't start. ${why}.` });
    if (it?.only_you) return not("Only the person can do this quest");
    if (it && !agentFor(it)) return not(`It's for ${it.assignee}, and the desk starts only Claude, Codex, Antigravity and agents you turned auto-wake on for`);
    if (it?.elsewhere && it.state === "open" && !ask.here) return not(`It's meant for ${it.elsewhere}`);
    const main = it && (picked?.[it.id] || !it.project) ? reposOf(repos, it, picked)[0] : undefined;
    if (ask.restart) {
      if (!it || it.state !== "claimed" || it.claim_revision !== ask.restart.revision || it.started_at !== ask.restart.started_at)
        throw new Error("The quest changed. Refresh the wall before restarting.");
      // Orca may have resumed this chat while the desk waited for another launch or a checkout.
      await ask.restart.checkChat();
      if (!reposOf(repos, it, picked).length) return not("Choose a checkout on this computer first");
      forget(home, it.id);
      // No fallback to move_quest: a stale client could release a different chat's claim.
      taken = await clyde("restart_quest", { id: ask.id, started_at: ask.restart.started_at, revision: ask.restart.revision });
    } else {
      taken = await clyde("start_quest", { from: "desk", id: ask.id, ...(main ? { project: main.slug } : {}), ...(ask.here ? { here: true } : {}) });
    }
  }
  const quest = taken.quest;
  if (!quest) return { state: "nothing", reason: WHY[taken.reason ?? ""] ?? "Clyde had nothing to start." };
  const name = `#${quest.id} ${quest.title}`;
  if (taken.again) {
    const launch = launchOf(quest, Object.values(home.read().launches));
    if (launch) return { state: "again", reason: `${name} was already started.`, launch };
    // Another computer started it, or Clyde's answer to this one was lost. Either way no chat here can be opened.
    if (quest.state === "claimed") return { state: "again", reason: `${name} didn't start. ${quest.claimed_by} has it, in a chat this desk didn't start.` };
    const free = new Date(Date.parse(quest.started_at!) + START_MINUTES * 60_000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    return { state: "again", reason: `${name} didn't start. Clyde has a start for it already, but this computer has no chat for it. If no chat claims it, you can start it here at ${free}.` };
  }
  if (!quest.started_at) throw new Error("Clyde's answer has no start time.");

  // Saved before Orca hears of it, so a crash from here on leaves a launch to look for.
  const id = randomBytes(6).toString("hex");
  const slug = quest.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32).replace(/-$/, "");
  const launch: Launch = { id, quest: quest.id, title: quest.title, startedAt: quest.started_at, from: ask.from, phase: "launching", name: `q${quest.id}-${slug || "quest"}-${id.slice(0, 4)}` };
  const save = (more: Partial<Launch>) => {
    Object.assign(launch, more);
    home.change((s) => void (s.launches[id] = { ...launch }));
  };
  forget(home, quest.id);
  save({});

  /** Nothing runs for this quest, and that's certain. Clyde puts it back where it was. */
  const refused = async (why: string): Promise<Outcome> => {
    for (const path of [launch.workspace, ...(launch.more ?? []).map((m) => m.path)]) if (path) await orca(["worktree", "rm", "--worktree", `path:${path}`], 60_000);
    let back = "";
    try {
      await clyde("start_quest", { id: quest.id, started_at: quest.started_at, refused: true });
    } catch (e) {
      back = ` Clyde couldn't put it back either: ${(e as Error).message}`;
    }
    home.change((s) => {
      delete s.launches[id];
      if (++s.pickup.refusals >= REFUSALS && s.pickup.automation) s.pickup.paused = `${REFUSALS} starts in a row were refused. The last one: ${why}`;
    });
    return { state: "refused", reason: `${name} didn't start. ${why}${back}` };
  };

  const agent = agentFor(quest);
  if (!agent) return refused(`It was given to ${quest.assignee} while it was starting.`);
  const [checkout, ...rest] = reposOf(repos, quest, picked);
  if (!checkout) return refused(`There's no checkout of ${quest.project} on this computer.`);
  /** A workspace in one repo, or why there's none. No chat was asked for yet, so even a lost answer means nothing runs. At worst it leaves an empty workspace. */
  const make = async (c: Checkout): Promise<{ path: string } | { why: string }> => {
    if (!c.orca) {
      const added = await orca(["repo", "add", "--path", c.path]);
      if (!added.ok) return { why: `Orca wouldn't add ${c.path}: ${added.error}` };
      c.orca = added.result.repo?.id;
    }
    const made = await orca(["worktree", "create", "--repo", c.orca ? `id:${c.orca}` : `path:${c.path}`, "--name", launch.name, "--no-parent"], 150_000);
    const path = made.ok ? made.result?.worktree?.path : undefined;
    return path ? { path } : { why: `Orca didn't make a workspace${rest.length ? ` in ${c.slug}` : ""}: ${made.ok ? "its answer has no path." : made.error}` };
  };
  const first = await make(checkout);
  if ("why" in first) return refused(first.why);
  const workspace = first.path;
  save({ workspace });
  if (rest.length) {
    const others = await Promise.all(rest.map(async (c) => ({ repo: c.slug, ...(await make(c)) })));
    save({ more: others.flatMap((o) => ("path" in o ? [{ repo: o.repo, path: o.path }] : [])) });
    const failed = others.find((o) => "why" in o);
    if (failed && "why" in failed) return refused(failed.why);
  }
  try {
    (deps.guard ?? ((path, agent) => (guardWorkspace(home, path), agent === "codex" && guardCodex(home, path))))(workspace, agent);
  } catch (e) {
    return refused((e as Error).message);
  }

  // Codex skips a hook the person hasn't trusted. The chat starts anyway, and is told to hold the rule itself.
  const guarded = agent === "claude" || agent === "codex" && (await (deps.codex ?? (() => codexNeeds(home)))()) === null;
  if (!guarded) save({ unguarded: true });
  // A quest is a workspace chat, so Orca doesn't inherit the bot's default for it.
  const model = agent === "antigravity" ? [] : agent === "codex" ? ["--model", CODEX_MODEL] : ["--model", CLAUDE_MODEL, "--effort", CLAUDE_EFFORT];
  const reply = await orca(["agent", "launch", "--agent", agent, ...model, "--surface", "chat", "--worktree", `path:${workspace}`, "--prompt", questPrompt(launch, home.app, guarded)], 60_000);
  if (!reply.ok && reply.sure) return refused(`Orca refused the chat: ${reply.error}`);
  const chat = chatOf(reply) ?? (await readChats(orca)).at(workspace);
  if (!chat) {
    save({ phase: "unconfirmed" });
    return { state: "unconfirmed", reason: `Orca didn't confirm the chat for ${name}. Look for it in ${launch.name}.`, launch };
  }
  save({ phase: "started", chat });
  home.change((s) => void (s.pickup.refusals = 0));
  return { state: "started", reason: `Started ${name}.${guarded ? "" : " This chat runs without Clyde's guard."}`, launch };
}

const chatOf = (reply: Reply): string | undefined => {
  const outcome = reply.ok ? (reply.result?.launch ?? reply.result)?.outcome : undefined;
  return typeof outcome?.sessionId === "string" ? outcome.sessionId : undefined;
};

const WHY: Record<string, string> = {
  empty: "The pile is empty.",
  full: "Every place is taken: two agents working, or five quests waiting for you.",
  needs_repo: "Nothing in the pile can start here: each quest needs a repo on this computer, or is for another agent or computer.",
  elsewhere: "This quest is meant for another computer.",
};

/** One pickup check. The reason it gives is what the pile shows. */
export async function pickup(deps: Deps): Promise<string> {
  const { automation, paused } = deps.home.read().pickup;
  if (!automation) return "Pickup is off.";
  if (paused) return `Pickup is paused. ${paused}`;
  let reason: string;
  try {
    reason = (await start(deps, { from: "pile" })).reason;
  } catch (e) {
    reason = `The check failed. ${(e as Error).message}`;
  }
  reason = reason.replace(/\s+/g, " ").trim();
  deps.home.change((s) => void (s.pickup.last = { at: (deps.now?.() ?? new Date()).toISOString(), reason }));
  return reason;
}
