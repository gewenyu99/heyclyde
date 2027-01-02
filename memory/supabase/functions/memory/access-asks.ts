// Asking the person for access, and their answers.
//
//   request_access  up to 20 locked notes a search found, by the ref it was given (locked.ts). A yes opens exactly those notes to the
//                   computer or app that asked, which means to every agent on it. A no is remembered for that computer or app and each
//                   note. Taking a yes back removes what that yes wrote and nothing else.
//   request_join    more computers or apps for an access group the person confirmed.
//
// A request that waits opens nothing: nothing that decides who may read looks at these tables. The person answers signed in, on heyclyde.me
// or in Clyde for Orca, and every answer names the version they were shown. They can also turn on answering in the chat, where the app asks
// them and passes the answer on (answerInChat). That is off until they turn it on, takes one note at a time, and is never how a group changes.
// The note's title goes out with that question, so it is written down first, whether or not anyone answers.
import { accessOf, audit } from "./access.ts";
import { Answer, asOwner, type Body, type By, conflict, type Credential, lockPrincipal, OWNER, stale, UUID, version, why } from "./access-answer.ts";
import { agentNames } from "./agent-names.ts";
import { ownerColdRecords } from "./archive.ts";
import { MAX_MEMBERS, parseMembers } from "./core/access.ts";
import { Refused } from "./core/write-rules.ts";
import { closeHandoff, lockQuestsOf } from "./handoff.ts";
import { type Row, type Sql, sql } from "./db.ts";
import { waitingAsks } from "./note-asks.ts";
import { askable, asksOn, type Found } from "./locked.ts";
import { redactText } from "./redact.ts";

/** What may wait at once for one computer or app, and for one person. */
const EACH = 5, ALL = 20;
/** How long the same members can't be asked for again after a no. */
const COOLDOWN_DAYS = 7;
const WHERE = "They answer in Orca, on the Approvals tab of Clyde's wall, or signed in at https://heyclyde.me/access";
const NO = "The person said no.";
export const NOT_HERE = "Answering in the chat is off for this account. The person answers in Orca, on the Approvals tab of Clyde's wall, or signed in at https://heyclyde.me/access. Nothing changed.";

/** The agent that asks: the name it registered, and the credential the server verified. */
export type Asker = { name: string; principal: string; /** Registered, on a connection where that name is its own. */ known: boolean; quarantined: boolean };
/** A question the chat app can put to the person by itself (mcp.ts, plugins/orca/core/mcp-bridge.ts). */
export type ChatQuestion = { id: string; version: number; message: string };

const s = (v: unknown) => typeof v === "string" ? v : "";
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g;
/** Text of an agent's in a question to the person: one line, with no quote mark that could end the quotes it stands in. */
const quoted = (v: unknown) => `"${line(v).replace(/["\u201c-\u201f\u00ab\u00bb\u300c-\u300f\uff02]/g, "'").replace(/[\s.\u2026]+$/, "")}"`;
const line = (v: unknown) => redactText(s(v).replace(CONTROL, " ").replace(/\s+/g, " ").trim())[0];
function reasonFor(args: Row): string {
  const reason = line(args.reason ?? args.why);
  if (!reason) throw new Refused("reason is required: what it's for, in a sentence the person reads.");
  if (reason.length > 500) throw new Refused(`reason is ${reason.length} characters. The most is 500.`);
  return reason;
}
function mayAsk(who: Asker) {
  if (!who.known) throw new Refused("Register with register_agent first, so the person sees who asks.");
  if (who.quarantined) throw new Refused("The person blocked this connection from restricted notes, so it can't ask for them.");
}
/** One at a time for each owner: what waits is counted before a request is added. */
const lockAsks = (db: Sql) => db`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext('access-asks'))`;
const selectorOf = (principal: string) => `principal:${principal}`;

