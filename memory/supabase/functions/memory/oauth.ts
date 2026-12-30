// Signing an MCP client like claude.ai in to memory. Supabase Auth's OAuth 2.1 server runs the protocol: discovery,
// client registration, the authorize and token endpoints. It hands the owner to a consent page at
// site_url + /oauth/consent, which would normally be HTML. Supabase serves no HTML from its own domain, so the function
// stands in with plain text there, and with JSON for the Worker at memory.heyclyde.me, which renders the pages (R46). It
// emails the allowlisted owner a sign-in link, and the waiting window shows a code and reloads itself until the link's page,
// on this device or any other, gets that code and an Allow. Then the window moves on to the client.
//
// A request belongs to the browser that started its sign-in (START_COOKIE), whichever way: only that window shows the code
// or goes on to the client, and nobody else can start another sign-in for the request while one is under way.
import {
  allowed, CHECKING, CHECKING_RETRY, checking, clientKey, CLOSED, DOMAIN, ensureAccount, entitlementOf, isOwner, openSignup, shut, shutOut, SITE, viaProxy, welcome,
} from "./auth.ts";
import { codeAgain, codeHash, hashOf, keptCode, looksLikeCode, MAX_TRIES, randomToken, same, shownName, startCode, wrongCode } from "./codes.ts";
import { geoBlocked, geoOf, NO_SEAT, SEATLESS } from "./billing/entitlement.ts";
import { REFUSAL } from "./billing/regions.ts";
import { root, secret, setting, sql } from "./db.ts";
import * as installs from "./installs.ts";

const AUTH = () => `${Deno.env.get("SUPABASE_URL")}/auth/v1`;
const ID = /^[A-Za-z0-9_-]{8,100}$/;
const FRESH = "15 minutes";
// Where an approved code may go, over https: Claude's callbacks, Antigravity's (https://antigravity.google/oauth-callback),
// Grok's and the Gemini app's (R45). Grok and the Gemini app don't document their callbacks, so both of xAI's hosts and
// gemini.google.com are allowed, each exactly, never a subdomain. Google's redirect service is below.
// A program on this computer (Claude Code, Gemini CLI and other local clients) may use http too. Anything else is refused
// and its redirect_uri logged to admin_audit as oauth_deny, so a client someone registered for themselves can't collect a
// code, and an app whose real callback differs shows it on its first try.
// chatgpt.com: ChatGPT's connector callbacks (R67), https://chatgpt.com/connector_platform_oauth_redirect and /connector/oauth/<id>.
// chat.openai.com / platform.openai.com / openai.com: OpenAI portal and legacy ChatGPT connector callbacks.
const CLIENT_HOSTS = new Set(["claude.ai", "claude.com", "chatgpt.com", "chat.openai.com", "platform.openai.com", "openai.com", "antigravity.google", "grok.com", "x.ai", "gemini.google.com"]);
const PROVIDERS = new Set(["google", "github"]);
// Google's OAuth redirect service, which the Gemini app's Connected Apps sign in through (R58): /r/<project> and
// /a/<project> on these three hosts only, since other googleusercontent.com hosts serve anyone's content.
const GOOGLE_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);
const GOOGLE_PATH = /^\/[ra]\/[^/]+/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// At most this many sign-in emails in 15 minutes, so the open consent page can't flood the owner's inbox.
const MAX_EMAILS = 3;
// With sign-in open (R38): at most 5 sign-in emails to one person an hour, from anywhere, and at most 5 sign-ins started
// from one client address an hour. That's room for one person to sign in to the site, the installer and two apps. The
// installer's question before its email (/install/check) counts apart, since it sends nothing.
const MAX_PER_EMAIL = 5, MAX_PER_CLIENT = 5, MAX_CHECKS = 20;
// Emails to new people in any 24 hours, all together: the setting new_email_daily_max, else this. People already in aren't counted.
const NEW_EMAILS_A_DAY = 30;
// The installer sends to new people only while the day's total is under two thirds of it, rounded down so that some always
// stay for the website and apps.
const installerShare = (all: number) => Math.floor(all * 2 / 3);
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,255}\.[^\s@<>"]{2,63}$/;
// Each cookie carries its request's id in its name, so two tabs finish two sign-ins.
// START_COOKIE is the browser that started a request's sign-in. Its hash is on the row, and the window's code comes from it and
// from a half of the server's own, new at every start (codes.ts).
// BIND_COOKIE: a Google or GitHub sign-in is bound to the browser that started it: /oauth/provider sets this cookie to
// <authorization_id>.<bind> and puts bind in the callback's address, and /oauth/approve?direct=1 trades the code only when
// both match. A callback opened in another browser is refused before any code is spent.
// ALLOW_COOKIE is the browser that has the Allow page open.
// __Host- keeps them on memory.heyclyde.me alone, and SameSite=Lax still sends them on the provider's redirect back.
const START_COOKIE = "__Host-clyde_start";
const BIND_COOKIE = "__Host-clyde_oauth";
const ALLOW_COOKIE = "__Host-clyde_allow";
const BIND = /^[A-Za-z0-9_-]{16,64}$/;
const cookie = (name: string, id: string, value: string, maxAge: number) =>
  `${name}_${id}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
// Longer than a row can live: 15 minutes to open the link and 15 more to press Allow. The row is what expires.
const startCookie = (id: string, secret: string) => cookie(START_COOKIE, id, secret, 60 * 60);

const text = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });

const esc = (s: string) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function callbackHost(uri: string) {
  try { return new URL(uri).host || uri; } catch { return uri; }
}

/** One of the sign-in pages (R46): check_email, waiting, confirm_allow, connected, refused, expired or error. A caller straight to
 * Supabase gets the line as text. The Worker at memory.heyclyde.me asks for JSON and renders the page itself, since
 * Supabase won't serve HTML from its own domain. */
type Page = { json: boolean };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function page(p: Page, state: string, line: string, status = 200, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  if (!p.json) return text(`memory: ${line}`, status, headers);
  return Response.json({ state, message: `memory: ${line}`, ...extra }, { status, headers: { ...headers, "cache-control": "no-store" } });
}

/** The page for everyone but the owner while owner_only is on. Its state is error, since the page for closed has words of its own. */
const checkPage = (p: Page, headers: Record<string, string> = {}) => page(p, "error", CHECKING, 503, {}, { ...headers, ...CHECKING_RETRY });

/** The resource metadata (RFC 9728) an MCP client reads from the 401's WWW-Authenticate. It names Supabase Auth as the
 * authorization server; the client finds the rest at /.well-known/oauth-authorization-server/auth/v1. */
export function resourceMetadata(base: string) {
  return Response.json({
    resource: `${base}/mcp`,
    authorization_servers: [AUTH()],
    bearer_methods_supported: ["header"],
    resource_name: "Clyde",
  });
}

export const resourceMetadataUrl = (base: string) => `${base}/.well-known/oauth-protected-resource`;

function cookieOf(req: Request, name: string) {
  const jar = (req.headers.get("cookie") ?? "").split(/;\s*/);
  return jar.find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
}

/** This browser's secret for this request, from its cookie, or "". */
function startedWith(req: Request, id: string) {
  const held = cookieOf(req, `${START_COOKIE}_${id}`);
  return BIND.test(held) ? held : "";
}

/** Whether this browser started the sign-in on this row. */
async function startedHere(req: Request, id: string, starter: unknown) {
  const held = startedWith(req, id);
  return Boolean(held) && same(await hashOf(held), String(starter ?? ""));
}

/** Whether this browser started the provider sign-in for this request (BIND_COOKIE). */
function boundHere(req: Request, id: string, bind: string | null) {
  if (!bind || !BIND.test(bind)) return false;
  return same(cookieOf(req, `${BIND_COOKIE}_${id}`), `${id}.${bind}`);
}

function b64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function auth(path: string, init: RequestInit & { jwt?: string } = {}) {
  const headers: Record<string, string> = { apikey: Deno.env.get("SUPABASE_ANON_KEY") ?? "", "content-type": "application/json" };
  if (init.jwt) headers.authorization = `Bearer ${init.jwt}`;
  try {
    const r = await fetch(`${AUTH()}${path}`, { ...init, headers, signal: AbortSignal.timeout(15_000) });
    const body = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, body };
  } catch (e) {
    console.error(`Supabase Auth didn't answer: ${(e as Error).name}`);
    return { ok: false, status: 503, body: { msg: "Supabase Auth didn't answer" } as Record<string, any> };
  }
}

/** Supabase Auth can't right now, which says nothing about the sign-in. */
const down = (r: { status: number }) => r.status === 429 || r.status >= 500;
const BUSY = "Clyde's sign-in server is busy.";

