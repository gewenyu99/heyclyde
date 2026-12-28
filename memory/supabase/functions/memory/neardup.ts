/** R16 (amended 2026-12-19): a new note that says what a recent note already says is named in remember's reply, so the agent
 * can replace the older note with supersedes. The write is never blocked: the check runs after the note commits, and any
 * failure (no embedding key, the budget, a timeout) skips it.
 *
 * Candidates are the owner's notes in the same project from the past NEAR_DUP_DAYS, that the writing agent may read, that no
 * note replaces yet. Embedded candidates are compared by their stored vector. Candidates the sync has not embedded yet (the
 * newest ones, up to NEAR_DUP_FRESH) ride along in the same embedding request as the new note, so each check costs one
 * request. Embeddings read entryText, so a private or confidential note is compared by its title alone. */
import { type Row, type Sql, sql } from "./db.ts";
import { embed, entryText, toPgvector } from "./embed.ts";
import { type AgentScope, entryWhereSql } from "./permissions.ts";

export const NEAR_DUP_SIMILARITY = 0.9;
export const NEAR_DUP_DAYS = 7;
export const NEAR_DUP_FRESH = 16;
const TIMEOUT_MS = 4_000;

export type NearDup = { id: string; title: string; similarity: number };

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

async function check(db: Sql, id: string, agentScope: AgentScope, signal: AbortSignal): Promise<NearDup | null> {
  const [me] = await db`select e.id, e.title, e.body, e.evidence, e.search_text, e.sensitivity, e.project, e.pattern
    from memory.entry_agent_live e where e.owner_id = memory.owner_default() and e.id = ${id}`;
  if (!me || me.pattern === "projects" || !me.project || me.project === me.id) return null;
  const window = () => db`e.owner_id = memory.owner_default() and e.id <> ${id} and e.project = ${me.project}
    and e.pattern <> 'projects' and e.created_at > now() - make_interval(days => ${NEAR_DUP_DAYS})
    and not exists (select 1 from memory.link l where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes')
    and not exists (select 1 from memory.link l where l.owner_id = e.owner_id and l.src = ${id} and l.dst = e.id)
    ${entryWhereSql(db, "e", agentScope)}`;
  const fresh: Row[] = await db`select e.id, e.title, e.body, e.evidence, e.search_text, e.sensitivity from memory.entry_agent_live e
    where ${window()} and not exists (select 1 from memory.entry_embedding x where x.owner_id = e.owner_id and x.entry_id = e.id)
    order by e.created_at desc limit ${NEAR_DUP_FRESH}`;
  const vecs = await embed([entryText(me), ...fresh.map(entryText)].map((t) => t.slice(0, 8000)), { signal });
  signal.throwIfAborted();
  const mine = vecs[0];
  let best: NearDup | null = null;
  fresh.forEach((r, i) => {
    const s = cosine(mine, vecs[i + 1]);
    if (s >= NEAR_DUP_SIMILARITY && (!best || s > best.similarity)) best = { id: String(r.id), title: String(r.title), similarity: s };
  });
  const [near] = await db`select e.id, e.title, 1 - (x.embedding <=> ${toPgvector(mine)}::extensions.halfvec) as s
    from memory.entry_agent_live e join memory.entry_embedding x on x.owner_id = e.owner_id and x.entry_id = e.id
    left join memory.entry_agent_view v on v.owner_id = e.owner_id and v.entry_id = e.id
    where x.mask_version = coalesce(v.mask_version, 0) and ${window()} order by x.embedding <=> ${toPgvector(mine)}::extensions.halfvec limit 1`;
  const s = near ? Number(near.s) : 0;
  if (near && s >= NEAR_DUP_SIMILARITY && (!best || s > (best as NearDup).similarity)) {
    best = { id: String(near.id), title: String(near.title), similarity: s };
  }
  return best;
}

/** The recent note this one nearly repeats, or null. Never throws. Past TIMEOUT_MS the check is stopped, not just left
 * behind (R92): the reply commits the transaction, and what ran on after it would write in another request's. */
export async function nearDuplicate(id: string, agentScope: AgentScope = null, db: Sql = sql): Promise<NearDup | null> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check(db, id, agentScope, stop.signal),
      new Promise<null>((resolve) =>
        timer = setTimeout(() => {
          stop.abort();
          resolve(null);
        }, TIMEOUT_MS)
      ),
    ]);
  } catch (err) {
    console.warn(`near-duplicate check skipped for ${id}: ${(err as Error).message.slice(0, 160)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The line remember's reply carries for a near-duplicate. */
export function nearDupLine(d: NearDup): string {
  return `Similar note: ${d.id} ("${d.title}", similarity ${d.similarity.toFixed(2)}, from the past ${NEAR_DUP_DAYS} days). ` +
    `The note was still saved. If it replaces ${d.id}, remember it with supersedes: ["${d.id}"].`;
}
