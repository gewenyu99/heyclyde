// The live test of recall's judge (R88): the items in one call, or dealt to two calls at the same time. service.ts draws the arm
// for each MCP recall and logs it. The judge itself (judge.ts) doesn't know, so each call has its own budget check, metering and
// failover.
import { relevanceWithVersion } from "./judge.ts";

export type Split = 1 | 2;
type Ask = (request: string, items: string[]) => Promise<{ scores: number[]; judgeVersion: string }>;

/** The arm a recall draws: two calls with probability `share`. */
export const drawSplit = (share: number): Split => Math.random() < share ? 2 : 1;

/** Each item's score, in the items' order, with the version of the judge that gave it. `judgeVersion` is the first call's. Two calls
 * take every other item each, so both hold strong and weak candidates. When either fails this throws, as one call would, but
 * only once both have settled: a call left running would write its metering after the request's transaction ended (R49). */
export async function judgeSplit(request: string, items: string[], split: Split, ask: Ask = (r, i) => relevanceWithVersion(r, i)) {
  const parts = split === 2 && items.length > 1 ? 2 : 1;
  const answers = await Promise.allSettled(
    Array.from({ length: parts }, (_, part) => ask(request, items.filter((_, i) => i % parts === part))),
  );
  const got = answers.map((a) => {
    if (a.status === "rejected") throw a.reason;
    return a.value;
  });
  return {
    judgeVersion: got[0].judgeVersion,
    scores: items.map((_, i) => got[i % parts].scores[Math.floor(i / parts)]),
    versions: items.map((_, i) => got[i % parts].judgeVersion),
  };
}

/** The judgments one judge version gave. A shadow's cache keys on the version, and two calls can fail over to different ones. */
export const underVersion = <T extends { version?: string }>(judgments: T[], version?: string) => judgments.filter((j) => j.version === version);
