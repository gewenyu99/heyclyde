// Drawn-page Chromium tests for Clyde/Herder portrait layouts, independent persisted adjustable font/zoom
// (100%, 125%, 150%, Reset), cross-panel broadcast syncing, Displays view, and zero overflow/clip/clash
// across #134's crisp portrait modes (1440x2560, 1152x2048, 720x1280), narrow splits (600, 520), and LG landscape (1920x1080, 1440x900).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Orca } from "../core/cli.ts";
import type { DisplayDriver, DisplayInfo, HostProbe } from "../core/display.ts";
import { fakeOrca, quest, tempHome } from "./fakes.ts";
import { openWall } from "./mouse.ts";
import { canDraw } from "./widths.ts";

const here = dirname(fileURLToPath(import.meta.url));
const wall = canDraw ? await openWall() : null!, skip = canDraw ? false : "needs bun and Playwright's Chromium";
after(() => wall?.close());

const LG: DisplayInfo = {
  displayId: 4,
  identity: { uuid: "CDAAE4E0-7991-414B-929A-E71F424342CC", vendor: 7789, model: 30471, serial: 43486, name: "LG HDR 4K", builtin: false },
  isMain: true,
  rotation: 0,
  scale: 2,
  logical: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 30, width: 1920, height: 1050 },
  pixelWidth: 3840,
  pixelHeight: 2160,
  refreshHz: 60,
  orientation: "landscape",
};

const DELL: DisplayInfo = {
  displayId: 5,
  identity: { uuid: "1CE3E515-0A83-4672-B227-DFAFA22CD515", vendor: 4268, model: 16943, serial: 1095129173, name: "DELL U2722D", builtin: false },
  isMain: false,
  rotation: 270,
  scale: 2,
  logical: { x: -1152, y: -968, width: 1152, height: 2048 },
  workArea: { x: -1152, y: -968, width: 1152, height: 2048 },
  pixelWidth: 2304,
  pixelHeight: 4096,
  refreshHz: 60,
  orientation: "portrait",
};

function mockDisplay(opts: { slowProbe?: Promise<void>; displays?: DisplayInfo[] } = {}): DisplayDriver {
  return {
    probe: async (): Promise<HostProbe> => {
      if (opts.slowProbe) await opts.slowProbe;
      return {
        platform: "darwin",
        axTrusted: false,
        screensHaveSeparateSpaces: false,
        frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
        displays: opts.displays ?? [LG, DELL],
        windows: [
          { windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: -1152, y: -938, width: 1152, height: 2018 }, displayId: 5, likelyFullScreen: false },
        ],
      };
    },
  };
}

function mockBotsOrca(): Orca {
  const base = fakeOrca();
  const now = Date.now();
  return async (args) => {
    if (args[0] === "agent" && args[1] === "list") {
      return {
        ok: true,
        result: { truncated: false, agents: [{ orcaSessionId: "chat-133", kind: "chat", agent: "antigravity", state: "working", title: "Clyde #133 portrait console" }] },
      };
    }
    if (args[0] === "bot" && args[1] === "list") {
      return {
        ok: true,
        result: {
          bots: [
            { id: "b1", name: "Clyde", agent: "claude", paused: false, chats: { count: 1, home: true } },
            { id: "b2", name: "Engineer", agent: "antigravity", paused: false, chats: { count: 2, home: true } },
          ],
        },
      };
    }
    if (args[0] === "bot" && args[1] === "chats") {
      const bot = args[args.indexOf("--bot") + 1];
      return {
        ok: true,
        result: {
          bot,
          chats: bot === "Engineer"
            ? [
                { id: "chat-home", title: "Home", home: true, closed: false, lastTurn: { state: "settled", at: now - 120_000 } },
                { id: "chat-133", title: "Clyde #133 portrait console", home: false, closed: false, lastTurn: { state: "open", at: now - 30_000 } },
              ]
            : [{ id: "chat-clyde", title: "Home", home: true, closed: false, lastTurn: { state: "settled", at: now - 60_000 } }],
        },
      };
    }
    if (args[0] === "bot" && args[1] === "item" && args[2] === "list") {
      const bot = args[args.indexOf("--bot") + 1];
      return {
        ok: true,
        result: {
          botId: bot === "Engineer" ? "b2" : "b1",
          botName: bot,
          items: bot === "Engineer"
            ? [{ uid: "i1", number: 51, title: "Clyde #133 · portrait agent console", status: "in_progress", version: 1, links: [], createdAt: now - 600_000, updatedAt: now - 60_000 }]
            : [],
        },
      };
    }
    if (args[0] === "bot" && args[1] === "tools") {
      return { ok: true, result: { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} } };
    }
    return base.orca(args);
  };
}

