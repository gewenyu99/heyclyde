import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Reply } from "../core/cli.ts";
import { sheetPath } from "../core/prompt.ts";
import { openRecord } from "../core/record.ts";
import type { Answers } from "../core/sheet.ts";
import type { Launch, Quest } from "../core/wall.ts";
import { desk } from "../worker.ts";
import { botFolder, fakeClyde, fakeOrca, onlyJson, quest, tempDir, tempHome } from "./fakes.ts";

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
  const clyde = fakeClyde([quest(7, { state: "claimed", claimed_by: "claude", started_at, started_from: "pile" }), ...more]);
  const launch: Launch = { id: "abc", quest: 7, title: "Quest 7", startedAt: started_at, from: "pile", phase: "started", name: "n", workspace: mkdtempSync(join(home.dir, "ws-")), chat: "chat-1" };
  home.change((s) => void (s.launches.abc = launch));
  orca.agents.push({ orcaSessionId: "chat-1", kind: "chat", state: "done", worktreeId: "r::/ws/n" });
  const chats = join(home.dir, "chats"), record = openRecord({ claude: chats, codex: join(home.dir, "none") });
  return { ...desk(host as any, { clyde: clyde.clyde, orca: orca.orca, home, record, ...(web ? { web } : {}) } as Parameters<typeof desk>[1]), chats, stored, posts, bar, orca, home, clyde };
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

// The sheet says which step runs, but not since when, so the desk keeps that itself.
test("each step's log is what the chat did while it ran, and a long one comes in parts", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!, sheet = join(ws, sheetPath(7)), folder = join(d.chats, realpathSync(ws).replace(/[^A-Za-z0-9]/g, "-"));
  const time = (minute: number) => new Date(Date.parse("2026-12-23T10:00:00.000Z") + minute * 60_000);
  const step = async (minute: number, ...states: string[]) => {
    writeFileSync(sheet, JSON.stringify({ kind: "sheet", quest: 7, launch: "abc", title: "t", plan: states.map((state, i) => ({ id: `s${i}`, skill: "code", name: `Step ${i}`, how: "h", ends: "e", state })), blocks: [] }));
    utimesSync(sheet, time(minute), time(minute));
    await d["sheet.follow"]();
  };
  mkdirSync(join(ws, ".clyde"), { recursive: true }), mkdirSync(folder, { recursive: true });
  await step(1, "next", "next");
  assert.equal(d.stored.has("trail:abc"), false, "nothing runs yet");
  await step(10, "now", "next"), await step(12, "now", "next"), await step(20, "done", "now");
  writeFileSync(sheet, "{ half"), utimesSync(sheet, time(30), time(30));
  const ran = (minute: number, id: string, command: string) => JSON.stringify({ type: "assistant", timestamp: time(minute).toISOString(), message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } }) + "\n";
  writeFileSync(join(folder, "s.jsonl"), ran(5, "a", "first") + ran(11, "b", "in s0") + Array.from({ length: 300 }, (_, i) => ran(21, `c${i}`, `${i} ${"x".repeat(300)}`)).join(""));
  assert.deepEqual(onlyJson(await d["sheet.steps"]({ launch: "abc" })), { counts: { "": 1, s0: 1, s1: 300 } });
  assert.deepEqual(onlyJson(await d["sheet.did"]({ launch: "abc", steps: ["s0"] })).did.map((e) => e.cmd), ["in s0"]);
  const got: string[] = [];
  for (let more = true, parts = 0; more; parts++) {
    const part = onlyJson(await d["sheet.did"]({ launch: "abc", steps: ["s1"], from: got.length }));
    assert.ok(parts < 10 && Buffer.byteLength(JSON.stringify(part)) < 60_000);
    got.push(...part.did.map((e) => e.id)), more = part.more;
  }
  assert.deepEqual(got, Array.from({ length: 300 }, (_, i) => `c${i}`));
  assert.equal(onlyJson(await d["sheet.output"]({ launch: "abc", id: "b" })).text, "It hasn't finished yet.");
  await assert.rejects(d["sheet.output"]({ launch: "abc", id: "zzz" }), /record/);
  assert.deepEqual(d.stored.get("trail:abc").map((t: any) => [t.at, t.step]), [[time(10).toISOString(), "s0"], [time(20).toISOString(), "s1"]]);
  await d["quest.clear"]({ launch: "abc" });
  assert.equal(d.stored.has("trail:abc"), false);
});

