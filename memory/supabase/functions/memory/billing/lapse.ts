// R65 (#70): complete account deletion (DELETE /me) and 90-day lapsed-account lifecycle (day 60 + day 83 emails, day 90+ delete).
import { forgetOwners } from "../auth.ts";
import { removeOwner as removeOwnerBlobs } from "../blobs.ts";
import { root, type Row, secret, type Sql, sql, wen } from "../db.ts";
import { sha256 } from "../embed.ts";
import { forgetGraph } from "../search.ts";
import { forget } from "./entitlement.ts";
import { paddle } from "./paddle.ts";
import { polar } from "./polar.ts";
import type { Provider } from "./provider.ts";

const PROVIDERS: Record<string, Provider> = { polar, paddle };

const RESEND_URL = () => (Deno.env.get("RESEND_API_URL") || "https://api.resend.com").replace(/\/+$/, "");
const AUTH_BASE = () => `${(Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "")}/auth/v1`;
const FROM = "Clyde <clyde@send.heyclyde.me>";

/** Owned tables ordered child-to-parent across FKs so deleting an owner leaves zero rows anywhere. */
export const OWNED_DELETE_ORDER = [
  "access_note_ask",
  "access_audience",
  "card_approval_use",
  "grant_audit",
  "principal_policy",
  "entry_grant",
  "entry_access_policy",
  "access_hint",
  "access_hint_probe",
  "access_denial",
  "access_request",
  "access_group_join_request",
  "account_access_setting",
  "access_group",
  "agent_binding",
  "board_seen",
  "burst",
  "co_use",
  "link",
  "confidence_log",
  "entry_blob",
  "entry_embedding",
  "entry_provenance",
  "observer_alert",
  "observer_cursor",
  "quest_event",
  "quest_side_effect",
  "quest_directive",
  "quest_transcript_turn",
  "wake",
  "wake_endpoint",
  "wake_host",
  "quest_note",
  "quest_blob",
  "quest",
  "feedback",
  "shadow_retrieval",
  "retrieval",
  "mcp_client",
  "mcp_session",
  "message_delivery",
  "message_blob",
  "message",
  "judge_cache",
  "upload",
  "event",
  "pending_storage_delete",
  "owner_cache_epoch",
  "cold_redact_overlay",
  "redact_job",
  "cleanup_request",
  "forgotten_entry",
  "amnestic_mask",
  "entry_agent_blob",
  "entry_agent_view",
  "entry",
  "redact_tombstone",
  "source",
  "blob_release",
  "blob",
  "agent",
  "device",
  "usage",
  "account_limit_override",
  "entitlement",
  "admin_audit",
  "account",
] as const;

export class OwnerProtectedError extends Error {}

/** Marks the subscription an owner's entitlement names as one to end, in the transaction that stops using it. A row an invite
 * wrote over a subscription no longer says whose it was, so its last webhook does. Returns the subscription, for cancelWanted. */
export async function wantCancel(tx: Sql, owner: string): Promise<string | null> {
  const [r] = await tx`insert into memory.billing_action (provider, action, target)
    select p.name, 'cancel_wanted', e.subscription_id from memory.entitlement e
    cross join lateral (select case when e.provider <> 'invite' then e.provider else (select b.provider from memory.billing_event b
      where b.owner_id = e.owner_id order by b.received_at desc limit 1) end as name) p
    where e.owner_id = ${owner}::uuid and btrim(e.subscription_id) <> '' and p.name = any(${Object.keys(PROVIDERS)}) and not e.cancel_at_period_end
      and (e.state in ('paid', 'past_due', 'pending') or (e.provider = 'invite' and e.state = 'comp'))
    on conflict (provider, action, target) do update set target = excluded.target returning target`;
  return r?.target ?? null;
}

/** Ends the subscriptions marked so, or the one named. One whose provider doesn't answer, or isn't set up, keeps its mark for the next hour's
 * run (POST /billing/guard). Never throws: what the person asked for is done already. */
