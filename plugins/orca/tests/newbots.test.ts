// A bot made in Orca used to start without a Clyde connection of its own: only Clyde's setup and `./desk bots setup` ever added one.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Orca } from "../core/cli.ts";
import { openHome } from "../core/home.ts";
import { tempDir } from "./fakes.ts";

const PLUGIN = dirname(import.meta.dirname);
const slotOf = (id: string) => `orca-bot-${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
function makeBot(root: string, id: string, name: string, folder = id) {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "bot.json"), JSON.stringify({ id, name, agent: "claude" }));
  writeFileSync(join(root, folder, "SOUL.md"), `I am ${name}.\n`);
}

/** Orca's own tools per bot, with the host's `clyde` inherited, as Orca 1.4 lists them. */
function toolsOrca() {
  const calls: string[][] = [], own = new Map<string, { name: string; detail: string }[]>(), refuse = { with: "" };
  const orca: Orca = async (args) => {
    calls.push(args);
    await new Promise((r) => setTimeout(r, 5));
    const bot = args[args.indexOf("--bot") + 1], tools = own.get(bot) ?? [];
    if (refuse.with) return { ok: false, sure: true, error: refuse.with };
    if (args[2] === "--bot") return { ok: true, result: { agent: "claude", own: [...tools], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } };
    assert.deepEqual(args.slice(0, 3), ["bot", "tools", "add"]);
    own.set(bot, [...tools, { name: args[args.indexOf("--name") + 1], detail: args[3] }]);
    return { ok: true, result: {} };
  };
  return { orca, calls, own, refuse };
}

async function desk() {
  const { newBots } = await import("../core/newbots.ts");
  const dir = tempDir(), root = join(dir, "bots"), config = join(dir, "config"), home = openHome(join(dir, "desk")), clock = { now: 0 }, logs: unknown[][] = [];
  mkdirSync(root), mkdirSync(config);
  writeFileSync(join(config, "token"), "made-up\n");
  process.env.CLYDE_CONFIG_DIR = config;
  const fake = toolsOrca();
  const start = () => newBots({ orca: fake.orca, home, root, runtime: "/fake/Orca", now: () => clock.now, log: (...words) => void logs.push(words) });
  return { ...fake, root, config, home, clock, logs, start, look: start() };
}

// The whole plugin, as Orca starts it. This is the one that fails before the fix.
test("a bot made in Orca while the plugin runs gets its own Clyde connection, with nobody running a setup", { timeout: 60_000 }, async () => {
  const dir = tempDir(), root = join(dir, ".orca/bots"), config = join(dir, "config"), log = join(dir, "calls.jsonl"), cli = join(dir, "App/Contents/Resources/bin/orca");
  makeBot(root, "old-id", "Old Bot");
  mkdirSync(config), mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(join(config, "token"), "made-up\n"), writeFileSync(join(config, "url"), "http://127.0.0.1:1\n");
  writeFileSync(join(dir, "cli.mjs"), `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
console.log(JSON.stringify({ ok: true, result: { agent: "claude", own: [], inherited: [{ name: "clyde" }], problems: {} } }));\n`);
  writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${join(dir, "cli.mjs")}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "run.mjs"), `const { default: activate } = await import(${JSON.stringify(join(PLUGIN, "worker.ts"))});
