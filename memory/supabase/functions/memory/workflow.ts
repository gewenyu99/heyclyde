import { asTenant, type Row, type Sql, sql } from "./db.ts";
import { agentProjectsOf, type AgentScope, andQuestReadersSql, projectMatches } from "./permissions.ts";
import { checkpoint, type Progress } from "./quest-record.ts";
import { reads, type Who } from "./quests.ts";
import { redactText } from "./redact.ts";
import { Refused } from "./write.ts";
import {
  buildResumeBrief,
  canReadWorkflowRow,
  type DirectiveRow,
  normalizeRiskTier,
  normalizeSensitivity,
  observerRealmPermitted,
  operationIdFor,
  payloadSha256,
  realmMatchesScope,
  type ResumeBrief,
  type RiskTier,
  type SideEffectRow,
  type SideEffectStatus,
} from "./core/workflow.ts";

export type WorkflowErrorCode =
  | "STALE_FENCING_TOKEN"
  | "STALE_RESULT_REJECTED"
  | "SIDE_EFFECT_PAYLOAD_CONFLICT"
  | "SIDE_EFFECT_AMBIGUOUS_PENDING"
  | "POST_CORRECTION_IN_FLIGHT_EFFECT"
  | "SIDE_EFFECT_IN_FLIGHT_WAIT_TTL"
  | "REALM_ISOLATION_DENIED"
  | "READERS_GROUP_DENIED"
  | "QUEST_TERMINAL"
  | "QUEST_NOT_FOUND";

export class WorkflowConflictError extends Error {
  constructor(
    readonly code: WorkflowErrorCode,
    message: string,
    readonly status: number = 409,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "WorkflowConflictError";
  }
}

export class WorkflowAccessError extends Error {
  constructor(
    readonly code: "REALM_ISOLATION_DENIED" | "READERS_GROUP_DENIED",
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "WorkflowAccessError";
  }
}

function scopeOf(who: Who): AgentScope {
  if (who.scope !== undefined) return who.scope;
  return {
    name: who.name,
    context: who.context ?? "general",
    computer: who.computer ?? null,
    projects: who.repos?.length ? [...new Set([...who.repos, ...(who.projects ?? [])])] : (who.projects ?? []),
    agentType: who.agentType ?? "other",
    strictProjects: who.context === null || Boolean(who.strictProjects),
    sessionRepo: who.sessionRepo ?? null,
    principal: who.principal,
    groupIds: who.groupIds ?? [],
    granted: who.granted ?? new Set(),
    quarantined: Boolean(who.quarantined),
    anonymous: Boolean(who.anonymous),
    noAuthorMatch: Boolean(who.sharedUnregistered),
    sharedUnregistered: Boolean(who.sharedUnregistered),
  };
}

function handedQuestIds(scope: AgentScope): number[] {
  if (!scope?.handed) return [];
  return [...scope.handed]
    .filter((id) => /^quest:\d{1,15}$/.test(id))
    .map((id) => Number(id.slice("quest:".length)));
}

async function loadReadableQuest(db: Sql, who: Who, questId: number): Promise<Row> {
  const [q] = await db`select * from memory.quest where owner_id = memory.owner_default() and id = ${questId}`;
  if (!q) throw new WorkflowConflictError("QUEST_NOT_FOUND", `No quest #${questId}.`, 404);
  const scope = scopeOf(who);
  if (!realmMatchesScope(scope, q.context)) {
    throw new WorkflowAccessError("REALM_ISOLATION_DENIED", `Caller realm '${scope?.context ?? "unknown"}' cannot access '${q.context}' quest #${questId}.`);
  }
  if (!reads(who, q) || !canReadWorkflowRow(scope, q)) {
    throw new WorkflowAccessError("READERS_GROUP_DENIED", `Missing access to quest #${questId}.`);
  }
  return q;
}

function normalizeRealmKey(context: string | null | undefined): string {
  const c = (context ?? "personal").trim().toLowerCase();
  return c === "home" ? "personal" : c || "personal";
}

