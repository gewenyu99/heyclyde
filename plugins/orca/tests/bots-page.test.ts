// Drawn-page tests for the Bots view beside the wall (real page in headless Chromium, real worker behind it).
// Verifies tab switching, 3-bot display, partial read error handling, stale-read gating (E01), Open chat IPC,
// and readable layout (>=14px text except .stamp, zero overflow/clip/clash) at 1440px and 520px, light and dark.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Orca } from "../core/cli.ts";
import { fakeOrca, quest } from "./fakes.ts";
import { openWall } from "./mouse.ts";
import { canDraw } from "./widths.ts";

const wall = canDraw ? await openWall() : null!, skip = canDraw ? false : "needs bun and Playwright's Chromium";
after(() => wall?.close());

function botsOrca(opts: { slowBots?: Promise<void>; onBotList?: (call: number) => Promise<void> | void; failBotList?: () => string | null } = {}) {
  const base = fakeOrca();
  const opened: string[][] = [];
  let botListCalls = 0;
  const now = Date.now();
  const ago = (m: number) => now - m * 60_000;
  const orca: Orca = async (args) => {
    if (args[0] === "agent" && args[1] === "list") {
      return {
        ok: true,
        result: {
          truncated: false,
          agents: [
            { orcaSessionId: "chat-web-42", kind: "chat", agent: "antigravity", state: "working", title: "Clyde #42 kettle dashboard" },
            { orcaSessionId: "chat-clyde-home", kind: "chat", agent: "claude", state: "done", title: "Clyde" },
          ],
        },
      };
    }
    if (args[0] === "bot" && args[1] === "list") {
      botListCalls++;
      if (opts.onBotList) await opts.onBotList(botListCalls);
      if (opts.slowBots) await opts.slowBots;
      const failErr = opts.failBotList?.();
      if (failErr) return { ok: false, sure: true, error: failErr };
      return {
        ok: true,
        result: {
          bots: [
            { id: "b1", name: "Clyde", agent: "claude", paused: false, chats: { count: 1, home: true } },
            { id: "b2", name: "Web Engineer", agent: "antigravity", paused: false, chats: { count: 2, home: true } },
            { id: "b3", name: "App Engineer", agent: "antigravity", paused: false, chats: { count: 1, home: true } },
          ],
        },
      };
    }
    if (args[0] === "bot" && args[1] === "chats" && args[2] === "open") {
      opened.push(args);
      return { ok: true, result: {} };
    }
    if (args[0] === "bot" && args[1] === "chats") {
      const bot = args[args.indexOf("--bot") + 1];
      if (bot === "App Engineer") return { ok: false, sure: true, error: "Chats timed out" };
      if (bot === "Web Engineer") {
        return {
          ok: true,
          result: {
            bot,
            chats: [
              { id: "chat-web-guest", title: "Home", home: true, homeOf: "someone-else", closed: false },
              { id: "chat-web-home", title: "Home", home: true, homeOf: "owner", closed: false, lastTurn: { state: "settled", at: ago(5) } },
              { id: "chat-web-42", title: "Clyde #42 kettle dashboard", home: false, closed: false, lastTurn: { state: "open", at: ago(1) } },
            ],
          },
        };
      }
      return { ok: true, result: { bot, chats: [{ id: "chat-clyde-home", title: "Home", home: true, closed: false, lastTurn: { state: "settled", at: ago(2) } }] } };
    }
    if (args[0] === "bot" && args[1] === "item" && args[2] === "list") {
      const bot = args[args.indexOf("--bot") + 1];
      if (bot === "Web Engineer") {
        return {
          ok: true,
          result: {
            botId: "b2",
            botName: bot,
            items: [
              { uid: "i1", number: 21, title: "Clyde #42 · kettle dashboard", status: "in_progress", version: 1, links: [], createdAt: ago(20), updatedAt: ago(2) },
              { uid: "i2", number: 22, title: "Clyde #43 · release check", status: "needs_you", question: { gist: "Approve the release?", asked: { at: ago(10) } }, version: 1, links: [], createdAt: ago(35), updatedAt: ago(10) },
              { uid: "i3", number: 23, title: "Clyde #44 · polish docs", status: "planned", version: 1, links: [], createdAt: ago(45), updatedAt: ago(45) },
              { uid: "i4", number: 24, title: "Clyde #45 · flaky test", status: "planned", version: 1, links: [], createdAt: ago(15), updatedAt: ago(15) },
              { uid: "i5", number: 25, title: "Clyde #46 · update icon", status: "planned", version: 1, links: [], createdAt: ago(5), updatedAt: ago(5) },
            ],
          },
        };
      }
      if (bot === "App Engineer") {
        return {
          ok: true,
          result: {
            botId: "b3",
            botName: bot,
            items: [{ uid: "i6", number: 30, title: "Clyde #47 · toaster companion", status: "needs_you", question: { gist: "No Clyde connection yet", asked: { at: ago(8) } }, version: 1, links: [], createdAt: ago(9), updatedAt: ago(8) }],
          },
        };
      }
      return { ok: true, result: { botId: "b1", botName: bot, items: [] } };
    }
    if (args[0] === "bot" && args[1] === "tools") {
      const bot = args[args.indexOf("--bot") + 1];
      if (bot === "App Engineer") return { ok: true, result: { agent: "antigravity", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } };
      if (bot === "Web Engineer") return { ok: true, result: { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} } };
      return { ok: true, result: { agent: "claude", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } };
    }
    return base.orca(args);
  };
  return { orca, opened };
}