// ---------------------------------------------------------------- an agent asks for notes
/** request_access {ref, reason}. `ask` is called with the question for the chat when the person turned that on and the app can put it. */
export async function requestAccess(who: Asker, args: Row, chat: { can: boolean; ask: (q: ChatQuestion) => void }): Promise<string> {
  mayAsk(who);
  const ref = s(args.ref).trim().toLowerCase(), reason = reasonFor(args), credential = selectorOf(who.principal);
  const gone = () => new Refused("That ref can't be used. It lasts 30 minutes and only on the connection it was given to. Search again for a new one.");
  if (!UUID.test(ref)) throw gone();
  await lockAsks(sql);
  // Before any request is touched, the order answerInChat takes them in.
  const inChat = chat.can && await chatIsOn(sql);
  const [hint] = await sql`select entry_ids from memory.access_hint where owner_id = memory.owner_default() and ref = ${ref}::uuid
    and credential = ${credential} and expires_at > now()`;
  if (!hint) throw gone();
  const found = hint.entry_ids as Found[], ids = found.map((f) => f.id);
  const refused = new Set((await sql`select entry_id from memory.access_denial where owner_id = memory.owner_default() and credential = ${credential}
    and entry_id = any(${ids}::text[])`).map((r) => String(r.entry_id)));
  const opened = new Set((await sql`select entry_id from memory.entry_grant where owner_id = memory.owner_default() and source = ${credential}
    and entry_id = any(${ids}::text[])`).map((r) => String(r.entry_id)));
  // What was set apart since the search found it can't be asked for either.
  const may = await askable(sql, ids);
  const asked = found.filter((f) => may.has(f.id) && !refused.has(f.id) && !opened.has(f.id));
  if (!asked.length && !refused.size && !opened.size) throw gone();
  if (!asked.length) return opened.size ? "The person already opened this. Search again to read it." : NO;

  await sql`update memory.access_request set state = 'expired' where owner_id = memory.owner_default() and state = 'waiting' and expires_at <= now()`;
  const [same] = await sql`select id, version from memory.access_request where owner_id = memory.owner_default() and credential = ${credential}
    and state = 'waiting' and entry_ids = ${sql.json(asked)}`;
  let row = same;
  if (!row) {
    const [{ mine, all }] = await sql`select count(*) filter (where credential = ${credential})::int as mine, count(*)::int as "all"
      from memory.access_request where owner_id = memory.owner_default() and state = 'waiting'`;
    if (mine >= EACH || all >= ALL) throw new Refused(`${mine >= EACH ? `This connection has ${EACH}` : `${ALL}`} requests waiting for the person already. Ask again once they answered some.`);
    [row] = await sql`insert into memory.access_request (credential, agent_name, entry_ids, reason)
      values (${credential}, ${who.name}, ${sql.json(asked)}, ${reason}) returning id, version`;
    await audit(sql, `agent:${who.name}@${who.principal}`, "principal", who.principal, "access_ask", null, { request: String(row.id), notes: asked.length }, reason);
  }
  const question = inChat ? await questionFor(sql, String(row.id)) : null;
  if (question) chat.ask(question);
  return `Asked the person. Nothing opens until they say yes, and then a new search shows it. ${WHERE}`;
}

/** The one note a request is about, as agents would see its title, if a chat may ask about it: one note, neither private nor confidential,
 * set apart, forgotten or gone. */
async function oneNote(db: Sql, entries: Found[]): Promise<{ id: string; title: string } | null> {
  if (entries.length !== 1 || !(await askable(db, [entries[0].id])).size) return null;
  const [e] = await db`select e.id, e.title from memory.entry_agent_live e where e.owner_id = memory.owner_default() and e.id = ${entries[0].id}
    and e.sensitivity = 'normal' and e.readers is not null`;
  return e ? { id: String(e.id), title: line(e.title).slice(0, 200) || "Untitled note" } : null;
}

/** Whether the person turned answering in the chat on. Held as it is until the transaction ends. */
async function chatIsOn(db: Sql): Promise<boolean> {
  const [r] = await db`select in_chat_yes_enabled as "on" from memory.account_access_setting where owner_id = memory.owner_default() for update`;
  return r?.on === true;
}
const agentsOn = (principal: string) => `agents on ${principal}`;

/** The question about a waiting request, for a chat the person turned answering on for. */
async function questionFor(db: Sql, id: string): Promise<ChatQuestion | null> {
  const [r] = await db`select * from memory.access_request where owner_id = memory.owner_default() and id = ${id}::uuid and state = 'waiting' and expires_at > now()`;
  const note = r ? await oneNote(db, r.entry_ids) : null;
  if (!note) return null;
  const agent = agentNames([r.agent_name]).text(), place = String(r.credential).slice("principal:".length);
  // The first time it goes out. Whoever has this computer's connection gets the title, so the person hears of it even if nobody answers.
  if (!r.title_shown_at) {
    await db`update memory.access_request set title_shown_at = now() where owner_id = memory.owner_default() and id = ${id}::uuid`;
    await audit(db, `chat:${place}`, "principal", place, "title_shown", null, { request: id }, null);
  }
  return {
    id, version: Number(r.version),
    // What the agent wrote comes last, on a line of its own, so nothing in it can pass for what an answer does.
    message: `${agent.charAt(0).toUpperCase()}${agent.slice(1)} asked to read ${quoted(note.title)}. Yes lets ${agentsOn(place)} read this one note. ` +
      `You can take it back in one press in Clyde's Approvals tab or at heyclyde.me/access.\n\nReason given by ${agent}: ${quoted(r.reason)}`,
  };
}

