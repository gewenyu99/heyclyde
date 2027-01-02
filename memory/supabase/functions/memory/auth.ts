// Who a request is. Each computer holds its own device token, clyde-flow holds the runtime token, the console holds the
// admin token, the weekly researcher holds the research token, the nightly backup holds the backup token and pg_cron holds the
// cron secret. Only SHA-256 hashes are
// stored, so a database read never yields a token.
import { blockedOrigin, entitled, forget, geoOf, refusal, refusal451, type Verdict } from "./billing/entitlement.ts";
import { isWebhook } from "./billing/index.ts";
import { root, root as sql, type Row, secret, setting, wen } from "./db.ts";
import { sha256 } from "./embed.ts";
import { resourceMetadataUrl } from "./oauth.ts";
import { reportable } from "./version.ts";

export type Kind = "open" | "agent" | "admin" | "backup" | "cron" | "owner" | "webhook" | "main-owner";
export type Principal = {
  role: "anyone" | "device" | "runtime" | "admin" | "research" | "backup" | "cron" | "owner";
  device?: string;
  boundAgent?: string;
  /** For a device: "full" keeps hook payloads, "metadata" keeps only the event, session, folder and tool name. */
  hooks?: string;
  /** For a device: the memory-hook version it last reported (R31), or null for a hook that predates versions. */
  clientVersion?: string | null;
  /** For a device: whether its hook said, on its last call, that its last self-update failed. */
  updateFailed?: boolean;
  /** For a device: whether a hook has ever called. A computer that only uses MCP never has. */
  hookSeen?: boolean;
  /** The Supabase Auth user id behind the credential: an OAuth client's or a sign-in's user, or the user who claimed a device.
   * Wen's runtime, admin, backup and cron credentials, and devices claimed before R38, have none. Tenancy (R25) scopes
   * data by it; billing keys entitlement by it. */
  owner?: string;
  /** For an owner: the plan and access the entitlement check found (R38). */
  entitlement?: Verdict;
  /** For an MCP client whose plan isn't open: the 402 or 451 its tools/call gets. initialize and tools/list still work, so
   * the client connects and can show why. */
  denied?: Response;
  /** Set while owner_only is on and this isn't the owner: authenticate refuses it. */
  shutOut?: boolean;
  /** The Server-Timing entry of the entitlement check. */
  timing?: string;
};

/** Which credential a path takes. /healthz and the console's files take none. Any path not named takes none of them
 * and gets 401. */
export function credentialFor(path: string, token = ""): Kind | null {
  if (path === "/billing/usage/report" || path === "/billing/guard" || path === "/billing/lapse") return "cron";
  if (isWebhook(path)) return "webhook";
  if (path === "/billing/checkout" || path === "/billing/thanks" || path === "/seats") return "open";
  if (path === "/healthz" || path === "/install" || path.startsWith("/install/") || path === "/invite/signup" || path === "/invite/info") return "open";
  // The website's and the installer's own sign-in calls, through the Worker (oauth.ts).
  if (path === "/auth/v1/otp" || path === "/auth/v1/token") return "open";
  if (path.startsWith("/oauth/") || path.startsWith("/.well-known/")) return "open";
  if (path === "/devices/claim" || path === "/me" || path.startsWith("/me/")) return "owner";
  if (path === "/admin/overrides") return "main-owner";
  if (path === "/" || path === "/api/v1" || path.startsWith("/api/v1/")) return "admin";
  if (["/mcp", "/mcp/", "/entries", "/recall"].includes(path)) return "agent";
  if (path === "/blobs/sweep" || path === "/redact/sweep") return "cron";
  if (path === "/bots/token" || path === "/bots/tokens") return isJwt(token) && !claimsOf(token).client_id ? "owner" : "agent";
  if (["/hooks/", "/messages/", "/entries/", "/blobs/"].some((p) => path.startsWith(p))) return "agent";
  if (path === "/export") return "backup";
  if (path === "/embeddings/sync" || path === "/learn") return "cron";
  if (path.startsWith("/wake/")) return "agent";
  return null;
}

