// What used to strand a quest or start it twice: a claim that ran out, an answer that got lost, a lock nobody holds.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { connectClyde } from "../core/clyde.ts";
import { answerKey } from "../core/sheet.ts";
import { start } from "../core/start.ts";
import { type Launch, type Quest } from "../core/wall.ts";
import { desk } from "../worker.ts";
import { fakeClyde, fakeOrca, onlyJson, quest, REPOS, tempDir, tempHome } from "./fakes.ts";

const HOUR = 3_600_000, ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const LOST = () => ({ ok: false as const, sure: false, error: "Orca didn't answer." });

/** One quest this desk started 5 hours ago, whose chat still stands in Orca. */
function mount(more: Partial<Quest> = {}, answers: Parameters<typeof fakeOrca>[0] = {}, launch: Partial<Launch> = {}) {
  const workspace = realpathSync(tempDir()), startedAt = ago(5 * HOUR), stored = new Map<string, any>();
  const clyde = fakeClyde([quest(1, { state: "claimed", claimed_by: "claude", claim_revision: "41", started_at: startedAt, started_from: "desk", lease_until: ago(-HOUR), ...more })]);
  const orca = fakeOrca(answers), home = tempHome();
  home.change((s) => void (s.launches.one = { id: "one", quest: 1, title: "Quest 1", startedAt, from: "desk", phase: "started", name: "n", workspace, chat: "chat-1", ...launch }));
  orca.agents.push({ orcaSessionId: "chat-1", kind: "chat", state: "done", worktreeId: `r::${workspace}`, lastAssistantMessage: "Press Start." });
  mkdirSync(join(workspace, ".clyde"));
  writeFileSync(join(workspace, ".clyde/quest-1.clyde"), JSON.stringify({ kind: "sheet", quest: 1, launch: "one", title: "t", plan: [{ id: "a", name: "A", state: "next" }], blocks: [{ type: "action", command: "boil the kettle", why: "Tea." }] }));
  const host = {
    storage: { get: async (k: string) => structuredClone(stored.get(k) ?? null), set: async (k: string, v: unknown) => void stored.set(k, structuredClone(onlyJson(v))), delete: async (k: string) => void stored.delete(k) },
    panels: { post() {} }, host: { call: async () => ({}) },
  };
  const page = desk(host as any, { clyde: clyde.clyde, orca: orca.orca, home });
  const deps = { clyde: clyde.clyde, orca: orca.orca, home, repos: REPOS, freeGb: () => 100, guard: () => {}, codex: async () => null as string | null };
  return { ...page, clyde, orca, home, deps, workspace, stored, q: () => clyde.by(1), sent: () => orca.calls.filter((a) => a[1] === "send").map((a) => a[3]) };
}
const LAPSED = { state: "open", claimed_by: null, lease_until: null, claim_revision: undefined, stopped_at: ago(60_000) };
const read = (d: ReturnType<typeof mount>) => d["sheet.read"]({ launch: "one", quest: 1 });

test("a quest whose claim ran out carries on in the same chat, and its sheet can be answered again", async () => {
  const d = mount(LAPSED);
  await d["sheet.hold"]({ launch: "one", key: "note", said: "Keep this" });
  const before = await read(d);
  assert.deepEqual([before.stamp, before.linked, before.carry], ["STOPPED EARLY", false, true]);
  assert.equal((await d["quest.reply"]({ launch: "one" })).phase, "sent");
  assert.match(d.sent()[0], /claim_quest, id 1\b[\s\S]*refused[\s\S]*stop[\s\S]*carry on/i);
  // As pile.ts's claim does: a start that hasn't stopped keeps its time.
  assert.equal(d.q().stopped_at, null);
  Object.assign(d.q(), { state: "claimed", claimed_by: "claude" });
  const after = await read(d);
  assert.equal(after.linked, true);
  assert.equal(after.answers.note.said, "Keep this");
  assert.equal((await d["sheet.answer"]({ launch: "one", key: "k", said: "Blue", message: "Blue" })).phase, "sent");
  assert.deepEqual([d.orca.count("agent launch"), d.orca.count("worktree create"), Object.keys(d.home.read().launches)], [0, 0, ["one"]]);
});

