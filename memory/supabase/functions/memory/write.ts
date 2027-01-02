// remember(): the runtime write path. One entry with its source, links and blobs, held to the invariants seed/build.py
// enforces on the vault, written in one transaction. The constants copy build.py's, plus run:<id> scopes.
import { OverBudget } from "./budget.ts";
import * as store from "./blobs.ts";
import { afterCommit, root, type Row, type Sql, sql } from "./db.ts";
import { sha256 } from "./embed.ts";
import { MIN_QUOTE, squash, verifyEvidence } from "./evidence.ts";
import { redactText } from "./redact.ts";
import { screen } from "./judge.ts";
import { agentFiles, fileSha, idSha, maskedCopies } from "./masks.ts";
import {
  type AgentScope,
  canReadEntry,
  CATEGORY_RE,
  entryReadable,
  withoutHandoffs,
  ENTRY_CONTEXTS,
  normalizeComputer,
  normalizeProjectSlug,
  TRANSFERABILITIES,
} from "./permissions.ts";
import { forgetGraph } from "./search.ts";
import { nearDuplicate } from "./neardup.ts";
import { stage } from "./stages.ts";
import { archivedAlready } from "./archive.ts";
import { fileLimits } from "./billing/limits.ts";
import { memoryFull, notText, storageFull, textOnly, tooBig } from "./billing/files.ts";
import { heldByMessages, type Mailboxes } from "./message-files.ts";
import {
  AGENT_NAME,
  AUTHORITY,
  BODY_SHORT,
  canonical,
  trimAtBoundary,
  DEFAULT_CATEGORY,
  digestPayload,
  EVIDENCE_KINDS,
  FIELDS,
  FREE_LINKS,
  ID_RE,
  LINK_TYPES,
  makeId,
  MAX_BLOB_BYTES,
  MAX_BLOBS,
  MAX_BLOBS_BYTES,
  MAX_CHARS,
  MEDIA_TYPE_RE,
  PATTERNS,
  RANK,
  Refused,
  SCOPE_RE,
  SENSITIVITY,
  slug,
  START_CONFIDENCE,
  unstorable,
} from "./core/write-rules.ts";

export { BODY_SHORT, canonical, makeId, MAX_BLOB_BYTES, MAX_BLOBS, MAX_BLOBS_BYTES, MEDIA_TYPE_RE, Refused, SCOPE_RE, slug };
export const digest = digestPayload;

// What a note claims. A fact is checkable against an event memory holds, wen is Wen's own words, an observation is an
// agent's inference or summary, and a plan says what someone means to do.
const KINDS = ["fact", "wen", "observation", "plan"];
/** Where a kind of note starts: its confidence, and how many showings it has to prove itself. A fact whose quote checked
 * out against its event starts settled and high. Everything else is on trial for its first 3 showings. */
export const START: Record<string, { confidence: number; chances: number }> = {
  fact: START_CONFIDENCE.fact,
  wen: START_CONFIDENCE.user,
  observation: START_CONFIDENCE.observation,
  plan: START_CONFIDENCE.plan,
};

// The most each caller may write. Every agent session holds a device token, so an agent writes drafts under AGENT_SOURCE,
// with an id memory generates. A draft hides from no one: authority is a label, and visibility never waits on review. Only
// clyde-flow holds the runtime token.
const CALLERS: Record<string, string> = { agent: "draft", runtime: "approved" };
const AGENT_SOURCE = { kind: "session", title: "An agent session, through remember" };

const text = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : null;
const oneOf = (v: unknown, allowed: Set<string>) => typeof v === "string" && allowed.has(v);

// digest, makeId, and unstorable live in ./core/write-rules.ts.

const today = () => new Date().toISOString().slice(0, 10);
const isDate = (v: unknown) =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

