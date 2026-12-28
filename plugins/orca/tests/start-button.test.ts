import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, type Stage, START_WAIT_MS, startKey, startOf } from "../core/sheet.ts";
import { canDraw, drawSheet } from "./draw.ts";

// Made-up plans. Each letter is one step: d done, n next, s skipped, w the step that runs now.
const STATES = { d: "done", n: "next", s: "skipped", w: "now" } as const;
const sheet = (states: string, names = [...states].map((_, i) => `Step ${i + 1}`)) => ({ kind: "sheet", quest: 7, launch: "abc123", title: "Made up.", needs: "Comment on the steps, then press Start.",
  plan: [...states].map((c, i) => ({ id: `s${i}`, skill: "debug", name: names[i], how: "Made up.", ends: "Made up.", state: STATES[c as keyof typeof STATES] })), blocks: [] });
const plan = (states: string, names?: string[]): Stage[] => { const file = readFile(JSON.stringify(sheet(states, names))); assert.equal(file.kind, "sheet"); return (file as { plan: Stage[] }).plan; };
const NOW = Date.parse("2026-01-05T10:00:00Z"), ago = (ms: number) => ({ said: "start", at: new Date(NOW - ms).toISOString(), phase: "sent" } as const);
const sent = ago(5_000), WAITS = "WAITING FOR YOU";

test("a plan that waits offers Start, whatever its steps say", () => {
  assert.equal(startOf(plan("nnn"), {}, WAITS, 0), "start");
  assert.equal(startOf(plan("nnn"), {}, "WORKING", 0), "start", "the chat is still writing the plan");
  assert.equal(startOf(plan("dnn"), {}, WAITS, 0), "start", "a step was finished before Start");
  assert.equal(startOf(plan("snn"), {}, WAITS, 0), "start");
  assert.equal(startOf(plan("sdn"), {}, WAITS, 0), "start");
});

test("a plan that runs, or asks something else, offers no Start", () => {
  assert.equal(startOf(plan("dwn"), {}, "WORKING", 0), null);
  assert.equal(startOf(plan("dnn"), {}, "WORKING", 0), null, "the chat is between two steps");
  assert.equal(startOf(plan("nn"), {}, WAITS, 1), null, "a new plan must also wait for its question");
  assert.equal(startOf(plan("dnn"), {}, WAITS, 1), null, "a question waits, and that's what to answer");
  assert.equal(startOf(plan("ddd"), {}, WAITS, 0), null, "nothing is left to start");
});

test("a Start that was sent stays sent until the plan moves or the chat stops", () => {
  const before = plan("nn", ["Read", "Fix"]), answers = { [startKey(before)]: sent };
  assert.equal(startOf(before, answers, WAITS, 0, NOW), "sent");
  // The plan is revised after Start: the step names change, and so does the key.
  const revised = plan("nn", ["Read", "Mend"]);
  assert.equal(startOf(revised, answers, "WORKING", 0, NOW), null, "the chat works on it, so Start isn't offered again");
  assert.equal(startOf(revised, answers, WAITS, 0, NOW), "start", "the chat stopped on the new plan");
  // The chat did a step and stopped with nothing asked. The same key would be thrown away as a repeat, so it has to differ.
  const stopped = plan("dn", ["Read", "Fix"]);
  assert.notEqual(startKey(stopped), startKey(before));
  assert.equal(startOf(stopped, answers, WAITS, 0, NOW), "start");
  assert.equal(startOf(stopped, { ...answers, [startKey(stopped)]: sent }, WAITS, 0, NOW), "sent");
});

test("a Start the chat took and then sat on can be pressed again", () => {
  const stopped = plan("dnn"), old = { [startKey(stopped)]: ago(START_WAIT_MS) }, fresh = { [startKey(stopped)]: ago(START_WAIT_MS - 1) };
  assert.equal(startOf(stopped, fresh, WAITS, 0, NOW), "sent", "the chat gets a minute to pick it up");
  assert.equal(startOf(stopped, old, WAITS, 0, NOW), "start");
  assert.equal(startOf(stopped, old, "WORKING", 0, NOW), "sent", "the chat works on it");
  assert.equal(startOf(stopped, old, WAITS, 1, NOW), "sent", "a question waits instead");
  assert.equal(startOf(plan("nnn"), { [startKey(plan("nnn"))]: ago(START_WAIT_MS) }, WAITS, 0, NOW), "start", "the same before any step is done");
  assert.equal(startOf(stopped, { [startKey(stopped)]: { ...ago(START_WAIT_MS), phase: "sending" } }, WAITS, 0, NOW), "sent");
});

test("a begun plan offers Start whenever its chat isn't working", () => {
  for (const stamp of [null, "STOPPED EARLY", "DIDN'T START", WAITS]) assert.equal(startOf(plan("dnn"), {}, stamp, 0, NOW), "start", String(stamp));
  for (const stamp of ["WORKING", "DONE"]) assert.equal(startOf(plan("dnn"), {}, stamp, 0, NOW), null, stamp);
});

