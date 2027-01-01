// Clyde's bot: what it offers, what it says in a brief, and the folder setup makes for it.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { brief, BRIEF, check, doctor, offers, setup, URGENT } from "../core/bot.ts";
import { installScripts, openHome } from "../core/home.ts";
import type { Quest } from "../core/wall.ts";
import { botFolder, fakeClyde, fakeOrca, quest, REPOS, tempDir, tempHome } from "./fakes.ts";

const NOW = "2026-12-23T09:00:00.000Z", ago = (hours: number) => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();
const beforeRead = (at: string) => new Date(Date.parse(at) - 1).toISOString();
function bot(quests: Quest[]) {
  const { clyde } = fakeClyde(quests), { orca } = fakeOrca(), home = tempHome();
  return { clyde, orca, home, repos: REPOS, now: () => new Date(NOW) };
}
const urgent = (id: number, more: Partial<Quest> = {}) => quest(id, { priority: "urgent", pile_rank: id, ...more });

// Offering a quest this computer can't run, or the same one every 10 minutes, is noise the person has to answer.
test("the bot offers each urgent quest this computer can start, and wakes once for it", async () => {
  const quests = [urgent(1), urgent(2, { project: "a/elsewhere" }), urgent(3, { assignee: "gemini" }), urgent(4, { only_you: true }), quest(5, { priority: "high" }),
    urgent(6, { started_at: ago(5), pile_rank: null }), urgent(7, { state: "claimed" })];
  const d = bot(quests);
  assert.equal(await check(d), true);
  const first = await offers(d);
  assert.deepEqual(first.match(/^#\d+.*/gm), ["#1 (new) Quest 1"]);
  assert.match(first, /Done when: It works\./);
  assert.equal(await check(d), false);
  assert.deepEqual((await offers(d)).match(/^#\d+.*/gm), ["#1 Quest 1"]);
  quests.push(urgent(8));
  assert.equal(await check(d), true);
});

// With pickup on, the pile starts urgent quests. An offer would ask about work that's already running.
test("the bot offers nothing while pickup starts urgent quests itself", async () => {
  const d = bot([urgent(1)]);
  d.home.change((s) => void (s.pickup.automation = "a"));
  assert.equal(await check(d), false);
  d.home.change((s) => void (s.pickup.paused = "Refused."));
  assert.equal(await check(d), true);
});

test("a brief groups what's open, and counts finished quests from the last daily one", async () => {
  const d = bot([
    quest(1, { state: "claimed", claimed_by: "claude", started_at: ago(2) }), quest(2, { stopped_at: ago(3), started_at: ago(4) }), urgent(3), urgent(4, { project: null }),
    quest(5, { priority: "high", assignee: "gemini" }), quest(6, { only_you: true }), quest(7), quest(8, { priority: "low" }), quest(9, { state: "done", updated_at: ago(3) }), quest(10, { state: "done", updated_at: ago(80) }),
  ]);
  d.home.change((s) => void (s.launches.l = { id: "l", quest: 1, title: "", startedAt: ago(2), from: "desk", phase: "started", name: "n", chat: "gone" }));
  const text = await brief(d, true);
  for (const part of ["Waiting for the person: 1\n  #1 Quest 1", "Stopped or didn't start: 1\n  #2 Quest 2 (stopped early)", "Urgent: 2\n  #3 Quest 3\n  #4 Quest 4 (names no repo)", "High: 1\n  #5 Quest 5 (for gemini)",
    "Only the person can do: 1\n  #6 Quest 6", "Finished since the last brief: 1\n  #9 Quest 9\n", "Also open: 1 normal, 1 low.", "Pickup is off."]) assert.ok(text.includes(part), `${part}\n--- missing from ---\n${text}`);
  assert.ok(text.indexOf("Waiting") < text.indexOf("Stopped"));
  assert.doesNotMatch(await brief(d), /Finished/);
});

test("setup turns a bot into Clyde once, keeps the person's changes, and its guard only lets the desk through", async () => {
  const root = tempDir(), folder = join(root, "clyde-2"), { orca, calls, automations } = fakeOrca(), home = tempHome();
  const at = (name: string) => readFileSync(join(folder, name), "utf8");
  mkdirSync(folder);
  await assert.rejects(setup({ orca, home }, "Clyde", root, process.execPath), /no bot called Clyde/);
  writeFileSync(join(folder, "bot.json"), JSON.stringify({ id: "b", name: "Clyde" })), writeFileSync(join(folder, "SOUL.md"), "Orca's own words\n");
  installScripts(join(dirname(fileURLToPath(import.meta.url)), ".."), home.app);
  await setup({ orca, home }, "clyde", root, process.execPath);
  assert.match(at("SOUL.md"), /^# Clyde\n/);
  assert.equal(at("SOUL.before-clyde.md"), "Orca's own words\n");
  assert.ok(statSync(join(folder, "desk")).mode & 0o100, "desk can be run");
  assert.deepEqual(automations.map((a) => a.name), [URGENT, BRIEF]);
  assert.ok(calls.some((c) => c.join(" ") === "bot set --bot clyde --agent claude --model claude-opus-5-6 --effort medium"));

  writeFileSync(join(folder, "SOUL.md"), "Mine now\n");
  assert.match(await setup({ orca, home }, "clyde", root, process.execPath), /stayed as it is/);
  assert.deepEqual([at("SOUL.md"), automations.length], ["Mine now\n", 2]);
  assert.equal(calls.filter((c) => c[1] === "set").length, 1, "a second setup keeps the model the person picked");
  const hooks = JSON.parse(at(".claude/settings.local.json")).hooks.PreToolUse;
  assert.equal(hooks.length, 1);
  const run = (command: string) => spawnSync("/bin/sh", ["-c", hooks[0].hooks[0].command], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: folder }), encoding: "utf8" });
  assert.equal(run("./desk start 96").status, 0);
  const worker = run("orca orchestration worker-start --worktree new-child --repo x --agent claude --spec y");
  assert.equal(worker.status, 2);
  assert.doesNotMatch(worker.stderr, /sheet/, "the bot has none");
});

// An agent setting up a new computer runs this until nothing is left, so a missing part it doesn't name is never fixed.
test("doctor names what's still missing, and passes once setup and the picture are done", async () => {
  const { clyde } = fakeClyde([quest(1), quest(2, { project: "a/elsewhere" })]), { orca, plugins } = fakeOrca(), home = tempHome(), root = tempDir(), d = { clyde, orca, home, repos: REPOS, codex: async () => codex };
  let codex: string | null = "Codex can't be asked about Clyde's guard: no codex here";
  const left = async (version = "9.9.9"): Promise<string[]> => (await doctor(d, version)).text.match(/^todo.*/gm) ?? [];
  assert.match((await left("10.0.0")).join("\n"), /The plugin is 9\.9\.9, and this checkout is 10\.0\.0.*\n.*Make a bot called Clyde/);
  botFolder(root), installScripts(join(dirname(fileURLToPath(import.meta.url)), ".."), home.app);
  await setup({ orca, home }, "Clyde", root, process.execPath);
  const [picture, ...more] = await left();
  assert.match(picture, /press Upload/);
  assert.deepEqual(more, []);
  botFolder(root, "upload:1");
  const done = await doctor(d, "9.9.9");
  assert.equal(done.ok, true, done.text);
  assert.match(done.text, /^note {2}No checkout here of a\/elsewhere\./m);
  assert.match(done.text, /^note {2}Codex chats start without Clyde's guard here\./m);
  codex = "Codex doesn't trust Clyde's guard yet";
  assert.deepEqual(await left(), ["todo  Codex doesn't trust Clyde's guard yet."]);
  codex = null;
  plugins.pop();
  assert.match((await left())[0], /isn't installed/);
  assert.match((await doctor({ ...d, clyde: async () => { throw new Error("Sign in first."); } }, "9.9.9")).text, /todo {2}Clyde's board can't be read\. Sign in first\./);
});

test("the desk script runs doctor from the installed copy, with the installed plugin's version", async () => {
  const root = tempDir(), plugin = join(dirname(fileURLToPath(import.meta.url)), ".."), { orca } = fakeOrca(), { clyde } = fakeClyde([quest(1)]);
  const { version } = JSON.parse(readFileSync(join(plugin, "orca-plugin.json"), "utf8"));
  const home = openHome(join(root, "clyde-home/orca")), folder = botFolder(join(root, "bots"), "upload:1"), config = join(root, "config"), command = join(root, "orca");
  installScripts(plugin, home.app);
  await setup({ orca, home }, "Clyde", join(root, "bots"), process.execPath);
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { method, params } = JSON.parse(body);
    const text = method === "tools/call" ? JSON.stringify(await clyde(params.name, params.arguments)) : "";
    res.setHeader("mcp-session-id", "s1").end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  mkdirSync(config);
  writeFileSync(join(config, "url"), `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  writeFileSync(join(config, "token"), "test");
  const answer = { ok: true, result: { repos: [], automations: [{ name: URGENT }, { name: BRIEF }], plugins: [{ pluginKey: "someone.clyde", version, status: "running" }] } };
  writeFileSync(command, `#!/bin/sh\necho '${JSON.stringify(answer)}'\n`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: root, SHELL: "/usr/bin/false", CODEX_HOME: join(root, "codex"), CLYDE_HOME: join(root, "clyde-home"), CLYDE_CONFIG_DIR: config, CLYDE_ORCA_CLI: command };
  try {
    const ran = await new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) =>
      execFile("./desk", ["doctor"], { cwd: folder, env }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
    assert.deepEqual([ran.code, ran.stderr], [0, ""], ran.stdout);
    assert.ok(ran.stdout.includes(`ok    The plugin is on, version ${version}.`), ran.stdout);
    assert.match(ran.stdout, /ok {4}Clyde's board answers\./);
  } finally {
    server.close();
  }
});

test("a rejected Opus selection stays retryable without changing the bot or scheduling work", async () => {
  const root = tempDir(), folder = join(root, "clyde"), home = tempHome(), host = fakeOrca();
  mkdirSync(folder);
  writeFileSync(join(folder, "bot.json"), JSON.stringify({ name: "Clyde" }));
  writeFileSync(join(folder, "SOUL.md"), "Original");
  installScripts(join(dirname(fileURLToPath(import.meta.url)), ".."), home.app);
  await assert.rejects(setup({ home, orca: async () => ({ ok: false, sure: true, error: "unknown model" }) },
    "Clyde", root, process.execPath), /unknown model/);
  assert.equal(home.read().bot?.folder, undefined);
  assert.equal(readFileSync(join(folder, "SOUL.md"), "utf8"), "Original");
  await setup({ home, orca: host.orca }, "Clyde", root, process.execPath);
  assert.equal(host.count("bot set"), 1);
  assert.equal(host.automations.length, 2);
});

test("setup teaches the bot the scheduled command and keeps on-demand briefs separate", async () => {
  const root = tempDir(), folder = join(root, "clyde"), { orca, calls } = fakeOrca(), home = tempHome();
  mkdirSync(folder);
  writeFileSync(join(folder, "bot.json"), JSON.stringify({ name: "Clyde" }));
  installScripts(join(dirname(fileURLToPath(import.meta.url)), ".."), home.app);
  await setup({ orca, home }, "Clyde", root, process.execPath);
  const task = calls.find((c) => c[0] === "automations" && c[1] === "create" && c.includes(BRIEF));
  assert.ok(task);
  const scheduled = task[task.indexOf("--prompt") + 1].match(/\.\/desk brief daily/)?.[0];
  assert.equal(scheduled, "./desk brief daily");
  const lines = readFileSync(join(folder, "SOUL.md"), "utf8").split("\n");
  const instructions = lines.filter((line) => line.includes("./desk brief"));
  assert.equal(instructions.length, 2);
  assert.ok(instructions.some((line) => /scheduled/i.test(line) && line.includes("`" + scheduled + "`")));
  assert.ok(instructions.some((line) => /on demand/i.test(line) && line.includes("`./desk brief`")));
});

test("a brief on demand leaves weekend completions for the next successful scheduled brief", async () => {
  const d = bot([quest(7, { state: "done", updated_at: "2026-12-26T12:00:00.000Z" })]);
  const friday = "2026-12-25T09:00:00.000Z", monday = "2026-12-28T09:00:00.000Z";
  d.home.change((s) => void (s.bot = { offered: [5], briefed: friday }));
  d.now = () => new Date(monday);
  assert.match(await brief(d), /#7 Quest 7/);
  assert.equal(d.home.read().bot?.briefed, friday);
  await assert.rejects(brief({ ...d, clyde: async () => { throw new Error("Board offline"); } }, true), /Board offline/);
  assert.equal(d.home.read().bot?.briefed, friday);
  assert.match(await brief(d, true), /#7 Quest 7/);
  assert.deepEqual(d.home.read().bot, { offered: [5], briefed: beforeRead(monday) });
  assert.doesNotMatch(await brief(d), /#7 Quest 7/);
});

test("a completion during the board read lands in the next daily brief exactly once", async () => {
  const rows = [quest(1), quest(2), quest(3, { state: "done", updated_at: ago(1) })];
  const d = bot(rows), read = d.clyde;
  let clock = Date.parse(NOW);
  d.now = () => new Date(clock);
  const first = await brief({ ...d, clyde: async (...args) => {
    // One completion is visible in this read. The other misses the snapshot, at the clock's exact boundary.
    Object.assign(rows[0], { state: "done", updated_at: new Date(clock + 1).toISOString() });
    const page = await read(...args);
    Object.assign(rows[1], { state: "done", updated_at: NOW });
    clock += 2;
    return page;
  } }, true);
  assert.match(first, /Finished since the last brief: 1\n  #3 Quest 3/);
  assert.equal(d.home.read().bot?.briefed, beforeRead(NOW));
  const next = await brief(d, true);
  assert.match(next, /Finished since the last brief: 2\n  #1 Quest 1\n  #2 Quest 2/);
  assert.doesNotMatch(await brief(d, true), /Finished/);
});

test("a slower daily brief cannot rewind a newer check or count its completions again", async () => {
  const d = bot([quest(4, { state: "done", updated_at: ago(1) })]);
  const newer = ago(-1);
  let clock = NOW;
  d.now = () => new Date(clock);
  const slow = await brief({ ...d, clyde: async (...args) => {
    const page = await d.clyde(...args);
    clock = newer;
    assert.match(await brief(d, true), /#4 Quest 4/);
    clock = NOW; // The clock steps back before the older request returns.
    return page;
  } }, true);
  assert.doesNotMatch(slow, /Finished/);
  assert.equal(d.home.read().bot?.briefed, beforeRead(newer));
});

test("simultaneous morning checks share one local checkpoint and preserve unrelated state", async () => {
  const d = bot([quest(5, { state: "done", updated_at: ago(2) })]);
  d.home.change((s) => {
    s.bot = { offered: [8], briefed: ago(24) };
    s.pickup.refusals = 2;
  });
  const reports = await Promise.all([brief(d, true), brief(d, true)]);
  assert.equal(reports.filter((text) => text.includes("#5 Quest 5")).length, 1);
  assert.deepEqual(d.home.read().bot, { offered: [8], briefed: beforeRead(NOW) });
  assert.equal(d.home.read().pickup.refusals, 2);
});

test("a clock correction recovers a future checkpoint without hiding tomorrow's completions", async () => {
  const rows = [quest(6, { state: "done", updated_at: ago(1) })], d = bot(rows);
  const future = ago(-240);
  d.home.change((s) => void (s.bot = { offered: [4], briefed: future }));
  assert.match(await brief(d), /#6 Quest 6/);
  assert.equal(d.home.read().bot?.briefed, future);
  assert.match(await brief(d, true), /#6 Quest 6/);
  rows.push(quest(7, { state: "done", updated_at: ago(-1) }));
  d.now = () => new Date(ago(-24));
  const tomorrow = await brief(d, true);
  assert.match(tomorrow, /#7 Quest 7/);
  assert.doesNotMatch(tomorrow, /#6 Quest 6/);
  assert.deepEqual(d.home.read().bot?.offered, [4]);
});

test("the checkpoint remains the last millisecond included, compatible with earlier desks", async () => {
  const d = bot([
    quest(8, { state: "done", updated_at: ago(3) }),
    quest(9, { state: "done", updated_at: NOW }),
  ]);
  d.home.change((s) => void (s.bot = { offered: [], briefed: ago(3) }));
  assert.doesNotMatch(await brief(d, true), /Finished/);
  const through = Date.parse(d.home.read().bot!.briefed!);
  assert.ok(Date.parse(NOW) > through, "an earlier desk must still count a completion at the start of the read");
  assert.match(await brief(d), /#9 Quest 9/);
});

test("a backward clock jump during a read cannot save another future checkpoint", async () => {
  const d = bot([quest(10, { state: "done", updated_at: ago(2) })]);
  let clock = NOW;
  d.now = () => new Date(clock);
  const text = await brief({ ...d, clyde: async (...args) => {
    const page = await d.clyde(...args);
    clock = ago(1);
    return page;
  } }, true);
  assert.match(text, /#10 Quest 10/);
  assert.equal(d.home.read().bot?.briefed, beforeRead(ago(1)));
});

test("urgent offers use the current brief time and offered list when they obtain the desk lock", async () => {
  const d = bot([urgent(1), urgent(2)]);
  const locked: typeof d.home.locked = (run) => d.home.locked(async () => {
    // The daily brief and another offer finished between the board read and this write.
    d.home.change((s) => void (s.bot = { offered: [1, 3], briefed: NOW }));
    return run();
  });
  const text = await offers({ ...d, home: { ...d.home, locked } });
  assert.deepEqual(text.match(/^#.*$/gm)?.sort(), ["#1 Quest 1", "#2 (new) Quest 2"]);
  assert.deepEqual(d.home.read().bot, { offered: [1, 3, 2], briefed: NOW });
});