export async function findActiveDedupQuest(
  db: Sql,
  project: string | null,
  dedupKey: string,
  realm = "personal",
): Promise<Row | null> {
  const normalizedProject = (project ?? "").trim().toLowerCase();
  const normalizedRealm = normalizeRealmKey(realm);
  const [row] = await db`select * from memory.quest
    where owner_id = memory.owner_default()
      and coalesce(case when lower(context) = 'home' then 'personal' else lower(context) end, 'personal') = ${normalizedRealm}
      and coalesce(lower(project), '') = ${normalizedProject}
      and dedup_key = ${dedupKey}
      and state not in ('done', 'abandoned')
    limit 1`;
  return row ?? null;
}

export type InitialDirectiveInput = {
  questId: number;
  turnId?: string;
  directiveId?: string;
  content: string;
  summary: string;
  spec: Record<string, unknown>;
  sensitivity?: string;
  actor?: string;
};

export async function recordInitialDirective(who: Who, input: InitialDirectiveInput, db: Sql = sql) {
  await loadReadableQuest(db, who, input.questId);
  const sensitivity = normalizeSensitivity(input.sensitivity);
  if (!sensitivity) throw new Refused("sensitivity must be normal, private or confidential.");
  const content = redactText(input.content)[0];
  const summary = redactText(input.summary)[0].trim();
  if (!content.trim() || !summary || summary.length > 500) {
    throw new Refused("content and summary (1-500 chars) are required.");
  }
  const turnId = input.turnId?.trim() || `turn_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const directiveId = input.directiveId?.trim() || null;
  const actor = input.actor?.trim() || who.name;
  try {
    const [row] = await db`select memory.quest_record_initial_directive(
      ${input.questId}::bigint,
      ${actor},
      ${turnId},
      ${content},
      ${summary},
      ${db.json(input.spec as Parameters<Sql["json"]>[0])}::jsonb,
      ${directiveId},
      ${sensitivity}
    ) as result`;
    return row.result as {
      quest_id: number;
      turn_id: string;
      directive_id: string;
      directive_seq: number;
      epoch: number;
      event_seq: number;
    };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "P0409") throw new WorkflowConflictError("QUEST_TERMINAL", (err as Error).message, 409);
    if (code === "P0404") throw new WorkflowConflictError("QUEST_NOT_FOUND", (err as Error).message, 404);
    throw err;
  }
}

export type CorrectionInput = {
  questId: number;
  turnId?: string;
  parentTurnId?: string | null;
  directiveId?: string;
  content: string;
  summary: string;
  spec: Record<string, unknown>;
  sensitivity?: string;
  actor?: string;
};

export async function recordCorrection(who: Who, input: CorrectionInput, db: Sql = sql) {
  await loadReadableQuest(db, who, input.questId);
  const sensitivity = normalizeSensitivity(input.sensitivity);
  if (!sensitivity) throw new Refused("sensitivity must be normal, private or confidential.");
  const content = redactText(input.content)[0];
  const summary = redactText(input.summary)[0].trim();
  if (!content.trim() || !summary || summary.length > 500) {
    throw new Refused("content and summary (1-500 chars) are required.");
  }
  const turnId = input.turnId?.trim() || `turn_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const directiveId = input.directiveId?.trim() || null;
  const actor = input.actor?.trim() || who.name;
  try {
    const [row] = await db`select memory.quest_record_correction(
      ${input.questId}::bigint,
      ${actor},
      ${turnId},
      ${input.parentTurnId ?? null},
      ${content},
      ${summary},
      ${db.json(input.spec as Parameters<Sql["json"]>[0])}::jsonb,
      ${directiveId},
      ${sensitivity}
    ) as result`;
    return row.result as {
      quest_id: number;
      turn_id: string;
      old_directive_id: string | null;
      directive_id: string;
      directive_seq: number;
      epoch: number;
      fenced_claimer: string | null;
      fenced_session: string | null;
      event_seq: number;
    };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "P0409") throw new WorkflowConflictError("QUEST_TERMINAL", (err as Error).message, 409);
    if (code === "P0404") throw new WorkflowConflictError("QUEST_NOT_FOUND", (err as Error).message, 404);
    throw err;
  }
}

export type FenceCheckInput = {
  questId: number;
  epoch: number;
  directiveSeq?: number | null;
  attemptId?: string | null;
  actor?: string;
  eventKind?: "result_rejected_stale" | "side_effect_rejected_stale";
};

export type FenceCheckResult = {
  ok: boolean;
  code?: WorkflowErrorCode;
  epoch?: number;
  current_epoch?: number;
  current_directive_seq?: number;
  state?: string;
  reasons?: string[];
  event_seq?: number;
};

