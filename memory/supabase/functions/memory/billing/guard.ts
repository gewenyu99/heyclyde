// The cost guard (R74). Hourly, from pg_cron (POST /billing/guard), it reads what Supabase Pro bills on and compares each with
// Pro's included quota (SUPABASE_PRO in cost.ts, the one table). When any metric is past WARN of what Pro includes and this
// month's paying revenue doesn't cover the overage projected to the month's end, it closes the free tier (setting free_open =
// off, which memory.free_seats_left reads) and says so on the message board, once. It never removes a user or a seat, and
// it never reopens free: that's Wen's call. Its last reading is setting cost_guard, which GET /api/v1/billing/guard shows.
//
// It also tells Wen's agent clyde when free seats are taken, when the last one goes, and when the day's sign-up emails to new
// people run out. What it already told is in the reading, saved in the transaction that posts the messages, so a run that
// dies in between neither loses one nor sends it twice. Closing free commits before that, so no message that fails can leave
// it open. Messages carry counts only, never whose they are.
import { root, type Sql } from "../db.ts";
import { MICRO_USD, type ProMetric, SUPABASE_PRO } from "./cost.ts";
import { sweepDeletedAccounts } from "./lapse.ts";

/** The share of an included quota past which the guard looks at revenue. */
const WARN = 0.8;

/** The agent of Wen's that reads the guard's messages. */
const TO = "clyde";

/** The setting that holds why the guard closed free, from then until clyde is told. */
const UNTOLD = "cost_guard_closure";

// As in oauth.ts, which refuses the emails: how many go to new people in any 24 hours when new_email_daily_max isn't set, and
// the installer's part of them. guard_test.ts holds the two files to the same numbers.
const NEW_EMAILS_A_DAY = 30;
const installerShare = (all: number) => Math.floor(all * 2 / 3);

export type Reading = {
  at: string;
  decision: "open" | "closed";
  /** Why, in one line, for the console and Wen's note. */
  why: string;
  revenue_usd: number;
  overage_usd: number;
  free_pool_usd: number;
  free_pool_cap_usd: number | null;
  /** Free seats given to new people and how many there are, what sign-up refused, and its emails to new people in a day. */
  seats: { taken: number; cap: number | null } & Record<string, number | null>;
  metrics: Record<ProMetric, { used: number; projected: number; included: number; share: number; overage_usd: number }>;
  /** The UTC day it last said sign-up emails ran out, and for whom: the installer's share of them, or all. */
  emails_told: { day: string; installer: boolean; all: boolean };
};

/** Pro's quotas, with any the setting cost_guard_quotas overrides ({"db_bytes": ...}), for a test or a different plan. */
async function quotas(): Promise<Record<ProMetric, number>> {
  const out = Object.fromEntries(Object.entries(SUPABASE_PRO).map(([k, q]) => [k, q.included])) as Record<ProMetric, number>;
  const [row] = await root`select value from memory.setting where name = 'cost_guard_quotas'`;
  if (row) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(row.value))) if (k in out && Number(v) > 0) out[k as ProMetric] = Number(v);
    } catch {
      // A setting that doesn't parse changes nothing.
    }
  }
  return out;
}

/** Posts to clyde as memory. recipient is who the message is addressed to, and clyde's delivery is what check_messages reads. */
async function tell(tx: Sql, body: string, recipient = TO) {
  await tx`with m as (insert into memory.message (owner_id, sender, recipient, body)
      values (memory.wen(), 'memory', ${recipient}, ${body}) returning owner_id, id)
    insert into memory.message_delivery (owner_id, message_id, recipient) select owner_id, id, ${TO} from m`;
}

/** What to say about free seats since the last reading, or null. The one that fills them gets a single message. */
function seatNews(was: Reading["seats"] | undefined, now: Reading["seats"]): string | null {
  const { taken, cap } = now, before = Number(was?.taken) || 0, more = taken - before;
  const since = was && more > 0 ? ` (+${more} since the last check)` : "";
  const full = (s?: Reading["seats"]) => Boolean(s && s.cap !== null && s.cap > 0 && s.taken >= s.cap);
  if (full(now) && (more > 0 || !full(was))) return `All ${cap} free seats are now taken${since}. New sign-ups get no free seat.`;
  return more > 0 ? `${taken}${cap === null ? "" : ` of ${cap}`} free seats taken${since}.` : null;
}

