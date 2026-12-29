// Split-display identity, portrait reading-scale persistence, full-screen-safe window restoration,
// Orca vertical pane-folding control, focus-safe main-screen test launches, and serialized physical UI locking.
// Never changes macOS display resolution, refresh rate, rotation, or HiDPI scaling mode (owned separately by #134).
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Orca } from "./cli.ts";
import { type Home } from "./home.ts";
import { FONT_SCALE_DEFAULT, FONT_SCALE_MAX, FONT_SCALE_MIN, FONT_SCALE_PRESETS, FONT_SCALE_STEPS, normalizeFontScale, stepFontScale } from "./scale.ts";
export { FONT_SCALE_DEFAULT, FONT_SCALE_MAX, FONT_SCALE_MIN, FONT_SCALE_PRESETS, FONT_SCALE_STEPS, normalizeFontScale, stepFontScale };

export const UI_FOCUS_LOCK_DEFAULT_WAIT_MS = 30_000;
export const UI_FOCUS_LOCK_DEFAULT_LEASE_MS = 60_000;

export const ORCA_APP_SHELL_LIMITATION =
  "Orca's desktop app shell currently exposes no CLI or plugin API for automatic per-display pane folding or window moves; Clyde's portrait/focus/landscape controls drive Orca's native accessibility toggles (Hide rail, Toggle right sidebar, Toggle sidebar) in background mode without stealing focus.";

export type DisplayRole = "agent" | "test";
export type OrcaLayoutPreset = "portrait" | "focus" | "landscape";

export type Rect = { x: number; y: number; width: number; height: number };

export type DisplayIdentity = {
  uuid?: string;
  vendor?: number;
  model?: number;
  serial?: number;
  name?: string;
  builtin?: boolean;
};

export type DisplayInfo = {
  displayId: number;
  identity: DisplayIdentity;
  isMain: boolean;
  rotation: number;
  scale: number;
  logical: Rect;
  workArea: Rect;
  pixelWidth: number;
  pixelHeight: number;
  refreshHz: number;
  orientation: "portrait" | "landscape";
};

export type WindowInfo = {
  windowId: number;
  pid: number;
  owner: string;
  title: string;
  bounds: Rect;
  displayId: number | null;
  coversFullDisplay?: boolean;
  likelyFullScreen: boolean;
};

export type FrontmostApp = { name: string; bundleId: string; pid: number };

export type FocusPolicy = {
  noFocusSteal: boolean;
  preferHeadlessOrAppTarget: boolean;
  serializePhysicalInput: boolean;
};

export type DisplayPrefs = {
  fontScale: number;
  roles: {
    agent?: DisplayIdentity;
    test?: DisplayIdentity;
  };
  focusPolicy: FocusPolicy;
  updatedAt?: string;
};

export type RoleResolution = {
  role: DisplayRole;
  display: DisplayInfo | null;
  source: "saved-identity" | "auto-portrait" | "auto-primary" | "single-display-fallback" | "fallback" | "none";
  matchedBy?: "uuid" | "vendor-model-serial" | "vendor-model-name" | "name";
  fallback: boolean;
  savedMissing: boolean;
};

export type ResolvedRoles = {
  mode: "split" | "single-display-fallback" | "none";
  agent: RoleResolution;
  test: RoleResolution;
};

export type UiFocusLockState = {
  locked: boolean;
  owner?: string;
  reason?: string;
  pid?: number;
  acquiredAt?: string;
  expiresAt?: string;
  stale?: boolean;
};

export type HostProbe = {
  platform: string;
  axTrusted: boolean;
  screensHaveSeparateSpaces: boolean;
  frontmost: FrontmostApp | null;
  displays: DisplayInfo[];
  windows: WindowInfo[];
};

export type DisplayData = {
  prefs: DisplayPrefs;
  displays: DisplayInfo[];
  resolved: ResolvedRoles;
  axTrusted: boolean;
  frontmost: FrontmostApp | null;
  windows: WindowInfo[];
  uiLock: UiFocusLockState;
  orcaShellNote: string;
  error?: string;
};

export type DisplayIntegrityResult = {
  ok: boolean;
  changes: string[];
};

export type RestoreRequest = {
  app: string;
  role: DisplayRole;
  windowId?: number;
  mode?: "fill" | "fit";
  width?: number;
  height?: number;
  exitFullscreen?: boolean;
};

export type RestoreResult = {
  ok: boolean;
  status:
    | "already_placed"
    | "moved"
    | "accessibility_required"
    | "window_not_found"
    | "display_unavailable"
    | "fullscreen_exit_timeout"
    | "unsupported_platform"
    | "invalid_request"
    | "error";
  app: string;
  role: DisplayRole;
  targetDisplay: DisplayIdentity | null;
  targetBounds: Rect | null;
  before: Rect | null;
  after: Rect | null;
  changed: boolean;
  fullscreenExited: boolean;
  frontmostBefore: FrontmostApp | null;
  frontmostAfter: FrontmostApp | null;
  focusStolen: boolean;
  displayIntegrity: DisplayIntegrityResult;
  actionNeeded?: string;
  error?: string;
};

export type OrcaPaneState = {
  windowFound: boolean;
  hasModalSheet: boolean;
  railOpen: boolean | null;
  railButtonIndex: number | null;
  railButtonLabel: string | null;
  leftSidebarOpen: boolean | null;
  leftSidebarButtonIndex: number | null;
  rightSidebarOpen: boolean | null;
  rightSidebarButtonIndex: number | null;
  rightSidebarButtonLabel: string | null;
  fullScreenButtonIndex: number | null;
};

export type OrcaPaneAction = {
  control: "rail" | "left-sidebar" | "right-sidebar";
  elementIndex: number;
  label: string;
  desiredOpen: boolean;
};

export type OrcaLayoutResult = {
  ok: boolean;
  status: "applied" | "already_applied" | "modal_open" | "window_not_found" | "error";
  preset: OrcaLayoutPreset;
  windowId: number | null;
  actionsTaken: string[];
  before: OrcaPaneState | null;
  after: OrcaPaneState | null;
  frontmostBefore: FrontmostApp | null;
  frontmostAfter: FrontmostApp | null;
  focusStolen: boolean;
  displayIntegrity: DisplayIntegrityResult;
  orcaShellNote: string;
  error?: string;
};

export type DisplayDriver = {
  probe: () => Promise<HostProbe>;
  restoreAx?: (args: { pid: number; windowId: number; target: Rect; exitFullscreen: boolean; timeoutMs: number }) => Promise<{
    ok: boolean;
    status: string;
    axTrusted: boolean;
    fullscreenExited: boolean;
    unminimized: boolean;
    before?: Rect | null;
    after?: Rect | null;
    error?: string | null;
  }>;
  setAppleScriptBounds?: (app: string, targetTitle: string | null, bounds: Rect, requireTitleMatch: boolean) => Promise<{ ok: boolean; error?: string }>;
  openLauncher?: (args: string[]) => Promise<void>;
  orca?: Orca;
};

export const CLOSED_APP_PATTERN =
  /^pid:|term|iterm|warp|ghostty|kitty|alacritty|hyper|console|script|automator|shortcuts|keychain|password|1password|bitwarden|settings|preferences|securityagent|\bsystem\b/i;

export function isClosedApp(name: string): boolean {
  const clean = name.trim();
  return !clean || CLOSED_APP_PATTERN.test(clean);
}

const APP_ALIASES: Record<string, string> = Object.assign(Object.create(null), {
  chrome: "google chrome",
});

