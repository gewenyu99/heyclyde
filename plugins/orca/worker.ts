// Answers the page. Everything it does goes through Clyde's endpoint or the orca CLI, so the page itself never holds a token.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { OrcaWorkerApi } from "orca/worker";
import { approve, isApproved, withdraw, workOf } from "./core/approvals.ts";
import { type Orca, orcaCli, RUNTIME } from "./core/cli.ts";
import { readBots } from "./core/bots.ts";
import { setup } from "./core/bot.ts";
import { type Clyde, connectClyde } from "./core/clyde.ts";
import { type Home, installScripts, openHome } from "./core/home.ts";
import { json } from "./core/json.ts";
import { newBots } from "./core/newbots.ts";
import { botOf, showChat, showWall } from "./core/place.ts";
import { sheetPath } from "./core/prompt.ts";
import { checkouts, cloneRepo, homeless, reposOf } from "./core/repos.ts";
import { type Ask, codeOf, openList, serve } from "./core/relay.ts";
import { justAnswered, needOf, questionKey, REPLY, replyMessage, stampNow, stillAsked, unanswered, type Waits } from "./core/need.ts";
import { askedAt, connectOpened, openedNotices, openedWatch } from "./core/opened.ts";
import { CHAT, connectOwner, type Owner, type OwnerAnswer } from "./core/owner.ts";
import { type Answer, type Answers, type File, hides, planVersion, readFile } from "./core/sheet.ts";
import { carryOn, findChats, findStarts, MOVED_ON, readBoard, readChats, start } from "./core/start.ts";
import type { ApprovalsData, BotsData, SheetData, WallData } from "./core/views.ts";
import { bare, canCarryOn, claimVersion, latest, type Launch, launchOf, newsOf, type Quest, repoIn, stampOf, wallOf } from "./core/wall.ts";
import { botHooksUpToDate, guardFolder } from "./core/workspace.ts";

/** The tours on this computer: whether one's server answers, and showing one in the browser. */
export type Web = { up: (url: string) => Promise<boolean>; show: (url: string) => Promise<void> };
type Parts = { clyde: Clyde; orca: Orca; home: Home; owner?: Owner; web?: Web; clone?: (slug: string) => Promise<unknown>; /** The folder this plugin runs from. */ folder?: string;
  /** Told whenever the person's switch for being asked in the chat was read or pressed. */ chats?: (on: boolean) => void };

const LOCAL = new Set(["127.0.0.1", "localhost"]);
const browser: Web = {
  up: (url) => fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" }).then((r) => r.ok, () => false),
  show: (url) => new Promise((done, failed) => execFile("/usr/bin/open", [url], (e) => (e ? failed(new Error("The browser didn't open.")) : done()))),
};

const AUTOMATION = "Clyde pickup";
/** How many thrown-away quests the wall can bring back. */
const TRASH = 30;
/** How much of a long log the page gets: its end. Orca caps the size of an answer. */
const LOG = 60_000;
/** How much of a chat's last words is shown: their end, where a question stands. */
const SAID = 1200;
/** How often the status bar reads the board by itself. An open wall reads it every 30 seconds, and the bar follows along. */
const NEWS_MS = 5 * 60_000;
/** How often the bots folder is checked for a new bot. That reads a few small files, and asks Orca nothing until there is one. */
const NEW_BOTS_MS = 2_000;
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const plain = <T extends Record<string, (input: any) => Promise<unknown>>>(handlers: T): T =>
  Object.fromEntries(Object.entries(handlers).map(([name, answer]) => [name, async (input: unknown) => json(await answer(input))])) as T;

/** The worker's handlers, apart from Orca, so tests can give them a fake Orca and a fake Clyde. */
/** Ends every answer the bot gives, so the chat knows who pressed. */
const FOR_THEM = "\n\n(Clyde's bot answered this for the person, who told it to handle this quest.)";

