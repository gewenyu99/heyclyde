// Data the worker sends to the editors. The pages must not depend on the worker's host APIs.
import type { BotsData } from "./bots.ts";
import type { Waits } from "./need.ts";
import type { Answers } from "./sheet.ts";
import type { Launch, Quest, Stamp } from "./wall.ts";
export type { BotsData };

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
  /** Launches whose own chat can take their quest back. */
  carry: string[];
  /** What each quest that waits needs from the person, by launch. */
  waits: Record<string, Waits>;
  /** Whether Clyde is a bot in this Orca. */
  bot: boolean;
};
/** `said` is what a chat that waits said last. `lost` is true when it may be gone, so a new chat is offered too. */
/** `carry` is true when the quest went back on the board and its chat can take it again. */
export type SheetData = { carry?: boolean; unguarded?: boolean; claim?: string; repair?: string; linked: boolean; stamp: Stamp | "DONE" | null; answers: Answers; said: string; lost: boolean };

/** An access group an agent asked for. Its agents can't read its notes until the person approves it. */
export type PendingGroup = { id: string; version: string; name: string; about: string[]; why: string; by: string; at: string; members: { text: string; note: string }[]; dropped: string; /** Members beyond the ones listed. A group with any can't be approved here. */ hidden: number; canApprove: boolean; opens: string[] };
export type PendingNote = { id: string; version: string; quest: boolean; title: string; about: string; agent: string; place: string; at: string; groups: string[] };
/** Notes an agent asked to forget, or notes or words it asked to erase for good. */
export type PendingRequest = {
  id: string; version: string; title: string; permanent: boolean; mode: "forget" | "words" | "notes"; by: string; at: string; until: string; why: string; failed: string;
  words: string[]; notes: { title: string; archived: boolean; private: boolean }[]; count: number; changes: string[]; warnings: string[];
};
/** Locked notes an agent asked to read. A yes opens them to every agent on `place`, and to nothing else. */
export type PendingAsk = { id: string; version: string; agent: string; place: string; why: string; at: string; notes: string[]; canApprove: boolean };
/** Computers or apps an agent asked to add to a group the person approved. */
export type PendingJoin = { id: string; version: string; group: string; agent: string; place: string; why: string; at: string; members: { text: string; note: string }[]; canApprove: boolean };
/** What the person answered to such an ask, and what a chat was sent the title of. `state` yes is open now, and one press takes it back. */
export type AccessAnswer = { id: string; version: string; state: "yes" | "no" | "taken_back" | "waiting" | "expired"; /** The title went out to a chat to ask there. */ titleShown: boolean; agent: string; place: string; notes: string[]; at: string; inChat: boolean; canApprove: boolean };
/** What waits for the person's yes. `email` is null until they sign in, and `sent` is where the last sign-in email went. */
export type ApprovalsData = { email: string | null; sent: string; groups: PendingGroup[]; requests: PendingRequest[]; more: number;
  asks: PendingAsk[]; joins: PendingJoin[]; notes: PendingNote[]; log: AccessAnswer[]; /** Whether chats may ask the person themselves. null when the server doesn't say. */ chat: boolean | null };