test("Bots view beside the wall shows 3 bots, overload, missing Clyde step, partial read error, and opens a live chat", { skip }, async () => {
  const mock = botsOrca();
  await wall.show([quest(42, { state: "open", stopped_at: "2026-12-28T14:55:00.000Z", started_at: "2026-12-28T14:30:00.000Z", title: "Kettle dashboard" })], { orca: { ...fakeOrca(), orca: mock.orca } });
  await wall.click(`document.querySelector('[role="tab"][data-view="bots"]')`);
  const text = await wall.js(`document.querySelector('.bots')?.innerText ?? ''`);
  assert.match(text, /Web Engineer/);
  assert.match(text, /App Engineer/);
  assert.match(text, /OVERLOADED/);
  assert.match(text, /live chat active/i);
  assert.match(text, /Chats couldn't be read: Chats timed out/);
  assert.match(text, /Bot settings → Tools/);
  await wall.click(`document.querySelector('[data-open-chat="chat-web-42"]')`);
  assert.equal(mock.opened.length, 1);
  assert.deepEqual(mock.opened[0], ["bot", "chats", "open", "chat-web-42", "--bot", "Web Engineer", "--focus"]);
  await wall.click(`document.querySelector('[role="tab"][data-view="wall"]')`);
  assert.equal(await wall.js(`Boolean(document.querySelector('.wall [data-bin]'))`), true);
  assert.deepEqual(await wall.broke(), []);
});

test("what waits on you, a bot's name and a claimed quest are all pressable and go there", { skip }, async () => {
  const mock = botsOrca();
  await wall.show([quest(42, { title: "Kettle dashboard" }), quest(50, { state: "claimed", claimed_by: "web-engineer", title: "Descale the kettle" })], { orca: { ...fakeOrca(), orca: mock.orca } });
  const tabs = await wall.js(`[...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent).join()`);
  assert.equal(tabs, "Wall,Bots,Approvals");
  await wall.click(`document.querySelector('[role="tab"][data-view="bots"]')`);
  const home = ["bot", "chats", "open", "chat-web-home", "--bot", "Web Engineer", "--focus"];
  await wall.click(`document.querySelector('[data-open-item="22"]')`);
  await wall.click(`document.querySelector('[data-open-home="Web Engineer"]')`);
  assert.deepEqual(mock.opened, [home, home], "both open the owner's own Home, not another person's");
  assert.equal(await wall.js(`document.querySelector('.bot-card').dataset.bot`), "Web Engineer", "a bot that waits on the person stands before one that doesn't");
  // Its chats can't be read, so the page says why instead of doing nothing.
  await wall.click(`document.querySelector('[data-open-item="30"]')`);
  assert.match(await wall.js(`document.querySelector('.told').innerText`), /timed out/i);
  assert.equal(mock.opened.length, 2);
  await wall.click(`document.querySelector('[data-open-quest="50"]')`);
  assert.equal(await wall.js(`document.querySelector('[data-view="wall"]').getAttribute('aria-selected')`), "true");
  assert.equal(await wall.js(`document.querySelector('[data-row="50"] button').getAttribute('aria-expanded')`), "true", "its row stands open");
  assert.deepEqual(await wall.broke(), []);
});

test("late bots.read never clobbers Wall view and late wall.read never clobbers Bots view (E01)", { skip }, async () => {
  const hold = Promise.withResolvers<void>();
  const mock = botsOrca({ slowBots: hold.promise });
  await wall.show([quest(1)], { orca: { ...fakeOrca(), orca: mock.orca } });
  await wall.js(`document.querySelector('[role="tab"][data-view="bots"]').click()`);
  await wall.js(`document.querySelector('[role="tab"][data-view="wall"]').click()`);
  hold.resolve();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await wall.js(`Boolean(document.querySelector('.wall [data-bin]'))`), true, "wall stays visible");
  assert.equal(await wall.js(`Boolean(document.querySelector('.bots'))`), false, "late bots.read did not clobber wall");
  assert.deepEqual(await wall.broke(), []);

  // Reverse direction: slow wall.read (gated on repo list, exclusive to wall.read) settles after switching to Bots -> must NOT clobber Bots view!
  const wallEntered = Promise.withResolvers<void>();
  const holdWall = Promise.withResolvers<void>();
  const base = botsOrca();
  let gateWall = false, wallBlocked = false;
  const gatedOrca: Orca = async (args) => {
    if (gateWall && args[0] === "repo" && args[1] === "list") {
      wallBlocked = true;
      wallEntered.resolve();
      await holdWall.promise;
    }
    return base.orca(args);
  };
  await wall.show([quest(1)], { orca: { ...fakeOrca(), orca: gatedOrca } });
  gateWall = true;
  // Trigger a wall refresh via visibilitychange on Wall, confirm wall.read actually entered the gate, then switch to Bots
  await wall.js(`document.dispatchEvent(new Event('visibilitychange'));`);
  await wallEntered.promise;
  assert.equal(wallBlocked, true, "wall.read actually blocked in flight");
  await wall.js(`document.querySelector('[role="tab"][data-view="bots"]').click()`);
  for (let i = 0; i < 40 && !(await wall.js(`Boolean(document.querySelector('.bots .bot-card'))`)); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(await wall.js(`Boolean(document.querySelector('.bots .bot-card'))`), true, "bots rendered while wall.read in flight");
  holdWall.resolve();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await wall.js(`Boolean(document.querySelector('.bots .bot-card'))`), true, "bots stays visible");
  assert.equal(await wall.js(`Boolean(document.querySelector('.wall [data-bin]'))`), false, "late wall.read did not clobber bots");
  assert.deepEqual(await wall.broke(), []);
});

