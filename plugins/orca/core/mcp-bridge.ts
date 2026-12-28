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
import { type Orca, orcaCli, RUNTIME } from "./cli.ts";
import { type Home, installScripts, openHome, writeWhole } from "./home.ts";

const RAW_SUPABASE = "https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory";
const SLOT_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const DEFAULT_TIMEOUT_MS = 65_000;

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

export function hasLocalClydeConfig(configDir: string = process.env.CLYDE_CONFIG_DIR || join(homedir(), ".config/memory")): boolean {
  try {
    return readFileSync(join(configDir, "token"), "utf8").trim().length > 0;
  } catch {
    return false;
  }
}

export function readClydeConfig(configDir: string = process.env.CLYDE_CONFIG_DIR || join(homedir(), ".config/memory")): { url: URL; token: string } {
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
  return { url: normalizeMcpUrl(rawUrl), token };
}

type RpcMsg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: unknown };

export type BridgeOptions = {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  slot?: string;
  configDir?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

/** Runs a newline-delimited JSON-RPC 2.0 stdio <-> Clyde Streamable HTTP MCP bridge.
 * Serializes `initialize` calls with an epoch guard (so concurrent/late initialize never clobbers a newer session),
 * clears stale Mcp-Session-Id on re-initialize, handles HTTP 202 empty notification replies,
 * synthesizes JSON-RPC errors on failures, and drains on stdin EOF. */
export function createBridge(opts: BridgeOptions): { done: Promise<void> } {
  const slot = normalizeSlot(opts.slot ?? "");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = opts.fetchImpl ?? fetch;

  let sessionId: string | null = null;
  let initEpoch = 0;
  let initInFlight: Promise<void> = Promise.resolve();
  const inFlight = new Set<Promise<void>>();

  const writeLine = (payload: unknown) => {
    opts.output.write(`${JSON.stringify(payload)}\n`);
  };

  const rpcError = (id: RpcMsg["id"], code: number, message: string) => {
    if (id === undefined) return;
    writeLine({ jsonrpc: "2.0", id, error: { code, message } });
  };

  async function forward(msg: RpcMsg, isInit: boolean, prevInit: Promise<void>, myEpoch: number): Promise<void> {
    await prevInit;
    let cfg: { url: URL; token: string };
    try {
      cfg = readClydeConfig(opts.configDir);
    } catch (e) {
      rpcError(msg.id, -32603, (e as Error).message);
      return;
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
      accept: "application/json",
    };
    if (!isInit && sessionId) headers["mcp-session-id"] = sessionId;
    if (slot) headers["x-clyde-slot"] = slot;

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
      rpcError(msg.id, -32603, `Clyde did not answer: ${(e as Error).message}`);
      return;
    }

    const minted = response.headers.get("mcp-session-id");
    if (minted && myEpoch === initEpoch) sessionId = minted;

    if (response.status === 202) {
      // Notifications receive HTTP 202 with an empty body; emit nothing on stdout.
      await response.arrayBuffer().catch(() => {});
      return;
    }

    const rawText = await response.text().catch(() => "");
    if (!response.ok) {
      let detail = `Clyde answered HTTP ${response.status}.`;
      try {
        const parsed = JSON.parse(rawText) as { error?: { message?: string } | string };
        if (typeof parsed?.error === "string" && parsed.error) detail = parsed.error;
        else if (parsed?.error && typeof parsed.error === "object" && parsed.error.message) detail = parsed.error.message;
      } catch {
        // Keep status-only error; never dump raw server/auth headers.
      }
      rpcError(msg.id, -32603, detail);
      return;
    }

    if (!rawText.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      rpcError(msg.id, -32603, "Clyde returned an unreadable response.");
      return;
    }
    if (msg.id !== undefined || Array.isArray(parsed)) {
      writeLine(parsed);
    }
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

      const isInit = msg.method === "initialize";
      const prevInit = initInFlight;
      if (isInit) {
        initEpoch++;
        sessionId = null;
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

/** True only when the bot already has a working bot-owned Clyde connection: either our slotted `clyde-mcp --slot <slot>`
 * bridge or an active signed-in remote Clyde MCP tool. Ignores host-inherited, disabled, broken, or needs-signin entries. */
function hasActiveClydeTool(toolsResult: any, slot: string): boolean {
  const problems = toolsResult?.problems && typeof toolsResult.problems === "object" ? toolsResult.problems : {};
  for (const item of ownToolEntries(toolsResult)) {
    if (!item || typeof item !== "object") continue;
    if (item.enabled === false || item.disabled === true) continue;
    const name = String(item.name ?? item.id ?? "").trim();
    if (name && problems[name]) continue;
    if (item.signIn && item.signIn.state && item.signIn.state !== "signed-in") continue;
    const target = [item.command, item.detail, item.url, item.endpoint]
      .find((v) => typeof v === "string" && v.trim().length > 0)?.trim() ?? "";
    if (target.includes("clyde-mcp") && target.includes(`--slot ${slot}`)) return true;
    if (/^https:\/\/(?:www\.)?heyclyde\.me\/mcp(?:\/|$)/i.test(target) && item.signIn?.state === "signed-in") return true;
  }
  return false;
}

/** Attaches the shared Clyde stdio bridge to an Orca bot with its own pinned `--slot` and no extra sign-in or copied secrets.
 * Keeps `hostMcpServers: false` so the bot gets Clyde alone and none of the owner's other MCP servers. */
export async function connectBotClyde(
  orca: Orca,
  home: Home,
  botName: string,
  runtime: string = RUNTIME,
  botsRoot: string = join(homedir(), ".orca/bots"),
  pluginDir: string = dirname(import.meta.dirname),
): Promise<{ attached: boolean; alreadyConnected: boolean; slot: string; wrapper: string }> {
  const folder = findBotFolder(botName, botsRoot);
  const slot = detectBotSlot(folder, botsRoot);
  if (!slot) throw new Error(`Could not derive a Clyde bot slot for ${botName} (${folder}).`);

  const wrapper = installBridge(home, runtime, pluginDir);
  const existing = await orca(["bot", "tools", "--bot", botName]);
  if (!existing.ok) throw new Error(`orca bot tools: ${existing.error}`);
  if (hasActiveClydeTool(existing.result, slot)) {
    return { attached: false, alreadyConnected: true, slot, wrapper };
  }

  const command = `${quoteCommandArg(wrapper)} --slot ${slot}`;
  const added = await orca(["bot", "tools", "add", command, "--name", "clyde", "--bot", botName]);
  if (!added.ok) throw new Error(`orca bot tools add: ${added.error}`);
  return { attached: true, alreadyConnected: false, slot, wrapper };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const connectIdx = argv.indexOf("--connect");
  if (connectIdx >= 0 && argv[connectIdx + 1]) {
    const res = await connectBotClyde(orcaCli, openHome(), argv[connectIdx + 1]);
    console.log(JSON.stringify(res));
  } else {
    const slot = resolveSlotFromArgs(argv);
    const { done } = createBridge({ input: process.stdin, output: process.stdout, slot });
    await done;
  }
}
