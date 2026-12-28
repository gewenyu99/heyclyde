// Moving notes on the wall, by button, by mouse and by key. A quest with no repo once sprang back when it was dropped on the pile,
// and no test saw it, because none pressed anything on the drawn wall.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Quest } from "../core/wall.ts";
import { quest } from "./fakes.ts";
import { openWall } from "./mouse.ts";
import { canDraw } from "./widths.ts";

const wall = canDraw ? await openWall() : null!, skip = canDraw ? false : "needs bun and Playwright's Chromium";
after(() => wall?.close());
const PILE = ".pile .zone", kettle = (id: number, more: Partial<Quest> = {}) => quest(id, { project: "acme/kettle", priority: "high", ...more });
const by: [string, (id: number) => Promise<void>][] = [
  ["the button", async (id) => (await wall.press(id), await wall.press(id, "Move to the pile"))],
  ["dragging it", (id) => wall.drag(id, PILE)],
  ["the p key", (id) => wall.key(id, "p")],
];

for (const [how, move] of by) {
  test(`a note goes in the pile by ${how}`, { skip }, async () => {
    const clyde = await wall.show([kettle(1), kettle(2, { priority: "normal" }), kettle(3, { priority: "low", stopped_at: "2026-12-01T01:00:00.000Z", started_at: "2026-12-01T00:30:00.000Z" })]);
    for (const id of [1, 2, 3]) {
      await move(id);
      assert.ok((await wall.bin("pile")).includes(id), `#${id} stands in the pile`);
      assert.notEqual(clyde.by(id).pile_rank, null, `Clyde has #${id} in the pile`);
    }
    assert.deepEqual([await wall.says(), await wall.broke()], ["", []]);
  });

  for (const [what, project] of [["no repo", null], ["a repo that isn't on this computer", "acme/elsewhere"]] as const) {
    test(`a note with ${what} goes in the pile by ${how}, and is asked for its repo there`, { skip }, async () => {
      const clyde = await wall.show([kettle(1), kettle(2, { project })]);
      await move(2);
      assert.deepEqual([await wall.bin("pile"), await wall.bin("high")], [[2], [1]]);
      assert.equal(clyde.by(2).pile_rank, 1);
      assert.match(await wall.words(2), /Which repos\?/);
      await wall.press(2, "acme/kettle");
      assert.deepEqual([await wall.bin("pile"), clyde.by(2).project], [[2], "acme/kettle"]);
      assert.doesNotMatch(await wall.words(2), /Which repos|NEEDS A REPO/);
      await wall.press(2, "Done");
      assert.deepEqual(await wall.buttons(2), []);
      assert.deepEqual([await wall.says(), await wall.broke()], ["", []]);
    });
  }
}

test("picking a repo later keeps the note's place in the pile", { skip }, async () => {
  const clyde = await wall.show([kettle(1, { pile_rank: 1, project: null }), kettle(2, { pile_rank: 2 }), kettle(3, { pile_rank: 3 })]);
  await wall.press(1), await wall.press(1, "Pick its repos"), await wall.press(1, "acme/toaster");
  assert.deepEqual([await wall.bin("pile"), clyde.by(1).project], [[1, 2, 3], "acme/toaster"]);
});

test("a note dropped on the top half of another in the pile goes above it", { skip }, async () => {
  await wall.show([kettle(1, { pile_rank: 1 }), kettle(2, { pile_rank: 2 }), kettle(3)]);
  await wall.drag(3, '.pile [data-id="2"]');
  assert.deepEqual(await wall.bin("pile"), [1, 3, 2]);
});

test("a note goes back out of the pile to the bin it's dropped on", { skip }, async () => {
  const clyde = await wall.show([kettle(1, { pile_rank: 1 }), kettle(2), kettle(3, { priority: "low" })]);
  await wall.drag(1, ".bin.low .zone");
  assert.deepEqual([await wall.bin("pile"), (await wall.bin("low")).sort(), clyde.by(1).priority], [[], [1, 3], "low"]);
});

