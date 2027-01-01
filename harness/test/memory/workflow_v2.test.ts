import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { bearer, idOf } from "./bed.ts";
import { request } from "../../src/request.ts";
import { bedOf, newOwner } from "./cleanup-bed.ts";
import { apply, asTenant, denoScript, exec, SKIP, sql, startStorageBed, type RealMemory } from "./server.ts";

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

  const workSession = await bed.open(owner, { name: "wf-work", context: "work", client: "work-app" });
  const workSameDedup = await workSession.send("post_quest", {
    title: "Work realm same dedup key",
    brief: "Cross-realm dedup keys must not collide.",
    done_when: "Created independently with high risk floor.",
    context: "work",
    project: "gewenyu99/heyclyde",
    dedup_key: "github:gewenyu99/heyclyde#145",
  });
  assert.ok(!workSameDedup.error, workSameDedup.text);
  const workId = Number(/#(\d+)/.exec(workSameDedup.text)![1]);
  assert.notEqual(workId, secondId);
  const [workRow] = sql(`select risk_tier from memory.quest where id = ${workId}`);
  assert.equal(workRow.risk_tier, "high");

  const expandedDedup = await session.send("post_quest", {
    title: "Post-redaction dedup overflow",
    brief: "Redaction expands SSN token past 200 chars.",
    done_when: "Refused cleanly.",
    context: "personal",
    dedup_key: `${"a".repeat(187)} 123-45-6789`,
  });
  assert.equal(expandedDedup.error, true);
  assert.match(expandedDedup.text, /dedup_key must be 1 to 200 characters/);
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
    dedup_key: `key:${secretPhrase}`,
  });
  assert.ok(!posted.error, posted.text);
  const qid = Number(/#(\d+)/.exec(posted.text)![1]);

  const postedChildOnly = await session.send("post_quest", {
    title: "Child table redaction preview test",
    brief: "Parent quest row itself has no secret text.",
    done_when: "Preview finds secret inside quest_event only.",
    context: "personal",
  });
  assert.ok(!postedChildOnly.error, postedChildOnly.text);
  const qChildId = Number(/#(\d+)/.exec(postedChildOnly.text)![1]);

  exec(`begin;
    select set_config('memory.owner', '${owner.id}', true);
    select memory.quest_record_initial_directive(
      ${qid}::bigint,
      'owner',
      'turn_redact_1',
      'Directive quoting ${secretPhrase} verbatim',
      'Summary mentioning ${secretPhrase}',
      '{"note":"${secretPhrase}","${secretPhrase}":"secret-key-val"}'::jsonb,
      'dir_redact_1',
      'normal'
    );
    select memory.quest_emit_event(
      ${qid}::bigint,
      'personal',
      null,
      null,
      'custom_secret_key_event',
      'owner',
      '{"${secretPhrase}":"payload-val","nested":{"${secretPhrase}":"inner"}}'::jsonb
    );
    select memory.quest_emit_event(
      ${qChildId}::bigint,
      'personal',
      null,
      null,
      'child_only_secret_event',
      'owner',
      '{"${secretPhrase}":"only-in-child-event"}'::jsonb
    );
  commit;`);

  const preRedactQuestBackup = (await bed.backup(memory.adminToken, ["quest"]))
    .filter((line) => {
      const parsed = JSON.parse(line);
      return parsed.row.owner_id === owner.id && Number(parsed.row.id) === qid;
    });
  assert.equal(preRedactQuestBackup.length, 1);

  const preview = await bed.me(owner, "POST", "/me/cleanup", { kind: "redact", mode: "spans", ids: [entryId], spans: [secretPhrase] });
  assert.equal(preview.status, 200, preview.text);
  const details = await bed.me(owner, "GET", `/me/cleanup/${preview.data.id}`);
  assert.equal(details.status, 200, details.text);
  const previewQuestIds = (details.data.also_changes?.quests ?? []).map((q: { id: string }) => Number(q.id));
  assert.ok(previewQuestIds.includes(qid), JSON.stringify(details.data.also_changes));
  assert.ok(previewQuestIds.includes(qChildId), JSON.stringify(details.data.also_changes));
  const confirmed = await bed.me(owner, "POST", `/me/cleanup/${preview.data.id}/confirm`, { expected_chain_hash: details.data.chain_hash });
  assert.equal(confirmed.status, 200, confirmed.text);
  const status = await bed.sweepUntil(owner, preview.data.id, ["completed", "needs_attention"]);
  assert.equal(status, "completed");

  const [questAfter] = sql(`select dedup_key from memory.quest where owner_id = '${owner.id}' and id = ${qid}`);
  assert.equal(questAfter.dedup_key, null);

  const [turn] = sql(`select turn_id, content, redacted_at from memory.quest_transcript_turn where owner_id = '${owner.id}' and turn_id = 'turn_redact_1'`);
  assert.equal(turn.turn_id, "turn_redact_1");
  assert.equal(turn.content, "[redacted]");
  assert.notEqual(turn.redacted_at, null);

  const [directive] = sql(`select directive_id, source_turn_id, summary, spec_json from memory.quest_directive where owner_id = '${owner.id}' and directive_id = 'dir_redact_1'`);
  assert.equal(directive.source_turn_id, "turn_redact_1");
  assert.equal(directive.summary.includes(secretPhrase), false);
  assert.equal(JSON.stringify(directive.spec_json).includes(secretPhrase), false);
  assert.equal(typeof directive.spec_json, "object");

  const [evAfter] = sql(`select payload_json from memory.quest_event where owner_id = '${owner.id}' and kind = 'custom_secret_key_event'`);
  assert.equal(JSON.stringify(evAfter.payload_json).includes(secretPhrase), false);
  assert.equal(typeof evAfter.payload_json, "object");

  const reimportLine = JSON.parse(preRedactQuestBackup[0]);
  reimportLine.row.id = 88881;
  const restoredOldQuest = await request("POST", `${memory.url}/api/v1/import`, {
    headers: { ...bearer(memory.adminToken), "content-type": "application/x-ndjson" },
    body: JSON.stringify(reimportLine) + "\n",
    timeoutMs: 30_000,
  });
  assert.equal(restoredOldQuest.status, 200, restoredOldQuest.text);
  const [restoredQuestRow] = sql(`select dedup_key, title from memory.quest where owner_id = '${owner.id}' and id = 88881`);
  assert.equal(restoredQuestRow.dedup_key, null);
});

