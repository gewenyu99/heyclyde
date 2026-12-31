// R70 (#75): pure permission, realm, project, computer, and category filtering engine.
// Used by search.ts, deep.ts, service.ts, quests.ts, write.ts, mcp.ts, and ui/data.ts so SQL pre-filtering,
// spreading graph filtering, JS post-checks, quests, and broadcasts enforce the exact same rules.
import type { Sql } from "./db.ts";
import {
  AGENT_CONTEXTS,
  AGENT_TYPES,
  type AgentScope,
  agentProjectsOf,
  allowedRealms,
  canonicalRealm,
  CATEGORY_RE,
  canReadEntry as coreCanReadEntry,
  effectiveAllowedRealms,
  ENTRY_CONTEXTS,
  entryReadable,
  type EntryFilter,
  type EntryMeta,
  hasFilter,
  messageAgentMatches,
  normalizeComputer,
  normalizeProjectSlug,
  PROJECT_SLUG_RE,
  projectMatches,
  type QuestMeta,
  questReadable,
  accessDeniedReason,
  TRANSFERABILITIES,
  withoutHandoffs,
} from "./core/permissions.ts";
import { questPermitted } from "./core/quest.ts";

export {
  accessDeniedReason,
  AGENT_CONTEXTS,
  AGENT_TYPES,
  agentProjectsOf,
  allowedRealms,
  canonicalRealm,
  CATEGORY_RE,
  effectiveAllowedRealms,
  ENTRY_CONTEXTS,
  entryReadable,
  hasFilter,
  messageAgentMatches,
  normalizeComputer,
  normalizeProjectSlug,
  PROJECT_SLUG_RE,
  projectMatches,
  questPermitted,
  questReadable,
  TRANSFERABILITIES,
  withoutHandoffs,
};
export type { AgentScope, EntryFilter, EntryMeta, QuestMeta };

/** The core rule, held to the raw project where a row carries it (access_project, from memory.entry_agent_live). A mask on a project's name
 * changes what agents are shown, never what they may read. A row without it is held to the project it shows. A project the caller asks for
 * is matched against the name it is shown, or a search could find out a masked one. */
export function canReadEntry(scope: AgentScope, entry: EntryMeta & { access_project?: string | null }, filter?: EntryFilter): boolean {
  if (entry.access_project === undefined) return coreCanReadEntry(scope, entry, filter);
  const asked = filter?.project?.trim();
  return coreCanReadEntry(scope, { ...entry, project_slug: entry.access_project }, filter && { ...filter, project: undefined }) &&
    (!asked || projectMatches(entry.project_slug, asked));
}

function sqlProjectMatch(db: Sql, col: any, target: string) {
  const s = target.trim().toLowerCase();
  if (s.includes("/")) {
    const base = s.split("/").pop()!;
    return db`(lower(${col}) = ${s} or (position('/' in ${col}) = 0 and lower(${col}) = ${base}))`;
  }
  return db`regexp_replace(lower(${col}), '^.*/', '') = ${s}`;
}

function orAll(db: Sql, parts: any[]) {
  return parts.slice(1).reduce((acc, p) => db`${acc} or ${p}`, parts[0]);
}

/** The readers rule (entryReadable) as SQL on an entry alias, or null for the owner, who reads everything. */
export function readersSql(db: Sql, alias: string, agent: AgentScope) {
  if (!agent) return null;
  if (!/^([a-z][a-z0-9_]*)?$/.test(alias)) throw new Error(`Invalid SQL alias ${alias}`);
  const col = (name: string) => db.unsafe(alias ? `${alias}.${name}` : name);
  if (agent.quarantined) return db`${col("readers")} is null`;
  return db`(${col("readers")} is null or ${col("id")} = any(${[...(agent.granted ?? [])]}::text[]))`;
}

/** The readers rule for a quest (questReadable) as SQL, or null for the owner. In every query that has a limit, so a quest the
 * agent can't read never takes a place on the page. */
