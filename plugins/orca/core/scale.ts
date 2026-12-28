// Pure reading-scale constants and math shared by the browser pages, worker, and CLI. Zero Node imports.

export const FONT_SCALE_DEFAULT = 1;
export const FONT_SCALE_MIN = 1;
export const FONT_SCALE_MAX = 1.75;
export const FONT_SCALE_STEPS = [1, 1.15, 1.25, 1.4, 1.5, 1.65, 1.75] as const;
export const FONT_SCALE_PRESETS = [1, 1.25, 1.5] as const;

export function normalizeFontScale(value: unknown, fallback = FONT_SCALE_DEFAULT): number {
  let isPercent = false;
  let num = NaN;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.endsWith("%")) {
      isPercent = true;
      num = Number(trimmed.slice(0, -1).trim());
    } else if (trimmed !== "") {
      num = Number(trimmed);
    }
  }
  if (!Number.isFinite(num) || num <= 0) return fallback;
  const ratio = isPercent || num >= 10 ? num / 100 : num;
  const clamped = Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, ratio));
  return Math.round(clamped * 100) / 100;
}

export function stepFontScale(current: number, direction: -1 | 1): number {
  const base = normalizeFontScale(current);
  if (direction > 0) {
    const next = FONT_SCALE_STEPS.find((s) => s > base + 0.005);
    return next ?? FONT_SCALE_MAX;
  }
  const prev = [...FONT_SCALE_STEPS].reverse().find((s) => s < base - 0.005);
  return prev ?? FONT_SCALE_MIN;
}

export const formatScalePercent = (scale: number) => `${Math.round(normalizeFontScale(scale) * 100)}%`;
