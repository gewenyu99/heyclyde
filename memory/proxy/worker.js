// memory.heyclyde.me: memory's own address. It passes every request through to the Supabase function, so connectors and
// installs keep one URL however memory is hosted later. The shared secret tells the function the request came through
// here, so it trusts the caller's address for lockouts and answers with this domain in its URLs.
//
// It also serves the web pages (R46). Supabase won't serve HTML from its own domain, so on the three sign-in routes the
// Worker asks the function for JSON and renders the page here. A browser asking for / gets the "connect your apps" page.
//
// Emailed sign-in links open here too (/auth/v1/verify). Opening one only shows a page. Its button is what spends the link.
import { homePage, statePage } from "./pages.js";
import { MOVED, siteFile, sitePage } from "./site.js";

const ORIGIN = "https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory";
const AUTH_ORIGIN = "https://wlhlncmgjqyidosunugv.supabase.co";
const AUTH_VERIFY = `${AUTH_ORIGIN}/auth/v1/verify`;
const SIGN_IN = new Set(["/oauth/consent", "/oauth/provider", "/oauth/wait", "/oauth/approve"]);
// The workspace's sign-in calls, passed to Supabase Auth. /auth/v1/authorize starts a Google or GitHub sign-in (a 302 to
// the provider) and /auth/v1/settings says which providers are on, both GET only.
const SITE_AUTH = new Set(["/auth/v1/otp", "/auth/v1/verify", "/auth/v1/token", "/auth/v1/user", "/auth/v1/logout", "/auth/v1/authorize", "/auth/v1/settings"]);
const SITE_AUTH_METHODS = {
  "/auth/v1/authorize": ["GET"],
  "/auth/v1/settings": ["GET"],
  "/auth/v1/user": ["GET"],
  "/auth/v1/otp": ["POST"],
  "/auth/v1/token": ["POST"],
  "/auth/v1/logout": ["POST"],
  "/auth/v1/verify": ["GET", "POST"],
};
const BLOCKED_COUNTRIES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO", "GB", "CH", "XX", "T1",
]);
function isBlockedRegion(cf) {
  const country = typeof cf?.country === "string" ? cf.country.trim().toUpperCase() : "";
  if (!country) return false;
  if (BLOCKED_COUNTRIES.has(country)) return true;
  const region = typeof cf?.regionCode === "string" ? cf.regionCode.trim().toUpperCase() : "";
  return region === "CA-QC" || (country === "CA" && region === "QC");
}
const MAX_OTP_BODY = 4096;
const ID = /^[A-Za-z0-9_-]{8,100}$/;
let cachedAnonKey = "";
let seats = { at: 0, says: "" };

async function getAnonKey(env) {
  if (env?.SUPABASE_ANON_KEY) return env.SUPABASE_ANON_KEY;
  if (cachedAnonKey) return cachedAnonKey;
  try {
    const r = await fetch(`${ORIGIN}/install/config`, { headers: { "x-memory-proxy": env.PROXY_SECRET } });
    if (r.ok) {
      const cfg = await r.json();
      if (typeof cfg?.key === "string" && cfg.key) cachedAnonKey = cfg.key;
    }
  } catch { /* fall back to empty key if config lookup fails */ }
  return cachedAnonKey;
}

/** GET /seats: whether free accounts are "open", "full" or "closed" (sign-up is off), and never a count. The function is asked
 * once a minute at most. When it can't say, neither does this. */
async function seatsOpen(env) {
  if (Date.now() - seats.at > 60_000) {
    seats = { at: Date.now(), says: "" };
    try {
      const r = await fetch(`${ORIGIN}/seats`, { headers: { "x-memory-proxy": env.PROXY_SECRET }, signal: AbortSignal.timeout(5000) });
      const says = r.ok ? (await r.json())?.seats : "";
      if (["open", "full", "closed"].includes(says)) seats.says = says;
    } catch { /* not available */ }
  }
  if (!seats.says) return Response.json({ error: "Not available right now." }, { status: 503, headers: { "cache-control": "no-store" } });
  return Response.json({ seats: seats.says }, { headers: { "cache-control": "public, max-age=60" } });
}