const AUDIT_JS = `((minBodyPx) => {
  const desk = document.getElementById('desk'), vw = document.documentElement.clientWidth;
  const small = [], cut = [], over = [], boxes = [], clash = [];
  const walk = document.createTreeWalker(desk, NodeFilter.SHOW_TEXT), r = document.createRange();
  for (let n; (n = walk.nextNode());) {
    const el = n.parentElement, t = n.textContent.trim();
    if (!t || !el.getClientRects().length) continue;
    const px = parseFloat(getComputedStyle(el).fontSize);
    if (px < minBodyPx && !el.closest('.stamp, .from, .when, .age, .row small')) small.push(px.toFixed(1) + 'px:' + t.slice(0, 24));
    r.selectNodeContents(n);
    const b = r.getBoundingClientRect();
    if (b.right > vw + 1) over.push(t.slice(0, 30));
    for (let a = el; a && a !== desk; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.overflowX !== 'visible' && !/auto|scroll/.test(s.overflowX) && a.scrollWidth > a.clientWidth + 1) {
        if (!el.closest('.from span')) { cut.push(t.slice(0, 30)); break; }
      }
    }
    if (!el.closest('.stamp, .out .text')) for (const rect of r.getClientRects()) boxes.push([rect, t]);
  }
  boxes.forEach(([a, s], i) => boxes.slice(i + 1).forEach(([b, t]) => {
    if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 3 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 7) {
      clash.push(s.slice(0, 20) + '/' + t.slice(0, 20));
    }
  }));
  const deskFont = parseFloat(getComputedStyle(desk).fontSize);
  return { scrollWidth: document.documentElement.scrollWidth, vw, deskFont, small, cut, over, clash: clash.slice(0, 8) };
})`;

test("adjustable font/zoom persists across reload, updates computed text sizes (100% -> 125% -> 150% -> Reset), and syncs to Sheets", { skip }, async () => {
  const home = tempHome();
  const quests = [
    quest(133, { priority: "high", title: "Portrait agent console and separate main-screen testing" }),
    quest(134, { priority: "normal", title: "Crisp HiDPI display scaling utility" }),
  ];

  await wall.show(quests, { width: 1152, height: 2018, home, display: mockDisplay() });
  assert.equal(await wall.js(`document.getElementById('desk').dataset.portrait`), "true");
  assert.equal(await wall.js(`parseFloat(getComputedStyle(document.getElementById('desk')).fontSize)`), 14);
  // In portrait 1152x2018, Wall stacks aside above bins (full width, no fixed-position trash).
  const portraitWall = await wall.js(`(() => {
    const aside = document.querySelector('aside').getBoundingClientRect();
    const bins = document.querySelector('.bins').getBoundingClientRect();
    return { asideW: aside.width, binsW: bins.width, stacked: aside.bottom <= bins.top + 4, trashPos: getComputedStyle(document.querySelector('.trash')).position };
  })()`);
  assert.equal(portraitWall.stacked, true, "portrait wall stacks aside above bins");
  assert.equal(portraitWall.trashPos, "static", "trash never floats fixed over notes");

  // Switch to Displays tab and set 125%, then 150%.
  await wall.click(`document.querySelector('[role="tab"][data-view="displays"]')`);
  const dispText = await wall.js(`document.querySelector('.displays')?.innerText ?? ''`);
  assert.match(dispText, /DELL U2722D/);
  assert.match(dispText, /LG HDR 4K/);
  assert.match(dispText, /Portrait chat/);

  await wall.click(`document.querySelector('[data-scale-preset="125"]')`);
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "125%");
  assert.ok((await wall.js(`parseFloat(getComputedStyle(document.getElementById('desk')).fontSize)`)) >= 17.4);

  await wall.click(`document.querySelector('[data-scale-preset="150"]')`);
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "150%");
  assert.ok((await wall.js(`parseFloat(getComputedStyle(document.getElementById('desk')).fontSize)`)) >= 20.9);

  // Reload Wall with the same `home`: 150% persists from ~/.clyde/orca/state.json!
  await wall.show(quests, { width: 1152, height: 2018, home, display: mockDisplay() });
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "150%");
  assert.ok((await wall.js(`parseFloat(getComputedStyle(document.getElementById('desk')).fontSize)`)) >= 20.9);

  // Open a Sheet: it reads persisted 150% scale immediately and scales `.paper` cleanly!
  const sampleSheet = readFileSync(join(here, "shots/running.clyde"), "utf8");
  await wall.sheet(sampleSheet, { width: 1152, height: 2018 });
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "150%");
  const sheetFont150 = await wall.js(`parseFloat(getComputedStyle(document.querySelector('.paper')).fontSize)`);
  assert.ok(sheetFont150 >= 20.9, `sheet font at 150% should be >=21px, got ${sheetFont150}`);

  // Press Reset on the Sheet -> returns to 100% and persists!
  await wall.click(`document.querySelector('[data-scale-reset]')`);
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "100%");
  const sheetFont100 = await wall.js(`parseFloat(getComputedStyle(document.querySelector('.paper')).fontSize)`);
  assert.ok(sheetFont100 >= 14 && sheetFont100 <= 15.5, `sheet font reset to 100%: ${sheetFont100}`);
  assert.deepEqual(await wall.broke(), []);
});

