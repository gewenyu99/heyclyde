// memory: Wen's memory server. One Edge Function for MCP, the hooks, clyde-flow's HTTP routes, the console's API, the
// nightly export and the embed sync. auth.ts decides who a request is before anything here runs.
import "jsr:@supabase/functions-js@2/edge-runtime.d.ts";
import * as admin from "./admin.ts";
import { ArchiveUnreadable, sweepAllColdArchives, warmArchive } from "./archive.ts";
import * as cleanup from "./cleanup.ts";
import { servingArms } from "./allocation.ts";
import { allowed, authenticate, baseOf, type Principal, viaProxy } from "./auth.ts";
import * as billing from "./billing/index.ts";
import * as limits from "./billing/limits.ts";
import { config } from "./config.ts";
import { asTenant, hold, root, setting, sql, wen } from "./db.ts";
import { learn } from "./learn.ts";
import * as mcp from "./mcp.ts";
import * as me from "./me.ts";
import * as oauth from "./oauth.ts";
import * as service from "./service.ts";
import * as quests from "./quests.ts";
import { unregisteredScope } from "./access.ts";
import * as store from "./blobs.ts";
import { ACTIVE, exportBlob, exportLine, exportRow, type ExportRules, exportRules, sweep } from "./redact-sweep.ts";
import { CLIENT_VERSION, clientStatus, fromClydeHook, installerNote, SERVER_VERSION } from "./version.ts";
import { Refused, remember } from "./write.ts";
import type { EntryFilter } from "./permissions.ts";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
import { FILES } from "./client/files.ts";

// The Supabase runtime's global for work that outlives the response.
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const AGENT = /^[a-z0-9_-]{1,40}$/;
const MAX_HOOK_BODY = 2_000_000;
// 8 MiB of blobs, base64-encoded, plus the rest of the entry.
const MAX_ENTRY_BODY = 12 * 1024 * 1024;
const WRITE_DEADLINE_MS = 1500;
/** How long a write waits for the archive's batches before its transaction opens. POST /entries answers within about 2 seconds, and
 * the Paseo and Orca plugins give an MCP call 10. */
const ARCHIVE_WAIT_MS = { http: 500, mcp: 7_000 };
/** An MCP body with a call that writes a note. A match in the wrong place only reads the archive early. */
const WRITES_A_NOTE = /"name"\s*:\s*"(remember|complete_quest)"/;
// Tables the export carries, parents first, so a restore can load them in order. Embeddings are rebuilt, not kept.
// What was erased, forgotten and masked goes first, so a restore knows it before the first note lands.
const EXPORT = ["redact_tombstone", "forgotten_entry", "amnestic_mask", "source", "access_group", "entry_access_policy", "entry_grant", "principal_policy", "grant_audit", "entry", "link", "co_use", "question", "qrel", "blob", "entry_blob", "entry_provenance", "device", "agent", "agent_binding", "mcp_session",
  "mcp_client", "retrieval",
  "event", "feedback", "message", "message_delivery", "admin_audit", "link_type_weight", "embed_usage", "param_set", "allocation",
  "openai_usage", "quest", "quest_note", "quest_blob"];

const json = (body: unknown, status = 200) => Response.json(body, { status });
const text = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/** The path after the function's name, so routes read the same as on the old server. */
function routeOf(url: URL) {
  const p = url.pathname.replace(/^\/functions\/v1/, "").replace(/^\/memory/, "");
  return p || "/";
}

