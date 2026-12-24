import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as sheets from "../core/sheet.ts";
import { answerKey, hides, readBlock, readFile, type Sheet, visible } from "../core/sheet.ts";

test("every example in SHEET.md is drawn as the block it shows", () => {
  const doc = readFileSync(new URL("../SHEET.md", import.meta.url), "utf8");
  const types: string[] = [];
  for (const [, json] of doc.matchAll(/```json\n([\s\S]*?)```/g)) {
    // Two examples stand on two lines in one fence.
    for (const one of json.trim().includes("\n{") ? json.trim().split("\n") : [json]) {
      const value = JSON.parse(one.replaceAll("[...]", '[{ "code": "x" }]'));
      if (value.plan && !value.kind) {
        // The plan stands alone in the document, and an agent pastes it into its sheet.
        const { plan } = readFile(JSON.stringify({ kind: "sheet", ...value })) as unknown as { plan?: { name: string; how: string; ends: string }[] };
        assert.equal(plan?.length, value.plan.length);
        for (const step of plan!) assert.ok(step.name && step.how && step.ends, `a step in the example is missing a part: ${JSON.stringify(step)}`);
        // A log entry that loses a part here would open on nothing.
        for (const [i, step] of value.plan.entries()) for (const [k, e] of (step.log ?? []).entries()) assert.deepEqual((plan as any)[i].log[k], { ok: false, ...e });
        types.push("plan");
      } else if (value.kind) {
        assert.equal(readFile(one).kind, "sheet");
        // An agent copies this example. If it loses a line, sheets open without saying how bad it is or what the person owes.
        for (const line of ["impact", "status", "needs"]) assert.ok((readFile(one) as unknown as Record<string, string>)[line], `the example has no ${line}`);
      }
      else types.push(value.type), assert.equal(readBlock(value).type, value.type, one);
    }
  }
  assert.deepEqual([...new Set(types)].sort(), ["action", "agents", "code", "decision", "findings", "plan", "progress", "strips"]);
});

test("a block the page doesn't know becomes plain text", () => {
  assert.deepEqual(readBlock({ type: "hologram", text: "Hello" }), { type: "text", text: "Hello" });
  assert.match((readBlock({ type: "hologram", a: 1 }) as { text: string }).text, /"hologram"/);
  for (const odd of [null, 3, "words", [], {}, { type: "code" }, { type: "code", lines: "x" }, { type: "strips", items: [{ name: "a", size: -1 }] }, { type: "progress", steps: [[]] }, { type: "decision" }, { type: "action" }]) {
    assert.equal(readBlock(odd).type, "text", JSON.stringify(odd));
  }
});

test("a code line keeps one value for each trace, whatever the file gives", () => {
  const block = readBlock({ type: "code", traces: ["A", { name: "B" }], lines: ["x", { code: "y", values: [true], circle: "B", stops: ["", "NO"] }] });
  assert.ok(block.type === "code");
  assert.deepEqual(block.states[0].lines.map((l) => l.values), [["", ""], ["true", ""]]);
  assert.equal(block.states[0].lines[1].circle, 1);
  assert.deepEqual(block.states[0].lines[1].stops, ["", "NO"]);
});

test("an empty file is a wall, and a broken one says why", () => {
  assert.equal(readFile("").kind, "wall");
  assert.equal(readFile('{"kind":"wall"}').kind, "wall");
  assert.equal(readFile('{"kind":"sheet","blocks":[').kind, "broken");
  assert.equal((readFile('{"kind":"sheet"}') as Sheet).blocks.length, 0);
});

test("a reworded question is another question", () => {
  assert.notEqual(answerKey("decision", "Who owns it?", "A"), answerKey("decision", "Who owns this?", "A"));
  assert.notEqual(answerKey("decision", "a", "b"), answerKey("decision", "a b"));
});

test("characters that don't show are shown", () => {
  assert.equal(visible("git push\u202e x\u200b"), "git push\\u{202e} x\\u{200b}");
  assert.equal(hides("git push\n\torigin café 日本"), false);
});

// The top of a sheet used to be the title alone, so the person couldn't tell how bad it was or whether they were needed.
// Check the three lines reach the page, and that a sheet written before them still opens with none.
test("a sheet says how bad it is, where it stands and what the person owes", () => {
  const sheet = readFile('{"kind":"sheet","title":"T","impact":"Jobs lose rows.","status":"Not finished.","needs":"Nothing yet.","blocks":[]}') as unknown as Record<string, unknown>;
  assert.deepEqual([sheet.impact, sheet.status, sheet.needs], ["Jobs lose rows.", "Not finished.", "Nothing yet."]);
  const old = readFile('{"kind":"sheet","title":"T","blocks":[{"type":"code","lines":["x"]}]}') as unknown as Record<string, unknown>;
  assert.deepEqual([old.kind, old.impact, old.status, old.needs], ["sheet", "", "", ""]);
});

