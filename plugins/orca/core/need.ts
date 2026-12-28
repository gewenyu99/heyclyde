// What a quest that waits for the person can be answered with. A quest may only say it waits when there's something to press, so
// this is the one place that decides what that is. The wall, the sheet and the worker all use it.
import { answerKey, type Answers, type Block, type File, reviewCount, type Sheet, START_WAIT_MS, startKey, startOf } from "./sheet.ts";
import type { Stamp } from "./wall.ts";

export type Need = {
  /** answer: questions, commands or review comments on the sheet. start: its Start button. reply: nothing was asked, so the chat gets a reply. */
  kind: "answer" | "start" | "reply";
  questions: number; actions: number; comments: number;
  /** What's wrong with the sheet, in words for the agent. Empty when it can be answered. */
  trouble: string;
};
/** A need as the wall gets it: with the chat's last words, and whether a new chat may be the only way on. */
export type Waits = Need & { said: string; lost: boolean; sheet: boolean };

type Question = Extract<Block, { type: "decision" | "action" }>;
export const questionKey = (b: Question): string => (b.type === "action" ? answerKey("action", b.text) : answerKey("decision", b.question, ...b.options.flatMap((o) => [o.label, o.text])));

/** The blocks the person can answer: the sheet's own, and those of the step that runs. */
export const openBlocks = (sheet: Sheet): Block[] => [...sheet.blocks, ...sheet.plan.filter((s) => s.state === "now").flatMap((s) => s.blocks)];
const isQuestion = (b: Block): b is Question => b.type === "decision" || b.type === "action";

/** A comment must identify one step and a receipt must answer one open request. */
export function conflictOf(sheet: Sheet): string {
  if (sheet.plan.filter((s) => s.state === "now").length > 1) return 'More than one step is running. Mark only one step "now". Keep all unanswered questions and commands on the sheet.';
  if (new Set(sheet.plan.map((s) => s.id)).size !== sheet.plan.length) return "Two steps share an id. Give each step a distinct id.";
  if (sheet.plan.some((s) => s.state === "next" && s.blocks.some(isQuestion))) return "A request is inside an unstarted step. Move it to the sheet or mark the running step now.";
  const seen = new Set<string>();
  for (const b of openBlocks(sheet).filter(isQuestion)) {
    const key = questionKey(b);
    if (seen.has(key)) return b.type === "decision" ? "Two decisions share an answer. Write a distinct question for each." : "A command appears twice. List each command once.";
    seen.add(key);
  }
  return "";
}

/** Recheck what a still-open page saw before letting a delayed click through. */
export function stillAsked(sheet: Sheet, key: string, answers: Answers, action?: string): boolean {
  if (conflictOf(sheet)) return false;
  if (action !== undefined) return openBlocks(sheet).some((b) => b.type === "action" && b.text === action);
  if (key.startsWith('["decision",') || key.startsWith('["action",')) return openBlocks(sheet).some((b) => isQuestion(b) && questionKey(b) === key);
  if (key.startsWith('["step","start",')) return key === startKey(sheet.plan) && startOf(sheet.plan, answers, "WAITING FOR YOU", unanswered(sheet, answers).length) === "start";
  return true;
}

/** Questions and commands nobody has answered. An answer that didn't arrive for certain still counts as none. */
export function unanswered(sheet: Sheet, answers: Answers): Question[] {
  return openBlocks(sheet).filter(isQuestion).filter((b) => !["sent", "sending"].includes(answers[questionKey(b)]?.phase));
}

/** `launch` is the start this quest runs under. A sheet written for another one sends its answers to the wrong chat. */
export function needOf(file: File | null, launch: string, answers: Answers, now = Date.now()): Need {
  const none = { questions: 0, actions: 0, comments: 0 }, reply = (trouble: string): Need => ({ kind: "reply", ...none, trouble });
  if (!file || file.kind === "wall") return reply("You have no sheet yet. Write one, as your first message says.");
  if (file.kind === "broken") return reply(`Your sheet can't be read, so I can't answer it: ${file.why} Fix the file.`);
  if (file.launch !== launch) return reply(`Your sheet has the wrong "launch", so my answers don't reach you. Set it to "${launch}".`);
  const conflict = conflictOf(file);
  if (conflict) return reply(conflict);
  const open = unanswered(file, answers), actions = open.filter((b) => b.type === "action").length, comments = openBlocks(file).reduce((n, b) => n + (b.type === "review" ? reviewCount(b, answers).undecided : 0), 0);
  if (open.length) return { kind: "answer", questions: open.length - actions, actions, comments, trouble: "" };
  if (startOf(file.plan, answers, "WAITING FOR YOU", 0, now) === "start") return { kind: "start", ...none, trouble: "" };
  return comments ? { kind: "answer", ...none, comments, trouble: "" } : reply("");
}

/** The words on the button that opens the sheet. */
export function needText({ kind, questions, actions, comments }: Need): string {
  const n = (count: number, one: string) => `${count} ${one}${count > 1 ? "s" : ""}`;
  if (kind === "start") return "Read the plan and start";
  if (questions && actions) return `Answer ${n(questions, "question")} and ${n(actions, "command")}`;
  return questions ? `Answer ${n(questions, "question")}` : actions ? `Approve or refuse ${n(actions, "command")}` : `Decide ${n(comments, "comment")}`;
}

/**
 * The person has just answered everything, and the chat gets a minute to pick it up. Until then Orca still calls it stopped,
 * and saying it waits would ask the person for something they've done.
 */
export const justAnswered = (answers: Answers, now = Date.now()) =>
  Object.values(answers).some((a) => a.phase === "sending" || (a.phase === "sent" && now - Date.parse(a.at) < START_WAIT_MS));
export function handedOver(need: Need, answers: Answers, now = Date.now()): boolean {
  return !need.questions && !need.actions && justAnswered(answers, now);
}
/** The stamp to show, so "Waiting for you" always has something to press beside it. */
export const stampNow = <S extends Stamp | "DONE" | null>(stamp: S, need: Need, answers: Answers, now = Date.now()): S | "WORKING" =>
  stamp === "WAITING FOR YOU" && need.kind !== "start" && handedOver(need, answers, now) ? "WORKING" : stamp;

/** Where the last reply to a chat that asked nothing is kept. */
export const REPLY = answerKey("chat", "reply");
/** What the chat is told. Empty words are "Carry on". It's also told to ask on the sheet, so the next stop has its own button. */
export const replyMessage = (said: string, trouble: string, reclaim = 0): string =>
  [reclaim ? `Your claim on this quest ended. Before anything else, claim it again with claim_quest, id ${reclaim}. If that's refused, another chat has it: say so in one line and stop. Once it's yours, do this:` : "", said || "carry on from where you stopped.", trouble, "When you need me, put a decision or an action block on your sheet before you end your turn, so I can answer it there. When done_when holds, close the quest."].filter(Boolean).join("\n\n");