// ---------------------------------------------------------------- checks that need no database
/** Every check that needs no database. Returns the entry with its defaults filled in, or throws Refused. */
export async function validate(
  payload: unknown,
  caller: string,
  agentName = "agent",
  profile: string | null = null,
  overflow = true,
): Promise<Row> {
  if (!(caller in CALLERS)) throw new Error(`caller ${caller} must be agent or runtime`);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Refused("An entry is a JSON object.");
  const raw = payload as Row;
  const errs = Object.keys(raw).filter((k) => !FIELDS.has(k)).sort().map((k) => `Unknown field ${k}.`);
  const bad = [...unstorable(raw)];
  if (bad.length) throw new Refused([...errs, ...bad].join("\n"));
  const maxAuthority = CALLERS[caller], agent = caller === "agent";
  const p: Row = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null && v !== undefined));
  const e: Row = {
    pattern: p.pattern, title: text(p.title), body: text(p.body), authority: p.authority ?? (agent ? "draft" : undefined),
    scope: p.scope ?? "global", kind: p.kind,
    sensitivity: p.sensitivity ?? "normal", lang: text(p.lang ?? "en"), evidence_kind: p.evidence_kind,
    evidence: text(p.evidence), project: p.project || null,
  };

  if (!oneOf(e.pattern, PATTERNS)) errs.push(`pattern must be one of ${[...PATTERNS].sort().join(", ")}.`);
  if (!e.title) errs.push("title is required.");
  if (!e.body) errs.push("body is required. It's the summary recall ranks on.");
  for (const [field, cap] of Object.entries(MAX_CHARS)) {
    if (e[field] && e[field].length > cap) {
      errs.push(`${field} is ${e[field].length} characters. The limit is ${cap}, so ${overflow ? "put long material in an artifact" : "shorten it"}.`);
    }
  }
  // R42 (amended 2026-12-19): an agent's long body keeps its first 500 characters, cut at a boundary, and the full text,
  // redacted first so a cut never splits a secret, becomes artifact <id>-detail.md below. A plan without artifacts is
  // refused as before.
  if (agent && e.body && e.body.length > BODY_SHORT && e.body.length <= MAX_CHARS.body && p.long !== true) {
    if (overflow) {
      const full = redactText(e.body)[0];
      if (full.length > BODY_SHORT) {
        e.overflow = full;
        e.body = trimAtBoundary(full);
      } else e.body = full;
    } else {
      errs.push(`body is ${e.body.length} characters, and a note stays under ${BODY_SHORT}. Shorten it, split it into two notes, ` +
        "or pass long: true to keep it whole.");
    }
  }
  if (!oneOf(e.authority, AUTHORITY)) errs.push("authority must be draft, observed or approved.");
  else if (RANK[e.authority] > RANK[maxAuthority]) {
    errs.push(`authority ${e.authority} is above ${maxAuthority}, the most this caller may write.`);
  }
  if (!(typeof e.scope === "string" && SCOPE_RE.test(e.scope))) {
    errs.push(`scope ${JSON.stringify(e.scope ?? null)} must be global, domain:<x>, repo:<x> or run:<id>.`);
  }
  if (e.kind !== undefined && !oneOf(e.kind, new Set(KINDS))) {
    errs.push(`kind ${JSON.stringify(e.kind)} must be one of ${KINDS.join(", ")}.`);
  }
  e.evidence_event = null;
  if ("evidence_event" in p) {
    if (/^\d{1,18}$/.test(String(p.evidence_event)) && Number(p.evidence_event) > 0) e.evidence_event = String(p.evidence_event);
    else errs.push("evidence_event must be an event id.");
  }
  if (!oneOf(e.sensitivity, SENSITIVITY)) errs.push("sensitivity must be normal, private or confidential.");
  if (!e.lang) errs.push("lang must be a language code like en.");
  if (!oneOf(e.evidence_kind, EVIDENCE_KINDS)) {
    errs.push(`evidence_kind must be one of ${[...EVIDENCE_KINDS].sort().join(", ")}.`);
  }
  if (!e.evidence) errs.push("evidence is required and can't be empty.");
  if (e.evidence_kind === "quote" && e.authority === "draft") errs.push("A quote of the owner can't back a draft.");

  if ("valid_from" in p && !isDate(p.valid_from)) errs.push(`valid_from ${JSON.stringify(p.valid_from)} must be a YYYY-MM-DD date.`);
  e.valid_from = "valid_from" in p ? p.valid_from : today();

  if ("category" in p) {
    const cat = typeof p.category === "string" ? p.category.trim().toLowerCase() : "";
    if (!CATEGORY_RE.test(cat)) errs.push("category must be 1 to 40 lowercase letters, digits or dashes.");
    else e.category = cat;
  }
  if ("context" in p) {
    const ctx = typeof p.context === "string" ? p.context.trim().toLowerCase() : "";
    if (!(ENTRY_CONTEXTS as readonly string[]).includes(ctx)) errs.push("context must be general, work, home, hobby or personal.");
    else e.context = ctx;
  }
  if ("transferability" in p) {
    const tr = typeof p.transferability === "string" ? p.transferability.trim().toLowerCase() : "";
    if (!(TRANSFERABILITIES as readonly string[]).includes(tr)) errs.push("transferability must be general, context, project or computer.");
    else e.transferability = tr;
  }
  if ("project_slug" in p) {
    const ps = normalizeProjectSlug(p.project_slug);
    if (!ps) errs.push("project_slug must be a valid project slug like clyde or owner/repo.");
    else e.project_slug = ps;
  }
  if ("computer" in p) {
    const comp = normalizeComputer(p.computer);
    if (!comp) errs.push("computer must be 1 to 64 characters.");
    else e.computer = comp;
  }

  if (e.project !== null && typeof e.project !== "string") errs.push("project must be an entry id.");
  else if (e.project === null && e.pattern !== "projects") {
    if (agent) {
      // An agent that names no project gets its own notes project, made the first time it's needed.
      e.project = `notes-${AGENT_NAME.test(agentName) ? agentName : "agent"}`;
      e.notesProject = true;
    } else {
      errs.push("project is required unless pattern is projects. It's the id of the projects entry this belongs to." +
        (String(e.scope).startsWith("run:") ? ` For a run, create its projects entry in scope ${e.scope} first.` : ""));
    }
  }

  const explicitId = (p.id ?? "") !== "";
  if (agent && "source" in p) errs.push("An agent can't name a source. memory records the write as an agent session.");
  if (agent && explicitId) errs.push("An agent can't choose an id. memory generates one from the payload.");
  // A registered agent's notes name it (R19): "r19-a, a work agent on claude-code, through remember".
  e.source = await source(agent ? (profile ? { ...AGENT_SOURCE, title: `${profile}, through remember` } : AGENT_SOURCE) : p.source, errs);
  e.links = links(p.links ?? [], errs);
  e.supersedes = ids(p.supersedes ?? [], "supersedes", errs);
  e.blobs = await artifacts([...(Array.isArray(p.artifacts) ? p.artifacts : p.artifacts === undefined ? [] : [p.artifacts]),
    ...(Array.isArray(p.blobs) ? p.blobs : p.blobs === undefined ? [] : [p.blobs])], errs);

  e.digest = await digest(raw);
  if (e.title) e.title = redactText(e.title)[0];
  if (typeof e.scope === "string") e.scope = redactText(e.scope)[0];
  e.id = explicitId && !agent ? p.id : makeId({ title: e.title, scope: p.scope == null ? undefined : e.scope }, e.digest);
  if (typeof e.scope === "string") e.scope = e.scope.replace(/\[redacted:[^\]]*\]/g, "redacted");
  if (!(typeof e.id === "string" && ID_RE.test(e.id))) {
    errs.push("id must be letters, digits, '.', '_' and '-', starting with a letter or digit.");
  }
  if (e.overflow && typeof e.id === "string") {
    const name = `${e.id}-detail.md`;
    if (e.blobs.some((b: Row) => b.name === name)) {
      // The agent sent its own detail artifact under that name: it stands.
    } else if (e.blobs.length >= MAX_BLOBS) {
      errs.push(`body is ${e.overflow.length} characters and the entry already has ${MAX_BLOBS} artifacts. Keep the body under ` +
        `${BODY_SHORT} characters, or pass long: true.`);
    } else {
      e.blobs.push(...await artifacts([{ name, kind: "document", media_type: "text/markdown", text: e.overflow }], errs));
    }
    e.trimmed = { chars: e.body.length, artifact: name };
  }
  if (e.project !== null && e.project === e.id) errs.push("An entry can't be part of itself.");
  if (e.links.some(([, to]: string[]) => to === e.id)) errs.push("An entry can't link to itself.");
  if (e.supersedes.includes(e.id)) errs.push("An entry can't supersede itself.");
  if (errs.length) throw new Refused(errs.join("\n"));
  return e;
}

async function source(src: unknown, errs: string[]) {
  if (!src || typeof src !== "object" || Array.isArray(src)) {
    errs.push("source is required: {kind, title, uri} for a new one, or {id} for one memory already has.");
    return null;
  }
  const r = src as Row;
  const s: Row = { id: r.id || null, kind: text(r.kind), title: text(r.title), uri: text(r.uri) };
  if (s.id === null) {
    if (!(s.kind && s.title)) errs.push("A new source needs a kind and a title.");
    s.id = `${slug(s.kind || "source")}-${(await sha256(canonicalList([s.kind, s.title, s.uri]))).slice(0, 10)}`;
  } else if (!(typeof s.id === "string" && ID_RE.test(s.id))) {
    errs.push("source.id must be letters, digits, '.', '_' and '-'.");
  }
  return s;
}

/** json.dumps of a list, without sort_keys, the way the old server named new sources. */
const canonicalList = (v: unknown[]) => canonical(v);

function ids(value: unknown, field: string, errs: string[]): string[] {
  if (!(Array.isArray(value) && value.every((v) => typeof v === "string" && v))) {
    errs.push(`${field} must be a list of entry ids.`);
    return [];
  }
  return [...new Set(value as string[])];
}

