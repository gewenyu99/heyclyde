// The one list the person asks for. A job left out, or shown twice, makes it useless.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Orca } from "../core/cli.ts";
import { todo } from "../core/todo.ts";

const item = (number: number, title: string, status: string, more = {}) => ({ number, title, status, ...more });
function orca(bots: Record<string, unknown[][] | string>): Orca {
  return async (args) => {
    if (args[1] === "list") return { ok: true, result: { bots: Object.keys(bots).map((name) => ({ name })) } };
    const pages = bots[args[args.indexOf("--bot") + 1]], at = args.includes("--cursor") ? Number(args[args.indexOf("--cursor") + 1]) : 0;
    if (typeof pages === "string") return { ok: false, sure: true, error: pages };
    return { ok: true, result: { items: pages[at], ...(pages[at + 1] ? { nextCursor: String(at + 1) } : {}) } };
  };
}

test("the list has every bot's jobs on every page, what needs the person first", async () => {
  const text = await todo(orca({
    Clyde: [[item(1, "Fix the hook", "in_progress")], [item(2, "Icons", "planned")]],
    Engineer: [[item(3, "Clyde #9 · Store", "needs_you", { question: { text: "Long context.\n\nInstall it now?\n   - Yes" } }), item(4, "Build", "waiting", { wait: { note: "CI" } })]],
  }));
  assert.deepEqual(text.split("\n"), ["Open jobs: 4, across 2 bots.", "Needs you: 1", "  [Engineer 3] Clyde #9 · Store | Install it now?", "In progress: 1", "  [Clyde 1] Fix the hook",
    "Waiting: 1", "  [Engineer 4] Build | CI", "Not started: 1", "  [Clyde 2] Icons"]);
});
test("a job handed to another bot shows once, under the bot that does it", async () => {
  const text = await todo(orca({ Clyde: [[item(1, "#9 Store", "waiting"), item(2, "#10 Mine", "planned")]], Engineer: [[item(3, "Clyde #9 · Store", "in_progress")]] }));
  assert.match(text, /^Open jobs: 2,/);
  assert.doesNotMatch(text, /\[Clyde 1\]/);
  assert.match(text, /\[Clyde 2\] #10 Mine/);
});
test("a bot whose jobs can't be read is named, never shown as empty", async () => {
  assert.match(await todo(orca({ Clyde: [[]], Engineer: "Orca is busy." })), /COULDN'T READ Engineer: Orca is busy\. Its jobs are missing here\./);
});
test("a status this version doesn't know still shows", async () => {
  assert.match(await todo(orca({ Clyde: [[item(1, "New kind", "paused")]] })), /Other: 1\n {2}\[Clyde 1\] New kind/);
});
