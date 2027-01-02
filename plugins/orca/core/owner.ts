// What only the person may decide, inside Orca: notes agents ask to read, access groups, and what agents asked to forget or erase. It calls the same
// owner-only routes heyclyde.me does (/me/access, /me/cleanup), signed in as the person.
//
// This computer's own token is never used here, and the server refuses it there. The person signs in with a link from their email instead.
// That session lives in this worker's memory and nowhere else, so it ends with Orca, and the person signs in again. Only the page's own
// requests get here, and worker.ts turns approvals off in a plugin loaded from a development folder.
//
// An answer has to name something the page was shown, in the version it was shown, and the server compares that version again before it
// changes anything. What can't be undone also needs the second press.
import { agentNames } from "./names.ts";
import type { AccessAnswer, ApprovalsData, PendingAsk, PendingGroup, PendingJoin, PendingNote, PendingRequest } from "./views.ts";

/** Fixed, and never read from a setting. */
const SITE = "https://heyclyde.me";
const LINK_HOSTS = new Set(["heyclyde.me", "memory.heyclyde.me"]);
const LINK_TYPES = new Set(["magiclink", "signup", "email"]);
const WAIT_MS = 20_000;
/** How many requests are opened at once, and how many are listed. */
const AT_ONCE = 3, LISTED = 20, NOTES = 30;
/** As many members as Clyde lets a group have (core/access.ts), so all of them show. */
const MEMBERS = 50;
/** The longest words Clyde takes in a request to erase (cleanup.ts), so they show whole. */
const WORDS = 500;

type Row = Record<string, any>;
type Session = { access: string; refresh: string; until: number; email: string };
export type OwnerAnswer = { id: string; version: string; yes: boolean; /** The second press, for what can't be undone. */ sure?: boolean; group?: string };
export const EVERYONE = "*";
export type Owner = {
  send: (email: unknown) => Promise<void>; enter: (words: unknown) => Promise<void>; out: () => Promise<void>;
  read: () => Promise<ApprovalsData>; answer: (a: OwnerAnswer) => Promise<{ ok: boolean; said: string }>;
};

/** An answer the server gave that isn't a yes. */
class Said extends Error {
  status: number;
  /** The server's own words say what is wrong, and not only that something moved. */
  plain: boolean;
  constructor(status: number, message: string, code?: unknown) {
    super(message);
    this.status = status;
    this.plain = status === 410 || code === "not_connected";
  }
}
/** No answer came, or one that says nothing of what happened. */
class Lost extends Error {}
const SIGN_IN = "Your sign-in ended. Sign in again.";
/** The switch for answering in the chat, as one more thing the page was shown. */
export const CHAT = "in-chat-yes";
const NOTHING: Omit<ApprovalsData, "email" | "sent"> = { groups: [], requests: [], more: 0, asks: [], joins: [], notes: [], log: [], chat: null };
type Kind = "note" | "group" | "join" | "ask" | "log" | "chat" | "forget" | "redact";
type Shown = Map<string, { version: string; kind: Kind; name: string; can: boolean; /** Whose agents a yes let in. */ place?: string; /** The group as it was shown, for one to join. */ epoch?: number; /** A yes that is open, in the log. */ open?: boolean; groups?: string[] }>;

/** The one-time words in a sign-in link, or null when it's none of Clyde's. */
export function linkOf(words: string): { type: string; token_hash: string } | null {
  const text = words.replace(/\s+/g, "").replaceAll("&amp;", "&");
  let url = URL.canParse(text) ? new URL(text) : null;
  // Gmail wraps a link it copies.
  if (url && /^(www\.)?google\.com$/.test(url.hostname) && url.pathname === "/url") {
    const inner = url.searchParams.get("q") ?? url.searchParams.get("url") ?? "";
    url = URL.canParse(inner) ? new URL(inner) : null;
  }
  if (!url || url.protocol !== "https:" || !LINK_HOSTS.has(url.hostname) || url.pathname !== "/auth/v1/verify") return null;
  const token_hash = url.searchParams.get("token") ?? url.searchParams.get("token_hash") ?? "", type = url.searchParams.get("type") ?? "";
  return LINK_TYPES.has(type) && /^[A-Za-z0-9_-]{6,200}$/.test(token_hash) ? { type, token_hash } : null;
}