function links(value: unknown, errs: string[]): [string, string][] {
  if (!(Array.isArray(value) && value.every((l) => l && typeof l === "object" && !Array.isArray(l)))) {
    errs.push("links must be a list of {type, to}.");
    return [];
  }
  const out = new Map<string, [string, string]>();
  for (const l of value as Row[]) {
    const t = l.type, to = l.to;
    if (t === "part_of") errs.push("Set part_of with project, not links.");
    else if (t === "supersedes") errs.push("Set supersedes with supersedes, not links.");
    else if (!oneOf(t, FREE_LINKS)) errs.push(`link type ${JSON.stringify(t ?? null)} must be one of ${[...FREE_LINKS].sort().join(", ")}.`);
    if (!(typeof to === "string" && to)) errs.push("Every link needs a `to` entry id.");
    else if (oneOf(t, FREE_LINKS)) out.set(`${t}\0${to}`, [t, to]);
  }
  return [...out.values()];
}

function b64decode(s: string): Uint8Array | null {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4) return null;
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Each artifact carries `text`, `base64` for binary content, or the `sha256` of a file sent with upload_blob. Returns the
 * inline ones decoded and hashed, and the cited ones by sha256 alone (resolve() fills in the rest). `kind` is one of KINDS, or
 * memory derives it. Inline text with a secret in it has the secret redacted. */
export async function artifacts(value: unknown, errs: string[]): Promise<Row[]> {
  if (!(Array.isArray(value) && value.every((b) => b && typeof b === "object" && !Array.isArray(b)))) {
    errs.push("artifacts must be a list of {name, kind, text | base64 | sha256}.");
    return [];
  }
  if (value.length > MAX_BLOBS) {
    errs.push(`An entry has ${value.length} artifacts. The limit is ${MAX_BLOBS}.`);
    return [];
  }
  const out: Row[] = [], names = new Set<string>();
  for (const b of value as Row[]) {
    const name = text(b.name);
    if (!name) errs.push("Every blob needs a name.");
    else if (names.has(name)) errs.push(`Two blobs are named ${name}.`);
    if (name) names.add(name);
    const label = name || "without a name";
    let kind: string | null = null;
    if (b.kind !== undefined && b.kind !== null) {
      if (typeof b.kind === "string" && store.KINDS.has(b.kind)) kind = b.kind;
      else errs.push(`Blob ${label} has kind ${JSON.stringify(b.kind)}. Use one of ${store.KIND_LIST}.`);
    }
    const given = ["text", "base64", "sha256"].filter((k) => k in b);
    if (given.length !== 1) {
      errs.push(`Blob ${label} needs text, base64 or sha256, not several or none.`);
      continue;
    }
    let mediaType = b.media_type;
    const typeOk = () => {
      // The first writer's media type is the one GET /blobs sends, so it has to be a valid header value.
      if (mediaType === undefined || mediaType === null) return true;
      if (typeof mediaType === "string" && MEDIA_TYPE_RE.test(mediaType.toLowerCase()) && !store.isReserved(mediaType)) {
        mediaType = mediaType.toLowerCase();
        return true;
      }
      errs.push(`Blob ${label} needs a media_type like text/markdown, not ${JSON.stringify(mediaType)}.`);
      return false;
    };
    const safeName = name ? redactText(name)[0] : name;
    if (given[0] === "sha256") {
      if (typeof b.sha256 !== "string" || !store.SHA_RE.test(b.sha256)) {
        errs.push(`Blob ${label} has a sha256 that isn't 64 hex digits.`);
        continue;
      }
      typeOk();
      out.push({ name: safeName, kind, media_type: mediaType ?? null, sha256: b.sha256, cited: true });
      continue;
    }
    let data: Uint8Array, defaultType: string;
    if ("text" in b) {
      if (typeof b.text !== "string") {
        errs.push(`Blob ${label} has text that isn't a string.`);
        continue;
      }
      data = new TextEncoder().encode(redactText(b.text)[0]);
      defaultType = "text/plain";
    } else {
      const decoded = b64decode(b.base64);
      if (!decoded) {
        errs.push(`Blob ${label} has base64 that doesn't decode.`);
        continue;
      }
      data = decoded;
      defaultType = "application/octet-stream";
    }
    if (data.length > MAX_BLOB_BYTES) errs.push(`Blob ${label} is ${data.length} bytes. The limit is ${MAX_BLOB_BYTES}.`);
    if (!typeOk()) continue;
    mediaType = mediaType ?? defaultType;
    // Text sent as base64 (including UTF-8 text disguised under a binary media type) gets the same redaction as text.
    const asText = "base64" in b ? store.utf8(data) : null;
    if (asText !== null && (store.isText(mediaType) || !asText.includes("\0"))) {
      const [redacted, found] = redactText(asText);
      if (store.isText(mediaType) || found.length) data = new TextEncoder().encode(redacted);
    }
    out.push({ name: safeName, kind: kind ?? store.kindOf(mediaType, safeName ?? ""), media_type: mediaType, content: data, sha256: await sha256(data) });
  }
  const total = out.reduce((n, b) => n + (b.content?.length ?? 0), 0);
  if (total > MAX_BLOBS_BYTES) errs.push(`The blobs add up to ${total} bytes. The limit for one entry is ${MAX_BLOBS_BYTES}.`);
  return out;
}

// ---------------------------------------------------------------- checks against the graph, then the write
/** The invariants that need the graph: targets exist, the project is a project, and supersession never hides an
 * entry from anyone who could see it before. */
