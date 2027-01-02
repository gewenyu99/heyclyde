import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeWhole } from "./home.ts";

export const WAKE_TRIGGERS = ["urgent_quest", "handoff", "urgent_message"] as const;
export const AUTHORITY = ["read_only", "standard", "autonomous"] as const;
const CONTEXTS = ["work", "home", "hobby", "personal", "both"] as const;
const WAIT_MS = 20_000, MOST_SAME_NAMES = 50;

export type SetupAnswers = { context: string; strict: boolean; autoWake: boolean; wakeOn: string[]; groups: string[]; authority: string; name?: string };
export type OwnToken = { name: string; token: string };
type Server = { mcp: URL; computerToken: string };

export const ANSWER_FLAGS = ["--context", "--auto-wake", "--groups", "--authority"] as const;
export const OPTIONAL_ANSWER_FLAGS = ["--wake-on", "--strict-projects", "--clyde-name"] as const;

export const SETUP_QUESTIONS = [
  "What am I? (--role, --context work|home|hobby|personal|both, --strict-projects yes|no)",
  `Do I wake by myself for urgent work? (--auto-wake yes|no, --wake-on ${WAKE_TRIGGERS.join(",")})`,
  "What may I read beyond my projects? (--groups <access group,...> or --groups none)",
  `How much may I do on my own? (--authority ${AUTHORITY.join("|")})`,
] as const;

export const questionsFor = (bot: string, repo: string) =>
  `Ask the person these four questions, then run ./desk bots setup '${bot}' --repo ${repo} again with the answers:\n${SETUP_QUESTIONS.map((q, i) => `  ${i + 1}. ${q}`).join("\n")}`;

const listOf = (raw: string) => [...new Set(raw.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean))];
function yesOrNo(flag: string, raw: string): boolean {
  if (raw !== "yes" && raw !== "no") throw new Error(`${flag} must be yes or no.`);
  return raw === "yes";
}

export function parseAnswers(flags: Record<string, string | boolean>): SetupAnswers | undefined {
  const given = (flag: string) => typeof flags[flag] === "string" ? flags[flag] as string : undefined;
  if (![...ANSWER_FLAGS, ...OPTIONAL_ANSWER_FLAGS].some((f) => given(f) !== undefined)) return undefined;
  const missing = ANSWER_FLAGS.filter((f) => given(f) === undefined);
  if (missing.length) throw new Error(`Setup needs every answer together. Missing: ${missing.join(", ")}.`);
  const context = given("--context")!, authority = given("--authority")!, groups = given("--groups")!;
  if (!(CONTEXTS as readonly string[]).includes(context)) throw new Error(`--context must be one of ${CONTEXTS.join(", ")}.`);
  if (!(AUTHORITY as readonly string[]).includes(authority)) throw new Error(`--authority must be one of ${AUTHORITY.join(", ")}.`);
  const autoWake = yesOrNo("--auto-wake", given("--auto-wake")!), wakeOn = listOf(given("--wake-on") ?? "");
  const unknown = wakeOn.filter((t) => !(WAKE_TRIGGERS as readonly string[]).includes(t));
  if (unknown.length) throw new Error(`--wake-on takes ${WAKE_TRIGGERS.join(", ")}.`);
  if (autoWake && !wakeOn.length) throw new Error("--auto-wake yes needs --wake-on with at least one trigger.");
  const name = given("--clyde-name");
  return {
    context, authority, autoWake, wakeOn, groups: groups === "none" ? [] : listOf(groups), strict: yesOrNo("--strict-projects", given("--strict-projects") ?? "no"), ...(name ? { name } : {}),
  };
}

export const agentNameOf = (bot: string) => bot.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

const fileFor = (configDir: string, slot: string) => join(configDir, "bots", `${slot}.json`);

export function readOwnToken(configDir: string, slot: string): OwnToken | null {
  const file = fileFor(configDir, slot);
  if (!slot || !existsSync(file)) return null;
  const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<OwnToken>;
  if (typeof saved.name !== "string" || typeof saved.token !== "string" || !saved.token) throw new Error(`${file} can't be read. Run ./desk bots setup for this bot again.`);
  return { name: saved.name, token: saved.token };
}

