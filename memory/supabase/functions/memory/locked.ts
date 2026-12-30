// The line a search ends with when something it matched is kept from this agent by an access group. It says that there is something and
// how to ask for it, and nothing of what it is: no count, title, group, words or id.
//
// Only the readers rule is lifted here. A note outside the agent's realm, projects or computer, a private or confidential one, one the person
// forgot or hid, and every other owner's is as absent as it always was. So is everything for a caller the person blocked, and for one that
// isn't a registered agent. A search counts only with two or more different words that mean something, and only whole words match.
//
// None of this happens until the person turns on being asked in the chat (memory.account_access_setting), and what they or an agent set apart
// never shows even then: a note only its writer reads (@author), and one kept for a review (askable).
//
// It is looked at only when the tool itself found nothing, and 20 times a day for one computer or app, whatever comes of it: a match, the
// same match again and no match count alike (memory.access_hint_probe).
//
// What was found is kept on the server under a random ref (memory.access_hint), for the credential it was found by. It is no part of a
// retrieval: ranking, feedback and the recall's own record never see it.
import { loadColdRecords, ownerColdRecords } from "./archive.ts";
import { type Row, type Sql, sql } from "./db.ts";
import { bigrams, tokens } from "./core/ranking.ts";
import { type AgentScope, canReadEntry, entryReadable, type EntryFilter, entryWhereSql, readersSql } from "./permissions.ts";

/** The most notes one ref can name, and one request ask for. */
export const MAX_NOTES = 20;
/** How many times a day locked notes are looked through for one computer or app. */
export const DAILY_PROBES = 20;
/** How long a ref can be used. */
export const REF_MINUTES = 30;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export const hintText = (ref: string) =>
  `Something that matches is locked. You can ask the person for it with access_group {action: "request_access", ref: "${ref}", reason}.`;

/** What was found: a note, and the version of who may read it. */
export type Found = { id: string; version: number };

/** The same caller without the readers rule: every other wall stands. */
const lifted = (scope: NonNullable<AgentScope>, ids: Iterable<string>): NonNullable<AgentScope> => ({ ...scope, granted: new Set(ids) });

/** Words that say nothing of what is looked for, beside those tokens() leaves out. Every stop word of Postgres's English is in one of the two. */
const COMMON = new Set(("about after all also am any because been before being between both could did each else even ever every few get got had has have having he her " +
  "here hers him his into it's just let like may might more most much must no nor not now off one only other our ours out over own same she should some such than their " +
  "theirs them then there these they those through too two under until up upon us very via want were while whom would yes yet " +
  "above again against below doing don down during further herself himself itself myself once ourselves themselves yours yourself yourselves").split(" "));
/** A word without its ending, so its forms are one word. */
const stem = (w: string) => w.length < 4 ? w : w.replace(/(?:ies|ied|ing|ed|es|ly|s|e|y)$/, "");
const sameWord = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** The words and CJK pairs of a search, or null when fewer than two of them are different words that mean something. Forms and beginnings of
 * one word are one word, and a run of CJK is a word for every two characters. */
export function searchWords(query: string): { words: string[]; pairs: string[]; runs: number } | null {
  const words = [...tokens(query)].filter((w) => w.length > 1 && /^[a-z0-9]/.test(w) && !COMMON.has(w));
  const pairs = [...new Set(bigrams(query))].filter((p) => [...p].length === 2);
  const stems = words.map(stem).reduce<string[]>((kept, w) => kept.some((k) => sameWord(k, w)) ? kept : [...kept, w], []);
  const runs = [...new Set(query.match(/[\u3400-\u9fff\uf900-\ufaff]{2,}/g) ?? [])];
  const inRuns = runs.filter((r) => !runs.some((o) => o !== r && o.includes(r))).reduce((n, r) => n + Math.floor(r.length / 2), 0);
  return stems.length + inRuns >= 2 ? { words, pairs, runs: inRuns } : null;
}
/** Every whole word of a text, those joined by a dash or a dot both ways, and its CJK pairs. */
const wordsOf = (text: string) => new Set([...tokens(text), ...text.toLowerCase().split(/[^a-z0-9]+/)]);
const like = (s: string) => `%${s.replace(/[\\%_]/g, "\\$&")}%`;

/** The restricted notes this caller can't read, by id: all it takes to lift that one rule in the shared filters. */
async function restricted(db: Sql, scope: NonNullable<AgentScope>): Promise<string[]> {
  const mine = readersSql(db, "e", scope)!;
  return (await db`select e.id from memory.entry_agent_live e where e.owner_id = memory.owner_default() and e.readers is not null
    and e.readers <> '@author' and e.sensitivity = 'normal' and not coalesce(${mine}, false)`).map((r) => String(r.id));
}

const isNormal = (sensitivity: unknown) => (sensitivity ?? "normal") === "normal";

