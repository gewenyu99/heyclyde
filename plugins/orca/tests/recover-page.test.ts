// The same recoveries, pressed with a real mouse on the real page.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeOrca, quest, tempDir, tempHome } from "./fakes.ts";
import { openWall } from "./mouse.ts";
import { canDraw } from "./widths.ts";

const page = canDraw ? await openWall() : null!, skip = canDraw ? false : "needs bun and Playwright's Chromium";
after(() => page?.close());
const SHOTS = process.env.CLYDE_SHOTS;

async function lapsed(more: object = {}, launch: object = {}, answers: Parameters<typeof fakeOrca>[0] = {}) {
  const home = tempHome(), orca = fakeOrca(answers), workspace = tempDir(), started_at = new Date(Date.now() - 5 * 3_600_000).toISOString();
  const file = JSON.stringify({ kind: "sheet", quest: 1, launch: "one", title: "The kettle is slow.", status: "The plan is ready.", needs: "Press Start.", plan: [{ id: "a", name: "Boil it", state: "next" }], blocks: [] });
  mkdirSync(join(workspace, ".clyde")), writeFileSync(join(workspace, ".clyde/quest-1.clyde"), file);
  home.change((s) => void (s.launches.one = { id: "one", quest: 1, title: "Quest 1", startedAt: started_at, from: "desk", phase: "started", name: "n", workspace, chat: "chat-1", ...launch }));
  orca.agents.push({ orcaSessionId: "chat-1", kind: "chat", state: "done", worktreeId: `r::${workspace}` });
  const clyde = await page.show([quest(1, { project: "acme/kettle", state: "open", started_at, started_from: "desk", stopped_at: new Date().toISOString(), ...more })], { orca, home });
  return { orca, clyde, file };
}
const button = (text: string) => `[...document.querySelectorAll('.paper button')].find((b) => b.innerText.startsWith(${JSON.stringify(text)}))`;

test("Carry on gives a lapsed quest back to its chat, from its note and from its sheet", { skip }, async () => {
  for (const at of ["wall", "sheet"]) {
    const { orca, clyde, file } = await lapsed();
    if (at === "wall") {
      await page.press(1);
      assert.deepEqual((await page.buttons(1)).slice(0, 2), ["Carry on", "Start a new chat"]);
      if (SHOTS) await page.picture(join(SHOTS, "lapsed-wall.png"));
      await page.press(1, "Carry on");
    } else {
      await page.sheet(file);
      assert.doesNotMatch(await page.js("document.body.innerText"), /no current chat/);
      if (SHOTS) await page.picture(join(SHOTS, "lapsed-sheet.png"));
      await page.click(button("Carry on"));
    }
    assert.match(orca.calls.find((a) => a[1] === "send")![3], /claim_quest, id 1/);
    assert.equal(orca.count("agent launch"), 0);
    Object.assign(clyde.by(1), { state: "claimed", claimed_by: "claude" });
    await page.sheet(file);
    assert.equal(await page.js(`Boolean(${button("Start")}) && !${button("Start")}.disabled`), true, "its Start works again");
    assert.deepEqual(await page.broke(), []);
  }
});

test("the row and the sheet of an unguarded chat say so, and another computer's note offers no start", { skip }, async () => {
  for (const unguarded of [true, undefined]) {
    const { file } = await lapsed({ state: "claimed", claimed_by: "codex", stopped_at: null }, unguarded ? { unguarded } : {});
    assert.equal((await page.js("document.querySelector('.row').innerText")).includes("NO GUARD"), Boolean(unguarded));
    if (SHOTS && unguarded) await page.picture(join(SHOTS, "unguarded-wall.png"));
    await page.sheet(file);
    assert.equal((await page.js("document.body.innerText")).includes("without Clyde's guard"), Boolean(unguarded));
  }
  const { clyde } = await lapsed({ started_at: null, stopped_at: null, elsewhere: "the-laptop" });
  await page.press(1);
  assert.match(await page.words(1), /on the-laptop/);
  assert.deepEqual(await page.buttons(1), ["Start here anyway", "Throw away"]);
  await page.press(1, "Start here anyway");
  assert.equal(clyde.calls.find(([tool]) => tool === "start_quest")?.[1].here, true);
});

test("a Carry on that Orca refused stays on the row, and works the second time", { skip }, async () => {
  let refuse = true;
  const { orca } = await lapsed({}, {}, { send: () => (refuse ? { ok: false, sure: true, error: "Busy." } : { ok: true, result: { status: "accepted" } }) });
  await page.press(1), await page.press(1, "Carry on");
  assert.match(await page.says(), /Busy/);
  const again = "[...document.querySelectorAll('.row button')].find((b) => b.innerText === 'Carry on')";
  if (SHOTS) await page.picture(join(SHOTS, "refused-wall.png"));
  refuse = false;
  await page.click(again);
  assert.equal(orca.count("agent send"), 2);
  assert.equal(await page.js(`Boolean(${again})`), false, "it's sent, so it isn't offered again");
});
