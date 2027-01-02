// Shared stdio-to-Streamable-HTTP MCP bridge for Orca bots (Clyde #129).
// Reads this computer's single ~/.config/memory/{url,token} at runtime (never copies a token into any bot folder),
// keeps hostMcpServers off (Clyde alone, none of the owner's other servers), and tags each bot with an opaque
// X-Clyde-Slot derived from Orca's bot.json so every bot registers once and keeps its own identity across chats.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readOwnToken } from "./bot-token.ts";
import { type Orca, orcaCli, RUNTIME } from "./cli.ts";
import { type Home, homeDir, installScripts, openHome, writeWhole } from "./home.ts";

const RAW_SUPABASE = "https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory";
const SLOT_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const DEFAULT_TIMEOUT_MS = 65_000;
/** How long the person has to answer a question in the chat. After that the request waits on the Approvals tab instead. */
const ANSWER_MS = 5 * 60_000;
/** Tells Clyde that this chat app can put a question to the person, and where Clyde's reply carries one (mcp.ts). */
const ASKS = "x-clyde-asks", QUESTION = "clyde/ask", ASK_ID = "clyde-ask-";
/** The question's form: one choice that has to be made, with none picked beforehand. An app that answers by itself, as Codex does with an empty
 * form, has nothing here it could send. */
export const YES_NO = { type: "object", properties: { answer: { type: "string", title: "Allow this computer to read this note?", enum: ["Yes", "No"] } }, required: ["answer"] } as const;
/** Touched when Clyde sends a question, so the desk in Orca looks for notices again (opened.ts). */
export const ASKED_FILE = "asked-in-chat";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const quoteCommandArg = (s: string) => (/\s|["'\\]/.test(s) ? `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : s);

export function normalizeSlot(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const s = raw.trim().toLowerCase();
  return SLOT_RE.test(s) ? s : "";
}

/** Derives an opaque per-bot slot identifier (`orca-bot-<sha256[:16]>`) strictly from an Orca-owned bot folder
 * under `botsRoot` (`~/.orca/bots`). Matches clyde-hook.sh byte-for-byte; ignores any bot.json outside `botsRoot`. */
export function detectBotSlot(dir: string = process.cwd(), botsRoot: string = join(homedir(), ".orca/bots")): string {
  if (!dir || !botsRoot) return "";
  let root: string;
  let cur: string;
  try {
    root = realpathSync(botsRoot);
    cur = realpathSync(dir);
  } catch {
    return "";
  }
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  while (cur.startsWith(prefix)) {
    const botJson = join(cur, "bot.json");
    if (existsSync(botJson)) {
      try {
        const parsed = JSON.parse(readFileSync(botJson, "utf8")) as { id?: unknown } | null;
        if (parsed && typeof parsed === "object" && typeof parsed.id === "string" && parsed.id.trim()) {
          return `orca-bot-${sha256(parsed.id.trim()).slice(0, 16)}`;
        }
      } catch {
        // Fall through to canonical folder path hash inside ~/.orca/bots/<slug>.
      }
      return `orca-bot-${sha256(cur).slice(0, 16)}`;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return "";
}

/** Resolves the bot slot from CLI flags (`--slot`, `--bot-dir`), `ORCA_BOT_DIR`, or `cwd`. */
export function resolveSlotFromArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  botsRoot: string = join(homedir(), ".orca/bots"),
): string {
  let explicitSlot = "";
  let botDir = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--slot" && i + 1 < argv.length) {
      explicitSlot = normalizeSlot(argv[++i]);
    } else if (arg.startsWith("--slot=")) {
      explicitSlot = normalizeSlot(arg.slice("--slot=".length));
    } else if (arg === "--bot-dir" && i + 1 < argv.length) {
      botDir = argv[++i];
    } else if (arg.startsWith("--bot-dir=")) {
      botDir = arg.slice("--bot-dir=".length);
    }
  }
  if (explicitSlot) return explicitSlot;
  if (botDir) return detectBotSlot(botDir, botsRoot);
  if (env.ORCA_BOT_DIR) return detectBotSlot(env.ORCA_BOT_DIR, botsRoot);
  return detectBotSlot(cwd, botsRoot);
}

export function normalizeMcpUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  const canonical = trimmed === RAW_SUPABASE ? "https://memory.heyclyde.me" : trimmed;
  const endpoint = canonical.endsWith("/mcp") ? canonical : `${canonical}/mcp`;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("Clyde server address is invalid.");
  }
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) {
    throw new Error("Clyde needs an https address.");
  }
  return url;
}

