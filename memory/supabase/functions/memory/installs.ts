// A new computer's sign-in while it's under way. The installer picks a claim id and names its computer, and gets back a code
// that only its terminal shows. The page behind the emailed link asks for that code before the link is spent, and the
// sign-in it leads to is kept for this claim only when it lands in the browser that typed it. The Worker draws the pages.
//
// The server makes the code, after the installer has named its computer, so a computer's name can't carry it to the page.
import { viaProxy } from "./auth.ts";
import { codeFor, codeHash, hashOf, looksLikeCode, MAX_TRIES, randomToken, same, wrongCode } from "./codes.ts";
import { sql } from "./db.ts";

export const CLAIM = /^[A-Za-z0-9_-]{20,100}$/;
const FRESH = "15 minutes";
// A code typed in the last seconds still has its sign-in to land.
const LANDING = "17 minutes";
const AGAIN = "Run the install command again.";
/** Why an install ended, for its terminal and its page. */
const OVER: Record<string, string> = {
  code: `That sign-in ended after ${MAX_TRIES} wrong codes. ${AGAIN}`,
  expired: `That sign-in link expired or was already used. ${AGAIN}`,
  blocked: `That sign-in link was opened from a country where Clyde isn't available, so it ended. ${AGAIN}`,
  gone: `That install isn't waiting for a sign-in any more. ${AGAIN}`,
};
const cookieName = (claim: string) => `__Host-clyde_install_${claim}`;