// A check that passed used to get the same panel as the bug. Check only an explicit true folds one, so no older sheet loses a panel.
test("only a code block marked passed is folded", () => {
  const passed = (more: object) => (readBlock({ type: "code", lines: ["x"], ...more }) as unknown as { passed: boolean }).passed;
  assert.deepEqual([passed({ passed: true }), passed({}), passed({ passed: "yes" })], [true, false, false]);
});

// "110/222" sat in a green stamp as the smallest text on the page. Check a count is read as numbers for the words and the bar,
// and that a stamp that isn't a count, or counts past its total, stays a stamp.
test("a stamp that counts is read as done of total", () => {
  const tally = (sheets as unknown as { tally?: (stamp: string) => unknown }).tally;
  assert.equal(typeof tally, "function", "core/sheet.ts has no tally");
  assert.deepEqual(["7/10", " 110 / 222 ", "0 of 222", "1,397/2,000"].map((s) => tally!(s)), [{ done: 7, of: 10 }, { done: 110, of: 222 }, { done: 0, of: 222 }, { done: 1397, of: 2000 }]);
  assert.deepEqual(["65 PASS", "bf1a5654", "12/5", "3/0", "", "4/10 lanes"].map((s) => tally!(s)), [null, null, null, null, null, null]);
});

// The old map had room for four points, so a step with ten review lanes showed four. Check a list keeps them, up to twelve.
test("a step keeps up to twelve points", () => {
  const points = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `lane ${i}` }));
  const count = (n: number) => (readBlock({ type: "progress", steps: [{ name: "Review", points: points(n) }] }) as unknown as { steps: { points: unknown[] }[][] }).steps[0][0].points.length;
  assert.deepEqual([count(10), count(20)], [10, 12]);
});

const planOf = (plan: unknown) => (readFile(JSON.stringify({ kind: "sheet", plan })) as unknown as { plan?: Record<string, unknown>[] }).plan;

// The person comments on steps before they run. Check a step keeps what the page needs, that a hand-written one with parts missing
// still shows, and that a sheet from before plans has none, so it opens as it did.
test("a plan's steps are read, and an older sheet has none", () => {
  assert.deepEqual(planOf([{ id: "probe", skill: "debug", why: "Something is broken", name: "Test each cause", how: "One agent per cause.", ends: "One cause explains it", agents: 4, agents_done: 2, state: "now", note: "2 of 4 done", changed: "Added a 4th agent" }]), [
    { id: "probe", skill: "debug", why: "Something is broken", name: "Test each cause", how: "One agent per cause.", ends: "One cause explains it", agents: 4, ready: 2, state: "now", note: "2 of 4 done", changed: "Added a 4th agent", optional: false, blocks: [], log: [] },
  ]);
  const [bare, odd] = planOf([{ name: "Fix it" }, { name: "Push", agents: 0, state: "later", optional: true }, { how: "no name" }, 7])!;
  assert.deepEqual([bare.id, bare.agents, bare.ready, bare.state, bare.optional], ["Fix it", 1, 0, "next", false]);
  assert.deepEqual([odd.agents, odd.state, odd.optional], [0, "next", true]);
  assert.equal(planOf([{ name: "a" }, { how: "no name" }, 7])!.length, 1);
  assert.deepEqual([planOf(undefined), planOf("x")], [[], []]);
});

// The page says "12 agents", so a real count has to come through whole.
test("a step keeps its count of agents up to 99, and never has more done than it has", () => {
  assert.deepEqual(planOf([{ name: "a", agents: 5000, agents_done: 9 }, { name: "d", agents: 12, agents_done: 9 }, { name: "b", agents: -2 }, { name: "c", agents: 2, agents_done: 3 }])!.map((s) => [s.agents, s.ready]), [[99, 9], [12, 9], [1, 0], [2, 2]]);
});

test("a finished step keeps its work and its log", () => {
  const [step] = planOf([{ name: "a", state: "done", blocks: [{ type: "text", text: "Found it." }], log: [{ at: "09:02", by: "Name check", says: "Ran it.", cmd: "npm test", file: "a.txt", stamp: "6 PASS", ok: true }, "Read the code.", { cmd: "ls" }, { at: "09:03" }, 7] }])!;
  assert.deepEqual(step.blocks, [{ type: "text", text: "Found it." }]);
  const none = { at: "", by: "", cmd: "", file: "", stamp: "", ok: false };
  assert.deepEqual(step.log, [{ at: "09:02", by: "Name check", says: "Ran it.", cmd: "npm test", file: "a.txt", stamp: "6 PASS", ok: true }, { ...none, says: "Read the code." }, { ...none, says: "ls", cmd: "ls" }]);
  assert.deepEqual([planOf([{ name: "b" }])![0].blocks, planOf([{ name: "b" }])![0].log], [[], []]);
});

