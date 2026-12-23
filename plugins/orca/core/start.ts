// Starts one chat on one quest. Accept on the wall and the pickup check both come through here.
import { randomBytes } from "node:crypto";
import { statfsSync } from "node:fs";
import type { Orca, Reply } from "./cli.ts";
import type { Clyde } from "./clyde.ts";
import { codexNeeds, guardCodex } from "./codex.ts";
import type { Home } from "./home.ts";
import { questPrompt } from "./prompt.ts";
import { type Checkout, checkoutFor, checkouts, homeless } from "./repos.ts";
import { agentFor, type Chats, type Launch, type Quest, waitingIds } from "./wall.ts";
import { guardWorkspace } from "./workspace.ts";

export const MIN_FREE_GB = 10, REFUSALS = 3, CODEX_MODEL = "gpt-6.3-astra";

export type Deps = {
  clyde: Clyde; orca: Orca; home: Home;
  freeGb?: () => number;
  repos?: () => Promise<Checkout[]>;
  guard?: (workspace: string, agent: "claude" | "codex") => void;
  /** Why Codex can't start here yet, or null when it can. */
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

/** Orca's chats and whether each is working. Null when Orca didn't answer, or left some out. */
export async function readChats(orca: Orca): Promise<{ chats: Chats; at: (workspace: string) => string | undefined }> {
  const reply = await orca(["agent", "list"]);
  if (!reply.ok || !Array.isArray(reply.result?.agents) || reply.result.truncated) return { chats: null, at: () => undefined };
  const list = reply.result.agents as { orcaSessionId: string; kind: string; state: string; worktreeId?: string }[];
  return {
    chats: Object.fromEntries(list.map((a) => [a.orcaSessionId, a.state])),
    at: (workspace) => list.find((a) => a.kind === "chat" && a.worktreeId?.endsWith(`::${workspace}`))?.orcaSessionId,
  };
}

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

export async function start(deps: Deps, ask: { from: "pile" } | { from: "desk"; id: number; project?: string }): Promise<Outcome> {
  return await deps.home.locked(() => startLocked(deps, ask));
}

async function startLocked(deps: Deps, ask: { from: "pile" } | { from: "desk"; id: number; project?: string }): Promise<Outcome> {
  const { clyde, orca, home } = deps, now = deps.now ?? (() => new Date());
  await settle(deps);
  const free = (deps.freeGb ?? (() => freeGb(home.dir)))();
  if (free < MIN_FREE_GB) return { state: "nothing", reason: `Only ${free.toFixed(1)} GB is free. Nothing starts below ${MIN_FREE_GB} GB.` };

  const repos = await (deps.repos ?? (() => checkouts(orca)))();
  let taken: { quest: Quest | null; again?: boolean; reason?: string };
  /** Why Codex can't start here, null when it can, and undefined while nobody asked. */
  let codex: string | null | undefined;
  const askCodex = async () => (codex = await (deps.codex ?? (() => codexNeeds(home)))());
  if (ask.from === "pile") {
    const [{ chats }, board] = await Promise.all([readChats(orca), readBoard(clyde)]);
    const waiting = waitingIds(board, Object.values(home.read().launches), chats, now().getTime());
    const open = board.filter((q) => q.state === "open"), first = open.find((q) => q.pile_rank !== null && agentFor(q) === "codex");
    if (first) await askCodex();
    const cant = open.filter((q) => !agentFor(q) || (codex !== null && agentFor(q) === "codex")).map((q) => q.id);
    taken = await clyde("start_quest", { from: "pile", waiting, skip: [...new Set([...homeless(repos, board), ...cant])] });
    if (first && codex && taken.reason === "needs_repo") return { state: "nothing", reason: `#${first.id} ${first.title} waits. ${codex}.` };
  } else {
    // Asked before the quest is taken, so it keeps its place in the pile.
    const it = (await readBoard(clyde)).find((q) => q.id === ask.id);
    const not = (why: string): Outcome => ({ state: "nothing", reason: `#${it!.id} ${it!.title} didn't start. ${why}.` });
    if (it && !agentFor(it)) return not(`It's for ${it.assignee}, and the desk can only start Claude and Codex, because its guard doesn't work in other agents yet`);
    if (it && agentFor(it) === "codex" && (await askCodex())) return not(codex!);
    taken = await clyde("start_quest", { from: "desk", id: ask.id, ...(ask.project ? { project: ask.project } : {}) });
  }
  const quest = taken.quest;
  if (!quest) return { state: "nothing", reason: WHY[taken.reason ?? ""] ?? "Clyde had nothing to start." };
  const name = `#${quest.id} ${quest.title}`;
  if (taken.again) {
    const launch = Object.values(home.read().launches).findLast((l) => l.quest === quest.id && !l.cleared);
    return { state: "again", reason: `${name} was already started.`, launch };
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
  save({});

  /** Nothing runs for this quest, and that's certain. Clyde puts it back where it was. */
  const refused = async (why: string): Promise<Outcome> => {
    if (launch.workspace) await orca(["worktree", "rm", "--worktree", `path:${launch.workspace}`], 60_000);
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
  if (!agent || (agent === "codex" && codex !== null)) return refused(`It was given to ${quest.assignee} while it was starting.`);
  const checkout = checkoutFor(repos, quest.project);
  if (!checkout) return refused(`There's no checkout of ${quest.project} on this computer.`);
  if (!checkout.orca) {
    const added = await orca(["repo", "add", "--path", checkout.path]);
    if (!added.ok) return refused(`Orca wouldn't add ${checkout.path}: ${added.error}`);
    checkout.orca = added.result.repo?.id;
  }
  const made = await orca(["worktree", "create", "--repo", checkout.orca ? `id:${checkout.orca}` : `path:${checkout.path}`, "--name", launch.name, "--no-parent"], 150_000);
  // No chat was asked for yet, so even a lost answer here means nothing runs. At worst it leaves an empty workspace.
  const workspace = made.ok ? made.result?.worktree?.path : undefined;
  if (!workspace) return refused(`Orca didn't make a workspace: ${made.ok ? "its answer has no path." : made.error}`);
  save({ workspace });
  try {
    (deps.guard ?? ((path, agent) => (guardWorkspace(home, path), agent === "codex" && guardCodex(home, path))))(workspace, agent);
  } catch (e) {
    return refused((e as Error).message);
  }

  const reply = await orca(["agent", "launch", "--agent", agent, ...(agent === "codex" ? ["--model", CODEX_MODEL] : []), "--surface", "chat", "--worktree", `path:${workspace}`, "--prompt", questPrompt(launch, home.app)], 60_000);
  if (!reply.ok && reply.sure) return refused(`Orca refused the chat: ${reply.error}`);
  const chat = chatOf(reply) ?? (await readChats(orca)).at(workspace);
  if (!chat) {
    save({ phase: "unconfirmed" });
    return { state: "unconfirmed", reason: `Orca didn't confirm the chat for ${name}. Look for it in ${launch.name}.`, launch };
  }
  save({ phase: "started", chat });
  home.change((s) => void (s.pickup.refusals = 0));
  return { state: "started", reason: `Started ${name}.`, launch };
}

const chatOf = (reply: Reply): string | undefined => {
  const outcome = reply.ok ? (reply.result?.launch ?? reply.result)?.outcome : undefined;
  return typeof outcome?.sessionId === "string" ? outcome.sessionId : undefined;
};

const WHY: Record<string, string> = {
  empty: "The pile is empty.",
  full: "Every place is taken: two agents working, or five quests waiting for you.",
  needs_repo: "Nothing in the pile can start here: each quest needs a repo on this computer, or is for another agent.",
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