/** Holds the rows of these notes as they are until the transaction ends, so none turns private or is forgotten between the look and the
 * answer. Always after the switch and the request, and in this order. An archived note has no row, and never changes. */
const holdNotes = (db: Sql, ids: string[]) => db`select 1 from memory.entry where owner_id = memory.owner_default() and id = any(${ids}::text[]) order by id for share`;

/** The person's answer to that question, as the app they were asked in passes it on. It comes in on the computer's own connection, so it
 * counts for less than an answer given signed in: only while the person has this turned on, only for the connection that asked, only for one
 * open note, and each yes is written down as given in the chat, shown to the person and can be taken back. */
export async function answerInChat(who: { principal: string; computer: boolean; boundAgent?: string }, args: Row, people: () => Promise<Credential[]>): Promise<{ yes: boolean; entry: string; title: string; agent: string }> {
  const no = () => new Answer(403, NOT_HERE, { code: "in_chat_off" });
  const id = s(args.id), decision = s(args.decision);
  if (!who.computer || !await chatIsOn(sql)) throw no();
  if (!UUID.test(id) || (decision !== "yes" && decision !== "no")) throw new Answer(400, "An answer needs id, expected_version and decision, yes or no.");
  const expected = version(args.expected_version, "expected_version");
  await lockPrincipal(sql, who.principal);
  const [r] = await sql`select * from memory.access_request where owner_id = memory.owner_default() and id = ${id}::uuid and credential = ${selectorOf(who.principal)}
    and (${who.boundAgent ?? null}::text is null or agent_name = ${who.boundAgent ?? null}) for update`;
  if (!r) throw new Answer(404, "No such request.");
  await openRequest(sql, r, expected);
  // Blocking one takes the same lock as this, so what is read here stands until the answer is written.
  if (!live(heldBy(await people(), String(r.credential)))) throw new Answer(403, "This computer isn't connected, or the person blocked it. Nothing changed.", { code: "not_connected" });
  await holdNotes(sql, (r.entry_ids as Found[]).map((e) => e.id));
  const note = await oneNote(sql, r.entry_ids);
  if (!note) throw no();
  await sql`select set_config('memory.decided_by', 'in_chat', true)`;
  const by = { actor: `chat:${who.principal}` };
  if (decision === "yes") await open(sql, r, by, "in_chat_elicit", null);
  else await refuse(sql, r, by, "in_chat_elicit", null);
  await sql`select set_config('memory.decided_by', '', true)`;
  return { yes: decision === "yes", entry: note.id, title: note.title, agent: agentNames([r.agent_name]).text() };
}

/** What the chat hears after a yes, before the note itself. */
export const openedNotice = (a: { title: string; agent: string }, principal: string) =>
  `Opened "${a.title}". Open to ${agentsOn(principal)}. Take it back in Clyde's Approvals tab or at heyclyde.me/access. ` +
  `(${a.agent.charAt(0).toUpperCase()}${a.agent.slice(1)} asked, and the person said yes in this chat. Tell them which note this opened.)`;

/** What was opened in a chat in the last day, and which titles went out to one, for a computer's own notice. It names none of them. `enabled` is
 * whether there is anything to look for again. */
export async function openedInChat(): Promise<{ enabled: boolean; opened: { id: string; at: string }[]; shown: { id: string; at: string }[] }> {
  const rows = await sql`select id, decided_at from memory.access_request where owner_id = memory.owner_default() and decision_source = 'in_chat_elicit'
    and state = 'yes' and decided_at > now() - interval '1 day' order by decided_at desc limit 50`;
  const titles = await sql`select id, title_shown_at from memory.access_request where owner_id = memory.owner_default()
    and title_shown_at > now() - interval '1 day' order by title_shown_at desc limit 50`;
  const told = (id: unknown, at: unknown) => ({ id: String(id), at: new Date(at as string).toISOString() });
  return { enabled: await asksOn(sql), opened: rows.map((r) => told(r.id, r.decided_at)), shown: titles.map((r) => told(r.id, r.title_shown_at)) };
}

// ---------------------------------------------------------------- the answer to a request for notes
/** A request that can still be answered, as the person saw it. */
async function openRequest(tx: Sql, r: Row, expected: number, states = ["waiting"]) {
  if (Number(r.version) !== expected || !states.includes(r.state)) throw conflict("This request changed since you looked at it.", { version: Number(r.version) });
  if (r.state !== "waiting") return;
  const [{ late }] = await tx`select ${r.expires_at}::timestamptz <= now() as late`;
  if (late) throw new Answer(410, "This request is too old to answer. The agent can ask again.", { code: "expired" });
}

