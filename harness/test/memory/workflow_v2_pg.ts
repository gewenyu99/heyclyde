import assert from "node:assert/strict";
import postgres from "npm:postgres@3.4.7";
import { asTenant, root, sql } from "../../../memory/supabase/functions/memory/db.ts";
import {
  checkFence,
  compensateSideEffect,
  executeSideEffect,
  findActiveDedupQuest,
  getResumeBrief,
  observerPoll,
  readObserverAlerts,
  readTranscriptTurns,
  recordCorrection,
  recordInitialDirective,
  redactTranscriptTurn,
  type SideEffectSink,
  type SinkReceipt,
  validateFence,
  WorkflowAccessError,
  WorkflowConflictError,
} from "../../../memory/supabase/functions/memory/workflow.ts";
import { type Who } from "../../../memory/supabase/functions/memory/quests.ts";
import { payloadSha256, RESUME_BRIEF_MAX_BYTES } from "../../../memory/supabase/functions/memory/core/workflow.ts";
import { WEN_ID } from "./tenants.ts";

const makeWho = (over: Partial<Who> = {}): Who => ({
  name: "worker-p",
  family: "codex",
  principal: "mac-personal",
  session: "sess-1",
  context: "personal",
  profile: "worker-p",
  computer: "mac-personal",
  projects: ["gewenyu99/heyclyde"],
  repos: ["gewenyu99/heyclyde"],
  agentType: "coding",
  strictProjects: false,
  groupIds: [],
  granted: new Set(),
  quarantined: false,
  anonymous: false,
  ...over,
});

async function seedQuest(
  owner: string,
  fields: {
    title: string;
    context?: string;
    project?: string | null;
    dedupKey?: string | null;
    riskTier?: string;
    readers?: string | null;
    readersGroup?: string | null;
    postedBy?: string;
    postedDevice?: string;
  },
): Promise<number> {
  return await asTenant(owner, async () => {
    const [row] = await sql`insert into memory.quest (
        title, brief, done_when, context, project, posted_by, posted_device, dedup_key, risk_tier, readers, readers_group
      ) values (
        ${fields.title},
        'Workflow v2 test brief',
        'All invariants hold',
        ${fields.context ?? "personal"},
        ${fields.project ?? "gewenyu99/heyclyde"},
        ${fields.postedBy ?? "worker-p"},
        ${fields.postedDevice ?? "mac-personal"},
        ${fields.dedupKey ?? null},
        ${fields.riskTier ?? "low"},
        ${fields.readers ?? null},
        ${fields.readersGroup ?? null}::uuid
      ) returning id`;
    return Number(row.id);
  });
}

async function testInvariant1DedupAndConstraints() {
  const owner = WEN_ID;
  const q1 = await seedQuest(owner, {
    title: "Dedup active quest",
    project: "gewenyu99/heyclyde",
    dedupKey: "inv1:rel-1",
    riskTier: "medium",
  });
  assert.ok(q1 > 0);

  await assert.rejects(
    () => seedQuest(owner, { title: "Dup active quest", project: "gewenyu99/heyclyde", dedupKey: "inv1:rel-1" }),
    (err: unknown) => (err as { code?: string; constraint_name?: string }).code === "23505"
      && (err as { constraint_name?: string }).constraint_name === "quest_active_dedup",
  );

  await assert.rejects(
    () => seedQuest(owner, { title: "Invalid risk tier", project: "gewenyu99/heyclyde", dedupKey: "inv1:bad-tier", riskTier: "bogus" }),
    (err: unknown) => (err as { code?: string }).code === "23514",
  );

  const nullProj1 = await seedQuest(owner, { title: "Null project dedup", project: null, dedupKey: "inv1:null-proj" });
  assert.ok(nullProj1 > 0);
  await assert.rejects(
    () => seedQuest(owner, { title: "Null project dup", project: null, dedupKey: "inv1:null-proj" }),
    (err: unknown) => (err as { code?: string; constraint_name?: string }).code === "23505"
      && (err as { constraint_name?: string }).constraint_name === "quest_active_dedup",
  );

  const foundActive = await asTenant(owner, () => findActiveDedupQuest(sql, "gewenyu99/heyclyde", "inv1:rel-1", "personal"));
  assert.ok(foundActive);
  assert.equal(Number(foundActive.id), q1);
  assert.equal(foundActive.risk_tier, "medium");

  const qWorkSameDedup = await seedQuest(owner, {
    title: "Work realm same dedup key",
    context: "work",
    project: "gewenyu99/heyclyde",
    dedupKey: "inv1:rel-1",
    riskTier: "high",
  });
  assert.notEqual(qWorkSameDedup, q1);
  const foundWork = await asTenant(owner, () => findActiveDedupQuest(sql, "gewenyu99/heyclyde", "inv1:rel-1", "work"));
  assert.equal(Number(foundWork?.id), qWorkSameDedup);

  await assert.rejects(
    () => seedQuest(owner, {
      title: "Home realm collides with personal",
      context: "home",
      project: "gewenyu99/heyclyde",
      dedupKey: "inv1:rel-1",
    }),
    (err: unknown) => (err as { code?: string; constraint_name?: string }).code === "23505"
      && (err as { constraint_name?: string }).constraint_name === "quest_active_dedup",
  );

  await asTenant(owner, async () => {
    await sql`update memory.quest set state = 'done', evidence = 'Verified', closed_at = now() where id = ${q1}`;
  });
  const q2 = await seedQuest(owner, {
    title: "Follow-up after done",
    project: "gewenyu99/heyclyde",
    dedupKey: "inv1:rel-1",
    riskTier: "high",
  });
  assert.notEqual(q2, q1);

  await asTenant(owner, async () => {
    await sql`update memory.quest set state = 'abandoned', closed_at = now() where id = ${q2}`;
  });
  const q3 = await seedQuest(owner, {
    title: "Follow-up after abandoned",
    project: "gewenyu99/heyclyde",
    dedupKey: "inv1:rel-1",
  });
  assert.notEqual(q3, q2);
}

