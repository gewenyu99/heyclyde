// Bot wrangling: SEE (readBots + claim/chat reconciliation), NOTICE (overload rule), SET UP (engineer template, backup, Clyde check),
// and HAND OVER (bots hand / bots move with all-bots all-pages dedup, live/claim guards, and pending-on-unclear reconciliation).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { brief } from "../core/bot.ts";
import {
  checkClydeAccess,
  formatBotsText,
  handQuestToBot,
  isOrcaStarterSoul,
  itemQuestIds,
  listBotItems,
  moveQuestToBot,
  noticeOverload,
  OVERLOAD_RULE,
  parseBotsCli,
  questRefs,
  readBots,
  renderEngineerSoul,
  setupEngineerBot,
} from "../core/bots.ts";
import type { Orca, Reply } from "../core/cli.ts";
import type { Quest } from "../core/wall.ts";
import { fakeClyde, onlyJson, quest, REPOS, tempDir, tempHome } from "./fakes.ts";

const NOW_ISO = "2026-12-28T15:00:00.000Z";
const NOW = Date.parse(NOW_ISO);
const agoMs = (minutes: number) => NOW - minutes * 60_000;
const agoIso = (minutes: number) => new Date(agoMs(minutes)).toISOString();

type MockBot = {
  id: string;
  name: string;
  agent: string;
  paused?: boolean;
  model?: string;
  effort?: string;
  chats: any[];
  items: any[];
  tools: any;
  errors?: { chats?: string; items?: string; itemsPage2?: string; tools?: string };
};

function makeBotOrca(config: {
  bots: MockBot[];
  agents?: any[];
  agentsError?: string;
  agentsTruncated?: boolean;
  pageSize?: number;
  repeatCursor?: boolean;
  hasMoreWithoutCursor?: boolean;
  onBotSet?: (args: string[]) => Reply;
  onItemAdd?: (args: string[]) => Reply | Promise<Reply>;
  onItemReassign?: (args: string[]) => Reply | Promise<Reply>;
}) {
  const calls: string[][] = [];
  let nextItemNumber = 100;
  const flag = (args: string[], name: string) => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const byName = (name?: string) => config.bots.find((b) => b.name.toLowerCase() === (name ?? "").toLowerCase());
  const orca: Orca = async (args) => {
    calls.push(args);
    await new Promise((r) => setTimeout(r, 1));
    const head = args.slice(0, 3).join(" ");
    if (args[0] === "bot" && args[1] === "list") {
      return {
        ok: true,
        result: {
          bots: config.bots.map((b) => ({
            id: b.id,
            name: b.name,
            agent: b.agent,
            paused: Boolean(b.paused),
            ...(b.model ? { model: b.model } : {}),
            ...(b.effort ? { effort: b.effort } : {}),
            chats: { count: b.chats.length, home: b.chats.some((c) => c.home) },
          })),
        },
      };
    }
    if (args[0] === "agent" && args[1] === "list") {
      if (config.agentsError) return { ok: false, sure: true, error: config.agentsError };
      return { ok: true, result: { agents: structuredClone(config.agents ?? []), truncated: Boolean(config.agentsTruncated) } };
    }
    if (args[0] === "bot" && args[1] === "chats" && args[2] !== "open") {
      const b = byName(flag(args, "--bot"));
      if (!b) return { ok: false, sure: true, error: "Bot not found." };
      if (b.errors?.chats) return { ok: false, sure: true, error: b.errors.chats };
      return { ok: true, result: { bot: b.name, chats: structuredClone(b.chats) } };
    }
    if (head === "bot item list") {
      const b = byName(flag(args, "--bot"));
      if (!b) return { ok: false, sure: true, error: "Bot not found." };
      if (b.errors?.items) return { ok: false, sure: true, error: b.errors.items };
      const all = args.includes("--all");
      const cursor = flag(args, "--cursor");
      const filtered = all ? b.items : b.items.filter((i) => !["done", "completed", "canceled", "cancelled"].includes(i.status));
      const size = config.pageSize ?? 100;
      const start = cursor ? Number(cursor.replace(/^p/, "")) : 0;
      if (start > 0 && b.errors?.itemsPage2) return { ok: false, sure: true, error: b.errors.itemsPage2 };
      const page = filtered.slice(start, start + size);
      const more = start + size < filtered.length;
      const nextCursor = config.repeatCursor && more ? (cursor ?? "p0") : config.hasMoreWithoutCursor && more ? null : more ? `p${start + size}` : null;
      return {
        ok: true,
        result: {
          botId: b.id,
          botName: b.name,
          items: structuredClone(page),
          ...(config.hasMoreWithoutCursor && more ? { hasMore: true } : {}),
          ...(nextCursor ? { nextCursor } : {}),
        },
      };
    }
    if (args[0] === "bot" && args[1] === "tools") {
      const b = byName(flag(args, "--bot"));
      if (!b) return { ok: false, sure: true, error: "Bot not found." };
      if (b.errors?.tools) return { ok: false, sure: true, error: b.errors.tools };
      return { ok: true, result: structuredClone(b.tools) };
    }
    if (args[0] === "bot" && args[1] === "set") {
      return config.onBotSet ? config.onBotSet(args) : { ok: true, result: {} };
    }
    if (head === "bot item add") {
      if (config.onItemAdd) return await config.onItemAdd(args);
      const forBot = flag(args, "--for")?.replace(/^bot:/, "");
      const target = byName(forBot);
      if (!target) return { ok: false, sure: true, error: `Unknown bot ${forBot}` };
      const num = nextItemNumber++;
      const item = {
        uid: `uid-${num}`,
        number: num,
        owner: { botId: target.id, name: target.name },
        assignee: { kind: "bot", botId: target.id, name: target.name },
        title: flag(args, "--title") ?? "",
        description: flag(args, "--description") ?? null,
        doneMeans: flag(args, "--done-means") ?? "",
        status: flag(args, "--status") ?? "planned",
        version: 1,
        links: [],
        createdAt: NOW,
        updatedAt: NOW,
      };
      target.items.unshift(item);
      return { ok: true, result: { item } };
    }
    if (head === "bot item reassign") {
      if (config.onItemReassign) return await config.onItemReassign(args);
      const num = Number(args[3]);
      const toName = flag(args, "--to")?.replace(/^bot:/, "");
      const expected = Number(flag(args, "--expected-version"));
      const target = byName(toName);
      if (!target) return { ok: false, sure: true, error: `Unknown target ${toName}` };
      const src = config.bots.find((b) => b.items.some((i) => i.number === num));
      if (!src) return { ok: false, sure: true, error: `Item ${num} not found`, data: { effectsApplied: false } };
      const idx = src.items.findIndex((i) => i.number === num);
      const item = src.items[idx];
      if (Number.isFinite(expected) && item.version !== expected) {
        return { ok: false, sure: true, error: "Version conflict.", data: { effectsApplied: false } };
      }
      src.items.splice(idx, 1);
      const moved = { ...item, owner: { botId: target.id, name: target.name }, assignee: { kind: "bot", botId: target.id, name: target.name }, version: item.version + 1, updatedAt: NOW };
      target.items.unshift(moved);
      return { ok: true, result: { item: moved } };
    }
    return { ok: true, result: {} };
  };
  return { orca, calls };
}

function makeItem(num: number, bot: { id: string; name: string }, more: Record<string, unknown> = {}) {
  return {
    uid: `uid-${num}`,
    number: num,
    owner: { botId: bot.id, name: bot.name },
    assignee: { kind: "bot", botId: bot.id, name: bot.name },
    title: `Item ${num}`,
    description: null,
    doneMeans: "Done",
    status: "planned",
    chat: { id: `home-${bot.id}`, kind: "home", title: "Home" },
    question: null,
    wait: null,
    links: [],
    version: 1,
    createdAt: agoMs(10),
    updatedAt: agoMs(5),
    closedAt: null,
    ...more,
  };
}

