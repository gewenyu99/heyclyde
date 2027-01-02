import { entitlementOf, isOwner, type Principal } from "./auth.ts";
import { forget, type Plan } from "./billing/entitlement.ts";
import { root, type Row } from "./db.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WHOLE = ["blob_bytes_total", "egress_bytes_month", "max_file_bytes", "entries_total", "recalls_month", "writes_month", "ai_tokens_month", "computers_max"];
const SWITCHES = ["unlimited_storage", "unlimited_egress"];
const KNOWN = new Set(["owner_id", "allow_binary_blobs", "reason", ...WHOLE, ...SWITCHES]);
const MAX_BODY = 16 * 1024, OUT_OF_RANGE = new Set(["23514", "22003"]);

function problemWith(body: Row): string | null {
  const unknown = Object.keys(body).filter((k) => !KNOWN.has(k));
  if (unknown.length) return `Unknown fields: ${unknown.sort().join(", ")}.`;
  if (typeof body.owner_id !== "string" || !UUID.test(body.owner_id)) return "owner_id must be an account's id.";
  for (const k of WHOLE) if (body[k] !== undefined && body[k] !== null && !(Number.isSafeInteger(body[k]) && body[k] >= 0)) return `${k} must be a whole number of 0 or more, or null for the plan's.`;
  for (const k of SWITCHES) if (body[k] !== undefined && typeof body[k] !== "boolean") return `${k} must be true or false.`;
  if (body.allow_binary_blobs !== undefined && body.allow_binary_blobs !== null && typeof body.allow_binary_blobs !== "boolean") return "allow_binary_blobs must be true, false or null.";
  if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 500)) return "reason must be text of up to 500 characters.";
  return null;
}

async function readBody(req: Request): Promise<Row | null> {
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try {
    const body = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

async function save(req: Request, actor: string): Promise<Response> {
  const body = await readBody(req);
  if (!body) return json({ error: "The body must be a JSON object." }, 400);
  const problem = problemWith(body);
  if (problem) return json({ error: problem }, 400);
  const target = body.owner_id.toLowerCase(), v = (k: string) => body[k] ?? null;
  try {
    const saved = await root.begin(async (tx) => {
      const [before] = await tx`select * from memory.account_limit_override where owner_id = ${target}::uuid`;
      const [after] = await tx`select * from memory.set_account_override(${target}::uuid, ${v("blob_bytes_total")}::bigint, ${v("egress_bytes_month")}::bigint,
        ${v("max_file_bytes")}::bigint, ${v("allow_binary_blobs")}::boolean, ${body.unlimited_storage === true}, ${body.unlimited_egress === true},
        ${v("entries_total")}::integer, ${v("recalls_month")}::integer, ${v("writes_month")}::integer, ${v("ai_tokens_month")}::bigint,
        ${v("computers_max")}::integer, ${body.reason ?? ""})`;
      await tx`insert into memory.admin_audit (owner_id, action, target, before, after, actor)
        values (${actor}::uuid, 'account.override', ${`owner:${target}`}, ${before ? tx.json(before) : null}, ${tx.json(after)}, 'owner')`;
      return after;
    });
    forget(target);
    const { plan } = await entitlementOf(target);
    return json({ override: saved, effective: { plan: plan.id, ...limitsOf(plan) } });
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (code === "P0002") return json({ error: "No account has that id." }, 404);
    if (OUT_OF_RANGE.has(code)) return json({ error: "One of those limits is out of range." }, 400);
    throw e;
  }
}

export const limitsOf = (plan: Plan) => ({
  blob_bytes_total: plan.blob_bytes_total, egress_bytes_month: plan.egress_bytes_month, max_file_bytes: plan.max_file_bytes,
  allow_binary_blobs: plan.allow_binary_blobs, entries_total: plan.entries_total, recalls_month: plan.recalls_month,
  writes_month: plan.remembers_month, ai_tokens_month: plan.openai_tokens_month, computers_max: plan.connected_agents,
});

export async function handle(req: Request, who: Principal): Promise<Response> {
  if (who.role !== "owner" || !who.owner || !(await isOwner(who.owner))) return json({ error: "Only Clyde's owner can see or change account limits." }, 403);
  if (req.method === "POST") return await save(req, who.owner);
  if (req.method !== "GET") return json({ error: "Use GET or POST." }, 405);
  return json({ overrides: await root`select * from memory.account_limit_override order by updated_at desc, owner_id` });
}