test("what each agent found, and what a review found, are read as lists", () => {
  assert.deepEqual(readBlock({ type: "agents", items: [{ name: "Name check", state: "done", says: "Chat B is refused.", stamp: "CONFIRMED", ok: true, line: 2 }, { name: "Stale read", state: "now", stamp: "6/10" }, { says: "no name" }] }), {
    type: "agents", items: [{ name: "Name check", state: "done", says: "Chat B is refused.", stamp: "CONFIRMED", ok: true, line: "2" }, { name: "Stale read", state: "now", says: "", stamp: "6/10", ok: false, line: "" }],
  });
  assert.deepEqual(readBlock({ type: "findings", items: [{ says: "No index.", at: "schema.sql:12", by: ["Data"], stamp: "NO ACTION" }, { at: "x" }] }), {
    type: "findings", items: [{ says: "No index.", at: "schema.sql:12", by: ["Data"], stamp: "NO ACTION", ok: false }],
  });
  for (const type of ["agents", "findings"]) assert.equal(readBlock({ type, items: [] }).type, "text");
});

// A question about one line stands beside that line. Pointing at the wrong line is worse than pointing at none.
test("a place is found by file and line number, and only in its own file", () => {
  const { placeOf } = sheets as unknown as { placeOf?: (block: unknown, at: string) => number };
  assert.equal(typeof placeOf, "function", "core/sheet.ts has no placeOf");
  const diff = readBlock({ type: "code", file: "src/claims.ts", lines: [{ n: 40, code: "old", old: true }, { n: 41, code: "new", new: true }] });
  assert.deepEqual(["claims.ts:41", "src/claims.ts:40", "41", "claims.ts:12", "other.ts:41", "", "claims.ts"].map((at) => placeOf!(diff, at)), [1, 0, 1, -1, -1, -1, -1]);
  // Lines without numbers are counted from 1.
  assert.equal(placeOf!(readBlock({ type: "code", lines: ["a", "b"] }), "2"), 1);
  assert.equal(placeOf!(readBlock({ type: "code", lines: ["a", "b"] }), "3"), -1);
});

// The agent gets every comment in one message. If one is dropped, the step runs the way the person said not to.
test("comments go out in one message, each with its step", () => {
  const { stepsMessage } = sheets as unknown as { stepsMessage?: (plan: unknown, said: Record<string, string>, go: boolean) => string };
  assert.equal(typeof stepsMessage, "function", "core/sheet.ts has no stepsMessage");
  const plan = planOf([{ id: "a", name: "Reproduce the bug" }, { id: "b", name: "Review the fix" }]);
  assert.equal(stepsMessage!(plan, { b: "Skip style nits.", a: "Use two computers." }, false), "my comments on the plan. Change the plan on the sheet, and don't start yet.\n\nStep 1, Reproduce the bug: Use two computers.\nStep 2, Review the fix: Skip style nits.");
  assert.equal(stepsMessage!(plan, {}, true), "start.");
  assert.equal(stepsMessage!(plan, { b: "Skip style nits." }, true), "start, with these comments.\n\nStep 2, Review the fix: Skip style nits.");
});

test("a line can mark the trace that went wrong, and lines a change removed", () => {
  const block = readBlock({ type: "code", traces: ["A", "B"], lines: [{ n: 41, code: "x", values: ["false", "true"], wrong: "B" }, { code: "y", old: true }] });
  assert.ok(block.type === "code");
  const [x, y] = block.states[0].lines as unknown as Record<string, unknown>[];
  assert.deepEqual([x.n, x.wrong, x.isOld, y.n, y.wrong, y.isOld], ["41", 1, false, "", -1, true]);
});

// An agent that starts at once leaves the person nothing to comment on, and one that works alone leaves the agents block empty.
test("a started chat is told to show a plan, wait for Start, and split work between agents", async () => {
  const { questPrompt } = await import("../core/prompt.ts");
  const prompt = questPrompt({ id: "abc", quest: 7, title: "Quest 7" }, "/app");
  assert.match(prompt, /"plan"/);
  assert.match(prompt, /press(es)? Start/);
  assert.match(prompt, /one agent for each/);
});