function threeBots(): MockBot[] {
  const clyde = { id: "bot-clyde", name: "Clyde" };
  const web = { id: "bot-web", name: "Web Engineer" };
  const app = { id: "bot-app", name: "App Engineer" };
  return [
    {
      ...clyde,
      agent: "claude",
      chats: [{ id: "chat-clyde-home", title: "Home", home: true, closed: false, lastTurn: { state: "settled", at: agoMs(2) }, lastActivityAt: agoMs(2), lastAsked: "Check bots", lastSaid: "All checked" }],
      items: [makeItem(10, clyde, { title: "#42 Kettle status dashboard", status: "in_progress" })],
      tools: { agent: "claude", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} },
    },
    {
      ...web,
      agent: "antigravity",
      chats: [
        { id: "chat-web-home", title: "Home", home: true, closed: false, lastTurn: { state: "settled", at: agoMs(4) }, lastActivityAt: agoMs(4), lastAsked: "Hi", lastSaid: "Ready" },
        { id: "chat-web-42", title: "Clyde #42 kettle dashboard", home: false, closed: false, lastTurn: { state: "open", at: agoMs(1) }, lastActivityAt: agoMs(1), lastAsked: "Run #42", lastSaid: null },
      ],
      items: [
        makeItem(21, web, { title: "Clyde #42 · kettle dashboard", status: "in_progress", createdAt: agoMs(20) }),
        makeItem(22, web, { title: "Clyde #43 · release check", status: "needs_you", question: { gist: "Approve deploy?", asked: { at: agoMs(12) } }, createdAt: agoMs(25) }),
        makeItem(23, web, { title: "Clyde #44 · polish docs", status: "planned", createdAt: agoMs(45) }),
        makeItem(24, web, { title: "Clyde #45 · fix flaky test", status: "planned", createdAt: agoMs(15) }),
        makeItem(25, web, { title: "Clyde #46 · update icon", status: "planned", createdAt: agoMs(5) }),
      ],
      tools: { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} },
    },
    {
      ...app,
      agent: "antigravity",
      chats: [{ id: "chat-app-home", title: "Home", home: true, closed: false, lastTurn: { state: "settled", at: agoMs(3) }, lastActivityAt: agoMs(3), lastAsked: "Start #47", lastSaid: "Blocked on Clyde" }],
      items: [makeItem(30, app, { title: "Clyde #47 · toaster companion", status: "needs_you", question: { gist: "Connect Clyde MCP", asked: { at: agoMs(8) } }, createdAt: agoMs(9) })],
      tools: { agent: "antigravity", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} },
    },
  ];
}

// ---- Pure parsing, overload, and Clyde reachability tests

test("questRefs extracts Clyde quest numbers strictly without matching GitHub issues, PRs, hex codes, or substrings", () => {
  assert.deepEqual(questRefs("Clyde #42 kettle dashboard"), [42]);
  assert.deepEqual(questRefs("[#42] Kettle dashboard"), [42]);
  assert.deepEqual(questRefs("Clyde: #42 · fix"), [42]);
  assert.deepEqual(questRefs("Clyde quest #42 and quest #7"), [42, 7]);
  assert.deepEqual(questRefs("#77 archive parser fix"), [77]);
  assert.deepEqual(questRefs("Fix acme/kettle#12 and toaster#7"), []);
  assert.deepEqual(questRefs("See issue #15, issues #16, PR #17, pull #18, MR #19, pull request #20"), []);
  assert.deepEqual(questRefs("Color #42ffff or #0"), []);
  assert.deepEqual(questRefs("#4200 big quest"), [4200]);
  assert.ok(!questRefs("#4200 big quest").includes(42));
});

test("noticeOverload enforces the single written OVERLOAD_RULE, joins both reasons, returns null on unreadable items, and suggests only", () => {
  assert.deepEqual(OVERLOAD_RULE, { notStartedCount: 3, notStartedMinutes: 30 });
  assert.equal(noticeOverload(null, null), null, "never guesses when items failed to read");
  assert.equal(noticeOverload({ needs_you: 1, in_progress: 2, waiting: 1, planned: 2, other: 0 }, { number: 1, title: "A", createdAt: agoMs(29), ageMinutes: 29 }), null);
  const byCount = noticeOverload({ needs_you: 0, in_progress: 0, waiting: 0, planned: 3, other: 0 }, { number: 1, title: "A", createdAt: agoMs(5), ageMinutes: 5 });
  assert.ok(byCount && /3 items not started/i.test(byCount.reason) && /suggest|consider|move|bot/i.test(byCount.suggestion));
  const byAge = noticeOverload({ needs_you: 0, in_progress: 0, waiting: 0, planned: 1, other: 0 }, { number: 1, title: "A", createdAt: agoMs(30), ageMinutes: 30 });
  assert.ok(byAge && /30m/.test(byAge.reason));
  const byBoth = noticeOverload({ needs_you: 0, in_progress: 0, waiting: 0, planned: 4, other: 0 }, { number: 1, title: "A", createdAt: agoMs(45), ageMinutes: 45 });
  assert.ok(byBoth && /4 items not started/i.test(byBoth.reason) && /45m/.test(byBoth.reason));
});

test("checkClydeAccess distinguishes antigravity missing Clyde MCP, signed-out, disabled, problems, and working own/inherited tools", () => {
  const missing = checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } }, "App Engineer", "antigravity");
  assert.equal(missing.state, "missing");
  assert.match(missing.detail, /Bot settings → Tools/i);
  assert.match(missing.detail, /heyclyde\.me\/mcp/i);

  const ownReady = checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} } }, "Web Engineer", "antigravity");
  assert.equal(ownReady.state, "ready");

  const ownDisabled = checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", enabled: false, signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} } }, "Web Engineer", "antigravity");
  assert.equal(ownDisabled.state, "missing");

  const ownSignedOut = checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "needs-sign-in" } }], inherited: [], hostMcpServers: false, problems: {} } }, "Web Engineer", "antigravity");
  assert.equal(ownSignedOut.state, "needs-signin");

  const unrelatedUrl = checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ name: "my_clyde_docs", detail: "https://docs.example.com/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} } }, "Web Engineer", "antigravity");
  assert.equal(unrelatedUrl.state, "missing");

  const claudeInherited = checkClydeAccess({ ok: true, result: { agent: "claude", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } }, "Clyde", "claude");
  assert.equal(claudeInherited.state, "ready");

  const inheritedSignedOut = checkClydeAccess({ ok: true, result: { agent: "claude", own: [], inherited: [{ name: "clyde", signIn: { state: "signed-out" } }], hostMcpServers: false, problems: {} } }, "Clyde", "claude");
  assert.equal(inheritedSignedOut.state, "needs-signin");

  const antigravityHostOn = checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [], inherited: [{ name: "clyde" }], hostMcpServers: true, problems: {} } }, "App Engineer", "antigravity");
  assert.equal(antigravityHostOn.state, "ready");

  const problemById = checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ id: "srv-1", name: "orca_clyde", detail: "https://heyclyde.me/mcp" }], inherited: [], hostMcpServers: false, problems: { "srv-1": "failed to start" } } }, "App Engineer", "antigravity");
  assert.equal(problemById.state, "problem");

  const secondWorking = checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ name: "old_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-out" } }, { name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} } }, "App Engineer", "antigravity");
  assert.equal(secondWorking.state, "ready");

  const unknown = checkClydeAccess({ ok: false, sure: true, error: "Orca offline" }, "App Engineer", "antigravity");
  assert.equal(unknown.state, "unknown");
});

// ---- SEE: readBots & live-chat vs quest-claim reconciliation

test("readBots aggregates 3 bots, reconciles lapsed quest with live chat so it never shows as stopped, and emits plain JSON", async () => {
  const bots = threeBots();
  const quests = [
    // Board shows quest #42 stopped_at after lease lapse, while Web Engineer has a live working chat on #42!
    quest(42, { state: "open", stopped_at: agoIso(5), started_at: agoIso(20), title: "Kettle dashboard" }),
    // Board shows quest #43 claimed by web-engineer with no live chat
    quest(43, { state: "claimed", claimed_by: "web-engineer", title: "Release check" }),
    // Generic claim by "claude" must not be misattributed to App Engineer
    quest(48, { state: "claimed", claimed_by: "claude", title: "Other machine work" }),
  ];
  const { clyde } = fakeClyde(quests, () => NOW);
  const { orca } = makeBotOrca({
    bots,
    agents: [
      { orcaSessionId: "chat-web-42", kind: "chat", agent: "antigravity", state: "working", title: "Clyde #42 kettle dashboard" },
      { orcaSessionId: "chat-clyde-home", kind: "chat", agent: "claude", state: "done", title: "Clyde" },
    ],
  });
  const home = tempHome();
  home.change((s) => void (s.bots = { "bot-web": { id: "bot-web", name: "Web Engineer", folder: "/tmp/web", repo: "acme/web", agent: "antigravity", model: "gemini-neon", effort: "xhigh", updatedAt: NOW_ISO } }));
  // Malformed timestamp on one planned item must not produce NaN in onlyJson()
  bots[1].items.push(makeItem(26, { id: "bot-web", name: "Web Engineer" }, { title: "Bad date", status: "planned", createdAt: "not-a-date", updatedAt: null }));

  const data = onlyJson(await readBots({ clyde, orca, home, now: () => new Date(NOW) }));
  assert.equal(data.bots.length, 3);
  const web = data.bots.find((b) => b.name === "Web Engineer")!;
  assert.equal(web.agent, "antigravity");
  assert.equal(web.model, "gemini-neon");
  assert.equal(web.effort, "xhigh");
  assert.equal(web.liveChats.length, 1);
  assert.equal(web.liveChats[0].id, "chat-web-42");
  assert.equal(web.liveChats[0].questId, 42);
  assert.equal(web.liveChats[0].boardMismatch, "live chat active (board shows stopped)");
  assert.equal(web.counts?.needs_you, 1);
  assert.equal(web.counts?.in_progress, 1);
  assert.equal(web.counts?.planned, 4);
  assert.equal(web.oldestNotStarted?.number, 23);
  assert.equal(web.oldestNotStarted?.ageMinutes, 45);
  assert.ok(web.overload && /4 items not started/.test(web.overload.reason) && /45m/.test(web.overload.reason));
  assert.deepEqual(web.claimedNoLiveChat.map((q) => q.id), [43]);

  const app = data.bots.find((b) => b.name === "App Engineer")!;
  assert.equal(app.clydeAccess.state, "missing");
  assert.deepEqual(app.claimedNoLiveChat, [], "generic claude claim is not misattributed");

  const text = formatBotsText(data);
  assert.match(text, /Web Engineer/);
  assert.match(text, /OVERLOADED/);
  assert.match(text, /live chat active/i);
  assert.match(text, /Bot settings → Tools/);
});

