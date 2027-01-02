import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Reply } from "../core/cli.ts";
import { cleanEnv, readReply } from "../core/cli.ts";
import { pickup, start } from "../core/start.ts";
import type { Launch } from "../core/wall.ts";
import { fakeClyde, fakeOrca, quest, REPOS, tempHome } from "./fakes.ts";

const REFUSED: Reply = { ok: false, sure: true, error: "No chat for this agent." };
const LOST: Reply = { ok: false, sure: false, error: "Orca could not confirm the launch outcome.", data: { launchOutcome: "unknown" } };

function desk(quests = [quest(1)], answers: Parameters<typeof fakeOrca>[0] = {}, more: { freeGb?: number; codex?: string | null } = {}) {
  let time = Date.parse("2026-12-23T10:00:00.000Z");
  const clock = { now: () => time, pass: (minutes: number) => void (time += minutes * 60_000) };
  const clyde = fakeClyde(quests, clock.now), orca = fakeOrca(answers), home = tempHome(), guarded: string[] = [], agents: string[] = [];
  const deps = {
    clyde: clyde.clyde, orca: orca.orca, home, repos: REPOS, now: () => new Date(time), freeGb: () => more.freeGb ?? 100,
    codex: async () => (more.codex === undefined ? null : more.codex),
    guard: (path: string, agent: string) => {
      agents.push(agent);
      assert.equal(orca.count("agent launch"), guarded.length, "the guard goes in before the chat starts");
      guarded.push(path);
    },
  };
  return { deps, clyde, orca, home, guarded, agents, clock, launches: () => Object.values(home.read().launches) as Launch[] };
}

test("a start makes one guarded workspace with one chat, and remembers both", async () => {
  const d = desk();
  const { state, launch } = await start(d.deps, { from: "desk", id: 1 });
  assert.equal(state, "started");
  assert.equal(launch!.chat, "chat-1");
  assert.deepEqual(d.guarded, [launch!.workspace]);
  assert.deepEqual(d.launches(), [launch]);
  const args = d.orca.calls.find((a) => a[1] === "launch")!;
  assert.equal(args[args.indexOf("--surface") + 1], "chat");
  assert.match(args[args.indexOf("--prompt") + 1], new RegExp(`"launch": "${launch!.id}"`));
});

test("the launch is saved before Orca hears of it", async () => {
  const d = desk([quest(1)], { create: () => (assert.equal(d.launches()[0].phase, "launching"), { ok: true, result: { worktree: { path: "/ws/x" } } }) });
  assert.equal((await start(d.deps, { from: "desk", id: 1 })).state, "started");
});

test("a double click launches one chat", async () => {
  const d = desk();
  const both = await Promise.all([start(d.deps, { from: "desk", id: 1 }), start(d.deps, { from: "desk", id: 1 })]);
  assert.deepEqual(both.map((o) => o.state).sort(), ["again", "started"]);
  assert.equal(d.orca.count("agent launch"), 1);
});

test("Accept and pickup at the same moment launch one chat", async () => {
  const d = desk([quest(1, { pile_rank: 1 })]);
  await Promise.all([start(d.deps, { from: "desk", id: 1 }), start(d.deps, { from: "pile" })]);
  assert.equal(d.orca.count("agent launch"), 1);
});

test("a refused launch puts the quest back on top of the pile and leaves nothing behind", async () => {
  const d = desk([quest(1, { pile_rank: 1 }), quest(2, { pile_rank: 2 })], { launch: () => REFUSED });
  const { state, reason } = await start(d.deps, { from: "pile" });
  assert.equal(state, "refused");
  assert.match(reason, /No chat for this agent/);
  assert.equal(d.clyde.by(1).pile_rank, 0);
  assert.equal(d.clyde.by(1).started_at, null);
  assert.deepEqual(d.launches(), []);
  assert.equal(d.orca.count("worktree rm"), 1);
});

test("three refusals in a row pause pickup, and a start in between resets the count", async () => {
  let answer: Reply | undefined = REFUSED;
  const d = desk([1, 2, 3, 4, 5, 6].map((id) => quest(id, { pile_rank: id })), { launch: () => answer as Reply });
  d.home.change((s) => void (s.pickup.automation = "auto-1"));
  await pickup(d.deps), await pickup(d.deps);
  answer = undefined;
  assert.match(await pickup(d.deps), /^Started/);
  answer = REFUSED;
  await pickup(d.deps), await pickup(d.deps);
  assert.equal(d.home.read().pickup.paused, undefined);
  await pickup(d.deps);
  assert.match(d.home.read().pickup.paused!, /3 starts in a row/);
  const before = d.orca.calls.length;
  assert.match(await pickup(d.deps), /^Pickup is paused/);
  assert.equal(d.orca.calls.length, before);
});

