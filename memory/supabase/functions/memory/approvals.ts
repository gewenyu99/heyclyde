// The person's answers, given on a card inside the chat: access groups, who is blocked, and what agents asked to forget or erase. The
// website's /access and /cleanup do the same for someone with no such chat app, through the same functions (access-owner.ts, cleanup.ts).
//
// A button works only with a receipt the server signed for that one change (card-receipt.ts), and a receipt goes out only in a tool
// result's _meta. Receipts are drawn and taken for one kind of caller alone:
//   - an app the person signed in to over OAuth, whose every callback is Claude's or ChatGPT's own, exactly (hostedCallback).
//   - in a chat that said at initialize that it draws cards, sent with its session id. A call with no session gets none, whatever the
//     app's other chats do. The person hasn't blocked the app, which is looked at again in the change's own transaction.
//   - on a server that has a signing key.
// Everyone else gets a card without buttons, and the website.
//
// Each use checks the signature, the owner, the app and the age, then takes the nonce and makes the change in one transaction. The change
// itself compares the version the person was shown, under its own locks, so what moved since is a 409 that changes nothing.
import * as owner from "./access-owner.ts";
import type { Principal } from "./auth.ts";
import * as cleanup from "./cleanup.ts";
import { agentNames } from "./agent-names.ts";
import { canSign, type Claims, type Kind, PERMANENT, readReceipt, RECEIPT_HOURS, signReceipt } from "./card-receipt.ts";
import { asTenant, root, type Row, sql } from "./db.ts";
import { hostedCallback } from "./oauth.ts";
import { type AgentScope, canReadEntry } from "./permissions.ts";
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
/** The app a caller may answer through, as its credential's name, or null. Fails closed: an app whose callbacks nobody knows is none. */
export async function appOf(who: Principal, tenant: string): Promise<string | null> {
  const app = who.device ?? "";
  if (who.role !== "device" || !app.startsWith("oauth:") || !canSign()) return null;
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
 * block is, or it sees it. A press about another computer or app takes that one's lock too, always in one order. */
const claim = async (c: Claims) => {
  for (const p of [...new Set([c.app, ...(c.kind.startsWith("principal_") ? [c.target_id] : [])])].sort()) await owner.lockPrincipal(sql, p);
  const shut = await sql`select 1 from memory.principal_policy where owner_id = memory.owner_default() and principal = ${c.app} and quarantined_at is not null`;
  if (shut.length) throw new Blocked();
  const [mine] = await sql`insert into memory.card_approval_use (jti, kind, expires_at) values (${c.jti}, ${c.kind}, to_timestamp(${c.exp}))
    on conflict (owner_id, jti) do nothing returning 1`;
  if (!mine) throw new Used();
  await sql`delete from memory.card_approval_use where expires_at < now() - interval '1 hour'`;
};
const STALE = "Nothing was changed, because this was updated after the card was drawn. Here is the latest: check it, then decide.";
const epoch = (n: unknown) => `epoch:${Number(n)}`, policy = (n: unknown) => `policy:${Number(n)}`;
const versionIn = (hash: string, name: string) => {
  const m = new RegExp(`^${name}:(\\d{1,15})$`).exec(hash);
  if (!m) throw new Error(`a ${name} receipt without its version`);
  return Number(m[1]);
};

const GROUP_ACTS = { access_group_confirm: "accept", access_group_members: "members", access_group_delete: "delete" } as const;
/** What each kind takes besides its receipt. Nothing else is accepted, and what is accepted is checked by the change itself. */
const INPUT: Partial<Record<Kind, "members" | "role_tags">> = { access_group_confirm: "members", access_group_members: "members", principal_tags: "role_tags" };

/** Does what one button's receipt allows, or says why not. Whatever is refused changes nothing. */
export async function perform(tenant: string, app: string, args: Row): Promise<Outcome> {
  const c = await readReceipt(args.approval_receipt);
  // One answer for a receipt that is missing, malformed or forged, for another owner's and for another app's, so none tells which.
  if (!c || c.owner_id !== tenant || c.app !== app) return no(403, "bad_receipt", "This button isn't valid here. Nothing was changed.");
  if (c.exp * 1000 <= Date.now()) return no(410, "expired", "This button is too old to use. Nothing was changed. Here is the latest.");
  const takes = INPUT[c.kind], extra = Object.keys(args).filter((k) => !["approval_receipt", "card", "permanent", takes].includes(k));
  if (extra.length) return no(400, "bad_input", "This button doesn't take that. Nothing was changed.");
  if (PERMANENT.includes(c.kind) && args.permanent !== true) return no(400, "needs_second_press", "This can't be undone, so it takes a second press. Nothing was changed.");
  try {
    return { ok: true, status: 200, code: "done", text: await run(tenant, c, args) };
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

async function run(tenant: string, c: Claims, args: Row): Promise<string> {
  const by = { actor: "card", app: c.app, claim: () => claim(c) };
  switch (c.kind) {
    case "access_group_confirm":
    case "access_group_members":
    case "access_group_delete": {
      const name = await asTenant(tenant, async () => {
        await claim(c);
        if (args.members !== undefined) await offered(tenant, c.target_id, args.members);
        const done = await owner.answer(sql, GROUP_ACTS[c.kind as keyof typeof GROUP_ACTS], c.target_id,
          { expected_epoch: versionIn(c.expected_hash, "epoch"), ...(args.members === undefined ? {} : { members: args.members }) }, by);
        return String((done.group as Row).name);
      });
      forgetGraph(tenant);
      return c.kind === "access_group_confirm" ? `Approved ${name}. Its members can read its notes now.` : c.kind === "access_group_members" ? `Saved who is in ${name}.` : `Deleted ${name}.`;
    }
    case "principal_block":
    case "principal_unblock":
    case "principal_tags": {
      if (c.kind === "principal_tags" && !Array.isArray(args.role_tags)) throw new owner.Answer(400, "role_tags must be a list of tags.");
      await asTenant(tenant, async () => {
        await claim(c);
        await owner.answer(sql, "principal", c.target_id, {
          expected_policy_version: versionIn(c.expected_hash, "policy"),
          ...(c.kind === "principal_tags" ? { role_tags: args.role_tags } : { quarantined: c.kind === "principal_block" }),
        }, by);
      });
      forgetGraph(tenant);
      return c.kind === "principal_block" ? "Blocked. It can read open notes only." : c.kind === "principal_unblock" ? "Unblocked." : "Saved its group tags.";
    }
    case "forget_confirm":
      await cleanup.confirm(tenant, c.target_id, c.expected_hash, by);
      return "Forgotten. Your agents don't see it any more, and you can bring it back here.";
    case "redact_confirm":
      await cleanup.confirm(tenant, c.target_id, c.expected_hash, by);
      return "Erased. The notes are done now, and messages, logs and archived copies follow in the background.";
    case "forget_cancel":
    case "redact_cancel":
      await cleanup.cancel(tenant, c.target_id, by, c.expected_hash);
      return "Rejected. Nothing was changed.";
    case "redact_retry":
      await cleanup.retry(tenant, c.target_id, null, by, c.expected_hash);
      return "Started again.";
    case "amnestics_revert":
      await cleanup.revert(tenant, c.target_id, by, c.expected_hash);
      return "Reverted. Your agents read these words again.";
    case "forgotten_restore":
      await cleanup.restore(tenant, c.target_id, by, c.expected_hash);
      return "Restored. Your agents see it again.";
    case "archive_quarantine": {
      // The receipt holds the list by its hash. The list itself is worked out again, and has to be the same one.
      const batches = lostIn((await cleanup.unreadable(tenant)).failed_batches);
      if (!batches.length || await cleanup.batchesState(batches) !== c.expected_hash) throw new owner.Answer(409, STALE, { code: "stale_epoch" });
      await cleanup.quarantine(tenant, { batches }, by);
      return "Deleted what couldn't be read.";
    }
  }
}

/** The members a card's editor may send: who is in the group now, and every credential and group tag the person was offered. Their form is
 * the server's own check (parseMembers: principal:, device: and role: only). */
async function offered(tenant: string, group: string, asked: unknown) {
  if (!Array.isArray(asked)) throw new owner.Answer(400, "members must be a list.");
  const people = (await owner.principals(tenant) as Person[]).filter((p) => !p.revoked), now = (await owner.groups()).find((g) => g.id === group)?.members as string[] | undefined;
  const known = new Set([...now ?? [], ...people.flatMap((p) => p.selectors), ...people.flatMap((p) => p.role_tags.map((t) => `role:${t}`))]);
  if (asked.some((m) => !known.has(m))) throw new owner.Answer(400, "One of these isn't a computer, app or group tag Clyde knows.");
}

// ---------------------------------------------------------------- what a card shows
/** What the card builders need to know of the caller. `app` is null for one that may not answer: its card has no button and no more than the
 * tool's own text. */
export type Viewer = { owner: string; app: string | null; scope: AgentScope; badge: unknown };
const SELECTOR = /^(principal|device|role):/;
const iso = (d: unknown) => d instanceof Date ? d.toISOString() : d ? String(d) : null;
const MAX_ROWS = 40, MAX_OPENED = 5;

type Person = Awaited<ReturnType<typeof owner.principals>>[number] & Row;
/** An app chooses its own name, so the start of its id is always beside it. */
const nameOf = (p: Person) => p.kind === "app" ? `${p.name} (${p.principal.slice("oauth:".length, "oauth:".length + 8)})` : String(p.name);
const placeOf = (people: Person[], principal: string) => {
  const p = people.find((x) => x.principal === principal);
  return p ? nameOf(p) : principal.startsWith("oauth:") ? `App ${principal.slice(6, 14)}` : principal;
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
      id: selector, text: p ? nameOf(p) + (kind === "device" ? ", until it reconnects" : "") : kind === "device" ? "A computer" : placeOf(people, value),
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
    const waits = (g: Row) => g.decided_by !== "human";
    // What this call was about first, then what waits, then the rest by name.
    const sorted = [...all].sort((a, b) => Number(b.name === focus) - Number(a.name === focus) || Number(waits(b)) - Number(waits(a)));
    const groups = [];
    for (const g of sorted.slice(0, MAX_ROWS)) {
      const members = g.members as string[], old = members.filter((m) => !SELECTOR.test(m)), at = epoch(g.revocation_epoch);
      groups.push({
        id: g.id, name: g.name, waiting: waits(g), about: g.topic_tags, why: g.reason, created_at: iso(g.created_at),
        by: agentNames([g.created_by || "someone"]).text() + (g.created_principal ? ` on ${placeOf(people, String(g.created_principal))}` : ""),
        members: members.filter((m) => SELECTOR.test(m)).map((m) => describe(people, m)),
        dropped: agentNames(old.map((m) => m.replace(/^agent:/, ""))).text(8), can_approve: waits(g) && !old.length,
        save: await button(s, waits(g) ? "access_group_confirm" : "access_group_members", g.id, at), remove: await button(s, "access_group_delete", g.id, at),
      });
    }
    const here = people.filter((p) => !p.revoked || p.policy_version > 0), shown = [];
    for (const p of here.slice(0, MAX_ROWS)) {
      const at = policy(p.policy_version), inside = all.filter((g) => !waits(g) && (g.members as string[]).some((m) =>
        p.selectors.includes(m) || (m.startsWith("role:") && p.role_tags.includes(m.slice(5)))));
      shown.push({
        name: nameOf(p), kind: p.kind, agents: agentNames(p.agents).text(4), connected: !p.revoked, blocked: Boolean(p.quarantined_at), tags: p.role_tags,
        groups: p.revoked || p.quarantined_at ? [] : inside.map((g) => g.name), this_app: p.principal === v.app,
        block: await button(s, p.quarantined_at ? "principal_unblock" : "principal_block", p.principal, at), save_tags: await button(s, "principal_tags", p.principal, at),
      });
    }
    const connected = people.filter((p) => !p.revoked), roles = [...new Set(connected.flatMap((p) => p.role_tags))].sort();
    return {
      groups, people: shown, more: { groups: all.length - groups.length, people: here.length - shown.length },
      choices: [...connected.flatMap((p) => p.selectors.filter((x) => x.startsWith("principal:"))), ...roles.map((r) => `role:${r}`)].map((x) => describe(people, x)),
    };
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
  const known = await titles(v, [...new Set([...opened.flatMap((x) => (x.entries as Row[]).slice(0, MAX_ROWS).map((e) => String(e.id))),
    ...masks.slice(0, MAX_ROWS).map((m) => String(m.entry_id)), ...forgotten.slice(0, MAX_ROWS).flatMap((g) => (g.entries as Row[]).slice(0, 10).map((e) => String(e.id)))])]);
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
      confirm: await button(s, `${r.kind}_confirm` as Kind, r.id, String(x.chain_hash), r.expires_at),
      cancel: kept ? await button(s, `${r.kind}_cancel` as Kind, r.id, String(kept.chain_hash), r.expires_at) : null,
    });
  }

  const jobs: Row[] = [];
  for (const r of all.filter((r) => r.state === "running" || r.state === "needs_attention").slice(0, MAX_ROWS)) {
    const [j] = await asTenant(v.owner, () => sql`select state, last_error, step_version from memory.redact_job where job_id = ${r.id}`);
    if (!j || !["running", "needs_attention"].includes(j.state)) continue;
    const stopped = j.state === "needs_attention";
    jobs.push({ ...base(r), notes: Number(r.notes ?? 0), stopped, problem: j.last_error ?? null, retry: stopped || j.last_error ? await button(s, "redact_retry", r.id, cleanup.stepOf(j)) : null });
  }

  let archive: Row | null = null;
  try {
    const { failed_batches } = await cleanup.unreadable(v.owner), lost = lostIn(failed_batches);
    if (lost.length) archive = { lost: lost.length, batches: lost.map((x) => x.slice(0, 12)), remove: await button(s, "archive_quarantine", "archive", await cleanup.batchesState(lost)) };
    else if (failed_batches.length) archive = { lost: 0, waiting: true };
  } catch (e) {
    console.error("the cleanup card couldn't check the archive:", e);
    archive = { lost: 0, waiting: true };
  }

  const hidden = [], gone = [];
  for (const m of masks.slice(0, MAX_ROWS)) {
    hidden.push({
      title: known.get(String(m.entry_id)) ?? null, words: (m.spans as string[]).length, where: where(m.fields), by: asker(m.applied_by), created_at: iso(m.created_at),
      revert: await button(s, "amnestics_revert", String(m.id), await cleanup.maskState(m)),
    });
  }
  for (const g of forgotten.slice(0, MAX_ROWS)) {
    const ids = (g.entries as Row[]).map((e) => String(e.id));
    gone.push({
      notes: ids.length, titles: ids.map((id) => known.get(id)).filter(Boolean).slice(0, 5), by: asker(g.requested_by), at: iso(g.forgotten_at),
      restore: await button(s, "forgotten_restore", String(g.id), await cleanup.forgottenState(ids)),
    });
  }
  return { requests, jobs, archive, masks: hidden, forgotten: gone, more: { masks: masks.length - hidden.length, forgotten: forgotten.length - gone.length } };
}

const REQUEST = /^(?:Forget|Redact) request ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/;
/** What a call was about, so the card shows that first. */
export const focusOf = (tool: string, args: Row, text: string): string | null =>
  tool === "access_group" ? String(args.name ?? "").trim().toLowerCase() || null : REQUEST.exec(text)?.[1] ?? null;

/** A card's data. For a caller that may not answer, only where the person can. */
export async function cardFor(card: CardName, v: Viewer, opts: { focus?: string | null; answer?: Outcome } = {}): Promise<Row> {
  const head = { card, version: 1, badge: v.badge, page: PAGES[card], can_answer: v.app !== null };
  if (v.app === null) return { ...head, ...(opts.answer ? { answer: opts.answer } : {}) };
  const seen = { ...v, app: v.app }, focus = opts.focus ?? null;
  const data = card === "access" ? await accessCard(seen, focus) : await cleanupCard(seen, focus);
  return { ...head, focus, ...(opts.answer ? { answer: opts.answer } : {}), ...data };
}