/** The yes: one grant for each note, to the credential that asked, with the request's id on it. It adds and never replaces what else opens a
 * note, so one the person gave that credential another way stays theirs. */
async function open(tx: Sql, r: Row, by: By, source: string, reason: string | null) {
  const asked = r.entry_ids as Found[], ids = asked.map((e) => e.id).sort(), principal = String(r.credential).slice("principal:".length);
  if (!ids.length) throw new Answer(404, "The notes it asked for are gone.");
  await holdNotes(tx, ids);
  // A no to one of these, whichever request it was given to, is undone only by the person, signed in.
  const [no] = await tx`select 1 from memory.access_denial where owner_id = memory.owner_default() and credential = ${r.credential} and entry_id = any(${ids}::text[]) limit 1`;
  if (no && source !== "owner_signed") throw new Answer(409, `${NO} Only they can change that, signed in. Nothing was opened.`, { code: "said_no" });
  const now = new Map((await tx`select entry_id, readers, policy_version from memory.entry_access_policy where owner_id = memory.owner_default()
    and entry_id = any(${ids}::text[]) order by entry_id for update`).map((p) => [String(p.entry_id), p]));
  if (asked.some((e) => !now.get(e.id)?.readers || Number(now.get(e.id)!.policy_version) !== e.version)) {
    throw conflict("Who can read one of these notes changed since the agent asked. Say no, and it can ask again.");
  }
  const added = (await tx`insert into memory.entry_grant (entry_id, source, access_request_id) select x, ${r.credential}, ${r.id}::uuid from unnest(${ids}::text[]) x
    on conflict do nothing returning entry_id`).map((g) => String(g.entry_id)).sort();
  // Another yes may have opened one of them already. That is this one's too, while a grant the person gave another way is neither's.
  const by_yes = (await tx`select entry_id from memory.entry_grant where owner_id = memory.owner_default() and source = ${r.credential}
    and entry_id = any(${ids}::text[]) and access_request_id is not null order by entry_id`).map((g) => String(g.entry_id));
  if (no) await tx`delete from memory.access_denial where owner_id = memory.owner_default() and credential = ${r.credential} and entry_id = any(${ids}::text[])`;
  const [after] = await tx`update memory.access_request set state = 'yes', decided_at = now(), decision_source = ${source}, granted = ${tx.json(by_yes)}
    where owner_id = memory.owner_default() and id = ${r.id} returning *`;
  for (const id of added) await audit(tx, by.actor, "entry", id, "grant", null, { request: String(r.id), principal, source }, reason);
  await audit(tx, by.actor, "principal", principal, "access_yes", { state: r.state }, { request: String(r.id), notes: ids.length, source }, reason);
  return after;
}

/** The no: remembered for the credential and each note, so another name on the same computer hears it too. */
async function refuse(tx: Sql, r: Row, by: By, source: string, reason: string | null) {
  const ids = (r.entry_ids as Found[]).map((e) => e.id), principal = String(r.credential).slice("principal:".length);
  await tx`insert into memory.access_denial (credential, entry_id) select ${r.credential}, x from unnest(${ids}::text[]) x on conflict do nothing`;
  const [after] = await tx`update memory.access_request set state = 'no', decided_at = now(), decision_source = ${source}
    where owner_id = memory.owner_default() and id = ${r.id} returning *`;
  await audit(tx, by.actor, "principal", principal, "access_no", { state: r.state }, { request: String(r.id), notes: ids.length, source }, reason);
  return after;
}

/** Taking a yes back: the grant a yes wrote on each of its notes, this one's or another's, and no other way in. Another yes for one of them
 * keeps what else it opened, or ends with this one when that is nothing, so the log never says open of what is locked. */