// memory's own address. A Cloudflare Worker there passes requests through and proves it with a shared secret.
export const DOMAIN = "https://memory.heyclyde.me";
export const SITE = "https://heyclyde.me";
const DIRECT = () => `${Deno.env.get("SUPABASE_URL")}/functions/v1/memory`;

/** True when the request came through the Worker at memory.heyclyde.me. Only its SHA-256 is stored. */
export async function viaProxy(req: Request) {
  const s = req.headers.get("x-memory-proxy") ?? "";
  return Boolean(s) && same(await sha256(s), await setting("proxy_secret_sha256"));
}

/** The address the caller used, for the URLs memory hands back: the resource an MCP client checks, the sign-in links. */
export async function baseOf(req: Request) {
  if (!(await viaProxy(req))) return DIRECT();
  // R53: heyclyde.me serves /mcp and its discovery file too, and the Worker says when it was the host. A caller's own
  // x-memory-host never reaches here: the Worker drops it.
  return req.headers.get("x-memory-host") === "heyclyde.me" ? SITE : DOMAIN;
}

/** The client's address. Through the Worker, it's the one Cloudflare saw. Otherwise it's the platform's
 * X-Forwarded-For. IPv6 counts by /64, the block one host usually holds, so rotating through it buys no extra guesses. */
export async function clientKey(req: Request) {
  const ip = (await viaProxy(req) ? req.headers.get("x-memory-client") : null)
    || (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  return networkOf(ip);
}

/** What an address counts as: an IPv4 address itself, an IPv6 one's /64, however it was written. */
function networkOf(ip: string) {
  if (!ip.includes(":")) return ip;
  // A last part written as IPv4 is two groups, and :: stands for as many zero groups as are missing.
  const hex = ip.toLowerCase().replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => `${(+a * 256 + +b).toString(16)}:${(+c * 256 + +d).toString(16)}`);
  const [head, tail] = hex.split("::"), groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(":") : [];
    while (groups.length + after.length < 8) groups.push("0");
    groups.push(...after);
  }
  const parts = groups.map((g) => g.replace(/^0+(?=.)/, ""));
  // An IPv4 address written as an IPv6 one (::ffff:192.0.2.1).
  if (parts.length === 8 && parts.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return parts.slice(6).map((g) => parseInt(g, 16)).map((n) => `${n >> 8}.${n & 255}`).join(".");
  }
  return parts.slice(0, 4).join(":") + "::/64";
}