export async function checkFence(who: Who, input: FenceCheckInput, db: Sql = sql): Promise<FenceCheckResult> {
  await loadReadableQuest(db, who, input.questId);
  const actor = input.actor?.trim() || who.name;
  const kind = input.eventKind ?? "result_rejected_stale";
  const [row] = await db`select memory.quest_check_fence(
    ${input.questId}::bigint,
    ${input.epoch}::bigint,
    ${input.directiveSeq ?? null}::integer,
    ${actor},
    ${kind},
    ${input.attemptId ?? null}
  ) as result`;
  return row.result as FenceCheckResult;
}

export async function validateFence(who: Who, input: FenceCheckInput, db: Sql = sql) {
  const res = await checkFence(who, input, db);
  if (!res.ok) {
    throw new WorkflowConflictError(
      res.code ?? "STALE_RESULT_REJECTED",
      (res.reasons ?? ["stale fence"]).join("; "),
      409,
      res,
    );
  }
  return res;
}

export type SinkReceipt = {
  receipt_id: string;
  payload_sha256: string;
  attempt_id?: string;
  epoch?: number;
};

export type SideEffectSink = {
  reconcile?: (operationId: string) => Promise<SinkReceipt | null>;
  dispatch: (request: {
    questId: number;
    effectKey: string;
    operationId: string;
    attemptId: string;
    epoch: number;
    payload: Record<string, unknown>;
    payloadSha256: string;
  }) => Promise<SinkReceipt>;
};

export type ExecuteSideEffectInput = {
  questId: number;
  effectKey: string;
  attemptId: string;
  epoch: number;
  directiveSeq?: number | null;
  payload: Record<string, unknown>;
  reconcilable?: boolean;
  ttlSeconds?: number;
  forceReclaimPreExpiry?: boolean;
  actor?: string;
};

export type ExecuteSideEffectResult = {
  executed: boolean;
  deduplicated: boolean;
  reconciled: boolean;
  reclaimed?: boolean;
  effect_key: string;
  operation_id: string;
  receipt_id: string;
  status: SideEffectStatus;
  event_seq: number;
};

function handleSettledOutcome(
  rec: Record<string, any>,
  effectKey: string,
  operationId: string,
  payloadHash: string,
): ExecuteSideEffectResult {
  const status = String(rec.status ?? "");
  if (status === "committed") {
    if (rec.payload_sha256 === payloadHash) {
      return {
        executed: false,
        deduplicated: true,
        reconciled: false,
        effect_key: effectKey,
        operation_id: operationId,
        receipt_id: String(rec.receipt_id),
        status: "committed",
        event_seq: Number(rec.event_seq ?? 0),
      };
    }
    throw new WorkflowConflictError("SIDE_EFFECT_PAYLOAD_CONFLICT", `Settled payload mismatch for '${effectKey}'`, 409, rec);
  }
  if (status === "ambiguous_pending_verification") {
    throw new WorkflowConflictError("SIDE_EFFECT_AMBIGUOUS_PENDING", `Side effect '${effectKey}' is held pending verification`, 409, rec);
  }
  if (status === "committed_under_superseded_epoch") {
    throw new WorkflowConflictError("POST_CORRECTION_IN_FLIGHT_EFFECT", `Side effect '${effectKey}' was already committed under a superseded epoch`, 409, rec);
  }
  throw new WorkflowConflictError("SIDE_EFFECT_PAYLOAD_CONFLICT", `Side effect '${effectKey}' already settled with status '${status}'`, 409, rec);
}

