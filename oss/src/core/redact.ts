// Secrets and sensitive personal identifiers never reach storage. Every write path runs text through
// redact() before saving: hook payloads, entries, messages, and recall queries. A match becomes
// [redacted:<kind>], preserving the surrounding text.

/** The groups of a rule's pattern are the text before the secret, then the secret. A rule without groups is all secret. */
type Rule = [kind: string, pattern: RegExp, keep?: (secret: string, before: string, prev: string, next: string) => boolean];

/** Luhn check so digit runs only count as payment cards or national IDs when valid. */
function luhn(digits: string): boolean {
  const d = digits.replace(/\D/g, "");
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

// The names a secret goes by. OWN names stand alone, and any value of 6 characters or more after one counts. Every name also
// counts with a prefix or in camelCase (DB_PASSWORD, accessToken), but then only with a value that looks like a secret, since
// code is full of such names and a match also refuses an edit or an upload.
const OWN = "password|passwd|pwd|passphrase|client_secret|secret|api[_-]?key|access[_-]?key|auth[_-]?token|token";
const MORE = "(?:secret|private|signing|encryption|service|account|master|webhook)[_-]?key|credentials?|pass";
const NAME = `(?:${OWN}|${MORE})(?:[_-](?:base|prod|production|staging|dev|test|live|\\d{1,3}))?`;
const OWN_NAME = new RegExp(`^(?:${OWN})(?![A-Za-z0-9_-])`, "i");
const FULL_NAME = new RegExp(`${NAME}$`, "i");

/** Letters and digits that switch class every character or two, as generated values do and names made of words don't. */
function random(value: string): boolean {
  const text = value.slice(0, 200);
  if (/^(?=.*\d)(?=.*[a-f])[0-9a-f]{16,}$/i.test(text)) return true;
  const runs = text.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];
  const size = runs.join("").length, short = runs.filter((r) => r.length < 3).length;
  if (size < 12) return size > 7 && runs.filter((r) => /\d/.test(r)).length > 1 && size / runs.length <= 1.7;
  return short > 3 && short / runs.length >= 0.5;
}

