// Unit, fault-injection, lock-race, worker IPC, and guard tests for split-display identity,
// portrait reading scale, full-screen-safe restoration, Orca pane folding, and UI focus serialization.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyOrcaPaneLayout,
  buildIsolatedChromeArgs,
  clampFrameToWorkArea,
  compileDisplayHelper,
  computeRoleTargetFrame,
  type DisplayDriver,
  type DisplayInfo,
  findDisplayByTarget,
  FONT_SCALE_DEFAULT,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  type HostProbe,
  isClosedApp,
  launchIsolatedTestBrowser,
  matchDisplay,
  normalizeDisplayPrefs,
  normalizeFontScale,
  nsVisibleToCgWorkArea,
  parseDisplayCli,
  parseOrcaPaneState,
  planOrcaPaneActions,
  readDisplayData,
  readDisplayPrefs,
  readUiFocusLock,
  rectInsideWorkArea,
  resolveRoles,
  restoreWindowToRole,
  sanitizeIdentity,
  saveDisplayRole,
  saveFontScale,
  stepFontScale,
  verifyDisplayIntegrity,
  withUiFocusLock,
} from "../core/display.ts";
import { judgeCommand } from "../guard/rules.ts";
import { desk } from "../worker.ts";
import { fakeClyde, fakeOrca, tempDir, tempHome } from "./fakes.ts";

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