const many = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const text = (v: unknown, max = 400) => String(v ?? "").slice(0, max);

export function connectOwner(web: typeof fetch = fetch): Owner {
  let session: Session | null = null, sentTo = "", refreshing: Promise<void> | null = null;
  /** What the page was shown last: the only things an answer can be about. */
  let shown: Shown = new Map();

  async function call(path: string, init: { method?: string; body?: unknown; as?: string } = {}): Promise<Row> {
    let response: Response, body: Row;
    try {
      response = await web(SITE + path, {
        method: init.method ?? "GET", redirect: "error", signal: AbortSignal.timeout(WAIT_MS),
        headers: { ...(init.as ? { authorization: `Bearer ${init.as}` } : {}), ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      body = await response.json().catch(() => null) as Row;
    } catch {
      throw new Lost("heyclyde.me didn't answer. Try again in a minute.");
    }
    if (!response.ok) {
      const said = body?.error_description ?? body?.msg ?? body?.error;
      if (response.status >= 500) throw new Lost(typeof said === "string" ? said : "heyclyde.me didn't answer. Try again in a minute.");
      throw new Said(response.status, typeof said === "string" ? said : `heyclyde.me answered with HTTP ${response.status}.`, body?.code);
    }
    if (!body || typeof body !== "object") throw new Lost("heyclyde.me's answer couldn't be read.");
    return body;
  }
  const take = (d: Row, email = ""): Session => {
    if (typeof d.access_token !== "string" || typeof d.refresh_token !== "string") throw new Error("That sign-in didn't work. Ask for a new email.");
    return { access: d.access_token, refresh: d.refresh_token, until: Date.now() + (Number(d.expires_in) || 3600) * 1000, email: text(d.user?.email ?? email, 254) };
  };
  const end = () => (session = null, shown = new Map());
  /** A new access token. One at a time, since the refresh token works once. */
  function refresh(): Promise<void> {
    const mine = session;
    if (!mine) throw new Error(SIGN_IN);
    return refreshing ??= call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: mine.refresh } })
      // Signed out meanwhile, or as someone else: this answer is nobody's now.
      .then((d) => void (session === mine && (session = take(d, mine.email))), (e) => {
        if (!(e instanceof Said)) throw e;
        if (session === mine) end();
        throw new Error(SIGN_IN);
      }).finally(() => void (refreshing = null));
  }
  /** One request as the person. A token the server no longer takes was refused before anything was done, so that request goes once more. */
  async function mine(path: string, body?: unknown): Promise<Row> {
    if (session && session.until - Date.now() < 30_000) await refresh();
    const go = () => {
      if (!session) throw new Error(SIGN_IN);
      return call(path, { as: session.access, ...(body === undefined ? {} : { method: "POST", body }) });
    };
    try {
      return await go();
    } catch (e) {
      if (!(e instanceof Said) || e.status !== 401) throw e;
      await refresh();
      return await go();
    }
  }

  async function read(): Promise<ApprovalsData> {
    if (!session) return { email: null, sent: sentTo, ...NOTHING };
    const who = session;
    const [access, { principals = [] }, { requests = [] }] = await Promise.all([mine("/me/access/groups"), mine("/me/access/principals"), mine("/me/cleanup")]) as [Row, { principals?: Row[] }, { requests?: Row[] }];
    // A server from before agents could ask leaves the last four out.
    const groups = (access.groups ?? []) as Row[], asked_ = (access.access_requests ?? []) as Row[], joined = (access.join_requests ?? []) as Row[], noted = (access.note_asks ?? []) as Row[], answered = (access.access_log ?? []) as Row[];
    const now: Shown = new Map();
    const place = (principal: string) => {
      const p = principals.find((x) => x.principal === principal);
      return p ? nameOf(p) : principal.startsWith("oauth:") ? "an app that isn't connected" : principal;
    };
    /** An app chooses its own name, so one that shares it with another connected app has the start of its id beside it. */
    const nameOf = (p: Row) => p.kind !== "app" ? String(p.name) : p.name === String(p.principal).slice(6) ? "an app with no name"
      : principals.some((x) => x !== p && !x.revoked && x.name === p.name) ? `${p.name} (${String(p.principal).slice(6, 14)})` : String(p.name);
    const member = (selector: string) => {
      const i = selector.indexOf(":"), kind = selector.slice(0, i), value = selector.slice(i + 1);
      if (kind === "role") {
        const n = principals.filter((p) => !p.revoked && (p.role_tags ?? []).includes(value)).length;
        return { text: `Everything tagged ${value}`, note: n ? `${n} now` : "nothing has this tag" };
      }
      const p = principals.find((x) => kind === "device" ? String(x.device_id) === value : x.principal === value);
      return {
        text: p ? nameOf(p) + (kind === "device" ? ", until it reconnects" : "") : kind === "device" ? "A computer" : place(value),
        note: !p || p.revoked ? "not connected" : p.quarantined_at ? "blocked" : agentNames(p.agents).text(3) || (p.kind === "app" ? "app" : "computer"),
      };
    };
    const asker = (by: unknown) => {
      const s = String(by || "someone"), i = s.lastIndexOf("|");
      return s === "owner" ? "you" : agentNames([s.slice(i + 1)]).text() + (i > 0 ? ` on ${place(s.slice(0, i))}` : "");
    };

    const agentOf = (r: Row) => text(agentNames([r.agent || "someone"]).text()).replace(/^./, (c) => c.toUpperCase());
    const asked = groups.filter((g) => g.decided_by !== "human" && !g.deleted_at), waitingGroups: PendingGroup[] = asked.slice(0, LISTED).map((g) => {
      const members = (g.members ?? []) as string[], works = (m: string) => /^(principal|device|role):/.test(m), old = members.filter((m) => !works(m));
      const version = `epoch:${Number(g.revocation_epoch)}`, all = members.filter(works), hidden = Math.max(0, all.length - MEMBERS), can = all.length > 0 && !old.length && !hidden;
      now.set(String(g.id), { version, kind: "group", name: text(g.name), can });
      return {
        id: String(g.id), version, name: text(g.name), about: ((g.topic_tags ?? []) as string[]).map((t) => text(t, 80)), why: text(g.reason, 600), at: text(g.created_at, 40),
        by: text(agentNames([g.created_by || "someone"]).text() + (g.created_principal ? ` on ${place(String(g.created_principal))}` : "")),
        members: all.slice(0, MEMBERS).map((m) => { const d = member(m); return { text: text(d.text), note: text(d.note) }; }),
        dropped: text(agentNames(old.map((m) => m.replace(/^agent:/, ""))).text(8)), hidden, canApprove: can,
        opens: noted.filter((n) => n.group_id === g.id && !n.group_confirmed).map((n) => text(n.title || "A note that is gone", 200)),
      };
    });
    const confirmed = groups.filter((g) => g.decided_by === "human" && !g.deleted_at).map((g) => text(g.name)), loose = noted.filter((n) => !n.group_id || n.group_confirmed);
    const notes: PendingNote[] = loose.slice(0, LISTED).map((n) => {
      const version = `version:${Number(n.version)}`, title = text(n.title || "A note that is gone", 200);
      now.set(String(n.id), { version, kind: "note", name: title, can: true, groups: confirmed });
      return { id: String(n.id), version, quest: n.kind === "quest", title, about: text(n.audience, 80), agent: agentOf(n), place: text(place(String(n.principal))), at: text(n.created_at, 40), groups: confirmed };
    });

    const titles = (r: Row) => ((r.notes ?? []) as Row[]).map((n) => text(n.title || "A note that is gone", 200));
    const asks: PendingAsk[] = asked_.slice(0, LISTED).map((r) => {
      const version = `version:${Number(r.version)}`, agent = agentOf(r), can = r.connected === true && titles(r).length > 0;
      now.set(String(r.id), { version, kind: "ask", name: agent, can });
      return { id: String(r.id), version, agent, place: text(place(String(r.principal))), why: text(r.reason, 600), at: text(r.created_at, 40), notes: titles(r), canApprove: can };
    });
    const joins: PendingJoin[] = joined.slice(0, LISTED).map((r) => {
      const members = (r.members ?? []) as Row[], can = members.length > 0 && members.every((m) => m.already_in || m.connected), version = `version:${Number(r.version)}:epoch:${Number(r.group_epoch)}`;
      now.set(String(r.id), { version, kind: "join", name: text(r.group), can, epoch: Number(r.group_epoch) });
      return {
        id: String(r.id), version, group: text(r.group), agent: agentOf(r), place: text(place(String(r.principal))), why: text(r.reason, 600), at: text(r.created_at, 40), canApprove: can,
        members: members.map((m) => { const d = member(String(m.selector)); return { text: text(d.text), note: m.already_in ? "already in" : m.connected ? text(d.note) : "not connected" }; }),
      };
    });
    const log: AccessAnswer[] = answered.map((r) => {
      const version = `version:${Number(r.version)}`, state = String(r.state) as AccessAnswer["state"], can = state === "no" && r.connected === true && titles(r).length > 0;
      if (state === "yes" || state === "no") now.set(String(r.id), { version, kind: "log", name: agentOf(r), can, open: state === "yes", place: text(place(String(r.principal))) });
      return { id: String(r.id), version, state, agent: agentOf(r), place: text(place(String(r.principal))), notes: titles(r), at: text(r.updated_at ?? r.decided_at, 40), inChat: r.in_chat === true, titleShown: Boolean(r.title_shown_at), canApprove: can };
    });
    const chat = typeof access.in_chat_yes === "boolean" ? access.in_chat_yes : null;
    if (chat !== null) now.set(CHAT, { version: `chat:${chat}`, kind: "chat", name: "", can: true });

    const open = requests.filter((r) => r.state === "pending_confirmation"), listed = open.slice(0, LISTED), views = new Map<string, Row>();
    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      while (next < listed.length) {
        const { id } = listed[next++];
        try {
          views.set(id, await mine(`/me/cleanup/${encodeURIComponent(id)}`));
        } catch (e) {
          // One that can't be opened can still be rejected. A sign-in that ended is about all of them.
          if (!session) throw e;
          views.set(id, { failed: (e as Error).message });
        }
      }
    }));
    const waitingRequests: PendingRequest[] = [];
    for (const r of listed) {
      const v = views.get(r.id)!, forget = r.kind === "forget";
      if (!v.failed && v.state !== "pending_confirmation") continue;
      const c = (v.counts ?? {}) as Row, notes = Number(c.notes ?? r.notes ?? 0), some = many(notes, "note"), words = !forget && r.mode === "spans", stay = ((v.files ?? []) as Row[]).filter((f) => words && !f.can_scrub).length;
      const title = forget ? `Forget ${some}` : words ? `Erase words from ${some}` : `Erase ${some}`, version = v.failed ? "closed" : String(v.chain_hash);
      now.set(String(r.id), { version, kind: forget ? "forget" : "redact", name: title, can: !v.failed });
      waitingRequests.push({
        id: String(r.id), version, title, permanent: !forget, by: text(asker(r.requested_by)), at: text(r.created_at, 40), until: text(r.expires_at, 40), why: text(r.reason_code, 80),
        failed: v.failed ? text(v.failed, 600) : "", mode: forget ? "forget" : words ? "words" : "notes",
        words: words && !v.failed ? ((v.spans ?? []) as string[]).slice(0, NOTES).map((s) => text(s, WORDS)) : [],
        notes: ((v.entries ?? []) as Row[]).slice(0, NOTES).map((e) => ({ title: text(e.title || "Archived note"), archived: Boolean(e.archived), private: e.sensitivity === "private" })), count: notes,
        changes: [c.files ? many(c.files, "file") : "", c.messages ? many(c.messages, "message") : "", c.quests ? many(c.quests, "quest") : "", c.quest_files ? many(c.quest_files, "quest file") : ""].filter(Boolean),
        warnings: v.failed ? [] : [
          stay ? `What ${stay === 1 ? "one file says" : `${stay} files say`} can't be searched, so the words stay in ${stay === 1 ? "it" : "them"} if they are there.` : "",
          c.files_not_searched ? `${many(c.files_not_searched, "file")} couldn't be read or searched yet, so quotes of ${c.files_not_searched === 1 ? "it" : "them"} aren't looked for.` : "",
          v.also_changes?.not_all_searched ? "There was too much text to go through, so more messages or quests may change than are counted." : "",
          v.other_notes_with_these_words ? `${many(v.other_notes_with_these_words, "other note")} with these words ${v.other_notes_with_these_words === 1 ? "keeps" : "keep"} them.` : "",
          v.id_slug_contains_span ? "The id of one of these notes has these words. An id never changes, so they stay in it." : "",
          forget ? "" : "Access group names, topic tags, and agents' names and descriptions aren't searched.",
          text(v.quotes, 600),
        ].filter(Boolean),
      });
    }
    // Read as someone who signed out meanwhile.
    if (!session || session.email !== who.email) return { email: null, sent: sentTo, ...NOTHING };
    shown = now;
    return { email: session.email, sent: "", groups: waitingGroups, requests: waitingRequests, more: asked.length + open.length + asked_.length + joined.length + loose.length + Number(access.more_note_asks ?? 0) - notes.length - waitingGroups.length - listed.length - asks.length - joins.length, asks, joins, notes, log, chat };
  }

  return {
    read,
    async send(email) {
      const to = typeof email === "string" ? email.trim() : "";
      if (!/^[^\s@]+@[^\s@]+$/.test(to) || to.length > 254) throw new Error("Write the email address you use for Clyde.");
      const back = `${SITE}/access`;
      await call(`/auth/v1/otp?redirect_to=${encodeURIComponent(back)}`, { method: "POST", body: { email: to, email_redirect_to: back } });
      sentTo = to;
    },
    async enter(words) {
      const said = typeof words === "string" ? words.trim() : "", link = linkOf(said), code = said.replace(/[\s-]/g, "");
      if (!link && !(/^\d{6,10}$/.test(code) && sentTo)) throw new Error("That isn't Clyde's sign-in link. In the email, copy the link's address and paste it here.");
      const d = await call("/auth/v1/verify", { method: "POST", body: link ?? { type: "email", email: sentTo, token: code } }).catch((e) => {
        throw e instanceof Said ? new Error("That link was used already or is too old. Ask for a new email, and copy its link without opening it.") : e;
      });
      end();
      session = take(d, sentTo);
      sentTo = "";
    },
    async out() {
      const was = session;
      end(), sentTo = "";
      if (was) await call("/auth/v1/logout?scope=local", { method: "POST", as: was.access }).catch(() => {});
    },
    async answer({ id, version, yes, sure, group }) {
      const it = shown.get(String(id));
      if (!session) throw new Error(SIGN_IN);
      if (!it || it.version !== version) return { ok: false, said: "This changed since it was drawn. Check it again, then decide." };
      if (it.kind === "log" && yes === it.open) throw new Error(it.open ? "This is open already." : "This isn't open.");
      if (yes && !it.can) throw new Error("This can't be approved as it is.");
      const named = group !== undefined && Boolean(it.groups?.includes(group));
      if (it.kind === "note" && yes && group !== EVERYONE && !named) throw new Error("Choose who may read this first.");
      // Rejecting a group and erasing notes can't be taken back.
      if ((it.kind === "redact" ? yes : it.kind === "group" && !yes) && sure !== true) throw new Error("This can't be undone, so it takes a second press.");
      const at = encodeURIComponent(String(id));
      const reason = "Answered in Orca", expected_version = Number(/^version:(\d+)/.exec(version)?.[1]);
      const [path, body, done] = it.kind === "ask" ? [`/me/access/requests/${at}/${yes ? "approve" : "reject"}`, { expected_version, reason }, yes ? `Opened. ${it.name} can go on, and you can take it back below.` : `Said no to ${it.name}. It won't be asked again for these notes.`]
        : it.kind === "log" ? [`/me/access/requests/${at}/${yes ? "approve" : "revoke"}`, { expected_version, reason }, yes ? "Opened." : "Taken back. The notes are locked again."]
        : it.kind === "note" ? [`/me/access/note-asks/${at}/${yes ? "approve" : "reject"}`, { expected_version, ...(!yes ? {} : group === EVERYONE ? { readers: "open" } : { group }), reason },
          !yes ? "Kept locked. Only the agent that wrote it reads it." : group === EVERYONE ? "Opened to all your agents." : `Opened to ${group}. Later notes on this topic go there too.`]
        // Its own no: the group itself stays as it is.
        : it.kind === "join" ? [`/me/access/join-requests/${at}/${yes ? "approve" : "reject"}`, { expected_version, ...(yes ? { expected_epoch: it.epoch } : {}), reason }, yes ? `Added to ${it.name}.` : `Said no. ${it.name} stays as it is.`]
        : it.kind === "chat" ? ["/me/access/in-chat-yes", { enabled: yes }, yes ? "Chats can ask you now. Every question and every yes there shows up below." : "Turned off. Agents hear nothing about locked notes, and only a signed-in yes counts."]
        : it.kind === "group"
        ? [`/me/access/groups/${at}/${yes ? "accept" : "delete"}`, { expected_epoch: Number(version.slice("epoch:".length)), reason: "Answered in Orca" }, yes ? `Approved ${it.name}. Its members can read its notes now.` : `Rejected ${it.name}.`]
        : yes ? [`/me/cleanup/${at}/confirm`, { expected_chain_hash: version }, it.kind === "forget" ? "Forgotten. Your agents don't see it any more." : "Erased. The notes are done now, and messages, logs and archived copies follow in the background."]
        : [`/me/cleanup/${at}/cancel`, {}, "Rejected. Nothing was changed."];
      // Whatever comes back, this version is spent: the page reads again before the next press.
      shown.delete(String(id));
      try {
        const got = await mine(path, body), still = Number(got.still_open ?? 0);
        if (it.kind === "log" && !yes && still > 0) {
          return { ok: true, said: `Taken back this Yes. Agents on ${it.place} can still read ${Number(got.notes) === 1 ? "it" : still === Number(got.notes) ? "them" : `${still} of these notes`} through another grant or group.` };
        }
        return { ok: true, said: done };
      } catch (e) {
        if (e instanceof Lost) return { ok: false, said: "No clear answer came back, so this may have gone through or not. Check what is here now before you try again." };
        if (!(e instanceof Said)) throw e;
        const why = e.message.replace(/^[a-z]+(_[a-z]+)+: /, "");
        return { ok: false, said: e.plain ? why : e.status === 404 ? "That is gone. This is what is there now."
          : e.status === 409 ? "Nothing was changed, because this was updated after it was drawn. Check it again, then decide." : `Nothing was changed. ${why.charAt(0).toUpperCase()}${why.slice(1)}` };
      }
    },
  };
}
