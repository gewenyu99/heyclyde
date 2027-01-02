import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { agentNameOf, readOwnToken, SETUP_QUESTIONS } from "../core/bot-token.ts";
import { formatBotsText, parseBotsCli, setupEngineerBot } from "../core/bots.ts";
import type { Orca } from "../core/cli.ts";
import { createBridge, readClydeConfig } from "../core/mcp-bridge.ts";
import { newBots } from "../core/newbots.ts";
import { judge } from "../guard/rules.ts";
import { tempDir, tempHome } from "./fakes.ts";

const COMPUTER = "computer-token", servers: { close: () => void }[] = [];
after(() => servers.forEach((s) => s.close()));
const slotOf = (id: string) => `orca-bot-${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;

async function clyde(opts: { slotAgent?: string; old?: boolean } = {}) {
  const live = new Map<string, string>(), calls: { path: string; token: string; body: any }[] = [], site = { calls, live, refuse: "", registered: [] as any[] };
  let n = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {}, token = String(req.headers.authorization).replace("Bearer ", "");
    calls.push({ path: String(req.url), token, body });
    const say = (status: number, out: unknown, headers = {}) => void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(out));
    const own = [...live].find(([, t]) => t === token)?.[0];
    if (token !== COMPUTER && !own) return say(401, { error: "unauthorized" });
    if (req.url === "/bots/token") {
      if (opts.old) return say(404, { error: "No such endpoint." });
      const bot = body.bot ?? opts.slotAgent;
      if (!bot) return say(404, { error: "No agent is registered in that slot.", code: "slot_empty" });
      if (live.has(bot) && body.action !== "rotate") return say(409, { error: "has one", code: "has_token" });
      live.set(bot, `clyde_bot_${++n}`);
      return say(201, { bot, token: live.get(bot) });
    }
    if (body.method === "initialize") return say(200, { jsonrpc: "2.0", id: body.id, result: {} }, { "mcp-session-id": "s1" });
    if (body.method === "tools/call") {
      if (site.refuse) return say(200, { jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: site.refuse }] } });
      site.registered.push({ as: own, ...body.params.arguments });
      return say(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `Registered ${own}.` }] } });
    }
    return say(200, { jsonrpc: "2.0", id: body.id ?? null, result: { as: own ?? "computer" } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const config = tempDir();
  writeFileSync(join(config, "token"), `${COMPUTER}\n`), writeFileSync(join(config, "url"), `http://127.0.0.1:${(server.address() as AddressInfo).port}\n`);
  process.env.CLYDE_CONFIG_DIR = config;
  return Object.assign(site, { config });
}
function desk() {
  const root = tempDir(), home = tempHome(), id = "bot-web", bots = [{ id, name: "Web Engineer", agent: "claude" }];
  mkdirSync(join(root, "web"));
  writeFileSync(join(root, "web/bot.json"), JSON.stringify({ id, name: "Web Engineer" }));
  const own: { name: string; detail: string }[] = [];
  const orca: Orca = async (args) => {
    if (args[1] === "list") return { ok: true, result: { bots } };
    if (args[2] === "add") own.push({ name: args[args.indexOf("--name") + 1], detail: args[3] });
    return { ok: true, result: { agent: "claude", own: [...own], inherited: [], hostMcpServers: false, problems: {} } };
  };
  return { root, home, orca, id, slot: slotOf(id) };
}
const ANSWERS = ["--context", "work", "--auto-wake", "yes", "--wake-on", "urgent_quest,handoff", "--groups", "crew", "--authority", "standard"];
const setupArgs = (...more: string[]) => ["setup", "Web Engineer", "--repo", "acme/web", ...more];
function answersFrom(...more: string[]) {
  const parsed = parseBotsCli(setupArgs(...more));
  assert.equal(parsed.action, "setup");
  return (parsed as Extract<typeof parsed, { action: "setup" }>).opts;
}

test("without answers, setup prints the four questions and makes no token", async () => {
  const site = await clyde(), d = desk();
  const r = await setupEngineerBot({ orca: d.orca, home: d.home }, "Web Engineer", { repo: "acme/web" }, d.root);
  for (const q of SETUP_QUESTIONS) assert.ok(r.text.includes(q), q);
  assert.equal(site.calls.length, 0);
  assert.equal(readOwnToken(site.config, d.slot), null);
});

test("with the answers, the bot gets a token of its own, kept privately, and is registered with exactly them", async () => {
  const site = await clyde(), d = desk();
  const r = await setupEngineerBot({ orca: d.orca, home: d.home }, "Web Engineer", answersFrom("--role", "Keeps the web app", ...ANSWERS), d.root);
  assert.equal(r.clydeName, "web-engineer");
  assert.deepEqual(site.registered, [{ as: "web-engineer", name: "web-engineer", context: "work", surface: "orca", description: "Keeps the web app", projects: ["acme/web"], strict_projects: false, auto_wake: true, wake_triggers: ["urgent_quest", "handoff"], requested_groups: ["crew"], authority_mode: "standard" }]);
  const file = join(site.config, "bots", `${d.slot}.json`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!r.text.includes("clyde_bot_") && !JSON.stringify(r).includes("clyde_bot_"), "the token is never printed");
  assert.equal(readFileSync(join(site.config, "token"), "utf8"), `${COMPUTER}\n`, "the computer's own token is as it was");
  const again = await setupEngineerBot({ orca: d.orca, home: d.home }, "Web Engineer", answersFrom(...ANSWERS), d.root);
  assert.match(again.text, /has its own token/);
  assert.equal(site.calls.filter((c) => c.path === "/bots/token" && c.body.bot).length, 1, "a token that works is kept");
});

