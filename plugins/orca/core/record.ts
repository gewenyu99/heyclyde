// What a quest's chat did, read from the record its app keeps: Claude's in ~/.claude/projects, Codex's in ~/.codex/sessions.
// The files grow to many megabytes, so each is read once and then only where it grew. Outputs stay in the file until they're asked for.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Stage } from "./sheet.ts";

/** One thing that happened. `agent` names the agent it started, whose own list can be asked for. */
export type Did = { id: string; at: string; by: string; says: string; cmd: string; stamp: string; agent: string };
export type Trail = { at: string; step: string }[];
type Place = { file: string; start: number; size: number };
type Kept = Did & { call?: Place; result?: Place; /** The whole command or message, when the list has only its start. */ long?: boolean };
type Read = { name: string; path: string; next: number; did: Kept[]; open: Map<string, Kept>; /** Where this agent's latest words are. */ last?: Place; codex: boolean };
export type Folders = { claude: string; codex: string };

export const folders = (): Folders => ({
  claude: join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects"),
  codex: join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions"),
});

const CHUNK = 4 * 1024 * 1024, SAYS = 220, CMD = 400;
/** How much of a long output the page gets: its end. */
export const OUTPUT = 60_000;
const DAY = 86_400_000;
/** The agent writes the sheet all the time, and the person is looking at it. */
const SHEET = /^\.clyde\/quest-\d+\.clyde$/;

const words = (content: any): string => (typeof content === "string" ? content
  : Array.isArray(content) ? content.map((c) => (typeof c?.text === "string" ? c.text : c?.type === "image" ? "[a picture]" : "")).filter(Boolean).join("\n") : "");
