import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { idOf } from "./bed.ts";
import { bedOf, newOwner } from "./cleanup-bed.ts";
import { denoScript, exec, SKIP, sql, startStorageBed, type RealMemory } from "./server.ts";

let memory: RealMemory;
let bed: ReturnType<typeof bedOf>;

before(async () => {
  if (SKIP) return;
  memory = await startStorageBed({});
  bed = bedOf(memory);
});

after(async () => {
  await memory?.close();
});

test("workflow v2: MCP post_quest supports optional dedup_key and risk_tier with active collision handling and post-terminal reuse", { skip: SKIP }, async () => {
  const owner = newOwner("wfdedup");
  const session = await bed.open(owner, { name: "wf-lead", context: "personal" });

  const first = await session.send("post_quest", {
    title: "Workflow v2 dedup task",
    brief: "Verify active dedup key behavior.",
    done_when: "Active dedup prevents duplicate quests.",
    context: "personal",
    project: "gewenyu99/heyclyde",
    dedup_key: "github:gewenyu99/heyclyde#145",
    risk_tier: "high",
  });
  assert.ok(!first.error, first.text);
  const firstId = Number(/#(\d+)/.exec(first.text)![1]);

  const [row] = sql(`select dedup_key, risk_tier, epoch::int as epoch, current_directive_seq::int as seq from memory.quest where id = ${firstId}`);
  assert.deepEqual(row, { dedup_key: "github:gewenyu99/heyclyde#145", risk_tier: "high", epoch: 1, seq: 1 });

  const dup = await session.send("post_quest", {
    title: "Duplicate attempt",
    brief: "Should return the existing active quest.",
    done_when: "No second quest created.",
    context: "personal",
    project: "gewenyu99/heyclyde",
    dedup_key: "github:gewenyu99/heyclyde#145",
    risk_tier: "medium",
  });
  assert.ok(!dup.error, dup.text);
  assert.match(dup.text, new RegExp(`Active quest #${firstId} already exists`));
  const [{ n }] = sql(`select count(*)::int as n from memory.quest where owner_id = '${owner.id}' and dedup_key = 'github:gewenyu99/heyclyde#145'`);
  assert.equal(n, 1);

  const badTier = await session.send("post_quest", {
    title: "Bad risk tier",
    brief: "Should be refused.",
    done_when: "Refused cleanly.",
    risk_tier: "extreme",
  });
  assert.equal(badTier.error, true);
  assert.match(badTier.text, /risk_tier must be low, medium or high/);

  const abandoned = await session.send("abandon_quest", { id: firstId, reason: "Close to test reuse" });
  assert.ok(!abandoned.error, abandoned.text);

  const followUp = await session.send("post_quest", {
    title: "Post-terminal follow-up",
    brief: "Same dedup key after abandon must create a new quest.",
    done_when: "New quest id created.",
    context: "personal",
    project: "gewenyu99/heyclyde",
    dedup_key: "github:gewenyu99/heyclyde#145",
    risk_tier: "medium",
  });
  assert.ok(!followUp.error, followUp.text);
  const secondId = Number(/#(\d+)/.exec(followUp.text)![1]);
  assert.notEqual(secondId, firstId);

  const restricted = await session.send("post_quest", {
    title: "SecretRestrictedTitleXYZ",
    brief: "Author only quest with dedup key.",
    done_when: "Hidden from other agents.",
    context: "personal",
    project: "gewenyu99/heyclyde",
    dedup_key: "secret:dedup-1",
    readers: "@author",
  });
  assert.ok(!restricted.error, restricted.text);
  const other = await bed.open(owner, { name: "wf-other", context: "personal", client: "other-app" });
  const restrictedDup = await other.send("post_quest", {
    title: "Collision probe",
    brief: "Should be refused without leaking secret title.",
    done_when: "No leak.",
    context: "personal",
    project: "gewenyu99/heyclyde",
    dedup_key: "secret:dedup-1",
  });
  assert.equal(restrictedDup.error, true);
  assert.match(restrictedDup.text, /An active quest with that dedup_key already exists/);
  assert.equal(restrictedDup.text.includes("SecretRestrictedTitleXYZ"), false);
});

test("workflow v2: owner redact sweep tombstones quest_transcript_turn while preserving directive FK", { skip: SKIP }, async () => {
  const owner = newOwner("wfredact");
  const session = await bed.open(owner, { name: "wf-redactor", context: "personal" });

  const secretPhrase = "OrionLighthouseVaultPhrase9941";
  const remembered = await session.send("remember", {
    pattern: "observations",
    title: "Workflow secret note",
    body: `Contains ${secretPhrase} for redaction parity test.`,
    evidence: "Tier 3 workflow v2 test.",
  });
  assert.ok(!remembered.error, remembered.text);
  const entryId = idOf(remembered.text);

  const posted = await session.send("post_quest", {
    title: "Transcript redaction test",
    brief: "Verify redacted_at tombstone on transcript turn.",
    done_when: "Tombstone keeps directive FK intact.",
    context: "personal",
  });
  assert.ok(!posted.error, posted.text);
  const qid = Number(/#(\d+)/.exec(posted.text)![1]);

  exec(`begin;
    select set_config('memory.owner', '${owner.id}', true);
    select memory.quest_record_initial_directive(
      ${qid}::bigint,
      'owner',
      'turn_redact_1',
      'Directive quoting ${secretPhrase} verbatim',
      'Summary mentioning ${secretPhrase}',
      '{"note":"${secretPhrase}"}'::jsonb,
      'dir_redact_1',
      'normal'
    );
  commit;`);

  const preview = await bed.me(owner, "POST", "/me/cleanup", { kind: "redact", mode: "spans", ids: [entryId], spans: [secretPhrase] });
  assert.equal(preview.status, 200, preview.text);
  const details = await bed.me(owner, "GET", `/me/cleanup/${preview.data.id}`);
  assert.equal(details.status, 200, details.text);
  const confirmed = await bed.me(owner, "POST", `/me/cleanup/${preview.data.id}/confirm`, { expected_chain_hash: details.data.chain_hash });
  assert.equal(confirmed.status, 200, confirmed.text);
  const status = await bed.sweepUntil(owner, preview.data.id, ["completed", "needs_attention"]);
  assert.equal(status, "completed");

  const [turn] = sql(`select turn_id, content, redacted_at from memory.quest_transcript_turn where owner_id = '${owner.id}' and turn_id = 'turn_redact_1'`);
  assert.equal(turn.turn_id, "turn_redact_1");
  assert.equal(turn.content, "[redacted]");
  assert.notEqual(turn.redacted_at, null);

  const [directive] = sql(`select directive_id, source_turn_id, summary, spec_json from memory.quest_directive where owner_id = '${owner.id}' and directive_id = 'dir_redact_1'`);
  assert.equal(directive.source_turn_id, "turn_redact_1");
  assert.equal(directive.summary.includes(secretPhrase), false);
  assert.equal(JSON.stringify(directive.spec_json).includes(secretPhrase), false);
});

test("workflow v2: all five Postgres invariants hold under memory_tenant RLS and concurrent MVCC", { skip: SKIP }, () => {
  const out = denoScript("workflow_v2_pg.ts");
  const parsed = JSON.parse(out.trim().split("\n").at(-1)!);
  assert.deepEqual(parsed, { ok: true, invariants: 5 });
});
