import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { defineAgentTool, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { readJson } from "./state.ts";
import {nativeFeedback,needsRecall} from "../shared/recall.ts";
import {activity} from "./activity.ts";
import { agentCall, agentReply, inferContext, promptsStayHere } from "./connection.ts";
import { recallRpc } from "../shared/clyde.ts";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

/** What Clyde knows about a project chat. Its role and areas describe the agent when it registers with Clyde. */
export type Resident = {
  id: string;
  title: string;
  cwd: string;
  provider: string;
  project: string;
  role: string;
  areas: string[];
  confirmed: boolean;
  profileVersion?: 1;
};
// The installed Clyde hooks strip these rules from a prompt by matching up to the last sentence, so keep that sentence.
const rules =
  "Use the agent-bound clyde_recall tool on every new task, scope change or information gap. Skip only unchanged follow-ups with sufficient context. Before replying remember durable decisions and verified results with evidence. Use clyde_feedback after recall. Never bypass clyde_* with the raw memory MCP server so Clyde cards render. Suggest your role and responsibility tags with clyde_suggest_role once you understand your assignment. Respect explicit stage choices.";

export function projectSlug(cwd: string): string {
  try {
    const remote = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = remote.match(/[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
    if (match) return match[1].toLowerCase();
  } catch { /* A local project may have no remote. */ }
  let root = cwd;
  try {
    // A worktree's folder has its own name, so name it after the repository it was cut from.
    const common = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (basename(common) === ".git") root = dirname(common);
  } catch { /* A plain folder. */ }
  const clean = basename(root).toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  return clean || "local";
}

function asAgent(row: Pick<Resident, "id" | "project" | "role" | "provider" | "areas" | "cwd">) {
  return { id: row.id, project: row.project, role: row.role, provider: row.provider, context: inferContext(row) };
}

export async function listAllAgents(paseo: PaseoApi): Promise<PaseoAgent[]> {
  const out: PaseoAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ page: { cursor, limit: 100 } });
    for (const entry of page.entries) out.push(entry.agent);
    cursor = page.pageInfo?.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
  } while (cursor);
  return out;
}

type ChatInfo = {
  cwd: string;
  title: string | null;
  archivedAt?: string | null;
  internal?: boolean;
  background?: boolean;
  parentAgentId?: string | null;
  metadata?: Readonly<{ [key: string]: unknown }>;
  labels?: Readonly<{ [key: string]: string }>;
};

function isTransientHelper(agent: ChatInfo) {
  return Boolean(
    agent.internal ||
    agent.metadata?.["clyde.transient"] === true ||
    (agent.internal === undefined && agent.title === "Branch name generator"),
  );
}

export function isProjectChat(agent: ChatInfo) {
  const labels = agent.labels;
  // The clyde.run and clyde.thread labels mark chats of the run engine Clyde used to have.
  return !!agent.cwd && !agent.archivedAt && !isTransientHelper(agent) && !agent.background && !agent.parentAgentId &&
    !labels?.["paseo.parent-agent-id"] && !labels?.["clyde.run"] && !labels?.["clyde.thread"] &&
    !labels?.["clyde-run"] && !labels?.["clyde-thread"] && agent.metadata?.["clyde.internal"] !== true;
}

function residentTitle(provider: string) {
  return provider.charAt(0).toUpperCase() + provider.slice(1) + " chat";
}

const defaultRole = "Project chat";

