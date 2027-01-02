// Bot wrangling for Clyde: read every bot's live chats, open items and Clyde reachability, notice overload by one written rule,
// set up an existing engineer bot safely, and hand or move quests with exhaustive dedup, live-chat/claim guards, and pending receipts.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type Orca, type Reply, RUNTIME } from "./cli.ts";
import type { Clyde } from "./clyde.ts";
import { type HandoverRecord, type Home, type ManagedBot, writeWhole } from "./home.ts";
import { ANSWER_FLAGS, ensureOwnToken, OPTIONAL_ANSWER_FLAGS, parseAnswers, questionsFor, registerOwn, type SetupAnswers } from "./bot-token.ts";
import { clydeConfigDir, connectBotClyde, detectBotSlot, hasLocalClydeConfig, readClydeConfig } from "./mcp-bridge.ts";
import { readBoard, readChats } from "./start.ts";
import { launchOf, type Quest, repoIn, stampOf } from "./wall.ts";

/** One written rule for when a bot looks overloaded. Easy to change; suggests only, never starts or creates anything. */
export const OVERLOAD_RULE = {
  /** Mark overloaded when at least this many open items have not started (`planned`). */
  notStartedCount: 3,
  /** Or when the oldest not-started (`planned`) item has waited at least this many minutes. */
  notStartedMinutes: 30,
} as const;

const MAX_ITEM_PAGES = 50;
const CLYDE_MCP_URL = "https://heyclyde.me/mcp";
const ENGINEER_ICONS = ["engineer-yellow.png", "engineer-green.png", "engineer-red.png"] as const;
const CLOSED_DONE = new Set(["done", "completed"]);
const CLOSED_CANCELED = new Set(["canceled", "cancelled"]);
const TERMINAL_DISPATCH = new Set(["completed", "done", "failed", "canceled", "cancelled", "stopped", "error"]);
const SURE_REFUSAL_CODES = new Set(["enoent", "invalid_argument", "invalid_args", "not_found", "version_conflict", "conflict", "forbidden", "unauthorized", "permission_denied", "precondition_failed"]);

export type BotItemCounts = { needs_you: number; in_progress: number; waiting: number; planned: number; other: number };
export type BotWaitItem = { number: number; title: string; gist: string; ageMinutes: number | null };
export type OldestNotStarted = { number: number; title: string; createdAt: number; ageMinutes: number };
export type BotChatSummary = {
  id: string;
  title: string;
  home: boolean;
  state: string;
  on: string;
  questId: number | null;
  boardState: string | null;
  boardMismatch: string | null;
};
export type ClydeAccess = { state: "ready" | "missing" | "needs-signin" | "problem" | "unknown"; via?: "own" | "inherited"; tool?: string; detail: string };
export type OverloadNotice = { reason: string; suggestion: string };
export type BotClaimedSummary = { id: number; title: string; state: string };
export type BotSummary = {
  id: string;
  name: string;
  agent: string;
  model: string | null;
  effort: string | null;
  paused: boolean;
  clydeAccess: ClydeAccess;
  liveChats: BotChatSummary[] | null;
  idleChatCount: number | null;
  counts: BotItemCounts | null;
  needsYou: BotWaitItem[] | null;
  oldestNotStarted: OldestNotStarted | null;
  overload: OverloadNotice | null;
  claimedNoLiveChat: BotClaimedSummary[];
  errors: { chats?: string; items?: string; tools?: string };
};
export type BotsData = {
  readAt: string;
  rule: { notStartedCount: number; notStartedMinutes: number };
  bots: BotSummary[];
  boardError?: string;
  agentsWarning?: string;
  setupDue?: string[];
};