/** An app's name for itself, as every page shows it and the account keeps it. */
const appName = (name: unknown) => shownName(name, "an app whose name looks like a code", "an app");

const MAX_CALLBACK = 200;
const UUIDS = /(?<![0-9a-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-z])/gi;

/** An address as a page or a log line shows it: visible characters only, and no longer than MAX_CALLBACK. */
function plainCallback(target: string) {
  let at = target;
  if (!/^[!-~]*$/.test(target)) {
    try { at = new URL(target).href; } catch { at = target.replace(/[^!-~]+/g, " ").trim(); }
  }
  return at.length > MAX_CALLBACK ? `${at.slice(0, MAX_CALLBACK)}…` : at;
}

/** Text with its percent-escapes read, each run of them on its own, so one that isn't valid leaves the others readable. */
const unescaped = (s: string) => s.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
  try { return decodeURIComponent(run); } catch { return run.replace(/%([0-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))); }
});

/** An app's callback, as the Allow page shows it. The path is the app's own text, so one that reads like a code is left out.
 * A UUID in it is an id, and nobody takes one for a code. */
function shownCallback(target: string) {
  const read = target.replace(UUIDS, "0");
  return looksLikeCode(read) || looksLikeCode(unescaped(read)) ? `${new URL(target).origin}/…` : plainCallback(target);
}

/** The window that asked, while it waits. After an email it shows the code that the link's page asks for. */
function waiting(p: Page, req: Request, base: string, id: string, state: string, line: string, sent: { to: string; secret: string; code: string } | null) {
  const code = sent?.code ?? "";
  const extra = sent ? { email: sent.to, code } : {};
  const headers = { "set-cookie": startCookie(id, sent?.secret ?? startedWith(req, id)) };
  if (p.json) return page(p, state, line, 200, extra, headers);
  return text(`memory: ${line}${code ? `\n\nThe link's page asks for this code: ${code}` : ""}\n\nThis page checks every few seconds and moves on by itself once you allow it there.`, 200,
    { ...headers, refresh: `3; url=${base}/oauth/wait?authorization_id=${encodeURIComponent(id)}`, "cache-control": "no-store" });
}

/** For any browser but the one that started this sign-in, whatever state it's in. */
const elsewhere = (p: Page, status = 200) =>
  page(p, "elsewhere", "this sign-in is open in another browser window. Finish it there, or start connecting again from the app.", status);

/** Starts this request's sign-in in this browser, or starts it over. Null when another browser has one under way. Everything
 * an earlier try left on the row goes. */
async function start(req: Request, id: string, verifier: string): Promise<{ secret: string; code: string } | null> {
  const secret = startedWith(req, id) || randomToken();
  const { code, kept } = await startCode(id, secret);
  const [row] = await sql`insert into memory.oauth_consent as c (authorization_id, code_verifier, starter, code_hash)
    values (${id}, ${verifier}, ${await hashOf(secret)}, ${kept})
    on conflict (authorization_id) do update set
      code_verifier = excluded.code_verifier,
      starter = excluded.starter,
      code_hash = excluded.code_hash,
      tries = 0,
      sent_to = null,
      deciding_at = null,
      held_redirect = null,
      failed = null,
      client_name = null,
      redirect_url = null,
      pending_jwt = null,
      pending_user = null,
      decision_token = null,
      callback_uri = null,
      direct = false,
      created_at = now()
    where c.starter = excluded.starter or c.created_at <= now() - ${FRESH}::interval
    returning authorization_id`;
  return row ? { secret, code } : null;
}

function masked(email: string) {
  const [name, host] = email.split("@");
  return `${name.slice(0, 1)}${"•".repeat(Math.max(1, name.length - 1))}@${host}`;
}

/** Where Supabase sends the owner: email the sign-in link once per request, then wait. */
async function consent(p: Page, req: Request, base: string, id: string) {
  // While owner_only is on, nobody is emailed for only opening the page.
  if (await shut()) return await emailForm(p, req, id);
  const emails = await sql`select email from memory.allowed_email order by email limit 2`;
  if (!emails.length) return page(p, "error", "connecting a client needs an allowed email.", 500);
  // Several allowlisted addresses (Wen and the reviewer account, R55): the page asks which, and only those get a link.
  if (emails.length > 1) return await emailForm(p, req, id);
  const [{ n }] = await sql`select count(*)::int as n from memory.oauth_consent where created_at > now() - ${FRESH}::interval`;
  if (n >= MAX_EMAILS) return page(p, "error", "too many sign-ins in the last 15 minutes. Try again later.", 429);

  return sendLink(p, req, base, id, emails[0].email, false);
}

/** Store a PKCE verifier for this request and email the sign-in link that lands on /oauth/approve. */
async function sendLink(p: Page, req: Request, base: string, id: string, email: string, create: boolean, unsent = async () => {}) {
  const verifier = randomToken(32);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const mine = await start(req, id, verifier);
  if (!mine) {
    await unsent();
    return elsewhere(p, 409);
  }
  const redirect = encodeURIComponent(`${base}/oauth/approve?authorization_id=${encodeURIComponent(id)}`);
  const sent = await auth(`/otp?redirect_to=${redirect}`, {
    method: "POST",
    body: JSON.stringify({ email, create_user: create, code_challenge: challenge, code_challenge_method: "s256" }),
  });
  if (!sent.ok) {
    await unsent();
    await sql`delete from memory.oauth_consent where authorization_id = ${id} and code_verifier = ${verifier}`;
    return askAgain(p, req, id, email, notSent(sent), 502);
  }
  const to = masked(email);
  await sql`update memory.oauth_consent set sent_to = ${to} where authorization_id = ${id} and code_verifier = ${verifier}`;
  return waiting(p, req, base, id, "check_email", `sent a sign-in link to ${to}. Open it on any device to connect.`, { to, ...mine });
}

let providerCache: { at: number; list: string[] } | null = null;

/** Social OAuth providers enabled in Supabase Auth (cached 60s), or overridden via MEMORY_OAUTH_PROVIDERS in tests. An answer
 * without a list is never cached: the last list stands, and the next call asks again. */
export async function enabledProviders(): Promise<string[]> {
  const override = Deno.env.get("MEMORY_OAUTH_PROVIDERS");
  if (override !== undefined) {
    return override.split(",").map((s) => s.trim().toLowerCase()).filter((s) => PROVIDERS.has(s));
  }
  if (providerCache && Date.now() - providerCache.at < 60_000) return providerCache.list;
  try {
    const r = await fetch(`${AUTH()}/settings`, {
      headers: { apikey: Deno.env.get("SUPABASE_ANON_KEY") ?? "" },
      signal: AbortSignal.timeout(3_000),
    });
    const external = r.ok ? (await r.json())?.external : null;
    if (external) providerCache = { at: Date.now(), list: ["google", "github"].filter((k) => Boolean(external[k])) };
  } catch { /* no answer: the last list stands */ }
  return providerCache?.list ?? [];
}

/** With sign-in open (R38), the consent page asks for an email first: state ask_email for the Worker's page, a plain
 * form for a caller straight to the function. The form posts back to the same URL. */