/** What to say about the day's sign-up emails, or null, and what has been said once it's sent. Sign-up counts the emails of the
 * last 24 hours against the limit. signup_count holds today's refusals: with one, the installer's share at least ran out
 * today, even if older emails have since stopped counting. */
async function emailNews(tx: Sql, was: Reading["emails_told"] | undefined, sent: number): Promise<{ news: string | null; told: Reading["emails_told"] }> {
  const [r] = await tx`select (now() at time zone 'utc')::date::text as day,
    (select value from memory.setting where name = 'new_email_daily_max') as max,
    coalesce((select n from memory.signup_count where kind = 'daily_emails' and day = (now() at time zone 'utc')::date), 0) as refused`;
  const set = Number.parseInt(r.max ?? "", 10), max = set >= 0 ? set : NEW_EMAILS_A_DAY, share = installerShare(max);
  const told = was && was.day === r.day ? { ...was } : { day: r.day as string, installer: false, all: false };
  if (max > 0 && sent >= max) {
    const news = told.all ? null : `All sign-up emails for new people ran out for today (${sent}/${max} in the last 24 hours). ` +
      "The website, the apps and the installer send new people no more until older ones stop counting. People already in can still sign in.";
    return { news, told: { ...told, installer: true, all: true } };
  }
  if (share > 0 && (sent >= share || Number(r.refused) > 0)) {
    const hit = sent >= share ? `(${sent}/${max} in the last 24 hours)` : `(${share}/${max}) earlier today, and are at ${sent} in the last 24 hours`;
    const news = told.installer ? null : `New-user sign-up emails hit the installer share ${hit}. The website and apps still have ${max - sent} left.`;
    return { news, told: { ...told, installer: true } };
  }
  return { news: null, told };
}

export async function run(): Promise<Reading> {
  // The check first, so a sweep that fails or takes long never holds up closing free or an alert. The sweep runs even when the
  // check fails, and its own failure still makes the run a 500.
  const [checked] = await Promise.allSettled([check()]);
  const [swept] = await Promise.allSettled([sweepDeletedAccounts()]);
  if (checked.status === "rejected") throw checked.reason;
  if (swept.status === "rejected") throw swept.reason;
  if (swept.value) throw new Error(`guard: ${swept.value} deleted accounts couldn't be swept. The next run tries again.`);
  return checked.value;
}

async function check(): Promise<Reading> {
  const cost = await measure();
  if (cost.decision === "closed") {
    // One statement, committed on its own. Only the change from open leaves something to tell, so an hourly run while closed stays quiet.
    await root`with closed as (insert into memory.setting as s (name, value) values ('free_open', 'off')
        on conflict (name) do update set value = 'off' where s.value <> 'off' returning 1)
      insert into memory.setting (name, value) select ${UNTOLD}, ${cost.why} from closed
      on conflict (name) do update set value = excluded.value`;
  }
  return await root.begin((tx) => report(tx, cost));
}

/** Saves the reading and posts what's new since the last one, all or nothing. */
async function report(tx: Sql, cost: Cost): Promise<Reading> {
  // One run at a time, so two that meet don't both tell. The counts are read once it's this run's turn, for the same reason.
  await tx`select pg_advisory_xact_lock(hashtextextended('memory.cost_guard', 0))`;
  const was = await last(tx);
  const [{ r }] = await tx`select memory.cost_reading() as r`;
  const seats = { ...(r.signups ?? {}), taken: Number(r.free_seats_taken ?? 0), cap: r.free_seats_cap ?? null };
  const emails = await emailNews(tx, was?.emails_told, Number(r.signups?.new_emails_last_day ?? 0));
  const reading: Reading = { at: new Date().toISOString(), ...cost, seats, emails_told: emails.told };
  await tx`insert into memory.setting (name, value) values ('cost_guard', ${JSON.stringify(reading)})
    on conflict (name) do update set value = excluded.value`;
  for (const news of [seatNews(was?.seats, seats), emails.news]) if (news) await tell(tx, news);
  const [closure] = await tx`delete from memory.setting where name = ${UNTOLD} returning value`;
  if (closure) {
    await tell(tx, `Clyde's cost guard closed the free tier: ${closure.value}. Nobody lost access; new sign-ups get no free seat until setting free_open is on again.`, "wen");
  }
  return reading;
}

