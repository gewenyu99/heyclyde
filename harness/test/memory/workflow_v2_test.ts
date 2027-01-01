import assert from "node:assert/strict";
import { TOOLS } from "../../../memory/supabase/functions/memory/mcp.ts";
import { LOG_TABLES, rulesOf, scrubRow } from "../../../memory/supabase/functions/memory/redact-sweep.ts";
import {
  buildResumeBrief,
  canReadWorkflowRow,
  canonicalJson,
  classifyRiskTierFloor,
  normalizeDedupKey,
  normalizeRiskTier,
  normalizeSensitivity,
  observerRealmPermitted,
  operationIdFor,
  payloadSha256,
  realmMatchesScope,
  RESUME_BRIEF_MAX_BYTES,
} from "../../../memory/supabase/functions/memory/core/workflow.ts";
import type { AgentScope } from "../../../memory/supabase/functions/memory/core/permissions.ts";

const makeScope = (over: Partial<NonNullable<AgentScope>> = {}): NonNullable<AgentScope> => ({
  name: "worker-a",
  context: "personal",
  computer: "mac-1",
  projects: ["gewenyu99/heyclyde"],
  agentType: "coding",
  strictProjects: false,
  sessionRepo: null,
  principal: "mac-1",
  groupIds: [],
  granted: new Set(),
  handed: new Set(),
  quarantined: false,
  anonymous: false,
  ...over,
});