async function takeBack(tx: Sql, r: Row, by: By, reason: string | null) {
  if (r.decision_source === "handoff") {
    const [after] = await tx`update memory.access_request set state = 'taken_back' where owner_id = memory.owner_default() and id = ${r.id} returning *`;
    await closeHandoff(tx, by.actor, after, reason);
    return after;
  }
  const principal = String(r.credential).slice("principal:".length);
  const ids = [...new Set([...(r.granted ?? []) as string[],
    ...(await tx`select entry_id from memory.entry_grant where owner_id = memory.owner_default() and access_request_id = ${r.id}::uuid`).map((g) => String(g.entry_id))])].sort();
  // Every request of this credential that is open was locked before this one was read (answerRequest).
  const others = await tx`select id, granted from memory.access_request where owner_id = memory.owner_default() and credential = ${r.credential} and state = 'yes'
    and decision_source <> 'handoff' and id <> ${r.id} and granted ?| ${ids}::text[] order by id`;
  await holdNotes(tx, [...new Set([...ids, ...others.flatMap((o) => o.granted as string[])])]);
  const gone = (await tx`delete from memory.entry_grant where owner_id = memory.owner_default() and source = ${r.credential} and entry_id = any(${ids}::text[])
    and access_request_id is not null returning entry_id`).map((g) => String(g.entry_id)).sort();
  for (const o of others) {
    const left = (await tx`select entry_id from memory.entry_grant where owner_id = memory.owner_default() and source = ${r.credential}
      and entry_id = any(${o.granted as string[]}::text[]) and access_request_id is not null order by entry_id`).map((g) => String(g.entry_id));
    if (left.length) await tx`update memory.access_request set granted = ${tx.json(left)} where owner_id = memory.owner_default() and id = ${o.id}`;
    else await tx`update memory.access_request set state = 'taken_back' where owner_id = memory.owner_default() and id = ${o.id}`;
    await audit(tx, by.actor, "principal", principal, left.length ? "access_less" : "access_back", { state: "yes" }, { request: String(o.id), notes: left.length, with: String(r.id) }, reason);
  }
  const [after] = await tx`update memory.access_request set state = 'taken_back' where owner_id = memory.owner_default() and id = ${r.id} returning *`;
  for (const id of gone) await audit(tx, by.actor, "entry", id, "ungrant", { request: String(r.id), principal }, null, reason);
  await audit(tx, by.actor, "principal", principal, "access_back", { state: r.state }, { request: String(r.id), notes: gone.length }, reason);
  return after;
}

const yesesOn = (tx: Sql, ids: string[]) => tx`select id, credential, granted from memory.access_request where owner_id = memory.owner_default() and state = 'yes'
  and decision_source <> 'handoff' and granted ?| ${ids}::text[] order by id for update`;

export async function lockYesesOn(tx: Sql, ids: string[]): Promise<void> {
  const held = await tx`select distinct credential from memory.access_request where owner_id = memory.owner_default() and state = 'yes' and granted ?| ${ids}::text[] order by credential`;
  for (const r of held) await lockPrincipal(tx, String(r.credential).slice("principal:".length));
  if (held.length) await yesesOn(tx, ids);
}

export async function closeYesesOn(tx: Sql, by: By, ids: string[], reason: string | null): Promise<void> {
  for (const r of await yesesOn(tx, ids)) {
    const left = (r.granted as string[]).filter((id) => !ids.includes(id));
    if (left.length) await tx`update memory.access_request set granted = ${tx.json(left)} where owner_id = memory.owner_default() and id = ${r.id}`;
    else await tx`update memory.access_request set state = 'taken_back' where owner_id = memory.owner_default() and id = ${r.id}`;
    const principal = String(r.credential).slice("principal:".length);
    await audit(tx, by.actor, "principal", principal, left.length ? "access_less" : "access_back", { state: "yes" }, { request: String(r.id), notes: left.length }, reason);
  }
}

/** How many of a request's notes agents on its computer or app can still read: by a grant the person gave another way, a group it is in, or because
 * the note was opened to all. */
async function stillReads(tx: Sql, r: Row): Promise<number> {
  const ids = (r.entry_ids as Found[]).map((e) => e.id), { granted } = await accessOf(tx, r.decision_source === "handoff" ? r.agent_name : "", String(r.credential).slice("principal:".length));
  const open = new Set((await tx`select entry_id from memory.entry_access_policy where owner_id = memory.owner_default() and entry_id = any(${ids}::text[]) and readers is null`)
    .map((p) => String(p.entry_id)));
  for (const q of await tx`select id from memory.quest where owner_id = memory.owner_default() and readers is null and 'quest:' || id = any(${ids}::text[])`) open.add(`quest:${q.id}`);
  return ids.filter((id) => granted.has(id) || open.has(id)).length;
}

const live = (p: Credential | undefined) => Boolean(p) && !p!.revoked && !p!.quarantined_at;
const heldBy = (people: Credential[], selector: string) => selector.startsWith("device:")
  ? people.find((p) => String(p.device_id) === selector.slice(7) && !p.revoked) : people.find((p) => `principal:${p.principal}` === selector);