const DELL_PORTRAIT: DisplayInfo = {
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

const SAMPLE_ORCA_TREE_OPEN = `App=com.stablyai.orca (pid 65031)
Window: "Orca", App: Orca.

0 standard window Orca
\t8 button Toggle sidebar
\t25 button Hide rail
\t32 button (expanded) Collapse Bots, 6 bots
\t100 splitter Resize threads, Value: 100
\t188 button Toggle right sidebar
\t295 splitter Resize sidebar, Value: 350
\t347 full screen button, Secondary Actions: zoom the window`;

const SAMPLE_ORCA_TREE_PORTRAIT = `App=com.stablyai.orca (pid 65031)
Window: "Orca", App: Orca.

0 standard window Orca
\t8 button Toggle sidebar
\t25 button Keep rail open
\t32 button (expanded) Collapse Bots, 6 bots
\t100 splitter Resize threads, Value: 100
\t305 button Show panel · 2 need you
\t347 full screen button, Secondary Actions: zoom the window`;

const SAMPLE_ORCA_TREE_MODAL = `${SAMPLE_ORCA_TREE_OPEN}
\t317 sheet open
\t\t407 button Cancel`;

test("font scale normalization, stepping, persistence, and backwards-compatible state.json rollback (E08)", () => {
  assert.equal(normalizeFontScale(100), 1);
  assert.equal(normalizeFontScale(125), 1.25);
  assert.equal(normalizeFontScale(150), 1.5);
  assert.equal(normalizeFontScale(1.25), 1.25);
  assert.equal(normalizeFontScale("10%"), FONT_SCALE_MIN);
  assert.equal(normalizeFontScale("2%"), FONT_SCALE_MIN);
  assert.equal(normalizeFontScale(10), FONT_SCALE_MIN);
  assert.equal(normalizeFontScale(50), FONT_SCALE_MIN);
  assert.equal(normalizeFontScale(300), FONT_SCALE_MAX);
  assert.equal(normalizeFontScale(NaN), FONT_SCALE_DEFAULT);
  assert.equal(normalizeFontScale("bad"), FONT_SCALE_DEFAULT);

  assert.equal(stepFontScale(1, 1), 1.15);
  assert.equal(stepFontScale(1.15, 1), 1.25);
  assert.equal(stepFontScale(1.4, 1), 1.5);
  assert.equal(stepFontScale(1.5, -1), 1.4);
  assert.equal(stepFontScale(1, -1), 1);
  assert.equal(stepFontScale(1.75, 1), 1.75);
  assert.equal(FONT_SCALE_MIN, 1);

  const home = tempHome();
  // Legacy state.json without `display` field defaults cleanly.
  assert.equal(readDisplayPrefs(home).fontScale, 1);

  const p125 = saveFontScale(home, { scale: 125 });
  assert.equal(p125.fontScale, 1.25);
  assert.equal(readDisplayPrefs(home).fontScale, 1.25);

  const p150 = saveFontScale(home, { scale: 1.5 });
  assert.equal(p150.fontScale, 1.5);

  // E08 rollback rehearsal: existing fields (`pickup`, `launches`) stay intact and valid JSON alongside `display`.
  const raw = JSON.parse(readFileSync(join(home.dir, "state.json"), "utf8"));
  assert.deepEqual(raw.pickup, { refusals: 0 });
  assert.deepEqual(raw.launches, {});
  assert.equal(raw.display.fontScale, 1.5);

  const reset = saveFontScale(home, { reset: true });
  assert.equal(reset.fontScale, 1);
});

test("AppKit NSScreen.visibleFrame converts accurately to CoreGraphics top-left work area and clamps negative/rotated bounds", () => {
  assert.deepEqual(nsVisibleToCgWorkArea({ x: 0, y: 0, width: 1920, height: 1050 }, 1080), {
    x: 0, y: 30, width: 1920, height: 1050,
  });
  assert.deepEqual(nsVisibleToCgWorkArea({ x: -1152, y: 0, width: 1152, height: 2048 }, 1080), {
    x: -1152, y: -968, width: 1152, height: 2048,
  });
  // Clamping a wide window onto Dell portrait keeps it strictly inside (-1152, -968, 1152, 2048).
  const clamped = clampFrameToWorkArea({ x: -2000, y: -2000, width: 1600, height: 2400 }, DELL_PORTRAIT.workArea);
  assert.deepEqual(clamped, { x: -1152, y: -968, width: 1152, height: 2048 });
  assert.equal(rectInsideWorkArea(clamped, DELL_PORTRAIT.workArea), true);

  // After rotation back to landscape (2048x1152), clamping adapts dynamically without hard-coded geometry.
  const rotatedWork = { x: -2048, y: -72, width: 2048, height: 1152 };
  const afterRot = clampFrameToWorkArea(clamped, rotatedWork);
  assert.equal(rectInsideWorkArea(afterRot, rotatedWork), true);
  assert.equal(afterRot.height, 1152);
});

test("stable display identity survives screen-index swap, coordinate shift, port UUID regeneration, unplug fallback, and replug", () => {
  const home = tempHome();
  saveDisplayRole(home, "agent", DELL_PORTRAIT.identity);
  saveDisplayRole(home, "test", LG.identity);
  const prefs = readDisplayPrefs(home);

  // 1. Reversed display list + shifted coordinates (-1480 -> -968) still resolve Dell to agent and LG to test.
  const shiftedDell: DisplayInfo = {
    ...DELL_PORTRAIT,
    displayId: 99,
    logical: { x: -1152, y: -1480, width: 1152, height: 2048 },
    workArea: { x: -1152, y: -1450, width: 1152, height: 2018 },
  };
  const r1 = resolveRoles([shiftedDell, LG], prefs);
  assert.equal(r1.mode, "split");
  assert.equal(r1.agent.display?.displayId, 99);
  assert.equal(r1.agent.matchedBy, "uuid");
  assert.equal(r1.test.display?.displayId, 4);
  assert.equal(r1.test.matchedBy, "uuid");

  // 2. Port/cable change regenerates macOS UUID, but vendor:model:serial still matches Dell!
  const newPortDell: DisplayInfo = {
    ...DELL_PORTRAIT,
    displayId: 77,
    identity: { ...DELL_PORTRAIT.identity, uuid: "NEW-PORT-UUID-0000" },
  };
  const mSerial = matchDisplay([LG, newPortDell], prefs.roles.agent);
  assert.equal(mSerial?.display.displayId, 77);
  assert.equal(mSerial?.matchedBy, "vendor-model-serial");

  // 3. Unplug Dell (one-display fallback): both roles resolve safely to LG WITHOUT erasing saved Dell identity.
  const rUnplugged = resolveRoles([LG], prefs);
  assert.equal(rUnplugged.mode, "single-display-fallback");
  assert.equal(rUnplugged.agent.display?.displayId, LG.displayId);
  assert.equal(rUnplugged.agent.fallback, true);
  assert.equal(rUnplugged.agent.savedMissing, true);
  assert.equal(rUnplugged.test.display?.displayId, LG.displayId);
  assert.equal(rUnplugged.test.fallback, false);
  // Saved preference on disk is preserved untouched.
  assert.equal(readDisplayPrefs(home).roles.agent?.uuid, DELL_PORTRAIT.identity.uuid);

  // 4. Replug Dell: dual-display split restores automatically!
  const rReplugged = resolveRoles([LG, DELL_PORTRAIT], readDisplayPrefs(home));
  assert.equal(rReplugged.mode, "split");
  assert.equal(rReplugged.agent.display?.displayId, DELL_PORTRAIT.displayId);
  assert.equal(rReplugged.agent.fallback, false);
  assert.equal(rReplugged.test.display?.displayId, LG.displayId);

  // 5. Ambiguous duplicate names with serial=0 never guess blindly, and conflicting non-zero serials never fall through.
  const dupA: DisplayInfo = { ...LG, displayId: 10, identity: { vendor: 1, model: 2, serial: 0, name: "Studio Display", builtin: false } };
  const dupB: DisplayInfo = { ...LG, displayId: 11, identity: { vendor: 1, model: 2, serial: 0, name: "Studio Display", builtin: false } };
  assert.equal(matchDisplay([dupA, dupB], { name: "Studio Display" }), null);

  const dellTwo: DisplayInfo = { ...DELL_PORTRAIT, displayId: 12, identity: { ...DELL_PORTRAIT.identity, uuid: "OTHER-UUID", serial: 999999999 } };
  assert.equal(matchDisplay([dellTwo], DELL_PORTRAIT.identity), null, "conflicting non-zero hardware serial must never fall through to vendor-model-name");
});

test("verifyDisplayIntegrity catches any physical pixel, logical mode, rotation, or Hz change", () => {
  assert.deepEqual(verifyDisplayIntegrity([LG, DELL_PORTRAIT], [LG, DELL_PORTRAIT]), { ok: true, changes: [] });

  const blurryDell: DisplayInfo = { ...DELL_PORTRAIT, pixelWidth: 1152, pixelHeight: 2048 };
  const bad = verifyDisplayIntegrity([LG, DELL_PORTRAIT], [LG, blurryDell]);
  assert.equal(bad.ok, false);
  assert.match(bad.changes[0], /pixels changed/);
});

test("Orca AX parser and idempotent pane planner handle portrait, focus, landscape, and open modal sheet", () => {
  const openState = parseOrcaPaneState(SAMPLE_ORCA_TREE_OPEN);
  assert.equal(openState.windowFound, true);
  assert.equal(openState.hasModalSheet, false);
  assert.equal(openState.railOpen, true);
  assert.equal(openState.leftSidebarOpen, true);
  assert.equal(openState.rightSidebarOpen, true);
  assert.equal(openState.fullScreenButtonIndex, 347);

  const portraitPlan = planOrcaPaneActions(openState, "portrait");
  assert.equal(portraitPlan.blocked, undefined);
  assert.deepEqual(portraitPlan.actions.map((a) => a.control), ["rail", "right-sidebar"]);

  const focusPlan = planOrcaPaneActions(openState, "focus");
  assert.deepEqual(focusPlan.actions.map((a) => a.control), ["rail", "right-sidebar", "left-sidebar"]);

  // Already in portrait -> zero actions (idempotent!).
  const portraitState = parseOrcaPaneState(SAMPLE_ORCA_TREE_PORTRAIT);
  assert.equal(portraitState.railOpen, false);
  assert.equal(portraitState.leftSidebarOpen, true);
  assert.equal(portraitState.rightSidebarOpen, false);
  assert.deepEqual(planOrcaPaneActions(portraitState, "portrait").actions, []);
  // Landscape restores rail + right sidebar.
  assert.deepEqual(planOrcaPaneActions(portraitState, "landscape").actions.map((a) => a.control), ["rail", "right-sidebar"]);

  // Open modal sheet blocks all pane clicks safely.
  const modalState = parseOrcaPaneState(SAMPLE_ORCA_TREE_MODAL);
  assert.equal(modalState.hasModalSheet, true);
  const blocked = planOrcaPaneActions(modalState, "portrait");
  // Embedded browser page rendering a duplicate "Hide rail" button after Orca chrome must not shadow chrome index 25.
  const shadowed = parseOrcaPaneState(`${SAMPLE_ORCA_TREE_PORTRAIT}\n\t1200 button Hide rail\n\t1201 button Toggle right sidebar`);
  assert.equal(shadowed.railOpen, false);
  assert.equal(shadowed.railButtonIndex, 25);
  assert.equal(shadowed.rightSidebarOpen, false);
  assert.equal(shadowed.rightSidebarButtonIndex, 305);
});

test("withUiFocusLock serializes concurrent writers, recovers dead-PID and expired leases, and fences expired holders (G09-G11, L01-L03, R01)", async () => {
  const home = tempHome();
  const order: string[] = [];

  const first = withUiFocusLock(home, { owner: "bot-a", reason: "first", waitMs: 3000, leaseMs: 5000 }, async (stillHeld) => {
    assert.equal(stillHeld(), true);
    assert.equal(readUiFocusLock(home).locked, true);
    assert.equal(readUiFocusLock(home).owner, "bot-a");
    order.push("a-start");
    await new Promise((r) => setTimeout(r, 120));
    order.push("a-end");
  });
  await new Promise((r) => setTimeout(r, 20));
  const second = withUiFocusLock(home, { owner: "bot-b", reason: "second", waitMs: 3000, leaseMs: 5000 }, async (stillHeld) => {
    assert.equal(stillHeld(), true);
    order.push("b-start");
    order.push("b-end");
  });
  await Promise.all([first, second]);
  assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
  assert.equal(readUiFocusLock(home).locked, false);

  // Dead PID recovery (simulates worker crash without cleanup: R01).
  const lockDir = join(home.dir, "ui-focus.lock");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "pid"), "999999");
  writeFileSync(join(lockDir, "born"), "Mon Jan 1 00:00:00 2020");
  writeFileSync(join(lockDir, "meta.json"), JSON.stringify({ owner: "crashed", reason: "dead", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  assert.equal(readUiFocusLock(home).stale, true);

  let recovered = false;
  await withUiFocusLock(home, { owner: "bot-c", reason: "recover-dead", waitMs: 2000 }, async () => {
    recovered = true;
  });
  assert.equal(recovered, true);

  // Expired lease fencing: holder's stillHeld() flips false once TTL passes.
  let heldAfterExpiry = true;
  await withUiFocusLock(home, { owner: "bot-d", reason: "short-lease", waitMs: 2000, leaseMs: 40 }, async (stillHeld) => {
    assert.equal(stillHeld(), true);
    await new Promise((r) => setTimeout(r, 70));
    heldAfterExpiry = stillHeld();
  });
  assert.equal(heldAfterExpiry, false);

  // PID reuse recovery (L02): live PID with mismatched `lstart` is detected as stale and recovered cleanly.
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "pid"), String(process.pid));
  writeFileSync(join(lockDir, "born"), "Thu Jan 1 00:00:01 1970");
  writeFileSync(join(lockDir, "token"), "reused-pid-token");
  writeFileSync(join(lockDir, "meta.json"), JSON.stringify({ owner: "reused", reason: "old", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  assert.equal(readUiFocusLock(home).stale, true);
  let recoveredReuse = false;
  await withUiFocusLock(home, { owner: "bot-e", reason: "recover-reuse", waitMs: 2000 }, async () => {
    recoveredReuse = true;
  });
  assert.equal(recoveredReuse, true);

  // Live expired-lease recovery: live PID with matching `born` but `expiresAt` in the past is recovered cleanly.
  const actualBorn = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { TZ: "UTC", LC_ALL: "C" } }).trim();
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "pid"), String(process.pid));
  writeFileSync(join(lockDir, "born"), actualBorn);
  writeFileSync(join(lockDir, "token"), "expired-live-token");
  writeFileSync(join(lockDir, "meta.json"), JSON.stringify({ owner: "stalled", reason: "expired", expiresAt: new Date(Date.now() - 5_000).toISOString() }));
  assert.equal(readUiFocusLock(home).stale, true);
  let recoveredExpired = false;
  await withUiFocusLock(home, { owner: "bot-f", reason: "recover-expired", waitMs: 2000 }, async () => {
    recoveredExpired = true;
  });
  assert.equal(recoveredExpired, true);

  // Active lock wait timeout (T08): unexpired live holder blocks waiter past waitMs.
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "pid"), String(process.pid));
  writeFileSync(join(lockDir, "born"), actualBorn);
  writeFileSync(join(lockDir, "token"), "active-live-token");
  writeFileSync(join(lockDir, "meta.json"), JSON.stringify({ owner: "busy-bot", reason: "testing", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  assert.equal(readUiFocusLock(home).locked, true);
  await assert.rejects(
    () => withUiFocusLock(home, { owner: "waiter", reason: "timeout-test", waitMs: 120 }, async () => {}),
    /Physical UI focus lock is busy \(busy-bot: testing\)/,
  );

  // Corrupt negative PID (-1) must be treated as stale rather than calling process.kill(-1, 0).
  writeFileSync(join(lockDir, "pid"), "-1");
  assert.equal(readUiFocusLock(home).stale, true);
  assert.equal(readUiFocusLock(home).pid, undefined);
});

test("restoreWindowToRole handles full-screen AX exit, non-activating AppleScript move, honest accessibility_required, and already_placed", async () => {
  const home = tempHome();
  const frontmostOrca = { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 };

  // 1. AX trusted full-screen Orca window on LG -> exits full-screen, moves to Dell portrait, focus stays on Orca.
  let orcaBounds = { x: 0, y: 0, width: 1920, height: 1080 };
  let orcaDisplay = 4;
  let orcaFs = true;
  const axDriver: DisplayDriver = {
    probe: async (): Promise<HostProbe> => ({
      platform: "darwin",
      axTrusted: true,
      screensHaveSeparateSpaces: false,
      frontmost: frontmostOrca,
      displays: [LG, DELL_PORTRAIT],
      windows: [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: orcaBounds, displayId: orcaDisplay, likelyFullScreen: orcaFs }],
    }),
    restoreAx: async ({ target, exitFullscreen }) => {
      assert.equal(exitFullscreen, true);
      orcaFs = false;
      orcaBounds = target;
      orcaDisplay = DELL_PORTRAIT.displayId;
      return { ok: true, status: "moved", axTrusted: true, fullscreenExited: true, unminimized: false, after: target };
    },
  };
  const movedAx = await restoreWindowToRole(home, axDriver, { app: "Orca", role: "agent", mode: "fill" });
  assert.equal(movedAx.ok, true);
  assert.equal(movedAx.status, "moved");
  assert.equal(movedAx.fullscreenExited, true);
  assert.equal(movedAx.focusStolen, false);
  assert.equal(movedAx.displayIntegrity.ok, true);
  assert.deepEqual(movedAx.after, DELL_PORTRAIT.workArea);

  // Calling again is an instant idempotent already_placed no-op.
  const already = await restoreWindowToRole(home, axDriver, { app: "Orca", role: "agent", mode: "fill" });
  assert.equal(already.ok, true);
  assert.equal(already.status, "already_placed");
  assert.equal(already.changed, false);

  // 2. Non-scriptable Orca off-target when AX is NOT trusted -> exits full-screen via orca computer and reports honest accessibility_required (never fakes moved).
  let fsClicks = 0;
  let unTrustedFs = true;
  const untrustedDriver: DisplayDriver = {
    probe: async (): Promise<HostProbe> => ({
      platform: "darwin",
      axTrusted: false,
      screensHaveSeparateSpaces: false,
      frontmost: frontmostOrca,
      displays: [LG, DELL_PORTRAIT],
      windows: [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: 0, y: 0, width: 1920, height: 1080 }, displayId: 4, likelyFullScreen: unTrustedFs }],
    }),
    orca: async (args) => {
      if (args[1] === "get-app-state") return { ok: true, result: { snapshot: { treeText: SAMPLE_ORCA_TREE_OPEN } } };
      if (args[1] === "click") {
        fsClicks++;
        unTrustedFs = false;
        return { ok: true, result: {} };
      }
      return { ok: true, result: {} };
    },
  };
  const needAx = await restoreWindowToRole(home, untrustedDriver, { app: "Orca", role: "agent" });
  assert.equal(needAx.ok, false);
  assert.equal(needAx.status, "accessibility_required");
  assert.equal(needAx.fullscreenExited, true);
  assert.equal(fsClicks, 1);
  assert.match(needAx.actionNeeded ?? "", /Accessibility/i);

  // 3. Scriptable Google Chrome test window moved to LG primary without AX and without stealing focus from Orca.
  let chromeBounds = { x: -1100, y: -800, width: 900, height: 700 };
  let chromeDisplay = 5;
  const scriptDriver: DisplayDriver = {
    probe: async (): Promise<HostProbe> => ({
      platform: "darwin",
      axTrusted: false,
      screensHaveSeparateSpaces: false,
      frontmost: frontmostOrca,
      displays: [LG, DELL_PORTRAIT],
      windows: [{ windowId: 9001, pid: 999, owner: "Google Chrome", title: "Clyde Test Page", bounds: chromeBounds, displayId: chromeDisplay, likelyFullScreen: false }],
    }),
    setAppleScriptBounds: async (app, title, bounds, requireTitle) => {
      assert.equal(app, "Google Chrome");
      assert.equal(title, "Clyde Test Page");
      assert.equal(requireTitle, true);
      chromeBounds = bounds;
      chromeDisplay = LG.displayId;
      return { ok: true };
    },
  };
  const movedChrome = await restoreWindowToRole(home, scriptDriver, { app: "Google Chrome", windowId: 9001, role: "test", mode: "fit" });
  assert.equal(movedChrome.ok, true);
  assert.equal(movedChrome.status, "moved");
  assert.equal(movedChrome.focusStolen, false);
  assert.equal(rectInsideWorkArea(movedChrome.after!, LG.workArea), true);
});

