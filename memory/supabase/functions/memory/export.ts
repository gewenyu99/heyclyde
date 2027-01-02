// GET /export, for the nightly backup and a restore drill. The caller walks it table by table and step by step, and each step
// is one small request, so no single one can reach the function's memory or CPU limit however big the database is. Postgres
// writes the JSON, and the function only passes the text on.
//
// The backup token gets the owner's own accounts and nobody else's: the nightly copy goes to GitHub, and other people's data
// never does (PRODUCT-PLAN.md). Supabase's daily backups, kept 7 days, hold theirs. The admin token, which GitHub never holds,
// gets every row of every table, for a restore drill by hand.
//
// What a redact erased or scrubbed never goes out. A step looks at the redacts at work before it reads its rows and again after,
// so one confirmed or finished in between is seen by the step that read the old words. An owner with nothing erased has their rows
// passed on as Postgres wrote them. What amnestics masks goes out as it was written, with the mask: only agents don't see it.
import { decodeBase64, encodeBase64 } from "jsr:@std/encoding@1/base64";
import * as store from "./blobs.ts";
import { root, type Row, setting, sql, wen } from "./db.ts";
import { ACTIVE, exportBlob, exportLine, exportRow, type ExportRules, exportRules, MAY_QUOTE } from "./redact-sweep.ts";

/** Whose rows of a table the owner's export takes. own: those with the owner's owner_id. shared: all, since the table holds
 * settings and totals and nothing of anyone's. none: the table goes out only to the admin token. */
type Scope = "own" | "shared" | "none";

/** Every table of schema memory in the order a restore loads them, parents first, with the columns that order its rows and name
 * one of them, so a step can go on after the last row of the one before. /import takes the same tables. */