test("readBots trusts non-truncated agent list 'done' over stale lastTurn 'open', and surfaces per-bot read failures without showing empty", async () => {
  const bots = threeBots();
  // Stale lastTurn open, but agent list says done -> must NOT show as live!
  bots[0].chats[0].lastTurn = { state: "open", at: agoMs(10) };
  // Partial failures on bot 1 & bot 2
  bots[1].errors = { chats: "chats timed out", itemsPage2: "page 2 failed" };
  bots[2].errors = { tools: "tools RPC error" };
  const { clyde } = fakeClyde([], () => NOW);
  const { orca } = makeBotOrca({
    bots,
    pageSize: 2,
    agents: [{ orcaSessionId: "chat-clyde-home", kind: "chat", agent: "claude", state: "done", title: "Clyde" }],
  });
  const data = onlyJson(await readBots({ clyde: async () => { throw new Error("Board 503"); }, orca, home: tempHome(), now: () => new Date(NOW) }));
  assert.match(data.boardError ?? "", /Board 503/);
  const clydeBot = data.bots.find((b) => b.name === "Clyde")!;
  assert.equal(clydeBot.liveChats.length, 0, "done agent overrides stale open turn");
  const web = data.bots.find((b) => b.name === "Web Engineer")!;
  assert.equal(web.liveChats, null);
  assert.match(web.errors.chats ?? "", /chats timed out/);
  assert.equal(web.counts, null);
  assert.equal(web.overload, null);
  assert.match(web.errors.items ?? "", /page 2 failed/);
  const app = data.bots.find((b) => b.name === "App Engineer")!;
  assert.equal(app.clydeAccess.state, "unknown");
  assert.match(app.errors.tools ?? "", /tools RPC error/);
  // Clyde's items still loaded cleanly despite Web Engineer failing
  assert.equal(clydeBot.counts?.in_progress, 1);
});

