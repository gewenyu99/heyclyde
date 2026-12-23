// Which quests the pile may start by itself. No imports, so quests.ts and pile.ts share it without a cycle.

/** A quest with one of these tags needs the person's own login or name. */
export const ONLY_YOU_TAGS = ["wen", "person"];
export const onlyYou = (tags: string[] | null | undefined): boolean => Boolean(tags?.some((t) => ONLY_YOU_TAGS.includes(t)));

/** The desk can start Claude and Codex, so the pile takes quests for anyone, for either one, or for an agent of theirs by name. */
export const startable = (assignee: string): boolean => assignee === "any" || /^(claude|codex)(-|$)/.test(assignee);