test("a step's result opens in Orca only when it's a file of the workspace or a web link", async () => {
  const d = mount(), ws = realpathSync(d.home.read().launches.abc.workspace!), opened = () => d.orca.calls.at(-1);
  writeFileSync(join(ws, "a.md"), "# Hi"), writeFileSync(join(d.home.dir, "secret.txt"), "secret");
  assert.deepEqual(onlyJson(await d["sheet.made"]({ launch: "abc", named: [] })), { commits: [], agents: [] });
  assert.deepEqual(onlyJson(await d["sheet.file"]({ launch: "abc", file: "a.md" })), { kind: "text", text: "# Hi", cut: false });
  await d["sheet.open"]({ launch: "abc", file: "a.md" });
  assert.deepEqual(opened()!.slice(0, 3), ["file", "open", join(ws, "a.md")]);
  await d["sheet.open"]({ launch: "abc", link: "https://example.com/pull/1" });
  assert.deepEqual(opened()!.slice(0, 4), ["tab", "create", "--url", "https://example.com/pull/1"]);
  const calls = d.orca.calls.length;
  for (const what of [{ file: "../secret.txt" }, { file: "none.md" }, {}, { link: "file:///etc/hosts" }, { link: "javascript:alert(1)" }, { link: "not a link" }, { link: "https://user@example.com/" }]) await assert.rejects(d["sheet.open"]({ launch: "abc", ...what }));
  assert.equal(d.orca.calls.length, calls, "none of them reached Orca");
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
  await d["sheet.answer"](click);
  assert.equal(d.orca.count("agent send"), 1);
  await d["sheet.answer"]({ ...click, said: "Fix it" });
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
  const all = { launch: "abc", key: "go", said: "start", message: "start.", held: ["s1", "s2"] };
  answer = { ok: false, sure: true, error: "This chat is closed." };
  await d["sheet.answer"](all);
  assert.deepEqual(phases(), { s1: "held", s2: "held", go: "refused" });
  answer = undefined;
  await d["sheet.answer"](all);
  assert.deepEqual(phases(), { s1: "sent", s2: "sent", go: "sent" });
  assert.equal(d.orca.count("agent send"), 2);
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

// One line bigger than a part came back as no lines and "more", and the page asked for it for ever.
test("a log line bigger than one part still reaches the page", async () => {
  const d = mount(), ws = d.home.read().launches.abc.workspace!, folder = join(d.chats, realpathSync(ws).replace(/[^A-Za-z0-9]/g, "-"));
  writeFileSync(join(ws, ".clyde-sheet"), ""), mkdirSync(join(ws, ".clyde"), { recursive: true }), mkdirSync(folder, { recursive: true });
  const sheet = join(ws, sheetPath(7)), at = new Date("2026-12-23T10:01:00.000Z");
  writeFileSync(sheet, JSON.stringify({ kind: "sheet", quest: 7, launch: "abc", title: "t", plan: [{ id: "s0", skill: "code", name: "Step", how: "h", ends: "e", state: "now" }], blocks: [] }));
  utimesSync(sheet, at, at);
  await d["sheet.follow"]();
  writeFileSync(join(folder, "one.jsonl"), JSON.stringify({ type: "assistant", timestamp: "2026-12-23T10:02:00.000Z", message: { content: [{ type: "tool_use", id: "big", name: "Bash", input: { command: "true", description: "x".repeat(60_000) } }] } }) + "\n");
  const got = await d["sheet.did"]({ launch: "abc", steps: ["s0"] });
  assert.deepEqual([got.did.length, got.more], [1, false]);
});
