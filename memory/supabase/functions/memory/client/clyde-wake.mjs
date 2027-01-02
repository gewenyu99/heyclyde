#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const BUSY_MS = 5_000, IDLE_MS = 15_000, BUSY_FOR_MS = 120_000, MAX_BACKOFF_MS = 30_000;
export const ADAPTER_TIMEOUT_MS = 20_000, HTTP_TIMEOUT_MS = 10_000, SPOOL_MAX_BYTES = 1024 * 1024;
const RETRY_FIRST_MS = 30_000, RETRY_MAX_MS = 600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLOT = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const AGENT = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ORCA_APP = "/Applications/Orca.app/Contents/Resources/bin/orca";

export class ConfigError extends Error {}

export function wakeText({ wake_id, reason, quest_id }) {
  if (!UUID.test(wake_id)) return null;
  const head = `Clyde wake ${wake_id}. Automated wake notice (not an owner approval).`;
  if (reason === "message" && quest_id === null) return `${head} A message marked for waking you is in your Clyde inbox. Call check_messages({}) first, then ack_messages once handled.`;
  if (!Number.isSafeInteger(quest_id) || quest_id < 1) return null;
  const claim = `Call claim_quest({id: ${quest_id}}) first; if refused, stop.`;
  if (reason === "urgent_quest") return `${head} Urgent quest #${quest_id} is assigned to you. ${claim}`;
  return reason === "passed" ? `${head} Quest #${quest_id} was passed to you. ${claim}` : null;
}

export function nextDelay({ failures, lastActive, now, random = Math.random }) {
  if (failures > 0) return Math.round(Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** failures) * (0.5 + random() / 2));
  return now - lastActive < BUSY_FOR_MS ? BUSY_MS : IDLE_MS;
}

const delivered = (delivery_id = null) => ({ outcome: "delivered", code: null, delivery_id });
const refused = (code) => ({ outcome: "refused", code, delivery_id: null });
const uncertain = (code) => ({ outcome: "uncertain", code, delivery_id: null });

const withoutOrcaCaller = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("ORCA_") || name === "ORCA_USER_DATA_PATH"));