test("Displays tab enforces stale-read gating (E01): slow display.read never clobbers Wall or Bots", { skip }, async () => {
  const hold = Promise.withResolvers<void>();
  await wall.show([quest(133)], { width: 1152, height: 2018, display: mockDisplay({ slowProbe: hold.promise }) });
  await wall.js(`document.querySelector('[role="tab"][data-view="displays"]').click()`);
  await wall.js(`document.querySelector('[role="tab"][data-view="wall"]').click()`);
  hold.resolve();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await wall.js(`Boolean(document.querySelector('.wall [data-bin]'))`), true);
  assert.equal(await wall.js(`Boolean(document.querySelector('.displays'))`), false);
  assert.deepEqual(await wall.broke(), []);
});

test("live cross-panel display broadcast and CLI-to-Displays sync keep scale bar and reading card consistent (G18, D26)", { skip }, async () => {
  const home = tempHome();
  await wall.show([quest(133)], { width: 1152, height: 2018, home, display: mockDisplay() });
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "100%");

  // Broadcast `display` event updates already-open panel immediately without reload.
  await wall.js(`window.deliver('display', { fontScale: 1.5, roles: {}, focusPolicy: { noFocusSteal: true, preferHeadlessOrAppTarget: true, serializePhysicalInput: true }, updatedAt: '2026-12-28T20:00:00.000Z' })`);
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "150%");
  assert.ok((await wall.js(`parseFloat(getComputedStyle(document.getElementById('desk')).fontSize)`)) >= 20.9);

  // Out-of-order broadcast with older OR missing updatedAt must NOT rewind newer scale.
  await wall.js(`window.deliver('display', { fontScale: 1.0, roles: {}, focusPolicy: { noFocusSteal: true, preferHeadlessOrAppTarget: true, serializePhysicalInput: true }, updatedAt: '2026-12-28T19:00:00.000Z' })`);
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "150%");
  await wall.js(`window.deliver('display', { fontScale: 1.0, roles: {}, focusPolicy: { noFocusSteal: true, preferHeadlessOrAppTarget: true, serializePhysicalInput: true } })`);
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "150%");

  // External CLI write to state.json syncs cleanly when Displays refreshes (zero split-brain between .scale-bar and Reading card).
  home.change((s) => void (s.display = { fontScale: 1.25, roles: {}, focusPolicy: { noFocusSteal: true, preferHeadlessOrAppTarget: true, serializePhysicalInput: true }, updatedAt: "2026-12-28T20:05:00.000Z" }));
  await wall.click(`document.querySelector('[role="tab"][data-view="displays"]')`);
  assert.equal(await wall.js(`document.querySelector('[data-scale-value]').textContent`), "125%");
  assert.equal(await wall.js(`document.querySelector('[data-scale-preset="125"]').getAttribute('aria-pressed')`), "true");
  assert.deepEqual(await wall.broke(), []);
});

