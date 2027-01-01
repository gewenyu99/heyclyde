import { type AgentScope, canonicalRealm, effectiveAllowedRealms, questReadable } from "./permissions.ts";

export const RISK_TIERS = ["low", "medium", "high"] as const;
export type RiskTier = typeof RISK_TIERS[number];

export const SIDE_EFFECT_STATUSES = [
  "in_flight",
  "committed",
  "ambiguous_pending_verification",
  "committed_under_superseded_epoch",
  "compensated",
] as const;
export type SideEffectStatus = typeof SIDE_EFFECT_STATUSES[number];

export const SENSITIVITIES = ["normal", "private", "confidential"] as const;
export type TurnSensitivity = typeof SENSITIVITIES[number];

export const RESUME_BRIEF_MAX_BYTES = 3072;
export const REDACTED_TURN_TOMBSTONE = "[redacted]";

// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;

export function normalizeRiskTier(raw: unknown): RiskTier | null {
  if (raw === undefined || raw === null || raw === "") return "low";
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return (RISK_TIERS as readonly string[]).includes(v) ? (v as RiskTier) : null;
}

export function normalizeDedupKey(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(CONTROL, " ").trim();
  if (!cleaned || cleaned.length > 200) return null;
  return cleaned;
}

export function normalizeSensitivity(raw: unknown): TurnSensitivity | null {
  if (raw === undefined || raw === null || raw === "") return "normal";
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return (SENSITIVITIES as readonly string[]).includes(v) ? (v as TurnSensitivity) : null;
}

function sortDeep(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortDeep);
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) sorted[key] = sortDeep(obj[key]);
  }
  return sorted;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function operationIdFor(questId: number, effectKey: string): Promise<string> {
  const hash = await sha256Hex(`${questId}\0${effectKey}`);
  return `op_${hash.slice(0, 24)}`;
}

export async function payloadSha256(payload: Record<string, unknown>): Promise<string> {
  return await sha256Hex(canonicalJson(payload));
}

export type WorkflowAccessRow = {
  quest_id?: unknown;
  id?: unknown;
  realm?: string | null;
  context?: string | null;
  readers?: string | null;
  readers_group?: string | null;
  posted_by?: string | null;
  posted_device?: string | null;
};

export function realmMatchesScope(scope: AgentScope, resourceRealm: string | null | undefined): boolean {
  if (!scope) return true;
  const allowed = effectiveAllowedRealms(scope);
  if (allowed === null) return true;
  if (allowed.size === 0) return false;
  const target = (resourceRealm ?? "both").trim().toLowerCase();
  if (target === "both") return true;
  return allowed.has(target) || allowed.has(canonicalRealm(target));
}

export function observerRealmPermitted(scope: AgentScope, observerRealm: string): boolean {
  if (!scope) return true;
  const allowed = effectiveAllowedRealms(scope);
  if (allowed === null) return true;
  const target = observerRealm.trim().toLowerCase();
  if (target === "both") return false;
  return allowed.has(target);
}

export function canReadWorkflowRow(scope: AgentScope, row: WorkflowAccessRow): boolean {
  const realm = row.realm ?? row.context ?? "both";
  if (!realmMatchesScope(scope, realm)) return false;
  if (!scope) return true;
  if (row.readers === null || row.readers === undefined) {
    if (!row.readers_group) return true;
    if (scope.quarantined) return false;
    if (scope.handed?.has(`quest:${row.quest_id ?? row.id}`)) return true;
    return Boolean(scope.groupIds?.includes(String(row.readers_group)));
  }
  return questReadable(scope, {
    id: row.quest_id ?? row.id,
    readers: row.readers,
    readers_group: row.readers_group,
    posted_by: row.posted_by,
    posted_device: row.posted_device,
  });
}

export type DirectiveRow = {
  directive_id: string;
  seq: number;
  status: "active" | "superseded";
  supersedes_directive_id: string | null;
  source_turn_id: string;
  summary: string;
  spec_json: Record<string, unknown>;
  created_at: string | Date;
};

