// Shared reading-size (font/zoom) and portrait-orientation controller for Clyde Wall, Bots, Displays, and Sheets.
// Persists via the worker's single authoritative store (~/.clyde/orca/state.json) and syncs across all open panels.
import { FONT_SCALE_DEFAULT, FONT_SCALE_MAX, FONT_SCALE_MIN, formatScalePercent, normalizeFontScale } from "../core/scale.ts";
import type { DisplayPrefs } from "../core/views.ts";
import { ask, h } from "./dom.ts";

export type ScaleController = {
  el: HTMLElement;
  value: () => number;
  busy: () => boolean;
  set: (input: { scale?: number; step?: -1 | 1; reset?: boolean }) => Promise<void>;
  sync: (prefs: DisplayPrefs | null | undefined) => void;
  refresh: () => Promise<void>;
  stop: () => void;
};

export function createScaleController(
  root: HTMLElement,
  opts: { onScaleChange?: (scale: number) => void; onBusyChange?: (busy: boolean) => void; onError?: (e: unknown) => void } = {},
): ScaleController {
  const param = new URLSearchParams(location.search).get("scale");
  const urlOverride = param ? normalizeFontScale(param) : null;
  let current = urlOverride ?? FONT_SCALE_DEFAULT;
  let seq = 0;
  let applied = 0;
  let inflight = 0;
  let stopped = false;
  let lastUpdatedAt = "";

  const minus = h("button", {
    type: "button",
    class: "scale-btn",
    "data-scale-step": "-1",
    "aria-label": "Smaller text",
    title: "Decrease text size",
    onclick: () => void commit({ step: -1 }),
  }, "A−") as HTMLButtonElement;

  const pct = h("span", { class: "scale-pct", "data-scale-value": "", "aria-live": "polite" }, formatScalePercent(current));

  const plus = h("button", {
    type: "button",
    class: "scale-btn",
    "data-scale-step": "1",
    "aria-label": "Larger text",
    title: "Increase text size",
    onclick: () => void commit({ step: 1 }),
  }, "A+") as HTMLButtonElement;

  const reset = h("button", {
    type: "button",
    class: "scale-btn scale-reset",
    "data-scale-reset": "",
    "aria-label": "Reset text size to 100%",
    title: "Reset text size to 100%",
    hidden: true,
    onclick: () => void commit({ reset: true }),
  }, "Reset") as HTMLButtonElement;

  const el = h("div", { class: "scale-bar", role: "group", "aria-label": "Text size", "data-scale-control": "true" }, minus, pct, plus, reset);

  function updateLayoutFlags() {
    if (stopped) return;
    const w = root.clientWidth || window.innerWidth || 0;
    const hPx = window.innerHeight || 0;
    const portrait = (w > 0 && hPx > w) || (w > 0 && w / current <= 920);
    root.style.setProperty("--ui-scale", String(current));
    root.dataset.scale = String(Math.round(current * 100));
    root.dataset.portrait = portrait ? "true" : "false";
  }

  function render() {
    if (stopped) return;
    const isBusy = inflight > 0;
    updateLayoutFlags();
    pct.textContent = formatScalePercent(current);
    minus.disabled = isBusy || current <= FONT_SCALE_MIN + 0.005;
    plus.disabled = isBusy || current >= FONT_SCALE_MAX - 0.005;
    reset.hidden = Math.abs(current - FONT_SCALE_DEFAULT) < 0.005;
    reset.disabled = isBusy;
  }

  function applyScale(next: number, notify = true) {
    if (stopped) return;
    const clean = normalizeFontScale(next);
    const changed = Math.abs(clean - current) >= 0.005;
    current = clean;
    render();
    if (changed && notify) opts.onScaleChange?.(current);
  }

  function syncFromPrefs(prefs: DisplayPrefs | null | undefined, source: "read" | "broadcast" | "mutation") {
    if (stopped || !prefs || typeof prefs.fontScale !== "number") return;
    if (source !== "mutation" && urlOverride !== null) return;
    if (source === "read" && inflight > 0) return;
    if (lastUpdatedAt && (!prefs.updatedAt || prefs.updatedAt < lastUpdatedAt)) return;
    if (prefs.updatedAt) lastUpdatedAt = prefs.updatedAt;
    applyScale(prefs.fontScale);
  }

  async function commit(input: { scale?: number; step?: -1 | 1; reset?: boolean }) {
    if (stopped) return;
    const mySeq = ++seq;
    const wasBusy = inflight > 0;
    inflight++;
    render();
    if (!wasBusy) opts.onBusyChange?.(true);
    try {
      const res = await ask<{ prefs?: DisplayPrefs }>("display.setFontScale", input);
      if (stopped || mySeq < applied) return;
      applied = mySeq;
      syncFromPrefs(res?.prefs, "mutation");
    } catch (e) {
      if (!stopped) opts.onError?.(e);
    } finally {
      inflight = Math.max(0, inflight - 1);
      if (!stopped) {
        render();
        if (inflight === 0) opts.onBusyChange?.(false);
      }
    }
  }

  async function refresh() {
    if (stopped || urlOverride !== null || inflight > 0) return;
    const mySeq = ++seq;
    try {
      const prefs = await ask<DisplayPrefs>("display.prefs");
      if (stopped || mySeq < applied || inflight > 0) return;
      applied = mySeq;
      syncFromPrefs(prefs, "read");
    } catch {
      // Tests and older workers without display.prefs fall back cleanly to 100%.
    }
  }

  const onResize = () => updateLayoutFlags();
  const onVisible = () => {
    if (!document.hidden) void refresh();
  };
  window.addEventListener("resize", onResize);
  document.addEventListener("visibilitychange", onVisible);
  const sub = orca.plugin.on("display", (payload) => {
    if (stopped) return;
    const prefs = payload as DisplayPrefs | null;
    if (typeof prefs?.fontScale === "number") {
      if (urlOverride !== null) return;
      if (lastUpdatedAt && (!prefs.updatedAt || prefs.updatedAt < lastUpdatedAt)) return;
      applied = ++seq;
      syncFromPrefs(prefs, "broadcast");
    }
  });

  render();
  void refresh();

  return {
    el,
    value: () => current,
    busy: () => inflight > 0,
    set: commit,
    sync: (prefs) => syncFromPrefs(prefs, "read"),
    refresh,
    stop: () => {
      stopped = true;
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisible);
      sub.dispose();
    },
  };
}