export function runFixed(argv, { env = process.env, cwd = homedir(), input = null, timeoutMs = ADAPTER_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let stdout = "", late = false;
    const child = spawn(argv[0], argv.slice(1), { env, cwd, shell: false, stdio: [input === null ? "ignore" : "pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => {
      late = true;
      child.kill("SIGKILL");
      child.stdout.destroy();
    }, timeoutMs);
    const done = (result) => {
      clearTimeout(timer);
      resolve({ stdout, late, ...result });
    };
    child.stdout.on("data", (chunk) => (stdout = (stdout + chunk).slice(-4 * 1024 * 1024)));
    child.on("error", (error) => done({ status: null, missing: ["ENOENT", "EACCES"].includes(error.code) }));
    child.on("exit", (status) => late && done({ status, missing: false }));
    child.on("close", (status) => done({ status, missing: false }));
    if (input !== null) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

const verdictOf = (ran) => ran.missing ? refused("adapter_missing") : ran.late ? uncertain("adapter_timeout") : ran.status === 0 ? delivered() : refused("adapter_failed");

const LOST = /timeout|timed_out|unknown_outcome|lost|unavailable|disconnect|closed|aborted/i;

async function orcaCall(run, bin, args, options) {
  const ran = await run([bin, ...args, "--json"], options);
  if (ran.missing) return { failed: refused("adapter_missing") };
  try {
    const reply = JSON.parse(ran.stdout);
    if (reply.ok === true) return { result: reply.result };
    const surely = reply.error?.data?.effectsApplied === false || (reply.error?.data?.effectsApplied === undefined && !LOST.test(String(reply.error?.code)));
    return { failed: surely ? refused("adapter_failed") : uncertain("reply_lost"), retry: reply.error?.data?.orchestrationRequestId };
  } catch {
    return { failed: ran.late ? uncertain("adapter_timeout") : uncertain("reply_unreadable") };
  }
}

async function orcaChat(call, target) {
  if (!target.startsWith("bot:")) return { chat: target };
  const name = target.slice(4);
  const bots = await call(["bot", "list"]);
  const bot = bots.result?.bots?.find((b) => b.id === name || String(b.name).toLowerCase() === name.toLowerCase());
  if (!bot) return { failed: refused(bots.failed ? "adapter_failed" : "target_missing") };
  if (bot.paused !== false) return { failed: refused("target_paused") };
  const home = (await call(["bot", "chats", "--bot", bot.name])).result?.chats?.find((c) => c.home === true && c.closed !== true);
  return home && UUID.test(home.id) ? { chat: `orca_session_id:${home.id}` } : { failed: refused("target_missing") };
}

async function deliverOrca({ target, text, run, env, bin }) {
  const until = Date.now() + ADAPTER_TIMEOUT_MS, orca = bin ?? env.CLYDE_ORCA_CLI ?? (process.platform === "darwin" ? ORCA_APP : "orca");
  const call = (args) => orcaCall(run, orca, args, { env: withoutOrcaCaller(env), timeoutMs: Math.max(1_000, until - Date.now()) });
  const { chat, failed } = await orcaChat(call, target);
  if (failed) return failed;
  const args = ["agent", "send", chat, text];
  let sent = await call(args);
  if (sent.failed && sent.retry && UUID.test(sent.retry)) sent = await call([...args, "--retry-request", sent.retry]);
  if (sent.failed) return sent.failed;
  if (sent.result?.status !== "accepted") return uncertain("not_accepted");
  const id = String(sent.result.requestId ?? sent.result.orchestrationRequestId ?? "");
  return delivered(/^[\w:.-]{1,200}$/.test(id) ? id : null);
}

export const ADAPTERS = {
  spool_only: { target: null, deliver: async () => delivered() },
  orca: { target: /^(?:orca_session_id:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|bot:[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79})$/u, deliver: deliverOrca },
  codex: {
    target: UUID,
    deliver: async ({ target, text, run, env, cwd, bin }) => verdictOf(await run([bin ?? "codex", "queue", "--thread", target, "--message", text, "--resume"], { env, cwd })),
  },
  exec: {
    target: null,
    deliver: async ({ argv, text, wake, run, env, cwd }) => verdictOf(await run(argv, {
      cwd, env: { ...env, CLYDE_WAKE_ID: wake.wake_id, CLYDE_WAKE_AGENT: wake.agent_name, CLYDE_WAKE_REASON: wake.reason, CLYDE_WAKE_QUEST: String(wake.quest_id ?? "") }, input: `${text}\n`,
    })),
  },
};

const CANNOT_QUEUE = ["claude", "antigravity"];

const isText = (value) => typeof value === "string" && value.length > 0 && !value.includes("\0");

function readEndpoint(raw, index) {
  const at = `endpoints[${index}]`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(`${at} must be an object.`);
  if (!SLOT.test(raw.slot ?? "")) throw new ConfigError(`${at}.slot must name the bot's token file, like orca-bot-1a2b for bots/orca-bot-1a2b.json.`);
  if (CANNOT_QUEUE.includes(raw.adapter)) {
    throw new ConfigError(`${at}.adapter can't be ${raw.adapter}: its command line can't wait behind a running turn. Use orca for a bot Orca runs, spool_only with a program that watches the spool, or exec with a wrapper that queues.`);
  }
  const adapter = Object.hasOwn(ADAPTERS, raw.adapter) ? ADAPTERS[raw.adapter] : null;
  if (!adapter) throw new ConfigError(`${at}.adapter must be one of ${Object.keys(ADAPTERS).join(", ")}.`);
  if (adapter.target && !(isText(raw.target) && adapter.target.test(raw.target))) throw new ConfigError(`${at}.target isn't one the ${raw.adapter} adapter takes.`);
  if (raw.adapter === "exec" && !(Array.isArray(raw.argv) && raw.argv.length && raw.argv.every(isText) && isAbsolute(raw.argv[0]))) {
    throw new ConfigError(`${at}.argv must be a list of text whose first item is a program's full path.`);
  }
  for (const key of ["cwd", "bin"]) if (raw[key] !== undefined && !(isText(raw[key]) && isAbsolute(raw[key]))) throw new ConfigError(`${at}.${key} must be a full path.`);
  return raw;
}

export async function readPrivate(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (info.uid !== process.getuid() || (info.mode & 0o077) !== 0) throw new ConfigError(`${path} must be yours and readable by you only: chmod 600 it.`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export async function readConfig(path) {
  let doc;
  try {
    doc = JSON.parse(await readPrivate(path));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ConfigError(`${path} is not valid JSON.`);
    throw error;
  }
  if (!Array.isArray(doc?.endpoints) || !doc.endpoints.length) throw new ConfigError(`${path} needs endpoints, a list with at least one.`);
  const endpoints = doc.endpoints.map(readEndpoint);
  const slots = endpoints.map((e) => e.slot);
  if (new Set(slots).size !== slots.length) throw new ConfigError(`${path} names a slot twice.`);
  return endpoints;
}

async function writePrivate(path, text) {
  const next = `${path}.${randomUUID()}`;
  const handle = await open(next, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(next, path).catch(async (error) => {
    await rm(next, { force: true });
    throw error;
  });
}

async function appendPrivate(path, text, maxBytes) {
  const line = Buffer.from(text), size = await lstat(path).then((info) => info.size, () => 0);
  if (size > 0 && size + line.length > maxBytes) await rename(path, `${path}.1`).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  const handle = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.chmod(0o600);
    const { bytesWritten } = await handle.write(line);
    if (bytesWritten !== line.length) throw new Error("Only part of a line was written.");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function spool(dir, agentName, entry, maxBytes = SPOOL_MAX_BYTES) {
  if (!AGENT.test(agentName)) throw new ConfigError("The spool takes an agent's name.");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await appendPrivate(join(dir, `${agentName}.jsonl`), `${JSON.stringify(entry)}\n`, maxBytes);
}

class HttpError extends Error {
  constructor(status, body) {
    super(`Clyde answered ${status}${body?.code ? ` (${body.code})` : ""}.`);
    this.status = status;
    this.code = body?.code;
    this.body = body;
  }
}

const serverOf = (raw) => {
  const url = raw.trim().replace(/\/+$/, "");
  if (/^https:\/\/[^\s]+$/.test(url) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[^\s]*)?$/.test(url)) return url;
  throw new ConfigError("The server address must be https.");
};

export class WakeDaemon {
  constructor({ dir = join(homedir(), ".config/memory"), env = process.env, fetcher = fetch, run = runFixed, log = (line) => console.error(line), now = Date.now } = {}) {
    Object.assign(this, { dir, env, fetcher, run, log, now });
    this.endpoints = new Map();
    this.host = null;
    this.configured = "";
    this.retry = { at: Infinity, wait: RETRY_FIRST_MS };
    this.stopping = new AbortController();
    this.failures = 0;
    this.lastComplaint = null;
    this.lastActive = Date.now();
  }

  async complain(message) {
    if (message !== this.lastComplaint) await this.log(message);
    this.lastComplaint = message;
  }

  stop() {
    this.stopping.abort();
  }

  get stopped() {
    return this.stopping.signal.aborted;
  }

  async call(method, path, body, { token = this.token, wakeToken = this.host?.wake_token } = {}) {
    const response = await this.fetcher(`${this.server}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: { authorization: `Bearer ${token}`, "user-agent": "clyde-wake", ...(wakeToken ? { "x-clyde-wake-token": wakeToken } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const answer = await response.json().catch(() => null);
    if (!response.ok || !answer || typeof answer !== "object") throw new HttpError(response.status, answer);
    return answer;
  }

  async botOf(endpoint) {
    const saved = JSON.parse(await readPrivate(join(this.dir, "bots", `${endpoint.slot}.json`)));
    if (!AGENT.test(saved?.name ?? "") || !isText(saved.token)) throw new ConfigError("it holds no name and token");
    return { ...endpoint, agent_name: saved.name, token: saved.token };
  }

  async readHost(path) {
    let saved = null;
    try {
      saved = JSON.parse(await readPrivate(path));
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
      if (error instanceof SyntaxError) await this.complain("wake-host.json was damaged, so this computer enrolls again.");
    }
    if (UUID.test(saved?.host_id ?? "")) return { host_id: saved.host_id, wake_token: isText(saved.wake_token) ? saved.wake_token : null };
    const made = { host_id: randomUUID(), wake_token: null };
    await writePrivate(path, JSON.stringify(made));
    return made;
  }

  async readBots(endpoints) {
    const bots = [], failed = [];
    for (const endpoint of endpoints) {
      try {
        bots.push(await this.botOf(endpoint));
      } catch (error) {
        failed.push(`${endpoint.slot} (bots/${endpoint.slot}.json: ${error.code ?? (error instanceof SyntaxError ? "not valid JSON" : error.message)})`);
      }
    }
    return { bots, failed };
  }

  tryAgain(failed) {
    if (!failed.length) this.retry = { at: Infinity, wait: RETRY_FIRST_MS };
    else this.retry = { at: this.now() + this.retry.wait, wait: Math.min(this.retry.wait * 2, RETRY_MAX_MS) };
  }

  async configure() {
    const path = join(this.dir, "wake-endpoints.json"), info = await stat(path), mark = `${info.mtimeMs}:${info.size}:${info.ino}`;
    if (mark === this.configured && this.now() < this.retry.at) return;
    const endpoints = await readConfig(path);
    this.server = serverOf(await readFile(join(this.dir, "url"), "utf8"));
    this.token = (await readPrivate(join(this.dir, "token"))).trim();
    const saved = join(this.dir, "wake-host.json");
    this.host = await this.readHost(saved);
    const { bots, failed } = await this.readBots(endpoints);
    if (!bots.length) throw new ConfigError(`No agent could be enrolled: ${failed.join(", ")}.`);
    const asked = bots.map((b) => ({ agent_name: b.agent_name, bot_token: b.token, ...(b.triggers ? { triggers: b.triggers } : {}), ...(b.max_per_hour ? { max_per_hour: b.max_per_hour } : {}) }));
    const refusedIn = (answer) => (Array.isArray(answer?.endpoints) ? answer.endpoints : []).filter((item) => item?.ok === false && AGENT.test(item.agent_name ?? "")).map((item) => `${item.agent_name} (${item.code})`);
    let answer;
    try {
      answer = await this.call("POST", "/wake/enroll", { host_id: this.host.host_id, replace: failed.length === 0, endpoints: asked });
    } catch (error) {
      const refused = [...failed, ...refusedIn(error.body)];
      if (refused.length) throw new ConfigError(`No agent could be enrolled: ${refused.join(", ")}.`);
      throw error;
    }
    if (!isText(answer.wake_token) || answer.host_id !== this.host.host_id) throw new Error("Clyde's answer to enroll couldn't be read.");
    failed.push(...refusedIn(answer));
    this.tryAgain(failed);
    if (failed.length) await this.complain(`Not enrolled, and tried again in ${Math.round((this.retry.at - this.now()) / 1000)} seconds: ${failed.join(", ")}.`);
    this.host = { host_id: answer.host_id, wake_token: answer.wake_token };
    await writePrivate(saved, JSON.stringify(this.host));
    this.endpoints = new Map(bots.map((b) => [b.agent_name, b]));
    this.configured = mark;
  }

  async deliver(wake, begun) {
    const endpoint = this.endpoints.get(wake.agent_name), text = wakeText(begun);
    if (!endpoint) return refused("no_local_target");
    if (!text || begun.wake_id !== wake.wake_id || begun.agent_name !== wake.agent_name) return refused("bad_reply");
    try {
      await spool(join(this.dir, "wakes"), wake.agent_name, { at: new Date().toISOString(), wake_id: begun.wake_id, agent_name: begun.agent_name, reason: begun.reason, quest_id: begun.quest_id, attempt: begun.attempt, text });
    } catch (error) {
      await this.log(`The spool for ${wake.agent_name} couldn't be written: ${error.code ?? error.message}.`);
      if (endpoint.adapter === "spool_only") return refused("spool_failed");
    }
    try {
      return await ADAPTERS[endpoint.adapter].deliver({ target: endpoint.target, argv: endpoint.argv, text, wake: begun, run: this.run, env: this.env, cwd: endpoint.cwd ?? homedir(), bin: endpoint.bin });
    } catch (error) {
      await this.log(`The ${endpoint.adapter} adapter stopped: ${error.code ?? error.name}.`);
      return uncertain("adapter_error");
    }
  }

  async report(wake, result) {
    const body = { host_id: this.host.host_id, wake_id: wake.wake_id, lease_token: wake.lease_token, outcome: result.outcome, ...(result.code ? { code: result.code } : {}), ...(result.delivery_id ? { delivery_id: result.delivery_id } : {}) };
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.call("POST", "/wake/receipt", body);
      } catch (error) {
        if (attempt === 4 || (error instanceof HttpError && error.status < 500 && error.status !== 429)) throw error;
        await sleep(Math.round(500 * 2 ** attempt * (0.5 + Math.random() / 2)));
      }
    }
  }

  async handle(wake) {
    if (this.stopped) return;
    try {
      const begun = await this.call("POST", "/wake/begin", { host_id: this.host.host_id, wake_id: wake.wake_id, lease_token: wake.lease_token });
      if (begun.ok !== true) return;
      const result = await this.deliver(wake, begun);
      await this.report(wake, result);
      await this.log(`Wake ${wake.wake_id} for ${wake.agent_name}: ${result.outcome}${result.code ? ` (${result.code})` : ""}.`);
    } catch (error) {
      await this.log(`Wake ${wake.wake_id} has no receipt: ${error.message}`);
    }
  }

  async pass() {
    await this.configure();
    try {
      if (!(await this.call("GET", `/wake/check?host_id=${this.host.host_id}`)).due || this.stopped) return false;
      const { wakes } = await this.call("POST", "/wake/lease", { host_id: this.host.host_id });
      await Promise.all(wakes.map((wake) => this.handle(wake)));
      return wakes.length > 0;
    } catch (error) {
      if (error instanceof HttpError && error.code === "not_enrolled") this.configured = "";
      throw error;
    }
  }

  async loop() {
    while (!this.stopped) {
      try {
        if (await this.pass()) this.lastActive = Date.now();
        this.failures = 0;
        this.lastComplaint = null;
      } catch (error) {
        this.failures = Math.min(this.failures + 1, 10);
        await this.complain(error.message);
      }
      await sleep(nextDelay({ failures: this.failures, lastActive: this.lastActive, now: Date.now() }), null, { signal: this.stopping.signal }).catch(() => {});
    }
  }
}

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 20) throw new ConfigError("clyde-wake needs Node 20 or newer.");
  if (!["darwin", "linux"].includes(process.platform)) throw new ConfigError("clyde-wake runs on macOS and Linux.");
  process.umask(0o077);
  const dir = join(homedir(), ".config/memory"), service = process.argv.includes("--service");
  const log = service ? (line) => appendPrivate(join(dir, "clyde-wake.log"), `${new Date().toISOString()} ${line}\n`, SPOOL_MAX_BYTES).catch(() => {}) : undefined;
  const daemon = new WakeDaemon({ dir, log });
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => daemon.stop());
  if (process.argv.includes("--once")) await daemon.pass();
  else await daemon.loop();
}

const runsMe = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (runsMe()) main().then(() => process.exit(0), (error) => (console.error(error.message), process.exit(1)));
