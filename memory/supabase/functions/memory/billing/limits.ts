// A plan's limits, enforced per owner (R38). The burst limit counts tools/call, POST /entries and POST /recall in one
// counter every instance shares. The monthly counters (recalls, remembers, OpenAI tokens) reset on the first of the month,
// UTC; blob_bytes_total is a running total. Reads (get_entry, get_blob, check_messages) never count.
//
// On a plan without overage a limit is a hard cap: past it a paid plan gets 429 and a free plan 402, each saying in plain words
// what ran out and what to do now (spent). On a plan with overage (clyde) a limit is what the price includes: past it the call goes
// on and its cost lands on overage_micro_usd_month (invocations, OpenAI tokens, storage), which /billing/usage/report sends
// to the provider's usage meter, billed at a 50% gross margin (cost.ts). Only overage_ceiling_micro_usd_month stops it.
// Principals with no owner (Wen's runtime, admin, backup and cron credentials, and devices from before R38) have no limits.
import { AsyncLocalStorage } from "node:async_hooks";
import { root, sql, type Sql } from "../db.ts";
import {
  chargeFor, EGRESS_MICRO_USD_PER_GB, includedCostMicroUsd, INVOCATION_MICRO_USD, METERED_KINDS, OPENAI_PRICES_MICRO_USD_PER_M,
} from "./cost.ts";
import { heldBytes } from "../blobs.ts";
import { type Plan, stopped, type Verdict } from "./entitlement.ts";
import { downloadsSpent, fileLimitsOf, NO_FILES, storageFull } from "./files.ts";

export type Metered = "recalls_month" | "remembers_month" | "openai_tokens_month" | "blob_bytes_total";
export const FREE_POOL_OWNER = "00000000-0000-0000-0000-00000000f4ee";
const MONTHLY = new Set<string>([
  "recalls_month", "remembers_month", "openai_tokens_month", "overage_micro_usd_month", "free_pool_micro_usd_month",
  "ai", "storage_gb_hours", "egress_bytes", "egress_bytes_month", "requests", "db_bytes", "hook_bytes_month",
]);
const TOTAL_PERIOD = "1970-01-01";

/** A refusal to hand back as the HTTP answer: 429 for a cap, the overage ceiling or the burst limit, 402 for a free plan. */
export class Limited extends Error {
  constructor(public response: Response) {
    super("limited");
  }
}

// The owner a request runs for, so every OpenAI token it spends, embeds and judges alike, lands on that owner's counter.
const current = new AsyncLocalStorage<{ v: Verdict } | null>();

export function within<T>(v: Verdict | undefined, work: () => Promise<T>): Promise<T> {
  return current.run(v ? { v } : null, work);
}

export const currentVerdict = (): Verdict | null => current.getStore()?.v ?? null;
export const fileLimits = () => fileLimitsOf(currentVerdict());