export function questReadersSql(db: Sql, alias: string, agent: AgentScope) {
  if (!agent) return null;
  if (!/^([a-z][a-z0-9_]*)?$/.test(alias)) throw new Error(`Invalid SQL alias ${alias}`);
  const col = (name: string) => db.unsafe(alias ? `${alias}.${name}` : name);
  if (agent.quarantined) return db`${col("readers")} is null`;
  return db`(${col("readers")} is null or ${col("readers_group")} = any(${agent.groupIds ?? []}::uuid[])
    or (${!agent.anonymous}::boolean and ${col("readers")} = '@author' and ${col("posted_by")} = ${agent.name}::text and ${col("posted_device")} = ${agent.principal ?? null}::text)
    or ${col("id")} = any(${handedQuests(agent)}::bigint[]))`;
}

const handedQuests = (agent: NonNullable<AgentScope>) =>
  [...(agent.handed ?? [])].filter((id) => /^quest:\d{1,15}$/.test(id)).map((id) => Number(id.slice("quest:".length)));

/** `and <quest readers rule>`, or nothing for the owner. */
export function andQuestReadersSql(db: Sql, alias: string, agent: AgentScope) {
  const r = questReadersSql(db, alias, agent);
  return r ? db`and ${r}` : db``;
}

/** `and <this agent may read message m>`: the group the message carries, and the note or quest it's about as that stands now.
 * Nothing for the owner. */
export function andMessageReadersSql(db: Sql, agent: AgentScope) {
  if (!agent) return db``;
  const granted = agent.quarantined ? [] : [...(agent.granted ?? [])], groups = agent.quarantined ? [] : agent.groupIds ?? [];
  return db`and (m.readers is null or m.readers_group = any(${groups}::uuid[]) or m.about = any(${granted}::text[])
      or (m.readers = '@author' and exists (select 1 from memory.quest rq where rq.owner_id = m.owner_id
        and rq.id = case when m.about ~ '^quest:[0-9]{1,15}$' then substr(m.about, 7)::bigint end and ${questReadersSql(db, "rq", agent)})))
    and not exists (select 1 from memory.entry_access_policy ap where ap.owner_id = m.owner_id and ap.entry_id = m.about
      and ap.readers is not null and not (ap.entry_id = any(${granted}::text[])))
    and not exists (select 1 from memory.quest aq where aq.owner_id = m.owner_id
      and aq.id = case when m.about ~ '^quest:[0-9]{1,15}$' then substr(m.about, 7)::bigint end and not ${questReadersSql(db, "aq", agent)})`;
}

/** `and <readers rule>`, or nothing for the owner. */
export function andReadersSql(db: Sql, alias: string, agent: AgentScope) {
  const r = readersSql(db, alias, agent);
  return r ? db`and ${r}` : db``;
}

/** Parameterized SQL filter predicates matching canReadEntry(agent, entry, filter) 1-for-1. `project` is the column the access rules go by, the
 * raw project: access_project on the agents' views, project_slug on memory.entry itself. The filter goes by the slug agents are shown. */
export function entryWhereClauses(db: Sql, alias: string, agent: AgentScope, filter?: EntryFilter, project: "access_project" | "project_slug" = "project_slug"): any[] {
  if (!/^([a-z][a-z0-9_]*)?$/.test(alias)) throw new Error(`Invalid SQL alias ${alias}`);
  const col = (name: string) => db.unsafe(alias ? `${alias}.${name}` : name);
  const clauses: any[] = [];

  if (filter) {
    const fc = filter.category?.trim().toLowerCase();
    if (fc) {
      clauses.push(db`(${col("category")} = ${fc} or ${col("pattern")} = ${fc})`);
    }
    const fctx = filter.context?.trim().toLowerCase();
    if (fctx && fctx !== "all") {
      const r = canonicalRealm(fctx);
      if (r === "home") clauses.push(db`${col("context")} in ('home', 'personal')`);
      else clauses.push(db`${col("context")} = ${r}`);
    }
    const fproj = filter.project?.trim().toLowerCase();
    if (fproj) {
      clauses.push(db`(${col("project_slug")} is not null and ${sqlProjectMatch(db, col("project_slug"), fproj)})`);
    }
    const ftr = filter.transferability?.trim().toLowerCase();
    if (ftr) {
      clauses.push(db`${col("transferability")} = ${ftr}`);
    }
  }

  const readers = readersSql(db, alias, agent);
  if (readers) clauses.push(readers);
  if (agent) {
    const labels: any[] = [];
    const realms = effectiveAllowedRealms(agent);
    if (realms !== null) {
      labels.push(db`(${col("transferability")} = 'general' or ${col("context")} = 'general' or ${col("context")} = any(${[...realms]}::text[]))`);
    }

    if (agent.strictProjects) {
      const mine = agentProjectsOf(agent);
      if (mine.length === 0) {
        labels.push(db`${col("transferability")} <> 'project'`);
      } else {
        const projOr = orAll(db, mine.map((ap) => sqlProjectMatch(db, col(project), ap)));
        labels.push(db`(${col("transferability")} <> 'project' or (${col(project)} is not null and (${projOr})))`);
      }
    } else {
      labels.push(db`(${col("transferability")} <> 'project' or ${col(project)} is not null)`);
    }

    const myComp = agent.blockComputer ? null : (agent.computer ?? agent.principal)?.trim().toLowerCase() ?? null;
    if (myComp) {
      labels.push(db`(${col("transferability")} <> 'computer' or (${col("computer")} is not null and lower(${col("computer")}) = ${myComp}))`);
    } else {
      labels.push(db`${col("transferability")} <> 'computer'`);
    }

    const handed = [...(agent.handed ?? [])];
    if (handed.length) clauses.push(db`((${labels.slice(1).reduce((acc, c) => db`${acc} and ${c}`, labels[0])}) or ${col("id")} = any(${handed}::text[]))`);
    else clauses.push(...labels);
  }

  return clauses;
}