activate({ storage: { get: async () => null, set: async () => {}, delete: async () => {} }, host: { call: async () => {} }, panels: { post() {}, handle() {} }, commands: { register() {} } });
setInterval(() => {}, 1000);
console.log("active");\n`);
  const child = spawn(process.execPath, [join(dir, "run.mjs")], { env: { PATH: process.env.PATH, HOME: dir, CLYDE_HOME: join(dir, "clyde"), CLYDE_CONFIG_DIR: config, CLYDE_ORCA_CLI: cli }, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  child.stdout.on("data", (d) => (said += d)), child.stderr.on("data", (d) => (said += d));
  const adds = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []).filter((a) => a[1] === "tools" && a[2] === "add");
  const until = async (done: () => boolean, ms: number) => { for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50)); };
  try {
    await until(() => said.includes("active"), 20_000);
    assert.match(said, /active/);
    makeBot(root, "new-id", "Study Tutor");
    await until(() => adds().length > 0, 12_000);
    assert.deepEqual(adds(), [["bot", "tools", "add", `${join(dir, "clyde/orca/clyde-mcp")} --slot ${slotOf("new-id")}`, "--name", "orca_clyde", "--bot", "Study Tutor", "--json"]], said);
    assert.equal(readFileSync(join(root, "new-id/SOUL.md"), "utf8"), "I am Study Tutor.\n");
  } finally {
    child.kill("SIGKILL");
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r(null) : child.once("exit", r)));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bots that were already here stay as their owner has them, also after a restart", async () => {
  const d = await desk();
  makeBot(d.root, "lead", "Paperweight Lead");
  await d.look(), await d.look(), await d.start()();
  assert.deepEqual(d.calls, []);
  assert.deepEqual(d.home.read().clydeSeen, ["lead"]);
});

test("a bot made while the plugin was off is connected at the next start, and only once", async () => {
  const d = await desk();
  await d.look();
  makeBot(d.root, "tutor", "Study Tutor");
  await d.start()();
  assert.deepEqual(d.own.get("Study Tutor"), [{ name: "orca_clyde", detail: `${join(d.home.dir, "clyde-mcp")} --slot ${slotOf("tutor")}` }]);
  const asked = d.calls.length;
  // The owner takes it away. That's their choice, so it stays away.
  d.own.delete("Study Tutor");
  await d.look(), await d.start()();
  assert.equal(d.calls.length, asked);
});

test("a new bot waits until Clyde is connected on this computer", async () => {
  const d = await desk();
  await d.look();
  rmSync(join(d.config, "token"));
  makeBot(d.root, "tutor", "Tutor");
  await d.look();
  assert.deepEqual(d.calls, []);
  writeFileSync(join(d.config, "token"), "made-up\n");
  await d.look();
  assert.equal(d.own.get("Tutor")?.length, 1);
});

test("a refusal is tried again, more slowly each time, and doesn't hold up another bot", async () => {
  const d = await desk();
  await d.look();
  makeBot(d.root, "tutor", "Tutor");
  d.refuse.with = "Orca has no bot called Tutor.";
  await d.look(), await d.look();
  assert.equal(d.calls.length, 1, "it waits before it asks again");
  d.clock.now = 30_000, await d.look();
  d.clock.now = 60_000, await d.look();
  assert.equal(d.calls.length, 2, "the second wait is longer");
  assert.equal(d.logs.length, 2);
  d.refuse.with = "", makeBot(d.root, "other", "Other"), await d.look();
  assert.deepEqual([...d.own.keys()], ["Other"]);
  d.clock.now = 90_000, await d.look();
  assert.equal(d.own.get("Tutor")?.length, 1);
});

test("a half-written bot.json is seen later, and two bots of one name are never mixed up", async () => {
  const d = await desk();
  await d.look();
  mkdirSync(join(d.root, "tutor"));
  writeFileSync(join(d.root, "tutor/bot.json"), "{\"id\": \"tu");
  await d.look();
  assert.deepEqual([d.calls, d.home.read().clydeSeen], [[], []]);
  makeBot(d.root, "tutor", "Tutor"), makeBot(d.root, "twin", "tutor");
  await d.look();
  assert.deepEqual(d.calls, []);
  assert.match(String(d.logs[0][1]), /same name/);
});

test("a setup and the worker that reach a new bot together add one tool", async () => {
  const d = await desk(), { connectBotClyde } = await import("../core/mcp-bridge.ts");
  await d.look();
  makeBot(d.root, "tutor", "Tutor");
  await Promise.all([d.look(), connectBotClyde(d.orca, d.home, "Tutor", "/fake/Orca", d.root)]);
  assert.deepEqual(d.own.get("Tutor")?.map((t) => t.name), ["orca_clyde"]);
});
