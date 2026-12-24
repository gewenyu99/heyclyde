// The real guard, installed in a real git worktree and run the way Claude Code runs it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { approve, isApproved } from "../core/approvals.ts";
import { installScripts, openHome } from "../core/home.ts";
import { guardWorkspace } from "../core/workspace.ts";
import { tempDir } from "./fakes.ts";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..");

function workspace() {
  const dir = realpathSync(tempDir()), repo = join(dir, "repo"), ws = join(dir, "it's a workspace");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  mkdirSync(repo);
  git(repo, "init", "-q");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "."), git(repo, "commit", "-qm", "a"), git(repo, "worktree", "add", "-qb", "quest", ws);
  const home = openHome(join(dir, "desk home"));
  installScripts(plugin, home.app);
  guardWorkspace(home, ws, process.execPath);
  const { command, timeout } = JSON.parse(readFileSync(join(ws, ".claude/settings.local.json"), "utf8")).hooks.PreToolUse[0].hooks[0];
  const call = (tool_name: string, tool_input: object, cwd = ws, more: object = {}) => {
    const r = spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ tool_name, tool_input, cwd, tool_use_id: "t0", ...more }), encoding: "utf8", cwd });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { dir, ws, home, git, command, timeout, call, bash: (run: string, cwd?: string) => call("Bash", { command: run }, cwd) };
}

test("the guard stops a push, lets reading through, and tells the agent what to do", () => {
  const w = workspace();
  assert.equal(w.bash("git status").code, 0);
  const push = w.bash("git push");
  assert.equal(push.code, 2);
  assert.match(push.err, /action block/);
  assert.equal(w.call("mcp__linear__create_issue", { title: "x" }).code, 2);
  assert.equal(w.call("mcp__memory__remember", {}).code, 0);
  assert.equal(w.git(w.ws, "status", "--porcelain"), "", "its files stay out of git");
});

// A question in the chat holds it until the person finds it, and the wall can't show it.
test("the guard sends a question asked in the chat to the sheet", () => {
  const w = workspace(), ask = w.call("AskUserQuestion", { questions: [{ question: "Which color?" }] });
  assert.equal(ask.code, 2);
  assert.match(ask.err, /decision block/);
  assert.equal(w.call("EnterPlanMode", {}).code, 2);
  assert.equal(w.call("ExitPlanMode", {}).code, 0, "a chat that began in plan mode can still leave it");
});

test("an approval lets one exact action through once", () => {
  const w = workspace(), command = "git push -u origin HEAD";
  approve(w.home.approvals, w.ws, command);
  assert.equal(w.bash("git push -u origin HEAD --force").code, 2, "other words");
  assert.equal(w.bash(command, w.dir).code, 2, "another folder");
  assert.equal(isApproved(w.home.approvals, w.ws, command), true);
  const first = w.bash(command);
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(first.out).hookSpecificOutput.permissionDecision, "allow");
  assert.equal(w.bash(command).code, 2, "a second time");
});

test("an approval another hook wasted passes to the next call, and one that ran doesn't", () => {
  const w = workspace(), command = "git push", transcript_path = join(w.dir, "chat.jsonl");
  const result = (id: string, content: string, is_error = true) => JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } }) + "\n";
  const push = (tool_use_id: string) => w.call("Bash", { command }, w.ws, { tool_use_id, transcript_path }).code;
  approve(w.home.approvals, w.ws, command);
  writeFileSync(transcript_path, "");
  assert.equal(push("t1"), 0);
  assert.equal(push("t2"), 2, "t1 has no result yet");
  writeFileSync(transcript_path, result("t1", "PreToolUse:Bash hook error: Recall first."));
  assert.equal(push("t3"), 0);
  assert.equal(push("t4"), 2, "t3 took it over");
  writeFileSync(transcript_path, result("t3", "Exit code 1\nPreToolUse:Bash hook error: not really"));
  assert.equal(push("t5"), 2, "t3 ran and failed");
});

test("an approval ends when the work changes", () => {
  const w = workspace(), command = "npm publish";
  approve(w.home.approvals, w.ws, command);
  writeFileSync(join(w.ws, "a.txt"), "b\n");
  assert.match(w.bash(command).err, /work has changed/);
  approve(w.home.approvals, w.ws, command);
  w.git(w.ws, "commit", "-qam", "b");
  assert.match(w.bash(command).err, /work has changed/);
  assert.equal(w.bash(command).code, 2);
});

test("a tool approval covers its exact input", () => {
  const w = workspace();
  approve(w.home.approvals, w.ws, 'mcp__linear__create_issue {"team":"a","title":"x"}');
  assert.equal(w.call("mcp__linear__create_issue", { title: "y", team: "a" }).code, 2);
  assert.equal(w.call("mcp__linear__create_issue", { title: "x", team: "a" }).code, 0);
});

test("a guard that breaks refuses everything", () => {
  const w = workspace();
  const run = (input: string) => spawnSync("/bin/sh", ["-c", w.command], { input, cwd: w.ws }).status;
  assert.equal(run("not json"), 2);
  assert.equal(run("{}"), 2);
  rmSync(join(w.home.app, "guard/rules.ts"));
  assert.equal(w.bash("git status").code, 2);
  assert.throws(() => guardWorkspace(w.home, w.ws, process.execPath), /guard doesn't work/);
  assert.equal(spawnSync("/bin/sh", ["-c", w.command.replace(process.execPath, "/no/such/binary")], { input: "{}" }).status, 2);
});

// A quest in two repos sends work from both, so a change in either one asks for a new approval.
test("an approval holds for the work in every repo of the quest", () => {
  const w = workspace(), other = join(w.dir, "other"), run = `npm --prefix "${other}" publish`, allow = () => approve(w.home.approvals, w.ws, run, undefined, [other]);
  mkdirSync(other), w.git(other, "init", "-q"), writeFileSync(join(other, "b.txt"), "b\n"), w.git(other, "add", "."), w.git(other, "commit", "-qm", "b");
  assert.equal(w.bash(run).code, 2);
  allow();
  assert.equal(w.bash(run).code, 0);
  allow(), writeFileSync(join(other, "b.txt"), "changed\n");
  const after = w.bash(run);
  assert.equal(after.code, 2);
  assert.match(after.err, /the work has changed/);
});
