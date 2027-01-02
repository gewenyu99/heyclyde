// The desk's own folder. The pickup check and the guard run outside Orca, where plugin storage can't be read, so what they
// share with the plugin is kept here: launches, the pickup switch, approvals, and a copy of the scripts at a fixed path.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
/** An engineer bot configured through `./desk bots setup`. */
export type ManagedBot = { id: string; name: string; folder: string; repo?: string; soul?: string; agent?: string; model?: string; effort?: string; updatedAt: string };
/** A bot handover or move whose Orca reply was not confirmed yet. Keyed by quest id. */
export type HandoverRecord = { op: "hand" | "move"; quest: number; target: string; targetId?: string; source?: string; sourceId?: string; itemNumber?: number; itemUid?: string; expectedVersion?: number; at: string; error?: string };
export type State = { pickup: Pickup; launches: Record<string, Launch>; bot?: Bot; repos?: Picked; bots?: Record<string, ManagedBot>; handovers?: Record<string, HandoverRecord>;
  /** Bots that were here before the desk looked for new ones, or that it gave their own Clyde connection. By id. */
  clydeSeen?: string[];
  setupDue?: string[] };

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

/** When a process began, or "" when that can't be told. The system hands a dead process's number to the next one, so the number alone doesn't say whose a lock is. */
function bornAt(pid: number): string {
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { TZ: "UTC", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
  } catch {
    return "";
  }
}
let mine: string | undefined;
/** Every wait in a start has a limit, and together they stay well under this. */
const LONGEST_START_MS = 30 * 60_000;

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
    const owned = () => {
      const said = (name: string) => { try { return readFileSync(join(lock, name), "utf8"); } catch { return ""; } };
      return { pid: Number(said("pid")), born: said("born") };
    };
    /** Clears the dead lock this waiter saw. One waiter at a time, and only that very lock: another may have cleared it and taken a new one since. */
    const clear = (seen: string): boolean => {
      const turn = `${lock}.clear`;
      try {
        mkdirSync(turn);
      } catch {
        // Nothing waits while it has its turn, so an old one belongs to a process that died in it.
        try { if (Date.now() - statSync(turn).mtimeMs > 10_000) rmdirSync(turn); } catch { /* It's over. */ }
        return false;
      }
      try {
        const now = owned();
        if (`${now.pid} ${now.born}` !== seen || (!now.pid && Date.now() - statSync(lock).mtimeMs <= 5_000)) return true;
        rmSync(lock, { recursive: true, force: true });
      } catch { /* Its owner let go meanwhile. */ } finally {
        rmdirSync(turn);
      }
      return true;
    };
    let running = "";
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      let age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch { /* Its owner just let go. */ }
      const owner = owned(), id = `${owner.pid} ${owner.born}`;
      let dead = owner.pid ? !alive(owner.pid) : age > 5_000;
      if (!dead && owner.pid && age > 5_000 && running !== id) {
        const born = bornAt(owner.pid);
        // A lock an older desk left has no birth date, so only its age can tell.
        dead = owner.born ? Boolean(born) && born !== owner.born : age > LONGEST_START_MS;
        if (!dead && owner.born) running = id;
      }
      if (dead && clear(id)) continue;
      if (Date.now() > until) throw new Error("Another start is still running. Try again in a minute.");
      await sleep(150);
    }
    try {
      // The birth date goes first, so a lock with a number and no date is always an older desk's.
      writeFileSync(join(lock, "born"), mine ||= bornAt(process.pid));
      writeFileSync(join(lock, "pid"), String(process.pid));
      return await work();
    } finally {
      if (owned().pid === process.pid) rmSync(lock, { recursive: true, force: true });
    }
  }
  return { dir, app: join(dir, "app"), approvals: join(dir, "approvals"), read, change, locked };
}

/** Copies the scripts to a path that stays the same when Orca updates or moves the plugin. Workspaces and the automation name
 * that path. A guard that starts between the two renames finds nothing, fails, and so refuses that one call. */
export function installScripts(plugin: string, app: string, parts = ["bot", "core", "guard", "SHEET.md", "orca-plugin.json", "package.json"]) {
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