export function residents(server: PluginServerContext) {
  const dir = process.env.CLYDE_HOME || join(homedir(), ".clyde");
  const rows = readJson<{ [id: string]: Resident }>("residents.json") ?? {};
  const chat=activity(server,id=>rows[id]);
  const save = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "residents.json");
    writeFileSync(file + ".tmp", JSON.stringify(rows), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  let migrated = false;
  for (const row of Object.values(rows)) {
    if (row.profileVersion === 1) continue;
    // Older versions copied the opening prompt into the role and its first eight words into areas.
    const generated = row.title.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g)?.slice(0, 8) ?? [];
    if (!row.confirmed && row.role === row.title && generated.length === row.areas.length &&
      generated.every((tag, i) => tag === row.areas[i])) {
      row.role = defaultRole;
      row.areas = [];
    }
    row.title = residentTitle(row.provider);
    row.profileVersion = 1;
    migrated = true;
  }
  if (migrated) save();

  function discover(id: string, cwd: string, provider: string) {
    if (!rows[id]) {
      rows[id] = {
        id,
        title: residentTitle(provider),
        profileVersion: 1,
        cwd,
        provider,
        project: projectSlug(cwd),
        role: defaultRole,
        areas: [],
        confirmed: false,
      };
      save();
    } else if (rows[id].provider !== provider || rows[id].cwd !== cwd) {
      const row = rows[id];
      if (row.cwd !== cwd) row.project = projectSlug(cwd);
      Object.assign(row, { cwd, provider, title: residentTitle(provider) });
      save();
    }
    return rows[id];
  }
  async function chatRow(id:string,paseo:PaseoApi){
    const handle=paseo.agents.ref(id);
    await handle.refresh();
    const a=handle.current();
    if(!a || !isProjectChat(a))throw new Error("Select an available project chat");
    return discover(a.id,a.cwd,a.provider);
  }
  server.handle(recallRpc,async({agent,query},{paseo})=>{
    const result=await chat.recall(await chatRow(agent,paseo),query,paseo,true);
    return {retrieval:result.retrieval_id,notes:result.items.length};
  });
  const memoryInputs = {
    recall: z.object({
      query: z.string().min(1),
      task: z.string().optional(),
      scope: z.string().optional(),
      depth: z.enum(["packet", "deep"]).optional(),
      category: z.string().optional(),
      context: z.string().optional(),
      project: z.string().optional(),
      transferability: z.string().optional(),
    }),
    recall_more: z.object({
      retrieval_id: z.string().min(1),
    }),
    search_archive: z.object({
      query: z.string().min(1),
      include: z.enum(["all", "cold", "dormant", "superseded"]).optional(),
      scope: z.string().optional(),
      category: z.string().optional(),
      context: z.string().optional(),
      project: z.string().optional(),
      after: z.string().optional(),
      before: z.string().optional(),
      limit: z.number().int().optional(),
      offset: z.number().int().optional(),
    }),
    remember: z.object({
      pattern: z.string().min(1),
      title: z.string().min(1),
      body: z.string().min(1),
      evidence: z.string().min(1),
      kind: z.string().optional(),
      evidence_kind: z.string().optional(),
      evidence_event: z.number().int().optional(),
      scope: z.string().optional(),
      project: z.string().optional(),
      project_slug: z.string().optional(),
      category: z.string().optional(),
      context: z.string().optional(),
      transferability: z.string().optional(),
      computer: z.string().optional(),
      sensitivity: z.string().optional(),
      lang: z.string().optional(),
      valid_from: z.string().optional(),
      long: z.boolean().optional(),
      supersedes: z.array(z.string()).optional(),
      links: z.array(z.object({ type: z.string(), to: z.string() })).optional(),
      artifacts: z.array(z.object({
        name: z.string(),
        kind: z.string().optional(),
        text: z.string().optional(),
        base64: z.string().optional(),
        sha256: z.string().optional(),
      })).optional(),
    }),
    feedback: z.object({
      retrieval_id: z.string().min(1),
      entries: z.array(z.object({
        entry_id: z.string().min(1),
        verdict: z.enum(["used", "irrelevant", "wrong"]),
      })).optional(),
      nothing_useful: z.boolean().optional(),
      entry_id: z.string().optional(),
      verdict: z.string().optional(),
      note: z.string().optional(),
    }),
    check_messages: z.object({}),
    ack_messages: z.object({
      ids: z.array(z.number().int()).min(1),
    }),
    get_entry: z.object({
      id: z.string().min(1),
    }),
    blame: z.object({
      id: z.string().min(1),
    }),
    get_blob: z.object({
      sha256: z.string().min(1),
      offset: z.number().int().optional(),
      limit: z.number().int().optional(),
    }),
    list_quests: z.object({
      show: z.enum(["open", "mine", "done", "all"]).optional(),
      tag: z.string().optional(),
      context: z.string().optional(),
      project: z.string().optional(),
      limit: z.number().int().optional(),
    }),
    claim_quest: z.object({
      id: z.number().int(),
      lease_minutes: z.number().int().optional(),
    }),
    update_quest: z.object({
      id: z.number().int(),
      note: z.string().min(1),
    }),
    complete_quest: z.object({
      id: z.number().int(),
      evidence: z.string().min(1),
      entry_id: z.string().min(1),
      artifacts: z.array(z.object({ name: z.string(), sha256: z.string() })).optional(),
    }),
    abandon_quest: z.object({
      id: z.number().int(),
      reason: z.string().min(1),
    }),
    post_quest: z.object({
      title: z.string().min(1),
      brief: z.string().min(1),
      done_when: z.string().min(1),
      tags: z.array(z.string()).optional(),
      priority: z.enum(["urgent", "high", "normal", "low"]).optional(),
      context: z.string().optional(),
      project: z.string().optional(),
      artifacts: z.array(z.object({
        name: z.string(),
        kind: z.string().optional(),
        text: z.string().optional(),
        base64: z.string().optional(),
        sha256: z.string().optional(),
      })).optional(),
    }),
  } as const;
  const memory = (Object.keys(memoryInputs) as (keyof typeof memoryInputs)[]).map((operation) =>
    defineAgentTool({
      name: "clyde_" + operation,
      title: "Clyde " + operation,
      description: ({
        recall: "Recall relevant project history with query and task. " + rules,
        recall_more: "Read more results with retrieval_id.",
        search_archive: "Exhaustive full-text search across all long-term memories, including cold unembedded, dormant, and superseded notes.",
        remember: "Save a verified decision or result before replying. Requires pattern, title, body and evidence.",
        feedback: "Give feedback with retrieval_id and entries or nothing_useful.",
        list_quests: "List quests on the shared quest board.",
        claim_quest: "Take the quest named by id, so no other agent works on it. The reply has its brief, artifacts and done_when.",
        update_quest: "Report progress on a claimed quest with id and note. This renews the claim.",
        complete_quest: "Close a claimed quest whose done_when holds, with id, evidence and the entry_id of the note the work produced.",
        abandon_quest: "Give a claimed quest back to the board with id and reason.",
        post_quest:
          "Post multi-step work with title, brief, done_when, tags, and priority (urgent, high, normal, low).",
        get_entry: "Read the note named by id.",
        blame: "Show superseded revision history for a note id, including collapsed cold-storage versions.",
        get_blob: "Read an artifact by sha256.",
        check_messages: "Read messages for this agent.",
        ack_messages: "Acknowledge handled message ids.",
      } as { [name: string]: string })[operation],
      input: memoryInputs[operation],
      async execute(args, { agent,paseo }) {
        const info = agent as typeof agent & ChatInfo;
        const projectChat = isProjectChat(info);
        const identity = projectChat
          ? asAgent(discover(agent.id, agent.cwd, agent.provider))
          : {
              id: agent.id,
              project: projectSlug(agent.cwd),
              role: "Background agent",
              provider: agent.provider,
              context: inferContext({ cwd: agent.cwd, role: "Background agent" }),
            };
        const {text,card}=await agentReply(identity,operation,args);
        if (projectChat) await chat.memory(agent.id,operation,card,paseo,args,text);
        return { text };
      },
    })
  );
  const suggest = defineAgentTool({
    name: "clyde_suggest_role",
    description: "Describe your role and responsibilities in this chat. Clyde registers this agent with them.",
    input: z.object({
      role: z.string().trim().min(1).max(160),
      areas: z.array(z.string().trim().min(1).max(40)).min(1).max(32),
    }),
    async execute(input, { agent }) {
      const row = discover(agent.id, agent.cwd, agent.provider);
      if (!row.confirmed) {
        row.role = input.role;
        row.areas = input.areas;
        save();
      }
      return {
        text: row.confirmed
          ? "The user has already confirmed a profile."
          : "Saved this chat's role and responsibilities.",
      };
    },
  });
  const withoutRawMemoryMcp = <M extends { readonly [name: string]: unknown }>(mcpServers?: M): M | undefined => {
    if (!mcpServers || !("memory" in mcpServers)) return mcpServers;
    const { memory: _drop, ...rest } = mcpServers;
    return rest as unknown as M;
  };
  server.addHook("agent.open.before", async ({ request }) => {
    if (!request.cwd || request.purpose === "history" || isTransientHelper(request)) return;
    const mcpServers = withoutRawMemoryMcp(request.mcpServers);
    if (isProjectChat(request)) {
      const row = discover(request.agentId, request.cwd, request.provider);
      // Prewarm the agent's memory session. A failed recall is reported in the chat when a turn needs it.
      void agentCall(asAgent(row), "check_messages", {}).catch(() => {});
      return {
        ...request,
        ...(mcpServers ? { mcpServers } : {}),
        tools: [...request.tools, ...memory, suggest],
        env: { ...request.env, CLYDE_PASEO_AGENT: row.id },
      };
    }
    // Subagents and background agents get the Clyde memory tools without being recorded as project chats.
    return {
      ...request,
      ...(mcpServers ? { mcpServers } : {}),
      tools: [...request.tools, ...memory],
      env: { ...request.env, CLYDE_PASEO_AGENT: request.agentId },
    };
  });
  server.addHook(
    "agent.create.before",
    async ({ request }) => {
      const config = request.config as typeof request.config & {
        background?: boolean;
        parentAgentId?: string | null;
        labels?: Readonly<{ [key: string]: string }>;
      };
      const labels = config.labels;
      const transient = Boolean(config.internal || config.title === "Branch name generator");
      const skip = Boolean(
        transient ||
        config.background ||
        config.parentAgentId ||
        request.metadata?.["clyde.internal"] === true ||
        labels?.["paseo.parent-agent-id"]
      );
      if (skip) return { ...request, metadata: { ...request.metadata, "clyde.internal": true, ...(transient ? { "clyde.transient": true } : {}) } };
      return {
        ...request,
        config: { ...request.config, systemPrompt: [request.config.systemPrompt, rules].filter(Boolean).join("\n") },
      };
    },
  );
  const lastMessage=new Map<string,number>();
  server.addHook("agent.turn.before",async({agent},{paseo})=>{
    chat.bind(paseo);
    if(!isProjectChat(agent))return;
    const row=discover(agent.id,agent.cwd,agent.provider);
    try{
      const page=await paseo.agents.ref(agent.id).timeline.refetch({direction:"tail",limit:32,wholeTurns:true});
      const last=[...page.entries].reverse().find(e=>e.item.type==="user_message");
      if(!last || last.item.type!=="user_message" || lastMessage.get(agent.id)===last.seqStart || !needsRecall(last.item.text,lastMessage.has(agent.id)))return;
      // On a metadata-only computer the prompt never leaves it. The agent can still recall in its own words.
      if(await promptsStayHere(asAgent(row)))return;
      await chat.recall(row,last.item.text,paseo);
      lastMessage.set(agent.id,last.seqStart);
    }catch(err){await chat.notice(agent.id,"recall-status","Clyde recall unavailable: "+String(err));}
  });
  server.addHook("agent.turn.after", async ({ agent, turnId }, { paseo }) => {
    chat.bind(paseo);
    if (!rows[agent.id] || !isProjectChat(agent) || !turnId) return;
    // Native MCP sessions can report usage outside of the plugin tool bridge.
    try {
      const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 8, wholeTurns: true });
      const hasTurnIds = page.entries.some((e) => typeof (e as { turnId?: string }).turnId === "string");
      for (const entry of page.entries) {
        const entryTurnId = (entry as { turnId?: string }).turnId;
        if (hasTurnIds && entryTurnId !== turnId) continue;
        const { item } = entry;
        if (item.type !== "tool_call" || item.status !== "completed") continue;
        const feedback = nativeFeedback(item.name, item.detail);
        if (feedback) await chat.noteUsage(agent.id, feedback.args, feedback.text, paseo);
      }
    } catch { /* The native session may already have closed. */ }
  });
  return { sharedBoard: chat.sharedBoard, chatBoard: chat.board, close: chat.close };
}