export async function executeSideEffect(
  owner: string,
  who: Who,
  input: ExecuteSideEffectInput,
  sink: SideEffectSink,
): Promise<ExecuteSideEffectResult> {
  const effectKey = input.effectKey.trim();
  if (!effectKey || effectKey.length > 200) throw new Refused("effect_key must be 1 to 200 characters.");
  const reconcilable = input.reconcilable ?? true;
  const ttlSeconds = input.ttlSeconds ?? 300;
  const actor = input.actor?.trim() || who.name;
  const operationId = await operationIdFor(input.questId, effectKey);
  const payloadHash = await payloadSha256(input.payload);

  const begin = await asTenant(owner, async () => {
    await loadReadableQuest(sql, who, input.questId);
    const [beginRow] = await sql`select memory.quest_side_effect_begin(
      ${input.questId}::bigint,
      ${effectKey},
      ${operationId},
      ${input.attemptId},
      ${input.epoch}::bigint,
      ${input.directiveSeq ?? null}::integer,
      ${payloadHash},
      ${reconcilable}::boolean,
      ${actor},
      ${ttlSeconds}::integer
    ) as result`;
    return beginRow.result as Record<string, any>;
  });

  if (begin.outcome === "stale") {
    throw new WorkflowConflictError("STALE_FENCING_TOKEN", (begin.reasons ?? ["stale epoch"]).join("; "), 409, begin);
  }
  if (begin.outcome === "payload_conflict") {
    throw new WorkflowConflictError("SIDE_EFFECT_PAYLOAD_CONFLICT", `Payload mismatch for effect_key '${effectKey}'`, 409, begin);
  }
  if (begin.outcome === "ambiguous_hold") {
    throw new WorkflowConflictError("SIDE_EFFECT_AMBIGUOUS_PENDING", `Side effect '${effectKey}' requires verification before retry`, 409, begin);
  }
  if (begin.outcome === "deduplicated") {
    return {
      executed: false,
      deduplicated: true,
      reconciled: false,
      effect_key: effectKey,
      operation_id: String(begin.operation_id),
      receipt_id: String(begin.receipt_id),
      status: begin.status as SideEffectStatus,
      event_seq: Number(begin.event_seq),
    };
  }
  if (begin.outcome === "compensated") {
    throw new WorkflowConflictError("SIDE_EFFECT_PAYLOAD_CONFLICT", `Side effect '${effectKey}' was already compensated`, 409, begin);
  }

  let reclaimed = false;
  if (begin.outcome === "reconcile_required") {
    if (!sink.reconcile) {
      throw new WorkflowConflictError("SIDE_EFFECT_AMBIGUOUS_PENDING", `No reconciler supplied for in_flight operation ${operationId}`, 409, begin);
    }
    const found = await sink.reconcile(operationId);
    if (found) {
      const rec = await asTenant(owner, async () => {
        const [recRow] = await sql`select memory.quest_side_effect_commit(
          ${input.questId}::bigint,
          ${effectKey},
          ${operationId},
          ${found.attempt_id ?? String(begin.existing_attempt_id)},
          ${found.epoch ?? Number(begin.existing_epoch)}::bigint,
          ${found.receipt_id},
          ${found.payload_sha256},
          true,
          ${actor},
          ${payloadHash}
        ) as result`;
        return recRow.result as Record<string, any>;
      });
      if (rec.outcome === "already_settled") {
        return handleSettledOutcome(rec, effectKey, operationId, payloadHash);
      }
      if (rec.outcome === "ownership_mismatch") {
        throw new WorkflowConflictError("STALE_FENCING_TOKEN", `Side effect '${effectKey}' ownership changed during reconciliation`, 409, rec);
      }
      if (rec.outcome === "committed_under_superseded_epoch") {
        throw new WorkflowConflictError("POST_CORRECTION_IN_FLIGHT_EFFECT", `External effect '${effectKey}' committed under superseded epoch`, 409, rec);
      }
      if (rec.outcome === "payload_conflict") {
        throw new WorkflowConflictError("SIDE_EFFECT_PAYLOAD_CONFLICT", `Reconciled sink payload mismatch for '${effectKey}'`, 409, rec);
      }
      if (rec.outcome !== "reconciled" && rec.outcome !== "committed") {
        throw new WorkflowConflictError("SIDE_EFFECT_AMBIGUOUS_PENDING", `Unexpected reconcile outcome '${String(rec.outcome)}' for '${effectKey}'`, 409, rec);
      }
      return {
        executed: false,
        deduplicated: true,
        reconciled: true,
        effect_key: effectKey,
        operation_id: operationId,
        receipt_id: String(rec.receipt_id),
        status: "committed",
        event_seq: Number(rec.event_seq),
      };
    }

    const rec = await asTenant(owner, async () => {
      const [reclaimRow] = await sql`select memory.quest_side_effect_reclaim_phantom(
        ${input.questId}::bigint,
        ${effectKey},
        ${operationId},
        ${input.attemptId},
        ${input.epoch}::bigint,
        ${input.directiveSeq ?? null}::integer,
        ${payloadHash},
        ${actor},
        ${ttlSeconds}::integer,
        ${Boolean(input.forceReclaimPreExpiry)}::boolean
      ) as result`;
      return reclaimRow.result as Record<string, any>;
    });
    if (rec.outcome === "stale") {
      throw new WorkflowConflictError("STALE_FENCING_TOKEN", `Stale fence during phantom reclaim for '${effectKey}'`, 409, rec);
    }
    if (rec.outcome === "ambiguous_hold") {
      throw new WorkflowConflictError("SIDE_EFFECT_AMBIGUOUS_PENDING", `Non-reconcilable side effect '${effectKey}' cannot be reclaimed`, 409, rec);
    }
    if (rec.outcome === "wait_in_flight_ttl") {
      throw new WorkflowConflictError("SIDE_EFFECT_IN_FLIGHT_WAIT_TTL", `Prior in_flight window for '${effectKey}' has not expired`, 409, rec);
    }
    if (rec.outcome === "already_settled") {
      return handleSettledOutcome(rec, effectKey, operationId, payloadHash);
    }
    if (rec.outcome !== "reclaimed") {
      throw new WorkflowConflictError("SIDE_EFFECT_AMBIGUOUS_PENDING", `Unexpected reclaim outcome '${String(rec.outcome)}' for '${effectKey}'`, 409, rec);
    }
    reclaimed = true;
  }

  const fence = await asTenant(owner, async () => {
    const [fenceRow] = await sql`select memory.quest_check_fence(
      ${input.questId}::bigint,
      ${input.epoch}::bigint,
      ${input.directiveSeq ?? null}::integer,
      ${actor},
      'side_effect_rejected_stale',
      ${input.attemptId}
    ) as result`;
    const res = fenceRow.result as Record<string, any>;
    if (!res.ok) {
      await sql`select memory.quest_side_effect_abort_pre_dispatch(
        ${input.questId}::bigint,
        ${effectKey},
        ${operationId},
        ${input.attemptId},
        ${input.epoch}::bigint
      )`;
    }
    return res;
  });
  if (!fence.ok) {
    throw new WorkflowConflictError("STALE_FENCING_TOKEN", (fence.reasons ?? ["stale fence before dispatch"]).join("; "), 409, fence);
  }

  const dispatched = await sink.dispatch({
    questId: input.questId,
    effectKey,
    operationId,
    attemptId: input.attemptId,
    epoch: input.epoch,
    payload: input.payload,
    payloadSha256: payloadHash,
  });

  const committed = await asTenant(owner, async () => {
    const [commitRow] = await sql`select memory.quest_side_effect_commit(
      ${input.questId}::bigint,
      ${effectKey},
      ${operationId},
      ${input.attemptId},
      ${input.epoch}::bigint,
      ${dispatched.receipt_id},
      ${dispatched.payload_sha256 || payloadHash},
      false,
      ${actor},
      ${null}
    ) as result`;
    return commitRow.result as Record<string, any>;
  });
  if (committed.outcome === "already_settled") {
    return handleSettledOutcome(committed, effectKey, operationId, payloadHash);
  }
  if (committed.outcome === "ownership_mismatch") {
    throw new WorkflowConflictError("STALE_FENCING_TOKEN", `Side effect '${effectKey}' ownership changed before commit`, 409, committed);
  }
  if (committed.outcome === "committed_under_superseded_epoch") {
    throw new WorkflowConflictError("POST_CORRECTION_IN_FLIGHT_EFFECT", `Effect '${effectKey}' committed externally under superseded epoch`, 409, committed);
  }
  if (committed.outcome !== "committed" && committed.outcome !== "reconciled") {
    throw new WorkflowConflictError("SIDE_EFFECT_AMBIGUOUS_PENDING", `Unexpected commit outcome '${String(committed.outcome)}' for '${effectKey}'`, 409, committed);
  }

  return {
    executed: true,
    deduplicated: false,
    reconciled: false,
    ...(reclaimed ? { reclaimed: true } : {}),
    effect_key: effectKey,
    operation_id: operationId,
    receipt_id: String(committed.receipt_id),
    status: "committed",
    event_seq: Number(committed.event_seq),
  };
}