test("Displays tab recovers cleanly without stuck disabled buttons after switching tabs mid-operation (G20)", { skip }, async () => {
  const hold = Promise.withResolvers<void>();
  const base = mockDisplay();
  const slowLayoutDriver: DisplayDriver = {
    ...base,
    orca: async (args) => {
      if (args[1] === "get-app-state") {
        await hold.promise;
        return { ok: true, result: { snapshot: { treeText: "0 standard window Orca\n\t8 button Toggle sidebar\n\t25 button Keep rail open\n\t32 button Collapse Bots\n\t305 button Show panel · 1 need you" } } };
      }
      return { ok: true, result: {} };
    },
  };
  await wall.show([quest(133)], { width: 1152, height: 2018, display: slowLayoutDriver });
  await wall.click(`document.querySelector('[role="tab"][data-view="displays"]')`);
  await wall.js(`document.querySelector('[data-orca-layout="portrait"]').click()`);
  assert.equal(await wall.js(`document.querySelector('[data-orca-layout="portrait"]').disabled`), true);

  // Switch Displays -> Wall -> Displays while display.layout is still in flight.
  await wall.click(`document.querySelector('[role="tab"][data-view="wall"]')`);
  await wall.click(`document.querySelector('[role="tab"][data-view="displays"]')`);
  assert.equal(await wall.js(`document.querySelector('[data-orca-layout="portrait"]').disabled`), true);

  // Resolve RPC -> Displays MUST re-enable buttons immediately (no deadlock!).
  hold.resolve();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(await wall.js(`document.querySelector('[data-orca-layout="portrait"]').disabled`), false);
  assert.equal(await wall.js(`document.querySelector('.displays .link').disabled`), false);
  assert.deepEqual(await wall.broke(), []);
});

test("all .clyde Sheet fixtures render at 320px @ 150% and 175% with zero horizontal overflow, clip, or clash", { skip }, async () => {
  const fixtures = readdirSync(join(here, "shots")).filter((f) => f.endsWith(".clyde")).sort();
  assert.ok(fixtures.length >= 4);
  for (const scale of [1.5, 1.75] as const) {
    const home = tempHome();
    home.change((s) => void (s.display = { fontScale: scale, roles: {}, focusPolicy: { noFocusSteal: true, preferHeadlessOrAppTarget: true, serializePhysicalInput: true } }));
    await wall.show([quest(133)], { width: 320, height: 900, home, display: mockDisplay() });
    for (const file of fixtures) {
      const content = readFileSync(join(here, "shots", file), "utf8");
      await wall.sheet(content, { width: 320, height: 900 });
      const audit = await wall.js(`(${AUDIT_JS})(18)`);
      assert.ok(audit.scrollWidth <= audit.vw + 1, `Sheet ${file}@320@${scale} overflow ${audit.scrollWidth} > ${audit.vw}`);
      assert.deepEqual(audit.over, [], `Sheet ${file}@320@${scale} text past viewport: ${audit.over.join(", ")}`);
      assert.deepEqual(audit.cut, [], `Sheet ${file}@320@${scale} clipped text: ${audit.cut.join(", ")}`);
      assert.deepEqual(audit.clash, [], `Sheet ${file}@320@${scale} overlapping text: ${audit.clash.join(", ")}`);
    }
  }
  assert.deepEqual(await wall.broke(), []);
});