test("applyOrcaPaneLayout verifies post-loop convergence, blocks on modal sheet, and is idempotent", async () => {
  const home = tempHome();
  let tree = SAMPLE_ORCA_TREE_OPEN;
  const clicks: number[] = [];

  const driver: DisplayDriver = {
    probe: async (): Promise<HostProbe> => ({
      platform: "darwin",
      axTrusted: false,
      screensHaveSeparateSpaces: false,
      frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
      displays: [LG, DELL_PORTRAIT],
      windows: [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: -1152, y: -938, width: 1152, height: 2018 }, displayId: 5, likelyFullScreen: false }],
    }),
    orca: async (args) => {
      if (args[1] === "get-app-state") return { ok: true, result: { snapshot: { treeText: tree } } };
      if (args[1] === "click") {
        const idx = Number(args[args.indexOf("--element-index") + 1]);
        clicks.push(idx);
        if (idx === 25) tree = tree.replace("25 button Hide rail", "25 button Keep rail open");
        if (idx === 188) tree = tree.replace("\t188 button Toggle right sidebar\n", "\t305 button Show panel · 2 need you\n").replace("\t295 splitter Resize sidebar, Value: 350\n", "");
        return { ok: true, result: {} };
      }
      return { ok: true, result: {} };
    },
  };

  const res = await applyOrcaPaneLayout(home, driver, "portrait");
  assert.equal(res.ok, true);
  assert.equal(res.status, "applied");
  assert.deepEqual(clicks, [25, 188]);
  assert.equal(res.after?.railOpen, false);
  assert.equal(res.after?.rightSidebarOpen, false);
  assert.equal(res.after?.leftSidebarOpen, true);

  // Second run is a clean no-op.
  const second = await applyOrcaPaneLayout(home, driver, "portrait");
  assert.equal(second.ok, true);
  assert.equal(second.status, "already_applied");
  assert.deepEqual(second.actionsTaken, []);

  // Open modal sheet blocks safely.
  tree = SAMPLE_ORCA_TREE_MODAL;
  const blocked = await applyOrcaPaneLayout(home, driver, "landscape");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, "modal_open");

  // Unresponsive UI that ignores clicks must return ok: false (never falsely claim applied).
  const stuckDriver: DisplayDriver = {
    ...driver,
    orca: async (args) =>
      args[1] === "get-app-state" ? { ok: true, result: { snapshot: { treeText: SAMPLE_ORCA_TREE_OPEN } } } : { ok: true, result: {} },
  };
  const stuck = await applyOrcaPaneLayout(home, stuckDriver, "portrait");
  assert.equal(stuck.ok, false);
  assert.equal(stuck.status, "error");
  assert.match(stuck.error ?? "", /did not converge/i);
});

