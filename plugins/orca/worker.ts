// Answers the page. Everything it does goes through Clyde's endpoint or the orca CLI, so the page itself never holds a token.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { OrcaWorkerApi } from "orca/worker";
import { approve, isApproved, withdraw } from "./core/approvals.ts";
import { type Orca, orcaCli, RUNTIME } from "./core/cli.ts";
import { setup } from "./core/bot.ts";
import { type Clyde, connectClyde } from "./core/clyde.ts";
import { type Home, installScripts, openHome } from "./core/home.ts";
import { json } from "./core/json.ts";
import { type Commit, commits, diff, fileIn, readMade } from "./core/made.ts";
import { botOf, showChat, showWall } from "./core/place.ts";
import { sheetPath } from "./core/prompt.ts";
import { type Did, follow, openRecord, type Trail } from "./core/record.ts";
import { checkouts, homeless } from "./core/repos.ts";
import { type Answer, type Answers, hides, readFile } from "./core/sheet.ts";
import { readBoard, readChats, start } from "./core/start.ts";
import { latest, type Launch, launchOf, newsOf, type Quest, type Stamp, stampOf, wallOf } from "./core/wall.ts";

export type WallData = {
  quests: Quest[]; launches: Launch[]; chats: Record<string, string> | null;
  pickup: { on: boolean; paused?: string; last?: { at: string; reason: string } };
  /** Repos with a checkout on this computer, for "Which repo?". */
  repos: string[];
  /** Quests whose repo has no checkout here. */
  homeless: number[];
  /** Whether Clyde is a bot in this Orca. */
  bot: boolean;
};
export type SheetData = { linked: boolean; stamp: Stamp | "DONE" | null; answers: Answers };
/** The tours on this computer: whether one's server answers, and showing one in the browser. */
export type Web = { up: (url: string) => Promise<boolean>; show: (url: string) => Promise<void> };
type Parts = { clyde: Clyde; orca: Orca; home: Home; web?: Web; record?: ReturnType<typeof openRecord> };

const LOCAL = new Set(["127.0.0.1", "localhost"]);
const browser: Web = {
  up: (url) => fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" }).then((r) => r.ok, () => false),
  show: (url) => new Promise((done, failed) => execFile("/usr/bin/open", [url], (e) => (e ? failed(new Error("The browser didn't open.")) : done()))),
};

const AUTOMATION = "Clyde pickup";
/** How many thrown-away quests the wall can bring back. */
const TRASH = 30;
/** How often the sheets are looked at for a step that began. */
const STEPS_MS = 10_000;
/** How much of a step's log goes in one answer. The page asks for the rest. */
const PART = 50_000;
/** How much of a long log the page gets: its end. Orca caps the size of an answer. */
const LOG = 60_000;
/** How often the status bar reads the board by itself. An open wall reads it every 30 seconds, and the bar follows along. */
const NEWS_MS = 5 * 60_000;
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const plain = <T extends Record<string, (input: any) => Promise<unknown>>>(handlers: T): T =>
  Object.fromEntries(Object.entries(handlers).map(([name, answer]) => [name, async (input: unknown) => json(await answer(input))])) as T;

