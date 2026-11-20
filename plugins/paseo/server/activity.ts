import { createHash, randomUUID } from "node:crypto";
import { offersApproval } from "./shape.ts";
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
  type Resident,
  respondRpc,
  sharedBoardRpc,
  spawnQuestRpc,
} from "../shared/clyde.ts";
import { recallPacket, usedNotes } from "../shared/recall.ts";
import { agentCall, agentReply, sharedBoardReply } from "./connection.ts";
import { call, readJson } from "./daemon.ts";
import {verifyDirectory} from "./project-path.ts";

type Origin = {
  agent: string;
  managedByResident?: boolean;
  resultNote?: string;
  job?: {
    quest: number;
    brief: string;
    criterion: string;
    title: string;
    cwd: string;
    directory?: boolean;
    leaseCheck?: number;
    note?: string;
    complete?: boolean;
    confirmed?: boolean;
  };
};
type Ask = { key: string; kind: string; question: string; answer?: string };
type Run = {
  archivedAt?: string;
  id: string;
  title: string;
  status: string;
  directory?: boolean; repo?: string;
  asks: Ask[];
  auditedHead?: string;
  pullRequest?: string;
  stages: { name?: string; status?: string; summary?: string }[];
};
const priorityRank = (p: string) => ({ urgent: 0, high: 1, normal: 2, low: 3 } as Record<string, number>)[p] ?? 4;
const keyFor = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);
export function activity(server: PluginServerContext, rowFor: (id: string) => (Resident & { archived?: boolean }) | undefined) {
  const dir = process.env.CLYDE_HOME || join(homedir(), ".clyde");
  const origins = readJson<Record<string, Origin>>("chat-runs.json") ?? {};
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
  const inFlight = new Set<string>();
  const unavailableOrigins = new Set<string>();
  const isUnknownAgent = (err: unknown) => /\bUnknown agent\b/i.test(String(err));
  let api: PaseoApi | undefined, closed = false, polling = false;
  const save = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "chat-runs.json");
    writeFileSync(file + ".tmp", JSON.stringify(origins), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  function track(run: string, agent: string, paseo?: PaseoApi, managedByResident = false) {
    if (paseo) api = paseo;
    unavailableOrigins.delete(agent);
    if (!origins[run]) {
      origins[run] = { agent, ...(managedByResident ? { managedByResident: true } : {}) };
      save();
    } else if (managedByResident && !origins[run].managedByResident) {
      origins[run].managedByResident = true;
      save();
    }
  }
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
  /** Answers a run's open ask from the chat it belongs to, then refreshes that chat's approval card. */
  async function respond(agent: string, run: string, key: string | undefined, text: string, via = "paseo") {
    if (origins[run]?.agent !== agent) throw new Error("This question belongs to another chat");
    const updated = await call<Run>("POST", "/runs/" + encodeURIComponent(run) + "/answer", {
      text,
      ...(key ? { askKey: key } : {}),
      via,
    });
    await asks(updated, agent);
    return updated;
  }
  /** The open asks of runs attached to this chat, with the doc or plan under review, so the chat agent can discuss them. */
  async function openAsks(agent: string) {
    const out: { run: string; title: string; key: string; question: string; approve: boolean; doc?: string; plan?: unknown }[] = [];
    for (const [id, origin] of Object.entries(origins)) {
      if (origin.agent !== agent) continue;
      const run = await call<Run & { plan?: unknown; stages: { name?: string; status?: string; artifact?: unknown }[] }>("GET", "/runs/" + encodeURIComponent(id), undefined, { recover: false }).catch(() => null);
      if (!run || run.archivedAt || run.status !== "asking") continue;
      const open = [...(run.asks ?? [])].reverse().find((a) => a.answer === undefined);
      if (!open) continue;
      const artifact = [...run.stages].reverse().find((s) => s.status === "passed" && s.artifact !== undefined)?.artifact as { doc?: unknown } | undefined;
      out.push({
        run: run.id, title: run.title, key: open.key, question: open.question, approve: offersApproval(open),
        ...(typeof artifact?.doc === "string" ? { doc: artifact.doc } : run.plan ? { plan: run.plan } : {}),
      });
    }
    return out;
  }
  server.handle(respondRpc, async ({ agent, run, key, text }, { paseo }) => {
    api = paseo;
    await respond(agent, run, key, text);
    return { ok: true };
  });
  /** The markdown doc under review (latest passed stage artifact.doc), read from the daemon when the caller's run omits stages. */
  async function docFor(run: Run): Promise<string | undefined> {
    const local = [...(run.stages ?? [])].reverse().find((s) => s.status === "passed" && (s as { artifact?: unknown }).artifact !== undefined) as { artifact?: { doc?: unknown } } | undefined;
    const full = local ?? await call<Run>("GET", "/runs/" + encodeURIComponent(run.id), undefined, { recover: false })
      .then((r) => [...(r.stages ?? [])].reverse().find((s) => s.status === "passed" && (s as { artifact?: unknown }).artifact !== undefined) as { artifact?: { doc?: unknown } } | undefined)
      .catch(() => undefined);
    const doc = full?.artifact?.doc;
    return typeof doc === "string" && doc.trim() ? doc : undefined;
  }
  async function asks(run: Run, agent: string) {
    const open = (run.asks ?? []).some((a) => a.answer === undefined) && !run.archivedAt;
    const doc = open ? await docFor(run) : undefined;
    for (const ask of run.asks ?? []) {
      await append(agent, "ask-" + keyFor(run.id + "/" + ask.key), {
        kind: "approval",
        run: run.id,
        key: ask.key,
        title: run.title,
        question: ask.question,
        approve: offersApproval(ask),
        ...(doc && ask.answer === undefined ? { doc } : {}),
        ...(ask.answer !== undefined ? { answer: ask.answer } : run.archivedAt ? { answer: "Task removed" } : {}),
      });
    }
  }
  async function board(agent: string) {
    const row = rowFor(agent);
    if (!row) throw new Error("Open the project chat before reading quests.");
    const { card } = await agentReply(row, "list_quests", { show: "open", limit: 50 });
    const result = z.object({ quests: z.array(boardQuest) }).safeParse(card);
    if (!result.success) throw new Error("Clyde did not return a structured quest board.");
    return result.data.quests;
  }
  async function enrichBoardQuests(quests: BoardQuest[]): Promise<BoardQuest[]> {
    const runs = await call<Run[]>("GET", "/runs", undefined, { recover: false }).catch(() => []);
    const runById = new Map(runs.filter((r) => !r.archivedAt).map((r) => [r.id, r]));
    const questStarts = readJson<Record<string, { quest?: number; id?: string }>>("quest-starts.json") ?? {};
    const questRun = new Map<number, Run>();
    for (const [runId, origin] of Object.entries(origins)) {
      const qid = origin.job?.quest;
      const run = qid ? runById.get(runId) : undefined;
      if (qid && run) questRun.set(qid, run);
    }
    for (const row of Object.values(questStarts)) {
      if (typeof row.quest === "number" && row.id && !questRun.has(row.quest)) {
        const run = runById.get(row.id);
        if (run) questRun.set(row.quest, run);
      }
    }
    return quests.map((q) => {
      const state = (q.state || "open").toLowerCase();
      const linked = questRun.get(q.id);
      const reviewState = ["review", "needs_review", "in_review"].includes(state);
      const reviewRun = Boolean(
        linked &&
          state !== "done" &&
          state !== "abandoned" &&
          (linked.status === "asking" ||
            linked.stages?.some(
              (s) => s.name === "review" && (s.status === "running" || s.status === "asking"),
            ) ||
            (linked.status === "done" && Boolean(linked.pullRequest))),
      );
      return {
        ...q,
        ...(linked ? { run_id: linked.id, run_status: linked.status } : {}),
        ...(reviewState || reviewRun ? { needs_review: true } : {}),
      };
    });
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
        const enriched = await enrichBoardQuests(rows);
        return {
          legacy: true,
          quests: enriched.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.id - b.id),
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
    const enriched = await enrichBoardQuests(all);
    return {
      legacy: false,
      quests: enriched.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.id - b.id),
    };
  }
  server.handle(sharedBoardRpc, sharedBoard);
  server.handle(boardRpc, async ({ agent }, { paseo }) => {
    api = paseo;
    return board(agent);
  });
  async function launch(run: string, origin: Origin) {
    try {
      const existing=await call<Run>("GET", "/runs/" + run);
      if(origin.job?.directory && (existing.directory!==true || !existing.repo || verifyDirectory(existing.repo)!==origin.job.cwd))throw new Error("Quest run belongs to another project workspace.");
      return existing;
    } catch (e) {
      if (!String(e).includes("404")) throw e;
    }

    const row = rowFor(origin.agent), job = origin.job;
    if (!row || !job) throw new Error("Quest owner unavailable");
    // Reclaiming the same lease is idempotent. The run ID is also the local POST idempotency key.
    if (!job.confirmed) {
      const brief = await agentCall(row, "claim_quest", { id: job.quest, lease_minutes: 480 });
      job.brief = brief;
      job.confirmed = true;
      job.leaseCheck = Date.now();
      save();
    }
    return call<Run>("POST", "/runs", {
      flow: "task",
      assignment: run.slice(2),
      paseoParentId: origin.agent,
      cwd: job.cwd,
      ...(job.directory?{directory:true}:{}),
      input: {
        title: job.title,
        prompt: job.brief +
          (api ? "\nClyde project notes:\n" + (await recall(row, job.title + " " + job.brief, api)).text : ""),
        criteria: [job.criterion],
        routing: {},
      },
    });
  }
  async function startQuest({ agent, quest, requestId, item: selectedItem, placement }: {agent:string;quest:number;requestId?:string;item?:BoardQuest;placement?:{directory:true;cwd:string}}, paseo:PaseoApi) {
    api = paseo;
    const key = "quest/" + quest;
    if (inFlight.has(key)) throw new Error("This quest is already starting");
    inFlight.add(key);
    try {
      const existing = Object.entries(origins).find(([, o]) =>
        o.agent === agent && o.job?.quest === quest && !o.job?.complete
      );
      if (existing) {
        if(placement && (existing[1].job?.directory!==true || existing[1].job.cwd!==placement.cwd))throw new Error("Quest belongs to another folder workspace.");
        await launch(...existing);
        return { id: existing[0] };
      }
      const owner = rowFor(agent);
      if (!owner) throw new Error("Open the project chat before starting a quest.");
      if(placement && verifyDirectory(owner.cwd)!==verifyDirectory(placement.cwd))throw new Error("The quest chat is not in the selected folder workspace.");
      const item: BoardQuest | undefined = selectedItem ?? (await board(agent)).find((q) => q.id === quest);
      if (!item) throw new Error("This quest is no longer open");
      if(item.id!==quest || (item.state && item.state!=="open"))throw new Error("This quest is no longer open");
      if(requestId){
        try {
          await call("GET","/runs/r-"+requestId);
          throw new Error("This request already belongs to another task.");
        }catch(err){if(!String(err).includes("404"))throw err;}
      }
      const run = "r-" + (requestId ?? randomUUID()),
        origin: Origin = {
          agent,
          job: { quest, title: item.title, brief: item.brief, criterion: item.done_when, cwd: placement?.cwd ?? owner.cwd, ...(placement?{directory:true}:{}) },
        };
      origins[run] = origin;
      save();
      try {
        await launch(run, origin);
      } catch (err) {
        if (!origin.job!.confirmed) {
          delete origins[run];
          save();
        }
        throw err;
      }
      return { id: run };
    } finally {
      inFlight.delete(key);
    }
  }
  server.handle(spawnQuestRpc, async({agent,quest},{paseo}) => {
    let placement:{directory:true;cwd:string}|undefined;
    if(paseo.projects?.list && paseo.workspaces?.list){
      const handle=paseo.agents.ref(agent);await handle.refresh();const native=handle.current();
      const [{projects},{entries}]=await Promise.all([paseo.projects.list(),paseo.workspaces.list()]);
      const workspace=entries.find(w=>w.id===native?.workspaceId),project=projects.find(p=>p.projectId===workspace?.projectId);
      if(!native || native.archivedAt || !workspace || !project)throw new Error("Select an available project chat.");
      if(project.projectKind!=="git"){
        const cwd=verifyDirectory(workspace.workspaceDirectory);
        if(verifyDirectory(native.cwd)!==cwd)throw new Error("The quest chat is not in its folder workspace.");
        placement={directory:true,cwd};
      }
    }
    return startQuest({agent,quest,...(placement?{placement}:{})},paseo);
  });
  async function tick() {
    if (closed || polling || !Object.keys(origins).length) return;
    polling = true;
    try {
      const runs = await call<Run[]>("GET", "/runs");
      const byId = new Map(runs.map((r) => [r.id, r]));
      for (const [id, origin] of Object.entries(origins)) {
        try {
          const row = rowFor(origin.agent), job = origin.job, run = byId.get(id);
          const originDead = Boolean(row?.archived) || unavailableOrigins.has(origin.agent);
          if (run && !originDead) {
            try {
              await asks(run, origin.agent);
            } catch (err) {
              if (isUnknownAgent(err)) unavailableOrigins.add(origin.agent);
              else throw err;
            }
          }
          if (run?.status === "done" && row && !job && !origin.managedByResident && !origin.resultNote) {
            const evidence = [run.stages.at(-1)?.summary, run.auditedHead && "Audited " + run.auditedHead, run.id]
              .filter(Boolean).join("\n").slice(0, 1900);
            const args = {
              pattern: "observations",
              title: run.title,
              body: evidence.slice(0, 490),
              evidence,
              project_slug: row.project,
            };
            const note = await agentCall(row, "remember", args);
            const entry = note.match(/^Remembered (\S+)\.(?:\s|$)/)?.[1];
            if (!entry) throw new Error("Waiting for acknowledged result note");
            if (api && !originDead && !unavailableOrigins.has(row.id)) {
              await memory(row.id, "remember", null, api, args).catch((err) => {
                if (isUnknownAgent(err)) unavailableOrigins.add(row.id);
                else throw err;
              });
            }
            origin.resultNote = entry;
            save();
          }
          if (!row || !job || job.complete || inFlight.has("quest/" + job.quest)) continue;
          if (!run) {
            if (job.confirmed) {
              await agentCall(row, "update_quest", { id: job.quest, note: "Recovering " + id });
              await launch(id, origin);
            }
            continue;
          }
          if (run.status === "done") {
            const evidence = [run.stages.at(-1)?.summary, run.auditedHead, id].filter(Boolean).join("\n").slice(
              0,
              1900,
            );
            if (!job.note) {
              const note = await agentCall(row, "remember", {
                pattern: "observations",
                title: job.title,
                body: evidence.slice(0, 490),
                evidence,
                project_slug: row.project,
              });
              job.note = note.match(/^Remembered (\S+)\./)?.[1];
              save();
            }
            if (!job.note) throw new Error("Waiting for a result note");
            await agentCall(row, "complete_quest", { id: job.quest, evidence, entry_id: job.note });
            job.complete = true;
            save();
          } else if (["stopped", "failed"].includes(run.status)) {
            await agentCall(row, "abandon_quest", { id: job.quest, reason: id + " " + run.status });
            job.complete = true;
            save();
          } else if (Date.now() - (job.leaseCheck ?? 0) > 900000) {
            await agentCall(row, "update_quest", { id: job.quest, note: "Working in " + id });
            job.leaseCheck = Date.now();
            save();
          }
        } catch (error) {
          console.warn("Clyde chat handoff:", String(error).slice(0, 250));
        }
      }
    } catch {
      /* The local daemon can reconnect. */
    } finally {
      polling = false;
    }
  }
  const isQuestRun = (runId: string) => Boolean(origins[runId]?.job);
  async function openForRun(
    run: {
      id: string;
      title: string;
      status: string;
      archivedAt?: string;
      error?: string;
      updatedAt?: string;
      asks?: { key?: string; kind: string; question: string; answer?: string }[];
    },
    agent: string,
    paseo: PaseoApi,
    reattachOrigin: boolean,
  ) {
    api = paseo;
    unavailableOrigins.delete(agent);
    if (reattachOrigin && !origins[run.id]?.job) {
      origins[run.id] = { ...(origins[run.id] ?? {}), agent };
      save();
    } else if (!origins[run.id]) {
      origins[run.id] = { agent };
      save();
    }
    const normalizedAsks: Ask[] = (run.asks ?? []).filter(
      (a): a is Ask => typeof a.key === "string" && a.key.length > 0,
    );
    if (normalizedAsks.length) {
      await asks({
        id: run.id,
        title: run.title,
        status: run.status,
        archivedAt: run.archivedAt,
        asks: normalizedAsks,
        stages: [],
      }, agent);
    }
    if (run.status === "failed") {
      const why = (run.error ?? "Run failed").trim().split("\n")[0].slice(0, 220);
      await append(agent, "failed-" + keyFor(run.id + "/" + why), {
        kind: "notice",
        text: `Task failed · ${run.title} (${run.id}): ${why}`,
      });
    } else if (reattachOrigin) {
      const open = [...normalizedAsks].reverse().find((a) => a.answer === undefined);
      const detail = open ? open.question.trim().split("\n")[0].slice(0, 220) : `status ${run.status}`;
      await append(
        agent,
        "reattach-" + keyFor(run.id + "/" + agent + "/" + (open?.key ?? run.updatedAt ?? run.status)),
        {
          kind: "notice",
          text: `Attached Clyde task ${run.id} (${run.title}) to this chat: ${detail}`,
        },
      );
    }
  }
  const timer = setInterval(() => {
    void tick();
    const next = Object.entries(votes).find(([key, v]) =>
      v.pendingSync && rowFor(v.agent) && !sending.has(key) && Date.now() - v.attempted >= 900000
    );
    if (next) void transmit(...next);
  }, 4000);
  return {
    sharedBoard,
    startQuest,
    track,
    markAvailable: (agent: string) => { unavailableOrigins.delete(agent); },
    isQuestRun,
    openForRun,
    openAsks,
    respond,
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