async function post(web: typeof fetch, url: URL, token: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await web(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(WAIT_MS),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { status: response.status, session: response.headers.get("mcp-session-id"), body: await response.json().catch(() => null) as any };
}

const tokenRoute = (mcp: URL) => new URL(mcp.href.replace(/\/mcp$/, "/bots/token"));

async function stillWorks(web: typeof fetch, server: Server, own: OwnToken): Promise<boolean> {
  return (await post(web, server.mcp, own.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status !== 401;
}

function savedToken(configDir: string, slot: string): OwnToken | null {
  try {
    return readOwnToken(configDir, slot);
  } catch {
    return null;
  }
}

function namesInOtherSlots(configDir: string, slot: string): Set<string> {
  const dir = join(configDir, "bots");
  const slots = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length)).filter((s) => s !== slot) : [];
  return new Set(slots.flatMap((s) => savedToken(configDir, s)?.name ?? []));
}

function derivedNames(bot: string): string[] {
  const base = agentNameOf(bot);
  return Array.from({ length: MOST_SAME_NAMES }, (_, i) => i ? `${base.slice(0, 40 - `-${i + 1}`.length)}-${i + 1}` : base);
}

const TAKEN = new Set(["slot_conflict", "name_taken"]);

export async function ensureOwnToken(server: Server, configDir: string, slot: string, bot: string, wanted: string | undefined, web: typeof fetch = fetch): Promise<OwnToken & { made: boolean }> {
  const saved = savedToken(configDir, slot);
  if (saved && (!wanted || wanted === saved.name) && await stillWorks(web, server, saved)) return { ...saved, made: false };
  const ask = (body: object) => post(web, tokenRoute(server.mcp), server.computerToken, { label: `Orca bot ${bot}`.slice(0, 80), slot, ...body });
  const mintOrRotate = async (who: object) => {
    const got = await ask(who), code = got.body?.code;
    return got.status === 409 && (code === "has_token" || (wanted && code === "slot_conflict")) ? await ask({ ...who, action: "rotate" }) : got;
  };
  let got = await mintOrRotate(wanted ? { bot: wanted } : {});
  if (!wanted && (got.body?.code === "slot_empty" || TAKEN.has(got.body?.code))) {
    const elsewhere = namesInOtherSlots(configDir, slot);
    for (const name of derivedNames(bot).filter((n) => !elsewhere.has(n))) {
      got = await mintOrRotate({ bot: name });
      if (!TAKEN.has(got.body?.code)) break;
    }
  }
  if (typeof got.body?.token !== "string" || typeof got.body?.bot !== "string") {
    throw new Error(got.status === 401 || (got.status === 404 && !got.body?.code) ? "this Clyde server has no bot tokens yet, or this computer's sign-in ended" : String(got.body?.error ?? `Clyde answered HTTP ${got.status}.`));
  }
  const own = { name: got.body.bot, token: got.body.token };
  writeWhole(fileFor(configDir, slot), `${JSON.stringify(own)}\n`);
  return { ...own, made: true };
}

export async function registerOwn(server: Server, own: OwnToken, profile: { description: string; repo: string }, answers: SetupAnswers, web: typeof fetch = fetch): Promise<string> {
  const opened = await post(web, server.mcp, own.token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "clyde-orca-setup", version: "1" } } });
  if (!opened.session) throw new Error(String(opened.body?.error?.message ?? opened.body?.error ?? `Clyde answered HTTP ${opened.status}.`));
  const said = await post(web, server.mcp, own.token, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "register_agent", arguments: {
        name: own.name, context: answers.context, surface: "orca", description: profile.description, projects: [profile.repo], strict_projects: answers.strict,
        auto_wake: answers.autoWake, wake_triggers: answers.wakeOn, requested_groups: answers.groups, authority_mode: answers.authority,
      },
    },
  }, { "mcp-session-id": opened.session });
  const text = String(said.body?.result?.content?.[0]?.text ?? said.body?.error?.message ?? said.body?.error ?? `Clyde answered HTTP ${said.status}.`);
  if (said.body?.error || said.body?.result?.isError || !said.body?.result) throw new Error(text);
  return text;
}