Deno.test("workflow v2: normalizers validate dedup_key, risk_tier, sensitivity and deterministic hashes", async () => {
  assert.equal(normalizeRiskTier(undefined), "low");
  assert.equal(normalizeRiskTier("HIGH"), "high");
  assert.equal(normalizeRiskTier("medium"), "medium");
  assert.equal(normalizeRiskTier("critical"), null);
  assert.equal(normalizeRiskTier(42), null);

  assert.equal(normalizeDedupKey(undefined), undefined);
  assert.equal(normalizeDedupKey(""), undefined);
  assert.equal(normalizeDedupKey("  github:gewenyu99/heyclyde#145  "), "github:gewenyu99/heyclyde#145");
  assert.equal(normalizeDedupKey("x".repeat(201)), null);
  assert.equal(normalizeDedupKey(123), null);

  assert.equal(normalizeSensitivity(undefined), "normal");
  assert.equal(normalizeSensitivity("confidential"), "confidential");
  assert.equal(normalizeSensitivity("secret"), null);

  assert.equal(
    canonicalJson({ b: 2, a: { z: true, m: 1 }, c: undefined }),
    canonicalJson({ a: { m: 1, z: true }, b: 2 }),
  );

  const opA = await operationIdFor(42, "reserve_release_slot");
  const opB = await operationIdFor(42, "reserve_release_slot");
  const opC = await operationIdFor(43, "reserve_release_slot");
  assert.equal(opA, opB);
  assert.notEqual(opA, opC);
  assert.match(opA, /^op_[0-9a-f]{24}$/);

  const h1 = await payloadSha256({ channel: "stable", release_id: "r1" });
  const h2 = await payloadSha256({ release_id: "r1", channel: "stable" });
  const h3 = await payloadSha256({ release_id: "r1", channel: "beta" });
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

Deno.test("workflow v2: risk tier floor escalates work realm and sensitive paths to high", () => {
  assert.equal(classifyRiskTierFloor({ realm: "personal", paths: ["README.md"], requested: "low" }), "low");
  assert.equal(classifyRiskTierFloor({ realm: "personal", paths: ["src/ui.ts"], requested: "medium" }), "medium");
  assert.equal(classifyRiskTierFloor({ realm: "work", paths: ["README.md"], requested: "low" }), "high");
  assert.equal(
    classifyRiskTierFloor({ realm: "personal", paths: ["memory/supabase/migrations/20261230150000_x.sql"], requested: "low" }),
    "high",
  );
  assert.equal(classifyRiskTierFloor({ realm: "personal", paths: ["memory/deploy.sh"], requested: "low" }), "high");
  assert.equal(classifyRiskTierFloor({ realm: "personal", paths: ["memory/supabase/functions/memory/auth.ts"], requested: "low" }), "high");
});

Deno.test("workflow v2: buildResumeBrief omits superseded spec_json, enforces size cap, and preserves control-plane IDs", () => {
  const brief = buildResumeBrief({
    quest: {
      id: 145,
      title: "Ship Workflow v2 Phase 0",
      done_when: "All invariants verified cleanly.",
      state: "open",
      context: "personal",
      project: "gewenyu99/heyclyde",
      dedup_key: "quest:145",
      epoch: 3,
      current_directive_seq: 2,
      risk_tier: "high",
    },
    activeDirective: {
      directive_id: "dir_v2",
      seq: 2,
      status: "active",
      supersedes_directive_id: "dir_v1",
      source_turn_id: "turn_v2",
      summary: "Switch to stable channel and compact banner",
      spec_json: { channel: "stable", banner_style: "compact-v2" },
      created_at: "2027-01-01T00:00:00Z",
    },
    supersededDirectives: [
      {
        directive_id: "dir_v1",
        seq: 1,
        status: "superseded",
        supersedes_directive_id: null,
        source_turn_id: "turn_v1",
        summary: "Initial beta directive",
        created_at: "2027-01-01T00:00:00Z",
      },
    ],
    sideEffects: [
      {
        effect_key: "reserve_release_slot",
        operation_id: "op_1234567890abcdef12345678",
        attempt_id: "att_1",
        epoch: 1,
        payload_sha256: "a".repeat(64),
        reconcilable: true,
        status: "committed",
        receipt_id: "rcpt_01",
        in_flight_expires_at: null,
        updated_at: "2027-01-01T00:00:00Z",
      },
    ],
    recordCheckpoint: {
      version: 2,
      rev: "492c8bf",
      stage: "implement",
      next: "verify",
      risk: "schema lock",
      readyForReview: false,
    },
  });

  const encoded = JSON.stringify(brief);
  assert.ok(new TextEncoder().encode(encoded).byteLength <= RESUME_BRIEF_MAX_BYTES);
  assert.equal(brief.quest_id, 145);
  assert.equal(brief.epoch, 3);
  assert.equal(brief.current_directive_seq, 2);
  assert.equal(brief.active_directive?.directive_id, "dir_v2");
  assert.equal(brief.active_directive?.spec.channel, "stable");
  assert.equal("spec_json" in brief.superseded_directives[0], false);
  assert.equal("spec" in brief.superseded_directives[0], false);
  assert.equal(brief.side_effects[0].receipt_id, "rcpt_01");

  const huge = buildResumeBrief({
    quest: {
      id: 146,
      title: "Bounded brief overflow check",
      done_when: "D".repeat(200),
      state: "open",
      context: "personal",
      project: "gewenyu99/heyclyde",
      dedup_key: "quest:146",
      epoch: 12,
      current_directive_seq: 11,
      risk_tier: "high",
    },
    activeDirective: {
      directive_id: "dir_v11",
      seq: 11,
      status: "active",
      supersedes_directive_id: "dir_v10",
      source_turn_id: "turn_v11",
      summary: "Active directive summary",
      spec_json: { huge: "X".repeat(4000), channel: "stable" },
      created_at: "2027-01-01T00:00:00Z",
    },
    supersededDirectives: Array.from({ length: 20 }, (_, i) => ({
      directive_id: `dir_v${i + 1}`,
      seq: i + 1,
      status: "superseded" as const,
      supersedes_directive_id: i ? `dir_v${i}` : null,
      source_turn_id: `turn_v${i + 1}`,
      summary: `Superseded directive ${i + 1} ${"S".repeat(100)}`,
      created_at: "2027-01-01T00:00:00Z",
    })),
    sideEffects: [],
    recordCheckpoint: null,
  });

  assert.equal(huge.truncated, true);
  assert.ok(new TextEncoder().encode(JSON.stringify(huge)).byteLength <= RESUME_BRIEF_MAX_BYTES);
  assert.equal(huge.quest_id, 146);
  assert.equal(huge.epoch, 12);
  assert.equal(huge.current_directive_seq, 11);
  assert.equal(huge.active_directive?.directive_id, "dir_v11");
  assert.equal(huge.active_directive?.source_turn_id, "turn_v11");
});

Deno.test("workflow v2: realm and readers_group isolation blocks cross-realm, ungranted, and quarantined access", () => {
  const grpA = "11111111-1111-4111-8111-111111111111";
  const personalOpen = makeScope({ context: "personal", groupIds: [] });
  const personalMember = makeScope({ context: "personal", groupIds: [grpA] });
  const workMember = makeScope({ context: "work", groupIds: [grpA] });
  const quarantinedMember = makeScope({ context: "personal", groupIds: [grpA], quarantined: true });

  const openPersonalRow = { quest_id: 1, realm: "personal", readers: null, readers_group: null };
  const restrictedPersonalRow = { quest_id: 2, realm: "personal", readers: "reviewers", readers_group: grpA };
  const authorPersonalRow = {
    quest_id: 3,
    realm: "personal",
    readers: "@author",
    readers_group: null,
    posted_by: "worker-a",
    posted_device: "mac-1",
  };
  const workRow = { quest_id: 4, realm: "work", readers: null, readers_group: null };

  assert.equal(canReadWorkflowRow(personalOpen, openPersonalRow), true);
  assert.equal(canReadWorkflowRow(personalOpen, restrictedPersonalRow), false);
  assert.equal(canReadWorkflowRow(personalMember, restrictedPersonalRow), true);
  assert.equal(canReadWorkflowRow(workMember, restrictedPersonalRow), false);
  assert.equal(canReadWorkflowRow(workMember, openPersonalRow), false);
  assert.equal(canReadWorkflowRow(personalOpen, workRow), false);
  assert.equal(canReadWorkflowRow(quarantinedMember, restrictedPersonalRow), false);
  assert.equal(canReadWorkflowRow(personalOpen, authorPersonalRow), true);
  assert.equal(canReadWorkflowRow(makeScope({ context: "personal", anonymous: true }), authorPersonalRow), false);

  assert.equal(observerRealmPermitted(personalOpen, "personal"), true);
  assert.equal(observerRealmPermitted(personalOpen, "work"), false);
  assert.equal(observerRealmPermitted(workMember, "work"), true);
  assert.equal(observerRealmPermitted(workMember, "personal"), false);
  assert.equal(observerRealmPermitted(workMember, "both"), false);
  assert.equal(observerRealmPermitted(null, "work"), true);

  const disjointEmpty = makeScope({ context: "both", allowedRealmsOverride: new Set() });
  assert.equal(realmMatchesScope(disjointEmpty, "both"), false);
  assert.equal(realmMatchesScope(disjointEmpty, "personal"), false);
});

Deno.test("workflow v2: buildResumeBrief strictly enforces maxBytes even with many side effects and prioritizes non-committed entries", () => {
  const manyEffects = [
    ...Array.from({ length: 30 }, (_, i) => ({
      effect_key: `committed_effect_${String(i).padStart(2, "0")}`,
      operation_id: `op_${String(i).padStart(24, "0")}`,
      attempt_id: `att_${i}`,
      epoch: 1,
      payload_sha256: "b".repeat(64),
      reconcilable: true,
      status: "committed" as const,
      receipt_id: `rcpt_${i}`,
      in_flight_expires_at: null,
      updated_at: "2027-01-01T00:00:00Z",
    })),
    {
      effect_key: "critical_ambiguous_effect",
      operation_id: "op_ffffffffffffffffffffffff",
      attempt_id: "att_99",
      epoch: 2,
      payload_sha256: "c".repeat(64),
      reconcilable: false,
      status: "ambiguous_pending_verification" as const,
      receipt_id: null,
      in_flight_expires_at: null,
      updated_at: "2027-01-01T00:01:00Z",
    },
  ];

  const bounded = buildResumeBrief({
    quest: {
      id: 244,
      title: "Large side effect ledger",
      done_when: "Strictly within byte cap.",
      state: "open",
      context: "personal",
      project: "gewenyu99/heyclyde",
      dedup_key: "quest:244",
      epoch: 2,
      current_directive_seq: 1,
      risk_tier: "high",
    },
    activeDirective: {
      directive_id: "dir_244",
      seq: 1,
      status: "active",
      supersedes_directive_id: null,
      source_turn_id: "turn_244",
      summary: "Keep brief bounded",
      spec_json: { channel: "stable" },
      created_at: "2027-01-01T00:00:00Z",
    },
    supersededDirectives: [],
    sideEffects: manyEffects,
    recordCheckpoint: null,
  });

  const encodedBytes = new TextEncoder().encode(JSON.stringify(bounded)).byteLength;
  assert.ok(encodedBytes <= RESUME_BRIEF_MAX_BYTES, `expected <= ${RESUME_BRIEF_MAX_BYTES}, got ${encodedBytes}`);
  assert.equal(bounded.truncated, true);
  assert.ok((bounded.side_effects_omitted ?? 0) > 0);
  assert.equal(bounded.side_effects[0].effect_key, "critical_ambiguous_effect");
  assert.equal(bounded.side_effects[0].status, "ambiguous_pending_verification");
  assert.equal(bounded.quest_id, 244);
  assert.equal(bounded.active_directive?.directive_id, "dir_244");
});

Deno.test("workflow v2: MCP TOOLS preserves 26-tool contract and optional post_quest fields", () => {
  assert.equal(TOOLS.length, 26);
  const postQuestTool = TOOLS.find((t) => t.name === "post_quest")!;
  assert.deepEqual(postQuestTool.inputSchema.required, ["title", "brief", "done_when"]);
  assert.ok("dedup_key" in postQuestTool.inputSchema.properties);
  assert.ok("risk_tier" in postQuestTool.inputSchema.properties);
});

Deno.test("workflow v2: redact-sweep preserves legacy LOG_TABLES cursor indices and scrubs quest dedup_key and JSON keys", () => {
  assert.deepEqual(LOG_TABLES.slice(0, 14), [
    "admin_audit",
    "retrieval",
    "shadow_retrieval",
    "event",
    "message",
    "quest",
    "quest_note",
    "feedback",
    "confidence_log",
    "grant_audit",
    "access_group",
    "principal_policy",
    "access_request",
    "access_group_join_request",
  ]);
  assert.deepEqual(LOG_TABLES.slice(14), [
    "quest_transcript_turn",
    "quest_directive",
    "quest_event",
    "observer_alert",
  ]);

  const rules = rulesOf({ mode: "spans", target_ids_temp: ["ent-1"], spans_temp: { spans: ["SecretPhrase77"] } });
  const questPatch = scrubRow("quest", { title: "ok", brief: "ok", done_when: "ok", dedup_key: "key:SecretPhrase77" }, rules);
  assert.equal(questPatch?.dedup_key, null);

  const dirPatch = scrubRow("quest_directive", {
    summary: "keep",
    spec_json: { SecretPhrase77: "v1", nested: { SecretPhrase77: "v2" } },
  }, rules);
  assert.equal(JSON.stringify(dirPatch?.spec_json).includes("SecretPhrase77"), false);
  assert.equal(typeof dirPatch?.spec_json, "object");

  const evPatch = scrubRow("quest_event", {
    payload_json: { SecretPhrase77: "ev-val" },
  }, rules);
  assert.equal(JSON.stringify(evPatch?.payload_json).includes("SecretPhrase77"), false);
  assert.equal(typeof evPatch?.payload_json, "object");
});
