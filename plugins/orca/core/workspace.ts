// Puts the guard into a new workspace, before any chat starts there.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { RUNTIME } from "./cli.ts";
import { type Home, writeWhole } from "./home.ts";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Claude Code only counts exit 2 as a refusal, so anything else that goes wrong is turned into one. */
export const guardCommand = (home: Pick<Home, "app" | "dir">, workspace: string, runtime = RUNTIME, bot = false) =>
  `ELECTRON_RUN_AS_NODE=1 ${[runtime, join(home.app, "guard/guard.ts"), workspace, home.dir, ...(bot ? ["bot"] : [])].map(quote).join(" ")} || exit 2`;

/** PostToolUse / PostToolUseFailure concise-output hook command for Clyde's bot (fails open, never blocks). */
export const conciseCommand = (home: Pick<Home, "app" | "dir">, workspace: string, event: "PostToolUse" | "PostToolUseFailure", runtime = RUNTIME) =>
  `ELECTRON_RUN_AS_NODE=1 ${[runtime, join(home.app, "guard/concise.ts"), workspace, home.dir, event].map(quote).join(" ")}`;

/** Asks the guard about two calls it must answer differently, so a chat never starts behind a guard that doesn't work. */
export function tryGuard(command: string, workspace: string) {
  const ask = (run: string) =>
    spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: run }, cwd: workspace }), timeout: 15_000, encoding: "utf8", cwd: workspace });
  const read = ask("git status"), push = ask("git push");
  if (read.status !== 0) throw new Error(`Clyde's guard doesn't work here: ${read.stderr.trim().slice(0, 300) || `exit ${read.status}`}`);
  if (push.status !== 2) throw new Error("Clyde's guard didn't stop a test push, so nothing was started.");
}

/** Verifies the concise PostToolUse hook runs cleanly on a small Bash passthrough payload. */
export function tryConcise(command: string, workspace: string) {
  const probe = spawnSync("/bin/sh", ["-c", command], {
    input: JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo ok" },
      tool_response: { stdout: "ok\n", stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
    }),
    timeout: 15_000,
    encoding: "utf8",
    cwd: workspace,
  });
  if (probe.status !== 0) throw new Error(`Clyde's concise hook doesn't work here: ${probe.stderr.trim().slice(0, 300) || `exit ${probe.status}`}`);
}

/** True when Clyde's bot already has exact current PreToolUse, PostToolUse, and PostToolUseFailure commands configured. */
export function botHooksUpToDate(home: Pick<Home, "app" | "dir">, path: string, runtime = RUNTIME): boolean {
  try {
    const folder = realpathSync(path);
    const file = join(folder, ".claude/settings.local.json");
    if (!existsSync(file)) return false;
    const settings = JSON.parse(readFileSync(file, "utf8"));
    const hooks = settings?.hooks;
    if (!hooks || typeof hooks !== "object") return false;
    const hasCmd = (list: unknown, matcher: string, cmd: string) =>
      Array.isArray(list) && list.some((entry: any) => entry?.matcher === matcher && Array.isArray(entry?.hooks) && entry.hooks.some((h: any) => h?.command === cmd));
    return hasCmd(hooks.PreToolUse, "*", guardCommand(home, folder, runtime, true))
      && hasCmd(hooks.PostToolUse, "Bash|mcp__.*", conciseCommand(home, folder, "PostToolUse", runtime))
      && hasCmd(hooks.PostToolUseFailure, "Bash|mcp__.*", conciseCommand(home, folder, "PostToolUseFailure", runtime));
  } catch {
    return false;
  }
}

/** Turns the guard on for every Claude chat in a folder. `bot` lets Clyde's bot use its own commands and enables concise tool output. */
export function guardFolder(home: Pick<Home, "app" | "dir">, path: string, runtime = RUNTIME, bot = false): void {
  const folder = realpathSync(path), command = guardCommand(home, folder, runtime, bot);
  const file = join(folder, ".claude/settings.local.json");
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  settings.hooks ??= {};
  const others = (settings.hooks.PreToolUse ?? []).filter((h: object) => !JSON.stringify(h).includes("/guard/guard.ts"));
  settings.hooks.PreToolUse = [...others, { matcher: "*", hooks: [{ type: "command", command, timeout: 600 }] }];
  const postCommand = bot ? conciseCommand(home, folder, "PostToolUse", runtime) : "";
  const postFailCommand = bot ? conciseCommand(home, folder, "PostToolUseFailure", runtime) : "";
  const stripConcise = (list?: object[]) => (list ?? []).filter((h) => !JSON.stringify(h).includes("/guard/concise.ts"));
  if (bot) {
    settings.hooks.PostToolUse = [...stripConcise(settings.hooks.PostToolUse), { matcher: "Bash|mcp__.*", hooks: [{ type: "command", command: postCommand, timeout: 15 }] }];
    settings.hooks.PostToolUseFailure = [...stripConcise(settings.hooks.PostToolUseFailure), { matcher: "Bash|mcp__.*", hooks: [{ type: "command", command: postFailCommand, timeout: 15 }] }];
  } else {
    if (settings.hooks.PostToolUse) {
      const kept = stripConcise(settings.hooks.PostToolUse);
      if (kept.length) settings.hooks.PostToolUse = kept;
      else delete settings.hooks.PostToolUse;
    }
    if (settings.hooks.PostToolUseFailure) {
      const kept = stripConcise(settings.hooks.PostToolUseFailure);
      if (kept.length) settings.hooks.PostToolUseFailure = kept;
      else delete settings.hooks.PostToolUseFailure;
    }
  }
  // Verify the guard and concise hooks BEFORE writing settings.local.json so a broken runtime never overwrites good hooks.
  tryGuard(command, folder);
  if (bot) tryConcise(postCommand, folder);
  writeWhole(file, JSON.stringify(settings, null, 2) + "\n");
}

export function guardWorkspace(home: Pick<Home, "app" | "dir">, path: string, runtime = RUNTIME): void {
  const workspace = realpathSync(path);
  // The desk's own files must never end up in a commit, and git must not count them as the agent's work.
  const exclude = resolve(workspace, execFileSync("git", ["-C", workspace, "rev-parse", "--git-path", "info/exclude"], { encoding: "utf8" }).trim());
  const lines = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  const missing = [".clyde/", ".claude/settings.local.json"].filter((l) => !lines.split("\n").includes(l));
  if (missing.length) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${lines && !lines.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
  }
  mkdirSync(join(workspace, ".clyde"), { recursive: true });
  guardFolder(home, workspace, runtime);
}
