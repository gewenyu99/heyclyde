/** Accept on the quest board. Paseo starts and runs the agent, and the agent claims and closes the quest itself. */
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { type BoardQuest, newQuestRpc, questProjectMatches, spawnQuestRpc } from "../shared/clyde.ts";
import { directorySlug, verifyDirectory } from "./project-path.ts";
import { canonicalProjectSlug, projectEligibility } from "./project-registry.ts";
import { isProjectChat } from "./residents.ts";

type PaseoApi = PluginHandlerContext["paseo"];
type ProviderEntry = Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>>["entries"][number];
type Accepted = { agentId: string };
type Boards = {
  sharedBoard: () => Promise<{ quests: BoardQuest[] }>;
  chatBoard: (agent: string) => Promise<BoardQuest[]>;
};

const QUEST_LABEL = "clyde.quest";
const PREFERRED_PROVIDERS = ["claude", "codex", "antigravity"];

function questPrompt(quest: BoardQuest): string {
  return [
    `Work on Clyde quest #${quest.id}: ${quest.title}`,
    "",
    `1. Claim it first with clyde_claim_quest, id ${quest.id}. The reply has the brief, the artifacts and done_when. If the claim is refused, stop and say why.`,
    "2. Do the work until done_when holds.",
    `3. Save what the work produced with clyde_remember, then close the quest with clyde_complete_quest, id ${quest.id}, the evidence and that note's id as entry_id.`,
    "",
    `If you can't finish it, give it back with clyde_abandon_quest, id ${quest.id}, and the reason. Without clyde_* tools, use claim_quest, remember, complete_quest and abandon_quest from the Clyde MCP server.`,
  ].join("\n");
}

function selectableModel(models: ProviderEntry["models"]): string | undefined {
  const selectable = (models ?? []).filter((m) => m.isSelectable !== false);
  return (selectable.find((m) => m.isDefault) ?? selectable[0])?.id;
}

/** Paseo needs a provider/model pair to create an agent. Takes the first ready provider that has a selectable model. */
async function pickProvider(paseo: PaseoApi, cwd: string): Promise<string> {
  const enabled = (entries: ProviderEntry[], status: string) => entries.filter((e) => e.enabled !== false && e.status === status);
  let { entries } = await paseo.providers.snapshot({ cwd });
  if (!enabled(entries, "ready").length && enabled(entries, "loading").length) {
    ({ entries } = await paseo.providers.waitForReady({ cwd, timeoutMs: 10_000 }));
  }
  const rank = (e: ProviderEntry) => {
    const n = PREFERRED_PROVIDERS.indexOf(e.provider);
    return n === -1 ? PREFERRED_PROVIDERS.length : n;
  };
  for (const entry of enabled(entries, "ready").sort((a, b) => rank(a) - rank(b))) {
    const model = selectableModel(entry.models) ??
      selectableModel((await paseo.providers.listModels(entry.provider, { cwd }).catch(() => null))?.models);
    if (model) return `${entry.provider}/${model}`;
  }
  throw new Error("No provider is ready in Paseo. Set one up, then accept the quest again.");
}

export function acceptQuests(server: PluginServerContext, boards: Boards): void {
  const starting = new Map<number, Promise<Accepted>>();

  async function start(id: number, projectId: string, paseo: PaseoApi): Promise<Accepted> {
    const project = (await paseo.projects.list()).projects.find((p) => p.projectId === projectId);
    if (!project) throw new Error("Select an available project in Paseo.");
    const { eligible, ineligibleReason } = await projectEligibility(project);
    if (!eligible) throw new Error(ineligibleReason);

    const quest = (await boards.sharedBoard()).quests.find((q) => q.id === id);
    if (!quest) throw new Error("This quest is no longer available.");
    const git = project.projectKind === "git", root = project.projectRootPath;
    if (!questProjectMatches(git ? await canonicalProjectSlug(root) : directorySlug(root), quest.project)) {
      throw new Error("This quest belongs to another project.");
    }
    if (quest.assignee && quest.assignee !== "any") throw new Error("This quest is assigned to an existing agent. Start it in that agent's chat.");
    if (quest.state && quest.state !== "open") throw new Error("This quest is no longer open.");

    // The quest stays open on the board until its new agent claims it, so a second Accept opens that agent.
    const working = await paseo.agents.list({ filter: { labels: { [QUEST_LABEL]: String(id) }, statuses: ["initializing", "running"] } });
    if (working.entries.length) return { agentId: working.entries[0].agent.id };

    const provider = await pickProvider(paseo, root);
    const title = `Quest #${id}: ${quest.title}`;
    const workspace = await paseo.workspaces.create({
      title,
      source: git
        ? { kind: "worktree", projectId, cwd: root, action: "branch-off" }
        : { kind: "directory", projectId, path: verifyDirectory(root) },
    });
    try {
      const agent = await workspace.agents.create({
        title,
        config: { provider },
        prompt: questPrompt(quest),
        labels: { [QUEST_LABEL]: String(id) },
      });
      return { agentId: agent.id };
    } catch (err) {
      await workspace.archive().catch(() => {});
      throw err;
    }
  }

  server.handle(newQuestRpc, ({ quest, project }, { paseo }) => {
    const pending = starting.get(quest);
    if (pending) return pending;
    const started = start(quest, project, paseo).finally(() => starting.delete(quest));
    starting.set(quest, started);
    return started;
  });

  server.handle(spawnQuestRpc, async ({ agent, quest: id }, { paseo }) => {
    const handle = paseo.agents.ref(agent);
    await handle.refresh();
    const chat = handle.current();
    if (!chat || !isProjectChat(chat)) throw new Error("Select an available project chat.");
    const quest = (await boards.chatBoard(agent)).find((q) => q.id === id);
    if (!quest) throw new Error("This quest is no longer open.");
    // A message sent during a turn would interrupt it.
    if (chat.status === "running") throw new Error("This chat is busy. Wait for its turn to finish, or start a new agent.");
    await handle.send(questPrompt(quest));
    return { agentId: agent };
  });
}