async function jsonObject(req: Request, cap: number) {
  try {
    const body = await admin.readJson(req, cap);
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch (e) {
    if (e instanceof admin.ApiError && e.status === 413) throw e;
    return null;
  }
}

// What a "metadata" computer's hook payloads keep: enough to tie events to sessions and folders, never prompts or output.
const HOOK_METADATA = ["session_id", "cwd", "git_remote", "hook_event_name", "tool_name", "matcher", "source", "reason"];

async function hooks(req: Request, event: string, url: URL, who: Principal) {
  let payload;
  try {
    payload = await admin.readJson(req, MAX_HOOK_BODY);
  } catch (e) {
    return json({ error: (e as admin.ApiError).error }, (e as admin.ApiError).status ?? 400);
  }
  const agent = (url.searchParams.get("agent") ?? "").toLowerCase();
  const rawSlot = url.searchParams.get("slot");
  let body = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { body: payload };
  if (who.hooks === "metadata") body = Object.fromEntries(HOOK_METADATA.filter((k) => k in body).map((k) => [k, body[k]]));
  // Past the plan's monthly hook bytes the event is dropped and the hook still answers, so a full log never breaks an agent (R90).
  if (await limits.takeHookBytes(who.entitlement, body)) {
    await service.hook(event, body, AGENT.test(agent) ? agent : null, who.device ?? who.role, rawSlot);
  }
  // memory-hook prints whatever comes back into the agent's context, so an answer is a decision to make. SessionStart's is the
  // board (R47): unread messages and open quests, in at most 5 lines. A board that fails costs the session nothing.
  if (event === "SessionStart" && AGENT.test(agent)) {
    // Whether this token's app/slot has registered an unambiguous agent (R78 / #129), so clyde-hook.sh gates per bot.
    const status = await quests.registrationStatus(who.device ?? who.role, agent, rawSlot).catch(() => null);
    const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
    if (status !== null) {
      headers["x-clyde-registered"] = status.registered ? "1" : "0";
      headers["x-clyde-registered-scope"] = status.scope;
    }
    try {
      return new Response(await quests.board(who.device ?? who.role, agent, "start", rawSlot), { headers });
    } catch (e) {
      console.error(e);
      return new Response("", { headers });
    }
  }
  if (event === "UserPromptSubmit") {
    try {
      const nudge = await service.promptNudge(body, AGENT.test(agent) ? agent : null, who.device ?? who.role, who.hooks === "metadata" ? "metadata" : "full");
      if (nudge) return new Response(nudge, { headers: { "content-type": "text/plain; charset=utf-8" } });
    } catch (e) {
      console.error(e);
    }
  }
  return new Response("");
}

/** What an HTTP caller may read, whatever route it takes: it is no registered agent, so it goes by its credential, under the name
 * its writes carry. The runtime token is the owner's own service and serves every realm. */
const httpScope = (who: Principal) => unregisteredScope(sql, "http", who.device ?? who.role, null, who.role === "runtime");

/** clyde-flow's write, with the runtime token, up to approved. A device token writes as remember does. */
async function httpRemember(req: Request, who: Principal) {
  const payload = await jsonObject(req, MAX_ENTRY_BODY);
  if (!payload) return json({ error: "body must be a JSON object" }, 400);
  await limits.burst(who.entitlement);
  const full = await limits.entriesFull(who.entitlement, payload);
  if (full) return json({ error: full }, 402);
  await limits.assertRemember(who.entitlement, payload);
  await limits.charge(who.entitlement, "remembers_month");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"late">((resolve) => timer = setTimeout(() => resolve("late"), WRITE_DEADLINE_MS));
  try {
    const write = remember(payload, who.role === "runtime" ? "runtime" : "agent", "agent", who.device ?? who.role,
      { agent: "http", context: null, session: null, agentScope: await httpScope(who) });
    const result = await Promise.race([write, deadline]);
    // The write goes on, and commits with this request's transaction, so a retry of the same entry finds it (R49).
    if (result === "late") {
      hold(write);
      return json({ error: "write temporarily unavailable; retry the same entry" }, 503);
    }
    await limits.countBlobs(who.entitlement, result.blobs ?? []);
    return json({ id: result.id, blobs: result.blobs, embedded: result.embedded });
  } catch (e) {
    // Nothing is wrong with the note: Storage couldn't be read. The harness sends it again after a 503, and drops it after a 400.
    if (e instanceof ArchiveUnreadable) return json({ error: e.message }, 503);
    if (e instanceof Refused) return json({ error: e.message }, 400);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function httpRecall(req: Request, who: Principal) {
  const body = (await jsonObject(req, 1 << 20)) ?? {};
  const { query, task = "", scope = null, category = null, context = null, project = null, transferability = null } = body;
  // R29 leaves clyde-flow's recall out: it has no recall_more, so a depth is refused rather than ignored.
  if (!(typeof query === "string" && query.trim()) || typeof task !== "string" || (scope !== null && typeof scope !== "string") || "depth" in body) {
    return json({ error: "body must be {query, task, scope}, with a non-empty query" }, 400);
  }
  const filter: EntryFilter = {};
  for (const [k, v] of [["category", category], ["context", context], ["project", project], ["transferability", transferability]] as const) {
    if (v !== null) {
      if (typeof v !== "string") return json({ error: `${k} must be a string` }, 400);
      filter[k] = v;
    }
  }
  await limits.burst(who.entitlement);
  await limits.charge(who.entitlement, "recalls_month");
  try {
    // Each scope is its own session, so a run draws one arm and keeps it.
    return text(await service.recall(`http-${scope || "global"}`, query, task, "http", scope || null, who.device ?? who.role, "http", "packet",
      await httpScope(who), filter));
  } catch (e) {
    if (e instanceof Refused) return json({ error: e.message }, 400);
    throw e;
  }
}

// A stable order per table, so offset paging never skips or repeats a row.
const ORDER: Record<string, string> = {
  redact_tombstone: "owner_id, id_sha256, mode", forgotten_entry: "id", amnestic_mask: "owner_id, created_at, id",
  source: "owner_id, id", entry: "owner_id, id", link: "owner_id, src, dst, type", co_use: "owner_id, src, dst", question: "id",
  qrel: "question_id, entry_id", blob: "owner_id, sha256", entry_blob: "owner_id, entry_id, name", entry_provenance: "owner_id, entry_id",
  agent: "owner_id, name", agent_binding: "owner_id, principal, client", access_group: "owner_id, id", entry_access_policy: "owner_id, entry_id", entry_grant: "owner_id, entry_id, source",
  principal_policy: "owner_id, principal", grant_audit: "owner_id, created_at, id", mcp_session: "owner_id, id", mcp_client: "owner_id, session_id",
  retrieval: "created_at, id", event: "id",
  feedback: "id", message: "id", message_delivery: "id", quest: "id", quest_note: "id", quest_blob: "quest_id, name", admin_audit: "id", link_type_weight: "src_pattern, link_type, dst_pattern", device: "id",
  embed_usage: "month", param_set: "id", allocation: "param_set", openai_usage: "month, kind",
};
// Every page is cut by bytes as well as rows, so its row count is only the most it takes. 2,000 rows of hook events or recalls
// can pass 100 MB of JSON, more than the function's memory, which is what ended the nightly backup with HTTP 546 (R23).
const PAGE = (table: string) => table === "blob" ? 500 : 2000;
const BLOB_PAGE_BYTES = 16 * 1024 * 1024;
const PAGE_BYTES = Number(Deno.env.get("MEMORY_EXPORT_PAGE_BYTES")) || 8 * 1024 * 1024;

/** What each owner on a page has erased or scrubbed that the page may still hold. */
async function exportRulesFor(rows: Record<string, any>[]) {
  const rules = new Map<string, ExportRules | null>();
  for (const owner of new Set(rows.map((r) => r.owner_id as string | null))) if (owner) rules.set(owner, await exportRules(root, owner));
  return rules;
}

/** One page of the blob table. A page holds at most 500 rows and about 16 MiB of blob bytes, so the row count it returns
 * (x-rows) can be less than a full page, and x-truncated says it was cut for size. Postgres blobs go out as base64. A Storage blob
 * goes out too if it is 4 MiB or less and the export is still within MEMORY_EXPORT_STORED_TOTAL bytes of them, counted in sha256
 * order so each page can tell without remembering the last. Any other Storage blob goes out with content null, and so does one
 * whose object is missing, and x-missing-blobs counts them. */
async function exportBlobs(offset: number) {
  const head = await sql`select owner_id, sha256, media_type, size, stored, created_at,
      case when stored = 'storage' and size <= ${store.EXPORT_BLOB_MAX}
        then sum(size) filter (where stored = 'storage' and size <= ${store.EXPORT_BLOB_MAX}) over (order by owner_id, sha256) end as running
    from memory.blob order by owner_id, sha256 limit ${PAGE("blob")} offset ${offset}`;
  const page: Record<string, any>[] = [];
  let bytes = 0, truncated = false;
  for (const r of head) {
    const carried = r.stored === "db" || (r.running !== null && r.running <= store.EXPORT_STORED_TOTAL);
    const cost = carried ? r.size : 0;
    if (page.length && bytes + cost > BLOB_PAGE_BYTES) {
      truncated = true;
      break;
    }
    bytes += cost;
    page.push(r);
  }
  const inDb = new Map((await sql`select owner_id, sha256, content from memory.blob where stored = 'db' and sha256 = any(${page.map((r) => r.sha256)}::text[])`)
    .map((r) => [`${r.owner_id}/${r.sha256}`, r.content as Uint8Array]));
  let missing = 0;
  const lines: string[] = [], rules = await exportRulesFor(page);
  for (const r of page) {
    const { running, ...raw } = r;
    let row: Record<string, any> = raw, content: Uint8Array | null = null;
    if (r.stored === "db") content = inDb.get(`${r.owner_id}/${r.sha256}`) ?? null;
    else {
      if (running !== null && running <= store.EXPORT_STORED_TOTAL && store.storageOn()) content = await store.get(r.sha256, r.owner_id);
      if (!content) missing++;
    }
    [row, content] = await exportBlob(row, content, rules.get(r.owner_id) ?? null);
    lines.push(JSON.stringify({ table: "blob", row: { ...row, content: content ? { base64: encodeBase64(new Uint8Array(content)) } : null } }) + "\n");
  }
  const headers: Record<string, string> = { "content-type": "application/x-ndjson", "x-rows": String(page.length), "x-missing-blobs": String(missing) };
  if (truncated) headers["x-truncated"] = "1";
  return new Response(lines.join(""), { headers });
}

/** With no table, the tables to export in load order, with each one's page size and row count. With ?table=&offset=, one page of that
 * table as NDJSON, one {table, row} per line, and its row count in x-rows. Pages keep each request inside the
 * function's limits, so the export can't be cut off mid-stream. bytea goes out as base64. */
async function exportPage(url: URL) {
  await root`insert into memory.setting (name, value)
    values ('export_active_until', (now() + interval '20 minutes')::text)
    on conflict (name) do update set value = excluded.value`.catch(() => {});
  const table = url.searchParams.get("table");
  if (!table) {
    const tables = [];
    for (const t of EXPORT) tables.push({ table: t, page: PAGE(t), rows: (await sql`select count(*) as n from ${sql("memory." + t)}`)[0].n });
    const [{ now, active }] = await root`select clock_timestamp() as now,
      (select count(*)::int from memory.redact_job where state = any(${ACTIVE}::text[]) and not coalesce(spans_temp ? 'archive_only', false)) as active`;
    return json({ tables, exported_at: now, active_redact_jobs: active });
  }
  if (!EXPORT.includes(table)) return json({ error: `Can't export ${table}.` }, 400);
  const offset = Number(url.searchParams.get("offset") ?? 0);
  if (!Number.isInteger(offset) || offset < 0) return json({ error: "offset must be a whole number." }, 400);
  if (table === "blob") return exportBlobs(offset);
  // Postgres adds up the rows' sizes as text and sends only those that fit, always at least one, so a page never has to be
  // held to be measured. x-truncated says it was cut for size, and the reader goes on from where it stopped.
  const order = sql.unsafe(ORDER[table]);
  const rows = await sql`select * from (
      select t.*, row_number() over (order by ${order}) as page_row, count(*) over () as page_rows,
        sum(octet_length(t::text)) over (order by ${order} rows unbounded preceding) as page_bytes
      from (select * from ${sql("memory." + table)} order by ${order} limit ${PAGE(table)} offset ${offset}) t) p
    where page_row = 1 or page_bytes <= ${PAGE_BYTES} order by page_row`;
  const truncated = rows.length > 0 && rows.length < Number(rows[0].page_rows);
  const rules = await exportRulesFor(rows);
  const body = rows.map(({ page_row: _row, page_rows: _rows, page_bytes: _bytes, ...raw }) => {
    const row = exportRow(table, raw, rules.get(raw.owner_id) ?? null);
    if (!row) return "";
    if (row.content instanceof Uint8Array) row.content = { base64: encodeBase64(row.content) };
    return exportLine(table, row, rules.get(raw.owner_id) ?? null);
  }).join("");
  const headers: Record<string, string> = { "content-type": "application/x-ndjson", "x-rows": String(rows.length) };
  if (truncated) headers["x-truncated"] = "1";
  return new Response(body, { headers });
}

// The files a new computer's installer fetches, and the release's manifest with its signature (manifest.sig). memory/deploy.sh
// bakes ./client into ./client/files.ts: it stamps memory-hook with CLIENT_VERSION, writes a manifest of the version and
// every file's sha256, and signs that manifest with the offline key. A computer verifies the manifest against the public key
// it saved at install, then each file against its line, so only files of one signed release install.
const CLIENT_FILES = ["install.sh", "memory-hook", "claude-settings.json", "codex-hooks.json", "signing-pub.pem", "gemini-hook",
  "gemini-hooks.json", "gemini-extension.json", "antigravity-mcp.json", "clyde-hook.sh", "clyde-gate.sh", "clyde-rule.md",
  "antigravity-hooks.json"];
const SERVED = new Set([...CLIENT_FILES, "manifest", "manifest.sig"]);
const CLAIM = /^[A-Za-z0-9_-]{20,100}$/;

function clientFile(name: string) {
  return FILES[name];
}

/** The installer, its files, and the sign-in hand-off. All open: nothing here reveals data or mints a token without the
 * PKCE verifier and the owner's sign-in. */
async function install(req: Request, path: string, url: URL) {
  if (path === "/install") return text(clientFile("install.sh"));
  if (path === "/install/check" && req.method === "POST") {
    return oauth.installCheck(req, String((await admin.readJson(req, 4096))?.email ?? ""));
  }
  if (path === "/install/config") {
    return json({ auth: `${Deno.env.get("SUPABASE_URL")}/auth/v1`, key: Deno.env.get("SUPABASE_ANON_KEY") });
  }
  let m;
  if ((m = /^\/install\/files\/([^/]+)$/.exec(path)) && SERVED.has(m[1]) && clientFile(m[1])) return text(clientFile(m[1]));
  if (path === "/install/approve") {
    const claim = url.searchParams.get("claim") ?? "", code = url.searchParams.get("code") ?? "";
    if (!CLAIM.test(claim) || !code) {
      return text(`memory: that sign-in link didn't work. ${url.searchParams.get("error_description") ?? ""}`.trim(), 400);
    }
    await sql`insert into memory.install_claim (id, auth_code) values (${claim}, ${code})
      on conflict (id) do update set auth_code = excluded.auth_code, created_at = now()`;
    return text("memory: signed in. Go back to your terminal, it finishes on its own.\n");
  }
  if ((m = /^\/install\/claim\/([^/]+)$/.exec(path)) && CLAIM.test(m[1])) {
    // Once only, and only within 15 minutes of the click.
    const [row] = await sql`delete from memory.install_claim where id = ${m[1]} returning auth_code, created_at > now() - interval '15 minutes' as fresh`;
    if (!row) return new Response(null, { status: 204 });
    return row.fresh ? json({ auth_code: row.auth_code }) : json({ error: "That sign-in expired. Run the installer again." }, 410);
  }
  return json({ error: "No such endpoint." }, 404);
}

// The console's routes that stay postgres (R49): billing sees every owner, secrets live in Vault, and a restore loads every
// owner's rows. The rest of the console runs as memory_console, held to Wen's rows.
const CONSOLE_AS_POSTGRES = /^\/api\/v1\/(billing\/|secrets\/|import$)/;

/** Whose tenant a request runs in (R49), or null to stay postgres. A device, an OAuth client or a sign-in runs as its owner.
 * The runtime token, and a sign-in whose user id isn't a uuid (only a closed, allowlisted sign-in has one), run as Wen. The
 * console runs as Wen too. Cron, the backup, the open routes and the webhooks stay postgres. */
async function tenantOf(who: Principal, method: string, path: string): Promise<{ owner: string; console: boolean } | null> {
  // The owner's cleanup routes wait on Storage, so they open their own short transactions instead (cleanup.ts).
  if (who.role === "owner" && cleanup.isOwnerPath(method, path)) return null;
  const isConsole = who.role === "admin" || who.role === "research";
  if (isConsole && CONSOLE_AS_POSTGRES.test(path)) return null;
  if (!isConsole && !["device", "owner", "runtime"].includes(who.role)) return null;
  const owner = (isConsole || who.role === "runtime" ? null : who.owner) ?? await wen();
  if (!owner) throw new admin.ApiError(503, "Clyde has no owner set (setting owner_id), so it can't tell whose memory this is.");
  return { owner, console: isConsole };
}

/** Reads what a write asks of the archive before its transaction opens. Returns the request, its body still to be read. */
async function archiveFirst(req: Request, path: string, who: Principal, owner: string): Promise<Request> {
  if (req.method !== "POST" || who.denied) return req;
  if (path === "/entries") {
    await warmArchive(owner, ARCHIVE_WAIT_MS.http);
  } else if (path === "/mcp" || path === "/mcp/") {
    const raw = new Uint8Array(await req.arrayBuffer());
    if (WRITES_A_NOTE.test(new TextDecoder().decode(raw))) await warmArchive(owner, ARCHIVE_WAIT_MS.mcp);
    return new Request(req.url, { method: req.method, headers: req.headers, body: raw });
  }
  return req;
}

async function route(req: Request, time: (entry: string) => void): Promise<Response> {
  const url = new URL(req.url), path = routeOf(url);
  const who = await authenticate(req, path);
  if (who instanceof Response) return who;
  if (who.timing) time(who.timing);
  const timings: string[] = [];
  try {
    // Every OpenAI token this request spends counts against its owner's plan (R38).
    return await limits.within(who.entitlement, async () => {
      const tenant = await tenantOf(who, req.method, path);
      const asked = tenant && !tenant.console ? await archiveFirst(req, path, who, tenant.owner) : req;
      // What amnestics, forget and redact need of the archive is read before the request's transaction opens, since Storage may be slow.
      const archive = tenant && (path === "/mcp" || path === "/mcp/") && !who.denied ? await cleanup.archiveAhead(asked, tenant.owner) : null;
      const res = tenant
        ? await asTenant(tenant.owner, () => serve(asked, url, path, who, archive), { console: tenant.console, timings })
        : await serve(req, url, path, who);
      if (!who.denied && who.entitlement?.plan.open && !(path === "/me" && req.method === "DELETE")) {
        const declared = res.headers.get("content-length");
        let bytes = declared !== null ? Number(declared) : 0;
        if (declared === null && res.body) bytes = (await res.clone().arrayBuffer()).byteLength;
        await limits.meterRequest(who.entitlement, bytes).catch((e) => console.error("meterRequest:", e));
      }
      return res;
    });
  } finally {
    for (const t of timings) time(t);
  }
}

async function serve(req: Request, url: URL, path: string, who: Principal, archive: cleanup.Archive | null = null): Promise<Response> {
  const m = req.method;

  if (path === "/healthz") {
    await sql`select 1`;
    return json({ ok: true, arms: await servingArms(sql).catch(() => config.arms), version: SERVER_VERSION, client_version: CLIENT_VERSION });
  }
  if (path === "/mcp" || path === "/mcp/") return mcp.handle(req, who, archive);
  if (path.startsWith("/billing/")) return billing.handle(req, path, url, await viaProxy(req));
  if (path.startsWith("/.well-known/oauth-protected-resource")) return oauth.resourceMetadata(await baseOf(req));
  // Google Connected Apps verifies the domain by this file (R58). Its content is a setting, empty until Google issues it.
  if (path === "/.well-known/google-connected-apps") {
    return new Response(await setting("google_connected_apps_verification"), {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  // OpenAI plugin / app verification reads its token from memory.setting so submitting takes a row update, not a deploy.
  if (path === "/.well-known/openai-apps-challenge") {
    return new Response((await setting("openai_apps_challenge")).trim(), {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (path.startsWith("/oauth/")) {
    // The Worker asks for JSON and renders the pages (R46). Anyone else, a caller straight to Supabase included, gets text.
    const asJson = (req.headers.get("accept") ?? "").includes("application/json") && await viaProxy(req);
    return oauth.handle(req, await baseOf(req), path, url, asJson);
  }
  if (m === "GET" && path === "/invite/info") return oauth.inviteInfo(url);
  if (m === "POST" && path === "/invite/signup") return oauth.inviteSignup(req);
  if (path === "/install" || path.startsWith("/install/")) return install(req, path, url);
  if (m === "POST" && path === "/devices/claim") {
    const data = await admin.readJson(req);
    await limits.assertAgentSlot(who.entitlement, String(data?.name ?? ""));
    return admin.claimDevice(data, who.owner ?? null);
  }
  // R55: the signed-in owner's own notes (the reviewer account; R51's site builds on these).
  if (path === "/me" || path.startsWith("/me/")) {
    if (who.role !== "owner" || !who.owner) return json({ error: "Sign in to use /me." }, 403);
    if (cleanup.isOwnerPath(m, path)) return cleanup.handle(req, path, who.owner);
    return me.handle(req, path, who.owner);
  }
  if (path.startsWith("/api/v1") || path === "/") {
    return path === "/" ? json({ ok: true }) : admin.handle(req, path, who.role === "research" ? "research" : "admin");
  }

  let match;
  if (m === "POST" && (match = /^\/hooks\/([^/]+)$/.exec(path))) return hooks(req, decodeURIComponent(match[1]), url, who);
  if (m === "GET" && (match = /^\/messages\/([^/]+)$/.exec(path))) {
    // The inbox and the quests posted since this computer's agent last saw the board, in at most 5 lines (R47).
    const rawSlot = url.searchParams.get("slot");
    const messages = await quests.board(who.device ?? who.role, decodeURIComponent(match[1]).toLowerCase(), "prompt", rawSlot);
    // A hook that sends no version predates self-update and can't fix itself or print its own line, so it hears it here.
    // One that does send a version prints its own, when its update has failed.
    // clyde-hook.sh copied from the docs before 20261117.1 sends no version and has nothing to update, so it hears nothing.
    const sent = req.headers.get("x-memory-client-version");
    const note = who.role === "device" && !who.device?.startsWith("oauth:") && !(sent === null && fromClydeHook(req.headers.get("user-agent")))
      ? installerNote(clientStatus(sent, config.clientCutoffDays), false)
      : "";
    return text(note ? `${messages}${note}\n` : messages);
  }
  if (m === "POST" && path === "/entries") return httpRemember(req, who);
  if (m === "GET" && (match = /^\/entries\/([^/]+)$/.exec(path))) {
    const entry = await service.getEntry("http", decodeURIComponent(match[1]), null, await httpScope(who));
    return entry === null ? json({ error: "no such entry" }, 404) : text(entry);
  }
  if (m === "GET" && (match = /^\/blobs\/([^/]+)$/.exec(path))) {
    await limits.assertArtifacts(who.entitlement);
    const blob = await service.readBlob(match[1], await httpScope(who));
    // One answer for a file that isn't there and for one this caller may not read, so nobody can ask which of the two it is.
    if (!blob?.public || !blob.permitted) return json({ error: "no such blob" }, 404);
    if (blob.stored === "storage") {
      // A link that works for 10 minutes. A restored blob whose file wasn't in the backup is a 404.
      if (!store.storageOn()) return json({ error: service.notInBackup(match[1]) }, 404);
      try {
        const signed = await store.signDownload(String(blob.sha256));
        await limits.meterSignedEgress(Number(blob.size ?? 0));
        return new Response(null, { status: 302, headers: { location: signed } });
      } catch (e) {
        if (e instanceof store.NotStored) return json({ error: service.notInBackup(match[1]) }, 404);
        throw e;
      }
    }
    return new Response(blob.content, { headers: { "content-type": blob.media_type, "x-content-type-options": "nosniff" } });
  }
  if (m === "POST" && path === "/blobs/sweep") {
    // Uploads nobody cited in two hours: the file in incoming/, and the row that says it is expected.
    // Cold-archive cleanup runs asynchronously via waitUntil (unless ?sync=1 is passed by tests) so pg_cron never times out.
    const files = store.storageOn() ? await store.sweepIncoming() : 0;
    const rows = await sql`delete from memory.upload where created_at < now() - make_interval(secs => ${store.UPLOAD_TTL_SECONDS}) returning 1`;
    if (url.searchParams.get("sync") === "1") {
      const cold = await sweepAllColdArchives(undefined, { ignoreBackupWindow: true });
      return json({ swept: files, uploads: rows.length, cold });
    }
    if (store.storageOn()) {
      EdgeRuntime.waitUntil(sweepAllColdArchives().catch((e) => console.error("cold archive sweep failed:", e)));
    }
    return json({ swept: files, uploads: rows.length, cold_started: store.storageOn() });
  }
  if (m === "POST" && path === "/redact/sweep") {
    // Confirmed redacts, masked copies and files to delete (cleanup.ts). ?sync=1 answers with what it did, for the tests.
    if (url.searchParams.get("sync") === "1") return json(await sweep());
    EdgeRuntime.waitUntil(sweep().catch((e) => console.error("redact sweep failed:", e)));
    return json({ started: true }, 202);
  }
  if (m === "POST" && path === "/recall") return httpRecall(req, who);
  if (m === "GET" && path === "/export") return exportPage(url);
  if (m === "POST" && path === "/learn") return json(await learn());
  if (m === "POST" && path === "/embeddings/sync") {
    EdgeRuntime.waitUntil(admin.runEmbeddingSync("periodic"));
    return json({ started: true }, 202);
  }
  return json({ error: "No such endpoint." }, 404);
}

// Any origin may call, since every route but /healthz takes a bearer token and nothing rides on cookies. The console
// runs on another origin.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, mcp-session-id, mcp-protocol-version, x-memory-client-version, x-memory-update-failed, x-clyde-slot",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-expose-headers": "mcp-session-id, retry-after, x-rows, www-authenticate, x-memory-version, x-memory-client-latest, x-memory-client-status, x-clyde-registered, x-clyde-registered-scope, server-timing",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  let res: Response;
  const timing: string[] = [];
  try {
    res = await route(req, (t) => timing.push(t));
  } catch (e) {
    if (e instanceof limits.Limited) res = e.response;
    else if (e instanceof admin.ApiError) res = json({ error: e.error }, e.status);
    else {
      // R53: an error says what happened and how to find it in the log, and an MCP client gets it as JSON-RPC.
      const ref = crypto.randomUUID().slice(0, 8);
      console.error(`ref ${ref}:`, e);
      const message = `Clyde hit an unexpected error handling this request (ref ${ref}): ${(e as Error)?.name ?? "Error"}. ` +
        "Try again, and report the ref if it keeps happening.";
      res = routeOf(new URL(req.url)).startsWith("/mcp")
        ? json({ jsonrpc: "2.0", id: null, error: { code: -32603, message } }, 500)
        : json({ error: message }, 500);
    }
  }
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  if (timing.length && !res.headers.has("server-timing")) res.headers.set("server-timing", timing.join(", "));
  // Every answer carries the server's version and the newest client version, the one a hook updates itself to. A client
  // that sent its own also hears where it stands (R31).
  res.headers.set("x-memory-version", SERVER_VERSION);
  res.headers.set("x-memory-client-latest", CLIENT_VERSION);
  const sent = req.headers.get("x-memory-client-version");
  if (sent) res.headers.set("x-memory-client-status", clientStatus(sent, config.clientCutoffDays));
  return res;
});
