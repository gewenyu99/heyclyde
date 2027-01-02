// Which quests the pile may start by itself. No imports, so quests.ts and pile.ts share it without a cycle.

/** A quest with one of these tags needs the person's own login or name. */
export const ONLY_YOU_TAGS = ["wen", "person"];
export const onlyYou = (tags: string[] | null | undefined): boolean => Boolean(tags?.some((t) => ONLY_YOU_TAGS.includes(t)));

export const startable = (assignee: string, wakeable = false): boolean => wakeable || assignee === "any" || /^(claude|codex|antigravity)(-|$)/.test(assignee);

const APP = /^(claude|codex|antigravity)(-|$)/;
export const appOf = (harness: string | null | undefined): string | null => APP.exec(String(harness ?? "").trim().toLowerCase())?.[1] ?? null;