const SCRIPTABLE_APPS: Record<string, "Google Chrome" | "Safari" | "Finder"> = Object.assign(Object.create(null), {
  "google chrome": "Google Chrome",
  chrome: "Google Chrome",
  safari: "Safari",
  finder: "Finder",
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- Pure font scale & prefs helpers

export function sanitizeIdentity(raw: unknown): DisplayIdentity | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const out: DisplayIdentity = {};
  if (typeof obj.uuid === "string" && obj.uuid.trim()) out.uuid = obj.uuid.trim().slice(0, 256);
  if (typeof obj.vendor === "number" && Number.isFinite(obj.vendor) && obj.vendor >= 0) out.vendor = Math.trunc(obj.vendor);
  if (typeof obj.model === "number" && Number.isFinite(obj.model) && obj.model >= 0) out.model = Math.trunc(obj.model);
  if (typeof obj.serial === "number" && Number.isFinite(obj.serial) && obj.serial >= 0) out.serial = Math.trunc(obj.serial);
  if (typeof obj.name === "string" && obj.name.trim()) out.name = obj.name.trim().slice(0, 256);
  if (typeof obj.builtin === "boolean") out.builtin = obj.builtin;
  return Object.keys(out).length ? out : undefined;
}

export function normalizeDisplayPrefs(raw: unknown): DisplayPrefs {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rolesRaw = obj.roles && typeof obj.roles === "object" ? (obj.roles as Record<string, unknown>) : {};
  const fpRaw = obj.focusPolicy && typeof obj.focusPolicy === "object" ? (obj.focusPolicy as Record<string, unknown>) : {};
  const agent = sanitizeIdentity(rolesRaw.agent);
  const test = sanitizeIdentity(rolesRaw.test);
  return {
    fontScale: normalizeFontScale(obj.fontScale, FONT_SCALE_DEFAULT),
    roles: {
      ...(agent ? { agent } : {}),
      ...(test ? { test } : {}),
    },
    focusPolicy: {
      noFocusSteal: fpRaw.noFocusSteal !== false,
      preferHeadlessOrAppTarget: fpRaw.preferHeadlessOrAppTarget !== false,
      serializePhysicalInput: fpRaw.serializePhysicalInput !== false,
    },
    ...(typeof obj.updatedAt === "string" && obj.updatedAt ? { updatedAt: obj.updatedAt } : {}),
  };
}

export function readDisplayPrefs(home: Home): DisplayPrefs {
  return normalizeDisplayPrefs(home.read().display);
}

export function saveFontScale(home: Home, input: { scale?: number | string; step?: -1 | 1; reset?: boolean }): DisplayPrefs {
  let saved!: DisplayPrefs;
  home.change((s) => {
    const cur = normalizeDisplayPrefs(s.display);
    const nextScale = input.reset
      ? FONT_SCALE_DEFAULT
      : input.step !== undefined
        ? stepFontScale(cur.fontScale, input.step)
        : normalizeFontScale(input.scale, cur.fontScale);
    saved = { ...cur, fontScale: nextScale, updatedAt: new Date().toISOString() };
    s.display = saved;
  });
  return saved;
}

export function saveDisplayRole(home: Home, role: DisplayRole, identity: DisplayIdentity | null): DisplayPrefs {
  if (role !== "agent" && role !== "test") throw new Error("Role must be agent or test.");
  let saved!: DisplayPrefs;
  home.change((s) => {
    const cur = normalizeDisplayPrefs(s.display);
    const roles = { ...cur.roles };
    if (identity === null) {
      delete roles[role];
    } else {
      const clean = sanitizeIdentity(identity);
      if (!clean) throw new Error("Display identity must include a UUID, hardware ID, or name.");
      roles[role] = clean;
    }
    saved = { ...cur, roles, updatedAt: new Date().toISOString() };
    s.display = saved;
  });
  return saved;
}

// ---- Pure coordinate, identity matching, role resolution, and integrity checks

/** Converts AppKit NSScreen.visibleFrame (bottom-left origin, y up) to CoreGraphics / AX / AppleScript (top-left origin, y down). */
export function nsVisibleToCgWorkArea(nsVisible: Rect, primaryHeight: number): Rect {
  return {
    x: Math.round(nsVisible.x),
    y: Math.round(primaryHeight - (nsVisible.y + nsVisible.height)),
    width: Math.max(0, Math.round(nsVisible.width)),
    height: Math.max(0, Math.round(nsVisible.height)),
  };
}

/** Clamps a desired frame strictly inside the live display work area, respecting negative origins and arbitrary rotation. */
export function clampFrameToWorkArea(desired: Rect, workArea: Rect, opts: { minWidth?: number; minHeight?: number } = {}): Rect {
  const minW = Math.min(opts.minWidth ?? 320, workArea.width);
  const minH = Math.min(opts.minHeight ?? 240, workArea.height);
  const width = Math.max(minW, Math.min(Math.round(desired.width), Math.round(workArea.width)));
  const height = Math.max(minH, Math.min(Math.round(desired.height), Math.round(workArea.height)));
  const maxX = Math.round(workArea.x + workArea.width - width);
  const maxY = Math.round(workArea.y + workArea.height - height);
  const x = Math.max(Math.round(workArea.x), Math.min(Math.round(desired.x), maxX));
  const y = Math.max(Math.round(workArea.y), Math.min(Math.round(desired.y), maxY));
  return { x, y, width, height };
}

export function rectInsideWorkArea(rect: Rect, workArea: Rect, tolerance = 4): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.x >= workArea.x - tolerance &&
    rect.y >= workArea.y - tolerance &&
    rect.x + rect.width <= workArea.x + workArea.width + tolerance &&
    rect.y + rect.height <= workArea.y + workArea.height + tolerance
  );
}

/** Stable display identity match: UUID -> vendor:model:serial -> vendor:model:name -> unique name. Never uses screen index or coordinates. */
export function matchDisplay(
  displays: DisplayInfo[],
  saved: DisplayIdentity | undefined,
): { display: DisplayInfo; matchedBy: "uuid" | "vendor-model-serial" | "vendor-model-name" | "name" } | null {
  if (!saved || !displays.length) return null;
  if (saved.uuid) {
    const want = saved.uuid.toLowerCase();
    const byUuid = displays.find((d) => d.identity.uuid?.toLowerCase() === want);
    if (byUuid) return { display: byUuid, matchedBy: "uuid" };
  }
  if (saved.vendor && saved.model && saved.serial) {
    const bySerial = displays.find(
      (d) => d.identity.vendor === saved.vendor && d.identity.model === saved.model && d.identity.serial === saved.serial,
    );
    if (bySerial) return { display: bySerial, matchedBy: "vendor-model-serial" };
  }
  if (saved.vendor && saved.model && saved.name) {
    const wantName = saved.name.toLowerCase();
    const candidates = displays.filter(
      (d) =>
        d.identity.vendor === saved.vendor &&
        d.identity.model === saved.model &&
        d.identity.name?.toLowerCase() === wantName &&
        (!saved.serial || !d.identity.serial || d.identity.serial === saved.serial) &&
        (saved.builtin === undefined || d.identity.builtin === saved.builtin),
    );
    if (candidates.length === 1) return { display: candidates[0], matchedBy: "vendor-model-name" };
  }
  if (saved.name) {
    const wantName = saved.name.toLowerCase();
    const byName = displays.filter(
      (d) =>
        d.identity.name?.toLowerCase() === wantName &&
        (!saved.serial || !d.identity.serial || d.identity.serial === saved.serial) &&
        (!saved.vendor || !saved.model || !d.identity.vendor || !d.identity.model || (d.identity.vendor === saved.vendor && d.identity.model === saved.model)),
    );
    if (byName.length === 1) return { display: byName[0], matchedBy: "name" };
  }
  return null;
}

const isPortraitDisplay = (d: DisplayInfo) =>
  d.orientation === "portrait" || d.logical.height > d.logical.width || d.rotation === 90 || d.rotation === 270;

/** Resolves agent (portrait console) and test (primary work/testing) displays without mutating saved preferences during one-display fallback. */
export function resolveRoles(displays: DisplayInfo[], prefs: DisplayPrefs): ResolvedRoles {
  if (!displays.length) {
    return {
      mode: "none",
      agent: { role: "agent", display: null, source: "none", fallback: true, savedMissing: Boolean(prefs.roles.agent) },
      test: { role: "test", display: null, source: "none", fallback: true, savedMissing: Boolean(prefs.roles.test) },
    };
  }
  if (displays.length === 1) {
    const only = displays[0];
    const agentMatch = matchDisplay(displays, prefs.roles.agent);
    const testMatch = matchDisplay(displays, prefs.roles.test);
    return {
      mode: "single-display-fallback",
      agent: agentMatch
        ? { role: "agent", display: agentMatch.display, source: "saved-identity", matchedBy: agentMatch.matchedBy, fallback: false, savedMissing: false }
        : { role: "agent", display: only, source: "single-display-fallback", fallback: true, savedMissing: Boolean(prefs.roles.agent) },
      test: testMatch
        ? { role: "test", display: testMatch.display, source: "saved-identity", matchedBy: testMatch.matchedBy, fallback: false, savedMissing: false }
        : { role: "test", display: only, source: "single-display-fallback", fallback: true, savedMissing: Boolean(prefs.roles.test) },
    };
  }

  const mainDisplay = displays.find((d) => d.isMain) ?? displays[0];
  const portraitDisplay = displays.find((d) => isPortraitDisplay(d)) ?? displays.find((d) => !d.isMain) ?? mainDisplay;

  const savedAgent = matchDisplay(displays, prefs.roles.agent);
  const agent: RoleResolution = savedAgent
    ? { role: "agent", display: savedAgent.display, source: "saved-identity", matchedBy: savedAgent.matchedBy, fallback: false, savedMissing: false }
    : prefs.roles.agent
      ? { role: "agent", display: portraitDisplay, source: "fallback", fallback: true, savedMissing: true }
      : { role: "agent", display: portraitDisplay, source: isPortraitDisplay(portraitDisplay) ? "auto-portrait" : "fallback", fallback: !isPortraitDisplay(portraitDisplay), savedMissing: false };

  const savedTest = matchDisplay(displays, prefs.roles.test);
  const preferredTest =
    (mainDisplay.displayId !== agent.display?.displayId && !isPortraitDisplay(mainDisplay) ? mainDisplay : null) ??
    displays.find((d) => d.displayId !== agent.display?.displayId && !isPortraitDisplay(d)) ??
    displays.find((d) => d.displayId !== agent.display?.displayId) ??
    mainDisplay;

  const test: RoleResolution = savedTest
    ? { role: "test", display: savedTest.display, source: "saved-identity", matchedBy: savedTest.matchedBy, fallback: false, savedMissing: false }
    : prefs.roles.test
      ? { role: "test", display: preferredTest, source: "fallback", fallback: true, savedMissing: true }
      : { role: "test", display: preferredTest, source: preferredTest.isMain ? "auto-primary" : "fallback", fallback: !preferredTest.isMain, savedMissing: false };

  return {
    mode: agent.display && test.display && agent.display.displayId !== test.display.displayId ? "split" : "single-display-fallback",
    agent,
    test,
  };
}

/** Resolves a CLI display selector (numeric displayId, full UUID, unique >=6-char UUID prefix, exact name, or unique name substring). */
export function findDisplayByTarget(displays: DisplayInfo[], target: string): DisplayInfo {
  const trimmed = target.trim();
  if (!trimmed) throw new Error("Display selector cannot be empty.");
  const want = trimmed.toLowerCase();
  const describe = (list: DisplayInfo[]) =>
    list.map((d) => `[${d.displayId}] ${d.identity.name || "Display"} (${d.identity.uuid ?? "no-uuid"})`).join(", ");

  const byId = displays.find((d) => String(d.displayId) === trimmed);
  if (byId) return byId;

  const byUuid = displays.find((d) => d.identity.uuid?.toLowerCase() === want);
  if (byUuid) return byUuid;

  if (want.length >= 6) {
    const byPrefix = displays.filter((d) => d.identity.uuid?.toLowerCase().startsWith(want));
    if (byPrefix.length === 1) return byPrefix[0];
    if (byPrefix.length > 1) throw new Error(`Display UUID prefix "${trimmed}" is ambiguous: ${describe(byPrefix)}.`);
  }

  const byExactName = displays.filter((d) => d.identity.name?.toLowerCase() === want);
  if (byExactName.length === 1) return byExactName[0];
  if (byExactName.length > 1) throw new Error(`Display name "${trimmed}" matches multiple displays: ${describe(byExactName)}. Use a UUID or display ID.`);

  const bySub = displays.filter((d) => d.identity.name?.toLowerCase().includes(want));
  if (bySub.length === 1) return bySub[0];
  if (bySub.length > 1) throw new Error(`Display selector "${trimmed}" is ambiguous: ${describe(bySub)}. Use a UUID or display ID.`);

  throw new Error(`No connected display matches "${trimmed}".`);
}