export async function compensateSideEffect(
  who: Who,
  input: { questId: number; effectKey: string; reason?: string; actor?: string },
  db: Sql = sql,
) {
  await loadReadableQuest(db, who, input.questId);
  const [row] = await db`select memory.quest_side_effect_compensate(
    ${input.questId}::bigint,
    ${input.effectKey},
    ${input.actor?.trim() || who.name},
    ${input.reason ?? null}
  ) as result`;
  return row.result as {
    outcome: "compensated";
    operation_id: string;
    receipt_id: string | null;
    event_seq: number;
  };
}

export async function readTranscriptTurns(who: Who, questId: number, db: Sql = sql) {
  const q = await loadReadableQuest(db, who, questId);
  const scope = scopeOf(who);
  const rows = await db`select t.* from memory.quest_transcript_turn t
    join memory.quest q on q.owner_id = t.owner_id and q.id = t.quest_id
    where t.owner_id = memory.owner_default() and t.quest_id = ${questId}
      ${andQuestReadersSql(db, "q", scope)}
    order by t.created_at asc, t.turn_id asc`;
  return rows.filter((r) => canReadWorkflowRow(scope, { ...r, posted_by: q.posted_by, posted_device: q.posted_device }));
}

export async function redactTranscriptTurn(turnId: string, actor = "owner", db: Sql = sql) {
  return await db.begin(async (tx) => {
    await tx`select set_config('memory.decided_by', 'owner', true)`;
    const [row] = await tx`select memory.quest_redact_transcript_turn(${turnId}, ${actor}) as result`;
    return row.result as {
      turn_id: string;
      quest_id: number;
      redacted_at: string;
      event_seq: number | null;
    };
  });
}