/** The worker's handlers, apart from Orca, so tests can give them a fake Orca and a fake Clyde. */
export function desk(orca: Pick<OrcaWorkerApi, "storage" | "panels" | "host">, { clyde, orca: cli, home, web = browser, record = openRecord() }: Parts) {
  const must = async (args: string[], timeoutMs?: number) => {
    const reply = await cli(args, timeoutMs);
    if (!reply.ok) throw new Error(reply.error);
    return reply.result;
  };
  const launchBy = (id: unknown): Launch => {
    const launch = home.read().launches[String(id)];
    if (!launch || launch.cleared) throw new Error("This sheet isn't linked to a chat the desk started.");
    return launch;
  };
  const answersKey = (launch: string) => `answers:${launch}`;
  const answersOf = async (launch: string) => (await orca.storage.get(answersKey(launch)) ?? {}) as Answers;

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
  const sending = new Set<string>();

  const trails = new Map<string, { trail: Trail; seen: number }>(), trailKey = (launch: string) => `trail:${launch}`;
  /** When each step of a quest began. The sheet's own time says it, so a look that comes late still gets it right. */
  async function trailOf({ id, workspace, quest }: Launch): Promise<Trail> {
    const kept = (await orca.storage.get(trailKey(id)) ?? []) as Trail, sheet = join(workspace!, sheetPath(quest));
    if (!trails.has(id)) trails.set(id, { trail: kept, seen: 0 });
    const now = trails.get(id)!, time = existsSync(sheet) ? statSync(sheet).mtimeMs : 0;
    if (!time || time === now.seen) return now.trail;
    const file = readFile(readFileSync(sheet, "utf8"));
    // A sheet that's half written is looked at again.
    if (file.kind !== "sheet") return now.trail;
    const trail = follow(now.trail, file.plan, new Date(time).toISOString()), grew = trail !== now.trail;
    now.trail = trail, now.seen = time;
    if (grew) await orca.storage.set(trailKey(id), trail);
    return trail;
  }
  const recorded = (id: unknown) => {
    const launch = launchBy(id);
    if (!launch.workspace) throw new Error("This quest has no workspace.");
    return launch as Launch & { workspace: string };
  };

  /** One click, one message. The answer counts as sent once Orca says the chat took it. */
  async function send(launch: Launch, key: string, said: string, message: string, again = false, held: string[] = []): Promise<Answer> {
    const once = `${launch.id} ${key}`;
    const before = (await answersOf(launch.id))[key];
    if (sending.has(once) || (!again && before?.phase === "sent" && before.said === said)) return before ?? { said, at: "", phase: "sending" };
    if (!launch.chat) throw new Error("The desk never found this quest's chat, so there's nobody to send this to.");
    sending.add(once);
    try {
      const at = new Date().toISOString();
      await store(launch.id, (now) => ({ ...now, [key]: { said, at, phase: "sending" } }));
      const args = ["agent", "send", launch.chat, message];
      let reply = await cli(args);
      // Orca names the request whose answer was lost. Asking about that name again never sends twice.
      const request = !reply.ok && !reply.sure && reply.data?.orchestrationRequestId;
      if (request) reply = await cli([...args, "--retry-request", request]);
      const answer: Answer = reply.ok && reply.result?.status === "accepted" ? { said, at, phase: "sent" }
        : { said, at, phase: !reply.ok && reply.sure ? "refused" : "unsure", error: reply.ok ? "Orca didn't say the chat took it." : reply.error };
      // The comments this message carried went where it went. After a refusal they still wait on the sheet.
      const carried = (now: Answers) => (answer.phase === "refused" ? [] : held.filter((k) => now[k]?.phase === "held").map((k) => [k, { ...now[k], phase: answer.phase }]));
      await store(launch.id, (now) => ({ ...now, ...Object.fromEntries(carried(now)), [key]: answer }));
      return answer;
    } finally {
      sending.delete(once);
    }
  }

  const bar = (text: string, tone: "neutral" | "accent" | "warning", tooltip: string) =>
    void orca.host.call("statusBar.update", { id: "clyde", text, tone, tooltip: tooltip.slice(0, 256) }).catch(() => {});

  return plain({
    async "wall.read"(): Promise<WallData> {
      const [board, { chats }, repos] = await Promise.all([readBoard(clyde), readChats(cli), checkouts(cli)]).catch((e: Error) => {
        bar("Clyde: can't be reached", "warning", e.message);
        throw e;
      });
      const { pickup, launches: all } = home.read(), launches = Object.values(all).filter((l) => !l.cleared);
      const trash = board.filter((q) => q.state === "abandoned").sort(latest).slice(0, TRASH);
      const quests = board.filter((q) => q.state === "open" || q.state === "claimed" || trash.includes(q) || launches.some((l) => l.quest === q.id));
      const { short, tone, lead, rest } = newsOf(wallOf(quests, launches, chats, Date.now()));
      bar(short, tone, `${lead} ${rest}`.trim());
      return {
        quests, chats, launches, bot: Boolean(botOf(home)),
        pickup: { on: Boolean(pickup.automation), paused: pickup.paused, last: pickup.last },
        repos: [...new Set(repos.map((r) => r.slug))].sort(),
        homeless: homeless(repos, quests),
      };
    },
    async "quest.move"({ id, to, before, project }: { id: number; to: string; before?: number; project?: string }) {
      await clyde("move_quest", { id, to, ...(before ? { before } : {}), ...(project ? { project } : {}) });
      return {};
    },
    async "quest.start"({ id, project }: { id: number; project?: string }) {
      const { state, reason } = await start({ clyde, orca: cli, home }, { from: "desk", id, project });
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
    /** Orca refuses when the workspace still holds work that isn't committed, and the person sees why. */
    async "quest.clear"({ launch: id }: { launch: string }) {
      const { workspace } = launchBy(id);
      if (workspace && existsSync(workspace)) await must(["worktree", "rm", "--worktree", `path:${workspace}`], 100_000);
      home.change((s) => void (s.launches[id].cleared = true));
      await orca.storage.delete(answersKey(id));
      await orca.storage.delete(trailKey(id));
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
    async "sheet.read"({ launch: id }: { launch: string }): Promise<SheetData> {
      const launch = home.read().launches[id];
      if (!launch || launch.cleared) return { linked: false, stamp: null, answers: {} };
      const [quests, { chats }, answers] = await Promise.all([readBoard(clyde).catch(() => null), readChats(cli), answersOf(id)]);
      // A click whose worker stopped halfway may or may not have arrived.
      for (const [key, a] of Object.entries(answers)) if (a.phase === "sending" && !sending.has(`${id} ${key}`)) answers[key] = { ...a, phase: "unsure" };
      const quest = quests?.find((q) => q.id === launch.quest);
      const current = quest && launchOf(quest, [launch]);
      return { linked: Boolean(launch.chat), answers, stamp: !quest || !current ? null : quest.state === "done" ? "DONE" : stampOf(quest, launch, chats, Date.now()) };
    },
    /** What each step made that nobody has to write down: its commits and its agents' reports. `named` are the commits on the sheet itself. */
    async "sheet.made"({ launch: id, named }: { launch: string; named: string[] }): Promise<{ commits: Commit[]; agents: { id: string; name: string; step: string }[] }> {
      const launch = recorded(id), trail = await trailOf(launch);
      return { commits: await commits(launch.workspace, launch.startedAt, trail, named), agents: await record.agents(launch.workspace, launch.startedAt, trail) };
    },
    async "sheet.file"({ launch, file, from }: { launch: string; file: string; from?: number }) {
      return await readMade(recorded(launch).workspace, file, from);
    },
    async "sheet.diff"({ launch, commit }: { launch: string; commit: string }) {
      return await diff(recorded(launch).workspace, commit);
    },
    /** Notes when a step began, on every sheet. */
    async "sheet.follow"() {
      for (const launch of Object.values(home.read().launches)) if (!launch.cleared && launch.workspace && existsSync(launch.workspace)) await trailOf(launch).catch(() => {});
      return {};
    },
    /** How many lines each step's log has, from the chat's own record. */
    async "sheet.steps"({ launch: id }: { launch: string }) {
      const launch = recorded(id);
      return { counts: await record.counts(launch.workspace, launch.startedAt, await trailOf(launch)) };
    },
    /** What happened in these steps, or what one agent did. */
    async "sheet.did"({ launch: id, steps, agent, from = 0 }: { launch: string; steps?: string[]; agent?: string; from?: number }): Promise<{ did: Did[]; more: boolean }> {
      const launch = recorded(id), did = agent ? await record.agent(launch.workspace, launch.startedAt, agent) : await record.steps(launch.workspace, launch.startedAt, await trailOf(launch), steps ?? []);
      let end = from, size = 0;
      // One line bigger than a part still goes, or the page would ask for it for ever.
      while (end < did.length && ((size += Buffer.byteLength(JSON.stringify(did[end]))) < PART || end === from)) end++;
      return { did: did.slice(from, end), more: end < did.length };
    },
    async "sheet.output"({ launch: id, id: line }: { launch: string; id: string }) {
      const launch = recorded(id);
      return await record.output(launch.workspace, launch.startedAt, line);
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
     * Shows a file of the workspace in Orca, at a line when one is given, a tour in the browser, or a web link a step made in
     * an Orca tab. A sheet is written by an agent, so a file has to really be in the workspace, and a tour has to be served
     * from this computer and still be up.
     */
    async "sheet.open"({ launch: id, file, line, url, link }: { launch: string; file?: string; line?: number; url?: string; link?: string }) {
      const { workspace } = launchBy(id);
      if (link !== undefined) {
        const to = URL.canParse(link) ? new URL(link) : null;
        if (!to || !/^https?:$/.test(to.protocol) || to.username || to.password) throw new Error("Only web links can be opened.");
        if (!workspace) throw new Error("This quest has no workspace.");
        await must(["tab", "create", "--url", to.href, "--worktree", `path:${workspace}`, "--focus"]);
        return {};
      }
      if (url !== undefined) {
        const to = URL.canParse(url) ? new URL(url) : null;
        if (!to || to.protocol !== "http:" || !LOCAL.has(to.hostname) || to.username || to.password) throw new Error("A tour only opens from this computer.");
        if (!await web.up(to.href)) throw new Error("The tour's server has stopped. Ask for the tour again.");
        await web.show(to.href);
        return {};
      }
      if (!workspace) throw new Error("This quest has no workspace.");
      if (line !== undefined && !(Number.isSafeInteger(line) && line > 0)) throw new Error("This line isn't a number.");
      const root = realpathSync(workspace), at = resolve(root, String(file ?? ""));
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
    async "sheet.answer"({ launch: id, key, said, message, held }: { launch: string; key: string; said: string; message: string; held?: string[] }) {
      const launch = launchBy(id);
      return await send(launch, key, said, `From the sheet for quest #${launch.quest}: ${message}`, false, held);
    },
    /** Approves one action for its exact words, then tells the chat. The guard uses the approval up. */
    async "sheet.approve"({ launch: id, key, text }: { launch: string; key: string; text: string }) {
      const launch = launchBy(id);
      if (!launch.workspace) throw new Error("This quest has no workspace.");
      if (hides(text)) throw new Error("This action has characters that don't show, so it can't be approved.");
      const workspace = realpathSync(launch.workspace);
      // Once the guard has used an approval up, or dropped it because the work changed, a click approves it again.
      const again = !isApproved(home.approvals, workspace, text), commit = approve(home.approvals, workspace, text);
      const answer = await send(launch, key, "approve",
        `From the sheet for quest #${launch.quest}: approved, once, for the work as it is now at ${commit.slice(0, 9)}. Run exactly this from ${workspace}, before you change any file:\n\n${text}`, again);
      if (answer.phase === "refused") withdraw(home.approvals, workspace, text);
      return answer;
    },
  });
}

export default function activate(orca: OrcaWorkerApi): void {
  const home = openHome();
  installScripts(dirname(fileURLToPath(import.meta.url)), home.app);
  const answers = desk(orca, { clyde: connectClyde(), orca: orcaCli, home });
  for (const [name, answer] of Object.entries(answers)) orca.panels.handle(name, answer as Parameters<typeof orca.panels.handle>[1]);
  orca.commands.register("wall", async () => void await answers["wall.show"]({}));
  orca.commands.register("chat", async () => void await answers["bot.chat"]({}));
  // The bar says what went wrong by itself.
  const look = () => void answers["wall.read"]({}).catch(() => {});
  look();
  setInterval(look, NEWS_MS).unref();
  setInterval(() => void answers["sheet.follow"]({}).catch(() => {}), STEPS_MS).unref();
}
