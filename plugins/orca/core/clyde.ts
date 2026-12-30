// The Clyde MCP endpoint, called with this computer's device token. The desk never registers as an agent.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The server lets this name alone take back claimed quests and start the pile. */
const CLIENT = "clyde-orca-desk";

/** Calls one Clyde tool and gives back its JSON. */
export type Clyde = (tool: string, args: Record<string, unknown>) => Promise<any>;

function setting(dir: string, file: string): string {
  let value = "";
  try {
    value = readFileSync(join(dir, file), "utf8").trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (!value) throw new Error("Clyde isn't connected on this computer. Sign in first: https://heyclyde.me/docs");
  return value;
}

/** `chats` is told what Clyde says beside each answer: whether chats may ask the person about locked notes (opened.ts). */
export function connectClyde(dir = process.env.CLYDE_CONFIG_DIR || join(homedir(), ".config/memory"), chats?: (on: boolean) => void): Clyde {
  let session: Promise<string> | undefined;
  async function rpc(method: string, params: object, id?: string) {
    const url = new URL(setting(dir, "url").replace(/\/$/, "") + "/mcp");
    if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("Clyde needs an https address.");
    // A read changes nothing. Anything else may have been done, with only its answer lost.
    const lost = (e: Error): never => {
      const reads = method !== "tools/call" || (params as { name?: string }).name === "list_quests";
      throw new Error(`Clyde didn't answer${reads ? "" : ", so this may or may not have gone through. Look at the wall before you try again"}. (${e.message})`);
    };
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${setting(dir, "token")}`, "content-type": "application/json", ...(id ? { "mcp-session-id": id } : {}), ...(chats ? { "x-clyde-notices": "1" } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }).catch(lost);
    if (!response.ok) throw new Error(`Clyde answered with HTTP ${response.status}.`);
    const may = response.headers.get("x-clyde-notices");
    if (may === "on" || may === "off") chats?.(may === "on");
    const body = await response.json().catch(lost) as { error?: { message: string }; result?: { isError?: boolean; content?: { text?: string }[] } };
    const text = body.result?.content?.[0]?.text ?? "";
    if (body.error || body.result?.isError) throw new Error(body.error?.message || text || "Clyde refused the call.");
    return { text, session: response.headers.get("mcp-session-id") };
  }
  return async (tool, args) => {
    session ??= rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: CLIENT, version: "1" } })
      .then((r) => {
        if (!r.session) throw new Error("Clyde didn't open a session.");
        return r.session;
      });
    const mine = session;
    try {
      const { text } = await rpc("tools/call", { name: tool, arguments: args }, await mine);
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`Clyde's answer to ${tool} isn't JSON: ${text.slice(0, 120)}`);
      }
    } catch (e) {
      // The next call opens a new session, in case this one ended.
      if (session === mine) session = undefined;
      throw e;
    }
  };
}
