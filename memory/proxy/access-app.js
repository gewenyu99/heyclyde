// The Access page of the heyclyde.me workspace: who may read restricted notes and quests, decided by the owner alone.
//
// accessClient goes into the page's script by its source (app.js), as socialClient does, so it is self-contained, and the tests
// drive it against the real routes. It holds what was loaded and what the owner is in the middle of, and gives back HTML:
//
//   load()              reads the groups, the computers and apps, the waiting messages and the latest changes.
//   html()              the page as it stands. Everything in it that came from a person, an agent or an app goes through esc.
//   act(name, d, value) one press. `name` is the control's data-act and `d` its other data- attributes. Returns
//                       { kind, text } to announce, or null. The caller paints html() again after it.
//
// Every change names the version it was decided on. When that one is gone (409) nothing was changed: the page loads the current
// version, says so, and waits. It never sends a change again by itself.

/** ui: { api(path, opts), esc(text), time(timestamp) }. api throws an Error with status and data on an answer that isn't ok. */
export function accessClient(ui) {
  var esc = ui.esc, time = ui.time;
  var GROUPS = "/me/access/groups", PRINCIPALS = "/me/access/principals";
  var SELECTOR = /^(principal|device|role):/;
  var ROLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
  var groups = [], people = [], messages = [], changes = [];
  /** The group being edited: { id, version, members, start, dropped, moved }. And the one thing waiting for a second press. */
  var edit = null, sure = "";

  async function load() {
    var got = await Promise.all([ui.api(GROUPS + "?deleted=1"), ui.api(PRINCIPALS), ui.api("/me/messages/needs-human"), ui.api("/me/access/audit?limit=20")]);
    groups = got[0].groups || [];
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
  /** An app chooses its own name, so its id is always beside it. */
  function nameOf(p) {
    return p.kind === "app" ? p.name + " (" + p.principal.slice("oauth:".length) + ")" : p.name;
  }
  /** What a selector names, in words, and whether it names nobody now. */
  function describe(selector) {
    var i = selector.indexOf(":"), kind = selector.slice(0, i), value = selector.slice(i + 1), p;
    if (kind === "role") {
      var n = people.filter(function (x) { return !x.revoked && x.role_tags.indexOf(value) >= 0; }).length;
      return { text: "Everyone with role " + value, note: n ? n + " now" : "nobody has it", off: !n };
    }
    if (kind === "device") {
      p = people.filter(function (x) { return String(x.device_id) === value; })[0];
      return { text: p ? p.name + ", this sign-in only" : "Computer " + value, note: !p || p.revoked ? "not connected" : "", off: !p || p.revoked };
    }
    if (kind === "principal") {
      p = person(value);
      return { text: p ? nameOf(p) : value.replace(/^oauth:/, "App "), note: !p || p.revoked ? "not connected" : p.quarantined_at ? "quarantined" : "", off: !p || p.revoked || Boolean(p.quarantined_at) };
    }
    return { text: selector, note: "matches no one", off: true, old: true };
  }
  function chip(selector) {
    var d = describe(selector);
    return '<li class="ac-chip' + (d.old ? " ac-chip--old" : d.off ? " ac-chip--off" : "") + '" title="' + esc(selector) + '"><span>' + esc(d.text) + "</span>" +
      (d.note ? "<small>" + esc(d.note) + "</small>" : "") + "</li>";
  }

  // ---------------------------------------------------------------- pieces
  function button(label, act, data, cls, aria) {
    var attrs = Object.keys(data).map(function (k) { return " data-" + k + '="' + esc(data[k]) + '"'; }).join("");
    return '<button type="button" class="cl-btn cl-btn--sm' + (cls ? " cl-btn--" + cls : "") + '" data-act="' + act + '"' + attrs +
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
    var known = function (p) { return nameOf(p) + (p.agents.length ? ": " + p.agents.slice(0, 3).join(", ") + (p.agents.length > 3 ? " and " + (p.agents.length - 3) + " more" : "") : ""); };
    return set("Computers", each("computer", "principal:", known)) + set("Apps", each("app", "principal:", known)) +
      set("Roles", roles.sort().map(function (r) { return option("role:" + r, "Everyone with role " + r); }).join("")) +
      set("Computers, this sign-in only", each("computer", "device:", function (p) { return p.name; }));
  }

  function editor(g) {
    var proposed = g.decided_by !== "human", options = choices(edit.members);
    return '<div class="ac-edit" role="group" aria-label="' + esc("Who reads " + g.name) + '">' +
      (edit.moved ? '<p class="app-banner app-banner--warn">This group changed while you were editing. It now has: ' +
        esc(g.members.map(function (m) { return describe(m).text; }).join(", ") || "no one") + ". Your choices are below.</p>" : "") +
      '<span class="cl-label">Who reads it</span>' +
      (edit.members.length ? '<ul class="ac-rows">' + edit.members.map(function (m) {
        var d = describe(m);
        return '<li class="ac-row"><span>' + esc(d.text) + (d.note ? ' <small class="cl-hint">' + esc(d.note) + "</small>" : "") + "</span>" +
          button("Remove", "drop", { member: m }, "", "Remove " + d.text) + "</li>";
      }).join("") + "</ul>" : '<p class="cl-hint">No one yet. Add at least one.</p>') +
      (edit.dropped.length ? '<p class="cl-hint">Left out, since they match no one: ' + esc(edit.dropped.join(", ")) + ".</p>" : "") +
      (options ? '<div class="ac-pick"><div class="cl-field"><label for="ac-pick">Add a computer, app or role</label>' +
        '<select id="ac-pick" class="cl-select" data-pick="member"><option value="">Choose…</option>' + options + "</select></div>" +
        button("Add", "add", {}) + "</div>" : '<p class="cl-hint">Every computer, app and role is in it.</p>') +
      '<div class="app-actions"><button type="button" class="cl-btn cl-btn--primary cl-btn--sm" data-act="save" data-id="' + esc(g.id) + '"' +
        (edit.members.length ? "" : " disabled") + ">" + (proposed ? "Confirm group" : "Save members") + "</button>" + button("Cancel", "close", { id: g.id }) + "</div></div>";
  }

  function group(g) {
    var old = g.members.filter(isOld), proposed = g.decided_by !== "human", editing = edit && edit.id === g.id;
    var acts = editing ? "" : '<div class="app-actions">' +
      (proposed && !old.length ? button("Confirm", "accept", { id: g.id, version: g.revocation_epoch }, "primary", "Confirm " + g.name) : "") +
      button(old.length ? "Replace members" : "Change members", "edit", { id: g.id }, proposed && old.length ? "primary" : "", (old.length ? "Replace the members of " : "Change the members of ") + g.name) +
      twice("delete:" + g.id, "Delete", "delete", { id: g.id, version: g.revocation_epoch }, "Delete " + g.name + " for good? Its members stop reading what it restricts.", "Delete for good", "Delete " + g.name) + "</div>";
    return '<article class="cl-card app-grid ac-group' + (proposed ? " ac-group--ask" : "") + '" id="group-' + esc(g.id) + '">' +
      '<div class="ac-head"><h3 class="cl-title-3">' + esc(g.name) + "</h3>" +
      (proposed ? '<span class="cl-stamp cl-stamp--warn">Proposed</span>' : '<span class="cl-stamp cl-stamp--ok">Confirmed</span>') +
      '<span class="cl-chip">Version ' + esc(g.revocation_epoch) + "</span></div>" +
      (g.reason ? '<p class="ac-why">' + esc(g.reason) + "</p>" : "") +
      '<p class="cl-hint">Asked for by ' + esc(g.created_by || "someone") + (g.created_principal ? " on " + esc(g.created_principal) : "") + ", " + time(g.created_at) +
      (g.topic_tags.length ? ". For notes about " + esc(g.topic_tags.join(", ")) : "") + ".</p>" +
      (editing ? editor(g) : '<ul class="ac-chips" aria-label="Members">' + (g.members.map(chip).join("") || '<li class="cl-hint">No members</li>') + "</ul>") +
      (old.length && !editing ? '<p class="app-banner app-banner--bad">' + (old.length === 1 ? "The member in red goes" : "The members in red go") +
        " by what an agent says of itself, so " + (old.length === 1 ? "it lets" : "they let") + " no one in. Replace " + (old.length === 1 ? "it" : "them") + (proposed ? " to confirm." : ".") + "</p>" : "") +
      acts + "</article>";
  }

  function message(m) {
    return '<article class="cl-card app-grid"><div class="ac-head"><strong>' + esc(m.sender) + "</strong>" +
      '<span class="cl-hint">to ' + esc(m.recipients.join(", ")) + ", " + time(m.created_at) + (m.about ? ", about " + esc(m.about) : "") + "</span></div>" +
      '<p class="app-body">' + esc(m.body) + '</p><div class="app-actions">' + button("Mark handled", "handled", { id: m.id }, "", "Mark the message from " + m.sender + " handled") + "</div></article>";
  }

  function credential(p) {
    var at = { principal: p.principal, version: p.policy_version }, name = nameOf(p);
    return '<details class="cl-card ac-who" data-keep="' + esc(p.principal) + '"><summary><span class="ac-who__name"><strong>' + esc(name) + "</strong>" +
      '<small class="cl-hint">' + (p.kind === "app" ? "App" : "Computer") + (p.agents.length ? ": " + esc(p.agents.join(", ")) : "") + "</small></span>" +
      '<span class="app-meta">' + p.role_tags.map(function (r) { return '<span class="cl-chip cl-chip--carbon">' + esc(r) + "</span>"; }).join("") +
      (p.quarantined_at ? '<span class="cl-chip cl-chip--bad">Quarantined</span>' : "") + (p.revoked ? '<span class="cl-chip">Not connected</span>' : "") + '<span class="ac-who__more">Manage</span></span></summary>' +
      '<div class="app-grid ac-who__body"><span class="cl-label">Roles</span>' +
      (p.role_tags.length ? '<ul class="ac-rows">' + p.role_tags.map(function (r) {
        return '<li class="ac-row"><span>' + esc(r) + "</span>" + button("Remove", "unrole", Object.assign({ role: r }, at), "", "Remove role " + r + " from " + name) + "</li>";
      }).join("") + "</ul>" : '<p class="cl-hint">None. A role lets you add several computers and apps to a group at once.</p>') +
      '<div class="ac-pick"><div class="cl-field"><label for="role-' + esc(p.principal) + '">New role</label>' +
      '<input id="role-' + esc(p.principal) + '" class="cl-input" data-pick="role" maxlength="40" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="reviewer"></div>' +
      button("Add role", "role", at, "", "Add the role to " + name) + "</div>" +
      '<span class="cl-label">Quarantine</span>' +
      (p.quarantined_at
        ? '<p class="cl-hint">Since ' + time(p.quarantined_at) + ". It reads nothing restricted, its own notes included. It still reads open notes.</p>" +
          '<div class="app-actions">' + button("End quarantine", "release", at, "", "End the quarantine of " + name) + "</div>"
        : '<p class="cl-hint">Shuts it out of everything restricted at once, its own notes included. It still reads open notes.</p>' +
          '<div class="app-actions">' + twice("shut:" + p.principal, "Quarantine", "quarantine", at, "Quarantine " + name + "?", "Quarantine now", "Quarantine " + name) + "</div>") +
      "</div></details>";
  }

  /** One recorded change, as a sentence. */
  function change(c) {
    var next = c.new_state || {}, before = c.old_state || {};
    var name = next.name || before.name || c.target_id;
    var who = c.actor === "owner" ? "You" : c.actor === "migration" ? "The upgrade" : String(c.actor).replace(/^agent:/, "");
    var readers = next.readers ? next.readers === "@author" ? "its writer alone" : "the group " + next.readers : "all your agents";
    // A restore leaves out what an older line said was decided (redact-sweep.ts), and this doesn't make it up.
    var bare = !c.new_state && {
      "principal roles": "changed the roles of " + c.target_id,
      "entry apply": "changed who reads note " + c.target_id,
      "quest apply": "changed who reads quest #" + c.target_id,
    }[c.target_type + " " + c.action];
    var said = bare || {
      "group accept": "confirmed the group " + name,
      "group members": "changed the members of " + name,
      "group delete": "deleted the group " + name,
      "group propose": "proposed the group " + name,
      "group reset": "set the group " + name + " back to proposed",
      "principal roles": "set the roles of " + c.target_id + " to " + ((next.role_tags || []).join(", ") || "none"),
      "principal quarantine": "quarantined " + c.target_id,
      "principal release": "ended the quarantine of " + c.target_id,
      "entry apply": "let " + readers + " read note " + c.target_id,
      "quest apply": "let " + readers + " read quest #" + c.target_id,
    }[c.target_type + " " + c.action] || "changed the " + c.target_type + " " + c.target_id + " (" + c.action + ")";
    return '<li class="ac-row"><span>' + esc(who + " " + said) + (c.reason ? ' <small class="cl-hint">' + esc(c.reason) + "</small>" : "") + "</span>" +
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
    var waiting = asked.length + bySender.length;
    return section("ac-wait", "Waiting on you", waiting, "", waiting ? asked.map(group).join("") + bySender.map(message).join("") : '<p class="cl-hint">Nothing. Groups your agents propose and messages only you can answer show up here.</p>') +
      section("ac-groups", "Groups", agreed.length, "A group's members are the only ones who read what is restricted to it.",
        (agreed.map(group).join("") || '<div class="cl-empty"><p class="cl-empty__title">No confirmed groups</p><p class="cl-empty__text">Ask an agent to propose an access group, then confirm it here.</p></div>') +
        (gone.length ? '<details class="ac-more" data-keep="deleted"><summary>Deleted groups (' + gone.length + ")</summary><ul class=\"ac-rows\">" + gone.map(function (g) {
          return '<li class="ac-row"><span>' + esc(g.name) + ' <small class="cl-hint">version ' + esc(g.revocation_epoch) + ", had " +
            esc(g.members.map(function (m) { return describe(m).text; }).join(", ") || "no members") + '</small></span><span class="cl-hint">Deleted ' + time(g.deleted_at) + "</span></li>";
        }).join("") + "</ul></details>" : "")) +
      section("ac-people", "Computers and apps", here.length, "All agents on one computer share its sign-in, so a group lets in a computer or an app, not one agent on it.",
        here.map(credential).join("") || '<p class="cl-hint">Nothing connected yet.</p>') +
      '<details class="ac-more" data-keep="changes"><summary>Recent changes</summary>' +
      (changes.length ? '<ul class="ac-rows">' + changes.map(change).join("") + "</ul>" : '<p class="cl-hint">None yet.</p>') + "</details>";
  }

  // ---------------------------------------------------------------- presses
  var post = function (path, body) { return ui.api(path, { method: "POST", body: JSON.stringify(body) }); };

  /** Sends one change and loads what is there now. A change that came too late says so, and nothing is sent again. */
  async function send(path, body, done) {
    sure = "";
    try {
      await post(path, body);
    } catch (err) {
      if (err.status !== 409 && err.status !== 404) throw err;
      await load();
      return { kind: "warn", text: err.status === 404 ? "That is gone. This is what is there now." : "Nothing was changed: this moved since you opened it. Check the current version, then decide again." };
    }
    if (edit && path.indexOf(GROUPS + "/" + edit.id) === 0) edit = null;
    try {
      await load();
    } catch (err) {
      return { kind: "warn", text: "Saved, but the page couldn't refresh. Reload it." };
    }
    return { kind: "ok", text: done };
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
    else if (name === "edit" && g) {
      var open = edit && edit.id !== g.id && byId(edit.id);
      if (open && (text || edit.members.slice().sort().join("\n") !== edit.start)) return not("Your changes to " + open.name + " aren't saved. Save or cancel them first.");
      sure = "";
      edit = { id: g.id, version: g.revocation_epoch, members: g.members.filter(function (m) { return !isOld(m); }), dropped: g.members.filter(isOld), moved: false };
      edit.start = edit.members.slice().sort().join("\n");
    } else if (name === "add" && edit) {
      if (!text) return not("Choose a computer, app or role first.");
      if (edit.members.indexOf(text) < 0) edit.members.push(text);
    } else if (name === "drop" && edit) edit.members = edit.members.filter(function (m) { return m !== d.member; });
    else if (name === "save" && g && edit && edit.members.length) {
      if (text && edit.members.indexOf(text) < 0) return not("Press Add first: " + describe(text).text + " is picked but not in " + g.name + " yet.");
      var asked = g.decided_by !== "human";
      return send(GROUPS + "/" + encodeURIComponent(g.id) + (asked ? "/accept" : "/members"), { expected_epoch: edit.version, members: edit.members },
        asked ? "Confirmed " + g.name + "." : "Saved who reads " + g.name + ".");
    } else if (name === "accept" && g) return send(GROUPS + "/" + encodeURIComponent(g.id) + "/accept", { expected_epoch: Number(d.version) }, "Confirmed " + g.name + ".");
    else if (name === "delete" && g) return send(GROUPS + "/" + encodeURIComponent(g.id) + "/delete", { expected_epoch: Number(d.version) }, "Deleted " + g.name + ".");
    else if (name === "role" && p) {
      text = text.toLowerCase();
      if (!ROLE.test(text)) return not("A role is up to 40 lowercase letters, digits and dashes, like reviewer.");
      if (p.role_tags.indexOf(text) >= 0) return not(nameOf(p) + " has that role already.");
      return policy({ role_tags: p.role_tags.concat([text]) }, "Gave " + nameOf(p) + " the role " + text + ".");
    } else if (name === "unrole" && p) return policy({ role_tags: p.role_tags.filter(function (r) { return r !== d.role; }) }, "Took the role " + d.role + " from " + nameOf(p) + ".");
    else if (name === "quarantine" && p) return policy({ quarantined: true }, nameOf(p) + " reads nothing restricted now.");
    else if (name === "release" && p) return policy({ quarantined: false }, "Ended the quarantine of " + nameOf(p) + ".");
    else if (name === "handled") return send("/me/messages/" + encodeURIComponent(d.id) + "/handled", {}, "Marked as handled.");
    return null;
  }

  return { load: load, html: html, act: act };
}
