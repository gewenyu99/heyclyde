import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isApproved, useApproval } from "../core/approvals.ts";
import type { Reply } from "../core/cli.ts";
import { answerKey, type Answers } from "../core/sheet.ts";
import type { Launch, Quest } from "../core/wall.ts";
import { desk } from "../worker.ts";
import { botFolder, fakeClyde, fakeOrca, onlyJson, quest, tempDir, tempHome } from "./fakes.ts";

function writeSheet(workspace: string, blocks: object[] = [], more: object = {}) {
  mkdirSync(join(workspace, ".clyde"), { recursive: true });
  writeFileSync(join(workspace, ".clyde/quest-7.clyde"), JSON.stringify({ kind: "sheet", quest: 7, launch: "abc", blocks, ...more }));
}

function mount(more: Quest[] = [], answers: Parameters<typeof fakeOrca>[0] = {}, web?: { up: (url: string) => Promise<boolean>; show: (url: string) => Promise<void> }) {
  const stored = new Map<string, any>(), posts: { launch: string; answers: Answers }[] = [], bar: any[] = [];
  const host = {
    storage: {
      get: async (k: string) => structuredClone(stored.get(k) ?? null),
      set: async (k: string, v: unknown) => void stored.set(k, structuredClone(onlyJson(v))),
      delete: async (k: string) => void stored.delete(k),
    },
    host: { call: async (_: string, p: any) => void bar.push(onlyJson(p)) },
    panels: { post: (_: string, p: any) => void posts.push(structuredClone(onlyJson(p))) },
  };
  const started_at = "2026-12-23T10:00:00.000Z", home = tempHome(), orca = fakeOrca(answers);
  const clyde = fakeClyde([quest(7, { state: "claimed", claimed_by: "claude", claim_revision: "41", started_at, started_from: "pile" }), ...more]);
  const launch: Launch = { id: "abc", quest: 7, title: "Quest 7", startedAt: started_at, from: "pile", phase: "started", name: "n", workspace: mkdtempSync(join(home.dir, "ws-")), chat: "chat-1" };
  writeSheet(launch.workspace!);
  home.change((s) => void (s.launches.abc = launch));
  orca.agents.push({ orcaSessionId: "chat-1", kind: "chat", state: "done", worktreeId: "r::/ws/n" });
  return { host, ...desk(host as any, { clyde: clyde.clyde, orca: orca.orca, home, ...(web ? { web } : {}) } as Parameters<typeof desk>[1]), stored, posts, bar, orca, home, clyde };
}
const click = { launch: "abc", key: "k", said: "Leave it", message: "\"Who owns it?\" My answer: Leave it." };

// With pickup off, "paused" and "last" were undefined, and Orca refused the whole wall.
test("every answer to the page is plain JSON, with pickup off and before its first check", async () => {
  const d = mount();
  assert.deepEqual(onlyJson(await d["wall.read"]()).pickup, { on: false });
  await d["pickup.set"]({ on: true });
  assert.deepEqual(onlyJson(await d["wall.read"]()).pickup, { on: true });
  onlyJson(await d["sheet.read"]({ launch: "abc" }));
  onlyJson(await d["sheet.answer"](click));
  onlyJson(await d["quest.start"]({ id: 7 }));
  onlyJson(await d["quest.move"]({ id: 7, to: "wall" }));
});

// Closed quests pile up for ever, and Orca caps the size of an answer.
test("the wall gets a closed quest only while its workspace is still here", async () => {
  const d = mount([quest(8, { state: "done" }), quest(9)]);
  d.clyde.by(7).state = "done";
  assert.deepEqual((await d["wall.read"]()).quests.map((q) => q.id), [7, 9]);
  await d["quest.clear"]({ launch: "abc" });
  assert.deepEqual((await d["wall.read"]()).quests.map((q) => q.id), [9]);
});

// Every quest ever withdrawn would grow the wall's answer for ever too, and none at all would leave nothing to take back.
test("the wall gets the 30 quests thrown away last", async () => {
  const thrown = Array.from({ length: 32 }, (_, i) => quest(100 + i, { state: "abandoned", updated_at: `2026-12-${String(1 + i % 28).padStart(2, "0")}T0${Math.floor(i / 28)}:00:00.000Z` }));
  const got = (await mount(thrown)["wall.read"]()).quests.filter((q) => q.state === "abandoned").map((q) => q.id);
  assert.equal(got.length, 30);
  assert.ok(!got.includes(100) && !got.includes(128), "the two oldest stay out");
});

// A sheet is written by an agent, so a log's name must never reach a file outside the logs.
test("the page reads a log from the workspace, and nothing else", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!, logs = join(ws, ".clyde/logs"), read = (file: string) => d["sheet.log"]({ launch: "abc", file });
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "a.txt"), "\u001b[32mok\u001b[0m 1\n"), writeFileSync(join(logs, "long.txt"), `first${"x".repeat(70_000)}last`), writeFileSync(join(ws, "secret.txt"), "secret");
  symlinkSync(join(ws, "secret.txt"), join(logs, "link.txt"));
  assert.deepEqual(onlyJson(await read("a.txt")), { text: "ok 1\n", cut: false });
  const long = await read("long.txt");
  assert.deepEqual([long.cut, long.text.length, long.text.endsWith("last")], [true, 60_000, true]);
  await assert.rejects(read("link.txt"), /outside the workspace/);
  for (const file of ["../../secret.txt", join(ws, "secret.txt"), "none.txt"]) await assert.rejects(read(file), /missing/);
  for (const file of ["", "..", "."]) await assert.rejects(read(file));
});