export async function cancelWanted(only: string | null = null): Promise<void> {
  const rows = await root`select provider, target from memory.billing_action where action = 'cancel_wanted'
      and (${only}::text is null or target = ${only}) order by done_at`
    .catch((e): Row[] => (console.error("subscriptions to end:", e), []));
  for (const r of rows) {
    try {
      const p = PROVIDERS[r.provider];
      if (!p || !(await p.configured())) continue;
      await p.cancel(r.target);
      await root`delete from memory.billing_action where provider = ${r.provider} and action = 'cancel_wanted' and target = ${r.target}`;
    } catch (e) {
      console.error(`ending subscription ${r.target}:`, e);
    }
  }
}

/** Deletes an owner's rows from every owned table, and its billing events and invite redemptions. wantCancel reads the events,
 * so it goes first. */
async function clearOwned(tx: Sql, owner: string) {
  const present = new Set((await tx`select tablename from pg_tables where schemaname = 'memory'`).map((r) => String(r.tablename)));
  for (const table of OWNED_DELETE_ORDER) {
    if (!present.has(table)) continue;
    await tx`delete from ${tx("memory." + table)} where owner_id = ${owner}::uuid`;
  }
  await tx`delete from memory.billing_event where owner_id = ${owner}::uuid`;
  // A partner invite's redemption holds the owner's id and email. The invite keeps its use count.
  await tx`delete from memory.invite_redemption where owner_id = ${owner}::uuid`;
}

