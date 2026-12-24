import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { follow, openRecord } from "../core/record.ts";
import type { Stage } from "../core/sheet.ts";
import { onlyJson, tempDir } from "./fakes.ts";

const START = "2026-12-23T10:00:00.000Z", at = (minute: number) => new Date(Date.parse(START) + minute * 60_000).toISOString();
const rows = (...r: object[]) => r.map((x) => JSON.stringify(x) + "\n").join("");
const put = (file: string, text: string) => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, text));

let n = 0;
const uses = (minute: number, name: string, input: object, id = `t${++n}`) => ({ type: "assistant", timestamp: at(minute), message: { content: [{ type: "tool_use", id, name, input }] } });
const gives = (id: string, content: unknown, more = {}) => ({ type: "user", timestamp: at(50), uuid: `r-${id}`, message: { content: [{ type: "tool_result", tool_use_id: id, content, ...more }] } });
const says = (minute: number, text: string, more = {}) => ({ type: "user", timestamp: at(minute), uuid: `u${++n}`, message: { content: text }, ...more });

function mount() {
  const dir = realpathSync(tempDir()), ws = join(dir, "ws_7.x"), claude = join(dir, "claude"), codex = join(dir, "codex");
  mkdirSync(ws);
  const d = new Date(Date.parse(START)), day = join(codex, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  const chat = join(claude, ws.replace(/[^A-Za-z0-9]/g, "-"), "s1.jsonl"), record = openRecord({ claude, codex });
  return { ws, chat, day, record, all: () => record.steps(ws, START, [], [""]), out: (id: string) => record.output(ws, START, id) };
}

test("a command, a changed file and the person's words are lines, and the app's own notices aren't", async () => {
  const m = mount();
  put(m.chat, rows(
    says(1, "Work on Clyde quest #7: Fix it"), uses(2, "Bash", { command: "npm test", description: "Run the tests" }, "b1"), gives("b1", "\u001b[32m6 pass\u001b[0m"),
    uses(3, "Read", { file_path: "/x" }), uses(3, "mcp__memory__recall", {}), uses(4, "mcp__linear__create_issue", { title: "x" }, "m1"), gives("m1", [{ type: "text", text: "made" }]),
    uses(5, "Edit", { file_path: join(m.ws, "a.ts"), old_string: "one", new_string: "two" }, "e1"), gives("e1", "ok"), uses(5, "Write", { file_path: join(m.ws, ".clyde/quest-7.clyde"), content: "{}" }),
    uses(6, "Bash", { command: "git push" }, "b2"), gives("b2", "Clyde's guard stopped this: no", { is_error: true }), uses(7, "Bash", { command: "false" }, "b3"), gives("b3", "Exit code 1\nbad", { is_error: true }),
    says(8, "Looks wrong to me"), says(9, "From the sheet for quest #7: approved, once, for the work as it is now at abc. Run exactly this from /ws, before you change any file:\n\ngit push"),
    says(10, "<task-notification>x</task-notification>"), says(10, "hook", { isMeta: true }), says(10, "summary", { isCompactSummary: true }), { type: "api-request-blob", timestamp: at(10) }));
  const got = onlyJson(await m.all());
  assert.deepEqual(got.map((d) => [d.by, d.says, d.cmd, d.stamp]), [
    ["", "Run the tests.", "npm test", ""], ["", "Used linear: create issue.", "", ""], ["", "Changed a.ts.", "", ""], ["", "git push", "git push", "STOPPED BY GUARD"], ["", "false", "false", "EXIT 1"],
    ["You", "Looks wrong to me", "", ""], ["You", "Approved a command.", "git push", ""],
  ]);
  assert.deepEqual(await m.out("b1"), { cmd: "", text: "6 pass", cut: false });
  assert.equal((await m.out("m1")).text, "made");
  assert.equal((await m.out("e1")).text, "Before:\n\none\n\nAfter:\n\ntwo");
  await assert.rejects(m.out("nope"), /record/);
});

test("a line goes to the step that ran at the time, and a step that ran twice gets both", async () => {
  const m = mount(), trail = [{ at: at(10), step: "a" }, { at: at(20), step: "b" }, { at: at(30), step: "a" }];
  put(m.chat, rows(...[-5, 5, 12, 25, 35].map((minute) => uses(minute, "Bash", { command: `at ${minute}` }))));
  assert.deepEqual(await m.record.counts(m.ws, START, trail), { "": 1, a: 2, b: 1 });
  assert.deepEqual((await m.record.steps(m.ws, START, trail, ["a"])).map((d) => d.cmd), ["at 12", "at 35"]);
  assert.deepEqual(await m.record.counts(join(m.ws, "elsewhere"), START, trail), {});
});

// The chat writes while the page reads, so the last line can be half there.
test("a record that grew is read on from where it ended", async () => {
  const m = mount(), last = JSON.stringify(uses(3, "Bash", { command: "é two" }, "b9"));
  put(m.chat, rows(uses(2, "Bash", { command: "one" }, "b8")) + last.slice(0, 40));
  assert.deepEqual((await m.all()).map((d) => d.cmd), ["one"]);
  assert.equal((await m.out("b8")).text, "It hasn't finished yet.");
  appendFileSync(m.chat, last.slice(40) + "\n" + rows(gives("b8", "done"), gives("b9", "x".repeat(70_000) + "end")));
  assert.deepEqual((await m.all()).map((d) => d.cmd), ["one", "é two"]);
  assert.equal((await m.out("b8")).text, "done");
  const long = await m.out("b9");
  assert.deepEqual([long.cut, long.text.length, long.text.endsWith("end")], [true, 60_000, true]);
});

test("a command nobody described is named by its work, past the setup", async () => {
  const m = mount();
  put(m.chat, rows(...["export A=1; set -a; source x.env; set +a; npm run lint", "cd /x && B=2\nls -la\npwd", "cd /x"].map((command) => uses(2, "Bash", { command }))));
  assert.deepEqual((await m.all()).map((d) => d.says), ["npm run lint", "ls -la", "cd /x"]);
});

test("a long command is shown whole with its output", async () => {
  const m = mount(), command = `echo ${"x".repeat(900)}`;
  put(m.chat, rows(uses(2, "Bash", { command, description: "Echo it" }, "b1"), gives("b1", "said")));
  assert.ok((await m.all())[0].cmd.length < 410);
  assert.deepEqual(await m.out("b1"), { cmd: command, text: "said", cut: false });
});

test("an agent's line has what it was asked, what it answered and what it did", async () => {
  const m = mount(), agents = join(m.chat.replace(/\.jsonl$/, ""), "subagents");
  put(m.chat, rows(uses(2, "Agent", { description: "Try one name", prompt: "Test it" }, "a1"), gives("a1", "launched")));
  put(join(agents, "agent-x.meta.json"), JSON.stringify({ toolUseId: "a1" }));
  put(join(agents, "agent-x.jsonl"), rows(says(2, "Test it"), uses(3, "Bash", { command: "try" }, "s1"), gives("s1", "tried"), { type: "assistant", timestamp: at(4), message: { content: [{ type: "text", text: "It's the name." }] } }));
  const [line, ...more] = await m.all();
  assert.deepEqual([line.says, line.agent, more.length], ["Started an agent: Try one name.", "a1", 0]);
  assert.equal((await m.out("a1")).text, "Answered:\n\nIt's the name.\n\nAsked:\n\nTest it");
  assert.deepEqual(await m.record.agents(m.ws, START, [{ at: at(1), step: "probe" }]), [{ id: "a1", name: "Try one name", step: "probe" }]);
  assert.deepEqual((await m.record.agent(m.ws, START, "a1")).map((d) => d.cmd), ["try"]);
  assert.equal((await m.out("s1")).text, "tried");
});

test("Codex's record gives the same lines, and only for this workspace", async () => {
  const m = mount(), item = (minute: number, i: object) => ({ timestamp: at(minute), type: "event_msg", payload: { type: "item_completed", item: i } });
  const meta = (id: string, cwd: string, source: unknown = "vscode") => ({ timestamp: at(0), type: "session_meta", payload: { id, cwd, source } });
  put(join(m.day, "rollout-1.jsonl"), rows(meta("t1", m.ws), item(1, { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Start with the log" }] }),
    item(2, { type: "CommandExecution", id: "c1", command: ["/bin/zsh", "-lc", "npm test\n# all"], aggregated_output: "1 fail", exit_code: 1 }), item(2, { type: "Reasoning", id: "x" }),
    item(3, { type: "SubAgentActivity", id: "a1", kind: "started", agent_thread_id: "t2", agent_path: "/root/data" }), item(4, { type: "FileChange", id: "f1", changes: { [join(m.ws, "a.ts")]: { unified_diff: "+two" } } })));
  put(join(m.day, "rollout-2.jsonl"), rows(meta("t2", m.ws, { subagent: { thread_spawn: { agent_path: "/root/data" } } }), item(3, { type: "CommandExecution", id: "c2", command: ["sh", "-c", "ls"], aggregated_output: "", exit_code: 0 }), item(4, { type: "AgentMessage", id: "g", content: [{ type: "Text", text: "Nothing there." }] })));
  put(join(m.day, "rollout-3.jsonl"), rows(meta("t3", "/elsewhere"), item(1, { type: "CommandExecution", id: "c3", command: ["sh", "-c", "secret"], aggregated_output: "", exit_code: 0 })));
  assert.deepEqual((await m.all()).map((d) => [d.by, d.says, d.stamp, d.agent]), [["You", "Start with the log", "", ""], ["", "npm test", "EXIT 1", ""], ["", "Started an agent: data.", "", "t2"], ["", "Changed a.ts.", "", ""]]);
  assert.equal((await m.out("c1")).text, "1 fail");
  assert.equal((await m.out("a1")).text, "Answered:\n\nNothing there.");
  assert.match((await m.out("f1")).text, /\+two/);
  assert.deepEqual((await m.record.agent(m.ws, START, "t2")).map((d) => d.cmd), ["ls"]);
  assert.equal((await m.out("c2")).text, "It printed nothing.");
});

test("the trail grows only when another step begins", () => {
  const plan = (...states: string[]) => states.map((state, i) => ({ id: `s${i}`, state })) as Stage[];
  const one = follow([], plan("now", "next"), at(1));
  assert.deepEqual(one, [{ at: at(1), step: "s0" }]);
  assert.equal(follow(one, plan("now", "next"), at(2)), one);
  assert.equal(follow(one, plan("done", "next"), at(3)), one, "between two steps the last one still counts");
  assert.deepEqual(follow(one, plan("done", "now"), at(4)).map((t) => t.step), ["s0", "s1"]);
  assert.deepEqual(follow([], [], at(1)), []);
});