async function testInvariant2DirectiveSupersessionFencingAndResumeBrief() {
  const owner = WEN_ID;
  const who = makeWho();
  const qid = await seedQuest(owner, {
    title: "Release manifest build",
    dedupKey: "inv2:release",
    riskTier: "high",
  });

  const d1 = await asTenant(owner, () => recordInitialDirective(who, {
    questId: qid,
    turnId: "turn_inv2_1",
    directiveId: "dir_inv2_1",
    content: "Build beta channel with legacy banner",
    summary: "v1 beta legacy",
    spec: { channel: "beta", banner_style: "legacy", secret_v1_marker: "DO_NOT_LEAK_AFTER_SUPERSEDE" },
  }));
  assert.equal(d1.directive_seq, 1);
  assert.equal(d1.epoch, 1);

  await assert.rejects(
    () => asTenant(owner, async () => {
      await sql`insert into memory.quest_directive (directive_id, quest_id, seq, status, source_turn_id, summary, spec_json, realm)
        values ('dir_inv2_dup', ${qid}, 99, 'active', 'turn_inv2_1', 'second active', '{}'::jsonb, 'personal')`;
    }),
    (err: unknown) => (err as { code?: string; constraint_name?: string }).code === "23505"
      && (err as { constraint_name?: string }).constraint_name === "quest_directive_one_active",
  );

  await asTenant(owner, async () => {
    await sql`update memory.quest set state = 'claimed', claimed_by = 'worker-old', claimed_device = 'mac-personal',
      claimed_session = 'sess-old', claimed_at = now(), lease_until = now() + interval '2 hours' where id = ${qid}`;
  });

  const corr = await asTenant(owner, () => recordCorrection(who, {
    questId: qid,
    turnId: "turn_inv2_2",
    parentTurnId: "turn_inv2_1",
    directiveId: "dir_inv2_2",
    content: "Switch to stable channel with compact-v2 banner",
    summary: "v2 stable compact",
    spec: { channel: "stable", banner_style: "compact-v2" },
  }));
  assert.equal(corr.old_directive_id, "dir_inv2_1");
  assert.equal(corr.directive_id, "dir_inv2_2");
  assert.equal(corr.directive_seq, 2);
  assert.equal(corr.epoch, 2);
  assert.equal(corr.fenced_claimer, "worker-old");
  assert.equal(corr.fenced_session, "sess-old");

  const [qAfter] = await asTenant(owner, () => sql`select state, claimed_by, epoch, current_directive_seq from memory.quest where id = ${qid}`);
  assert.equal(qAfter.state, "open");
  assert.equal(qAfter.claimed_by, null);
  assert.equal(Number(qAfter.epoch), 2);
  assert.equal(Number(qAfter.current_directive_seq), 2);

  const staleCheck = await asTenant(owner, () => checkFence(who, { questId: qid, epoch: 1, directiveSeq: 1, attemptId: "att_old" }));
  assert.equal(staleCheck.ok, false);
  assert.equal(staleCheck.code, "STALE_RESULT_REJECTED");

  await assert.rejects(
    () => asTenant(owner, () => validateFence(who, { questId: qid, epoch: 1, directiveSeq: 1, attemptId: "att_old" })),
    (err: unknown) => err instanceof WorkflowConflictError && err.code === "STALE_RESULT_REJECTED",
  );

  const staleEvents = await asTenant(owner, () => sql`select kind, payload_json from memory.quest_event
    where quest_id = ${qid} and kind = 'result_rejected_stale'`);
  assert.equal(staleEvents.length, 1);

  const okFence = await asTenant(owner, () => validateFence(who, { questId: qid, epoch: 2, directiveSeq: 2, attemptId: "att_new" }));
  assert.equal(okFence.ok, true);

  const brief = await asTenant(owner, () => getResumeBrief(who, qid));
  const rawBrief = JSON.stringify(brief);
  assert.ok(new TextEncoder().encode(rawBrief).byteLength <= RESUME_BRIEF_MAX_BYTES);
  assert.equal(brief.epoch, 2);
  assert.equal(brief.current_directive_seq, 2);
  assert.equal(brief.active_directive?.directive_id, "dir_inv2_2");
  assert.equal(brief.active_directive?.spec.channel, "stable");
  assert.equal(brief.superseded_directives.length, 1);
  assert.equal(brief.superseded_directives[0].directive_id, "dir_inv2_1");
  assert.equal(rawBrief.includes("DO_NOT_LEAK_AFTER_SUPERSEDE"), false);
}