export type SideEffectRow = {
  effect_key: string;
  operation_id: string;
  attempt_id: string;
  epoch: number;
  payload_sha256: string;
  reconcilable: boolean;
  status: SideEffectStatus;
  receipt_id: string | null;
  in_flight_expires_at: string | Date | null;
  updated_at: string | Date;
};

export type ResumeBriefInput = {
  quest: {
    id: number;
    title: string;
    done_when: string;
    state: string;
    context: string;
    project: string | null;
    dedup_key: string | null;
    epoch: number;
    current_directive_seq: number;
    risk_tier: RiskTier;
  };
  activeDirective: DirectiveRow | null;
  supersededDirectives: Omit<DirectiveRow, "spec_json">[];
  sideEffects: SideEffectRow[];
  recordCheckpoint: {
    version: number;
    rev?: string;
    stage?: string;
    next?: string;
    risk?: string;
    readyForReview?: boolean;
  } | null;
  maxBytes?: number;
};

export type ResumeBrief = {
  quest_id: number;
  title: string;
  done_when: string;
  state: string;
  realm: string;
  project: string | null;
  dedup_key: string | null;
  epoch: number;
  current_directive_seq: number;
  risk_tier: RiskTier;
  active_directive: {
    directive_id: string;
    seq: number;
    supersedes_directive_id: string | null;
    source_turn_id: string;
    summary: string;
    spec: Record<string, unknown>;
  } | null;
  superseded_directives: {
    directive_id: string;
    seq: number;
    status: "superseded";
    source_turn_id: string;
    summary: string;
  }[];
  superseded_omitted?: number;
  side_effects_omitted?: number;
  side_effects: {
    effect_key: string;
    operation_id: string;
    status: SideEffectStatus;
    reconcilable: boolean;
    receipt_id: string | null;
    payload_sha256: string;
    epoch: number;
  }[];
  record_checkpoint: {
    version: number;
    rev?: string;
    stage?: string;
    next?: string;
    risk?: string;
    ready_for_review?: boolean;
  } | null;
  truncated: boolean;
};

const clipText = (text: string, limit: number) => text.length > limit ? `${text.slice(0, Math.max(limit - 1, 1))}…` : text;
const byteLength = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj)).byteLength;

