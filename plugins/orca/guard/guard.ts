// Claude Code runs this before every tool call of a chat the desk started: guard.ts <workspace> <the desk's folder>, with the call on stdin.
// Clyde's bot has it too, with "bot" as a third word, and Codex runs it with "codex" (core/codex.ts).
// Exit 0 lets the call go on to the person's own permission rules. Exit 2 refuses it and tells the agent why. Claude Code
// treats any other exit as harmless, so the command in settings.local.json ends in `|| exit 2`.
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { useApproval } from "../core/approvals.ts";
import { toolText } from "../core/sheet.ts";
import { asksInChat, judge } from "./rules.ts";

const refuse = (why: string): never => {
  process.stderr.write(why + "\n");
  process.exit(2);
};
/** Whether a hook refused an earlier call, read from the end of the chat's own record. Any doubt counts as no. */
function wasRefused(transcript: string | undefined, id: string): boolean {
  if (!transcript) return false;
  const size = statSync(transcript).size, tail = Buffer.alloc(Math.min(size, 8 << 20)), fd = openSync(transcript, "r");
  try {
    readSync(fd, tail, 0, tail.length, size - tail.length);
  } finally {
    closeSync(fd);
  }
  for (const line of tail.toString("utf8").split("\n").reverse()) {
    if (!line.includes(id) || !line.includes("tool_result")) continue;
    const content = JSON.parse(line).message?.content;
    const result = Array.isArray(content) ? content.find((b) => b.type === "tool_result" && b.tool_use_id === id) : undefined;
    if (!result) continue;
    const text = typeof result.content === "string" ? result.content : result.content?.[0]?.text;
    // A command that ran and failed starts with its exit code instead.
    return result.is_error === true && /^PreToolUse:\S+ hook error/.test(text ?? "");
  }
  return false;
}
/** Whether removing this checkout loses nothing: a linked worktree, no changed or new files, no ignored file that looks like a secret or
 * data, and every commit already in GitHub's main as last fetched. Any doubt counts as no. */
function finished(path: string): boolean {
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  try {
    if (realpathSync(path) !== path || !statSync(`${path}/.git`).isFile()) return false;
    if (git("status", "--porcelain", "--untracked-files=all").trim()) return false;
    if (/(^|\/)\.env|\.(pem|key|p8|p12|sqlite3?|db)$/im.test(git("ls-files", "--others", "--ignored", "--exclude-standard", "--directory"))) return false;
    git("merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main");
    return true;
  } catch {
    return false;
  }
}
// A hook that runs out of time lets the call through, so the guard gives up first.
setTimeout(() => refuse("Clyde's guard took too long, so it refused this call. Try again."), 20_000).unref();

try {
  const workspace = realpathSync(process.argv[2]), desk = realpathSync(process.argv[3]), bot = process.argv[4] === "bot", codex = process.argv[4] === "codex";
  const call = JSON.parse(readFileSync(0, "utf8")) as { tool_name: string; tool_input?: Record<string, unknown>; tool_use_id?: string; transcript_path?: string; cwd?: string };
  if (!call.tool_name) throw new Error("the call has no tool name");
  const cwd = realpathSync(call.cwd ?? workspace), input = call.tool_input ?? {};
  // A question in the chat is one the person can't see from the wall, and it would hold the chat until they find it.
  if (!bot && asksInChat(call.tool_name)) refuse("The person works from the wall and the sheet, so a question or a plan in the chat reaches nobody. Put a question on your sheet as a decision block, and a plan as its \"plan\". Then end your turn.");
  const why = judge(call.tool_name, input, {
    cwd, workspace, desk, bot, codex, finished,
    read: (path) => {
      try {
        return statSync(path).size > 200_000 ? null : readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
  });
  if (why) {
    if (bot) refuse(`Clyde's guard stopped this: ${why}. Don't look for another way. Tell the person what you need, or post it as a quest.`);
    const mcp = call.tool_name.startsWith("mcp__"), command = typeof input.command === "string" && !mcp;
    const text = command ? String(input.command).trim() : toolText(call.tool_name, input);
    // The same words in another folder are another action, so an approval counts in the workspace's own folder.
    const approval = cwd === workspace || !command ? useApproval(`${desk}/approvals`, workspace, text, call.tool_use_id ?? "", (id) => !codex && wasRefused(call.transcript_path, id)) : "none";
    if (approval === "used") {
      // Codex has no answer that skips its own questions. Letting the call pass is all a hook can do there.
      if (codex) process.exit(0);
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "Approved on the sheet, once." } }));
      process.exit(0);
    }
    refuse([
      `Clyde's guard stopped this: ${why}.`,
      approval === "changed" ? "It was approved, but the work has changed since then, so it needs a new approval." : "",
      cwd !== workspace && command ? `Run it from the workspace's own folder, ${workspace}.` : "",
      "Nothing leaves this computer until the person approves that exact action. If the work needs it, add an action block to your sheet with",
      command ? "this exact command in \"command\"" : `"tool": "${call.tool_name}" and this exact input in "input"`,
      "and one sentence in \"why\", then end your turn. Don't look for another way to do it.",
    ].filter(Boolean).join(" "));
  }
  process.exit(0);
} catch (e) {
  refuse(`Clyde's guard failed, so it refused this call: ${(e as Error).message}`);
}
