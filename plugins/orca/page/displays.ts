// The Displays view beside Wall and Bots: independent reading scale presets, stable display-identity role bindings,
// Orca vertical pane-folding controls, and non-focus-stealing isolation status.
import { FONT_SCALE_DEFAULT, formatScalePercent } from "../core/scale.ts";
import type {
  DisplayData,
  DisplayIdentity,
  DisplayInfo,
  DisplayRole,
  OrcaLayoutPreset,
  RoleResolution,
} from "../core/views.ts";
import { h } from "./dom.ts";

export type DisplaysHandlers = {
  onSetScale: (input: { scale?: number; reset?: boolean }) => void;
  onBindRole: (role: DisplayRole, identity: DisplayIdentity | null) => void;
  onRestoreApp: (app: string, role: DisplayRole) => void;
  onApplyOrcaLayout: (preset: OrcaLayoutPreset) => void;
  onRefresh: () => void;
};

const PRESETS = [
  { label: "100%", value: 1 },
  { label: "115%", value: 1.15 },
  { label: "125%", value: 1.25 },
  { label: "140%", value: 1.4 },
  { label: "150%", value: 1.5 },
] as const;

export function displaysNews(data: DisplayData | null, error: string): { lead: string; rest: string } {
  if (!data) return { lead: error ? "I can't read connected displays." : "Reading connected displays.", rest: error || "" };
  const pct = formatScalePercent(data.prefs.fontScale);
  const count = data.displays.length;
  const splitLabel =
    data.resolved.mode === "split"
      ? "Split displays active"
      : data.resolved.mode === "single-display-fallback"
        ? "One-display fallback"
        : "No displays detected";
  const agentName = data.resolved.agent.display?.identity.name || "none";
  const testName = data.resolved.test.display?.identity.name || "none";
  return {
    lead: `${splitLabel} · Text ${pct}.`,
    rest: `${count} ${count === 1 ? "display" : "displays"} connected. Agent console: ${agentName}. Testing: ${testName}.`,
  };
}

function sameIdentity(a: DisplayIdentity | undefined, b: DisplayIdentity | undefined, allDisplays: DisplayInfo[] = []): boolean {
  if (!a || !b) return false;
  if (a.uuid && b.uuid && a.uuid.toLowerCase() === b.uuid.toLowerCase()) return true;
  if (a.vendor && a.model && a.serial && a.vendor === b.vendor && a.model === b.model && a.serial === b.serial) return true;
  if (a.serial && b.serial && a.serial !== b.serial) return false;
  if (a.vendor && a.model && a.name && b.name && a.vendor === b.vendor && a.model === b.model && a.name.toLowerCase() === b.name.toLowerCase()) {
    const matches = allDisplays.filter(
      (d) =>
        d.identity.vendor === a.vendor &&
        d.identity.model === a.model &&
        d.identity.name?.toLowerCase() === a.name!.toLowerCase() &&
        (!a.serial || !d.identity.serial || d.identity.serial === a.serial) &&
        (a.builtin === undefined || d.identity.builtin === a.builtin),
    );
    if (matches.length <= 1) return true;
  }
  if (a.vendor && a.model && b.vendor && b.model && (a.vendor !== b.vendor || a.model !== b.model)) return false;
  if (a.name && b.name && a.name.toLowerCase() === b.name.toLowerCase()) {
    const matches = allDisplays.filter(
      (d) =>
        d.identity.name?.toLowerCase() === a.name!.toLowerCase() &&
        (!a.serial || !d.identity.serial || d.identity.serial === a.serial),
    );
    if (matches.length <= 1) return true;
  }
  return false;
}

function sourceStamp(res: RoleResolution): string {
  if (res.source === "saved-identity") return "SAVED";
  if (res.source === "auto-portrait") return "AUTO PORTRAIT";
  if (res.source === "auto-primary") return "AUTO PRIMARY";
  if (res.source === "single-display-fallback") return "FALLBACK";
  if (res.source === "fallback") return "FALLBACK";
  return "UNAVAILABLE";
}

function sourceDetail(res: RoleResolution): string {
  if (res.source === "saved-identity") return `Matched saved display by ${res.matchedBy ?? "uuid"}.`;
  if (res.source === "auto-portrait") return "Selected automatically as the portrait display.";
  if (res.source === "auto-primary") return "Selected automatically as the primary landscape display.";
  if (res.source === "single-display-fallback") {
    return res.savedMissing ? "One-display fallback (saved display unplugged)." : "One-display fallback (single display connected).";
  }
  if (res.source === "fallback") {
    return res.savedMissing ? "Fallback (saved display unplugged)." : "Fallback display.";
  }
  return "No connected display available.";
}

function identitySummary(id: DisplayIdentity): string {
  const parts: string[] = [];
  if (id.uuid) parts.push(`UUID ${id.uuid.slice(0, 8)}…`);
  if (id.vendor || id.model) parts.push(`hw ${id.vendor ?? 0}:${id.model ?? 0}:${id.serial ?? 0}`);
  return parts.join(" · ") || "Name only";
}