async function check(db: Sql, e: Row, agentScope: AgentScope = null) {
  const supersedes: string[] = e.supersedes;
  const targets = [...new Set([e.project, ...e.links.map(([, to]: string[]) => to), ...e.supersedes].filter(Boolean))];
  // A note this agent can't read (access groups) is no note to it: it can't link to, file under or supersede it, and the
  // refusal reads the same as for an id that doesn't exist.
  const known: Record<string, Row> = Object.fromEntries(
    (await db`select id, readers, pattern, authority, scope, category, context, transferability, project_slug, access_project, computer
      from memory.entry_agent_live where owner_id = memory.owner_default() and id = any(${targets}::text[])`)
      .filter((r) => entryReadable(agentScope, r)).map((r) => [r.id, r]),
  );
  const errs: string[] = [];
  const p = e.project;
  if (p !== null && !(p in known)) {
    errs.push(e.scope.startsWith("run:")
      ? `Project ${p} doesn't exist. Create the run's project entry first, with pattern projects and scope ${e.scope}.`
      : `Project ${p} doesn't exist.`);
  } else if (p !== null && known[p].pattern !== "projects") {
    errs.push(`${p} is a ${known[p].pattern} entry, not a project.`);
  } else if (p !== null && !canReadEntry(agentScope, known[p])) {
    errs.push(`Project ${p} is outside your permissions.`);
  }
  for (const [t, to] of e.links) if (!(to in known)) errs.push(`Dangling link: ${t} ${to}, which doesn't exist.`);
  for (const old of e.supersedes) {
    const o = known[old];
    if (!o) {
      errs.push(`Can't supersede ${old}: it doesn't exist.`);
      continue;
    }
    if (!canReadEntry(withoutHandoffs(agentScope), o)) {
      errs.push(canReadEntry(agentScope, o) ? `Can't supersede ${old}: it was handed to you to read. Write a new note and link it: links: [{type: "relates", to: "${old}"}].`
        : `Can't supersede ${old}: it is outside your permissions.`);
      continue;
    }
    if (RANK[o.authority] > RANK[e.authority]) {
      errs.push(`${e.authority === "observed" ? "An" : "A"} ${e.authority} entry can't supersede ${o.authority} ${old}.`);
    }
    if (e.scope.startsWith("run:") && o.scope !== e.scope) {
      errs.push(`A ${e.scope} entry can only supersede entries in ${e.scope}, and ${old} is in ${o.scope}.`);
    }
  }
  // A replacement is read by exactly who reads what it replaces. Wider would open a restricted note, and narrower would hide an
  // open one from everyone else, since a replaced note is no longer current. Only the owner changes who reads a note.
  e.policy = policyOf(e.readers, e.readersGroup !== undefined ? e.readersGroup : await activeGroup(db, e.readers));
  const old = supersedes.filter((id) => id in known);
  if (agentScope && old.length) {
    const policies = await policiesOf(db, old), had = old.map((id) => policies.get(id) ?? OPEN);
    const keys = new Set(had.map((p) => p.key));
    // @author on the replacement would mean its writer, so another agent the person let in could take the note from its author.
    const own = keys.has("@author") && !agentScope.anonymous
      ? new Set((await db`select entry_id from memory.entry_provenance where owner_id = memory.owner_default() and entry_id = any(${old}::text[])
          and agent = ${agentScope.name} and device = ${agentScope.principal ?? null}`).map((r) => String(r.entry_id)))
      : new Set<string>();
    const others = old.filter((id, i) => had[i].key === "@author" && !own.has(id));
    if (others.length) {
      errs.push(`Can't supersede ${others.join(", ")}: only the agent that wrote ${others.length > 1 ? "them" : "it"} can replace ${others.length > 1 ? "them" : "it"}.`);
    } else if (keys.size > 1) {
      errs.push("The notes this supersedes have different readers, so one note can't replace them all. Replace them one at a time.");
    } else if (e.readersGiven && !keys.has(e.policy.key)) {
      errs.push(`A replacement keeps the readers of the note it supersedes: ${old.join(", ")} ${old.length > 1 ? "are" : "is"} ` +
        `${known[old[0]].readers ? `for ${known[old[0]].readers}` : "open to all your agents"}. Leave readers out. Only the person changes who can read a note.`);
    } else {
      e.readers = known[old[0]].readers ?? null;
      // What every note it replaces grants, as insert() copies it.
      e.policy = { key: had[0].key, grants: new Set([...had[0].grants].filter((g) => had.every((p) => p.grants.has(g)))) };
      e.keepsPolicyOf = e.readers === null ? [] : old;
    }
  }
  const s = e.source;
  if (!(s.kind && s.title) && !(await db`select 1 from memory.source where owner_id = memory.owner_default() and id = ${s.id}`).length) {
    errs.push(`Source ${s.id} is new, so it needs a kind and a title.`);
  }
  // A file only restricted notes hold stays with who reads them. Cited anywhere wider, it's a file memory doesn't have.
  for (const b of e.blobs) if (b.policies && !covers(b.policies, e.policy)) errs.push(noBlob(b.sha256));
  if (errs.length) throw new Refused(errs.join("\n"));
}

export const noBlob = (sha: string) => `memory has no blob ${sha}. Send the file with upload_blob and PUT it before citing its sha256.`;

/** Who reads an item. key is comparable: open, @author, the id of the group it names, or gone when that group is no more. grants is
 * everything that opens a restricted one, as entry_grant has it, the credentials the owner let in one by one included. */
export type Policy = { key: string; grants: Set<string> };
export const OPEN: Policy = { key: "open", grants: new Set() };
export const policyOf = (readers: string | null | undefined, groupId: string | null | undefined, grants?: string[]): Policy =>
  !readers ? OPEN : readers === "@author" ? { key: readers, grants: new Set(grants ?? [readers]) }
    : groupId ? { key: String(groupId), grants: new Set(grants ?? [`group:${groupId}`]) } : { key: "gone", grants: new Set(grants ?? []) };

/** The group a readers value names right now, by id. */
export async function activeGroup(db: Sql, readers: string | null | undefined): Promise<string | null> {
  if (!readers || readers === "@author") return null;
  const [g] = await db`select id from memory.access_group where owner_id = memory.owner_default() and name = ${readers} and deleted_at is null`;
  return g ? String(g.id) : null;
}

/** The policy of each restricted note among these, by id. A note that isn't in the answer is open. */
export async function policiesOf(db: Sql, ids: string[]): Promise<Map<string, Policy>> {
  if (!ids.length) return new Map();
  return new Map((await db`select p.entry_id, p.readers, p.group_id, array(select g.source from memory.entry_grant g
        where g.owner_id = p.owner_id and g.entry_id = p.entry_id) as grants
      from memory.entry_access_policy p where p.owner_id = memory.owner_default() and p.entry_id = any(${ids}::text[]) and p.readers is not null`)
    .map((p) => [String(p.entry_id), policyOf(p.readers, p.group_id, p.grants)]));
}

/** Whether a file held by items read under `held`, each of which the citer reads, may go into its item read under `policy`: an open
 * item holds it, or everyone the new item lets in is let into one that does. @author is the citer itself. */
export const covers = (held: Policy[], policy: Policy) => held.some((h) => h.key === "open") ||
  (policy.key !== "open" && policy.key !== "gone" && held.some((h) => [...policy.grants].every((g) => g === "@author" || h.grants.has(g))));

const archived = (id: string) => new Refused(`Entry ${id} is in the archive already, so nothing new can be written under its id. Write a new note in other words.`);

/** True when this payload already landed. Refused when its id holds an entry with different content, or one that is archived. */
async function landed(db: Sql, e: Row) {
  const [row] = await db`select payload_sha256, readers from memory.entry where owner_id = memory.owner_default() and id = ${e.id}`;
  if (!row) {
    // The archive took the note with this id, or the person decided who reads it. Written again, it would come back as this payload
    // says, open to everyone, whatever they decided since.
    const [kept] = await db`select 1 from memory.entry_access_policy where owner_id = memory.owner_default() and entry_id = ${e.id}`;
    if (kept) throw archived(e.id);
    return false;
  }
  if (row.payload_sha256 !== e.digest) throw new Refused(`Entry ${e.id} already exists. Write a new entry that supersedes it.`);
  e.readers = row.readers ?? null;
  return true;
}

/** The kind a note is stored as, with its starting strength. A claimed fact is stored as one only when its evidence quote
 * is in the event it cites, and an agent's claim to quote Wen only when the event is one of his prompts. A claim that fails
 * the check becomes an observation, and `verified` says it failed. With no claim, the writer's evidence decides: a quote of
 * Wen is wen, and anything else an observation. */