async function testInvariant3SideEffectCrashWindowAndOrdering() {
  const owner = WEN_ID;
  const who = makeWho();

  const qRec = await seedQuest(owner, { title: "Reconcilable crash recovery", dedupKey: "inv3:reconcile" });
  const sinkStore = new Map<string, SinkReceipt>();
  let dispatchCalls = 0;
  let crashOnce = true;
  const crashingReconcilableSink: SideEffectSink = {
    reconcile: async (opId) => sinkStore.get(opId) ?? null,
    dispatch: async (req) => {
      dispatchCalls++;
      const receipt: SinkReceipt = {
        receipt_id: `rcpt_${dispatchCalls}`,
        payload_sha256: req.payloadSha256,
        attempt_id: req.attemptId,
        epoch: req.epoch,
      };
      sinkStore.set(req.operationId, receipt);
      if (crashOnce) {
        crashOnce = false;
        throw new Error("simulated crash after external write before Phase 2 DB commit");
      }
      return receipt;
    },
  };

  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qRec,
      effectKey: "reserve_slot",
      attemptId: "att_1",
      epoch: 1,
      directiveSeq: 1,
      payload: { release_id: "rel-1", channel: "beta" },
      reconcilable: true,
    }, crashingReconcilableSink),
    /simulated crash/,
  );
  assert.equal(dispatchCalls, 1);

  const reconciled = await executeSideEffect(owner, who, {
    questId: qRec,
    effectKey: "reserve_slot",
    attemptId: "att_1",
    epoch: 1,
    directiveSeq: 1,
    payload: { channel: "beta", release_id: "rel-1" },
    reconcilable: true,
  }, crashingReconcilableSink);
  assert.equal(reconciled.executed, false);
  assert.equal(reconciled.deduplicated, true);
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.receipt_id, "rcpt_1");
  assert.equal(dispatchCalls, 1);

  const dedupAgain = await executeSideEffect(owner, who, {
    questId: qRec,
    effectKey: "reserve_slot",
    attemptId: "att_2",
    epoch: 1,
    directiveSeq: 1,
    payload: { release_id: "rel-1", channel: "beta" },
    reconcilable: true,
  }, crashingReconcilableSink);
  assert.equal(dedupAgain.executed, false);
  assert.equal(dedupAgain.deduplicated, true);
  assert.equal(dedupAgain.receipt_id, "rcpt_1");
  assert.equal(dispatchCalls, 1);

  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qRec,
      effectKey: "reserve_slot",
      attemptId: "att_2",
      epoch: 1,
      directiveSeq: 1,
      payload: { release_id: "rel-1", channel: "stable" },
      reconcilable: true,
    }, crashingReconcilableSink),
    (err: unknown) => err instanceof WorkflowConflictError && err.code === "SIDE_EFFECT_PAYLOAD_CONFLICT",
  );
  assert.equal(dispatchCalls, 1);

  const qNonRec = await seedQuest(owner, { title: "Non-reconcilable hold", dedupKey: "inv3:nonrec" });
  let emailCalls = 0;
  const crashingNonRecSink: SideEffectSink = {
    dispatch: async () => {
      emailCalls++;
      throw new Error("simulated crash after SMTP send");
    },
  };
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qNonRec,
      effectKey: "send_notice",
      attemptId: "att_1",
      epoch: 1,
      directiveSeq: 1,
      payload: { to: "owner@example.invalid" },
      reconcilable: false,
    }, crashingNonRecSink),
    /simulated crash/,
  );
  assert.equal(emailCalls, 1);

  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qNonRec,
      effectKey: "send_notice",
      attemptId: "att_1",
      epoch: 1,
      directiveSeq: 1,
      payload: { to: "owner@example.invalid" },
      reconcilable: true,
    }, crashingNonRecSink),
    (err: unknown) => err instanceof WorkflowConflictError && err.code === "SIDE_EFFECT_AMBIGUOUS_PENDING",
  );
  assert.equal(emailCalls, 1);

  await assert.rejects(
    () => asTenant(owner, async () => {
      await sql`update memory.quest_side_effect set reconcilable = true where quest_id = ${qNonRec} and effect_key = 'send_notice'`;
    }),
    (err: unknown) => (err as { code?: string }).code === "23514",
  );

  const qPhantom = await seedQuest(owner, { title: "Phantom in_flight reclaim", dedupKey: "inv3:phantom" });
  const phantomSinkMap = new Map<string, SinkReceipt>();
  let phantomDispatches = 0;
  const phantomSink: SideEffectSink = {
    reconcile: async (opId) => phantomSinkMap.get(opId) ?? null,
    dispatch: async (req) => {
      phantomDispatches++;
      const receipt: SinkReceipt = {
        receipt_id: `rcpt_phantom_${phantomDispatches}`,
        payload_sha256: req.payloadSha256,
        attempt_id: req.attemptId,
        epoch: req.epoch,
      };
      phantomSinkMap.set(req.operationId, receipt);
      return receipt;
    },
  };
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qPhantom,
      effectKey: "publish_pkg",
      attemptId: "att_1",
      epoch: 1,
      directiveSeq: 1,
      payload: { channel: "beta" },
      reconcilable: true,
      ttlSeconds: 300,
    }, {
      dispatch: async () => {
        throw new Error("killed before external write");
      },
    }),
    /killed before external write/,
  );

  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qPhantom,
      effectKey: "publish_pkg",
      attemptId: "att_1",
      epoch: 1,
      directiveSeq: 1,
      payload: { channel: "beta" },
      reconcilable: true,
    }, phantomSink),
    (err: unknown) => err instanceof WorkflowConflictError && err.code === "SIDE_EFFECT_IN_FLIGHT_WAIT_TTL",
  );
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qPhantom,
      effectKey: "publish_pkg",
      attemptId: "att_same_epoch_peer",
      epoch: 1,
      directiveSeq: 1,
      payload: { channel: "beta" },
      reconcilable: true,
    }, phantomSink),
    (err: unknown) => err instanceof WorkflowConflictError && err.code === "SIDE_EFFECT_IN_FLIGHT_WAIT_TTL",
  );
  assert.equal(phantomDispatches, 0);

  await asTenant(owner, () => recordCorrection(who, {
    questId: qPhantom,
    content: "Switch publish target to stable",
    summary: "v2 stable",
    spec: { channel: "stable" },
  }));

  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qPhantom,
      effectKey: "publish_pkg",
      attemptId: "att_2",
      epoch: 2,
      directiveSeq: 2,
      payload: { channel: "stable" },
      reconcilable: true,
    }, phantomSink),
    (err: unknown) => err instanceof WorkflowConflictError && err.code === "SIDE_EFFECT_IN_FLIGHT_WAIT_TTL",
  );
  assert.equal(phantomDispatches, 0);

  await asTenant(owner, async () => {
    await sql`update memory.quest_side_effect set in_flight_expires_at = now() - interval '5 seconds'
      where quest_id = ${qPhantom} and effect_key = 'publish_pkg'`;
  });

  const reclaimed = await executeSideEffect(owner, who, {
    questId: qPhantom,
    effectKey: "publish_pkg",
    attemptId: "att_2",
    epoch: 2,
    directiveSeq: 2,
    payload: { channel: "stable" },
    reconcilable: true,
  }, phantomSink);
  assert.equal(reclaimed.executed, true);
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(reclaimed.receipt_id, "rcpt_phantom_1");
  assert.equal(phantomDispatches, 1);

  const qAlreadySettled = await seedQuest(owner, { title: "Reclaim already_settled guard", dedupKey: "inv3:settled" });
  let settledDispatches = 0;
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qAlreadySettled,
      effectKey: "emit_release",
      attemptId: "att_s1",
      epoch: 1,
      directiveSeq: 1,
      payload: { release: "v1" },
      reconcilable: true,
    }, {
      dispatch: async () => {
        throw new Error("initial crash leaving in_flight");
      },
    }),
    /initial crash/,
  );
  const settledRes = await executeSideEffect(owner, who, {
    questId: qAlreadySettled,
    effectKey: "emit_release",
    attemptId: "att_s2",
    epoch: 1,
    directiveSeq: 1,
    payload: { release: "v1" },
    reconcilable: true,
  }, {
    reconcile: async (opId) => {
      await asTenant(owner, async () => {
        await sql`update memory.quest_side_effect set status = 'committed', receipt_id = 'rcpt_raced_winner', in_flight_expires_at = null
          where quest_id = ${qAlreadySettled} and effect_key = 'emit_release' and operation_id = ${opId}`;
      });
      return null;
    },
    dispatch: async (req) => {
      settledDispatches++;
      return { receipt_id: "rcpt_duplicate_bug", payload_sha256: req.payloadSha256 };
    },
  });
  assert.equal(settledRes.executed, false);
  assert.equal(settledRes.deduplicated, true);
  assert.equal(settledRes.receipt_id, "rcpt_raced_winner");
  assert.equal(settledDispatches, 0);

  const [staleCommitOverCommitted] = await asTenant(owner, async () => {
    const [{ op }] = await sql`select operation_id as op from memory.quest_side_effect where quest_id = ${qAlreadySettled} and effect_key = 'emit_release'`;
    return await sql`select memory.quest_side_effect_commit(
      ${qAlreadySettled}::bigint,
      'emit_release',
      ${op},
      'att_s1',
      1::bigint,
      'rcpt_stale_overwrite',
      ${await payloadSha256({ release: "v1" })},
      false,
      'worker',
      null
    ) as res`;
  });
  assert.equal(staleCommitOverCommitted.res.outcome, "already_settled");
  assert.equal(staleCommitOverCommitted.res.receipt_id, "rcpt_raced_winner");

  const qNonRecStale = await seedQuest(owner, { title: "Non-reconcilable stale reclaim guard", dedupKey: "inv3:nonrec-stale" });
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qNonRecStale,
      effectKey: "send_webhook",
      attemptId: "att_nr1",
      epoch: 1,
      directiveSeq: 1,
      payload: { url: "https://example.invalid" },
      reconcilable: false,
    }, {
      dispatch: async () => {
        throw new Error("crash after non-reconcilable send");
      },
    }),
    /crash after non-reconcilable send/,
  );
  await asTenant(owner, () => recordCorrection(who, {
    questId: qNonRecStale,
    content: "Correction after non-reconcilable in_flight",
    summary: "v2",
    spec: { mode: "v2" },
  }));
  const [nonRecStaleRes] = await asTenant(owner, async () => {
    const [{ op, psha }] = await sql`select operation_id as op, payload_sha256 as psha from memory.quest_side_effect where quest_id = ${qNonRecStale} and effect_key = 'send_webhook'`;
    return await sql`select memory.quest_side_effect_reclaim_phantom(
      ${qNonRecStale}::bigint,
      'send_webhook',
      ${op},
      'att_nr1',
      1::bigint,
      1::integer,
      ${psha},
      'worker',
      300,
      true
    ) as res`;
  });
  assert.equal(nonRecStaleRes.res.outcome, "ambiguous_hold");
  const [nonRecRowAfter] = await asTenant(owner, () => sql`select status, reconcilable from memory.quest_side_effect where quest_id = ${qNonRecStale} and effect_key = 'send_webhook'`);
  assert.equal(nonRecRowAfter.status, "ambiguous_pending_verification");
  assert.equal(nonRecRowAfter.reconcilable, false);

  const qOwnership = await seedQuest(owner, { title: "Commit ownership mismatch guard", dedupKey: "inv3:ownership" });
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qOwnership,
      effectKey: "push_tag",
      attemptId: "att_owner_a",
      epoch: 1,
      directiveSeq: 1,
      payload: { tag: "v1" },
      reconcilable: true,
    }, {
      dispatch: async () => {
        throw new Error("crash before commit");
      },
    }),
    /crash before commit/,
  );
  const [ownMismatch] = await asTenant(owner, async () => {
    const [{ op, psha }] = await sql`select operation_id as op, payload_sha256 as psha from memory.quest_side_effect where quest_id = ${qOwnership} and effect_key = 'push_tag'`;
    return await sql`select memory.quest_side_effect_commit(
      ${qOwnership}::bigint,
      'push_tag',
      ${op},
      'att_hijacker',
      1::bigint,
      'rcpt_hijack',
      ${psha},
      false,
      'worker',
      null
    ) as res`;
  });
  assert.equal(ownMismatch.res.outcome, "ownership_mismatch");

  const qPreDispatch = await seedQuest(owner, { title: "Pre-dispatch stale abort", dedupKey: "inv3:predispatch" });
  let preDispatchCalls = 0;
  const preDispatchSink: SideEffectSink = {
    reconcile: async () => {
      await asTenant(owner, () => recordCorrection(who, {
        questId: qPreDispatch,
        content: "Correction before dispatch",
        summary: "v2 before dispatch",
        spec: { channel: "stable" },
      }));
      return null;
    },
    dispatch: async (req) => {
      preDispatchCalls++;
      return { receipt_id: "rcpt_should_not_run", payload_sha256: req.payloadSha256 };
    },
  };
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qPreDispatch,
      effectKey: "deploy_step",
      attemptId: "att_pre",
      epoch: 1,
      directiveSeq: 1,
      payload: { target: "beta" },
      reconcilable: true,
    }, {
      dispatch: async () => {
        throw new Error("initial pre-dispatch failure");
      },
    }),
    /initial pre-dispatch failure/,
  );
  await asTenant(owner, async () => {
    await sql`update memory.quest_side_effect set in_flight_expires_at = now() - interval '5 seconds'
      where quest_id = ${qPreDispatch} and effect_key = 'deploy_step'`;
  });
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qPreDispatch,
      effectKey: "deploy_step",
      attemptId: "att_pre",
      epoch: 1,
      directiveSeq: 1,
      payload: { target: "beta" },
      reconcilable: true,
    }, preDispatchSink),
    (err: unknown) => err instanceof WorkflowConflictError && err.code === "STALE_FENCING_TOKEN",
  );
  assert.equal(preDispatchCalls, 0);
  const leftoverPre = await asTenant(owner, () => sql`select 1 from memory.quest_side_effect where quest_id = ${qPreDispatch} and effect_key = 'deploy_step'`);
  assert.equal(leftoverPre.length, 0);

  const qWire = await seedQuest(owner, { title: "Already-on-wire post-correction", dedupKey: "inv3:wire" });
  const wireSink: SideEffectSink = {
    dispatch: async (req) => {
      await asTenant(owner, () => recordCorrection(who, {
        questId: qWire,
        content: "Correction arrived while RPC was in transit",
        summary: "v2 while on wire",
        spec: { channel: "stable" },
      }));
      return {
        receipt_id: "rcpt_wire_1",
        payload_sha256: req.payloadSha256,
        attempt_id: req.attemptId,
        epoch: req.epoch,
      };
    },
  };
  await assert.rejects(
    () => executeSideEffect(owner, who, {
      questId: qWire,
      effectKey: "tag_release",
      attemptId: "att_1",
      epoch: 1,
      directiveSeq: 1,
      payload: { tag: "v1-beta" },
      reconcilable: true,
    }, wireSink),
    (err: unknown) => err instanceof WorkflowConflictError && err.code === "POST_CORRECTION_IN_FLIGHT_EFFECT",
  );

  const [wireRow] = await asTenant(owner, () => sql`select status, receipt_id, epoch from memory.quest_side_effect
    where quest_id = ${qWire} and effect_key = 'tag_release'`);
  assert.equal(wireRow.status, "committed_under_superseded_epoch");
  assert.equal(wireRow.receipt_id, "rcpt_wire_1");
  assert.equal(Number(wireRow.epoch), 1);

  const comp = await asTenant(owner, () => compensateSideEffect(who, {
    questId: qWire,
    effectKey: "tag_release",
    reason: "Deleted obsolete beta tag",
  }));
  assert.equal(comp.outcome, "compensated");
  const [compRow] = await asTenant(owner, () => sql`select status from memory.quest_side_effect
    where quest_id = ${qWire} and effect_key = 'tag_release'`);
  assert.equal(compRow.status, "compensated");

  const [resurrectComp] = await asTenant(owner, async () => {
    const [{ op, psha }] = await sql`select operation_id as op, payload_sha256 as psha from memory.quest_side_effect where quest_id = ${qWire} and effect_key = 'tag_release'`;
    return await sql`select memory.quest_side_effect_commit(
      ${qWire}::bigint,
      'tag_release',
      ${op},
      'att_1',
      1::bigint,
      'rcpt_resurrect',
      ${psha},
      false,
      'worker',
      null
    ) as res`;
  });
  assert.equal(resurrectComp.res.outcome, "already_settled");
  assert.equal(resurrectComp.res.status, "compensated");
}

