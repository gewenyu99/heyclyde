// The Approvals view beside the wall: notes agents ask to read, access groups, and what agents asked to forget or erase, answered right here. The worker
// holds the person's sign-in (core/owner.ts). This page never sees it.
import type { AccessAnswer, ApprovalsData, PendingAsk, PendingGroup, PendingJoin, PendingNote, PendingRequest } from "../core/views.ts";
import { visible } from "../core/sheet.ts";
import { ask, clock, day, h } from "./dom.ts";

/** Opening every request reads the archive, which takes a while with many of them. */
const READ_MS = 90_000, SEND_MS = 60_000;
type News = { lead: string; rest: string; at: number; error: string; waiting: number };

const when = (at: string) => (at ? `${day(at)}, ${clock(at)}` : "");
const count = (d: ApprovalsData | null) => (d ? d.asks.length + d.joins.length + d.notes.length + d.groups.length + d.requests.length + d.more : 0);
/** Letters that don't show could make a name or a word look like another. */
const said = (s: string) => visible(s);

export function approvalsView(root: HTMLElement, active: () => boolean, news: (n: News) => void, tell: (text?: string) => void) {
  let data: ApprovalsData | null = null, at = 0, error = "", reads = 0, busy = "", sure = "", other = false, note = "";
  let email = "", words = "";
  const chosen = new Map<string, string>();

  async function refresh() {
    // An answer on its way ends with a read of its own.
    if (busy) return;
    const mine = ++reads, began = Date.now();
    try {
      const value = await ask<ApprovalsData>("approvals.read", {}, READ_MS);
      if (mine !== reads) return;
      const same = data && !error && JSON.stringify(value) === JSON.stringify(data);
      data = value, at = began, error = "";
      // Nothing new leaves the page as it is, with what the person is typing or about to press.
      if (same) return say();
    } catch (e) {
      if (mine !== reads) return;
      error = (e as Error).message;
    }
    draw();
  }
  async function act(key: string, name: string, input: object, done: (value: any) => void) {
    if (busy) return;
    busy = key, reads++, note = "", tell(), draw();
    try {
      done(await ask(name, input, SEND_MS));
    } catch (e) {
      tell((e as Error).message);
    }
    busy = "";
    draw();
    await refresh();
  }
  const answer = (id: string, version: string, yes: boolean, twice = false, group?: string) => act(id, "approvals.answer", { id, version, yes, sure: twice, ...(group ? { group } : {}) }, ({ ok, said }: { ok: boolean; said: string }) => {
    sure = "";
    if (ok) note = said;
    else tell(said);
  });

  // ---------------------------------------------------------------- signing in
  function signIn(d: ApprovalsData) {
    const sent = d.sent && !other, off = Boolean(busy);
    const field = (props: object, value: string, keep: (v: string) => void) => {
      const input = h("input", { ...props, disabled: off }) as HTMLInputElement;
      input.value = value, input.oninput = () => keep(input.value);
      return input;
    };
    const mail = field({ type: "email", id: "yes-email", autocomplete: "email", placeholder: "you@example.com", "data-keep": "email" }, email, (v) => (email = v));
    const link = field({ type: "text", id: "yes-link", autocomplete: "off", spellcheck: "false", placeholder: "Paste the link here", "data-keep": "link" }, words, (v) => (words = v));
    return h("section", { class: "yes-in" },
      h("h2", null, sent ? "Paste the link from your email" : "Sign in to answer here"),
      h("p", null, sent ? `Clyde sent it to ${d.sent}. In the email, copy the link behind "Approve and connect" and paste it here: right-click it on a computer, or touch and hold it on a phone. Don't open it, since it works once.`
        : "Only you can approve these, so your agents' own access to Clyde can't do it. Clyde emails you a link to paste here. On a phone it's quicker to sign in at heyclyde.me/access, which has the same buttons."),
      sent
        ? h("form", { class: "field", onsubmit: (e: Event) => (e.preventDefault(), words.trim() ? void act("in", "approvals.enter", { words }, () => (words = "", email = "")) : link.focus()) },
          h("label", { for: "yes-link" }, "Sign-in link"), link, h("button", { class: "lift", disabled: off }, off ? "Signing in" : "Sign in"))
        : h("form", { class: "field", onsubmit: (e: Event) => (e.preventDefault(), email.trim() ? void act("in", "approvals.send", { email }, () => (other = false)) : mail.focus()) },
          h("label", { for: "yes-email" }, "Your Clyde email"), mail, h("button", { class: "lift", disabled: off }, off ? "Sending" : "Email me a link")),
      sent ? h("p", { class: "do" }, h("button", { onclick: () => (other = true, email = d.sent, draw()) }, "Send a new email")) : null,
      h("p", { class: "yes-hint" }, "The sign-in stays in Orca's memory and is never saved, so you sign in again after Orca restarts."));
  }

  // ---------------------------------------------------------------- what waits
  const fact = (label: string, ...what: (Node | string)[]) => h("div", { class: "yes-fact" }, h("strong", null, label), h("div", null, ...what));
  const pill = (text: string, more = "") => h("span", { class: "yes-pill" }, said(text), more ? h("small", null, said(more)) : null);
  const press = (text: string, name: string, go: () => void, look = "") => h("button", { class: look, disabled: Boolean(busy), "aria-label": name, onclick: go }, text);
  /** Something that can't be taken back asks once more, in place. The key holds the version, so a change takes the question away. */
  function twice(key: string, text: string, name: string, question: string, yes: string, go: () => void) {
    if (sure !== key) return press(text, name, () => (sure = key, draw(), root.querySelector<HTMLElement>("[data-sure] .yes-back")?.focus()), "yes-danger");
    return h("div", { class: "yes-sure", role: "group", "aria-label": question, "data-sure": key }, h("span", null, question),
      press(yes, yes, go, "yes-danger is-sure"), press("Go back", "Go back", () => (sure = "", draw()), "yes-back"));
  }
  const top = (title: string, stamp: string, tone: string) => h("div", { class: "yes-top" }, h("h2", null, title), h("i", { class: `stamp ${tone}`, style: "font-style:normal" }, stamp));

  const notesEl = (titles: string[]) => h("ul", { class: "yes-notes" }, ...titles.map((t) => h("li", null, said(t))));
  function askEl(a: PendingAsk) {
    const one = a.notes.length === 1, name = said(a.agent);
    return h("article", { class: "yes-card", "data-ask": a.id },
      top(`${name} asks to read ${one ? "a locked note" : `${a.notes.length} locked notes`}`, "WAITS FOR YOU", ""),
      a.notes.length ? notesEl(a.notes) : h("p", null, "What it asked for is gone."),
      a.why ? fact("Why", said(a.why)) : null,
      h("p", { class: "yes-scope" }, `Lets agents on ${said(a.place)} read this. ${name} asked.`),
      a.canApprove ? null : h("p", { class: "yes-warn is-bad" }, `${said(a.place)} isn't connected, or you blocked it, so there's nobody to open this to.`),
      busy === a.id ? h("p", { class: "yes-hint" }, "Sending your answer.") : h("div", { class: "yes-do" },
        a.canApprove ? press("Yes", `Yes: ${name}`, () => void answer(a.id, a.version, true), "yes-go") : null, press("No", `No: ${name}`, () => void answer(a.id, a.version, false)), h("span", { class: "yes-hint" }, `Asked ${when(a.at)}`)));
  }
  function joinEl(j: PendingJoin) {
    const group = said(j.group);
    return h("article", { class: "yes-card", "data-join": j.id },
      top(`Add to ${group}`, "WAITS FOR YOU", ""),
      fact("Would add", ...j.members.map((m) => pill(m.text, m.note))),
      j.why ? fact("Why", said(j.why)) : null,
      h("p", { class: "yes-scope" }, `Lets every agent on what is added read the notes saved to ${group}. ${said(j.agent)} on ${said(j.place)} asked.`),
      j.canApprove ? null : h("p", { class: "yes-warn is-bad" }, "One of these isn't connected, or you blocked it, so this can't be approved as it is."),
      busy === j.id ? h("p", { class: "yes-hint" }, "Sending your answer.") : h("div", { class: "yes-do" },
        j.canApprove ? press("Approve", `Approve: add to ${group}`, () => void answer(j.id, j.version, true), "yes-go") : null, press("Reject", `Reject: add to ${group}`, () => void answer(j.id, j.version, false)), h("span", { class: "yes-hint" }, `Asked ${when(j.at)}`)));
  }

  function noteEl(n: PendingNote) {
    const title = said(n.title), id = `yes-who-${n.id}`, pick = h("select", { id, disabled: Boolean(busy), onchange: () => chosen.set(n.id, pick.value) },
      h("option", { value: "" }, "Choose a group"), ...n.groups.map((g) => h("option", { value: g }, said(g)))) as HTMLSelectElement;
    pick.value = n.groups.includes(chosen.get(n.id) ?? "") ? chosen.get(n.id)! : "";
    return h("article", { class: "yes-card", "data-note": n.id },
      top(`Who should read this ${n.quest ? "quest" : "note"}?`, "WAITS FOR YOU", ""),
      notesEl([n.title]), fact("Topic", said(n.about)),
      h("p", { class: "yes-scope" }, `Only the agent that wrote it reads it now. Pick a group, and later ${said(n.about)} notes go there too.`),
      n.groups.length ? h("div", { class: "field" }, h("label", { for: id }, "Access group"), pick) : h("p", { class: "yes-hint" }, "There is no approved group yet. The agent can ask for one."),
      busy === n.id ? h("p", { class: "yes-hint" }, "Sending your answer.") : h("div", { class: "yes-do" },
        n.groups.length ? press("Let the group read it", `Let the group read: ${title}`, () => pick.value ? void answer(n.id, n.version, true, false, pick.value) : pick.focus(), "yes-go") : null,
        press("Open to all agents", `Open to all agents: ${title}`, () => void answer(n.id, n.version, true, false, "*")), press("Keep it locked", `Keep locked: ${title}`, () => void answer(n.id, n.version, false)),
        h("span", { class: "yes-hint" }, `${said(n.agent)} on ${said(n.place)} asked, ${when(n.at)}`)));
  }

  /** Everything the person answered about locked notes. What is open now comes first, each with one press to close it. */
  function logEl(l: AccessAnswer) {
    const name = said(l.agent), what = l.state === "yes" ? `Open to agents on ${said(l.place)}` : l.state === "no" ? `You said no to ${said(l.place)}` : l.state === "taken_back" ? `Taken back from ${said(l.place)}`
      : `Title shown in chat · ${l.state === "waiting" ? "Waiting" : "Never answered"}. The note stayed locked to ${said(l.place)}`;
    const how = l.inChat ? ", answered in a chat" : l.titleShown && (l.state === "yes" || l.state === "no" || l.state === "taken_back") ? ", title shown in chat" : "";
    return h("li", { "data-log": l.id, class: `yes-row is-${l.state}` },
      h("div", null, h("strong", null, l.notes.map(said).join(", ") || "A note that is gone"), h("span", { class: "yes-hint" }, `${what}. ${name} asked${how}, ${when(l.at)}.`)),
      busy === l.id ? h("span", { class: "yes-hint" }, "Sending.") : h("div", { class: "yes-do" },
        l.state === "yes" ? press("Take back", `Take back: ${l.notes.map(said).join(", ")}`, () => void answer(l.id, l.version, false)) : l.canApprove ? press("Open it after all", `Open after all: ${l.notes.map(said).join(", ")}`, () => void answer(l.id, l.version, true)) : null));
  }
  function chatEl(on: boolean) {
    const version = `chat:${on}`;
    return h("section", { class: "yes-chat", "aria-label": "Yes in the chat" }, h("h2", null, "Yes in the chat", h("i", { class: `stamp ${on ? "ok" : ""}`, style: "font-style:normal" }, on ? "ON" : "OFF")),
      h("p", null, on ? "An agent whose search matches a locked note hears that something is locked. When one of your bots asks for a single one, Orca asks you right in its chat, on your phone too. A Yes there opens that note at once."
        : "Off, your agents hear nothing about locked notes. Turned on, an agent whose search matches one hears that something is locked, and one of your bots can ask you for it right in its chat, on your phone too."),
      on ? null : h("p", { class: "yes-warn" }, h("strong", null, "A Yes in a chat isn't proof that it was you."), " It comes in on this computer's own connection to Clyde, which your agents use too."),
      h("p", { class: "yes-hint" }, `${on ? "A Yes in a chat isn't proof that it was you. It comes in on this computer's own connection, which your agents use too. " : ""}An answer on this tab is proof, because you signed in. Each title shown to a chat and each Yes there is listed above, with a notice, and one press takes a Yes back. A Yes in a chat never opens private or confidential notes, notes an agent keeps to itself, notes from restricted quests, or notes of review groups, which Clyde tells by their name or topics (like reviews, graders or red-team). It never changes a group.`),
      busy === "in-chat-yes" ? h("p", { class: "yes-hint" }, "Saving.") : h("div", { class: "yes-do" }, on ? press("Turn off", "Turn off yes in the chat", () => void answer("in-chat-yes", version, false))
        : press("Turn on", "Turn on yes in the chat", () => void answer("in-chat-yes", version, true), "yes-go")));
  }

  function groupEl(g: PendingGroup) {
    const name = said(g.name), going = busy === g.id;
    return h("article", { class: "yes-card", "data-group": g.id },
      top(name, "WAITS FOR YOU", ""),
      h("p", { class: "yes-warn" }, h("strong", null, "Paused until you approve."), " Its agents can't read these notes yet."),
      fact("Notes", g.about.length ? `About ${g.about.map(said).join(", ")}` : "Anything your agents save to this group"),
      g.members.length || !g.dropped ? fact("Members", ...(g.members.length ? g.members.map((m) => pill(m.text, m.note)) : ["No one yet"])) : null,
      g.hidden ? h("p", { class: "yes-warn is-bad" }, h("strong", null, `${g.hidden} more ${g.hidden === 1 ? "member isn't" : "members aren't"} shown.`), " You can't approve a group here without seeing everyone in it.") : null,
      g.dropped ? h("p", { class: "yes-hint" }, `These no longer work: ${said(g.dropped)}. Have your agent ask for the group again with computers or apps as its members.`) : null,
      g.opens.length ? fact("Opens now", notesEl(g.opens)) : null,
      g.why ? fact("Why", said(g.why)) : null,
      fact("Asked by", `${said(g.by)}, ${when(g.at)}`),
      going ? h("p", { class: "yes-hint" }, "Sending your answer.") : h("div", { class: "yes-do" },
        g.canApprove ? press("Approve group", `Approve group ${name}`, () => void answer(g.id, g.version, true), "yes-go") : null,
        twice(`${g.id} ${g.version}`, "Reject", `Reject group ${name}`, `Reject ${name}? Notes saved to it stay locked, and this can't be undone.`, "Reject it", () => void answer(g.id, g.version, false, true))));
  }

  function requestEl(r: PendingRequest) {
    const them = r.count === 1 ? "it" : "them", going = busy === r.id, does = r.mode === "forget" ? `Your agents stop seeing ${r.count === 1 ? "this note" : "these notes"}. You can bring ${them} back later.`
      : r.mode === "words" ? "These words are replaced with [redacted] in every copy Clyde keeps."
      : `${r.count === 1 ? "This note is" : "These notes are"} deleted from Clyde with ${r.count === 1 ? "its" : "their"} files, and what quotes ${them} is cleaned up.`;
    const reject = press("Reject", `Reject: ${r.title}`, () => void answer(r.id, r.version, false));
    return h("article", { class: `yes-card${r.permanent ? " is-permanent" : ""}`, "data-request": r.id },
      top(r.title, r.permanent ? "PERMANENT" : "CAN BE UNDONE", r.permanent ? "bad" : "ok"),
      h("p", { class: "yes-hint" }, `Asked for by ${said(r.by)}, ${when(r.at)}${r.why ? `. Reason: ${said(r.why)}` : ""}. Ends by itself ${when(r.until)}.`),
      ...(r.failed ? [h("p", { class: "yes-warn is-bad" }, said(r.failed))] : [
        h("p", null, does),
        r.words.length ? fact("Words", ...r.words.map((w) => pill(w))) : null,
        r.notes.length ? h("ul", { class: "yes-notes" }, ...r.notes.map((n) => h("li", null, said(n.title), n.private || n.archived ? h("small", null, [n.private ? "private" : "", n.archived ? "archived" : ""].filter(Boolean).join(", ")) : null)),
          r.count > r.notes.length ? h("li", null, `and ${r.count - r.notes.length} more`) : null) : null,
        r.changes.length ? fact("Also changes", r.changes.join(" · ")) : null,
        r.warnings.length ? h("details", null, h("summary", null, `${r.warnings.length} ${r.warnings.length === 1 ? "thing" : "things"} to know`), h("ul", { class: "yes-notes" }, ...r.warnings.map((w) => h("li", null, said(w))))) : null,
        r.permanent ? h("p", { class: "yes-warn is-bad" }, h("strong", null, "Permanent."), " Nobody can bring this back, and neither can a backup restored into Clyde.") : null,
      ]),
      going ? h("p", { class: "yes-hint" }, "Sending your answer.") : h("div", { class: "yes-do" },
        r.failed ? null : r.permanent ? twice(`${r.id} ${r.version}`, r.title, `Confirm: ${r.title}`, "This can't be undone.", "Confirm permanent erase", () => void answer(r.id, r.version, true, true))
          : press(r.title, `Confirm: ${r.title}`, () => void answer(r.id, r.version, true), "yes-go"),
        reject));
  }

  function say() {
    const n = count(data), base = { at, error, waiting: n };
    if (!data) return news({ ...base, lead: error ? "I can't read what waits on you." : "Reading what waits on you.", rest: error });
    if (!data.email) return news({ ...base, lead: "Approve things right here.", rest: "Notes your agents ask to read, access groups, and what they ask to forget or erase." });
    news({ ...base, lead: n ? `${n} ${n === 1 ? "thing waits" : "things wait"} on you.` : "Nothing waits on you.", rest: `Signed in as ${data.email}.` });
  }
  function draw() {
    say();
    if (!active()) return;
    const focus = document.activeElement instanceof HTMLInputElement ? document.activeElement : null, keep = focus && root.contains(focus) ? { name: focus.dataset.keep, from: focus.selectionStart } : null;
    const d = data;
    if (!d) return root.replaceChildren(h("p", { class: "bot-empty" }, error ? `What waits on you couldn't be read. ${error}` : "Reading what waits on you…"));
    if (!d.email) root.replaceChildren(signIn(d));
    else root.replaceChildren(
      h("div", { class: "yes-status", role: "status" }, note ? h("p", { class: "yes-done" }, note) : ""),
      count(d) ? h("div", { class: "yes-grid" }, ...d.asks.map(askEl), ...d.joins.map(joinEl), ...d.groups.map(groupEl), ...d.notes.map(noteEl), ...d.requests.map(requestEl)) : h("p", { class: "bot-empty" }, "When an agent asks to read a locked note, or to forget or erase notes, you decide it here."),
      d.more ? h("p", { class: "yes-hint" }, `${d.more} more wait. They show up as you answer these.`) : "",
      d.log.length ? h("section", { class: "yes-log", "aria-label": "Opened access" }, h("h2", null, "Opened access"), h("ul", null, ...d.log.map(logEl))) : "",
      d.chat === null ? "" : chatEl(d.chat),
      h("p", { class: "yes-out" }, h("button", { class: "link", disabled: Boolean(busy), onclick: () => void act("out", "approvals.out", {}, () => (data = null, sure = "", note = "")) }, "Sign out")));
    if (keep?.name) root.querySelector<HTMLInputElement>(`[data-keep="${keep.name}"]`)?.focus({ preventScroll: true });
  }
  return { draw, refresh };
}