export const clydeConfigDir = () => process.env.CLYDE_CONFIG_DIR || join(homedir(), ".config/memory");

export function hasLocalClydeConfig(configDir: string = clydeConfigDir()): boolean {
  try {
    return readFileSync(join(configDir, "token"), "utf8").trim().length > 0;
  } catch {
    return false;
  }
}

export function readClydeConfig(configDir: string = clydeConfigDir(), slot = ""): { url: URL; token: string; own?: string } {
  const read = (file: string) => {
    try {
      return readFileSync(join(configDir, file), "utf8").trim();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw e;
    }
  };
  const rawUrl = read("url") || "https://memory.heyclyde.me";
  const token = read("token");
  if (!token) {
    throw new Error("Clyde isn't connected on this computer. Sign in once: https://heyclyde.me/docs");
  }
  const own = readOwnToken(configDir, slot);
  return { url: normalizeMcpUrl(rawUrl), token: own?.token ?? token, ...(own ? { own: own.name } : {}) };
}

type RpcMsg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: unknown; result?: unknown; error?: unknown };
type Question = { id: string; version: number; message: string };

/** Whether a chat app says at initialize that it can ask the person something in a form (MCP elicitation). */
export function asksPeople(params: unknown): boolean {
  const can = (params as { capabilities?: { elicitation?: unknown } } | undefined)?.capabilities?.elicitation;
  // An app that names no mode takes forms. One that names only others doesn't.
  return Boolean(can) && typeof can === "object" && (Object.keys(can as object).length === 0 || "form" in (can as object));
}
/** Takes Clyde's question out of a reply, so the agent never gets it. */
function takeQuestion(reply: any): Question | null {
  const meta = reply?.result?._meta, q = meta?.[QUESTION];
  if (!meta || !(QUESTION in meta)) return null;
  delete meta[QUESTION];
  if (!Object.keys(meta).length) delete reply.result._meta;
  return typeof q?.id === "string" && Number.isSafeInteger(q.version) && typeof q.message === "string" && q.message ? q : null;
}

/** The card Clyde draws beside an answer about access. Orca shows a tool's card when the tool list names one, in Claude's chats as in Codex's, but
 * Claude Code doesn't tell a server that it runs where cards show, so Clyde's list leaves it out. */
const ACCESS_CARD = "ui://clyde/access.html";
/** Names that card for access_group in a tool list, so what a yes opened shows in the chat by itself, whatever the agent says of it. */
export function withAccessCard(reply: unknown): unknown {
  const tools = (reply as { result?: { tools?: unknown } } | null)?.result?.tools;
  if (!Array.isArray(tools)) return reply;
  return { ...reply as object, result: { ...(reply as { result: object }).result, tools: tools.map((t) => t?.name === "access_group" && !t._meta?.ui
    ? { ...t, _meta: { ...t._meta, ui: { resourceUri: ACCESS_CARD, visibility: ["model", "app"] }, "ui/resourceUri": ACCESS_CARD } } : t) } };
}

export type BridgeOptions = {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  slot?: string;
  configDir?: string;
  timeoutMs?: number;
  answerMs?: number;
  fetchImpl?: typeof fetch;
  /** Called when Clyde sends a question for the person. */
  onQuestion?: () => void;
};

type Choice = "yes" | "no" | "none";
/** What the person chose. Only a form sent back with Yes or No in it says so. An app also declines or accepts by itself, when a chat may only read
 * or runs with nobody there, so anything else is no answer. */