export async function getResumeBrief(who: Who, questId: number, db: Sql = sql, maxBytes?: number): Promise<ResumeBrief> {
  const q = await loadReadableQuest(db, who, questId);
  const [activeRow] = await db<DirectiveRow[]>`select directive_id, seq, status, supersedes_directive_id, source_turn_id, summary, spec_json, created_at
    from memory.quest_directive
    where owner_id = memory.owner_default() and quest_id = ${questId} and status = 'active'
    limit 1`;
  const supersededRows = await db<Omit<DirectiveRow, "spec_json">[]>`select directive_id, seq, status, supersedes_directive_id, source_turn_id, summary, created_at
    from memory.quest_directive
    where owner_id = memory.owner_default() and quest_id = ${questId} and status = 'superseded'
    order by seq asc`;
  const sideEffects = await db<SideEffectRow[]>`select effect_key, operation_id, attempt_id, epoch, payload_sha256, reconcilable, status, receipt_id, in_flight_expires_at, updated_at
    from memory.quest_side_effect
    where owner_id = memory.owner_default() and quest_id = ${questId}
    order by updated_at asc, effect_key asc`;
  const noteRows = await db<Progress[]>`select record_no as version, author, body
    from memory.quest_note
    where owner_id = memory.owner_default() and quest_id = ${questId} and record_no is not null
    order by record_no asc`;
  const cp = noteRows.length ? checkpoint(noteRows) : null;
  const riskTier: RiskTier = normalizeRiskTier(q.risk_tier) ?? "low";

  return buildResumeBrief({
    quest: {
      id: Number(q.id),
      title: String(q.title),
      done_when: String(q.done_when),
      state: String(q.state),
      context: String(q.context),
      project: q.project ?? null,
      dedup_key: q.dedup_key ?? null,
      epoch: Number(q.epoch ?? 1),
      current_directive_seq: Number(q.current_directive_seq ?? 1),
      risk_tier: riskTier,
    },
    activeDirective: activeRow ?? null,
    supersededDirectives: supersededRows,
    sideEffects,
    recordCheckpoint: cp
      ? {
        version: cp.version,
        rev: cp.rev,
        stage: cp.stage,
        next: cp.next,
        risk: cp.risk,
        readyForReview: cp.readyForReview,
      }
      : null,
    maxBytes,
  });
}

export type ObserverPollInput = {
  observerId: string;
  realm: string;
  limit?: number;
};