export const TABLES: Record<string, [Scope, ...string[]]> = {
  plan: ["shared", "id"],
  setting: ["none", "name"],
  param_set: ["shared", "id"],
  allocation: ["shared", "param_set"],
  link_type_weight: ["shared", "src_pattern", "link_type", "dst_pattern"],
  embed_usage: ["shared", "month"],
  openai_usage: ["shared", "month", "kind"],
  question: ["shared", "id"],
  qrel: ["shared", "question_id", "entry_id"],
  // Before the accounts, whose trigger gives an allowlisted one its plan and leaves an entitlement that is already there alone.
  allowed_email: ["own", "email"],
  entitlement: ["own", "owner_id"],
  account: ["own", "owner_id"],
  usage: ["own", "owner_id", "period", "kind"],
  burst: ["own", "owner_id"],
  // What was erased, forgotten and masked goes before the first note, so a restore knows it when the notes land.
  redact_tombstone: ["own", "owner_id", "id_sha256", "mode"],
  forgotten_entry: ["own", "id"],
  amnestic_mask: ["own", "owner_id", "created_at", "id"],
  source: ["own", "owner_id", "id"],
  // Who may read a note goes before it, so no restored note is open for a moment.
  access_group: ["own", "owner_id", "id"],
  access_audience: ["own", "owner_id", "audience"],
  entry_access_policy: ["own", "owner_id", "entry_id"],
  principal_policy: ["own", "owner_id", "principal"],
  // What an agent asked to read and the person answered, which is where a yes is taken back. The switch for answering in the chat stays out,
  // so it is off after a restore.
  access_request: ["own", "owner_id", "created_at", "id"],
  // After the requests, since a grant names the one whose yes it is.
  entry_grant: ["own", "owner_id", "entry_id", "source"],
  access_denial: ["own", "owner_id", "credential", "entry_id"],
  grant_audit: ["own", "owner_id", "created_at", "id"],
  entry: ["own", "owner_id", "id"],
  link: ["own", "owner_id", "src", "dst", "type"],
  co_use: ["own", "owner_id", "src", "dst"],
  // The owner's nightly copy leaves embeddings out: the next sync makes them again, for about $0.03.
  entry_embedding: ["none", "owner_id", "entry_id"],
  blob: ["own", "owner_id", "sha256"],
  entry_blob: ["own", "owner_id", "entry_id", "name"],
  entry_provenance: ["own", "owner_id", "entry_id"],
  device: ["own", "id"],
  agent: ["own", "owner_id", "name"],
  agent_binding: ["own", "owner_id", "principal", "client"],
  mcp_session: ["own", "owner_id", "id"],
  mcp_client: ["own", "owner_id", "session_id"],
  // A recall's further pages name it as their parent, and were always made after it.
  retrieval: ["own", "created_at", "id"],
  shadow_retrieval: ["own", "id"],
  judge_cache: ["own", "owner_id", "query_sha", "entry_id", "content_sha", "judge_version"],
  confidence_log: ["own", "id"],
  event: ["own", "id"],
  feedback: ["own", "id"],
  message: ["own", "id"],
  message_delivery: ["own", "id"],
  quest: ["own", "id"],
  access_note_ask: ["own", "owner_id", "created_at", "id"],
  quest_note: ["own", "id"],
  quest_blob: ["own", "quest_id", "name"],
  quest_transcript_turn: ["own", "owner_id", "created_at", "turn_id"],
  quest_directive: ["own", "owner_id", "quest_id", "seq"],
  quest_side_effect: ["own", "owner_id", "quest_id", "effect_key"],
  quest_event: ["own", "seq"],
  observer_cursor: ["own", "owner_id", "observer_id", "realm", "acl_scope", "agent_name"],
  observer_alert: ["own", "owner_id", "created_at", "alert_id"],
  wake_host: ["own", "owner_id", "host_id"],
  wake_endpoint: ["own", "owner_id", "endpoint_id"],
  wake: ["own", "owner_id", "created_at", "wake_id"],
  board_seen: ["own", "owner_id", "principal", "agent"],
  upload: ["own", "owner_id", "principal", "sha256"],
  admin_audit: ["own", "id"],
  billing_event: ["own", "provider", "event_id"],
  billing_action: ["none", "provider", "action", "target"],
  invite: ["none", "code"],
  invite_redemption: ["none", "code", "owner_id"],
  auth_miss: ["none", "kind", "client"],
  signup_attempt: ["none", "id"],
  signup_count: ["none", "day", "kind"],
  free_seat: ["none", "person"],
  deleted_account: ["none", "owner_id"],
  oauth_consent: ["none", "authorization_id"],
  install_claim: ["none", "id"],
};

/** Columns that hold a sign-in in progress. Their rows go out without them: a restored sign-in starts over, and a backup is no
 * place for a live one. */
const BLANK: Record<string, Record<string, string>> = {
  oauth_consent: { code_verifier: "''", pending_jwt: "null", decision_token: "null" },
  install_claim: { auth_code: "null" },
};

const PAGE_ROWS = 2000;
// A step's JSON stops growing here. One row bigger than this still goes out, alone.
const PAGE_BYTES = Number(Deno.env.get("MEMORY_EXPORT_PAGE_BYTES")) || 2 * 1024 * 1024;
// Files are held as bytes and as base64 at once. A Storage file of EXPORT_BLOB_MAX fits, alone.
const BLOB_PAGE_BYTES = 4 * 1024 * 1024;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The accounts the nightly copy covers: the owner's (setting owner_id), and any more of theirs named, comma separated, in the
 * setting backup_owners. */
async function owners(): Promise<string[]> {
  const ids = [await wen(), ...(await setting("backup_owners")).split(",")].map((id) => id.trim().toLowerCase());
  return ids.filter((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id));
}

/** The rows of a table this export takes, as a condition whose $1 is the owners. */
function mine(table: string, all: boolean): string {
  if (all || TABLES[table][0] === "shared") return "$1::uuid[] is not null";
  if (table === "allowed_email") return "email in (select a.email from memory.account a where a.owner_id = any($1::uuid[]))";
  return "owner_id = any($1::uuid[])";
}