async function emailForm(p: Page, req: Request, id: string) {
  // The browser gets its cookie with the form, so a form sent twice is still one browser. It counts for nothing until then.
  const headers = { "set-cookie": startCookie(id, startedWith(req, id) || randomToken()) };
  if (p.json) return page(p, "ask_email", "enter your email and we'll send a sign-in link.", 200, await askData(id), headers);
  const providers = await enabledProviders();
  const links = providers.length
    ? `<p>${providers.map((pr) => `<a href="/oauth/provider?authorization_id=${encodeURIComponent(id)}&provider=${pr}">Continue with ${pr === "google" ? "Google" : "GitHub"}</a>`).join(" | ")}</p>`
    : "";
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Clyde</title></head><body style="font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem">
<h1>Sign in to Clyde</h1>${links}<p>We'll email you a sign-in link.</p>
<form method="post" action="?authorization_id=${encodeURIComponent(id)}"><label>Your email <input type="email" name="email" required autofocus></label>
<label>Password, only if your account has one <input type="password" name="password" autocomplete="current-password"></label>
<button type="submit">Send the link</button></form></body></html>`,
    { status: 200, headers: { ...headers, "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

/** What the Worker needs to draw the email form: where it posts, Turnstile's site key and the social sign-ins on offer. */
async function askData(id: string) {
  const [key, providers] = await Promise.all([setting("turnstile_site_key"), enabledProviders()]);
  return {
    post: `/oauth/consent?authorization_id=${encodeURIComponent(id)}`,
    ...(key ? { turnstile_site_key: key } : {}),
    ...(providers.length ? { providers } : {}),
  };
}

/** R80: a sign-up the person can fix by trying again (a bad address, a Turnstile check that didn't pass) puts the form
 * back with what they typed and the reason, rather than a dead end. Nothing is written or sent. */
async function askAgain(p: Page, req: Request, id: string, email: string, error: string, status = 400) {
  return page(p, "ask_email", error, status, { ...(await askData(id)), email: email.slice(0, 254), error },
    { "set-cookie": startCookie(id, startedWith(req, id) || randomToken()) });
}

const notSent = (sent: { status: number; body: Record<string, any> }) =>
  `Couldn't send the sign-in email (${sent.body.msg ?? sent.body.error_description ?? sent.status}). Try again in a minute.`;

/** Why a sign-in can't go ahead: its page's state, the reason in words, and the status. */
type No = { state: "error" | "closed" | "no_seat"; why: string; status: number };
const UNSURE: No = { state: "error", why: "Clyde couldn't check sign-ups just now, and nothing was sent. Try again in a minute.", status: 503 };
const FULL: No = {
  state: "no_seat", status: 403,
  why: "No free accounts are open right now, so Clyde can't take new people. No email was sent. If you already have an account, use the address you signed up with.",
};

/** Whether this address may sign in, before anything is sent: a new person needs sign-up open and a free seat, or an invite.
 * Someone already in always may. */
async function standing(email: string, invited = false): Promise<{ fresh: boolean } | No> {
  try {
    if (await shut()) return await welcome(email) ? { fresh: false } : { state: "error", why: CHECKING, status: 503 };
    const open = await openSignup();
    if (!open && !invited) return await welcome(email) ? { fresh: false } : { state: "closed", why: CLOSED, status: 403 };
    const [{ is }] = await root`select memory.signup_standing(${email}) as is`;
    if (is === "known") return { fresh: false };
    if (is === "try_again") return UNSURE;
    if (is === "full" && !invited) {
      await root`select memory.count_signup('full')`;
      return FULL;
    }
    return { fresh: true };
  } catch (e) {
    console.error("standing:", (e as Error).name);
    return UNSURE;
  }
}

/** Counts one try before it's made, so tries sent together can't pass a limit. unsent() takes back an email that didn't go
 * out. passed: this person came through sign-up's checks, which a free seat asks for. installer: it has installerShare of the
 * day's emails to new people. */
async function counted(req: Request, kind: "email" | "provider" | "password" | "check", email: string,
  o: { fresh?: boolean; passed?: boolean; installer?: boolean } = {}): Promise<{ unsent: () => Promise<void> } | No> {
  try {
    const set = Number.parseInt(await setting("new_email_daily_max"), 10), all = set >= 0 ? set : NEW_EMAILS_A_DAY;
    const daily = o.installer ? installerShare(all) : all;
    const [r] = await root`select * from memory.reserve_email(${await clientKey(req)}, ${email}, ${kind}, ${Boolean(o.fresh)}, ${Boolean(o.passed)},
      ${MAX_PER_EMAIL}, ${kind === "check" ? MAX_CHECKS : MAX_PER_CLIENT}, ${daily})`;
    if (r.why === "address") return { state: "error", why: "Too many sign-in emails to that address in the last hour. Try again later.", status: 429 };
    if (r.why === "client") return { state: "error", why: "Too many sign-ins from your address in the last hour. Try again later.", status: 429 };
    if (r.why === "day" && o.installer) {
      return { state: "error", why: `The installer has sent all the sign-up emails it may send new people in a day. No email was sent. Try again tomorrow, or sign up at ${SITE}/invite and run it again.`, status: 429 };
    }
    if (r.why === "day") {
      return { state: "error", why: "Clyde has sent all the sign-up emails it sends new people in a day. No email was sent. Try again tomorrow.", status: 429 };
    }
    if (r.why) return UNSURE;
    return { unsent: async () => { await root`select memory.unsend_email(${r.id})`; } };
  } catch (e) {
    console.error("counted:", (e as Error).name);
    return UNSURE;
  }
}

/** POST /oauth/consent with sign-in open: email a sign-in link to whoever asked, creating their account. Refused from a
 * blocked country (451), straight to the function rather than through memory.heyclyde.me unless the email is allowlisted
 * (403), and past the hourly caps (429). Nothing is written or sent for a refusal. */
type Form = { email: string; human: string; password: string; decision: string; decisionToken: string; code: string };

/** A consent POST's fields, from a form or JSON, read once: email, Turnstile, password, or Allow/Deny fields. */
async function readForm(req: Request): Promise<Form> {
  const type = req.headers.get("content-type") ?? "";
  const raw = (await req.text()).slice(0, 4096);
  if (type.includes("application/json")) {
    try {
      const body = JSON.parse(raw);
      return {
        email: String(body?.email ?? ""),
        human: String(body?.turnstile ?? body?.["cf-turnstile-response"] ?? ""),
        password: String(body?.password ?? ""),
        decision: String(body?.decision ?? ""),
        decisionToken: String(body?.decision_token ?? ""),
        code: String(body?.code ?? ""),
      };
    } catch {
      return { email: "", human: "", password: "", decision: "", decisionToken: "", code: "" };
    }
  }
  const form = new URLSearchParams(raw);
  return {
    email: form.get("email") ?? "",
    human: form.get("cf-turnstile-response") ?? "",
    password: form.get("password") ?? "",
    decision: form.get("decision") ?? "",
    decisionToken: form.get("decision_token") ?? "",
    code: form.get("code") ?? "",
  };
}

async function signUp(p: Page, req: Request, base: string, id: string, form: Form, create = true) {
  let { email } = form;
  const human = form.human;
  email = email.trim().toLowerCase();
  if (!EMAIL.test(email)) return askAgain(p, req, id, email, "That isn't an email address. Check it and send again.");
  const proxied = await viaProxy(req);
  if (!proxied && !(await allowed(email))) return page(p, "error", `sign in at ${DOMAIN}, not this address.`, 403);
  if (geoBlocked(geoOf(req, proxied))) return page(p, "blocked", REFUSAL, 451);
  const client = await clientKey(req);
  // R54: Turnstile says a person sent it. With no secret set, the door stays shut rather than open to bots.
  const check = await turnstile(human, client);
  if (check === null) return page(p, "error", "sign-up isn't ready yet. Try again later.", 503);
  if (!check) return askAgain(p, req, id, email, "Clyde couldn't tell a person sent that. Wait for the check to finish, then send again.");
  const who = await standing(email);
  if ("why" in who) return who.state === "error" ? askAgain(p, req, id, email, who.why, who.status) : page(p, who.state, who.why, who.status, { retry: true });
  const go = await counted(req, "email", email, { fresh: who.fresh, passed: true });
  if ("why" in go) return askAgain(p, req, id, email, go.why, go.status);
  return sendLink(p, req, base, id, email, create, go.unsent);
}

const TURNSTILE_URL = () => Deno.env.get("MEMORY_TURNSTILE_URL") || "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Whether Cloudflare Turnstile vouches for this token (R54): true or false, or null when no secret is set (Vault
 * turnstile_secret), so sign-up can't open without a CAPTCHA. A siteverify that doesn't answer counts as no. */
