// A Clyde that follows pile.ts's rules in memory, and an Orca that makes workspaces and chats out of nothing.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Orca, Reply } from "../core/cli.ts";
import type { Clyde } from "../core/clyde.ts";
import { openHome } from "../core/home.ts";
import type { Quest } from "../core/wall.ts";

export const quest = (id: number, more: Partial<Quest> = {}): Quest => ({
  id, title: `Quest ${id}`, brief: "", done_when: "It works.", priority: "normal", state: "open", claimed_by: null, project: "a/b", assignee: "any",
  tags: [], pile_rank: null, started_at: null, started_from: null, stopped_at: null, lease_until: null, only_you: false,
  created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", ...more,
});

export function fakeClyde(quests: Quest[], now = () => Date.now()) {
  const calls: [string, any][] = [], by = (id: number) => quests.find((q) => q.id === id)!;
  const starting = (q: Quest) => q.state === "open" && q.started_at && !q.stopped_at && now() - Date.parse(q.started_at) < 600_000;
  const clyde: Clyde = async (tool, args: any) => {
    calls.push([tool, args]);
    if (tool === "list_quests") {
      const rows = quests.filter((q) => q.id > (args.after ?? 0)).sort((a, b) => a.id - b.id), page = rows.slice(0, args.limit);
      return structuredClone({ quests: page, after: rows.length > page.length ? page.at(-1)!.id : null });
    }
    if (tool === "move_quest") {
      const q = by(args.id);
      // The person takes a claimed quest back.
      if (args.to === "wall" && q.state === "claimed") return structuredClone({ quest: Object.assign(q, { state: "open", claimed_by: null, lease_until: null, stopped_at: new Date(now()).toISOString() }) });
      if (args.to !== "pile") return structuredClone({ quest: Object.assign(q, { pile_rank: null }, ["high", "normal", "low"].includes(args.to) && { priority: args.to }) });
      if (!/^(any|(claude|codex)(-.*)?)$/.test(q.assignee)) throw new Error(`Quest #${q.id} is for ${q.assignee}, which the pile doesn't start.`);
      const pile = quests.filter((x) => x.state === "open" && x.pile_rank !== null && x !== q).sort((a, b) => a.pile_rank! - b.pile_rank!);
      const at = args.before ? pile.findIndex((x) => x.id === args.before) : pile.length;
      if (at < 0) throw new Error(`Quest #${args.before} isn't in the pile.`);
      pile.splice(at, 0, Object.assign(q, { started_at: null, started_from: null, stopped_at: null }, args.project && { project: args.project }));
      pile.forEach((x, i) => void (x.pile_rank = i + 1));
      return structuredClone({ quest: q });
    }
    if (tool === "restart_quest") {
      const q = by(args.id);
      if (q.state !== "claimed" || !q.claim_revision || q.claim_revision !== args.revision || q.started_at !== args.started_at)
        throw new Error("The quest changed. Refresh the wall before restarting.");
      delete q.claim_revision;
      return structuredClone({ quest: Object.assign(q, { state: "open", claimed_by: null, lease_until: null, stopped_at: null,
        started_at: new Date(now()).toISOString(), started_from: "desk" }), again: false });
    }
    if (tool !== "start_quest") throw new Error(`Unknown tool ${tool}`);
    if (args.refused) {
      const q = by(args.id);
      if (!starting(q) || q.started_at !== args.started_at) throw new Error("No such start.");
      Object.assign(q, { pile_rank: q.started_from === "pile" ? 0 : null, started_at: null, started_from: null });
      return structuredClone({ quest: q });
    }
    let q: Quest | undefined;
    if (args.from === "pile") {
      const live = quests.filter((x) => x.started_from === "pile" && (x.state === "claimed" || starting(x))), idle = live.filter((x) => args.waiting.includes(x.id)).length;
      const pile = quests.filter((x) => x.state === "open" && x.pile_rank !== null).sort((a, b) => a.pile_rank! - b.pile_rank!);
      if (!pile.length) return { quest: null, reason: "empty" };
      if (live.length - idle >= 2 || idle >= 5) return { quest: null, reason: "full" };
      q = pile.find((x) => x.project && !args.skip?.includes(x.id));
      if (!q) return { quest: null, reason: "needs_repo" };
    } else q = by(args.id);
    if (q.state === "claimed" || starting(q)) return structuredClone({ quest: q, again: true });
    Object.assign(q, { pile_rank: null, started_at: new Date(now()).toISOString(), started_from: args.from, stopped_at: null });
    return structuredClone({ quest: q, again: false });
  };
  return { clyde, calls, by };
}