test("a start whose chat never claimed it can carry on after its ten minutes", async () => {
  const d = mount({ ...LAPSED, stopped_at: null });
  assert.equal((await read(d)).carry, true);
  assert.equal((await d["quest.reply"]({ launch: "one" })).phase, "sent");
  assert.equal(d.orca.count("agent launch"), 0);
});

test("only Carry on works until the chat has the quest back", async () => {
  const d = mount(LAPSED);
  execFileSync("sh", ["-c", "git init -q && git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -q --allow-empty -m t"], { cwd: d.workspace });
  const approve = () => d["sheet.approve"]({ launch: "one", key: answerKey("action", "boil the kettle"), text: "boil the kettle" });
  await assert.rejects(approve(), /current chat/);
  await assert.rejects(d["sheet.answer"]({ launch: "one", key: "k", said: "Blue", message: "Blue" }), /current chat/);
  await d["quest.reply"]({ launch: "one" });
  await assert.rejects(approve(), /hasn't claimed/);
  await assert.rejects(d["sheet.answer"]({ launch: "one", key: "k", said: "Blue", message: "Blue" }), /hasn't claimed/);
  assert.equal(d.sent().length, 1);
});

test("Carry on wakes nobody when the quest has another chat, or its own is gone", async () => {
  const taken = mount(LAPSED), clyde = taken.clyde.clyde;
  // Another agent claims it between the desk's look and its start.
  const page = desk({ storage: { get: async () => null, set: async () => {}, delete: async () => {} }, panels: { post() {} }, host: { call: async () => ({}) } } as any, {
    orca: taken.orca.orca, home: taken.home,
    clyde: async (tool, args) => (tool === "start_quest" && Object.assign(taken.q(), { state: "claimed", claimed_by: "someone", started_at: null, stopped_at: null }), clyde(tool, args)),
  });
  await assert.rejects(page["quest.reply"]({ launch: "one" }), /someone/);
  const gone = mount(LAPSED), other = mount({ ...LAPSED, started_at: ago(HOUR) }), done = mount({ ...LAPSED, state: "done" });
  gone.orca.agents.length = 0;
  assert.equal((await read(gone)).carry, undefined);
  await assert.rejects(gone["quest.reply"]({ launch: "one" }), /chat is gone/);
  assert.equal(gone.q().stopped_at !== null, true, "the quest stays as it was, so a new chat can start at once");
  for (const d of [other, done]) await assert.rejects(d["quest.reply"]({ launch: "one" }), /current chat/);
  for (const d of [taken, gone, other, done]) assert.deepEqual(d.sent(), []);
});

test("a chat Orca never confirmed is found by reading the wall or the sheet, and nothing starts", async () => {
  for (const look of ["wall.read", "sheet.read"] as const) {
    const d = mount({}, { launch: LOST }, { phase: "unconfirmed", chat: undefined });
    if (look === "wall.read") {
      const wall = await d["wall.read"]();
      assert.equal(wall.launches[0].chat, "chat-1");
      assert.equal(wall.waits.one.kind, "answer");
    }
    const sheet = await read(d);
    assert.deepEqual([sheet.linked, sheet.stamp], [true, "WAITING FOR YOU"]);
    assert.equal(d.home.read().launches.one.phase, "started");
    assert.equal(d.orca.count("agent launch"), 0);
  }
  const two = mount({}, {}, { phase: "unconfirmed", chat: undefined });
  two.orca.agents.push({ ...two.orca.agents[0], orcaSessionId: "chat-2" });
  await two["wall.read"]();
  assert.equal(two.home.read().launches.one.chat, undefined, "two chats there: nobody guesses");
  // A start that's still going keeps its phase. Only the start itself may say it failed.
  const d = mount({ ...LAPSED, stopped_at: null }, {}, { phase: "launching", chat: undefined });
  d.orca.agents.length = 0;
  await d["wall.read"](), await read(d);
  assert.deepEqual([d.home.read().launches.one.phase, d.home.read().launches.one.cleared], ["launching", undefined]);
});

test("a start with no chat on this computer says so, and when to try again", async () => {
  const d = mount({ state: "open", started_at: null, claimed_by: null });
  d.home.change((s) => void delete s.launches.one);
  let lose = true;
  const deps = { ...d.deps, clyde: async (tool: string, args: any) => {
    const answer = await d.clyde.clyde(tool, args);
    if (tool === "start_quest" && lose) throw lose = false, new Error("Clyde didn't answer.");
    return answer;
  } };
  await assert.rejects(start(deps, { from: "desk", id: 1 }));
  const again = await start(deps, { from: "desk", id: 1 }), at = new Date(Date.parse(d.q().started_at!) + 600_000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  assert.equal(again.state, "again");
  assert.equal(again.launch, undefined);
  assert.match(again.reason, /this computer has no chat for it/);
  assert.ok(again.reason.includes(at), again.reason);
  Object.assign(d.q(), { state: "claimed", claimed_by: "claude-laptop" });
  assert.match((await start(deps, { from: "desk", id: 1 })).reason, /claude-laptop has it, in a chat this desk didn't start/);
  assert.equal(d.orca.count("agent launch"), 0);
  // With its own chat, it's as before.
  assert.match((await start(mount().deps, { from: "desk", id: 1 })).reason, /was already started\.$/);
});

test("a lock whose process number went to another program is cleared", async () => {
  const home = tempHome(), lock = join(home.dir, "lock"), old = new Date(Date.now() - 24 * HOUR);
  mkdirSync(lock);
  writeFileSync(join(lock, "pid"), String(process.ppid)), writeFileSync(join(lock, "born"), "Thu Jan  1 00:00:00 1970");
  utimesSync(lock, old, old);
  assert.equal(await home.locked(async () => "ran", 1500), "ran");
  // An older desk left no birth date. No start takes half an hour.
  mkdirSync(lock), writeFileSync(join(lock, "pid"), "1"), utimesSync(lock, old, old);
  assert.equal(await home.locked(async () => "ran", 1500), "ran");
});

test("a slow start keeps its lock, however old it looks", async () => {
  const home = tempHome(), lock = join(home.dir, "lock"), core = new URL("../core/home.ts", import.meta.url).href;
  const other = spawn(process.execPath, ["--input-type=module", "-e", `const { openHome } = await import(${JSON.stringify(core)}); await openHome(${JSON.stringify(home.dir)}).locked(async () => { console.log("in"); await new Promise((r) => setTimeout(r, 60_000)); });`], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((r) => other.stdout!.once("data", r));
    const old = new Date(Date.now() - 24 * HOUR);
    utimesSync(lock, old, old);
    await assert.rejects(home.locked(async () => "ran", 1000), /still running/);
  } finally {
    other.kill("SIGKILL");
    await new Promise((r) => other.once("exit", r));
  }
  assert.equal(await home.locked(async () => "ran", 1500), "ran", "and gives it up when it dies");
  // One that hasn't said whose it is, a moment old.
  mkdirSync(lock), writeFileSync(join(lock, "pid"), String(process.ppid));
  await assert.rejects(home.locked(async () => "ran", 500), /still running/);
});

test("a Carry on whose answer was lost keeps the chat, and the next one reaches it", async () => {
  const d = mount(LAPSED);
  let lose = true;
  const clyde = async (tool: string, args: any) => {
    const answer = await d.clyde.clyde(tool, args);
    if (tool === "start_quest" && lose) throw lose = false, new Error("Clyde didn't answer.");
    return answer;
  };
  const page = desk({ storage: { get: async () => null, set: async () => {}, delete: async () => {} }, panels: { post() {} }, host: { call: async () => ({}) } } as any, { clyde, orca: d.orca.orca, home: d.home });
  await assert.rejects(page["quest.reply"]({ launch: "one" }), /didn't answer/);
  assert.deepEqual([(await page["sheet.read"]({ launch: "one", quest: 1 })).carry, (await page["wall.read"]()).carry], [true, ["one"]]);
  assert.equal((await page["quest.reply"]({ launch: "one" })).phase, "sent");
  assert.match(d.sent()[0], /claim_quest, id 1/);
  assert.equal((await page["sheet.read"]({ launch: "one", quest: 1 })).carry, undefined, "it has its message now");
  assert.deepEqual([d.orca.count("agent launch"), d.sent().length], [0, 1]);
});

/** Clyde can't be reached, or its answer is lost, on the first Carry on. */
function flaky(d: ReturnType<typeof mount>, reached: boolean) {
  let first = true;
  return desk({ storage: { get: async () => null, set: async () => {}, delete: async () => {} }, panels: { post() {} }, host: { call: async () => ({}) } } as any, { orca: d.orca.orca, home: d.home,
    clyde: async (tool: string, args: any) => {
      if (tool !== "start_quest" || !first) return d.clyde.clyde(tool, args);
      first = false;
      if (reached) await d.clyde.clyde(tool, args);
      throw new Error("Clyde didn't answer.");
    } });
}

test("a new chat after a failed Carry on is never mistaken for the old one", async () => {
  for (const stopped_at of [LAPSED.stopped_at, null]) {
    const d = mount({ ...LAPSED, stopped_at }), page = flaky(d, false);
    await assert.rejects(page["quest.reply"]({ launch: "one" }), /didn't answer/);
    // The desk reads the board while Clyde's answer to the new start is still on its way, and after it.
    const slow = async (tool: string, args: any) => {
      const answer = await d.clyde.clyde(tool, args);
      if (tool === "start_quest") await page["wall.read"]();
      return answer;
    };
    const { launch } = await start({ ...d.deps, clyde: slow }, { from: "desk", id: 1 });
    Object.assign(d.q(), { state: "claimed", claimed_by: "claude" });
    await page["wall.read"]();
    const old = await page["sheet.read"]({ launch: "one", quest: 1 });
    assert.deepEqual([old.linked, old.carry, old.stamp], [false, undefined, null]);
    assert.notEqual(d.home.read().launches.one.startedAt, launch!.startedAt);
    await assert.rejects(page["quest.reply"]({ launch: "one" }), /current chat/);
    await assert.rejects(page["sheet.answer"]({ launch: "one", key: "k", said: "Blue", message: "Blue" }), /current chat/);
    assert.deepEqual(d.sent(), []);
  }
});

test("a restart that stops early leaves the old sheet as it was", async () => {
  const d = mount(LAPSED), page = flaky(d, true);
  await assert.rejects(page["quest.reply"]({ launch: "one" }), /didn't answer/);
  Object.assign(d.q(), { state: "claimed", claimed_by: "someone", claim_revision: "42" });
  const restart = { started_at: d.q().started_at!, revision: "42", checkChat: async () => {} };
  assert.match((await start({ ...d.deps, repos: async () => [] }, { from: "desk", id: 1, restart })).reason, /Choose a checkout/);
  assert.equal((await page["sheet.read"]({ launch: "one", quest: 1 })).linked, false);
});

test("while a chat may not know it lost the quest, only a Carry on that says so reaches it", async () => {
  const d = mount(LAPSED), page = flaky(d, true);
  await assert.rejects(page["quest.reply"]({ launch: "one" }), /didn't answer/);
  Object.assign(d.q(), { state: "claimed", claimed_by: "someone" });
  const sheet = await page["sheet.read"]({ launch: "one", quest: 1 });
  assert.deepEqual([sheet.linked, sheet.carry], [false, true]);
  await assert.rejects(page["sheet.answer"]({ launch: "one", key: "k", said: "Blue", message: "Blue" }), /hasn't claimed/);
  assert.equal((await page["quest.reply"]({ launch: "one" })).phase, "sent");
  assert.match(d.sent()[0], /claim_quest, id 1/);
});

test("a Carry on that Orca refused is offered again at once", async () => {
  let refuse = true;
  const d = mount(LAPSED, { send: () => (refuse ? { ok: false, sure: true, error: "Busy." } : { ok: true, result: { status: "accepted" } }) });
  assert.equal((await d["quest.reply"]({ launch: "one" })).phase, "refused");
  assert.deepEqual([(await read(d)).carry, (await d["wall.read"]()).carry], [true, ["one"]]);
  refuse = false;
  assert.equal((await d["quest.reply"]({ launch: "one" })).phase, "sent");
  assert.equal(d.clyde.calls.filter(([tool]) => tool === "start_quest").length, 1, "the start it has is still good");
});

test("a chat that lost its quest is always told to claim it first, and a sheet waits for that claim", async () => {
  const d = mount(LAPSED);
  // Another agent claims right after the desk's start, before the desk looks again.
  const clyde = async (tool: string, args: any) => {
    const answer = await d.clyde.clyde(tool, args);
    if (tool === "start_quest") Object.assign(d.q(), { state: "claimed", claimed_by: "someone" });
    return answer;
  };
  const page = desk({ storage: { get: async () => null, set: async () => {}, delete: async () => {} }, panels: { post() {} }, host: { call: async () => ({}) } } as any, { clyde, orca: d.orca.orca, home: d.home });
  await page["quest.reply"]({ launch: "one" });
  assert.match(d.sent()[0], /claim_quest, id 1/);
  const open = mount(LAPSED);
  await open["quest.reply"]({ launch: "one" });
  assert.equal((await read(open)).linked, false, "no answer would be taken yet, so none is offered");
});

test("Carry on works on a quest started here that names another computer, and keeps where it came from", async () => {
  const d = mount({ ...LAPSED, elsewhere: "old-name", started_from: "pile" });
  assert.equal((await d["quest.reply"]({ launch: "one" })).phase, "sent");
  assert.deepEqual(d.clyde.calls.find(([tool]) => tool === "start_quest")![1], { from: "desk", id: 1, carry: true });
});

test("the person can start another computer's quest here on purpose", async () => {
  const clyde = fakeClyde([quest(1, { elsewhere: "old-name" })]), orca = fakeOrca();
  const deps = { clyde: clyde.clyde, orca: orca.orca, home: tempHome(), repos: REPOS, freeGb: () => 100, guard: () => {} };
  assert.equal((await start(deps, { from: "desk", id: 1 })).state, "nothing");
  assert.equal((await start(deps, { from: "desk", id: 1, here: true })).state, "started");
  assert.equal(clyde.calls.find(([tool]) => tool === "start_quest")![1].here, true);
});

test("only a lost answer to a change says it may have gone through", async () => {
  const dir = tempDir();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      if (JSON.parse(body).method !== "initialize") return void (res.writeHead(200, { "content-type": "application/json", "content-length": 999 }), res.write("{"), setTimeout(() => res.destroy(), 20));
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s" }).end('{"result":{"content":[{"text":""}]}}');
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  writeFileSync(join(dir, "url"), `http://127.0.0.1:${(server.address() as { port: number }).port}`), writeFileSync(join(dir, "token"), "made-up");
  const clyde = connectClyde(dir);
  await assert.rejects(clyde("start_quest", {}), /didn't answer, so this may or may not/);
  await assert.rejects(clyde("list_quests", {}), /didn't answer\. /);
  server.close();
});

test("a quest meant for another computer isn't started here, by hand or from the pile, and one for this computer is", async () => {
  const clyde = fakeClyde([quest(1, { pile_rank: 1, elsewhere: "the-laptop" }), quest(2, { pile_rank: 2, elsewhere: null })]), orca = fakeOrca(), home = tempHome();
  const deps = { clyde: clyde.clyde, orca: orca.orca, home, repos: REPOS, freeGb: () => 100, guard: () => {} };
  const { state, reason } = await start(deps, { from: "desk", id: 1 });
  assert.deepEqual([state, reason], ["nothing", "#1 Quest 1 didn't start. It's meant for the-laptop."]);
  assert.equal((await start(deps, { from: "pile" })).launch!.quest, 2);
  assert.equal(clyde.by(1).pile_rank, 1, "it keeps its place for its own computer");
});

test("a chat without Clyde's guard keeps saying so, and a guarded one never does", async () => {
  for (const needs of ["Codex doesn't trust it.", null]) {
    const d = mount({ state: "open", started_at: null, claimed_by: null, assignee: "codex" });
    d.home.change((s) => void delete s.launches.one);
    const { launch } = await start({ ...d.deps, codex: async () => needs }, { from: "desk", id: 1 });
    const wall = onlyJson(await d["wall.read"]()), sheet = onlyJson(await d["sheet.read"]({ launch: launch!.id, quest: 1 }));
    assert.deepEqual([wall.launches[0].unguarded, sheet.unguarded], needs ? [true, true] : [undefined, undefined]);
  }
});