async function turnstile(token: string, client: string): Promise<boolean | null> {
  const key = await secret("turnstile_secret");
  if (!key) return null;
  if (!token || token.length > 2048) return false;
  try {
    const r = await fetch(TURNSTILE_URL(), {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret: key, response: token, ...(client ? { remoteip: client.replace(/::\/64$/, "::") } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    return r.ok && (await r.json())?.success === true;
  } catch {
    return false;
  }
}

function clientAllowed(uri: string) {
  try {
    const u = new URL(uri);
    if (LOOPBACK.has(u.hostname)) return u.protocol === "http:" || u.protocol === "https:";
    if (u.protocol !== "https:") return false;
    return CLIENT_HOSTS.has(u.hostname) || (GOOGLE_HOSTS.has(u.hostname) && GOOGLE_PATH.test(u.pathname));
  } catch {
    return false;
  }
}

// The callbacks of the hosted chats a person may answer in, whole and exact, as memory/SIGN-IN.md lists them: Claude's and ChatGPT's. This is
// its own list, not CLIENT_HOSTS: that one says where a sign-in may go.
const CHAT_CALLBACKS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);
const CHATGPT_CONNECTOR = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,200}$/;
/** Whether a callback is a hosted chat's own, so an app with no other may carry the person's answers (approvals.ts). It compares the text as
 * it was registered, so another host, port, path, query or spelling is no match. */
export const hostedCallback = (uri: string): boolean => CHAT_CALLBACKS.has(uri) || CHATGPT_CONNECTOR.test(uri);

/** The email link or OAuth callback lands here. Sign the user in with the stored verifier and approve the client request.
 * direct is a Google or GitHub callback (/oauth/provider's redirect_to): it must come back to the browser that started it,
 * and a cancelled or failed one offers this request's sign-in page again. */
async function approve(p: Page, req: Request, id: string, code: string | null, error: { code: string | null; text: string | null },
  direct = false, bind: string | null = null) {
  const row = await pendingRow(id);
  if (!row) return page(p, "expired", "that sign-in expired. Start connecting again from the app.", 410);
  if (row.pending_jwt && await shutOut(userOf(row).id)) return checkPage(p);
  // Reloaded in the browser that has the Allow page open: the same page again.
  if (row.pending_jwt && allowsHere(req, id, row)) return await ask(p, id, row);
  if (direct && !code) {
    const line = error.code === "access_denied"
      ? "sign-in was cancelled at the provider. Nothing was shared. Go back to sign-in to try again or use your email."
      : `the provider couldn't sign you in${error.text ? ` (${error.text.slice(0, 200)})` : ""}. Go back to sign-in to try again or use your email.`;
    return page(p, error.code === "access_denied" ? "denied" : "error", line, 400, { retry: true });
  }
  if (direct && !(boundHere(req, id, bind) && await startedHere(req, id, row.starter))) {
    return page(p, "error", "that sign-in didn't start in this browser, so Clyde ignored it. Go back to sign-in and start again here.", 403, { retry: true });
  }
  if (row.failed) return ended(p, String(row.failed));
  // A link works once. Opened again after it already approved/denied this request, it's done, not failed.
  if (row.redirect_url && !row.pending_jwt) {
    let denied = false;
    try { denied = Boolean(new URL(String(row.redirect_url)).searchParams.get("error")); } catch { /* ignore */ }
    if (denied) {
      return page(p, "denied", `denied${row.client_name ? ` ${row.client_name}` : ""}. Nothing was shared.`, 200,
        row.client_name ? { client: row.client_name } : {});
    }
    return page(p, "connected", `connected${row.client_name ? ` ${row.client_name}` : ""}. Go back to the window that asked. It finishes by itself.`, 200);
  }
  if (!code) return page(p, "error", `that sign-in link didn't work. ${error.text ?? ""}`.trim(), 400);
  if (!row.code_verifier) return page(p, "error", "that sign-in link was already used. Go back to the window that asked and start again.", 400);
  // A sign-in from before codes has none to ask for.
  if (!row.starter || !keptCode(row.code_hash)) return page(p, "expired", "that sign-in expired. Start connecting again from the app.", 410);

  // Which providers may vouch for someone, asked before the code is spent, so not knowing costs a reload and no more.
  const providers = direct ? await enabledProviders() : [];
  if (direct && !providers.length) return page(p, "error", `${BUSY} Reload this page to try again.`, 503);
  const session = await auth("/token?grant_type=pkce", {
    method: "POST", body: JSON.stringify({ auth_code: code, code_verifier: row.code_verifier }),
  });
  if (down(session)) return page(p, "error", `${BUSY} Reload this page to try again.`, 503);
  // This session only approves. It lapses within the hour, and its refresh token is never kept.
  const jwt = session.body.access_token, user = session.body.user;
  if (!session.ok || !jwt) {
    return direct
      ? page(p, "error", "that sign-in code didn't work or was already used. Go back to sign-in and start again.", 400, { retry: true })
      : page(p, "error", "that sign-in link didn't work. If you asked for more than one, use the newest email. Otherwise start connecting again from the app.", 400);
  }
  const proxied = await viaProxy(req);
  if (user?.email && !(await allowed(user.email)) && geoBlocked(geoOf(req, proxied))) {
    return page(p, "blocked", REFUSAL, 451);
  }
  // It came through sign-up's checks when a provider vouched for it, or when this sign-in sent the email.
  const checked = direct ? vouched(user, providers) : Boolean(row.sent_to);
  return await finish(p, id, jwt, user, direct, row.code_verifier, { checked });
}

/** Whether one of these providers says whose session this is. */
function vouched(user: Record<string, any> | undefined, by: Iterable<string>) {
  const meta = user?.app_metadata ?? {}, names = new Set(by);
  return [meta.provider, ...(Array.isArray(meta.providers) ? meta.providers : [])].some((x) => names.has(String(x)));
}

const FAILED = "too many wrong codes, so that sign-in ended. Start connecting again from the app.";

/** Ends a sign-in that can't go on, and leaves why for its waiting window. */
const over = (id: string, verifier: string, why: string) => sql`update memory.oauth_consent set failed = ${why}, code_verifier = ''
  where authorization_id = ${id} and code_verifier = ${verifier}`;

/** The page for a sign-in that ended. */
function ended(p: Page, why: string, headers: Record<string, string> = {}) {
  if (why === "shut") return checkPage(p, headers);
  if (why === "closed") return page(p, "closed", CLOSED, 403, {}, headers);
  if (SEATLESS[why]) return page(p, "no_seat", SEATLESS[why], 403, { retry: true }, headers);
  return page(p, "error", FAILED, 403, {}, headers);
}

/** Why a new person who just signed in has no free seat, or null when they have one, a plan, or something in Clyde already. */
async function seatless(user: Record<string, any>, jwt: string, checked: boolean): Promise<string | null> {
  const id = String(user.id ?? "").toLowerCase();
  if (!UUID.test(id)) return null;
  try {
    const why = await ensureAccount(id, String(user.email), true, jwt, { checked });
    if (!["full", "same_person", "try_again"].includes(why) || !(await openSignup())) return null;
    return (await root`select 1 from memory.entitlement where owner_id = ${id}::uuid`).length ? null : why;
  } catch (e) {
    console.error("seatless:", (e as Error).name);
    return "try_again";
  }
}

/** The email this browser's sign-in is waiting on, with the code its window shows. */
async function sentTo(req: Request, id: string, row: Record<string, any>) {
  const secret = startedWith(req, id);
  return { to: String(row.sent_to), secret, code: await codeAgain(id, secret, row.code_hash) };
}

/** This request's row while it's fresh. */
async function pendingRow(id: string) {
  const [row] = await sql`select code_verifier, starter, code_hash, sent_to, failed, redirect_url, held_redirect, pending_jwt, pending_user,
      decision_token, callback_uri, client_name, direct
    from memory.oauth_consent where authorization_id = ${id} and created_at > now() - ${FRESH}::interval`;
  return row;
}

/** Whether this browser has this request's Allow page open. The row's token is <the form's half>.<the cookie's half>. */
function allowsHere(req: Request, id: string, row: Record<string, any>) {
  const [, half = ""] = String(row.decision_token ?? "").split(".");
  return Boolean(half) && same(cookieOf(req, `${ALLOW_COOKIE}_${id}`), `${id}.${half}`);
}

/** The signed-in user a row keeps, whichever way the driver gives the JSON back. */
function userOf(row: Record<string, any>): Record<string, any> {
  let raw: unknown = row.pending_user ?? {};
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { raw = {}; }
  }
  return (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
}

/** Forgets the sign-in on a row whose decision is over, keeping where its window goes next. */
const spend = (id: string, token: string) => sql`update memory.oauth_consent
  set pending_jwt = null, pending_user = null, decision_token = null, held_redirect = null, deciding_at = null, code_verifier = ''
  where authorization_id = ${id} and decision_token = ${token}`;

/** Call Supabase Auth's /consent, write admin_audit, and record an approved app on the owner's account. */
async function applyConsent(
  p: Page,
  jwt: string,
  id: string,
  details: { body: Record<string, any> },
  action: "approve" | "deny",
  name: string,
  target: string,
  user: Record<string, any>,
  extraAudit: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<{ redirect?: string; error?: Response; busy?: boolean }> {
  const decided = await auth(`/oauth/authorizations/${encodeURIComponent(id)}/consent`, {
    method: "POST",
    jwt,
    body: JSON.stringify({ action }),
  });
  if (down(decided)) return { busy: true };
  if (!decided.ok || !decided.body.redirect_url) {
    return { error: page(p, "error", `couldn't ${action} that request (${decided.status}).`, 502, {}, headers) };
  }
  await sql`insert into memory.admin_audit (action, target, after)
    values (${`oauth_${action}`}, ${`client:${details.body.client?.id ?? details.body.client?.client_id ?? "?"}`},
      ${sql.json({ name, redirect_uri: target, ...extraAudit })})`;
  const cid = String(details.body.client?.id ?? details.body.client?.client_id ?? "");
  const uid = UUID.test(String(user?.id ?? "")) ? String(user.id).toLowerCase() : null;
  if (action === "approve" && cid && uid) {
    const entry = { id: cid, name: String(name || cid), granted_at: new Date().toISOString(), revoked_at: null };
    await sql`update memory.account set oauth_apps = coalesce(oauth_apps, '{}'::jsonb) || ${sql.json({ [cid]: entry })}
      where owner_id = ${uid}::uuid`.catch(() => {});
  }
  return { redirect: String(decided.body.redirect_url) };
}

/** Leaves where a direct sign-in goes for its own browser to collect at /oauth/wait. */
async function onward(id: string, redirect: string, name: string, headers: Record<string, string>) {
  await sql`update memory.oauth_consent set redirect_url = ${redirect}, client_name = ${name}, created_at = now() where authorization_id = ${id}`;
  return new Response(null, {
    status: 303,
    headers: { ...headers, location: `/oauth/wait?authorization_id=${encodeURIComponent(id)}`, "cache-control": "no-store" },
  });
}

/** Deliver an approved redirect to the direct caller or the waiting window, respecting form-action 'self'. */
async function complete(
  p: Page,
  id: string,
  redirect: string,
  name: string,
  user: Record<string, any>,
  jwt: string,
  direct: boolean,
  headers: Record<string, string> = {},
): Promise<Response> {
  // The browser that started a direct sign-in is the one that pressed Allow, and /oauth/wait answers only that one.
  if (direct && p.json) return await onward(id, redirect, name, headers);
  if (direct) {
    await sql`delete from memory.oauth_consent where authorization_id = ${id}`;
    return new Response(null, { status: 302, headers: { ...headers, location: redirect, "cache-control": "no-store" } });
  }
  await sql`update memory.oauth_consent set redirect_url = ${redirect}, client_name = ${name} where authorization_id = ${id}`;
  const full = await freeTierFull(user, jwt);
  return page(p, "connected", `connected ${name}. Go back to the window that asked. It finishes by itself.${full ? ` But ${NO_SEAT}` : ""}`, 200,
    { client: name, ...(full ? { free_full: true } : {}) }, headers);
}

/** With a signed-in session: keep it on the row for the one browser that has it open, and ask there. Nothing is approved here. */
async function finish(p: Page, id: string, jwt: string, user: Record<string, any>, direct: boolean, verifier: string,
  o: { cookies?: string[]; checked?: boolean } = {}): Promise<Response> {
  // A Google or GitHub account counts only with an email the provider verified, the same bar an email link sets.
  if (!(user?.email && user.email_confirmed_at)) {
    return page(p, "error", "that account has no verified email, so Clyde can't tell whose it is. Verify the email with your provider, or sign in with your email.", 403);
  }
  const closed = await shut();
  if (closed && !(await isOwner(user.id))) {
    await over(id, verifier, "shut");
    return checkPage(p);
  }
  if (!(closed || await openSignup() || await welcome(user.email))) {
    await over(id, verifier, "closed");
    return page(p, "closed", CLOSED, 403);
  }
  const no = await seatless(user, jwt, Boolean(o.checked));
  if (no) {
    await over(id, verifier, no);
    return page(p, "no_seat", SEATLESS[no], no === "try_again" ? 503 : 403, { retry: true });
  }
  const cookieBind = randomToken();
  const storedUser = { id: user.id ?? null, email: user.email, email_confirmed_at: user.email_confirmed_at };
  // Only over the sign-in this session came from: one started over meanwhile keeps its own.
  const [row] = await sql`update memory.oauth_consent set
      code_verifier = '',
      pending_jwt = ${jwt},
      pending_user = ${sql.json(storedUser)},
      decision_token = ${`${randomToken()}.${cookieBind}`},
      direct = ${direct},
      created_at = now()
    where authorization_id = ${id} and code_verifier = ${verifier}
    returning decision_token, direct, pending_jwt, pending_user, callback_uri, client_name, held_redirect`;
  if (!row) return page(p, "error", "that sign-in was started over. Go back to the window that asked.", 409);
  const res = await ask(p, id, row);
  for (const c of [cookie(ALLOW_COOKIE, id, `${id}.${cookieBind}`, 15 * 60), ...(o.cookies ?? [])]) res.headers.append("set-cookie", c);
  return res;
}

/** What this account's saved apps call the one that comes back to this address, or null unless they agree on one name. A
 * program on this computer picks a new port each time, so its port doesn't count. */
async function savedName(user: Record<string, any>, target: string): Promise<string | null> {
  if (!UUID.test(String(user?.id ?? ""))) return null;
  const port = "^(https?://(?:localhost|127[.]0[.]0[.]1|\\[::1\\])):[0-9]+";
  // An account's first app is saved under its id, so its approval has the name.
  const names = await sql`select distinct case when app.value->>'name' = app.key then g.after->>'name' else app.value->>'name' end as name
    from memory.account a
    cross join lateral jsonb_each(coalesce(to_jsonb(a)->'oauth_apps', '{}'::jsonb)) app
    join memory.admin_audit g on g.action = 'oauth_approve' and g.target = 'client:' || app.key
    where a.owner_id = ${String(user.id)}::uuid and app.value->>'revoked_at' is null
      and regexp_replace(regexp_replace(g.after->>'redirect_uri', '[?#].*$', ''), ${port}, '\\1') = regexp_replace(${target}, ${port}, '\\1')
    limit 2`.catch((e) => { console.error("saved app name:", e.message); return []; });
  return names.length === 1 && names[0].name ? String(names[0].name) : null;
}

/** The Allow step, naming the client, its callback and the account. A client whose callback isn't approved is refused here. An
 * emailed link's page also asks for the code the waiting window shows, since that window is where the approval goes. */
async function ask(p: Page, id: string, row: Record<string, any>, error = "", status = 200, typed = ""): Promise<Response> {
  const user = userOf(row), jwt = String(row.pending_jwt), direct = Boolean(row.direct);
  let name = appName(row.client_name), target = String(row.callback_uri ?? "");
  if (!target) {
    const details = await auth(`/oauth/authorizations/${encodeURIComponent(id)}`, { jwt });
    if (down(details)) return page(p, "error", `${BUSY} You're signed in, and nothing was lost. Try again in a minute.`, 503, { reopen: true });
    if (!details.ok) {
      await spend(id, String(row.decision_token));
      return page(p, "error", `Supabase didn't recognize that request (${details.body.msg ?? details.status}).`, 400);
    }
    name = appName(details.body.client?.name ?? details.body.client?.client_name);
    // An app this account approved before comes back already settled, with only where it goes. It still waits for Allow, since
    // approving it once says nothing about who is asking now.
    const settled = details.body.redirect_url ? String(details.body.redirect_url) : null;
    target = settled ? settled.split(/[?#]/)[0] : String(details.body.redirect_uri ?? "");
    if (settled) name = appName(await savedName(user, target) ?? name);
    if (!clientAllowed(target)) {
      let redirect: string | null = null;
      if (!settled) {
        const out = await applyConsent(p, jwt, id, details, "deny", name, target, user);
        if (out.busy) return page(p, "error", `${BUSY} Try again in a minute.`, 503, { reopen: true });
        if (out.error) return out.error;
        redirect = out.redirect!;
      }
      await spend(id, String(row.decision_token));
      if (!direct && redirect) await sql`update memory.oauth_consent set redirect_url = ${redirect} where authorization_id = ${id}`;
      return refused(p, name, target);
    }
    await sql`update memory.oauth_consent set client_name = ${name}, callback_uri = ${target}, held_redirect = ${settled}
      where authorization_id = ${id} and decision_token = ${row.decision_token}`;
  }
  const host = callbackHost(target), [formToken] = String(row.decision_token).split(".");
  if (p.json) {
    return page(p, "confirm_allow", error || `Allow ${name} to use your Clyde? Callback: ${host}.`, status, {
      client: name,
      callback: shownCallback(target),
      callback_host: host,
      email: String(user.email),
      decision_token: formToken,
      ...(direct ? {} : { needs_code: true, typed: typed.slice(0, 20) }),
      ...(error ? { error } : {}),
    });
  }
  const action = `approve?authorization_id=${encodeURIComponent(id)}`;
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow ${esc(name)}? · Clyde</title></head><body style="font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem">
<h1>Allow <strong>${esc(name)}</strong> to use your Clyde?</h1>
<p>Signed in as <strong>${esc(String(user.email))}</strong>.</p>
<p>Callback host: <code>${esc(host)}</code></p>
<p>Callback URL: <code>${esc(shownCallback(target))}</code></p>
${error ? `<p role="alert">${esc(error)}</p>\n` : ""}<form method="post" action="${esc(action)}">
<input type="hidden" name="decision_token" value="${esc(formToken)}">
${direct ? "" : `<p><label>Code from the window that asked <input name="code" value="${esc(typed.slice(0, 20))}" autocomplete="off" autocapitalize="characters" required></label></p>
<p>Only type a code you see in your own window. If someone gave you one, press Deny.</p>
`}<button type="submit" name="decision" value="allow">Allow ${esc(name)}</button>
<button type="submit" name="decision" value="deny" formnovalidate>Deny</button>
</form></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

const refused = (p: Page, name: string, target: string, headers: Record<string, string> = {}) =>
  page(p, "refused", `refused ${name}. Its callback, ${plainCallback(target)}, isn't one Clyde approves (Claude, ChatGPT, OpenAI, Antigravity, Grok, the Gemini app, or localhost).`, 403,
    { client: name, callback: plainCallback(target) }, headers);

/** Where a settled app goes when the answer is Deny: its own callback, told no, without the code it would have had. */
function deniedAt(held: string) {
  const to = new URL(held);
  to.searchParams.delete("code");
  to.searchParams.set("error", "access_denied");
  return to.toString();
}

/** POST /oauth/approve (Quest #37): verify the single-use Allow/Deny form token, the browser's cookie and, for an emailed
 * link, the code from the window that asked, then ask Supabase Auth to approve or deny the client request. The sign-in is
 * spent only once Supabase Auth has answered, so an outage leaves the page usable. */
async function decide(p: Page, req: Request, id: string): Promise<Response> {
  const form = await readForm(req);
  const decision = form.decision.trim().toLowerCase();
  if (decision !== "allow" && decision !== "deny") {
    return page(p, "error", "choose Allow or Deny to finish connecting.", 400);
  }
  const clear = { "set-cookie": cookie(ALLOW_COOKIE, id, "", 0) };
  const row = await pendingRow(id);
  if (!row) return page(p, "expired", "that sign-in expired. Start connecting again from the app.", 410, {}, clear);
  if (row.failed) return ended(p, String(row.failed), clear);
  if (!row.pending_jwt || !row.decision_token || row.redirect_url) {
    return page(p, "error", "that approval request was already used. Start connecting again from the app.", 400, {}, clear);
  }
  const token = String(row.decision_token), direct = Boolean(row.direct);
  if (!form.decisionToken || !same(form.decisionToken, token.split(".")[0]) || !allowsHere(req, id, row)) {
    return page(p, "error", "that approval check didn't match this browser session. Start connecting again from the app.", 403);
  }
  // A page opened before owner_only went on. Nothing is decided, so it still works if the switch goes off in time.
  if (await shutOut(userOf(row).id)) return checkPage(p);
  if (decision === "allow" && !direct) {
    if (!/[0-9A-Za-z]/.test(form.code)) return await ask(p, id, row, "Type the code from the window that asked.", 400);
    // From before startCode: no code can be right, so none is counted as wrong.
    if (!keptCode(row.code_hash)) return page(p, "expired", "that sign-in expired. Start connecting again from the app.", 410, {}, clear);
    // Counted before it's checked, so tries sent together can't outrun the limit.
    const [tried] = await sql`update memory.oauth_consent set tries = tries + 1
      where authorization_id = ${id} and decision_token = ${token} and tries < ${MAX_TRIES} returning tries, code_hash`;
    const right = Boolean(tried) && same(await codeHash(id, form.code), keptCode(tried.code_hash)?.hash ?? "");
    if (!right) {
      if (tried && tried.tries < MAX_TRIES) return await ask(p, id, row, wrongCode(tried.tries), 403);
      await sql`update memory.oauth_consent set failed = 'code' where authorization_id = ${id} and decision_token = ${token}`;
      await spend(id, token);
      return page(p, "error", FAILED, 403, {}, clear);
    }
    await sql`update memory.oauth_consent set tries = greatest(tries - 1, 0) where authorization_id = ${id} and decision_token = ${token}`;
  }
  // One answer at a time. A process that died holding it lets go after a minute.
  const [mine] = await sql`update memory.oauth_consent set deciding_at = now()
    where authorization_id = ${id} and decision_token = ${token} and (deciding_at is null or deciding_at < now() - interval '1 minute')
    returning authorization_id`;
  if (!mine) return page(p, "error", "that approval is already being answered. Go back to the window that asked.", 409);
  const busy = async () => {
    await sql`update memory.oauth_consent set deciding_at = null where authorization_id = ${id} and decision_token = ${token}`;
    return await ask(p, id, row, `${BUSY} Nothing was decided. Try again in a minute.`, 503, form.code);
  };
  const jwt = String(row.pending_jwt), user = userOf(row);
  let name = appName(row.client_name), redirect: string;
  if (row.held_redirect) {
    redirect = decision === "allow" ? String(row.held_redirect) : deniedAt(String(row.held_redirect));
  } else {
    const details = await auth(`/oauth/authorizations/${encodeURIComponent(id)}`, { jwt });
    if (down(details)) return await busy();
    if (!details.ok) {
      await spend(id, token);
      return page(p, "error", `Supabase didn't recognize that request (${details.body.msg ?? details.status}).`, 400, {}, clear);
    }
    name = appName(details.body.client?.name ?? details.body.client?.client_name ?? name);
    if (details.body.redirect_url) {
      // An earlier press reached Supabase Auth, and its answer never came back here.
      redirect = decision === "allow" ? String(details.body.redirect_url) : deniedAt(String(details.body.redirect_url));
    } else {
      const target = String(details.body.redirect_uri ?? row.callback_uri ?? ""), allowedCallback = clientAllowed(target);
      const out = await applyConsent(p, jwt, id, details, decision === "allow" && allowedCallback ? "approve" : "deny", name, target, user,
        decision === "deny" ? { reason: "user_denied" } : {}, clear);
      if (out.busy) return await busy();
      if (out.error) {
        await spend(id, token);
        return out.error;
      }
      redirect = out.redirect!;
      if (decision === "allow" && !allowedCallback) {
        await spend(id, token);
        console.warn(`memory: oauth_deny for ${name}: redirect_uri ${plainCallback(target)}`);
        if (!direct) await sql`update memory.oauth_consent set redirect_url = ${redirect} where authorization_id = ${id}`;
        return refused(p, name, target, clear);
      }
    }
  }
  await spend(id, token);
  if (decision === "allow") return await complete(p, id, redirect, name, user, jwt, direct, clear);
  if (direct && p.json) return await onward(id, redirect, name, clear);
  if (direct) {
    await sql`delete from memory.oauth_consent where authorization_id = ${id}`;
    return new Response(null, { status: 302, headers: { ...clear, location: redirect, "cache-control": "no-store" } });
  }
  await sql`update memory.oauth_consent set redirect_url = ${redirect}, client_name = ${name} where authorization_id = ${id}`;
  return page(p, "denied", `denied ${name}. Nothing was shared.`, 200, { client: name }, clear);
}

/** With sign-up open (R74): someone whose plan ended and who holds no seat connects, but their tools don't work, and the page
 * says so. A new person without a seat is stopped earlier (seatless). False when the account holds a seat or a plan. */
async function freeTierFull(user: { id?: string; email?: string } | undefined, jwt: string) {
  const id = String(user?.id ?? "").toLowerCase();
  if (!user?.email || !UUID.test(id) || !(await openSignup())) return false;
  return await ensureAccount(id, user.email, true, jwt) !== "seat" && !(await entitlementOf(id)).plan.open;
}

/** POST /oauth/consent with a password (R55): sign in with it and approve at once, for an account that has one, such as the
 * store reviewers' review@heyclyde.me. Counted with the sign-up attempts, so the hourly caps hold guessing down. Works with
 * sign-up closed, since the account is on the allowlist. */
async function passwordSignIn(p: Page, req: Request, id: string, form: Form) {
  if (geoBlocked(geoOf(req, await viaProxy(req)))) return page(p, "blocked", REFUSAL, 451);
  const email = form.email.trim().toLowerCase();
  if (!EMAIL.test(email) || form.password.length > 200) return page(p, "error", "that isn't an email and password.", 400);
  if (await shut() && !(await allowed(email))) return checkPage(p);
  const go = await counted(req, "password", email);
  if ("why" in go) return page(p, "error", go.why, go.status);
  const session = await auth("/token?grant_type=password", { method: "POST", body: JSON.stringify({ email, password: form.password }) });
  const jwt = session.body.access_token;
  if (down(session)) return askAgain(p, req, id, email, `${BUSY} Try again in a minute.`, 503);
  if (!session.ok || !jwt) return askAgain(p, req, id, email, "That email and password don't match.", 401);
  const verifier = randomToken(32), mine = await start(req, id, verifier);
  if (!mine) return elsewhere(p, 409);
  return await finish(p, id, jwt, session.body.user, true, verifier, { cookies: [startCookie(id, mine.secret)] });
}

/** The waiting window reloads here until the request is allowed, then goes on to the client. Only the browser that started it
 * hears how it's going, and any other changes nothing. */
async function wait(p: Page, req: Request, base: string, id: string) {
  const row = await pendingRow(id);
  if (!row) return page(p, "expired", "that sign-in expired. Start connecting again from the app.", 410);
  if (!(await startedHere(req, id, row.starter))) return elsewhere(p);
  if (row.failed) return ended(p, String(row.failed));
  const [gone] = await sql`delete from memory.oauth_consent
    where authorization_id = ${id} and starter = ${row.starter} and redirect_url is not null returning redirect_url`;
  if (gone) {
    return new Response(null, { status: 302, headers: { location: gone.redirect_url, "cache-control": "no-store", "set-cookie": cookie(START_COOKIE, id, "", 0) } });
  }
  // Its code was kept the way it was before codes.ts's startCode, so there's none to show.
  if (row.sent_to && !keptCode(row.code_hash)) return page(p, "expired", "that sign-in expired. Start connecting again from the app.", 410);
  return row.sent_to
    ? waiting(p, req, base, id, "waiting", "waiting for you to click the sign-in link in your email.", await sentTo(req, id, row))
    : waiting(p, req, base, id, "waiting", "waiting for you to finish signing in.", null);
}

/** GET /oauth/provider: start social OAuth (Google or GitHub) with PKCE back to /oauth/approve?direct=1. */
async function startProvider(p: Page, req: Request, base: string, id: string, rawProvider: string) {
  const provider = rawProvider.trim().toLowerCase();
  if (!PROVIDERS.has(provider)) return page(p, "error", "that sign-in provider isn't supported.", 400);
  if (!(await enabledProviders()).includes(provider)) return page(p, "error", "that sign-in provider isn't enabled yet.", 400);
  const proxied = await viaProxy(req);
  if (!proxied) return page(p, "error", `sign in at ${DOMAIN}, not this address.`, 403);
  if (geoBlocked(geoOf(req, proxied))) return page(p, "blocked", REFUSAL, 451);
  const go = await counted(req, "provider", `oauth:${provider}`);
  if ("why" in go) return page(p, "error", go.why, go.status);
  const verifier = randomToken(32);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const bind = randomToken(16);
  const mine = await start(req, id, verifier);
  if (!mine) return elsewhere(p, 409);
  const redirect = encodeURIComponent(`${base}/oauth/approve?authorization_id=${encodeURIComponent(id)}&direct=1&bind=${bind}`);
  const dest = `${AUTH()}/authorize?provider=${encodeURIComponent(provider)}&redirect_to=${redirect}&code_challenge=${challenge}&code_challenge_method=s256`;
  const res = new Response(null, { status: 302, headers: { location: dest, "cache-control": "no-store" } });
  for (const c of [cookie(BIND_COOKIE, id, `${id}.${bind}`, 15 * 60), startCookie(id, mine.secret)]) res.headers.append("set-cookie", c);
  return res;
}

/** json: the request came through the Worker (x-memory-proxy) and asked for application/json. */
export async function handle(req: Request, base: string, path: string, url: URL, json = false): Promise<Response> {
  const p: Page = { json };
  const id = url.searchParams.get("authorization_id") ?? "";
  if (!ID.test(id)) return page(p, "error", "that link is missing its authorization_id. Start connecting again from the app.", 400);
  await sql`delete from memory.oauth_consent where created_at < now() - interval '1 day'`;
  await sql`update memory.oauth_consent
    set pending_jwt = null, pending_user = null, decision_token = null, held_redirect = null
    where pending_jwt is not null and created_at <= now() - ${FRESH}::interval`;
  if (path === "/oauth/approve" && req.method === "POST") {
    return decide(p, req, id);
  }
  // One browser at a time: while another has this request's sign-in under way, this one can't start, change or read it.
  const starting = path === "/oauth/provider" || path === "/oauth/consent";
  const row = starting ? await pendingRow(id) : null;
  const mine = Boolean(row) && await startedHere(req, id, row!.starter);
  if (row && !mine) return elsewhere(p, req.method === "GET" && path === "/oauth/consent" ? 200 : 409);
  if (path === "/oauth/provider" && req.method === "GET") {
    return startProvider(p, req, base, id, url.searchParams.get("provider") ?? "");
  }
  const form = path === "/oauth/consent" && req.method === "POST" ? await readForm(req) : null;
  if (form?.password) return passwordSignIn(p, req, id, form);
  // This browser again. After an email it waits, unless it asked to use another address. Otherwise nothing was sent (a
  // provider sign-in left half way), so it gets the form.
  if (path === "/oauth/consent" && !form && row) {
    return row.sent_to && keptCode(row.code_hash) && !row.failed && !url.searchParams.has("change")
      ? waiting(p, req, base, id, "check_email", "the sign-in link is in your email.", await sentTo(req, id, row))
      : emailForm(p, req, id);
  }
  // With sign-in open (R38), anyone can ask for a link: an email form, then a capped, region-checked send.
  if (path === "/oauth/consent" && await openSignup()) {
    return form ? signUp(p, req, base, id, form) : emailForm(p, req, id);
  }
  // R54: while the door is shut, an allowlisted address still gets its sign-in link, and so does someone who already has an
  // account, under sign-up's own checks (R93). Anyone else is told sign-ups are closed, and nobody is emailed.
  if (path === "/oauth/consent" && form) {
    const email = form.email.trim().toLowerCase();
    if (await shut()) {
      // The owner's link goes out under sign-up's own checks, so other people's tries can't use up its 15 minutes.
      return await allowed(email) ? signUp(p, req, base, id, form, false) : checkPage(p);
    }
    if (EMAIL.test(email) && await allowed(email)) {
      const [{ n }] = await sql`select count(*)::int as n from memory.oauth_consent where created_at > now() - ${FRESH}::interval`;
      if (n >= MAX_EMAILS) return page(p, "error", "too many sign-ins in the last 15 minutes. Try again later.", 429);
      return sendLink(p, req, base, id, email, false);
    }
    if (EMAIL.test(email) && await welcome(email)) return signUp(p, req, base, id, form, false);
    return page(p, "closed", CLOSED, 403);
  }
  if (path === "/oauth/consent") return consent(p, req, base, id);
  if (path === "/oauth/approve") {
    const direct = url.searchParams.get("direct") === "1";
    const error = { code: url.searchParams.get("error"), text: url.searchParams.get("error_description") };
    const res = await approve(p, req, id, url.searchParams.get("code"), error, direct, url.searchParams.get("bind"));
    // A provider callback spends its binding whatever happens, so the same address can't be replayed in this browser. Only an
    // outage keeps it, for the reload.
    if (direct && res.status !== 503) res.headers.append("set-cookie", cookie(BIND_COOKIE, id, "", 0));
    return res;
  }
  if (path === "/oauth/wait") return wait(p, req, base, id);
  return json ? page(p, "error", "no such endpoint.", 404) : text("No such endpoint.", 404);
}

const INVITE_CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

/** Look up a partner/special invite code for /invite?code=... */
export async function inviteInfo(url: URL): Promise<Response> {
  const j = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  // With no code: what the page needs to draw the sign-up form, Turnstile's public site key (R93).
  if (!url.searchParams.has("code")) return j({ turnstile_site_key: await setting("turnstile_site_key") || null });
  // The code isn't looked up, so the answer says nothing about it.
  if (await shut()) return checking();
  const code = (url.searchParams.get("code") ?? "").trim();
  if (!INVITE_CODE.test(code)) return j({ valid: false, error: "Invalid invite code." }, 404);
  const [inv] = await sql`select code, plan, label, invited_by, note, max_uses, uses, expires_at, revoked_at
    from memory.invite where code = ${code}`;
  if (!inv) return j({ valid: false, error: "That invite link doesn't exist." }, 404);
  if (inv.revoked_at) return j({ valid: false, error: "That invite link has been revoked." }, 410);
  if (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now()) {
    return j({ valid: false, error: "That invite link has expired." }, 410);
  }
  const maxUses = inv.max_uses === null || inv.max_uses === undefined ? null : Number(inv.max_uses);
  const uses = Number(inv.uses ?? 0);
  if (maxUses !== null && uses >= maxUses) {
    return j({ valid: false, error: "That invite link has reached its limit." }, 410);
  }
  return j({
    valid: true,
    code: String(inv.code),
    plan: String(inv.plan),
    unlimited: inv.plan === "partner" || inv.plan === "owner",
    label: String(inv.label || "Partner invite"),
    invited_by: String(inv.invited_by || "Wen"),
    note: inv.note ? String(inv.note) : null,
    remaining: maxUses === null ? null : Math.max(0, maxUses - uses),
  });
}

/** POST /install/check (R89): whether the installer may send this email a sign-in link, and whether that link may create
 * the account, with the code its terminal shows (installs.ts). The allowlist always may. Anyone else may while open_signup is
 * on and a free seat is left, and someone with an account always may (R93), under the website form's region limits. Nothing is
 * sent here, so it doesn't count against the address: siteOtp counts the email. */
export async function installCheck(req: Request, email: string, claim?: unknown, computer?: unknown): Promise<Response> {
  email = email.trim().toLowerCase();
  if (await shut() && !(await allowed(email))) return checking();
  const open = await openSignup();
  const go = async () => {
    // An installer from before codes sends no claim. Its link's page tells the person to run the command again.
    if (claim === undefined) return Response.json({ allowed: true, create_user: open });
    const code = typeof claim === "string" && installs.CLAIM.test(claim) ? await installs.begin(claim, computer) : null;
    if (!code) return Response.json({ error: "That install can't start. Run the install command again." }, { status: 409 });
    return Response.json({ allowed: true, create_user: open, code });
  };
  if (await allowed(email)) return await go();
  if (!open && !(await welcome(email))) return Response.json({ error: "Sign-ups are closed right now. If you already have an account, use the address you signed up with." }, { status: 403 });
  if (!EMAIL.test(email)) return Response.json({ error: "Enter a valid email address." }, { status: 400 });
  if (geoBlocked(geoOf(req, await viaProxy(req)))) return Response.json({ error: REFUSAL }, { status: 451 });
  const ask = await counted(req, "check", email);
  if ("why" in ask) return Response.json({ error: ask.why }, { status: ask.status });
  const who = await standing(email);
  if ("why" in who) return Response.json({ error: who.why }, { status: who.status });
  return await go();
}

/** Public email sign-up from /invite: only through the Worker, with a Turnstile token as `turnstile` (R93), geo-checked,
 * rate-limited, and gated on open_signup (or an email that's welcome, or an active invite code). */
export async function inviteSignup(req: Request): Promise<Response> {
  const j = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const raw = await req.text().catch(() => "");
  if (!raw || raw.length > 4096) return j({ error: "Invalid request body." }, 400);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return j({ error: "Invalid JSON body." }, 400);
  }
  const email = typeof parsed?.email === "string" ? parsed.email.trim().toLowerCase() : "";
  if (!EMAIL.test(email)) return j({ error: "Enter a valid email address." }, 400);
  if (!(await viaProxy(req))) return j({ error: "Sign up at https://heyclyde.me/invite, not this address." }, 403);
  if (geoBlocked(geoOf(req, true))) return j({ error: REFUSAL }, 451);
  // No invite gets past owner_only. The owner signs in from the website's own form (siteOtp).
  if (await shut()) return checking();
  const human = await turnstile(typeof parsed.turnstile === "string" ? parsed.turnstile : "", await clientKey(req));
  if (human === null) return j({ error: "Sign-up isn't ready yet. Try again later." }, 503);
  if (!human) return j({ error: "Clyde couldn't tell a person sent that. Wait for the check to finish, then send again." }, 400);

  const rawCode = typeof parsed?.code === "string" ? parsed.code.trim() : "";
  let validCode = "";
  if (rawCode) {
    if (!INVITE_CODE.test(rawCode)) return j({ error: "That invite code isn't valid." }, 400);
    const [inv] = await sql`select code, max_uses, uses, expires_at, revoked_at from memory.invite where code = ${rawCode}`;
    if (!inv || inv.revoked_at || (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now()) ||
      (inv.max_uses !== null && Number(inv.uses) >= Number(inv.max_uses))) {
      return j({ error: "That invite link is no longer active." }, 410);
    }
    validCode = String(inv.code);
  }

  const open = await openSignup();
  const who = await standing(email, Boolean(validCode));
  if ("why" in who) return j({ error: who.why }, who.status);
  // An invite brings its own plan, so it doesn't open the way to a free seat.
  const go = await counted(req, "email", email, { fresh: who.fresh, passed: !validCode });
  if ("why" in go) return j({ error: go.why }, go.status);
  const target = validCode
    ? `https://heyclyde.me/memories?onboarding=1&invite=${encodeURIComponent(validCode)}`
    : "https://heyclyde.me/memories?onboarding=1";
  const redirect = encodeURIComponent(target);
  const sent = await auth(`/otp?redirect_to=${redirect}`, {
    method: "POST",
    body: JSON.stringify({ email, create_user: open || Boolean(validCode) || await allowed(email) }),
  });
  if (!sent.ok) {
    await go.unsent();
    return j({ error: notSent(sent) }, 502);
  }
  return j({ ok: true, email, invite: validCode || null });
}

const LANDS_INSTALL = /\/install\/approve$/;

/** POST /auth/v1/otp, from the website's sign-in form and the installer, through the Worker: the email, under the same limits as
 * every other door. The form only signs people in. An install that asked /install/check may make the account too. */
export async function siteOtp(req: Request, url: URL): Promise<Response> {
  const j = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  const no = (error: string, status: number) => j({ error, msg: error }, status);
  if (!(await viaProxy(req))) return no("Sign in at https://heyclyde.me, not this address.", 403);
  if (geoBlocked(geoOf(req, true))) return no(REFUSAL, 451);
  let body: Record<string, unknown> | null = null;
  try { body = JSON.parse((await req.text()).slice(0, 4096)); } catch { /* refused below */ }
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL.test(email)) return no("Enter a valid email address.", 400);
  if (await shut() && !(await allowed(email))) return Response.json({ error: CHECKING, msg: CHECKING }, { status: 503, headers: { ...CHECKING_RETRY, "cache-control": "no-store" } });
  const to = url.searchParams.get("redirect_to") || (typeof body?.email_redirect_to === "string" ? body.email_redirect_to : "");
  let claim: string | null = null;
  try {
    const u = new URL(to);
    if (LANDS_INSTALL.test(u.pathname)) claim = u.searchParams.get("claim") ?? "";
  } catch { /* Supabase Auth's own site address */ }
  let fresh = false;
  if (claim !== null) {
    if (!(await installs.waiting(claim))) return no("That install isn't waiting for a sign-in. Run the install command again.", 409);
    const who = await allowed(email) ? { fresh: false } : await standing(email);
    if ("why" in who) return no(who.why, who.status);
    fresh = who.fresh;
  } else if (!(await allowed(email)) && !(await root`select 1 from memory.account where email = ${email} and email_confirmed limit 1`).length) {
    // Only counted, and no email.
    const tried = await counted(req, "password", email);
    if ("why" in tried) return no(tried.why, tried.status);
    const who = await standing(email);
    return "why" in who ? no(who.why, who.status) : no(`No Clyde account uses that address yet. Create one at ${SITE}/invite.`, 404);
  }
  const go = await counted(req, "email", email, { fresh, passed: claim !== null, installer: claim !== null });
  if ("why" in go) return no(go.why, go.status);
  const pkce = claim !== null && typeof body?.code_challenge === "string"
    ? { code_challenge: body.code_challenge, code_challenge_method: "s256" } : {};
  const sent = await auth(`/otp${to ? `?redirect_to=${encodeURIComponent(to)}` : ""}`, {
    method: "POST", body: JSON.stringify({ email, create_user: claim !== null && await openSignup(), ...pkce }),
  });
  if (sent.ok) return j({});
  await go.unsent();
  return no(notSent(sent), 502);
}

/** POST /auth/v1/token?grant_type=pkce, from the website and the installer, through the Worker: Supabase Auth's answer as it is.
 * Google or GitHub vouching for a new person here is Clyde's own sign-up, which a free seat asks for. An account made with a
 * link that Clyde didn't send isn't. */
export async function siteToken(req: Request, url: URL): Promise<Response> {
  const j = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  if (!(await viaProxy(req))) return j({ error: "Sign in at https://heyclyde.me, not this address." }, 403);
  if (geoBlocked(geoOf(req, true))) return j({ error: REFUSAL }, 451);
  if (url.searchParams.get("grant_type") !== "pkce") return j({ error: "Only a sign-in code can be traded here." }, 400);
  const session = await auth("/token?grant_type=pkce", { method: "POST", body: (await req.text()).slice(0, 4096) });
  const user = session.body.user;
  if (session.ok && vouched(user, PROVIDERS) && user.email && user.email_confirmed_at && UUID.test(String(user.id)) && await openSignup()) {
    // Only noted. The site may be about to redeem an invite, so its next call asks for the seat.
    await ensureAccount(String(user.id).toLowerCase(), user.email, true, String(session.body.access_token), { checked: true, ask: false })
      .catch((e) => console.error("siteToken:", (e as Error).name));
  }
  // 401 is how the function from before this route answers, and the Worker then asks Supabase Auth itself.
  return j(session.body, session.status === 401 ? 403 : session.status);
}