export function entryWhereSql(db: Sql, alias: string, agent: AgentScope, filter?: EntryFilter, project: "access_project" | "project_slug" = "access_project") {
  const clauses = entryWhereClauses(db, alias, agent, filter, project);
  if (!clauses.length) return db``;
  return clauses.reduce((acc, c) => db`${acc} and ${c}`, db``);
}

export function entryWhereStartSql(db: Sql, alias: string, agent: AgentScope, filter?: EntryFilter) {
  const clauses = entryWhereClauses(db, alias, agent, filter, "access_project");
  if (!clauses.length) return db``;
  return clauses.slice(1).reduce((acc, c) => db`${acc} and ${c}`, db`where ${clauses[0]}`);
}

/** Parameterized SQL filter predicates matching questReadable(agent, quest) and questPermitted(agent, quest, { project }) 1-for-1. */
export function questWhereSql(db: Sql, alias: string, agent: AgentScope, projectFilter?: string | null) {
  if (!/^([a-z][a-z0-9_]*)?$/.test(alias)) throw new Error(`Invalid SQL alias ${alias}`);
  const col = (name: string) => db.unsafe(alias ? `${alias}.${name}` : name);
  const clauses: any[] = [];

  const fproj = projectFilter?.trim().toLowerCase();
  if (fproj) {
    clauses.push(db`(${col("project")} is not null and ${sqlProjectMatch(db, col("project"), fproj)})`);
  }

  const readers = questReadersSql(db, alias, agent);
  if (readers) clauses.push(readers);
  if (agent) {
    const realms = effectiveAllowedRealms(agent);
    if (realms !== null) {
      clauses.push(db`(${col("context")} = 'both' or ${col("context")} = any(${[...realms]}::text[]))`);
    }

    const mine = agentProjectsOf(agent);
    if (agent.strictProjects) {
      if (mine.length === 0) {
        clauses.push(db`${col("project")} is null`);
      } else {
        const projOr = orAll(db, mine.map((ap) => sqlProjectMatch(db, col("project"), ap)));
        clauses.push(db`(${col("project")} is null or (${projOr}))`);
      }
    } else if (mine.length > 0) {
      const projOr = orAll(db, mine.map((ap) => sqlProjectMatch(db, col("project"), ap)));
      clauses.push(db`(${col("project")} is null or (${projOr}))`);
    }

    const myComp = agent.blockComputer ? null : (agent.computer ?? agent.principal)?.trim().toLowerCase() ?? null;
    if (myComp) {
      clauses.push(db`(${col("computer")} is null or lower(${col("computer")}) = ${myComp})`);
    } else {
      clauses.push(db`${col("computer")} is null`);
    }

    if (agent.agentType && agent.agentType !== "other") {
      clauses.push(db`(${col("agent_type")} is null or lower(${col("agent_type")}) = ${agent.agentType.trim().toLowerCase()})`);
    }
  }

  if (!clauses.length) return db``;
  return clauses.reduce((acc, c) => db`${acc} and ${c}`, db``);
}