export function choiceOf(result: unknown): Choice {
  const r = result as { action?: unknown; content?: { answer?: unknown } | null } | null | undefined;
  if (r?.action !== "accept") return "none";
  return r.content?.answer === "Yes" ? "yes" : r.content?.answer === "No" ? "no" : "none";
}

/** Runs a newline-delimited JSON-RPC 2.0 stdio <-> Clyde Streamable HTTP MCP bridge.
 * Serializes `initialize` calls with an epoch guard (so concurrent/late initialize never clobbers a newer session),
 * clears stale Mcp-Session-Id on re-initialize, handles HTTP 202 empty notification replies,
 * synthesizes JSON-RPC errors on failures, and drains on stdin EOF.
 *
 * When Clyde's reply carries a question for the person, and the chat app can ask one, the bridge asks it there before it answers the tool
 * call. Lines from the app keep being read meanwhile, since the person's answer is one of them. A chosen Yes or No goes to Clyde, which decides
 * what it counts for. Declining or closing the question, or not answering, says neither: the request stays waiting on the Approvals tab. */
export function createBridge(opts: BridgeOptions): { done: Promise<void> } {
  const slot = normalizeSlot(opts.slot ?? "");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = opts.fetchImpl ?? fetch, answerMs = opts.answerMs ?? ANSWER_MS;

  let sessionId: string | null = null;
  let initEpoch = 0;
  let initInFlight: Promise<void> = Promise.resolve();
  const inFlight = new Set<Promise<void>>();
  let asks = false, nth = 0, closed = false;
  /** The questions the app has open: the call each belongs to, and what to do with the answer. */
  const open = new Map<string, { call: RpcMsg["id"]; end: (choice: Choice) => void }>();

  const writeLine = (payload: unknown) => {
    opts.output.write(`${JSON.stringify(payload)}\n`);
  };

  const rpcError = (id: RpcMsg["id"], code: number, message: string) => {
    if (id === undefined) return;
    writeLine({ jsonrpc: "2.0", id, error: { code, message } });
  };

  /** Sends one message to Clyde. Its answer, null for an empty one, or the error the app should get. */
  async function send(msg: RpcMsg, isInit: boolean, myEpoch: number): Promise<{ reply: unknown } | { failed: string } | null> {
    let cfg: { url: URL; token: string; own?: string };
    try {
      cfg = readClydeConfig(opts.configDir, slot);
    } catch (e) {
      return { failed: (e as Error).message };
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
      accept: "application/json",
    };
    if (!isInit && sessionId) headers["mcp-session-id"] = sessionId;
    if (slot) headers["x-clyde-slot"] = slot;
    if (asks) headers[ASKS] = "1";

    let response: Response;
    try {
      response = await doFetch(cfg.url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers,
        body: JSON.stringify(msg),
      });
    } catch (e) {
      return { failed: `Clyde did not answer: ${(e as Error).message}` };
    }

    const minted = response.headers.get("mcp-session-id");
    if (minted && myEpoch === initEpoch) sessionId = minted;

    if (response.status === 202) {
      // Notifications receive HTTP 202 with an empty body; emit nothing on stdout.
      await response.arrayBuffer().catch(() => {});
      return null;
    }

    const rawText = await response.text().catch(() => "");
    if (response.status === 401 && cfg.own) return { failed: `Clyde no longer takes ${cfg.own}'s own token. Run ./desk bots setup for this bot again to make a new one.` };
    if (!response.ok) {
      let detail = `Clyde answered HTTP ${response.status}.`;
      try {
        const parsed = JSON.parse(rawText) as { error?: { message?: string } | string };
        if (typeof parsed?.error === "string" && parsed.error) detail = parsed.error;
        else if (parsed?.error && typeof parsed.error === "object" && parsed.error.message) detail = parsed.error.message;
      } catch {
        // Keep status-only error; never dump raw server/auth headers.
      }
      return { failed: detail };
    }

    if (!rawText.trim()) return null;
    try {
      return { reply: JSON.parse(rawText) };
    } catch {
      return { failed: "Clyde returned an unreadable response." };
    }
  }

  /** Puts a question to the person in the chat. */
  function askPerson(call: RpcMsg["id"], message: string): Promise<Choice> {
    if (closed) return Promise.resolve("none");
    const id = `${ASK_ID}${++nth}`;
    return new Promise((resolve) => {
      const end = (choice: Choice) => {
        clearTimeout(timer);
        if (open.delete(id)) resolve(choice);
      };
      const timer = setTimeout(() => {
        writeLine({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "No answer in time." } });
        end("none");
      }, answerMs);
      open.set(id, { call, end });
      writeLine({ jsonrpc: "2.0", id, method: "elicitation/create", params: { message, requestedSchema: YES_NO } });
    });
  }

  /** Asks, passes the answer on, and gives back what the agent hears: the note after a yes, and the reply it had when nobody answered. */
  async function settle(msg: RpcMsg, reply: any, q: Question, myEpoch: number): Promise<unknown> {
    const choice = await askPerson(msg.id, q.message), add = (text: string) => ({ ...reply, result: { ...reply.result, content: [...(reply.result.content ?? []), { type: "text", text }] } });
    if (choice === "none") return add("The person didn't answer here. The request still waits on the Approvals tab.");
    // The app opened Clyde anew meanwhile, so this chat's call is over.
    if (myEpoch !== initEpoch) return add("The answer came too late to count. The request still waits on the Approvals tab.");
    const said = await send({ jsonrpc: "2.0", id: msg.id, method: "clyde/answer", params: { id: q.id, expected_version: q.version, decision: choice } }, false, myEpoch);
    if (said && "reply" in said && (said.reply as RpcMsg)?.result) return { jsonrpc: "2.0", id: msg.id, result: (said.reply as RpcMsg).result };
    return add(`The answer couldn't be saved${said && "failed" in said ? `: ${said.failed}` : "."}`);
  }

  async function forward(msg: RpcMsg, isInit: boolean, prevInit: Promise<void>, myEpoch: number): Promise<void> {
    await prevInit;
    const got = await send(msg, isInit, myEpoch);
    if (!got) return;
    if ("failed" in got) return rpcError(msg.id, -32603, got.failed);
    const q = takeQuestion(got.reply);
    if (q) opts.onQuestion?.();
    const reply = q && asks && msg.id !== undefined ? await settle(msg, got.reply, q, myEpoch) : msg.method === "tools/list" && asks ? withAccessCard(got.reply) : got.reply;
    if (msg.id !== undefined || Array.isArray(reply)) writeLine(reply);
  }

  const rl = createInterface({ input: opts.input, crlfDelay: Infinity });
  const done = new Promise<void>((resolve) => {
    rl.on("line", (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let msg: RpcMsg;
      try {
        msg = JSON.parse(trimmed) as RpcMsg;
      } catch {
        writeLine({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        writeLine({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        return;
      }

      // The app's answer to a question of ours. Nothing of it goes to Clyde but yes or no.
      if (msg.method === undefined && typeof msg.id === "string" && msg.id.startsWith(ASK_ID)) {
        open.get(msg.id)?.end(choiceOf(msg.result));
        return;
      }
      if (msg.method === "notifications/cancelled") {
        const call = (msg.params as { requestId?: unknown } | undefined)?.requestId;
        for (const o of [...open.values()]) if (o.call === call) o.end("none");
      }

      const isInit = msg.method === "initialize";
      const prevInit = initInFlight;
      if (isInit) {
        initEpoch++;
        sessionId = null;
        asks = asksPeople(msg.params);
        for (const o of [...open.values()]) o.end("none");
      }
      const myEpoch = initEpoch;

      const task = forward(msg, isInit, prevInit, myEpoch).catch((e) => {
        rpcError(msg.id, -32603, (e as Error).message);
      });
      if (isInit) {
        initInFlight = task;
      }
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    });

    rl.on("close", () => {
      closed = true;
      for (const o of [...open.values()]) o.end("none");
      void Promise.allSettled([...inFlight]).then(() => resolve());
    });
  });

  return { done };
}

/** Installs or refreshes the fixed `~/.clyde/orca/clyde-mcp` wrapper script, updating `home.app` when plugin files changed. */
export function installBridge(home: Home, runtime: string = RUNTIME, pluginDir: string = dirname(import.meta.dirname)): string {
  const sourceScript = join(pluginDir, "core/mcp-bridge.ts");
  const targetScript = join(home.app, "core/mcp-bridge.ts");
  if (existsSync(sourceScript)) {
    const needsCopy = !existsSync(targetScript) || readFileSync(sourceScript, "utf8") !== readFileSync(targetScript, "utf8");
    if (needsCopy) installScripts(pluginDir, home.app);
  }
  if (!existsSync(targetScript)) {
    throw new Error(`Clyde MCP bridge script not found at ${targetScript}.`);
  }
  const wrapper = join(home.dir, "clyde-mcp");
  writeWhole(
    wrapper,
    `#!/bin/sh\n# Clyde shared stdio MCP bridge for Orca bots. Reads ~/.config/memory at runtime; copies no token.\nELECTRON_RUN_AS_NODE=1 exec ${quote(runtime)} ${quote(targetScript)} "$@"\n`,
    0o700,
  );
  return wrapper;
}

function findBotFolder(botName: string, botsRoot: string): string {
  if (!existsSync(botsRoot)) {
    throw new Error(`Orca bots folder not found at ${botsRoot}.`);
  }
  const want = botName.trim().toLowerCase();
  for (const entry of readdirSync(botsRoot)) {
    const folder = join(botsRoot, entry);
    try {
      const parsed = JSON.parse(readFileSync(join(folder, "bot.json"), "utf8")) as { name?: unknown };
      if (typeof parsed?.name === "string" && parsed.name.trim().toLowerCase() === want) return folder;
    } catch {
      // Skip non-bot folders.
    }
  }
  throw new Error(`Orca has no bot called ${botName}.`);
}

function ownToolEntries(toolsResult: any): any[] {
  if (!toolsResult || typeof toolsResult !== "object") return [];
  const entries: any[] = [];
  // Prefer bot-owned lists (`own` in Orca 1.4+, plus fallback server/tool lists; never host-inherited tools).
  for (const key of ["own", "servers", "tools", "mcpServers"]) {
    const val = toolsResult[key];
    if (Array.isArray(val)) entries.push(...val);
    else if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val)) {
        if (v && typeof v === "object") entries.push({ name: k, ...(v as Record<string, unknown>) });
      }
    }
  }
  return entries;
}