async function deleteAuthUser(owner: string) {
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (serviceKey && Deno.env.get("SUPABASE_URL")) {
    const r = await fetch(`${AUTH_BASE()}/admin/users/${encodeURIComponent(owner)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    await r?.body?.cancel().catch(() => {});
  }
  const [{ hasUsers }] = await root`select to_regclass('auth.users') is not null as "hasUsers"`;
  if (hasUsers) {
    await root`delete from auth.users where id = ${owner}::uuid`.catch((e) => console.error("delete auth.users:", e));
  }
}

/** Permanently deletes an owner's Storage objects, every owned table, Auth user, and logs an anonymized audit row. */
export async function deleteOwnerAccount(owner: string, actor = "owner"): Promise<void> {
  const systemOwner = await wen();
  if (systemOwner && owner.toLowerCase() === systemOwner.toLowerCase()) {
    throw new OwnerProtectedError("The primary system owner account cannot be deleted.");
  }

  await removeOwnerBlobs(owner);
  const hashPrefix = (await sha256(owner)).slice(0, 12);

  const ending = await root.begin(async (tx) => {
    const [acct] = await tx`select email from memory.account where owner_id = ${owner}::uuid`;
    const [ent] = await tx`select subscription_id from memory.entitlement where owner_id = ${owner}::uuid`;
    const email = typeof acct?.email === "string" && acct.email.trim() ? acct.email.trim().toLowerCase() : null;
    const subId = typeof ent?.subscription_id === "string" && ent.subscription_id.trim() ? ent.subscription_id.trim() : null;
    // The person keeps their free seat and this month's use, by a keyed hash of the address. A request under way can't bring
    // the account back.
    // leave_account drops every deleted_account row over a day old. One still there is waiting for a sweep that works
    // (sweepDeletedAccounts), so it goes back.
    const [{ waiting }] = await tx`select coalesce(jsonb_agg(d), '[]') as waiting from memory.deleted_account d where at < now() - interval '1 day'`;
    await tx`select memory.leave_account(${owner}::uuid)`;
    await tx`insert into memory.deleted_account (owner_id, at)
      select owner_id, at from jsonb_to_recordset(${tx.json(waiting)}) as d(owner_id uuid, at timestamptz) on conflict (owner_id) do nothing`;
    // The mark outlives the account, so the subscription ends even if the provider doesn't answer now.
    const ending = await wantCancel(tx, owner);
    await clearOwned(tx, owner);
    await tx`delete from memory.billing_action where action <> 'cancel_wanted'
      and (target = ${owner} or target like ${owner + ":%"} or (${subId}::text is not null and target = ${subId}))`;
    if (email) {
      // Scrub PII while keeping hourly IP rate-limit rows intact until their 24h TTL expires.
      await tx`update memory.signup_attempt set email = ${"deleted:" + hashPrefix} where lower(email) = ${email}`;
    }
    await tx`delete from memory.oauth_consent
      where lower(pending_user->>'id') = lower(${owner})
         or (${email}::text is not null and lower(pending_user->>'email') = ${email})`;
    if (systemOwner) {
      await tx`insert into memory.admin_audit (owner_id, action, target, before, after, actor)
        values (${systemOwner}::uuid, 'account_delete', ${"account:" + hashPrefix}, null, null, ${actor})`;
    }
    return ending;
  });

  if (ending) await cancelWanted(ending);
  await deleteAuthUser(owner);
  forget(owner);
  forgetOwners();
  forgetGraph(owner);
}

/** A short transaction on a deleted account's id, holding the lock keep_account and leave_account take, so the account can't
 * come back while it runs. */
function withAccountLock<T>(owner: string, fn: (tx: Sql) => Promise<T>) {
  return root.begin(async (tx) => {
    await tx`select set_config('lock_timeout', '8s', true)`;
    await tx`select pg_advisory_xact_lock(hashtextextended('memory.account:' || ${owner}::text, 0))`;
    return await fn(tx);
  });
}

/** Whether Storage took too long: no answer at all (blobs.ts says so), or an answer whose body never finished. */
const timedOut = (e: unknown) => e instanceof Error &&
  (["TimeoutError", "AbortError"].includes(e.name) || /didn't answer|timed out|due to timeout/i.test(e.message));

/** Deletes what a request already under way wrote for an account after it was deleted: rows and Storage files, for every id in
 * memory.deleted_account. The id itself goes once it's over a day old and its sweep worked. One that fails stays for the next
 * hour's run (POST /billing/guard). Never the system owner's, nor an account that exists again. No transaction is open while
 * Storage is asked. Returns how many failed. */
export async function sweepDeletedAccounts(): Promise<number> {
  const ids = await root`select owner_id from memory.deleted_account order by at`;
  let failed = 0, storageSilent = false;
  for (const { owner_id: owner } of ids) {
    try {
      const swept = await withAccountLock(owner, async (tx) => {
        // at goes both ways as text, which keeps the microseconds a Date would drop.
        const [row] = await tx`select at::text as at, owner_id is distinct from memory.wen() and memory.wen() is not null
            and not exists (select 1 from memory.account a where a.owner_id = d.owner_id) as gone
          from memory.deleted_account d where owner_id = ${owner}::uuid`;
        if (!row) return null;
        if (!row.gone) {
          // Nothing of theirs is swept, so the id only has to outlive the sign-ins from before the deletion.
          await tx`delete from memory.deleted_account where owner_id = ${owner}::uuid and at < now() - interval '1 day'`;
          return null;
        }
        // A subscription that landed late still has to end.
        const ending = await wantCancel(tx, owner);
        await clearOwned(tx, owner);
        return { at: String(row.at), ending };
      });
      if (!swept) continue;
      if (swept.ending) await cancelWanted(swept.ending);
      // Once Storage has timed out, the other ids don't wait for it too. Their files are the next run's.
      if (storageSilent) {
        failed++;
        continue;
      }
      try {
        await removeOwnerBlobs(owner);
      } catch (e) {
        failed++;
        storageSilent = timedOut(e);
        console.error("deleted account sweep, Storage:", (e as Error).message);
        continue;
      }
      // Only the deletion this sweep was for: a newer one, or an account that came back meanwhile, is the next run's.
      await withAccountLock(owner, (tx) => tx`delete from memory.deleted_account d where owner_id = ${owner}::uuid
        and at = ${swept.at}::text::timestamptz and at < now() - interval '1 day'
        and not exists (select 1 from memory.account a where a.owner_id = d.owner_id)`);
    } catch (e) {
      failed++;
      // Postgres can quote a row in its message, so only the code is logged.
      console.error("deleted account sweep:", (e as Error).name, (e as { code?: string }).code ?? "");
    }
  }
  return failed;
}

async function sendLapseNotice(apiKey: string, email: string, day: 60 | 83) {
  const subject = day === 60
    ? "Your Clyde data will be removed in 30 days"
    : "Final notice: your Clyde data will be removed in 7 days";
  const body = day === 60
    ? [
      "Your Clyde subscription lapsed 60 days ago.",
      "Your notes are still there to read at https://heyclyde.me/memories. For a copy of your notes and files, or to ask to keep the account, email support@heyclyde.me from this address.",
      "If nothing changes, Clyde will delete your account and stored data 90 days after lapse.",
    ].join("\n\n")
    : [
      "Final reminder: your Clyde subscription lapsed 83 days ago.",
      "In 7 days, your Clyde account, notes, files, and sign-in record will be permanently deleted.",
      "For a copy of your notes and files, or to ask to keep the account, email support@heyclyde.me from this address before then.",
    ].join("\n\n");
  const r = await fetch(`${RESEND_URL()}/emails`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from: FROM, to: [email], subject, text: body }),
    signal: AbortSignal.timeout(15_000),
  });
  await r.body?.cancel().catch(() => {});
  if (!r.ok) throw new Error(`Resend answered ${r.status}`);
}

/** Daily job (POST /billing/lapse): sends day-60 and day-83 emails for lapsed accounts, and deletes after 90 days. Someone back
 * on a free seat still uses Clyde, so neither happens to them. */
export async function runLapseCleanup(): Promise<{ warned_60: number; warned_83: number; deleted: number; errors: number }> {
  const resendKey = await secret("resend_api_key");
  const rows = await root`select e.owner_id, a.email, e.lapsed_at,
      coalesce(e.lapse_emails_sent, '{}'::int[]) as sent,
      extract(epoch from (now() - e.lapsed_at)) / 86400.0 as age_days
    from memory.entitlement e
    join memory.account a on a.owner_id = e.owner_id
    where e.state = 'lapsed' and e.lapsed_at is not null and not a.free_slot
    order by e.lapsed_at asc`;

  let warned_60 = 0, warned_83 = 0, deleted = 0, errors = 0;
  for (const r of rows) {
    const owner = String(r.owner_id);
    const email = String(r.email ?? "");
    const sent = Array.isArray(r.sent) ? r.sent.map(Number) : [];
    const ageDays = Number(r.age_days ?? 0);
    try {
      if (ageDays >= 90 && sent.includes(60) && sent.includes(83)) {
        await deleteOwnerAccount(owner, "lapse_cron");
        deleted++;
      } else if (ageDays >= 83 && !sent.includes(83)) {
        if (!resendKey || !email) continue;
        await sendLapseNotice(resendKey, email, 83);
        await root`update memory.entitlement
          set lapse_emails_sent = array(select distinct x from unnest(coalesce(lapse_emails_sent, '{}'::int[]) || array[83]) x order by x),
              updated_at = now()
          where owner_id = ${owner}::uuid`;
        warned_83++;
      } else if (ageDays >= 60 && !sent.includes(60)) {
        if (!resendKey || !email) continue;
        await sendLapseNotice(resendKey, email, 60);
        await root`update memory.entitlement
          set lapse_emails_sent = array(select distinct x from unnest(coalesce(lapse_emails_sent, '{}'::int[]) || array[60]) x order by x),
              updated_at = now()
          where owner_id = ${owner}::uuid`;
        warned_60++;
      }
    } catch (e) {
      console.error(`lapse cleanup failed for ${owner}:`, e);
      errors++;
    }
  }
  return { warned_60, warned_83, deleted, errors };
}