test("a quest for an agent the pile can't start has no button for it, and dropping it there says why where the person looks", { skip }, async () => {
  const many = Array.from({ length: 24 }, (_, i) => kettle(10 + i)), clyde = await wall.show([kettle(1, { assignee: "gemini", project: null, priority: "low" }), ...many], { height: 760 });
  await wall.press(1);
  assert.ok(!(await wall.buttons(1)).includes("Move to the pile"));
  await wall.press(1), await wall.scroll(99_999);
  await wall.drag(1, PILE);
  assert.deepEqual([await wall.bin("low"), clyde.by(1).pile_rank], [[1], null]);
  assert.match(await wall.says(), /#1 is for gemini, which the pile doesn't start/);
  assert.doesNotMatch(await wall.words(1), /Which repo/);
});

test("the repos a quest's title names come first", { skip }, async () => {
  await wall.show([kettle(1, { project: null, title: "Finish the report for toaster and zebra" })], { repos: ["acme/bread", "acme/kettle", "acme/toaster", "acme/zebra"] });
  await wall.key(1, "p");
  assert.deepEqual(await wall.buttons(1), ["acme/toaster", "acme/zebra", "acme/bread", "acme/kettle", "Clone"]);
});

// Two repos in the title were asked about as if there could only be one.
test("a quest whose title points at its repos goes in the pile with all of them, and nothing is asked", { skip }, async () => {
  await wall.show([kettle(1, { project: null, title: "Finish the report: toaster#12, kettle#4, acme/toaster#13" }), kettle(2, { title: "Boil it, see toaster#9" })]);
  await wall.key(1, "p"), await wall.key(2, "p");
  assert.match(await wall.words(1), /^#1\s*toaster, kettle\s/);
  assert.match(await wall.words(2), /^#2\s*kettle, toaster\s/);
  assert.deepEqual([await wall.buttons(1), await wall.buttons(2), await wall.bin("pile")], [[], [], [1, 2]]);
  assert.doesNotMatch(await wall.words(1), /Which repos|NEEDS A REPO/);
});

test("a quest takes as many repos as the person presses, and any of them can be taken away again", { skip }, async () => {
  const clyde = await wall.show([kettle(1, { project: null })], { repos: ["acme/bread", "acme/kettle", "acme/toaster"] }), on = () => wall.js(`[...document.querySelectorAll('.repo .list [aria-pressed=true]')].map((b) => b.textContent)`);
  await wall.key(1, "p"), await wall.press(1, "acme/toaster"), await wall.press(1, "acme/bread");
  assert.deepEqual([await on(), clyde.by(1).project], [["acme/bread", "acme/toaster"], "acme/toaster"]);
  await wall.press(1, "Done");
  assert.match(await wall.words(1), /^#1\s*toaster, bread\s/);
  await wall.press(1), await wall.press(1, "Change repos"), await wall.press(1, "acme/toaster");
  assert.deepEqual([await on(), clyde.by(1).project], [["acme/bread"], "acme/bread"]);
  // The last one stays until there's another.
  assert.equal(await wall.js(`document.querySelector('.repo .list [aria-pressed=true]').disabled`), true);
  assert.deepEqual([await wall.says(), await wall.broke()], ["", []]);
});

test("Start now asks for the repos first, and starts with all of them", { skip }, async () => {
  const clyde = await wall.show([kettle(1, { project: null })]);
  await wall.press(1), await wall.press(1, "Start now"), await wall.press(1, "acme/toaster"), await wall.press(1, "acme/kettle");
  assert.ok(!clyde.calls.some(([tool]) => tool === "start_quest"), "nothing starts while they're being picked");
  await wall.press(1, "Start it");
  assert.equal(clyde.calls.find(([tool]) => tool === "start_quest")![1].project, "acme/toaster");
});

test("a repo that isn't here can be cloned from the note, and the quest gets it", { skip }, async () => {
  const clyde = await wall.show([kettle(1, { project: "acme/urn" })]);
  await wall.key(1, "p");
  assert.match(await wall.words(1), /no checkout of acme\/urn here/);
  await wall.press(1, "Clone acme/urn");
  assert.ok((await wall.buttons(1)).includes("Cloning acme/urn"));
  await wall.cloned("acme/urn");
  assert.deepEqual([await wall.js(`[...document.querySelectorAll('.repo .list [aria-pressed=true]')].map((b) => b.textContent)`), clyde.by(1).project, await wall.bin("pile")], [["acme/urn"], "acme/urn", [1]]);
  assert.doesNotMatch(await wall.words(1), /NEEDS A REPO/);
  assert.deepEqual([await wall.says(), await wall.broke()], ["", []]);
});

test("a clone that fails says why, and can be tried again", { skip }, async () => {
  await wall.show([kettle(1, { project: "acme/urn" })]);
  await wall.press(1), await wall.press(1, "Start now"), await wall.press(1, "Clone acme/urn");
  await wall.cloned("acme/urn", "GitHub has no acme/urn.");
  assert.match(await wall.says(), /GitHub has no acme\/urn/);
  assert.ok((await wall.buttons(1)).includes("Clone acme/urn"));
});

test("beside a chat, a note sent to the pile is still in view", { skip }, async () => {
  await wall.show([kettle(1, { project: null, priority: "low" }), ...Array.from({ length: 12 }, (_, i) => kettle(10 + i))], { width: 600, height: 760 });
  await wall.press(1), await wall.press(1, "Move to the pile");
  assert.ok(await wall.inView(1));
});