test("an unknown launch is looked for, and never launched again", async () => {
  const d = desk([quest(1, { pile_rank: 1 })], { launch: () => LOST });
  d.home.change((s) => void (s.pickup.automation = "auto-1"));
  assert.match(await pickup(d.deps), /didn't confirm/);
  assert.equal(d.launches()[0].phase, "unconfirmed");
  for (let i = 0; i < 4; i++) d.clock.pass(10), assert.equal(await pickup(d.deps), "The pile is empty.");
  assert.equal(d.orca.count("agent launch"), 1);
  assert.equal(d.orca.count("worktree rm"), 0);
  assert.equal(d.clyde.calls.filter(([, a]) => a.refused).length, 0);
});

test("a chat that turns up later settles an unknown launch", async () => {
  const d = desk([quest(1)], { launch: () => LOST });
  const { launch } = await start(d.deps, { from: "desk", id: 1 });
  d.orca.agents.push({ orcaSessionId: "late", kind: "chat", state: "working", worktreeId: `r::${launch!.workspace}` });
  await start(d.deps, { from: "pile" });
  assert.equal(d.launches()[0].phase, "started");
  assert.equal(d.launches()[0].chat, "late");
});

test("a lost answer whose chat is there counts as started", async () => {
  const d = desk([quest(1)], {
    launch: () => (d.orca.agents.push({ orcaSessionId: "here", kind: "chat", state: "working", worktreeId: `r::${d.launches()[0].workspace}` }), LOST),
  });
  assert.equal((await start(d.deps, { from: "desk", id: 1 })).state, "started");
  assert.equal(d.launches()[0].chat, "here");
});

test("a crash before the workspace leaves a launch that's dropped, since no chat was asked for", async () => {
  const d = desk([]);
  d.home.change((s) => void (s.launches.x = { id: "x", quest: 1, title: "", startedAt: "", from: "pile", phase: "launching", name: "x" }));
  await start(d.deps, { from: "pile" });
  assert.equal(d.launches()[0].cleared, true);
});

test("a guard that doesn't work stops the start", async () => {
  const d = desk();
  const { state, reason } = await start({ ...d.deps, guard: () => { throw new Error("Clyde's guard didn't stop a test push."); } }, { from: "desk", id: 1 });
  assert.equal(state, "refused");
  assert.match(reason, /guard/);
  assert.equal(d.orca.count("agent launch"), 0);
});

test("nothing starts below 10 GB, and Clyde isn't asked for a quest", async () => {
  const d = desk([quest(1, { pile_rank: 1 })], {}, { freeGb: 9.4 });
  d.home.change((s) => void (s.pickup.automation = "auto-1"));
  assert.match(await pickup(d.deps), /Only 9.4 GB is free/);
  assert.equal(d.clyde.calls.filter(([t]) => t === "start_quest").length, 0);
  assert.match(d.home.read().pickup.last!.reason, /9.4 GB/);
});

test("two working quests fill the pile's places, and one that waits for the person frees its own", async () => {
  const d = desk([1, 2, 3].map((id) => quest(id, { pile_rank: id })));
  d.home.change((s) => void (s.pickup.automation = "auto-1"));
  await pickup(d.deps), await pickup(d.deps);
  for (const id of [1, 2]) Object.assign(d.clyde.by(id), { state: "claimed", claimed_by: "claude" });
  assert.match(await pickup(d.deps), /Every place is taken/);
  d.orca.agents[0].state = "done";
  assert.match(await pickup(d.deps), /^Started #3/);
});

test("every reason nothing started is one plain line", async () => {
  const d = desk([]);
  assert.equal(await pickup(d.deps), "Pickup is off.");
  d.home.change((s) => void (s.pickup.automation = "auto-1"));
  assert.equal(await pickup(d.deps), "The pile is empty.");
  const e = desk([quest(1, { pile_rank: 1, project: null })]);
  e.home.change((s) => void (s.pickup.automation = "auto-1"));
  assert.equal(await pickup(e.deps), "Nothing in the pile can start here: each quest needs a repo on this computer, or is for another agent or computer.");
  const f = desk([quest(1, { pile_rank: 1, project: "a/other" })]);
  f.home.change((s) => void (s.pickup.automation = "auto-1"));
  assert.equal(await pickup(f.deps), "Nothing in the pile can start here: each quest needs a repo on this computer, or is for another agent or computer.");
  const g = pickup({ ...e.deps, clyde: async () => { throw new Error("Clyde answered\nwith HTTP 500."); } });
  assert.equal(await g, "The check failed. Clyde answered with HTTP 500.");
});

// An urgent quest for a repo this computer doesn't have went back on top each time, and three tries paused pickup.
test("pickup passes over a quest whose repo has no checkout here", async () => {
  const d = desk([quest(1, { pile_rank: 1, project: "a/other" }), quest(2, { pile_rank: 2 })]);
  d.home.change((s) => void (s.pickup.automation = "auto-1"));
  assert.match(await pickup(d.deps), /^Started #2/);
  assert.deepEqual([d.clyde.by(1).pile_rank, d.clyde.by(1).started_at, d.home.read().pickup.refusals], [1, null, 0]);
});

test("starting it by hand says there's no checkout", async () => {
  const d = desk([quest(1, { project: "a/other" })]);
  assert.match((await start(d.deps, { from: "desk", id: 1 })).reason, /no checkout of a\/other/);
});

// It once opened Claude on a quest meant for Codex, and the wrong agent did the work.
for (const from of ["desk", "pile"] as const) {
  test(`a quest for Codex opens Codex on Astra from the ${from}, behind Codex's guard, and other quests open Opus 5.6 medium`, async () => {
    const d = desk([quest(1, { assignee: "codex", pile_rank: 1 }), quest(2, { assignee: from === "pile" ? "claude-code" : "any", pile_rank: 2 })]);
    for (const id of [1, 2]) assert.equal((await start(d.deps, from === "pile" ? { from } : { from, id })).state, "started");
    const opened = d.orca.calls.filter((a) => a[1] === "launch").map((a) =>
      ["--agent", "--model", "--effort"].map((flag) => a.includes(flag) ? a[a.indexOf(flag) + 1] : null));
    const opus = ["claude", "claude-opus-5-6", "medium"];
    assert.deepEqual(opened, [["codex", "gpt-6.3-astra", null], opus]);
    assert.deepEqual(d.agents, ["codex", "claude"]);
  });
}

// A Codex quest was refused until the person trusted a hook by hand, and the pile passed it over. Check that it starts on Astra,
// says the guard is off, and tells that chat to hold the rule itself. A Claude start beside it must read as before.
for (const from of ["desk", "pile"] as const) {
  for (const why of ["Codex doesn't trust Clyde's guard yet", "Codex can't be asked about Clyde's guard: no codex here"]) {
    test(`a Codex quest starts from the ${from} without its guard, and says so: ${why}`, async () => {
      const d = desk([quest(1, { assignee: "codex", pile_rank: 1 }), quest(2, { pile_rank: 2 })], {}, { codex: why });
      const outcomes = [];
      for (const id of [1, 2]) outcomes.push(await start(d.deps, from === "pile" ? { from } : { from, id }));
      assert.deepEqual(outcomes.map((o) => [o.state, o.reason]), [
        ["started", "Started #1 Quest 1. This chat runs without Clyde's guard."],
        ["started", "Started #2 Quest 2."],
      ]);
      const [codex, claude] = d.orca.calls.filter((a) => a[1] === "launch");
      assert.deepEqual([codex[codex.indexOf("--agent") + 1], codex[codex.indexOf("--model") + 1]], ["codex", "gpt-6.3-astra"]);
      assert.deepEqual(d.agents, ["codex", "claude"], "the hook still goes in, so the guard works once it's trusted");
      const prompt = (args: string[]) => args[args.indexOf("--prompt") + 1];
      assert.match(prompt(codex), /No guard checks this chat.*never push, post, publish or deploy without the person's yes/);
      assert.doesNotMatch(prompt(codex), /A guard stops/);
      assert.match(prompt(claude), /A guard stops such commands/);
      assert.doesNotMatch(prompt(claude), /No guard/);
    });
  }
}

test("a quest for an agent without a guard never opens another one, by hand or from the pile, and keeps its place there", async () => {
  const d = desk([quest(1, { assignee: "gemini", pile_rank: 1 }), quest(2, { pile_rank: 2 })]);
  d.home.change((s) => void (s.pickup.automation = "a"));
  assert.match((await start(d.deps, { from: "desk", id: 1 })).reason, /^#1 Quest 1 didn't start\. It's for gemini/);
  assert.deepEqual([d.orca.count("worktree create"), d.orca.count("agent launch"), d.launches().length], [0, 0, 0]);
  assert.deepEqual([d.clyde.by(1).started_at, d.clyde.by(1).pile_rank], [null, 1]);
  assert.match(await pickup(d.deps), /^Started #2/);
  assert.match(await pickup(d.deps), /another agent/);
});

test("a lock left by a dead process is cleared", async () => {
  const d = desk();
  mkdirSync(join(d.home.dir, "lock"));
  writeFileSync(join(d.home.dir, "lock/pid"), "999999");
  assert.equal((await start(d.deps, { from: "desk", id: 1 })).state, "started");
});

test("an answer from the orca CLI is a refusal only when Orca says so", () => {
  const no = (error: object) => readReply(JSON.stringify({ ok: false, error }), null) as { sure: boolean };
  assert.equal(no({ code: "agent_invalid_id", message: "x", data: { effectsApplied: false } }).sure, true);
  assert.equal(no({ code: "agent_session_operation_unknown", message: "x", data: { launchOutcome: "unknown" } }).sure, false);
  assert.equal(no({ code: "runtime_timeout", message: "x" }).sure, false);
  assert.equal(no({ code: "unsupported_agent", message: "x" }).sure, true);
  assert.equal((readReply("", "killed") as { sure: boolean }).sure, false);
  assert.deepEqual(cleanEnv({ PATH: "/bin", ORCA_AGENT_SESSION_ID: "x", ORCA_USER_DATA_PATH: "/p" }), { PATH: "/bin", ORCA_USER_DATA_PATH: "/p" });
});

/** An Orca whose workspaces tell their repos apart. `broken` is the repo it can't make one in. */
function several(quests: Parameters<typeof desk>[0], broken = "") {
  const d = desk(quests, { create: (args) => {
    const repo = args[args.indexOf("--repo") + 1].slice(3);
    return repo === broken ? { ok: false, sure: true, error: "No room." } : { ok: true, result: { worktree: { path: `/ws/${repo}` } } };
  } });
  return d;
}
const promptOf = (d: ReturnType<typeof desk>) => d.orca.calls.find((a) => a[1] === "launch")!.at(-1)!;

test("a quest in two repos gets a workspace in each, one chat, and one guard", async () => {
  const d = several([quest(1, { title: "Finish b#1 and c#2" })]), { state, launch } = await start(d.deps, { from: "desk", id: 1 });
  assert.equal(state, "started");
  assert.deepEqual([launch!.workspace, launch!.more], ["/ws/repo-1", [{ repo: "a/c", path: "/ws/repo-2" }]]);
  assert.deepEqual([d.guarded, d.orca.count("agent launch"), d.launches()], [["/ws/repo-1"], 1, [launch]]);
  assert.match(promptOf(d), /covers 2 repos[^]*- a\/c: \/ws\/repo-2[^]*like c\/README\.md/);
  const alone = desk();
  await start(alone.deps, { from: "desk", id: 1 });
  assert.doesNotMatch(promptOf(alone), /This quest covers/);
});

test("when one of the workspaces can't be made, nothing starts and none is left behind", async () => {
  const d = several([quest(1, { title: "Finish b#1 and c#2" })], "repo-2"), { state, reason } = await start(d.deps, { from: "desk", id: 1 });
  assert.equal(state, "refused");
  assert.match(reason, /in a\/c: No room/);
  assert.deepEqual(d.orca.calls.filter((a) => a[1] === "rm").map((a) => a.at(-1)), ["path:/ws/repo-1"]);
  assert.deepEqual([d.launches(), d.orca.count("agent launch")], [[], 0]);
});

test("pickup starts a quest that names no repo when its title or the person says where, and the pile keeps its order", async () => {
  const d = several([quest(1, { pile_rank: 1, project: null }), quest(2, { pile_rank: 2, project: null, title: "Finish c#2 and b#1" }), quest(3, { pile_rank: 3 }), quest(4, { pile_rank: 4, project: null })]);
  d.home.change((s) => void (s.repos = { 4: ["a/b", "a/c"] }));
  const { launch } = await start(d.deps, { from: "pile" });
  assert.deepEqual([launch!.quest, launch!.workspace, launch!.more!.map((m) => m.repo)], [2, "/ws/repo-2", ["a/b"]]);
  const left = [1, 3, 4].map((id) => d.clyde.by(id).pile_rank!);
  assert.deepEqual(left, left.toSorted((a, b) => a - b));
  assert.deepEqual([1, 2, 4].map((id) => d.clyde.by(id).project), [null, "a/c", "a/b"]);
  assert.equal((await start(d.deps, { from: "pile" })).launch!.quest, 3);
});

test("restart keeps the claim on a full disk, missing repo or server without atomic restart", async () => {
  for (const stop of ["disk", "repo", "server"]) {
    const restart = { started_at: "2026-12-23T09:00:00.000Z", revision: "41", checkChat: async () => {} };
    const d = desk([quest(1, { state: "claimed", claimed_by: "holder", claim_revision: "41", started_at: restart.started_at,
      project: stop === "repo" ? "missing/repo" : "a/b" })], {}, { freeGb: stop === "disk" ? 2 : 100 });
    const clyde = async (tool: string, args: Record<string, unknown>) => {
      if (tool === "restart_quest") throw new Error("Unknown tool restart_quest");
      return d.deps.clyde(tool, args);
    };
    const launch = start({ ...d.deps, clyde }, { from: "desk", id: 1, restart });
    if (stop === "server") await assert.rejects(launch, /Unknown tool/);
    else assert.equal((await launch).state, "nothing");
    assert.equal(d.clyde.by(1).claimed_by, "holder");
    assert.deepEqual(d.clyde.calls.filter(([tool]) => tool !== "list_quests"), []);
    assert.equal(d.orca.count("agent launch"), 0);
  }
});

test("a restart reserves once, keeps the old workspace, and refuses a competing replacement", async () => {
  const restart = { started_at: "2026-12-23T09:00:00.000Z", revision: "41", checkChat: async () => {} };
  for (const replace of [true, false]) {
    const d = desk([quest(1, { state: "claimed", claimed_by: "holder", claim_revision: "41", started_at: restart.started_at })]);
    const clyde = async (tool: string, args: Record<string, unknown>) => {
      if (replace && tool === "restart_quest") Object.assign(d.clyde.by(1), { claim_revision: "42", claimed_by: "replacement" });
      return d.deps.clyde(tool, args);
    };
    const attempt = start({ ...d.deps, clyde }, { from: "desk", id: 1, restart });
    if (replace) {
      await assert.rejects(attempt, /changed/);
      assert.equal(d.clyde.by(1).claimed_by, "replacement");
    } else {
      assert.equal((await attempt).state, "started");
      assert.equal((await start(d.deps, { from: "desk", id: 1 })).state, "again");
    }
    assert.equal(d.orca.count("agent launch"), replace ? 0 : 1);
    assert.equal(d.orca.count("worktree rm"), 0);
    assert.equal(d.clyde.calls.some(([name]) => name === "move_quest"), false);
  }
});

test("a direct bot start cannot send an Only you quest to an agent", async () => {
  const d = desk([quest(1, { only_you: true })]);
  const result = await start(d.deps, { from: "desk", id: 1 });
  assert.equal(result.state, "nothing");
  assert.match(result.reason, /person/);
  assert.equal(d.orca.count("worktree create"), 0);
  assert.equal(d.clyde.calls.some(([tool]) => tool === "start_quest"), false);
});

test("a quest for Antigravity, or for an agent with auto-wake, starts in its own app and says it has no guard", async () => {
  const d = desk([quest(1, { assignee: "antigravity" }), quest(2, { assignee: "engineer", assignee_app: "antigravity" }), quest(3, { assignee: "reviewer", assignee_app: "codex" }), quest(4, { assignee: "stranger" })]);
  for (const id of [1, 2]) {
    const { state, reason, launch } = await start(d.deps, { from: "desk", id });
    assert.equal(state, "started");
    assert.match(reason, /without Clyde's guard/);
    assert.equal(launch!.unguarded, true);
  }
  const launched = d.orca.calls.filter((a) => a[1] === "launch");
  assert.ok(launched.every((a) => a[a.indexOf("--agent") + 1] === "antigravity" && !a.includes("--model")));
  assert.match(launched[0][launched[0].indexOf("--prompt") + 1], /No guard checks this chat/);
  const codex = await start(d.deps, { from: "desk", id: 3 });
  assert.deepEqual([codex.state, codex.launch!.unguarded], ["started", undefined]);
  assert.match((await start(d.deps, { from: "desk", id: 4 })).reason, /It's for stranger, and the desk starts only/);
});
