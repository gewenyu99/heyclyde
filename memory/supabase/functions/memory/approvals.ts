// The cards in a web chat for what waits on the person: requests for access, new groups, and what agents asked to forget or erase. A card
// can say no to one, and nothing else. A yes, and every other change, is given signed in: in Orca's Approvals tab or on the website, through
// the same functions (access-owner.ts, access-asks.ts, cleanup.ts).
//
// A button works only with a receipt the server signed for that one answer (card-receipt.ts), and a receipt goes out only in a tool
// result's _meta. Receipts are drawn and taken for one kind of caller alone:
//   - an app the person signed in to over OAuth, whose every callback is Claude's or ChatGPT's own, exactly (hostedCallback).
//   - in a chat of one of the two web apps, by the exact name it gave at initialize (WEB_CHATS), that said it draws cards and is sent with
//     its session id. The person hasn't blocked the app, which is looked at again in the answer's own transaction.
//   - on a server that has a signing key.
// Everyone else gets a card without buttons that says where to answer.
//
// Each use checks the signature, the owner, the app and the age, then takes the nonce and makes the change in one transaction. The change
// itself compares the version the person was shown, under its own locks, so what moved since is a 409 that changes nothing.
import * as asks from "./access-asks.ts";
import type { Credential } from "./access-answer.ts";
import * as owner from "./access-owner.ts";
import type { Principal } from "./auth.ts";
import * as cleanup from "./cleanup.ts";
import { agentNames } from "./agent-names.ts";
import { canSign, type Claims, type Kind, PERMANENT, readReceipt, RECEIPT_HOURS, signReceipt } from "./card-receipt.ts";
import { asTenant, root, type Row, sql } from "./db.ts";
import { hostedCallback } from "./oauth.ts";
import { type AgentScope, canReadEntry } from "./permissions.ts";
import { redactText } from "./redact.ts";
import { forgetGraph } from "./search.ts";

export const PAGES = { access: "https://heyclyde.me/access", cleanup: "https://heyclyde.me/cleanup" } as const;
export type CardName = keyof typeof PAGES;
/** The tools whose card may carry buttons, and which card each gets. */
export const CARD_FOR: Record<string, CardName> = { access_group: "access", amnestics: "cleanup", forget: "cleanup", redact: "cleanup" };

// ---------------------------------------------------------------- who may answer
/** The callbacks an app can sign in through: what Supabase Auth has registered for it, or, on a server whose Auth keeps no such table, the
 * ones the person approved. */
async function callbacksOf(client: string): Promise<string[]> {
  const [{ there }] = await root`select to_regclass('auth.oauth_clients') is not null as there`;
  if (!there) {
    return (await root`select distinct after->>'redirect_uri' as uri from memory.admin_audit
      where action = 'oauth_approve' and target = ${`client:${client}`} and after->>'redirect_uri' is not null`).map((r) => String(r.uri));
  }
  const [c] = await root`select to_jsonb(c)->'redirect_uris' as uris from auth.oauth_clients c where c.id::text = ${client}`;
  return (Array.isArray(c?.uris) ? c.uris.map(String) : String(c?.uris ?? "").split(/[\s,]+/)).filter(Boolean);
}
/** The names the two web chats give at initialize, whole and exact. */
export const WEB_CHATS: ReadonlySet<string> = new Set(["Anthropic/ClaudeAI", "openai-mcp"]);
/** The app a caller may answer through, as its credential's name, or null. `client` is the name its chat gave at initialize. Fails closed: an
 * app whose callbacks nobody knows is none. */
export async function appOf(who: Principal, tenant: string, client: string | null): Promise<string | null> {
  const app = who.device ?? "";
  if (!WEB_CHATS.has(client ?? "") || who.role !== "device" || !app.startsWith("oauth:") || !canSign()) return null;
  // A server that can't tell gives no buttons. The call this is about is done already, and its reply still has to go out.
  const uris = await callbacksOf(app.slice("oauth:".length)).catch((e) => (console.error("an app's callbacks couldn't be read, so it gets no approval buttons:", e), [] as string[]));
  if (!uris.length || !uris.every(hostedCallback)) return null;
  const shut = await asTenant(tenant, () => sql`select 1 from memory.principal_policy where principal = ${app} and quarantined_at is not null`);
  return shut.length ? null : app;
}