test("workflow v2: imported quest_event overrides source-cluster commit_xid and is immediately visible to observer_poll", { skip: SKIP }, async () => {
  const owner = newOwner("wfimport");
  const session = await bed.open(owner, { name: "wf-importer", context: "personal" });
  const posted = await session.send("post_quest", {
    title: "Import visibility quest",
    brief: "Imported events must be visible to observer_poll.",
    done_when: "Observer polls imported event cleanly.",
    context: "personal",
  });
  assert.ok(!posted.error, posted.text);
  const qid = Number(/#(\d+)/.exec(posted.text)![1]);

  const imported = await request("POST", `${memory.url}/api/v1/import`, {
    headers: bearer(memory.adminToken),
    body: JSON.stringify({
      table: "quest_event",
      row: {
        seq: 99991,
        commit_xid: "500000000",
        owner_id: owner.id,
        quest_id: qid,
        realm: "personal",
        readers: null,
        readers_group: null,
        kind: "imported_event_visible",
        actor: "backup",
        payload_json: { restored: true },
        created_at: new Date().toISOString(),
      },
    }) + "\n",
    timeoutMs: 30_000,
  });
  assert.equal(imported.status, 200, imported.text);

  const polledRows = asTenant(owner.id, "select memory.observer_poll('obs_import_check', 'personal') as res");
  assert.ok(Array.isArray(polledRows), JSON.stringify(polledRows));
  const res = polledRows[0].res;
  assert.ok(res.events.some((e: { kind: string; seq: number }) => e.kind === "imported_event_visible" && e.seq === 99991));
});

test("workflow v2: all five Postgres invariants hold under memory_tenant RLS and concurrent MVCC", { skip: SKIP }, () => {
  const out = denoScript("workflow_v2_pg.ts");
  const parsed = JSON.parse(out.trim().split("\n").at(-1)!);
  assert.deepEqual(parsed, { ok: true, invariants: 5 });
});

test("workflow v2: redact sweep skips absent workflow v2 tables cleanly on pre-migration schema", { skip: SKIP }, async () => {
  const owner = newOwner("wfpremig");
  const session = await bed.open(owner, { name: "wf-premig", context: "personal" });
  const secretPhrase = "PreMigAbsentTableToken8821";
  const remembered = await session.send("remember", {
    pattern: "observations",
    title: "Pre-migration scrub note",
    body: `Contains ${secretPhrase} for absent-table test.`,
    evidence: "Tier 3 workflow v2 test.",
  });
  assert.ok(!remembered.error, remembered.text);
  const entryId = idOf(remembered.text);

  exec(`drop table if exists memory.observer_alert, memory.observer_cursor, memory.quest_event, memory.quest_directive, memory.quest_transcript_turn cascade;`);
  try {
    const preview = await bed.me(owner, "POST", "/me/cleanup", { kind: "redact", mode: "spans", ids: [entryId], spans: [secretPhrase] });
    assert.equal(preview.status, 200, preview.text);
    const details = await bed.me(owner, "GET", `/me/cleanup/${preview.data.id}`);
    assert.equal(details.status, 200, details.text);
    const confirmed = await bed.me(owner, "POST", `/me/cleanup/${preview.data.id}/confirm`, { expected_chain_hash: details.data.chain_hash });
    assert.equal(confirmed.status, 200, confirmed.text);
    const status = await bed.sweepUntil(owner, preview.data.id, ["completed", "needs_attention"]);
    assert.equal(status, "completed");
  } finally {
    apply("20261230150000_workflow_v2_quest_records.sql");
  }
});
