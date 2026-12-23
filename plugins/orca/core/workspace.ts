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

/** Asks the guard about two calls it must answer differently, so a chat never starts behind a guard that doesn't work. */
export function tryGuard(command: string, workspace: string) {
  const ask = (run: string) =>
    spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: run }, cwd: workspace }), timeout: 15_000, encoding: "utf8", cwd: workspace });
  const read = ask("git status"), push = ask("git push");
  if (read.status !== 0) throw new Error(`Clyde's guard doesn't work here: ${read.stderr.trim().slice(0, 300) || `exit ${read.status}`}`);
  if (push.status !== 2) throw new Error("Clyde's guard didn't stop a test push, so nothing was started.");
}

/** Turns the guard on for every Claude chat in a folder. `bot` lets Clyde's bot use its own commands. */
export function guardFolder(home: Pick<Home, "app" | "dir">, path: string, runtime = RUNTIME, bot = false): void {
  const folder = realpathSync(path), command = guardCommand(home, folder, runtime, bot);
  const file = join(folder, ".claude/settings.local.json");
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  settings.hooks ??= {};
  const others = (settings.hooks.PreToolUse ?? []).filter((h: object) => !JSON.stringify(h).includes("/guard/guard.ts"));
  settings.hooks.PreToolUse = [...others, { matcher: "*", hooks: [{ type: "command", command, timeout: 600 }] }];
  writeWhole(file, JSON.stringify(settings, null, 2) + "\n");
  tryGuard(command, folder);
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
