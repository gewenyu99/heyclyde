import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import { z } from "zod";
import {
  type Activity,
  activitySchema,
  type BoardQuest,
  boardQuest,
  boardRpc,
  feedbackRpc,
  ratingRpc,
  readNoteRpc,
  sharedBoardRpc,
} from "../shared/clyde.ts";
import { recallPacket, usedNotes } from "../shared/recall.ts";
import { agentCall, agentReply, sharedBoardReply } from "./connection.ts";
import type { Resident } from "./residents.ts";
import { readJson } from "./state.ts";

const priorityRank = (p: string) => ({ urgent: 0, high: 1, normal: 2, low: 3 } as Record<string, number>)[p] ?? 4;
const keyFor = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);
export function activity(server: PluginServerContext, rowFor: (id: string) => Resident | undefined) {
  const dir = process.env.CLYDE_HOME || join(homedir(), ".clyde");
  type Vote = {
    agent: string;
    retrieval: string;
    verdict: "helpful" | "nothing_useful";
    receipt?: string;
    pendingSync: boolean;
    attempted: number;
  };
  const voteFile = join(dir, "recall-ratings.json");
  const votes = readJson<Record<string, Vote>>("recall-ratings.json") ?? {};
  const sending = new Set<string>();
  function saveVotes() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(voteFile + ".tmp", JSON.stringify(votes), { mode: 0o600 });
    renameSync(voteFile + ".tmp", voteFile);
  }
  const usageFile = join(dir, "recall-used.json");
  const usage = readJson<Record<string, string[]>>("recall-used.json") ?? {};
  async function noteUsage(agent: string, args: Record<string, unknown>, reply: string, paseo: PaseoApi) {
    const rid = args.retrieval_id;
    const used = usedNotes(args, reply);
    if (typeof rid !== "string" || !used) return;
    const key = keyFor(agent + "/" + rid);
    if (JSON.stringify(usage[key]) === JSON.stringify(used)) return;
    usage[key] = used;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(usageFile + ".tmp", JSON.stringify(usage), { mode: 0o600 });
    renameSync(usageFile + ".tmp", usageFile);
    api = paseo;
    const value = delivered.get(agent + "/recall-" + rid);
    if (value) {
      const previous = activitySchema.parse(JSON.parse(value));
      if (previous.kind === "recall") await append(agent, "recall-" + rid, { ...previous, used });
    }
  }
  const delivered = new Map<string, string>();
  let api: PaseoApi | undefined, closed = false;
  async function append(agent: string, id: string, data: Activity) {
    if (!api || closed) return;
    const key = agent + "/" + id, value = JSON.stringify(data);
    if (delivered.get(key) === value) return;
    await api.agents.ref(agent).timeline.append({
      type: "plugin",
      kind: "clyde-activity",
      version: 1,
      id,
      data: activitySchema.parse(data),
    });
    delivered.set(key, value);
  }
  async function rated(agent: string, id: string, choice: "helpful" | "nothing_useful", pendingSync: boolean) {
    const previous = delivered.get(agent + "/recall-" + id);
    if (previous) {
      const data = activitySchema.parse(JSON.parse(previous));
      if (data.kind === "recall") return append(agent, "recall-" + id, { ...data, rated: true, choice, pendingSync });
    }
  }
  async function memory(
    agent: string,
    tool: string,
    card: unknown,
    paseo: PaseoApi,
    args: Record<string, unknown>,
    text = "",
    requested = false,
  ) {
    api = paseo;
    if (tool === "feedback") return noteUsage(agent, args, text, paseo);
    if (tool === "remember") {
      const title = String(args.title || "Project decision");
      await append(agent, "saved-" + keyFor(JSON.stringify([title, args.body])), { kind: "saved", title });
      return;
    }
    if (tool === "recall" || tool === "recall_more") {
      const packet = recallPacket(card, text);
      if (!packet.items.length && !requested) return;
      await append(agent, "recall-" + packet.retrieval_id, {
        kind: "recall",
        retrieval: packet.retrieval_id,
        ...(usage[keyFor(agent + "/" + packet.retrieval_id)]
          ? { used: usage[keyFor(agent + "/" + packet.retrieval_id)] }
          : {}),
        notes: packet.items,
        requested,
        badge: packet.badge ?? null,
        ...(packet.page ? { page: packet.page } : {}),
        ...(packet.degraded ? { degraded: packet.degraded } : {}),
        query: packet.query ?? String(args.query ?? ""),
        ...(packet.card_receipt ? { receipt: packet.card_receipt } : {}),
        rated: false,
      });
    }
  }
  async function recall(row: Resident, task: string, paseo: PaseoApi, requested = false) {
    // The bound agent already has strict project permissions. An explicit project filter also hides general preferences.
    const args = { query: task.slice(0, 300), task: task.slice(0, 500) };
    const reply = await agentReply(row, "recall", args);
    await memory(row.id, "recall", reply.card, paseo, args, reply.text, requested);
    return { text: reply.text, ...recallPacket(reply.card, reply.text) };
  }
  async function transmit(key: string, v: Vote) {
    if (sending.has(key)) return;
    const row = rowFor(v.agent);
    if (!row) return;
    sending.add(key);
    try {
      v.attempted = Date.now();
      saveVotes();
      const reply = await agentCall(row, "feedback", {
        retrieval_id: v.retrieval,
        card_vote: true,
        verdict: v.verdict,
        ...(v.receipt ? { card_receipt: v.receipt } : {}),
      });
      // An old server may have accepted the agent's per-note feedback before the person clicked.
      // Its "Already logged" cannot acknowledge this vote.
      if (/^Logged\.(?:\s|$)/.test(reply) && votes[key] === v) {
        v.pendingSync = false;
        saveVotes();
      }
    } catch {
      /* Keep the local vote for a retry with this agent's credentials. */
    } finally {
      sending.delete(key);
    }
  }
  server.handle(readNoteRpc, async ({ agent, id }) => {
    const row = rowFor(agent);
    if (!row) throw Error("Open the originating chat to read this note.");
    return { text: await agentCall(row, "get_entry", { id }) };
  });
  server.handle(ratingRpc, async ({ agent, retrieval }) => {
    const v = votes[keyFor(agent + "/" + retrieval)];
    return {
      choice: v?.verdict,
      pendingSync: v?.pendingSync ?? false,
      ...(usage[keyFor(agent + "/" + retrieval)] ? { used: usage[keyFor(agent + "/" + retrieval)] } : {}),
    };
  });
  server.handle(feedbackRpc, async ({ agent, retrieval, verdict, receipt }, { paseo }) => {
    if (!rowFor(agent)) throw new Error("Agent unavailable");
    const key = keyFor(agent + "/" + retrieval);
    const v = votes[key] = { agent, retrieval, verdict, receipt, attempted: 0, pendingSync: true };
    saveVotes();
    await transmit(key, v);
    api = paseo;
    if (votes[key] === v) await rated(agent, retrieval, verdict, v.pendingSync);
    return { ok: true, pendingSync: v.pendingSync };
  });
  async function board(agent: string) {
    const row = rowFor(agent);
    if (!row) throw new Error("Open the project chat before reading quests.");
    const { card } = await agentReply(row, "list_quests", { show: "open", limit: 50 });
    const result = z.object({ quests: z.array(boardQuest) }).safeParse(card);
    if (!result.success) throw new Error("Clyde did not return a structured quest board.");
    return result.data.quests;
  }
  async function sharedBoard() {
    const all: BoardQuest[] = [];
    let after = 0;
    for (;;) {
      let reply;
      try {
        reply = await sharedBoardReply({ show: "board", after, limit: 50 });
      } catch (error) {
        if (after || !/show must be open, mine, done or all/i.test(String(error))) throw error;
        // An older service still exposes its signed-in MCP board. Never borrow an agent's profile to widen visibility.
        const { card } = await sharedBoardReply({ show: "all", context: "all", limit: 50 });
        const rows = z.object({ quests: z.array(boardQuest.extend({ state: z.string() })) }).parse(card).quests;
        return {
          legacy: true,
          quests: rows.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.id - b.id),
        };
      }
      const page = z.object({ quests: z.array(boardQuest), after: z.number().int().nullable() }).parse(
        JSON.parse(reply.text.split("\n")[0]),
      );
      all.push(...page.quests);
      if (page.after === null) break;
      if (page.after <= after) throw Error("Clyde returned an invalid board cursor");
      after = page.after;
    }
    return {
      legacy: false,
      quests: all.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.id - b.id),
    };
  }
  server.handle(sharedBoardRpc, sharedBoard);
  server.handle(boardRpc, async ({ agent }, { paseo }) => {
    api = paseo;
    return board(agent);
  });
  const timer = setInterval(() => {
    const next = Object.entries(votes).find(([key, v]) =>
      v.pendingSync && rowFor(v.agent) && !sending.has(key) && Date.now() - v.attempted >= 900000
    );
    if (next) void transmit(...next);
  }, 4000);
  return {
    sharedBoard,
    board,
    noteUsage,
    recall,
    notice: (agent: string, id: string, text: string) => append(agent, id, { kind: "notice", text }),
    memory,
    bind: (p: PaseoApi) => {
      api = p;
    },
    close: () => {
      closed = true;
      clearInterval(timer);
    },
  };
}
