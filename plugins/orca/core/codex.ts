// Clyde's guard in Codex. Orca starts a Codex chat like any other. Codex only runs hooks the person trusted, and it knows them by the
// file they're in, so one hook in the person's own Codex settings covers every workspace the desk starts, and does nothing elsewhere.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RUNTIME } from "./cli.ts";
import { type Home, writeWhole } from "./home.ts";
import { tryGuard } from "./workspace.ts";

type Desk = Pick<Home, "app" | "dir">;
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
/** Named so that Clyde's own installer, which clears away its old hooks by name, leaves it alone. */
const script = (home: Desk) => join(home.dir, "codex-guard"), folders = (home: Desk) => join(home.dir, "codex-folders");
/** Codex trusts these exact words, so a change here asks the person again. The script they run may change freely. */
const command = (home: Desk) => `[ ! -f ${quote(script(home))} ] || /bin/sh ${quote(script(home))}`;

const UNTRUSTED = "Codex doesn't trust Clyde's guard yet, so nothing stops its chats from pushing. In a terminal run codex, and when it says hooks need review, pick Review hooks and trust \"Clyde's guard\". You only do this once";

/** Puts the hook into the person's Codex settings, after whatever is there. */
export function installHook(home: Desk, dir = codexHome()): void {
  const link = join(dir, "hooks.json"), file = existsSync(link) ? realpathSync(link) : link;
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const groups = ((settings.hooks ??= {}).PreToolUse ??= []);
  if (JSON.stringify(groups).includes(JSON.stringify(command(home)).slice(1, -1))) return;
  // Last, because Codex counts positions, and moving another hook would undo the trust it has.
  groups.push({ hooks: [{ type: "command", command: command(home), timeout: 600, statusMessage: "Clyde's guard" }] });
  writeWhole(file, JSON.stringify(settings, null, 2) + "\n");
}

/** Guards every Codex chat in this folder, and asks the guard about a push before any chat starts. */
export function guardCodex(home: Desk, path: string, runtime = RUNTIME): void {
  const folder = realpathSync(path), list = folders(home);
  const known = (existsSync(list) ? readFileSync(list, "utf8").split("\n") : []).filter((f) => f && f !== folder && existsSync(f));
  writeWhole(list, [...known, folder, ""].join("\n"));
  // Codex names the folder a command runs in, which the agent picks. The hook itself always runs in the chat's own folder.
  writeWhole(script(home), `#!/bin/sh
# Codex runs this before every tool call of every chat. Only the folders Clyde started a chat in go on to the guard.
# The call is on stdin, so the list is read from elsewhere.
here=$(pwd -P)
while IFS= read -r folder <&3; do
  case "$here/" in "$folder"/*)
    ELECTRON_RUN_AS_NODE=1 ${[runtime, join(home.app, "guard/guard.ts")].map(quote).join(" ")} "$folder" ${quote(home.dir)} codex || exit 2
    exit 0 ;;
  esac
done 3< ${quote(list)}
exit 0
`, 0o700);
  tryGuard(command(home), folder);
}

/** What Codex says about its hooks. The pickup check runs with an almost empty PATH, so the person's own shell finds Codex. */
export function askCodex(folder: string, shell = process.env.SHELL || "/bin/zsh"): Promise<{ command?: string; enabled: boolean; trustStatus: string }[]> {
  return new Promise((resolve, reject) => {
    const codex = spawn(shell, ["-lc", "exec codex app-server"], { cwd: folder, stdio: ["pipe", "pipe", "ignore"] });
    const end = (done: () => void) => (clearTimeout(timer), codex.kill(), done());
    const timer = setTimeout(() => end(() => reject(new Error("Codex didn't answer in 20 seconds"))), 20_000);
    const say = (message: object) => codex.stdin.write(JSON.stringify(message) + "\n");
    let text = "";
    codex.on("error", (e) => end(() => reject(e)));
    codex.on("exit", () => end(() => reject(new Error("Codex isn't on this computer, or it didn't start"))));
    codex.stdin.on("error", () => { /* The exit says why. */ });
    codex.stdout.setEncoding("utf8").on("data", (part: string) => {
      const lines = (text += part).split("\n");
      text = lines.pop()!;
      for (const line of lines) {
        const { id, result, error } = JSON.parse(line);
        if (id === 1) say({ method: "initialized" }), say({ id: 2, method: "hooks/list", params: { cwds: [folder] } });
        if (id === 2) end(() => (error ? reject(new Error(error.message)) : resolve(result.data[0]?.hooks ?? [])));
      }
    });
    say({ id: 1, method: "initialize", params: { clientInfo: { name: "clyde-orca", version: "1" }, capabilities: null } });
  });
}

/** Why Codex's chats run without the guard here, or null when they have it. Installs the hook, and never trusts it for the person. */
export async function codexNeeds(home: Desk, ask = askCodex, dir = codexHome()): Promise<string | null> {
  try {
    installHook(home, dir);
    const mine = (await ask(home.dir)).find((h) => h.command === command(home));
    return mine?.enabled && /^(trusted|managed)$/.test(mine.trustStatus) ? null : UNTRUSTED;
  } catch (e) {
    return `Codex can't be asked about Clyde's guard: ${(e as Error).message}`;
  }
}