/** This request's headers as the function should see them, from this Worker and about this caller. */
function vouched(req, env, extra = {}) {
  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.set("x-memory-proxy", env.PROXY_SECRET);
  headers.delete("x-memory-client");
  // Which host the caller used (R53). Only this Worker sets it.
  headers.delete("x-memory-host");
  const ip = req.headers.get("cf-connecting-ip");
  if (ip) headers.set("x-memory-client", ip);
  // Where Cloudflare saw the caller, for the blocked-country checks (R38). A client's own cf-ipcountry or cf-region-code
  // never passes: both come from request.cf or not at all.
  headers.delete("cf-ipcountry");
  headers.delete("cf-region-code");
  if (req.cf?.country) headers.set("cf-ipcountry", req.cf.country);
  if (req.cf?.regionCode) headers.set("cf-region-code", req.cf.regionCode);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return headers;
}

/** read: the body, when the caller has read it already. */
async function pass(req, url, env, extra = {}, read = undefined) {
  const headers = vouched(req, env, extra);
  if (read !== undefined) headers.delete("content-length");
  const hasBody = !["GET", "HEAD"].includes(req.method);
  let res;
  try {
    res = await fetch(ORIGIN + (url.pathname === "/" ? "" : url.pathname) + url.search, {
      method: req.method, headers, body: hasBody ? read ?? req.body : undefined, redirect: "manual",
    });
  } catch (e) {
    return failed(url, `Clyde's server couldn't be reached (${e?.message ?? e}). Try again in a minute.`);
  }
  // R53: a 5xx that isn't the function's own JSON (a gateway's bare "Internal Server Error", a boot failure) becomes one
  // that says what happened.
  if (res.status >= 500 && !(res.headers.get("content-type") ?? "").startsWith("application/json")) {
    return failed(url, `Clyde's server failed with status ${res.status} before it could answer. Try again in a minute.`);
  }
  return res;
}

/** A 502 with a message: JSON-RPC on /mcp, so an MCP client shows it, and {error} elsewhere, which a sign-in route
 * renders as its error page. */
function failed(url, message) {
  const body = url.pathname.startsWith("/mcp") ? { jsonrpc: "2.0", id: null, error: { code: -32603, message } }
    : { state: "error", error: message, message };
  return Response.json(body, { status: 502, headers: { "cache-control": "no-store" } });
}

// heyclyde.me hands these to the function (R53, R58): the MCP endpoint listings use, its discovery file and Google's
// verification file, and since R78 the one-command installer and its files (`curl -fsSL https://heyclyde.me/install | sh`).
// Every other path there is the site.
const SITE_API = (path) => path === "/mcp" || path === "/mcp/" || path === "/install" || path.startsWith("/install/files/") ||
  path === "/invite/signup" || path === "/invite/info" || path === "/me" || path.startsWith("/me/") || path === "/bots/token" || path === "/bots/tokens" || path === "/billing/checkout" ||
  path.startsWith("/.well-known/oauth-protected-resource") ||
  path === "/.well-known/google-connected-apps" || path === "/.well-known/openai-apps-challenge";

function nonce() {
  const b = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...b)).replace(/[+/=]/g, "");
}

// Cloudflare Turnstile's origin (R54): its script and its challenge frame, on a sign-in page that asks it and no other.
const TURNSTILE = "https://challenges.cloudflare.com";

// Clyde's own two hosts. An emailed link's button posts to one and the sign-in may land on the other, and a browser holds
// that redirect to the page's form-action.
const OWN_HOSTS = "https://memory.heyclyde.me https://heyclyde.me";

/** Headers for an HTML reply, locked down: scripts and styles only from this response, nothing framed, no referrer. A
 * page that asks Turnstile also loads its script and frame from TURNSTILE. Forms post to this host, or to forms. */
