// The signed receipts behind the buttons of the approval cards. No database here, so tests and the server share one signer.
//
// A receipt names one change to one thing in one state: who owns it, the chat app it was drawn for, what the button does, what it does
// it to, the version the person was shown, when it ends, and a nonce that lets it work once (memory.card_approval_use). It is signed with
// HMAC-SHA256 under a key only the server has (MEMORY_CARD_APPROVAL_SECRET). Without that key nothing is signed and nothing verifies: there is no fallback.
export const RECEIPT_TAG = "clyde-card-approval-v1";
/** The longest a receipt lasts. A request that ends sooner ends its receipts with it. */
export const RECEIPT_HOURS = 24;

/** A chat card only ever says no. A yes, and every other change, is the signed-in person's: in Orca's Approvals tab or on the website. */
export const KINDS = ["access_request_reject", "access_join_reject", "access_group_reject", "forget_cancel", "redact_cancel"] as const;
export type Kind = typeof KINDS[number];
/** What can't be taken back. The card asks twice, and the server wants to hear that it did. */
export const PERMANENT: readonly Kind[] = ["access_group_reject"];

export type Claims = {
  /** The owner whose data it is, as the request's tenant transaction names them. */
  owner_id: string;
  /** The credential the card was drawn for: oauth:<client id>. */
  app: string;
  kind: Kind;
  target_id: string;
  /** The version or chain hash the person was shown. */
  expected_hash: string;
  /** Seconds since 1970. */
  exp: number;
  jti: string;
};

/** No key is set, so there is nothing to sign or check a receipt with. */
export class NoReceiptKey extends Error {
  constructor() {
    super("Approval receipts are off: MEMORY_CARD_APPROVAL_SECRET isn't set.");
  }
}
const env = (name: string) => (typeof Deno !== "undefined" ? Deno.env.get(name) : "")?.trim() || "";
/** The key has a setting of its own, and no other secret stands in for it. Unset, no card has buttons. */
const secretOf = (): string | null => env("MEMORY_CARD_APPROVAL_SECRET") || null;
export const canSign = () => secretOf() !== null;

async function key(usage: KeyUsage): Promise<CryptoKey> {
  const secret = secretOf();
  if (!secret) throw new NoReceiptKey();
  return await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}
const signed = (body: string) => new TextEncoder().encode(`${RECEIPT_TAG}\n${body}`);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unb64 = (s: string) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const FORM = /^[A-Za-z0-9_-]{40,1600}\.[A-Za-z0-9_-]{43}$/;

export async function signReceipt(c: Claims): Promise<string> {
  const k = await key("sign");
  const body = b64(new TextEncoder().encode(JSON.stringify([c.owner_id, c.app, c.kind, c.target_id, c.expected_hash, c.exp, c.jti])));
  return `${body}.${b64(new Uint8Array(await crypto.subtle.sign("HMAC", k, signed(body))))}`;
}

/** What a receipt says, or null for one that is missing, malformed or not the server's. The signature is checked in constant time before
 * anything in it is read. Whether it is this owner's, still good and unused is the caller's to check. */
export async function readReceipt(raw: unknown): Promise<Claims | null> {
  const k = await key("verify");
  if (typeof raw !== "string" || !FORM.test(raw)) return null;
  const [body, sig] = raw.split(".");
  try {
    if (!await crypto.subtle.verify("HMAC", k, unb64(sig) as BufferSource, signed(body))) return null;
    const v = JSON.parse(new TextDecoder().decode(unb64(body)));
    if (!Array.isArray(v) || v.length !== 7) return null;
    const [owner_id, app, kind, target_id, expected_hash, exp, jti] = v;
    if (![owner_id, app, target_id, expected_hash].every((x) => typeof x === "string" && x) || !KINDS.includes(kind) || !Number.isSafeInteger(exp) || !UUID.test(jti)) return null;
    return { owner_id, app, kind, target_id, expected_hash, exp, jti };
  } catch {
    return null;
  }
}