export async function classify(db: Sql, e: Row, caller: string) {
  const claimed: string = e.kind ?? (caller === "runtime" && e.evidence_kind === "quote" ? "wen" : "observation");
  let kind = claimed, verified: boolean | null = null;
  // The runtime token (the groomer, clyde-flow) may name Wen's words without an event. An agent has to cite one.
  if (claimed === "fact" || (claimed === "wen" && (caller === "agent" || e.evidence_event !== null))) {
    // Redaction markers prove nothing, so a quote that is mostly markers can't verify.
    const bare = squash(e.evidence.replace(/\[redacted:[^\]]*\]/g, ""));
    const verdict = bare.length < MIN_QUOTE ? null : await verifyEvidence(db, e.evidence_event, e.evidence);
    verified = Boolean(verdict?.ok && verdict.event.event === (claimed === "wen" ? "UserPromptSubmit" : "PostToolUse"));
    if (!verified) kind = "observation";
  }
  return { kind, verified, ...START[kind] };
}

/** The projects entry an agent's notes hang off when it names none. Made once, and settled: it isn't a claim. */
async function ensureNotesProject(db: Sql, e: Row) {
  if (!e.notesProject) return;
  const s = e.source, who = e.project.slice("notes-".length);
  const evidence = `memory made this the first time ${who} remembered a note with no project of its own.`;
  await db`insert into memory.source (id, kind, title, uri, date) values (${s.id}, ${s.kind}, ${s.title}, ${s.uri}, current_date)
    on conflict (owner_id, id) do nothing`;
  await db`insert into memory.entry (id, pattern, title, body, authority, scope, sensitivity, lang, valid_from, source_id,
      evidence_kind, evidence, evidence_sha256, project, origin, kind, confidence, chances_left, category)
    values (${e.project}, 'projects', ${`Notes by ${who}`}, ${`Notes ${who} wrote through remember with no project of their own.`},
      'draft', 'global', 'normal', 'en', ${today()}, ${s.id}, 'summary', ${evidence}, ${await sha256(evidence)}, ${e.project},
      'runtime', 'observation', ${START.observation.confidence}, 0, 'product')
    on conflict (owner_id, id) do nothing`;
}

/** Insert every row. False when another write took the id first. A new blob's file in Storage moves from incoming/ to its
 * sha256 only after the entry is in, so a refusal of the note leaves the upload where a retry can find it. */
async function insert(db: Sql, e: Row) {
  const s = e.source;
  await db`insert into memory.source (id, kind, title, uri, date) values (${s.id}, ${s.kind}, ${s.title}, ${s.uri}, current_date)
    on conflict (owner_id, id) do nothing`;
  const inserted = await db`insert into memory.entry (id, pattern, title, body, authority, scope, sensitivity, lang, valid_from,
      source_id, evidence_kind, evidence, evidence_sha256, project, origin, payload_sha256, kind, confidence, chances_left,
      evidence_event, verified, category, context, transferability, project_slug, computer, readers)
    values (${e.id}, ${e.pattern}, ${e.title}, ${e.body}, ${e.authority}, ${e.scope}, ${e.sensitivity}, ${e.lang},
      ${e.valid_from}, ${s.id}, ${e.evidence_kind}, ${e.evidence}, ${await sha256(e.evidence)}, ${e.project ?? e.id},
      'runtime', ${e.digest}, ${e.kind}, ${e.confidence}, ${e.chances}, ${e.evidence_event}, ${e.verified},
      ${e.category}, ${e.context}, ${e.transferability}, ${e.project_slug ?? null}, ${e.computer ?? null}, ${e.readers ?? null})
    on conflict (owner_id, id) do nothing returning id`;
  if (!inserted.length) return false;
  if (e.readers && e.readers !== "@author" && e.readersGroup !== undefined) {
    await db`update memory.entry_access_policy set group_id = ${e.readersGroup}::uuid where owner_id = memory.owner_default() and entry_id = ${e.id}`;
    await db`delete from memory.entry_grant where owner_id = memory.owner_default() and entry_id = ${e.id}`;
    if (e.readersGroup) await db`insert into memory.entry_grant (entry_id, source) values (${e.id}, ${`group:${e.readersGroup}`})`;
  }
  // The trigger grants by the group's name as it is now. A replacement gets what the old note has: the same group, even one that is
  // gone, and the credentials the owner let in one by one, if every note it replaces lets them in. A yes to a request opened the note that
  // was asked for and not what replaces it.
  if (e.keepsPolicyOf?.length) {
    await db`update memory.entry_access_policy n set group_id = o.group_id from memory.entry_access_policy o
      where n.owner_id = memory.owner_default() and n.entry_id = ${e.id} and o.owner_id = n.owner_id and o.entry_id = ${e.keepsPolicyOf[0]}`;
    await db`delete from memory.entry_grant where owner_id = memory.owner_default() and entry_id = ${e.id}`;
    await db`insert into memory.entry_grant (entry_id, source) select ${e.id}, source from memory.entry_grant
      where owner_id = memory.owner_default() and entry_id = any(${e.keepsPolicyOf}::text[]) and access_request_id is null group by source having count(*) = ${e.keepsPolicyOf.length}`;
  }
  const all: [string, string][] = [
    ...(e.project ? [["part_of", e.project] as [string, string]] : []),
    ...e.supersedes.map((old: string): [string, string] => ["supersedes", old]),
    ...e.links,
  ];
  for (const [t, to] of all) await db`insert into memory.link (src, dst, type) values (${e.id}, ${to}, ${t})`;
  for (const b of e.blobs) {
    await db`insert into memory.entry_blob (entry_id, name, sha256, kind) values (${e.id}, ${b.name}, ${b.sha256}, ${b.kind})`;
  }
  // R41: where it came from. The folder and repo are the ones the session's hook reported, if it has.
  if (e.prov) {
    await db`insert into memory.entry_provenance (entry_id, device, agent, agent_context, repo, cwd, session, run_scope)
      select ${e.id}::text, ${e.prov.device}::text, ${e.prov.agent}::text, ${e.prov.context}::text, s.repo, s.cwd, ${e.prov.session}::text,
        ${String(e.scope).startsWith("run:") ? e.scope : null}::text
      from (select 1) one left join memory.mcp_session s on s.owner_id = memory.owner_default() and s.id = ${e.prov.session}::text
      on conflict (owner_id, entry_id) do nothing`;
  }
  return true;
}

class Retry extends Error {}

const SHAPE = (b: Row) => ({ name: b.name, sha256: b.sha256, kind: b.kind, size: b.size });

const overQuota = (need: number, used: number, cap: number) => {
  const limits = fileLimits();
  return new Refused(limits.total !== null ? storageFull(need, used, limits)
    : memoryFull(need, used, cap));
};

/** Settle each artifact cited by sha256. A file sent with upload_blob is checked against what upload_blob was told (size, then
 * hash, then secrets in its text), and a file that fails is deleted. A sha256 with no file waiting is a blob memory already
 * holds, but only one some non-private entry attaches: a private blob can't be cited by hash, since that would tell anyone who
 * guessed the file that memory has it. */
