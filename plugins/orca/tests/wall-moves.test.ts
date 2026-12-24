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
      assert.match(await wall.words(2), /Which repo\?/);
      await wall.press(2, "acme/kettle");
      assert.deepEqual([await wall.bin("pile"), clyde.by(2).project], [[2], "acme/kettle"]);
      assert.doesNotMatch(await wall.words(2), /Which repo|NEEDS A REPO/);
      assert.deepEqual([await wall.says(), await wall.broke()], ["", []]);
    });
  }
}

test("picking a repo later keeps the note's place in the pile", { skip }, async () => {
  const clyde = await wall.show([kettle(1, { pile_rank: 1, project: null }), kettle(2, { pile_rank: 2 }), kettle(3, { pile_rank: 3 })]);
  await wall.press(1), await wall.press(1, "Pick a repo"), await wall.press(1, "acme/toaster");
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
  await wall.show([kettle(1, { project: null, title: "Finish the report: toaster#12, zebra#4" })], { repos: ["acme/bread", "acme/kettle", "acme/toaster", "acme/zebra"] });
  await wall.key(1, "p");
  assert.deepEqual(await wall.buttons(1), ["acme/toaster", "acme/zebra", "acme/bread", "acme/kettle"]);
});

test("beside a chat, a note sent to the pile is still in view", { skip }, async () => {
  await wall.show([kettle(1, { project: null, priority: "low" }), ...Array.from({ length: 12 }, (_, i) => kettle(10 + i))], { width: 600, height: 760 });
  await wall.press(1), await wall.press(1, "Move to the pile");
  assert.ok(await wall.inView(1));
});
