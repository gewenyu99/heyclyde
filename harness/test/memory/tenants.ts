/**
 * Tier 3 support for R48 to R50 (#53 to #55): Clyde's tables, split into the 21 global ones and the 53 an owner holds, and
 * SQL that writes one row into every owned table for whoever memory.owner names. The SQL never names owner_id except on the
 * four billing tables whose key always was the owner, so it runs both before the tenancy migration (to check its backfill)
 * and after it (where each row's owner comes from memory.owner).
 */

/** Wen's owner id in the tests: setting owner_id, which every row written as postgres with no memory.owner belongs to, and
 * the tenant the runtime token and the console run as. */
export const WEN_ID = '7e570000-0000-4000-8000-00000000c1de'

export const GLOBAL_TABLES = [
  'setting', 'link_type_weight', 'param_set', 'allocation', 'auth_miss', 'question', 'qrel', 'allowed_email', 'plan',
  'billing_event', 'billing_action', 'signup_attempt', 'oauth_consent', 'install_claim', 'openai_usage', 'embed_usage',
  // Partner invites (20261122020000_partner_invites.sql): service role only, memory_tenant holds no privilege on either.
  'invite', 'invite_redemption',
  // The free seats by person (20261229220000_free_seats_by_person.sql): service role only too.
  'free_seat', 'signup_count', 'deleted_account',
]

export const OWNED_TABLES = [
  'access_group', 'account', 'admin_audit', 'agent', 'agent_binding', 'blob', 'board_seen', 'burst', 'co_use', 'confidence_log', 'device',
  'entitlement', 'entry', 'entry_access_policy', 'entry_blob', 'entry_embedding', 'entry_grant', 'entry_provenance', 'event', 'feedback', 'grant_audit',
  'judge_cache', 'link', 'mcp_client', 'mcp_session', 'message', 'message_delivery', 'principal_policy', 'quest', 'quest_blob', 'quest_note', 'retrieval',
  'shadow_retrieval', 'source', 'upload', 'usage',
  // Amnestics, forget and redact (20261229120000).
  'amnestic_mask', 'cleanup_request', 'cold_redact_overlay', 'entry_agent_blob', 'entry_agent_view', 'forgotten_entry', 'owner_cache_epoch',
  'pending_storage_delete', 'redact_job', 'redact_tombstone',
  // Nonces of the chat card receipts that were used (20261230000000).
  'card_approval_use', 'wake_host', 'wake_endpoint', 'wake',
  // Asking for access (20261230010000).
  'access_denial', 'access_group_join_request', 'access_hint', 'access_hint_probe', 'access_request', 'account_access_setting',
  'quest_transcript_turn', 'quest_directive', 'quest_side_effect', 'quest_event', 'observer_cursor', 'observer_alert', 'access_note_ask', 'access_audience',
  'message_blob', 'blob_release', 'account_limit_override',
]

/** Owned tables no export carries: what the server works out again from the others, and requests that are still open. */
export const NOT_EXPORTED = ['cleanup_request', 'cold_redact_overlay', 'entry_agent_blob', 'entry_agent_view', 'owner_cache_epoch',
  'pending_storage_delete', 'redact_job', 'card_approval_use', 'access_group_join_request', 'access_hint', 'access_hint_probe', 'account_access_setting', 'blob_release']

export const VIEWS = ['entry_agent_current', 'entry_agent_live', 'entry_current', 'unanswered_recall', 'entries_overview', 'links_readable', 'recalls_recent', 'events_recent']

/** One row in every owned table, for the owner memory.owner names when it runs. tag keeps ids that are unique across
 * owners (device tokens) apart. */