test("a bot that registered in its slot keeps that name, and a token that was lost or ended is replaced", async () => {
  const site = await clyde({ slotAgent: "old-hand" }), d = desk(), run = () => setupEngineerBot({ orca: d.orca, home: d.home }, "Web Engineer", answersFrom(...ANSWERS), d.root);
  assert.equal((await run()).clydeName, "old-hand");
  const first = site.live.get("old-hand");
  site.live.set("old-hand", "ended-elsewhere");
  assert.equal((await run()).registerError, undefined);
  assert.notEqual(readOwnToken(site.config, d.slot)!.token, first);
  assert.ok(site.calls.some((c) => c.body.action === "rotate"));
});

test("a server without bot tokens, or one that refuses the profile, is said plainly", async () => {
  const old = await clyde({ old: true }), d = desk(), run = () => setupEngineerBot({ orca: d.orca, home: d.home }, "Web Engineer", answersFrom(...ANSWERS), d.root);
  assert.match((await run()).text, /Clyde setup: NOT SAVED \(this Clyde server has no bot tokens yet/);
  assert.equal(existsSync(join(old.config, "bots")), false);
  const site = await clyde();
  site.refuse = "auto_wake needs a bot token.";
  assert.equal((await run()).registerError, "auto_wake needs a bot token.");
});

test("the bridge speaks with the bot's own token from its slot, and never falls back when that one ended", async () => {
  const site = await clyde(), slot = slotOf("b"), say = async (bot: string) => {
    const input = new PassThrough(), output = new PassThrough(), { done } = createBridge({ input, output, slot: bot, configDir: site.config });
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
    await done;
    return JSON.parse(String(output.read()));
  };
  mkdirSync(join(site.config, "bots"));
  site.live.set("helper", "clyde_bot_x");
  writeFileSync(join(site.config, "bots", `${slot}.json`), JSON.stringify({ name: "helper", token: "clyde_bot_x" }));
  assert.equal((await say(slot)).result.as, "helper");
  assert.equal((await say(slotOf("other"))).result.as, "computer");
  site.live.clear();
  assert.match((await say(slot)).error.message, /no longer takes helper's own token\. Run \.\/desk bots setup/);
  writeFileSync(join(site.config, "bots", `${slot}.json`), "{}");
  assert.throws(() => readClydeConfig(site.config, slot), /can't be read/);
});

test("the answers are checked before anything is done", () => {
  const bad: [RegExp, string[]][] = [
    [/Missing: --context, --groups, --authority/, ["--auto-wake", "no"]],
    [/--auto-wake must be yes or no/, ["--context", "work", "--auto-wake", "maybe", "--groups", "none", "--authority", "standard"]],
    [/needs --wake-on/, ["--context", "work", "--auto-wake", "yes", "--groups", "none", "--authority", "standard"]],
    [/--wake-on takes/, ["--context", "work", "--auto-wake", "yes", "--wake-on", "anything", "--groups", "none", "--authority", "standard"]],
    [/--authority must be/, ["--context", "work", "--auto-wake", "no", "--groups", "none", "--authority", "root"]],
    [/--context must be/, ["--context", "moon", "--auto-wake", "no", "--groups", "none", "--authority", "standard"]],
  ];
  for (const [why, args] of bad) assert.throws(() => parseBotsCli(setupArgs(...args)), why);
  assert.deepEqual(answersFrom("--context", "both", "--auto-wake", "no", "--groups", "none", "--authority", "read_only", "--strict-projects", "yes").answers, { context: "both", authority: "read_only", autoWake: false, wakeOn: [], groups: [], strict: true });
  assert.deepEqual(["Web Engineer", "  Ünïcode Bot! ", "x".repeat(60)].map(agentNameOf), ["web-engineer", "n-code-bot", "x".repeat(40)]);
});

test("the guard lets Clyde's bot send the answers, and nothing it doesn't know", () => {
  const ctx = { workspace: "/bots/clyde", branch: "", desk: "/home/.clyde/orca", bot: true, cwd: "/bots/clyde", home: "/home" } as any;
  const line = (flag: string) => `./desk bots setup 'Web Engineer' --repo acme/web ${flag}`;
  assert.equal(judge("Bash", { command: line(ANSWERS.join(" ")) }, ctx), null);
  assert.notEqual(judge("Bash", { command: line("--token abc") }, ctx), null);
});

test("a bot the worker connects by itself is listed until its questions are answered", async () => {
  await clyde();
  const d = desk(), look = newBots({ orca: d.orca, home: d.home, root: d.root, runtime: "/fake/Orca" });
  d.home.change((s) => void (s.clydeSeen = []));
  await look();
  assert.deepEqual(d.home.read().setupDue, [d.id]);
  assert.match(formatBotsText({ readAt: "", rule: { notStartedCount: 3, notStartedMinutes: 30 }, bots: [], setupDue: ["Web Engineer"] }), /Setup questions not answered yet: Web Engineer/);
  await setupEngineerBot({ orca: d.orca, home: d.home }, "Web Engineer", answersFrom(...ANSWERS), d.root);
  assert.deepEqual(d.home.read().setupDue, []);
});