// ---------------------------------------------------------------- receipts
type Signer = { owner: string; app: string };
export type Action = { kind: Kind; approval_receipt: string };
async function button(s: Signer | null, kind: Kind, target: string, expected: string, until?: unknown): Promise<Action | null> {
  if (!s) return null;
  const longest = Date.now() + RECEIPT_HOURS * 3_600_000, ends = until ? new Date(until as string).getTime() : longest;
  const exp = Math.floor(Math.min(longest, ends) / 1000);
  return { kind, approval_receipt: await signReceipt({ owner_id: s.owner, app: s.app, kind, target_id: target, expected_hash: expected, exp, jti: crypto.randomUUID() }) };
}

export type Outcome = { ok: boolean; status: number; code: string; text: string };
const no = (status: number, code: string, text: string): Outcome => ({ ok: false, status, code, text });
/** Thrown inside a change's transaction, so the nonce it claimed stays unused when nothing was changed. */
class Used extends Error {}
class Blocked extends Error {}
/** The start of every change's transaction. Blocking an app takes the same lock (access-owner.ts), so either this change is done before the
 * block is, or it sees it. */
const claim = async (c: Claims) => {
  await owner.lockPrincipal(sql, c.app);
  const shut = await sql`select 1 from memory.principal_policy where owner_id = memory.owner_default() and principal = ${c.app} and quarantined_at is not null`;
  if (shut.length) throw new Blocked();
  const [mine] = await sql`insert into memory.card_approval_use (jti, kind, expires_at) values (${c.jti}, ${c.kind}, to_timestamp(${c.exp}))
    on conflict (owner_id, jti) do nothing returning 1`;
  if (!mine) throw new Used();
  await sql`delete from memory.card_approval_use where expires_at < now() - interval '1 hour'`;
};
const STALE = "Nothing was changed, because this was updated after the card was drawn. Here is the latest: check it, then decide.";
const epoch = (n: unknown) => `epoch:${Number(n)}`, versionOf = (n: unknown) => `version:${Number(n)}`;
const versionIn = (hash: string, name: string) => {
  const m = new RegExp(`^${name}:(\\d{1,15})$`).exec(hash);
  if (!m) throw new Error(`a ${name} receipt without its version`);
  return Number(m[1]);
};

/** Does what one button's receipt allows, or says why not. Whatever is refused changes nothing. */
export async function perform(tenant: string, app: string, args: Row): Promise<Outcome> {
  const c = await readReceipt(args.approval_receipt);
  // One answer for a receipt that is missing, malformed or forged, for another owner's and for another app's, so none tells which.
  if (!c || c.owner_id !== tenant || c.app !== app) return no(403, "bad_receipt", "This button isn't valid here. Nothing was changed.");
  if (c.exp * 1000 <= Date.now()) return no(410, "expired", "This button is too old to use. Nothing was changed. Here is the latest.");
  const extra = Object.keys(args).filter((k) => !["approval_receipt", "card", "permanent"].includes(k));
  if (extra.length) return no(400, "bad_input", "This button doesn't take that. Nothing was changed.");
  if (PERMANENT.includes(c.kind) && args.permanent !== true) return no(400, "needs_second_press", "This takes a second press. Nothing was changed.");
  try {
    return { ok: true, status: 200, code: "done", text: await run(tenant, c) };
  } catch (e) {
    if (e instanceof Blocked) return no(403, "blocked", "The person blocked this app. Nothing was changed.");
    if (e instanceof Used) return no(409, "used", "This button was used already. Here is what is there now.");
    if (e instanceof owner.Answer) {
      return e.more.code === "stale_epoch" || e.more.code === "policy_conflict" || e.more.code === "human_group_protected" ? no(409, "stale", STALE)
        : e.status === 404 ? no(404, "gone", "That is gone. This is what is there now.") : no(e.status, "refused", `${e.message} Nothing was changed.`);
    }
    const said = cleanup.answerOf(e);
    if (!said) throw e;
    if (/^stale_job_state/.test(said.error)) return no(409, "stale", STALE);
    return said.status === 404 ? no(404, "gone", "That is gone. This is what is there now.")
      : no(said.status, "refused", `Nothing was changed. ${said.error.replace(/^[a-z]+(_[a-z]+)+: /, "").replace(/^./, (x) => x.toUpperCase())}`);
  }
}