export function seedEveryTable(tag: string): string {
  const t = tag.replace(/[^a-z0-9]/g, '')
  const sha = (n: number) => `'${String(n).repeat(64).slice(0, 64)}'`
  return `do $seed$
declare me uuid := nullif(current_setting('memory.owner', true), '')::uuid; rid uuid := gen_random_uuid(); mid bigint; qid bigint;
begin
  insert into memory.account (owner_id, email, email_confirmed) values (me, 'seed-${t}@example.com', true);
  insert into memory.entitlement (owner_id, provider, state, event_at) values (me, 'polar', 'pending', now());
  insert into memory.usage (owner_id, period, kind, amount) values (me, date_trunc('month', now())::date, 'recalls_month', 1);
  insert into memory.burst (owner_id) values (me);
  insert into memory.admin_audit (action, target) values ('seed', 'seed');
  insert into memory.agent (name, context, surface, description) values ('seed-agent', 'both', 'test', 'seed');
  insert into memory.agent_binding (principal, client, agent) values ('seed-device', 'seed-client', 'seed-agent');
  insert into memory.blob (sha256, media_type, size, content) values (${sha(1)}, 'text/plain', 4, 'seed'::bytea);
  insert into memory.board_seen (principal, agent) values ('seed-device', 'seed-agent');
  insert into memory.source (id, kind) values ('seed-src', 'test');
  insert into memory.entry (id, title, body, source_id) values ('seed-a', 'Seed A', 'seed', 'seed-src'), ('seed-b', 'Seed B', 'seed', 'seed-src');
  insert into memory.link (src, dst, type) values ('seed-a', 'seed-b', 'co_used');
  insert into memory.co_use (src, dst) values ('seed-a', 'seed-b');
  insert into memory.confidence_log (target, reason) values ('entry:seed-a', 'seed');
  insert into memory.device (name, token_sha256, owner_id) values ('seed-device', md5('${t}' || random()::text), me);
  insert into memory.entry_blob (entry_id, name, sha256, kind) values ('seed-a', 'seed.txt', ${sha(1)}, 'document');
  insert into memory.entry_embedding (entry_id, model, content_sha256, embedding)
    values ('seed-a', 'seed', 'seed', array_fill(0.1, array[1024])::extensions.vector);
  insert into memory.entry_provenance (entry_id, device, agent) values ('seed-a', 'seed-device', 'seed-agent');
  insert into memory.event (event, payload) values ('seed', '{}');
  insert into memory.mcp_session (id, arm) values ('seed-session-${t}', 'hybrid');
  insert into memory.mcp_client (session_id, client) values ('seed-session-${t}', 'seed-client');
  insert into memory.retrieval (id, mcp_session, arm, query) values (rid, 'seed-session-${t}', 'hybrid', 'seed');
  insert into memory.feedback (retrieval_id, source, verdict, entry_id) values (rid, 'agent', 'used', 'seed-a');
  insert into memory.judge_cache (query_sha, entry_id, content_sha, judge_version, p) values ('q', 'seed-a', 'c', 'v', 0.5);
  insert into memory.shadow_retrieval (retrieval_id, param_set, status) values (rid, 'hybrid.v1', 'ranked');
  insert into memory.message (sender, recipient, body) values ('seed', 'seed-agent', 'seed') returning id into mid;
  insert into memory.message_delivery (message_id, recipient) values (mid, 'seed-agent');
  insert into memory.quest (title, brief, done_when, posted_by, posted_device, result_entry)
    values ('Seed', 'seed', 'seed', 'seed-agent', 'seed-device', 'seed-a') returning id into qid;
  insert into memory.quest_blob (quest_id, name, sha256) values (qid, 'seed.txt', ${sha(1)});
  insert into memory.quest_note (quest_id, author, kind) values (qid, 'seed-agent', 'post');
  -- One event of a quest record, where the schema has them.
  if exists (select 1 from pg_attribute where attrelid = 'memory.quest_note'::regclass and attname = 'record_no' and not attisdropped) then
    insert into memory.quest_note (quest_id, author, kind, body, record_no) values (qid, 'seed-agent', 'progress', '{"base":0,"rev":"r1"}', 1);
  end if;
  insert into memory.upload (sha256, principal, size, media_type) values (${sha(2)}, 'seed-device', 4, 'text/plain');
  -- R48's backfill test seeds the schema from before access groups.
  if to_regclass('memory.access_group') is not null then
    insert into memory.access_group (name, members, created_by) values ('seed-group', '["principal:seed-device"]', 'seed-agent');
  end if;
  if to_regclass('memory.entry_access_policy') is not null then
    insert into memory.entry_access_policy (entry_id, readers) values ('seed-a', '@author') on conflict (owner_id, entry_id) do nothing;
    insert into memory.entry_grant (entry_id, source) values ('seed-a', '@author') on conflict do nothing;
    insert into memory.principal_policy (principal, role_tags) values ('seed-device', '{seed}');
    insert into memory.grant_audit (actor, target_type, target_id, action) values ('owner', 'entry', 'seed-a', 'seed');
  end if;
  -- Nor had it these. The tombstone's hash is no seeded note's, so nothing above is refused by it.
  if to_regclass('memory.amnestic_mask') is not null then
    insert into memory.amnestic_mask (entry_id, fields, spans, applied_by) values ('seed-a', '{title}', '["Seed"]', 'seed');
    insert into memory.entry_agent_view (entry_id, masked_title) values ('seed-a', '[redacted] A') on conflict do nothing;
    insert into memory.entry_agent_blob (entry_id, name, original_sha256, masked_sha256, masked_size, media_type, content)
      values ('seed-a', 'seed.txt', ${sha(1)}, ${sha(3)}, 4, 'text/plain', 'seed'::bytea);
    insert into memory.forgotten_entry (forget_group_id, entry_id, actor) values (gen_random_uuid(), 'seed-gone', 'seed');
    insert into memory.redact_tombstone (id_sha256, mode) values (${sha(4)}, 'entry');
    insert into memory.cleanup_request (chain_hash, target_ids_temp, requested_by) values ('seed', '{seed-b}', 'seed');
    insert into memory.redact_job (mode, chain_hash, target_ids_temp, requested_by) values ('entry', 'seed', '{seed-b}', 'seed');
    insert into memory.cold_redact_overlay (entry_id, scrubbed_record) values ('seed-cold', '{"id": "seed-cold"}');
    insert into memory.pending_storage_delete (sha256) values (${sha(5)});
    insert into memory.owner_cache_epoch default values on conflict do nothing;
  end if;
  if to_regclass('memory.message_blob') is not null then
    insert into memory.message_blob (message_id, name, sha256, kind) values (mid, 'seed.txt', ${sha(1)}, 'document');
    insert into memory.blob_release (owner_id, sha256) values (me, ${sha(6)});
    insert into memory.account_limit_override (owner_id, reason) values (me, 'seed');
  end if;
  if to_regclass('memory.card_approval_use') is not null then
    insert into memory.card_approval_use (jti, kind, expires_at) values (gen_random_uuid(), 'forget_confirm', now() + interval '1 day');
  end if;
  if to_regclass('memory.access_request') is not null then
    insert into memory.access_hint (credential, entry_ids) values ('principal:seed-device', '[{"id": "seed-a", "version": 1}]');
    insert into memory.access_hint_probe (credential) values ('principal:seed-device');
    insert into memory.access_request (credential, agent_name, entry_ids, reason) values ('principal:seed-device', 'seed-agent', '[{"id": "seed-a", "version": 1}]', 'seed');
    insert into memory.access_group_join_request (group_id, members, reason, created_by, created_principal)
      select id, '["principal:seed-device"]', 'seed', 'seed-agent', 'seed-device' from memory.access_group where owner_id = memory.owner_default() and name = 'seed-group';
    -- Only the owner says no, so this says it is the owner for these.
    perform set_config('memory.decided_by', 'owner', true);
    insert into memory.access_denial (credential, entry_id) values ('principal:seed-device', 'seed-a');
    insert into memory.account_access_setting (in_chat_yes_enabled) values (false);
    if to_regclass('memory.access_note_ask') is not null then
      insert into memory.access_audience (audience, group_id) select 'seed-topic', id from memory.access_group where owner_id = me limit 1;
      insert into memory.access_note_ask (quest_id, audience, agent_name, principal) values (qid, 'seed-topic', 'seed-agent', 'seed-device');
    end if;
    perform set_config('memory.decided_by', '', true);
  end if;
  if to_regclass('memory.quest_transcript_turn') is not null then
    insert into memory.quest_transcript_turn (turn_id, quest_id, actor, realm, content, content_sha256)
      values ('seed-turn-1', qid, 'seed-agent', 'personal', 'seed turn', ${sha(6)});
    insert into memory.quest_directive (directive_id, quest_id, seq, status, source_turn_id, summary, spec_json, realm)
      values ('seed-dir-1', qid, 1, 'active', 'seed-turn-1', 'seed directive', '{"mode":"seed"}'::jsonb, 'personal');
    insert into memory.quest_side_effect (quest_id, effect_key, operation_id, attempt_id, epoch, payload_sha256, status, receipt_id)
      values (qid, 'seed-effect', 'op_seed_0001', 'att_seed_1', 1, ${sha(7)}, 'committed', 'rcpt_seed_1');
    insert into memory.quest_event (quest_id, realm, kind, actor, payload_json)
      values (qid, 'personal', 'quest_created', 'seed-agent', '{}'::jsonb);
    insert into memory.observer_cursor (observer_id, realm, last_seq)
      values ('obs-seed', 'personal', 0);
    insert into memory.observer_alert (observer_id, quest_id, realm, event_seq, severity, code, detail)
      values ('obs-seed', qid, 'personal', 1, 'info', 'SEED_ALERT', 'seed alert');
  end if;
  if to_regclass('memory.wake') is not null then
    insert into memory.wake_host (host_id, principal, token_sha256) values (rid, 'seed-device', ${sha(8)});
    insert into memory.wake_endpoint (agent_name, host_id) values ('seed-agent', rid);
    insert into memory.wake (agent_name, subject, quest_id, quest_epoch, reason, requested_as, requested_by, requested_principal)
      values ('seed-agent', 'quest:' || qid, qid, 1, 'urgent_quest', 'owner', 'owner', 'site');
  end if;
end $seed$;`
}

