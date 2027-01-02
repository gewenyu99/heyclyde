// Who may use Clyde, and on which plan (R38, R50). The rule, checked on every agent and owner request whose principal has an
// owner: a comp entitlement gets its plan (an allowlisted, confirmed email holds one on its allowlist plan, Wen's owner, kept
// in step with the allowlist by triggers); else an active subscription gets its
// plan (clyde); else the free plan, for an account holding one of its seats; else none. A plan that isn't open gets 402 saying so, or 451 from a blocked country. The answer is cached
// per owner for config.entitlementTtlMs (60 s), so a revoke, a refund or an allowlist removal reaches every instance
// within a minute, and a burst of calls costs one lookup.
import { config } from "../config.ts";
import { root as sql } from "../db.ts";
import { isBlocked, REFUSAL } from "./regions.ts";

export type Plan = {
  id: string; name: string; open: boolean; artifacts: boolean; quests: boolean; price_micro_usd_month: number;
  recalls_month: number | null; remembers_month: number | null; blob_bytes_total: number | null;
  openai_tokens_month: number | null; connected_agents: number | null; entries_total: number | null; burst_calls: number | null; burst_seconds: number | null;
  overage: boolean; overage_ceiling_micro_usd_month: number | null;
  free_per_paid_n: number | null; free_per_paid_m: number | null; pool_spend_cap_micro_usd_month: number | null;
  /** Bytes of hook events stored a month, past which they're dropped, and the days any log is kept (R90). */
  hook_bytes_month: number | null; log_days: number;
  egress_bytes_month: number | null; max_file_bytes: number | null; allow_binary_blobs: boolean;
  unlimited_storage?: boolean;
  features: Record<string, unknown>;
};

export type Verdict = {
  owner: string;
  plan: Plan;
  allowlisted: boolean;
  /** The provider's state for this owner, or null with no subscription. */
  state: string | null;
  /** Monthly overage spend cap in cents for paid/past_due accounts, or null when unset. */
  spendLimitCents: number | null;
  /** False on pre-R59 schemas that lack per-owner metering columns and kinds. */
  metered: boolean;
  /** The owner's account was refused for its billing country (a VPN at sign-up, caught at the webhook). */
  blockedAccount: boolean;
  /** Why the account has no free seat (memory.take_free_seat), or null when it has one, a plan or a past. */
  noSeat: string | null;
  /** Where the answer came from, for the Server-Timing header: db on a lookup, cache on a hit. */
  source: "db" | "cache";
  ms: number;
};

/** A plan nobody may use: what an owner gets with no subscription and no free seat. */
const CLOSED: Plan = {
  id: "none", name: "No", open: false, overage: false, overage_ceiling_micro_usd_month: null, artifacts: false, quests: false, price_micro_usd_month: 0, recalls_month: 0, remembers_month: 0,
  blob_bytes_total: 0, openai_tokens_month: 0, connected_agents: 0, entries_total: 0, burst_calls: 20, burst_seconds: 10,
  free_per_paid_n: null, free_per_paid_m: null, pool_spend_cap_micro_usd_month: null, hook_bytes_month: 0, log_days: 7, features: {},
  egress_bytes_month: 0, max_file_bytes: null, allow_binary_blobs: false,
};

export type LimitOverride = {
  blob_bytes_total: number | null; egress_bytes_month: number | null; max_file_bytes: number | null; allow_binary_blobs: boolean | null;
  unlimited_storage: boolean; unlimited_egress: boolean; entries_total: number | null; recalls_month: number | null; writes_month: number | null;
  ai_tokens_month: number | null; computers_max: number | null;
};

export function effectiveLimits<P extends Partial<Plan>>(plan: P, o: LimitOverride | null | undefined): P {
  if (!o) return plan;
  const or = (mine: number | null, its: number | null | undefined) => mine === null || mine === undefined ? its ?? null : Number(mine);
  return {
    ...plan,
    artifacts: plan.artifacts || o.unlimited_storage || Number(o.blob_bytes_total ?? 0) > 0,
    unlimited_storage: o.unlimited_storage,
    blob_bytes_total: o.unlimited_storage ? null : or(o.blob_bytes_total, plan.blob_bytes_total),
    egress_bytes_month: o.unlimited_egress ? null : or(o.egress_bytes_month, plan.egress_bytes_month),
    max_file_bytes: or(o.max_file_bytes, plan.max_file_bytes),
    allow_binary_blobs: o.allow_binary_blobs ?? plan.allow_binary_blobs,
    entries_total: or(o.entries_total, plan.entries_total),
    recalls_month: or(o.recalls_month, plan.recalls_month),
    remembers_month: or(o.writes_month, plan.remembers_month),
    openai_tokens_month: or(o.ai_tokens_month, plan.openai_tokens_month),
    connected_agents: or(o.computers_max, plan.connected_agents),
  };
}

const cache = new Map<string, { at: number; v: Omit<Verdict, "source" | "ms"> }>();

/** Forget cached answers in this instance: one owner's, or with none given, everyone's. Other instances catch up within
 * the TTL. */
export function forget(owner?: string) {
  if (owner) cache.delete(owner);
  else cache.clear();
}