const reply = (state: string, message: string, status = 200, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  Response.json({ state, message, ...extra }, { status, headers: { ...headers, "cache-control": "no-store" } });

/** A computer's own name for itself: anyone's text, so one short line with nothing invisible in it, and never something the
 * page's reader could take for the code it asks for. */
function named(computer: unknown) {
  const name = [...String(computer ?? "").normalize("NFKC").replace(/[\p{C}\p{Z}]+/gu, " ").trim()].slice(0, 60).join("");
  return looksLikeCode(name) ? "A computer whose name looks like a code" : name || "A computer with no name";
}

/** Starts an install's sign-in and returns its code, or null when that claim was used before. */
export async function begin(claim: string, computer: unknown): Promise<string | null> {
  const code = await codeFor(randomToken());
  const [row] = await sql`insert into memory.install_claim (id, code_hash, computer) values (${claim}, ${await codeHash(claim, code)}, ${named(computer)})
    on conflict (id) do nothing returning id`;
  return row ? code : null;
}

/** Whether this install asked for a code and has no sign-in yet. */
export const waiting = async (claim: string) => !((await open(claim)) instanceof Response);

type Claim = { computer: string; failed: string | null; done: boolean; fresh: boolean };

/** A claim that asked for a code, or why there's nothing to type one for. */
async function open(claim: string): Promise<Claim | Response> {
  const [row] = CLAIM.test(claim)
    ? await sql`select computer, failed, auth_code is not null as done, created_at > now() - ${FRESH}::interval as fresh
        from memory.install_claim where id = ${claim} and code_hash is not null`
    : [];
  if (row && !row.failed && !row.done && row.fresh) return row as Claim;
  return reply("install_over", OVER[row?.failed ?? (row && !row.done ? "expired" : "gone")] ?? OVER.gone, 410);
}

/** GET /install/pending: what the link's page needs to ask for the code. It changes nothing. */
export async function pending(claim: string): Promise<Response> {
  const row = await open(claim);
  return row instanceof Response ? row : reply("install_code", "type the code your terminal shows.", 200, { computer: row.computer });
}

/** POST /install/confirm, from the Worker before it spends the link: the code someone typed. The right one gives that browser
 * a cookie, and only a sign-in landing with it counts. With failed, the Worker says why the link led nowhere. */
export async function confirm(req: Request, body: Record<string, unknown>): Promise<Response> {
  if (!(await viaProxy(req))) return reply("error", "open the link in your email instead.", 403);
  const claim = String(body.claim ?? ""), typed = String(body.code ?? "");
  const row = await open(claim);
  if (row instanceof Response) return row;
  const failed = String(body.failed ?? "");
  if (failed === "blocked" || failed === "expired") {
    await sql`update memory.install_claim set failed = ${failed} where id = ${claim} and failed is null and auth_code is null`;
    return reply("install_over", OVER[failed], 410);
  }
  if (!/[0-9A-Za-z]/.test(typed)) {
    return reply("install_code", "type the code your terminal shows.", 400, { computer: row.computer, error: "Type the code your terminal shows." });
  }
  // The try is counted before it's checked, so tries sent together can't outrun the limit.
  const [tried] = await sql`update memory.install_claim set tries = tries + 1
    where id = ${claim} and failed is null and auth_code is null and tries < ${MAX_TRIES} returning code_hash, tries`;
  if (!tried) return reply("install_over", OVER.code, 410);
  if (!same(await codeHash(claim, typed), tried.code_hash)) {
    if (tried.tries >= MAX_TRIES) {
      await sql`update memory.install_claim set failed = 'code' where id = ${claim} and auth_code is null`;
      return reply("install_over", OVER.code, 410);
    }
    return reply("install_code", "that isn't the code.", 403, { computer: row.computer, error: wrongCode(tried.tries) });
  }
  const proof = randomToken();
  await sql`update memory.install_claim set tries = greatest(tries - 1, 0), proof_hash = ${await hashOf(proof)} where id = ${claim}`;
  return reply("install_ready", "that's the code.", 200, {}, {
    "set-cookie": `${cookieName(claim)}=${proof}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
  });
}

/** GET /install/approve, where the spent link lands with its sign-in. */
export async function approve(req: Request, url: URL, json: boolean): Promise<Response> {
  const claim = url.searchParams.get("claim") ?? "", code = url.searchParams.get("code") ?? "";
  const answer = (state: string, message: string, status: number) =>
    json ? reply(state, message, status) : new Response(`memory: ${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
  if (!CLAIM.test(claim) || !code) return answer("install_over", `that sign-in link didn't work. ${AGAIN}`, 400);
  const jar = (req.headers.get("cookie") ?? "").split(/;\s*/), name = `${cookieName(claim)}=`;
  const proof = jar.find((c) => c.startsWith(name))?.slice(name.length) ?? "";
  if (!proof) return answer("install_over", `nobody typed this install's code in this browser, so it wasn't connected. ${AGAIN}`, 403);
  const [row] = await sql`update memory.install_claim set auth_code = ${code}, created_at = now()
    where id = ${claim} and proof_hash = ${await hashOf(proof)} and auth_code is null and failed is null
      and created_at > now() - ${LANDING}::interval returning id`;
  if (!row) {
    // Reloaded after the terminal collected it, or a moment before: it's done, not failed.
    const [left] = await sql`select auth_code is not null as done from memory.install_claim where id = ${claim}`;
    if (left && !left.done) return answer("install_over", OVER.gone, 410);
  }
  return answer("install_done", "signed in. Go back to your terminal, it finishes on its own.", 200);
}

/** GET /install/claim/<id>, which the installer polls: the sign-in once, 204 while there is none, and 410 with why once there
 * won't be one. */
export async function collect(claim: string): Promise<Response> {
  const [got] = await sql`delete from memory.install_claim where id = ${claim} and auth_code is not null
    returning auth_code, created_at > now() - ${FRESH}::interval as fresh`;
  const over = (error: string) => Response.json({ error }, { status: 410 });
  if (got) return got.fresh ? Response.json({ auth_code: got.auth_code }) : over("That sign-in expired. Run the installer again.");
  const [row] = await sql`select failed, created_at > now() - ${LANDING}::interval as fresh from memory.install_claim where id = ${claim}`;
  if (row?.failed) return over(OVER[row.failed] ?? OVER.gone);
  if (row && !row.fresh) return over("No click within 15 minutes. Run the install command again.");
  return new Response(null, { status: 204 });
}