/** Owned tables made after the tenancy migration, which R48's backfill never saw. */
export const AFTER_TENANCY = ['wake_host', 'wake_endpoint', 'wake', 'access_group', 'entry_access_policy', 'entry_grant', 'principal_policy', 'grant_audit', 'amnestic_mask', 'cleanup_request',
  'cold_redact_overlay', 'entry_agent_blob', 'entry_agent_view', 'forgotten_entry', 'owner_cache_epoch', 'pending_storage_delete', 'redact_job', 'redact_tombstone', 'card_approval_use', 'access_denial', 'access_group_join_request', 'access_hint', 'access_hint_probe', 'access_request', 'account_access_setting',
  'quest_transcript_turn', 'quest_directive', 'quest_side_effect', 'quest_event', 'observer_cursor', 'observer_alert', 'access_note_ask', 'access_audience', 'message_blob', 'blob_release', 'account_limit_override']

/** A statement that counts each owned table's rows: total, null owners, and the rows of owner a and of owner b. */
export function countsBy(a = '', b = '', withOwner = true, tables = OWNED_TABLES): string {
  return tables.map((t) => withOwner
    ? `select '${t}' as t, count(*)::int as n, count(*) filter (where owner_id is null)::int as nulls,
        count(distinct owner_id)::int as owners, min(owner_id::text) as owner,
        count(*) filter (where owner_id::text = '${a}')::int as a, count(*) filter (where owner_id::text = '${b}')::int as b from memory.${t}`
    : `select '${t}' as t, count(*)::int as n from memory.${t}`).join(' union all ')
}