test("a click is stored first, and counts as sent once Orca took it", async () => {
  const d = mount();
  const answer = await d["sheet.answer"](click);
  assert.equal(answer.phase, "sent");
  assert.deepEqual(d.posts.map((p) => p.answers.k.phase), ["sending", "sent"]);
  assert.equal(d.stored.get("answers:abc").k.said, "Leave it");
  const sent = d.orca.calls.find((a) => a[1] === "send")!;
  assert.equal(sent[2], "chat-1");
  assert.match(sent[3], /^From the sheet for quest #7: /);
});

test("a double click sends one message, and a changed mind sends another", async () => {
  const d = mount();
  await Promise.all([d["sheet.answer"](click), d["sheet.answer"](click)]);
  const repeated = await Promise.all([d["sheet.answer"](click), d["sheet.answer"](click)]);
  assert.deepEqual(repeated.map((a) => a.phase), ["sent", "sent"]);
  assert.equal(d.orca.count("agent send"), 1);
  await d["sheet.answer"]({ ...click, said: "Fix it" });
  assert.equal(d.orca.count("agent send"), 2);
});

// The chat took a Start and stopped without doing a step. The page offers Start again and says so.
test("a Start the chat sat on goes out again when the page asks for it", async () => {
  const d = mount(), start = { launch: "abc", key: "start", said: "start", message: "start." };
  await d["sheet.answer"](start);
  await d["sheet.answer"](start);
  assert.equal(d.orca.count("agent send"), 1);
  assert.equal((await d["sheet.answer"]({ ...start, again: true })).phase, "sent");
  assert.equal(d.orca.count("agent send"), 2);
});

// Comments wait on the sheet so the person can send them together. Waiting ones must reach nobody, and sending must not lose one.
test("held comments reach the chat in one message, and wait again if it was refused", async () => {
  let answer: Reply | undefined;
  const d = mount([], { send: () => answer as Reply }) as ReturnType<typeof mount> & Record<string, any>;
  await d["sheet.hold"]({ launch: "abc", key: "s1", said: "Two computers" });
  await d["sheet.hold"]({ launch: "abc", key: "s2", said: "No nits" });
  await d["sheet.hold"]({ launch: "abc", key: "s3", said: "Gone" }), await d["sheet.hold"]({ launch: "abc", key: "s3", said: "" });
  assert.equal(d.orca.count("agent send"), 0);
  const phases = () => Object.fromEntries(Object.entries(d.stored.get("answers:abc") as Answers).map(([k, a]) => [k, a.phase]));
  assert.deepEqual(phases(), { s1: "held", s2: "held" });
  const all = { launch: "abc", key: "go", said: "start", message: "start. Two computers. No nits.", comments: { s1: "Two computers", s2: "No nits" } };
  answer = { ok: false, sure: true, error: "This chat is closed." };
  await d["sheet.answer"](all);
  assert.deepEqual(phases(), { s1: "held", s2: "held", go: "refused" });
  answer = undefined;
  await d["sheet.answer"](all);
  assert.deepEqual(phases(), { s1: "sent", s2: "sent", go: "sent" });
  assert.equal(d.orca.count("agent send"), 2);
});

test("a comment edited while Start travels stays held until its own words reach the chat", async () => {
  const sent = Promise.withResolvers<string>(), accepted = Promise.withResolvers<Reply>();
  const d = mount([], { send: (args) => { sent.resolve(args[3]); return accepted.promise; } });
  const hold = (said: string) => d["sheet.hold"]({ launch: "abc", key: "s1", said });
  await hold("Old");
  const start = d["sheet.answer"]({ launch: "abc", key: "go", said: "start", message: "start. Old", comments: { s1: "Old" } });
  assert.match(await sent.promise, /start\. Old$/);
  const edited = await hold("New");
  accepted.resolve({ ok: true, result: { status: "accepted" } });
  assert.equal((await start).phase, "sent");
  assert.deepEqual(d.stored.get("answers:abc").s1, edited);
  await d["sheet.answer"]({ launch: "abc", key: "send", said: "send", message: "New", comments: { s1: "New" } });
  assert.equal(d.stored.get("answers:abc").s1.phase, "sent");
});

test("two answers at once are both kept", async () => {
  const d = mount();
  await Promise.all([d["sheet.answer"](click), d["sheet.answer"]({ ...click, key: "other" })]);
  assert.deepEqual(Object.keys(d.stored.get("answers:abc")).sort(), ["k", "other"]);
});

test("a refused message isn't sent, and can be clicked again", async () => {
  let answer: Reply | undefined = { ok: false, sure: true, error: "This chat is closed." };
  const d = mount([], { send: () => answer as Reply });
  assert.deepEqual((({ phase, error }) => ({ phase, error }))(await d["sheet.answer"](click)), { phase: "refused", error: "This chat is closed." });
  answer = undefined;
  assert.equal((await d["sheet.answer"](click)).phase, "sent");
});

test("a lost answer is asked about by its request id, never sent again", async () => {
  const lost: Reply = { ok: false, sure: false, error: "Lost.", data: { orchestrationRequestId: "req-1" } };
  const found = mount([], { send: (args) => (args.includes("--retry-request") ? { ok: true, result: { status: "accepted" } } : lost) });
  assert.equal((await found["sheet.answer"](click)).phase, "sent");
  assert.deepEqual(found.orca.calls.filter((a) => a[1] === "send").map((a) => a[5]), [undefined, "req-1"]);
  const gone = mount([], { send: () => lost });
  assert.equal((await gone["sheet.answer"](click)).phase, "unsure");
  assert.equal(gone.orca.count("agent send"), 2);
});

test("the sheet shows its quest's state, and a click cut short as unsure", async () => {
  const d = mount();
  d.stored.set("answers:abc", { k: { said: "x", at: "", phase: "sending" } });
  const data = await d["sheet.read"]({ launch: "abc" });
  assert.equal(data.stamp, "WAITING FOR YOU");
  assert.equal(data.linked, true);
  assert.equal(data.answers.k.phase, "unsure");
  assert.equal((await d["sheet.read"]({ launch: "no such" })).linked, false);
  await assert.rejects(d["sheet.answer"]({ ...click, launch: "no such" }), /isn't linked/);
});

test("an action with characters that don't show can't be approved", async () => {
  await assert.rejects(mount()["sheet.approve"]({ launch: "abc", key: "k", text: "git push\u202e origin" }), /don't show/);
});

test("turning pickup on makes one automation, and turning it off removes it", async () => {
  const d = mount();
  await d["pickup.set"]({ on: true }), await d["pickup.set"]({ on: true });
  assert.equal(d.orca.automations.length, 1);
  assert.equal(d.home.read().pickup.automation, "auto-1");
  const made = d.orca.calls.find((a) => a[1] === "create")!;
  assert.equal(made[made.indexOf("--trigger") + 1], "*/10 * * * *");
  assert.match(made[made.indexOf("--precheck") + 1], /^ELECTRON_RUN_AS_NODE=1 '\/.*Orca' '\/.*core\/pickup\.ts'$/);
  await d["pickup.set"]({ on: false });
  assert.deepEqual(d.orca.automations, []);
  assert.equal(d.home.read().pickup.automation, undefined);
});

test("clearing away removes the workspace and the answers, and only after Orca agreed", async () => {
  const d = mount();
  await d["sheet.answer"](click);
  await d["quest.clear"]({ launch: "abc" });
  assert.equal(d.orca.count("worktree rm"), 1);
  assert.equal(d.stored.size, 0);
  assert.equal(d.home.read().launches.abc.cleared, true);
});

// A bar that kept its last count while Clyde can't be reached would say nothing needs you when nobody knows.
test("the status bar follows every read of the board, and says when there was none", async () => {
  const d = mount();
  await d["wall.read"]();
  assert.deepEqual([d.bar.at(-1).id, d.bar.at(-1).text, d.bar.at(-1).tone], ["clyde", "Clyde: 1 waits for you", "accent"]);
  const lost = desk({ storage: {}, panels: {}, host: { call: async (_: string, p: any) => void d.bar.push(p) } } as any, { clyde: async () => { throw new Error("Clyde answered with HTTP 503."); }, orca: d.orca.orca, home: d.home });
  await assert.rejects(lost["wall.read"](), /503/);
  assert.deepEqual([d.bar.at(-1).text, d.bar.at(-1).tooltip], ["Clyde: can't be reached", "Clyde answered with HTTP 503."]);
});

// A file outside every workspace makes Orca add a project for its folder. In the bot's folder the wall is a tab beside its chat.
test("the wall opens in the bot's own folder, and still opens once the bot is gone", async () => {
  const d = mount(), folder = botFolder(tempDir()), opened = () => d.orca.calls.filter((a) => a[1] === "open" && a[0] === "plugin").at(-1)!;
  await assert.rejects(d["bot.chat"](), /isn't a bot here yet/);
  assert.equal((await d["wall.read"]()).bot, false);
  d.home.change((s) => void (s.bot = { offered: [], name: "Clyde", folder }));
  assert.equal((await d["wall.read"]()).bot, true);
  await d["wall.show"]();
  assert.deepEqual(opened(), ["plugin", "open", "someone.clyde", "--editor", join(folder, "wall.clyde")]);
  assert.ok(existsSync(join(folder, "wall.clyde")));
  await d["bot.chat"]();
  assert.deepEqual(d.orca.calls.at(-1), ["bot", "chats", "open", "main", "--bot", "Clyde", "--focus"]);
  rmSync(folder, { recursive: true });
  await d["wall.show"]();
  assert.equal(opened()[4], join(d.home.dir, "Clyde/wall.clyde"));
});

// A comment has to open its code where the comment is. A sheet is written by an agent, so the name must stay in the workspace.
test("a comment's file opens at its line, and only a file in the workspace", async () => {
  const d = mount() as ReturnType<typeof mount> & Record<string, any>, ws = d.home.read().launches.abc.workspace!;
  assert.equal(typeof d["sheet.open"], "function", "the worker has no sheet.open");
  const open = (file: string, line?: number) => d["sheet.open"]({ launch: "abc", file, line });
  mkdirSync(join(ws, "src")), writeFileSync(join(ws, "src/connect.ts"), "x\n"), writeFileSync(join(d.home.dir, "secret.txt"), "secret");
  symlinkSync(join(d.home.dir, "secret.txt"), join(ws, "src/link.ts"));
  await open("src/connect.ts", 325);
  const call = d.orca.calls.find((a: string[]) => a[0] === "file" && a[1] === "open")!;
  assert.equal(call[2].endsWith("/src/connect.ts"), true);
  assert.deepEqual(call.slice(3), ["--line", "325", "--worktree", `path:${ws}`, "--focus"]);
  await open("src/connect.ts");
  assert.equal(d.orca.calls.filter((a: string[]) => a[1] === "open").at(-1)!.includes("--line"), false);
  for (const file of ["../secret.txt", join(d.home.dir, "secret.txt"), "src/link.ts"]) await assert.rejects(open(file, 1), /outside the workspace/, file);
  await assert.rejects(open("src/none.ts", 1), /isn't in the workspace/);
  await assert.rejects(open("src", 1), /isn't a file/);
  for (const line of [0, -3, 1.5, "7; rm" as unknown as number]) await assert.rejects(open("src/connect.ts", line), /line/);
  assert.equal(d.orca.count("file open"), 2);
});

// On Dec 23 a tour's server had stopped and the link opened on nothing. Check a tour opens only on this computer, and that a
// stopped one says so.
test("a tour opens only from this computer, and says when its server has stopped", async () => {
  const shown: string[] = [];
  let up = true;
  const d = mount([], {}, { up: async () => up, show: async (url: string) => void shown.push(url) }) as ReturnType<typeof mount> & Record<string, any>;
  assert.equal(typeof d["sheet.open"], "function", "the worker has no sheet.open");
  const open = (url: string) => d["sheet.open"]({ launch: "abc", url });
  await open("http://127.0.0.1:4801/"), await open("http://localhost:4801/");
  assert.deepEqual(shown, ["http://127.0.0.1:4801/", "http://localhost:4801/"]);
  for (const url of ["https://127.0.0.1:4801/", "https://example.com/", "http://127.0.0.1.example.com/", "file:///etc/passwd", "http://user@127.0.0.1:4801/", "javascript:alert(1)", "not a url"]) await assert.rejects(open(url), /this computer/, url);
  up = false;
  await assert.rejects(open("http://127.0.0.1:4801/"), /has stopped/);
  assert.equal(shown.length, 2);
});

test("a sheet opens files in the quest's other repos, and clearing it away takes all its workspaces", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!, other = mkdtempSync(join(d.home.dir, "ws-")), opened = () => d.orca.calls.filter((a) => a[0] === "file").at(-1)!;
  writeFileSync(join(ws, "a.ts"), ""), writeFileSync(join(other, "b.ts"), ""), writeFileSync(join(d.home.dir, "secret.txt"), "");
  d.home.change((s) => void (s.launches.abc.more = [{ repo: "acme/tea-pot", path: other }]));
  await d["sheet.open"]({ launch: "abc", file: "a.ts" });
  assert.ok(opened().includes(`path:${ws}`));
  for (const file of ["tea-pot/b.ts", join(other, "b.ts")]) {
    await d["sheet.open"]({ launch: "abc", file, line: 3 });
    assert.ok(opened()[2].endsWith("/b.ts") && opened().includes(`path:${other}`), file);
  }
  await assert.rejects(d["sheet.open"]({ launch: "abc", file: "tea-pot/../secret.txt" }), /outside the workspace/);
  await d["quest.clear"]({ launch: "abc" });
  assert.deepEqual(d.orca.calls.filter((a) => a[1] === "rm").map((a) => a.at(-1)), [`path:${other}`, `path:${ws}`]);
});

test("a stale restart cannot release a newer claim or interrupt a resumed chat", async () => {
  for (const change of ["replacement", "reclaim", "renewal", "working", "done"]) {
    const d = mount();
    const { claim } = await d["sheet.read"]({ launch: "abc" });
    if (change === "renewal") {
      d.orca.agents.length = 0;
      d.clyde.by(7).claim_revision = "42";
    } else if (change === "reclaim") {
      d.orca.agents.length = 0;
      d.clyde.by(7).claimed_by = "codex";
    } else if (change === "replacement") {
      d.orca.agents.length = 0;
      d.clyde.by(7).started_at = "2026-12-23T11:00:00.000Z";
    } else if (change === "working") d.orca.agents[0].state = "working";
    else d.clyde.by(7).state = "done";
    await assert.rejects(d["quest.restart"]({ launch: "abc", claim }), /refresh/i);
    assert.deepEqual(d.clyde.calls.filter(([tool]) => tool !== "list_quests"), []);
  }
});

test("two panels restarting a missing chat release the claim only once", async () => {
  const checkout = join(tempDir(), "b");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  const d = mount([], { repos: [{ id: "r", path: checkout }], create: () => ({ ok: false, sure: true, error: "No workspace" }) });
  d.clyde.by(7).project = "b";
  d.orca.agents.length = 0;
  const { claim } = await d["sheet.read"]({ launch: "abc" });
  const restart = () => d["quest.restart"]({ launch: "abc", claim });
  const results = await Promise.allSettled([restart(), restart()]);
  const restarts = d.clyde.calls.filter(([tool]) => tool === "restart_quest");
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0][1].revision, "41");
  assert.equal(d.clyde.calls.some(([tool]) => tool === "move_quest"), false);
  assert.equal(results[0].status === "fulfilled" && results[0].value.state, "refused");
  assert.equal(d.orca.count("worktree create"), 1);
  assert.equal(results[1].status, "rejected");
  await assert.rejects(restart(), /refresh/i);
});

test("a stale sheet without comment text must reload before sending", async () => {
  const d = mount();
  await assert.rejects(d["sheet.answer"]({ ...click, held: ["step"] }), /reload/i);
  assert.equal(d.orca.count("agent send"), 0);
});

test("restart checks for a resumed chat after waiting for the launch lock", async () => {
  const checkout = join(tempDir(), "b");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  const d = mount([], { repos: [{ id: "r", path: checkout }], create: () => ({ ok: false, sure: true, error: "No workspace" }) });
  d.clyde.by(7).project = "b";
  const chat = d.orca.agents.pop()!;
  const { claim } = await d["sheet.read"]({ launch: "abc" });
  const lock = d.home.locked;
  d.home.locked = async (work) => {
    d.orca.agents.push({ ...chat, state: "working" });
    return lock(work);
  };
  await assert.rejects(d["quest.restart"]({ launch: "abc", claim }), /refresh/i);
  assert.equal(d.clyde.by(7).claimed_by, "claude");
  assert.equal(d.orca.count("worktree create"), 0);
  assert.deepEqual(d.clyde.calls.filter(([tool]) => tool !== "list_quests"), []);
});

test("a restart and a reply cannot both leave the same worker", async () => {
  for (const first of ["reply", "restart"]) {
    const accepted = Promise.withResolvers<Reply>(), sending = Promise.withResolvers<void>();
    const d = mount([], { send: () => (sending.resolve(), accepted.promise) });
    d.orca.agents.length = 0;
    const { claim } = await d["sheet.read"]({ launch: "abc" });
    const restart = () => d["quest.restart"]({ launch: "abc", claim });
    if (first === "reply") {
      const sent = d["sheet.answer"](click);
      await sending.promise;
      await assert.rejects(restart(), /refresh/i);
      accepted.resolve({ ok: true, result: { status: "accepted" } });
      assert.equal((await sent).phase, "sent");
      await assert.rejects(restart(), /refresh/i);
    } else {
      const attempt = restart();
      await assert.rejects(d["sheet.answer"](click), /restarting/i);
      assert.equal(d.orca.count("agent send"), 0);
      await attempt;
    }
    assert.equal(d.clyde.by(7).claimed_by, "claude");
  }
});

function commitFixture(workspace: string) {
  writeSheet(workspace, ["example", "first", "second", "denied", "lost"].map((command) => ({ type: "action", command })));
  execFileSync("git", ["init", "-q", workspace]);
  writeFileSync(join(workspace, "work"), "seen");
  execFileSync("git", ["-C", workspace, "add", "work"]);
  execFileSync("git", ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "t"]);
}

test("a restart cannot leave an approval behind or interrupt one being sent", async () => {
  let result: Reply = { ok: true, result: { status: "accepted" } };
  const sending = Promise.withResolvers<void>(), accepted = Promise.withResolvers<Reply>();
  let first = true;
  const d = mount([], { send: () => first ? (first = false, sending.resolve(), accepted.promise) : result }), workspace = realpathSync(d.home.read().launches.abc.workspace!);
  commitFixture(workspace);
  d.orca.agents.length = 0;
  const { claim } = await d["sheet.read"]({ launch: "abc" });
  const restart = () => d["quest.restart"]({ launch: "abc", claim });
  const approve = (text: string) => d["sheet.approve"]({ launch: "abc", key: text, text });
  const allowed = (text: string) => isApproved(d.home.approvals, workspace, text);
  const attempt = restart();
  await assert.rejects(approve("first"), /restarting/);
  assert.equal(allowed("first"), false);
  assert.equal(d.orca.count("agent send"), 0);
  await attempt;

  const grant = approve("second");
  await sending.promise;
  // A guard can consume the grant before Orca acknowledges the message. A concurrent click must not renew it.
  assert.equal(useApproval(d.home.approvals, workspace, "second", "guard", () => false), "used");
  const duplicate = approve("second");
  assert.equal(allowed("second"), false);
  await assert.rejects(restart(), /reply|refresh/i);
  accepted.resolve(result);
  assert.equal((await grant).phase, "sent");
  assert.equal((await duplicate).phase, "sent");
  assert.equal(d.orca.count("agent send"), 1);
  await approve("second"); // A deliberate, later click grants it again.
  const retry = restart();
  await assert.rejects(approve("second"), /restarting/);
  await assert.rejects(retry, /refresh/i);
  assert.equal(allowed("second"), true);
  for (const sure of [true, false]) {
    result = { ok: false, sure, error: "No answer" };
    const text = sure ? "denied" : "lost";
    assert.equal((await approve(text)).phase, sure ? "refused" : "unsure");
    assert.equal(allowed(text), !sure);
  }
});

test("a replaced or released sheet keeps its history but cannot wake the old chat or grant permission", async () => {
  const d = mount();
  commitFixture(d.home.read().launches.abc.workspace!);
  await d["sheet.hold"]({ launch: "abc", key: "comment", said: "Keep this" });
  for (const change of [{ started_at: "2026-12-23T12:00:00.000Z" }, { state: "open", started_at: null }, { state: "done", started_at: "2026-12-23T10:00:00.000Z" }]) {
    Object.assign(d.clyde.by(7), change);
    const old = await d["sheet.read"]({ launch: "abc" });
    assert.equal(old.linked, false);
    assert.equal(old.answers.comment.said, "Keep this");
    await assert.rejects(d["sheet.answer"](click), /current/i);
    await assert.rejects(d["quest.reply"]({ launch: "abc" }), /current/i);
    await assert.rejects(d["sheet.approve"]({ launch: "abc", key: "action", text: "example" }), /current/i);
    assert.equal(d.orca.count("agent send"), 0);
  }
});

test("Carry on reserves the reply before reading the chat", async () => {
  const d = mount();
  d.orca.agents.length = 0;
  const { claim } = await d["sheet.read"]({ launch: "abc" });
  const answer = d["quest.reply"]({ launch: "abc" });
  await assert.rejects(d["quest.restart"]({ launch: "abc", claim }), /reply/i);
  assert.equal((await answer).phase, "sent");
  assert.equal(d.orca.count("agent send"), 1);
});

test("only identical replies can share a receipt, even when the button is the same", async () => {
  for (const kind of ["reply", "start"]) {
    const d = mount();
    const press = (words: string) => kind === "reply" ? d["quest.reply"]({ launch: "abc", said: words })
      : d["sheet.answer"]({ ...click, said: "start", message: words });
    const first = press("Blue"), same = press("Blue");
    await assert.rejects(press("Red"), /not sent/i);
    assert.deepEqual(await first, await same);
    assert.equal(d.orca.count("agent send"), 1);
    assert.match(d.orca.calls.find((a) => a[1] === "send")![3], /Blue/);
  }
});

test("a permission stays bound to the files seen at click time", async () => {
  const d = mount(), workspace = realpathSync(d.home.read().launches.abc.workspace!);
  commitFixture(workspace);
  const answer = d["sheet.approve"]({ launch: "abc", key: "k", text: "example" });
  writeFileSync(join(workspace, "work"), "unseen");
  assert.equal((await answer).phase, "refused");
  assert.equal(isApproved(d.home.approvals, workspace, "example"), false);
  assert.equal(d.orca.count("agent send"), 0);
});

test("a replacement while saving the click prevents the send", async () => {
  const d = mount(), save = d.host.storage.set;
  d.host.storage.set = async (key, value) => {
    d.clyde.by(7).started_at = "2026-12-24T12:00:00.000Z";
    await save(key, value);
  };
  await assert.rejects(d["sheet.answer"](click), /current/i);
  assert.equal(d.orca.count("agent send"), 0);
});

test("failure to save the receipt cannot leave refused permission or misreport an accepted send", async () => {
  for (const ok of [true, false]) {
    const d = mount([], { send: () => ok ? { ok: true, result: { status: "accepted" } } : { ok: false, sure: true, error: "No" } });
    const ws = realpathSync(d.home.read().launches.abc.workspace!), save = d.host.storage.set;
    commitFixture(ws);
    d.host.storage.set = async (key, value) => {
      if ((value as Answers).k.phase !== "sending") throw new Error("Storage failed");
      await save(key, value);
    };
    const answer = await d["sheet.approve"]({ launch: "abc", key: "k", text: "example" });
    assert.equal(isApproved(d.home.approvals, ws, "example"), ok);
    assert.equal(answer.phase, ok ? "sent" : "refused");
    assert.match(answer.error!, /save/i);
    assert.equal(d.orca.count("agent send"), 1);
  }
});

test("a changed sheet cannot send a stale answer or approve a removed command", async () => {
  const ask = { type: "decision", question: "Who owns it?" }, key = answerKey("decision", ask.question);
  for (const replacement of [
    (ws: string) => writeSheet(ws, [ask, ask]),
    (ws: string) => writeSheet(ws, [{ ...ask, question: "Which line?" }]),
    (ws: string) => writeSheet(ws, [ask], { launch: "other" }),
    (ws: string) => writeSheet(ws, [ask], { quest: 8 }),
    (ws: string) => rmSync(join(ws, ".clyde/quest-7.clyde")),
  ]) {
    const d = mount(), ws = d.home.read().launches.abc.workspace!, save = d.host.storage.set;
    writeSheet(ws, [ask]);
    d.host.storage.set = async (k, value) => {
      if ((value as Answers)[key]?.phase === "sending") replacement(ws);
      await save(k, value);
    };
    await assert.rejects(d["sheet.answer"]({ ...click, key }), /sheet/i);
    assert.equal(d.orca.count("agent send"), 0);
    assert.equal((await d["sheet.read"]({ launch: "abc" })).answers[key], undefined);
    d.host.storage.set = save;
    writeSheet(ws, [ask]);
    assert.equal((await d["sheet.answer"]({ ...click, key })).phase, "sent");
  }
  const d = mount(), ws = realpathSync(d.home.read().launches.abc.workspace!), save = d.host.storage.set;
  commitFixture(ws);
  d.host.storage.set = async (k, value) => {
    writeSheet(ws, [{ type: "action", command: "other" }]);
    await save(k, value);
  };
  await assert.rejects(d["sheet.approve"]({ launch: "abc", key: answerKey("action", "example"), text: "example" }), /sheet/i);
  assert.equal(isApproved(d.home.approvals, ws, "example"), false);
  assert.equal(d.orca.count("agent send"), 0);
});

test("a Start from an old view cannot skip a new question or start a revised plan", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!;
  const start = { launch: "abc", key: answerKey("step", "start", "Read"), said: "start", message: "start." };
  writeSheet(ws, [{ type: "decision", question: "Which file?" }], { plan: [{ name: "Read" }] });
  await assert.rejects(d["sheet.answer"](start), /sheet/i);
  writeSheet(ws, [], { plan: [{ name: "Publish" }] });
  await assert.rejects(d["sheet.answer"](start), /sheet/i);
  assert.equal(d.orca.count("agent send"), 0);
  writeSheet(ws, [], { plan: [{ name: "Read" }] });
  assert.equal((await d["sheet.answer"](start)).phase, "sent");
});

test("only the misnumbered file in the current workspace can ask its chat for a correction", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!, read = () => d["sheet.read"]({ launch: "abc", quest: 8 });
  assert.equal((await read()).linked, false, "stray copy");
  writeSheet(ws, [], { launch: "other", quest: 8 });
  assert.equal((await read()).linked, false, "another launch");
  writeSheet(ws, [], { quest: 9 });
  assert.equal((await read()).linked, false, "another incorrect number");
  writeSheet(ws, [], { quest: 8 });
  const current = await read();
  assert.ok(current.linked && current.repair?.includes('Set "quest" to 7.'));
  assert.equal((await d["wall.read"]()).waits.abc.kind, "reply");
  assert.equal(d.orca.count("agent send"), 0);
});