function roleCard(
  title: string,
  role: DisplayRole,
  res: RoleResolution,
  saved: DisplayIdentity | undefined,
  displays: DisplayInfo[],
  actionLabel: string,
  actionApp: string,
  busy: boolean,
  handlers: DisplaysHandlers,
): HTMLElement {
  const d = res.display;
  const summary = d
    ? `${d.identity.name || `Display ${d.displayId}`} · ${d.logical.width}×${d.logical.height} logical (${d.pixelWidth}×${d.pixelHeight}px)`
    : "No connected display";
  const work = d ? `Work area ${d.workArea.x}, ${d.workArea.y} · ${d.workArea.width}×${d.workArea.height} · ${sourceDetail(res)}` : sourceDetail(res);

  return h("article", { class: "disp-card", "data-role-card": role },
    h("div", { class: "disp-head" },
      h("div", { class: "disp-title" },
        h("h2", null, title),
        h("p", { class: "disp-sub" }, summary)),
      h("i", { class: `stamp ${res.fallback ? "dim" : "ok"}`, style: "font-style:normal" }, sourceStamp(res))),
    h("p", { class: "disp-meta" }, work),
    saved && res.savedMissing
      ? h("p", { class: "disp-note" }, `Saved binding (${saved.name || saved.uuid || "display"}) is kept for automatic restore on reconnect.`)
      : null,
    h("div", { class: "disp-choices", role: "group", "aria-label": `${title} display binding` },
      h("button", {
        type: "button",
        class: "disp-opt",
        "data-bind-role": role,
        "data-bind-target": "auto",
        "aria-pressed": String(!saved),
        disabled: busy,
        onclick: () => handlers.onBindRole(role, null),
      }, "Auto"),
      ...displays.map((item) =>
        h("button", {
          type: "button",
          class: "disp-opt",
          "data-bind-role": role,
          "data-bind-target": item.identity.uuid || String(item.displayId),
          "aria-pressed": String(sameIdentity(saved, item.identity, displays)),
          disabled: busy,
          onclick: () => handlers.onBindRole(role, item.identity),
        }, `${item.identity.name || `Display ${item.displayId}`} (${item.orientation})`))),
    h("div", { class: "disp-actions" },
      h("button", {
        type: "button",
        class: "lift",
        "data-restore-role": role,
        disabled: busy || !d,
        onclick: () => handlers.onRestoreApp(actionApp, role),
      }, actionLabel)));
}

function displayCard(d: DisplayInfo, resolved: DisplayData["resolved"]): HTMLElement {
  const roles: string[] = [];
  if (resolved.agent.display?.displayId === d.displayId) roles.push("AGENT CONSOLE");
  if (resolved.test.display?.displayId === d.displayId) roles.push("TESTING");
  return h("article", { class: "disp-card", "data-display-id": String(d.displayId) },
    h("div", { class: "disp-head" },
      h("div", { class: "disp-title" },
        h("h3", null, d.identity.name || `Display ${d.displayId}`),
        h("div", { class: "disp-meta" }, identitySummary(d.identity))),
      h("div", { class: "bot-stamps" },
        h("i", { class: "stamp dim", style: "font-style:normal" }, d.orientation.toUpperCase()),
        d.isMain ? h("i", { class: "stamp", style: "font-style:normal" }, "PRIMARY") : null,
        ...roles.map((r) => h("i", { class: "stamp ok", style: "font-style:normal" }, r)))),
    h("dl", { class: "disp-kv" },
      h("dt", null, "Logical"), h("dd", null, `${d.logical.width}×${d.logical.height} at (${d.logical.x}, ${d.logical.y}) · ${d.scale}×`),
      h("dt", null, "Work area"), h("dd", null, `${d.workArea.width}×${d.workArea.height} at (${d.workArea.x}, ${d.workArea.y})`),
      h("dt", null, "Native pixels"), h("dd", null, `${d.pixelWidth}×${d.pixelHeight}px · ${d.refreshHz} Hz · rot ${d.rotation}°`)));
}