test("worker IPC broadcasts display updates and serves zero-subprocess display.prefs", async () => {
  const home = tempHome();
  const posted: [string, unknown][] = [];
  let probeCount = 0;
  const driver: DisplayDriver = {
    probe: async () => {
      probeCount++;
      return {
        platform: "darwin",
        axTrusted: false,
        screensHaveSeparateSpaces: false,
        frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
        displays: [LG, DELL_PORTRAIT],
        windows: [],
      };
    },
  };
  const host = {
    storage: { get: async () => null, set: async () => {}, delete: async () => {} },
    host: { call: async () => {} },
    panels: { post: (e: string, p: unknown) => void posted.push([e, p]) },
  };
  const handlers = desk(host as any, { clyde: fakeClyde([]).clyde, orca: fakeOrca().orca, home, display: driver });

  const initial = await handlers["display.prefs"](undefined) as { fontScale: number };
  assert.equal(initial.fontScale, 1);
  assert.equal(probeCount, 0, "display.prefs must not spawn OS display probe");

  const updated = await handlers["display.setFontScale"]({ scale: 1.5 }) as { prefs: { fontScale: number } };
  assert.equal(updated.prefs.fontScale, 1.5);
  assert.equal(posted.length, 1);
  assert.equal(posted[0][0], "display");
  assert.equal((posted[0][1] as { fontScale: number }).fontScale, 1.5);

  const bound = await handlers["display.setRole"]({ role: "agent", identity: DELL_PORTRAIT.identity }) as { resolved: { mode: string } };
  assert.equal(bound.resolved.mode, "split");
  assert.equal(probeCount, 1);
});

test("buildIsolatedChromeArgs uses background launch (-g -n) and disposable user-data-dir on primary LG", () => {
  const target = computeRoleTargetFrame("test", LG, { mode: "fit", width: 1000, height: 700 });
  assert.equal(rectInsideWorkArea(target, LG.workArea), true);
  const args = buildIsolatedChromeArgs({ url: "http://127.0.0.1:4123/test", target, userDataDir: "/tmp/clyde-test-1", debugPort: 0 });
  assert.equal(args[0], "-g");
  assert.equal(args[1], "-n");
  assert.ok(args.includes("--user-data-dir=/tmp/clyde-test-1"));
  assert.ok(args.includes(`--window-position=${target.x},${target.y}`));
  assert.ok(args.includes(`--window-size=${target.width},${target.height}`));
});

test("parseDisplayCli and guard/rules enforce strict bot-only allowlist for ./desk display", () => {
  assert.deepEqual(parseDisplayCli(["status", "--json"]), { action: "status", json: true });
  assert.deepEqual(parseDisplayCli(["scale", "125%"]), { action: "scale", value: 1.25, json: false });
  assert.deepEqual(parseDisplayCli(["scale", "reset"]), { action: "scale", value: "reset", json: false });
  assert.deepEqual(parseDisplayCli(["bind", "agent", "DELL"]), { action: "bind", role: "agent", target: "DELL", json: false });
  assert.deepEqual(parseDisplayCli(["layout", "portrait"]), { action: "layout", preset: "portrait", json: false });
  assert.deepEqual(parseDisplayCli(["restore", "Orca", "--role", "agent", "--mode", "fill"]), {
    action: "restore", app: "Orca", role: "agent", windowId: undefined, mode: "fill", json: false,
  });
  assert.throws(() => parseDisplayCli(["layout", "bogus"]));
  assert.throws(() => parseDisplayCli(["restore", "-bad"]));

  const botCtx = { cwd: "/tmp/clyde", workspace: "/tmp/clyde", desk: "/tmp/desk", read: () => null, bot: true };
  const questCtx = { cwd: "/tmp/work", workspace: "/tmp/work", desk: "/tmp/desk", read: () => null, bot: false };

  // Allowed for Clyde's bot:
  assert.equal(judgeCommand("./desk display", botCtx), null);
  assert.equal(judgeCommand("./desk display status --json", botCtx), null);
  assert.equal(judgeCommand("./desk display scale 125", botCtx), null);
  assert.equal(judgeCommand("./desk display scale reset", botCtx), null);
  assert.equal(judgeCommand("./desk display bind agent 1CE3E515", botCtx), null);
  assert.equal(judgeCommand("./desk display layout portrait --json", botCtx), null);
  assert.equal(judgeCommand("./desk display restore Orca --role agent", botCtx), null);

  // Refused for quest chats:
  assert.notEqual(judgeCommand("./desk display", questCtx), null);
  assert.notEqual(judgeCommand("./desk display layout portrait", questCtx), null);

  // Refused for Clyde's bot on closed/sensitive apps, substring bypasses, shell expansions, zero scale, or unknown subcommands:
  assert.notEqual(judgeCommand("./desk display restore Terminal --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore erminal --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore system --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore keych --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore 1pass --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore ghost --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore a --window-id 123 --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore Keychain --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore 'System Settings' --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore .app --window-id 713 --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display restore 'System Information' --role test", botCtx), null);
  assert.notEqual(judgeCommand("./desk display scale 00", botCtx), null);
  assert.notEqual(judgeCommand('./desk display scale "$SCALE"', botCtx), null);
  assert.notEqual(judgeCommand("./desk display unknown", botCtx), null);
  assert.equal(parseDisplayCli(["scale", "10%"]).value, 1);
  assert.throws(() => parseDisplayCli(["scale", "00"]));
  assert.throws(() => parseDisplayCli(["scale", "-50"]));
  assert.throws(() => parseDisplayCli(["bind", "agent", "   "]));
});

