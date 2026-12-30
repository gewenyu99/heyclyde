// Tells the person, on the desktop, when a yes given in a chat opened a locked note, and when the title of one went out to a chat to ask them. It
// asks Clyde on this computer's own connection, so it works before they sign in to the Approvals tab, and all it learns is that it happened and
// when. Which note is for the signed-in tab.
//
// It looks every 30 seconds only while the person lets chats ask them. While that is off it looks once when Orca starts, and then not again
// until something says it may be on: the switch on the Approvals tab, that tab being read, a question that came through the bridge, or the word
// Clyde sends along with the wall, which is read every few minutes anyway.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ASKED_FILE, readClydeConfig } from "./mcp-bridge.ts";

export const OPENED_MS = 30_000;
const SEEN = "opened-in-chat", KEEP = 400;
type Told = { id: string; at: string };
export type Opened = { /** Whether chats may ask the person now. */ enabled: boolean; opened: Told[]; /** Titles that went out to a chat. */ shown: Told[] };

/** What was opened from a chat in the last day, and which titles went out to one. */
export function connectOpened(dir = process.env.CLYDE_CONFIG_DIR || join(homedir(), ".config/memory"), web: typeof fetch = fetch): () => Promise<Opened> {
  return async () => {
    const { url, token } = readClydeConfig(dir);
    const r = await web(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "clyde/opened", params: {} }),
    });
    if (!r.ok) throw new Error(`Clyde answered with HTTP ${r.status}.`);
    const got = ((await r.json()) as { result?: { enabled?: unknown; opened?: unknown; shown?: unknown } }).result;
    const list = (l: unknown) => Array.isArray(l) ? l.filter((o): o is Told => typeof o?.id === "string" && typeof o?.at === "string") : [];
    return { enabled: got?.enabled === true, opened: list(got?.opened), shown: list(got?.shown) };
  };
}

type Storage = { get: (key: string) => Promise<unknown>; set: (key: string, value: never) => Promise<unknown> };
/** One look, which gives back whether chats may ask the person, or null when Clyde didn't say. Each opening and each title is told once, also after
 * Orca restarts, and counts as told only once the notice went out. A title whose note was opened by then is one notice, not two. */
export function openedNotices({ read, storage, show }: { read: () => Promise<Opened>; storage: Storage; show: (title: string, body: string) => Promise<void> }): () => Promise<boolean | null> {
  return async () => {
    let now: Opened;
    try {
      now = await read();
    } catch {
      // Not connected, an older server, or no answer.
      return null;
    }
    try {
      const told = ((await storage.get(SEEN)) ?? []) as string[], opened = now.opened.filter((o) => !told.includes(o.id)), titles = now.shown.filter((o) => !told.includes(`title:${o.id}`));
      const only = titles.filter((o) => !now.opened.some((x) => x.id === o.id));
      if (opened.length) await show("Clyde opened locked notes", `${opened.length === 1 ? "A locked note was" : `${opened.length} locked notes were`} opened by a yes in a chat. If that wasn't you, take it back in Clyde's Approvals tab.`);
      if (only.length) await show("A chat asked about locked notes", `The ${only.length === 1 ? "title of a locked note was" : `titles of ${only.length} locked notes were`} shown to a chat to ask you. If you saw no question, look at Opened access in Clyde's Approvals tab.`);
      if (opened.length || titles.length) await storage.set(SEEN, [...told, ...opened.map((o) => o.id), ...titles.map((o) => `title:${o.id}`)].slice(-KEEP) as never);
    } catch {
      // The notice didn't go out. The next look tells it.
    }
    return now.enabled;
  };
}

/** When the bridge last got a question for the person, or 0. A look at a file here, never a call. */
export function askedAt(home: string): number {
  try {
    return statSync(join(home, ASKED_FILE)).mtimeMs;
  } catch {
    return 0;
  }
}

/** Looks for as long as there is something to look for. `say` is told whenever the desk learns whether chats may ask: true starts it, false ends it
 * after a last look, so a yes from just before isn't missed. */
export function openedWatch({ look, every = OPENED_MS, set = (go, ms) => setInterval(go, ms), clear = clearInterval }: {
  look: () => Promise<boolean | null>; every?: number; set?: (go: () => void, ms: number) => ReturnType<typeof setInterval>; clear?: (t: ReturnType<typeof setInterval>) => void;
}): { start: () => Promise<void>; say: (on: boolean) => Promise<void>; running: () => boolean } {
  let timer: ReturnType<typeof setInterval> | null = null, looking: Promise<void> | null = null;
  const stop = () => {
    if (timer) clear(timer);
    timer = null;
  };
  const once = () => looking ??= look().then((on) => {
    // No answer leaves it as it is: a server that is away for a minute doesn't end it.
    if (on === false) stop();
    else if (on && !timer) {
      timer = set(() => void once(), every);
      (timer as { unref?: () => void }).unref?.();
    }
  }).finally(() => void (looking = null));
  return {
    start: once,
    say: async (on) => {
      if (on === Boolean(timer)) return;
      // One that began before this may have read the switch as it was.
      await looking;
      await once();
    },
    running: () => Boolean(timer),
  };
}