export function drawDisplays(
  container: HTMLElement,
  data: DisplayData | null,
  error: string,
  busy: string,
  notice: string,
  handlers: DisplaysHandlers,
  liveScale?: number,
  scaleBusy = false,
): void {
  if (!data) {
    container.replaceChildren(
      h("p", { class: "bot-empty" }, error ? `Connected displays couldn't be read. ${error}` : "Reading connected displays…"),
    );
    return;
  }

  const isBusy = Boolean(busy);
  const scaleDisabled = isBusy || scaleBusy;
  const curScale = liveScale ?? data.prefs.fontScale;
  const readingCard = h("section", { class: "disp-card", "data-reading-card": "true" },
    h("div", { class: "disp-head" },
      h("div", { class: "disp-title" },
        h("h2", null, "Reading text size"),
        h("p", { class: "disp-sub" }, "Scales Clyde Wall, Bots, Displays, and Sheets independently. Never reduces display resolution.")),
      h("i", { class: "stamp", style: "font-style:normal" }, formatScalePercent(curScale))),
    h("div", { class: "disp-choices", role: "group", "aria-label": "Reading text size presets" },
      ...PRESETS.map((p) =>
        h("button", {
          type: "button",
          class: "disp-opt",
          "data-scale-preset": String(Math.round(p.value * 100)),
          "aria-pressed": String(Math.abs(curScale - p.value) < 0.01),
          disabled: scaleDisabled,
          onclick: () => handlers.onSetScale({ scale: p.value }),
        }, p.label)),
      h("button", {
        type: "button",
        class: "disp-opt",
        "data-scale-preset-reset": "true",
        disabled: scaleDisabled || Math.abs(curScale - FONT_SCALE_DEFAULT) < 0.01,
        onclick: () => handlers.onSetScale({ reset: true }),
      }, "Reset")));

  const orcaLayoutCard = h("section", { class: "disp-card", "data-orca-layout-card": "true" },
    h("div", { class: "disp-head" },
      h("div", { class: "disp-title" },
        h("h2", null, "Orca window panes"),
        h("p", { class: "disp-sub" }, "Fold side panels on the vertical screen so the chat is the widest column, and unfold them on landscape.")),
      h("i", { class: "stamp dim", style: "font-style:normal" }, "NO FOCUS STEAL")),
    h("div", { class: "disp-choices", role: "group", "aria-label": "Orca window pane presets" },
      h("button", {
        type: "button",
        class: "disp-opt",
        "data-orca-layout": "portrait",
        disabled: isBusy,
        onclick: () => handlers.onApplyOrcaLayout("portrait"),
      }, "Portrait chat (fold rail + right panel)"),
      h("button", {
        type: "button",
        class: "disp-opt",
        "data-orca-layout": "focus",
        disabled: isBusy,
        onclick: () => handlers.onApplyOrcaLayout("focus"),
      }, "Focus chat (fold all sidebars)"),
      h("button", {
        type: "button",
        class: "disp-opt",
        "data-orca-layout": "landscape",
        disabled: isBusy,
        onclick: () => handlers.onApplyOrcaLayout("landscape"),
      }, "Landscape (restore all panes)")),
    h("p", { class: "disp-meta" }, data.orcaShellNote));

  const focusCard = h("section", { class: "disp-card", "data-focus-card": "true" },
    h("div", { class: "disp-head" },
      h("div", { class: "disp-title" },
        h("h2", null, "Focus & input isolation"),
        h("p", { class: "disp-sub" }, "Prefer headless or app-targeted background tests on primary. Serialize unavoidable physical UI input.")),
      h("i", { class: `stamp ${data.uiLock.locked ? "bad" : "ok"}`, style: "font-style:normal" }, data.uiLock.locked ? "LOCK HELD" : "LOCK FREE")),
    h("p", { class: "disp-meta" },
      `Frontmost app: ${data.frontmost?.name || "unknown"} · macOS Accessibility: ${data.axTrusted ? "granted" : "not granted to helper"} · ` +
      (data.uiLock.locked ? `Lock held by ${data.uiLock.owner ?? "agent"} (${data.uiLock.reason ?? "active"})` : "No active physical UI lock.")),
    h("div", { class: "disp-actions" },
      h("button", { type: "button", class: "link", disabled: isBusy, onclick: handlers.onRefresh }, "Refresh display state")));

  const notices: HTMLElement[] = [];
  if (data.error) notices.push(h("p", { class: "bot-err" }, `Display probe failed: ${data.error}`));
  if (error) notices.push(h("p", { class: "bot-err" }, error));
  if (busy) notices.push(h("p", { class: "disp-note", role: "status" }, busy));
  if (notice) notices.push(h("p", { class: "disp-note", role: "status" }, notice));

  const roleGrid = h("div", { class: "disp-grid" },
    roleCard("Agent console (portrait)", "agent", data.resolved.agent, data.prefs.roles.agent, data.displays, "Restore Orca to portrait", "Orca", isBusy, handlers),
    roleCard("Test & work (primary)", "test", data.resolved.test, data.prefs.roles.test, data.displays, "Restore Chrome test window", "Google Chrome", isBusy, handlers));

  const displayList = data.displays.length
    ? h("div", { class: "disp-grid" }, ...data.displays.map((d) => displayCard(d, data.resolved)))
    : h("p", { class: "bot-empty" }, "No displays reported.");

  container.replaceChildren(
    ...notices,
    readingCard,
    orcaLayoutCard,
    roleGrid,
    focusCard,
    h("h2", { class: "disp-sec-title" }, "Connected displays"),
    displayList,
  );
}