test("the wall reads how a clone goes, and asking twice clones once", async () => {
  const d = mount(), asked: string[] = [];
  let end: (e?: Error) => void = () => {};
  const it = desk(d.host as any, { clyde: d.clyde.clyde, orca: d.orca.orca, home: d.home, clone: (slug) => new Promise<void>((ok, no) => (asked.push(slug), end = (e) => (e ? no(e) : ok()))) } as Parameters<typeof desk>[1]);
  const clones = async () => onlyJson(await it["wall.read"]()).clones, tick = () => new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await it["repo.clone"]({ repo: "https://github.com/Clyde-Tests/Nowhere" }), { repo: "clyde-tests/nowhere" });
  await it["repo.clone"]({ repo: "clyde-tests/nowhere" });
  assert.deepEqual([await clones(), asked], [{ "clyde-tests/nowhere": null }, ["clyde-tests/nowhere"]]);
  end(new Error("No network.")), await tick();
  assert.deepEqual(await clones(), { "clyde-tests/nowhere": "No network." });
  await it["repo.clone"]({ repo: "clyde-tests/nowhere" }), await tick(), end(), await tick();
  assert.deepEqual(await clones(), {});
  await assert.rejects(it["repo.clone"]({ repo: "nowhere" }), /owner\/repo/);
});