/** approve, reject or revoke, signed in. A no can be changed to a yes later, from the log. */
export async function answerRequest(tx: Sql, id: string, act: "approve" | "reject" | "revoke", body: Body, people: () => Promise<Credential[]>, by = OWNER, source: "owner_signed" | "card" = "owner_signed"): Promise<Body> {
  const expected = version(body.expected_version, "expected_version");
  const [seen] = UUID.test(id) ? await tx`select credential, granted from memory.access_request where owner_id = memory.owner_default() and id = ${id}::uuid` : [];
  if (!seen) throw new Answer(404, "No such request.");
  const principal = String(seen.credential).slice("principal:".length);
  if (act === "revoke") await lockQuestsOf(tx, seen);
  await lockPrincipal(tx, principal);
  // Taking one back can change every other yes for the same computer or app, so all of them are locked, always in this order.
  if (act === "revoke") {
    await tx`select 1 from memory.access_request where owner_id = memory.owner_default() and credential = ${seen.credential} and (id = ${id}::uuid or state = 'yes')
      order by id for update`;
  }
  const [r] = await tx`select * from memory.access_request where owner_id = memory.owner_default() and id = ${id}::uuid for update`;
  await openRequest(tx, r, expected, act === "approve" ? ["waiting", "no"] : act === "reject" ? ["waiting"] : ["yes"]);
  if (act === "approve" && !live(heldBy(await people(), String(r.credential)))) {
    throw new Answer(409, `${principal.startsWith("oauth:") ? "That app" : principal} isn't connected, or you blocked it. Nothing was opened.`, { code: "not_connected" });
  }
  await asOwner(tx);
  const reason = why(body, by);
  const after = act === "approve" ? await open(tx, r, by, source, reason) : act === "reject" ? await refuse(tx, r, by, source, reason) : await takeBack(tx, r, by, reason);
  return {
    request: { id: String(after.id), state: String(after.state), version: Number(after.version) },
    // So a page can say when a note isn't locked after all.
    ...(act === "revoke" ? { notes: (r.entry_ids as Found[]).length, still_open: await stillReads(tx, r) } : {}),
  };
}

/** The switch for answering in the chat. Only the signed-in person's own route comes here. */
export async function setChat(tx: Sql, body: Body): Promise<Body> {
  if (typeof body.enabled !== "boolean") throw new Answer(400, "enabled must be true or false.");
  await asOwner(tx);
  const [was] = await tx`select in_chat_yes_enabled as "on" from memory.account_access_setting where owner_id = memory.owner_default() for update`;
  await tx`insert into memory.account_access_setting (in_chat_yes_enabled) values (${body.enabled})
    on conflict (owner_id) do update set in_chat_yes_enabled = excluded.in_chat_yes_enabled, updated_at = now()`;
  if (Boolean(was?.on) !== body.enabled) await audit(tx, OWNER.actor, "principal", "in_chat_yes", body.enabled ? "chat_on" : "chat_off", null, null, null);
  return { in_chat_yes: body.enabled };
}

// ---------------------------------------------------------------- an agent asks for a group to grow
/** request_join {name, members?, reason}. It never says who is in the group, or that someone else already is. */
export async function requestJoin(who: Asker, args: Row, mine: { selectors: string[] }): Promise<string> {
  mayAsk(who);
  const name = s(args.name).trim().toLowerCase(), errs: string[] = [];
  const parsed = args.members === undefined || args.members === null ? { members: [selectorOf(who.principal)], errs } : parseMembers(args.members);
  if (parsed.errs.length) throw new Refused(parsed.errs.join("\n"));
  if (parsed.members.some((m) => m.startsWith("role:"))) throw new Refused("request_join takes principal:<name> and device:<id>. A role: would let in whatever gets that tag later.");
  const members = [...parsed.members].sort(), reason = reasonFor(args);
  await lockAsks(sql);
  const [g] = await sql`select id, members from memory.access_group where owner_id = memory.owner_default() and name = ${name} and decided_by = 'human' and deleted_at is null`;
  if (!g) throw new Refused(`There is no confirmed access group ${name || JSON.stringify(args.name ?? null)}.`);
  if (members.every((m) => mine.selectors.includes(m) && (g.members as string[]).includes(m))) return `You are already in ${name}.`;
  const said = `Asked the person to add ${members.join(", ")} to ${name}. Nothing changes until they approve it. ${WHERE}`;

  await sql`update memory.access_group_join_request set state = 'canceled', decided_at = now()
    where owner_id = memory.owner_default() and state = 'pending' and expires_at <= now()`;
  const [no] = await sql`select 1 from memory.access_group_join_request where owner_id = memory.owner_default() and group_id = ${g.id} and created_principal = ${who.principal}
    and members = ${sql.json(members)} and state = 'rejected' and decided_at > now() - make_interval(days => ${COOLDOWN_DAYS})`;
  if (no) return `${NO} You can ask for the same again ${COOLDOWN_DAYS} days after that.`;
  const waiting = await sql`select id, created_by, members, reason from memory.access_group_join_request
    where owner_id = memory.owner_default() and group_id = ${g.id} and created_principal = ${who.principal} and state = 'pending'`;
  const same = (r: Row) => JSON.stringify(r.members) === JSON.stringify(members);
  const own = waiting.find((r) => r.created_by === who.name);
  // The same ask under another name of this computer is that ask.
  if (waiting.some((r) => same(r) && (r.created_by !== who.name || r.reason === reason))) return said;
  let id: string;
  if (own) {
    await sql`update memory.access_group_join_request set members = ${sql.json(members)}, reason = ${reason}, expires_at = now() + interval '14 days' where owner_id = memory.owner_default() and id = ${own.id}`;
    id = String(own.id);
  } else {
    const [{ here, all }] = await sql`select count(*) filter (where created_principal = ${who.principal})::int as here, count(*)::int as "all"
      from memory.access_group_join_request where owner_id = memory.owner_default() and state = 'pending'`;
    if (here >= EACH || all >= ALL) throw new Refused(`${here >= EACH ? `This connection has ${EACH}` : `${ALL}`} requests waiting for the person already. Ask again once they answered some.`);
    const [row] = await sql`insert into memory.access_group_join_request (group_id, members, reason, created_by, created_principal)
      values (${g.id}, ${sql.json(members)}, ${reason}, ${who.name}, ${who.principal}) returning id`;
    id = String(row.id);
  }
  await audit(sql, `agent:${who.name}@${who.principal}`, "group", String(g.id), "join_ask", null, { name, request: id, members }, reason);
  return said;
}