async function resolveCited(blobs: Row[], principal: string, agentScope: AgentScope, mail: Mailboxes) {
  const cited: Row[] = blobs.filter((b: Row) => b.cited), limits = fileLimits();
  if (!cited.length) return;
  const shas = cited.map((b) => b.sha256);
  const waiting = new Map((await sql`select sha256, size, media_type, upload_id from memory.upload
    where principal = ${principal} and sha256 = any(${shas}::text[])`).map((r) => [r.sha256 as string, r]));
  const blobRows = await sql`select b.sha256, b.size, b.media_type, b.stored,
      n.id, n.readers, n.sensitivity, n.category, n.context, n.transferability, n.project_slug, n.access_project, n.computer, n.pattern, n.scope
    from memory.blob b
    left join memory.entry_blob x on x.owner_id = b.owner_id and x.sha256 = b.sha256
    left join memory.entry_agent_live n on n.owner_id = x.owner_id and n.id = x.entry_id
    where b.owner_id = memory.owner_default() and b.sha256 = any(${shas}::text[])`;
  // A file a mask covers can't be cited: the new note would hand its original to every agent. It reads as one memory doesn't hold.
  const covered = await maskedCopies(sql, shas);
  const held = new Map<string, Row>();
  const policies = await policiesOf(sql, blobRows.map((r) => r.id).filter(Boolean) as string[]);
  for (const r of blobRows) {
    const prev = held.get(r.sha256 as string) ?? { sha256: r.sha256, size: r.size, media_type: r.media_type, stored: r.stored, public: false, policies: [] as Policy[] };
    if (r.sensitivity && r.sensitivity !== "private" && !covered.has(r.sha256) && canReadEntry(agentScope, r)) {
      prev.public = true;
      prev.policies.push(policies.get(String(r.id)) ?? OPEN);
    }
    held.set(r.sha256 as string, prev);
  }
  for (const m of await heldByMessages(sql, shas.filter((sha) => held.has(sha) && !covered.has(sha)), agentScope, mail)) {
    const row = held.get(m.sha256)!;
    row.public = true;
    row.policies.push(policyOf(m.readers, m.readers_group));
  }
  sumWithin(blobs.map((b) => b.content?.length ?? Number(waiting.get(b.sha256)?.size ?? (held.get(b.sha256)?.public ? held.get(b.sha256)!.size : 0))));
  const drop = (sha: string) => sql`delete from memory.upload where principal = ${principal} and sha256 = ${sha}`;
  for (const b of cited) {
    const up = waiting.get(b.sha256), row = held.get(b.sha256);
    // A batch of the archive, or an upload announced as one: no note can hold it.
    if (store.isReserved(up?.media_type) || store.isReserved(row?.media_type)) throw new Refused(noBlob(b.sha256));
    const declared = up?.media_type ?? (row?.public ? row.media_type : null);
    if (declared && !limits.anyFile && store.looksBinary({ ...b, media_type: declared })) throw new Refused(textOnly(b.name, declared, limits));
    let checked: store.Checked | null = null;
    if (up && store.storageOn()) {
      const legacy = !up.upload_id;
      if (legacy) {
        [up.upload_id] = (await sql`update memory.upload set upload_id = gen_random_uuid() where principal = ${principal} and sha256 = ${b.sha256}
          returning upload_id`).map((r) => r.upload_id);
      }
      try {
        checked = await store.inspectUpload({ ...up, legacy } as store.Upload, limits);
      } catch (err) {
        if (!(err instanceof store.BlobError)) throw err;
        await drop(b.sha256);
        throw new Refused(err.message);
      }
    }
    if (checked) {
      const found = checked.text === null ? [] : redactText(checked.text)[1];
      if (found.length) {
        if (await takeUpload(sql, principal, b.sha256)) await discard([checked.staging]);
        throw new Refused(`Blob ${b.name} has secrets or identifiers in it (${[...new Set(found)].join(", ")}), so memory deleted the ` +
          `upload. Take them out and upload it again.`);
      }
      Object.assign(b, { media_type: checked.media_type, size: checked.size, text: checked.text, uploaded: true, staging: checked.staging, existing: Boolean(row), stored: "storage" });
    } else if (row?.public) {
      if (!limits.anyFile && !await isStoredText(b.sha256)) throw new Refused(notText(b.name, limits));
      Object.assign(b, { media_type: row.media_type, size: row.size, existing: true, stored: row.stored, ...(agentScope ? { policies: row.policies } : {}) });
    } else {
      throw new Refused(noBlob(b.sha256));
    }
    b.kind ??= store.kindOf(b.media_type, b.name ?? "");
  }
}

/** The blobs a landed entry already holds, in the shape remember answers with. */
async function blobsOf(id: string) {
  return (await sql`select x.name, x.sha256, x.kind, x.size from ${agentFiles(sql)} x where x.entry_id = ${id} order by x.name`).map(SHAPE);
}

const discard = async (keys: string[]) => {
  await store.removeStaged(await store.writerOwner(), ...keys).catch((err) => console.error("discarded upload:", err));
};

const sumWithin = (sizes: number[]) => {
  const total = sizes.reduce((n, s) => n + s, 0);
  if (total > store.MAX_ITEM_FILE_BYTES) {
    throw new Refused(`These files add up to ${total} bytes. One note or message carries at most ${store.MAX_ITEM_FILE_BYTES}. Split them up.`);
  }
};

export async function isStoredText(sha: string): Promise<boolean> {
  const [b] = await sql`select stored, content, size from memory.blob where owner_id = memory.owner_default() and sha256 = ${sha}`;
  if (!b || Number(b.size) > store.SCAN_MAX) return false;
  const bytes = b.stored === "db" ? b.content : store.storageOn() ? await store.get(sha) : null;
  return bytes !== null && store.plainText(bytes) !== null;
}

export async function readyFiles(files: Row[], principal: string, agentScope: AgentScope, mail: Mailboxes) {
  if (!files.length) return;
  const limits = fileLimits();
  for (const b of files) {
    if (b.cited) continue;
    if (b.content.length >= limits.maxFile) throw new Refused(tooBig(b.name, b.content.length, limits));
    if (limits.anyFile) continue;
    if (store.looksBinary(b as { media_type: string })) throw new Refused(textOnly(b.name, b.media_type, limits));
    if (store.plainText(b.content) === null) throw new Refused(notText(b.name, limits));
  }
  sumWithin(files.map((b) => b.content?.length ?? 0));
  await resolveCited(files, principal, agentScope, mail);
  for (const b of files) {
    if (b.cited) continue;
    const text = store.isText(b.media_type) ? store.utf8(b.content) : null;
    b.size = b.content.length;
    b.text = text;
    b.stored = store.storageOn() && (text === null || b.size > store.INLINE_MAX) ? "storage" : "db";
  }
}

export class FileWrite {
  private readonly uploads: Row[];
  private readonly staged: string[] = [];
  constructor(private readonly files: Row[], private readonly principal: string) {
    this.uploads = files.filter((b) => b.uploaded);
  }