const drawn = { skip: !canDraw && "needs bun and a Chromium from Playwright" };
// CLYDE_PAGE draws another page folder, to see these fail on an older page.
const page = process.env.CLYDE_PAGE;

test("the page draws Start on a plan whose first step is done", drawn, () => {
  const got = drawSheet(sheet("dnnnnnnnn"), { page });
  assert.deepEqual(got.buttons, ["Start"]);
  assert.deepEqual(got.stamps, [WAITS]);
});

test("the page draws Start in view on a laptop and beside a chat", drawn, () => {
  for (const [width, height] of [[1512, 982], [600, 760]]) {
    const { start } = drawSheet(sheet("dnnnnnnnn"), { page, width, height });
    assert.ok(start, `no Start at ${width}px`);
    assert.ok(start.top >= 0 && start.bottom <= height && start.left >= 0 && start.right <= width, `Start is out of view at ${width}px: ${JSON.stringify(start)}`);
  }
});

test("the page never says it waits for you with nothing to click", drawn, () => {
  for (const states of ["nnn", "dnn", "snn", "sdn"]) assert.deepEqual(drawSheet(sheet(states), { page }).buttons, ["Start"], states);
  const before = sheet("nn", ["Read", "Fix"]), answers = { [startKey(plan("nn", ["Read", "Fix"]))]: sent };
  const now = () => ({ [startKey(plan("nn", ["Read", "Fix"]))]: { said: "start", at: new Date().toISOString(), phase: "sent" } });
  assert.deepEqual(drawSheet(before, { page, answers: now() }).stamps, ["START SENT"]);
  const sat = drawSheet(before, { page, answers });
  assert.deepEqual([sat.buttons, sat.stamps], [["Start"], []], "the chat took Start long ago and stopped");
  const again = drawSheet(before, { page, answers, press: true }).asked.map(([name, input]) => [name, input.said, input.again]);
  assert.deepEqual(again, [["sheet.answer", "start", true]], "pressing it sends Start once more");
  assert.deepEqual(drawSheet(sheet("dnn"), { page, press: true }).asked.map(([name, input]) => [name, input.message, input.again]), [["sheet.answer", "start.", false]]);
  const working = drawSheet(sheet("nn", ["Read", "Mend"]), { page, answers, stamp: "WORKING" });
  assert.deepEqual([working.buttons, working.stamps], [[], ["WORKING"]], "revised after Start, and the chat works");
  assert.deepEqual(drawSheet(sheet("dn", ["Read", "Mend"]), { page, answers }).buttons, ["Start"], "revised after Start, and the chat stopped");
});

// A native Claude chat used title/status when its bundled read of the sheet guide was refused.
const alternate = { ...sheet("nn"), plan: [
  { id: "read", title: "Read line one", status: "next" },
  { id: "record", title: "Record the marker", status: "next" },
] };
test("a title/status plan keeps its steps, actions and progress", async () => {
  const { needOf, questionKey } = await import("../core/need.ts");
  const action = { type: "action", command: "cat guide" };
  const file = readFile(JSON.stringify({ ...alternate, blocks: [action] }));
  assert.ok(file.kind === "sheet" && file.blocks[0].type === "action");
  assert.deepEqual(file.plan.map(s => [s.id, s.name, s.state]), [["read", "Read line one", "next"], ["record", "Record the marker", "next"]]);
  assert.equal(needOf(file, file.launch, {}).kind, "answer");
  assert.equal(needOf(file, file.launch, { [questionKey(file.blocks[0])]: { said: "approve", phase: "sent", at: "" } }).kind, "start");
  const mixed = readFile(JSON.stringify({ ...alternate, plan: [
    { ...alternate.plan[0], status: "done" }, { ...alternate.plan[1], status: "now" },
    { name: "Original", title: "Alternate", state: "skipped", status: "now" }, { title: "  " }, { title: {} },
  ] }));
  assert.ok(mixed.kind === "sheet");
  assert.deepEqual(mixed.plan.map(s => [s.name, s.state]), [["Read line one", "done"], ["Record the marker", "now"], ["Original", "skipped"]]);
});

test("a title/status plan offers a working Start in a narrow pane", drawn, () => {
  const got = drawSheet(alternate, { page, width: 520, press: true });
  const { start, width, height } = got;
  assert.ok(start && start.top >= 0 && start.left >= 0 && start.right <= width && start.bottom <= height);
  assert.deepEqual(got.asked.map(([name, input]) => [name, input.message]), [["sheet.answer", "start."]]);
});

test("invalid numeric fields in a handwritten plan cannot hide the rest of the sheet", () => {
  const invalid = { toString: null };
  const blocks = [{ type: "strips", items: [{ name: "rows", size: invalid }] }, { type: "action", command: "cat guide" }];
  const file = readFile(JSON.stringify({ ...alternate, plan: [{ ...alternate.plan[0], status: "now", blocks }] }));
  assert.ok(file.kind === "sheet");
  assert.deepEqual(file.plan[0].blocks.map(b => b.type), ["text", "action"]);
  const badId = readFile(JSON.stringify({ ...alternate, quest: invalid }));
  assert.ok(badId.kind === "sheet" && badId.quest === null);
});