test("CLOSED_APPS enforcement blocks protected apps in restoreWindowToRole, rejects substrings, and redacts readDisplayData (X01)", async () => {
  const home = tempHome();
  assert.equal(isClosedApp("Terminal"), true);
  assert.equal(isClosedApp("1Password"), true);
  assert.equal(isClosedApp("Keychain Access"), true);
  assert.equal(isClosedApp("System Settings"), true);
  assert.equal(isClosedApp("Orca"), false);
  assert.equal(isClosedApp("Google Chrome"), false);

  const probeWithSensitive: HostProbe = {
    platform: "darwin",
    axTrusted: true,
    screensHaveSeparateSpaces: false,
    frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
    displays: [LG, DELL_PORTRAIT],
    windows: [
      { windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: 0, y: 30, width: 900, height: 700 }, displayId: 4, likelyFullScreen: false },
      { windowId: 709, pid: 2222, owner: "Terminal", title: "ssh prod-secret", bounds: { x: 100, y: 100, width: 800, height: 600 }, displayId: 4, likelyFullScreen: false },
      { windowId: 710, pid: 3333, owner: "1Password", title: "Vault", bounds: { x: 120, y: 120, width: 700, height: 500 }, displayId: 4, likelyFullScreen: false },
      { windowId: 711, pid: 4444, owner: "System Settings", title: "Privacy", bounds: { x: 140, y: 140, width: 700, height: 500 }, displayId: 4, likelyFullScreen: false },
    ],
  };

  let restoreCalls = 0;
  const driver: DisplayDriver = {
    probe: async () => probeWithSensitive,
    restoreAx: async () => {
      restoreCalls++;
      return { ok: true, status: "moved", axTrusted: true, fullscreenExited: false, unminimized: false };
    },
    setAppleScriptBounds: async () => {
      restoreCalls++;
      return { ok: true };
    },
  };

  // readDisplayData must redact closed apps' windows (windowIds/titles never leak).
  const data = await readDisplayData(home, driver);
  assert.deepEqual(data.windows.map((w) => w.owner), ["Orca"]);

  // Direct restore on closed apps is refused with invalid_request.
  for (const app of ["Terminal", "1Password", "Keychain Access", "System Settings", "Ghostty"]) {
    const r = await restoreWindowToRole(home, driver, { app, role: "test" });
    assert.equal(r.ok, false);
    assert.equal(r.status, "invalid_request");
  }
  // Substring attempts NEVER match Orca or Terminal!
  const subOrc = await restoreWindowToRole(home, driver, { app: "Orc", role: "agent" });
  assert.equal(subOrc.ok, false);
  assert.equal(subOrc.status, "window_not_found");
  const subTermWid = await restoreWindowToRole(home, driver, { app: "erminal", windowId: 709, role: "test" });
  assert.equal(subTermWid.ok, false);
  assert.equal(subTermWid.status, "window_not_found");
  assert.equal(restoreCalls, 0);

  // readDisplayData degrades gracefully when probe() throws (A17, T01).
  const brokenData = await readDisplayData(home, { probe: async () => { throw new Error("swift helper failed"); } });
  assert.equal(brokenData.displays.length, 0);
  assert.match(brokenData.error ?? "", /swift helper failed/);
});