async function run(tenant: string, c: Claims): Promise<string> {
  const by = { actor: "card", app: c.app, claim: () => claim(c) };
  const people = async () => await owner.principals(tenant) as unknown as Credential[];
  switch (c.kind) {
    case "access_request_reject":
      await asTenant(tenant, async () => {
        await claim(c);
        await asks.answerRequest(sql, c.target_id, "reject", { expected_version: versionIn(c.expected_hash, "version") }, people, by, "card");
      });
      return "Said no. The notes stay locked.";
    case "access_join_reject":
      await asTenant(tenant, async () => {
        await claim(c);
        await asks.answerJoin(sql, c.target_id, "reject", { expected_version: versionIn(c.expected_hash, "version") }, people, by);
      });
      return "Said no. The group stays as it is.";
    case "access_group_reject": {
      const name = await asTenant(tenant, async () => {
        await claim(c);
        // Only a proposal. One the person confirmed is theirs to change on the website.
        const [g] = await sql`select decided_by from memory.access_group where owner_id = memory.owner_default() and id::text = ${c.target_id} for update`;
        if (g?.decided_by === "human") throw new owner.Answer(409, STALE, { code: "human_group_protected" });
        return String(((await owner.answer(sql, "delete", c.target_id, { expected_epoch: versionIn(c.expected_hash, "epoch") }, by)).group as Row).name);
      });
      forgetGraph(tenant);
      return `Rejected ${name}.`;
    }
    case "forget_cancel":
    case "redact_cancel":
      await cleanup.cancel(tenant, c.target_id, by, c.expected_hash);
      return "Rejected. Nothing was changed.";
  }
}

// ---------------------------------------------------------------- what a card shows
/** What the card builders need to know of the caller. `app` is null for one that may not answer: its card has no button and no more than the
 * tool's own text. */
export type Viewer = { owner: string; app: string | null; scope: AgentScope; badge: unknown; /** What this very call asked for, in the agent's own words. */ asked?: Asked | null };
export type Asked = { title: string; text: string | null; why: string | null };
const SELECTOR = /^(principal|device|role):/;
const iso = (d: unknown) => d instanceof Date ? d.toISOString() : d ? String(d) : null;
const MAX_ROWS = 40, MAX_OPENED = 5;

type Person = Awaited<ReturnType<typeof owner.principals>>[number] & Row;
/** An app chooses its own name, so one that shares it with another connected app has the start of its id beside it. */
const nameOf = (p: Person, people: Person[]) => p.kind === "app" && p.name === p.principal.slice("oauth:".length) ? "an app with no name" : p.kind === "app" && people.some((x) => x !== p && !x.revoked && x.name === p.name)
  ? `${p.name} (${p.principal.slice("oauth:".length, "oauth:".length + 8)})` : String(p.name);
const placeOf = (people: Person[], principal: string) => {
  const p = people.find((x) => x.principal === principal);
  return p ? nameOf(p, people) : principal.startsWith("oauth:") ? "an app that isn't connected" : principal;
};
/** What a selector names, in words, and whether it lets nobody in now. */
function describe(people: Person[], selector: string) {
  const i = selector.indexOf(":"), kind = selector.slice(0, i), value = selector.slice(i + 1);
  if (kind === "role") {
    const n = people.filter((p) => !p.revoked && p.role_tags.includes(value)).length;
    return { id: selector, text: `Everything tagged ${value}`, note: n ? `${n} now` : "nothing has this tag", off: !n };
  }
  if (kind === "device" || kind === "principal") {
    const p = people.find((x) => kind === "device" ? String(x.device_id) === value : x.principal === value);
    const agents = p ? agentNames(p.agents).text(3) : "";
    return {
      id: selector, text: p ? nameOf(p, people) + (kind === "device" ? ", until it reconnects" : "") : kind === "device" ? "A computer" : placeOf(people, value),
      note: !p || p.revoked ? "not connected" : p.quarantined_at ? "blocked" : agents || (p.kind === "app" ? "app" : "computer"),
      off: !p || p.revoked || Boolean(p.quarantined_at),
    };
  }
  return { id: selector, text: agentNames([value]).text(), note: "no longer works", off: true, old: true };
}