  private async present(db: Sql) {
    const rows = await db`select sha256, media_type from memory.blob
      where owner_id = memory.owner_default() and state <> 'missing' and sha256 = any(${this.files.map((b) => b.sha256)}::text[])`;
    // A batch some note held would no longer count as one (archive.ts), and its notes would be gone.
    const batch = rows.find((r) => store.isReserved(r.media_type));
    if (batch) throw new Refused(noBlob(String(batch.sha256)));
    return new Set(rows.map((r) => r.sha256 as string));
  }

  private async room(db: Sql) {
    if (!this.files.length) return;
    const have = await this.present(db);
    for (const b of this.files) {
      const gone = b.existing && !have.has(b.sha256);
      if (gone && b.cited && !b.uploaded) throw new Refused(noBlob(b.sha256));
      if (gone && b.stored === "storage" && !b.staging) throw new Clearing();
      b.existing = have.has(b.sha256);
    }
    const fresh = new Map(this.files.filter((b) => !b.existing).map((b) => [b.sha256, Number(b.size)]));
    const need = [...fresh.values()].reduce((n, size) => n + size, 0);
    if (!need) return;
    const { used, cap } = await store.quota(db, fileLimits(), { principal: this.principal, shas: this.uploads.map((b) => b.sha256) });
    if (used + need > cap) throw overQuota(need, used, cap);
  }

  async stage() {
    await this.room(sql);
    for (const b of this.files) {
      if (b.cited || b.existing || b.stored !== "storage") continue;
      b.staging = await store.stage(await store.writerOwner(), b.media_type, b.content);
      this.staged.push(b.staging);
    }
  }

  async save(tx: Sql) {
    if (!this.files.length) return;
    await store.lockQuota(tx);
    await reclaim(tx, this.files.map((b) => b.sha256));
    await this.room(tx);
    const fresh = this.files.filter((b) => !b.existing), mine = new Map<string, boolean>();
    for (const b of fresh) {
      if (!b.uploaded) continue;
      if (!mine.has(b.sha256)) mine.set(b.sha256, await takeUpload(tx, this.principal, b.sha256));
      if (!mine.get(b.sha256)) throw new Refused(noBlob(b.sha256));
    }
    if (fresh.length) await unmark(tx, fresh.map((b) => b.sha256));
    for (const b of fresh) {
      const staging = b.stored === "storage" ? b.staging : null;
      await tx`insert into memory.blob (sha256, media_type, size, content, stored, state, staging_key)
        values (${b.sha256}, ${b.media_type}, ${b.size}, ${b.stored === "db" ? b.content : null}, ${b.stored}, ${staging ? "pending" : "stored"}, ${staging})
        ${store.overMissing(tx)}`;
    }
  }

  async finish() {
    if (!this.files.some((b) => b.staging)) return;
    const owner = await store.writerOwner();
    for (const b of this.uploads) await takeUpload(sql, this.principal, b.sha256);
    const ours = new Map(this.files.filter((b) => b.staging).map((b) => [b.staging as string, b.sha256 as string]));
    afterCommit(async () => {
      for (const [staging, sha] of ours) await settleOrDrop(owner, sha, staging).catch((e) => console.error("new file:", (e as Error).message));
    });
  }

  async abandon(withUploads: boolean) {
    if (this.staged.length) await discard(this.staged);
    if (!withUploads) return;
    for (const b of this.uploads) if (await takeUpload(sql, this.principal, b.sha256)) await discard([b.staging]);
  }
}

const takeUpload = async (db: Sql, principal: string, sha: string) =>
  (await db`delete from memory.upload where owner_id = memory.owner_default() and principal = ${principal} and sha256 = ${sha} returning 1`).length > 0;

async function settleOrDrop(owner: string, sha: string, staging: string) {
  const [row] = await root`select staging_key from memory.blob where owner_id = ${owner}::uuid and sha256 = ${sha}`;
  if (row?.staging_key === staging) await store.settleFile(owner, sha);
  else await store.removeStaged(owner, staging);
}

/** A note the owner forgot or erased can't be sent again. The answer is the one any note memory can't keep gets, so a resend tells
 * nobody that it was ever here. */
const UNSAVED = "memory can't keep this note. Write it in your own words if it still matters.";
async function withheld(db: Sql, id: string) {
  const [r] = await db`select exists (select 1 from memory.forgotten_entry where owner_id = memory.owner_default() and entry_id = ${id} and restored_at is null)
    or exists (select 1 from memory.redact_tombstone where owner_id = memory.owner_default() and mode = 'entry' and id_sha256 = ${idSha(id)}) as gone`;
  if (r.gone) throw new Refused(UNSAVED);
}

/** Files about to be written again, taken off the owner's list of files to delete. Holds each file's lock to the end of the transaction, so a sweep that is
 * counting who uses it waits and then sees the new row. One being deleted this moment can't be saved until that is over. */
export async function reclaim(db: Sql, shas: string[], owner: string | null = null) {
  const o = owner ? db`${owner}::uuid` : db`memory.owner_default()`;
  for (const sha of [...new Set(shas)].sort()) {
    await db`select pg_advisory_xact_lock(hashtext(${o}::text), hashtext(${sha}))`;
    const [listed] = await db`select id, claimed_until > now() as claimed from memory.pending_storage_delete
      where owner_id = ${o} and sha256 = ${sha} and bucket_which = 'final'`;
    if (listed && !listed.claimed) await db`delete from memory.pending_storage_delete where id = ${listed.id}`;
    if (listed?.claimed) throw new Clearing();
  }
}
/** A file that is being deleted this moment. */
export class Clearing extends Refused {
  constructor() {
    super("memory is still clearing an older copy of one of these files. Send it again in a few minutes.");
  }
}
/** Files someone saves anew are kept by later restores again. */
export const unmark = (db: Sql, shas: string[]) =>
  db`delete from memory.redact_tombstone where owner_id = memory.owner_default() and id_sha256 = any(${shas.map(fileSha)}::text[])`;

/** Write one entry as `caller`, agent or runtime. Returns {id, blobs, embedded}. Throws Refused, having written
 * nothing, when the payload breaks an invariant. Sending the same payload again returns its entry. The embedding
 * sync picks the entry up after the response. `principal` is the device that cites an upload_blob file. */
/** What memory knows about a write besides the payload (R41): the agent that made it, that agent's work context, the MCP session,
 * and `profile`, the registered agent's one-line description for the note's source. The device is the principal. None of it
 * comes from the caller's payload. */
export type Origin = {
  agent: string;
  context: string | null;
  session: string | null;
  profile?: string | null;
  computer?: string | null;
  projects?: string[];
  repo?: string | null;
  agentScope?: AgentScope;
  mailboxes?: Mailboxes;
  /** R42: false when the owner's plan has no artifacts, so a long body is refused rather than moved to one. */
  overflow?: boolean;
  /** R16: false skips the near-duplicate check. */
  nearDup?: boolean;
  /** Access groups: who may read the note (a group, @author, or null for all), when the writer said. Left out, the note is
   * open, or keeps the readers of a restricted note it supersedes. */
  readers?: string | null;
  /** R50: why the owner's plan holds no more notes, or null, asked in the transaction that adds this one. */
  full?: (tx: Sql) => Promise<string | null>;
  /** The group readers named when it was set, for an item that takes another's readers: the name may be a new group's by now. */
  readersGroup?: string | null;
};