/** Computes clamped target CG bounds for a role on its resolved display's live workArea. */
export function computeRoleTargetFrame(
  role: DisplayRole,
  display: DisplayInfo,
  opts: { mode?: "fill" | "fit"; width?: number; height?: number; currentBounds?: Rect | null } = {},
): Rect {
  const work = display.workArea;
  const mode = opts.mode ?? (role === "agent" ? "fill" : "fit");
  if (mode === "fill") return clampFrameToWorkArea(work, work);
  const optW = typeof opts.width === "number" && Number.isFinite(opts.width) && opts.width > 0 ? opts.width : undefined;
  const optH = typeof opts.height === "number" && Number.isFinite(opts.height) && opts.height > 0 ? opts.height : undefined;
  const curW = opts.currentBounds && Number.isFinite(opts.currentBounds.width) && opts.currentBounds.width > 0 ? opts.currentBounds.width : undefined;
  const curH = opts.currentBounds && Number.isFinite(opts.currentBounds.height) && opts.currentBounds.height > 0 ? opts.currentBounds.height : undefined;
  const wantW = optW ?? curW ?? Math.min(1280, Math.round(work.width * 0.72));
  const wantH = optH ?? curH ?? Math.min(860, Math.round(work.height * 0.84));
  const clampedW = Math.min(Math.max(480, Math.round(wantW)), work.width);
  const clampedH = Math.min(Math.max(360, Math.round(wantH)), work.height);
  const x = work.x + Math.round((work.width - clampedW) / 2);
  const y = work.y + Math.round((work.height - clampedH) / 2);
  return clampFrameToWorkArea({ x, y, width: clampedW, height: clampedH }, work);
}

/** Asserts that no connected display had its physical pixel mode, logical dimensions, rotation, or refresh rate changed. */
export function verifyDisplayIntegrity(before: DisplayInfo[], after: DisplayInfo[]): DisplayIntegrityResult {
  const changes: string[] = [];
  for (const prev of before) {
    const cur = matchDisplay(after, prev.identity)?.display ?? after.find((d) => d.displayId === prev.displayId);
    if (!cur) {
      changes.push(`${prev.identity.name || prev.displayId}: disconnected`);
      continue;
    }
    const label = prev.identity.name || String(prev.displayId);
    if (prev.pixelWidth !== cur.pixelWidth || prev.pixelHeight !== cur.pixelHeight) {
      changes.push(`${label}: pixels changed ${prev.pixelWidth}x${prev.pixelHeight} -> ${cur.pixelWidth}x${cur.pixelHeight}`);
    }
    if (prev.logical.width !== cur.logical.width || prev.logical.height !== cur.logical.height) {
      changes.push(`${label}: logical size changed ${prev.logical.width}x${prev.logical.height} -> ${cur.logical.width}x${cur.logical.height}`);
    }
    if (prev.rotation !== cur.rotation) {
      changes.push(`${label}: rotation changed ${prev.rotation} -> ${cur.rotation}`);
    }
    if (Math.abs(prev.refreshHz - cur.refreshHz) > 0.5) {
      changes.push(`${label}: refresh changed ${prev.refreshHz}Hz -> ${cur.refreshHz}Hz`);
    }
  }
  return { ok: changes.length === 0, changes };
}

// ---- Orca AX tree parsing & idempotent portrait pane-folding planner

export function parseOrcaPaneState(treeText: string): OrcaPaneState {
  const lines = treeText.split(/\r?\n/);
  let windowFound = false;
  let hasModalSheet = false;
  let railOpen: boolean | null = null;
  let railButtonIndex: number | null = null;
  let railButtonLabel: string | null = null;
  let leftSidebarButtonIndex: number | null = null;
  let hasLeftSidebarContent = false;
  let rightSidebarOpen: boolean | null = null;
  let rightSidebarButtonIndex: number | null = null;
  let rightSidebarButtonLabel: string | null = null;
  let hasRightSidebarSplitter = false;
  let fullScreenButtonIndex: number | null = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (/^\d+\s+standard window\b/i.test(line)) windowFound = true;
    if (/^\d+\s+sheet\b/i.test(line)) hasModalSheet = true;

    const btn = /^(\d+)\s+button(?:\s+\([^)]+\))?\s+(.+)$/i.exec(line);
    if (btn) {
      const idx = Number(btn[1]);
      const label = btn[2].trim();
      if (/^Hide rail$/i.test(label) && railButtonIndex === null) {
        railOpen = true;
        railButtonIndex = idx;
        railButtonLabel = label;
      } else if (/^(?:Show rail|Keep rail open)$/i.test(label) && railButtonIndex === null) {
        railOpen = false;
        railButtonIndex = idx;
        railButtonLabel = label;
      } else if (/^Toggle sidebar$/i.test(label) && leftSidebarButtonIndex === null) {
        leftSidebarButtonIndex = idx;
      } else if (/^Toggle right sidebar$/i.test(label) && rightSidebarButtonIndex === null) {
        rightSidebarButtonIndex = idx;
        rightSidebarButtonLabel = label;
      } else if (/^(?:Show panel\b|Show right sidebar\b)/i.test(label) && rightSidebarButtonIndex === null) {
        rightSidebarOpen = false;
        rightSidebarButtonIndex = idx;
        rightSidebarButtonLabel = label;
      } else if (/^(?:Collapse Bots|Expand Bots|Search bots|Search bots, workspaces)/i.test(label)) {
        hasLeftSidebarContent = true;
      } else if (/^full screen button\b/i.test(label) && fullScreenButtonIndex === null) {
        fullScreenButtonIndex = idx;
      }
      continue;
    }

    if (/^\d+\s+full screen button\b/i.test(line) && fullScreenButtonIndex === null) {
      fullScreenButtonIndex = Number(/^(\d+)/.exec(line)![1]);
      continue;
    }

    if (/^\d+\s+splitter\s+Resize sidebar\b/i.test(line)) {
      hasRightSidebarSplitter = true;
    } else if (/^\d+\s+splitter\s+Resize threads\b/i.test(line)) {
      hasLeftSidebarContent = true;
    }
  }

  return {
    windowFound,
    hasModalSheet,
    railOpen,
    railButtonIndex,
    railButtonLabel,
    leftSidebarOpen: leftSidebarButtonIndex !== null ? hasLeftSidebarContent : null,
    leftSidebarButtonIndex,
    rightSidebarOpen: hasRightSidebarSplitter ? true : rightSidebarOpen !== null ? rightSidebarOpen : rightSidebarButtonIndex !== null ? false : null,
    rightSidebarButtonIndex,
    rightSidebarButtonLabel,
    fullScreenButtonIndex,
  };
}

export function planOrcaPaneActions(state: OrcaPaneState, preset: OrcaLayoutPreset): { blocked?: string; actions: OrcaPaneAction[] } {
  if (!state.windowFound) return { blocked: "Orca desktop window was not found.", actions: [] };
  if (state.hasModalSheet) return { blocked: "Orca has an open modal dialog or file sheet. Finish or cancel it before changing panes.", actions: [] };
  if (state.railOpen === null && state.rightSidebarOpen === null && state.leftSidebarOpen === null) {
    return { blocked: "Orca pane controls were not found in the current window view.", actions: [] };
  }

  const desired =
    preset === "portrait"
      ? { rail: false, left: true, right: false }
      : preset === "focus"
        ? { rail: false, left: false, right: false }
        : { rail: true, left: true, right: true };

  const actions: OrcaPaneAction[] = [];
  if (state.railOpen !== null && state.railOpen !== desired.rail && state.railButtonIndex !== null) {
    actions.push({
      control: "rail",
      elementIndex: state.railButtonIndex,
      label: state.railButtonLabel ?? (desired.rail ? "Show rail" : "Hide rail"),
      desiredOpen: desired.rail,
    });
  }
  if (state.rightSidebarOpen !== null && state.rightSidebarOpen !== desired.right && state.rightSidebarButtonIndex !== null) {
    actions.push({
      control: "right-sidebar",
      elementIndex: state.rightSidebarButtonIndex,
      label: state.rightSidebarButtonLabel ?? (desired.right ? "Show panel" : "Toggle right sidebar"),
      desiredOpen: desired.right,
    });
  }
  if (state.leftSidebarOpen !== null && state.leftSidebarOpen !== desired.left && state.leftSidebarButtonIndex !== null) {
    actions.push({
      control: "left-sidebar",
      elementIndex: state.leftSidebarButtonIndex,
      label: "Toggle sidebar",
      desiredOpen: desired.left,
    });
  }
  return { actions };
}

// ---- Cross-process serialized physical UI focus lock

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function pidBornAt(pid: number): string {
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { TZ: "UTC", LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
  } catch {
    return "";
  }
}

let selfBorn: string | undefined;