async function testInvariant4TranscriptIsolationImmutabilityAndRedaction() {
  const owner = WEN_ID;
  const grpId = await root.begin(async (tx) => {
    const [g] = await tx`insert into memory.access_group (owner_id, name, members, decided_by, created_by)
      values (${owner}::uuid, 'wf-reviewers', '["principal:mac-personal"]'::jsonb, 'human', 'test')
      returning id`;
    return String(g.id);
  });

  const qPrivate = await seedQuest(owner, {
    title: "Restricted personal job",
    context: "personal",
    dedupKey: "inv4:priv",
    readers: "wf-reviewers",
    readersGroup: grpId,
  });

  const memberPersonal = makeWho({ context: "personal", groupIds: [grpId] });
  const ungrantedPersonal = makeWho({ context: "personal", groupIds: [] });
  const memberWork = makeWho({ context: "work", groupIds: [grpId] });
  const quarantinedMember = makeWho({ context: "personal", groupIds: [grpId], quarantined: true });

  await asTenant(owner, () => recordInitialDirective(memberPersonal, {
    questId: qPrivate,
    turnId: "turn_inv4_secret",
    directiveId: "dir_inv4_1",
    content: "Top secret personal decision text",
    summary: "Secret directive",
    spec: { mode: "private" },
    sensitivity: "private",
  }));

  await assert.rejects(
    () => asTenant(owner, () => readTranscriptTurns(ungrantedPersonal, qPrivate)),
    (err: unknown) => err instanceof WorkflowAccessError && err.code === "READERS_GROUP_DENIED",
  );
  await assert.rejects(
    () => asTenant(owner, () => readTranscriptTurns(memberWork, qPrivate)),
    (err: unknown) => err instanceof WorkflowAccessError && err.code === "REALM_ISOLATION_DENIED",
  );
  await assert.rejects(
    () => asTenant(owner, () => readTranscriptTurns(quarantinedMember, qPrivate)),
    (err: unknown) => err instanceof WorkflowAccessError && err.code === "READERS_GROUP_DENIED",
  );

  const turnsBefore = await asTenant(owner, () => readTranscriptTurns(memberPersonal, qPrivate));
  assert.equal(turnsBefore.length, 1);
  assert.equal(turnsBefore[0].content, "Top secret personal decision text");
  assert.equal(turnsBefore[0].redacted_at, null);

  await assert.rejects(
    () => asTenant(owner, async () => {
      await sql`update memory.quest_transcript_turn set content = 'tampered' where turn_id = 'turn_inv4_secret'`;
    }),
    (err: unknown) => (err as { code?: string }).code === "23514",
  );

  const red = await asTenant(owner, () => redactTranscriptTurn("turn_inv4_secret", "owner"));
  assert.ok(red.redacted_at);

  const turnsAfter = await asTenant(owner, () => readTranscriptTurns(memberPersonal, qPrivate));
  assert.equal(turnsAfter.length, 1);
  assert.equal(turnsAfter[0].turn_id, "turn_inv4_secret");
  assert.equal(turnsAfter[0].content, "[redacted]");
  assert.notEqual(turnsAfter[0].redacted_at, null);

  const [dirStillValid] = await asTenant(owner, () => sql`select directive_id, source_turn_id from memory.quest_directive where directive_id = 'dir_inv4_1'`);
  assert.equal(dirStillValid.source_turn_id, "turn_inv4_secret");

  const qOtherTurn = await seedQuest(owner, { title: "Cross-quest turn FK isolation", context: "personal", dedupKey: "inv4:other" });
  await assert.rejects(
    () => asTenant(owner, async () => {
      await sql`insert into memory.quest_transcript_turn (turn_id, parent_turn_id, quest_id, actor, realm, content, content_sha256)
        values ('turn_inv4_cross_parent', 'turn_inv4_secret', ${qOtherTurn}, 'worker-p', 'personal', 'cross link', ${await payloadSha256({ x: 1 })})`;
    }),
    (err: unknown) => (err as { code?: string }).code === "23503",
  );
  await assert.rejects(
    () => asTenant(owner, async () => {
      await sql`insert into memory.quest_directive (directive_id, quest_id, seq, status, source_turn_id, summary, spec_json, realm)
        values ('dir_inv4_cross_turn', ${qOtherTurn}, 1, 'active', 'turn_inv4_secret', 'cross dir', '{}'::jsonb, 'personal')`;
    }),
    (err: unknown) => (err as { code?: string }).code === "23503",
  );

  await asTenant(owner, async () => {
    const h = await payloadSha256({ t: "parent" });
    await sql`insert into memory.quest_transcript_turn (turn_id, parent_turn_id, quest_id, actor, realm, content, content_sha256)
      values ('turn_inv4_del_parent', null, ${qOtherTurn}, 'worker-p', 'personal', 'parent', ${h})`;
    await sql`insert into memory.quest_transcript_turn (turn_id, parent_turn_id, quest_id, actor, realm, content, content_sha256)
      values ('turn_inv4_del_child', 'turn_inv4_del_parent', ${qOtherTurn}, 'worker-p', 'personal', 'child', ${h})`;
    await sql`delete from memory.quest_transcript_turn where turn_id = 'turn_inv4_del_parent'`;
    const [child] = await sql`select parent_turn_id, content from memory.quest_transcript_turn where turn_id = 'turn_inv4_del_child'`;
    assert.equal(child.parent_turn_id, null);
    assert.equal(child.content, "child");
  });
}