// The person told the bot to handle a quest. Its answers go the same way as clicks, and the chat hears who gave them.
test("the bot lists a sheet's questions and answers them for the person", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!, answer = d["bot.answer"];
  execFileSync("git", ["init", "-q", ws]), execFileSync("git", ["-C", ws, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
  writeSheet(ws, [{ type: "decision", question: "Which one?", options: [{ label: "Red", text: "Warm" }, { label: "Blue" }] }, { type: "action", command: "git push", why: "Ships it." }]);
  const list = await answer({ quest: 7 }), [ask, run] = [...list.matchAll(/^([0-9a-f]{6}) /gm)].map((m) => m[1]);
  assert.match(list, /1\. Red: Warm/);
  await assert.rejects(answer({ quest: 7, code: ask, pick: "3" }), /1 to 2/);
  await assert.rejects(answer({ quest: 7, code: run, pick: "1" }), /approve or no/);
  await assert.rejects(answer({ quest: 8 }), /never started/);
  assert.equal(await answer({ quest: 7, code: ask, pick: "1" }), "Sent to #7: Red");
  assert.equal(await answer({ quest: 7, code: run, pick: "approve" }), "Sent to #7: approve");
  assert.ok(isApproved(d.home.approvals, realpathSync(ws), "git push"));
  const sent = d.orca.calls.filter((c: string[]) => c[0] === "agent" && c[1] === "send").map((c: string[]) => c[3]);
  assert.equal(sent.length, 2);
  for (const text of sent) assert.match(text, /Clyde's bot answered this for the person/);
  await assert.rejects(answer({ quest: 7, code: ask, pick: "2" }), /isn't open any more/);
  assert.match(await answer({ quest: 7 }), /Nothing on #7's sheet/);
});

// A quest whose claim ran out refused every answer the bot gave, and the bot had no way to press Carry on.
test("the bot tells a chat whose claim ran out to take its quest back, then answers it", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!, answer = d["bot.answer"];
  writeSheet(ws, [{ type: "decision", question: "Which one?", options: [{ label: "Red" }, { label: "Blue" }] }]);
  const code = (await answer({ quest: 7 })).match(/^([0-9a-f]{6}) /m)![1];
  Object.assign(d.clyde.by(7), { state: "open", claimed_by: null, stopped_at: "2026-12-23T18:00:00.000Z" });
  await assert.rejects(answer({ quest: 7, code, pick: "1" }));
  assert.match(await answer({ quest: 7, code: "carry-on" }), /Told #7's chat/);
  const sent = d.orca.calls.filter((c: string[]) => c[0] === "agent" && c[1] === "send");
  assert.equal(sent.length, 1);
  assert.match(sent[0][3], /claim_quest, id 7/);
  assert.match(sent[0][3], /Clyde's bot answered this for the person/);
  Object.assign(d.clyde.by(7), { state: "claimed", claimed_by: "claude" });
  assert.equal(await answer({ quest: 7, code, pick: "1" }), "Sent to #7: Red");
});

// A chat that took its quest back by itself cleared the board's start time, and its sheet then refused every answer.
test("carry-on ties a sheet to its chat again after the chat reclaimed the quest by itself", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!, answer = d["bot.answer"];
  writeSheet(ws, [{ type: "decision", question: "Which one?", options: [{ label: "Red" }, { label: "Blue" }] }]);
  const code = (await answer({ quest: 7 })).match(/^([0-9a-f]{6}) /m)![1], sends = () => d.orca.calls.filter((c: string[]) => c[0] === "agent" && c[1] === "send");
  Object.assign(d.clyde.by(7), { started_at: null, started_from: null });
  await assert.rejects(answer({ quest: 7, code, pick: "1" }), /current chat/);
  // Two chats started for one quest: nobody can tell whose claim it is.
  d.home.change((s) => void (s.launches.other = { ...s.launches.abc, id: "other", startedAt: "2026-12-23T09:00:00.000Z", chat: "chat-2" }));
  await assert.rejects(answer({ quest: 7, code: "carry-on" }), /current chat/);
  d.home.change((s) => void delete s.launches.other);
  await answer({ quest: 7, code: "carry-on" });
  assert.match(sends()[0][3], /claim_quest, id 7.*another chat has it/s);
  assert.equal(await answer({ quest: 7, code, pick: "1" }), "Sent to #7: Red");
  // A later start belongs to another chat, so this one is out again.
  d.clyde.by(7).started_at = "2026-12-23T20:00:00.000Z";
  await assert.rejects(answer({ quest: 7, code: "carry-on" }), /current chat/);
  assert.equal(sends().length, 2);
});

test("bots.read returns plain JSON for bots, and bots.openChat validates inputs before calling Orca", async () => {
  const baseOrca = fakeOrca();
  const orca: typeof baseOrca.orca = async (args) => {
    if (args[0] === "bot" && args[1] === "list") return { ok: true, result: { bots: [{ id: "b1", name: "Web Engineer", agent: "antigravity", paused: false, chats: { count: 2, home: true } }] } };
    if (args[0] === "bot" && args[1] === "chats" && args[2] !== "open") {
      return {
        ok: true,
        result: {
          bot: "Web Engineer",
          chats: [
            { id: "c1", title: "Home", home: true, closed: false, lastTurn: { state: "settled", at: 1000 } },
            { id: "c-closed", title: "Closed task", home: false, closed: true, lastTurn: { state: "settled", at: 900 } },
          ],
        },
      };
    }
    if (args[0] === "bot" && args[1] === "item" && args[2] === "list") return { ok: true, result: { botId: "b1", botName: "Web Engineer", items: [] } };
    if (args[0] === "bot" && args[1] === "tools") return { ok: true, result: { agent: "antigravity", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } };
    return baseOrca.orca(args);
  };
  const d = mount();
  const it = desk(d.host as any, { clyde: d.clyde.clyde, orca, home: d.home }) as Record<string, (i: any) => Promise<any>>;
  const data = onlyJson(await it["bots.read"]({}));
  assert.equal(data.bots.length, 1);
  assert.equal(data.bots[0].name, "Web Engineer");
  assert.equal(data.bots[0].clydeAccess.state, "missing");

  await it["bots.openChat"]({ bot: "Web Engineer", chatId: "c1" });
  assert.deepEqual(baseOrca.calls.at(-1), ["bot", "chats", "open", "c1", "--bot", "Web Engineer", "--focus"]);

  for (const bad of [
    { bot: "", chatId: "c1" },
    { bot: 123, chatId: "c1" },
    { bot: "Web Engineer", chatId: null },
    { bot: "Web\nEngineer", chatId: "c1" },
    { bot: "Web Engineer", chatId: "c1\n" },
    { bot: "--help", chatId: "c1" },
    { bot: "Web Engineer", chatId: "--focus" },
    { bot: "Unknown", chatId: "c1" },
    { bot: "Web Engineer", chatId: "missing" },
    { bot: "Web Engineer", chatId: "c-closed" },
  ]) {
    await assert.rejects(it["bots.openChat"](bad));
  }
});
