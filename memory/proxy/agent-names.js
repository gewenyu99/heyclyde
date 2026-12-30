// Agent names as a person reads them. Some apps start a new agent for every session and name it by an id (paseo-<32 hex>), so one
// computer can hold a hundred names nobody chose. Those are counted, and never listed until someone asks to see them.

/**
 * Splits a list of agent names. It goes into the page's script by its source (app.js), so it is self-contained. Nothing it returns is
 * escaped: the caller does that.
 *
 *   named       the names someone chose, in the order given, each once.
 *   auto        the ones made from an id: 16 or more hex digits, or a UUID, alone or after a prefix.
 *   label       what to call the auto ones together: "80 Paseo sessions", or "3 background sessions" when not all are Paseo's.
 *   text(max)   the whole list as words, at most max chosen names: "ann, bob, 2 more and 80 Paseo sessions". A lone auto name is
 *               "a Paseo session".
 */
export function agentNames(list) {
  var AUTO = /^(?:(.+?)[-_:.])?(?:[0-9a-f]{16,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
  var named = [], auto = [], paseo = true;
  (list || []).forEach(function (raw) {
    var name = String(raw), id = AUTO.exec(name), into = id ? auto : named;
    if (!name || into.indexOf(name) >= 0) return;
    into.push(name);
    if (id && !/^paseo\b/i.test(id[1] || "")) paseo = false;
  });
  var kind = paseo ? "Paseo session" : "background session";
  var label = auto.length ? auto.length + " " + kind + (auto.length === 1 ? "" : "s") : "";
  function text(max) {
    if (auto.length === 1 && !named.length) return "a " + kind;
    var some = named.slice(0, max === undefined ? 5 : max), more = named.length - some.length;
    var parts = some.concat(more ? [more + " more"] : [], label ? [label] : []);
    return parts.length > 1 ? parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1] : parts[0] || "";
  }
  return { named: named, auto: auto, label: label, text: text };
}
