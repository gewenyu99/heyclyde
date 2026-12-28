// memory.heyclyde.me: memory's own address. It passes every request through to the Supabase function, so connectors and
// installs keep one URL however memory is hosted later. The shared secret tells the function the request came through
// here, so it trusts the caller's address for lockouts and answers with this domain in its URLs.
//
// It also serves the web pages (R46). Supabase won't serve HTML from its own domain, so on the three sign-in routes the
// Worker asks the function for JSON and renders the page here. A browser asking for / gets the "connect your apps" page.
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

async function pass(req, url, env, extra = {}) {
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
  const hasBody = !["GET", "HEAD"].includes(req.method);
  let res;
  try {
    res = await fetch(ORIGIN + (url.pathname === "/" ? "" : url.pathname) + url.search, {
      method: req.method, headers, body: hasBody ? req.body : undefined, redirect: "manual",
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
  path === "/invite/signup" || path === "/invite/info" || path === "/me" || path.startsWith("/me/") || path === "/billing/checkout" ||
  path.startsWith("/.well-known/oauth-protected-resource") ||
  path === "/.well-known/google-connected-apps" || path === "/.well-known/openai-apps-challenge";

function nonce() {
  const b = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...b)).replace(/[+/=]/g, "");
}

// Cloudflare Turnstile's origin (R54): its script and its challenge frame, on a sign-in page that asks it and no other.
const TURNSTILE = "https://challenges.cloudflare.com";

/** Headers for an HTML reply, locked down: scripts and styles only from this response, nothing framed, no referrer. A
 * page that asks Turnstile also loads its script and frame from TURNSTILE. */
function locked(n, headers = {}, turnstile = false) {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${n}'${turnstile ? ` ${TURNSTILE}` : ""}; style-src 'nonce-${n}'; ` +
      `img-src 'self' data:; font-src 'self'; ${turnstile ? `frame-src ${TURNSTILE}; ` : ""}` +
      "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...headers,
    // no-transform keeps Cloudflare from rewriting the page, such as injecting its analytics beacon from another origin.
    "cache-control": `${headers["cache-control"] ? `${headers["cache-control"]}, ` : ""}no-transform`,
  };
}

function html(render, status = 200, headers = {}, turnstile = false) {
  const n = nonce();
  return new Response(render(n), { status, headers: locked(n, headers, turnstile) });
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

/** A browser asking for a page: it accepts HTML and sends no token. */
const wantsPage = (req) => !req.headers.has("authorization") && (req.headers.get("accept") ?? "").includes("text/html");

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // heyclyde.me is Clyde's public home (R69); www goes there. Only SITE_API's paths reach the function from either.
    if (url.hostname === "www.heyclyde.me") return Response.redirect(`https://heyclyde.me${url.pathname}${url.search}`, 301);
    // robots.txt on both hosts and heyclyde.me's sitemap (R72). They never reach the function.
    const file = (req.method === "GET" || req.method === "HEAD") && siteFile(url.hostname, url.pathname);
    if (file) return new Response(file.body, { headers: { "content-type": file.type, "cache-control": "public, max-age=3600" } });
    // The owner's Access and Cleanup pages have the other pages' kind of address, and /me/access and /me/cleanup, where their data is, lead a
    // browser to them.
    const owners = url.hostname === "heyclyde.me" && /^\/me(\/(?:access|cleanup))\/?$/.exec(url.pathname);
    if (owners && req.method === "GET" && wantsPage(req)) {
      return new Response(null, { status: 302, headers: { location: owners[1], "cache-control": "no-store" } });
    }
    if (url.hostname === "heyclyde.me" && SITE_API(url.pathname)) return pass(req, url, env, { "x-memory-host": "heyclyde.me" });
    if (url.hostname === "heyclyde.me" && SITE_AUTH.has(url.pathname)) {
      const allowed = SITE_AUTH_METHODS[url.pathname] ?? ["GET"];
      if (!allowed.includes(req.method)) return new Response("Method not allowed", { status: 405, headers: { allow: allowed.join(", ") } });
      if ((url.pathname === "/auth/v1/otp" || url.pathname === "/auth/v1/authorize" || url.pathname === "/auth/v1/token" || url.pathname === "/auth/v1/verify") && isBlockedRegion(req.cf)) {
        return Response.json({ error: "Clyde isn't available in this region." }, { status: 451, headers: { "cache-control": "no-store" } });
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("x-memory-proxy");
      if (url.pathname === "/auth/v1/verify" && req.method === "GET") {
        try {
          return await fetch(AUTH_VERIFY + url.search, { method: "GET", headers, redirect: "manual" });
        } catch (e) {
          return failed(url, `Clyde's sign-in server couldn't be reached (${e?.message ?? e}). Try again in a minute.`);
        }
      }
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
        });
        headers.set("content-type", "application/json");
        headers.delete("content-length");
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
      if (MOVED[url.pathname]) return Response.redirect(`https://heyclyde.me${MOVED[url.pathname]}`, 301);
      const n = nonce();
      const page = sitePage(url.pathname, n);
      return new Response(page.html, { status: page.status, headers: locked(n, { "cache-control": page.cacheControl ?? "public, max-age=300" }, page.turnstile === true) });
    }
    const read = req.method === "GET" || req.method === "HEAD";
    // R76 (#81): sign-in email links live on Clyde's host; forward GET /auth/v1/verify to Supabase Auth unchanged.
    if (url.pathname === "/auth/v1/verify") {
      if (req.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
      if (isBlockedRegion(req.cf)) {
        return Response.json({ error: "Clyde isn't available in this region." }, { status: 451, headers: { "cache-control": "no-store" } });
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("x-memory-proxy");
      try {
        return await fetch(AUTH_VERIFY + url.search, { method: "GET", headers, redirect: "manual" });
      } catch (e) {
        return failed(url, `Clyde's sign-in server couldn't be reached (${e?.message ?? e}). Try again in a minute.`);
      }
    }
    if (read && url.pathname === "/" && wantsPage(req)) {
      return html(homePage, 200, { "cache-control": "public, max-age=300" });
    }
    if (read && SIGN_IN.has(url.pathname)) return signIn(req, url, env);
    // With open sign-up (R38), the consent page's email form and /oauth/approve's Allow form post back here.
    if (req.method === "POST" && (url.pathname === "/oauth/consent" || url.pathname === "/oauth/approve")) return signIn(req, url, env);
    // Polar sends the buyer here after checkout (R38). The page says only what the function's text does.
    if (read && url.pathname === "/billing/thanks" && wantsPage(req)) return html((n) => statePage({ state: "subscribed" }, n));
    return pass(req, url, env);
  },
};