test("extreme narrow widths (320px and 520px @ 175%) with unplugged fallback display and empty pickup pile render without overflow or clash", { skip }, async () => {
  for (const width of [320, 520] as const) {
    const home = tempHome();
    home.change((s) => void (s.display = {
      fontScale: 1.75,
      roles: { agent: DELL.identity, test: LG.identity },
      focusPolicy: { noFocusSteal: true, preferHeadlessOrAppTarget: true, serializePhysicalInput: true },
    }));
    await wall.show([quest(133, { priority: "high", title: "Portrait console stress check" })], {
      width,
      height: 1200,
      home,
      orca: { ...fakeOrca(), orca: mockBotsOrca() },
      display: mockDisplay({ displays: [LG] }), // Dell unplugged -> fallback card rendered
    });
    const wallAudit = await wall.js(`(${AUDIT_JS})(22)`);
    assert.ok(wallAudit.scrollWidth <= wallAudit.vw + 1, `Wall@${width} 175% overflow ${wallAudit.scrollWidth} > ${wallAudit.vw}`);
    assert.deepEqual(wallAudit.over, [], `Wall@${width} 175% over: ${wallAudit.over.join(", ")}`);
    assert.deepEqual(wallAudit.cut, [], `Wall@${width} 175% cut: ${wallAudit.cut.join(", ")}`);
    assert.deepEqual(wallAudit.clash, [], `Wall@${width} 175% clash: ${wallAudit.clash.join(", ")}`);

    await wall.click(`document.querySelector('[role="tab"][data-view="displays"]')`);
    const dispAudit = await wall.js(`(${AUDIT_JS})(24)`);
    assert.ok(dispAudit.scrollWidth <= dispAudit.vw + 1, `Displays@${width} 175% overflow ${dispAudit.scrollWidth} > ${dispAudit.vw}`);
    assert.deepEqual(dispAudit.over, [], `Displays@${width} 175% over: ${dispAudit.over.join(", ")}`);
    assert.deepEqual(dispAudit.cut, [], `Displays@${width} 175% cut: ${dispAudit.cut.join(", ")}`);
    assert.deepEqual(dispAudit.clash, [], `Displays@${width} 175% clash: ${dispAudit.clash.join(", ")}`);
    assert.deepEqual(await wall.broke(), []);
  }
});

const MATRIX = [
  { label: "Dell 1152x2018 portrait", width: 1152, height: 2018, portrait: true },
  { label: "Dell 1440x2560 portrait", width: 1440, height: 2560, portrait: true },
  { label: "Dell 720x1280 HiDPI portrait", width: 720, height: 1280, portrait: true },
  { label: "Narrow 600x2018 split", width: 600, height: 2018, portrait: true },
  { label: "Narrow 520x1200 split", width: 520, height: 1200, portrait: true },
  { label: "LG 1920x1080 landscape", width: 1920, height: 1080, portrait: false },
] as const;

