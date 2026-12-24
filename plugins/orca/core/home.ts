// The desk's own folder. The pickup check and the guard run outside Orca, where plugin storage can't be read, so what they
// share with the plugin is kept here: launches, the pickup switch, approvals, and a copy of the scripts at a fixed path.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Picked } from "./repos.ts";
import type { Launch } from "./wall.ts";

export type Pickup = {
  /** Orca's automation, when pickup is on. */
  automation?: string;
  /** Why pickup stopped by itself. It stays stopped until the person turns it on again. */
  paused?: string;
  /** Launches Orca refused since the last one it took. */
  refusals: number;
  last?: { at: string; reason: string };
};
/** The bot in Orca: its name and folder, urgent quests it already offered, when it last gave the daily brief, and a hash of the SOUL.md it was given. */
export type Bot = { name?: string; folder?: string; offered: number[]; briefed?: string; soul?: string };
export type State = { pickup: Pickup; launches: Record<string, Launch>; bot?: Bot; repos?: Picked };

export type Home = ReturnType<typeof openHome>;
export const homeDir = () => join(process.env.CLYDE_HOME || join(homedir(), ".clyde"), "orca");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function writeWhole(file: string, text: string, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, file);
}

export function openHome(dir = homeDir()) {
  const file = join(dir, "state.json"), lock = join(dir, "lock");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const read = (): State => {
    if (!existsSync(file)) return { pickup: { refusals: 0 }, launches: {} };
    // A damaged file throws. Reading it as empty would forget which chats were already started.
    return JSON.parse(readFileSync(file, "utf8")) as State;
  };
  /** Reads, changes and writes in one synchronous step, so two processes can only lose a race between them, never half a file. */
  const change = (edit: (s: State) => void): State => {
    const state = read();
    edit(state);
    writeWhole(file, JSON.stringify(state, null, 1));
    return state;
  };
  /** One process starts or settles launches at a time: the plugin and the pickup check both take this. */
  async function locked<T>(work: () => Promise<T>, waitMs = 90_000): Promise<T> {
    const until = Date.now() + waitMs;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      let owner = 0, age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
        owner = Number(readFileSync(join(lock, "pid"), "utf8"));
      } catch { /* Its owner is between the two writes, or just let go. */ }
      if ((owner && !alive(owner)) || (!owner && age > 5_000)) {
        // Renaming first means only one waiter can clear a dead lock.
        const dead = `${lock}.${process.pid}.${Date.now()}`;
        try {
          renameSync(lock, dead);
          rmSync(dead, { recursive: true, force: true });
        } catch { /* Another waiter cleared it. */ }
        continue;
      }
      if (Date.now() > until) throw new Error("Another start is still running. Try again in a minute.");
      await sleep(150);
    }
    try {
      writeFileSync(join(lock, "pid"), String(process.pid));
      return await work();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
  return { dir, app: join(dir, "app"), approvals: join(dir, "approvals"), read, change, locked };
}

/** Copies the scripts to a path that stays the same when Orca updates or moves the plugin. Workspaces and the automation name
 * that path. A guard that starts between the two renames finds nothing, fails, and so refuses that one call. */
export function installScripts(plugin: string, app: string, parts = ["bot", "core", "guard", "SHEET.md", "package.json"]) {
  if (plugin === app) return;
  const fresh = `${app}.${process.pid}`;
  rmSync(fresh, { recursive: true, force: true });
  for (const part of parts) cpSync(join(plugin, part), join(fresh, part), { recursive: true });
  const old = `${app}.old.${process.pid}`;
  mkdirSync(dirname(app), { recursive: true, mode: 0o700 });
  if (existsSync(app)) renameSync(app, old);
  renameSync(fresh, app);
  rmSync(old, { recursive: true, force: true });
}
