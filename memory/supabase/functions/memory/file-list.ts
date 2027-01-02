import { sizeText } from "./billing/files.ts";
import { fileLimits, filesHeld } from "./billing/limits.ts";
import { COLD_ARCHIVE_MEDIA_TYPE, writerOwner } from "./blobs.ts";
import { sql } from "./db.ts";
import { agentFiles, maskedCopies } from "./masks.ts";
import { heldByMessages, type Mailboxes } from "./message-files.ts";
import { type AgentScope, canReadEntry } from "./permissions.ts";

const LISTED = 20, LISTED_FROM = 200;
export async function listFiles(agentScope: AgentScope = null, mail: Mailboxes = []): Promise<string> {
  const limits = fileLimits(), owner = await writerOwner(), { held, downloaded } = await filesHeld(owner);
  const big = await sql`select sha256, size from memory.blob where owner_id = memory.owner_default() and not starts_with(media_type, ${COLD_ARCHIVE_MEDIA_TYPE})
    order by size desc, sha256 limit ${LISTED_FROM}`;
  const shas = big.map((b) => String(b.sha256)), covered = await maskedCopies(sql, shas);
  const onNotes = await sql`select f.original, x.name, x.sha256, x.size, e.id, e.readers, e.sensitivity, e.category, e.context, e.transferability, e.project_slug, e.access_project, e.computer, e.pattern, e.scope
    from ${agentFiles(sql)} x join memory.entry_agent_live e on e.owner_id = x.owner_id and e.id = x.entry_id
    cross join lateral (select coalesce((select v.original_sha256 from memory.entry_agent_blob v where v.owner_id = x.owner_id and v.entry_id = x.entry_id
      and v.masked_sha256 = x.sha256 limit 1), x.sha256) as original) f
    where x.owner_id = memory.owner_default() and f.original = any(${shas}::text[]) and e.sensitivity <> 'private' order by e.id, x.name`;
  const onMessages = await heldByMessages(sql, shas.filter((s) => !covered.has(s)), agentScope, mail);
  const found = new Map<string, { name: string; sha: string; size: number; on: string[] }>();
  const see = (original: string, name: string, sha: string, size: number, on: string) => {
    const f = found.get(original) ?? { name, sha, size, on: [] };
    f.on.push(on);
    found.set(original, f);
  };
  for (const r of onNotes) if (canReadEntry(agentScope, r)) see(r.original, r.name, r.sha256, Number(r.size), `note ${r.id}`);
  for (const r of onMessages) see(r.sha256, r.name, r.sha256, Number(big.find((b) => b.sha256 === r.sha256)!.size), `message #${r.message_id}`);
  const shown = [...found.values()].sort((a, b) => b.size - a.size).slice(0, LISTED);
  const of = (used: number, cap: number | null) => cap === null ? `${sizeText(used)}, no limit` : `${sizeText(used)} of ${sizeText(cap)}`;
  return [
    `Files: ${of(held, limits.total)}. Downloads this month: ${of(downloaded, limits.downloads)}. ` +
    `Each file is under ${sizeText(limits.maxFile)}${limits.anyFile ? "" : ", Markdown and text only"}.`,
    ...(shown.length ? ["Largest files you can read:", ...shown.map((f) => `- ${f.name} (${sizeText(f.size)}): ${f.sha}, on ${f.on.slice(0, 3).join(", ")}${f.on.length > 3 ? ` and ${f.on.length - 3} more` : ""}`)]
      : ["No files you can read."]),
    "To free space, ask the person to delete files under Files at heyclyde.me/settings, or ask with redact to erase a note and its files. Files on a message go when the message expires.",
  ].join("\n");
}