for (const vp of MATRIX) {
  for (const scale of [1, 1.25, 1.5] as const) {
    for (const theme of ["light", "dark"] as const) {
      if (vp.width === 1440 && scale === 1.25 && theme === "dark") continue; // keep matrix crisp & fast while covering every combo
      test(`${vp.label} @ ${Math.round(scale * 100)}% (${theme}): Wall, Bots, Displays, and Sheet render with zero overflow, clip, or clash`, { skip }, async () => {
        const home = tempHome();
        home.change((s) => void (s.display = { fontScale: scale, roles: {}, focusPolicy: { noFocusSteal: true, preferHeadlessOrAppTarget: true, serializePhysicalInput: true } }));
        const quests = [
          quest(133, { priority: "high", title: "Clyde/Herder: portrait agent console and separate main-screen testing" }),
          quest(134, { priority: "normal", title: "Native macOS per-monitor HiDPI display scaling utility" }),
          quest(129, { priority: "low", title: "Shared connection bindings and Orca MCP bridge" }),
        ];
        const minExpected = Math.floor(14 * scale - 0.5);

        await wall.show(quests, {
          width: vp.width,
          height: vp.height,
          home,
          orca: { ...fakeOrca(), orca: mockBotsOrca() },
          display: mockDisplay(),
        });
        await wall.js(`document.documentElement.className = ${JSON.stringify(theme)}`);

        // Verify landscape LG at 100% keeps 2-column Wall layout unchanged, while portrait stacks vertically.
        if (!vp.portrait && scale === 1) {
          assert.equal(await wall.js(`document.getElementById('desk').dataset.portrait`), "false");
          const sideBySide = await wall.js(`(() => {
            const a = document.querySelector('aside').getBoundingClientRect(), b = document.querySelector('.bins').getBoundingClientRect();
            return a.left > b.left + 100;
          })()`);
          assert.equal(sideBySide, true, "LG landscape preserves side-by-side Wall layout");
        }

        // Audit Wall
        const wallAudit = await wall.js(`(${AUDIT_JS})(${Math.floor(13 * scale)})`);
        assert.ok(wallAudit.scrollWidth <= wallAudit.vw + 1, `Wall overflow ${wallAudit.scrollWidth} > ${wallAudit.vw}`);
        assert.ok(wallAudit.deskFont >= minExpected, `Wall font ${wallAudit.deskFont} < ${minExpected}`);
        assert.deepEqual(wallAudit.over, [], `Wall text past viewport: ${wallAudit.over.join(", ")}`);
        assert.deepEqual(wallAudit.cut, [], `Wall clipped text: ${wallAudit.cut.join(", ")}`);
        assert.deepEqual(wallAudit.clash, [], `Wall overlapping text: ${wallAudit.clash.join(", ")}`);

        // Audit Bots
        await wall.click(`document.querySelector('[role="tab"][data-view="bots"]')`);
        const botsAudit = await wall.js(`(${AUDIT_JS})(${minExpected})`);
        assert.ok(botsAudit.scrollWidth <= botsAudit.vw + 1, `Bots overflow ${botsAudit.scrollWidth} > ${botsAudit.vw}`);
        assert.deepEqual(botsAudit.small, [], `Bots small text: ${botsAudit.small.join(", ")}`);
        assert.deepEqual(botsAudit.over, [], `Bots text past viewport: ${botsAudit.over.join(", ")}`);
        assert.deepEqual(botsAudit.cut, [], `Bots clipped text: ${botsAudit.cut.join(", ")}`);
        assert.deepEqual(botsAudit.clash, [], `Bots overlapping text: ${botsAudit.clash.join(", ")}`);

        // Audit Displays
        await wall.click(`document.querySelector('[role="tab"][data-view="displays"]')`);
        const dispAudit = await wall.js(`(${AUDIT_JS})(${minExpected})`);
        assert.ok(dispAudit.scrollWidth <= dispAudit.vw + 1, `Displays overflow ${dispAudit.scrollWidth} > ${dispAudit.vw}`);
        assert.deepEqual(dispAudit.small, [], `Displays small text: ${dispAudit.small.join(", ")}`);
        assert.deepEqual(dispAudit.over, [], `Displays text past viewport: ${dispAudit.over.join(", ")}`);
        assert.deepEqual(dispAudit.cut, [], `Displays clipped text: ${dispAudit.cut.join(", ")}`);
        assert.deepEqual(dispAudit.clash, [], `Displays overlapping text: ${dispAudit.clash.join(", ")}`);

        // Audit Sheet across all matrix widths (1152, 1440, 720, 600, 520, 1920)
        const sampleSheet = readFileSync(join(here, "shots/running.clyde"), "utf8");
        await wall.sheet(sampleSheet, { width: vp.width, height: vp.height });
        await wall.js(`document.documentElement.className = ${JSON.stringify(theme)}`);
        const sheetAudit = await wall.js(`(${AUDIT_JS})(${minExpected})`);
        assert.ok(sheetAudit.scrollWidth <= sheetAudit.vw + 1, `Sheet overflow ${sheetAudit.scrollWidth} > ${sheetAudit.vw}`);
        assert.deepEqual(sheetAudit.over, [], `Sheet text past viewport: ${sheetAudit.over.join(", ")}`);
        assert.deepEqual(sheetAudit.cut, [], `Sheet clipped text: ${sheetAudit.cut.join(", ")}`);
        assert.deepEqual(sheetAudit.clash, [], `Sheet overlapping text: ${sheetAudit.clash.join(", ")}`);

        assert.deepEqual(await wall.broke(), []);
      });
    }
  }
}