/** The owner's verdict. Throws when the lookup fails; the caller fails closed with 503. */
export async function entitled(owner: string): Promise<Verdict> {
  const started = performance.now();
  const hit = cache.get(owner);
  if (hit && Date.now() - hit.at < config.entitlementTtlMs) return { ...hit.v, source: "cache", ms: performance.now() - started };
  const [row] = await sql`
    with o as (select ${owner}::uuid as id),
    who as (
      select a.free_slot, case when e.owner_id is null then to_jsonb(a)->>'seat_refused' end as no_seat, case when e.state = 'comp' then e.plan end as allow_plan, e.state, e.plan as paid_plan,
        (to_jsonb(e)->>'spend_limit_cents')::int as spend_limit_cents,
        e.state in ('paid', 'past_due') and (not e.cancel_at_period_end or e.current_period_end is null or e.current_period_end > now()) as paid
      from o
      left join memory.account a on a.owner_id = o.id
      left join memory.entitlement e on e.owner_id = o.id)
    select who.*, to_jsonb(p) as plan, (select to_jsonb(l) from memory.account_limit_override l where l.owner_id = (select id from o)) as override,
      exists (select 1 from information_schema.columns where table_schema = 'memory' and table_name = 'usage' and column_name = 'cost_micro_usd') as metered
    from who left join memory.plan p
      on p.id = coalesce(who.allow_plan, case when who.paid then who.paid_plan end, case when who.free_slot then 'free' end)`;
  const blockedAccount = row?.state === "blocked";
  const plan = blockedAccount && !row?.allow_plan
    ? CLOSED
    : row?.plan
    ? effectiveLimits({ ...row.plan, quests: row.plan.quests !== false, price_micro_usd_month: Number(row.plan.price_micro_usd_month), blob_bytes_total: num(row.plan.blob_bytes_total),
      openai_tokens_month: num(row.plan.openai_tokens_month), overage_ceiling_micro_usd_month: num(row.plan.overage_ceiling_micro_usd_month),
      free_per_paid_n: num(row.plan.free_per_paid_n), free_per_paid_m: num(row.plan.free_per_paid_m),
      pool_spend_cap_micro_usd_month: num(row.plan.pool_spend_cap_micro_usd_month),
      hook_bytes_month: num(row.plan.hook_bytes_month), egress_bytes_month: num(row.plan.egress_bytes_month), max_file_bytes: num(row.plan.max_file_bytes),
      allow_binary_blobs: row.plan.allow_binary_blobs !== false } as Plan, row.override)
    : CLOSED;
  const v = {
    owner, plan, allowlisted: Boolean(row?.allow_plan), state: row?.state ?? null,
    spendLimitCents: row?.state === "paid" || row?.state === "past_due" ? num(row?.spend_limit_cents) : null,
    metered: Boolean(row?.metered),
    blockedAccount,
    noSeat: row?.plan || !row?.no_seat ? null : String(row.no_seat),
  };
  if (cache.size > 10_000) cache.clear();
  cache.set(owner, { at: Date.now(), v });
  return { ...v, source: "db", ms: performance.now() - started };
}

const num = (v: unknown) => v === null || v === undefined ? null : Number(v);

/** The country and region Cloudflare saw, when the request came through the proxy. A direct request has none. */
export type Geo = { country: string | null; region: string | null } | null;

export function geoOf(req: Request, proxied: boolean): Geo {
  if (!proxied) return null;
  return { country: req.headers.get("cf-ipcountry"), region: req.headers.get("cf-region-code") };
}

/** Whether a proxied request comes from a blocked place. Unknown (XX) and Tor (T1) count as blocked. */
export const geoBlocked = (geo: Geo) => Boolean(geo && isBlocked(geo.country, geo.region, true));

/** The proxied geo headers when they resolve to a restricted region, else null. */
export function blockedOrigin(req: Request, proxied: boolean): Geo {
  const geo = geoOf(req, proxied);
  return geoBlocked(geo) ? geo : null;
}

export const refusal451 = () => Response.json({ error: `Clyde: ${REFUSAL}` }, { status: 451 });

/** What an account with no plan hears: it holds no free seat, and nothing else is on offer yet. */
export const NO_SEAT = "this account doesn't have a free seat, so Clyde can't save or recall notes for it. " +
  "Anything you saved before is still there to read.";
/** The same, by why memory.take_free_seat gave none. */
export const SEATLESS: Record<string, string> = {
  full: "no free accounts are open right now, so Clyde can't save or recall notes for this account. Anything you saved before is still there to read.",
  same_person: "your free seat is on another form of this email address. Sign in with that one.",
  unchecked: "this account wasn't made on Clyde's own sign-up page, so it has no free seat. Sign up at https://heyclyde.me/invite with the same address.",
  try_again: "Clyde couldn't check for a free seat just now. Try again in a minute.",
};
export const noSeat = (v: Verdict) => (v.noSeat && SEATLESS[v.noSeat]) || NO_SEAT;

/** The answer to a principal whose plan isn't open: 451 from a blocked place, else 402. */
export function refusal(v: Verdict, geo: Geo): Response {
  if (v.blockedAccount || geoBlocked(geo)) return refusal451();
  return stopped(noSeat(v));
}

/** 402 for a closed plan, or for what a plan doesn't include or has used up. Paid plans are coming soon, so it says what the
 * person can do now and never asks for payment. */
export const stopped = (why: string) => Response.json({ error: `Clyde: ${why}` }, { status: 402 });