/** The first of next month (UTC), as YYYY-MM-DD. */
export function nextReset(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

const periodOf = (kind: string) => MONTHLY.has(kind) ? sql`date_trunc('month', now() at time zone 'utc')::date` : sql`${TOTAL_PERIOD}::date`;

async function used(owner: string, kind: string): Promise<number> {
  const [r] = await sql`select amount from memory.usage where owner_id = ${owner} and kind = ${kind} and period = ${periodOf(kind)}`;
  return Number(r?.amount ?? 0);
}

// Counters are written as `root`, outside the request's transaction (R92). Inside it, the row would stay locked until the model
// answers, and every other call of the same owner would wait in line. So a call that fails after it was counted stays counted.
async function add(owner: string, kind: string, n: number) {
  const [r] = await root`insert into memory.usage as u (owner_id, period, kind, amount) values (${owner}, ${periodOf(kind)}, ${kind}, ${n})
    on conflict (owner_id, period, kind) do update set amount = u.amount + excluded.amount returning amount`;
  return Number(r.amount);
}

const free = (v: Verdict) => !v.plan.price_micro_usd_month && !v.allowlisted;
/** Whether this owner pays for use past the plan's included limits. Only a subscriber does: an allowlisted owner has no
 * provider customer to bill, so for them every limit is a hard cap. */
const billsOverage = (v: Verdict) => v.plan.overage && !v.allowlisted && v.state === "paid";

/** What ran out, when it comes back, and what still works until then. */
function spent(plan: string, kind: Exclude<Metered, "blob_bytes_total">, cap: number): string {
  const most = cap.toLocaleString("en-US"), on = nextReset();
  switch (kind) {
    case "recalls_month":
      return `you've used all ${most} recalls the ${plan} plan has this month. They start again on ${on}.`;
    case "remembers_month":
      return `you've saved notes ${most} times this month, the most the ${plan} plan allows. You can save again on ${on}.`;
    case "openai_tokens_month":
      return `you've used all ${most} AI tokens the ${plan} plan has this month. They start again on ${on}. ` +
        "Until then you can't save notes, and recall still works by matching words.";
  }
}

function over(v: Verdict, kind: Metered, cap: number, why = spent(v.plan.name, kind as Exclude<Metered, "blob_bytes_total">, cap)) {
  return new Limited(free(v) ? stopped(why) : Response.json({ error: `Clyde: ${why}`, cap: kind, limit: cap }, { status: 429 }));
}

async function isPastIncludedAi(v: Verdict): Promise<boolean> {
  const capTokens = v.plan.openai_tokens_month;
  if (!v.metered) {
    if (capTokens === null) return false;
    return await used(v.owner, "openai_tokens_month") >= capTokens;
  }
  const incAiCost = includedCostMicroUsd(v.plan, "ai");
  const rows = await sql`select kind, amount, cost_micro_usd from memory.usage
    where owner_id = ${v.owner} and period = date_trunc('month', now() at time zone 'utc')::date
      and kind in ('openai_tokens_month', 'ai')`;
  const byKind = new Map(rows.map((r) => [String(r.kind), r]));
  const tokensUsed = Number(byKind.get("openai_tokens_month")?.amount ?? 0);
  const aiCost = Number(byKind.get("ai")?.cost_micro_usd ?? 0);
  return (capTokens !== null && tokensUsed >= capTokens) || (Number.isFinite(incAiCost) && aiCost >= incAiCost);
}

/** Past-due accounts keep included usage but get HTTP 429 once their included AI allowance is spent. */
async function assertPastDueAi(v: Verdict) {
  if (v.state !== "past_due") return;
  if (await isPastIncludedAi(v)) {
    throw new Limited(Response.json({
      error: `Clyde: your last payment didn't go through, and this month's included AI use is spent. It starts again on ${nextReset()}. For help with the payment, email support@heyclyde.me.`,
      cap: "ai",
      state: "past_due",
    }, { status: 429 }));
  }
}

/** Throws Limited once the month's overage has reached the owner's spend limit or the plan's ceiling. */
async function assertCeiling(v: Verdict, pastIncluded = false) {
  const limitMicroUsd = v.spendLimitCents !== null ? v.spendLimitCents * 10_000 : v.plan.overage_ceiling_micro_usd_month;
  if (limitMicroUsd === null) return;
  const rows = v.metered
    ? await sql`select kind, amount, cost_micro_usd, reported_cost_micro_usd from memory.usage
        where owner_id = ${v.owner} and period = date_trunc('month', now() at time zone 'utc')::date`
    : await sql`select kind, amount from memory.usage
        where owner_id = ${v.owner} and period = date_trunc('month', now() at time zone 'utc')::date`;
  const byKind = new Map(rows.map((r) => [String(r.kind), r]));
  let perKindOverageCost = 0;
  let perKindReportedBilled = 0;
  if (v.metered) {
    for (const kind of METERED_KINDS) {
      const r = byKind.get(kind);
      if (!r) continue;
      perKindOverageCost += Math.max(0, Number(r.cost_micro_usd ?? 0) - includedCostMicroUsd(v.plan, kind));
      perKindReportedBilled += chargeFor(Number(r.reported_cost_micro_usd ?? 0));
    }
  }
  const legacyOverageCost = Number(byKind.get("overage_micro_usd_month")?.amount ?? 0);
  const legacyReportedBilled = chargeFor(Number(byKind.get("overage_reported_micro_usd_month")?.amount ?? 0));
  const billedMicroUsd = Math.max(
    chargeFor(perKindOverageCost),
    perKindReportedBilled,
    chargeFor(legacyOverageCost),
    legacyReportedBilled,
    legacyOverageCost,
  );
  const hit = limitMicroUsd === 0
    ? (billedMicroUsd > 0 || pastIncluded || await isPastIncludedAi(v))
    : billedMicroUsd >= limitMicroUsd;
  if (hit) {
    throw new Limited(Response.json({
      error: `Clyde: this month's overage reached your spend limit of $${(limitMicroUsd / 1e6).toFixed(2)}. It resets on ${nextReset()}.`,
      cap: "overage_ceiling_micro_usd_month",
      limit: limitMicroUsd,
    }, { status: 429 }));
  }
}

/** Put cost (micro-USD, rounded up) on the owner's overage for the month. */
async function overage(v: Verdict, costMicroUsd: number) {
  if (costMicroUsd > 0) await add(v.owner, "overage_micro_usd_month", Math.ceil(costMicroUsd));
}

/** Stops free accounts once the shared monthly free-tier budget is spent. Reads via `root` to bypass tenant RLS. */
async function assertPoolSpend(v: Verdict) {
  if (!free(v)) return;
  const cap = v.plan.pool_spend_cap_micro_usd_month;
  if (cap === null) return;
  const [r] = await root`select amount from memory.usage
    where owner_id = ${FREE_POOL_OWNER} and kind = 'free_pool_micro_usd_month'
      and period = date_trunc('month', now() at time zone 'utc')::date`;
  if (Number(r?.amount ?? 0) >= cap) {
    throw new Limited(stopped("free accounts share one monthly AI budget, and it's used up. " +
      `You can save and recall notes again on ${nextReset()}. The notes you have are safe.`));
  }
}

async function chargeFreePool(v: Verdict, costMicroUsd: number) {
  if (!free(v) || costMicroUsd <= 0) return;
  const micro = Math.ceil(costMicroUsd);
  await root`insert into memory.usage as u (owner_id, period, kind, amount)
    values (${FREE_POOL_OWNER}, date_trunc('month', now() at time zone 'utc')::date, 'free_pool_micro_usd_month', ${micro})
    on conflict (owner_id, period, kind) do update set amount = u.amount + excluded.amount`;
}

/** Count one call of this kind, or throw Limited when the plan's cap is reached. Without overage, the count and the check are
 * one statement, so two instances can't both take the last one. With it, a call past the included limit costs one
 * invocation of overage. */
export async function charge(v: Verdict | undefined, kind: "recalls_month" | "remembers_month") {
  if (!v) return;
  await assertPastDueAi(v);
  const cap = v.plan[kind];
  if (cap === null) return;
  if (billsOverage(v)) {
    await assertCeiling(v);
    if (await add(v.owner, kind, 1) > cap) {
      await assertCeiling(v, true);
      await overage(v, INVOCATION_MICRO_USD);
    }
    return;
  }
  await assertPoolSpend(v);
  if (cap <= 0) throw over(v, kind, cap);
  const rows = await root`insert into memory.usage as u (owner_id, period, kind, amount)
      values (${v.owner}, ${periodOf(kind)}, ${kind}, 1)
    on conflict (owner_id, period, kind) do update set amount = u.amount + 1 where u.amount < ${cap}
    returning amount`;
  if (!rows.length) throw over(v, kind, cap);
  await chargeFreePool(v, INVOCATION_MICRO_USD);
}

/** Throws Limited when this owner may not spend OpenAI tokens: at the cap without overage, at the spend limit with it. */
export async function assertTokens(v: Verdict | undefined) {
  if (!v) return;
  await assertPastDueAi(v);
  if (billsOverage(v)) return assertCeiling(v);
  await assertPoolSpend(v);
  const cap = v.plan.openai_tokens_month;
  if (cap === null) return;
  if (await used(v.owner, "openai_tokens_month") >= cap) throw over(v, "openai_tokens_month", cap);
}

/** Whether the owner this request runs for has a token allowance of their own, so what they spend is bounded by it, by the free
 * pool or by their spend limit, and never by the budget everyone else shares (R90). */
export const hasOwnTokens = () => (current.getStore()?.v.plan.openai_tokens_month ?? null) !== null;

/** Why the owner this request runs for may not spend OpenAI tokens now, or null. budget.ts asks before every call, so a
 * recall at the cap serves keyword ranks, degraded, and spends nothing. */
export async function ownerTokensSpent(): Promise<string | null> {
  const v = current.getStore()?.v;
  if (!v) return null;
  if (v.state !== "past_due" && v.plan.openai_tokens_month === null && (!free(v) || v.plan.pool_spend_cap_micro_usd_month === null)) return null;
  try {
    await assertTokens(v);
    return null;
  } catch (e) {
    if (e instanceof Limited) return "your plan's OpenAI tokens for this month are spent";
    throw e;
  }
}

/** Add AI tokens and cost to the current owner's counters, and overage past included limits when paying. */
export async function meterOwner(tokens: number, model?: string) {
  const v = current.getStore()?.v;
  if (!v || !tokens) return;
  const pricePerM = (model ? OPENAI_PRICES_MICRO_USD_PER_M[model] : undefined) ?? Math.max(...Object.values(OPENAI_PRICES_MICRO_USD_PER_M));
  const callCost = Math.ceil((tokens * pricePerM) / 1_000_000);
  await chargeFreePool(v, callCost);
  let newAiCost = 0;
  if (v.metered) {
    const [aiRow] = await root`insert into memory.usage as u (owner_id, period, kind, amount, quantity, cost_micro_usd)
      values (${v.owner}, date_trunc('month', now() at time zone 'utc')::date, 'ai', ${callCost}, ${tokens}, ${callCost})
      on conflict (owner_id, period, kind) do update set
        amount = u.amount + excluded.amount,
        quantity = u.quantity + excluded.quantity,
        cost_micro_usd = u.cost_micro_usd + excluded.cost_micro_usd
      returning cost_micro_usd`;
    newAiCost = Number(aiRow?.cost_micro_usd ?? 0);
  }
  if (v.plan.openai_tokens_month === null) return;
  const totalTokens = await add(v.owner, "openai_tokens_month", tokens);
  if (billsOverage(v)) {
    const prevAiCost = Math.max(0, newAiCost - callCost);
    const incCost = includedCostMicroUsd(v.plan, "ai");
    const costDelta = v.metered ? Math.max(0, newAiCost - incCost) - Math.max(0, prevAiCost - incCost) : 0;
    const tokenDelta = Math.max(0, Math.min(tokens, totalTokens - v.plan.openai_tokens_month)) * (pricePerM / 1_000_000);
    await overage(v, Math.max(costDelta, tokenDelta));
  }
}

async function addEgressBytes(owner: string, bytes: number) {
  if (bytes <= 0) return;
  const microCost = Math.ceil((bytes / 1e9) * EGRESS_MICRO_USD_PER_GB);
  await root`insert into memory.usage as u (owner_id, period, kind, amount, quantity, cost_micro_usd)
    values (${owner}, date_trunc('month', now() at time zone 'utc')::date, 'egress_bytes', ${bytes}, ${bytes}, ${microCost})
    on conflict (owner_id, period, kind) do update set
      amount = u.amount + excluded.amount,
      quantity = u.quantity + excluded.quantity,
      cost_micro_usd = ceil((((u.quantity + excluded.quantity)::numeric) / 1000000000.0) * ${EGRESS_MICRO_USD_PER_GB})::bigint`;
}

/** Records one request and any HTTP response body egress for the owner outside the tenant transaction. */
export async function meterRequest(v: Verdict | undefined, egressBytes: number) {
  if (!v || !v.metered || !v.plan.open || v.plan.id === "owner") return;
  const reqCost = Math.ceil(INVOCATION_MICRO_USD);
  await root`insert into memory.usage as u (owner_id, period, kind, amount, quantity, cost_micro_usd)
    values (${v.owner}, date_trunc('month', now() at time zone 'utc')::date, 'requests', 1, 1, ${reqCost})
    on conflict (owner_id, period, kind) do update set
      amount = u.amount + excluded.amount,
      quantity = u.quantity + excluded.quantity,
      cost_micro_usd = u.cost_micro_usd + excluded.cost_micro_usd`;
  if (egressBytes > 0) await addEgressBytes(v.owner, Math.ceil(egressBytes));
}

/** Records blob bytes served through a signed Storage URL for the active request owner. */
export async function meterSignedEgress(bytes: number) {
  const v = current.getStore()?.v;
  if (!v || !v.metered || !v.plan.open || v.plan.id === "owner" || bytes <= 0) return;
  await addEgressBytes(v.owner, Math.ceil(bytes));
}

export async function takeDownload(bytes: number, signed: boolean): Promise<string | null> {
  const v = currentVerdict(), cap = v?.plan.egress_bytes_month ?? null, n = Math.ceil(bytes);
  if (v && cap !== null && n > 0) {
    const rows = n > cap ? [] : await root`insert into memory.usage as u (owner_id, period, kind, amount)
        values (${v.owner}, ${periodOf("egress_bytes_month")}, 'egress_bytes_month', ${n})
      on conflict (owner_id, period, kind) do update set amount = u.amount + excluded.amount where u.amount + excluded.amount <= ${cap}
      returning 1`;
    if (!rows.length) return downloadsSpent(n, fileLimits(), nextReset());
  }
  if (signed) await meterSignedEgress(n);
  return null;
}

export async function filesHeld(owner: string) {
  const [held, downloaded] = await Promise.all([heldBytes(sql, owner), used(owner, "egress_bytes_month")]);
  return { held, downloaded };
}

/** The bytes of the artifacts a remember carries inline: text as UTF-8, base64 decoded. A sha256 reference is counted after. */
export function inlineBytes(payload: Record<string, unknown>) {
  const list = [payload.artifacts, payload.blobs].flatMap((x) => Array.isArray(x) ? x : x ? [x] : []) as Record<string, unknown>[];
  let n = 0;
  for (const b of list) {
    if (typeof b?.text === "string") n += new TextEncoder().encode(b.text).length;
    else if (typeof b?.base64 === "string") n += Math.floor(b.base64.replace(/=+$/, "").length * 3 / 4);
  }
  return n;
}

export const carries = (payload: Record<string, unknown>) =>
  [payload.artifacts, payload.blobs].some((x) => Array.isArray(x) ? x.length > 0 : Boolean(x));

/** Before a remember: the plan allows artifacts, its blob storage has room (or overage pays for it), and its tokens aren't
 * spent. */
export async function assertRemember(v: Verdict | undefined, payload: Record<string, unknown>) {
  if (!v) return;
  if (carries(payload)) {
    assertArtifacts(v);
    const cap = v.plan.blob_bytes_total;
    const need = inlineBytes(payload), held = cap === null || !need ? 0 : await heldBytes(sql, v.owner);
    if (cap !== null && held + need > cap) throw over(v, "blob_bytes_total", cap, storageFull(need, held, fileLimitsOf(v)));
  }
  await assertTokens(v);
}

/** Before a remember (R50): why the owner's plan holds no more memories, or null. The plan's entries_total caps the notes the
 * owner holds, counted inside its tenant. A note a newer one replaced doesn't count, nor do the projects entries Clyde makes
 * itself, so an account at its cap can still replace a note (R93). A refusal is the tool's answer and says to do that. With no
 * writes left this month a replacement would fail too, so then it's null, and charge() says when writes come back.
 * tx: the write's own transaction, just before its insert. There saves take turns, so notes sent together can't pass the cap,
 * and this write is already charged. */
export async function entriesFull(v: Verdict | undefined, payload: Record<string, unknown>, tx?: Sql): Promise<string | null> {
  const cap = v?.plan.entries_total ?? null;
  if (!v || cap === null) return null;
  const replaces = [payload.supersedes].flat().filter((id): id is string => typeof id === "string");
  if (tx) await tx`select pg_advisory_xact_lock(hashtext(${v.owner}), hashtext('memory-entries-total'))`;
  const [r] = await (tx ?? sql)`select count(*)::int as n, count(*) filter (where e.id = any(${replaces}::text[]))::int as freed
    from memory.entry e where e.owner_id = ${v.owner} and coalesce(e.pattern, '') <> 'projects'
      and not exists (select 1 from memory.link l where l.owner_id = e.owner_id and l.dst = e.id and l.type = 'supersedes')`;
  if (r.n - r.freed < cap) return null;
  const writes = v.plan.remembers_month;
  if (!tx && writes !== null && !billsOverage(v) && await used(v.owner, "remembers_month") >= writes) return null;
  return `Not remembered: the ${v.plan.name} plan holds ${cap} note${cap === 1 ? "" : "s"}, and you have ${r.n}. ` +
    "Replace one you no longer need: save again with its id in supersedes.";
}

/** The artifacts flag, for remember with artifacts, get_blob, upload_blob and GET /blobs. */
export function assertArtifacts(v: Verdict | undefined) {
  if (v && !v.plan.artifacts) throw new Limited(stopped(NO_FILES(v.plan.name)));
}

/** The quests flag, for the quest board MCP tools. */
export function assertQuests(v: Verdict | undefined) {
  if (v && !v.plan.quests) throw new Limited(stopped(`${noQuests(v.plan)} To leave something for another agent, use post_message.`));
}

export const noQuests = (plan: Plan) => `the ${plan.name} plan doesn't include the quest board.`;

/** The burst limit: at most burst_calls in burst_seconds per owner. The window slides, and the row lock makes it exact across
 * instances. Throws Limited with a retry-after of whole seconds until the oldest call leaves the window. */
export async function burst(v: Verdict | undefined) {
  if (!v || v.plan.burst_calls === null || v.plan.burst_seconds === null) return;
  const cap = v.plan.burst_calls, secs = v.plan.burst_seconds;
  const rows = await root`insert into memory.burst as b (owner_id, hits) values (${v.owner}, array[clock_timestamp()])
    on conflict (owner_id) do update
      set hits = array(select h from unnest(b.hits) h where h > clock_timestamp() - make_interval(secs => ${secs}) order by h) || clock_timestamp()
      where (select count(*) from unnest(b.hits) h where h > clock_timestamp() - make_interval(secs => ${secs})) < ${cap}
    returning 1`;
  if (rows.length) return;
  const [r] = await root`select greatest(1, least(${secs}, ceil(extract(epoch from
      (select min(h) from unnest(hits) h where h > clock_timestamp() - make_interval(secs => ${secs})) + make_interval(secs => ${secs}) - clock_timestamp()))))::int as wait
    from memory.burst where owner_id = ${v.owner}`;
  const wait = r?.wait ?? secs;
  throw new Limited(Response.json({ error: `Clyde: more than ${cap} calls in ${secs} seconds. Try again in ${wait} second${wait === 1 ? "" : "s"}.` },
    { status: 429, headers: { "retry-after": String(wait) } }));
}

/** Whether this owner's hook events may still be stored this month, counting this one (R90). Hooks are too many for the burst
 * limit and run by themselves, so past the plan's hook_bytes_month they're dropped, never refused. */
export async function takeHookBytes(v: Verdict | undefined, payload: unknown): Promise<boolean> {
  const cap = v?.plan.hook_bytes_month ?? null;
  if (!v || cap === null) return true;
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  if (bytes > cap) return false;
  const rows = await root`insert into memory.usage as u (owner_id, period, kind, amount)
      values (${v.owner}, ${periodOf("hook_bytes_month")}, 'hook_bytes_month', ${bytes})
    on conflict (owner_id, period, kind) do update set amount = u.amount + excluded.amount where u.amount + excluded.amount <= ${cap}
    returning 1`;
  return rows.length > 0;
}

/** How many computers this owner has claimed and not revoked, against connected_agents. claimDevice asks inside its lock, so
 * computers joining at once are counted one after another. */
export async function assertAgentSlot(v: Verdict | undefined, name: string, db: Sql = sql) {
  if (!v || v.plan.connected_agents === null) return;
  const [r] = await db`select count(*)::int as n from memory.device where owner_id = ${v.owner} and revoked_at is null and bound_agent_name is null and name <> ${name}`;
  if (r.n >= v.plan.connected_agents) {
    throw new Limited(Response.json({ error: `Clyde: the ${v.plan.name} plan connects at most ${v.plan.connected_agents} computers. To swap one, email support@heyclyde.me with the name of the one to remove.`, cap: "connected_agents" }, { status: 429 }));
  }
}

// Re-exported for the plan type's users.
export type { Plan };