export function readUiFocusLock(home: Pick<Home, "dir">, now = Date.now()): UiFocusLockState {
  const lockDir = join(home.dir, "ui-focus.lock");
  if (!existsSync(lockDir)) return { locked: false };
  const readText = (name: string) => {
    try {
      return readFileSync(join(lockDir, name), "utf8").trim();
    } catch {
      return "";
    }
  };
  const pid = Number(readText("pid"));
  const born = readText("born");
  let meta: { owner?: string; reason?: string; acquiredAt?: string; expiresAt?: string } = {};
  try {
    const raw = readText("meta.json");
    if (raw) meta = JSON.parse(raw);
  } catch { /* ignore partial meta */ }
  const expiresMs = meta.expiresAt ? Date.parse(meta.expiresAt) : NaN;
  const expired = Number.isFinite(expiresMs) && now > expiresMs;
  let dead = false;
  const validPid = Number.isSafeInteger(pid) && pid > 0;
  if (validPid) {
    if (!pidAlive(pid)) dead = true;
    else if (born) {
      const actual = pidBornAt(pid);
      if (actual && actual !== born) dead = true;
    }
  } else if (pid !== 0 || Number.isNaN(pid)) {
    // Non-positive or malformed PID file is corrupt/stale rather than a live empty lock directory.
    dead = true;
  } else {
    try {
      dead = now - statSync(lockDir).mtimeMs > 5_000;
    } catch {
      return { locked: false };
    }
  }
  return {
    locked: !dead && !expired,
    stale: dead || expired,
    ...(validPid ? { pid } : {}),
    ...(meta.owner ? { owner: meta.owner } : {}),
    ...(meta.reason ? { reason: meta.reason } : {}),
    ...(meta.acquiredAt ? { acquiredAt: meta.acquiredAt } : {}),
    ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
  };
}

/** Serializes any unavoidable physical UI interaction across bots/processes with stale-PID, lease-TTL recovery, and lease-ownership fencing. */
export async function withUiFocusLock<T>(
  home: Pick<Home, "dir">,
  opts: { owner: string; reason: string; waitMs?: number; leaseMs?: number },
  work: (stillHeld: () => boolean) => Promise<T>,
): Promise<T> {
  const lockDir = join(home.dir, "ui-focus.lock");
  mkdirSync(home.dir, { recursive: true, mode: 0o700 });
  const waitMs = opts.waitMs ?? UI_FOCUS_LOCK_DEFAULT_WAIT_MS;
  const leaseMs = opts.leaseMs ?? UI_FOCUS_LOCK_DEFAULT_LEASE_MS;
  const born = (selfBorn ||= pidBornAt(process.pid));
  const until = Date.now() + waitMs;
  const turn = `${lockDir}.clear`;

  const owned = () => {
    const said = (name: string) => {
      try {
        return readFileSync(join(lockDir, name), "utf8").trim();
      } catch {
        return "";
      }
    };
    return { pid: Number(said("pid")), born: said("born"), token: said("token"), meta: said("meta.json") };
  };

  const tryAcquireTurn = (): boolean => {
    try {
      mkdirSync(turn);
      return true;
    } catch {
      try {
        if (Date.now() - statSync(turn).mtimeMs > 10_000) rmdirSync(turn);
      } catch { /* cleared concurrently */ }
      return false;
    }
  };

  const clearStale = (seen: string): boolean => {
    if (!tryAcquireTurn()) return false;
    try {
      const now = owned();
      try {
        if (!now.pid && Date.now() - statSync(lockDir).mtimeMs <= 5_000) return false;
      } catch {
        return true;
      }
      if (`${now.pid} ${now.born} ${now.token}` !== seen) return false;
      if (!readUiFocusLock(home, Date.now()).stale) return false;
      rmSync(lockDir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    } finally {
      try { rmdirSync(turn); } catch { /* ignore */ }
    }
  };

  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const cur = owned();
    const state = readUiFocusLock(home, Date.now());
    if (state.stale && clearStale(`${cur.pid} ${cur.born} ${cur.token}`)) continue;
    if (Date.now() > until) {
      throw new Error(
        `Physical UI focus lock is busy${state.owner ? ` (${state.owner}: ${state.reason ?? "active"})` : ""}. Try again shortly.`,
      );
    }
    await sleep(100);
  }

  const token = randomBytes(8).toString("hex");
  const nowMs = Date.now();
  const expiresMs = nowMs + leaseMs;
  const stillHeld = () => Date.now() <= expiresMs && owned().token === token;
  let tokenWritten = false;
  try {
    writeFileSync(join(lockDir, "born"), born);
    writeFileSync(join(lockDir, "token"), token);
    tokenWritten = true;
    writeFileSync(
      join(lockDir, "meta.json"),
      JSON.stringify({
        owner: opts.owner,
        reason: opts.reason,
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(expiresMs).toISOString(),
      }),
    );
    writeFileSync(join(lockDir, "pid"), String(process.pid));
    return await work(stillHeld);
  } finally {
    let released = false;
    for (let attempt = 0; attempt < 25; attempt++) {
      if (tryAcquireTurn()) {
        try {
          const cur = owned();
          if ((!tokenWritten && !cur.token) || (tokenWritten && cur.token === token)) {
            rmSync(lockDir, { recursive: true, force: true });
          }
          released = true;
        } finally {
          try { rmdirSync(turn); } catch { /* ignore */ }
        }
        break;
      }
      await sleep(15);
    }
    if (!released && tokenWritten && Date.now() <= expiresMs && owned().token === token) {
      rmSync(lockDir, { recursive: true, force: true });
    }
  }
}

// ---- Async native macOS helper compilation & execution

const hereDir = dirname(fileURLToPath(import.meta.url));
const SWIFT_SOURCE = join(hereDir, "display-macos.swift");
const compiling = new Map<string, Promise<string>>();

function execFileAsync(file: string, args: string[], timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 16 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr?.trim() || error.message));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Compiles display-macos.swift once per content hash using atomic temp+rename (S03) so concurrent callers never read a partial binary. */
export async function compileDisplayHelper(home: Pick<Home, "dir">, sourcePath = SWIFT_SOURCE): Promise<string> {
  if (process.platform !== "darwin") throw new Error("Native display helper is only available on macOS.");
  const source = readFileSync(sourcePath, "utf8");
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const binDir = join(home.dir, "bin");
  const target = join(binDir, `clyde-display-${hash}`);
  if (existsSync(target)) return target;

  const inflight = compiling.get(target);
  if (inflight) return inflight;

  const task = (async () => {
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
      await execFileAsync("/usr/bin/swiftc", ["-O", sourcePath, "-o", tmp], 45_000);
      renameSync(tmp, target);
      return target;
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    } finally {
      compiling.delete(target);
    }
  })();
  compiling.set(target, task);
  return task;
}

async function runDisplayHelper<T>(home: Pick<Home, "dir">, args: string[], timeoutMs = 12_000): Promise<T> {
  if (process.platform !== "darwin") throw new Error("Native display helper is only available on macOS.");
  let bin: string | null = null;
  try {
    bin = await compileDisplayHelper(home);
  } catch {
    bin = null;
  }
  // Never re-run a mutating command after a compiled binary fails or times out; only fall back to interpreted swift when compilation failed.
  const { stdout } = bin
    ? await execFileAsync(bin, args, timeoutMs)
    : await execFileAsync("/usr/bin/swift", [SWIFT_SOURCE, ...args], Math.max(timeoutMs, 20_000));
  return JSON.parse(stdout.trim()) as T;
}

