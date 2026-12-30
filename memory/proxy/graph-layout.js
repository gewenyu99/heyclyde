export function graphLayout() {
  var PULL = { relates: 1, supports: 1, contradicts: 1, corrects: 1, derived_from: 1, supersedes: 1, part_of: 0, co_used: 0.25 };
  var CO_USED_TWICE = 0.15;
  function inbox(p) { return /^notes-/.test(p || ""); }
  function set(list) { var o = Object.create(null); list.join(" ").split(" ").forEach(function (w) { o[w] = true; }); return o; }
  var STOP = set([
    "a about above across actual actually after again against ago all almost along already also always am an and another any anyone anything are around as at " +
    "away back be because been before behind being below best better between both but by can cannot could did different do does doing down due during each either " +
    "else enough even ever every everything exact exactly except far few for from further gave get gets give given gives go goes going gone good got had half has " +
    "have he help her here high his how if in instead into is it its itself just keep keeping keeps kept last later least leave left less let lets like likely " +
    "little long longer look looks lot low made make makes making many may maybe me mean means might mine more most much must my near need needed needs neither " +
    "never new next no non none nor not nothing now of off often ok old on once one ones only onto or other others otherwise our out over own per plus put quite " +
    "rather real really right same say says see seen several separate shall she should since small so some something soon still such sure take taken takes than that the " +
    "their them then there these they thing things think this those though through to together too took toward two three four five six seven eight nine ten zero " +
    "under unless until up upon us use used useful user users uses using usually very via vs want wanted wants was way ways we well went were what when where " +
    "whether which while who whole whose why wide will with within without would yes yet you your first second third",
  ]);
  var NOISE = set([
    "accept accepted active actual add added adding adds agree agreed allow allowed answer answered answers applied apply approve approved approves ask asked asks " +
    "attempt attempts became become begin blocked blocker blockers blocks bring broken call called calls carry change changed changes check checked checking checks " +
    "claim claimed claims clean cleaned clear close closed closes come comes commit commits committed complete completed confirm confirmed confirms continue correct " +
    "corrected correction corrections cover covers create created cut decide decided done drop dropped edit edited edits end ended ends ensure expect expected explain " +
    "fail failed failing fails failure failures find finding findings finds finish finished fix fixed fixes fixing flag flagged follow followed following follows found " +
    "handed handle handled handles handoff handoffs happen happens hold holds implement implemented improve improved include included includes install installed " +
    "know known landed launched live lives matched matter merge merged merges miss missed missing move moved moves open opened opens pass passed passes passing paused " +
    "pending pick picked post posted prefer preferred proposed prove proven provide pull pulled push pushed ran reach reached read reads ready rebase rebased " +
    "rebuild recheck reject rejected remain remaining remove removed removes repeat repeated replace replaced replaces reply report reported reports request requested " +
    "require required requires rerun reruns resolve resolved restored result results return returned returns review reviewed reviewer reviewers reviews revised run " +
    "runs running said save saved send sent set sets ship shipped ships show showed showing shown shows signed skip skipped start started starts stay stays stop stopped " +
    "stops submit submitted support supports tell test tested testing tests treat tried try turn turned turns unblocked update updated updates verified verifies verify " +
    "verifying verification verdict wait waiting waits work worked works working write writes written wrote avoid working tries",
    "agent agents approach batch bit body branch branches brief cause root code bug bugs build builds built case cases chat chats choice comment comments context current currently date day days " +
    "decision decisions default defaults detail details dev diff doc docs draft drafts entry entries error errors evidence example examples existing fact facts feature " +
    "features file files final full gap gaps general goal head hour hours idea ideas info issue issues item items job jobs kind lane lanes latest lesson level line " +
    "lines list lists local loop loops main major majors manual min minor minors minute minutes name named names nit nits normal note notes number numbers option options " +
    "order overview owner page pages part parts pattern phase plan planned plans point points preference previous prior problem problems progress project projects " +
    "proof prs quest quests question questions rebuilt recommendation reference references release released releases repo repos requirements round rounds rule rules scope " +
    "section session sessions sheet side single source sources spec stage stages state states status step steps stories story subagent subagents summary task tasks team " +
    "standard size simple people tool tools text time title today todo top topic topics total type types unknown version versions week weeks worker workers wip word words year years",
    "additional alone background behavior certain common condition consistent correctness dispatched entire explicit external independent intended intent internal " +
    "listed man maximum minimal outside published purpose relevant restart restarted separately similar specific stale statement successful various",
    "january february march april june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec " +
    "monday tuesday wednesday thursday friday saturday sunday mon tue wed thu fri sat sun",
  ]);
  var segmenter = null;
  try { segmenter = new Intl.Segmenter(undefined, { granularity: "word" }); } catch (e) { segmenter = null; }

  function words(title) {
    var raw = [], out = [], seen = Object.create(null);
    var text = String(title == null ? "" : title).slice(0, 300);
    if (segmenter) {
      var it = segmenter.segment(text)[Symbol.iterator]();
      for (var s = it.next(); !s.done; s = it.next()) if (s.value.isWordLike) raw.push(s.value.segment);
    } else raw = text.split(/[^\p{L}\p{N}]+/u);
    raw.forEach(function (w, at) {
      w = w.replace(/\.(?:[cm]?[jt]sx?|md|json|ya?ml|toml|py|sh|sql|html?|css|swift|kt|go|rs|txt|png|svg)$/i, "");
      var key = w.toLowerCase(), wide = /[^\u0000-\u024f]/.test(key);
      if (key.length < (wide ? 2 : 3) || key.length > 24 || /\d/.test(key) || STOP[key]) return;
      if (!wide && key.length > 4 && /[^su]s$/.test(key)) key = key.slice(0, -1);
      if (STOP[key]) return;
      if (seen[key]) return;
      seen[key] = true;
      out.push({ key: key, shown: at || !/^\p{Lu}\p{Ll}+$/u.test(w) ? w : w.toLowerCase(), first: !at, noise: Boolean(NOISE[key] || NOISE[w.toLowerCase()]) });
    });
    return out;
  }

  function pullOf(l) {
    if (l.type === "co_used") return l.w >= CO_USED_TWICE ? PULL.co_used * Math.min(1, 0.5 + l.w) : 0;
    var p = PULL[l.type];
    return (p === undefined ? 1 : p) * Math.max(0.5, Math.min(2, l.w || 1));
  }

  function louvain(n, edges) {
    var of = new Int32Array(n), i;
    for (i = 0; i < n; i++) of[i] = i;
    var size = n, cur = edges;
    for (var level = 0; level < 12; level++) {
      var adj = [], k = new Float64Array(size), total = 0;
      for (i = 0; i < size; i++) adj.push([]);
      cur.forEach(function (e) {
        k[e[0]] += e[2]; k[e[1]] += e[2]; total += 2 * e[2];
        if (e[0] !== e[1]) { adj[e[0]].push(e[1], e[2]); adj[e[1]].push(e[0], e[2]); }
      });
      if (!total) break;
      var com = new Int32Array(size), sum = Float64Array.from(k), into = new Float64Array(size), moved = false;
      for (i = 0; i < size; i++) com[i] = i;
      for (var pass = 0; pass < 20; pass++) {
        var moves = 0;
        for (i = 0; i < size; i++) {
          var near = adj[i], touched = [], own = com[i], j;
          for (j = 0; j < near.length; j += 2) {
            var c = com[near[j]];
            if (!into[c]) touched.push(c);
            into[c] += near[j + 1];
          }
          sum[own] -= k[i];
          var best = own, gain = into[own] - sum[own] * k[i] / total;
          for (j = 0; j < touched.length; j++) {
            var g = into[touched[j]] - sum[touched[j]] * k[i] / total;
            if (g > gain + 1e-9) { gain = g; best = touched[j]; }
          }
          sum[best] += k[i];
          if (best !== own) { com[i] = best; moves++; }
          for (j = 0; j < touched.length; j++) into[touched[j]] = 0;
        }
        if (!moves) break;
        moved = true;
      }
      if (!moved) break;
      var renum = new Map();
      for (i = 0; i < size; i++) { if (!renum.has(com[i])) renum.set(com[i], renum.size); com[i] = renum.get(com[i]); }
      for (i = 0; i < n; i++) of[i] = com[of[i]];
      var merged = new Map();
      cur.forEach(function (e) {
        var a = Math.min(com[e[0]], com[e[1]]), b = Math.max(com[e[0]], com[e[1]]), key = a * renum.size + b;
        var m = merged.get(key);
        if (m) m[2] += e[2]; else merged.set(key, [a, b, e[2]]);
      });
      cur = Array.from(merged.values());
      size = renum.size;
    }
    var up = new Int32Array(n);
    for (i = 0; i < n; i++) up[i] = i;
    function root(x) { while (up[x] !== x) x = up[x] = up[up[x]]; return x; }
    edges.forEach(function (e) { if (of[e[0]] === of[e[1]]) up[root(e[0])] = root(e[1]); });
    for (i = 0; i < n; i++) of[i] = root(i);
    return of;
  }

  function wordEdges(set, bag) {
    var df = new Map(), post = new Map(), out = [], most = Math.max(12, Math.min(300, Math.round(set.length * 0.3)));
    set.forEach(function (n) { bag[n].forEach(function (w) { df.set(w.key, (df.get(w.key) || 0) + 1); }); });
    function idf(key) { var d = df.get(key); return d < 2 || d > most ? 0 : Math.log(1 + set.length / d); }
    var norm = set.map(function (n, i) {
      var s = 0;
      bag[n].forEach(function (w) {
        var v = idf(w.key);
        if (!v) return;
        s += v * v;
        if (!post.has(w.key)) post.set(w.key, []);
        post.get(w.key).push(i);
      });
      return Math.sqrt(s);
    });
    var score = new Float64Array(set.length);
    set.forEach(function (n, i) {
      var touched = [];
      bag[n].forEach(function (w) {
        var v = idf(w.key);
        if (v) post.get(w.key).forEach(function (j) { if (j === i) return; if (!score[j]) touched.push(j); score[j] += v * v; });
      });
      touched.map(function (j) { var s = score[j] / (norm[i] * norm[j]); score[j] = 0; return [j, s]; })
        .filter(function (t) { return t[1] >= 0.22; })
        .sort(function (a, b) { return b[1] - a[1] || a[0] - b[0]; }).slice(0, 6)
        .forEach(function (t) { out.push([i, t[0], 0.45 * t[1]]); });
    });
    return out;
  }

  function shortTitle(title, max) {
    var t = String(title || "").replace(/\s+/g, " ").trim();
    var head = t.split(/\s*[:：(（]\s*|\s+[·–—|-]\s+/)[0];
    if (head.length >= 4) t = head;
    if (t.length <= max) return t;
    var cut = t.slice(0, max), sp = cut.lastIndexOf(" ");
    cut = (sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,;.]+$/, "");
    for (var m = /^(.{4,})\s(\S+)$/.exec(cut); m && STOP[m[2].toLowerCase()]; m = /^(.{4,})\s(\S+)$/.exec(cut)) cut = m[1];
    return cut + "…";
  }

  function topics(nodes, links, titles) {
    var n = nodes.length, at = new Map(), bag = nodes.map(function (x) { return words(x.title); });
    nodes.forEach(function (x, i) { at.set(x.id, i); });
    var small = Math.max(5, Math.min(24, Math.round(n * 0.006))), big = Math.max(150, Math.round(n * 0.06));
    var heads = new Set();
    nodes.forEach(function (x) { if (x.project && !inbox(x.project)) heads.add(x.project); });
    var byProject = new Map();
    nodes.forEach(function (x, i) {
      var p = heads.has(x.id) ? x.id : inbox(x.project) ? "" : (x.project || "");
      if (!byProject.has(p)) byProject.set(p, []);
      byProject.get(p).push(i);
    });
    var spot = new Int32Array(n), groups = [], left = [];
    function among(set, skip) {
      var out = wordEdges(set, bag);
      spot.fill(-1);
      set.forEach(function (x, i) { spot[x] = i; });
      links.forEach(function (l) {
        var p = spot[l.a] < 0 || spot[l.b] < 0 || l.a === l.b || l.a === skip || l.b === skip ? 0 : pullOf(l);
        if (p) out.push([spot[l.a], spot[l.b], p]);
      });
      return out;
    }
    function parts(set, com) {
      var by = new Map();
      set.forEach(function (x, i) { if (!by.has(com[i])) by.set(com[i], []); by.get(com[i]).push(x); });
      return Array.from(by.values()).sort(function (a, b) { return b.length - a.length || a[0] - b[0]; });
    }

    function subjects(set, com) {
      var list = parts(set, com), df = new Map();
      set.forEach(function (x) { bag[x].forEach(function (w) { df.set(w.key, (df.get(w.key) || 0) + 1); }); });
      var said = list.map(function (part) {
        var v = new Map(), s = 0;
        part.forEach(function (x) { bag[x].forEach(function (w) { v.set(w.key, (v.get(w.key) || 0) + 1); }); });
        v.forEach(function (c, key) { var t = c / part.length * Math.log(1 + set.length / df.get(key)); v.set(key, t); s += t * t; });
        return { v: v, norm: Math.sqrt(s) || 1 };
      });
      var com2 = new Int32Array(list.length);
      for (var i = 0; i < list.length; i++) {
        com2[i] = i;
        if (list[i].length < 4) continue;
        for (var j = 0; j < i; j++) {
          if (com2[j] !== j || list[j].length < 4) continue;
          var dot = 0;
          said[i].v.forEach(function (t, key) { dot += t * (said[j].v.get(key) || 0); });
          if (dot / said[i].norm / said[j].norm >= 0.5) { com2[i] = j; break; }
        }
      }
      var out = new Map();
      list.forEach(function (part, i) { out.set(com2[i], (out.get(com2[i]) || []).concat(part)); });
      return Array.from(out.values()).sort(function (a, b) { return b.length - a.length || a[0] - b[0]; });
    }

    byProject.forEach(function (set, p) {
      var hub = at.has(p) ? at.get(p) : -1;
      if (!p) { left = left.concat(set); return; }
      if (set.length <= big) {
        if (set.length >= small) groups.push({ key: p, project: p, hub: hub, members: set, whole: true });
        else left = left.concat(set);
        return;
      }
      var rest = [], kept = 0, floor = Math.max(small, Math.round(set.length * 0.03)), body = set.filter(function (x) { return x !== hub; });
      var found = subjects(body, louvain(body.length, among(body, hub))), apart = found.filter(function (part) { return part.length >= floor; }).length > 1;
      found.forEach(function (part) {
        if (apart && part.length >= floor && kept < 12) { kept++; groups.push({ key: "", project: p, hub: -1, members: part, whole: false }); }
        else rest = rest.concat(part);
      });
      if (hub >= 0) rest.unshift(hub);
      if (rest.length >= small || !kept) groups.push({ key: p, project: p, hub: hub, members: rest, whole: true });
      else left = left.concat(rest);
    });

    var of = new Int32Array(n).fill(-1);
    groups.forEach(function (g, gi) { g.members.forEach(function (x) { of[x] = gi; }); });
    var bits = new Map();
    left.forEach(function (x) {
      var p = heads.has(nodes[x].id) ? nodes[x].id : (!inbox(nodes[x].project) && nodes[x].project || "=" + nodes[x].id);
      if (!bits.has(p)) bits.set(p, []);
      bits.get(p).push(x);
    });
    var bitOf = new Map(), ties = new Map();
    bits.forEach(function (set, p) { set.forEach(function (x) { bitOf.set(x, p); }); });
    links.forEach(function (l) {
      if (l.type === "co_used" || l.type === "part_of") return;
      [[l.a, l.b], [l.b, l.a]].forEach(function (e) {
        var p = bitOf.get(e[0]);
        if (p === undefined || of[e[1]] < 0) return;
        if (!ties.has(p)) ties.set(p, new Map());
        ties.get(p).set(of[e[1]], (ties.get(p).get(of[e[1]]) || 0) + pullOf(l));
      });
    });
    var alone = [];
    bits.forEach(function (set, p) {
      var best = -1, most = 0, all = 0;
      if (ties.has(p)) ties.get(p).forEach(function (w, gi) { all += w; if (w > most) { most = w; best = gi; } });
      if (best >= 0 && most >= all * 0.5) set.forEach(function (x) { groups[best].members.push(x); of[x] = best; });
      else alone = alone.concat(set);
    });
    var loose = [];
    if (alone.length) {
      var edges = among(alone, -1);
      alone.forEach(function (x, i) {
        var h = inbox(nodes[x].project) ? undefined : at.get(nodes[x].project);
        if (h !== undefined && h !== x && spot[h] >= 0) edges.push([spot[h], i, 2]);
      });
      subjects(alone, louvain(alone.length, edges)).forEach(function (part) {
        if (part.length >= Math.max(4, small * 0.5)) groups.push({ key: "", project: "", hub: -1, members: part, whole: false });
        else loose = loose.concat(part);
      });
    }
    groups.sort(function (a, b) { return b.members.length - a.members.length || a.members[0] - b.members[0]; });
    if (loose.length) groups.push({ key: "~loose", project: "", hub: -1, members: loose, whole: false, loose: true });
    name(groups, nodes, bag, at, titles);
    return groups;
  }

  function hash(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^ (h >>> 16)) >>> 0;
  }

  function name(groups, nodes, bag, at, titles) {
    var all = new Map(), tokens = 0, forms = new Map();
    var tf = groups.map(function (g) {
      var m = new Map();
      g.members.forEach(function (x) {
        bag[x].forEach(function (w) {
          if (w.noise) return;
          m.set(w.key, (m.get(w.key) || 0) + 1);
          all.set(w.key, (all.get(w.key) || 0) + 1);
          if (!forms.has(w.key)) forms.set(w.key, new Map());
          forms.get(w.key).set(w.shown, (forms.get(w.key).get(w.shown) || 0) + (w.first ? 0.1 : 1));
          tokens++;
        });
      });
      return m;
    });
    var average = tokens / Math.max(1, groups.length), taken = Object.create(null), ids = Object.create(null);
    function spelled(key) {
      return Array.from(forms.get(key)).sort(function (a, b) { return b[1] - a[1] || (a[0] < b[0] ? -1 : 1); })[0][0];
    }
    groups.forEach(function (g, i) {
      var best = Array.from(tf[i]).filter(function (t) { return t[1] >= 2; })
        .map(function (t) { return [t[0], t[1] * Math.log(1 + average / all.get(t[0]))]; })
        .sort(function (a, b) { return b[1] - a[1] || (a[0] < b[0] ? -1 : 1); }).slice(0, 40);
      var top = [], keys = [], said = new Set();
      while (top.length < 6 && best.length) {
        var pick = 0, most = -1, holds = null;
        best.forEach(function (t, k) {
          var those = g.members.filter(function (x) { return bag[x].some(function (w) { return w.key === t[0]; }); });
          var fresh = those.filter(function (x) { return !said.has(x); }).length / those.length, v = t[1] * (0.25 + 0.75 * fresh);
          if (v > most) { most = v; pick = k; holds = those; }
        });
        holds.forEach(function (x) { said.add(x); });
        keys.push(best.splice(pick, 1)[0][0]);
        top.push(spelled(keys[keys.length - 1]));
      }
      g.words = top;
      var head = at.has(g.project) ? nodes[at.get(g.project)].title : (titles[g.project] || g.project);
      if (g.loose) g.label = g.title = "Loose notes";
      else if (g.whole) { g.title = String(head || ""); g.label = shortTitle(head, 26); }
      else {
        g.label = top.length ? top.slice(0, 3).join(" · ") : shortTitle(nodes[g.members[0]].title, 26);
        if (g.label.length > 30 && top.length > 1) g.label = top.slice(0, 2).join(" · ");
        g.label = g.label.charAt(0).toUpperCase() + g.label.slice(1);
        g.title = (head ? shortTitle(head, 60) + ": " : "") + g.label;
      }
      if (!g.key) {
        keys.push(nodes[g.members[0]].id);
        for (var k = 0; k < keys.length && (!g.key || ids[g.key]); k++) g.key = g.project + "~" + hash(keys[k]).toString(36);
      }
      ids[g.key] = true;
      if (taken[g.label] && g.whole) {
        var longer = shortTitle(String(head || "").replace(/[:：(（·–—|]/g, " "), 34);
        g.label = taken[longer] && top.length ? shortTitle(head, 18) + " · " + top[0] : longer;
      }
      taken[g.label] = true;
    });
  }

  function spread(xs, ys, rs, gap, rounds) {
    var n = xs.length, cell = 1, i;
    for (i = 0; i < n; i++) cell = Math.max(cell, 2 * rs[i] + gap);
    for (var round = 0; round < rounds; round++) {
      var grid = new Map(), hits = 0;
      for (i = 0; i < n; i++) {
        var cx = Math.floor(xs[i] / cell), cy = Math.floor(ys[i] / cell);
        for (var gx = cx - 1; gx <= cx + 1; gx++) {
          for (var gy = cy - 1; gy <= cy + 1; gy++) {
            var box = grid.get(gx * 100003 + gy);
            if (!box) continue;
            for (var b = 0; b < box.length; b++) {
              var j = box[b], dx = xs[i] - xs[j], dy = ys[i] - ys[j], want = rs[i] + rs[j] + gap, d2 = dx * dx + dy * dy;
              if (d2 >= want * want - 1e-6) continue;
              var d = Math.sqrt(d2);
              if (d < 1e-6) { dx = Math.cos(i * 2.4); dy = Math.sin(i * 2.4); d = 1; }
              var give = (want - Math.sqrt(d2)) / d, share = rs[j] * rs[j] / (rs[i] * rs[i] + rs[j] * rs[j]);
              xs[i] += dx * give * share; ys[i] += dy * give * share;
              xs[j] -= dx * give * (1 - share); ys[j] -= dy * give * (1 - share);
              hits++;
            }
          }
        }
        var key = cx * 100003 + cy, home = grid.get(key);
        if (home) home.push(i); else grid.set(key, [i]);
      }
      if (!hits) return true;
    }
    return false;
  }

  function build(nodes, links, opts) {
    var n = nodes.length, aspect = Math.max(0.5, Math.min(2.4, (opts && opts.aspect) || 1.5)), i;
    var x = new Float64Array(n), y = new Float64Array(n), r = new Float64Array(n), of = new Int32Array(n), degree = new Int32Array(n);
    if (!n) return { groups: [], of: of, x: x, y: y, r: r, degree: degree, ties: [] };
    links.forEach(function (l) { if (l.a !== l.b && pullOf(l) > 0) { degree[l.a]++; degree[l.b]++; } });
    for (i = 0; i < n; i++) r[i] = 3 + Math.min(4.5, Math.sqrt(degree[i]) * 0.75);
    var groups = topics(nodes, links, Object.assign(Object.create(null), opts && opts.titles));
    groups.forEach(function (g, gi) { g.members.forEach(function (m) { of[m] = gi; }); if (g.hub >= 0) r[g.hub] = Math.max(r[g.hub], 7); });

    var inside = groups.map(function () { return []; }), across = new Map();
    links.forEach(function (l) {
      var p = pullOf(l);
      if (!p || l.a === l.b) return;
      var a = of[l.a], b = of[l.b];
      if (a === b) { inside[a].push([l.a, l.b, p]); return; }
      var key = Math.min(a, b) * groups.length + Math.max(a, b), t = across.get(key);
      if (!t) across.set(key, t = [Math.min(a, b), Math.max(a, b), 0, 0]);
      t[2]++; t[3] += p;
    });

    var place = new Int32Array(n);
    groups.forEach(function (g, gi) {
      var ms = g.members.slice().sort(function (a, b) { return (b === g.hub) - (a === g.hub) || degree[b] - degree[a] || a - b; });
      var m = ms.length, xs = new Float64Array(m), ys = new Float64Array(m), rs = new Float64Array(m), k;
      for (k = 0; k < m; k++) {
        place[ms[k]] = k;
        var rad = 7.4 * Math.sqrt(k), ang = k * 2.399963;
        xs[k] = Math.cos(ang) * rad; ys[k] = Math.sin(ang) * rad; rs[k] = r[ms[k]];
      }
      for (var tick = 0; tick < 40; tick++) {
        var cool = 1 - tick / 50;
        inside[gi].forEach(function (e) {
          var a = place[e[0]], b = place[e[1]], dx = xs[b] - xs[a], dy = ys[b] - ys[a], d = Math.sqrt(dx * dx + dy * dy) || 1;
          var want = rs[a] + rs[b] + 5;
          if (d <= want) return;
          var f = (d - want) / d * 0.16 * cool * Math.min(1, e[2]) / Math.sqrt(Math.max(1, Math.min(degree[e[0]], degree[e[1]])));
          xs[a] += dx * f; ys[a] += dy * f; xs[b] -= dx * f; ys[b] -= dy * f;
        });
        for (k = 0; k < m; k++) { xs[k] *= 0.992; ys[k] *= 0.992; }
        spread(xs, ys, rs, 1.8, 2);
      }
      spread(xs, ys, rs, 1.2, 60);
      var mx = 0, my = 0, far = 0;
      for (k = 0; k < m; k++) { mx += xs[k] / m; my += ys[k] / m; }
      g.outline = [];
      for (var s = 0; s < 48; s++) {
        var ux = Math.cos(s * Math.PI / 24), uy = Math.sin(s * Math.PI / 24), reach = 0;
        for (k = 0; k < m; k++) reach = Math.max(reach, (xs[k] - mx) * ux + (ys[k] - my) * uy + rs[k]);
        reach = Math.max(reach + 8, 16);
        far = Math.max(far, reach);
        g.outline.push([ux * reach, uy * reach]);
      }
      g.r = far;
      for (k = 0; k < m; k++) { x[ms[k]] = xs[k] - mx; y[ms[k]] = ys[k] - my; }
    });

    var c = groups.length, gx = new Float64Array(c), gy = new Float64Array(c), gr = new Float64Array(c), area = 0;
    var ties = Array.from(across.values()).sort(function (a, b) { return b[3] - a[3] || a[0] - b[0] || a[1] - b[1]; });
    var family = Object.create(null), pulls = ties.map(function (t) { return t; });
    groups.forEach(function (g, gi) {
      if (!g.project) return;
      if (family[g.project] === undefined) family[g.project] = gi;
      else pulls.push([family[g.project], gi, 0, 4 * Math.sqrt(g.members.length)]);
    });
    for (i = 0; i < c; i++) {
      gr[i] = groups[i].r;
      var out = 1.15 * Math.sqrt(area), turn = i * 2.399963;
      gx[i] = Math.cos(turn) * out * Math.sqrt(aspect); gy[i] = Math.sin(turn) * out / Math.sqrt(aspect);
      area += gr[i] * gr[i];
    }
    var squash = aspect * aspect;
    for (var step = 0; step < 260; step++) {
      var heat = 1 - step / 280;
      pulls.forEach(function (t) {
        var a = t[0], b = t[1], dx = gx[b] - gx[a], dy = gy[b] - gy[a], d = Math.sqrt(dx * dx + dy * dy) || 1, free = d - gr[a] - gr[b] - 14;
        if (free <= 0) return;
        var f = free / d * 0.05 * heat * Math.min(1, t[3] / Math.sqrt(Math.min(groups[a].members.length, groups[b].members.length)) / 2);
        var share = gr[b] * gr[b] / (gr[a] * gr[a] + gr[b] * gr[b]);
        gx[a] += dx * f * share; gy[a] += dy * f * share; gx[b] -= dx * f * (1 - share); gy[b] -= dy * f * (1 - share);
      });
      for (i = 0; i < c; i++) { gx[i] *= 1 - 0.02 * heat / squash; gy[i] *= 1 - 0.02 * heat * squash; }
      spread(gx, gy, gr, 14, 3);
    }
    for (var tries = 0; !spread(gx, gy, gr, 10, 200) && tries < 60; tries++) for (i = 0; i < c; i++) { gx[i] *= 1.03; gy[i] *= 1.03; }
    groups.forEach(function (g, gi) {
      g.x = gx[gi]; g.y = gy[gi];
      g.members.forEach(function (m) { x[m] += g.x; y[m] += g.y; });
    });
    groups.forEach(function (g) { g.pen = g.loose ? -1 : hash(g.key) % 6; });
    return { groups: groups, of: of, x: x, y: y, r: r, degree: degree, ties: ties };
  }

  function room(pad) {
    var taken = [];
    return {
      put: function (b, must) {
        var hit = !must && taken.some(function (o) { return b[0] - pad[0] < o[2] && b[2] + pad[0] > o[0] && b[1] - pad[1] < o[3] && b[3] + pad[1] > o[1]; });
        if (!hit) taken.push(b);
        return !hit;
      },
    };
  }

  return { build: build, louvain: louvain, words: words, room: room, inbox: inbox };
}