test("restoreWindowToRole covers all error statuses, default fill resize, Path 1 non-fallthrough, and coversFullDisplay recovery (A04, A15, T01)", async () => {
  const home = tempHome();
  const baseProbe = (overrides: Partial<HostProbe> = {}): HostProbe => ({
    platform: "darwin",
    axTrusted: false,
    screensHaveSeparateSpaces: false,
    frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
    displays: [LG, DELL_PORTRAIT],
    windows: [],
    ...overrides,
  });

  // Invalid inputs (NaN width, bad mode, bad windowId, bad role).
  assert.equal((await restoreWindowToRole(home, { probe: async () => baseProbe() }, { app: "Orca", role: "test", width: NaN })).status, "invalid_request");
  assert.equal((await restoreWindowToRole(home, { probe: async () => baseProbe() }, { app: "Orca", role: "test", mode: "bogus" as any })).status, "invalid_request");
  assert.equal((await restoreWindowToRole(home, { probe: async () => baseProbe() }, { app: "Orca", role: "test", windowId: 0 })).status, "invalid_request");
  assert.equal((await restoreWindowToRole(home, { probe: async () => baseProbe() }, { app: "Orca", role: "other" as any })).status, "invalid_request");

  // display_unavailable & window_not_found & probe error.
  assert.equal((await restoreWindowToRole(home, { probe: async () => baseProbe({ displays: [] }) }, { app: "Orca", role: "agent" })).status, "display_unavailable");
  assert.equal((await restoreWindowToRole(home, { probe: async () => baseProbe({ windows: [] }) }, { app: "Orca", role: "agent" })).status, "window_not_found");
  assert.equal((await restoreWindowToRole(home, { probe: async () => { throw new Error("probe boom"); } }, { app: "Orca", role: "agent" })).status, "error");

  // Default agent restore (mode omitted) resizes a small 500x500 window already on Dell to fill portrait!
  let orcaRect = { x: -1152, y: -968, width: 500, height: 500 };
  const fillDriver: DisplayDriver = {
    probe: async () => baseProbe({
      axTrusted: true,
      windows: [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: orcaRect, displayId: DELL_PORTRAIT.displayId, likelyFullScreen: false }],
    }),
    restoreAx: async ({ target }) => {
      orcaRect = target;
      return { ok: true, status: "moved", axTrusted: true, fullscreenExited: false, unminimized: false, after: target };
    },
  };
  const resized = await restoreWindowToRole(home, fillDriver, { app: "Orca", role: "agent" });
  assert.equal(resized.ok, true);
  assert.equal(resized.status, "moved");
  assert.deepEqual(resized.after, DELL_PORTRAIT.workArea);

  // Path 1 fullscreen_exit_timeout when driver.orca is missing.
  const fsTimeout = await restoreWindowToRole(home, {
    probe: async () => baseProbe({
      windows: [{ windowId: 901, pid: 999, owner: "Google Chrome", title: "Test", bounds: { x: 0, y: 0, width: 1920, height: 1080 }, displayId: 4, likelyFullScreen: true }],
    }),
    setAppleScriptBounds: async () => ({ ok: true }),
  }, { app: "Google Chrome", role: "test" });
  assert.equal(fsTimeout.ok, false);
  assert.equal(fsTimeout.status, "fullscreen_exit_timeout");

  // Path 1 -> Path 3 non-fallthrough: after exiting FS, AppleScript failure surfaces directly without clicking full-screen button again!
  let chromeFs = true;
  let orcaClicks = 0;
  const noFallthroughDriver: DisplayDriver = {
    probe: async () => baseProbe({
      axTrusted: false,
      windows: [{ windowId: 902, pid: 999, owner: "Google Chrome", title: "Test", bounds: { x: 0, y: 0, width: 1920, height: 1080 }, displayId: 4, likelyFullScreen: chromeFs }],
    }),
    setAppleScriptBounds: async () => ({ ok: false, error: "Requested window title was not found." }),
    orca: async (args) => {
      if (args[1] === "hotkey") { chromeFs = false; return { ok: true, result: {} }; }
      if (args[1] === "click") { orcaClicks++; return { ok: true, result: {} }; }
      return { ok: true, result: { snapshot: { treeText: SAMPLE_ORCA_TREE_OPEN } } };
    },
  };
  const asErr = await restoreWindowToRole(home, noFallthroughDriver, { app: "Google Chrome", windowId: 902, role: "test" });
  assert.equal(asErr.ok, false);
  assert.equal(asErr.status, "error");
  assert.equal(asErr.fullscreenExited, true);
  assert.match(asErr.error ?? "", /Requested window title was not found/);
  assert.equal(orcaClicks, 0, "must never fall through to Path 3 and re-click full-screen button");

  // coversFullDisplay recovery on display without menu-bar inset (Dell portrait) when !axTrusted.
  let dellChromeRect = { x: -1152, y: -968, width: 1152, height: 2048 };
  let dellChromeCovers = true;
  let hotkeyCount = 0;
  let setCount = 0;
  const dellFsDriver: DisplayDriver = {
    probe: async () => baseProbe({
      axTrusted: false,
      windows: [{ windowId: 903, pid: 999, owner: "Google Chrome", title: "DellFS", bounds: dellChromeRect, displayId: DELL_PORTRAIT.displayId, coversFullDisplay: dellChromeCovers, likelyFullScreen: false }],
    }),
    setAppleScriptBounds: async (_app, _title, target) => {
      setCount++;
      if (!dellChromeCovers) dellChromeRect = target;
      return { ok: true };
    },
    orca: async (args) => {
      if (args[1] === "hotkey") {
        hotkeyCount++;
        dellChromeCovers = false;
        dellChromeRect = { x: -1100, y: -900, width: 900, height: 800 };
        return { ok: true, result: {} };
      }
      return { ok: true, result: {} };
    },
  };
  const recoveredFs = await restoreWindowToRole(home, dellFsDriver, { app: "Google Chrome", role: "test" });
  assert.equal(recoveredFs.ok, true);
  assert.equal(recoveredFs.status, "moved");
  assert.equal(recoveredFs.fullscreenExited, true);
  assert.equal(hotkeyCount, 1);
  assert.equal(setCount, 2);
});

test("applyOrcaPaneLayout rejects unrecognized AX tree, reports mid-loop window_not_found accurately, and never oscillates a control", async () => {
  const home = tempHome();
  const baseProbe = (): HostProbe => ({
    platform: "darwin",
    axTrusted: false,
    screensHaveSeparateSpaces: false,
    frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
    displays: [LG, DELL_PORTRAIT],
    windows: [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: -1152, y: -938, width: 1152, height: 2018 }, displayId: 5, likelyFullScreen: false }],
  });

  // Unrecognized AX tree (no pane buttons) must fail with status="error", NOT already_applied!
  const unrec = await applyOrcaPaneLayout(home, {
    probe: async () => baseProbe(),
    orca: async () => ({ ok: true, result: { snapshot: { treeText: "0 standard window Orca\n\t1 button Settings" } } }),
  }, "portrait");
  assert.equal(unrec.ok, false);
  assert.equal(unrec.status, "error");
  assert.match(unrec.error ?? "", /controls were not found/i);

  // Mid-loop window disappearance reports window_not_found (not modal_open).
  let reads = 0;
  let seenMaxElements = "";
  const vanish = await applyOrcaPaneLayout(home, {
    probe: async () => baseProbe(),
    orca: async (args) => {
      if (args[1] === "get-app-state") {
        seenMaxElements = args[args.indexOf("--max-elements") + 1] ?? "";
        reads++;
        return { ok: true, result: { snapshot: { treeText: reads === 1 ? SAMPLE_ORCA_TREE_OPEN : "" } } };
      }
      return { ok: true, result: {} };
    },
  }, "portrait");
  assert.equal(seenMaxElements, "2500");
  assert.equal(vanish.ok, false);
  assert.equal(vanish.status, "window_not_found");

  // Unresponsive controls: each control is clicked AT MOST ONCE (never oscillated 3 times!).
  const clickedIdx: number[] = [];
  const noOsc = await applyOrcaPaneLayout(home, {
    probe: async () => baseProbe(),
    orca: async (args) => {
      if (args[1] === "get-app-state") return { ok: true, result: { snapshot: { treeText: SAMPLE_ORCA_TREE_OPEN } } };
      if (args[1] === "click") clickedIdx.push(Number(args[args.indexOf("--element-index") + 1]));
      return { ok: true, result: {} };
    },
  }, "portrait");
  assert.equal(noOsc.ok, false);
  assert.deepEqual(clickedIdx, [25, 188], "clicks rail once and right-sidebar once, never repeating a control");
});

test("compileDisplayHelper cleans up on concurrent failure and recovers on subsequent valid compile (S03, G06, T03)", { skip: process.platform !== "darwin" }, async () => {
  const home = tempHome();
  const dir = tempDir();
  const badSrc = join(dir, "bad.swift");
  writeFileSync(badSrc, "this is not valid swift code !!!\n");

  const [r1, r2] = await Promise.allSettled([
    compileDisplayHelper(home, badSrc),
    compileDisplayHelper(home, badSrc),
  ]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  const binDir = join(home.dir, "bin");
  if (existsSync(binDir)) {
    assert.deepEqual(readdirSync(binDir).filter((f) => f.includes(".tmp.")), [], "no stray .tmp files left after failed compile");
  }

  const goodSrc = join(dir, "good.swift");
  writeFileSync(goodSrc, 'print("ok")\n');
  const bin = await compileDisplayHelper(home, goodSrc);
  assert.equal(existsSync(bin), true);
  assert.equal(await compileDisplayHelper(home, goodSrc), bin, "cached binary reused on second call");
});

test("launchIsolatedTestBrowser cleans up userDataDir on error and fences expired lock lease (G07, T03)", async () => {
  const home = tempHome();
  const probe = async (): Promise<HostProbe> => ({
    platform: "darwin",
    axTrusted: false,
    screensHaveSeparateSpaces: false,
    frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
    displays: [LG, DELL_PORTRAIT],
    windows: [],
  });

  // Invalid protocol rejected.
  await assert.rejects(() => launchIsolatedTestBrowser(home, { probe }, { url: "file:///etc/passwd" }), /http:/);

  // Launcher error removes created userDataDir cleanly.
  let createdDir = "";
  await assert.rejects(
    () =>
      launchIsolatedTestBrowser(home, {
        probe,
        openLauncher: async (args) => {
          createdDir = args.find((a) => a.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length) ?? "";
          assert.ok(createdDir && existsSync(createdDir));
          throw new Error("launch failed");
        },
      }, { url: "http://127.0.0.1:4123/test" }),
    /launch failed/,
  );
  assert.equal(existsSync(createdDir), false, "temp profile directory removed on launch failure");

  // Expired lease fences openLauncher before launching Chrome.
  let launcherInvoked = false;
  await assert.rejects(
    () =>
      launchIsolatedTestBrowser(home, {
        probe: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return probe();
        },
        openLauncher: async () => {
          launcherInvoked = true;
        },
      }, { url: "http://127.0.0.1:4123/test", leaseMs: 10 }),
    /lease expired/i,
  );
  assert.equal(launcherInvoked, false);
});

