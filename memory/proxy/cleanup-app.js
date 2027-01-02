// The Cleanup page of the heyclyde.me workspace: what agents asked to forget or erase, which the owner alone confirms, and the way
// back for hidden words and forgotten notes.
//
// cleanupClient goes into the page's script by its source (app.js), as accessClient does, with the same three functions: load(),
// html() and act(name, d). Everything in html() that came from a person, an agent, an app or the server goes through esc.
//
// Confirm sends the chain_hash of the preview it was drawn with. When anything in that preview changed since, the server refuses with
// a 409: the page loads the current preview, says so, and waits. It never sends a request again by itself, not after a lost answer either.

/** ui: { api(path, opts), esc(text), time(timestamp), names }. api throws an Error with status and data on an answer that isn't ok.
 * names is agentNames (agent-names.js). Without it an agent goes by the name it has. */
export function cleanupClient(ui) {
  var esc = ui.esc, time = ui.time;
  var REQUESTS = "/me/cleanup";
  var OPEN = ["pending_confirmation", "running", "needs_attention"];
  var FAULT = { missing: "its file is gone", corrupt: "its file is damaged", malformed: "its file can't be understood" };
  var CHANGE = { replaced: "a copy without the words takes its place", lines_removed: "the lines that quote these notes go", read_later: "it is searched after you confirm", name_only: "only its name changes" };
  /** `views` holds each open request as the server last described it, or { failed } when it couldn't. */
  var requests = [], views = {}, masks = [], forgotten = [], faults = [], unchecked = "", sure = "";

  async function load() {
    var got = await Promise.all([ui.api(REQUESTS), ui.api("/me/amnestics"), ui.api("/me/forgotten"),
      // An archive that can't be checked leaves the rest of the page as good as it was.
      ui.api(REQUESTS + "/archive").catch(function (err) { return { failed: err.message }; })]);
    var all = got[0].requests || [], open = all.filter(function (r) { return OPEN.indexOf(r.state) >= 0; }), found = {}, next = 0;
    async function worker() {
      while (next < open.length) {
        var id = open[next++].id;
        try {
          found[id] = await ui.api(REQUESTS + "/" + encodeURIComponent(id));
        } catch (err) {
          if (!err.status || err.status === 401 || err.status === 403) throw err;
          found[id] = { failed: err.message };
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    requests = all.map(function (r) { return found[r.id] && found[r.id].state ? Object.assign({}, r, { state: found[r.id].state, finished_at: found[r.id].finished_at }) : r; });
    views = found;
    masks = got[1].masks || [];
    forgotten = got[2].groups || [];
    faults = got[3].failed_batches || [];
    unchecked = got[3].failed || "";
  }

  // ---------------------------------------------------------------- pieces
  var many = function (n, one, more) { return esc(n) + " " + (Number(n) === 1 ? one : more || one + "s"); };
  var ofState = function (state) { return requests.filter(function (r) { return r.state === state; }); };
  /** As many as one delete takes. */
  var lost = function () { return faults.filter(function (f) { return f.fault !== "storage"; }).slice(0, 200); };
  function button(label, act, data, cls, aria) {
    var attrs = Object.keys(data).map(function (k) { return " data-" + k + '="' + esc(data[k]) + '"'; }).join("");
    return '<button type="button" class="cl-btn cl-btn--sm' + (cls ? " cl-btn--" + cls : "") + '" data-act="' + act + '"' + attrs +
      (aria ? ' aria-label="' + esc(aria) + '"' : "") + ">" + esc(label) + "</button>";
  }
  /** Something that can't be taken back asks once more, in place. */
  function twice(key, label, act, data, question, yes, aria) {
    if (sure !== key) return button(label, "ask", { key: key }, "danger", aria);
    return '<div class="ac-sure" role="group" aria-label="' + esc(question) + '"><span>' + esc(question) + "</span>" +
      button(yes, act, data, "danger") + button("Go back", "unask", { key: key }) + "</div>";
  }
  function section(id, title, count, hint, body) {
    return '<section class="app-grid" aria-labelledby="' + id + '"><div class="ac-head"><h2 id="' + id + '" class="cl-title-2">' + title + "</h2>" +
      (count ? '<span class="cl-chip cl-chip--carbon">' + count + "</span>" : "") + "</div>" + (hint ? '<p class="cl-hint">' + hint + "</p>" : "") + body + "</section>";
  }
  var row = function (text, side) { return '<li class="ac-row"><span>' + text + "</span>" + (side || "") + "</li>"; };
  /** Rows, the ones after the tenth folded away. */
  function rows(all, keep) {
    var list = function (some) { return '<ul class="ac-rows">' + some.join("") + "</ul>"; };
    return all.length <= 10 ? list(all) : list(all.slice(0, 10)) + '<details class="ac-more" data-keep="' + esc(keep) + '"><summary>Show ' + (all.length - 10) + " more</summary>" + list(all.slice(10)) + "</details>";
  }
  function noteName(id, title, archived) {
    return (archived || !title ? "<strong>" + esc(title || "Archived note") + "</strong>" : '<a href="/entries/' + esc(encodeURIComponent(id)) + '">' + esc(title) + "</a>") +
      ' <small class="cu-id">' + esc(id) + "</small>";
  }
  var words = function (spans) { return '<ul class="ac-chips" aria-label="Words">' + spans.map(function (s) { return '<li class="ac-chip"><span>' + esc(s) + "</span></li>"; }).join("") + "</ul>"; };
  var where = function (fields) { return (fields || []).map(function (f) { return f === "project_slug" ? "project name" : f === "artifacts" ? "files" : f; }).join(", "); };
  /** An agent is written down as its computer or app and its own name: studio-mac|claude-studio. An app is there by its id only. */
  function who(by) {
    var s = String(by || "someone"), i = s.lastIndexOf("|"), at = s.slice(0, Math.max(i, 0)), name = s.slice(i + 1);
    if (s === "owner") return "you";
    return esc((ui.names ? ui.names([name]).text() : name) + (!at ? "" : /^oauth:/.test(at) ? " in a connected app" : " on " + at));
  }
  var asker = function (r) { return "Asked for by " + who(r.requested_by) + ", " + time(r.created_at) + (r.reason_code ? ". Reason: " + esc(r.reason_code) : ""); };
  function titleOf(r, n) {
    var some = many(n, "note");
    return r.kind === "forget" ? "Forget " + some : r.mode === "entry" ? "Erase " + some : "Erase words from " + some;
  }
  var countOf = function (r) { var v = views[r.id]; return v && v.counts && v.counts.notes !== undefined ? v.counts.notes : r.notes || 0; };

  // ---------------------------------------------------------------- requests
  /** What a redact changes beside its notes. */
  function beside(v) {
    var also = v.also_changes, c = v.counts || {};
    if (!also) return "";
    var messages = also.messages || [], quests = also.quests || [], files = also.quest_files || [], out = "";
    var left = function (n, shown) { return n > shown ? '<p class="cl-hint">' + (n - shown) + " more aren't listed here.</p>" : ""; };
    if (messages.length) {
      out += '<span class="cl-label">Changes in ' + many(Math.max(c.messages || 0, messages.length), "message") + "</span>" + rows(messages.map(function (m) {
        return row(esc(m.body) + ' <small class="cl-hint">' + esc(m.from) + " to " + esc(m.to) + ", " + time(m.created_at) + "</small>");
      }), "messages:" + v.id) + left(c.messages, messages.length);
    }
    if (quests.length) {
      out += '<span class="cl-label">Changes in ' + many(Math.max(c.quests || 0, quests.length), "quest") + "</span>" + rows(quests.map(function (q) {
        return row(esc(q.title) + ' <small class="cl-hint">quest #' + esc(q.id) + "</small>");
      }), "quests:" + v.id) + left(c.quests, quests.length);
    }
    if (files.length) {
      out += '<span class="cl-label">Changes in ' + many(files.length, "quest file") + "</span>" + rows(files.map(function (f) {
        return row(esc(f.name) + ' <small class="cl-hint">quest #' + esc(f.quest_id) + ", " + esc(CHANGE[f.change] || f.change) + (f.name_changes && f.change !== "name_only" ? ", and its name changes" : "") + "</small>");
      }), "files:" + v.id);
    }
    var sent = also.message_files || [];
    if (sent.length) {
      out += '<span class="cl-label">Changes in ' + many(sent.length, "message file") + "</span>" + rows(sent.map(function (f) {
        return row(esc(f.name) + ' <small class="cl-hint">message #' + esc(f.message_id) + ", " + esc(f.change === "removed" ? "removed from the message" : CHANGE[f.change] || f.change) + "</small>");
      }), "sent:" + v.id);
    }
    if (!out) out = '<p class="cl-hint">No message, quest or file on one changes with it.</p>';
    if (also.not_all_searched) out += '<p class="app-banner app-banner--warn">There was too much text to go through, so more messages or quests may change than are listed.</p>';
    return out;
  }
  function waiting(r) {
    var v = views[r.id] || { failed: "This request couldn't be opened." }, n = countOf(r), title = titleOf(r, n), forget = r.kind === "forget";
    var reject = button("Reject", "cancel", { id: r.id }, "", "Reject: " + title);
    var head = '<article class="cl-card app-grid ac-group ac-group--ask" id="request-' + esc(r.id) + '"><div class="ac-head"><h3 class="cl-title-3">' + title + "</h3>" +
      (forget ? '<span class="cl-stamp cl-stamp--ok">Can be undone</span>' : '<span class="cl-stamp cl-stamp--bad">Permanent</span>') + "</div>" +
      '<p class="cl-hint">' + asker(r) + ". Ends by itself " + time(r.expires_at) + ".</p>";
    if (v.failed) {
      return head + '<p class="app-banner app-banner--bad">' + esc(v.failed) + '</p><p class="cl-hint">You can confirm it once this page can show what it takes.</p>' +
        '<div class="app-actions">' + reject + "</div></article>";
    }
    var entries = v.entries || [], files = v.files || [], c = v.counts || {}, spans = !forget && r.mode === "spans";
    var stay = files.filter(function (f) { return spans && !f.can_scrub; });
    var does = forget ? "Your agents stop seeing " + (n === 1 ? "this note" : "these notes") + ". You can bring " + (n === 1 ? "it" : "them") + " back below."
      : spans ? "These words are replaced with [redacted] in the notes below, in every copy Clyde keeps."
      : (n === 1 ? "This note is" : "These notes are") + " deleted from Clyde with " + (n === 1 ? "its" : "their") + " files, and what quotes " + (n === 1 ? "it" : "them") + " is cleaned up.";
    var send = { id: r.id, hash: v.chain_hash };
    return head + '<p class="ac-why">' + does + "</p>" +
      (forget ? "" : '<p class="cl-hint">Access group names, their topic tags, and agents\' names and descriptions aren\'t searched. If they are there, they stay.</p>') +
      (spans ? '<span class="cl-label">Words, in ' + esc(where(v.fields)) + "</span>" + words(v.spans || []) : "") +
      '<span class="cl-label">' + many(entries.length, "note") + (entries.length > 1 ? ", the replaced versions included" : "") + "</span>" + rows(entries.map(function (e) {
        return row(noteName(e.id, e.title, e.archived), '<span class="app-meta">' + (e.matches !== undefined ? '<span class="cl-chip">' + many(e.matches, "match", "matches") + "</span>" : "") +
          (e.archived ? '<span class="cl-chip">Archived</span>' : "") + (e.sensitivity && e.sensitivity !== "normal" ? '<span class="cl-chip cl-chip--warn">' + esc(e.sensitivity) + "</span>" : "") + "</span>");
      }), "notes:" + r.id) +
      (files.length ? '<span class="cl-label">' + many(files.length, "file") + " of " + (n === 1 ? "this note" : "these notes") + "</span>" + rows(files.map(function (f) {
        return row(esc(f.name) + ' <small class="cl-hint">' + esc(f.media_type) + (f.name_matches ? ", its name has these words" : "") + "</small>", spans && !f.can_scrub ? '<span class="cl-chip cl-chip--warn">Can\'t be searched</span>' : "");
      }), "held:" + r.id) : "") +
      (stay.length ? '<p class="app-banner app-banner--warn">What ' + (stay.length === 1 ? "one file says" : stay.length + " files say") + " can't be searched, so the words stay in " + (stay.length === 1 ? "it" : "them") + " if they are there.</p>" : "") +
      (forget ? "" : beside(v)) +
      (c.files_not_searched ? '<p class="app-banner app-banner--warn">' + many(c.files_not_searched, "file") + " couldn't be read or " + (Number(c.files_not_searched) === 1 ? "is" : "are") + " too large, so quotes of " + (Number(c.files_not_searched) === 1 ? "it" : "them") + " aren't looked for yet.</p>" : "") +
      (v.other_notes_with_these_words ? '<p class="app-banner app-banner--warn">' + many(v.other_notes_with_these_words, "other note") + (Number(v.other_notes_with_these_words) === 1 ? " has" : " have") + " these words too, and " + (Number(v.other_notes_with_these_words) === 1 ? "keeps" : "keep") + " them.</p>" : "") +
      (v.id_slug_contains_span ? '<p class="app-banner app-banner--warn">The id of one of these notes has these words. An id never changes, so they stay in it.</p>' : "") +
      (v.quotes ? '<p class="app-banner app-banner--warn">' + esc(v.quotes) + "</p>" : "") +
      (forget ? "" : '<p class="app-banner app-banner--bad">Permanent. Nobody can bring this back, and neither can a backup restored into Clyde. Exports you downloaded before stay as they are.</p>') +
      '<p class="cl-hint">You confirm exactly what is listed here. If any of it changes first, nothing happens and you are shown the new list.</p>' +
      '<details class="ac-more" data-keep="version:' + esc(r.id) + '"><summary>Technical details</summary><p class="cl-hint">This list is version <code class="cu-code" title="' + esc(v.chain_hash) + '">' + esc(String(v.chain_hash || "").slice(0, 12)) + "</code>.</p></details>" +
      '<div class="app-actions">' + (forget ? button(title, "confirm", send, "primary", "Confirm: " + title)
        : twice("confirm:" + r.id, title, "confirm", send, title + " for good? This can't be undone.", "Erase for good", "Confirm: " + title)) + reject + "</div></article>";
  }
  /** A confirmed redact that is still at it, or that stopped. */
  function working(r) {
    var v = views[r.id] || {}, title = titleOf(r, countOf(r)), stopped = r.state === "needs_attention", bad = (v.failed_batches || []).filter(function (f) { return f.fault !== "storage"; });
    return '<article class="cl-card app-grid ac-group' + (stopped ? " ac-group--ask" : "") + '" id="request-' + esc(r.id) + '"><div class="ac-head"><h3 class="cl-title-3">' + title + "</h3>" +
      (stopped ? '<span class="cl-stamp cl-stamp--bad">Stopped</span>' : '<span class="cl-stamp cl-stamp--carbon">Running</span>') + "</div>" +
      '<p class="cl-hint">' + asker(r) + ".</p>" +
      (v.failed ? '<p class="app-banner app-banner--bad">' + esc(v.failed) + "</p>" : "") +
      (v.last_error ? '<p class="app-banner app-banner--' + (stopped ? "bad" : "warn") + '">' + esc(v.last_error) + "</p>" : "") +
      (stopped ? '<p class="cl-hint">' + (bad.length ? "Archived notes that can't be read stop it. Decide about them above, then try again." : "It doesn't go on by itself.") + "</p>"
        : '<p class="cl-hint">The notes themselves are done. Messages, logs and archived copies follow in the background, which can take a few minutes.</p>') +
      (stopped || v.last_error ? '<div class="app-actions">' + button(stopped ? "Try again" : "Retry now", "retry", { id: r.id }, stopped ? "primary" : "", (stopped ? "Try again: " : "Retry now: ") + title) + "</div>" : "") + "</article>";
  }
  function archive() {
    var gone = lost(), shas = gone.map(function (f) { return f.sha256; }), these = gone.length === 1 ? "it" : "them";
    if (gone.length) {
      return '<article class="cl-card app-grid ac-group ac-group--ask" id="archive"><div class="ac-head"><h3 class="cl-title-3">' + many(gone.length, "archived batch", "archived batches") + " can't be read</h3></div>" +
        '<p class="ac-why">Each is a file holding many of your older notes. Nothing can be forgotten or erased until ' + (gone.length === 1 ? "it is" : "they are") + " readable again or deleted. If you have a backup, put " + these + " back from there first.</p>" +
        '<details class="ac-more" data-keep="lost"><summary>Show which ones</summary>' + rows(gone.map(function (f) { return row('<code class="cu-code">' + esc(f.sha256) + '</code> <small class="cl-hint">' + esc(FAULT[f.fault] || f.fault) + "</small>"); }), "batches") + "</details>" +
        '<div class="app-actions">' + twice("archive", "Delete what can't be read", "quarantine", { batches: shas.join(" ") }, "Delete " + many(gone.length, "archived batch", "archived batches") + " for good? Whatever notes " + (gone.length === 1 ? "it holds" : "they hold") + " are lost.", "Delete for good") + "</div></article>";
    }
    if (faults.length) return '<p class="app-banner app-banner--warn">File storage isn\'t answering, so archived notes can\'t be read now. Reload the page in a few minutes.</p>';
    return unchecked ? '<p class="app-banner app-banner--warn">The archive couldn\'t be checked: ' + esc(unchecked) + "</p>" : "";
  }

  // ---------------------------------------------------------------- what can be undone
  function masked() {
    var notes = [], by = {};
    masks.forEach(function (m) {
      var key = "note " + m.entry_id;
      if (!by[key]) notes.push(by[key] = { id: m.entry_id, title: m.title, masks: [] });
      by[key].masks.push(m);
    });
    return notes.map(function (n) {
      return '<article class="cl-card app-grid ac-group" id="mask-' + esc(n.id) + '"><p class="ac-why">' + noteName(n.id, n.title, false) + '</p><ul class="ac-rows">' + n.masks.map(function (m) {
        return row(many(m.spans.length, "word or phrase", "words or phrases") + " hidden in " + esc(where(m.fields)) + ' <small class="cl-hint">by ' + who(m.applied_by) + ", " + time(m.created_at) +
          (m.reason_code ? ", " + esc(m.reason_code) : "") + '</small><details class="ac-more" data-keep="mask:' + esc(m.id) + '"><summary>Show the words</summary>' + words(m.spans) + "</details>",
        button("Revert", "revert", { id: m.id }, "", "Revert what is hidden in " + (n.title || n.id)));
      }).join("") + "</ul></article>";
    }).join("");
  }
  function hidden(g) {
    return '<article class="cl-card app-grid ac-group" id="forgotten-' + esc(g.id) + '"><div class="ac-head"><strong>' + many(g.entries.length, "note") + '</strong><span class="cl-hint">Forgotten ' + time(g.forgotten_at) +
      (g.requested_by === "owner" ? "" : ", asked for by " + who(g.requested_by)) + (g.reason_code ? ". Reason: " + esc(g.reason_code) : "") + "</span></div>" +
      rows(g.entries.map(function (e) { return row(noteName(e.id, e.title, false)); }), "forgotten:" + g.id) +
      '<div class="app-actions">' + button("Restore", "restore", { id: g.id }, "", "Restore " + (g.entries.length === 1 ? g.entries[0].title || g.entries[0].id : many(g.entries.length, "note") + " with " + (g.entries[0].title || g.entries[0].id))) + "</div></article>";
  }
  function past(r) {
    var how = { completed: "done", confirmed: "done", canceled: "canceled" }[r.state] || r.state;
    return row(esc(titleOf(r, r.notes || 0)) + ": " + esc(how) + ' <small class="cl-hint">' + "asked for by " + who(r.requested_by) + "</small>", '<span class="cl-hint">' + time(r.finished_at || r.created_at) + "</span>");
  }

  function html() {
    var asked = ofState("pending_confirmation"), stopped = ofState("needs_attention"), running = ofState("running");
    var done = requests.filter(function (r) { return OPEN.indexOf(r.state) < 0; }), box = archive(), n = asked.length + stopped.length + (lost().length ? 1 : 0);
    return section("cu-wait", "Waiting on you", n, "", box + stopped.map(working).join("") + asked.map(waiting).join("") + (n || box ? "" : '<p class="cl-hint">Nothing. When an agent asks to forget or erase notes, you decide it here.</p>')) +
      (running.length ? section("cu-run", "Erasing now", running.length, "", running.map(working).join("") + '<div class="app-actions">' + button("Check again", "refresh", {}) + "</div>") : "") +
      section("cu-masks", "Hidden words", masks.length, "Agents read [redacted] in place of these words. The note itself is unchanged. Revert shows them the words again." + (masks.length >= 1000 ? " Only the latest 1000 are listed." : ""),
        masked() || '<p class="cl-hint">None.</p>') +
      section("cu-forgotten", "Forgotten notes", forgotten.length, "Agents don't see these. Restore gives them back." + (forgotten.length >= 500 ? " Only the latest 500 are listed." : ""),
        forgotten.map(hidden).join("") || '<p class="cl-hint">None.</p>') +
      '<details class="ac-more" data-keep="past"><summary>Earlier requests</summary>' + (done.length ? rows(done.map(past), "past-more") : '<p class="cl-hint">None yet.</p>') + "</details>";
  }

  // ---------------------------------------------------------------- presses
  /** Whether an answer never came, or says nothing of what happened: the change may be there all the same. A missing sign-in was sent nothing. */
  var unknown = function (err) { return err.status ? err.status >= 500 : ["Unauthorized", "Sign in required."].indexOf(err.message) < 0; };
  /** Sends one decision and loads what is there now, also when nobody can say whether it went through. Nothing is sent again. */
  async function send(path, body, done) {
    var late = null, blind = "The page couldn't refresh. Reload it.";
    sure = "";
    try {
      await ui.api(path, { method: "POST", body: JSON.stringify(body) });
    } catch (err) {
      var said = String(err.message).replace(/^[a-z]+(_[a-z]+)+: /, "");
      if (err.status === 404) late = ["That is gone. This is what is there now.", "That is gone. " + blind];
      // A press whose answer was lost comes back as this one too, so it can't say that nothing was changed.
      else if (err.status === 409 && /^stale_job_state/.test(err.message)) {
        late = ["This changed since you opened the page. Check the refreshed state before trying again.", "This changed since you opened the page. " + blind];
      } else if (err.status === 409 || err.data && err.data.failed_batches) {
        late = ["Nothing was changed. " + said.charAt(0).toUpperCase() + said.slice(1), "Nothing was changed, and the page couldn't refresh. Reload it."];
      } else if (unknown(err)) {
        late = ["No clear answer came back, so this may have gone through or not. Check the refreshed state before trying again.", "No clear answer came back, so this may have gone through or not. " + blind];
      } else throw err;
    }
    try {
      await load();
    } catch (err) {
      return { kind: "warn", text: late ? late[1] : "Saved, but the page couldn't refresh. Reload it." };
    }
    return late ? { kind: "warn", text: late[0] } : { kind: "ok", text: done };
  }

  async function act(name, d) {
    var at = REQUESTS + "/" + encodeURIComponent(d.id || ""), r = requests.filter(function (x) { return x.id === d.id; })[0];
    if (name === "ask") sure = d.key;
    else if (name === "unask") sure = "";
    else if (name === "refresh") await load();
    else if (name === "confirm" && r) {
      return send(at + "/confirm", { expected_chain_hash: d.hash }, r.kind === "forget" ? "Forgotten. Your agents don't see it any more." : "Confirmed. The notes are done now, and messages, logs and archived copies follow in the background.");
    } else if (name === "cancel" && r) return send(at + "/cancel", {}, "Rejected. Nothing was changed.");
    else if (name === "retry" && r) return send(at + "/retry", {}, "Started again.");
    else if (name === "quarantine") return send(REQUESTS + "/quarantine", { batches: d.batches.split(" ") }, "Deleted what couldn't be read.");
    else if (name === "revert") return send("/me/amnestics/" + encodeURIComponent(d.id) + "/revert", {}, "Reverted. Your agents read these words again.");
    else if (name === "restore") return send("/me/forgotten/" + encodeURIComponent(d.id) + "/restore", {}, "Restored. Your agents see it again.");
    return null;
  }

  return { load: load, html: html, act: act };
}