/** The columns a restore can write, in order. */
async function columnsOf(table: string): Promise<string[]> {
  return (await sql`select attname as name from pg_attribute
    where attrelid = ${"memory." + table}::regclass and attnum > 0 and not attisdropped and attgenerated = '' order by attnum`).map((r) => r.name);
}

const orderOf = (table: string) => TABLES[table].slice(1).map(quote).join(", ");
/** A row's place in that order, as a JSON array of text. */
const placeOf = (table: string) => `jsonb_build_array(${TABLES[table].slice(1).map((c) => `${quote(c)}::text`).join(", ")})::text`;

/** Where a step starts: after the row whose place is $2, or after the first $3 rows. A place holds when rows before it are
 * deleted during an export, and a count of rows doesn't. */
type From = { after: string | null; offset: number };
async function startOf(table: string): Promise<string> {
  const types = await sql`select format_type(atttypid, atttypmod) as type from unnest(${TABLES[table].slice(1)}::text[]) with ordinality k (name, n)
    join pg_attribute on attrelid = ${"memory." + table}::regclass and attname = k.name order by n`;
  return `($2::text is null or (${orderOf(table)}) > (${types.map((t, i) => `($2::text::jsonb ->> ${i})::${t.type}`).join(", ")}))`;
}

type Rules = Map<string, ExportRules>;
/** What these owners have erased or scrubbed that an export may still hold. */
async function rulesFor(owners: Iterable<string | null | undefined>): Promise<Rules> {
  const rules: Rules = new Map();
  for (const owner of new Set(owners)) {
    const found = owner ? await exportRules(root, owner) : null;
    if (found) rules.set(owner!, found);
  }
  return rules;
}
/** Before a step reads its rows: the time, and the rules of every owner a redact is at work for. One that ends before the rows are
 * looked at again has gone from the later rules, and the rows may be from before it. */
async function before(): Promise<{ since: string; rules: Rules }> {
  const [{ now }] = await root`select clock_timestamp() as now`;
  const busy = await root`select distinct owner_id::text as id from memory.redact_job where state = any(${ACTIVE}::text[])`;
  return { since: new Date(now).toISOString(), rules: await rulesFor(busy.map((r) => r.id)) };
}
/** The mark of a line says its rows were read no later than `since`, so a redact confirmed after that is after this export. */
const marked = (rule: ExportRules, since: string): ExportRules => ({ ...rule, mark: { ...rule.mark, exported_at: since } });

/** cut says the step stopped for its size, so the reader goes on from there however few rows it got. next is the place of the
 * last row, for ?after=. */
function page(body: string, rows: number, cut: boolean, next: string | null, more: Record<string, string> = {}) {
  const headers: Record<string, string> = { "content-type": "application/x-ndjson", "x-rows": String(rows), ...more };
  if (next) headers["x-next"] = encodeURIComponent(next);
  if (cut) headers["x-truncated"] = "1";
  return new Response(body, { headers });
}

/** One step of the blob table: at most 4 MiB of file bytes. A file in Postgres goes out as base64. One in Storage does too if it
 * is 4 MiB or less and the export is still within MEMORY_EXPORT_STORED_TOTAL bytes of them, counted in sha256 order so each step
 * can tell without remembering the last. Any other Storage file goes out with content null, and so does one whose object is
 * missing, and x-missing-blobs counts them. */