test("worker IPC safely handles display.read, display.restore, display.layout, null payloads, and identity length caps (A01, A16)", async () => {
  const home = tempHome();
  const driver: DisplayDriver = {
    probe: async () => ({
      platform: "darwin",
      axTrusted: false,
      screensHaveSeparateSpaces: false,
      frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
      displays: [LG, DELL_PORTRAIT],
      windows: [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: -1152, y: -968, width: 1152, height: 2048 }, displayId: 5, likelyFullScreen: false }],
    }),
    orca: async () => ({ ok: true, result: { snapshot: { treeText: SAMPLE_ORCA_TREE_PORTRAIT } } }),
  };
  const host = {
    storage: { get: async () => null, set: async () => {}, delete: async () => {} },
    host: { call: async () => {} },
    panels: { post: () => {} },
  };
  const handlers = desk(host as any, { clyde: fakeClyde([]).clyde, orca: fakeOrca().orca, home, display: driver });

  const read = await handlers["display.read"](undefined) as { displays: DisplayInfo[] };
  assert.equal(read.displays.length, 2);

  const restored = await handlers["display.restore"]({ app: "Orca", role: "agent" }) as { status: string };
  assert.equal(restored.status, "already_placed");

  const laidOut = await handlers["display.layout"]({ preset: "portrait" }) as { status: string };
  assert.equal(laidOut.status, "already_applied");

  // Null / undefined payloads must never crash with TypeError.
  const nullScale = await handlers["display.setFontScale"](null) as { prefs: { fontScale: number } };
  assert.equal(nullScale.prefs.fontScale, 1);
  const pctStrScale = await handlers["display.setFontScale"]({ scale: "125%" }) as { prefs: { fontScale: number } };
  assert.equal(pctStrScale.prefs.fontScale, 1.25);
  const nullRestore = await handlers["display.restore"](null) as { status: string };
  assert.equal(nullRestore.status, "invalid_request");
  const nullLayout = await handlers["display.layout"](null) as { status: string };
  assert.equal(nullLayout.status, "error");
  await assert.rejects(() => handlers["display.setRole"](null), /Role must be agent or test/);

  // sanitizeIdentity caps oversized strings at 256 chars.
  const capped = sanitizeIdentity({ uuid: "x".repeat(500), name: "y".repeat(500) });
  assert.equal(capped?.uuid?.length, 256);
  assert.equal(capped?.name?.length, 256);
});

test("findDisplayByTarget supports unique 8-char UUID prefix and rejects ambiguous duplicate names", () => {
  assert.equal(findDisplayByTarget([LG, DELL_PORTRAIT], "1CE3E515").displayId, DELL_PORTRAIT.displayId);
  assert.equal(findDisplayByTarget([LG, DELL_PORTRAIT], "4").displayId, LG.displayId);
  assert.equal(findDisplayByTarget([LG, DELL_PORTRAIT], "DELL").displayId, DELL_PORTRAIT.displayId);
  assert.throws(() => findDisplayByTarget([LG], "   "), /cannot be empty/i);

  const dupA: DisplayInfo = { ...DELL_PORTRAIT, displayId: 5 };
  const dupB: DisplayInfo = { ...DELL_PORTRAIT, displayId: 6, identity: { ...DELL_PORTRAIT.identity, uuid: "1CE3E515-FFFF-0000-0000-000000000002" } };
  assert.throws(() => findDisplayByTarget([dupA, dupB], "DELL U2722D"), /matches multiple displays/);
  assert.throws(() => findDisplayByTarget([dupA, dupB], "1CE3E515"), /ambiguous/i);
  assert.throws(() => findDisplayByTarget([LG], "nonexistent"), /No connected display matches/);
});