export async function readObserverAlerts(
  scope: AgentScope,
  input: { observerId?: string; realm: string; limit?: number },
  db: Sql = sql,
) {
  const realm = input.realm.trim().toLowerCase();
  if (!["work", "home", "hobby", "personal", "both"].includes(realm)) {
    throw new Refused("realm must be work, home, hobby, personal or both.");
  }
  if (!observerRealmPermitted(scope, realm)) {
    throw new WorkflowAccessError("REALM_ISOLATION_DENIED", `Observer caller realm '${scope?.context ?? "unknown"}' cannot read '${realm}' alerts.`);
  }
  const limit = Math.min(Math.max(Number(input.limit ?? 50), 1), 200);
  const rows = await db`select a.*, q.readers as q_readers, q.readers_group as q_readers_group, q.posted_by, q.posted_device, q.project as q_project
    from memory.observer_alert a
    join memory.quest q on q.owner_id = a.owner_id and q.id = a.quest_id
    where a.owner_id = memory.owner_default()
      and (${input.observerId ?? null}::text is null or a.observer_id = ${input.observerId ?? null}::text)
      and (
        (${realm} in ('personal', 'home') and a.realm in ('personal', 'home'))
        or (${realm} not in ('personal', 'home') and a.realm = ${realm})
      )
      and (${scope === null}::boolean or a.agent_name = ${scope?.name ?? ""})
      ${andQuestReadersSql(db, "q", scope)}
    order by a.event_seq desc, a.created_at desc
    limit ${limit}`;
  const mine = agentProjectsOf(scope);
  const inProject = (r: Row) => !scope?.strictProjects || r.q_project === null || Boolean(scope.handed?.has(`quest:${r.quest_id}`)) || mine.some((p) => projectMatches(p, r.q_project));
  return rows.filter((r) =>
    inProject(r) && canReadWorkflowRow(scope, {
      quest_id: r.quest_id,
      realm: r.realm,
      readers: r.readers,
      readers_group: r.readers_group,
      posted_by: r.posted_by,
      posted_device: r.posted_device,
    }) && canReadWorkflowRow(scope, {
      quest_id: r.quest_id,
      realm: r.realm,
      readers: r.q_readers,
      readers_group: r.q_readers_group,
      posted_by: r.posted_by,
      posted_device: r.posted_device,
    })
  );
}

export type ObserverPollResult = {
  observer_id: string;
  realm: string;
  acl_scope?: string;
  from_seq: number;
  to_seq: number;
  delta_count: number;
  events: {
    seq: number;
    quest_id: number;
    realm: string;
    readers: string | null;
    readers_group: string | null;
    kind: string;
    actor: string;
    payload: Record<string, unknown>;
    created_at: string;
  }[];
  alerts_created: {
    alert_id: string;
    quest_id: number;
    realm: string;
    readers: string | null;
    readers_group: string | null;
    event_seq: number;
    severity: "info" | "warn" | "critical";
    code: string;
    detail: string;
  }[];
};

export async function observerPoll(
  scope: AgentScope,
  input: ObserverPollInput,
  db: Sql = sql,
): Promise<ObserverPollResult> {
  const observerId = input.observerId.trim();
  const realm = input.realm.trim().toLowerCase();
  if (!observerId || observerId.length > 120) throw new Refused("observer_id must be 1 to 120 characters.");
  if (!["work", "home", "hobby", "personal", "both"].includes(realm)) {
    throw new Refused("realm must be work, home, hobby, personal or both.");
  }
  if (!observerRealmPermitted(scope, realm)) {
    throw new WorkflowAccessError("REALM_ISOLATION_DENIED", `Observer caller realm '${scope?.context ?? "unknown"}' cannot poll '${realm}' events.`);
  }
  const groupIds = scope && !scope.quarantined ? (scope.groupIds ?? []) : [];
  const handed = scope && !scope.quarantined ? handedQuestIds(scope) : [];
  const agent = scope?.name ?? null;
  const principal = scope?.principal ?? null;
  const anonymous = scope ? Boolean(scope.anonymous || scope.noAuthorMatch || scope.sharedUnregistered) : false;
  const quarantined = scope ? Boolean(scope.quarantined) : false;
  const strict = Boolean(scope?.strictProjects);
  const limit = Math.min(Math.max(Number(input.limit ?? 50), 1), 200);

  const [row] = await db`select memory.observer_poll(
    ${observerId},
    ${realm},
    ${groupIds}::uuid[],
    ${limit}::integer,
    ${agent},
    ${principal},
    ${anonymous}::boolean,
    ${quarantined}::boolean,
    ${handed}::bigint[],
    ${scope === null}::boolean,
    ${strict}::boolean,
    ${agentProjectsOf(scope)}::text[]
  ) as result`;
  return row.result as ObserverPollResult;
}