async function blobStep(who: string[], all: boolean, from: From) {
  const was = await before();
  const plain = (await columnsOf("blob")).filter((c) => c !== "content").map(quote).join(", ");
  const head = await sql.unsafe(`select owner_id::text, sha256, size, stored, running, ${placeOf("blob")} as place,
      (select row_to_json(r)::text from (select ${plain}) r) as line
    from (select *, case when stored = 'storage' and size <= ${store.EXPORT_BLOB_MAX}
        then sum(size) filter (where stored = 'storage' and size <= ${store.EXPORT_BLOB_MAX}) over (order by owner_id, sha256) end as running
      from memory.blob where ${mine("blob", all)}) b
    where ${await startOf("blob")} order by b.owner_id, b.sha256 limit ${PAGE_ROWS} offset $3::int`, [who, from.after, from.offset]);
  const taken: Record<string, any>[] = [];
  let bytes = 0;
  for (const r of head) {
    r.carried = r.stored === "db" || (r.running !== null && r.running <= store.EXPORT_STORED_TOTAL && store.storageOn());
    const cost = r.carried ? r.size : 0;
    if (taken.length && bytes + cost > BLOB_PAGE_BYTES) break;
    bytes += cost;
    taken.push(r);
  }
  const inDb = new Map((await sql`select owner_id, sha256, translate(encode(content, 'base64'), E'\n', '') as content from memory.blob
      where stored = 'db' and (owner_id, sha256) in (select * from unnest(${taken.map((r) => r.owner_id)}::uuid[], ${taken.map((r) => r.sha256)}::text[]))`)
    .map((r) => [`${r.owner_id}/${r.sha256}`, r.content as string | null]));
  // Every file is read before what was erased is, and the batch that takes a scrubbed one's place isn't on this step.
  const files = new Map<string, Uint8Array>();
  for (const r of taken) {
    const file = r.stored !== "db" && r.carried ? await store.get(r.sha256, r.owner_id) : null;
    if (file) files.set(r.place, file);
  }
  const rules = await rulesFor(taken.map((r) => r.owner_id));
  let missing = 0, body = "";
  for (const r of taken) {
    let content = inDb.get(`${r.owner_id}/${r.sha256}`) ?? null;
    if (r.stored !== "db") {
      const file = files.get(r.place);
      if (file) content = encodeBase64(file);
      else missing++;
    }
    const then = was.rules.get(r.owner_id) ?? null, rule = rules.get(r.owner_id) ?? null;
    if (then || rule) {
      const [row, bytes] = await exportBlob(...await exportBlob(JSON.parse(r.line), content === null ? null : decodeBase64(content), then), rule);
      body += JSON.stringify({ table: "blob", row: { ...row, content: bytes && { base64: encodeBase64(bytes) } } }) + "\n";
      continue;
    }
    body += `{"table":"blob","row":${r.line.slice(0, -1)},"content":${content === null ? "null" : `{"base64":"${content}"}`}}}\n`;
  }
  return page(body, taken.length, taken.length < head.length, taken.at(-1)?.place ?? null, { "x-missing-blobs": String(missing) });
}

/** One step of any other table: at most 2,000 rows and about 2 MiB of JSON. Postgres picks the rows, then writes
 * their JSON, adds the sizes up and answers with one text, so the function never holds a row it doesn't send. The rows that may
 * quote a note are gone through again here when their owner erased something. */
async function step(table: string, who: string[], all: boolean, from: From) {
  const was = MAY_QUOTE.has(table) ? await before() : null;
  const cols = (await columnsOf(table)).map((c) => BLANK[table]?.[c] ? `${BLANK[table][c]} as ${quote(c)}` : quote(c)).join(", ");
  const [r] = await sql.unsafe(`with taken as (
      select line, place, row_number() over () as n, count(*) over () as found,
        sum(octet_length(line)) over (rows unbounded preceding) as bytes
      from (select (select row_to_json(r)::text from (select ${cols}) r) as line, ${placeOf(table)} as place
        from (select * from memory.${quote(table)} where ${mine(table, all)} and ${await startOf(table)}
          order by ${orderOf(table)} limit ${PAGE_ROWS} offset $3::int) p) t),
    sent as (select * from taken where n = 1 or bytes <= ${PAGE_BYTES})
    select coalesce(string_agg('{"table":"${table}","row":' || line || '}' || chr(10), '' order by n), '') as body, count(*) as rows,
      coalesce(max(found), 0) as found, (array_agg(place order by n desc))[1] as next from sent`, [who, from.after, from.offset]);
  if (!was) return page(r.body, r.rows, r.rows < r.found, r.next);
  const body = await withoutErased(table, r.body, was), withheld = r.rows - body.split("\n").filter(Boolean).length;
  return page(body, r.rows, r.rows < r.found, r.next, withheld ? { "x-withheld": String(withheld) } : {});
}