async function accessCard(v: Viewer & { app: string }, focus: string | null): Promise<Row> {
  const s = { owner: v.owner, app: v.app };
  return await asTenant(v.owner, async () => {
    const people = await owner.principals(v.owner) as Person[], all = await owner.groups();
    const { access_requests, join_requests, note_asks, more_note_asks } = await asks.forOwner(sql, people as unknown as Credential[]);
    const by = (agent: unknown, principal: unknown) => agentNames([agent || "someone"]).text() + (principal ? ` on ${placeOf(people, String(principal))}` : "");
    const requests = [], joins = [], groups = [];
    // How many notes, and not which: the titles are the person's, and this passes through the chat app.
    for (const r of access_requests.slice(0, MAX_ROWS)) {
      requests.push({
        id: r.id, agent: agentNames([r.agent]).text().replace(/^./, (x) => x.toUpperCase()), place: placeOf(people, r.principal), notes: r.notes.length, why: r.reason, by: by(r.agent, r.principal), created_at: iso(r.created_at),
        reject: await button(s, "access_request_reject", r.id, versionOf(r.version), r.expires_at),
      });
    }
    for (const r of join_requests.slice(0, MAX_ROWS)) {
      joins.push({
        id: r.id, group: r.group, why: r.reason, by: by(r.agent, r.principal), created_at: iso(r.created_at),
        members: (r.members as Row[]).map((m) => ({ ...describe(people, m.selector), ...(m.already_in ? { note: "already in" } : {}) })),
        reject: await button(s, "access_join_reject", r.id, versionOf(r.version), r.expires_at),
      });
    }
    // What this call was about first.
    const waiting = all.filter((g) => g.decided_by !== "human").sort((a, b) => Number(b.name === focus) - Number(a.name === focus));
    for (const g of waiting.slice(0, MAX_ROWS)) {
      groups.push({
        id: g.id, name: g.name, about: g.topic_tags, why: g.reason, created_at: iso(g.created_at), by: by(g.created_by, g.created_principal), opens: note_asks.filter((a) => a.group_id === g.id).length,
        members: (g.members as string[]).map((m) => describe(people, m)), reject: await button(s, "access_group_reject", g.id, epoch(g.revocation_epoch)),
      });
    }
    const loose = note_asks.filter((a) => a.group_id === null || a.group_confirmed).length + more_note_asks;
    return { requests, joins, groups, unsorted: loose, active: all.length - waiting.length, more: access_requests.length + join_requests.length + waiting.length - requests.length - joins.length - groups.length };
  });
}

/** The titles this caller may see, as agents see them: never a private note's, one its agent can't read, or the words a mask hides. The
 * card is the person's, but its data passes through the chat app. */
async function titles(v: Viewer, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length || !v.scope) return new Map();
  const rows = await asTenant(v.owner, () => sql`select e.id, e.sensitivity, e.readers, e.category, e.context, e.transferability, e.project_slug, e.computer, e.pattern, e.scope,
      case when v.entry_id is not null then v.masked_title when exists (select 1 from memory.amnestic_mask m where m.owner_id = e.owner_id and m.entry_id = e.id and m.reverted_at is null)
        then null else e.title end as shown
    from memory.entry e left join memory.entry_agent_view v on v.owner_id = e.owner_id and v.entry_id = e.id
    where e.owner_id = memory.owner_default() and e.id = any(${ids}::text[])`);
  return new Map(rows.filter((r) => r.shown && r.sensitivity !== "private" && canReadEntry(v.scope, r)).map((r) => [String(r.id), String(r.shown).slice(0, 200)]));
}
const lostIn = (faults: { sha256: string; fault: string }[]) => faults.filter((f) => f.fault !== "storage").map((f) => f.sha256).slice(0, 200).sort();
const WHERE: Record<string, string> = { project_slug: "project name", artifacts: "files" };
const where = (fields: unknown) => ((fields ?? []) as string[]).map((f) => WHERE[f] ?? f).join(", ");

