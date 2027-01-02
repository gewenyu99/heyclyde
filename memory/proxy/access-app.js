// The Access page of the heyclyde.me workspace: who may read restricted notes and quests, decided by the owner alone.
//
// accessClient goes into the page's script by its source (app.js), as socialClient does, so it is self-contained, and the tests
// drive it against the real routes. It holds what was loaded and what the owner is in the middle of, and gives back HTML:
//
//   load()              reads the groups, what agents ask for, the computers and apps, the waiting messages and the latest changes.
//   html()              the page as it stands. Everything in it that came from a person, an agent or an app goes through esc.
//   act(name, d, value) one press. `name` is the control's data-act and `d` its other data- attributes. Returns
//                       { kind, text } to announce, or null. The caller paints html() again after it.
//
// Every change names the version it was decided on. When that one is gone (409) nothing was changed: the page loads the current
// version, says so, and waits. It never sends a change again by itself.

/** ui: { api(path, opts), esc(text), time(timestamp), names }. api throws an Error with status and data on an answer that isn't ok.
 * names is agentNames (agent-names.js). */
export function accessClient(ui) {
  var esc = ui.esc, time = ui.time, names = ui.names;
  var GROUPS = "/me/access/groups", PRINCIPALS = "/me/access/principals";
  var SELECTOR = /^(principal|device|role):/;
  var ROLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
  var groups = [], people = [], messages = [], changes = [];
  /** What agents ask to read or to join, what the owner answered, and whether chats may ask them. A server from before that says nothing of it. */
  var asks = [], joins = [], noted = [], moreNoted = 0, answered = [], chat = null;
  /** The group being edited: { id, version, members, start, dropped, moved }. The one thing waiting for a second press. And the
   * computers and apps whose settings are open, by principal. */
  var edit = null, sure = "", opened = {};

  async function load() {
    var got = await Promise.all([ui.api(GROUPS + "?deleted=1"), ui.api(PRINCIPALS), ui.api("/me/messages/needs-human"), ui.api("/me/access/audit?limit=20")]);
    groups = got[0].groups || [];
    asks = got[0].access_requests || [];
    joins = got[0].join_requests || [];
    noted = got[0].note_asks || [];
    moreNoted = got[0].more_note_asks || 0;
    answered = got[0].access_log || [];
    chat = typeof got[0].in_chat_yes === "boolean" ? got[0].in_chat_yes : null;
    people = got[1].principals || [];
    messages = got[2].messages || [];
    changes = got[3].audit || [];
    // What the owner picked stays, on top of the version they are shown now.
    var g = edit && byId(edit.id);
    if (!g) edit = null;
    else if (g.revocation_epoch !== edit.version) {
      edit.version = g.revocation_epoch;
      edit.moved = true;
    }
  }

  // ---------------------------------------------------------------- names
  var byId = function (id) { return groups.filter(function (g) { return g.id === id && !g.deleted_at; })[0]; };
  var person = function (principal) { return people.filter(function (p) { return p.principal === principal; })[0]; };
  var isOld = function (selector) { return !SELECTOR.test(selector); };
  /** The start of an app's id, or all of it when another app's starts the same. */
  function appId(principal) {
    var id = principal.slice("oauth:".length), short = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id) ? id.slice(0, 8) : id;
    return people.some(function (p) { return p.principal !== principal && p.principal.indexOf("oauth:" + short) === 0; }) ? id : short;
  }
  /** An app chooses its own name, so one that shares it with another has its id beside it. Every app's id is under Edit access. */
  var nameOf = function (p) {
    if (p.kind !== "app") return p.name;
    if (p.name === p.principal.slice("oauth:".length)) return "An app with no name";
    return people.some(function (x) { return x !== p && x.kind === "app" && !x.revoked && x.name === p.name; }) ? p.name + " (" + appId(p.principal) + ")" : p.name;
  };
  /** The computer or app a principal names, in words, known or not. */
  function placeOf(principal) {
    var p = person(String(principal));
    return p ? nameOf(p) : /^oauth:/.test(principal) ? "an app that isn't connected" : String(principal);
  }
  var agentName = function (name) { return names([name]).text(); };
  var and = function (list) { return list.length > 1 ? list.slice(0, -1).join(", ") + " and " + list[list.length - 1] : list[0] || ""; };
  var OLD = { agent: "Agent ", type: "Agents of type ", harness: "Agents using ", prefix: "Agents named like " };
  /** What a selector names, in words, and whether it names nobody now. */
  function describe(selector) {
    var i = selector.indexOf(":"), kind = selector.slice(0, i), value = selector.slice(i + 1), p;
    if (kind === "role") {
      var n = people.filter(function (x) { return !x.revoked && x.role_tags.indexOf(value) >= 0; }).length;
      return { text: "Everything tagged " + value, note: n ? n + " now" : "nothing has this tag", off: !n };
    }
    if (kind === "device" || kind === "principal") {
      p = kind === "device" ? people.filter(function (x) { return String(x.device_id) === value; })[0] : person(value);
      return {
        text: (p ? nameOf(p) : kind === "device" ? "A computer" : placeOf(value)) + (p && kind === "device" ? ", until it reconnects" : ""),
        note: !p || p.revoked ? "not connected" : p.quarantined_at ? "blocked" : p.kind === "app" ? "app" : "computer",
        off: !p || p.revoked || Boolean(p.quarantined_at),
      };
    }
    return { text: OLD[kind] ? OLD[kind] + (kind === "agent" ? agentName(value) : value) : selector, note: "no longer works", off: true, old: true };
  }
  function chip(selector) {
    var d = describe(selector);
    return '<li class="ac-chip' + (d.old ? " ac-chip--old" : d.off ? " ac-chip--off" : "") + '"><span>' + esc(d.text) + "</span><small>" + esc(d.note) + "</small></li>";
  }
  /** The confirmed groups that let a computer or app in. */
  function groupsOf(p) {
    return p.quarantined_at || p.revoked ? [] : groups.filter(function (g) {
      return !g.deleted_at && g.decided_by === "human" && g.members.some(function (m) {
        return p.selectors.indexOf(m) >= 0 || (m.indexOf("role:") === 0 && p.role_tags.indexOf(m.slice(5)) >= 0);
      });
    });
  }

  // ---------------------------------------------------------------- pieces
  /** Small, except for the first choice (primary) of a card. */
  function button(label, act, data, cls, aria) {
    var attrs = Object.keys(data).map(function (k) { return " data-" + k + '="' + esc(data[k]) + '"'; }).join("");
    return '<button type="button" class="cl-btn' + (cls === "primary" ? "" : " cl-btn--sm") + (cls ? " cl-btn--" + cls : "") + '" data-act="' + act + '"' + attrs +
      (aria ? ' aria-label="' + esc(aria) + '"' : "") + ">" + esc(label) + "</button>";
  }
  /** Something that can't be taken back asks once more, in place. */
  function twice(key, label, act, data, question, yes, aria) {
    if (sure !== key) return button(label, "ask", { key: key }, "danger", aria);
    return '<div class="ac-sure" role="group" aria-label="' + esc(question) + '"><span>' + esc(question) + "</span>" +
      button(yes, act, data, "danger") + button("Cancel", "unask", { key: key }) + "</div>";
  }
  function section(id, title, count, hint, body) {
    return '<section class="app-grid" aria-labelledby="' + id + '"><div class="ac-head"><h2 id="' + id + '" class="cl-title-2">' + title + "</h2>" +
      (count ? '<span class="cl-chip cl-chip--carbon">' + count + "</span>" : "") + "</div>" +
      (hint ? '<p class="cl-hint">' + hint + "</p>" : "") + body + "</section>";
  }

  var plainChip = function (text, cls) { return '<li class="ac-chip' + (cls ? " " + cls : "") + '"><span>' + esc(text) + "</span></li>"; };
  /** What is there to read at a glance, and the rest only for someone who asks. `rest` is a list of plain names. */
  function folded(keep, label, chips, rest) {
    var list = '<ul class="ac-chips" aria-label="' + label + '">' + chips.join("") + "</ul>";
    return !rest.length ? list : '<div class="ac-fold">' + list + '<details class="ac-more" data-keep="' + esc(keep) + '"><summary><span class="ac-more__all">Show all</span><span class="ac-more__less">Show less</span></summary>' +
      '<ul class="ac-names">' + rest.map(function (n) { return "<li>" + esc(n) + "</li>"; }).join("") + "</ul></details></div>";
  }
  /** The agents on one computer or app: a few names, and everything else as a count. */
  function agentsOf(p) {
    var on = names(p.agents), max = on.named.length > 4 ? 3 : 4, more = on.named.length - max;
    if (!p.agents.length) return '<p class="cl-hint">No named agents yet.</p>';
    return folded("agents:" + p.principal, "Agents", on.named.slice(0, max).map(function (n) { return plainChip(n); }).concat(
      more > 0 ? [plainChip("+" + more + " more", "ac-chip--count")] : [], on.label ? [plainChip(on.label, "ac-chip--count")] : []), on.named.slice(max).concat(on.auto));
  }
  /** Who is in a group. Every member that lets someone in is a chip of its own up to `max`: this is what the owner approves. */
  function membersOf(g, max) {
    if (!g.members.length) return '<p class="cl-hint">No one yet.</p>';
    var agent = function (m) { return m.replace(/^agent:/, ""); };
    var auto = g.members.filter(function (m) { return isOld(m) && names([agent(m)]).auto.length; });
    var rest = g.members.filter(function (m) { return auto.indexOf(m) < 0; }), more = rest.slice(max);
    return folded("members:" + g.id, "Members", rest.slice(0, max).map(chip).concat(more.length ? [plainChip("+" + more.length + " more", "ac-chip--count")] : [],
      auto.length ? ['<li class="ac-chip ac-chip--old"><span>' + esc(names(auto.map(agent)).label) + "</span><small>no longer " + (auto.length === 1 ? "works" : "work") + "</small></li>"] : []),
      more.map(function (m) { return describe(m).text; }).concat(auto.map(agent)));
  }
  var fact = function (label, body) { return '<div class="ac-fact"><span class="cl-label">' + label + "</span><div>" + body + "</div></div>"; };

  /** Every selector the server would take, by what it names. */
  function choices(taken) {
    var option = function (value, label) { return taken.indexOf(value) >= 0 ? "" : '<option value="' + esc(value) + '">' + esc(label) + "</option>"; };
    var set = function (label, options) { return options ? '<optgroup label="' + label + '">' + options + "</optgroup>" : ""; };
    var here = people.filter(function (p) { return !p.revoked; }), roles = [];
    here.forEach(function (p) { p.role_tags.forEach(function (r) { if (roles.indexOf(r) < 0) roles.push(r); }); });
    var each = function (kind, prefix, label) {
      return here.filter(function (p) { return p.kind === kind; }).map(function (p) {
        return p.selectors.filter(function (x) { return x.indexOf(prefix) === 0; }).map(function (x) { return option(x, label(p)); }).join("");
      }).join("");
    };
    var known = function (p) { return nameOf(p) + (p.agents.length ? ": " + names(p.agents).text(3) : ""); };
    return set("Computers", each("computer", "principal:", known)) + set("Apps", each("app", "principal:", known)) +
      set("Group tags", roles.sort().map(function (r) { return option("role:" + r, "Everything tagged " + r); }).join("")) +
      set("Computers, only until they reconnect", each("computer", "device:", function (p) { return p.name; }));
  }

  function editor(g) {
    var proposed = g.decided_by !== "human", options = choices(edit.members);
    var textOf = function (list) { return and(list.map(function (m) { return describe(m).text; })); };
    return '<div class="ac-edit" role="group" aria-label="' + esc("Who is in " + g.name) + '">' +
      (edit.moved ? '<p class="app-banner app-banner--warn">This group changed while you were editing. It now has: ' + esc(textOf(g.members) || "no one") + ". Your choices are below.</p>" : "") +
      '<span class="cl-label">Who can read its notes</span>' +
      (edit.members.length ? '<ul class="ac-rows">' + edit.members.map(function (m) {
        var d = describe(m);
        return '<li class="ac-row"><span>' + esc(d.text) + ' <small class="cl-hint">' + esc(d.note) + "</small></span>" + button("Remove", "drop", { member: m }, "", "Remove " + d.text) + "</li>";
      }).join("") + "</ul>" : '<p class="cl-hint">No one yet. Add at least one.</p>') +
      (edit.dropped.length ? '<p class="cl-hint">Left out because they no longer work: ' + esc(names(edit.dropped.map(function (m) { return describe(m).text; })).text(8)) + ".</p>" : "") +
      (options ? '<div class="ac-pick"><div class="cl-field"><label for="ac-pick">Add a computer, app or group tag</label>' +
        '<select id="ac-pick" class="cl-select" data-pick="member"><option value="">Choose…</option>' + options + "</select></div>" +
        button("Add", "add", {}) + '</div><p class="cl-hint">Adding a computer or app lets in every agent on it.</p>' : '<p class="cl-hint">Every computer, app and group tag is in it.</p>') +
      '<div class="app-actions"><button type="button" class="cl-btn cl-btn--primary" data-act="save" data-id="' + esc(g.id) + '"' +
        (edit.members.length ? "" : " disabled") + ">" + (proposed ? "Approve group" : "Save members") + "</button>" + button("Cancel", "close", { id: g.id }) + "</div></div>";
  }

  var notesFor = function (g) { return noted.filter(function (r) { return r.group_id === g.id && !r.group_confirmed; }); };
  function group(g) {
    var opens = notesFor(g);
    var old = g.members.filter(isOld), proposed = g.decided_by !== "human", editing = edit && edit.id === g.id;
    var acts = editing ? "" : '<div class="app-actions">' +
      (proposed && !old.length ? button("Approve group", "accept", { id: g.id, version: g.revocation_epoch }, "primary", "Approve group " + g.name) : "") +
      button(old.length ? "Choose members" : "Edit members", "edit", { id: g.id }, proposed && old.length ? "primary" : "", (old.length ? "Choose members of " : "Edit members of ") + g.name) +
      twice("delete:" + g.id, proposed ? "Reject" : "Delete group", "delete", { id: g.id, version: g.revocation_epoch }, proposed ? "Reject " + g.name + "? Notes saved to it stay locked, and this can't be undone." : "Delete " + g.name + " for good? Its members can't read the notes saved to it any more.",
        proposed ? "Reject it" : "Delete for good", (proposed ? "Reject group " : "Delete group ") + g.name) + "</div>";
    return '<article class="cl-card app-grid ac-group' + (proposed ? " ac-group--ask" : "") + '" id="group-' + esc(g.id) + '">' +
      '<div class="ac-head"><h3 class="cl-title-3">' + esc(g.name) + "</h3></div>" +
      (proposed ? '<p class="app-banner app-banner--warn"><strong>Paused until you approve.</strong> Its agents can\'t read these notes yet.</p>' : "") +
      '<div class="ac-facts">' + fact("Notes", "<span>" + esc(g.topic_tags.length ? "About " + and(g.topic_tags) : "Anything your agents save to this group") + "</span>") +
      (opens.length ? fact("Opens now", '<ul class="ac-rows">' + opens.map(function (r) { return '<li class="ac-row"><strong>' + esc(r.title || "A note that is gone") + "</strong></li>"; }).join("") + "</ul>") : "") +
      (editing ? "" : fact("Members", membersOf(g, proposed ? 12 : 6))) +
      (g.reason ? fact("Why", '<p class="ac-why">' + esc(g.reason) + "</p>") : "") +
      fact("Asked by", '<span class="cl-hint">' + esc(agentName(g.created_by || "someone")) + (g.created_principal ? " on " + esc(placeOf(g.created_principal)) : "") + ", " + time(g.created_at) + "</span>") + "</div>" +
      (editing ? editor(g) : "") +
      (old.length && !editing ? '<p class="app-banner app-banner--bad">What is in red names an agent, and groups now let in whole computers and apps instead. Choose members' + (proposed ? " to approve this group." : " to replace it.") + "</p>" : "") +
      acts + "</article>";
  }

  var cap = function (text) { return text.charAt(0).toUpperCase() + text.slice(1); };
  var titlesOf = function (r) { return r.notes.map(function (n) { return n.title || "A note that is gone"; }); };
  var askedLine = function (r) { return fact("Asked by", '<span class="cl-hint">' + esc(agentName(r.agent)) + " on " + esc(placeOf(r.principal)) + ", " + time(r.created_at) + "</span>"); };
  /** Locked notes an agent asks to read. */
  function ask(r) {
    var who = cap(agentName(r.agent)), place = placeOf(r.principal), n = r.notes.length, at = { id: r.id, version: r.version }, can = r.connected && n > 0;
    return '<article class="cl-card app-grid ac-group ac-group--ask" id="ask-' + esc(r.id) + '"><div class="ac-head"><h3 class="cl-title-3">' + esc(who) + " asks to read " + (n === 1 ? "a locked note" : n + " locked notes") + "</h3></div>" +
      '<ul class="ac-rows">' + titlesOf(r).map(function (t) { return '<li class="ac-row"><strong>' + esc(t) + "</strong></li>"; }).join("") + "</ul>" +
      '<div class="ac-facts">' + fact("Why", '<p class="ac-why">' + esc(r.reason) + "</p>") + askedLine(r) + "</div>" +
      '<p class="app-banner">Lets agents on ' + esc(place) + " read this. " + esc(who) + " asked.</p>" +
      (can ? "" : '<p class="app-banner app-banner--bad">' + (n ? esc(place) + " isn't connected, or you blocked it, so there's nobody to open this to." : "What it asked for is gone.") + "</p>") +
      '<div class="app-actions">' + (can ? button("Yes", "ask-yes", at, "primary", "Yes: " + who) : "") + button("No", "ask-no", at, "", "No: " + who) + "</div></article>";
  }
  function noteAsk(r) {
    var at = { id: r.id, version: r.version }, title = r.title || "A note that is gone", field = "who-" + r.id;
    var agreed = groups.filter(function (g) { return !g.deleted_at && g.decided_by === "human"; });
    return '<article class="cl-card app-grid ac-group ac-group--ask" id="note-ask-' + esc(r.id) + '"><div class="ac-head"><h3 class="cl-title-3">Who should read this ' + (r.kind === "quest" ? "quest" : "note") + "?</h3></div>" +
      '<ul class="ac-rows"><li class="ac-row"><strong>' + esc(title) + "</strong></li></ul>" +
      '<div class="ac-facts">' + fact("Topic", "<span>" + esc(r.audience) + "</span>") + askedLine(r) + "</div>" +
      '<p class="app-banner">Only the agent that wrote it reads it now. Pick a group, and later ' + esc(r.audience) + " notes go to that group too.</p>" +
      (agreed.length ? '<div class="ac-pick"><div class="cl-field"><label for="' + esc(field) + '">Access group</label><select id="' + esc(field) + '" class="cl-select" data-pick="group"><option value="">Choose…</option>' +
        agreed.map(function (g) { return '<option value="' + esc(g.name) + '">' + esc(g.name) + "</option>"; }).join("") + "</select></div>" + button("Let the group read it", "note-yes", at, "primary", "Let the group read: " + title) + "</div>" : '<p class="cl-hint">There is no active group yet. The agent can propose one.</p>') +
      '<div class="app-actions">' + button("Open to all agents", "note-open", at, "", "Open to all agents: " + title) + button("Keep it locked", "note-no", at, "", "Keep locked: " + title) + "</div></article>";
  }
  /** Computers or apps an agent asks to add to a group. */
  function join(r) {
    var at = { id: r.id, version: r.version, epoch: r.group_epoch }, can = r.members.every(function (m) { return m.already_in || m.connected; });
    return '<article class="cl-card app-grid ac-group ac-group--ask" id="join-' + esc(r.id) + '"><div class="ac-head"><h3 class="cl-title-3">Add to ' + esc(r.group) + "</h3></div>" +
      '<div class="ac-facts">' + fact("Would add", '<ul class="ac-chips" aria-label="Would add">' + r.members.map(function (m) {
        var d = describe(m.selector), off = !m.already_in && !m.connected;
        return '<li class="ac-chip' + (off ? " ac-chip--off" : "") + '"><span>' + esc(d.text) + "</span><small>" + esc(m.already_in ? "already in" : off ? "not connected" : d.note) + "</small></li>";
      }).join("") + "</ul>") + fact("Why", '<p class="ac-why">' + esc(r.reason) + "</p>") + askedLine(r) + "</div>" +
      '<p class="app-banner">Lets every agent on what is added read the notes saved to ' + esc(r.group) + ". " + esc(cap(agentName(r.agent))) + " asked.</p>" +
      (can ? "" : '<p class="app-banner app-banner--bad">One of these isn\'t connected, or you blocked it, so this can\'t be approved as it is.</p>') +
      '<div class="app-actions">' + (can ? button("Approve", "join-yes", at, "primary", "Approve: add to " + r.group) : "") + button("Reject", "join-no", at, "", "Reject: add to " + r.group) + "</div></article>";
  }
  /** One answer in the log, what is open now with one press to close it. */
  function logged(r) {
    var place = placeOf(r.principal), title = titlesOf(r).join(", "), at = { id: r.id, version: r.version };
    if (r.handed_by) return handed(r, title, place, at);
    var asked = r.state === "waiting" || r.state === "expired";
    var said = r.state === "yes" ? "Open to agents on " + place : r.state === "no" ? "You said no to " + place : r.state === "taken_back" ? "Taken back from " + place
      : "Title shown in chat · " + (r.state === "waiting" ? "Waiting" : "Never answered") + ". The note stayed locked to " + place;
    return '<li class="ac-row" id="log-' + esc(r.id) + '"><span><strong>' + esc(title) + '</strong> <small class="cl-hint">' + esc(said + ". " + cap(agentName(r.agent)) + " asked" + (r.in_chat ? ", answered in a chat" : r.title_shown_at && !asked ? ", title shown in chat" : "")) + ", " + time(r.updated_at) + ".</small></span>" +
      (r.state === "yes" ? button("Take back", "ask-back", at, "", "Take back: " + title) : r.state === "no" && r.connected ? button("Open it after all", "ask-yes", at, "", "Open after all: " + title) : "") + "</li>";
  }
  function handed(r, title, place, at) {
    var open = r.state === "yes", who = agentName(r.agent), split = r.handed_by.lastIndexOf("@");
    return '<li class="ac-row" id="log-' + esc(r.id) + '"><span><strong>' + esc(title) + '</strong> <small class="cl-hint">' + esc((open ? "Open to " + who + " on " : "Taken back from " + who + " on ") + place +
      ". Handed over by " + agentName(r.handed_by.slice(0, split)) + " on " + placeOf(r.handed_by.slice(split + 1))) + ", " + time(r.created_at) + ".</small></span>" +
      (open ? button("Take back", "ask-back", at, "", "Take back: " + title) : "") + "</li>";
  }
  function chatSwitch() {
    return '<div class="ac-head"><h3 class="cl-title-3">Yes in the chat</h3><span class="ac-pill' + (chat ? "" : " ac-pill--off") + '">' + (chat ? "On" : "Off") + "</span></div>" +
      '<p class="ac-why">' + (chat ? "An agent whose search matches a locked note hears that something is locked. When one of your bots in Orca asks for a single one, Orca asks you right in its chat. A Yes there opens that note at once." : "Off, your agents hear nothing about locked notes. Turned on, an agent whose search matches one hears that something is locked, and one of your bots in Orca can ask you for it right in its chat.") + "</p>" +
      '<p class="' + (chat ? "cl-hint" : "app-banner") + '"><strong>A Yes in a chat isn\'t proof that it was you.</strong> It comes in on your computer\'s own connection to Clyde, which your agents use too.</p>' +
      '<p class="cl-hint">An answer on this page is proof, because you signed in. Each title shown to a chat and each Yes there is listed here, and one press takes a Yes back. A Yes in a chat never opens private or confidential notes, notes an agent keeps to itself, notes from restricted quests, or notes of review groups, which Clyde tells by their name or topics (like reviews, graders or red-team). It never changes a group.</p>' +
      '<div class="app-actions">' + (chat ? button("Turn off", "chat-off", {}, "", "Turn off yes in the chat") : button("Turn on", "chat-on", {}, "primary", "Turn on yes in the chat")) + "</div>";
  }

  function message(m) {
    return '<article class="cl-card app-grid ac-group" id="message-' + esc(m.id) + '"><div class="ac-head"><strong>' + esc(agentName(m.sender)) + "</strong>" +
      '<span class="cl-hint">to ' + esc(names(m.recipients).text()) + ", " + time(m.created_at) + (m.about ? ", about " + esc(m.about) : "") + "</span></div>" +
      '<p class="app-body">' + esc(m.body) + '</p><div class="app-actions">' + button("Mark as done", "handled", { id: m.id }, "", "Mark as done: message from " + agentName(m.sender)) + "</div></article>";
  }

  /** What it can read now, as a few words. Open notes are the ones no group and no agent keeps to itself. */
  function access(p) {
    var n = groupsOf(p).length;
    return p.revoked ? { text: "Not connected", cls: " ac-pill--off" } : p.quarantined_at ? { text: "Blocked: open notes only", cls: " ac-pill--bad" }
      : { text: "Open notes" + (n ? " + " + n + (n === 1 ? " group" : " groups") : ""), cls: "" };
  }
  function settings(p, name) {
    var at = { principal: p.principal, version: p.policy_version }, inside = groupsOf(p).map(function (g) { return g.name; });
    return '<div class="ac-edit" role="group" aria-label="' + esc("Access of " + name) + '"><span class="cl-label">What it can read</span>' +
      (p.quarantined_at
        ? '<p class="ac-why">Open notes only. You blocked it from restricted notes ' + time(p.quarantined_at) + ', so it can\'t read any group\'s notes, or notes its own agents kept to themselves.</p><div class="app-actions">' +
          button("Unblock", "release", at, "", "Unblock " + name) + "</div>"
        : '<p class="ac-why">' + (inside.length ? "Open notes, and notes saved to " + esc(and(inside)) + "." : "Open notes. It isn't in any active group.") + '</p><p class="cl-hint">To add it to a group or take it out, edit that group\'s members.</p>' +
          '<span class="cl-label">Block it</span><p class="cl-hint">Blocking stops it reading every group\'s notes, and notes its own agents kept to themselves, right away. It can still read open notes.</p>' +
          '<div class="app-actions">' + twice("shut:" + p.principal, "Block from restricted notes", "quarantine", at, "Block " + name + " from restricted notes?", "Block now", "Block from restricted notes: " + name) + "</div>") +
      '<span class="cl-label">Group tags</span>' +
      (p.role_tags.length ? '<ul class="ac-rows">' + p.role_tags.map(function (r) {
        return '<li class="ac-row"><span>' + esc(r) + "</span>" + button("Remove", "unrole", Object.assign({ role: r }, at), "", "Remove tag " + r + " from " + name) + "</li>";
      }).join("") + "</ul>" : "") +
      '<p class="cl-hint">Give several computers or apps the same tag, then add the tag to a group to let them all in at once. A tag does nothing until a group uses it.</p>' +
      '<div class="ac-pick"><div class="cl-field"><label for="role-' + esc(p.principal) + '">New tag</label>' +
      '<input id="role-' + esc(p.principal) + '" class="cl-input" data-pick="role" maxlength="40" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="reviewer"></div>' +
      button("Add tag", "role", at, "", "Add tag to " + name) + "</div>" +
      (p.kind === "app" ? '<span class="cl-label">App ID</span><span class="cl-hint cu-code">' + esc(p.principal.slice("oauth:".length)) + "</span>" : "") + "</div>";
  }
  function credential(p) {
    var name = nameOf(p), can = access(p), open = Boolean(opened[p.principal]);
    return '<article class="cl-card ac-who" id="who-' + esc(p.principal) + '"><div class="ac-who__top"><div class="ac-head"><h3 class="cl-title-3">' + esc(name) + "</h3>" +
      '<span class="cl-chip">' + (p.kind === "app" ? "App" : "Computer") + '</span><span class="ac-pill' + can.cls + '">' + esc(can.text) + "</span>" +
      (p.role_tags.length ? '<span class="ac-pill ac-pill--off">Group tags: ' + esc(p.role_tags.join(", ")) + "</span>" : "") + "</div>" +
      '<button type="button" class="cl-btn cl-btn--sm" data-act="manage" data-principal="' + esc(p.principal) + '" aria-expanded="' + open + '" aria-label="' + esc(open ? "Done editing " + name : "Edit access for " + name) + '">' +
      (open ? "Done" : "Edit access") + "</button></div>" + agentsOf(p) + (open ? settings(p, name) : "") + "</article>";
  }

  /** One recorded change, as a sentence. */
  function change(c) {
    var next = c.new_state || {}, before = c.old_state || {}, about = c.target_type + " " + c.action;
    var known = groups.filter(function (g) { return g.id === c.target_id; })[0], name = next.name || before.name || (known ? known.name : "") || "a group";
    var place = placeOf(c.target_id), actor = String(c.actor).replace(/^agent:/, ""), i = actor.indexOf("@");
    var who = c.actor === "owner" || c.actor === "card" ? "You" : /^chat:/.test(c.actor) ? (c.action === "title_shown" ? "A chat on " : "An answer in a chat on ") + placeOf(String(c.actor).slice(5)) : c.actor === "migration" ? "A Clyde update" : i > 0 ? agentName(actor.slice(0, i)) + " on " + placeOf(actor.slice(i + 1)) : agentName(actor);
    var readers = next.readers ? next.readers === "@author" ? "only the agent that wrote it" : "the group " + next.readers : "all your agents";
    var tagged = (next.role_tags || []).join(", ");
    // A restore leaves out what an older line said was decided (redact-sweep.ts), and this doesn't make it up.
    var bare = !c.new_state && {
      "principal roles": "changed the group tags of " + place,
      "entry apply": "changed who can read note " + c.target_id,
      "quest apply": "changed who can read quest #" + c.target_id,
    }[about];
    var said = bare || {
      "group accept": "approved the group " + name,
      "group members": "changed who is in " + name,
      "group delete": "deleted the group " + name,
      "group join_ask": "asked to add to the group " + name,
      "group join_approve": "added to the group " + name,
      "group join_reject": "said no to adding to the group " + name,
      "principal access_ask": "asked to read something locked",
      "principal access_yes": "let agents on " + place + " read what they asked for",
      "principal access_no": "said no to agents on " + place,
      "principal access_less": "took back part of what agents on " + place + " could read",
      "principal access_back": "took back what agents on " + place + " could read",
      "principal title_shown": "was sent the title of a locked note, to ask you",
      "principal chat_on": "turned on yes in the chat",
      "principal chat_off": "turned off yes in the chat",
      "entry readers_ask": "asked who should read note " + c.target_id,
      "quest readers_ask": "asked who should read quest #" + c.target_id,
      "entry readers_kept": "kept note " + c.target_id + " locked",
      "quest readers_kept": "kept quest #" + c.target_id + " locked",
      "entry grant": "opened a locked note to agents on " + placeOf(next.principal || "a computer"),
      "entry ungrant": "locked a note again for agents on " + placeOf(before.principal || "a computer"),
      "group propose": "asked for the group " + name,
      "group reset": "paused the group " + name + " until you approve it again",
      "principal roles": tagged ? "set the group tags of " + place + " to " + tagged : "removed the group tags of " + place,
      "principal quarantine": "blocked " + place + " from restricted notes",
      "principal release": "unblocked " + place,
      "entry apply": "let " + readers + " read note " + c.target_id,
      "quest apply": "let " + readers + " read quest #" + c.target_id,
    }[about] || "changed who can read something";
    return '<li class="ac-row"><span>' + esc(who.replace(/^a (?=\w+ session)/, "A ") + " " + said) + (c.reason ? ' <small class="cl-hint">' + esc(c.reason) + "</small>" : "") + "</span>" +
      '<span class="cl-hint">' + time(c.created_at) + "</span></li>";
  }

  function html() {
    var live = groups.filter(function (g) { return !g.deleted_at; }), gone = groups.filter(function (g) { return g.deleted_at; });
    var asked = live.filter(function (g) { return g.decided_by !== "human"; }), agreed = live.filter(function (g) { return g.decided_by === "human"; });
    var bySender = [];
    messages.forEach(function (m) {
      var same = bySender.filter(function (x) { return x.id === m.id; })[0];
      if (same) same.recipients.push(m.recipient);
      else bySender.push(Object.assign({ recipients: [m.recipient] }, m));
    });
    var here = people.filter(function (p) { return !p.revoked || p.policy_version > 0; });
    var loose = noted.filter(function (r) { return !r.group_id || r.group_confirmed; });
    var wait = asks.length + joins.length + asked.length + loose.length + moreNoted;
    return section("ac-wait", "Waiting for your OK", wait, wait ? "Your agents asked for these. Nothing opens until you say yes." : "",
        asks.map(ask).join("") + joins.map(join).join("") + asked.map(group).join("") + loose.map(noteAsk).join("") + (moreNoted ? '<p class="cl-hint">' + moreNoted + " more wait. They show up as you answer these.</p>" : "") || '<p class="cl-hint">Nothing to approve right now.</p>') +
      (bySender.length ? section("ac-messages", "Messages for you", bySender.length, "Only you can answer these. Reply to the agent in its own chat, then mark the message as done.", bySender.map(message).join("")) : "") +
      (answered.length || chat !== null ? section("ac-opened", "Opened access", answered.filter(function (r) { return r.state === "yes"; }).length, "Locked notes you opened to an agent that asked. Take one back and it is locked again on the next read.",
        (answered.length ? '<ul class="ac-rows">' + answered.map(logged).join("") + "</ul>" : '<p class="cl-hint">None yet.</p>') + (chat === null ? "" : chatSwitch())) : "") +
      section("ac-groups", "Active groups", agreed.length, "Only the computers and apps in a group can read the notes saved to it.",
        (agreed.map(group).join("") || '<div class="cl-empty"><p class="cl-empty__title">No active groups</p><p class="cl-empty__text">That\'s normal: your notes are open to everything you connect. To keep some to a few computers or apps, ask an agent to set up an access group, then approve it here.</p></div>') +
        (gone.length ? '<details class="ac-more" data-keep="deleted"><summary>Deleted groups (' + gone.length + ")</summary><ul class=\"ac-rows\">" + gone.map(function (g) {
          return '<li class="ac-row"><span>' + esc(g.name) + ' <small class="cl-hint">had ' + esc(names(g.members.map(function (m) { return isOld(m) ? m.replace(/^agent:/, "") : describe(m).text; })).text() || "no members") +
            '</small></span><span class="cl-hint">Deleted ' + time(g.deleted_at) + "</span></li>";
        }).join("") + "</ul></details>" : "")) +
      section("ac-people", "Computers &amp; apps", here.length, "Each computer or signed-in app below can read your open notes. It reads a group's notes only if it's in that group.",
        here.map(credential).join("") || '<p class="cl-hint">Nothing connected yet.</p>') +
      '<details class="ac-more" data-keep="changes"><summary>Recent access changes (' + changes.length + ")</summary>" +
      (changes.length ? '<ul class="ac-rows">' + changes.map(change).join("") + "</ul>" : '<p class="cl-hint">None yet.</p>') + "</details>";
  }

  // ---------------------------------------------------------------- presses
  var post = function (path, body) { return ui.api(path, { method: "POST", body: JSON.stringify(body) }); };

  /** Sends one change and loads what is there now. A change that came too late says so, and nothing is sent again. */
  async function send(path, body, done) {
    var got;
    sure = "";
    try {
      got = await post(path, body);
    } catch (err) {
      if ([404, 409, 410].indexOf(err.status) < 0) throw err;
      await load();
      return { kind: "warn", text: err.status === 410 || (err.data && err.data.code === "not_connected") ? err.message : err.status === 404 ? "That is gone. This is what is there now." : "Nothing was changed, because this was updated after you opened the page. Here is the latest: check it, then try again." };
    }
    if (edit && path.indexOf(GROUPS + "/" + edit.id) === 0) edit = null;
    try {
      await load();
    } catch (err) {
      return { kind: "warn", text: "Saved, but the page couldn't refresh. Reload it." };
    }
    return { kind: "ok", text: typeof done === "function" ? done(got || {}) : done };
  }

  /** Refuses a press before anything is sent. The page stays as it is, with what the owner picked still in its field. */
  var not = function (text) { return { kind: "warn", text: text, stay: true }; };

  /** `value` is what the field beside the button holds. For edit and save it's what is picked in the open editor and not added yet. */
  async function act(name, d, value) {
    var g = d.id ? byId(d.id) : null, p = d.principal ? person(d.principal) : null, text = String(value || "").trim();
    var policy = function (more, done) { return send(PRINCIPALS, Object.assign({ principal: d.principal, expected_policy_version: Number(d.version) }, more), done); };
    if (name === "ask") sure = d.key;
    else if (name === "unask") sure = "";
    else if (name === "close") edit = null;
    else if (name === "manage" && p) {
      opened[p.principal] = !opened[p.principal];
      sure = "";
    }
    else if (name === "edit" && g) {
      var open = edit && edit.id !== g.id && byId(edit.id);
      if (open && (text || edit.members.slice().sort().join("\n") !== edit.start)) return not("Your changes to " + open.name + " aren't saved. Save or cancel them first.");
      sure = "";
      edit = { id: g.id, version: g.revocation_epoch, members: g.members.filter(function (m) { return !isOld(m); }), dropped: g.members.filter(isOld), moved: false };
      edit.start = edit.members.slice().sort().join("\n");
    } else if (name === "add" && edit) {
      if (!text) return not("Choose a computer, app or group tag first.");
      if (edit.members.indexOf(text) < 0) edit.members.push(text);
    } else if (name === "drop" && edit) edit.members = edit.members.filter(function (m) { return m !== d.member; });
    else if (name === "save" && g && edit && edit.members.length) {
      if (text && edit.members.indexOf(text) < 0) return not("Press Add first: " + describe(text).text + " is picked but not in " + g.name + " yet.");
      var asked = g.decided_by !== "human";
      return send(GROUPS + "/" + encodeURIComponent(g.id) + (asked ? "/accept" : "/members"), { expected_epoch: edit.version, members: edit.members },
        asked ? "Approved " + g.name + ". Its members can read its notes now." : "Saved who is in " + g.name + ".");
    } else if (name === "accept" && g) return send(GROUPS + "/" + encodeURIComponent(g.id) + "/accept", { expected_epoch: Number(d.version) }, "Approved " + g.name + ". Its members can read its notes now.");
    else if (name === "delete" && g) return send(GROUPS + "/" + encodeURIComponent(g.id) + "/delete", { expected_epoch: Number(d.version) }, (g.decided_by === "human" ? "Deleted " : "Rejected ") + g.name + ".");
    else if (name === "ask-yes" || name === "ask-no" || name === "ask-back") {
      // As the press found it. The page is drawn again before the answer is put in words.
      var row = answered.filter(function (r) { return r.id === d.id; })[0];
      return send("/me/access/requests/" + encodeURIComponent(d.id) + "/" + { "ask-yes": "approve", "ask-no": "reject", "ask-back": "revoke" }[name], { expected_version: Number(d.version) },
        name === "ask-yes" ? "Opened. You can take it back under Opened access." : name === "ask-no" ? "Said no. It won't be asked again for the same." : function (got) {
          var still = Number(got.still_open || 0), all = Number(got.notes);
          return still ? "Taken back this Yes. Agents on " + (row ? placeOf(row.principal) : "that computer") + " can still read " + (all === 1 ? "it" : still === all ? "them" : still + " of these notes") + " through another grant or group."
            : "Taken back. " + (all > 1 ? "They are" : "It is") + " locked again.";
        });
    } else if (name === "join-yes") return send("/me/access/join-requests/" + encodeURIComponent(d.id) + "/approve", { expected_version: Number(d.version), expected_epoch: Number(d.epoch) }, "Added.");
    else if (name === "join-no") return send("/me/access/join-requests/" + encodeURIComponent(d.id) + "/reject", { expected_version: Number(d.version) }, "Said no. The group stays as it is.");
    else if (name === "note-yes" && !text) return not("Choose a group first.");
    else if (name === "note-yes") return send("/me/access/note-asks/" + encodeURIComponent(d.id) + "/approve", { expected_version: Number(d.version), group: text }, "Opened to " + text + ". Later notes on this topic go there too.");
    else if (name === "note-open") return send("/me/access/note-asks/" + encodeURIComponent(d.id) + "/approve", { expected_version: Number(d.version), readers: "open" }, "Opened to all your agents.");
    else if (name === "note-no") return send("/me/access/note-asks/" + encodeURIComponent(d.id) + "/reject", { expected_version: Number(d.version) }, "Kept locked. Only the agent that wrote it reads it.");
    else if (name === "chat-on" || name === "chat-off") return send("/me/access/in-chat-yes", { enabled: name === "chat-on" }, name === "chat-on" ? "Chats can ask you now." : "Turned off. Agents hear nothing about locked notes, and only a signed-in yes counts.");
    else if (name === "role" && p) {
      text = text.toLowerCase();
      if (!ROLE.test(text)) return not("A tag is up to 40 lowercase letters, digits and dashes, like reviewer.");
      if (p.role_tags.indexOf(text) >= 0) return not(nameOf(p) + " has that tag already.");
      return policy({ role_tags: p.role_tags.concat([text]) }, "Tagged " + nameOf(p) + " " + text + ".");
    } else if (name === "unrole" && p) return policy({ role_tags: p.role_tags.filter(function (r) { return r !== d.role; }) }, "Removed the tag " + d.role + " from " + nameOf(p) + ".");
    else if (name === "quarantine" && p) return policy({ quarantined: true }, "Blocked " + nameOf(p) + ". It can read open notes only.");
    else if (name === "release" && p) return policy({ quarantined: false }, "Unblocked " + nameOf(p) + ".");
    else if (name === "handled") return send("/me/messages/" + encodeURIComponent(d.id) + "/handled", {}, "Marked as done.");
    return null;
  }

  return { load: load, html: html, act: act };
}