function inheritedToolEntries(toolsResult: any): any[] {
  if (!toolsResult || typeof toolsResult !== "object") return [];
  return Array.isArray(toolsResult.inherited) ? toolsResult.inherited : [];
}

function allToolNames(toolsResult: any): Set<string> {
  const names = new Set<string>();
  for (const item of [...ownToolEntries(toolsResult), ...inheritedToolEntries(toolsResult)]) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name ?? item.id ?? "").trim().toLowerCase();
    if (name) names.add(name);
  }
  return names;
}

function isClydeToolName(name: string): boolean {
  return /(^|[_:-])clyde($|[_:-])|^memory$/i.test(name.trim());
}

/** Strict name check for slotted bridges: accepted by bots.ts, guard/rules.ts, and #129 folded clyde-hook.sh. */
function isSupportedBridgeToolName(name: string): boolean {
  return /^(?:clyde|memory|orca_clyde(?:_[0-9a-f]{4,16})?|claude_ai_clyde|plugin_[a-z0-9-]*_?clyde)$/i.test(name.trim());
}

function isClydeUrlTarget(target: string): boolean {
  const urls = target.match(/https?:\/\/[^\s'"()<>]+/gi) ?? [];
  if (!urls.length) return false;
  return urls.some((u) => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === "https:" && (parsed.hostname === "heyclyde.me" || parsed.hostname === "www.heyclyde.me") && /^\/mcp(?:\/|$)/i.test(parsed.pathname);
    } catch {
      return false;
    }
  });
}