async function cleanupCard(v: Viewer & { app: string }, focus: string | null): Promise<Row> {
  const s = { owner: v.owner, app: v.app };
  const people = await asTenant(v.owner, () => owner.principals(v.owner)) as Person[];
  /** An agent is written down as its computer or app and its own name: studio|reviewer. */
  const asker = (by: unknown) => {
    const t = String(by || "someone"), i = t.lastIndexOf("|");
    return t === "owner" ? "you" : agentNames([t.slice(i + 1)]).text() + (i > 0 ? ` on ${placeOf(people, t.slice(0, i))}` : "");
  };
  const mine = (by: unknown) => String(by).startsWith(`${v.app}|`);
  const all = (await cleanup.listRequests(v.owner)).requests as Row[], now = Date.now();
  const waiting = all.filter((r) => r.state === "pending_confirmation" && new Date(r.expires_at).getTime() > now).sort((a, b) => Number(b.id === focus) - Number(a.id === focus));
  const views = new Map<string, Row | string>();
  for (const r of waiting.slice(0, MAX_OPENED)) {
    try {
      views.set(r.id, await cleanup.view(v.owner, r.id));
    } catch (e) {
      const said = cleanup.answerOf(e);
      if (!said) throw e;
      views.set(r.id, said.error);
    }
  }
  const masks = (await cleanup.listMasks(v.owner)).masks as Row[], forgotten = (await cleanup.listForgotten(v.owner)).groups as Row[];
  const opened = [...views.values()].filter((x): x is Row => typeof x !== "string");
  const known = await titles(v, [...new Set(opened.flatMap((x) => (x.entries as Row[]).slice(0, MAX_ROWS).map((e) => String(e.id))))]);
  const base = (r: Row) => ({ id: r.id, kind: r.kind, mode: r.mode ?? null, by: asker(r.requested_by), created_at: iso(r.created_at), reason: r.reason_code ?? null });

  const requests: Row[] = [];
  for (const r of waiting) {
    const x = views.get(r.id);
    // What was made of the request before the list was opened: how many notes, and that it isn't open yet.
    if (x === undefined) {
      requests.push({ ...base(r), notes: Number(r.notes ?? 0), closed: true });
      continue;
    }
    if (typeof x === "string") {
      const [kept] = await asTenant(v.owner, () => r.kind === "forget" ? sql`select chain_hash from memory.cleanup_request where request_id = ${r.id}` : sql`select chain_hash from memory.redact_job where job_id = ${r.id}`);
      requests.push({ ...base(r), notes: Number(r.notes ?? 0), failed: x, cancel: kept ? await button(s, `${r.kind}_cancel` as Kind, r.id, String(kept.chain_hash), r.expires_at) : null });
      continue;
    }
    if (x.state !== "pending_confirmation") continue;
    const entries = x.entries as Row[], files = x.files as Row[], c = x.counts as Row, words = r.kind === "redact" && x.mode === "spans";
    const stay = words ? files.filter((f) => !f.can_scrub).length : 0;
    const [kept] = await asTenant(v.owner, () => r.kind === "forget" ? sql`select chain_hash from memory.cleanup_request where request_id = ${r.id}` : sql`select chain_hash from memory.redact_job where job_id = ${r.id}`);
    requests.push({
      ...base(r), notes: Number(c.notes ?? entries.length), expires_at: iso(r.expires_at),
      counts: { notes: Number(c.notes ?? entries.length), archived: Number(c.archived ?? 0), files: Number(c.files ?? 0), messages: Number(c.messages ?? 0), quests: Number(c.quests ?? 0), quest_files: Number(c.quest_files ?? 0) },
      // Only the app that asked is shown the words again. Another one hears how many there are.
      words: words ? (mine(r.requested_by) ? x.spans : null) : null, word_count: words ? (x.spans as string[]).length : 0, fields: words ? where(x.fields) : null,
      list: entries.slice(0, MAX_ROWS).map((e) => ({ title: known.get(String(e.id)) ?? null, archived: Boolean(e.archived), private: e.sensitivity === "private" })),
      warnings: [
        stay ? `What ${stay === 1 ? "one file says" : `${stay} files say`} can't be searched, so the words stay in ${stay === 1 ? "it" : "them"} if they are there.` : "",
        c.files_not_searched ? `${c.files_not_searched} of the files couldn't be read or are too large, so quotes of them aren't looked for yet.` : "",
        (x.also_changes as Row | undefined)?.not_all_searched ? "There was too much text to go through, so more messages or quests may change than are counted." : "",
        x.other_notes_with_these_words ? `${x.other_notes_with_these_words} other ${Number(x.other_notes_with_these_words) === 1 ? "note has these words too, and keeps" : "notes have these words too, and keep"} them.` : "",
        x.id_slug_contains_span ? "The id of one of these notes has these words. An id never changes, so they stay in it." : "",
        r.kind === "redact" ? "Access group names, topic tags, and agents' names and descriptions aren't searched." : "",
        String(x.quotes ?? ""),
      ].filter(Boolean),
      cancel: kept ? await button(s, `${r.kind}_cancel` as Kind, r.id, String(kept.chain_hash), r.expires_at) : null,
    });
  }

  const jobs: Row[] = [];
  for (const r of all.filter((r) => r.state === "running" || r.state === "needs_attention").slice(0, MAX_ROWS)) {
    const [j] = await asTenant(v.owner, () => sql`select state, last_error from memory.redact_job where job_id = ${r.id}`);
    if (!j || !["running", "needs_attention"].includes(j.state)) continue;
    const stopped = j.state === "needs_attention";
    jobs.push({ ...base(r), notes: Number(r.notes ?? 0), stopped, problem: j.last_error ?? null });
  }

  let archive: Row | null = null;
  try {
    const { failed_batches } = await cleanup.unreadable(v.owner), lost = lostIn(failed_batches);
    if (lost.length) archive = { lost: lost.length };
    else if (failed_batches.length) archive = { lost: 0, waiting: true };
  } catch (e) {
    console.error("the cleanup card couldn't check the archive:", e);
    archive = { lost: 0, waiting: true };
  }

  return { requests, jobs, archive, masks: masks.length, forgotten: forgotten.length };
}