const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most).trimEnd()}...` : text);
/** What a command is for, when nobody said: its own first line, past the setup that every command of a chat can begin with. */
const line = (cmd: string) => cut((cmd.replace(/^(?:\s*(?:(?:export|source|set|cd)\s|\w+=)[^;&\n]*(?:;|&&|\n))+/, "").trim() || cmd.trim()).split("\n")[0], 140);
const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/** The person's own words. The apps put notices of their own in the same place, and the quest's prompt isn't news. */
function heard(text: string): Pick<Did, "says" | "cmd"> & { long: boolean } | null {
  const said = text.replace(/^\[Image[^\]]*\]\s*/gm, "").trim();
  if (!said || said.startsWith("<") || /^(Work on Clyde quest #|Stop hook feedback|\[Request interrupted|\[SYSTEM)/.test(said)) return null;
  const own = said.replace(/^From the sheet for quest #\d+: /, ""), command = /^approved, once,.*?change any file:\s*([\s\S]+)$/.exec(own)?.[1];
  if (command) return { says: "Approved a command.", cmd: cut(command.trim(), CMD), long: command.length > CMD };
  return { says: cut(own.replace(/\s+/g, " "), SAYS), cmd: "", long: own.length > SAYS };
}

/** What the log says about one of Claude's tools. Null for the ones that only look something up. */
function claudeTool(name: string, i: any, inside: (path: string) => string): Pick<Did, "says" | "cmd"> & { long?: boolean } | null {
  if (name === "Bash") {
    const cmd = String(i.command ?? "");
    return { says: i.description ? `${String(i.description).replace(/\.$/, "")}.` : line(cmd), cmd: cut(cmd, CMD), long: cmd.length > CMD };
  }
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) {
    const file = inside(String(i.file_path ?? i.notebook_path ?? ""));
    return SHEET.test(file) ? null : { says: `${name === "Write" ? "Wrote" : "Changed"} ${file}.`, cmd: "" };
  }
  if (name === "Agent" || name === "Task") return { says: `Started an agent: ${i.description ?? "no name"}.`, cmd: "" };
  if (name === "WebSearch") return { says: `Searched the web for "${cut(String(i.query ?? ""), SAYS)}".`, cmd: "" };
  if (name === "WebFetch") return { says: `Read ${cut(String(i.url ?? "a page"), SAYS)}.`, cmd: "" };
  if (name === "Skill") return { says: `Used the skill ${i.skill}.`, cmd: "" };
  return mcp(/^mcp__(.+?)__(.+)$/.exec(name)?.slice(1));
}
/** Clyde's own notes are kept by Clyde. Everything else outside the chat is worth a line. */
const mcp = (tool: string[] | undefined) => (tool && !/memory|clyde/i.test(tool[0]) ? { says: `Used ${tool[0].replaceAll("_", " ")}: ${tool[1].replaceAll("_", " ")}.`, cmd: "" } : null);

export function openRecord(at: Folders = folders()) {
  const reads = new Map<string, Read>(), heads = new Map<string, any>();

  function bytes({ file, start, size }: Place): any {
    const fd = openSync(file, "r");
    try {
      const got = Buffer.alloc(size);
      return JSON.parse(got.toString("utf8", 0, readSync(fd, got, 0, size, start)));
    } finally {
      closeSync(fd);
    }
  }
  /** A Codex file's first line says which folder it worked in and which agent it was. */
  function head(file: string): any {
    if (heads.has(file)) return heads.get(file);
    const fd = openSync(file, "r");
    try {
      const got = Buffer.alloc(1024 * 1024), size = readSync(fd, got, 0, got.length, 0), end = got.subarray(0, size).indexOf(10);
      if (end < 0) return null;
      const meta = JSON.parse(got.toString("utf8", 0, end)).payload ?? {};
      const kept = { cwd: meta.cwd, id: meta.id, agent: meta.source?.subagent?.thread_spawn?.agent_path };
      heads.set(file, kept);
      return kept;
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }

  /** The files of one workspace. An agent's file is named after the call or the thread that started it. */
  function files(workspace: string, since: number): Omit<Read, "next" | "did" | "open">[] {
    const found: Omit<Read, "next" | "did" | "open">[] = [], claude = join(at.claude, workspace.replace(/[^A-Za-z0-9]/g, "-"));
    const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
    for (const f of list(claude).filter((f) => f.endsWith(".jsonl"))) {
      found.push({ name: "", path: join(claude, f), codex: false });
      const agents = join(claude, basename(f, ".jsonl"), "subagents");
      for (const a of list(agents).filter((a) => a.endsWith(".jsonl"))) {
        const meta = join(agents, a.replace(/\.jsonl$/, ".meta.json"));
        try {
          const id = JSON.parse(readFileSync(meta, "utf8")).toolUseId;
          if (id) found.push({ name: id, path: join(agents, a), codex: false });
        } catch { /* An agent without this file can't be tied to a step. */ }
      }
    }
    // Codex files its sessions by the day they began, in local time.
    for (let day = since - DAY; day < Date.now() + DAY; day += DAY) {
      const d = new Date(day), dir = join(at.codex, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
      for (const f of list(dir).filter((f) => f.endsWith(".jsonl"))) {
        const meta = head(join(dir, f));
        if (meta?.cwd === workspace) found.push({ name: meta.agent ? meta.id : "", path: join(dir, f), codex: true });
      }
    }
    return found;
  }

  function claudeRow(read: Read, row: any, place: Place, inside: (path: string) => string) {
    const content = row.message?.content, main = !read.name;
    if (row.type === "assistant" && Array.isArray(content)) {
      for (const c of content) {
        if (c.type === "text" && c.text?.trim()) read.last = place;
        if (c.type !== "tool_use" || read.open.has(c.id)) continue;
        const it = claudeTool(c.name, c.input ?? {}, inside);
        if (!it) continue;
        const did: Kept = { id: c.id, at: row.timestamp, by: "", stamp: "", agent: c.name === "Agent" || c.name === "Task" ? c.id : "", ...it, call: place };
        read.open.set(c.id, did), read.did.push(did);
      }
    }
    if (row.type !== "user") return;
    for (const c of Array.isArray(content) ? content : []) {
      const did = c.type === "tool_result" && read.open.get(c.tool_use_id);
      if (!did) continue;
      did.result = place;
      const text = c.is_error ? words(c.content) : "";
      if (c.is_error) did.stamp = text.includes("Clyde's guard stopped") ? "STOPPED BY GUARD" : /^Exit code (\d+)/.exec(text) ? `EXIT ${/^Exit code (\d+)/.exec(text)![1]}` : "FAILED";
    }
    if (!main || row.isMeta || row.isCompactSummary || row.isSidechain || row.origin?.kind === "task-notification") return;
    const said = heard(words(content));
    if (said) read.did.push({ id: row.uuid, at: row.timestamp, by: "You", stamp: "", agent: "", ...said, call: place });
  }

  function codexRow(read: Read, row: any, place: Place, inside: (path: string) => string) {
    const i = row.payload?.type === "item_completed" && row.payload.item;
    if (!i) return;
    const add = (it: Partial<Kept>) => read.did.push({ id: i.id, at: row.timestamp, by: "", says: "", cmd: "", stamp: "", agent: "", call: place, ...it });
    if (i.type === "CommandExecution") {
      const cmd = Array.isArray(i.command) ? String(i.command.at(-1)) : String(i.command ?? "");
      add({ says: line(cmd), cmd: cut(cmd, CMD), long: cmd.length > CMD, stamp: i.exit_code ? `EXIT ${i.exit_code}` : "" });
    } else if (i.type === "FileChange") {
      const changed = Object.keys(i.changes ?? {}).map(inside).filter((f) => !SHEET.test(f));
      if (changed.length) add({ says: `Changed ${changed.join(", ")}.` });
    } else if (i.type === "WebSearch") add({ says: `Searched the web for "${cut(String(i.query ?? ""), SAYS)}".` });
    else if (i.type === "McpToolCall") {
      const it = mcp([String(i.server), String(i.tool)]);
      if (it) add(it);
    } else if (i.type === "SubAgentActivity" && i.kind === "started") add({ says: `Started an agent: ${basename(String(i.agent_path ?? "no name"))}.`, agent: String(i.agent_thread_id ?? "") });
    else if (i.type === "AgentMessage") read.last = place;
    else if (i.type === "UserMessage" && !read.name) {
      const said = heard(words(i.content));
      if (said) add({ by: "You", ...said });
    }
  }

  /** Reads what a file gained. A half-written last line waits for the next time. */
  async function grow(read: Read, inside: (path: string) => string) {
    const size = statSync(read.path).size;
    if (size < read.next) read.next = 0, read.did = [], read.open.clear();
    if (size === read.next) return;
    const fd = openSync(read.path, "r");
    try {
      let rest = Buffer.alloc(0), from = read.next;
      while (from + rest.length < size) {
        const chunk = Buffer.alloc(Math.min(CHUNK, size - from - rest.length)), got = readSync(fd, chunk, 0, chunk.length, from + rest.length);
        if (!got) break;
        const all = Buffer.concat([rest, chunk.subarray(0, got)]);
        let start = 0;
        for (let end; (end = all.indexOf(10, start)) >= 0; start = end + 1) {
          const text = all.toString("utf8", start, end);
          // Most of a record is about the app itself. Those lines aren't worth parsing.
          if (!(read.codex ? text.includes('"item_completed"') : text.includes('"type":"user"') || text.includes('"type":"assistant"'))) continue;
          let row: any;
          try {
            row = JSON.parse(text);
          } catch { continue; }
          (read.codex ? codexRow : claudeRow)(read, row, { file: read.path, start: from + start, size: end - start }, inside);
        }
        rest = Buffer.from(all.subarray(start)), from += start, read.next = from;
        // The wall and the other sheets share this process.
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      closeSync(fd);
    }
  }

  let turn: Promise<unknown> = Promise.resolve();
  /** Everything one workspace's chats did. One at a time, so two askers never read the same bytes twice. */
  function all(workspace: string, since: string): Promise<Read[]> {
    const next = turn.then(async () => {
      const real = existsSync(workspace) ? realpathSync(workspace) : workspace, inside = (path: string) => (path.startsWith(`${real}/`) ? path.slice(real.length + 1) : path);
      const mine: Read[] = [];
      for (const f of files(real, Date.parse(since))) {
        const read = reads.get(f.path) ?? { ...f, next: 0, did: [], open: new Map() };
        reads.set(f.path, read), mine.push(read);
        await grow(read, inside);
      }
      return mine;
    });
    turn = next.catch(() => {});
    return next;
  }

  /** A chat that was forked has the same lines in two files, so each id counts once. */
  const main = (all: Read[], since: string) => [...new Map(all.filter((r) => !r.name).flatMap((r) => r.did).map((d) => [d.id, d])).values()]
    .filter((d) => Date.parse(d.at) >= Date.parse(since)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const show = ({ id, at, by, says, cmd, stamp, agent }: Kept): Did => ({ id, at, by, says, cmd, stamp, agent });

  return {
    /** How many things happened in each step. */
    async counts(workspace: string, since: string, trail: Trail): Promise<Record<string, number>> {
      const counts: Record<string, number> = {};
      for (const d of main(await all(workspace, since), since)) counts[stepAt(trail, d.at)] = (counts[stepAt(trail, d.at)] ?? 0) + 1;
      return counts;
    },
    async steps(workspace: string, since: string, trail: Trail, steps: string[]): Promise<Did[]> {
      return main(await all(workspace, since), since).filter((d) => steps.includes(stepAt(trail, d.at))).map(show);
    },
    /** The agents each step started. What an agent answered is something the step made. */
    async agents(workspace: string, since: string, trail: Trail): Promise<{ id: string; name: string; step: string }[]> {
      return main(await all(workspace, since), since).filter((d) => d.agent).map((d) => ({ id: d.id, name: d.says.replace(/^Started an agent: |\.$/g, ""), step: stepAt(trail, d.at) }));
    },
    async agent(workspace: string, since: string, agent: string): Promise<Did[]> {
      return (await all(workspace, since)).filter((r) => r.name && r.name === agent).flatMap((r) => r.did).map(show);
    },
    /** The whole text behind one line: the output, the file as it was written, or what an agent was asked and answered. `cmd` is the whole command when the line has only its start. */
    async output(workspace: string, since: string, id: string): Promise<{ cmd: string; text: string; cut: boolean }> {
      const mine = await all(workspace, since), did = mine.flatMap((r) => r.did).find((d) => d.id === id);
      if (!did?.call) throw new Error("This isn't in the chat's record any more.");
      const row = bytes(did.call), item = row.payload?.item, parts: string[] = [];
      const use = Array.isArray(row.message?.content) ? row.message.content.find((c: any) => c.id === id) : undefined, i = use?.input ?? {};
      const back = did.result && bytes(did.result).message.content.find((c: any) => c.tool_use_id === id);
      if (did.agent) {
        const last = mine.find((r) => r.name === did.agent)?.last, said = last && bytes(last);
        parts.push(said ? `Answered:\n\n${words(said.message?.content ?? said.payload?.item?.content)}` : "It hasn't answered yet.");
        if (i.prompt) parts.push(`Asked:\n\n${i.prompt}`);
      } else if (did.by) parts.push(words(row.message?.content ?? item?.content));
      else if (item) {
        parts.push(item.type === "CommandExecution" ? item.aggregated_output ?? "" : item.type === "FileChange" ? Object.entries(item.changes ?? {}).map(([p, c]: [string, any]) => `${p}\n\n${c.unified_diff ?? c.content ?? ""}`).join("\n\n")
          : words(item.result?.content) || JSON.stringify(item.result ?? item.arguments ?? "", null, 1));
      } else {
        if (typeof i.content === "string") parts.push(i.content);
        else if (typeof i.old_string === "string") parts.push(`Before:\n\n${i.old_string}\n\nAfter:\n\n${i.new_string ?? ""}`);
        if (did.stamp || parts.length === 0) parts.push(back ? words(back.content) || "It printed nothing." : "It hasn't finished yet.");
      }
      const text = plain(parts.filter(Boolean).join("\n\n")) || "It printed nothing.";
      const whole = Buffer.from(text);
      return { cmd: did.long && !did.by ? String(i.command ?? [item?.command].flat().at(-1)).slice(0, OUTPUT / 3) : "", text: (did.agent ? whole.subarray(0, OUTPUT) : whole.subarray(-OUTPUT)).toString(), cut: whole.length > OUTPUT };
    },
  };
}

/** The step that was running at a moment. What came before the first step has none. */
export const stepAt = (trail: Trail, time: string) => trail.findLast((t) => Date.parse(t.at) <= Date.parse(time))?.step ?? "";
/** Adds to the trail when another step began to run. A sheet says which step runs, but not since when. */
export function follow(trail: Trail, plan: Stage[], at: string): Trail {
  const now = plan.find((s) => s.state === "now")?.id;
  return !now || trail.at(-1)?.step === now ? trail : [...trail, { at, step: now }];
}