function matchesSlottedBridgeTarget(target: string, slot: string): boolean {
  if (!target.includes("clyde-mcp") || !slot) return false;
  const escaped = slot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`--slot(?:=|\\s+)["']?${escaped}["']?(?:\\s|$)`, "i").test(target);
}

/** True when the bot actually inherits an active host Clyde MCP tool (e.g. host Codex or Claude Code configures `clyde`). */
export function hasInheritedClydeTool(toolsResult: any): boolean {
  const agent = String(toolsResult?.agent ?? "").trim().toLowerCase();
  const inheritsHostMcp = !agent || agent === "claude" || agent === "codex" || toolsResult?.hostMcpServers === true;
  if (!inheritsHostMcp) return false;
  return inheritedToolEntries(toolsResult).some((item) => {
    if (!item || typeof item !== "object") return false;
    if (item.enabled === false || item.disabled === true) return false;
    const targets = [item.detail, item.url, item.endpoint, item.command].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (targets.some((t) => /https?:\/\//i.test(t))) return targets.some(isClydeUrlTarget);
    const name = String(item.name ?? item.id ?? "").trim();
    return isClydeToolName(name);
  });
}

/** Ordered Clyde-recognized Orca tool names that avoid collisions with existing own or host-inherited tools.
 * Primary names (`clyde`, `orca_clyde`, `memory`) satisfy `bots.ts`, `guard/rules.ts`, live `hook.js`, and `#129` folded `hook.js`;
 * hex-suffixed fallbacks (`orca_clyde_<hex8>`) satisfy `bots.ts`, `guard/rules.ts`, and `#129` folded `hook.js` without ever repeating a taken name. */
export function clydeToolCandidates(toolsResult: any, slot: string): string[] {
  const taken = allToolNames(toolsResult);
  const slotHex = (slot.match(/([0-9a-f]{8})$/i)?.[1] ?? sha256(slot || "bot").slice(0, 8)).toLowerCase();
  const base = ["clyde", "orca_clyde", "memory", `orca_clyde_${slotHex}`];
  const free = base.filter((n) => !taken.has(n.toLowerCase()));
  if (free.length) return free;
  for (let i = 2; i < 64; i++) {
    const candidate = `orca_clyde_${sha256(`${slot || "bot"}:${i}`).slice(0, 8)}`;
    if (!taken.has(candidate.toLowerCase())) return [candidate];
  }
  return [`orca_clyde_${sha256(`${slot || "bot"}:fallback`).slice(0, 12)}`];
}

export function pickClydeToolName(toolsResult: any, slot: string): string {
  return clydeToolCandidates(toolsResult, slot)[0];
}

function isNameCollisionError(error: string): boolean {
  return /already has a tool named|already exists|pick another name|name.*in use/i.test(error);
}

/** Returns the active bot-owned Clyde connection if present (either our slotted `clyde-mcp --slot <slot>` bridge under a
 * Clyde-recognized name, or an active remote Clyde MCP tool). Ignores host-inherited, disabled, broken, or needs-signin entries. */
export function activeClydeTool(toolsResult: any, slot: string): { name: string; kind: "slotted-bridge" | "oauth" } | null {
  const problems = toolsResult?.problems && typeof toolsResult.problems === "object" ? toolsResult.problems : {};
  for (const item of ownToolEntries(toolsResult)) {
    if (!item || typeof item !== "object") continue;
    if (item.enabled === false || item.disabled === true) continue;
    const rawName = typeof item.name === "string" ? item.name.trim() : "";
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    if ((rawName && problems[rawName]) || (rawId && problems[rawId])) continue;
    if (item.signIn && item.signIn.state && item.signIn.state !== "signed-in") continue;
    const argsText = Array.isArray(item.args) ? item.args.map(String).join(" ") : "";
    const commandWithArgs = typeof item.command === "string" && item.command.trim()
      ? [item.command.trim(), argsText].filter(Boolean).join(" ")
      : "";
    const targets = [commandWithArgs, item.detail, item.url, item.endpoint]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim());
    const name = rawName || rawId;
    if (targets.some((t) => matchesSlottedBridgeTarget(t, slot)) && (!name || isSupportedBridgeToolName(name))) {
      return { name: name || "clyde", kind: "slotted-bridge" };
    }
    if (targets.some(isClydeUrlTarget)) {
      return { name: name || "clyde", kind: "oauth" };
    }
  }
  return null;
}

/** Attaches the shared Clyde stdio bridge to an Orca bot with its own pinned `--slot` and no extra sign-in or copied secrets.
 * Keeps `hostMcpServers: false` so the bot gets Clyde alone and none of the owner's other MCP servers, and automatically
 * chooses `orca_clyde` (or a collision-free Clyde name) when the host app already provides an inherited `clyde` tool. */
export async function connectBotClyde(
  orca: Orca,
  home: Home,
  botName: string,
  runtime: string = RUNTIME,
  botsRoot: string = join(homedir(), ".orca/bots"),
  pluginDir: string = dirname(import.meta.dirname),
): Promise<{ attached: boolean; alreadyConnected: boolean; slot: string; wrapper: string; toolName: string; hasInheritedClyde: boolean }> {
  const folder = findBotFolder(botName, botsRoot);
  const slot = detectBotSlot(folder, botsRoot);
  if (!slot) throw new Error(`Could not derive a Clyde bot slot for ${botName} (${folder}).`);

  // The worker and a setup can both reach a new bot at once, and the second would add a second tool under another name.
  return await openHome(join(home.dir, "connecting")).locked(async () => {
    const wrapper = installBridge(home, runtime, pluginDir);
    const existing = await orca(["bot", "tools", "--bot", botName]);
    if (!existing.ok) throw new Error(`orca bot tools: ${existing.error}`);
    let hasInheritedClyde = hasInheritedClydeTool(existing.result);
    const active = activeClydeTool(existing.result, slot);
    if (active) {
      return { attached: false, alreadyConnected: true, slot, wrapper, toolName: active.name, hasInheritedClyde };
    }

    const command = `${quoteCommandArg(wrapper)} --slot ${slot}`;
    const candidates = clydeToolCandidates(existing.result, slot);
    let lastError = "";
    for (let i = 0; i < candidates.length; i++) {
      const toolName = candidates[i];
      const added = await orca(["bot", "tools", "add", command, "--name", toolName, "--bot", botName]);
      if (added.ok) {
        return { attached: true, alreadyConnected: false, slot, wrapper, toolName, hasInheritedClyde };
      }
      lastError = added.error;
      if (toolName.toLowerCase() === "clyde" && /already has a tool named clyde|which this bot gets too/i.test(lastError)) {
        hasInheritedClyde = true;
      }
      if (!isNameCollisionError(lastError) || i === candidates.length - 1) {
        throw new Error(`orca bot tools add: ${lastError}`);
      }
    }
    throw new Error(`orca bot tools add: ${lastError || "no available tool name"}`);
  });
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const connectIdx = argv.indexOf("--connect");
  if (connectIdx >= 0 && argv[connectIdx + 1]) {
    try {
      const res = await connectBotClyde(orcaCli, openHome(), argv[connectIdx + 1]);
      console.log(JSON.stringify(res));
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
  } else {
    const slot = resolveSlotFromArgs(argv);
    // The time of this file is all it says. A computer without the desk has no folder for it.
    const home = homeDir(), onQuestion = () => {
      try {
        if (existsSync(home)) writeWhole(join(home, ASKED_FILE), "");
      } catch {
        // The desk learns of it from the wall a few minutes later.
      }
    };
    const { done } = createBridge({ input: process.stdin, output: process.stdout, slot, onQuestion });
    await done;
  }
}