/** Resolve R70 category, context, transferability, project_slug, and computer without mutating the pre-digest payload. */
export function resolveEntryDefaults(
  e: Row,
  principal: string,
  origin: Origin | null,
  sessionRepo: string | null = null,
) {
  const category = e.category ?? DEFAULT_CATEGORY[e.pattern] ?? "general";
  const scopeStr = String(e.scope ?? "global");
  const projectSlug = e.project_slug ??
    (scopeStr.startsWith("repo:") ? normalizeProjectSlug(scopeStr.slice(5)) : null) ??
    normalizeProjectSlug(origin?.repo ?? sessionRepo) ??
    (origin?.projects?.length === 1 ? normalizeProjectSlug(origin.projects[0]) : null);
  const computer = e.computer ?? origin?.computer ?? (principal && principal !== "anyone" ? normalizeComputer(principal) : null);
  const callerRealm = origin?.context && ["work", "home", "hobby", "personal"].includes(origin.context) ? origin.context : null;

  let context: string;
  let transferability: string;
  if (e.context !== undefined && e.transferability !== undefined) {
    context = e.context;
    transferability = e.transferability;
  } else if (e.transferability !== undefined) {
    transferability = e.transferability;
    context = transferability === "general" ? "general" : (callerRealm ?? "general");
  } else if (e.context !== undefined) {
    context = e.context;
    transferability = context === "general" ? "general" : (projectSlug ? "project" : "context");
  } else if (scopeStr.startsWith("repo:") || projectSlug) {
    transferability = "project";
    context = callerRealm ?? "general";
  } else if (scopeStr === "global" && ["preferences", "recommendations", "references"].includes(e.pattern)) {
    context = "general";
    transferability = "general";
  } else if (callerRealm) {
    context = callerRealm;
    transferability = "context";
  } else {
    context = "general";
    transferability = "general";
  }

  return { category, context, transferability, project_slug: projectSlug, computer };
}

export async function remember(payload: unknown, caller: string, agentName = "agent", principal = "anyone", origin: Origin | null = null) {
  const e = await validate(payload, caller, agentName, origin?.profile ?? null, origin?.overflow !== false);
  e.prov = { device: principal, agent: origin?.agent ?? agentName, context: origin?.context ?? null, session: origin?.session ?? null };
  e.readersGiven = origin?.readers !== undefined;
  e.readers = origin?.readers ?? null;
  e.readersGroup = origin?.readersGroup;
  // R16: a resend answers as the first send did, near-duplicate line included.
  const similarTo = () => caller === "agent" && !e.supersedes.length && origin?.nearDup !== false
    ? stage("write_similar", () => nearDuplicate(e.id, origin?.agentScope ?? null)) : Promise.resolve(null);
  await stage("write_lookup", () => withheld(sql, e.id));
  if (await stage("write_lookup", () => landed(sql, e))) {
    return { id: e.id, blobs: await blobsOf(e.id), embedded: false, trimmed: e.trimmed ?? null, similar: await similarTo(), readers: e.readers as string | null };
  }
  // One nobody restricted has no policy, only its record. The ids are kept in memory once read, so this is one small query.
  // With a batch missing nobody knows whether the note is in it, restricted, so nothing is written until it can be read again.
  if (await stage("write_archive", () => archivedAlready(sql, e.id))) throw archived(e.id);
  let sessionRepo: string | null = origin?.repo ?? null;
  if (sessionRepo === null && origin?.session) {
    const [sess] = await sql`select repo from memory.mcp_session
      where owner_id = memory.owner_default() and id = ${origin.session}`;
    sessionRepo = sess?.repo ?? null;
  }
  Object.assign(e, resolveEntryDefaults(e, principal, origin, sessionRepo));
  if (e.transferability === "project" && !e.project_slug) {
    throw new Refused('transferability "project" requires project_slug (or a repo/single-project agent).');
  }
  if (e.transferability === "computer" && !e.computer) {
    throw new Refused('transferability "computer" requires computer (or a named device/agent computer).');
  }
  // Secrets and identifiers come out first. Then the judge reads what would be stored and can refuse it. A judge that
  // can't answer refuses too: memory fails closed. A private or confidential entry reaches a third-party model by its
  // title alone, so the judge reads only that, and its body rests on redaction.
  for (const f of ["title", "body", "evidence"]) e[f] = redactText(e[f])[0];
  // The quote check reads the redacted evidence, since the event it cites was stored redacted.
  const { chances, ...start } = await classify(sql, e, caller);
  Object.assign(e, start, { chances });
  await readyFiles(e.blobs, principal, origin?.agentScope ?? null, origin?.mailboxes ?? []);
  const files = new FileWrite(e.blobs, principal);
  const titleOnly = e.sensitivity === "private" || e.sensitivity === "confidential";
  let why: string | null;
  try {
    why = await stage("write_judge", () => screen(titleOnly ? e.title
      : [e.title, e.body, e.evidence, ...e.blobs.map((b: Row) => (b.text ?? "").slice(0, 4000))].join("\n\n")));
  } catch (err) {
    if (err instanceof OverBudget) throw new Refused(`memory won't take new notes this month: ${err.message}.`);
    throw new Refused(`memory couldn't screen this note right now (${(err as Error).message.slice(0, 80)}), so it wrote nothing. Try again later.`);
  }
  if (why) {
    // A refused note takes its uploads with it.
    await files.abandon(true);
    throw new Refused(why[0].toUpperCase() + why.slice(1));
  }
  try {
    await files.stage();
    try {
      await stage("write_save", () => sql.begin(async (tx) => {
        if (await landed(tx, e)) return;
        await ensureNotesProject(tx, e);
        await check(tx, e, origin?.agentScope ?? null);
        // The note limit's lock comes before the files' one in every save, so two saves can't each wait on the other.
        const full = await origin?.full?.(tx);
        if (full) throw new Refused(full);
        await files.save(tx);
        if (!(await insert(tx, e))) throw new Retry();
      }));
    } catch (err) {
      if (!(err instanceof Retry)) throw err;
      // A send of the same payload committed between the lookup and the insert. Answer with its entry.
      await landed(sql, e);
    }
  } catch (err) {
    // Erased while this write ran. Nothing of it stays: not the files it sent, nor the uploads it cited.
    const erased = (err as { code?: string }).code === "P0410";
    await files.abandon(erased);
    if (erased) throw new Refused(UNSAVED);
    throw err;
  }
  await files.finish();
  if (e.links.length || e.supersedes.length || e.project) forgetGraph();
  // R16: an agent's note that nearly repeats a recent one is named in the reply. A note that already supersedes skips it.
  const similar = await similarTo();
  return { id: e.id, blobs: e.blobs.map(SHAPE), embedded: false, trimmed: e.trimmed ?? null, similar, readers: e.readers as string | null };
}
