// The Bots view beside the wall: every bot's agent/model, live chats vs quest claims, open items by state,
// what waits on the owner, oldest item not started, overload suggestions, Clyde connection, and explicit per-bot read errors.
import type { BotSummary, BotsData } from "../core/bots.ts";
import { h } from "./dom.ts";

function formatMinutes(minutes: number | null): string {
  if (minutes === null) return "";
  if (minutes < 60) return `${minutes}m`;
  const hrs = Math.floor(minutes / 60), mins = minutes % 60;
  return mins ? `${hrs}h ${mins}m` : `${hrs}h`;
}

export function botsNews(data: BotsData | null, error: string): { lead: string; rest: string } {
  if (!data) return { lead: error ? "I can't read Orca's bots." : "Reading Orca's bots.", rest: error || "" };
  const total = data.bots.length;
  const waitingBots = data.bots.filter((b) => (b.needsYou?.length ?? 0) > 0).length;
  const overloaded = data.bots.filter((b) => Boolean(b.overload)).length;
  const noClyde = data.bots.filter((b) => b.clydeAccess.state !== "ready").length;
  const liveCount = data.bots.reduce((sum, b) => sum + (b.liveChats?.length ?? 0), 0);
  const readIssues = data.bots.filter((b) => Object.keys(b.errors).length > 0).length;
  const n = (count: number, one: string, more: string) => (count ? `${count} ${count === 1 ? one : more}` : "");
  const parts = [
    n(waitingBots, "bot waits on you", "bots wait on you"),
    n(overloaded, "bot looks overloaded", "bots look overloaded"),
    n(noClyde, "bot needs Clyde setup", "bots need Clyde setup"),
    n(readIssues, "bot had read errors", "bots had read errors"),
    `${total} ${total === 1 ? "bot" : "bots"}, ${liveCount} live ${liveCount === 1 ? "chat" : "chats"}`,
  ].filter(Boolean);
  const [lead, ...rest] = parts;
  return { lead: `${lead}.`, rest: rest.map((s) => `${s}.`).join(" ") };
}

function clydeStamp(b: BotSummary): HTMLElement | null {
  const st = b.clydeAccess.state;
  if (st === "ready") return null;
  if (st === "missing") return h("i", { class: "stamp bad", style: "font-style:normal" }, "NO CLYDE");
  if (st === "needs-signin") return h("i", { class: "stamp bad", style: "font-style:normal" }, "SIGN IN CLYDE");
  if (st === "problem") return h("i", { class: "stamp bad", style: "font-style:normal" }, "CLYDE ERROR");
  return h("i", { class: "stamp dim", style: "font-style:normal" }, "CLYDE UNCHECKED");
}

/** Where a press on the Bots page goes: a chat, a bot's Home (its items stand beside it), or a quest's note on the wall. */
export type BotsGo = { chat: (bot: string, chatId: string) => void; home: (bot: string) => void; quest: (id: number) => void };

