// A heyclyde.me in memory: the sign-in routes, and the owner's own /me routes with the versions the real ones compare.
import { connectOwner } from "../core/owner.ts";

export const EMAIL = "sam@example.com", TOKEN = "tokenhash1234567890";
export const LINK = `https://memory.heyclyde.me/auth/v1/verify?token=${TOKEN}&type=magiclink&redirect_to=https%3A%2F%2Fheyclyde.me%2Faccess`;
const hash = (c: string) => c.repeat(64);

export function fakeSite() {
  const calls: { method: string; path: string; body: any; auth: string }[] = [];
  const paseo = (n: number) => `paseo-${String(n).padStart(32, "a")}`;
  const group = (id: string, name: string, more: object = {}): any => ({ id, name, members: ["principal:study-mac", "role:tutor"], topic_tags: ["exam"], decided_by: "proposed", reason: "Only the tutors should see the answers.", created_by: "coach", created_principal: "study-mac", revocation_epoch: 1, created_at: "2026-12-20T10:00:00.000Z", updated_at: null, deleted_at: null, ...more });
  const site = {
    calls, links: new Set([TOKEN]), access: new Set<string>(), refresh: new Set<string>(), nth: 0,
    /** Answers one request itself, before the routes below. "lost" is an answer that never came. */
    next: null as null | ((method: string, path: string) => [number, unknown] | "lost" | null),
    groups: [group("g1", "study-coach"), group("g2", "graders", { members: ["agent:old-one"] }), group("g3", "approved", { decided_by: "human" })],
    principals: [{ principal: "study-mac", kind: "computer", name: "study-mac", device_id: 3, revoked: false, agents: ["coach", paseo(1), paseo(2), paseo(3)], role_tags: [], quarantined_at: null, selectors: ["principal:study-mac"] },
      { principal: "oauth:abcdef1234", kind: "app", name: "Claude", device_id: null, revoked: false, agents: [], role_tags: ["tutor"], quarantined_at: null, selectors: ["principal:oauth:abcdef1234"] }],
    asks: [
      { id: "a1", state: "waiting", version: 1, agent: "coach", principal: "study-mac", connected: true, reason: "To plan your week.", notes: [{ title: "Exam timetable" }], in_chat: false, title_shown_at: "2026-12-21T12:00:00.000Z", created_at: "2026-12-21T12:00:00.000Z", updated_at: "2026-12-21T12:00:00.000Z" },
      { id: "a2", state: "waiting", version: 3, agent: "coach", principal: "old-mac", connected: false, reason: "To compare.", notes: [{ title: "Old marks" }, { title: null }], in_chat: false, created_at: "2026-12-21T12:30:00.000Z", updated_at: "2026-12-21T12:30:00.000Z" },
      { id: "a3", state: "yes", version: 2, agent: "tutor-bot", principal: "study-mac", connected: true, reason: "x", notes: [{ title: "Reading list" }], in_chat: true, created_at: "2026-12-20T10:00:00.000Z", updated_at: "2026-12-20T10:05:00.000Z" },
      { id: "a4", state: "no", version: 2, agent: "tutor-bot", principal: "study-mac", connected: true, reason: "x", notes: [{ title: "Diary" }], in_chat: false, created_at: "2026-12-19T10:00:00.000Z", updated_at: "2026-12-19T10:05:00.000Z" },
      { id: "a5", state: "expired", version: 1, agent: "tutor-bot", principal: "study-mac", connected: true, reason: "x", notes: [{ title: "Private plans" }], in_chat: false, title_shown_at: "2026-12-20T09:00:00.000Z", created_at: "2026-12-20T09:00:00.000Z", updated_at: "2026-12-20T09:00:00.000Z" },
    ] as any[],
    joins: [{ id: "j1", state: "pending", version: 1, group_id: "g3", group: "approved", group_epoch: 1, agent: "coach", principal: "study-mac", reason: "To help with the exam.", created_at: "2026-12-21T13:00:00.000Z",
      members: [{ selector: "principal:study-mac", already_in: true, connected: true }, { selector: "principal:oauth:abcdef1234", already_in: false, connected: true }] }] as any[],
    noteAsks: [] as any[],
    inChat: false,
    /** As a server from before agents could ask. */
    old: false,
    requests: [
      { id: "r1", kind: "forget", mode: null, state: "pending_confirmation", notes: 2, requested_by: "study-mac|coach", reason_code: "outdated", created_at: "2026-12-21T10:00:00.000Z", expires_at: "2026-12-28T10:00:00.000Z", chain_hash: hash("a"), counts: { notes: 2, archived: 1, files: 0 },
        entries: [{ id: "n1", title: "Old exam plan", archived: false, sensitivity: "normal" }, { id: "n2", title: "Older exam plan", archived: true, sensitivity: "normal" }], files: [] },
      { id: "r2", kind: "redact", mode: "spans", state: "pending_confirmation", notes: 1, requested_by: `study-mac|${paseo(1)}`, reason_code: "secret", created_at: "2026-12-21T11:00:00.000Z", expires_at: "2026-12-28T11:00:00.000Z", chain_hash: hash("b"), counts: { notes: 1, archived: 0, files: 1, messages: 2 },
        spans: ["locker 4417"], fields: ["body"], entries: [{ id: "n3", title: "Where the books are", archived: false, sensitivity: "private" }], files: [{ name: "map.png", can_scrub: false }], other_notes_with_these_words: 1 },
      { id: "r3", kind: "forget", mode: null, state: "confirmed", notes: 1, requested_by: "owner", created_at: "2026-12-01T10:00:00.000Z", chain_hash: hash("c"), counts: {} },
    ] as any[],
  };
  const tokens = () => {
    const n = ++site.nth, access_token = `access-${n}`, refresh_token = `refresh-${n}`;
    site.access.add(access_token), site.refresh.add(refresh_token);
    return { access_token, refresh_token, expires_in: 3600, user: { email: EMAIL } };
  };
  const route = (method: string, path: string, body: any, auth: string): [number, unknown] => {
    if (path === "/auth/v1/otp") return [200, {}];
    if (path === "/auth/v1/verify") return site.links.delete(body.token_hash) || (body.email === EMAIL && body.token === "123456") ? [200, tokens()] : [403, { msg: "Email link is invalid or has expired" }];
    if (path === "/auth/v1/token") return site.refresh.delete(body.refresh_token) ? [200, tokens()] : [400, { msg: "Invalid Refresh Token" }];
    if (path === "/auth/v1/logout") return [200, {}];
    if (!site.access.has(auth.replace("Bearer ", ""))) return [401, { error: "Unauthorized" }];
    if (path === "/me/access/groups") return [200, { groups: site.groups.filter((g) => !g.deleted_at), ...(site.old ? {} : { access_requests: site.asks.filter((a) => a.state === "waiting"), access_log: [...site.asks.filter((a) => a.state !== "waiting"), ...site.asks.filter((a) => a.state === "waiting" && a.title_shown_at)], join_requests: site.joins.filter((j) => j.state === "pending"), in_chat_yes: site.inChat, note_asks: site.noteAsks.filter((n) => n.state === "waiting") }) }];
    if (path === "/me/access/principals") return [200, { principals: site.principals }];
    if (path === "/me/cleanup") return [200, { requests: site.requests.map(({ entries: _, files: __, spans: ___, ...r }) => r) }];
    if (path === "/me/access/in-chat-yes") return [200, { in_chat_yes: (site.inChat = body.enabled) }];
    const a = /^\/me\/access\/(requests|join-requests)\/([^/]+)\/(approve|reject|revoke)$/.exec(path);
    if (a) {
      const it = (a[1] === "requests" ? site.asks : site.joins).find((x) => x.id === a[2]);
      if (!it) return [404, { error: "No such request." }];
      const from = a[1] === "requests" ? { approve: ["waiting", "no"], reject: ["waiting"], revoke: ["yes"] }[a[3] as "approve"] : ["pending"];
      if (it.version !== body.expected_version || !from.includes(it.state) || (a[1] !== "requests" && a[3] === "approve" && body.expected_epoch !== it.group_epoch)) return [409, { error: "This request changed since you looked at it.", code: "policy_conflict" }];
      it.version++, it.state = a[1] === "requests" ? { approve: "yes", reject: "no", revoke: "taken_back" }[a[3] as "approve"] : `${a[3]}ed`.replace("approveed", "approved");
      return [200, { request: { id: it.id, state: it.state, version: it.version } }];
    }
    const n = /^\/me\/access\/note-asks\/([^/]+)\/(approve|reject)$/.exec(path);
    if (n) {
      const it = site.noteAsks.find((x) => x.id === n[1]);
      if (!it) return [404, { error: "No such request." }];
      if (it.version !== body.expected_version) return [409, { error: "This request changed since you looked at it.", code: "policy_conflict" }];
      it.version++, it.state = n[2] === "approve" ? "opened" : "kept";
      return [200, { request: { id: it.id, state: it.state, version: it.version } }];
    }
    const g = /^\/me\/access\/groups\/([^/]+)\/(accept|delete)$/.exec(path), r = /^\/me\/cleanup\/([^/]+)(?:\/(confirm|cancel))?$/.exec(path);
    if (g && method === "POST") {
      const it = site.groups.find((x) => x.id === g[1] && !x.deleted_at);
      if (!it) return [404, { error: "No such access group." }];
      if (it.revocation_epoch !== body.expected_epoch) return [409, { error: "The group changed since you opened it.", code: "stale_epoch" }];
      it.revocation_epoch++, g[2] === "accept" ? (it.decided_by = "human") : (it.deleted_at = "now");
      return [200, { group: it }];
    }
    const it = r && site.requests.find((x) => x.id === r[1]);
    if (!it) return [404, { error: "No such request." }];
    if (!r[2]) return [200, it];
    if (it.state !== "pending_confirmation" || (r[2] === "confirm" && it.chain_hash !== body.expected_chain_hash)) return [409, { error: "stale_job_state: this changed since you looked." }];
    it.state = r[2] === "cancel" ? "canceled" : it.kind === "forget" ? "confirmed" : "running";
    return [200, { id: it.id, state: it.state }];
  };
  const web = (async (url: string | URL, init: RequestInit = {}) => {
    const at = new URL(url), method = init.method ?? "GET", body = init.body ? JSON.parse(String(init.body)) : null, auth = new Headers(init.headers).get("authorization") ?? "";
    calls.push({ method, path: at.origin + at.pathname, body, auth });
    const [status, said] = await (async () => {
      const own = site.next?.(method, at.pathname);
      if (own === "lost") throw new TypeError("fetch failed");
      return own ?? route(method, at.pathname, body, auth);
    })();
    return new Response(JSON.stringify(said), { status });
  }) as typeof fetch;
  return Object.assign(site, { web, owner: connectOwner(web), sent: (path: string) => calls.filter((c) => c.path === `https://heyclyde.me${path}`) });
}