type Cost = Omit<Reading, "at" | "seats" | "emails_told">;

/** What this month costs so far against what Pro includes and what people pay, and whether that closes free. */
async function measure(): Promise<Cost> {
  const [{ r }] = await root`select memory.cost_reading() as r`;
  const included = await quotas();
  const fraction = Math.min(1, Math.max(Number(r.month_fraction) || 1, 1 / 31 / 24));
  const metrics = {} as Reading["metrics"];
  const hot: string[] = [];
  let overage = 0;
  for (const [k, q] of Object.entries(SUPABASE_PRO) as [ProMetric, (typeof SUPABASE_PRO)[ProMetric]][]) {
    const used = Number(r[k] ?? 0);
    // A monthly count grows through the month, so it's projected to the end; a size is what it is.
    const projected = q.monthly ? used / fraction : used;
    const share = projected / included[k];
    const cost = Math.max(0, projected - included[k]) * q.usd_per_unit;
    metrics[k] = { used, projected, included: included[k], share, overage_usd: cost };
    overage += cost;
    if (share > WARN) hot.push(`${k} at ${Math.round(share * 100)}%`);
  }
  // This month's paying revenue: every paid entitlement still in its period, at its plan's price.
  const [{ revenue }] = await root`select coalesce(sum(p.price_micro_usd_month), 0)::bigint as revenue
    from memory.entitlement e join memory.plan p on p.id = e.plan
    where e.state = 'paid' and (e.current_period_end is null or e.current_period_end > now())`;
  const [freePlan] = await root`select pool_spend_cap_micro_usd_month as cap from memory.plan where id = 'free'`;
  const revenue_usd = Number(revenue) / MICRO_USD;
  const free_pool_micro_usd = Number(r.free_pool_micro_usd ?? 0);
  const pool_cap = freePlan?.cap === null || freePlan?.cap === undefined ? null : Number(freePlan.cap);
  const free_pool_usd = free_pool_micro_usd / MICRO_USD;
  const free_pool_cap_usd = pool_cap === null ? null : pool_cap / MICRO_USD;
  const poolHit = pool_cap !== null && free_pool_micro_usd >= pool_cap;
  const infraHit = hot.length > 0 && overage > revenue_usd;
  const close = infraHit || poolHit;
  const why = poolHit
    ? `free pool spent $${free_pool_usd.toFixed(2)} of $${free_pool_cap_usd!.toFixed(2)} cap`
    : infraHit
    ? `${hot.join(", ")} of Supabase Pro, projected overage $${overage.toFixed(2)} against $${revenue_usd.toFixed(2)} of paid revenue`
    : hot.length
    ? `${hot.join(", ")} of Supabase Pro, covered by $${revenue_usd.toFixed(2)} of paid revenue`
    : "every metric under 80% of Supabase Pro";
  return { decision: close ? "closed" : "open", why, revenue_usd, overage_usd: overage, free_pool_usd, free_pool_cap_usd, metrics };
}

/** The last reading, or null before the first run or when it can't be read. */
export async function last(db: Sql = root): Promise<Reading | null> {
  const [row] = await db`select value from memory.setting where name = 'cost_guard'`;
  try {
    return row ? JSON.parse(row.value) : null;
  } catch {
    console.warn("guard: setting cost_guard isn't JSON, so this counts as the first reading.");
    return null;
  }
}