const REQUEST = /^(?:Forget|Redact) request ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/;
/** What a call was about, so the card shows that first. */
export const focusOf = (tool: string, args: Row, text: string): string | null =>
  tool === "access_group" ? String(args.name ?? "").trim().toLowerCase() || null : REQUEST.exec(text)?.[1] ?? null;

/** What a call that asked for something said, for a card that can only tell the person where to answer. It repeats the agent's own words. */
export function askedIn(tool: string, args: Row, agent: string, place: string): Asked | null {
  const why = typeof args.reason === "string" && args.reason.trim() ? redactText(args.reason.trim())[0].slice(0, 500) : null, who = agentNames([agent]).text().replace(/^./, (x) => x.toUpperCase());
  if (tool !== "access_group") return null;
  if (args.action === "request_access") return { title: `${who} asks to read something locked`, text: `It stays locked unless you open it to agents on ${place}.`, why };
  if (args.action === "request_join") return { title: `${who} asks to add to ${String(args.name ?? "a group").slice(0, 40)}`, text: "Nothing changes unless you approve it. Then agents on what is added can read the notes saved to that group.", why };
  return args.action === "propose" ? { title: `${who} asks for a new group: ${String(args.name ?? "").slice(0, 40)}`, text: "Its notes stay locked until you approve it.", why } : null;
}

/** A card's data. For a caller that may not answer, only where the person can. */
export async function cardFor(card: CardName, v: Viewer, opts: { focus?: string | null; answer?: Outcome } = {}): Promise<Row> {
  const head = { card, version: 1, badge: v.badge, page: PAGES[card], can_answer: v.app !== null };
  if (v.app === null) return { ...head, ...(v.asked ? { asked: v.asked } : {}), ...(opts.answer ? { answer: opts.answer } : {}) };
  const seen = { ...v, app: v.app }, focus = opts.focus ?? null;
  const data = card === "access" ? await accessCard(seen, focus) : await cleanupCard(seen, focus);
  return { ...head, focus, ...(opts.answer ? { answer: opts.answer } : {}), ...data };
}