test("brief never shows a quest under Stopped or didn't start when a live bot chat or live desk workspace chat is working on it", async () => {
  const bots = threeBots();
  const quests = [
    quest(42, { state: "open", stopped_at: agoIso(5), started_at: agoIso(30), title: "Live bot quest" }),
    quest(49, { state: "open", stopped_at: agoIso(5), started_at: agoIso(30), title: "Live desk quest" }),
    quest(50, { state: "open", stopped_at: agoIso(5), started_at: agoIso(30), title: "Truly stopped quest" }),
  ];
  const { clyde } = fakeClyde(quests, () => NOW);
  const { orca } = makeBotOrca({
    bots,
    agents: [
      { orcaSessionId: "chat-web-42", kind: "chat", agent: "antigravity", state: "working", title: "Clyde #42 kettle dashboard" },
      { orcaSessionId: "desk-chat-49", kind: "chat", agent: "claude", state: "working", worktreeId: "r::/ws/q49-live-desk" },
    ],
  });
  const home = tempHome();
  home.change((s) => void (s.launches.l49 = { id: "l49", quest: 49, title: "Live desk quest", startedAt: agoIso(30), from: "desk", phase: "started", name: "q49-live-desk", workspace: "/ws/q49-live-desk", chat: "desk-chat-49" }));
  const text = await brief({ clyde, orca, home, repos: REPOS, now: () => new Date(NOW) });
  assert.match(text, /Stopped or didn't start: 1\n  #50 Truly stopped quest/);
  assert.match(text, /Being worked on:[\s\S]*#42 Live bot quest/);
  assert.match(text, /Being worked on:[\s\S]*#49 Live desk quest/);
});

// ---- Pagination fail-closed tests

test("listBotItems paginates all pages, deduplicates shifted items, and fails closed on hasMore-without-cursor or cursor loop", async () => {
  const bots = threeBots();
  const { orca } = makeBotOrca({ bots, pageSize: 2 });
  const ok = await listBotItems(orca, "Web Engineer", { all: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.items.length, 5);

  const looped = makeBotOrca({ bots, pageSize: 2, repeatCursor: true });
  const loopRes = await listBotItems(looped.orca, "Web Engineer", { all: true });
  assert.equal(loopRes.ok, false);

  const missingCursor = makeBotOrca({ bots, pageSize: 2, hasMoreWithoutCursor: true });
  const mcRes = await listBotItems(missingCursor.orca, "Web Engineer", { all: true });
  assert.equal(mcRes.ok, false);
});

// ---- SET UP: engineer template, backup, no-overwrite, symlink & coordinator safety, Clyde check

test("renderEngineerSoul is completely generic (no unresolved placeholders or local paths) and includes required sections", () => {
  const soul = renderEngineerSoul({ name: "Web Engineer", repo: "acme/web", role: "Acme web storefront" });
  assert.match(soul, /^# Web Engineer\n/);
  assert.match(soul, /acme\/web/);
  assert.match(soul, /## Taking work/);
  assert.match(soul, /## Delivery/);
  assert.match(soul, /## My checklist/);
  assert.match(soul, /## Working with the owner/);
  assert.doesNotMatch(soul, /\{\{[A-Z_]+\}\}|\/Users\/|\/home\/|~\//);
});

test("setupEngineerBot fills starter SOUL.md with one-time backup, preserves user edits & 1-section custom SOUL.md, and checks Clyde MCP", async () => {
  const root = tempDir();
  const webDir = join(root, "web-engineer"), appDir = join(root, "app-engineer"), customDir = join(root, "custom-engineer");
  mkdirSync(webDir), mkdirSync(appDir), mkdirSync(customDir);
  const starter = "# Web Engineer\n\nEngineer for acme/web.\n\n## How I work\n\n- Watches: issues\n\n## Never\n\n- Change anything until my owner says I can. I start by reading and reporting only.\n";
  assert.equal(isOrcaStarterSoul(starter), true);
  assert.equal(isOrcaStarterSoul("# Custom Bot\n\nMy own short custom instructions.\n"), false);
  writeFileSync(join(webDir, "bot.json"), JSON.stringify({ id: "bot-web", name: "Web Engineer", avatar: "mascot:L2" }));
  writeFileSync(join(webDir, "SOUL.md"), starter);
  writeFileSync(join(appDir, "bot.json"), JSON.stringify({ id: "bot-app", name: "App Engineer", avatar: "upload:123" }));
  writeFileSync(join(appDir, "SOUL.md"), "");
  writeFileSync(join(customDir, "bot.json"), JSON.stringify({ id: "bot-custom", name: "Custom Engineer" }));
  writeFileSync(join(customDir, "SOUL.md"), "# Custom Engineer\n\nHand-written single-section instructions.\n");

  const bots = [
    ...threeBots(),
    { id: "bot-custom", name: "Custom Engineer", agent: "claude", chats: [], items: [], tools: { agent: "claude", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } },
  ];
  const { orca, calls } = makeBotOrca({ bots });
  const home = tempHome();

  // Refuses missing bot & coordinator bot & bad repo
  await assert.rejects(setupEngineerBot({ orca, home }, "Missing Bot", { repo: "acme/web" }, root), /no bot called Missing Bot/i);
  await assert.rejects(setupEngineerBot({ orca, home }, "Clyde", { repo: "acme/web" }, root), /coordinator|setup Clyde/i);
  await assert.rejects(setupEngineerBot({ orca, home }, "Web Engineer", { repo: "not-a-repo" }, root), /owner\/repo/i);

  // First setup on starter SOUL.md -> backs up starter, writes template, records model, reports ready Clyde & manual avatar step
  const res1 = await setupEngineerBot({ orca, home }, "Web Engineer", { repo: "acme/web", agent: "antigravity", model: "gemini-neon", effort: "xhigh" }, root);
  assert.equal(readFileSync(join(webDir, "SOUL.before-clyde-setup.md"), "utf8"), starter);
  assert.match(readFileSync(join(webDir, "SOUL.md"), "utf8"), /## My checklist/);
  assert.match(res1.text, /Clyde connection: ready/i);
  assert.match(res1.text, /Upload.*engineer-yellow\.png/i);
  assert.ok(calls.some((c) => c.join(" ") === "bot set --bot Web Engineer --agent antigravity --model gemini-neon --effort xhigh"));

  // User edits SOUL.md -> second setup preserves SOUL.md AND still updates model metadata in state.bots[id]
  writeFileSync(join(webDir, "SOUL.md"), "# Web Engineer\n\nOwner customized.\n");
  const res2 = await setupEngineerBot({ orca, home }, "Web Engineer", { repo: "acme/web", model: "gemini-pro" }, root);
  assert.equal(readFileSync(join(webDir, "SOUL.md"), "utf8"), "# Web Engineer\n\nOwner customized.\n");
  assert.equal(readFileSync(join(webDir, "SOUL.before-clyde-setup.md"), "utf8"), starter, "original backup preserved");
  assert.match(res2.text, /kept as is/i);
  assert.equal(home.read().bots?.["bot-web"]?.model, "gemini-pro");

  // Empty SOUL.md on first run -> second run must NOT write v1 template into backup!
  const appRes = await setupEngineerBot({ orca, home }, "App Engineer", { repo: "acme/app" }, root);
  assert.equal(existsSync(join(appDir, "SOUL.before-clyde-setup.md")), false);
  assert.equal(appRes.clydeReady, false);
  assert.match(appRes.text, /NOT READY/i);
  assert.match(appRes.text, /Bot settings → Tools/i);
  await setupEngineerBot({ orca, home }, "App Engineer", { repo: "acme/app" }, root);
  assert.equal(existsSync(join(appDir, "SOUL.before-clyde-setup.md")), false, "must not back up our own v1 template");

  // Single-section pre-existing custom SOUL.md -> preserved on BOTH run #1 and run #2 (hash NOT saved)
  await setupEngineerBot({ orca, home }, "Custom Engineer", { repo: "acme/custom" }, root);
  assert.equal(readFileSync(join(customDir, "SOUL.md"), "utf8"), "# Custom Engineer\n\nHand-written single-section instructions.\n");
  assert.equal(home.read().bots?.["bot-custom"]?.soul, undefined);
  await setupEngineerBot({ orca, home }, "Custom Engineer", { repo: "acme/custom" }, root);
  assert.equal(readFileSync(join(customDir, "SOUL.md"), "utf8"), "# Custom Engineer\n\nHand-written single-section instructions.\n");
});

test("setupEngineerBot refuses symlinked SOUL.md and leaves SOUL.md untouched when orca bot set fails", async () => {
  const root = tempDir(), botDir = join(root, "sym"), outside = join(tempDir(), "outside.md");
  mkdirSync(botDir);
  writeFileSync(outside, "secret");
  writeFileSync(join(botDir, "bot.json"), JSON.stringify({ id: "bot-web", name: "Web Engineer" }));
  symlinkSync(outside, join(botDir, "SOUL.md"));
  const { orca } = makeBotOrca({ bots: threeBots() });
  await assert.rejects(setupEngineerBot({ orca, home: tempHome() }, "Web Engineer", { repo: "acme/web" }, root), /symlink/i);

  const root2 = tempDir(), botDir2 = join(root2, "web");
  mkdirSync(botDir2);
  writeFileSync(join(botDir2, "bot.json"), JSON.stringify({ id: "bot-web", name: "Web Engineer" }));
  writeFileSync(join(botDir2, "SOUL.md"), "");
  const failing = makeBotOrca({ bots: threeBots(), onBotSet: () => ({ ok: false, sure: true, error: "bad model" }) });
  await assert.rejects(setupEngineerBot({ orca: failing.orca, home: tempHome() }, "Web Engineer", { repo: "acme/web", model: "nope" }, root2), /bad model/);
  assert.equal(readFileSync(join(botDir2, "SOUL.md"), "utf8"), "");
});

// ---- HAND OVER: exhaustive refusals, pending reconciliation, concurrency

test("handQuestToBot checks all bots and all pages (closed included), allows coordinator tracking/canceled offer, and refuses every bad case", async () => {
  const bots = threeBots();
  // Put a closed done item for #150 on page 2 of Web Engineer (pageSize 2)
  bots[1].items.push(makeItem(29, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #150 · already finished", status: "done" }));
  // Put an item on Web Engineer whose description mentions quest #151 in prose -> must NOT collide with #151!
  bots[1].items.push(makeItem(28, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #152 · follow up", description: "Clyde quest #152\nFollow-up to quest #151", status: "planned" }));
  // Put a canceled offer item for #151 on Clyde (coordinator) -> must NOT block handing #151 to Web Engineer!
  bots[0].items.push(makeItem(11, { id: "bot-clyde", name: "Clyde" }, { title: "#151 Ready to hand", status: "canceled" }));
  // Put a done item for #153 on Clyde -> MUST block handing #153!
  bots[0].items.push(makeItem(12, { id: "bot-clyde", name: "Clyde" }, { title: "#153 Done by Clyde", status: "done" }));
  // Put a live Home chat on App Engineer working on #154
  bots[2].chats[0].lastAsked = "Work on Clyde quest #154";
  // Put a live chat on Clyde itself (caller) mentioning #151 -> must NOT self-block!
  bots[0].chats[0].lastAsked = "Hand #151 to Web Engineer";

  const quests = [
    quest(150, { title: "Done on page 2", project: "acme/web" }),
    quest(151, { title: "Ready to hand", project: "acme/web" }),
    quest(153, { title: "Done by Clyde", project: "acme/web" }),
    quest(154, { title: "Live Home chat quest", project: "acme/app" }),
    quest(155, { title: "Only you quest", only_you: true, project: "acme/web" }),
    quest(156, { title: "Claimed quest", state: "claimed", claimed_by: "someone", project: "acme/web" }),
    quest(157, { title: "Elsewhere quest", elsewhere: "other-mac", project: "acme/web" }),
    quest(158, { title: "Desk live workspace quest", project: "acme/web" }),
  ];
  const { clyde } = fakeClyde(quests, () => NOW);
  const { orca, calls } = makeBotOrca({
    bots,
    pageSize: 2,
    agents: [
      { orcaSessionId: "chat-clyde-home", kind: "chat", agent: "claude", state: "working", title: "Clyde" },
      { orcaSessionId: "chat-app-home", kind: "chat", agent: "antigravity", state: "working", title: "App Engineer" },
      { orcaSessionId: "desk-158", kind: "chat", agent: "claude", state: "working", worktreeId: "r::/ws/q158-desk" },
    ],
  });
  const home = tempHome();
  home.change((s) => {
    s.bot = { name: "Clyde", folder: "/tmp/clyde", offered: [] };
    s.launches.l158 = { id: "l158", quest: 158, title: "Desk live", startedAt: agoIso(20), from: "desk", phase: "started", name: "q158-desk", workspace: "/ws/q158-desk", chat: "desk-158" };
  });
  const deps = { clyde, orca, callerOrca: orca, home, callerSessionId: "chat-clyde-home", now: () => new Date(NOW) };

  // Refusals:
  assert.equal((await handQuestToBot(deps, 151, "App Engineer")).outcome, "refused", "missing Clyde MCP refused");
  assert.match((await handQuestToBot(deps, 151, "App Engineer")).reason, /Bot settings → Tools/i);
  assert.equal((await handQuestToBot(deps, 150, "Web Engineer")).outcome, "refused", "page-2 closed duplicate refused");
  assert.equal((await handQuestToBot(deps, 153, "Web Engineer")).outcome, "refused", "done on coordinator refused");
  assert.equal((await handQuestToBot(deps, 154, "Web Engineer")).outcome, "refused", "live Home chat refused");
  assert.equal((await handQuestToBot(deps, 155, "Web Engineer")).outcome, "refused", "only_you refused");
  assert.equal((await handQuestToBot(deps, 156, "Web Engineer")).outcome, "refused", "held claim refused");
  assert.equal((await handQuestToBot(deps, 157, "Web Engineer")).outcome, "refused", "elsewhere refused");
  assert.equal((await handQuestToBot(deps, 158, "Web Engineer")).outcome, "refused", "live desk workspace chat refused");
  assert.equal(calls.filter((c) => c.slice(0, 3).join(" ") === "bot item add").length, 0);

  // Success on #151 (ignores prose mention in #152, ignores Clyde's canceled offer, ignores Clyde caller chat!)
  const handed = await handQuestToBot(deps, 151, "Web Engineer");
  assert.equal(handed.outcome, "ok");
  assert.equal(handed.itemNumber, 100);
  assert.equal(home.read().handovers?.["151"], undefined, "pending cleared on confirmed ok");

  // Second hand of #151 now refuses as duplicate!
  const dup = await handQuestToBot(deps, 151, "Web Engineer");
  assert.equal(dup.outcome, "refused");
  assert.match(dup.reason, /#100|duplicate|already/i);
});

test("moveQuestToBot enforces planned-only, no live chat, no held claim, no active dispatch, cross-repo safety, and --expected-version", async () => {
  const bots = threeBots();
  // Give App Engineer a working Clyde tool so target is eligible
  bots[2].tools = { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} };
  bots[1].items.push(
    makeItem(41, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #161 · planned movable", status: "planned", version: 3 }),
    makeItem(42, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #162 · working worker", status: "planned", version: 2, links: [{ kind: "dispatch", ref: "ctx_1", state: "working" }] }),
    makeItem(43, { id: "bot-web", name: "Web Engineer" }, { title: "#163 Fix dark mode in acme/other", status: "planned", version: 1 }),
  );
  const quests = [
    quest(43, { title: "Needs you item", project: "acme/web" }),
    quest(42, { title: "Live chat item", project: "acme/web" }),
    quest(161, { title: "Movable quest", project: "acme/web" }),
    quest(162, { title: "Dispatch worker quest", project: "acme/web" }),
    quest(163, { title: "Web quest 163", project: "acme/web" }),
    quest(164, { title: "No item yet", project: "acme/web" }),
  ];
  const { clyde } = fakeClyde(quests, () => NOW);
  const { orca, calls } = makeBotOrca({
    bots,
    agents: [{ orcaSessionId: "chat-web-42", kind: "chat", agent: "antigravity", state: "working", title: "Clyde #42 kettle dashboard" }],
  });
  const deps = { clyde, orca, callerOrca: orca, home: tempHome(), now: () => new Date(NOW) };

  assert.equal((await moveQuestToBot(deps, 43, "App Engineer")).outcome, "refused", "needs_you item refused");
  assert.equal((await moveQuestToBot(deps, 42, "App Engineer")).outcome, "refused", "live chat / in_progress item refused");
  assert.equal((await moveQuestToBot(deps, 162, "App Engineer")).outcome, "refused", "working dispatch link refused");
  assert.equal((await moveQuestToBot(deps, 163, "App Engineer")).outcome, "refused", "bare #163 naming different repo refused");
  assert.equal((await moveQuestToBot(deps, 164, "App Engineer")).outcome, "refused", "no open item refused");
  assert.equal((await moveQuestToBot(deps, 161, "Web Engineer")).outcome, "refused", "already on target refused");

  const moved = await moveQuestToBot(deps, 161, "App Engineer", { note: "Rebalance" });
  assert.equal(moved.outcome, "ok");
  const call = calls.find((c) => c.slice(0, 3).join(" ") === "bot item reassign")!;
  assert.equal(call[3], "41");
  assert.ok(call.includes("--expected-version") && call[call.indexOf("--expected-version") + 1] === "3");
  assert.ok(call.includes("--to") && call[call.indexOf("--to") + 1] === "bot:App Engineer");
});

test("pending reconciliation handles lost replies & unknown errors on hand and move without false settlement or blind retries", async () => {
  const bots = threeBots();
  bots[2].tools = { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} };
  bots[1].items.push(makeItem(50, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #171 · move pending", status: "planned", version: 2 }));
  const quests = [quest(170, { title: "Hand pending", project: "acme/web" }), quest(171, { title: "Move pending", project: "acme/web" })];
  const { clyde } = fakeClyde(quests, () => NOW);

  // 1. Hand hits unknown INTERNAL_ERROR (no effectsApplied) -> stays pending (A17)!
  let addBehavior: "unknown" | "lost-committed" | "ok" = "unknown";
  let reassignBehavior: "lost-unmoved" | "lost-moved" | "ok" = "lost-unmoved";
  const mock = makeBotOrca({
    bots,
    onItemAdd: async (args) => {
      if (addBehavior === "unknown") return { ok: false, sure: true, code: "INTERNAL_ERROR", error: "db busy" };
      if (addBehavior === "lost-committed") {
        bots[1].items.unshift(makeItem(200, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #170 · Hand pending", status: "planned" }));
        return { ok: false, sure: false, error: "timed out" };
      }
      bots[1].items.unshift(makeItem(201, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #170 · Hand pending", status: "planned" }));
      return { ok: true, result: { item: bots[1].items[0] } };
    },
    onItemReassign: async () => {
      if (reassignBehavior === "lost-unmoved") return { ok: false, sure: false, error: "socket closed" };
      if (reassignBehavior === "lost-moved") {
        const it = bots[1].items.splice(bots[1].items.findIndex((i) => i.number === 50), 1)[0];
        bots[2].items.unshift({ ...it, owner: { botId: "bot-app", name: "App Engineer" }, assignee: { kind: "bot", botId: "bot-app", name: "App Engineer" }, version: 3 });
        return { ok: false, sure: false, error: "socket closed" };
      }
      const it = bots[1].items.splice(bots[1].items.findIndex((i) => i.number === 50), 1)[0];
      bots[2].items.unshift({ ...it, owner: { botId: "bot-app", name: "App Engineer" }, assignee: { kind: "bot", botId: "bot-app", name: "App Engineer" }, version: 3 });
      return { ok: true, result: { item: bots[2].items[0] } };
    },
  });
  const home = tempHome();
  const deps = { clyde, orca: mock.orca, callerOrca: mock.orca, home, now: () => new Date(NOW) };

  const h1 = await handQuestToBot(deps, 170, "Web Engineer");
  assert.equal(h1.outcome, "pending", "unknown INTERNAL_ERROR must stay pending (A17)");
  assert.ok(home.read().handovers?.["170"]);

  // Without --confirm-retry, stays pending
  const h2 = await handQuestToBot(deps, 170, "Web Engineer");
  assert.equal(h2.outcome, "pending");
  assert.match(h2.reason, /--confirm-retry/);

  // With --confirm-retry, retries; simulate lost-but-committed reply
  addBehavior = "lost-committed";
  const h3 = await handQuestToBot(deps, 170, "Web Engineer", { confirmRetry: true });
  assert.equal(h3.outcome, "pending");

  // Next retry EVEN WITH --confirm-retry sees item #200 landed -> reconciles & refuses duplicate!
  addBehavior = "ok";
  const h4 = await handQuestToBot(deps, 170, "Web Engineer", { confirmRetry: true });
  assert.equal(h4.outcome, "refused");
  assert.match(h4.reason, /#200|reconciled|already/i);
  assert.equal(home.read().handovers?.["170"], undefined);

  // 2. Move gets lost reply AND item stayed on Web Engineer -> MUST NOT falsely settle as moved!
  const m1 = await moveQuestToBot(deps, 171, "App Engineer");
  assert.equal(m1.outcome, "pending");
  const m2 = await moveQuestToBot(deps, 171, "App Engineer");
  assert.equal(m2.outcome, "pending", "unmoved item on sourceBot must stay pending, never falsely settle");
  assert.ok(home.read().handovers?.["171"]);

  // Fail reconciliation scan -> pending stays intact
  bots[1].errors = { items: "offline" };
  const mFail = await moveQuestToBot(deps, 171, "App Engineer", { confirmRetry: true });
  assert.equal(mFail.outcome, "refused");
  assert.ok(home.read().handovers?.["171"], "pending preserved when reconciliation scan fails");
  delete bots[1].errors;

  // Now retry with --confirm-retry where move actually lands (lost-moved) -> next call reconciles!
  reassignBehavior = "lost-moved";
  const m3 = await moveQuestToBot(deps, 171, "App Engineer", { confirmRetry: true });
  assert.equal(m3.outcome, "pending");
  const m4 = await moveQuestToBot(deps, 171, "App Engineer", { confirmRetry: true });
  assert.equal(m4.outcome, "refused");
  assert.match(m4.reason, /already on App Engineer|reconciled/i);
  assert.equal(home.read().handovers?.["171"], undefined);
});

test("concurrent bots hand calls serialize under home.locked() across commit, sure refusal, and unclear lost-reply outcomes", async () => {
  for (const mode of ["commit", "sure-refusal", "unclear"] as const) {
    const bots = threeBots();
    const { clyde } = fakeClyde([quest(180, { title: "Race quest", project: "acme/web" })], () => NOW);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let addCount = 0;
    const mock = makeBotOrca({
      bots,
      onItemAdd: async () => {
        addCount++;
        if (addCount === 1) {
          entered.resolve();
          await release.promise;
          if (mode === "sure-refusal") return { ok: false, sure: true, code: "FORBIDDEN", error: "denied", data: { effectsApplied: false } };
          if (mode === "unclear") return { ok: false, sure: false, error: "socket closed" };
        }
        const item = makeItem(300 + addCount, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #180 · Race quest", status: "planned" });
        bots[1].items.unshift(item);
        return { ok: true, result: { item } };
      },
    });
    const home = tempHome();
    const deps = { clyde, orca: mock.orca, callerOrca: mock.orca, home, now: () => new Date(NOW) };
    const p1 = handQuestToBot(deps, 180, "Web Engineer");
    await entered.promise;
    const p2 = handQuestToBot(deps, 180, "Web Engineer");
    release.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    if (mode === "commit") {
      assert.deepEqual([r1.outcome, r2.outcome].sort(), ["ok", "refused"]);
      assert.equal(addCount, 1);
    } else if (mode === "sure-refusal") {
      assert.deepEqual([r1.outcome, r2.outcome], ["refused", "ok"], "second caller proceeds cleanly after first sure refusal");
      assert.equal(addCount, 2);
    } else {
      assert.deepEqual([r1.outcome, r2.outcome], ["pending", "pending"], "second caller observes pending instead of duplicating");
      assert.equal(addCount, 1);
    }
  }
});

test("CLI ./desk bots hand --json prints valid JSON and exits 1 on refusal", () => {
  const cliPath = join(dirname(fileURLToPath(import.meta.url)), "../core/bot.ts");
  const res = spawnSync(process.execPath, [cliPath, "bots", "hand", "not-a-number", "Web Engineer", "--json"], { encoding: "utf8" });
  assert.equal(res.status, 1);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.outcome, "refused");
});

// ---- Diff Prover & Breaker regressions + proof gap closures

test("parseBotsCli parses valid subcommands and rejects missing --repo, missing flag values, and unknown options (A02)", () => {
  assert.deepEqual(parseBotsCli([]), { action: "list", json: false });
  assert.deepEqual(parseBotsCli(["--json"]), { action: "list", json: true });
  assert.deepEqual(parseBotsCli(["--json", "setup", "Web Engineer", "--repo", "acme/web", "--agent", "claude"]), {
    action: "setup",
    bot: "Web Engineer",
    json: true,
    opts: { repo: "acme/web", agent: "claude" },
  });
  assert.deepEqual(parseBotsCli(["hand", "#42", "Web Engineer", "--note", "Try it", "--confirm-retry"]), {
    action: "hand",
    quest: 42,
    bot: "Web Engineer",
    json: false,
    opts: { note: "Try it", confirmRetry: true },
  });
  assert.deepEqual(parseBotsCli(["move", "42", "App Engineer", "--note", "Rebalance", "--json"]), {
    action: "move",
    quest: 42,
    bot: "App Engineer",
    json: true,
    opts: { note: "Rebalance" },
  });
  assert.throws(() => parseBotsCli(["setup", "Web Engineer"]), /--repo/);
  assert.throws(() => parseBotsCli(["setup", "Web Engineer", "--repo"]), /Missing value/);
  assert.throws(() => parseBotsCli(["setup", "Web Engineer", "--repo", "acme/web", "--bogus", "x"]), /Unknown option/);
  assert.throws(() => parseBotsCli(["hand", "42"]), /Use: desk bots hand/);
  assert.throws(() => parseBotsCli(["move", "abc", "App Engineer"]), /Invalid quest number/);
  assert.throws(() => parseBotsCli(["unknown"]), /Use: desk bots/);
});

test("readBots suppresses claimedNoLiveChat when bot chats fail, hides stale saved model on agent switch (D28), and warns on truncated agent list (A21)", async () => {
  const bots = threeBots();
  bots[1].errors = { chats: "chats unavailable" };
  const quests = [quest(43, { state: "claimed", claimed_by: "web-engineer", title: "Release check" })];
  const { clyde } = fakeClyde(quests, () => NOW);
  const { orca } = makeBotOrca({ bots, agentsTruncated: true });
  const home = tempHome();
  // Saved setup recorded antigravity/gemini-neon, but bot.agent changed to claude -> stale model/effort must be hidden!
  bots[1].agent = "claude";
  home.change((s) => void (s.bots = { "bot-web": { id: "bot-web", name: "Web Engineer", folder: "/tmp/web", repo: "acme/web", agent: "antigravity", model: "gemini-neon", effort: "xhigh", updatedAt: NOW_ISO } }));

  const data = onlyJson(await readBots({ clyde, orca, home, now: () => new Date(NOW) }));
  assert.match(data.agentsWarning ?? "", /truncated/i);
  const web = data.bots.find((b) => b.name === "Web Engineer")!;
  assert.equal(web.liveChats, null);
  assert.deepEqual(web.claimedNoLiveChat, [], "failed chats read must never report claimedNoLiveChat");
  assert.equal(web.model, null, "stale saved model from previous agent is hidden");
  assert.equal(web.effort, null, "stale saved effort from previous agent is hidden");

  // hand & move fail closed when agent list is truncated
  const deps = { clyde, orca, callerOrca: orca, home, now: () => new Date(NOW) };
  assert.equal((await handQuestToBot(deps, 43, "Web Engineer")).outcome, "refused");
  assert.equal((await moveQuestToBot(deps, 43, "Web Engineer")).outcome, "refused");
});

test("brief excludes coordinator Home chat asking about a stopped quest, and catches non-Home lastAsked + q<id>- worktrees", async () => {
  const bots = threeBots();
  // Coordinator Home chat is working while asking about stopped quest #50 -> must NOT hide #50!
  bots[0].chats[0].lastAsked = "Is quest #50 stopped? Run ./desk brief";
  // Non-Home chat on Web Engineer omits #51 in title, mentions Clyde #51 only in lastAsked
  bots[1].chats.push({ id: "chat-web-51", title: "Dashboard fix", home: false, closed: false, lastTurn: { state: "open", at: agoMs(1) }, lastAsked: "Work on Clyde #51" });
  const quests = [
    quest(50, { state: "open", stopped_at: agoIso(5), started_at: agoIso(30), title: "Truly stopped quest" }),
    quest(51, { state: "open", stopped_at: agoIso(5), started_at: agoIso(30), title: "Non-home lastAsked quest" }),
    quest(52, { state: "open", stopped_at: agoIso(5), started_at: agoIso(30), title: "Working worktree quest" }),
  ];
  const { clyde } = fakeClyde(quests, () => NOW);
  const { orca } = makeBotOrca({
    bots,
    agents: [
      { orcaSessionId: "chat-clyde-home", kind: "chat", agent: "claude", state: "working", title: "Clyde" },
      { orcaSessionId: "chat-web-51", kind: "chat", agent: "antigravity", state: "working", title: "Dashboard fix" },
      { orcaSessionId: "wt-52", kind: "chat", agent: "claude", state: "working", workspace: "/ws/acme/q52-fix" },
    ],
  });
  const home = tempHome();
  const text = await brief({ clyde, orca, home, repos: REPOS, now: () => new Date(NOW) });
  assert.match(text, /Stopped or didn't start: 1\n  #50 Truly stopped quest/);
  assert.match(text, /Being worked on:[\s\S]*#51 Non-home lastAsked quest/);
  assert.match(text, /Being worked on:[\s\S]*#52 Working worktree quest/);
});

test("listBotItems deduplicates shifted overlapping pages and fails closed above 50 pages (X02/P03/P12/T12)", async () => {
  let overlapCalls = 0;
  const overlapOrca: Orca = async () => {
    overlapCalls++;
    if (overlapCalls === 1) {
      return {
        ok: true,
        result: {
          items: [
            makeItem(1, { id: "b1", name: "Bot" }, { uid: "u1" }),
            makeItem(2, { id: "b1", name: "Bot" }, { uid: "u2" }),
          ],
          nextCursor: "c2",
        },
      };
    }
    return {
      ok: true,
      result: {
        items: [
          makeItem(2, { id: "b1", name: "Bot" }, { uid: "u2" }), // shifted duplicate from page 1
          makeItem(3, { id: "b1", name: "Bot" }, { uid: "u3" }),
        ],
      },
    };
  };
  const deduped = await listBotItems(overlapOrca, "Bot", { all: true });
  assert.equal(deduped.ok, true);
  assert.deepEqual(deduped.ok ? deduped.items.map((i) => i.uid) : [], ["u1", "u2", "u3"]);

  let pageNum = 0;
  const runawayOrca: Orca = async () => {
    pageNum++;
    return {
      ok: true,
      result: {
        items: [makeItem(pageNum, { id: "b1", name: "Bot" }, { uid: `u-${pageNum}` })],
        nextCursor: `p-${pageNum}`,
      },
    };
  };
  const overflow = await listBotItems(runawayOrca, "Bot", { all: true });
  assert.equal(overflow.ok, false);
  assert.match(!overflow.ok ? overflow.error : "", /50 pages/);
});

test("setupEngineerBot preserves customized starter SOUL, clears stale model on agent switch, escapes $& in template, and validates bot folders (B5/D05/D28)", async () => {
  // B5a: owner added custom section while keeping Orca's starter sentence
  const customizedStarter = "# Web Engineer\n\n## How I work\n- Helps\n\n## Release rules\n- Always run CI.\n\n## Never\n- I start by reading and reporting only.\n";
  assert.equal(isOrcaStarterSoul(customizedStarter), false);

  // Subtle #3: $& / $$ in --role / --limits / --ask must not expand template placeholders
  const specialSoul = renderEngineerSoul({ name: "Web Engineer", repo: "acme/web", role: "Costs $$5 & $&", limits: "Keep $& literal", ask: "Check $1 before $$" });
  assert.match(specialSoul, /Costs \$\$5 & \$&/);
  assert.match(specialSoul, /Keep \$& literal/);
  assert.match(specialSoul, /Check \$1 before \$\$/);
  assert.doesNotMatch(specialSoul, /\{\{[A-Z_]+\}\}/);

  // D05: duplicate bot folders refused, symlinked bot folder escaping root skipped, stale folder with mismatched meta.id ignored
  const dupRoot = tempDir();
  mkdirSync(join(dupRoot, "a")), mkdirSync(join(dupRoot, "b"));
  writeFileSync(join(dupRoot, "a", "bot.json"), JSON.stringify({ id: "bot-web", name: "Web Engineer" }));
  writeFileSync(join(dupRoot, "b", "bot.json"), JSON.stringify({ id: "bot-web", name: "Web Engineer" }));
  await assert.rejects(setupEngineerBot({ orca: makeBotOrca({ bots: threeBots() }).orca, home: tempHome() }, "Web Engineer", { repo: "acme/web" }, dupRoot), /Multiple folders/i);

  const symRoot = tempDir(), outsideBot = tempDir();
  writeFileSync(join(outsideBot, "bot.json"), JSON.stringify({ id: "bot-web", name: "Web Engineer" }));
  symlinkSync(outsideBot, join(symRoot, "web-link"));
  await assert.rejects(setupEngineerBot({ orca: makeBotOrca({ bots: threeBots() }).orca, home: tempHome() }, "Web Engineer", { repo: "acme/web" }, symRoot), /No bot folder/i);

  const staleIdRoot = tempDir();
  mkdirSync(join(staleIdRoot, "stale"));
  writeFileSync(join(staleIdRoot, "stale", "bot.json"), JSON.stringify({ id: "bot-OLD-id", name: "Web Engineer" }));
  await assert.rejects(setupEngineerBot({ orca: makeBotOrca({ bots: threeBots() }).orca, home: tempHome() }, "Web Engineer", { repo: "acme/web" }, staleIdRoot), /No bot folder/i);

  // B5b: switching --agent clears stale prev.model/prev.effort instead of carrying antigravity model onto claude
  const root = tempDir(), webDir = join(root, "web");
  mkdirSync(webDir);
  writeFileSync(join(webDir, "bot.json"), JSON.stringify({ id: "bot-web", name: "Web Engineer" }));
  writeFileSync(join(webDir, "SOUL.md"), "");
  const home = tempHome();
  const { orca } = makeBotOrca({ bots: threeBots() });
  await setupEngineerBot({ orca, home }, "Web Engineer", { repo: "acme/web", agent: "antigravity", model: "gemini-neon", effort: "xhigh" }, root);
  assert.equal(home.read().bots?.["bot-web"]?.model, "gemini-neon");
  await setupEngineerBot({ orca, home }, "Web Engineer", { repo: "acme/web", agent: "claude" }, root);
  assert.equal(home.read().bots?.["bot-web"]?.agent, "claude");
  assert.equal(home.read().bots?.["bot-web"]?.model, undefined);
  assert.equal(home.read().bots?.["bot-web"]?.effort, undefined);
});

test("hand and move handle Home-chat false positives, desk STARTED guards, open coordinator items, --confirm-retry refusal preservation, UID collision, and JSON safety (Prover #2/#3, B2/B3/B7/B8/G02)", async () => {
  // B8a: unnamed Clyde tool matched by URL must not emit tool: undefined in onlyJson()
  const unnamed = onlyJson(checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ detail: "https://heyclyde.me/mcp", signIn: { state: "needs-sign-in" } }], inherited: [], hostMcpServers: false, problems: {} } }, "App Engineer", "antigravity"));
  assert.equal(unnamed.state, "needs-signin");
  assert.equal("tool" in unnamed, false);
  // Subtle #7: spoofed URL / mcp-remote to non-Clyde URL must not match
  assert.equal(checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ name: "clyde", detail: "mcp-remote https://other.example/mcp" }, { name: "clyde2", detail: "https://evil.example/?heyclyde.me/mcp" }], inherited: [], hostMcpServers: false, problems: {} } }, "App Engineer", "antigravity").state, "missing");

  // Subtle #1: description line 1 `Clyde quest #198` caught even when title starts with unrelated `#12`
  const mDesc = itemQuestIds({ title: "#12 Fix button", description: "Clyde quest #198\nDetails" });
  assert.deepEqual(mDesc.ids.sort((a, b) => a - b), [12, 198]);
  assert.deepEqual(mDesc.explicitIds, [198]);

  const bots = threeBots();
  bots[2].tools = { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} };
  // G02: open coordinator tracking item for #190 must coexist when handing #190 to Web Engineer
  bots[0].items.push(makeItem(15, { id: "bot-clyde", name: "Clyde" }, { title: "#190 Tracked by Clyde", status: "in_progress" }));
  // Prover #2: planned item #191 attached to Web Engineer's Home chat ("chat-web-home") while Home chat is running an unrelated turn -> move MUST SUCCEED!
  bots[1].chats[0].lastAsked = "Check something unrelated";
  bots[1].items.push(makeItem(61, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #191 · home planned", status: "planned", version: 2, chat: { id: "chat-web-home", kind: "home", title: "Home" } }));
  // Prover #3 / B7: planned item #192 with an active STARTED desk launch -> move MUST REFUSE!
  bots[1].items.push(makeItem(62, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #192 · desk starting", status: "planned", version: 1 }));
  // B3: item #193 on Web Engineer ({ uid: "uid-a1", number: 77 }) while App Engineer holds a different canceled item ({ uid: "uid-b1", number: 77 })
  bots[1].items.push(makeItem(77, { id: "bot-web", name: "Web Engineer" }, { uid: "uid-a1", title: "Clyde #193 · real item", status: "planned", version: 4 }));
  bots[2].items.push(makeItem(77, { id: "bot-app", name: "App Engineer" }, { uid: "uid-b1", title: "Clyde #193 · old canceled", status: "canceled", version: 1 }));
  // Subtle #4: delegated item with same uid visible in both bots' item lists -> move MUST NOT falsely claim duplicates!
  const delegated = makeItem(64, { id: "bot-clyde", name: "Clyde" }, { uid: "uid-shared-64", assignee: { kind: "bot", botId: "bot-web", name: "Web Engineer" }, title: "Clyde #194 · delegated", status: "planned", version: 1 });
  bots[0].items.push(delegated);
  bots[1].items.push(delegated);

  const quests = [
    quest(190, { title: "Open coord tracking", project: "acme/web" }),
    quest(191, { title: "Home planned movable", project: "acme/web" }),
    quest(192, { title: "Desk starting", project: "acme/web", started_at: agoIso(2) }),
    quest(193, { title: "UID collision", project: "acme/web" }),
    quest(194, { title: "Delegated dedup", project: "acme/web" }),
    quest(195, { title: "Effects applied true", project: "acme/web" }),
  ];
  const { clyde } = fakeClyde(quests, () => NOW);
  const { orca } = makeBotOrca({
    bots,
    agents: [{ orcaSessionId: "chat-web-home", kind: "chat", agent: "antigravity", state: "working", title: "Home" }],
    onItemAdd: async (args) => {
      if (args.some((a) => a.includes("#195"))) {
        // B8b: CONFLICT with effectsApplied: true MUST stay pending!
        return { ok: false, sure: true, code: "CONFLICT", data: { effectsApplied: true }, error: "committed before conflict" };
      }
      const num = 500;
      const item = makeItem(num, { id: "bot-web", name: "Web Engineer" }, { title: args[args.indexOf("--title") + 1] });
      bots[1].items.unshift(item);
      return { ok: true, result: { item } };
    },
  });
  const home = tempHome();
  home.change((s) => {
    s.bot = { name: "Clyde", folder: "/tmp/clyde", offered: [] };
    s.launches.l192 = { id: "l192", quest: 192, title: "Desk starting", startedAt: agoIso(2), from: "desk", phase: "started", name: "q192-desk" };
    // Pre-seed pending move for #193 from Web Engineer to App Engineer with uid-a1
    s.handovers = {
      "193": { op: "move", quest: 193, target: "App Engineer", targetId: "bot-app", source: "Web Engineer", sourceId: "bot-web", itemNumber: 77, itemUid: "uid-a1", expectedVersion: 4, at: agoIso(3) },
    };
  });
  const deps = { clyde, orca, callerOrca: orca, home, now: () => new Date(NOW) };

  // G02: open coordinator tracking item allows hand to engineer bot
  assert.equal((await handQuestToBot(deps, 190, "Web Engineer")).outcome, "ok");
  // Prover #2: busy Home chat does NOT block moving planned item attached to Home chat
  assert.equal((await moveQuestToBot(deps, 191, "App Engineer")).outcome, "ok");
  // Prover #3 / B7: STARTED desk launch refuses move
  assert.equal((await moveQuestToBot(deps, 192, "App Engineer")).outcome, "refused");
  // B3: colliding itemNumber 77 with DIFFERENT uid must NOT falsely reconcile as moved!
  const b3 = await moveQuestToBot(deps, 193, "App Engineer");
  assert.equal(b3.outcome, "pending");
  assert.ok(home.read().handovers?.["193"], "pending preserved despite colliding itemNumber on target");
  // Subtle #4: delegated same-uid item moves cleanly without false duplicate refusal
  assert.equal((await moveQuestToBot(deps, 194, "App Engineer")).outcome, "ok");
  // B8b: CONFLICT with effectsApplied: true stays pending!
  const b8b = await handQuestToBot(deps, 195, "Web Engineer");
  assert.equal(b8b.outcome, "pending");
  assert.ok(home.read().handovers?.["195"]);
  // B2: --confirm-retry against an ineligible target (App Engineer with Clyde removed) refuses AND preserves pending receipt!
  bots[2].tools = { agent: "antigravity", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} };
  const b2 = await handQuestToBot(deps, 195, "App Engineer", { confirmRetry: true });
  assert.equal(b2.outcome, "refused");
  assert.ok(home.read().handovers?.["195"], "--confirm-retry validation refusal must preserve pending receipt");
});

test("readBots excludes items delegated to other bots from delegator counts/overload, and moveQuestToBot reconciles delegated same-UID pending moves cleanly (Breaker R2 B3/B4)", async () => {
  const bots = threeBots();
  bots[0].items = [];
  bots[1].items = [];
  bots[2].items = [];
  bots[2].tools = { agent: "antigravity", own: [{ name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} };
  // 3 planned items + 1 needs_you item owned by Clyde and delegated to Web/App Engineer (present in BOTH Clyde's and assignee's lists)
  const d1 = makeItem(81, { id: "bot-clyde", name: "Clyde" }, { uid: "uid-del-1", assignee: { kind: "bot", botId: "bot-web", name: "Web Engineer" }, title: "Clyde #201 · delegated 1", status: "planned", version: 2, createdAt: agoMs(40) });
  const d2 = makeItem(82, { id: "bot-clyde", name: "Clyde" }, { uid: "uid-del-2", assignee: { kind: "bot", botId: "bot-web", name: "Web Engineer" }, title: "Clyde #202 · delegated 2", status: "planned", version: 1, createdAt: agoMs(10) });
  const d3 = makeItem(83, { id: "bot-clyde", name: "Clyde" }, { uid: "uid-del-3", assignee: { kind: "bot", botId: "bot-app", name: "App Engineer" }, title: "Clyde #203 · delegated 3", status: "planned", version: 1, createdAt: agoMs(5) });
  const d4 = makeItem(84, { id: "bot-clyde", name: "Clyde" }, { uid: "uid-del-4", assignee: { kind: "bot", botId: "bot-app", name: "App Engineer" }, title: "Clyde #204 · delegated wait", status: "needs_you", question: { gist: "Confirm?", asked: { at: agoMs(3) } }, version: 1 });
  bots[0].items.push(d1, d2, d3, d4);
  bots[1].items.push(d1, d2);
  bots[2].items.push(d3, d4);

  const quests = [quest(201, { title: "Delegated 1", project: "acme/web" }), quest(205, { title: "Chat-linked live", project: "acme/web", stopped_at: agoIso(5), started_at: agoIso(20) })];
  const { clyde } = fakeClyde(quests, () => NOW);
  let loseMode: "unmoved" | "moved" = "unmoved";
  const mock = makeBotOrca({
    bots,
    onItemReassign: async () => {
      if (loseMode === "moved") {
        // Move landed on App Engineer while still remaining in Clyde's owner list!
        const updated = { ...d1, assignee: { kind: "bot", botId: "bot-app", name: "App Engineer" }, version: 3 };
        bots[0].items[bots[0].items.findIndex((i) => i.uid === "uid-del-1")] = updated;
        bots[1].items.splice(bots[1].items.findIndex((i) => i.uid === "uid-del-1"), 1);
        bots[2].items.unshift(updated);
      }
      return { ok: false, sure: false, error: "socket closed" };
    },
  });
  const home = tempHome();
  home.change((s) => void (s.bot = { name: "Clyde", folder: "/tmp/clyde", offered: [] }));

  // B4: readBots must NOT double-count delegated items on Clyde!
  const data = onlyJson(await readBots({ clyde, orca: mock.orca, home, now: () => new Date(NOW) }));
  const clydeSummary = data.bots.find((b) => b.name === "Clyde")!;
  assert.equal(clydeSummary.counts?.planned, 0);
  assert.equal(clydeSummary.counts?.needs_you, 0);
  assert.equal(clydeSummary.overload, null);
  assert.equal(data.bots.find((b) => b.name === "Web Engineer")!.counts?.planned, 2);
  assert.equal(data.bots.find((b) => b.name === "App Engineer")!.counts?.needs_you, 1);

  // B3: lost-unmoved delegated move must stay pending (NOT falsely clear as "now on Clyde")!
  const deps = { clyde, orca: mock.orca, callerOrca: mock.orca, home, now: () => new Date(NOW) };
  assert.equal((await moveQuestToBot(deps, 201, "App Engineer")).outcome, "pending");
  const checkUnmoved = await moveQuestToBot(deps, 201, "App Engineer");
  assert.equal(checkUnmoved.outcome, "pending");
  assert.ok(home.read().handovers?.["201"], "pending receipt preserved when delegated item is still on Web Engineer");

  // B3: lost-committed delegated move must reconcile as "already on App Engineer" (NOT "now on Clyde")!
  loseMode = "moved";
  assert.equal((await moveQuestToBot(deps, 201, "App Engineer", { confirmRetry: true })).outcome, "pending");
  const checkMoved = await moveQuestToBot(deps, 201, "App Engineer");
  assert.equal(checkMoved.outcome, "refused");
  assert.match(checkMoved.reason, /already on App Engineer/i);
  assert.equal(home.read().handovers?.["201"], undefined);

  // Subtle #2 & #3: liveQuestIds catches chat-linked in_progress item when lastAsked is "continue", and looksLikeClydeTool handles empty detail + parenthesized https URL + rejects http
  bots[1].chats.push({ id: "chat-web-generic", title: "Work chat", home: false, closed: false, lastTurn: { state: "open", at: agoMs(1) }, lastAsked: "continue" });
  bots[1].items.push(makeItem(85, { id: "bot-web", name: "Web Engineer" }, { title: "Clyde #205 · linked item", status: "in_progress", chat: { id: "chat-web-generic", kind: "task", title: "Work chat" } }));
  const briefOrca = makeBotOrca({
    bots,
    agents: [{ orcaSessionId: "chat-web-generic", kind: "chat", agent: "antigravity", state: "working", title: "Work chat" }],
  }).orca;
  const briefText = await brief({ clyde, orca: briefOrca, home, repos: REPOS, now: () => new Date(NOW) });
  assert.match(briefText, /Being worked on:[\s\S]*#205 Chat-linked live/);
  assert.doesNotMatch(briefText, /Stopped or didn't start:[\s\S]*#205/);

  assert.equal(checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ detail: "", url: "(https://heyclyde.me/mcp)", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} } }, "App Engineer", "antigravity").state, "ready");
  assert.equal(checkClydeAccess({ ok: true, result: { agent: "antigravity", own: [{ detail: "http://heyclyde.me/mcp", signIn: { state: "signed-in" } }], inherited: [], hostMcpServers: false, problems: {} } }, "App Engineer", "antigravity").state, "missing");
});