/** approve or reject, signed in. The group is locked before the request, as deleting one does. */
export async function answerJoin(tx: Sql, id: string, act: "approve" | "reject", body: Body, people: () => Promise<Credential[]>, by = OWNER): Promise<Body> {
  const expected = version(body.expected_version, "expected_version"), epoch = act === "approve" ? version(body.expected_epoch, "expected_epoch") : null;
  const [at] = UUID.test(id) ? await tx`select group_id from memory.access_group_join_request where owner_id = memory.owner_default() and id = ${id}::uuid` : [];
  if (!at) throw new Answer(404, "No such request.");
  const [g] = await tx`select * from memory.access_group where owner_id = memory.owner_default() and id = ${at.group_id} for update`;
  const [r] = await tx`select *, expires_at <= now() as late from memory.access_group_join_request where owner_id = memory.owner_default() and id = ${id}::uuid for update`;
  if (r.state !== "pending" || Number(r.version) !== expected) throw conflict("This request changed since you looked at it.", { version: Number(r.version) });
  if (r.late) throw new Answer(410, "This request is too old to answer. The agent can ask again.", { code: "expired" });
  const reason = why(body, by), asked = r.members as string[], name = String(g.name);
  const close = async (state: string) => (await tx`update memory.access_group_join_request set state = ${state}, decided_at = now()
    where owner_id = memory.owner_default() and id = ${r.id} returning id, state, version`)[0];
  let after: Row, members = g.members as string[];
  if (act === "approve") {
    if (g.deleted_at || g.decided_by !== "human") throw new Answer(404, "No such access group.");
    if (Number(g.revocation_epoch) !== epoch) throw stale(Number(g.revocation_epoch));
    const fresh = asked.filter((m) => !members.includes(m)), union = [...members, ...fresh];
    if (union.length > MAX_MEMBERS) throw new Answer(400, `A group has at most ${MAX_MEMBERS} members. ${name} would have ${union.length}. Nothing was changed.`);
    if (fresh.length) {
      const all = await people(), named = fresh.map((m) => heldBy(all, m));
      // Blocking one takes the same lock, so none is blocked between this look and the change.
      for (const p of [...new Set(named.flatMap((p) => p ? [p.principal] : []))].sort()) await lockPrincipal(tx, p);
      const blocked = new Set((await tx`select principal from memory.principal_policy where owner_id = memory.owner_default() and quarantined_at is not null`).map((p) => String(p.principal)));
      if (named.some((p) => !live(p) || blocked.has(p!.principal))) throw new Answer(409, "One of these isn't connected, or you blocked it. Nothing was changed.", { code: "not_connected" });
    }
    await asOwner(tx);
    if (fresh.length) {
      await tx`update memory.access_group set members = ${tx.json(union)}, updated_at = now() where owner_id = memory.owner_default() and id = ${g.id}`;
      members = union;
    }
    after = await close("approved");
    await audit(tx, by.actor, "group", String(g.id), "join_approve", { name, members: g.members }, { name, members, request: String(r.id), added: fresh }, reason);
  } else {
    await asOwner(tx);
    after = await close("rejected");
    await audit(tx, by.actor, "group", String(g.id), "join_reject", null, { name, request: String(r.id), asked }, reason);
  }
  return { request: { id: String(after.id), state: String(after.state), version: Number(after.version) }, group: { id: String(g.id), name, members } };
}