function locked(n, headers = {}, turnstile = false, forms = "'self'") {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${n}'${turnstile ? ` ${TURNSTILE}` : ""}; style-src 'nonce-${n}'; ` +
      `img-src 'self' data:; font-src 'self'; ${turnstile ? `frame-src ${TURNSTILE}; ` : ""}` +
      `connect-src 'self'; base-uri 'none'; form-action ${forms}; frame-ancestors 'none'`,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...headers,
    // no-transform keeps Cloudflare from rewriting the page, such as injecting its analytics beacon from another origin.
    "cache-control": `${headers["cache-control"] ? `${headers["cache-control"]}, ` : ""}no-transform`,
  };
}

function html(render, status = 200, headers = {}, turnstile = false, forms = undefined) {
  const n = nonce();
  return new Response(render(n), { status, headers: locked(n, headers, turnstile, forms) });
}

const linkPage = (data, status = 200) =>
  html((n) => statePage(data, n), status, { "cache-control": "no-store" }, false, `'self' ${OWN_HOSTS}`);

const LINK_TOKEN = /^[A-Za-z0-9_.-]{6,300}$/, LINK_TYPE = /^[a-z_]{1,20}$/, CLAIM = /^[A-Za-z0-9_-]{20,100}$/;
// The function's two landing addresses, on this host and on Supabase's own, as Auth's redirect list has them
// (supabase/config.toml). Both are the same server, so a link always lands on this host.
const LANDINGS = new Set(["https://memory.heyclyde.me", ORIGIN]);

/** Where an emailed link leads: an install, an app or the site, with the address rebuilt from only what that landing takes.
 * Null for anywhere that isn't Clyde's. With no redirect_to, Supabase Auth uses its site URL. */
function landingOf(raw) {
  if (!raw) return { kind: "site", to: "" };
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  if (u.hostname === "heyclyde.me") return { kind: "site", to: u.href };
  if (u.href === "https://memory.heyclyde.me/") return { kind: "site", to: u.href };
  const at = /^(.*)\/(install|oauth)\/approve$/.exec(u.origin + u.pathname);
  if (!at || !LANDINGS.has(at[1])) return null;
  if (at[2] === "install") {
    const claim = u.searchParams.get("claim") ?? "";
    return CLAIM.test(claim) ? { kind: "install", claim, to: `https://memory.heyclyde.me/install/approve?claim=${claim}` } : null;
  }
  const id = u.searchParams.get("authorization_id") ?? "";
  return ID.test(id) ? { kind: "app", to: `https://memory.heyclyde.me/oauth/approve?authorization_id=${id}` } : null;
}