function botCard(b: BotSummary, go: BotsGo): HTMLElement {
  const spec = [b.agent, b.model, b.effort ? `(${b.effort})` : ""].filter(Boolean).join(" · ");
  const stamps = [
    b.paused ? h("i", { class: "stamp dim", style: "font-style:normal" }, "PAUSED") : null,
    b.overload ? h("i", { class: "stamp bad", style: "font-style:normal" }, "OVERLOADED") : null,
    clydeStamp(b),
  ].filter(Boolean) as HTMLElement[];

  const chatsSec = h("div", { class: "bot-sec" },
    h("h3", null, "Live chats"),
    b.errors.chats
      ? h("p", { class: "bot-err" }, `Chats couldn't be read: ${b.errors.chats}`)
      : b.liveChats?.length
        ? h("ul", { class: "bot-list" }, ...b.liveChats.map((c) =>
            h("li", { class: "bot-chat" },
              h("div", { class: "bot-chat-main" },
                h("i", { class: "stamp ok", style: "font-style:normal" }, "LIVE"),
                h("b", null, c.on),
                c.boardMismatch
                  ? h("span", { class: "bot-note" }, c.boardMismatch)
                  : c.questId
                    ? h("span", { class: "bot-note" }, `#${c.questId}${c.boardState ? ` · ${c.boardState}` : ""}`)
                    : null),
              h("button", { class: "link", "data-open-chat": c.id, onclick: () => go.chat(b.name, c.id) }, "Open chat"))))
        : h("p", { class: "bot-empty" }, `No live chats${b.idleChatCount ? ` (${b.idleChatCount} open idle)` : ""}.`));

  const itemsSec = h("div", { class: "bot-sec" },
    h("h3", null, "Open items"),
    b.errors.items
      ? h("p", { class: "bot-err" }, `Items couldn't be read: ${b.errors.items}`)
      : b.counts
        ? h("div", { class: "bot-items-body" },
            h("div", { class: "bot-counts" },
              h("span", { class: `bot-pill${b.counts.needs_you ? " you" : ""}` }, `${b.counts.needs_you} needs you`),
              h("span", { class: "bot-pill" }, `${b.counts.in_progress} in progress`),
              h("span", { class: "bot-pill" }, `${b.counts.waiting} waiting`),
              h("span", { class: `bot-pill${b.overload ? " warn" : ""}` }, `${b.counts.planned} not started`),
              b.counts.other ? h("span", { class: "bot-pill" }, `${b.counts.other} other`) : null),
            h("p", { class: "bot-oldest" },
              h("strong", null, "Oldest not started: "),
              b.oldestNotStarted
                ? `#${b.oldestNotStarted.number} ${b.oldestNotStarted.title} (${formatMinutes(b.oldestNotStarted.ageMinutes)})`
                : "None."))
        : h("p", { class: "bot-err" }, "Items couldn't be read."));

  const waitsSec = b.needsYou?.length
    ? h("div", { class: "s bot-waits" },
        h("h3", null, "Waits on you"),
        h("ul", { class: "bot-wait-list" }, ...b.needsYou.map((w) =>
          h("li", null,
            h("button", { class: "bot-go", "data-open-item": String(w.number), title: `Open ${b.name}'s Home to answer`, onclick: () => go.home(b.name) },
              h("b", null, `#${w.number} ${w.title}`, w.ageMinutes !== null ? h("span", { class: "bot-age" }, ` · ${formatMinutes(w.ageMinutes)}`) : null),
              h("span", { class: "bot-gist" }, w.gist),
              h("span", { class: "bot-answer" }, "Answer it"))))))
    : null;

  const claimedSec = b.claimedNoLiveChat.length
    ? h("div", { class: "bot-sec" },
        h("h3", null, "Claimed on board, no live chat"),
        h("ul", { class: "bot-list" }, ...b.claimedNoLiveChat.map((q) =>
          h("li", { class: "bot-claim" }, h("button", { class: "bot-go", "data-open-quest": String(q.id), title: "Show it on the wall", onclick: () => go.quest(q.id) }, `#${q.id} ${q.title}`)))))
    : null;

  return h("article", { class: `bot-card${b.overload ? " overloaded" : ""}`, "data-bot": b.name },
    h("div", { class: "bot-head" },
      h("div", { class: "bot-title" }, h("h2", null, h("button", { class: "bot-go", "data-open-home": b.name, title: `Open ${b.name}'s Home`, onclick: () => go.home(b.name) }, b.name)), h("div", { class: "bot-meta" }, spec)),
      stamps.length ? h("div", { class: "bot-stamps" }, ...stamps) : null),
    b.overload
      ? h("p", { class: "bot-alert overload" }, h("strong", null, `Overloaded: ${b.overload.reason}. `), "Clyde can move some of its work if you ask.")
      : null,
    b.clydeAccess.state !== "ready"
      ? h("p", { class: "bot-alert clyde" }, b.clydeAccess.detail)
      : null,
    waitsSec,
    chatsSec,
    itemsSec,
    claimedSec);
}

export function drawBots(
  container: HTMLElement,
  data: BotsData | null,
  error: string,
  go: BotsGo,
): void {
  if (!data) {
    container.replaceChildren(h("p", { class: "bot-empty" }, error ? `Orca's bots couldn't be read. ${error}` : "Reading Orca's bots…"));
    return;
  }
  const notices: HTMLElement[] = [];
  if (data.boardError) notices.push(h("p", { class: "bot-err" }, `Clyde board couldn't be read: ${data.boardError}`));
  if (data.agentsWarning) notices.push(h("p", { class: "bot-err" }, data.agentsWarning));
  if (!data.bots.length) {
    container.replaceChildren(...notices, h("p", { class: "bot-empty" }, "No bots in Orca yet."));
    return;
  }
  // The ones that wait on the person stand first. The rest keep Orca's order.
  const waits = (b: BotSummary) => Number(Boolean(b.needsYou?.length)), first = [...data.bots].sort((a, b) => waits(b) - waits(a));
  container.replaceChildren(
    ...notices,
    h("div", { class: "bot-grid" }, ...first.map((b) => botCard(b, go))),
  );
}
