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
      if (value.kind) {
        assert.equal(readFile(one).kind, "sheet");
        // An agent copies this example. If it loses a line, sheets open without saying how bad it is or what the person owes.
        for (const line of ["impact", "status", "needs"]) assert.ok((readFile(one) as unknown as Record<string, string>)[line], `the example has no ${line}`);
      }
      else types.push(value.type), assert.equal(readBlock(value).type, value.type, one);
    }
  }
  assert.deepEqual([...new Set(types)].sort(), ["action", "code", "decision", "progress", "strips"]);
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