export function buildResumeBrief(input: ResumeBriefInput): ResumeBrief {
  const maxBytes = input.maxBytes ?? RESUME_BRIEF_MAX_BYTES;
  let truncated = false;

  const brief: ResumeBrief = {
    quest_id: Number(input.quest.id),
    title: clipText(input.quest.title, 120),
    done_when: clipText(input.quest.done_when, 200),
    state: input.quest.state,
    realm: input.quest.context,
    project: input.quest.project,
    dedup_key: input.quest.dedup_key,
    epoch: Number(input.quest.epoch),
    current_directive_seq: Number(input.quest.current_directive_seq),
    risk_tier: input.quest.risk_tier,
    active_directive: input.activeDirective
      ? {
        directive_id: input.activeDirective.directive_id,
        seq: Number(input.activeDirective.seq),
        supersedes_directive_id: input.activeDirective.supersedes_directive_id,
        source_turn_id: input.activeDirective.source_turn_id,
        summary: clipText(input.activeDirective.summary, 240),
        spec: input.activeDirective.spec_json,
      }
      : null,
    superseded_directives: input.supersededDirectives
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .map((d) => ({
        directive_id: d.directive_id,
        seq: Number(d.seq),
        status: "superseded" as const,
        source_turn_id: d.source_turn_id,
        summary: clipText(d.summary.replace(/\s+/g, " ").trim(), 120),
      })),
    side_effects: input.sideEffects.map((se) => ({
      effect_key: se.effect_key,
      operation_id: se.operation_id,
      status: se.status,
      reconcilable: Boolean(se.reconcilable),
      receipt_id: se.receipt_id,
      payload_sha256: se.payload_sha256,
      epoch: Number(se.epoch),
    })),
    record_checkpoint: input.recordCheckpoint && input.recordCheckpoint.version > 0
      ? {
        version: input.recordCheckpoint.version,
        ...(input.recordCheckpoint.rev ? { rev: input.recordCheckpoint.rev } : {}),
        ...(input.recordCheckpoint.stage ? { stage: clipText(input.recordCheckpoint.stage, 80) } : {}),
        ...(input.recordCheckpoint.next ? { next: clipText(input.recordCheckpoint.next, 140) } : {}),
        ...(input.recordCheckpoint.risk ? { risk: clipText(input.recordCheckpoint.risk, 140) } : {}),
        ...(input.recordCheckpoint.readyForReview !== undefined ? { ready_for_review: input.recordCheckpoint.readyForReview } : {}),
      }
      : null,
    truncated: false,
  };

  if (byteLength(brief) > maxBytes && brief.superseded_directives.length > 0) {
    for (const item of brief.superseded_directives) item.summary = clipText(item.summary, 64);
    truncated = true;
  }

  let omitted = 0;
  while (byteLength(brief) > maxBytes && brief.superseded_directives.length > 0) {
    brief.superseded_directives.shift();
    omitted++;
    truncated = true;
  }
  if (omitted > 0) brief.superseded_omitted = omitted;

  if (byteLength(brief) > maxBytes && brief.active_directive) {
    const specKeys = Object.keys(brief.active_directive.spec).sort();
    brief.active_directive.summary = clipText(brief.active_directive.summary, 120);
    if (byteLength(brief) > maxBytes) {
      brief.active_directive.spec = {
        _truncated: true,
        _keys: specKeys.slice(0, 20),
      };
      truncated = true;
    }
  }

  if (byteLength(brief) > maxBytes) {
    brief.done_when = clipText(brief.done_when, 80);
    brief.title = clipText(brief.title, 80);
    if (brief.record_checkpoint) {
      brief.record_checkpoint = {
        version: brief.record_checkpoint.version,
        ...(brief.record_checkpoint.rev ? { rev: brief.record_checkpoint.rev } : {}),
        ...(brief.record_checkpoint.ready_for_review !== undefined ? { ready_for_review: brief.record_checkpoint.ready_for_review } : {}),
      };
    }
    truncated = true;
  }

  let sideEffectsOmitted = 0;
  if (byteLength(brief) > maxBytes && brief.side_effects.length > 0) {
    const priority = brief.side_effects.filter((se) => se.status !== "committed");
    const committed = brief.side_effects.filter((se) => se.status === "committed");
    brief.side_effects = [...priority, ...committed];
    while (byteLength(brief) > maxBytes && committed.length > 0) {
      committed.shift();
      sideEffectsOmitted++;
      brief.side_effects = [...priority, ...committed];
      brief.side_effects_omitted = sideEffectsOmitted;
      truncated = true;
    }
    while (byteLength(brief) > maxBytes && priority.length > 0) {
      priority.shift();
      sideEffectsOmitted++;
      brief.side_effects = [...priority];
      brief.side_effects_omitted = sideEffectsOmitted;
      truncated = true;
    }
  }

  if (byteLength(brief) > maxBytes && brief.active_directive) {
    brief.active_directive.summary = clipText(brief.active_directive.summary, 40);
    brief.active_directive.spec = { _truncated: true };
    truncated = true;
  }

  if (byteLength(brief) > maxBytes) {
    brief.record_checkpoint = null;
    brief.done_when = clipText(brief.done_when, 32);
    brief.title = clipText(brief.title, 32);
    truncated = true;
  }

  brief.truncated = truncated;
  return brief;
}

const HIGH_RISK_PATH_PATTERNS = [
  /(^|\/)migrations\//i,
  /(^|\/)(auth|permissions|access|oauth|billing|seats|client|hooks)\b/i,
  /(^|\/)deploy\.sh$/i,
  /signing/i,
];

export function classifyRiskTierFloor(input: { realm?: string | null; paths?: string[]; requested?: RiskTier }): RiskTier {
  const realm = (input.realm ?? "").trim().toLowerCase();
  if (realm === "work") return "high";
  const paths = input.paths ?? [];
  if (paths.some((p) => HIGH_RISK_PATH_PATTERNS.some((re) => re.test(p)))) return "high";
  if (input.requested === "high") return "high";
  if (input.requested === "medium") return "medium";
  return "low";
}
