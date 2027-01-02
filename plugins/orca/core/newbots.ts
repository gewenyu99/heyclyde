// Gives each bot the person makes in Orca its own Clyde connection. Orca tells a plugin nothing when a bot is made, and setup only
// runs for the bots someone sets up by hand, so the worker looks at the bots folder itself.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Orca, RUNTIME } from "./cli.ts";
import type { Home } from "./home.ts";
import { connectBotClyde, hasLocalClydeConfig } from "./mcp-bridge.ts";

const FIRST_RETRY_MS = 30_000, LONGEST_RETRY_MS = 60 * 60_000;

type Found = { id: string; name: string };

/** The bots on this computer, or null when the folder can't be read: that must never count as "there are none". */
function botsIn(root: string): Found[] | null {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  return entries.flatMap((entry) => {
    try {
      if (!lstatSync(join(root, entry)).isDirectory()) return [];
      const { id, name } = JSON.parse(readFileSync(join(root, entry, "bot.json"), "utf8")) as Partial<Found>;
      return typeof id === "string" && id.trim() && typeof name === "string" && name.trim() ? [{ id: id.trim(), name: name.trim() }] : [];
    } catch {
      // Not a bot, or one Orca is still writing. The next look sees it.
      return [];
    }
  });
}

/**
 * One look for new bots. The first look ever only notes who is already here: those bots stay as their owner has them. After that,
 * a bot is connected once and noted, so a connection the owner takes away later stays away. A failure is tried again, ever more slowly.
 */
export function newBots({ orca, home, root = join(homedir(), ".orca/bots"), runtime = RUNTIME, now = Date.now, log = console.error }:
  { orca: Orca; home: Home; root?: string; runtime?: string; now?: () => number; log?: (...words: unknown[]) => void }): () => Promise<void> {
  const failed = new Map<string, { times: number; next: number }>();
  const setupDue = (id: string) => home.change((s) => void (s.setupDue = [...new Set([...(s.setupDue ?? []), id])]));
  const note = (ids: string[]) => home.change((s) => void (s.clydeSeen = [...new Set([...(s.clydeSeen ?? []), ...ids])]));
  let looking = false;

  async function look() {
    const bots = botsIn(root);
    if (!bots) return;
    const seen = home.read().clydeSeen;
    if (!seen) return void note(bots.map((b) => b.id));
    const fresh = bots.filter((b) => !seen.includes(b.id));
    // Without Clyde on this computer there's nothing to connect to yet. The bot stays new until there is.
    if (!fresh.length || !hasLocalClydeConfig()) return;
    for (const bot of fresh) {
      const before = failed.get(bot.id);
      if (before && now() < before.next) continue;
      try {
        // Orca's commands go by name, so with two of a name the wrong bot could get this one's connection.
        if (bots.some((b) => b.id !== bot.id && b.name.toLowerCase() === bot.name.toLowerCase())) throw new Error("another bot has the same name");
        await connectBotClyde(orca, home, bot.name, runtime, root);
        note([bot.id]);
        setupDue(bot.id);
        failed.delete(bot.id);
      } catch (e) {
        const times = (before?.times ?? 0) + 1;
        failed.set(bot.id, { times, next: now() + Math.min(FIRST_RETRY_MS * 2 ** (times - 1), LONGEST_RETRY_MS) });
        log(`${bot.name} has no Clyde connection of its own yet:`, e);
      }
    }
  }

  return async () => {
    if (looking) return;
    looking = true;
    try {
      await look();
    } catch (e) {
      log("new bots:", e);
    } finally {
      looking = false;
    }
  };
}