/** Asks the function about an install's code, as {status, data, cookies}. It answers with a page's state. */
async function installSays(req, env, path, body) {
  const headers = vouched(req, env, { accept: "application/json" });
  for (const h of ["content-type", "content-length", "cookie"]) headers.delete(h);
  if (body) headers.set("content-type", "application/json");
  try {
    const r = await fetch(ORIGIN + path, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
    const data = await r.json();
    // Only the function's own answers have a state. A function from before codes answers
    // 404, and can't connect a computer from this page. Either way the link stays unspent.
    if (typeof data?.state === "string") return { status: r.status, data, cookies: r.headers.getSetCookie?.() ?? [] };
    if (r.status === 404) return { status: 503, data: { state: "install_updating" }, cookies: [] };
  } catch { /* the same as an answer that isn't one */ }
  return { status: 503, data: { state: "link_busy" }, cookies: [] };
}

/** /auth/v1/verify, where every sign-in email leads. GET shows a page and spends nothing, so a mail scanner or a preview can
 * open the link. The page's button posts back here, and only that takes the link to Supabase Auth. An install's page also asks
 * for the code its terminal shows, which the function checks first. */
async function emailedLink(req, url, env) {
  const post = req.method === "POST";
  let given = url.searchParams;
  if (post) {
    const raw = await req.text().catch(() => "");
    if (raw.length > MAX_OTP_BODY) return Response.json({ error: "Request body too large." }, { status: 413, headers: { "cache-control": "no-store" } });
    given = new URLSearchParams(raw);
  }
  const token = given.get("token") ?? "", type = given.get("type") ?? "", landing = landingOf(given.get("redirect_to") ?? "");
  const blocked = isBlockedRegion(req.cf);
  // An install's page still opens in a blocked country, so that pressing its button can tell the terminal.
  if (blocked && landing?.kind !== "install") {
    return linkPage({ state: "blocked", message: "Clyde isn't available in this region." }, 451);
  }
  if (!landing || !LINK_TOKEN.test(token) || !LINK_TYPE.test(type)) return linkPage({ state: "link_bad" }, 400);
  const link = { token, type, redirect_to: landing.to };
  if (landing.kind !== "site" && url.hostname !== "memory.heyclyde.me") {
    // Its sign-in lands on memory.heyclyde.me and needs that host's cookies, so its page is there too.
    return new Response(null, { status: 303, headers: { location: `https://memory.heyclyde.me/auth/v1/verify?${new URLSearchParams(link)}`, "cache-control": "no-store" } });
  }
  const page = (data, status) => linkPage({ ...data, link, kind: landing.kind }, status);
  let cookies = [];
  if (landing.kind === "install") {
    const claim = landing.claim, typed = (given.get("code") ?? "").slice(0, 40);
    const says = !post ? await installSays(req, env, `/install/pending?claim=${claim}`)
      : await installSays(req, env, "/install/confirm", blocked ? { claim, failed: "blocked" } : { claim, code: typed });
    if (blocked && post) return page({ state: "blocked", message: "Clyde isn't available in this region." }, 451);
    if (!post || says.data.state !== "install_ready") return page({ ...says.data, typed: post ? typed : "" }, says.status);
    cookies = says.cookies;
  } else if (!post) {
    return page({ state: "link_open" }, 200);
  }
  const headers = new Headers(req.headers);
  for (const h of ["host", "x-memory-proxy", "content-type", "content-length", "cookie"]) headers.delete(h);
  let res;
  try {
    res = await fetch(`${AUTH_VERIFY}?${new URLSearchParams(landing.to ? link : { token, type })}`, { method: "GET", headers, redirect: "manual" });
  } catch { /* the same as an outage */ }
  if (!res || res.status === 429 || res.status >= 500) return page({ state: "link_busy", typed: given.get("code") ?? "" }, 503);
  let to = null;
  try { to = new URL(res.headers.get("location") ?? ""); } catch { /* no redirect */ }
  const failed = !to || to.protocol !== "https:" || !["heyclyde.me", "memory.heyclyde.me"].includes(to.hostname) ||
    to.searchParams.has("error") || new URLSearchParams(to.hash.slice(1)).has("error");
  if (failed) {
    if (landing.kind === "install") await installSays(req, env, "/install/confirm", { claim: landing.claim, failed: "expired" });
    return page({ state: "link_dead" }, 410);
  }
  const out = new Response(null, { status: 303, headers: { location: to.href, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  for (const c of cookies) out.headers.append("set-cookie", c);
  return out;
}

async function signIn(req, url, env) {
  const res = await pass(req, url, env, { accept: "application/json" });
  // Terminate POST /oauth/approve -> /oauth/wait on a same-origin 200 so CSP form-action 'self' never blocks the next cross-origin 302.
  if (req.method === "POST" && url.pathname === "/oauth/approve" && res.status === 303) {
    const loc = res.headers.get("location") ?? "";
    const waitMatch = /^\/oauth\/wait\?authorization_id=([A-Za-z0-9_-]{8,100})$/.exec(loc);
    if (waitMatch) {
      const page = html(
        (n) => statePage({ state: "waiting" }, n, waitMatch[1]).replace(
          "</body>",
          `<script nonce="${n}">location.replace(${JSON.stringify(loc)});</script></body>`,
        ),
        200,
        { "cache-control": "no-store", refresh: `0; url=${loc}` },
      );
      for (const c of res.headers.getSetCookie?.() ?? []) page.headers.append("set-cookie", c);
      return page;
    }
  }
  if (!(res.headers.get("content-type") ?? "").startsWith("application/json")) return res;
  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return new Response(raw, res);
  }
  const id = url.searchParams.get("authorization_id") ?? "";
  const advances = (data.state === "check_email" || data.state === "waiting") && ID.test(id);
  const headers = { "cache-control": "no-store" };
  if (advances) headers.refresh = `3; url=/oauth/wait?authorization_id=${encodeURIComponent(id)}`;
  const asks = data.state === "ask_email" && typeof data.turnstile_site_key === "string" && /^[\w-]{1,100}$/.test(data.turnstile_site_key);
  const page = html((n) => statePage(asks ? data : { ...data, turnstile_site_key: undefined }, n, ID.test(id) ? id : ""), res.status, headers, asks);
  // The function clears its provider sign-in cookie on these pages too, so its Set-Cookie rides along.
  for (const c of res.headers.getSetCookie?.() ?? []) page.headers.append("set-cookie", c);
  return page;
}

/** /install/approve in a browser, where a spent install link lands: the function's answer as a page. */
async function installLanding(req, url, env) {
  const res = await pass(req, url, env, { accept: "application/json" });
  const data = await res.json().catch(() => ({ state: "error" }));
  return linkPage(data, res.status);
}

/** A browser asking for a page: it accepts HTML and sends no token. */
const wantsPage = (req) => !req.headers.has("authorization") && (req.headers.get("accept") ?? "").includes("text/html");

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // heyclyde.me is Clyde's public home (R69); www goes there. Only SITE_API's paths reach the function from either.
    if (url.hostname === "www.heyclyde.me") return Response.redirect(`https://heyclyde.me${url.pathname}${url.search}`, 301);
    // robots.txt on both hosts and heyclyde.me's sitemap (R72). They never reach the function.
    const file = (req.method === "GET" || req.method === "HEAD") && siteFile(url.hostname, url.pathname);
    if (file) return new Response(file.body, { headers: { "content-type": file.type, "cache-control": "public, max-age=3600", ...file.headers } });
    // The owner's Access and Cleanup pages have the other pages' kind of address, and /me/access and /me/cleanup, where their data is, lead a
    // browser to them.
    const owners = url.hostname === "heyclyde.me" && /^\/me(\/(?:access|cleanup))\/?$/.exec(url.pathname);
    if (owners && req.method === "GET" && wantsPage(req)) {
      return new Response(null, { status: 302, headers: { location: owners[1], "cache-control": "no-store" } });
    }
    if (url.hostname === "heyclyde.me" && SITE_API(url.pathname)) return pass(req, url, env, { "x-memory-host": "heyclyde.me" });
    // R76 (#81): sign-in email links live on Clyde's host. A POST with JSON goes on to Supabase Auth below.
    const verify = url.pathname === "/auth/v1/verify" && (url.hostname === "heyclyde.me" || url.hostname === "memory.heyclyde.me");
    if (verify && (req.method === "GET" || (req.method === "POST" && (req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")))) {
      return emailedLink(req, url, env);
    }
    if (url.hostname === "heyclyde.me" && SITE_AUTH.has(url.pathname)) {
      const allowed = SITE_AUTH_METHODS[url.pathname] ?? ["GET"];
      if (!allowed.includes(req.method)) return new Response("Method not allowed", { status: 405, headers: { allow: allowed.join(", ") } });
      // Someone signed in already may keep their session, so they can export or delete what's theirs from anywhere.
      const renews = url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token";
      if ((url.pathname === "/auth/v1/otp" || url.pathname === "/auth/v1/authorize" || url.pathname === "/auth/v1/token" || url.pathname === "/auth/v1/verify") && !renews && isBlockedRegion(req.cf)) {
        return Response.json({ error: "Clyde isn't available in this region." }, { status: 451, headers: { "cache-control": "no-store" } });
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("x-memory-proxy");
      if (!headers.get("apikey")) {
        const key = await getAnonKey(env);
        if (key) headers.set("apikey", key);
      }
      const hasBody = !["GET", "HEAD"].includes(req.method);
      let body = hasBody ? req.body : undefined;
      // Close auth proxy signup bypass: rebuild an allowlisted object so duplicate case-variant keys cannot override create_user.
      if (url.pathname === "/auth/v1/otp") {
        let rawBody;
        try {
          rawBody = await req.text();
        } catch {
          return Response.json({ error: "Invalid request body." }, { status: 400, headers: { "cache-control": "no-store" } });
        }
        if (rawBody.length > MAX_OTP_BODY) {
          return Response.json({ error: "Request body too large." }, { status: 413, headers: { "cache-control": "no-store" } });
        }
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          return Response.json({ error: "Invalid JSON body." }, { status: 400, headers: { "cache-control": "no-store" } });
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return Response.json({ error: "Body must be a JSON object." }, { status: 400, headers: { "cache-control": "no-store" } });
        }
        const email = typeof parsed.email === "string" ? parsed.email.trim() : "";
        if (!email) {
          return Response.json({ error: "Email is required." }, { status: 400, headers: { "cache-control": "no-store" } });
        }
        const redirectTo = typeof parsed.email_redirect_to === "string" ? parsed.email_redirect_to.trim() : "";
        body = JSON.stringify({
          email,
          ...(redirectTo ? { email_redirect_to: redirectTo } : {}),
          create_user: false,
          // An installer's own half of its sign-in.
          ...(typeof parsed.code_challenge === "string" ? { code_challenge: parsed.code_challenge, code_challenge_method: "s256" } : {}),
        });
        headers.set("content-type", "application/json");
        headers.delete("content-length");
        // The function sends it, counted with every other door's sign-in emails. One from before that route answers 401, and
        // then this asks Supabase Auth itself, for people who have an account.
        const res = await pass(req, url, env, { "x-memory-host": "heyclyde.me" }, body);
        if (res.status !== 401) return res;
      }
      // A Google or GitHub sign-in, or an install's: the function trades the code and notes who came through Clyde's sign-up.
      if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "pkce") {
        body = await req.text().catch(() => "");
        if (body.length > MAX_OTP_BODY) {
          return Response.json({ error: "Request body too large." }, { status: 413, headers: { "cache-control": "no-store" } });
        }
        headers.delete("content-length");
        const res = await pass(req, url, env, { "x-memory-host": "heyclyde.me" }, body);
        if (res.status !== 401) return res;
      }
      try {
        return await fetch(AUTH_ORIGIN + url.pathname + url.search, {
          method: req.method,
          headers,
          body,
          redirect: "manual",
        });
      } catch (e) {
        return failed(url, `Clyde's sign-in server couldn't be reached (${e?.message ?? e}). Try again in a minute.`);
      }
    }
    if (url.hostname === "heyclyde.me") {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      if (url.pathname === "/seats") return seatsOpen(env);
      if (MOVED[url.pathname]) return Response.redirect(`https://heyclyde.me${MOVED[url.pathname]}`, 301);
      const n = nonce();
      const page = sitePage(url.pathname, n);
      return new Response(page.html, { status: page.status, headers: locked(n, { "cache-control": page.cacheControl ?? "public, max-age=300" }, page.turnstile === true) });
    }
    const read = req.method === "GET" || req.method === "HEAD";
    if (verify) return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
    if (read && url.pathname === "/" && wantsPage(req)) {
      return html(homePage, 200, { "cache-control": "public, max-age=300" });
    }
    if (read && SIGN_IN.has(url.pathname)) return signIn(req, url, env);
    if (req.method === "GET" && url.pathname === "/install/approve" && wantsPage(req)) return installLanding(req, url, env);
    // With open sign-up (R38), the consent page's email form and /oauth/approve's Allow form post back here.
    if (req.method === "POST" && (url.pathname === "/oauth/consent" || url.pathname === "/oauth/approve")) return signIn(req, url, env);
    // Polar sends the buyer here after checkout (R38). The page says only what the function's text does.
    if (read && url.pathname === "/billing/thanks" && wantsPage(req)) return html((n) => statePage({ state: "subscribed" }, n));
    return pass(req, url, env);
  },
};