async function testInvariant5ObserverPollMvccAndAclNoLeak() {
  const owner = WEN_ID;
  await root`delete from memory.observer_alert where owner_id = ${owner}::uuid`;
  await root`delete from memory.observer_cursor where owner_id = ${owner}::uuid`;
  await root`delete from memory.quest_event where owner_id = ${owner}::uuid`;

  const grpId = await root.begin(async (tx) => {
    const [g] = await tx`insert into memory.access_group (owner_id, name, members, decided_by, created_by)
      values (${owner}::uuid, 'wf-obs-restricted', '["principal:mac-personal"]'::jsonb, 'human', 'test')
      returning id`;
    return String(g.id);
  });

  const qPriv = await seedQuest(owner, {
    title: "Restricted personal event source",
    context: "personal",
    dedupKey: "inv5:priv",
    readers: "wf-obs-restricted",
    readersGroup: grpId,
  });
  const qOpen = await seedQuest(owner, {
    title: "Open personal event source",
    context: "personal",
    dedupKey: "inv5:open",
  });
  const qWork = await seedQuest(owner, {
    title: "Work realm event source",
    context: "work",
    dedupKey: "inv5:work",
  });

  const personalOpenScope = {
    name: "obs-p-open",
    context: "personal",
    computer: "mac-personal",
    projects: [],
    agentType: "review",
    strictProjects: false,
    principal: "mac-personal",
    groupIds: [],
    granted: new Set<string>(),
  };
  const personalGrantedScope = { ...personalOpenScope, groupIds: [grpId] };
  const workScope = {
    name: "obs-w",
    context: "work",
    computer: "mac-work",
    projects: [],
    agentType: "review",
    strictProjects: false,
    principal: "mac-work",
    groupIds: [grpId],
    granted: new Set<string>(),
  };

  await assert.rejects(
    () => asTenant(owner, () => observerPoll(workScope, { observerId: "obs_xrealm", realm: "personal" })),
    (err: unknown) => err instanceof WorkflowAccessError && err.code === "REALM_ISOLATION_DENIED",
  );

  const memberPersonal = makeWho({ context: "personal", groupIds: [grpId] });
  await asTenant(owner, () => recordInitialDirective(memberPersonal, {
    questId: qPriv,
    turnId: "turn_inv5_priv",
    content: "Restricted turn",
    summary: "Restricted summary",
    spec: { secret: true },
  }));

  const pollHidden = await asTenant(owner, () => observerPoll(personalOpenScope, { observerId: "obs_open", realm: "personal" }));
  assert.equal(pollHidden.delta_count, 0);
  assert.equal(pollHidden.to_seq, 0);

  const pollWork = await asTenant(owner, () => observerPoll(workScope, { observerId: "obs_work", realm: "work" }));
  assert.equal(pollWork.delta_count, 0);
  assert.equal(pollWork.to_seq, 0);

  const pollGranted = await asTenant(owner, () => observerPoll(personalGrantedScope, { observerId: "obs_open", realm: "personal" }));
  assert.equal(pollGranted.delta_count, 1);
  assert.ok(pollGranted.to_seq > 0);
  assert.equal(pollGranted.events[0].quest_id, qPriv);

  const pollReplayZero = await asTenant(owner, () => observerPoll(personalGrantedScope, { observerId: "obs_open", realm: "personal" }));
  assert.equal(pollReplayZero.delta_count, 0);
  assert.equal(pollReplayZero.from_seq, pollGranted.to_seq);
  assert.equal(pollReplayZero.to_seq, pollGranted.to_seq);

  await asTenant(owner, async () => {
    await sql`select memory.quest_emit_event(${qPriv}::bigint, 'personal', 'wf-obs-restricted', ${grpId}::uuid, 'result_rejected_stale', 'w-priv', '{"attempt_id":"att_priv"}'::jsonb)`;
    await sql`select memory.quest_emit_event(${qOpen}::bigint, 'personal', null, null, 'result_rejected_stale', 'w-open', '{"attempt_id":"att_open"}'::jsonb)`;
    await sql`select memory.quest_emit_event(${qWork}::bigint, 'work', null, null, 'result_rejected_stale', 'w-work', '{"attempt_id":"att_work"}'::jsonb)`;
  });

  const pollSqlBeforeLimit = await asTenant(owner, () => observerPoll(personalOpenScope, { observerId: "obs_limit1", realm: "personal", limit: 1 }));
  assert.equal(pollSqlBeforeLimit.delta_count, 1);
  assert.equal(pollSqlBeforeLimit.events[0].quest_id, qOpen);
  assert.equal(pollSqlBeforeLimit.alerts_created.length, 1);
  assert.equal(pollSqlBeforeLimit.alerts_created[0].code, "STALE_RESULT_CAUGHT");
  assert.equal(pollSqlBeforeLimit.alerts_created[0].readers_group, null);

  const pollLaterGrantedSameObserver = await asTenant(owner, () => observerPoll(personalGrantedScope, { observerId: "obs_limit1", realm: "personal" }));
  assert.ok(pollLaterGrantedSameObserver.events.some((e) => e.quest_id === qPriv && e.kind === "result_rejected_stale"));
  assert.equal(pollLaterGrantedSameObserver.events.some((e) => e.quest_id === qOpen && e.seq === pollSqlBeforeLimit.events[0].seq), false);

  const qRetro = await seedQuest(owner, {
    title: "Retroactively restricted quest",
    context: "personal",
    dedupKey: "inv5:retro",
  });
  await asTenant(owner, async () => {
    await sql`select memory.quest_emit_event(${qRetro}::bigint, 'personal', null, null, 'result_rejected_stale', 'w-retro', '{"attempt_id":"att_retro"}'::jsonb)`;
  });
  const preRetroPoll = await asTenant(owner, () => observerPoll(personalOpenScope, { observerId: "obs_retro_pre", realm: "personal" }));
  assert.ok(preRetroPoll.alerts_created.some((a) => a.quest_id === qRetro));

  await root`update memory.quest set readers = 'wf-obs-restricted', readers_group = ${grpId}::uuid where owner_id = ${owner}::uuid and id = ${qRetro}`;

  const postRetroOpenPoll = await asTenant(owner, () => observerPoll(personalOpenScope, { observerId: "obs_retro_post", realm: "personal" }));
  assert.equal(postRetroOpenPoll.events.some((e) => e.quest_id === qRetro), false);
  assert.equal(postRetroOpenPoll.alerts_created.some((a) => a.quest_id === qRetro), false);

  const postRetroOpenAlerts = await asTenant(owner, () => readObserverAlerts(personalOpenScope, { observerId: "obs_retro_pre", realm: "personal" }));
  assert.equal(postRetroOpenAlerts.some((a) => Number(a.quest_id) === qRetro), false);

  const postRetroMemberPoll = await asTenant(owner, () => observerPoll(personalGrantedScope, { observerId: "obs_retro_post", realm: "personal" }));
  const retroAlert = postRetroMemberPoll.alerts_created.find((a) => a.quest_id === qRetro);
  assert.ok(retroAlert);
  assert.equal(retroAlert.readers, "wf-obs-restricted");
  assert.equal(retroAlert.readers_group, grpId);

  const pollWorkAfter = await asTenant(owner, () => observerPoll(workScope, { observerId: "obs_work", realm: "work" }));
  assert.equal(pollWorkAfter.delta_count, 1);
  assert.equal(pollWorkAfter.events[0].quest_id, qWork);
  assert.equal(pollWorkAfter.alerts_created[0].code, "STALE_RESULT_CAUGHT");

  const dbUrl = Deno.env.get("SUPABASE_DB_URL")!;
  const connA = postgres(dbUrl, { max: 1, prepare: false, connection: { search_path: "memory,extensions,public" } });
  const connZ = postgres(dbUrl, { max: 1, prepare: false, connection: { search_path: "memory,extensions,public" } });
  const connB = postgres(dbUrl, { max: 1, prepare: false, connection: { search_path: "memory,extensions,public" } });
  try {
    const baseline = await asTenant(owner, () => observerPoll(personalOpenScope, { observerId: "obs_mvcc_3tx", realm: "personal" }));

    let releaseA!: () => void;
    let releaseZ!: () => void;
    let aHasXid!: () => void;
    let zHasXid!: () => void;
    const waitAXid = new Promise<void>((r) => { aHasXid = r; });
    const waitZXid = new Promise<void>((r) => { zHasXid = r; });

    const txADone = connA.begin(async (tx) => {
      await tx.unsafe("set local role memory_tenant");
      await tx`select set_config('memory.owner', ${owner}, true)`;
      await tx`insert into memory.quest_note (quest_id, author, kind, body) values (${qOpen}, 'txA', 'comment', 'grab xid A')`;
      aHasXid();
      await new Promise<void>((r) => { releaseA = r; });
      const [rA] = await tx`select memory.quest_emit_event(${qOpen}::bigint, 'personal', null, null, 'mvcc_3tx_txA_second', 'txA', '{"order":2}'::jsonb) as seq`;
      return Number(rA.seq);
    });
    await waitAXid;

    const txZDone = connZ.begin(async (tx) => {
      await tx.unsafe("set local role memory_tenant");
      await tx`select set_config('memory.owner', ${owner}, true)`;
      await tx`insert into memory.quest_note (quest_id, author, kind, body) values (${qOpen}, 'txZ', 'comment', 'hold open xid Z')`;
      zHasXid();
      await new Promise<void>((r) => { releaseZ = r; });
    });
    await waitZXid;

    const seqB = await connB.begin(async (tx) => {
      await tx.unsafe("set local role memory_tenant");
      await tx`select set_config('memory.owner', ${owner}, true)`;
      const [rB] = await tx`select memory.quest_emit_event(${qOpen}::bigint, 'personal', null, null, 'mvcc_3tx_txB_first', 'txB', '{"order":1}'::jsonb) as seq`;
      return Number(rB.seq);
    });

    releaseA();
    const seqA = await txADone;
    assert.ok(seqA > seqB);

    const pollWhileZOpen = await asTenant(owner, () => observerPoll(personalOpenScope, { observerId: "obs_mvcc_3tx", realm: "personal" }));
    assert.equal(pollWhileZOpen.from_seq, baseline.to_seq);
    assert.equal(pollWhileZOpen.delta_count, 2);
    assert.deepEqual(pollWhileZOpen.events.map((e) => e.seq), [seqB, seqA]);
    assert.deepEqual(pollWhileZOpen.events.map((e) => e.kind), ["mvcc_3tx_txB_first", "mvcc_3tx_txA_second"]);

    releaseZ();
    await txZDone;
  } finally {
    await connA.end();
    await connZ.end();
    await connB.end();
  }
}

try {
  const hashCheck = await payloadSha256({ a: 1, b: 2 });
  assert.equal(hashCheck.length, 64);
  await testInvariant1DedupAndConstraints();
  await testInvariant2DirectiveSupersessionFencingAndResumeBrief();
  await testInvariant3SideEffectCrashWindowAndOrdering();
  await testInvariant4TranscriptIsolationImmutabilityAndRedaction();
  await testInvariant5ObserverPollMvccAndAclNoLeak();
  console.log(JSON.stringify({ ok: true, invariants: 5 }));
} finally {
  await root.end();
}
Deno.exit(0);