function same(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const FREE_MISSES = 10, CAP_SECONDS = 900, FORGET_SECONDS = 3600;

/** Seconds this address stays locked out for this credential, or 0. */
async function lockedFor(kind: Kind, client: string): Promise<number> {
  const [row] = await sql`select ceil(extract(epoch from locked_until - now()))::int as wait from memory.auth_miss
    where kind = ${kind} and client = ${client} and locked_until > now()`;
  return row?.wait ?? 0;
}

/** Count a wrong token. The first ten cost nothing. Each miss after that locks the address out twice as long as the
 * last, up to 15 minutes. Misses are forgotten after an hour without one. */
async function miss(kind: Kind, client: string) {
  await sql`insert into memory.auth_miss (kind, client, misses, last_miss) values (${kind}, ${client}, 1, now())
    on conflict (kind, client) do update set
      misses = case when memory.auth_miss.last_miss < now() - make_interval(secs => ${FORGET_SECONDS}) then 1
                    else memory.auth_miss.misses + 1 end,
      last_miss = now()`;
  await sql`update memory.auth_miss set locked_until = case when misses > ${FREE_MISSES}
      then now() + make_interval(secs => least(${CAP_SECONDS}, power(2, misses - ${FREE_MISSES} - 1))) end
    where kind = ${kind} and client = ${client}`;
}

/** What a request tells the server about the computer's hook (R31). */
type Seen = { version: string | null; failed: boolean; hook: boolean; poll?: boolean };

/** Stamps a computer as seen, with what its hook reported, and returns its row. The migration that adds the R31 columns
 * (client_version, client_update_failed, hook_seen) may not have run yet; then Postgres says 42703, and the plain update
 * of before it stands in, so auth never depends on a new column. */
async function touchDevice(hash: string, seen: Seen) {
  if (seen.poll) {
    const [recent] = await sql`select name, hooks, client_version, client_update_failed, hook_seen, owner_id, to_jsonb(device) ->> 'bound_agent_name' as bound, computer
      from memory.device where token_sha256 = ${hash} and revoked_at is null and last_seen > now() - interval '1 hour'`;
    if (recent) return recent;
  }
  try {
    const [d] = await sql`update memory.device set last_seen = now(),
        client_version = coalesce(${seen.version}, client_version),
        client_update_failed = case when ${seen.version}::text is null then client_update_failed else ${seen.failed} end,
        hook_seen = hook_seen or ${seen.hook}
      where token_sha256 = ${hash} and revoked_at is null and coalesce(last_seen, created_at) > now() - interval '90 days'
      returning name, hooks, client_version, client_update_failed, hook_seen, owner_id, to_jsonb(device) ->> 'bound_agent_name' as bound, computer`;
    return d;
  } catch (e) {
    if ((e as { code?: string }).code !== "42703") throw e;
    const [d] = await sql`update memory.device set last_seen = now()
      where token_sha256 = ${hash} and revoked_at is null and coalesce(last_seen, created_at) > now() - interval '90 days'
      returning name, hooks, owner_id, to_jsonb(device) ->> 'bound_agent_name' as bound, to_jsonb(device) ->> 'computer' as computer`;
    return d;
  }
}

async function computerOf(d: Row): Promise<Row | null> {
  const [home] = await sql`select name, hooks from memory.device where owner_id is not distinct from ${d.owner_id ?? null}::uuid and name = ${d.computer}
    and bound_agent_name is null and revoked_at is null`;
  return home ?? null;
}

async function resolve(kind: Kind, token: string, seen: Seen, req?: Request): Promise<Principal | null> {
  if (kind === "main-owner") {
    for (const k of ["owner", "agent", "admin", "backup", "cron"] as const) {
      const who = await resolve(k, token, seen, req);
      if (who) return who;
    }
    return null;
  }
  const hash = await sha256(token);
  if (kind === "agent") {
    if (same(hash, await setting("runtime_token_sha256"))) return { role: "runtime" };
    // An OAuth client, like claude.ai, holds a Supabase Auth access token for the owner. No hooks run there.
    if (isJwt(token)) {
      const claims = await ownerOf(token, req);
      if (!claims?.client_id) return null;
      const cid = String(claims.client_id);
      const uid = UUID.test(String(claims.sub ?? "")) ? String(claims.sub).toLowerCase() : null;
      const out = Boolean(claims._shut) || await shutOut(uid);
      if (uid) {
        const [acc] = await sql`select to_jsonb(a)->'oauth_apps' as apps from memory.account a where a.owner_id = ${uid}::uuid`;
        const apps = acc?.apps as Record<string, { revoked_at?: string | null }> | null | undefined;
        if (apps?.[cid]?.revoked_at) return null;
        if (!out && apps !== null && apps !== undefined && !apps[cid]) {
          const cname = typeof claims.client_name === "string" && claims.client_name.trim() ? claims.client_name.trim() : cid;
          const entry = { id: cid, name: cname, granted_at: new Date().toISOString(), revoked_at: null };
          await sql`update memory.account set oauth_apps = coalesce(oauth_apps, '{}'::jsonb) || ${sql.json({ [cid]: entry })}
            where owner_id = ${uid}::uuid`.catch(() => {});
        }
      }
      return { role: "device", device: `oauth:${cid}`, hooks: "metadata", ...(uid ? { owner: uid } : {}), ...(out ? { shutOut: true } : {}) };
    }
    // A computer's token lapses after 90 days unused. Rerunning the installer signs it in again.
    // What a hook reports rides on the same write, so every computer's version is on its row.
    const d = await touchDevice(hash, seen);
    if (d?.bound) {
      const home = await computerOf(d);
      return home ? { role: "device", device: home.name, boundAgent: d.bound, hooks: home.hooks, clientVersion: d.client_version, updateFailed: d.client_update_failed,
        hookSeen: d.hook_seen, ...(d.owner_id ? { owner: d.owner_id } : {}) } : null;
    }
    return d
      ? { role: "device", device: d.name, hooks: d.hooks, clientVersion: d.client_version, updateFailed: d.client_update_failed, hookSeen: d.hook_seen,
        ...(d.owner_id ? { owner: d.owner_id } : {}) }
      : null;
  }
  if (kind === "admin") {
    if (same(hash, await setting("admin_token_sha256"))) return { role: "admin" };
    // The weekly researcher's token opens /api/v1 too, and admin.ts lets it through only its own routes (RESEARCH).
    return same(hash, await setting("research_token_sha256")) ? { role: "research" } : null;
  }
  if (kind === "backup") {
    if (same(hash, await setting("backup_token_sha256"))) return { role: "backup" };
    return same(hash, await setting("admin_token_sha256")) ? { role: "admin" } : null;
  }
  if (kind === "cron") return same(token, await secret("cron_secret")) ? { role: "cron" } : null;
  // Only a verified sign-in of the owner's own mints a device token or reads /me, never an unconfirmed or OAuth token.
  if (kind === "owner") {
    const claims = await ownerOf(token, req);
    return claims && !claims.client_id && claims._confirmed
      ? { role: "owner", ...(claims.sub ? { owner: String(claims.sub) } : {}), ...(claims._shut ? { shutOut: true } : {}) } : null;
  }
  return null;
}

/** Records a signed-in user's account, the owner billing keys on, and asks for one of the free plan's seats when it has none.
 * It asks again at each sign-in check until it gets one (R93). The answer is take_free_seat's: seat, plan, or why there's
 * none, and gone when the account was deleted after this sign-in. checked: the sign-in came through Clyde's own sign-up.
 * blocked: from a blocked country, where nobody new gets an account or a seat. ask: false leaves the seat alone. */
export async function ensureAccount(id: string, email: string, confirmed: boolean, jwt: string,
  o: { checked?: boolean; blocked?: boolean; ask?: boolean } = {}): Promise<string> {
  const issued = issuedAt(claimsOf(jwt));
  const [{ kept }] = await root`select memory.keep_account(${id}::uuid, ${email}, ${confirmed}, ${Boolean(o.checked)}, ${!o.blocked},
    ${issued}::timestamptz) as kept`;
  if (kept !== "ok") return kept === "gone" && o.blocked ? "blocked" : kept;
  if (!confirmed) return "unconfirmed";
  if (o.blocked) return "blocked";
  if (o.ask === false) return "unasked";
  try {
    const [{ seat }] = await root`select memory.take_free_seat(${id}::uuid) as seat`;
    if (seat === "seat") forget(id);
    return seat;
  } catch (e) {
    // No seat without an answer. They hear to try again, and the next sign-in check asks again.
    console.error("take_free_seat:", (e as Error).name);
    return "try_again";
  }
}

/** The entitlement check (R38), the one place it runs: for each request's owner in authenticate, and for cron working an
 * owner's rows (R50: the embedding sync stays within the owner's token cap). */
export async function entitlementOf(owner: string): Promise<Verdict> {
  return await entitled(owner);
}

/** What everyone but the owner hears while owner_only is on. A 503, never a 401 or a closed sign-up, so nobody is signed out. */
export const CHECKING = "Clyde is closed for a check right now. Nothing you saved is lost. Try again later.";
export const CHECKING_RETRY = { "retry-after": "300" };
export const checking = () => json({ error: CHECKING }, 503, CHECKING_RETRY);

/** Whether only the owner may use Clyde for now: the setting owner_only, and only the exact word on. */
export const shut = async () => (await setting("owner_only")) === "on";

/** Whether this is the owner's own user id (setting owner_id). It never goes by plan, since the reviewer account is on plan
 * owner too. With no owner_id set, nobody is the owner. */
export async function isOwner(id: unknown) {
  const owner = (await wen()).toLowerCase();
  return UUID.test(owner) && String(id ?? "").toLowerCase() === owner;
}

/** Whether owner_only keeps this user id out. No id at all is kept out too. */
export const shutOut = async (id: unknown) => await shut() && !(await isOwner(id));

/** Whether an email is on memory's allowlist. Only those emails sign in to connect a computer. While owner_only is on, only the
 * owner's own confirmed address is. */
export async function allowed(email: string) {
  if (await shut()) {
    const owner = await wen();
    return UUID.test(owner) && (await sql`select 1 from memory.account where owner_id = ${owner}::uuid and email_confirmed
      and lower(email) = ${email.trim().toLowerCase()}`).length > 0;
  }
  return (await sql`select 1 from memory.allowed_email where email = ${email.trim().toLowerCase()}`).length > 0;
}

/** Whether an email may sign in while sign-up is closed (R93): it's on the allowlist, or its account was confirmed while
 * sign-up was open. Closing sign-up stops new people, not the ones already in. While owner_only is on, only the owner may. */
export async function welcome(email: string) {
  if (await shut()) return await allowed(email);
  return await allowed(email) ||
    (await sql`select 1 from memory.account where email = ${email.trim().toLowerCase()} and email_confirmed limit 1`).length > 0;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isJwt = (token: string) => /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(token);

function claimsOf(jwt: string): Record<string, unknown> {
  try {
    return JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return {};
  }
}

/** When a token was signed, or null when it doesn't say. */
function issuedAt(claims: Record<string, unknown>): string | null {
  const iat = Number(claims.iat);
  return Number.isFinite(iat) && iat > 0 ? new Date(iat * 1000).toISOString() : null;
}

/** Whether the account was deleted after this sign-in, by memory.keep_account's rule. One primary key read. */
async function deletedSince(claims: Record<string, unknown>) {
  if (!claims.sub) return false;
  const issued = issuedAt(claims);
  return (await root`select 1 from memory.deleted_account where owner_id = ${String(claims.sub)}::uuid
    and (${issued}::timestamptz is null or ${issued}::timestamptz <= at)`).length > 0;
}

// Answers for a minute, so an MCP client's burst of calls asks Supabase Auth once. An account can be deleted on another
// instance meanwhile, so a kept answer is still checked against memory.deleted_account.
const owners = new Map<string, { until: number; claims: Record<string, unknown> | null }>();

/** Clears the in-process token claims cache (used after app revocation or account deletion). */
export function forgetOwners() {
  owners.clear();
}

/** Whether anyone may sign in (R38), not just allowlisted emails. Off until tenancy (R25) gives each owner their own
 * memory: with it off, sign-in is exactly as before, so billing stays dormant. Nobody new gets in while owner_only is on. */
export const openSignup = async () => !(await shut()) && (await setting("open_signup")) === "on";

/** Supabase Auth didn't answer, or said it can't right now. The caller's sign-in may be fine, so nobody is told to sign in
 * again and nothing is kept (R94). */
class AuthDown extends Error {}
/** The sign-in is good, but sign-up is closed and this person isn't in. */
class Closed extends Error {}

export const CLOSED = "Sign-ups are closed. Clyde isn't taking new accounts right now.";

/** Whether the invite code this request redeems could still be used. me.ts decides again, under its lock. */
async function liveInvite(req: Request) {
  const body = await req.clone().json().catch(() => null);
  const code = typeof body?.code === "string" ? body.code.trim() : "";
  return (await sql`select 1 from memory.invite where code = ${code} and revoked_at is null
    and (expires_at is null or expires_at > now()) and (max_uses is null or uses < max_uses)`).length > 0;
}

/** The token's claims, else null. Supabase Auth checks the token, so a forged, expired or revoked one comes back 401. With
 * sign-in closed, only a confirmed email that's welcome gets claims. With it open, any user does, and the entitlement check
 * decides what they may do. The user's id and email are kept in memory.account, the owner billing keys on. */
async function ownerOf(jwt: string, req?: Request) {
  const key = await sha256(jwt), hit = owners.get(key);
  if (hit && hit.until > Date.now()) {
    if (!hit.claims || !(await deletedSince(hit.claims))) return hit.claims;
    owners.delete(key);
    return null;
  }
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, {
    headers: { apikey: Deno.env.get("SUPABASE_ANON_KEY") ?? "", Authorization: `Bearer ${jwt}` },
    signal: AbortSignal.timeout(10_000),
  }).catch((e) => {
    throw new AuthDown(`Supabase Auth didn't answer: ${(e as Error).name}`);
  });
  if (r.status === 429 || r.status >= 500) {
    await r.body?.cancel().catch(() => {});
    throw new AuthDown(`Supabase Auth couldn't check a sign-in: ${r.status}`);
  }
  const user = r.ok ? await r.json() : null;
  const confirmed = Boolean(user?.email && user.email_confirmed_at);
  // Supabase Auth's user ids are uuids. Anything else has no owner, and can't get in with sign-in open.
  const id = UUID.test(String(user?.id ?? "")) ? String(user.id).toLowerCase() : null;
  const closed = await shut();
  // A good sign-in that owner_only keeps out: authenticate refuses it, and nothing about it is written or kept.
  if (closed && user?.email && !(await isOwner(id))) return { ...claimsOf(jwt), sub: id, _confirmed: confirmed, _shut: true };
  const ok = Boolean(user?.email) && (closed || await openSignup() || (confirmed && await welcome(user.email)));
  // Redeeming an invite asks for no free seat: the invite brings a plan, and a seat once given stays spent. A valid one lets
  // a new person in while sign-up is closed.
  const redeems = req?.method === "POST" && new URL(req.url).pathname.endsWith("/me/invite/redeem");
  const invited = !ok && redeems && confirmed && await liveInvite(req!);
  let claims: Record<string, unknown> | null = (ok && (id || !(await openSignup()))) || (invited && id)
    ? { ...claimsOf(jwt), sub: id, _confirmed: confirmed } : null;
  if (!claims && confirmed && id && !(await openSignup())) throw new Closed();
  const blocked = Boolean(req && blockedOrigin(req, await viaProxy(req)));
  if (claims && id && await ensureAccount(id, String(user.email), confirmed, jwt, { blocked, ask: !redeems }) === "gone") claims = null;
  // Kept only once the account and its seat were settled.
  if (redeems || blocked) return claims;
  if (owners.size > 100) owners.clear();
  owners.set(key, { until: Date.now() + 60_000, claims });
  return claims;
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers });

/** The principal, or the response that refuses it: 401 for a wrong or missing token, 429 while the address is locked
 * out, 503 while the console has no admin token or owner_only keeps this person out. */
export async function authenticate(req: Request, path: string): Promise<Principal | Response> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const kind = credentialFor(path, token);
  // A webhook proves itself with its provider's signature, which billing/webhooks.ts checks.
  if (kind === "open" || kind === "webhook") return { role: "anyone" };
  if (kind === null) return json({ error: "unauthorized" }, 401);
  if (kind === "admin" && !(await setting("admin_token_sha256"))) {
    return json({ error: "The console is off. No admin token is set." }, 503);
  }
  const client = await clientKey(req);
  const wait = await lockedFor(kind, client);
  const locked = () =>
    json({ error: `Too many wrong tokens from your address. Try again in ${wait} second${wait === 1 ? "" : "s"}.` },
      429, { "retry-after": String(wait) });
  // An agent's token is 32 random bytes or a signed JWT, so nobody guesses one. It's checked even while the address is locked
  // out, since a home or office shares one address and a computer whose sign-in ended mustn't stop the others.
  if (wait && !(kind === "agent" && token)) return locked();
  const reported = req.headers.get("x-memory-client-version");
  const seen: Seen = {
    version: reportable(reported) ? reported : null,
    // Only the literal 1 counts.
    failed: req.headers.get("x-memory-update-failed") === "1",
    // The routes a hook calls: its events and its inbox.
    hook: /^\/(hooks|messages)\//.test(path),
    poll: path === "/wake/check",
  };
  let who: Principal | null = null;
  try {
    who = token ? await resolve(kind, token, seen, req) : null;
  } catch (e) {
    if (e instanceof Closed && (kind === "owner" || kind === "main-owner")) return json({ error: CLOSED, state: "closed" }, 403);
    if (!(e instanceof AuthDown || e instanceof Closed)) throw e;
    if (e instanceof AuthDown) {
      console.error(e.message);
      return json({ error: "Clyde can't check sign-ins right now. Try again in a minute. There's no need to sign in again." }, 503, { "retry-after": "30" });
    }
  }
  if (!who) {
    if (wait && !isJwt(token)) return locked();
    // A JWT can't be guessed, and an expired one is how an OAuth client learns to refresh, so it costs no miss.
    if (token && !isJwt(token)) await miss(kind, client);
    // The header that points an MCP client at how to sign in (RFC 9728).
    const challenge: Record<string, string> = path.startsWith("/mcp")
      ? { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl(await baseOf(req))}"` } : {};
    return json({ error: "unauthorized" }, 401, challenge);
  }
  // owner_only: everyone but the owner is refused on every request, before the plan lookup and whatever the caches above
  // still hold. No route is excepted, not even export. A computer or sign-in with no user id would run as the owner, so it's
  // refused too. The runtime, console, backup and cron credentials are the owner's own and carry no user id.
  if (who.shutOut || ((who.role === "device" || who.role === "owner") && await shutOut(who.owner))) {
    if (!path.startsWith("/mcp")) return checking();
    who.denied = checking();
    return who;
  }
  // R38: the one entitlement check, for every agent and owner request whose principal has an owner. It runs before the
  // burst limiter and the usage counters, so a refused call writes nothing. A lookup that fails refuses: 503.
  if (who.owner) {
    let v: Verdict;
    try {
      v = await entitlementOf(who.owner);
    } catch (e) {
      console.error(e);
      return json({ error: "memory couldn't check your plan just now. Try again in a minute." }, 503);
    }
    who.entitlement = v;
    who.timing = `entitlement;dur=${v.ms.toFixed(2)};desc="${v.source}"`;
    const blocked = blockedOrigin(req, await viaProxy(req));
    if (!v.plan.open || (blocked && !v.allowlisted)) {
      const refused = blocked ? refusal451() : refusal(v, geoOf(req, await viaProxy(req)));
      // Without a plan an owner may still read and delete what's theirs, and redeem the invite that gives them one (R93).
      // Exporting it all and deleting the account work from anywhere.
      const meAllowed = path === "/admin/overrides" || (path === "/me" && req.method === "DELETE") || (path === "/me/export" && req.method === "GET") ||
        (refused.status !== 451 && (path === "/me" || path.startsWith("/me/")) &&
          (["GET", "HEAD", "DELETE"].includes(req.method) || (req.method === "POST" && path === "/me/invite/redeem")));
      if (!meAllowed) {
        refused.headers.set("server-timing", who.timing);
        if (!path.startsWith("/mcp")) return refused;
        who.denied = refused;
      }
    }
  }
  return who;
}