/** These lines without what their owners erased, and with the mark a restore goes by. A row that only told of an erased note is left out. It
 * still counts in x-rows, since the next step goes on after it, and x-withheld says how many were. */
async function withoutErased(table: string, body: string, was: { since: string; rules: Rules }): Promise<string> {
  const rows = body.split("\n").filter(Boolean).map((line) => ({ line, row: JSON.parse(line).row as Row }));
  const rules = await rulesFor(rows.map((r) => r.row.owner_id));
  return rows.map(({ line, row }) => {
    const then = was.rules.get(row.owner_id) ?? null, rule = rules.get(row.owner_id) ?? then;
    if (!rule) return line + "\n";
    const first = exportRow(table, row, then), out = first && exportRow(table, first, rule);
    return out ? exportLine(table, out, marked(rule, was.since)) : "";
  }).join("");
}

/** With no table, the tables to export in load order, each with its row count and the most rows a step takes. With
 * ?table=, one step of that table as NDJSON, one {table, row} per line, with its row count in x-rows. The next step is
 * ?table=&after= with the x-next this one answered. ?offset= works too, for a table nothing is deleted from meanwhile. */
export async function exportPage(url: URL, role: string): Promise<Response> {
  const all = role === "admin";
  // Leaves the archive sweep off for as long as an export runs.
  await root`insert into memory.setting (name, value)
    values ('export_active_until', (now() + interval '20 minutes')::text)
    on conflict (name) do update set value = excluded.value`.catch(() => {});
  const who = await owners();
  if (!all && !who.length) return json({ error: "Clyde has no owner set (setting owner_id), so it can't tell whose data to export." }, 503);
  const present = new Set((await root`select tablename from pg_tables where schemaname = 'memory'`).map((r) => String(r.tablename)));
  const names = Object.keys(TABLES).filter((t) => present.has(t) && (all || TABLES[t][0] !== "none"));
  const table = url.searchParams.get("table");
  if (!table) {
    const rows = await sql.unsafe(names.map((t) => `select '${t}' as "table", ${PAGE_ROWS} as page, count(*) as rows from memory.${quote(t)} where ${mine(t, all)}`)
      .join(" union all "), [who]);
    // When this export began, and how many redacts were at work then, for whoever keeps the backup.
    const [{ now, active }] = await root`select clock_timestamp() as now,
      (select count(*)::int from memory.redact_job where state = any(${ACTIVE}::text[]) and not coalesce(spans_temp ? 'archive_only', false)) as active`;
    return json({ tables: rows, exported_at: now, active_redact_jobs: active });
  }
  if (!names.includes(table)) return json({ error: `Can't export ${table}.` }, 400);
  const offset = Number(url.searchParams.get("offset") ?? 0);
  if (!Number.isInteger(offset) || offset < 0) return json({ error: "offset must be a whole number." }, 400);
  const after = url.searchParams.get("after"), from = { after, offset: after === null ? offset : 0 };
  const unknown = () => json({ error: "after must be the x-next of the step before." }, 400);
  if (after !== null && !isPlace(after, table)) return unknown();
  try {
    return await (table === "blob" ? blobStep(who, all, from) : step(table, who, all, from));
  } catch (e) {
    // Class 22: a value that isn't one of its column's type.
    if (after !== null && String((e as { code?: string }).code).startsWith("22")) return unknown();
    throw e;
  }
}

function isPlace(after: string, table: string): boolean {
  try {
    const place = JSON.parse(after);
    return Array.isArray(place) && place.length === TABLES[table].length - 1 && place.every((v) => typeof v === "string");
  } catch {
    return false;
  }
}