export function desk(orca: Pick<OrcaWorkerApi, "storage" | "panels" | "host">, { clyde, orca: cli, home, owner = connectOwner(), web = browser, clone = cloneRepo, folder = import.meta.dirname, chats }: Parts) {
  /** Clones that run, as null, and the ones that failed, with why. */
  const clones = new Map<string, string | null>();
  const must = async (args: string[], timeoutMs?: number) => {
    const reply = await cli(args, timeoutMs);
    if (!reply.ok) throw new Error(reply.error);
    return reply.result;
  };
  let isInstalled = false;
  /** Approvals are on only in an installed plugin. Anything but a clear answer from `orca plugin list` counts as a development folder. The list
   * may also hold another publisher's plugin with this one's id, so the folder this runs from says which entry is Clyde's own. */
  const installed = async () => {
    if (isInstalled) return;
    const { id, name } = JSON.parse(readFileSync(join(import.meta.dirname, "orca-plugin.json"), "utf8")) as { id: string; name: string };
    type Listed = { pluginKey: string; name?: string; isDev?: boolean; source?: { contentHash?: string } };
    const listed = ((await must(["plugin", "list"])).plugins as Listed[] | undefined)?.filter((p) => p.pluginKey.endsWith(`.${id}`)) ?? [];
    const own = listed.some((p) => p.isDev === false && p.pluginKey === basename(dirname(folder)) && p.source?.contentHash === basename(folder));
    const another = (p: Listed) => own && p.isDev === true && typeof p.name === "string" && p.name !== name;
    if (!listed.length || !listed.every((p) => p.isDev === false || another(p))) throw new Error("Approvals are off while Clyde runs from a development folder. Install the plugin, or answer at heyclyde.me/access and heyclyde.me/cleanup.");
    isInstalled = true;
  };
  /** A name or id from the page, never something the CLI would read as a flag. */
  const plainWord = (v: unknown, label: string) => {
    if (typeof v !== "string") throw new Error(`Missing ${label}.`);
    if (/[\x00-\x1f\x7f]/.test(v)) throw new Error(`Invalid ${label}.`);
    const s = v.trim();
    if (!s || s.startsWith("-")) throw new Error(`Invalid ${label}.`);
    return s;
  };
  /** A bot by its name, and its open chats. */
  const botChats = async (bot: unknown) => {
    const want = plainWord(bot, "bot name");
    const found = ((await must(["bot", "list"])).bots as { name: string }[] | undefined)?.find((b) => b.name.toLowerCase() === want.toLowerCase());
    if (!found) throw new Error(`Orca has no bot called ${want}.`);
    const chats = (await must(["bot", "chats", "--bot", found.name])).chats as { id: string; closed?: boolean; home?: boolean; homeOf?: string }[] | undefined;
    return { name: found.name, chats: (chats ?? []).filter((c) => !c.closed) };
  };
  const launchBy = (id: unknown): Launch => {
    const launch = home.read().launches[String(id)];
    if (!launch || launch.cleared) throw new Error("This sheet isn't linked to a chat the desk started.");
    return launch;
  };
  const answersKey = (launch: string) => `answers:${launch}`;
  const answersOf = async (launch: string) => (await orca.storage.get(answersKey(launch)) ?? {}) as Answers;
  /** The answers as they stand. A click whose worker stopped halfway may or may not have arrived. */
  // A click we just reserved cannot own a sending receipt already on disk.
  const answersNow = async (launch: string, reserved?: string): Promise<Answers> =>
    Object.fromEntries(Object.entries(await answersOf(launch)).map(([key, a]) => [key, a.phase === "sending" && (key === reserved || !sending.has(`${launch} ${key}`)) ? { ...a, phase: "unsure" } : a]));

  // One write at a time: each reads the stored answers first, so two clicks can't drop each other.
  let writes: Promise<unknown> = Promise.resolve();
  const store = (launch: string, change: (now: Answers) => Answers) => {
    const next = writes.then(async () => {
      const answers = change(await answersOf(launch));
      await orca.storage.set(answersKey(launch), answers);
      orca.panels.post("answers", { launch, answers });
    });
    writes = next.catch(() => {});
    return next;
  };
  const restarting = new Set<number>();
  const sending = new Map<string, { words: string; task: Promise<Answer> }>();
  async function readQuest(id: number): Promise<Quest | undefined> {
    const board = await clyde("list_quests", { show: "board", after: id - 1, limit: 1 });
    if (!Array.isArray(board?.quests)) throw new Error("Clyde's board couldn't be read.");
    const q = board.quests[0];
    return q?.id === id ? q : undefined;
  }
  const canReply = (q: Quest | undefined, launch: Launch) =>
    Boolean(q && (q.state === "claimed" || q.state === "open") && !q.stopped_at && launchOf(q, [launch]));

  type Message = { text: string | ((lost: boolean) => string); again?: boolean; held?: Record<string, string>; steer?: boolean; action?: string; plan?: string; refused?: () => void };
  /** Reserve before any wait, including reading the chat for Carry on. Only identical concurrent answers share a receipt. */
  async function send(launch: Launch, key: string, said: string, prepare: () => Message | Promise<Message>, words = said): Promise<Answer> {
    if (restarting.has(launch.quest)) throw new Error("This quest is restarting. Refresh the wall before replying.");
    if (!launch.chat) throw new Error("The desk never found this quest's chat, so there's nobody to send this to.");
    const once = `${launch.id} ${key}`, pending = sending.get(once);
    if (pending) {
      if (pending.words !== words) throw new Error("Another answer is on its way. Yours was not sent. Try again when it arrives.");
      return pending.task;
    }
    const task = deliver(launch.chat);
    sending.set(once, { words, task });
    try {
      return await task;
    } finally {
      sending.delete(once);
    }

    async function deliver(chat: string): Promise<Answer> {
      const { text, again, held = {}, steer, action, plan, refused } = await prepare();
      const answers = await answersNow(launch.id, key), before = answers[key];
      if (!again && before?.phase === "sent" && before.said === said) return before;
      const at = new Date().toISOString();
      await store(launch.id, (now) => ({ ...now, [key]: { said, at, phase: "sending" } }));
      let lost = false;
      // Storage can stall. Check the current start last, before any grant or send, even after a worker reload.
      try {
        let q = await readQuest(launch.quest);
        if (q) findStarts(home, [q]);
        // Its last Carry on may not have reached it, so it may not know that it lost the quest.
        lost = Boolean(launchBy(launch.id).carrying);
        // Only a reply can say "claim it again first", so nothing else wakes a chat that lost its quest.
        if (key === REPLY && action === undefined && q?.state === "open" && launchOf(q, [launchBy(launch.id)])) {
          lost = true;
          await carryOn({ clyde, orca: cli, home }, launch.id);
          q = await readQuest(launch.quest);
        }
        if (!q || !canReply(q, launchBy(launch.id)) || launchBy(launch.id).chat !== chat) throw new Error(MOVED_ON);
        if ((key !== REPLY || action !== undefined) && (q.state !== "claimed" || lost)) throw new Error("Its chat hasn't claimed the quest yet. Try again in a minute.");
        // Carry on can ask the chat to repair a missing or broken sheet. Other clicks need a current request.
        if (key !== REPLY || action !== undefined) {
          const file = sheetOf(launch);
          if (file?.kind !== "sheet" || file.launch !== launch.id || (plan !== undefined && planVersion(file.plan) !== plan) || !stillAsked(file, key, answers, action))
            throw new Error("The sheet changed or can't be read. Reopen it and check what it asks before replying.");
        }
      } catch (e) {
        await store(launch.id, (now) => {
          if (now[key]?.phase !== "sending" || now[key].at !== at) return now;
          const restored = { ...now };
          if (before) restored[key] = before;
          else delete restored[key];
          return restored;
        });
        throw e;
      }
      let message: string;
      try {
        message = typeof text === "string" ? text : text(lost);
      } catch (e) {
        const failed: Answer = { said, at, phase: "refused", error: (e as Error).message };
        await store(launch.id, (now) => ({ ...now, [key]: failed }));
        return failed;
      }
      const args = ["agent", "send", chat, message, ...(steer ? ["--now"] : [])];
      let reply = await cli(args);
      // Orca names the request whose answer was lost. Asking about that name again never sends twice.
      const request = !reply.ok && !reply.sure && reply.data?.orchestrationRequestId;
      if (request) reply = await cli([...args, "--retry-request", request]);
      const answer: Answer = reply.ok && reply.result?.status === "accepted" ? { said, at, phase: "sent" }
        : { said, at, phase: !reply.ok && reply.sure ? "refused" : "unsure", error: reply.ok ? "Orca didn't say the chat took it." : reply.error };
      if (answer.phase === "refused") refused?.();
      if (lost && answer.phase === "sent") home.change((s) => void delete s.launches[launch.id]?.carrying);
      // The comments this message carried went where it went. After a refusal they still wait on the sheet.
      // An edit made while Orca was answering wasn't in this message.
      const carried = (now: Answers) => answer.phase === "refused" ? [] : Object.entries(held)
        .filter(([k, words]) => now[k]?.phase === "held" && now[k].said === words)
        .map(([k]) => [k, { ...now[k], phase: answer.phase }]);
      try {
        await store(launch.id, (now) => ({ ...now, ...Object.fromEntries(carried(now)), [key]: answer }));
      } catch {
        // A local storage failure cannot change what the chat accepted, or keep a refused approval alive.
        answer.error = [answer.error, "The desk couldn't save the receipt. Check the chat before sending again."].filter(Boolean).join(" ");
      }
      return answer;
    }
  }

  /** The sheet in a quest's workspace, or null while there's none. A file that can't be read is a broken one. */
  function sheetOf({ workspace, quest, id }: Launch): File | null {
    const at = workspace ? join(workspace, sheetPath(quest)) : "";
    if (!at || !existsSync(at)) return null;
    try {
      if (!statSync(at).isFile()) throw new Error("It isn't a file.");
      const file = readFile(readFileSync(at, "utf8"));
      if (file.kind === "sheet" && file.launch === id && file.quest !== null && file.quest !== quest)
        return { kind: "broken", wrongQuest: file.quest, why: `The sheet has the wrong quest number. Set "quest" to ${quest}.` };
      return file.kind === "wall" ? { kind: "broken", why: "It's empty, or it says it's the wall." } : file;
    } catch (e) {
      return { kind: "broken", why: (e as Error).message };
    }
  }
  /** What a chat said last, whole. Orca's list only has the start of it, so the rest is read once each time that changes. */
  const heard = new Map<string, { start: string; whole: string }>();
  async function lastWords(chat: string, start = ""): Promise<string> {
    const known = heard.get(chat);
    if (known && start && known.start === start) return known.whole;
    const reply = await cli(["agent", "read", chat, "--limit", "20"]);
    const entries = (reply.ok && Array.isArray(reply.result?.entries) ? reply.result.entries : []) as { kind: string; role?: string; text?: string }[];
    const all = (entries.findLast((e) => e.kind === "message" && e.role === "assistant" && e.text)?.text ?? start).trim();
    const whole = all.length > SAID ? `… ${all.slice(-SAID).replace(/^\S*\s+/, "")}` : all;
    if (reply.ok) heard.set(chat, { start, whole });
    return whole;
  }
  /** Orca's chats, with the ones that were just answered as working, and what every quest that waits needs. */
  async function waiting(quests: Quest[], launches: Launch[], { chats: listed, said }: Awaited<ReturnType<typeof readChats>>) {
    const chats = listed && { ...listed }, waits: Record<string, Waits> = {}, now = Date.now();
    await Promise.all(quests.map(async (quest) => {
      const launch = launchOf(quest, launches);
      if (!launch?.chat || !chats || stampOf(quest, launch, listed, now) !== "WAITING FOR YOU") return;
      const file = sheetOf(launch), answers = await answersNow(launch.id), need = needOf(file, launch.id, answers, now);
      if (stampNow("WAITING FOR YOU", need, answers, now) === "WORKING") return void (chats[launch.chat] = "working");
      const lost = !(launch.chat in listed!) || answers[REPLY]?.phase === "refused";
      waits[launch.id] = { ...need, lost, sheet: file?.kind === "sheet", said: need.kind === "reply" ? await lastWords(launch.chat, said[launch.chat]) : "" };
    }));
    return { chats, waits };
  }

  const bar = (text: string, tone: "neutral" | "accent" | "warning", tooltip: string) =>
    void orca.host.call("statusBar.update", { id: "clyde", text, tone, tooltip: tooltip.slice(0, 256) }).catch(() => {});

  return plain({
    async "wall.read"(): Promise<WallData> {
      const [board, list, repos] = await Promise.all([readBoard(clyde), readChats(cli), checkouts(cli)]).catch((e: Error) => {
        bar("Clyde: can't be reached", "warning", e.message);
        throw e;
      });
      findChats(home, list.at), findStarts(home, board);
      const { pickup, launches: all, repos: picked } = home.read(), launches = Object.values(all).filter((l) => !l.cleared);
      const trash = board.filter((q) => q.state === "abandoned").sort(latest).slice(0, TRASH);
      const quests = board.filter((q) => q.state === "open" || q.state === "claimed" || trash.includes(q) || launches.some((l) => l.quest === q.id));
      const { chats, waits } = await waiting(quests, launches, list);
      const { short, tone, lead, rest } = newsOf(wallOf(quests, launches, chats, Date.now()));
      bar(short, tone, `${lead} ${rest}`.trim());
      return {
        carry: launches.filter((l) => quests.some((q) => q.id === l.quest && canCarryOn(q, l, list.chats, Date.now()))).map((l) => l.id),
        quests, chats, launches, waits, bot: Boolean(botOf(home)),
        pickup: { on: Boolean(pickup.automation), paused: pickup.paused, last: pickup.last },
        repos: [...new Set(repos.toSorted((a, b) => Number(!a.orca) - Number(!b.orca) || a.slug.localeCompare(b.slug)).map((r) => r.slug))],
        clones: Object.fromEntries(clones),
        homes: Object.fromEntries(quests.filter((q) => q.state === "open").map((q) => [q.id, reposOf(repos, q, picked).map((c) => c.slug)])),
        homeless: homeless(repos, quests, picked),
      };
    },
    /** `repos` are the ones the person picked for it. The board keeps the first, and this computer all of them. */
    async "quest.move"({ id, to, before, repos }: { id: number; to: string; before?: number; repos?: string[] }) {
      const project = repos?.[0];
      if (project) home.change((s) => void ((s.repos ??= {})[id] = repos));
      await clyde("move_quest", { id, to, ...(before ? { before } : {}), ...(project ? { project } : {}) });
      return {};
    },
    /** Starts a clone into Clyde's projects folder. A big repo takes minutes, so the wall reads how it goes. */
    async "repo.clone"({ repo }: { repo: string }) {
      const slug = repoIn(repo);
      if (!slug) throw new Error("Write it as owner/repo, or paste its GitHub link.");
      if (clones.get(slug) === null || (await checkouts(cli)).some((c) => c.slug === slug)) return { repo: slug };
      clones.set(slug, null);
      void Promise.resolve().then(() => clone(slug)).then(() => clones.delete(slug), (e: Error) => clones.set(slug, e.message));
      return { repo: slug };
    },
    async "quest.start"({ id, repos, here }: { id: number; repos?: string[]; here?: boolean }) {
      const { state, reason } = await start({ clyde, orca: cli, home }, { from: "desk", id, repos, here: here === true });
      return { state, reason };
    },
    /** Shows a quest's sheet, or its workspace while there's no sheet yet. */
    async "quest.open"({ launch: id }: { launch: string }) {
      const { workspace, quest } = launchBy(id);
      if (!workspace) throw new Error("This quest has no workspace.");
      const at = `path:${workspace}`, sheet = join(workspace, sheetPath(quest));
      await must(existsSync(sheet) ? ["file", "open", sheet, "--worktree", at, "--focus"] : ["worktree", "activate", "--worktree", at]);
      return {};
    },
    /** Answers a chat that stopped without asking anything. No words means "Carry on". A chat stuck on a prompt of its own is steered. */
    async "quest.reply"({ launch: id, said = "" }: { launch: string; said?: string }) {
      return await reply(launchBy(id), said);
    },
    /** Gives a quest whose chat is gone a new one. Its workspace stays, with the work in it. */
    async "quest.restart"({ launch: id, claim }: { launch: string; claim?: string }) {
      const launch = launchBy(id), { quest, chat } = launch;
      if (restarting.has(quest)) throw new Error("Already restarting this quest.");
      if ([...sending.keys()].some((key) => key.startsWith(id + " "))) throw new Error("A reply is on its way. Refresh the wall before restarting.");
      restarting.add(quest);
      try {
        const current = await readQuest(quest);
        if (!current || current.state !== "claimed" || !launchOf(current, [launch]) || claimVersion(current) !== claim)
          throw new Error("The quest may have changed. Refresh the wall before restarting.");
        if (!current.claim_revision) throw new Error("The board can't verify this claim. Refresh before restarting.");
        const checkChat = async () => {
          const [{ chats }, answers] = await Promise.all([readChats(cli), answersNow(id)]);
          if (!chat || launchBy(id).chat !== chat || !chats || chats[chat] === "working" || (chat in chats && answers[REPLY]?.phase !== "refused") ||
              justAnswered(answers))
            throw new Error("The chat may have resumed. Refresh the wall before restarting.");
        };
        const restart = { started_at: launch.startedAt, revision: current.claim_revision, checkChat };
        const { state, reason } = await start({ clyde, orca: cli, home }, { from: "desk", id: quest, restart });
        return { state, reason };
      } finally {
        restarting.delete(quest);
      }
    },
    /** Orca refuses when the workspace still holds work that isn't committed, and the person sees why. */
    async "quest.clear"({ launch: id }: { launch: string }) {
      const { workspace, more = [] } = launchBy(id);
      for (const path of [...more.map((m) => m.path), workspace]) if (path && existsSync(path)) await must(["worktree", "rm", "--worktree", `path:${path}`], 100_000);
      home.change((s) => void (s.launches[id].cleared = true));
      await orca.storage.delete(answersKey(id));
      return {};
    },
    async "pickup.set"({ on }: { on: boolean }) {
      const listed = (await must(["automations", "list"])).automations as { id: string; name: string }[];
      const mine = listed.filter((a) => a.name === AUTOMATION);
      if (!on) {
        // Off comes first: a check that still runs then does nothing.
        home.change((s) => void (s.pickup = { refusals: 0, last: s.pickup.last }));
        for (const a of mine) await must(["automations", "remove", a.id]);
        return {};
      }
      const id = mine[0]?.id ?? await (async () => {
        const place = (await must(["worktree", "list"])).worktrees?.find((w: { hostId?: string }) => !w.hostId || w.hostId === "local");
        if (!place) throw new Error("Add a project to Orca first. Its automation needs a place to run.");
        const check = `ELECTRON_RUN_AS_NODE=1 ${quote(RUNTIME)} ${quote(join(home.app, "core/pickup.ts"))}`;
        const made = await must(["automations", "create", "--name", AUTOMATION, "--trigger", "*/10 * * * *", "--precheck", check, "--precheck-timeout", "300",
          "--workspace", `path:${place.path}`, "--provider", "claude", "--prompt", "Do nothing. Reply only: Clyde's pickup check starts quests by itself, so there's nothing to do here."]);
        if (!made.automation?.id) throw new Error("Orca didn't say it made the automation.");
        return made.automation.id as string;
      })();
      home.change((s) => void (s.pickup = { automation: id, refusals: 0, last: s.pickup.last }));
      return {};
    },
    async "wall.show"() {
      await showWall(cli, home);
      return {};
    },
    async "bot.chat"() {
      await showChat(cli, home);
      return {};
    },
    async "bot.setup"() {
      return { said: await setup({ orca: cli, home }, "Clyde") };
    },
    /** What only the person may decide. Their own sign-in answers it, never this computer's token (owner.ts), and only in an installed plugin. */
    async "approvals.read"(): Promise<ApprovalsData> {
      await installed();
      const got = await owner.read();
      if (got.chat !== null) chats?.(got.chat);
      return got;
    },
    async "approvals.send"({ email }: { email?: unknown }) {
      await installed();
      await owner.send(email);
      return {};
    },
    async "approvals.enter"({ words }: { words?: unknown }) {
      await installed();
      await owner.enter(words);
      return {};
    },
    async "approvals.out"() {
      await owner.out();
      return {};
    },
    async "approvals.answer"({ id, version, yes, sure, group }: OwnerAnswer) {
      await installed();
      const got = await owner.answer({ id, version, yes: yes === true, sure: sure === true, ...(typeof group === "string" ? { group } : {}) });
      if (got.ok && id === CHAT) chats?.(yes === true);
      return got;
    },
    async "bots.read"(): Promise<BotsData> {
      return await readBots({ clyde, orca: cli, home });
    },
    async "bots.openChat"({ bot, chatId }: { bot?: unknown; chatId?: unknown }) {
      const id = plainWord(chatId, "chat id"), { name, chats } = await botChats(bot);
      const foundChat = chats.find((c) => c.id === id);
      if (!foundChat) throw new Error(`Chat ${id} was not found on ${name}.`);
      await must(["bot", "chats", "open", foundChat.id, "--bot", name, "--focus"]);
      return {};
    },
    /** The owner's Home with a bot, where its items stand beside the chat and can be answered. */
    async "bots.openHome"({ bot }: { bot?: unknown }) {
      const { name, chats } = await botChats(bot), homes = chats.filter((c) => c.home);
      const found = homes.find((c) => c.homeOf === "owner") ?? homes.find((c) => !c.homeOf);
      if (!found) throw new Error(`${name} has no Home chat open. Press its name in Orca's Bots list.`);
      await must(["bot", "chats", "open", found.id, "--bot", name, "--focus"]);
      return {};
    },
    async "sheet.read"({ launch: id, quest: shown }: { launch: string; quest?: number | null }): Promise<SheetData> {
      let launch = home.read().launches[id];
      if (!launch || launch.cleared) return { linked: false, stamp: null, answers: {}, said: "", lost: false };
      const [quest, { chats, said, at }, answers] = await Promise.all([readQuest(launch.quest), readChats(cli), answersNow(id)]);
      findChats(home, at), findStarts(home, quest ? [quest] : []);
      launch = home.read().launches[id] ?? launch;
      const current = quest && launchOf(quest, [launch]);
      const stamp = !quest || !current ? null : quest.state === "done" ? "DONE" : stampOf(quest, launch, chats, Date.now()), stopped = stamp === "WAITING FOR YOU" && launch.chat;
      // Only offer repair if the desk's own file has this problem. A stray copy must not wake the chat.
      const wrong = shown != null && shown !== launch.quest, file = stopped || wrong ? sheetOf(launch) : null;
      const repair = wrong && file?.kind === "broken" && file.wrongQuest === shown ? file.why : "";
      return {
        ...(repair ? { repair } : {}),
        ...(quest && !wrong && canCarryOn(quest, launch, chats, Date.now()) ? { carry: true } : {}),
        ...(launch.unguarded ? { unguarded: true } : {}),
        linked: Boolean((!wrong || repair) && launch.chat && quest?.state === "claimed" && !launch.carrying && canReply(quest, launch)), answers, stamp, ...(quest && current ? { claim: claimVersion(quest) } : {}),
        said: stopped && needOf(file, id, answers).kind === "reply" ? await lastWords(stopped, said[stopped]) : "",
        lost: Boolean(stopped) && (!(stopped as string in chats!) || answers[REPLY]?.phase === "refused"),
      };
    },
    /** One log's text. Only files that really are in the workspace's .clyde/logs can be read. */
    async "sheet.log"({ launch: id, file }: { launch: string; file: string }) {
      const { workspace } = launchBy(id);
      if (!workspace) throw new Error("This quest has no workspace.");
      const at = join(workspace, ".clyde/logs", basename(file));
      if (!existsSync(at)) throw new Error("This log is missing.");
      const real = realpathSync(at);
      if (dirname(real) !== join(realpathSync(workspace), ".clyde/logs")) throw new Error("This log is outside the workspace.");
      const fd = openSync(real, "r");
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw new Error("This log isn't a file.");
        const bytes = Buffer.alloc(Math.min(stat.size, LOG)), read = readSync(fd, bytes, 0, bytes.length, stat.size - bytes.length);
        // Colors from a terminal are codes here.
        return { text: bytes.toString("utf8", 0, read).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), cut: stat.size > LOG };
      } finally {
        closeSync(fd);
      }
    },
    /**
     * Shows a file of the workspace in Orca, at a line when one is given, or a tour in the browser. A sheet is written by an
     * agent, so a file has to really be in the workspace, and a tour has to be served from this computer and still be up.
     */
    async "sheet.open"({ launch: id, file, line, url }: { launch: string; file?: string; line?: number; url?: string }) {
      const launch = launchBy(id);
      if (url !== undefined) {
        const to = URL.canParse(url) ? new URL(url) : null;
        if (!to || to.protocol !== "http:" || !LOCAL.has(to.hostname) || to.username || to.password) throw new Error("A tour only opens from this computer.");
        if (!await web.up(to.href)) throw new Error("The tour's server has stopped. Ask for the tour again.");
        await web.show(to.href);
        return {};
      }
      // A file in another of the quest's repos starts with that repo's name.
      const name = String(file ?? ""), at0 = (m: { repo: string; path: string }) => (name.startsWith(`${m.path}/`) ? m.path : name.startsWith(`${bare(m.repo)}/`) && !existsSync(join(launch.workspace ?? "", name)) ? bare(m.repo) : "");
      const other = launch.more?.find(at0), workspace = other?.path ?? launch.workspace, path = other ? name.slice(at0(other).length + 1) : name;
      if (!workspace) throw new Error("This quest has no workspace.");
      if (line !== undefined && !(Number.isSafeInteger(line) && line > 0)) throw new Error("This line isn't a number.");
      const root = realpathSync(workspace), at = resolve(root, path);
      if (!at.startsWith(root + sep)) throw new Error("This file is outside the workspace.");
      if (!existsSync(at)) throw new Error("This file isn't in the workspace.");
      const real = realpathSync(at);
      if (!real.startsWith(root + sep)) throw new Error("This file is outside the workspace.");
      if (!statSync(real).isFile()) throw new Error("This isn't a file.");
      await must(["file", "open", real, ...(line ? ["--line", String(line)] : []), "--worktree", `path:${workspace}`, "--focus"]);
      return {};
    },
    /** Keeps a comment on the sheet until the person sends it. An empty one is taken away. */
    async "sheet.hold"({ launch: id, key, said }: { launch: string; key: string; said: string }) {
      const answer: Answer = { said, at: new Date().toISOString(), phase: "held" };
      await store(launchBy(id).id, ({ [key]: _, ...rest }) => (said ? { ...rest, [key]: answer } : rest));
      return answer;
    },
    /** `again` sends words the chat already took once more: a Start it sat on. */
    async "sheet.answer"({ launch: id, key, said, message, held, comments, again, plan }: { launch: string; key: string; said: string; message: string; plan?: string; held?: string[]; comments?: Record<string, string>; again?: boolean }) {
      const launch = launchBy(id);
      if (held?.length && !comments) throw new Error("Reload this sheet before sending comments.");
      return await send(launch, key, said, () => ({ text: `From the sheet for quest #${launch.quest}: ${message}`, again: again === true, held: comments, plan }), JSON.stringify([said, message, plan]));
    },
    /** Approves one action for its exact words, then tells the chat. The guard uses the approval up. */
    async "sheet.approve"({ launch: id, key, text }: { launch: string; key: string; text: string }) {
      return await approveOn(launchBy(id), key, text);
    },
    /** The bot answers for the person, who told it to. It goes the same way as a click, and the chat is told who answered. */
    async "bot.answer"({ quest, code, pick }: Ask): Promise<string> {
      const launch = Object.values(home.read().launches).filter((l) => l.quest === quest && !l.cleared).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0];
      if (!launch) throw new Error(`The wall never started #${quest}, so it has no sheet here.`);
      if (code === "carry-on") {
        // A chat whose claim ran out refuses every answer until it takes its quest back.
        await tieBack(launch);
        const told = await reply(launch, `Carry on from where you stopped.${FOR_THEM}`);
        if (told.phase !== "sent") throw new Error(`That may not have arrived: ${told.error ?? told.phase}`);
        return `Told #${quest}'s chat to carry on. Answer its questions once it has claimed the quest again.`;
      }
      const file = sheetOf(launch);
      if (file?.kind !== "sheet" || file.launch !== launch.id) throw new Error(`#${quest}'s sheet can't be read.`);
      const answers = await answersNow(launch.id);
      if (!code) return openList(quest, file, answers);
      const block = unanswered(file, answers).find((b) => codeOf(questionKey(b)) === code);
      if (!block) throw new Error("That question isn't open any more. List them again.");
      const key = questionKey(block);
      let answer: Answer, said: string;
      if (block.type === "action") {
        if (pick !== "approve" && pick !== "no") throw new Error("Answer a command with approve or no.");
        said = pick;
        answer = pick === "approve" ? await approveOn(launch, key, block.text, FOR_THEM)
          : await send(launch, key, "no", () => ({ text: `From the sheet for quest #${quest}: don't run this:\n\n${block.text}${FOR_THEM}` }));
      } else {
        const option = block.options[Number(pick) - 1];
        if (!option) throw new Error(`Pick an option from 1 to ${block.options.length}.`);
        said = option.label;
        answer = await send(launch, key, said, () => ({ text: `From the sheet for quest #${quest}: "${block.question}" My answer: ${said}${option.text ? ` (${option.text})` : ""}.${FOR_THEM}` }));
      }
      if (answer.phase !== "sent") throw new Error(`"${said}" may not have arrived: ${answer.error ?? answer.phase}`);
      return `Sent to #${quest}: ${said}`;
    },
  });

  /** A chat that reclaims its quest by itself leaves the board without a start time, so its sheet refuses every answer. Ties them again
   * when no other chat could be meant. `carrying` makes the message ask for the claim first, and a chat that's refused it stops. */
  async function tieBack({ id, quest, chat }: Launch): Promise<void> {
    const q = await readQuest(quest);
    if (!q || q.started_at !== null || !["open", "claimed"].includes(q.state) || launchOf(q, [launchBy(id)])) return;
    const { chats } = await readChats(cli), own = Object.values(home.read().launches).filter((l) => l.quest === quest && !l.cleared);
    if (own.length !== 1 || !chat || !chats || !(chat in chats)) return;
    home.change((s) => void Object.assign(s.launches[id], { direct: true, carrying: new Date().toISOString() }));
  }

  async function reply(launch: Launch, said: string): Promise<Answer> {
    const id = launch.id;
    return await send(launch, REPLY, said || "Carry on", async () => {
      const { chats } = await readChats(cli);
      const { trouble } = needOf(sheetOf(launch), id, await answersNow(id));
      return { text: (lost) => `From the desk for quest #${launch.quest}: ${replyMessage(said, trouble, lost ? launch.quest : 0)}`, again: true,
        steer: ["blocked", "waiting"].includes(chats?.[launch.chat ?? ""] ?? "") };
    });
  }

  async function approveOn(launch: Launch, key: string, text: string, by = "") {
      if (!launch.workspace) throw new Error("This quest has no workspace.");
      if (hides(text)) throw new Error("This action has characters that don't show, so it can't be approved.");
      const workspace = realpathSync(launch.workspace), more = (launch.more ?? []).map((m) => realpathSync(m.path));
      return await send(launch, key, "approve", () => {
        // Capture before any wait. Mint only for the same work, after the click is saved and the start is checked.
        const clicked = workOf(workspace, more);
        return {
          action: text, again: !isApproved(home.approvals, workspace, text),
          refused: () => withdraw(home.approvals, workspace, text),
          text: () => {
            const commit = approve(home.approvals, workspace, text, undefined, more, clicked.work);
            return `From the sheet for quest #${launch.quest}: approved, once, for the work as it is now at ${commit.slice(0, 9)}. Run exactly this from ${workspace}, before you change any file:\n\n${text}${by}`;
          },
        };
      }, text);
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const home = openHome();
  installScripts(dirname(fileURLToPath(import.meta.url)), home.app);
  const opened = openedWatch({ look: openedNotices({ read: connectOpened(), storage: orca.storage, show: async (title, body) => void await orca.host.call("notifications.show", { title, body }) }) });
  const chats = (on: boolean) => void opened.say(on);
  const answers = desk(orca, { clyde: connectClyde(undefined, chats), orca: orcaCli, home, chats });
  for (const [name, answer] of Object.entries(answers)) orca.panels.handle(name, answer as Parameters<typeof orca.panels.handle>[1]);
  // The bot's answers come in through the desk's folder. One look at a time.
  let looking = false;
  setInterval(() => {
    if (looking) return;
    looking = true;
    serve(home, answers["bot.answer"]).catch((e) => console.error("relay:", e)).finally(() => (looking = false));
  }, 1_000).unref?.();
  orca.commands.register("wall", async () => void await answers["wall.show"]());
  orca.commands.register("chat", async () => void await answers["bot.chat"]());
  const bot = botOf(home);
  if (bot && !botHooksUpToDate(home, bot.folder, RUNTIME)) {
    try {
      guardFolder(home, bot.folder, RUNTIME, true);
    } catch (e) {
      console.error("guardFolder:", e);
    }
  }
  void opened.start();
  // A look at a file, not at Clyde: the bridge touches it when a question comes for the person.
  let asked = askedAt(home.dir);
  setInterval(() => {
    const at = askedAt(home.dir);
    if (at !== asked) asked = at, chats(true);
  }, 5_000).unref?.();
  const greet = newBots({ orca: orcaCli, home });
  void greet();
  setInterval(() => void greet(), NEW_BOTS_MS).unref?.();
  // The bar says what went wrong by itself.
  const look = () => void answers["wall.read"]().catch(() => {});
  look();
  setInterval(look, NEWS_MS).unref();
}
