import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

export type Identity = {
  id: string;
  project: string;
  role: string;
  provider: string;
  context?: string;
  areas?: string[];
  cwd?: string;
};

export function inferContext(row: { role?: string; areas?: string[]; cwd?: string }): "work" | "home" | "hobby" | "personal" {
  const bag = [row.role, ...(row.areas ?? []), row.cwd].filter(Boolean).join(" ").toLowerCase();
  if (/\b(personal|journal|diary|private)\b/.test(bag)) return "personal";
  if (/\b(home|family|household|chore|grocery)\b/.test(bag)) return "home";
  if (/\b(hobby|craft|music|garden|game)\b/.test(bag)) return "hobby";
  return "work";
}
const MAX_SESSIONS = 512;
const sessions = new Map<string, Promise<string>>();
// The tokens whose computers the server last said are metadata-only.
const metadataOnly = new Set<string>();
/** Clyde no longer knows the session a call named (HTTP 404, JSON-RPC -32001), so it did nothing with the call. */
class SessionGone extends Error {}

function readConfigValue(dir: string, file: string): string {
  const path = join(dir, file);
  let value = "";
  try {
    value = readFileSync(path, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Clyde isn't connected on this machine. Sign in first: https://heyclyde.me/docs");
    }
    throw err;
  }
  if (!value) throw new Error(`Clyde config file ${file} is empty. Sign in again: https://heyclyde.me/docs`);
  return value;
}

function readServerId(): string {
  const path = join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "server-id");
  try {
    if (existsSync(path)) {
      const value = readFileSync(path, "utf8").trim();
      if (value) return value;
    }
  } catch { /* Fall back to host fingerprint below. */ }
  return createHash("sha256").update(hostname() || "local").digest("hex").slice(0, 16);
}

/** Whether prompts stay on this computer. The hooks read the same setting: MEMORY_HOOKS, then the hooks file. The server's own
 * setting for the computer counts too, and comes with the agent's session. A setting that can't be read counts as yes. */
export async function promptsStayHere(agent: Identity): Promise<boolean> {
  const config = process.env.CLYDE_CONFIG_DIR || join(homedir(), ".config/memory");
  let mode = process.env.MEMORY_HOOKS;
  try {
    mode ||= readFileSync(join(config, "hooks"), "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return true;
  }
  if (mode === "metadata") return true;
  await scopedReply(agent, null, {});
  return metadataOnly.has(readConfigValue(config, "token"));
}

export async function agentReply(agent: Identity, tool: string, args: Record<string, unknown>) {
  return scopedReply(agent,tool,args);
}
export async function sharedBoardReply(args:Record<string,unknown>) {
  return scopedReply(null,"list_quests",args);
}
/** With no tool, only opens the agent's session. */
async function scopedReply(agent:Identity|null,tool:string|null,args:Record<string,unknown>){
  const config = process.env.CLYDE_CONFIG_DIR || join(homedir(), ".config/memory");
  const token = readConfigValue(config, "token");
  const base = readConfigValue(config, "url").replace(/\/$/, "");
  const url = new URL(base + "/mcp");
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) {
    throw new Error("Clyde requires HTTPS");
  }
  const host = readServerId();
  const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const name = agent ? "paseo-"+hash(host,agent.id).slice(0,32) : "clyde-paseo-board";
  const realm = agent ? (agent.context ?? inferContext(agent)) : "work";
  const key = hash(base, token, name, agent?.project ?? "", agent?.role ?? "", agent?.provider ?? "", realm);
  async function rpc(method: string, params: object, session?: string) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 10000);
    try {
      const response = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: abort.signal,
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (response.status === 404 && session) throw new SessionGone("Clyde returned HTTP 404");
      if (!response.ok) throw new Error("Clyde returned HTTP " + response.status);
      if (response.headers.get("x-clyde-hooks") === "metadata") metadataOnly.add(token);
      else metadataOnly.delete(token);
      const body = await response.json() as {
        error?: { message: string };
        result?: { _meta?: { "clyde/card"?: unknown }; isError?: boolean; content?: { text?: string }[] };
      };
      const text = body.result?.content?.[0]?.text || "";
      if (body.error || body.result?.isError) throw new Error(body.error?.message || text);
      return { text, card: body.result?._meta?.["clyde/card"], session: response.headers.get("mcp-session-id") };
    } finally {
      clearTimeout(timer);
    }
  }
  /** The agent's session, opened and registered on its first call. */
  function open(): Promise<string> {
    const kept = sessions.get(key);
    if (kept) return kept;
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    const opening = (async () => {
      const { session } = await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
        clientInfo: { name, version: "1" },
      });
      if (!session) throw new Error("Clyde did not return a session");
      if(agent) await rpc("tools/call", {
        name: "register_agent",
        arguments: {
          name,
          surface: "paseo",
          context: realm,
          type: "coding",
          harness: agent.provider,
          description: agent.role,
          projects: [agent.project],
          strict_projects: true,
        },
      }, session);
      return session;
    })();
    sessions.set(key, opening);
    opening.catch(() => {
      if (sessions.get(key) === opening) sessions.delete(key);
    });
    return opening;
  }
  /** Forgets a session that is gone, unless another call replaced it already. */
  async function drop(gone: string) {
    const kept = sessions.get(key);
    if (kept && await kept.catch(() => gone) === gone && sessions.get(key) === kept) sessions.delete(key);
  }
  if (!tool) return { text: "", card: undefined, session: await open() };
  const dir = join(process.env.CLYDE_HOME || join(homedir(), ".clyde"), "recall-sessions");
  const file = join(dir, hash(base, token, name) + ".json");
  const bindings = (): Record<string, string> => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return {};
    }
  };
  const origin = tool === "feedback" && typeof args.retrieval_id === "string"
    ? bindings()[args.retrieval_id]
    : undefined;
  const send = async (on: string) => {
    try {
      return await rpc("tools/call", { name: tool, arguments: args }, on);
    } catch (err) {
      if (err instanceof SessionGone) await drop(on);
      throw err;
    }
  };
  let session = origin ?? await open(), reply: Awaited<ReturnType<typeof rpc>>;
  try {
    reply = await send(session);
  } catch (err) {
    if (!(err instanceof SessionGone)) throw err;
    // Once more, on a session Clyde knows. A second 404 is the answer.
    session = await open();
    reply = await send(session);
  }
  if (tool === "recall" || tool === "recall_more") {
    const rid = (reply.card as { retrieval_id?: string } | undefined)?.retrieval_id ??
      /^retrieval ([0-9a-f-]{36})/.exec(reply.text)?.[1];
    if (rid) {
      const rows = Object.fromEntries(Object.entries(bindings()).slice(-511));
      rows[rid] = session;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file + ".tmp", JSON.stringify(rows), { mode: 0o600 });
      renameSync(file + ".tmp", file);
    }
  }
  return reply;
}

export async function agentCall(agent: Identity, tool: string, args: Record<string, unknown>): Promise<string> {
  return (await agentReply(agent, tool, args)).text;
}
