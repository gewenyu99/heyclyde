import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answerKey, hides, readBlock, readFile, type Sheet, visible } from "../core/sheet.ts";

test("every example in SHEET.md is drawn as the block it shows", () => {
  const doc = readFileSync(new URL("../SHEET.md", import.meta.url), "utf8");
  const types: string[] = [];
  for (const [, json] of doc.matchAll(/```json\n([\s\S]*?)```/g)) {
    // Two examples stand on two lines in one fence.
    for (const one of json.trim().includes("\n{") ? json.trim().split("\n") : [json]) {
      const value = JSON.parse(one.replaceAll("[...]", '[{ "code": "x" }]'));
      if (value.kind) assert.equal(readFile(one).kind, "sheet");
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