type RawBot = { id: string; name: string; agent: string; paused?: boolean; model?: string; effort?: string };
type RawChat = { id: string; title?: string | null; home?: boolean; closed?: boolean; lastAsked?: string | null; lastSaid?: string | null; lastActivityAt?: number; lastTurn?: { state?: string; at?: number } };
export type RawBotItem = {
  uid?: string;
  number: number;
  owner?: { botId?: string; name?: string };
  assignee?: { kind?: string; botId?: string; name?: string };
  title: string;
  description?: string | null;
  doneMeans?: string | null;
  status: string;
  chat?: { id?: string; kind?: string; title?: string | null; gone?: boolean } | null;
  question?: { gist?: string | null; text?: string | null; asked?: { at?: number } | null; decisions?: { question?: string }[] } | null;
  wait?: { text?: string | null; at?: number } | null;
  links?: { kind?: string; ref?: string; state?: string | null; title?: string | null }[];
  version?: number;
  createdAt?: number | string | null;
  updatedAt?: number | string | null;
};
type RawAgent = { orcaSessionId: string; kind?: string; agent?: string; state: string; worktreeId?: string; workspace?: string; title?: string | null; lastAssistantMessage?: string | null };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const oneLine = (s: unknown, max = 140) => {
  const clean = String(s ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
const ownerToolsStep = (botName: string) =>
  `Open ${botName} → Bot settings → Tools and add Clyde (${CLYDE_MCP_URL}) and sign in, or turn on Your MCP servers.`;

/** Extracts Clyde quest numbers strictly without matching GitHub repo#N, issue #N, PR #N, pull request #N, or hex colors. */
export function questRefs(text: string): number[] {
  if (!text) return [];
  const found = new Set<number>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) found.add(n);
  };
  // Leading "#42" or "[#42]" at the start of a title.
  const lead = /^\s*\[?#(\d+)(?!\w)/.exec(text);
  if (lead) add(lead[1]);
  // Explicit "Clyde #42", "Clyde: #42", "Clyde quest #42", or standalone word "quest #42".
  for (const m of text.matchAll(/(?:^|[\s([•·-])(?:clyde(?::|\s+quest)?|\bquest)\s*#(\d+)(?!\w)/gi)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 16), m.index ?? 0);
    if (/\b(?:pull\s+re|issues?|pr|pull|mr)\s*$/i.test(before)) continue;
    add(m[1]);
  }
  return [...found];
}

/** Matches an item to Clyde quest #id using its title and line 1 `Clyde quest #N` of description, tracking explicit refs per id. */
export function itemQuestIds(item: Pick<RawBotItem, "title" | "description">): { ids: number[]; explicit: boolean; explicitIds: number[] } {
  const title = String(item.title ?? "");
  const ids = new Set<number>();
  const explicitIds = new Set<number>();
  const add = (raw: string | undefined, isExplicit: boolean) => {
    if (!raw) return;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n <= 0) return;
    ids.add(n);
    if (isExplicit) explicitIds.add(n);
  };
  const lead = /^\s*\[?#(\d+)(?!\w)/.exec(title);
  if (lead) add(lead[1], false);
  for (const m of title.matchAll(/(?:^|[\s([•·-])(?:clyde(?::|\s+quest)?|\bquest)\s*#(\d+)(?!\w)/gi)) {
    const before = title.slice(Math.max(0, (m.index ?? 0) - 16), m.index ?? 0);
    if (/\b(?:pull\s+re|issues?|pr|pull|mr)\s*$/i.test(before)) continue;
    add(m[1], true);
  }
  const firstLine = String(item.description ?? "").split(/\r?\n/, 1)[0] ?? "";
  const header = /^\s*clyde\s+quest\s+#(\d+)(?!\w)/i.exec(firstLine);
  if (header) add(header[1], true);
  return { ids: [...ids], explicit: explicitIds.size > 0, explicitIds: [...explicitIds] };
}

function reposMentioned(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b([a-z\d][a-z\d-]*\/[a-z\d._-]+)\b/gi)) {
    const r = repoIn(m[1]);
    if (r) out.add(r);
  }
  return [...out];
}

function epochMs(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === "string" && v.trim()) {
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function minutesSince(ts: number | null, nowMs: number): number | null {
  if (ts === null || !Number.isFinite(ts)) return null;
  return Math.max(0, Math.floor((nowMs - ts) / 60_000));
}

function looksLikeClydeTool(tool: { name?: string; detail?: string; url?: string; endpoint?: string; command?: string }): boolean {
  const target = [tool.detail, tool.url, tool.endpoint, tool.command].find((v) => typeof v === "string" && v.trim().length > 0)?.trim() ?? "";
  const urls = target.match(/https?:\/\/[^\s'"()<>]+/gi) ?? [];
  if (urls.length) {
    return urls.some((u) => {
      try {
        const parsed = new URL(u);
        return parsed.protocol === "https:" && (parsed.hostname === "heyclyde.me" || parsed.hostname === "www.heyclyde.me") && /^\/mcp(?:\/|$)/i.test(parsed.pathname);
      } catch {
        return false;
      }
    });
  }
  const name = String(tool.name ?? "");
  return /(^|[_:-])clyde($|[_:-])|^memory$/i.test(name);
}

/** Checks whether a bot can reach Clyde MCP from `orca bot tools --bot <name> --json`. */
export function checkClydeAccess(reply: Reply, botName: string, botAgent: string): ClydeAccess {
  if (!reply.ok || !reply.result || typeof reply.result !== "object") {
    return { state: "unknown", detail: `Couldn't check whether ${botName} can reach Clyde: ${reply.ok ? "empty reply" : reply.error}` };
  }
  const r = reply.result as {
    agent?: string;
    own?: { id?: string; name?: string; detail?: string; url?: string; endpoint?: string; command?: string; enabled?: boolean; disabled?: boolean; signIn?: { state?: string } }[];
    inherited?: { id?: string; name?: string; detail?: string; url?: string; endpoint?: string; command?: string; enabled?: boolean; disabled?: boolean; signIn?: { state?: string } }[];
    hostMcpServers?: boolean;
    problems?: Record<string, unknown>;
  };
  const agent = (r.agent || botAgent || "").toLowerCase();
  const problems = r.problems && typeof r.problems === "object" ? r.problems : {};
  const problemOf = (t: { id?: string; name?: string }): string | null => {
    for (const key of [t.name, t.id].filter((k): k is string => Boolean(k))) {
      const p = problems[key];
      if (p) return typeof p === "string" ? p : JSON.stringify(p);
    }
    return null;
  };
  const step = ownerToolsStep(botName);
  let fallback: ClydeAccess | null = null;
  const noteIssue = (issue: ClydeAccess) => {
    const rank = { "needs-signin": 2, problem: 1, missing: 0, ready: 3, unknown: 0 };
    if (!fallback || rank[issue.state] > rank[fallback.state]) fallback = issue;
  };

  for (const t of Array.isArray(r.own) ? r.own : []) {
    if (!looksLikeClydeTool(t)) continue;
    if (t.enabled === false || t.disabled === true) continue;
    const prob = problemOf(t);
    if (prob) {
      noteIssue({ state: "problem", via: "own", ...(t.name ? { tool: t.name } : {}), detail: `${botName}'s Clyde tool (${t.name ?? "clyde"}) has a problem: ${prob}. ${step}` });
      continue;
    }
    if (t.signIn && t.signIn.state && t.signIn.state !== "signed-in") {
      noteIssue({ state: "needs-signin", via: "own", ...(t.name ? { tool: t.name } : {}), detail: `${botName}'s Clyde tool (${t.name ?? "clyde"}) is ${t.signIn.state}. ${step}` });
      continue;
    }
    return { state: "ready", via: "own", tool: t.name ?? "clyde", detail: `Ready via bot tool ${t.name ?? "clyde"}.` };
  }

  const inheritsHostMcp = agent === "claude" || agent === "codex" || r.hostMcpServers === true;
  for (const t of Array.isArray(r.inherited) ? r.inherited : []) {
    if (!looksLikeClydeTool(t)) continue;
    if (t.enabled === false || t.disabled === true) continue;
    if (!inheritsHostMcp) continue;
    const prob = problemOf(t);
    if (prob) {
      noteIssue({ state: "problem", via: "inherited", ...(t.name ? { tool: t.name } : {}), detail: `${botName}'s inherited Clyde tool (${t.name ?? "clyde"}) has a problem: ${prob}. ${step}` });
      continue;
    }
    if (t.signIn && t.signIn.state && t.signIn.state !== "signed-in") {
      noteIssue({ state: "needs-signin", via: "inherited", ...(t.name ? { tool: t.name } : {}), detail: `${botName}'s inherited Clyde tool (${t.name ?? "clyde"}) is ${t.signIn.state}. ${step}` });
      continue;
    }
    return { state: "ready", via: "inherited", tool: t.name ?? "clyde", detail: `Ready via inherited tool ${t.name ?? "clyde"}.` };
  }

  return fallback ?? { state: "missing", detail: `${botName} has no active Clyde connection. ${step}` };
}

/** One written rule for overload. Suggests only; returns null when items cannot be read. */
export function noticeOverload(
  counts: BotItemCounts | null,
  oldestNotStarted: OldestNotStarted | null,
  rule: { notStartedCount: number; notStartedMinutes: number } = OVERLOAD_RULE,
): OverloadNotice | null {
  if (!counts) return null;
  const reasons: string[] = [];
  if (counts.planned >= rule.notStartedCount) {
    reasons.push(`${counts.planned} ${counts.planned === 1 ? "item" : "items"} not started`);
  }
  if (oldestNotStarted && oldestNotStarted.ageMinutes >= rule.notStartedMinutes) {
    reasons.push(`oldest not-started item waited ${oldestNotStarted.ageMinutes}m`);
  }
  if (!reasons.length) return null;
  return {
    reason: reasons.join("; "),
    suggestion: "Suggests only: consider moving unstarted work with ./desk bots move or proposing a dedicated project engineer bot.",
  };
}

/** Paginates every page of `orca bot item list --bot <name>` and fails closed on any incomplete or looping page. */
export async function listBotItems(
  orca: Orca,
  botName: string,
  { all }: { all: boolean },
): Promise<{ ok: true; items: RawBotItem[] } | { ok: false; error: string }> {
  const seenCursors = new Set<string>();
  const byKey = new Map<string, RawBotItem>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_ITEM_PAGES; page++) {
    const args = ["bot", "item", "list", "--bot", botName, "--limit", "100", ...(all ? ["--all"] : []), ...(cursor ? ["--cursor", cursor] : [])];
    const reply = await orca(args);
    if (!reply.ok) return { ok: false, error: reply.error };
    if (!Array.isArray(reply.result?.items)) return { ok: false, error: "Orca returned no items list." };
    for (const item of reply.result.items as RawBotItem[]) {
      const key = item.uid ? `uid:${item.uid}` : `num:${item.number}`;
      if (!byKey.has(key)) byKey.set(key, item);
    }
    const next = typeof reply.result.nextCursor === "string" && reply.result.nextCursor.trim() ? reply.result.nextCursor : null;
    if (reply.result.hasMore === true && !next) return { ok: false, error: "Orca reported more items without a cursor." };
    if (!next) return { ok: true, items: [...byKey.values()] };
    if (seenCursors.has(next)) return { ok: false, error: "Orca repeated an item pagination cursor." };
    seenCursors.add(next);
    cursor = next;
  }
  return { ok: false, error: `Item list exceeded ${MAX_ITEM_PAGES} pages without finishing.` };
}

async function readAgentMap(orca: Orca): Promise<{ map: Map<string, RawAgent> | null; list: RawAgent[]; warning?: string }> {
  const reply = await orca(["agent", "list"]);
  if (!reply.ok) return { map: null, list: [], warning: `Agent list couldn't be read: ${reply.error}` };
  if (!Array.isArray(reply.result?.agents)) return { map: null, list: [], warning: "Agent list returned an unexpected shape." };
  const list = reply.result.agents as RawAgent[];
  if (reply.result.truncated) return { map: null, list, warning: "Orca truncated agent list; live chat states fell back to bot chats." };
  return { map: new Map(list.map((a) => [a.orcaSessionId, a])), list };
}

function isChatLive(chat: RawChat, agentMap: Map<string, RawAgent> | null): { live: boolean; state: string } {
  if (chat.closed) return { live: false, state: "closed" };
  if (agentMap && agentMap.has(chat.id)) {
    const st = String(agentMap.get(chat.id)!.state || "").toLowerCase();
    return { live: st === "working" || st === "running", state: st || "idle" };
  }
  const turn = String(chat.lastTurn?.state || "").toLowerCase();
  return { live: turn === "open", state: turn === "open" ? "working" : turn || "idle" };
}

function chatTask(chat: RawChat, openItems: RawBotItem[] | null): { on: string; questId: number | null } {
  const title = (chat.title ?? "").trim();
  const isHome = Boolean(chat.home);
  if (!isHome && title) {
    const refs = questRefs(title);
    if (refs.length) return { on: oneLine(title, 90), questId: refs[0] };
  }
  // Check open items bound to this chat (for Home, prefer in_progress items with a working dispatch link).
  if (openItems) {
    const matched = openItems.find((it) => it.chat?.id === chat.id && (!isHome || it.status === "in_progress"));
    if (matched) {
      const refs = itemQuestIds(matched).ids;
      return { on: oneLine(matched.title, 90), questId: refs[0] ?? null };
    }
  }
  const asked = (chat.lastAsked ?? "").trim();
  const askedRefs = questRefs(asked);
  if (askedRefs.length) return { on: oneLine(!isHome && title ? title : asked, 90), questId: askedRefs[0] };
  return { on: oneLine(title || asked || (isHome ? "Home" : "Chat"), 90), questId: null };
}

function boardClaimStatus(quest: Quest | undefined): { boardState: string | null; boardMismatch: string | null } {
  if (!quest) return { boardState: null, boardMismatch: null };
  if (quest.state === "claimed") return { boardState: "claimed", boardMismatch: null };
  if (quest.state === "open" && quest.stopped_at) return { boardState: "stopped", boardMismatch: "live chat active (board shows stopped)" };
  if (quest.state === "open") return { boardState: "open", boardMismatch: "live chat active (board shows open)" };
  return { boardState: quest.state, boardMismatch: null };
}

function isDelegatedElsewhere(item: RawBotItem, bot: RawBot): boolean {
  if (item.assignee?.kind !== "bot") return false;
  if (item.assignee.botId) return item.assignee.botId !== bot.id;
  if (item.assignee.name) return item.assignee.name.toLowerCase() !== bot.name.toLowerCase();
  return false;
}

function dedupeBotItems<T extends { bot: RawBot; item: RawBotItem }>(entries: T[], isCoord: (b: RawBot) => boolean): T[] {
  const byUid = new Map<string, T>();
  const noUid: T[] = [];
  for (const entry of entries) {
    if (!entry.item.uid) {
      noUid.push(entry);
      continue;
    }
    const existing = byUid.get(entry.item.uid);
    if (!existing) {
      byUid.set(entry.item.uid, entry);
    } else {
      const entryIsAssignee = entry.item.assignee?.botId === entry.bot.id || (!entry.item.assignee?.botId && entry.item.assignee?.name?.toLowerCase() === entry.bot.name.toLowerCase());
      const existingIsAssignee = existing.item.assignee?.botId === existing.bot.id || (!existing.item.assignee?.botId && existing.item.assignee?.name?.toLowerCase() === existing.bot.name.toLowerCase());
      if ((entryIsAssignee && !existingIsAssignee) || (!isCoord(entry.bot) && isCoord(existing.bot) && !existingIsAssignee)) {
        byUid.set(entry.item.uid, entry);
      }
    }
  }
  return [...byUid.values(), ...noUid];
}

function matchesBotClaim(claimedBy: string | null, bot: RawBot): boolean {
  if (!claimedBy) return false;
  const c = slug(claimedBy);
  if (!c) return false;
  return claimedBy === bot.id || c === slug(bot.name);
}

/** Reads every bot's live chats, open items, waits on owner, oldest not started, overload notice, and Clyde reachability. */
export async function readBots(deps: { clyde: Clyde; orca: Orca; home: Home; now?: () => Date }): Promise<BotsData> {
  const now = deps.now?.() ?? new Date();
  const nowMs = now.getTime();
  const botListReply = await deps.orca(["bot", "list"]);
  if (!botListReply.ok || !Array.isArray(botListReply.result?.bots)) {
    throw new Error(`Orca bot list couldn't be read: ${botListReply.ok ? "unexpected reply" : botListReply.error}`);
  }
  const rawBots = botListReply.result.bots as RawBot[];
  const state = deps.home.read();
  const [agentInfo, boardResult] = await Promise.all([
    readAgentMap(deps.orca),
    readBoard(deps.clyde).then((quests) => ({ ok: true as const, quests }), (e: Error) => ({ ok: false as const, error: e.message })),
  ]);
  const questById = new Map<number, Quest>((boardResult.ok ? boardResult.quests : []).map((q) => [q.id, q]));

  const bots: BotSummary[] = await Promise.all(rawBots.map(async (b) => {
    const [chatsReply, itemsRes, toolsReply] = await Promise.all([
      deps.orca(["bot", "chats", "--bot", b.name]),
      listBotItems(deps.orca, b.name, { all: false }),
      deps.orca(["bot", "tools", "--bot", b.name]),
    ]);
    const errors: BotSummary["errors"] = {};
    const clydeAccess = checkClydeAccess(toolsReply, b.name, b.agent);
    if (clydeAccess.state === "unknown") errors.tools = toolsReply.ok ? "unexpected tools reply" : toolsReply.error;

    let counts: BotItemCounts | null = null;
    let needsYou: BotWaitItem[] | null = null;
    let oldestNotStarted: OldestNotStarted | null = null;
    let openItems: RawBotItem[] | null = null;
    if (!itemsRes.ok) {
      errors.items = itemsRes.error;
    } else {
      // Skip items delegated out to another bot so the delegator is not double-counted for overload or waits.
      openItems = itemsRes.items.filter((item) => !isDelegatedElsewhere(item, b));
      counts = { needs_you: 0, in_progress: 0, waiting: 0, planned: 0, other: 0 };
      needsYou = [];
      let oldest: OldestNotStarted | null = null;
      for (const item of openItems) {
        const st = String(item.status || "").toLowerCase();
        if (st === "needs_you") {
          counts.needs_you++;
          const askedAt = epochMs(item.question?.asked?.at) ?? epochMs(item.updatedAt) ?? epochMs(item.createdAt);
          const gist = oneLine(item.question?.gist || item.question?.decisions?.[0]?.question || item.question?.text || "Needs your answer", 160);
          needsYou.push({ number: item.number, title: oneLine(item.title, 120), gist, ageMinutes: minutesSince(askedAt, nowMs) });
        } else if (st === "in_progress") counts.in_progress++;
        else if (st === "waiting") counts.waiting++;
        else if (st === "planned") {
          counts.planned++;
          const created = epochMs(item.createdAt) ?? epochMs(item.updatedAt);
          if (created !== null) {
            const ageMinutes = minutesSince(created, nowMs)!;
            if (!oldest || created < oldest.createdAt) {
              oldest = { number: item.number, title: oneLine(item.title, 120), createdAt: created, ageMinutes };
            }
          }
        } else if (!CLOSED_DONE.has(st) && !CLOSED_CANCELED.has(st)) {
          counts.other++;
        }
      }
      oldestNotStarted = oldest;
    }

    let liveChats: BotChatSummary[] | null = null;
    let idleChatCount: number | null = null;
    if (!chatsReply.ok || !Array.isArray(chatsReply.result?.chats)) {
      errors.chats = chatsReply.ok ? "Orca returned no chats list." : chatsReply.error;
    } else {
      liveChats = [];
      idleChatCount = 0;
      for (const c of chatsReply.result.chats as RawChat[]) {
        if (c.closed) continue;
        const { live, state: chatState } = isChatLive(c, agentInfo.map);
        if (!live) {
          idleChatCount++;
          continue;
        }
        const { on, questId } = chatTask(c, openItems);
        const { boardState, boardMismatch } = boardClaimStatus(questId ? questById.get(questId) : undefined);
        liveChats.push({ id: c.id, title: oneLine((c.title || (c.home ? "Home" : "Chat")).trim(), 90), home: Boolean(c.home), state: chatState, on, questId, boardState, boardMismatch });
      }
    }

    const liveQuestIds = new Set((liveChats ?? []).map((c) => c.questId).filter((n): n is number => n !== null));
    const claimedNoLiveChat: BotClaimedSummary[] = boardResult.ok && liveChats !== null
      ? boardResult.quests
          .filter((q) => q.state === "claimed" && matchesBotClaim(q.claimed_by, b) && !liveQuestIds.has(q.id))
          .map((q) => ({ id: q.id, title: oneLine(q.title, 100), state: q.state }))
      : [];

    const saved = state.bots?.[b.id];
    const savedMatchesAgent = Boolean(saved && (!saved.agent || saved.agent.toLowerCase() === b.agent.toLowerCase()));
    const model = b.model ?? (savedMatchesAgent ? saved?.model ?? null : null);
    const effort = b.effort ?? (savedMatchesAgent ? saved?.effort ?? null : null);

    return {
      id: b.id,
      name: b.name,
      agent: b.agent,
      model,
      effort,
      paused: Boolean(b.paused),
      clydeAccess,
      liveChats,
      idleChatCount,
      counts,
      needsYou,
      oldestNotStarted,
      overload: noticeOverload(counts, oldestNotStarted),
      claimedNoLiveChat,
      errors,
    };
  }));

  const setupDue = rawBots.filter((b) => state.setupDue?.includes(b.id)).map((b) => b.name);
  return {
    ...(setupDue.length ? { setupDue } : {}),
    readAt: now.toISOString(),
    rule: { ...OVERLOAD_RULE },
    bots,
    ...(boardResult.ok ? {} : { boardError: boardResult.error }),
    ...(agentInfo.warning ? { agentsWarning: agentInfo.warning } : {}),
  };
}

/** Collects quest IDs currently being worked on in any live bot chat or live desk workspace chat (for `./desk brief`). */
export async function liveQuestIds(orca: Orca, home: Home, callerSessionId = process.env.ORCA_AGENT_SESSION_ID): Promise<Map<number, string>> {
  const active = new Map<number, string>();
  const [agentInfo, botList] = await Promise.all([readAgentMap(orca), orca(["bot", "list"])]);
  // 1. Live desk workspace chats tracked in state.launches
  const launches = Object.values(home.read().launches).filter((l) => !l.cleared);
  for (const l of launches) {
    const st = l.chat && agentInfo.map?.get(l.chat)?.state?.toLowerCase();
    if (st === "working" || st === "running") active.set(l.quest, "live chat");
  }
  // 2. Working workspace chats named q<id>-*
  for (const a of agentInfo.list) {
    if (callerSessionId && a.orcaSessionId === callerSessionId) continue;
    const st = String(a.state || "").toLowerCase();
    if (st !== "working" && st !== "running") continue;
    const m = /(?:^|[/:])q(\d+)(?:-|$|\/)/.exec(a.worktreeId ?? "") ?? /(?:^|[/:])q(\d+)(?:-|$|\/)/.exec(a.workspace ?? "");
    if (m) {
      const id = Number(m[1]);
      if (Number.isSafeInteger(id) && id > 0 && !active.has(id)) active.set(id, "live chat");
    }
  }
  // 3. Live bot chats across all bots (excluding the coordinator's own calling/Home chat so asking about a stopped quest doesn't hide it)
  if (botList.ok && Array.isArray(botList.result?.bots)) {
    const rawBots = botList.result.bots as RawBot[];
    const coord = coordinatorIdentity(home, rawBots);
    const isCoord = (b: RawBot) => b.id === coord.id || b.name.toLowerCase() === coord.name.toLowerCase();
    await Promise.all(rawBots.map(async (b) => {
      const chats = await orca(["bot", "chats", "--bot", b.name]);
      if (!chats.ok || !Array.isArray(chats.result?.chats)) return;
      const unresolvedLive: RawChat[] = [];
      for (const c of chats.result.chats as RawChat[]) {
        if (c.closed) continue;
        if (callerSessionId && c.id === callerSessionId) continue;
        if (isCoord(b) && Boolean(c.home)) continue;
        if (!isChatLive(c, agentInfo.map).live) continue;
        const titleRefs = c.home ? [] : questRefs(c.title ?? "");
        const refs = titleRefs.length ? titleRefs : questRefs(c.lastAsked ?? "");
        if (refs.length) {
          for (const id of refs) if (!active.has(id)) active.set(id, b.name);
        } else {
          unresolvedLive.push(c);
        }
      }
      if (unresolvedLive.length) {
        const itemsRes = await listBotItems(orca, b.name, { all: false });
        if (itemsRes.ok) {
          for (const c of unresolvedLive) {
            for (const it of itemsRes.items) {
              if (isDelegatedElsewhere(it, b)) continue;
              if (it.chat?.id === c.id && String(it.status || "").toLowerCase() === "in_progress") {
                for (const id of itemQuestIds(it).ids) if (!active.has(id)) active.set(id, b.name);
              }
            }
          }
        }
      }
    }));
  }
  return active;
}

export function formatBotsText(data: BotsData): string {
  const lines: string[] = [];
  if (data.boardError) lines.push(`Board warning: ${data.boardError}`);
  if (data.agentsWarning) lines.push(`Agent warning: ${data.agentsWarning}`);
  lines.push(`Overload rule: ${data.rule.notStartedCount}+ items not started, or oldest not started >= ${data.rule.notStartedMinutes}m (suggests only).`);
  if (data.setupDue?.length) lines.push(`Setup questions not answered yet: ${data.setupDue.join(", ")}. Run ./desk bots setup '<bot>' --repo <owner/repo> to see them.`);
  if (!data.bots.length) {
    lines.push("No bots found.");
    return lines.join("\n");
  }
  for (const b of data.bots) {
    const spec = [b.agent, b.model, b.effort ? `(${b.effort})` : ""].filter(Boolean).join(" ");
    const flags = [b.paused ? "PAUSED" : "", b.overload ? "OVERLOADED" : "", b.clydeAccess.state !== "ready" ? `CLYDE:${b.clydeAccess.state.toUpperCase()}` : ""].filter(Boolean).join(" · ");
    lines.push(`\n${b.name} — ${spec}${flags ? ` [${flags}]` : ""}`);
    if (b.overload) lines.push(`  Overload: ${b.overload.reason}. ${b.overload.suggestion}`);
    if (b.clydeAccess.state !== "ready") lines.push(`  Clyde: ${b.clydeAccess.detail}`);
    if (b.errors.chats) lines.push(`  Chats: couldn't be read (${b.errors.chats})`);
    else if (b.liveChats?.length) {
      lines.push(`  Live chats (${b.liveChats.length}):`);
      for (const c of b.liveChats) {
        const extra = c.boardMismatch ? ` — ${c.boardMismatch}` : c.questId ? ` (#${c.questId}${c.boardState ? ` ${c.boardState}` : ""})` : "";
        lines.push(`    - ${c.on}${extra}`);
      }
    } else {
      lines.push(`  Live chats: none${b.idleChatCount ? ` (${b.idleChatCount} open idle)` : ""}`);
    }
    if (b.errors.items) lines.push(`  Items: couldn't be read (${b.errors.items})`);
    else if (b.counts) {
      const { needs_you, in_progress, waiting, planned, other } = b.counts;
      lines.push(`  Open items: ${needs_you} needs you, ${in_progress} in progress, ${waiting} waiting, ${planned} not started${other ? `, ${other} other` : ""}`);
      if (b.needsYou?.length) {
        lines.push(`  Waits on owner:`);
        for (const w of b.needsYou) lines.push(`    - #${w.number} ${w.title}${w.ageMinutes !== null ? ` (${w.ageMinutes}m)` : ""}: ${w.gist}`);
      }
      lines.push(`  Oldest not started: ${b.oldestNotStarted ? `#${b.oldestNotStarted.number} ${b.oldestNotStarted.title} (${b.oldestNotStarted.ageMinutes}m)` : "none"}`);
    }
    if (b.claimedNoLiveChat.length) {
      lines.push(`  Claimed on board, no live chat: ${b.claimedNoLiveChat.map((q) => `#${q.id} ${q.title}`).join("; ")}`);
    }
  }
  return lines.join("\n").trim();
}

// ---- SET UP

const TEMPLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), "../bot/ENGINEER-SOUL.md");

export type SetupOptions = { repo: string; role?: string; agent?: string; model?: string; effort?: string; limits?: string; ask?: string; answers?: SetupAnswers };

/** True only when SOUL.md is empty or matches Orca's untouched default card starter. */
export function isOrcaStarterSoul(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const headings = [...trimmed.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1].trim().toLowerCase());
  if (headings.some((h) => h !== "how i work" && h !== "never")) return false;
  if (/I start by reading and reporting only\./i.test(trimmed) && trimmed.length <= 1600) return true;
  const nonEmpty = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return nonEmpty.length === 1 && nonEmpty[0].startsWith("# ");
}

export function renderEngineerSoul(opts: SetupOptions & { name: string }): string {
  const repo = repoIn(opts.repo);
  if (!repo) throw new Error("Pass --repo as owner/repo (or a GitHub link).");
  const template = readFileSync(TEMPLATE_PATH, "utf8");
  const role = (opts.role || repo).trim();
  const agentDesc = [opts.agent, opts.model, opts.effort ? `at ${opts.effort} effort` : ""].filter(Boolean).join(" ");
  const agentLine = agentDesc
    ? `I use Orca chats with ${agentDesc} by default.`
    : "I use Orca chats with my configured agent and model by default.";
  const limits = (opts.limits || `Work only in \`${repo}\`. Keep other bots' active work, quests and workspaces untouched.`).trim();
  const needsYes = (opts.ask || `Ask before pushes, merges, releases, deploys, store submissions, price changes, irreversible changes, access changes, paid commitments or work outside \`${repo}\`.`).trim();
  return template
    .replaceAll("{{NAME}}", () => opts.name)
    .replaceAll("{{ROLE}}", () => role)
    .replaceAll("{{REPO}}", () => repo)
    .replaceAll("{{AGENT_LINE}}", () => agentLine)
    .replaceAll("{{LIMITS}}", () => limits)
    .replaceAll("{{NEEDS_YES}}", () => needsYes);
}

function findBotFolder(root: string, bot: RawBot): string {
  if (!existsSync(root)) throw new Error(`Bot folder root ${root} does not exist.`);
  const realRoot = realpathSync(root);
  const byId: string[] = [], byName: string[] = [];
  for (const entry of readdirSync(root)) {
    const candidate = join(root, entry);
    let st;
    try {
      st = lstatSync(candidate);
    } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const realCandidate = realpathSync(candidate);
    if (!realCandidate.startsWith(realRoot + sep)) continue;
    const metaPath = join(realCandidate, "bot.json");
    if (!existsSync(metaPath) || lstatSync(metaPath).isSymbolicLink()) continue;
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { id?: string; name?: string };
      if (meta.id && meta.id === bot.id) byId.push(realCandidate);
      else if ((!meta.id || !bot.id) && meta.name && meta.name.toLowerCase() === bot.name.toLowerCase()) byName.push(realCandidate);
    } catch { /* ignore unreadable bot.json */ }
  }
  const matches = byId.length ? byId : byName;
  if (matches.length > 1) throw new Error(`Multiple folders in ${root} match bot ${bot.name}.`);
  if (!matches.length) throw new Error(`No bot folder found in ${root} for ${bot.name}.`);
  return matches[0];
}

function coordinatorIdentity(home: Home, bots: RawBot[]): { id?: string; name: string } {
  const savedName = home.read().bot?.name;
  const match = bots.find((b) => savedName ? b.name.toLowerCase() === savedName.toLowerCase() : b.name.toLowerCase() === "clyde");
  return { id: match?.id, name: match?.name ?? savedName ?? "Clyde" };
}

/** Configures an existing engineer bot created by the owner: sets optional model, writes generic SOUL.md safely with backup, and checks Clyde MCP. */
export async function setupEngineerBot(
  deps: { orca: Orca; home: Home; now?: () => Date; web?: typeof fetch },
  name: string,
  opts: SetupOptions,
  root = join(homedir(), ".orca/bots"),
): Promise<{
  ok: true;
  bot: string;
  folder: string;
  soulUpdated: boolean;
  clydeReady: boolean;
  clydeAccess: ClydeAccess;
  connectError?: string;
  clydeTool?: string;
  clydeSlot?: string;
  clydeName?: string;
  registerError?: string;
  text: string;
}> {
  const repo = repoIn(opts.repo);
  if (!repo) throw new Error("Pass --repo as owner/repo (or a GitHub link).");
  const listReply = await deps.orca(["bot", "list"]);
  if (!listReply.ok || !Array.isArray(listReply.result?.bots)) {
    throw new Error(`Orca bot list couldn't be read: ${listReply.ok ? "unexpected reply" : listReply.error}`);
  }
  const rawBots = listReply.result.bots as RawBot[];
  const bot = rawBots.find((b) => b.name.toLowerCase() === name.trim().toLowerCase());
  if (!bot) throw new Error(`Orca has no bot called ${name}. Only the owner can create a bot — propose one with orca bot create --offer or create it in Orca's Bots first.`);
  const coord = coordinatorIdentity(deps.home, rawBots);
  if (bot.id === coord.id || bot.name.toLowerCase() === coord.name.toLowerCase()) {
    throw new Error(`${bot.name} is Clyde's coordinator bot. Use setup Clyde instead of bots setup.`);
  }

  const folder = findBotFolder(root, bot);
  const soulPath = join(folder, "SOUL.md");
  try {
    if (lstatSync(soulPath).isSymbolicLink()) throw new Error(`${bot.name}'s SOUL.md is a symlink; refusing to overwrite.`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  const rendered = renderEngineerSoul({ ...opts, name: bot.name, repo, agent: opts.agent ?? bot.agent });
  // Validate/apply agent/model/effort with Orca BEFORE touching SOUL.md or state.json.
  if (opts.agent || opts.model || opts.effort) {
    const setArgs = ["bot", "set", "--bot", bot.name];
    if (opts.agent) setArgs.push("--agent", opts.agent);
    if (opts.model) setArgs.push("--model", opts.model);
    if (opts.effort) setArgs.push("--effort", opts.effort);
    const setReply = await deps.orca(setArgs);
    if (!setReply.ok) throw new Error(`orca bot set: ${setReply.error}`);
  }

  let soulUpdated = false;
  let soulNote = "";
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  await deps.home.locked(async () => {
    const current = existsSync(soulPath) ? readFileSync(soulPath, "utf8") : "";
    const prev = deps.home.read().bots?.[bot.id];
    const prevHash = prev?.soul;
    const backupPath = join(folder, "SOUL.before-clyde-setup.md");
    const editedSinceSetup = Boolean(prevHash) && sha(current) !== prevHash;
    const customBeforeSetup = !prevHash && !isOrcaStarterSoul(current);

    let nextSoulHash = prevHash;
    if (editedSinceSetup) {
      soulNote = `${bot.name}'s SOUL.md was edited since setup, so it was kept as is.`;
    } else if (customBeforeSetup) {
      soulNote = `${bot.name}'s SOUL.md already has custom instructions, so it was kept as is.`;
    } else {
      if (!prevHash && current.trim().length > 0 && !existsSync(backupPath)) {
        writeWhole(backupPath, current);
      }
      writeWhole(soulPath, rendered);
      soulUpdated = true;
      nextSoulHash = sha(rendered);
      soulNote = `Wrote engineer SOUL.md for ${repo}.`;
    }

    const effectiveAgent = opts.agent ?? bot.agent;
    const sameAgent = !prev?.agent || prev.agent.toLowerCase() === effectiveAgent.toLowerCase();
    const nextModel = opts.model ?? (sameAgent ? prev?.model : undefined);
    const nextEffort = opts.effort ?? (sameAgent ? prev?.effort : undefined);
    const updated: ManagedBot = {
      id: bot.id,
      name: bot.name,
      folder,
      repo,
      agent: effectiveAgent,
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextEffort ? { effort: nextEffort } : {}),
      ...(nextSoulHash ? { soul: nextSoulHash } : {}),
      updatedAt: nowIso,
    };
    deps.home.change((s) => {
      s.bots ??= {};
      s.bots[bot.id] = updated;
    });
  });

  let toolsReply = await deps.orca(["bot", "tools", "--bot", bot.name]);
  let clydeAccess = checkClydeAccess(toolsReply, bot.name, opts.agent ?? bot.agent);
  let connectError: string | undefined;
  let wiredTool: string | undefined;
  let wiredSlot: string | undefined;
  let wiredInherited = false;
  // Clyde #129: if the bot has no working bot-owned Clyde tool yet (missing, needs-signin, problem, or only host-inherited)
  // and this computer already holds a Clyde connection, attach the shared slotted stdio bridge automatically
  // (no extra sign-in, keeps hostMcpServers off).
  const needsDedicatedBridge = clydeAccess.state === "missing" || clydeAccess.state === "needs-signin" || clydeAccess.state === "problem" || clydeAccess.via === "inherited";
  if (needsDedicatedBridge && hasLocalClydeConfig()) {
    try {
      const wired = await connectBotClyde(deps.orca, deps.home, bot.name, RUNTIME, root);
      wiredTool = wired.toolName;
      wiredSlot = wired.slot;
      wiredInherited = wired.hasInheritedClyde;
      if (wired.attached) {
        toolsReply = await deps.orca(["bot", "tools", "--bot", bot.name]);
        clydeAccess = checkClydeAccess(toolsReply, bot.name, opts.agent ?? bot.agent);
      }
    } catch (e) {
      connectError = e instanceof Error ? e.message : String(e);
    }
  }
  const ownTool = clydeAccess.state === "ready" && clydeAccess.via === "own" ? (clydeAccess.tool ?? wiredTool) : undefined;
  let clydeLine: string;
  if (connectError && clydeAccess.state === "ready" && clydeAccess.via === "inherited") {
    clydeLine = `Clyde connection: shared inherited tool only (dedicated slot bridge failed: ${connectError}).`;
  } else if (connectError) {
    clydeLine = `Clyde connection: NOT READY (${connectError}). ${clydeAccess.detail}`;
  } else if (ownTool && wiredSlot && wiredInherited && ownTool.toLowerCase() !== "clyde") {
    clydeLine = `Clyde connection: ready (own tool ${ownTool}, slot ${wiredSlot}; use ${ownTool} rather than inherited host clyde).`;
  } else if (clydeAccess.state === "ready") {
    clydeLine = `Clyde connection: ready (${clydeAccess.via ?? "connected"}).`;
  } else {
    clydeLine = `Clyde connection: NOT READY. ${clydeAccess.detail}`;
  }

  let clydeName: string | undefined, registerError: string | undefined, answersLine = questionsFor(bot.name, repo);
  if (opts.answers) {
    const answers = opts.answers, configDir = clydeConfigDir();
    try {
      const { url, token } = readClydeConfig(configDir), server = { mcp: url, computerToken: token };
      const own = await ensureOwnToken(server, configDir, detectBotSlot(folder, root), bot.name, answers.name, deps.web);
      const description = (opts.role || `Engineer for ${repo}`).trim();
      const said = await registerOwn(server, own, { description, repo }, answers, deps.web);
      clydeName = own.name;
      answersLine = `Clyde setup: ${own.name} has ${own.made ? "a new" : "its own"} token, kept in this computer's Clyde settings.\n${said}`;
      deps.home.change((s) => void (s.setupDue = (s.setupDue ?? []).filter((id) => id !== bot.id)));
    } catch (e) {
      registerError = e instanceof Error ? e.message : String(e);
      answersLine = `Clyde setup: NOT SAVED (${registerError}). Run the same command again once that is fixed.`;
    }
  }

  let avatarUploaded = false;
  try {
    avatarUploaded = /^upload:/.test(JSON.parse(readFileSync(join(folder, "bot.json"), "utf8")).avatar ?? "");
  } catch { /* ignore */ }
  const iconsDir = join(dirname(TEMPLATE_PATH), "icons");
  const avatarLine = avatarUploaded
    ? ""
    : `Picture: open ${bot.name} → Bot settings, click its picture, press Upload, and pick an icon from ${iconsDir} (${ENGINEER_ICONS.join(", ")}).`;

  const text = [`${bot.name} set up for ${repo}. ${soulNote}`, clydeLine, answersLine, avatarLine].filter(Boolean).join("\n");
  return {
    ok: true,
    bot: bot.name,
    folder,
    soulUpdated,
    clydeReady: clydeAccess.state === "ready" && !connectError,
    clydeAccess,
    ...(connectError ? { connectError } : {}),
    ...(ownTool ? { clydeTool: ownTool } : {}),
    ...(ownTool && wiredSlot ? { clydeSlot: wiredSlot } : {}),
    ...(clydeName ? { clydeName } : {}),
    ...(registerError ? { registerError } : {}),
    text,
  };
}

// ---- HAND OVER (bots hand & bots move)

export type HandOptions = { note?: string; doneMeans?: string; confirmRetry?: boolean };
export type MoveOptions = { note?: string; confirmRetry?: boolean };
export type HandoverResult = {
  ok: boolean;
  outcome: "ok" | "pending" | "refused";
  op: "hand" | "move";
  quest: number;
  target: string;
  source?: string;
  itemNumber?: number;
  reason: string;
};

type HandoverDeps = {
  clyde: Clyde;
  orca: Orca;
  callerOrca?: Orca;
  home: Home;
  callerSessionId?: string;
  now?: () => Date;
};

function isSureHandoverRefusal(reply: Extract<Reply, { ok: false }>): boolean {
  if (reply.data?.effectsApplied === true) return false;
  if (reply.data?.effectsApplied === false) return true;
  if (reply.code && SURE_REFUSAL_CODES.has(reply.code.toLowerCase())) return true;
  return false;
}

type FullScan = {
  bots: RawBot[];
  coord: { id?: string; name: string };
  itemsByBot: Map<string, RawBotItem[]>;
  chatsByBot: Map<string, RawChat[]>;
  agentMap: Map<string, RawAgent>;
  agentList: RawAgent[];
  board: Quest[];
};

async function fullHandoverScan(deps: HandoverDeps): Promise<{ ok: true; scan: FullScan } | { ok: false; error: string }> {
  const [botListReply, agentInfo, boardRes] = await Promise.all([
    deps.orca(["bot", "list"]),
    readAgentMap(deps.orca),
    readBoard(deps.clyde).then((board) => ({ ok: true as const, board }), (e: Error) => ({ ok: false as const, error: e.message })),
  ]);
  if (!botListReply.ok || !Array.isArray(botListReply.result?.bots)) {
    return { ok: false, error: `Orca bot list couldn't be read: ${botListReply.ok ? "unexpected reply" : botListReply.error}` };
  }
  if (!agentInfo.map) return { ok: false, error: agentInfo.warning ?? "Orca agent list couldn't be read." };
  if (!boardRes.ok) return { ok: false, error: `Clyde's board couldn't be read: ${boardRes.error}` };

  const bots = botListReply.result.bots as RawBot[];
  const itemsByBot = new Map<string, RawBotItem[]>();
  const chatsByBot = new Map<string, RawChat[]>();
  const errors: string[] = [];
  await Promise.all(bots.map(async (b) => {
    const [itemsRes, chatsReply] = await Promise.all([
      listBotItems(deps.orca, b.name, { all: true }),
      deps.orca(["bot", "chats", "--bot", b.name]),
    ]);
    if (!itemsRes.ok) errors.push(`${b.name} items: ${itemsRes.error}`);
    else itemsByBot.set(b.id, itemsRes.items);
    if (!chatsReply.ok || !Array.isArray(chatsReply.result?.chats)) {
      errors.push(`${b.name} chats: ${chatsReply.ok ? "unexpected reply" : chatsReply.error}`);
    } else {
      chatsByBot.set(b.id, chatsReply.result.chats as RawChat[]);
    }
  }));
  if (errors.length) return { ok: false, error: `Incomplete bot lookup; refusing to write (${errors.join("; ")}).` };
  return { ok: true, scan: { bots, coord: coordinatorIdentity(deps.home, bots), itemsByBot, chatsByBot, agentMap: agentInfo.map, agentList: agentInfo.list, board: boardRes.board } };
}

function findMatchingItems(scan: FullScan, questId: number) {
  const isCoord = (b: RawBot) => b.id === scan.coord.id || b.name.toLowerCase() === scan.coord.name.toLowerCase();
  const raw: { bot: RawBot; item: RawBotItem; explicit: boolean }[] = [];
  for (const bot of scan.bots) {
    for (const item of scan.itemsByBot.get(bot.id) ?? []) {
      const m = itemQuestIds(item);
      if (!m.ids.includes(questId)) continue;
      raw.push({ bot, item, explicit: m.explicitIds.includes(questId) });
    }
  }
  return dedupeBotItems(raw, isCoord);
}

function findLiveWork(scan: FullScan, home: Home, questId: number, callerSessionId?: string): string | null {
  const isCoord = (b: RawBot) => b.id === scan.coord.id || b.name.toLowerCase() === scan.coord.name.toLowerCase();
  for (const bot of scan.bots) {
    const items = scan.itemsByBot.get(bot.id) ?? [];
    for (const chat of scan.chatsByBot.get(bot.id) ?? []) {
      if (chat.closed) continue;
      // Never let the calling coordinator session block its own hand/move call.
      if (isCoord(bot) && (callerSessionId ? chat.id === callerSessionId : Boolean(chat.home))) continue;
      const { live } = isChatLive(chat, scan.agentMap);
      if (!live) continue;
      const titleRefs = chat.home ? [] : questRefs(chat.title ?? "");
      const refs = titleRefs.length ? titleRefs : questRefs(chat.lastAsked ?? "");
      const linkedItem = items.find((it) => it.chat?.id === chat.id && (!chat.home || String(it.status || "").toLowerCase() === "in_progress") && itemQuestIds(it).ids.includes(questId));
      if (refs.includes(questId) || linkedItem) {
        return `Quest #${questId} has a live chat in ${bot.name} (${oneLine(chat.title || (chat.home ? "Home" : chat.id), 80)}).`;
      }
    }
  }
  // Check desk launches & working workspace chats for q<id>-
  const launches = Object.values(home.read().launches).filter((l) => !l.cleared && l.quest === questId);
  for (const l of launches) {
    const st = l.chat ? scan.agentMap.get(l.chat)?.state?.toLowerCase() : "";
    if (st === "working" || st === "running") return `Quest #${questId} has a live desk chat (${l.name}).`;
  }
  const wtRe = new RegExp(`(?:^|[/:])q${questId}(?:-|$|/)`);
  for (const a of scan.agentList) {
    if (callerSessionId && a.orcaSessionId === callerSessionId) continue;
    const st = String(a.state || "").toLowerCase();
    if ((st === "working" || st === "running") && ((a.worktreeId && wtRe.test(a.worktreeId)) || (a.workspace && wtRe.test(a.workspace)))) {
      return `Quest #${questId} has a live workspace chat (${a.workspace || a.worktreeId}).`;
    }
  }
  return null;
}

function itemIsOpen(status: string): boolean {
  const st = String(status || "").toLowerCase();
  return !CLOSED_DONE.has(st) && !CLOSED_CANCELED.has(st);
}

function hasActiveDispatch(item: RawBotItem): boolean {
  return (item.links ?? []).some((l) => l.kind === "dispatch" && !TERMINAL_DISPATCH.has(String(l.state || "").toLowerCase()));
}

function clearPending(home: Home, questId: number) {
  home.change((s) => {
    if (s.handovers) delete s.handovers[String(questId)];
  });
}

function savePending(home: Home, record: HandoverRecord) {
  home.change((s) => {
    s.handovers ??= {};
    s.handovers[String(record.quest)] = record;
  });
}

/** Hands an open Clyde quest to an existing bot, after exhaustive dedup, live-chat/claim, Clyde-access, and pending checks. */
export async function handQuestToBot(deps: HandoverDeps, questId: number, botName: string, opts: HandOptions = {}): Promise<HandoverResult> {
  const refuse = (reason: string): HandoverResult => ({ ok: false, outcome: "refused", op: "hand", quest: questId, target: botName, reason });
  const pending = (reason: string): HandoverResult => ({ ok: false, outcome: "pending", op: "hand", quest: questId, target: botName, reason });
  if (!Number.isSafeInteger(questId) || questId <= 0) return refuse("Quest number must be a positive integer.");
  if (!botName.trim()) return refuse("Name the target bot.");

  return deps.home.locked(async () => {
    const nowIso = (deps.now?.() ?? new Date()).toISOString();
    const scanRes = await fullHandoverScan(deps);
    if (!scanRes.ok) return refuse(scanRes.error);
    const { scan } = scanRes;
    const isCoord = (b: RawBot) => b.id === scan.coord.id || b.name.toLowerCase() === scan.coord.name.toLowerCase();
    const target = scan.bots.find((b) => b.name.toLowerCase() === botName.trim().toLowerCase());
    if (!target) return refuse(`Orca has no bot called ${botName}. Only the owner can create a bot.`);

    const matches = findMatchingItems(scan, questId);
    const existingPending = deps.home.read().handovers?.[String(questId)];
    if (existingPending) {
      if (existingPending.op === "hand") {
        const landedOnTarget = matches.find((m) =>
          (m.bot.id === existingPending.targetId || (!existingPending.targetId && m.bot.name.toLowerCase() === existingPending.target.toLowerCase()))
          && (!isCoord(m.bot) || !CLOSED_CANCELED.has(m.item.status.toLowerCase()))
        );
        const landed = landedOnTarget ?? matches.find((m) => (m.bot.id === target.id || !isCoord(m.bot)) && !CLOSED_CANCELED.has(m.item.status.toLowerCase()));
        if (landed) {
          clearPending(deps.home, questId);
          return refuse(`Reconciled pending handover: quest #${questId} is already on ${landed.bot.name} (item #${landed.item.number}, ${landed.item.status}).`);
        }
        if (!opts.confirmRetry) {
          return pending(`Pending: previous hand of #${questId} to ${existingPending.target} at ${existingPending.at} was unconfirmed. Checked all bots' items and none appeared yet. Inspect with ./desk bots and re-run with --confirm-retry to retry.`);
        }
        // Keep existingPending on disk until savePending overwrites it right before the write; validation refusals preserve the receipt.
      } else {
        return pending(`Pending move for #${questId} from ${existingPending.source ?? "another bot"} to ${existingPending.target} at ${existingPending.at} is still unresolved. Check ./desk bots before acting.`);
      }
    }

    // Target must be able to reach Clyde before handing work.
    const toolsReply = await deps.orca(["bot", "tools", "--bot", target.name]);
    const clydeAccess = checkClydeAccess(toolsReply, target.name, target.agent);
    if (clydeAccess.state !== "ready") return refuse(clydeAccess.detail);

    // Quest checks (allowlist open state).
    const quest = scan.board.find((q) => q.id === questId);
    if (!quest) return refuse(`Quest #${questId} was not found on Clyde's board.`);
    if (quest.state === "claimed") return refuse(`Quest #${questId} has a held claim by ${quest.claimed_by ?? "another agent"}.`);
    if (quest.state !== "open") return refuse(`Quest #${questId} is ${quest.state}, not open.`);
    if (quest.only_you) return refuse(`Quest #${questId} is marked Only you and cannot be handed to a bot.`);
    if (quest.elsewhere) return refuse(`Quest #${questId} is meant for ${quest.elsewhere}.`);

    const launches = Object.values(deps.home.read().launches).filter((l) => !l.cleared);
    const launch = launchOf(quest, launches);
    const stamp = stampOf(quest, launch, Object.fromEntries([...scan.agentMap].map(([id, a]) => [id, a.state])), (deps.now?.() ?? new Date()).getTime());
    if (stamp === "STARTED" || stamp === "COULDN'T CONFIRM") {
      return refuse(`Quest #${questId} already has an unconfirmed or starting desk launch (${stamp}).`);
    }

    const liveReason = findLiveWork(scan, deps.home, questId, deps.callerSessionId ?? process.env.ORCA_AGENT_SESSION_ID);
    if (liveReason) return refuse(liveReason);

    // Exhaustive duplicate check across every bot and every page (closed included).
    for (const m of matches) {
      const st = String(m.item.status || "").toLowerCase();
      if (CLOSED_DONE.has(st)) {
        return refuse(`Duplicate refused: quest #${questId} already has a completed item #${m.item.number} on ${m.bot.name}.`);
      }
      if (m.bot.id === target.id) {
        return refuse(`Duplicate refused: ${target.name} already has item #${m.item.number} (${m.item.status}) for quest #${questId}.`);
      }
      if (!isCoord(m.bot)) {
        return refuse(`Duplicate refused: ${m.bot.name} already has item #${m.item.number} (${m.item.status}) for quest #${questId}.`);
      }
      // Coordinator bot's own open tracking item or canceled ("Not now") offer may coexist when handing to a different bot.
    }

    const title = `Clyde #${quest.id} · ${oneLine(quest.title, 100)}`;
    const descLines = [
      `Clyde quest #${quest.id}${quest.project ? ` (${quest.project})` : ""}`,
      opts.note?.trim() || quest.brief?.trim() || "",
    ].filter(Boolean);
    const doneMeans = (opts.doneMeans || quest.done_when || `Quest #${quest.id} done_when is met with evidence.`).trim();

    savePending(deps.home, { op: "hand", quest: questId, target: target.name, targetId: target.id, at: nowIso });
    const caller = deps.callerOrca ?? deps.orca;
    const reply = await caller([
      "bot", "item", "add",
      "--for", `bot:${target.name}`,
      "--title", title,
      "--description", descLines.join("\n\n"),
      "--done-means", doneMeans,
      "--status", "planned",
    ]);
    if (reply.ok) {
      clearPending(deps.home, questId);
      const itemNumber = typeof reply.result?.item?.number === "number" ? reply.result.item.number : undefined;
      return {
        ok: true,
        outcome: "ok",
        op: "hand",
        quest: questId,
        target: target.name,
        ...(itemNumber !== undefined ? { itemNumber } : {}),
        reason: `Handed quest #${questId} to ${target.name}${itemNumber !== undefined ? ` as item #${itemNumber}` : ""}.`,
      };
    }
    if (isSureHandoverRefusal(reply)) {
      clearPending(deps.home, questId);
      return refuse(`Orca refused handing quest #${questId} to ${target.name}: ${reply.error}`);
    }
    savePending(deps.home, { op: "hand", quest: questId, target: target.name, targetId: target.id, at: nowIso, error: reply.error });
    return pending(`Pending: Orca didn't confirm handing quest #${questId} to ${target.name} (${reply.error}). Check ./desk bots before retrying.`);
  });
}

/** Moves an unstarted (`planned`) quest item to another bot, refusing live chats, held claims, active dispatches, or duplicates. */
export async function moveQuestToBot(deps: HandoverDeps, questId: number, botName: string, opts: MoveOptions = {}): Promise<HandoverResult> {
  const refuse = (reason: string): HandoverResult => ({ ok: false, outcome: "refused", op: "move", quest: questId, target: botName, reason });
  const pending = (reason: string): HandoverResult => ({ ok: false, outcome: "pending", op: "move", quest: questId, target: botName, reason });
  if (!Number.isSafeInteger(questId) || questId <= 0) return refuse("Quest number must be a positive integer.");
  if (!botName.trim()) return refuse("Name the target bot.");

  return deps.home.locked(async () => {
    const nowIso = (deps.now?.() ?? new Date()).toISOString();
    const scanRes = await fullHandoverScan(deps);
    if (!scanRes.ok) return refuse(scanRes.error);
    const { scan } = scanRes;
    const isCoord = (b: RawBot) => b.id === scan.coord.id || b.name.toLowerCase() === scan.coord.name.toLowerCase();
    const target = scan.bots.find((b) => b.name.toLowerCase() === botName.trim().toLowerCase());
    if (!target) return refuse(`Orca has no bot called ${botName}. Only the owner can create a bot.`);

    const matches = findMatchingItems(scan, questId);
    const existingPending = deps.home.read().handovers?.[String(questId)];
    if (existingPending) {
      if (existingPending.op === "move") {
        const allItems = dedupeBotItems(
          scan.bots.flatMap((bot) => (scan.itemsByBot.get(bot.id) ?? []).map((item) => ({ bot, item }))),
          isCoord,
        );
        const tracked = existingPending.itemUid
          ? allItems.find(({ item }) => item.uid === existingPending.itemUid)
            ?? allItems.find(({ item }) => !item.uid && existingPending.itemNumber !== undefined && item.number === existingPending.itemNumber && itemQuestIds(item).ids.includes(questId))
          : matches.find(({ item }) => existingPending.itemNumber !== undefined && item.number === existingPending.itemNumber);
        if (tracked && (tracked.bot.id === existingPending.targetId || tracked.bot.name.toLowerCase() === existingPending.target.toLowerCase())) {
          clearPending(deps.home, questId);
          return refuse(`Reconciled pending move: item #${tracked.item.number} (#${questId}) is already on ${tracked.bot.name}.`);
        }
        if (tracked && (tracked.bot.id === existingPending.sourceId || tracked.bot.name.toLowerCase() === (existingPending.source ?? "").toLowerCase())) {
          if (existingPending.expectedVersion !== undefined && tracked.item.version !== existingPending.expectedVersion) {
            clearPending(deps.home, questId);
            return refuse(`Pending move for #${questId} changed on ${tracked.bot.name} (item #${tracked.item.number} is now v${tracked.item.version}, ${tracked.item.status}). Inspect with ./desk bots before moving.`);
          }
          if (!opts.confirmRetry) {
            return pending(`Pending: previous move of item #${tracked.item.number} (#${questId}) from ${tracked.bot.name} to ${existingPending.target} at ${existingPending.at} was unconfirmed; item is still on ${tracked.bot.name} at v${tracked.item.version ?? "?"}. Inspect with ./desk bots and re-run with --confirm-retry to retry.`);
          }
          // Keep existingPending on disk until savePending overwrites it right before the write; validation refusals preserve the receipt.
        } else {
          clearPending(deps.home, questId);
          return refuse(`Pending move for #${questId} changed state (${tracked ? `now on ${tracked.bot.name} as #${tracked.item.number}` : "item no longer found"}). Inspect with ./desk bots before moving.`);
        }
      } else {
        return pending(`Pending hand for #${questId} to ${existingPending.target} at ${existingPending.at} is still unresolved. Check ./desk bots before moving.`);
      }
    }

    const toolsReply = await deps.orca(["bot", "tools", "--bot", target.name]);
    const clydeAccess = checkClydeAccess(toolsReply, target.name, target.agent);
    if (clydeAccess.state !== "ready") return refuse(clydeAccess.detail);

    const quest = scan.board.find((q) => q.id === questId);
    if (!quest) return refuse(`Quest #${questId} was not found on Clyde's board.`);
    if (quest.state === "claimed") return refuse(`Refused move: quest #${questId} has a held claim by ${quest.claimed_by ?? "another agent"}.`);
    if (quest.state !== "open") return refuse(`Refused move: quest #${questId} is ${quest.state}, not open.`);
    if (quest.only_you) return refuse(`Refused move: quest #${questId} is marked Only you.`);
    if (quest.elsewhere) return refuse(`Refused move: quest #${questId} is meant for ${quest.elsewhere}.`);

    const launches = Object.values(deps.home.read().launches).filter((l) => !l.cleared);
    const launch = launchOf(quest, launches);
    const stamp = stampOf(quest, launch, Object.fromEntries([...scan.agentMap].map(([id, a]) => [id, a.state])), (deps.now?.() ?? new Date()).getTime());
    if (stamp === "STARTED" || stamp === "COULDN'T CONFIRM") {
      return refuse(`Refused move: quest #${questId} already has an unconfirmed or starting desk launch (${stamp}).`);
    }

    const liveReason = findLiveWork(scan, deps.home, questId, deps.callerSessionId ?? process.env.ORCA_AGENT_SESSION_ID);
    if (liveReason) return refuse(`Refused move: ${liveReason}`);

    // Any completed item anywhere blocks move.
    const doneMatch = matches.find((m) => CLOSED_DONE.has(String(m.item.status || "").toLowerCase()));
    if (doneMatch) return refuse(`Refused move: quest #${questId} already has completed item #${doneMatch.item.number} on ${doneMatch.bot.name}.`);

    // Target must not already have any item (open or closed) for this quest.
    const onTarget = matches.find((m) => m.bot.id === target.id);
    if (onTarget) return refuse(`Refused move: ${target.name} already has item #${onTarget.item.number} (${onTarget.item.status}) for quest #${questId}.`);

    const openNonCoord = matches.filter((m) => !isCoord(m.bot) && itemIsOpen(m.item.status));
    if (openNonCoord.length === 0) {
      return refuse(`No open bot item found for quest #${questId} to move. Use ./desk bots hand ${questId} '${target.name}' instead.`);
    }
    if (openNonCoord.length > 1) {
      return refuse(`Refused move: multiple open items match quest #${questId} (${openNonCoord.map((m) => `${m.bot.name} #${m.item.number}`).join(", ")}). Reconcile duplicates first.`);
    }
    const { bot: sourceBot, item: sourceItem, explicit } = openNonCoord[0];
    if (!explicit && quest.project) {
      const mentioned = reposMentioned(`${sourceItem.title} ${sourceItem.description ?? ""}`);
      if (mentioned.length && !mentioned.includes(quest.project.toLowerCase())) {
        return refuse(`Refused move: item #${sourceItem.number} on ${sourceBot.name} names ${mentioned.join(", ")} rather than ${quest.project} (ambiguous #${questId}).`);
      }
    }
    if (String(sourceItem.status || "").toLowerCase() !== "planned") {
      return refuse(`Refused move: item #${sourceItem.number} on ${sourceBot.name} is ${sourceItem.status}, not planned (only unstarted items can be moved).`);
    }
    if (hasActiveDispatch(sourceItem)) {
      return refuse(`Refused move: item #${sourceItem.number} on ${sourceBot.name} has an active worker linked.`);
    }
    if (sourceItem.chat?.id) {
      const linkedChat = (scan.chatsByBot.get(sourceBot.id) ?? []).find((c) => c.id === sourceItem.chat?.id);
      if (linkedChat && !linkedChat.home && isChatLive(linkedChat, scan.agentMap).live) {
        return refuse(`Refused move: item #${sourceItem.number} on ${sourceBot.name} is linked to a live chat.`);
      }
    }

    const expectedVersion = typeof sourceItem.version === "number" ? sourceItem.version : undefined;
    savePending(deps.home, {
      op: "move",
      quest: questId,
      target: target.name,
      targetId: target.id,
      source: sourceBot.name,
      sourceId: sourceBot.id,
      itemNumber: sourceItem.number,
      ...(sourceItem.uid ? { itemUid: sourceItem.uid } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      at: nowIso,
    });
    const caller = deps.callerOrca ?? deps.orca;
    const args = [
      "bot", "item", "reassign", String(sourceItem.number),
      "--to", `bot:${target.name}`,
      ...(expectedVersion !== undefined ? ["--expected-version", String(expectedVersion)] : []),
      ...(opts.note?.trim() ? ["--note", opts.note.trim()] : []),
    ];
    const reply = await caller(args);
    if (reply.ok) {
      clearPending(deps.home, questId);
      return {
        ok: true,
        outcome: "ok",
        op: "move",
        quest: questId,
        target: target.name,
        source: sourceBot.name,
        itemNumber: sourceItem.number,
        reason: `Moved item #${sourceItem.number} (quest #${questId}) from ${sourceBot.name} to ${target.name}.`,
      };
    }
    if (isSureHandoverRefusal(reply)) {
      clearPending(deps.home, questId);
      return refuse(`Orca refused moving item #${sourceItem.number} (quest #${questId}) to ${target.name}: ${reply.error}`);
    }
    savePending(deps.home, {
      op: "move",
      quest: questId,
      target: target.name,
      targetId: target.id,
      source: sourceBot.name,
      sourceId: sourceBot.id,
      itemNumber: sourceItem.number,
      ...(sourceItem.uid ? { itemUid: sourceItem.uid } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      at: nowIso,
      error: reply.error,
    });
    return pending(`Pending: Orca didn't confirm moving item #${sourceItem.number} (quest #${questId}) from ${sourceBot.name} to ${target.name} (${reply.error}). Check ./desk bots before retrying.`);
  });
}

// ---- CLI parser for `./desk bots ...`

export type BotsCliParsed =
  | { action: "list"; json: boolean }
  | { action: "setup"; bot: string; opts: SetupOptions; json: boolean }
  | { action: "hand"; quest: number; bot: string; opts: HandOptions; json: boolean }
  | { action: "move"; quest: number; bot: string; opts: MoveOptions; json: boolean };

function parseQuestArg(raw: string | undefined): number {
  const m = /^#?(\d+)$/.exec((raw ?? "").trim());
  const n = m ? Number(m[1]) : 0;
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid quest number: ${raw || "(missing)"}`);
  return n;
}

export function parseBotsCli(args: string[]): BotsCliParsed {
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  const sub = rest[0];
  if (!sub) return { action: "list", json };

  const takeFlags = (tokens: string[], valued: Set<string>, bools: Set<string>) => {
    const flags: Record<string, string | boolean> = {};
    const pos: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (bools.has(t)) flags[t] = true;
      else if (valued.has(t)) {
        const v = tokens[++i];
        if (v === undefined || v.startsWith("-")) throw new Error(`Missing value for ${t}.`);
        flags[t] = v;
      } else if (t.startsWith("-")) {
        throw new Error(`Unknown option: ${t}`);
      } else {
        pos.push(t);
      }
    }
    return { flags, pos };
  };

  if (sub === "setup") {
    const { flags, pos } = takeFlags(rest.slice(1), new Set(["--repo", "--role", "--agent", "--model", "--effort", "--limits", "--ask", ...ANSWER_FLAGS, ...OPTIONAL_ANSWER_FLAGS]), new Set());
    if (pos.length !== 1) throw new Error("Use: desk bots setup <bot> --repo <owner/repo> [--role ...] [--agent ...] [--model ...] [--effort ...] [--limits ...] [--ask ...] [--context ... --auto-wake yes|no --groups <names|none> --authority ...] [--wake-on ...] [--strict-projects yes|no] [--clyde-name ...]");
    const answers = parseAnswers(flags);
    if (typeof flags["--repo"] !== "string") throw new Error("Pass --repo <owner/repo>.");
    return {
      action: "setup",
      bot: pos[0],
      json,
      opts: {
        repo: flags["--repo"],
        ...(typeof flags["--role"] === "string" ? { role: flags["--role"] } : {}),
        ...(typeof flags["--agent"] === "string" ? { agent: flags["--agent"] } : {}),
        ...(typeof flags["--model"] === "string" ? { model: flags["--model"] } : {}),
        ...(typeof flags["--effort"] === "string" ? { effort: flags["--effort"] } : {}),
        ...(typeof flags["--limits"] === "string" ? { limits: flags["--limits"] } : {}),
        ...(typeof flags["--ask"] === "string" ? { ask: flags["--ask"] } : {}),
        ...(answers ? { answers } : {}),
      },
    };
  }
  if (sub === "hand") {
    const { flags, pos } = takeFlags(rest.slice(1), new Set(["--note", "--done-means"]), new Set(["--confirm-retry"]));
    if (pos.length !== 2) throw new Error("Use: desk bots hand <quest> <bot> [--note ...] [--done-means ...] [--confirm-retry]");
    return {
      action: "hand",
      quest: parseQuestArg(pos[0]),
      bot: pos[1],
      json,
      opts: {
        ...(typeof flags["--note"] === "string" ? { note: flags["--note"] } : {}),
        ...(typeof flags["--done-means"] === "string" ? { doneMeans: flags["--done-means"] } : {}),
        ...(flags["--confirm-retry"] ? { confirmRetry: true } : {}),
      },
    };
  }
  if (sub === "move") {
    const { flags, pos } = takeFlags(rest.slice(1), new Set(["--note"]), new Set(["--confirm-retry"]));
    if (pos.length !== 2) throw new Error("Use: desk bots move <quest> <bot> [--note ...] [--confirm-retry]");
    return {
      action: "move",
      quest: parseQuestArg(pos[0]),
      bot: pos[1],
      json,
      opts: {
        ...(typeof flags["--note"] === "string" ? { note: flags["--note"] } : {}),
        ...(flags["--confirm-retry"] ? { confirmRetry: true } : {}),
      },
    };
  }
  throw new Error("Use: desk bots, desk bots setup <bot> --repo <owner/repo>, desk bots hand <quest> <bot>, or desk bots move <quest> <bot>.");
}
