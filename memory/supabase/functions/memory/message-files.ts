import { bindingCandidateAgents, type BindingRow, uniqueStrings } from "./core/binding.ts";
import { type Row, type Sql, sql } from "./db.ts";
import { maskedCopies, maskLayers } from "./masks.ts";
import { type AgentScope, andMessageReadersSql } from "./permissions.ts";
import { sizeText } from "./billing/files.ts";

export const MAX_MESSAGE_CHARS = 8000;
export const MAX_MESSAGE_FILES = 4;
export const NAME_CHARS = 200;
export const JUDGED_CHARS = 4000;

export type Mailboxes = readonly string[] | "every agent's";

const open = (db: Sql, scope: AgentScope) => db`(m.expires_at > now() or exists (select 1 from memory.message_delivery w
      where w.owner_id = m.owner_id and w.message_id = m.id and w.state = 'needs_human' and w.acked_at is null and w.dropped_at is null))
    and not exists (select 1 from memory.entry_blob h join memory.forgotten_entry g on g.owner_id = h.owner_id and g.entry_id = h.entry_id and g.restored_at is null
      where h.owner_id = x.owner_id and h.sha256 = x.sha256)
    and not exists (select 1 from memory.entry_blob h join memory.entry n on n.owner_id = h.owner_id and n.id = h.entry_id
        join memory.entry_access_policy p on p.owner_id = h.owner_id and p.entry_id = h.entry_id
      where h.owner_id = x.owner_id and h.sha256 = x.sha256 and p.readers is not null and p.updated_at > m.created_at and n.created_at <= m.created_at
        and not (p.entry_id = any(${scope?.quarantined ? [] : [...(scope?.granted ?? [])]}::text[])))`;

export async function heldByMessages(db: Sql, shas: string[], scope: AgentScope, mail: Mailboxes): Promise<Row[]> {
  if (!shas.length || !mail.length) return [];
  const all = mail === "every agent's", mine = all ? [] : [...mail];
  return await db`select x.sha256, x.name, x.message_id, m.readers, m.readers_group
    from memory.message_blob x join memory.message m on m.owner_id = x.owner_id and m.id = x.message_id
    where x.owner_id = memory.owner_default() and x.sha256 = any(${shas}::text[]) and ${open(db, scope)} ${andMessageReadersSql(db, scope)}
      and (${all}::boolean or m.sender = any(${mine}::text[]) or exists (select 1 from memory.message_delivery d
        where d.owner_id = m.owner_id and d.message_id = m.id and d.recipient = any(${mine}::text[])))
    order by x.message_id, x.name`;
}

export async function mailboxesOf(db: Sql, principal: string): Promise<Mailboxes> {
  const bindings = await db`select agent, agents, registered_session, slots, memory.agent_name(client) as family from memory.agent_binding
    where owner_id = memory.owner_default() and principal = ${principal}`;
  const here = await db`select a.name from memory.agent a where a.owner_id = memory.owner_default()
    and (a.registered_by = ${principal} or a.device_id = (select d.id from memory.device d where d.owner_id = a.owner_id and d.name = ${principal} limit 1))`;
  const named = uniqueStrings([...here.map((a) => String(a.name)), ...bindings.flatMap((b) => bindingCandidateAgents(b as BindingRow))]);
  const live = await db`select name from memory.agent where owner_id = memory.owner_default() and name = any(${named}::text[])`;
  if (live.length !== 1) return [];
  return uniqueStrings([String(live[0].name), ...bindings.map((b) => String(b.family)).filter((f) => f === "claude" || f === "codex")]);
}

export async function filesOnMessages(db: Sql, ids: number[]): Promise<Map<number, Row[]>> {
  const out = new Map<number, Row[]>();
  if (!ids.length) return out;
  const rows = await db`select x.message_id, x.name, x.sha256, x.kind, b.size, b.media_type, m.expires_at
    from memory.message_blob x join memory.message m on m.owner_id = x.owner_id and m.id = x.message_id
    join memory.blob b on b.owner_id = x.owner_id and b.sha256 = x.sha256
    where x.owner_id = memory.owner_default() and x.message_id = any(${ids}::bigint[]) and ${open(db, null)} order by x.message_id, x.name`;
  const shas = [...new Set(rows.map((r) => String(r.sha256)))], masked = await maskedCopies(db, shas);
  const layers = masked.size ? await db`select h.sha256, memory.active_masks(h.owner_id, h.entry_id, 'artifacts') as layers from memory.entry_blob h
    where h.owner_id = memory.owner_default() and h.sha256 = any(${[...masked.keys()]}::text[]) order by h.entry_id, h.name` : [];
  for (const r of rows) {
    const copy = masked.get(r.sha256);
    if (copy === null) continue;
    const name = layers.filter((l) => l.sha256 === r.sha256).reduce((n, l) => maskLayers(n, l.layers), String(r.name));
    out.set(Number(r.message_id), [...(out.get(Number(r.message_id)) ?? []), { ...r, ...copy, name }]);
  }
  return out;
}

export async function withFiles<T extends Row>(rows: readonly T[]): Promise<T[]> {
  const idOf = (r: Row) => Number(r.message_id ?? r.id);
  const files = await filesOnMessages(sql, [...new Set(rows.map(idOf))]);
  return rows.map((r) => files.has(idOf(r)) ? { ...r, files: files.get(idOf(r)) } : r);
}

export const fileLines = (r: Row): string => {
  const files = (r.files ?? []) as Row[];
  if (!files.length) return "";
  const ends = new Date(files[0].expires_at);
  const kept = ends.getTime() > Date.now() ? `Kept until ${ends.toISOString().slice(0, 10)}.` : "Kept while the message waits on the person.";
  return " [" + files.map((f) => `File ${f.name} (${sizeText(Number(f.size))}): ${f.sha256}.`).join(" ") +
    ` Open with get_blob. ${kept} To keep one longer, save it to a note: remember with artifacts [{name, sha256}].]`;
};