async function setAppleScriptWindowBounds(
  appName: string,
  targetTitle: string | null,
  rect: Rect,
  requireTitleMatch: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const literalApp = SCRIPTABLE_APPS[appName.trim().toLowerCase()];
  if (!literalApp) return { ok: false, error: `Unsupported scriptable app "${appName}".` };
  const cleanTitle = targetTitle?.trim() || "";
  if (cleanTitle.includes("\x00")) return { ok: false, error: "Invalid window title." };
  const left = Math.round(rect.x);
  const top = Math.round(rect.y);
  const right = Math.round(rect.x + rect.width);
  const bottom = Math.round(rect.y + rect.height);
  // Uses direct static application AppleScript WITHOUT `activate`, passing all dynamic values strictly via argv (zero string interpolation).
  const script = `on run argv
  set wantTitle to item 1 of argv
  set l to (item 2 of argv) as integer
  set t to (item 3 of argv) as integer
  set r to (item 4 of argv) as integer
  set b to (item 5 of argv) as integer
  set reqTitle to (item 6 of argv) is "1"
  tell application "${literalApp}"
    if wantTitle is not "" then
      set matched to every window whose name is wantTitle
      if (count of matched) is greater than 0 then
        set bounds of item 1 of matched to {l, t, r, b}
      else if reqTitle then
        error "Requested window title was not found."
      else
        set bounds of window 1 to {l, t, r, b}
      end if
    else if reqTitle then
      error "Cannot target a specific window without a title match."
    else
      set bounds of window 1 to {l, t, r, b}
    end if
  end tell
end run`;
  try {
    await execFileAsync(
      "/usr/bin/osascript",
      ["-e", script, "--", cleanTitle, String(left), String(top), String(right), String(bottom), requireTitleMatch ? "1" : "0"],
      8_000,
    );
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function macOsDisplayDriver(home: Pick<Home, "dir">, orca?: Orca): DisplayDriver {
  return {
    probe: () => runDisplayHelper<HostProbe>(home, ["probe"], 12_000),
    restoreAx: ({ pid, windowId, target, exitFullscreen, timeoutMs }) =>
      runDisplayHelper(
        home,
        [
          "restore-ax",
          String(pid),
          String(windowId),
          String(target.x),
          String(target.y),
          String(target.width),
          String(target.height),
          exitFullscreen ? "1" : "0",
          String(timeoutMs),
        ],
        timeoutMs + 8_000,
      ),
    setAppleScriptBounds: setAppleScriptWindowBounds,
    orca,
  };
}

// ---- High-level Display operations (read, restore, Orca pane layout)

export async function readDisplayData(home: Home, driver: DisplayDriver): Promise<DisplayData> {
  try {
    const probed = await driver.probe();
    // Re-read prefs and lock AFTER the async OS probe so concurrent scale/role writes during probe are never rewound.
    const prefs = readDisplayPrefs(home);
    const uiLock = readUiFocusLock(home);
    const resolved = resolveRoles(probed.displays, prefs);
    return {
      prefs,
      displays: probed.displays,
      resolved,
      axTrusted: probed.axTrusted,
      frontmost: probed.frontmost,
      // Never expose window IDs or titles belonging to closed/protected apps (terminals, password managers, System Settings).
      windows: probed.windows.filter((w) => !isClosedApp(w.owner)),
      uiLock,
      orcaShellNote: ORCA_APP_SHELL_LIMITATION,
    };
  } catch (e) {
    const prefs = readDisplayPrefs(home);
    const uiLock = readUiFocusLock(home);
    return {
      prefs,
      displays: [],
      resolved: resolveRoles([], prefs),
      axTrusted: false,
      frontmost: null,
      windows: [],
      uiLock,
      orcaShellNote: ORCA_APP_SHELL_LIMITATION,
      error: (e as Error).message,
    };
  }
}

const normalizeAppName = (name: string) => name.trim().toLowerCase().replace(/\.app$/i, "").trim();

function findTargetWindow(windows: WindowInfo[], app: string, windowId?: number): WindowInfo | undefined {
  const raw = normalizeAppName(app);
  if (!raw) return undefined;
  const canonical = APP_ALIASES[raw] ?? raw;
  if (windowId !== undefined) {
    const exact = windows.find((w) => w.windowId === windowId);
    if (!exact) return undefined;
    return normalizeAppName(exact.owner) === canonical ? exact : undefined;
  }
  return windows.find((w) => normalizeAppName(w.owner) === canonical);
}

export async function restoreWindowToRole(
  home: Home,
  driver: DisplayDriver,
  req: RestoreRequest,
): Promise<RestoreResult> {
  const safeReq = req && typeof req === "object" ? req : ({} as RestoreRequest);
  const app = typeof safeReq.app === "string" ? safeReq.app.trim() : "";
  const canonicalApp = normalizeAppName(app);
  const invalid = (error: string): RestoreResult => ({
    ok: false,
    status: "invalid_request",
    app,
    role: safeReq.role,
    targetDisplay: null,
    targetBounds: null,
    before: null,
    after: null,
    changed: false,
    fullscreenExited: false,
    frontmostBefore: null,
    frontmostAfter: null,
    focusStolen: false,
    displayIntegrity: { ok: true, changes: [] },
    error,
  });

  if (!app || !canonicalApp || canonicalApp.length < 2 || app.startsWith("-") || canonicalApp.startsWith("-") || /[\x00-\x1f\x7f"\\]/.test(app)) {
    return invalid("Invalid app name.");
  }
  if (isClosedApp(app) || isClosedApp(canonicalApp)) {
    return invalid("Requested app is protected and cannot be controlled via display restore.");
  }
  if (safeReq.role !== "agent" && safeReq.role !== "test") return invalid("Role must be agent or test.");
  if (safeReq.mode !== undefined && safeReq.mode !== "fill" && safeReq.mode !== "fit") return invalid("Mode must be fill or fit.");
  if (safeReq.windowId !== undefined && (typeof safeReq.windowId !== "number" || !Number.isSafeInteger(safeReq.windowId) || safeReq.windowId <= 0)) {
    return invalid("windowId must be a positive integer.");
  }
  if (safeReq.width !== undefined && (typeof safeReq.width !== "number" || !Number.isFinite(safeReq.width) || safeReq.width <= 0)) {
    return invalid("width must be a positive finite number.");
  }
  if (safeReq.height !== undefined && (typeof safeReq.height !== "number" || !Number.isFinite(safeReq.height) || safeReq.height <= 0)) {
    return invalid("height must be a positive finite number.");
  }

  const effectiveMode: "fill" | "fit" = safeReq.mode ?? (safeReq.role === "agent" ? "fill" : "fit");
  const explicitSize = safeReq.width !== undefined || safeReq.height !== undefined;
  let partialFsExited = false;
  let partialTargetDisplay: DisplayIdentity | null = null;
  let partialTargetBounds: Rect | null = null;
  let partialBefore: Rect | null = null;
  let partialFrontBefore: FrontmostApp | null = null;

  try {
    return await withUiFocusLock(
      home,
      { owner: "clyde-display", reason: `restore ${app} to ${safeReq.role} display` },
      async (stillHeld) => {
        const prefs = readDisplayPrefs(home);
        let beforeProbe: HostProbe;
        try {
          beforeProbe = await driver.probe();
        } catch (e) {
          return {
            ok: false,
            status: "error",
            app,
            role: safeReq.role,
            targetDisplay: null,
            targetBounds: null,
            before: null,
            after: null,
            changed: false,
            fullscreenExited: false,
            frontmostBefore: null,
            frontmostAfter: null,
            focusStolen: false,
            displayIntegrity: { ok: true, changes: [] },
            error: `Display probe failed: ${(e as Error).message}`,
          };
        }
        partialFrontBefore = beforeProbe.frontmost;

        const resolved = resolveRoles(beforeProbe.displays, prefs);
        const targetDisplay = resolved[safeReq.role].display;
        if (!targetDisplay) {
          return {
            ok: false,
            status: "display_unavailable",
            app,
            role: safeReq.role,
            targetDisplay: null,
            targetBounds: null,
            before: null,
            after: null,
            changed: false,
            fullscreenExited: false,
            frontmostBefore: beforeProbe.frontmost,
            frontmostAfter: beforeProbe.frontmost,
            focusStolen: false,
            displayIntegrity: { ok: true, changes: [] },
            error: `No connected display available for role "${safeReq.role}".`,
          };
        }
        partialTargetDisplay = targetDisplay.identity;

        const win = findTargetWindow(beforeProbe.windows, app, safeReq.windowId);
        const targetBounds = computeRoleTargetFrame(safeReq.role, targetDisplay, {
          mode: effectiveMode,
          width: safeReq.width,
          height: safeReq.height,
          currentBounds: win?.bounds ?? null,
        });
        partialTargetBounds = targetBounds;

        if (!win) {
          return {
            ok: false,
            status: "window_not_found",
            app,
            role: safeReq.role,
            targetDisplay: targetDisplay.identity,
            targetBounds,
            before: null,
            after: null,
            changed: false,
            fullscreenExited: false,
            frontmostBefore: beforeProbe.frontmost,
            frontmostAfter: beforeProbe.frontmost,
            focusStolen: false,
            displayIntegrity: { ok: true, changes: [] },
            error: `No visible window found for "${app}".`,
          };
        }
        partialBefore = win.bounds;

        if (isClosedApp(win.owner)) {
          return invalid("Requested window is protected and cannot be controlled via display restore.");
        }

        const matchesTargetSize = (rect: Rect, tol: number) =>
          effectiveMode === "fill"
            ? Math.abs(rect.width - targetBounds.width) <= tol && Math.abs(rect.height - targetBounds.height) <= tol
            : (safeReq.width === undefined || Math.abs(rect.width - targetBounds.width) <= tol) &&
              (safeReq.height === undefined || Math.abs(rect.height - targetBounds.height) <= tol);

        const alreadyInside =
          !win.likelyFullScreen &&
          win.displayId === targetDisplay.displayId &&
          rectInsideWorkArea(win.bounds, targetDisplay.workArea, 12) &&
          matchesTargetSize(win.bounds, 48);

        if (alreadyInside) {
          return {
            ok: true,
            status: "already_placed",
            app: win.owner,
            role: safeReq.role,
            targetDisplay: targetDisplay.identity,
            targetBounds,
            before: win.bounds,
            after: win.bounds,
            changed: false,
            fullscreenExited: false,
            frontmostBefore: beforeProbe.frontmost,
            frontmostAfter: beforeProbe.frontmost,
            focusStolen: false,
            displayIntegrity: { ok: true, changes: [] },
          };
        }

        const winOwnerNorm = normalizeAppName(win.owner);
        // Track the exact CGWindowID rather than falling back to a different window of the same app (e.g. personal Chrome window).
        const findTrackedWindow = (windows: WindowInfo[]) =>
          windows.find((w) => w.windowId === win.windowId && normalizeAppName(w.owner) === winOwnerNorm);

        const convergedBounds = (afterRect: Rect | null | undefined, afterWin: WindowInfo | undefined, fsExited = false): boolean => {
          if (!afterRect || !afterWin) return false;
          if (afterWin.likelyFullScreen) return false;
          if (!rectInsideWorkArea(afterRect, targetDisplay.workArea, 12)) return false;
          if (effectiveMode === "fill" || explicitSize) {
            if (!matchesTargetSize(afterRect, 48)) return false;
          }
          const boundsChanged =
            Math.abs(afterRect.x - win.bounds.x) > 1 ||
            Math.abs(afterRect.y - win.bounds.y) > 1 ||
            Math.abs(afterRect.width - win.bounds.width) > 1 ||
            Math.abs(afterRect.height - win.bounds.height) > 1;
          return fsExited || afterWin.displayId !== win.displayId || boundsChanged;
        };

        const exitFS = safeReq.exitFullscreen !== false;
        let fullscreenExited = false;
        const markFsExited = () => {
          fullscreenExited = true;
          partialFsExited = true;
        };
        const assertHeld = () => {
          if (!stillHeld()) throw new Error("UI focus lock lease expired before window operation completed.");
        };

        const exitFullScreenHotkey = async (checkChangedOnly = false): Promise<boolean> => {
          if (!driver.orca) return false;
          assertHeld();
          const fsReply = await driver.orca([
            "computer",
            "hotkey",
            "--app",
            win.owner,
            "--window-id",
            String(win.windowId),
            "--key",
            "Control+Command+F",
            "--no-screenshot",
          ]);
          if (!fsReply.ok) return false;
          const deadline = Date.now() + 4_000;
          while (Date.now() < deadline) {
            await sleep(200);
            const check = await driver.probe();
            const checkWin = findTrackedWindow(check.windows);
            if (!checkWin) continue;
            if (checkChangedOnly) {
              if (!checkWin.likelyFullScreen && (!checkWin.coversFullDisplay || checkWin.bounds.height !== win.bounds.height || checkWin.bounds.width !== win.bounds.width)) {
                return true;
              }
            } else if (!checkWin.likelyFullScreen) {
              return true;
            }
          }
          return false;
        };

        // Path 1: Scriptable macOS apps (Google Chrome, Safari, Finder) — non-activating direct AppleScript works even without AX trust.
        const scriptApp = SCRIPTABLE_APPS[winOwnerNorm] ?? SCRIPTABLE_APPS[canonicalApp];
        if (scriptApp && driver.setAppleScriptBounds) {
          if (exitFS && win.likelyFullScreen) {
            if (!driver.orca) {
              return {
                ok: false,
                status: "fullscreen_exit_timeout",
                app: win.owner,
                role: safeReq.role,
                targetDisplay: targetDisplay.identity,
                targetBounds,
                before: win.bounds,
                after: win.bounds,
                changed: false,
                fullscreenExited: false,
                frontmostBefore: beforeProbe.frontmost,
                frontmostAfter: beforeProbe.frontmost,
                focusStolen: false,
                displayIntegrity: { ok: true, changes: [] },
                error: "Cannot exit full-screen without Orca computer-use or Accessibility access.",
              };
            }
            if (await exitFullScreenHotkey(false)) markFsExited();
            if (!fullscreenExited) {
              const afterProbe = await driver.probe();
              const afterWin = findTrackedWindow(afterProbe.windows);
              return {
                ok: false,
                status: "fullscreen_exit_timeout",
                app: win.owner,
                role: safeReq.role,
                targetDisplay: targetDisplay.identity,
                targetBounds,
                before: win.bounds,
                after: afterWin?.bounds ?? win.bounds,
                changed: false,
                fullscreenExited: false,
                frontmostBefore: beforeProbe.frontmost,
                frontmostAfter: afterProbe.frontmost,
                focusStolen: Boolean(
                  beforeProbe.frontmost && afterProbe.frontmost && beforeProbe.frontmost.pid !== afterProbe.frontmost.pid,
                ),
                displayIntegrity: verifyDisplayIntegrity(beforeProbe.displays, afterProbe.displays),
                error: `Window "${win.owner}" did not exit full-screen before move.`,
              };
            }
          }
          assertHeld();
          let setRes = await driver.setAppleScriptBounds(scriptApp, win.title || null, targetBounds, safeReq.windowId !== undefined);
          let afterProbe = await driver.probe();
          let afterWin = findTrackedWindow(afterProbe.windows);
          let landed = Boolean(afterWin && convergedBounds(afterWin.bounds, afterWin, fullscreenExited));

          // On displays without a menu bar inset (e.g. secondary Dell when screensHaveSeparateSpaces=false) with !axTrusted,
          // a native full-screen window has coversFullDisplay=true and ignores AppleScript `set bounds`; exit full-screen once and retry.
          if (setRes.ok && !landed && exitFS && !fullscreenExited && win.coversFullDisplay && driver.orca) {
            if (await exitFullScreenHotkey(true)) {
              markFsExited();
              assertHeld();
              setRes = await driver.setAppleScriptBounds(scriptApp, win.title || null, targetBounds, safeReq.windowId !== undefined);
              afterProbe = await driver.probe();
              afterWin = findTrackedWindow(afterProbe.windows);
              landed = Boolean(afterWin && convergedBounds(afterWin.bounds, afterWin, fullscreenExited));
            }
          }

          const integrity = verifyDisplayIntegrity(beforeProbe.displays, afterProbe.displays);
          const focusStolen = Boolean(
            beforeProbe.frontmost && afterProbe.frontmost && beforeProbe.frontmost.pid !== afterProbe.frontmost.pid,
          );
          if (setRes.ok && landed && integrity.ok) {
            return {
              ok: true,
              status: "moved",
              app: win.owner,
              role: safeReq.role,
              targetDisplay: targetDisplay.identity,
              targetBounds,
              before: win.bounds,
              after: afterWin!.bounds,
              changed: true,
              fullscreenExited,
              frontmostBefore: beforeProbe.frontmost,
              frontmostAfter: afterProbe.frontmost,
              focusStolen,
              displayIntegrity: integrity,
            };
          }
          if (setRes.ok && (!landed || !integrity.ok)) {
            return {
              ok: false,
              status: "error",
              app: win.owner,
              role: safeReq.role,
              targetDisplay: targetDisplay.identity,
              targetBounds,
              before: win.bounds,
              after: afterWin?.bounds ?? null,
              changed: fullscreenExited,
              fullscreenExited,
              frontmostBefore: beforeProbe.frontmost,
              frontmostAfter: afterProbe.frontmost,
              focusStolen,
              displayIntegrity: integrity,
              error: !integrity.ok
                ? `Display mode changed unexpectedly: ${integrity.changes.join("; ")}`
                : !afterWin
                  ? `Target window ${win.windowId} for "${win.owner}" was no longer visible after move.`
                  : `Window "${win.owner}" did not converge to target bounds (${targetBounds.x},${targetBounds.y} ${targetBounds.width}x${targetBounds.height}).`,
            };
          }
          // When AppleScript fails on a scriptable app and AX is not trusted, surface the AppleScript error directly rather than falling through to Path 3.
          if (!setRes.ok && (!beforeProbe.axTrusted || !driver.restoreAx)) {
            return {
              ok: false,
              status: "error",
              app: win.owner,
              role: safeReq.role,
              targetDisplay: targetDisplay.identity,
              targetBounds,
              before: win.bounds,
              after: afterWin?.bounds ?? win.bounds,
              changed: fullscreenExited,
              fullscreenExited,
              frontmostBefore: beforeProbe.frontmost,
              frontmostAfter: afterProbe.frontmost,
              focusStolen,
              displayIntegrity: integrity,
              error: setRes.error || `Failed to reposition "${win.owner}" via AppleScript.`,
            };
          }
        }

        // Path 2: Native AX full-screen exit + 2-pass move/resize when Accessibility permission is granted.
        if (beforeProbe.axTrusted && driver.restoreAx) {
          assertHeld();
          const axRes = await driver.restoreAx({
            pid: win.pid,
            windowId: win.windowId,
            target: targetBounds,
            exitFullscreen: exitFS && !fullscreenExited,
            timeoutMs: 4_000,
          });
          if (axRes.fullscreenExited) markFsExited();
          const afterProbe = await driver.probe();
          const afterWin = findTrackedWindow(afterProbe.windows);
          const integrity = verifyDisplayIntegrity(beforeProbe.displays, afterProbe.displays);
          const focusStolen = Boolean(
            beforeProbe.frontmost && afterProbe.frontmost && beforeProbe.frontmost.pid !== afterProbe.frontmost.pid,
          );
          const totalFullscreenExited = fullscreenExited || axRes.fullscreenExited;
          const landedRect = afterWin?.bounds ?? null;
          const landed = Boolean(afterWin && convergedBounds(landedRect, afterWin, totalFullscreenExited));
          const ok = axRes.ok && landed && integrity.ok;
          return {
            ok,
            status: ok
              ? "moved"
              : axRes.status === "fullscreen_exit_timeout"
                ? "fullscreen_exit_timeout"
                : axRes.status === "accessibility_required"
                  ? "accessibility_required"
                  : "error",
            app: win.owner,
            role: safeReq.role,
            targetDisplay: targetDisplay.identity,
            targetBounds,
            before: win.bounds,
            after: landedRect,
            changed: ok || totalFullscreenExited,
            fullscreenExited: totalFullscreenExited,
            frontmostBefore: beforeProbe.frontmost,
            frontmostAfter: afterProbe.frontmost,
            focusStolen,
            displayIntegrity: integrity,
            ...(!ok
              ? {
                  error:
                    axRes.error ||
                    (!integrity.ok
                      ? `Display mode changed unexpectedly: ${integrity.changes.join("; ")}`
                      : `Window "${win.owner}" did not converge to target bounds (${targetBounds.x},${targetBounds.y} ${targetBounds.width}x${targetBounds.height}).`),
                }
              : {}),
          };
        }

        // Path 3: When AX is not trusted for non-scriptable windows, still exit full-screen cleanly via `orca computer` if needed,
        // then report an honest accessibility_required diagnostic rather than faking a move or calling Window > Move while full-screen.
        if (exitFS && win.likelyFullScreen && !fullscreenExited && driver.orca) {
          assertHeld();
          const stateReply = await driver.orca([
            "computer",
            "get-app-state",
            "--app",
            win.owner,
            "--window-id",
            String(win.windowId),
            "--no-screenshot",
            "--max-elements",
            "1500",
          ]);
          const fsIdx = stateReply.ok ? parseOrcaPaneState(stateReply.result?.snapshot?.treeText ?? "").fullScreenButtonIndex : null;
          if (fsIdx !== null) {
            assertHeld();
            const clicked = await driver.orca([
              "computer",
              "click",
              "--app",
              win.owner,
              "--window-id",
              String(win.windowId),
              "--element-index",
              String(fsIdx),
              "--no-screenshot",
            ]);
            if (clicked.ok) {
              const deadline = Date.now() + 4_000;
              while (Date.now() < deadline) {
                await sleep(200);
                const check = await driver.probe();
                const checkWin = findTrackedWindow(check.windows);
                if (checkWin && !checkWin.likelyFullScreen) {
                  markFsExited();
                  break;
                }
              }
            }
          }
        }

        const afterProbe = await driver.probe();
        const afterWin = findTrackedWindow(afterProbe.windows);
        const integrity = verifyDisplayIntegrity(beforeProbe.displays, afterProbe.displays);
        const focusStolen = Boolean(
          beforeProbe.frontmost && afterProbe.frontmost && beforeProbe.frontmost.pid !== afterProbe.frontmost.pid,
        );
        return {
          ok: false,
          status: "accessibility_required",
          app: win.owner,
          role: safeReq.role,
          targetDisplay: targetDisplay.identity,
          targetBounds,
          before: win.bounds,
          after: afterWin?.bounds ?? win.bounds,
          changed: fullscreenExited,
          fullscreenExited,
          frontmostBefore: beforeProbe.frontmost,
          frontmostAfter: afterProbe.frontmost,
          focusStolen,
          displayIntegrity: integrity,
          actionNeeded: `Grant macOS Accessibility permission (System Settings → Privacy & Security → Accessibility) so Clyde can move ${win.owner} to ${targetDisplay.identity.name || "the target display"} (${targetBounds.x},${targetBounds.y} ${targetBounds.width}x${targetBounds.height}).`,
          error: `Accessibility permission is not granted to reposition non-scriptable app "${win.owner}".`,
        };
      },
    );
  } catch (e) {
    return {
      ok: false,
      status: "error",
      app,
      role: safeReq.role,
      targetDisplay: partialTargetDisplay,
      targetBounds: partialTargetBounds,
      before: partialBefore,
      after: null,
      changed: partialFsExited,
      fullscreenExited: partialFsExited,
      frontmostBefore: partialFrontBefore,
      frontmostAfter: null,
      focusStolen: false,
      displayIntegrity: { ok: true, changes: [] },
      error: (e as Error).message,
    };
  }
}

/** Folds or unfolds Orca's native App Rail, Left Sidebar, and Right Sidebar via background `orca computer` clicks. */
export async function applyOrcaPaneLayout(
  home: Home,
  driver: DisplayDriver,
  preset: OrcaLayoutPreset,
): Promise<OrcaLayoutResult> {
  if (!["portrait", "focus", "landscape"].includes(preset)) {
    return {
      ok: false,
      status: "error",
      preset,
      windowId: null,
      actionsTaken: [],
      before: null,
      after: null,
      frontmostBefore: null,
      frontmostAfter: null,
      focusStolen: false,
      displayIntegrity: { ok: true, changes: [] },
      orcaShellNote: ORCA_APP_SHELL_LIMITATION,
      error: "Preset must be portrait, focus, or landscape.",
    };
  }
  if (!driver.orca) {
    return {
      ok: false,
      status: "error",
      preset,
      windowId: null,
      actionsTaken: [],
      before: null,
      after: null,
      frontmostBefore: null,
      frontmostAfter: null,
      focusStolen: false,
      displayIntegrity: { ok: true, changes: [] },
      orcaShellNote: ORCA_APP_SHELL_LIMITATION,
      error: "Orca CLI driver is unavailable.",
    };
  }

  const blockedStatus = (s: OrcaPaneState): OrcaLayoutResult["status"] =>
    s.hasModalSheet ? "modal_open" : !s.windowFound ? "window_not_found" : "error";

  const controlMatches = (s: OrcaPaneState, control: OrcaPaneAction["control"], desiredOpen: boolean) => {
    if (control === "rail") return s.railOpen === desiredOpen;
    if (control === "right-sidebar") return s.rightSidebarOpen === desiredOpen;
    return s.leftSidebarOpen === desiredOpen;
  };

  let partialWindowId: number | null = null;
  let partialBeforeState: OrcaPaneState | null = null;
  let partialCurrentState: OrcaPaneState | null = null;
  let partialFrontBefore: FrontmostApp | null = null;
  const actionsTaken: string[] = [];

  try {
    return await withUiFocusLock(
      home,
      { owner: "clyde-display", reason: `apply Orca ${preset} pane layout` },
      async (stillHeld) => {
        const beforeProbe = await driver.probe();
        partialFrontBefore = beforeProbe.frontmost;
        const orcaWin = findTargetWindow(beforeProbe.windows, "Orca");
        if (!orcaWin) {
          return {
            ok: false,
            status: "window_not_found",
            preset,
            windowId: null,
            actionsTaken: [],
            before: null,
            after: null,
            frontmostBefore: beforeProbe.frontmost,
            frontmostAfter: beforeProbe.frontmost,
            focusStolen: false,
            displayIntegrity: { ok: true, changes: [] },
            orcaShellNote: ORCA_APP_SHELL_LIMITATION,
            error: "Orca desktop window is not visible.",
          };
        }
        partialWindowId = orcaWin.windowId;

        const readState = async () => {
          const snap = await driver.orca!([
            "computer",
            "get-app-state",
            "--app",
            "Orca",
            "--window-id",
            String(orcaWin.windowId),
            "--no-screenshot",
            "--max-elements",
            "2500",
          ]);
          if (!snap.ok) throw new Error(snap.error);
          return parseOrcaPaneState(snap.result?.snapshot?.treeText ?? "");
        };

        const beforeState = await readState();
        partialBeforeState = beforeState;
        partialCurrentState = beforeState;
        const firstPlan = planOrcaPaneActions(beforeState, preset);
        if (firstPlan.blocked) {
          return {
            ok: false,
            status: blockedStatus(beforeState),
            preset,
            windowId: orcaWin.windowId,
            actionsTaken: [],
            before: beforeState,
            after: beforeState,
            frontmostBefore: beforeProbe.frontmost,
            frontmostAfter: beforeProbe.frontmost,
            focusStolen: false,
            displayIntegrity: { ok: true, changes: [] },
            orcaShellNote: ORCA_APP_SHELL_LIMITATION,
            error: firstPlan.blocked,
          };
        }
        if (!firstPlan.actions.length) {
          return {
            ok: true,
            status: "already_applied",
            preset,
            windowId: orcaWin.windowId,
            actionsTaken: [],
            before: beforeState,
            after: beforeState,
            frontmostBefore: beforeProbe.frontmost,
            frontmostAfter: beforeProbe.frontmost,
            focusStolen: false,
            displayIntegrity: { ok: true, changes: [] },
            orcaShellNote: ORCA_APP_SHELL_LIMITATION,
          };
        }

        const clickedControls = new Set<OrcaPaneAction["control"]>();
        let current = beforeState;
        // Re-read the accessibility tree before each click because folding one pane renumbers remaining elements.
        // Never click the same control twice in one layout call to prevent toggle oscillation.
        for (let step = 0; step < 3; step++) {
          const plan = planOrcaPaneActions(current, preset);
          if (plan.blocked) {
            const afterProbe = await driver.probe();
            return {
              ok: false,
              status: blockedStatus(current),
              preset,
              windowId: orcaWin.windowId,
              actionsTaken,
              before: beforeState,
              after: current,
              frontmostBefore: beforeProbe.frontmost,
              frontmostAfter: afterProbe.frontmost,
              focusStolen: Boolean(
                beforeProbe.frontmost && afterProbe.frontmost && beforeProbe.frontmost.pid !== afterProbe.frontmost.pid,
              ),
              displayIntegrity: verifyDisplayIntegrity(beforeProbe.displays, afterProbe.displays),
              orcaShellNote: ORCA_APP_SHELL_LIMITATION,
              error: plan.blocked,
            };
          }
          const next = plan.actions.find((a) => !clickedControls.has(a.control));
          if (!next) break;
          if (!stillHeld()) throw new Error("UI focus lock lease expired before pane click.");
          const clicked = await driver.orca!([
            "computer",
            "click",
            "--app",
            "Orca",
            "--window-id",
            String(orcaWin.windowId),
            "--element-index",
            String(next.elementIndex),
            "--no-screenshot",
          ]);
          if (!clicked.ok) {
            const afterProbe = await driver.probe();
            return {
              ok: false,
              status: "error",
              preset,
              windowId: orcaWin.windowId,
              actionsTaken,
              before: beforeState,
              after: current,
              frontmostBefore: beforeProbe.frontmost,
              frontmostAfter: afterProbe.frontmost,
              focusStolen: Boolean(
                beforeProbe.frontmost && afterProbe.frontmost && beforeProbe.frontmost.pid !== afterProbe.frontmost.pid,
              ),
              displayIntegrity: verifyDisplayIntegrity(beforeProbe.displays, afterProbe.displays),
              orcaShellNote: ORCA_APP_SHELL_LIMITATION,
              error: clicked.error,
            };
          }
          clickedControls.add(next.control);
          actionsTaken.push(`${next.control}: ${next.label}`);
          // Poll up to 800ms for the clicked control to settle before moving to the next pane.
          for (let wait = 0; wait < 4; wait++) {
            await sleep(200);
            current = await readState();
            partialCurrentState = current;
            if (!current.windowFound || current.hasModalSheet || controlMatches(current, next.control, next.desiredOpen)) break;
          }
        }

        const finalPlan = planOrcaPaneActions(current, preset);
        const afterProbe = await driver.probe();
        const integrity = verifyDisplayIntegrity(beforeProbe.displays, afterProbe.displays);
        const focusStolen = Boolean(
          beforeProbe.frontmost && afterProbe.frontmost && beforeProbe.frontmost.pid !== afterProbe.frontmost.pid,
        );
        const converged = !finalPlan.blocked && finalPlan.actions.length === 0 && integrity.ok;
        return {
          ok: converged,
          status: converged ? "applied" : finalPlan.blocked ? blockedStatus(current) : "error",
          preset,
          windowId: orcaWin.windowId,
          actionsTaken,
          before: beforeState,
          after: current,
          frontmostBefore: beforeProbe.frontmost,
          frontmostAfter: afterProbe.frontmost,
          focusStolen,
          displayIntegrity: integrity,
          orcaShellNote: ORCA_APP_SHELL_LIMITATION,
          ...(!converged
            ? {
                error:
                  finalPlan.blocked ||
                  (!integrity.ok
                    ? `Display mode changed unexpectedly: ${integrity.changes.join("; ")}`
                    : `Orca panes did not converge to "${preset}" (remaining: ${finalPlan.actions.map((a) => a.control).join(", ")}).`),
              }
            : {}),
        };
      },
    );
  } catch (e) {
    return {
      ok: false,
      status: "error",
      preset,
      windowId: partialWindowId,
      actionsTaken,
      before: partialBeforeState,
      after: partialCurrentState,
      frontmostBefore: partialFrontBefore,
      frontmostAfter: null,
      focusStolen: false,
      displayIntegrity: { ok: true, changes: [] },
      orcaShellNote: ORCA_APP_SHELL_LIMITATION,
      error: (e as Error).message,
    };
  }
}

/** Builds argv for launching an isolated, non-focus-stealing Google Chrome test window strictly inside the test display's workArea. */
export function buildIsolatedChromeArgs(opts: { url: string; target: Rect; userDataDir: string; debugPort?: number }): string[] {
  return [
    "-g",
    "-n",
    "-a",
    "Google Chrome",
    "--args",
    `--user-data-dir=${opts.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    `--window-position=${Math.round(opts.target.x)},${Math.round(opts.target.y)}`,
    `--window-size=${Math.round(opts.target.width)},${Math.round(opts.target.height)}`,
    ...(opts.debugPort !== undefined ? [`--remote-debugging-port=${opts.debugPort}`] : []),
    opts.url,
  ];
}

export async function launchIsolatedTestBrowser(
  home: Home,
  driver: DisplayDriver,
  opts: { url: string; width?: number; height?: number; debugPort?: number; leaseMs?: number },
): Promise<{
  ok: boolean;
  targetDisplay: DisplayIdentity | null;
  targetBounds: Rect | null;
  userDataDir: string;
  frontmostBefore: FrontmostApp | null;
  frontmostAfter: FrontmostApp | null;
  focusStolen: boolean;
  displayIntegrity: DisplayIntegrityResult;
  note?: string;
  error?: string;
}> {
  const url = URL.canParse(opts.url) ? new URL(opts.url) : null;
  if (!url || !["http:", "https:", "about:", "data:"].includes(url.protocol)) {
    throw new Error("Test browser URL must use http:, https:, about:, or data:.");
  }
  // Cold-launching a new macOS Chrome process can activate once despite `open -g -n`, so serialize through the UI focus lock
  // and report actual `focusStolen` honestly (prefer headless Chromium or reusing an already-running CDP Chrome / `.accessory` WebKit window for zero launch focus shift).
  return withUiFocusLock(
    home,
    { owner: "clyde-display", reason: `launch isolated test browser on test display (${url.origin})`, leaseMs: opts.leaseMs },
    async (stillHeld) => {
      const beforeProbe = await driver.probe();
      const prefs = readDisplayPrefs(home);
      const resolved = resolveRoles(beforeProbe.displays, prefs);
      const testDisplay = resolved.test.display;
      if (!testDisplay) {
        return {
          ok: false,
          targetDisplay: null,
          targetBounds: null,
          userDataDir: "",
          frontmostBefore: beforeProbe.frontmost,
          frontmostAfter: beforeProbe.frontmost,
          focusStolen: false,
          displayIntegrity: { ok: true, changes: [] },
          error: "No display available for test role.",
        };
      }
      const targetBounds = computeRoleTargetFrame("test", testDisplay, { mode: "fit", width: opts.width, height: opts.height });
      const userDataDir = mkdtempSync(join(tmpdir(), "clyde-test-chrome-"));
      const args = buildIsolatedChromeArgs({ url: url.href, target: targetBounds, userDataDir, debugPort: opts.debugPort });
      try {
        if (!stillHeld()) throw new Error("UI focus lock lease expired before test browser launch.");
        if (driver.openLauncher) {
          await driver.openLauncher(args);
        } else {
          await execFileAsync("/usr/bin/open", args, 10_000);
          await sleep(900);
        }
        const afterProbe = await driver.probe();
        const integrity = verifyDisplayIntegrity(beforeProbe.displays, afterProbe.displays);
        const focusStolen = Boolean(
          beforeProbe.frontmost && afterProbe.frontmost && beforeProbe.frontmost.pid !== afterProbe.frontmost.pid,
        );
        return {
          ok: integrity.ok,
          targetDisplay: testDisplay.identity,
          targetBounds,
          userDataDir,
          frontmostBefore: beforeProbe.frontmost,
          frontmostAfter: afterProbe.frontmost,
          focusStolen,
          displayIntegrity: integrity,
          ...(!integrity.ok ? { error: `Display mode changed unexpectedly: ${integrity.changes.join("; ")}` } : {}),
          ...(focusStolen
            ? {
                note: "macOS Chrome activated during cold process launch; reuse this CDP session or prefer headless / .accessory WebKit windows to avoid cold-launch activation.",
              }
            : {}),
        };
      } catch (e) {
        rmSync(userDataDir, { recursive: true, force: true });
        throw e;
      }
    },
  );
}

// ---- CLI parsing & formatting for `./desk display ...`

export type DisplayCliAction =
  | { action: "status"; json: boolean }
  | { action: "scale"; value: number | "reset"; json: boolean }
  | { action: "bind"; role: DisplayRole; target: string; json: boolean }
  | { action: "layout"; preset: OrcaLayoutPreset; json: boolean }
  | { action: "restore"; app: string; role: DisplayRole; windowId?: number; mode?: "fill" | "fit"; json: boolean };

export function parseDisplayCli(rest: string[]): DisplayCliAction {
  const json = rest.includes("--json");
  const args = rest.filter((t) => t !== "--json");
  const sub = args[0] ?? "status";
  if (sub === "status") {
    if (args.length > 1) throw new Error("Use: desk display [status] [--json]");
    return { action: "status", json };
  }
  if (sub === "scale") {
    const raw = args[1];
    if (!raw || args.length !== 2) throw new Error("Use: desk display scale <100..175|reset> [--json]");
    if (raw === "reset") return { action: "scale", value: "reset", json };
    const n = Number(raw.replace(/%$/, ""));
    if (!Number.isFinite(n) || n <= 0) throw new Error("Font scale must be a positive percentage like 100, 125, 150, or reset.");
    return { action: "scale", value: normalizeFontScale(raw), json };
  }
  if (sub === "bind") {
    const role = args[1] as DisplayRole;
    const target = args[2]?.trim();
    if ((role !== "agent" && role !== "test") || !target || args.length !== 3) {
      throw new Error("Use: desk display bind <agent|test> <uuid|display-id|name|auto> [--json]");
    }
    return { action: "bind", role, target, json };
  }
  if (sub === "layout") {
    const preset = args[1] as OrcaLayoutPreset;
    if (!["portrait", "focus", "landscape"].includes(preset) || args.length !== 2) {
      throw new Error("Use: desk display layout <portrait|focus|landscape> [--json]");
    }
    return { action: "layout", preset, json };
  }
  if (sub === "restore") {
    const app = args[1];
    if (!app || app.startsWith("-")) throw new Error("Use: desk display restore <app> [--role agent|test] [--window-id <n>] [--mode fill|fit] [--json]");
    let role: DisplayRole = "agent";
    let windowId: number | undefined;
    let mode: "fill" | "fit" | undefined;
    for (let i = 2; i < args.length; i++) {
      const f = args[i];
      if (f === "--role") {
        const v = args[++i];
        if (v !== "agent" && v !== "test") throw new Error("--role must be agent or test.");
        role = v;
      } else if (f === "--window-id") {
        const v = Number(args[++i]);
        if (!Number.isSafeInteger(v) || v <= 0) throw new Error("--window-id must be a positive integer.");
        windowId = v;
      } else if (f === "--mode") {
        const v = args[++i];
        if (v !== "fill" && v !== "fit") throw new Error("--mode must be fill or fit.");
        mode = v;
      } else {
        throw new Error(`Unknown flag for desk display restore: ${f}`);
      }
    }
    return { action: "restore", app, role, windowId, mode, json };
  }
  throw new Error("Use: desk display [status | scale <pct|reset> | bind <agent|test> <id|auto> | layout <portrait|focus|landscape> | restore <app>].");
}

export function formatDisplayText(data: DisplayData): string {
  const pct = Math.round(data.prefs.fontScale * 100);
  const lines: string[] = [
    `Text size: ${pct}% (default 100%)`,
    `Split mode: ${data.resolved.mode} · AX trusted: ${data.axTrusted ? "yes" : "no"} · UI focus lock: ${data.uiLock.locked ? `held by ${data.uiLock.owner ?? "unknown"}` : "free"}`,
  ];
  if (data.error) lines.push(`Probe error: ${data.error}`);
  const fmtRole = (r: RoleResolution) =>
    r.display
      ? `${r.display.identity.name || r.display.displayId} (${r.display.logical.width}x${r.display.logical.height} logical, ${r.display.pixelWidth}x${r.display.pixelHeight}px, ${r.source}${r.fallback ? ", fallback" : ""})`
      : "none";
  lines.push(`Agent console (portrait): ${fmtRole(data.resolved.agent)}`);
  lines.push(`Test / work (primary):    ${fmtRole(data.resolved.test)}`);
  if (data.displays.length) {
    lines.push("Connected displays:");
    for (const d of data.displays) {
      lines.push(
        `  [${d.displayId}] ${d.identity.name || "Display"} · ${d.orientation} · ${d.logical.width}x${d.logical.height} logical (work ${d.workArea.x},${d.workArea.y} ${d.workArea.width}x${d.workArea.height}) · ${d.pixelWidth}x${d.pixelHeight}px @${d.refreshHz}Hz · rot ${d.rotation} · uuid ${d.identity.uuid ?? "none"}`,
      );
    }
  }
  return lines.join("\n");
}