/** What a deleted group's requests end as, in the transaction that deletes it. */
export const cancelJoins = (tx: Sql, group: string) => tx`update memory.access_group_join_request set state = 'canceled', decided_at = now()
  where owner_id = memory.owner_default() and group_id = ${group}::uuid and state = 'pending'`;

// ---------------------------------------------------------------- what the person sees
/** Everything asked for, as the person sees it: what waits, the log of what they answered, and whether chats may ask them. */
export async function forOwner(db: Sql, people: Credential[]): Promise<{ access_requests: Row[]; join_requests: Row[]; access_log: Row[]; note_asks: Row[]; more_note_asks: number; in_chat_yes: boolean }> {
  const waiting = await db`select * from memory.access_request where owner_id = memory.owner_default() and state = 'waiting' and expires_at > now() order by created_at`;
  // Everything that is open now, however much, since its line is where it is taken back. Then the latest titles that went out to a chat and got
  // no answer, and the latest of what isn't open.
  const past = [
    ...await db`select * from memory.access_request where owner_id = memory.owner_default() and state = 'yes' order by updated_at desc, id`,
    ...await db`select * from memory.access_request where owner_id = memory.owner_default() and state in ('waiting', 'expired') and title_shown_at > now() - interval '30 days'
      order by title_shown_at desc, id limit 100`,
    ...await db`select * from memory.access_request where owner_id = memory.owner_default() and state in ('no', 'taken_back')
      and updated_at > now() - interval '30 days' order by updated_at desc, id limit 100`,
  ];
  const joins = await db`select r.*, g.name, g.members as inside, g.revocation_epoch from memory.access_group_join_request r
    join memory.access_group g on g.owner_id = r.owner_id and g.id = r.group_id
    where r.owner_id = memory.owner_default() and r.state = 'pending' and r.expires_at > now() and g.deleted_at is null order by r.created_at`;
  const [set] = await db`select in_chat_yes_enabled as "on" from memory.account_access_setting where owner_id = memory.owner_default()`;
  const ids = [...new Set([...waiting, ...past].flatMap((r) => (r.entry_ids as Found[]).map((e) => e.id)))];
  const titles = new Map((ids.length ? await db`select e.id, e.title from memory.entry e where e.owner_id = memory.owner_default() and e.id = any(${ids}::text[])` : []).map((e) => [String(e.id), String(e.title)]));
  const quests = ids.filter((id) => /^quest:\d+$/.test(id));
  if (quests.length) {
    for (const q of await db`select id, title from memory.quest where owner_id = memory.owner_default() and 'quest:' || id = any(${quests}::text[])`) titles.set(`quest:${q.id}`, `Quest #${q.id}: ${q.title}`);
  }
  if (ids.some((id) => !titles.has(id))) for (const r of await ownerColdRecords(db)) if (ids.includes(r.id) && !titles.has(r.id)) titles.set(r.id, r.title);
  const view = (r: Row) => {
    const late = r.state === "waiting" && new Date(r.expires_at).getTime() <= Date.now();
    const principal = String(r.credential).slice("principal:".length), held = heldBy(people, String(r.credential));
    // A yes is listed with what it still opens. One that opened nothing new, since the person had done so by hand, is listed whole.
    const opened = r.state === "yes" ? r.granted as string[] : [], entries = (r.entry_ids as Found[]).filter((e) => !opened.length || opened.includes(e.id));
    return {
      id: String(r.id), state: late ? "expired" : String(r.state), version: Number(r.version), agent: String(r.agent_name), principal, connected: live(held), reason: String(r.reason),
      notes: entries.map((e) => ({ title: titles.get(e.id) ?? null })), in_chat: r.decision_source === "in_chat_elicit", handed_by: r.handed_by ?? null, title_shown_at: r.title_shown_at ?? null,
      created_at: r.created_at, expires_at: r.expires_at, decided_at: r.decided_at ?? null, closed_at: r.closed_at ?? null, updated_at: r.updated_at,
    };
  };
  const noted = await waitingAsks(db);
  return {
    note_asks: noted.asks.map((a) => ({ ...a, connected: live(heldBy(people, selectorOf(a.principal))) })), more_note_asks: noted.more,
    access_requests: waiting.map(view), access_log: past.map(view), in_chat_yes: set?.on === true,
    join_requests: joins.map((r) => ({
      id: String(r.id), version: Number(r.version), group_id: String(r.group_id), group: String(r.name), group_epoch: Number(r.revocation_epoch), agent: String(r.created_by),
      principal: String(r.created_principal), reason: String(r.reason), created_at: r.created_at, expires_at: r.expires_at,
      members: (r.members as string[]).map((m) => ({ selector: m, already_in: (r.inside as string[]).includes(m), connected: live(heldBy(people, m)) })),
    })),
  };
}