export function fakeOrca(answers: { repos?: { id: string; path: string }[]; launch?: () => Reply; create?: (args: string[]) => Reply; send?: (args: string[]) => Reply | Promise<Reply> } = {}) {
  const calls: string[][] = [], agents: { orcaSessionId: string; kind: string; state: string; worktreeId: string; lastAssistantMessage?: string }[] = [], automations: { id: string; name: string }[] = [];
  const plugins: { pluginKey: string; name?: string; version: string; status: string; isDev: boolean }[] = [{ pluginKey: "local.other", version: "1.0.0", status: "running", isDev: false }, { pluginKey: "someone.clyde", version: "9.9.9", status: "running", isDev: false }];
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
  const orca: Orca = async (args) => {
    calls.push(args);
    await new Promise((r) => setTimeout(r, 1));
    const ok = (result: any): Reply => ({ ok: true, result });
    switch (args.slice(0, 2).join(" ")) {
      case "repo list": return ok({ repos: answers.repos ?? [] });
      case "agent list": return ok({ agents: structuredClone(agents), truncated: false });
      case "worktree create": return answers.create?.(args) ?? ok({ worktree: { id: `r::/ws/${flag(args, "--name")}`, path: `/ws/${flag(args, "--name")}` } });
      case "worktree list": return ok({ worktrees: [{ path: "/home/ws", hostId: "local" }] });
      case "agent launch": {
        const answer = answers.launch?.();
        if (answer) return answer;
        const id = `chat-${agents.length + 1}`;
        agents.push({ orcaSessionId: id, kind: "chat", state: "working", worktreeId: `r::${flag(args, "--worktree").slice(5)}` });
        return ok({ outcome: { kind: "structured", sessionId: id } });
      }
      case "agent read": return ok({ entries: agents.filter((a) => a.orcaSessionId === args[2]).map((a) => ({ kind: "message", role: "assistant", text: a.lastAssistantMessage ?? "" })) });
      case "agent send": return answers.send?.(args) ?? ok({ status: "accepted", receipt: { requestId: "r1" } });
      case "automations list": return ok({ automations: structuredClone(automations) });
      case "automations create": {
        const made = { id: `auto-${automations.length + 1}`, name: flag(args, "--name") };
        automations.push(made);
        return ok({ automation: made });
      }
      case "automations remove": {
        automations.splice(automations.findIndex((a) => a.id === args[2]), 1);
        return ok({});
      }
      case "plugin list": return ok({ plugins: structuredClone(plugins) });
      case "bot chats": return ok({ chats: [{ id: "side", home: false }, { id: "main", home: true }] });
      default: return ok({});
    }
  };
  const count = (start: string) => calls.filter((a) => a.join(" ").startsWith(start)).length;
  return { orca, calls, count, agents, automations, plugins };
}

/** Refuses what Orca refuses between a page and its worker: a field that's there but undefined, a date, a function. */
export function onlyJson<T>(value: T, at = "it"): T {
  if (Array.isArray(value)) value.forEach((v, i) => onlyJson(v, `${at}[${i}]`));
  else if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) Object.entries(value).forEach(([k, v]) => onlyJson(v, `${at}.${k}`));
  else if (value !== null && !["string", "boolean"].includes(typeof value) && !Number.isFinite(value)) throw new Error(`${at} isn't JSON`);
  return value;
}

// Codex's and Clyde's settings are the person's own. No test may ever reach the real ones.
process.env.CODEX_HOME = join(tmpdir(), "clyde-orca-no-codex");
process.env.CLYDE_CONFIG_DIR = join(tmpdir(), "clyde-orca-no-config");
// Repos cloned into it would show up as checkouts in every other test.
delete process.env.CLYDE_HOME;

const homes: string[] = [];
process.on("exit", () => homes.forEach((d) => rmSync(d, { recursive: true, force: true })));
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clyde-orca-"));
  homes.push(dir);
  return dir;
}
export const tempHome = () => openHome(tempDir());
/** A bot's folder, as Orca makes it. */
export function botFolder(root: string, avatar = "mascot:J1"): string {
  const folder = join(root, "clyde");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "bot.json"), JSON.stringify({ id: "b", name: "Clyde", avatar }));
  return folder;
}
export const REPOS = async () => [{ slug: "a/b", path: "/code/b", orca: "repo-1" }, { slug: "a/c", path: "/code/c", orca: "repo-2" }];