type Words = NonNullable<ReturnType<typeof searchWords>>;
/** Whether Postgres too sees two different words here: it drops its own stop words and has its own idea of what is one word. */
async function twoWords(db: Sql, asked: Words): Promise<boolean> {
  const [{ n }] = await db`select count(distinct v)::int as n from (select to_tsvector('english', w) as v from unnest(${asked.words}::text[]) w) x where length(v) > 0`;
  return n + asked.runs >= 2;
}
async function matching(db: Sql, scope: NonNullable<AgentScope>, asked: Words, what: { filter?: EntryFilter; archive: boolean }): Promise<string[]> {
  const words = asked.words.join(" ");
  const ids = await restricted(db, scope), open = lifted(scope, ids);
  const rows = !ids.length ? [] : await db`select e.id from memory.entry_agent_live e
    where e.owner_id = memory.owner_default() and e.id = any(${ids}::text[])
      ${words ? db`and numnode(plainto_tsquery('english', ${words})) > 0 and e.tsv_en @@ plainto_tsquery('english', ${words})` : db``}
      ${asked.pairs.length ? db`and e.search_text like all(${asked.pairs.map(like)}::text[])` : db``}
      ${what.archive ? db`` : db`and not exists (select 1 from memory.link l where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes')`}
      ${entryWhereSql(db, "e", open, what.filter)}
    order by e.created_at desc, e.id limit ${MAX_NOTES}`;
  const live = rows.map((r) => String(r.id));
  if (!what.archive || live.length >= MAX_NOTES) return live;
  const cold = (await loadColdRecords(db)).filter((r) => {
    if (!r.readers || r.readers === "@author" || !isNormal(r.sensitivity) || entryReadable(scope, r as unknown as Row)) return false;
    const has = wordsOf(`${r.title}\n${r.body}`);
    return [...asked.words, ...asked.pairs].every((w) => has.has(w)) && canReadEntry(lifted(scope, [r.id]), r as unknown as Row, what.filter);
  });
  return [...new Set([...live, ...cold.map((r) => r.id)])].slice(0, MAX_NOTES);
}

/** The one locked note under this id, or none. */
async function named(db: Sql, scope: NonNullable<AgentScope>, id: string): Promise<string[]> {
  const [live] = await db`select e.id from memory.entry_agent_live e where e.owner_id = memory.owner_default() and e.id = ${id} and e.readers is not null
    and e.sensitivity = 'normal' and not coalesce(${readersSql(db, "e", scope)!}, false) ${entryWhereSql(db, "e", lifted(scope, [id]))}`;
  if (live) return [id];
  const cold = (await loadColdRecords(db)).find((r) => r.id === id);
  return cold?.readers && isNormal(cold.sensitivity) && !entryReadable(scope, cold as unknown as Row) && canReadEntry(lifted(scope, [id]), cold as unknown as Row) ? [id] : [];
}

/** What a group's name or topics hold when its notes are kept from someone, so they judge for themselves. Beginnings of words, but for `review`,
 * which counts inside one too (codereview, not preview), and `qa` and a few more, which are whole words. Too much is better than too little here:
 * a note it leaves out can still be opened by the person, signed in. */
const APART = new RegExp("(?<!p)review|(?<![a-z])(?:audit(?!ion)|benchmark|blind|breaker|eval|grad(?:e|ing)|holdout|independent|judg|proctor|prover|referee|rubric|scor(?:e|ing)|verdict|verif" +
  "|answer[^a-z0-9]?key|red[^a-z0-9]?team|secret[^a-z0-9]?test|(?:critics?|held|qa)(?![a-z]))");
export const saysApart = (name: string) => APART.test(name.toLowerCase());

/** Which of these a restricted quest left behind: its result, its history note, and everything that came to replace one, archived notes included.
 * The archive drops a note's links and keeps them in its record, so those are followed too. Each note is gone through once. */
async function fromQuests(db: Sql, ids: string[]): Promise<Set<string>> {
  const quests = await db`select history_entry, result_entry from memory.quest where owner_id = memory.owner_default() and readers is not null
    and (history_entry is not null or result_entry is not null) limit 1`;
  if (!ids.length || !quests.length) return new Set();
  const kept = (await ownerColdRecords(db)).flatMap((r) => [
    ...(r.superseded_by ? [{ src: r.superseded_by, dst: r.id }] : []),
    ...(r.links ?? []).filter((l) => l.type === "supersedes").map((l) => l.dir === "to" ? { src: r.id, dst: l.other } : { src: l.other, dst: r.id }),
  ]);
  return new Set((await db`with recursive newer as (
      select src, dst from memory.link where owner_id = memory.owner_default() and type = 'supersedes'
      union select src, dst from jsonb_to_recordset(${db.json(kept)}) k(src text, dst text)),
    older as (select i as start, i as id from unnest(${ids}::text[]) i union select o.start, n.dst from older o join newer n on n.src = o.id)
    select distinct o.start from older o join memory.quest q on q.owner_id = memory.owner_default() and q.readers is not null and o.id in (q.history_entry, q.result_entry)`)
    .map((r) => String(r.start)));
}

/** Which of these notes an agent may ask for, with the version of who reads each now. Never one only its writer reads, one of a group whose
 * name or topics say it is for a review, what a restricted quest left behind or what replaced that, or a note that isn't normal any more or was
 * forgotten. */
export async function askable(db: Sql, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const rows = (await db`select p.entry_id, p.policy_version, p.readers, g.name, g.topic_tags from memory.entry_access_policy p
    left join memory.access_group g on g.owner_id = p.owner_id and g.id = p.group_id
    left join memory.entry e on e.owner_id = p.owner_id and e.id = p.entry_id
    where p.owner_id = memory.owner_default() and p.entry_id = any(${ids}::text[]) and p.readers is not null and p.readers <> '@author'
      and coalesce(e.readers, p.readers) <> '@author' and coalesce(e.sensitivity, 'normal') = 'normal'
      and not exists (select 1 from memory.forgotten_entry f where f.owner_id = p.owner_id and f.entry_id = p.entry_id and f.restored_at is null)
    order by p.entry_id`).filter((r) => ![r.readers, r.name ?? "", ...(r.topic_tags ?? [])].some((n) => saysApart(String(n))));
  const quests = await fromQuests(db, rows.map((r) => String(r.entry_id)));
  return new Map(rows.filter((r) => !quests.has(String(r.entry_id))).map((r) => [String(r.entry_id), Number(r.policy_version)]));
}

/** Whether the person lets chats ask them about locked notes. Off until they turn it on, signed in. */
export async function asksOn(db: Sql): Promise<boolean> {
  const [r] = await db`select in_chat_yes_enabled as "on" from memory.account_access_setting where owner_id = memory.owner_default()`;
  return r?.on === true;
}

export type Looked = { tool: "recall" | "search_archive"; query: string; filter?: EntryFilter } | { tool: "get_entry"; id: string };

/** Takes one of the day's looks for this computer or app, or says there is none left. The day starts with the first. One statement, so looks
 * at the same moment are counted one after the other. */
async function charge(credential: string): Promise<boolean> {
  return (await sql`insert into memory.access_hint_probe as p (credential) values (${credential})
    on conflict (owner_id, credential) do update set
      probes = case when p.started_at <= now() - interval '1 day' then 1 else p.probes + 1 end,
      started_at = case when p.started_at <= now() - interval '1 day' then now() else p.started_at end
    where p.probes < ${DAILY_PROBES} or p.started_at <= now() - interval '1 day' returning 1`).length > 0;
}

/** The line for a tool that found nothing, or null when the person hasn't turned this on, nothing locked matches, they already said no to all of
 * it, or this computer or app had its looks for the day. A look is paid for before it is taken. Each part runs in a savepoint: whatever goes wrong here, the result
 * it follows stands, and a look that failed stays paid for. */
export async function hintFor(scope: AgentScope, looked: Looked): Promise<string | null> {
  if (!scope || !scope.principal || scope.quarantined || scope.anonymous || scope.sharedUnregistered || scope.noAuthorMatch) return null;
  const credential = `principal:${scope.principal}`, asked = looked.tool === "get_entry" ? null : searchWords(looked.query);
  if (looked.tool === "get_entry" ? !ENTRY_ID.test(looked.id) : !asked) return null;
  try {
    if (!await sql.begin((tx) => asksOn(tx))) return null;
    if (asked && !await sql.begin((tx) => twoWords(tx, asked))) return null;
    if (!await sql.begin(() => charge(credential))) return null;
    return await sql.begin(async (tx) => {
      const ids = looked.tool === "get_entry" ? await named(tx, scope, looked.id) : await matching(tx, scope, asked!, { filter: looked.filter, archive: looked.tool === "search_archive" });
      const may = await askable(tx, ids);
      if (!may.size) return null;
      const no = new Set((await tx`select entry_id from memory.access_denial where owner_id = memory.owner_default() and credential = ${credential}
        and entry_id = any(${[...may.keys()]}::text[])`).map((r) => String(r.entry_id)));
      const found: Found[] = [...may].filter(([id]) => !no.has(id)).map(([id, version]) => ({ id, version }));
      if (!found.length) return null;
      await tx`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext(${`hint:${credential}`}))`;
      const [same] = await tx`select ref from memory.access_hint where owner_id = memory.owner_default() and credential = ${credential}
        and entry_ids = ${tx.json(found)} and expires_at > now() + interval '5 minutes' order by created_at desc limit 1`;
      if (same) return hintText(String(same.ref));
      const [row] = await tx`insert into memory.access_hint (credential, entry_ids, expires_at)
        values (${credential}, ${tx.json(found)}, now() + make_interval(mins => ${REF_MINUTES})) returning ref`;
      return hintText(String(row.ref));
    });
  } catch (e) {
    console.error("locked-match line:", e);
    return null;
  }
}