test("overlapping refreshBots() drops stale slow call and subsequent failed refresh retains prior botsData with visible error (B6/C36)", { skip }, async () => {
  const firstHold = Promise.withResolvers<void>();
  let failOnCall = 0;
  let callIndex = 0;
  const base = botsOrca();
  const raceOrca: Orca = async (args) => {
    if (args[0] === "bot" && args[1] === "list") {
      const n = ++callIndex;
      if (n === 1) {
        await firstHold.promise;
        return { ok: false, sure: true, error: "stale slow error" };
      }
      if (failOnCall && n >= failOnCall) {
        return { ok: false, sure: true, error: "Orca temporarily offline" };
      }
    }
    return base.orca(args);
  };
  await wall.show([quest(42)], { orca: { ...fakeOrca(), orca: raceOrca } });
  // Click Bots tab (starts slow call #1), then trigger visibilitychange (starts fast call #2 which succeeds)
  await wall.js(`document.querySelector('[role="tab"][data-view="bots"]').click()`);
  await new Promise((r) => setTimeout(r, 40));
  await wall.js(`document.dispatchEvent(new Event('visibilitychange'))`);
  await new Promise((r) => setTimeout(r, 120));
  assert.match(await wall.js(`document.querySelector('.bots')?.innerText ?? ''`), /Web Engineer/);
  // Now resolve call #1 with an error -> must NOT overwrite fresh call #2!
  firstHold.resolve();
  await new Promise((r) => setTimeout(r, 80));
  assert.doesNotMatch(await wall.js(`document.querySelector('.age')?.textContent ?? ''`), /couldn't be reached/i, "stale slow refresh #1 must not overwrite #2");

  // C36: subsequent failed refresh retains prior rendered botsData AND shows visible error in .age
  failOnCall = callIndex + 1;
  await wall.js(`document.dispatchEvent(new Event('visibilitychange'))`);
  await new Promise((r) => setTimeout(r, 120));
  assert.match(await wall.js(`document.querySelector('.bots')?.innerText ?? ''`), /Web Engineer/, "prior botsData retained");
  assert.match(await wall.js(`document.querySelector('.age')?.textContent ?? ''`), /couldn't be reached/i, "visible error shown in .age");
  assert.deepEqual(await wall.broke(), []);
});

for (const theme of ["light", "dark"] as const) {
  for (const width of [1440, 520] as const) {
    test(`Bots view renders cleanly at ${width}px (${theme}) with >=14px text, zero overflow, zero clip, zero clash`, { skip }, async () => {
      const mock = botsOrca();
      await wall.show([quest(42, { state: "open", stopped_at: "2026-12-28T14:55:00.000Z", started_at: "2026-12-28T14:30:00.000Z", title: "Kettle dashboard" })], { width, height: 900, orca: { ...fakeOrca(), orca: mock.orca } });
      await wall.js(`document.documentElement.className = ${JSON.stringify(theme)}`);
      await wall.click(`document.querySelector('[role="tab"][data-view="bots"]')`);
      const metrics = await wall.js(`(() => {
        const desk = document.getElementById('desk'), vw = document.documentElement.clientWidth;
        const small = [], cut = [], over = [], boxes = [], clash = [];
        const walk = document.createTreeWalker(desk, NodeFilter.SHOW_TEXT), r = document.createRange();
        for (let n; (n = walk.nextNode());) {
          const el = n.parentElement, t = n.textContent.trim();
          if (!t || !el.getClientRects().length) continue;
          const px = parseFloat(getComputedStyle(el).fontSize);
          if (px < 14 && !el.closest('.stamp')) small.push(px + 'px:' + t.slice(0, 24));
          r.selectNodeContents(n);
          const b = r.getBoundingClientRect();
          if (b.right > vw + 1) over.push(t.slice(0, 30));
          for (let a = el; a && a !== desk; a = a.parentElement) {
            const s = getComputedStyle(a);
            if (s.overflowX !== 'visible' && !/auto|scroll/.test(s.overflowX) && a.scrollWidth > a.clientWidth + 1) { cut.push(t.slice(0, 30)); break; }
          }
          if (!el.closest('.stamp')) for (const rect of r.getClientRects()) boxes.push([rect, t]);
        }
        boxes.forEach(([a, s], i) => boxes.slice(i + 1).forEach(([b, t]) => {
          if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 3 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 7) clash.push(s.slice(0, 20) + '/' + t.slice(0, 20));
        }));
        return { scrollWidth: document.documentElement.scrollWidth, vw, small, cut, over, clash };
      })()`);
      assert.ok(metrics.scrollWidth <= metrics.vw + 1, `horizontal overflow ${metrics.scrollWidth} > ${metrics.vw}`);
      assert.deepEqual(metrics.small, [], `text under 14px: ${metrics.small.join(", ")}`);
      assert.deepEqual(metrics.cut, [], `clipped text: ${metrics.cut.join(", ")}`);
      assert.deepEqual(metrics.over, [], `text past viewport: ${metrics.over.join(", ")}`);
      assert.deepEqual(metrics.clash, [], `overlapping text: ${metrics.clash.join(", ")}`);
      assert.deepEqual(await wall.broke(), []);
    });
  }
}
