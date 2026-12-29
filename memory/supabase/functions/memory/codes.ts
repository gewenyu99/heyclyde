// The short code that ties a sign-in to the place it started: the terminal an installer runs in, or the browser window an
// app opened. The page an emailed link leads to asks for it. No Deno APIs beyond Web Crypto. A code is never
// stored, only its hash, and for an app's sign-in the random half the server made it from (startCode).

// 27 characters with no look-alikes: no 0, 1, I, L or O, and only the digit of 2 Z, 5 S and 8 B, and V of U V. 8 of them are 38 bits.
const ALPHABET = "23456789ACDEFGHJKMNPQRTVWXY";
const LENGTH = 8;
/** Wrong codes a sign-in takes before it ends. */
export const MAX_TRIES = 5;

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

export const hashOf = async (text: string) => hex(await digest(text));

/** Whether two strings are the same, in time that depends only on their length. */
export function same(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomToken(bytes = 24) {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The code a secret stands for, always the same one, as people read it: ABCD-EFGH. Bytes past the last whole run of the
 * alphabet are skipped, so every code is as likely as any other. */
export async function codeFor(secret: string): Promise<string> {
  let out = "";
  for (let round = 0; out.length < LENGTH; round++) {
    for (const b of await digest(`code:${round}:${secret}`)) {
      if (b < 243 && out.length < LENGTH) out += ALPHABET[b % ALPHABET.length];
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** What's stored of a code: its hash with the sign-in it belongs to. Case, spaces and dashes don't count. */
export const codeHash = (id: string, code: string) => hashOf(`${id}:${code.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 40)}`);

/** What an app's sign-in keeps for its window's code: a half the server picks at every start, a dot, and the code's hash. The
 * code comes from that half and the browser's own secret together, so nobody knows it before the sign-in starts, a reload
 * shows it again, and what's stored doesn't tell it. */
export async function startCode(id: string, secret: string): Promise<{ code: string; kept: string }> {
  const half = randomToken(), code = await windowCode(id, secret, half);
  return { code, kept: `${half}.${await codeHash(id, code)}` };
}

const windowCode = (id: string, secret: string, half: string) => codeFor(`${id}:${secret}:${half}`);

/** The two parts of what startCode keeps, or null for a sign-in from before it. */
export function keptCode(kept: unknown): { half: string; hash: string } | null {
  const [half, hash] = String(kept ?? "").split(".");
  return half && hash ? { half, hash } : null;
}

/** The code again, for the browser that holds the secret. "" when there is none to show. */
export async function codeAgain(id: string, secret: string, kept: unknown): Promise<string> {
  const had = keptCode(kept);
  return had && secret ? await windowCode(id, secret, had.half) : "";
}

const CODE_SHAPED = new RegExp(`(?<![0-9A-Z])(?:[${ALPHABET}]{4}[^0-9A-Z]*[${ALPHABET}]{4}|(?:[${ALPHABET}][^0-9A-Z]+){7}[${ALPHABET}])(?![0-9A-Z])`);
// Printed the way a code is, with something else joined on. Only with a digit, so words like "Create Agent" stay, and not
// across a slash, since a path's parts are read apart.
const CODE_INSIDE = new RegExp(`(?=[A-Z]{0,3}[0-9]|[A-Z]{4}[^0-9A-Z/]+[A-Z]{0,3}[0-9])[${ALPHABET}]{4}[^0-9A-Z/]+[${ALPHABET}]{4}`);
const CODE_CHARS = new RegExp(`^[${ALPHABET}]+$`);
// Characters nobody sees: joiners, fillers, direction marks and a blank Braille cell.
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]+/gu;
// Cyrillic and Greek capitals drawn like the alphabet's own letters and digits.
const DRAWN = "АAСCЕEҒFԌGНHЈJКKМMРPԚQТTѴVԜWХXУYҮYЗ3Ч4Б6ΑAΕEΗHΚKΜMΝNΡPΤTΧXΥY";
const LIKE = new Map(Array.from({ length: DRAWN.length / 2 }, (_, i) => [DRAWN[2 * i], DRAWN[2 * i + 1]]));

/** Text as a reader sees it: no accents or unseen characters, in capitals, look-alike letters as the Latin ones. */
const asRead = (text: string) =>
  [...text.normalize("NFKD").replace(/\p{M}+/gu, "").replace(UNSEEN, "").toUpperCase()].map((c) => LIKE.get(c) ?? c).join("");

/** Whether some neighbouring groups make up one code's length, such as 3+3+2. Groups longer than three letters are ordinary
 * words ("Fetch MCP"), so those count only with a digit among them. A slash ends a run. */
function groupedCode(read: string) {
  for (const part of read.split("/")) {
    const groups = part.split(/[^0-9A-Z]+/).filter(Boolean);
    for (let from = 0; from < groups.length; from++) {
      let run = "", short = true;
      for (let i = from; i < groups.length && run.length < LENGTH && CODE_CHARS.test(groups[i]); i++) {
        run += groups[i];
        short &&= groups[i].length <= 3;
        if (run.length === LENGTH && (short || /[0-9]/.test(run))) return true;
      }
    }
  }
  return false;
}

/** Whether text holds something a person could take for a code. */
export function looksLikeCode(text: string) {
  const read = asRead(text);
  return CODE_SHAPED.test(read) || CODE_INSIDE.test(read) || groupedCode(read);
}

/** A name something gave itself, for a page that asks for a code: anyone's text, so one short line with nothing invisible in it,
 * and never something the page's reader could take for the code. codeLike and none stand in for such a name and for no name. */
export function shownName(text: unknown, codeLike: string, none: string) {
  const name = [...String(text ?? "").normalize("NFKC").replace(UNSEEN, "").replace(/[\p{C}\p{Z}]+/gu, " ").trim()].slice(0, 60).join("");
  return looksLikeCode(name) ? codeLike : name || none;
}

/** What a wrong code says, after this many of them. */
export function wrongCode(tries: number) {
  const left = MAX_TRIES - tries;
  return `That isn't the code. Check it and type it again. ${left} ${left === 1 ? "try" : "tries"} left.`;
}
