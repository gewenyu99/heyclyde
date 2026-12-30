// What the owner's routes on who may read what have in common (access-owner.ts, access-asks.ts): the answer a change that can't be made
// gets, the version each change names, who the audit says decided, and the lock on one computer or app.
import type { Row, Sql } from "./db.ts";
import { redactText } from "./redact.ts";

/** An answer other than 200. Thrown inside the transaction, so nothing written before it stays. */
export class Answer extends Error {
  constructor(readonly status: number, message: string, readonly more: Record<string, unknown> = {}) {
    super(message);
  }
}
export type Body = Record<string, unknown>;
/** Who gave the answer, for the audit: the owner's page, or a chat card (approvals.ts), which also says which app it was in. */
export type By = { actor: string; app?: string };
export const OWNER: By = { actor: "owner" };

const s = (v: unknown) => typeof v === "string" ? v : "";
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function reasonOf(body: Body): string | null {
  const reason = redactText(s(body.reason).replace(CONTROL, " ").trim())[0];
  if (reason.length > 500) throw new Answer(400, "reason is at most 500 characters.");
  return reason || null;
}
/** The reason a card's answer is written down with. It has no field for one. */
export const why = (body: Body, by: By) => reasonOf(body) ?? (by.app ? `Answered on a card in ${by.app}`.slice(0, 500) : null);

export function version(v: unknown, name: string): number {
  if (!Number.isSafeInteger(v) || (v as number) < 0) throw new Answer(400, `${name} is required: the number you were shown.`);
  return v as number;
}
export const stale = (epoch: number) =>
  new Answer(409, "This group changed since you looked at it. Read it again, then decide.", { code: "stale_epoch", epoch });
export const conflict = (message: string, more: Body = {}) => new Answer(409, message, { code: "policy_conflict", ...more });

/** The tables take the owner's answers from nothing but these routes: their guards refuse one in a transaction that doesn't say so. */
export const asOwner = (tx: Sql) => tx`select set_config('memory.decided_by', 'owner', true)`;

/** One at a time for each credential until the transaction ends: who changes what the owner decided about it, and what it changes for them on
 * a card (approvals.ts). A credential nothing was decided about has no row to lock. */
export const lockPrincipal = async (tx: Sql, principal: string): Promise<void> =>
  void await tx`select pg_advisory_xact_lock(hashtext(memory.owner_default()::text), hashtext(${"principal:" + principal}))`;

/** A computer or app the owner let in, as access-owner.ts lists them. */
export type Credential = Row & { principal: string; name: string; kind: string; device_id: number | null; revoked: boolean; quarantined_at: unknown; selectors: string[]; role_tags: string[]; agents: string[] };