/** A value that names a secret rather than being one: a variable, a template, a placeholder, or a secret already redacted. */
const REFERENCE = /^(?:\$(?:[A-Za-z_]+|[A-Z_][A-Z0-9_]*)$|\$?\{|\$\(|%\(|%\w+%|<[A-Za-z]|\[redacted:|\*{3}|x{4})/;
/** An expression: a call, an index, or a path through objects such as process.env.DB_PASSWORD. */
const EXPRESSION = /^[A-Za-z_$][\w$]*(?:[?!]?\.[A-Za-z_$][\w$]*)*(?:[?!]?\.)?[([]/;
const PATH = /^[A-Za-z_$][\w$]*(?:[?!]?\.[A-Za-z_$][\w$]*)+$/;
const KNOWN_PATH = new RegExp(`^(?:process|import|Deno|os|env|config|secrets|settings|this|self)[?!]?\\.|${NAME}$`, "i");
const TYPE = /^(?:string|number|boolean|undefined|optional|required|unknown|Promise|Optional|String)(?:$|[<[|?])/;

/** Whether what follows a secret's name is one. prev is the character before the name, next the one after the value. */
function secretValue(value: string, before: string, prev: string, next: string): boolean {
  if (REFERENCE.test(value)) return false;
  // `device-${id}` is built in code, whatever stands around the parts.
  if (before.endsWith("`") && value.includes("${")) return false;
  const quoted = /["'`]$/.test(before), own = !/\w/.test(prev) && OWN_NAME.test(before);
  if (!quoted) {
    const code = value + next;
    if (TYPE.test(value) || EXPRESSION.test(code)) return false;
    if (PATH.test(value) && !random(value) && (!own || KNOWN_PATH.test(value))) return false;
  }
  if (own) return true;
  // "pass" is a word in its own right: only DB_PASS and dbPass name a password.
  if (/^pass(?!w|p)/i.test(before) && !(/[_-]/.test(prev) || (before[0] === "P" && /[a-z]/.test(prev)))) return false;
  if (random(value)) return true;
  // A password a person made up: letters with a symbol or two digits, never a path or a selector. Unquoted, only as a .env file has it.
  if (!/^(?:pass|pwd)/i.test(before) || /[/\s]|^[#.]/.test(value) || !(quoted || /^[A-Z_]+=$/.test(before))) return false;
  return /[A-Za-z]/.test(value) && /\d\D*\d|[!@#$%^&*+=?~]/.test(value);
}

/** "user:password" in base64, which "Basic authentication" in a sentence isn't. */
function basicAuth(value: string): boolean {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
    // deno-lint-ignore no-control-regex
    return text.includes(":") && !/[\u0000-\u001f]/.test(text);
  } catch {
    return false;
  }
}

const literal = (value: string) => !REFERENCE.test(value);
const generated = (value: string) => literal(value) && random(value);

const RULES: Rule[] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["api-key", /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}/g],
  ["api-key", /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{16,}/g],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g],
  ["clyde-token", /\bclyde_bot_[A-Za-z0-9_-]{20,}/g],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["stripe-key", /\b(?:rk|pk|sk)_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ["bearer-token", /\b(Bearer\s{1,9})([A-Za-z0-9._~+/-]{20,}=*)/g],
  ["basic-auth", /\b(Basic\s{1,9})([A-Za-z0-9+/]{4,}={0,2})/gi, basicAuth],
  ["basic-auth", /\b(curl(?=\s)[^\n]{0,300}?\s(?:-u|--user)[ =]{1,3}["']?[^\s:"']{1,100}:)([^\s"']{3,})/g, literal],
  // The part before the @ in a web address: a password, or a token that stands alone or in the user's place.
  ["url-credentials", /\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@[]{0,300}:)([^\s@/]{3,})(?=@)/gi, literal],
  ["url-credentials", /\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s:/@]{8,300})(?=(?::[^\s@/]{0,300})?@)/gi, generated],
  ["url-token", /([?&](?:key|sig|signature|auth|jwt|x-amz-signature|x-amz-security-token|x-goog-signature)=)([^\s&#"'`<>]{8,})/gi, generated],
  ["secret", new RegExp(`(${NAME}\\\\{0,3}["']?\\s{0,20}(?::=|=>|[:=])\\s{0,20}\\\\{0,3}["'\`]?)([^\\s"'\`,;)}\\]\\\\]{6,})`, "gi"), secretValue],
  ["card", /\b(?:\d[ -]?){13,19}\b/g, luhn],
  ["ssn", /\b\d{3}-\d{2}-\d{4}\b/g],
  ["sin", /\b\d{3}[- ]\d{3}[- ]\d{3}\b/g, luhn],
  // Last, so a rule that takes in more of the text around a key goes first.
  ["google-key", /\b(?:AIza[0-9A-Za-z_-]{35,}|AQ\.[0-9A-Za-z_-]{30,})/g],
];

/** Returns text with secrets and dangerous identifiers replaced, plus matched kinds. */
export function redactText(text: string): [string, string[]] {
  const found: string[] = [];
  let out = text;
  for (const [kind, pattern, keep] of RULES) {
    out = out.replace(pattern, (match: string, ...rest: unknown[]) => {
      // Rules capturing a prefix such as "password=" or "Bearer " preserve the prefix so text stays readable.
      const [before, secret] = rest.length > 2 ? [rest[0] as string, rest[1] as string] : ["", match];
      const whole = rest.at(-1) as string, at = rest.at(-2) as number;
      if (keep && !keep(secret, before, whole[at - 1] ?? "", whole[at + match.length] ?? "")) return match;
      found.push(kind);
      return `${before}[redacted:${kind}]`;
    });
  }
  return [out, found];
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Returns a deep copy of any JSON-compatible value with every string redacted, and every secret under its own key. */
export function redact<T>(value: T, found: string[] = []): T {
  if (typeof value === "string") {
    // An id made mostly of digits can pass for a card number, and a changed id no longer names its row.
    if (UUID.test(value)) return value;
    const [out, kinds] = redactText(value);
    found.push(...kinds);
    return out as T;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, found)) as T;
  if (value && typeof value === "object" && !(value instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      const out = redact(v, found);
      // { "DB_PASSWORD": "..." } holds the name and the value apart, so they are read together here.
      const name = typeof v === "string" && out === v ? FULL_NAME.exec(k) : null;
      if (!name || !secretValue(v, `${name[0]}="`, k[name.index - 1] || "_", '"')) return [k, out];
      found.push("secret");
      return [k, "[redacted:secret]"];
    })) as T;
  }
  return value;
}
