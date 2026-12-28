// Data the worker sends to the editors. The pages must not depend on the worker's host APIs.
import type { Waits } from "./need.ts";
import type { Answers } from "./sheet.ts";
import type { Launch, Quest, Stamp } from "./wall.ts";

export type WallData = {
  quests: Quest[]; launches: Launch[]; chats: Record<string, string> | null;
  pickup: { on: boolean; paused?: string; last?: { at: string; reason: string } };
  /** Repos with a checkout on this computer, for "Which repos?". The ones Orca works in come first. */
  repos: string[];
  /** Clones the person asked for that aren't done: null while one runs, or why it failed. */
  clones: Record<string, string | null>;
  /** The repos each open quest will work in, the one its chat starts in first. */
  homes: Record<string, string[]>;
  /** Quests whose repo has no checkout here. */
  homeless: number[];
  /** What each quest that waits needs from the person, by launch. */
  waits: Record<string, Waits>;
  /** Whether Clyde is a bot in this Orca. */
  bot: boolean;
};
/** `said` is what a chat that waits said last. `lost` is true when it may be gone, so a new chat is offered too. */
export type SheetData = { claim?: string; repair?: string; linked: boolean; stamp: Stamp | "DONE" | null; answers: Answers; said: string; lost: boolean };