test("Round 2 Breaker regressions: .app wildcard blocked, prototype keys safe, strict windowId tracking, same-display convergence, and partial-error state", async () => {
  const home = tempHome();
  assert.equal(isClosedApp("System Information"), true);

  // 1. ".app" wildcard bypass & closed-app owner oracle blocked; prototype keys ("constructor", "__proto__") safe.
  let sideEffects = 0;
  const multiWinProbe: HostProbe = {
    platform: "darwin",
    axTrusted: true,
    screensHaveSeparateSpaces: false,
    frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
    displays: [LG, DELL_PORTRAIT],
    windows: [
      { windowId: 709, pid: 2222, owner: "Terminal", title: "secret", bounds: { x: 0, y: 30, width: 800, height: 600 }, displayId: 4, likelyFullScreen: false },
      { windowId: 712, pid: 5555, owner: "System Information", title: "Hardware", bounds: { x: 0, y: 30, width: 800, height: 600 }, displayId: 4, likelyFullScreen: false },
      { windowId: 713, pid: 6666, owner: "Safari", title: "Bank", bounds: { x: 0, y: 30, width: 800, height: 600 }, displayId: 4, likelyFullScreen: false },
    ],
  };
  const guardedDriver: DisplayDriver = {
    probe: async () => multiWinProbe,
    restoreAx: async () => { sideEffects++; return { ok: true, status: "moved", axTrusted: true, fullscreenExited: false, unminimized: false }; },
    setAppleScriptBounds: async () => { sideEffects++; return { ok: true }; },
  };
  for (const wid of [709, 712, 713]) {
    const r = await restoreWindowToRole(home, guardedDriver, { app: ".app", windowId: wid, role: "test" });
    assert.equal(r.ok, false);
    assert.equal(r.status, "invalid_request");
    assert.doesNotMatch(r.error ?? "", /Terminal|System Information|Safari/);
  }
  for (const protoKey of ["constructor", "__proto__", "toString"]) {
    const r = await restoreWindowToRole(home, guardedDriver, { app: protoKey, role: "test" });
    assert.equal(r.ok, false);
    assert.equal(r.status, "window_not_found");
  }
  assert.equal(sideEffects, 0);

  // 2. Targeted windowId vanishing during move MUST NOT fall back to personal Chrome window 2462 and falsely report moved!
  let vanished = false;
  const vanishDriver: DisplayDriver = {
    probe: async () => ({
      platform: "darwin",
      axTrusted: false,
      screensHaveSeparateSpaces: false,
      frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
      displays: [LG, DELL_PORTRAIT],
      windows: [
        { windowId: 2462, pid: 999, owner: "Google Chrome", title: "Personal", bounds: { x: 200, y: 100, width: 1200, height: 800 }, displayId: 4, likelyFullScreen: false },
        ...(vanished ? [] : [{ windowId: 9001, pid: 999, owner: "Google Chrome", title: "Test", bounds: { x: -1100, y: -800, width: 900, height: 700 }, displayId: 5, likelyFullScreen: false }]),
      ],
    }),
    setAppleScriptBounds: async () => { vanished = true; return { ok: true }; },
  };
  const vanishedRes = await restoreWindowToRole(home, vanishDriver, { app: "Google Chrome", windowId: 9001, role: "test", mode: "fit" });
  assert.equal(vanishedRes.ok, false);
  assert.equal(vanishedRes.status, "error");
  assert.equal(vanishedRes.after, null);

  // 3. Same-display Dell no-menu-bar full-screen Chrome with explicit width/height triggers coversFullDisplay recovery!
  let sameDellBounds = { x: -1152, y: -968, width: 1152, height: 2048 };
  let sameDellCovers = true;
  let sameDellHotkeys = 0;
  const sameDellDriver: DisplayDriver = {
    probe: async () => ({
      platform: "darwin",
      axTrusted: false,
      screensHaveSeparateSpaces: false,
      frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
      displays: [LG, DELL_PORTRAIT],
      windows: [{ windowId: 9010, pid: 999, owner: "Google Chrome", title: "DellSameFS", bounds: sameDellBounds, displayId: 5, coversFullDisplay: sameDellCovers, likelyFullScreen: false }],
    }),
    setAppleScriptBounds: async (_a, _t, target) => {
      if (!sameDellCovers) sameDellBounds = target;
      return { ok: true };
    },
    orca: async (args) => {
      if (args[1] === "hotkey") {
        sameDellHotkeys++;
        sameDellCovers = false;
        sameDellBounds = { x: -1100, y: -900, width: 900, height: 800 };
      }
      return { ok: true, result: {} };
    },
  };
  const sameDellRes = await restoreWindowToRole(home, sameDellDriver, { app: "Google Chrome", role: "agent", mode: "fit", width: 800, height: 600 });
  assert.equal(sameDellRes.ok, true);
  assert.equal(sameDellRes.status, "moved");
  assert.equal(sameDellRes.fullscreenExited, true);
  assert.equal(sameDellHotkeys, 1);
  assert.equal(sameDellRes.after?.width, 800);

  // 4. Failed same-display fill resize (restoreAx returns ok:true with unchanged 500x500) must NOT report ok:true moved!
  const noopAxDriver: DisplayDriver = {
    probe: async () => ({
      platform: "darwin",
      axTrusted: true,
      screensHaveSeparateSpaces: false,
      frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
      displays: [LG, DELL_PORTRAIT],
      windows: [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: -1152, y: -968, width: 500, height: 500 }, displayId: 5, likelyFullScreen: false }],
    }),
    restoreAx: async () => ({ ok: true, status: "moved", axTrusted: true, fullscreenExited: false, unminimized: false, after: { x: -1152, y: -968, width: 500, height: 500 } }),
  };
  const noopFill = await restoreWindowToRole(home, noopAxDriver, { app: "Orca", role: "agent", mode: "fill" });
  assert.equal(noopFill.ok, false);
  assert.equal(noopFill.status, "error");
  assert.equal(noopFill.changed, false);

  // 5. Partial-action state preserved when error is thrown mid-operation in applyOrcaPaneLayout.
  let stateCalls = 0;
  const midThrowDriver: DisplayDriver = {
    probe: async () => ({
      platform: "darwin",
      axTrusted: false,
      screensHaveSeparateSpaces: false,
      frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
      displays: [LG, DELL_PORTRAIT],
      windows: [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: -1152, y: -938, width: 1152, height: 2018 }, displayId: 5, likelyFullScreen: false }],
    }),
    orca: async (args) => {
      if (args[1] === "get-app-state") {
        stateCalls++;
        if (stateCalls >= 2) return { ok: false, sure: true, error: "transient AX failure" };
        return { ok: true, result: { snapshot: { treeText: SAMPLE_ORCA_TREE_OPEN } } };
      }
      return { ok: true, result: {} };
    },
  };
  const partialErr = await applyOrcaPaneLayout(home, midThrowDriver, "portrait");
  assert.equal(partialErr.ok, false);
  assert.equal(partialErr.status, "error");
  assert.equal(partialErr.windowId, 708);
  assert.equal(partialErr.actionsTaken.length, 1);

  // 6. Round 3 Breaker regressions:
  // 6a. Path 2 (restoreAx) MUST NOT return ok:true moved when tracked window vanishes from CGWindowList even if windowId is omitted.
  let probeCall = 0;
  const axVanishDriver: DisplayDriver = {
    probe: async () => ({
      platform: "darwin",
      axTrusted: true,
      screensHaveSeparateSpaces: false,
      frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
      displays: [LG, DELL_PORTRAIT],
      windows: probeCall++ === 0
        ? [{ windowId: 708, pid: 65031, owner: "Orca", title: "Orca", bounds: { x: 0, y: 30, width: 1000, height: 800 }, displayId: 4, likelyFullScreen: false }]
        : [],
    }),
    restoreAx: async ({ target }) => ({ ok: true, status: "moved", axTrusted: true, fullscreenExited: false, unminimized: false, after: target }),
  };
  const axVanished = await restoreWindowToRole(home, axVanishDriver, { app: "Orca", role: "agent", mode: "fill" });
  assert.equal(axVanished.ok, false);
  assert.equal(axVanished.status, "error");
  assert.equal(axVanished.after, null);

  // 6b. readDisplayData re-reads prefs AFTER async probe resolves so scale changes during probe are never rewound.
  const freshHome = tempHome();
  const holdProbe = Promise.withResolvers<HostProbe>();
  const readPromise = readDisplayData(freshHome, { probe: () => holdProbe.promise });
  saveFontScale(freshHome, { scale: 1.25 });
  holdProbe.resolve({
    platform: "darwin",
    axTrusted: false,
    screensHaveSeparateSpaces: false,
    frontmost: null,
    displays: [LG, DELL_PORTRAIT],
    windows: [],
  });
  const freshRead = await readPromise;
  assert.equal(freshRead.prefs.fontScale, 1.25);
  assert.ok(freshRead.prefs.updatedAt);

  // 6c. launchIsolatedTestBrowser returns ok:false when displayIntegrity detects an unexpected resolution drop.
  let launchProbeStep = 0;
  const corruptDisplayLaunch = await launchIsolatedTestBrowser(freshHome, {
    probe: async () => ({
      platform: "darwin",
      axTrusted: false,
      screensHaveSeparateSpaces: false,
      frontmost: { name: "Orca", bundleId: "com.stablyai.orca", pid: 65031 },
      displays: launchProbeStep++ === 0 ? [LG, DELL_PORTRAIT] : [LG, { ...DELL_PORTRAIT, pixelWidth: 1152, pixelHeight: 2048 }],
      windows: [],
    }),
    openLauncher: async () => {},
  }, { url: "http://127.0.0.1:4123/test" });
  assert.equal(corruptDisplayLaunch.ok, false);
  assert.equal(corruptDisplayLaunch.displayIntegrity.ok, false);
  assert.match(corruptDisplayLaunch.error ?? "", /Display mode changed unexpectedly/);
});
