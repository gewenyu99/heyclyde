export const GRAPH_CSS = `
.gr-shell{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:16px;align-items:stretch}
.gr-toolbar{padding:12px 16px}
.gr-toolbar-top{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.gr-search-wrap{position:relative;flex:1 1 240px;min-width:200px}
.gr-results{position:absolute;left:0;right:0;top:100%;margin-top:4px;z-index:20;display:grid;max-height:260px;overflow:auto;border:1px solid var(--cl-ink);border-radius:var(--cl-radius-md);background:var(--cl-paper-1);box-shadow:var(--cl-shadow-2)}
.gr-res-btn{appearance:none;border:0;border-top:1px dashed var(--cl-rule);background:transparent;text-align:left;padding:9px 12px;cursor:pointer;display:grid;gap:2px;font:var(--cl-text-small);color:var(--cl-ink)}
.gr-res-btn:first-child{border-top:0}
.gr-res-btn:hover,.gr-res-btn:focus-visible{background:var(--cl-sticky);outline:none}
.gr-res-meta{font:var(--cl-text-mono);font-size:11px;color:var(--cl-ink-3)}
.gr-more summary{cursor:pointer;font:var(--cl-text-small);color:var(--cl-ink-2)}
.gr-more[open] summary{margin-bottom:8px}
.gr-filters{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.gr-chip-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--cl-edge);border-radius:var(--cl-radius-pill);background:var(--cl-paper-0);color:var(--cl-ink-3);font:600 11.5px/1.2 var(--cl-font-mono);cursor:pointer}
.gr-chip-btn.is-on{border-color:var(--cl-ink);background:var(--cl-paper-1);color:var(--cl-ink)}
.gr-chip-btn[data-edge-type]:not(.is-on){text-decoration:line-through}
.gr-dot{width:9px;height:9px;border-radius:50%;display:inline-block;flex:none;background:var(--cl-pen-graphite)}
.gr-dot--relates,.gr-dot--pen0{background:var(--cl-pen-blue)}.gr-dot--supports,.gr-dot--pen1{background:var(--cl-pen-green)}
.gr-dot--contradicts,.gr-dot--pen3{background:var(--cl-pen-red)}.gr-dot--supersedes,.gr-dot--pen2{background:var(--cl-pen-amber)}
.gr-dot--part_of,.gr-dot--pen4{background:var(--cl-pen-violet)}.gr-dot--derived_from,.gr-dot--pen5{background:var(--cl-pen-teal)}
.gr-dot--corrects{background:var(--cl-pen-amber)}
.gr-wrap{position:relative;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-xl);background:var(--cl-paper-1);overflow:hidden;min-width:0}
.gr-zoom{position:absolute;right:12px;top:12px;z-index:5;display:flex;gap:6px}
.gr-map{display:block;width:100%;height:clamp(440px,calc(100vh - 372px),860px);cursor:grab;user-select:none;-webkit-user-select:none;touch-action:none}
.gr-map.is-panning{cursor:grabbing}.gr-map.is-over{cursor:pointer}
.gr-map:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--cl-carbon)}
.gr-inspector{display:flex;flex-direction:column;gap:12px;padding:16px;min-height:0;min-width:0}
.gr-fill{position:relative;min-width:0}
.gr-fill>.gr-inspector{position:absolute;inset:0;overflow:auto}
.gr-inspector>*{flex:none}
.gr-inspector h2{margin:0;font:var(--cl-text-title-3);overflow-wrap:anywhere}
.gr-inspector h2:focus{outline:none}
.gr-view-toggle{display:inline-flex;gap:4px}
.gr-view-toggle .cl-btn[aria-pressed="true"]{background:var(--cl-ink);border-color:var(--cl-ink);color:var(--cl-on-ink)}
.gr-rows{display:grid;gap:2px;margin:0 -8px}
.gr-row{appearance:none;border:0;border-radius:var(--cl-radius-sm);background:none;padding:6px 8px;display:flex;align-items:center;gap:9px;text-align:left;cursor:pointer;font:var(--cl-text-small);color:var(--cl-ink);min-width:0;touch-action:manipulation}
.gr-row span:nth-last-child(2){flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gr-row code{flex:none;font:var(--cl-text-mono);font-size:11px;color:var(--cl-ink-3)}
.gr-row:hover,.gr-row.is-over{background:var(--cl-sticky)}
.gr-row:focus-visible,.gr-list-btn:focus-visible{outline:none;box-shadow:var(--cl-focus)}
.gr-back{justify-self:start;align-self:flex-start}
.gr-list{padding:12px;display:grid;gap:8px;max-height:max(440px,calc(100vh - 372px));overflow:auto}
.gr-list-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border:1px solid var(--cl-rule);border-radius:var(--cl-radius-md);background:var(--cl-paper-1)}
.gr-list-row.is-selected{border-color:var(--cl-carbon);background:var(--cl-carbon-wash)}
.gr-list-btn{appearance:none;border:0;background:none;padding:0;display:inline-flex;align-items:center;min-height:24px;text-align:left;cursor:pointer;font:600 13.5px/1.3 var(--cl-font-sans);color:var(--cl-ink);touch-action:manipulation;border-radius:var(--cl-radius-xs)}
.gr-skel{padding:16px}
.gr-ins-body{margin:0;font:var(--cl-text-small);color:var(--cl-ink-2);white-space:pre-wrap;overflow-wrap:anywhere}
@media (max-width:1040px){.gr-shell{grid-template-columns:minmax(0,1fr)}.gr-fill>.gr-inspector{position:static;max-height:none}}
@media (max-width:720px){.gr-map{height:max(340px,54vh);height:max(340px,54dvh)}.gr-toolbar-top .cl-field:not(.gr-search-wrap){flex:1 1 130px}}
@media (max-width:720px),(pointer:coarse){.gr-row{min-height:44px}.gr-more summary{min-height:44px;display:flex;align-items:center}.gr-more[open] summary{margin-bottom:0}}
`;

export function graphClient(ui) {
  var esc = ui.esc, layout = ui.layout;
  var EDGE_TYPES = ["relates", "supports", "contradicts", "supersedes", "corrects", "derived_from", "part_of", "co_used"];
  var QUIET = { part_of: true, co_used: true };
  var PATTERNS = ["decisions", "projects", "preferences", "observations", "references", "recommendations", "reactions"];
  var PENS = ["blue", "green", "amber", "red", "violet", "teal"];
  var TYPE_PEN = { relates: "blue", supports: "green", contradicts: "red", supersedes: "amber", corrects: "amber", part_of: "violet", derived_from: "teal", co_used: "graphite" };
  var LIST_MAX = 200;
  var el = function (id) { return document.getElementById(id); };
  var many = function (n, one) { return Number(n).toLocaleString("en-US") + " " + one + (n === 1 ? "" : "s"); };
  var on = function (node, name, fn, opts) { if (node && typeof node.addEventListener === "function") node.addEventListener(name, fn, opts); };
  var toggle = function (node, cls, yes) { if (node && node.classList) node.classList.toggle(cls, yes); };

  async function render(root) {
    var sp = new URLSearchParams(location.search), shown = {};
    EDGE_TYPES.forEach(function (t) { shown[t] = !QUIET[t]; });
    var state = {
      center: sp.get("center") || "", topicKey: sp.get("topic") || "", pattern: PATTERNS.indexOf(sp.get("pattern")) >= 0 ? sp.get("pattern") : "",
      hidden: sp.get("pruned") === "1", mode: sp.get("view") === "list" ? "list" : "graph",
    };
    var data = null;
    var map = null;
    var topic = -1, note = -1, overTopic = -1, overNote = -1;
    var cam = { k: 1, x: 0, y: 0 }, size = { w: 0, h: 0 }, fitK = 1, frame = 0, glide = 0, ink = null, bodies = Object.create(null), loadSeq = 0, searchSeq = 0;

    root.innerHTML =
      '<section class="cl-card gr-toolbar">' +
        '<div class="gr-toolbar-top">' +
          '<div class="cl-field gr-search-wrap"><label for="g-search">Find a note</label>' +
            '<input id="g-search" class="cl-input" autocomplete="off" placeholder="Search by title or id..." role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="g-results">' +
            '<div id="g-results" class="gr-results is-hidden" role="listbox"></div>' +
            '<div id="g-search-err" class="cl-hint cl-error is-hidden" role="alert" aria-live="polite"></div>' +
          "</div>" +
          '<div class="cl-field"><label for="g-pattern">Kind</label><select id="g-pattern" class="cl-select"><option value="">All kinds</option>' +
            PATTERNS.map(function (p) { return '<option value="' + p + '">' + p + "</option>"; }).join("") + "</select></div>" +
          '<div class="gr-view-toggle" role="group" aria-label="View mode">' +
            '<button type="button" class="cl-btn cl-btn--sm" id="g-mode-graph" aria-pressed="' + (state.mode === "graph") + '">Map</button>' +
            '<button type="button" class="cl-btn cl-btn--sm" id="g-mode-list" aria-pressed="' + (state.mode === "list") + '">List</button>' +
          "</div>" +
        "</div>" +
      "</section>" +
      '<div id="g-status" class="cl-hint" role="status" aria-live="polite">Loading your notes...</div>' +
      '<div class="gr-shell" id="g-shell">' +
        '<div class="gr-wrap" id="g-canvas-wrap">' +
          '<div id="g-zoom" class="gr-zoom is-hidden">' +
            '<button type="button" class="cl-btn cl-btn--sm" id="g-zin" aria-label="Zoom in">+</button>' +
            '<button type="button" class="cl-btn cl-btn--sm" id="g-zout" aria-label="Zoom out">-</button>' +
            '<button type="button" class="cl-btn cl-btn--sm" id="g-fit">Fit</button>' +
          "</div>" +
          '<div id="g-canvas" aria-busy="true"><div class="gr-skel app-grid">' + ui.skelCards(3, 3) + "</div></div>" +
        "</div>" +
        '<div class="gr-fill"><aside class="cl-card gr-inspector" id="g-inspector" aria-label="Topics and selected note"></aside></div>' +
      "</div>" +
      '<details class="gr-more" id="g-more"><summary>Links and hidden notes</summary><div class="gr-filters" id="g-edge-filters">' +
        EDGE_TYPES.map(function (t) {
          return '<button type="button" class="gr-chip-btn' + (shown[t] ? " is-on" : "") + '" data-edge-type="' + t + '" aria-pressed="' + shown[t] + '"><span class="gr-dot gr-dot--' + t + '"></span>' + t + "</button>";
        }).join("") +
        '<label id="g-pruned-lbl" class="gr-chip-btn' + (state.hidden ? " is-on" : "") + '" for="g-pruned"><input id="g-pruned" type="checkbox"' + (state.hidden ? " checked" : "") + "> replaced and pruned notes</label>" +
      "</div></details>";

    var searchEl = el("g-search"), resultsEl = el("g-results"), errEl = el("g-search-err"), patEl = el("g-pattern"), hiddenEl = el("g-pruned");
    patEl.value = state.pattern;
    hiddenEl.checked = state.hidden;
    if (typeof matchMedia === "function" && matchMedia("(min-width:721px)").matches) el("g-more").open = true;

    function syncUrl() {
      var qs = new URLSearchParams();
      if (state.center) qs.set("center", state.center);
      else if (topic >= 0) qs.set("topic", map.groups[topic].key);
      if (state.pattern) qs.set("pattern", state.pattern);
      if (state.hidden) qs.set("pruned", "1");
      if (state.mode === "list") qs.set("view", "list");
      var s = qs.toString();
      ui.replaceUrl("/graph" + (s ? "?" + s : ""));
    }

    function read(d) {
      var nodes = d.nodes || [], at = new Map(), links = [];
      nodes.forEach(function (n, i) { at.set(n.id, i); });
      if (d.links) d.links.forEach(function (l) { links.push({ a: l[0], b: l[1], type: d.edge_types[l[2]] || "relates", w: l[3] }); });
      else (d.edges || []).forEach(function (e) {
        if (at.has(e.src) && at.has(e.dst)) links.push({ a: at.get(e.src), b: at.get(e.dst), type: e.type, w: e.weight == null ? 1 : Number(e.weight) });
      });
      return { nodes: nodes, links: links, total: d.total_notes || nodes.length };
    }

    function arrange() {
      var old = {}, index = new Int32Array(data.nodes.length).fill(-1), nodes = [], titles = Object.create(null), heads = Object.create(null);
      data.links.forEach(function (l) { if (l.type === "supersedes") old[l.b] = true; });
      data.nodes.forEach(function (n) { if (n.project) heads[n.project] = true; });
      data.nodes.forEach(function (n, i) {
        if (heads[n.id]) titles[n.id] = n.title;
        var gone = old[i] || Number(n.confidence) < 0.15;
        if (n.id !== state.center && n.pattern === "projects" && layout.inbox(n.id)) return;
        if (n.id !== state.center && ((gone && !state.hidden) || (state.pattern && n.pattern !== state.pattern))) return;
        index[i] = nodes.length;
        nodes.push({ id: n.id, title: n.title || n.id, pattern: n.pattern || n.kind || "other", project: n.project || "", confidence: n.confidence, gone: gone, body: n.body });
      });
      var links = [];
      data.links.forEach(function (l) {
        var a = index[l.a], b = index[l.b];
        if (a >= 0 && b >= 0 && a !== b) links.push({ a: a, b: b, type: EDGE_TYPES.indexOf(l.type) >= 0 ? l.type : "relates", w: l.w });
      });
      measure();
      map = layout.build(nodes, links, { aspect: size.w && size.h ? size.w / size.h : 1.5, titles: titles });
      map.nodes = nodes;
      map.links = links;
      map.brief = [];
      map.titles = titles;
      map.at = new Map(nodes.map(function (n, i) { return [n.id, i]; }));
      map.adj = nodes.map(function () { return []; });
      links.forEach(function (l) { map.adj[l.a].push({ i: l.b, type: l.type }); map.adj[l.b].push({ i: l.a, type: l.type }); });
      map.grid = new Map();
      nodes.forEach(function (_, i) {
        var key = Math.floor(map.x[i] / 40) * 100003 + Math.floor(map.y[i] / 40);
        if (map.grid.has(key)) map.grid.get(key).push(i); else map.grid.set(key, [i]);
      });
      map.byDegree = nodes.map(function (_, i) { return i; }).sort(function (a, b) { return map.degree[b] - map.degree[a] || a - b; });
      note = state.center && map.at.has(state.center) ? map.at.get(state.center) : -1;
      topic = note >= 0 ? map.of[note] : map.groups.findIndex(function (g) { return g.key === state.topicKey; });
      overNote = overTopic = -1;
    }

    function measure() {
      var cv = el("g-map"), box = cv && typeof cv.getBoundingClientRect === "function" ? cv.getBoundingClientRect() : null;
      if (box && box.width) size = { w: box.width, h: box.height };
    }
    function framing(x0, y0, x1, y1, pad, most) {
      var k = Math.min((size.w - 2 * pad) / Math.max(1, x1 - x0), (size.h - 2 * pad) / Math.max(1, y1 - y0), most);
      return { k: k, x: size.w / 2 - k * (x0 + x1) / 2, y: size.h / 2 - k * (y0 + y1) / 2 };
    }
    function whole() {
      var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      map.groups.forEach(function (g) { x0 = Math.min(x0, g.x - g.r); y0 = Math.min(y0, g.y - g.r); x1 = Math.max(x1, g.x + g.r); y1 = Math.max(y1, g.y + g.r); });
      var strip = size.w < 500 ? 52 : 0;
      return framing(x0, y0 - strip / Math.max(0.1, (size.h - strip) / Math.max(1, y1 - y0)), x1, y1, 10, 2.4);
    }
    function around(gi) { var g = map.groups[gi]; return framing(g.x - g.r, g.y - g.r, g.x + g.r, g.y + g.r, Math.min(70, size.w * 0.12), 5); }
    function near(i) {
      var k = Math.max(2.6, around(map.of[i]).k);
      return { k: k, x: size.w / 2 - k * map.x[i], y: size.h / 2 - k * map.y[i] };
    }
    function goTo(to, now) {
      cancelGlide();
      var still = typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches || typeof requestAnimationFrame !== "function";
      if (now || still) { cam = to; paint(); return; }
      var from = cam, start = 0, cx = size.w / 2, cy = size.h / 2;
      var ax = (cx - from.x) / from.k, ay = (cy - from.y) / from.k, bx = (cx - to.x) / to.k, by = (cy - to.y) / to.k;
      glide = requestAnimationFrame(function step(t) {
        if (!start) start = t;
        var p = Math.min(1, (t - start) / 380), e = 1 - Math.pow(1 - p, 3), k = from.k * Math.pow(to.k / from.k, e);
        cam = p === 1 ? to : { k: k, x: cx - k * (ax + (bx - ax) * e), y: cy - k * (ay + (by - ay) * e) };
        draw();
        glide = p < 1 ? requestAnimationFrame(step) : 0;
      });
    }
    function cancelGlide() { if (glide) cancelAnimationFrame(glide); glide = 0; }
    function zoomAt(px, py, by) {
      cancelGlide();
      var k = Math.max(fitK * 0.6, Math.min(9, cam.k * by));
      cam = { k: k, x: px - (px - cam.x) * k / cam.k, y: py - (py - cam.y) * k / cam.k };
      paint();
    }
    function pan(dx, dy) { cancelGlide(); cam = { k: cam.k, x: cam.x + dx, y: cam.y + dy }; paint(); }

    function readInk() {
      var css = getComputedStyle(document.documentElement), get = function (n) { return css.getPropertyValue("--cl-" + n).trim(); };
      ink = { paper: get("paper-1"), ink: get("ink"), ink2: get("ink-2"), ink3: get("ink-3"), sans: get("font-sans"), graphite: get("pen-graphite") };
      PENS.forEach(function (p) { ink[p] = get("pen-" + p); });
    }
    function penOf(g) { return g.pen < 0 ? ink.graphite : ink[PENS[g.pen]]; }
    function paint() {
      if (frame) return;
      if (typeof requestAnimationFrame !== "function") return;
      frame = requestAnimationFrame(function () { frame = 0; draw(); });
    }
    function close() { return cam.k >= Math.min(1.9, fitK * 2.2) || topic >= 0; }

    function draw() {
      var cv = el("g-map");
      if (!cv || typeof cv.getContext !== "function" || !map || state.mode !== "graph") return;
      var c = cv.getContext("2d");
      if (!c) return;
      if (!ink) readInk();
      var dpr = Math.min(3, window.devicePixelRatio || 1), W = size.w, H = size.h, k = cam.k;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, W, H);
      var G = map.groups, X = map.x, Y = map.y, R = map.r, of = map.of;
      var sx = function (x) { return x * k + cam.x; }, sy = function (y) { return y * k + cam.y; };
      var focus = note >= 0 ? note : overNote, lit = null;
      if (focus >= 0) { lit = new Map([[focus, ""]]); map.adj[focus].forEach(function (l) { if (!lit.has(l.i) || QUIET[lit.get(l.i)]) lit.set(l.i, l.type); }); }
      var hot = overTopic >= 0 && overTopic !== topic ? overTopic : topic;
      var linked = null;
      if (hot >= 0 && focus < 0) { linked = new Set([hot]); map.ties.forEach(function (t) { if (t[0] === hot) linked.add(t[1]); if (t[1] === hot) linked.add(t[0]); }); }
      var onScreen = G.map(function (g) { var x = sx(g.x), y = sy(g.y), r = g.r * k; return x + r > 0 && x - r < W && y + r > 0 && y - r < H; });
      function trace(g) {
        var o = g.outline, m = o.length;
        c.beginPath();
        for (var i = 0; i <= m; i++) {
          var p = o[i % m], q = o[(i + 1) % m], mx = sx(g.x + (p[0] + q[0]) / 2), my = sy(g.y + (p[1] + q[1]) / 2);
          if (!i) c.moveTo(mx, my); else c.quadraticCurveTo(sx(g.x + p[0]), sy(g.y + p[1]), mx, my);
        }
        c.closePath();
      }
      var faint = function (gi) { return focus >= 0 ? gi !== of[focus] : hot >= 0 && gi !== hot; };

      G.forEach(function (g, gi) {
        if (!onScreen[gi]) return;
        trace(g);
        c.fillStyle = c.strokeStyle = penOf(g);
        c.globalAlpha = faint(gi) ? 0.035 : gi === hot ? 0.14 : 0.09;
        c.fill();
        c.globalAlpha = faint(gi) ? 0.12 : gi === hot ? 0.75 : 0.3;
        c.lineWidth = gi === hot ? 1.5 : 1;
        c.stroke();
      });

      if (linked) {
        c.lineCap = "round";
        map.ties.forEach(function (t) {
          if (t[0] !== hot && t[1] !== hot) return;
          var a = G[hot], b = G[t[0] === hot ? t[1] : t[0]], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
          var x1 = sx(a.x + dx / d * a.r * 0.94), y1 = sy(a.y + dy / d * a.r * 0.94), x2 = sx(b.x - dx / d * b.r * 0.8), y2 = sy(b.y - dy / d * b.r * 0.8);
          c.beginPath(); c.moveTo(x1, y1);
          c.quadraticCurveTo((x1 + x2) / 2 - dy / d * 0.12 * d * k, (y1 + y2) / 2 + dx / d * 0.12 * d * k, x2, y2);
          c.strokeStyle = penOf(b); c.globalAlpha = 0.55; c.lineWidth = Math.min(7, 1 + Math.log2(1 + t[2]));
          c.stroke();
        });
      }

      var batches = {};
      map.links.forEach(function (l) {
        if (!shown[l.type]) return;
        var ga = of[l.a], gb = of[l.b];
        if (!onScreen[ga] && !onScreen[gb]) return;
        if (focus >= 0 && (l.a === focus || l.b === focus)) return;
        var dim = focus >= 0 || faint(ga) || faint(gb), key = (ga === gb ? (dim ? "c" : "a") : (dim ? "d" : "b")) + l.type;
        (batches[key] = batches[key] || []).push(l);
      });
      Object.keys(batches).sort().reverse().forEach(function (key) {
        var type = key.slice(1);
        c.beginPath();
        batches[key].forEach(function (l) { c.moveTo(sx(X[l.a]), sy(Y[l.a])); c.lineTo(sx(X[l.b]), sy(Y[l.b])); });
        c.strokeStyle = ink[TYPE_PEN[type]];
        c.globalAlpha = { a: 0.5, b: QUIET[type] ? 0.14 : 0.1, c: 0.1, d: 0.03 }[key.charAt(0)];
        c.lineWidth = key.charAt(0) === "a" ? Math.max(0.8, Math.min(1.6, k)) : 0.8;
        if (QUIET[type] && c.setLineDash) c.setLineDash([2, 4]);
        c.stroke();
        if (c.setLineDash) c.setLineDash([]);
      });
      if (focus >= 0) {
        map.adj[focus].forEach(function (l) {
          c.beginPath(); c.moveTo(sx(X[focus]), sy(Y[focus])); c.lineTo(sx(X[l.i]), sy(Y[l.i]));
          c.strokeStyle = ink[TYPE_PEN[l.type]];
          c.globalAlpha = l.type === "part_of" ? 0.25 : l.type === "co_used" ? 0.45 : 0.95;
          c.lineWidth = QUIET[l.type] ? 1 : 2;
          if (QUIET[l.type] && c.setLineDash) c.setLineDash([3, 4]);
          c.stroke();
          if (c.setLineDash) c.setLineDash([]);
        });
      }

      var dot = function (i) { return Math.max(1.1, R[i] * Math.pow(k, 0.88) * 0.92); };
      G.forEach(function (g, gi) {
        if (!onScreen[gi]) return;
        [false, true].forEach(function (strong) {
          var any = false, hollow = [];
          c.beginPath();
          g.members.forEach(function (i) {
            if (strong !== Boolean(lit && lit.has(i))) return;
            var x = sx(X[i]), y = sy(Y[i]), r = dot(i);
            if (x < -9 || y < -9 || x > W + 9 || y > H + 9) return;
            if (map.nodes[i].gone) { hollow.push(i); return; }
            c.moveTo(x + r, y); c.arc(x, y, r, 0, 6.2832); any = true;
          });
          c.fillStyle = c.strokeStyle = penOf(g);
          c.globalAlpha = strong ? 1 : lit ? 0.2 : faint(gi) ? (linked && linked.has(gi) ? 0.4 : 0.2) : 0.88;
          if (any) c.fill();
          if (hollow.length) {
            c.beginPath(); c.lineWidth = 1;
            hollow.forEach(function (i) { var r = dot(i); c.moveTo(sx(X[i]) + r, sy(Y[i])); c.arc(sx(X[i]), sy(Y[i]), r, 0, 6.2832); });
            c.stroke();
          }
        });
      });
      if (focus >= 0) {
        c.beginPath(); c.arc(sx(X[focus]), sy(Y[focus]), dot(focus) + 3.5, 0, 6.2832);
        c.globalAlpha = 1; c.strokeStyle = ink.ink; c.lineWidth = 2; c.stroke();
      }

      var bar = el("g-zoom"), room = layout.room([5, 3]);
      if (bar && bar.offsetWidth) room.put([bar.offsetLeft, 0, W, bar.offsetTop + bar.offsetHeight], true);
      function fit(text, wide) {
        if (c.measureText(text).width <= wide) return text;
        var n = 1, over = text.length;
        while (over - n > 1) { var mid = (n + over) >> 1; if (c.measureText(text.slice(0, mid) + "…").width > wide) over = mid; else n = mid; }
        return text.slice(0, n).replace(/\s+$/, "") + "…";
      }
      function wrap(text, wide, most) {
        var lines = [];
        text.split(/\s+/).forEach(function (w) {
          var last = lines.length - 1, joined = last < 0 ? w : lines[last] + " " + w;
          if (last >= 0 && (lines.length === most || c.measureText(joined).width <= wide)) lines[last] = joined; else lines.push(w);
        });
        return lines.map(function (t) { return fit(t, wide); });
      }
      function write(lines, x, y, px, color, alpha, align) {
        c.textAlign = align; c.textBaseline = "middle"; c.lineJoin = "round"; c.lineWidth = 4; c.globalAlpha = alpha; c.strokeStyle = ink.paper; c.fillStyle = color;
        lines.forEach(function (t, at) {
          var ty = y + (at - (lines.length - 1) / 2) * px * 1.26;
          c.strokeText(t, x, ty); c.fillText(t, x, ty);
        });
      }
      function title(i, must) {
        var x = sx(X[i]), y = sy(Y[i]), r = dot(i), px = must ? 13 : 11;
        if (!must && (x < 0 || y < 0 || x > W || y > H)) return false;
        c.font = (must ? "600 " : "500 ") + px + "px " + ink.sans;
        var lines, w;
        if (must || !map.brief[i]) {
          lines = must ? wrap(map.nodes[i].title, Math.min(320, W - 16), 4) : [fit(map.nodes[i].title, Math.min(190, W - 16))];
          w = Math.max.apply(null, lines.map(function (t) { return c.measureText(t).width; }));
          if (!must) map.brief[i] = [lines, w];
        } else { lines = map.brief[i][0]; w = map.brief[i][1]; }
        var half = lines.length * px * 0.63, x0 = x + r + (must ? 8 : 5), ty = y;
        if (x0 + w > W - 6) { x0 = Math.max(8, W - 6 - w); ty = y - r - half - 3 > 4 ? y - r - half - 3 : y + r + half + 3; }
        ty = Math.max(half + 3, Math.min(H - half - 3, ty));
        if (!room.put([Math.min(x - r, x0), Math.min(y - r, ty - half), Math.max(x + r, x0 + w), Math.max(y + r, ty + half)], must)) return false;
        write(lines, x0, ty, px, must ? ink.ink : ink.ink2, 1, "left");
        return true;
      }
      if (focus >= 0) title(focus, true);
      if (lit) {
        var left = W < 500 ? 6 : 14;
        Array.from(lit.keys()).sort(function (a, b) { return Boolean(QUIET[lit.get(a)]) - Boolean(QUIET[lit.get(b)]) || map.degree[b] - map.degree[a] || a - b; })
          .forEach(function (i) { if (i !== focus && left > 0 && title(i)) left--; });
      }
      var inside = topic >= 0 && note < 0 && cam.k > fitK * 1.4;
      G.forEach(function (g, gi) {
        if (!onScreen[gi] || (inside && gi === topic) || (focus >= 0 && gi === of[focus])) return;
        var soft = faint(gi) && !(linked && linked.has(gi)), px = Math.round(Math.max(11, Math.min(17, 9 + g.r * k * 0.075)));
        if ((soft && focus >= 0) || (gi !== hot && g.r * k < 13)) return;
        if (soft && (sx(g.x) < 0 || sy(g.y) < 0 || sx(g.x) > W || sy(g.y) > H)) return;
        var wide = Math.max(44, g.r * k * 1.8), list = g.label.indexOf(" · ") > 0, lines;
        c.font = (gi === hot ? "700 " : "600 ") + px + "px " + ink.sans;
        g.label.split(/\s+/).forEach(function (w) { wide = Math.max(wide, c.measureText(w).width); });
        lines = c.measureText(g.label).width <= wide ? [g.label] : list ? g.label.split(" · ") : wrap(g.label, wide, 9);
        if (list && lines.length > 2 && g.r * k < 34) lines.length = 2;
        var half = Math.max.apply(null, lines.map(function (t) { return c.measureText(t).width; })) / 2, tall = lines.length * px * 0.63;
        var gy = sy(g.y), nx = Math.max(half + 7, Math.min(W - half - 7, sx(g.x))), ny = Math.max(tall + 4, Math.min(H - tall - 4, gy));
        if (ny !== gy && (gy < 0 || gy > H)) return;
        if (!room.put([nx - half, ny - tall, nx + half, ny + tall], gi === hot)) return;
        write(lines, nx, ny, px, ink.ink, soft ? 0.35 : 1, "center");
      });
      if (focus < 0 && close()) {
        for (var n = 0, more = W < 500 ? 8 : 18; n < map.byDegree.length && more > 0; n++) {
          if ((topic < 0 || of[map.byDegree[n]] === topic) && title(map.byDegree[n])) more--;
        }
      }
      c.globalAlpha = 1;
    }

    function noteAt(px, py, slack) {
      var x = (px - cam.x) / cam.k, y = (py - cam.y) / cam.k, reach = slack / cam.k, best = -1, most = Infinity;
      var span = Math.ceil((reach + 8) / 40);
      for (var gx = Math.floor(x / 40) - span; gx <= Math.floor(x / 40) + span; gx++) {
        for (var gy = Math.floor(y / 40) - span; gy <= Math.floor(y / 40) + span; gy++) {
          (map.grid.get(gx * 100003 + gy) || []).forEach(function (i) {
            var d = Math.hypot(map.x[i] - x, map.y[i] - y) - map.r[i];
            if (d < reach && d < most && (topic < 0 || note >= 0 || map.of[i] === topic)) { most = d; best = i; }
          });
        }
      }
      return best;
    }
    function topicAt(px, py) {
      var x = (px - cam.x) / cam.k, y = (py - cam.y) / cam.k;
      return map.groups.findIndex(function (g) { return Math.hypot(g.x - x, g.y - y) <= g.r; });
    }

    function choose(gi, i, opts) {
      opts = opts || {};
      topic = gi; note = i; overNote = overTopic = -1;
      state.center = i >= 0 ? map.nodes[i].id : "";
      state.topicKey = gi >= 0 ? map.groups[gi].key : "";
      syncUrl();
      panel(Boolean(opts.focus));
      status();
      if (state.mode === "list") { list(); return; }
      if (opts.stay) paint();
      else goTo(i >= 0 ? near(i) : gi >= 0 ? around(gi) : whole());
    }
    function up(byKey) {
      var opts = { focus: Boolean(byKey) && document.activeElement !== el("g-map") };
      if (note >= 0) choose(topic, -1, opts); else if (topic >= 0) choose(-1, -1, opts);
    }

    function listen(cv) {
      var down = new Map(), moved = false, pinch = 0;
      var spot = function (ev) { var b = cv.getBoundingClientRect(); return [ev.clientX - b.left, ev.clientY - b.top]; };
      on(cv, "pointerdown", function (ev) {
        if (ev.button) return;
        if (!down.size) moved = false;
        down.set(ev.pointerId, spot(ev)); pinch = 0;
        try { cv.setPointerCapture(ev.pointerId); } catch (e) {}
      });
      on(cv, "pointermove", function (ev) {
        if (!map) return;
        var p = spot(ev), was = down.get(ev.pointerId);
        if (!was) {
          var i = close() ? noteAt(p[0], p[1], 6) : -1, g = i >= 0 ? -1 : topicAt(p[0], p[1]);
          if (i !== overNote || g !== overTopic) { overNote = i; overTopic = g; toggle(cv, "is-over", i >= 0 || (g >= 0 && g !== topic)); markRow(); paint(); }
          return;
        }
        if (!moved && Math.hypot(p[0] - was[0], p[1] - was[1]) < 4) return;
        moved = true;
        toggle(cv, "is-panning", true);
        if (down.size === 1) pan(p[0] - was[0], p[1] - was[1]);
        down.set(ev.pointerId, p);
        if (down.size === 2) {
          var two = Array.from(down.values()), apart = Math.hypot(two[0][0] - two[1][0], two[0][1] - two[1][1]);
          if (pinch) zoomAt((two[0][0] + two[1][0]) / 2, (two[0][1] + two[1][1]) / 2, apart / pinch);
          pinch = apart;
        }
      });
      function end(ev, tap) {
        if (!down.has(ev.pointerId)) return;
        var p = spot(ev);
        down.delete(ev.pointerId); pinch = 0;
        if (down.size) return;
        toggle(cv, "is-panning", false);
        if (!tap || moved || !map) return;
        var i = close() ? noteAt(p[0], p[1], ev.pointerType === "touch" ? 14 : 7) : -1;
        if (i >= 0) { choose(map.of[i], i, { stay: cam.k >= 1.9 }); return; }
        var g = topicAt(p[0], p[1]);
        if (g >= 0 && (g !== topic || note >= 0)) choose(g, -1); else if (g < 0) up();
      }
      on(cv, "pointerup", function (ev) { end(ev, true); });
      on(cv, "pointercancel", function (ev) { end(ev, false); });
      on(cv, "pointerleave", function () { if (overNote >= 0 || overTopic >= 0) { overNote = overTopic = -1; markRow(); paint(); } });
      on(cv, "wheel", function (ev) {
        ev.preventDefault();
        var p = spot(ev), dy = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaY;
        zoomAt(p[0], p[1], Math.exp(-Math.max(-120, Math.min(120, dy)) * (ev.ctrlKey ? 0.01 : 0.0022)));
      }, { passive: false });
      on(cv, "keydown", function (ev) {
        var step = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[ev.key];
        if (step) pan(step[0], step[1]);
        else if (ev.key === "+" || ev.key === "=") zoomAt(size.w / 2, size.h / 2, 1.3);
        else if (ev.key === "-" || ev.key === "_") zoomAt(size.w / 2, size.h / 2, 0.77);
        else if (ev.key === "0") goTo(whole());
        else return;
        ev.preventDefault();
      });
    }

    function row(attr, value, pen, label, tail) {
      return '<button type="button" class="gr-row" ' + attr + '="' + esc(value) + '">' + (pen === null ? "" : '<span class="gr-dot' + (pen < 0 ? "" : " gr-dot--pen" + pen) + '"></span>') +
        "<span>" + esc(label) + "</span><code>" + esc(tail) + "</code></button>";
    }
    function markRow() {
      var box = el("g-inspector");
      if (box && box.querySelectorAll) box.querySelectorAll("[data-topic]").forEach(function (b) { toggle(b, "is-over", Number(b.getAttribute("data-topic")) === overTopic); });
    }
    function panel(focusTitle) {
      var box = el("g-inspector");
      if (!box) return;
      if (!map || !map.nodes.length) box.innerHTML = '<h2 id="g-ins-title" tabindex="-1">Topics</h2><p class="cl-hint">' + (map ? "No notes match these filters." : "Your topics appear here.") + "</p>";
      else if (note >= 0) notePanel(box);
      else if (topic >= 0) topicPanel(box);
      else {
        box.innerHTML = '<h2 id="g-ins-title" tabindex="-1">Topics</h2><p class="cl-hint">Pick one to see what is in it and what it links to.</p>' +
          '<div class="gr-rows">' + map.groups.map(function (g, i) { return row("data-topic", i, g.pen, g.label, g.members.length); }).join("") + "</div>";
      }
      if (box.querySelectorAll) {
        box.querySelectorAll("[data-topic]").forEach(function (b) {
          var gi = Number(b.getAttribute("data-topic"));
          on(b, "click", function () { choose(gi, -1, { focus: true }); });
          on(b, "pointerenter", function () { overTopic = gi; paint(); });
          on(b, "pointerleave", function () { overTopic = -1; paint(); });
        });
        box.querySelectorAll("[data-pick]").forEach(function (b) {
          on(b, "click", function () { var i = map.at.get(b.getAttribute("data-pick")); if (i !== undefined) choose(map.of[i], i, { focus: true }); });
        });
      }
      on(note >= 0 || topic >= 0 ? el("g-back") : null, "click", function () { if (note >= 0) choose(topic, -1, { focus: true }); else choose(-1, -1, { focus: true }); });
      if (box.scrollTop) box.scrollTop = 0;
      if (focusTitle) { var h = el("g-ins-title"); if (h && typeof h.focus === "function") h.focus({ preventScroll: true }); }
    }
    function topicPanel(box) {
      var g = map.groups[topic], kinds = Object.create(null), best = g.members.slice().sort(function (a, b) { return map.degree[b] - map.degree[a] || a - b; }).slice(0, 12);
      g.members.forEach(function (i) { kinds[map.nodes[i].pattern] = (kinds[map.nodes[i].pattern] || 0) + 1; });
      var ties = map.ties.filter(function (t) { return t[0] === topic || t[1] === topic; }).sort(function (a, b) { return b[2] - a[2]; }).slice(0, 10);
      box.innerHTML = '<button type="button" class="cl-btn cl-btn--sm gr-back" id="g-back">All topics</button>' +
        '<h2 id="g-ins-title" tabindex="-1">' + esc(g.title || g.label) + "</h2>" +
        '<div class="app-meta"><span class="cl-chip cl-chip--carbon">' + many(g.members.length, "note") + "</span>" +
          Object.keys(kinds).sort(function (a, b) { return kinds[b] - kinds[a]; }).slice(0, 4).map(function (p) { return '<span class="cl-chip">' + kinds[p] + " " + esc(p) + "</span>"; }).join("") + "</div>" +
        (g.words.length ? '<p class="cl-hint">Words its notes share: ' + esc(g.words.join(", ")) + "</p>" : "") +
        '<div><span class="cl-label">Most linked notes</span><div class="gr-rows">' + best.map(function (i) { return row("data-pick", map.nodes[i].id, null, map.nodes[i].title, many(map.degree[i], "link")); }).join("") + "</div></div>" +
        (ties.length ? '<div><span class="cl-label">Linked topics</span><div class="gr-rows">' + ties.map(function (t) {
          var o = t[0] === topic ? t[1] : t[0];
          return row("data-topic", o, map.groups[o].pen, map.groups[o].label, many(t[2], "link"));
        }).join("") + "</div></div>" : "");
    }
    function notePanel(box) {
      var n = map.nodes[note], g = map.groups[map.of[note]], body = n.body || bodies[n.id];
      var links = map.adj[note].slice().sort(function (a, b) { return EDGE_TYPES.indexOf(a.type) - EDGE_TYPES.indexOf(b.type) || map.degree[b.i] - map.degree[a.i]; });
      var prompt = 'In Clyde, call get_entry with id "' + n.id + '", or link a new note to it via remember with links: [{"type": "relates", "to": "' + n.id + '"}].';
      box.innerHTML = '<button type="button" class="cl-btn cl-btn--sm gr-back" id="g-back">Back to ' + esc(g.label) + "</button>" +
        '<div class="app-meta"><span class="cl-chip">' + esc(n.pattern) + "</span>" + (n.gone ? '<span class="cl-chip">replaced or pruned</span>' : "") +
          '<span class="cl-memory__conf">' + ui.confText(n.confidence) + "</span></div>" +
        '<h2 id="g-ins-title" tabindex="-1">' + esc(n.title) + "</h2>" +
        '<p class="gr-ins-body" id="g-ins-body">' + esc(body || "") + "</p>" +
        '<div class="app-actions">' +
          '<button type="button" class="cl-btn cl-btn--primary cl-btn--sm" id="g-recenter">Zoom to note</button>' +
          '<a class="cl-btn cl-btn--sm" href="/entries/' + encodeURIComponent(n.id) + '">Open full note</a>' +
          '<button type="button" class="cl-btn cl-btn--sm" data-copy="' + esc(prompt) + '" aria-label="' + esc("Copy MCP prompt for " + n.title) + '">Copy MCP prompt</button>' +
        "</div>" +
        '<div><span class="cl-label">Connected notes (' + links.length + ")</span>" + (links.length
          ? '<div class="gr-rows">' + links.slice(0, LIST_MAX).map(function (l) { return row("data-pick", map.nodes[l.i].id, map.groups[map.of[l.i]].pen, map.nodes[l.i].title, l.type); }).join("") + "</div>"
          : '<p class="cl-hint">No links to notes on the map.</p>') + "</div>";
      on(el("g-recenter"), "click", function () { goTo(near(note)); var h = el("g-ins-title"); if (h && typeof h.focus === "function") h.focus({ preventScroll: true }); });
      if (!body && bodies[n.id] === undefined) {
        bodies[n.id] = "";
        ui.api("/me/entries/" + encodeURIComponent(n.id)).then(function (d) {
          bodies[n.id] = String((d.entry || d).body || "");
          if (note >= 0 && map.nodes[note].id === n.id) el("g-ins-body").textContent = bodies[n.id];
        }).catch(function () { delete bodies[n.id]; });
      }
    }

    function status() {
      var st = el("g-status");
      if (!st || !map) return;
      var short = data.total > data.nodes.length ? " of " + Number(data.total).toLocaleString("en-US") : "";
      st.textContent = many(map.nodes.length, "note") + short + " in " + many(map.groups.length, "topic") + ", " + many(map.links.length, "link") + "." +
        (state.mode === "list" ? " Pick a note to read it." : note >= 0 ? " Showing everything linked to one note. Esc goes back." : topic >= 0 ? " Pick a note to see its links. Esc goes back." : " Pick a topic to look inside. Drag to move, " + (typeof matchMedia === "function" && matchMedia("(pointer:coarse)").matches ? "pinch" : "scroll") + " to zoom.");
    }
    function list() {
      var rows = topic >= 0 ? map.groups[topic].members.slice().sort(function (a, b) { return map.degree[b] - map.degree[a] || a - b; }) : map.byDegree;
      var box = el("g-canvas");
      box.innerHTML = '<div id="g-list" class="gr-list">' +
        (rows.length > LIST_MAX ? '<p class="cl-hint">The ' + LIST_MAX + " most linked of " + many(rows.length, "note") + ". Pick a topic or search to see others.</p>" : "") +
        rows.slice(0, LIST_MAX).map(function (i) {
          var n = map.nodes[i];
          return '<div class="gr-list-row' + (i === note ? " is-selected" : "") + '"><button type="button" class="gr-list-btn" data-pick-list="' + esc(n.id) + '"' + (i === note ? ' aria-current="true"' : "") + ">" + esc(n.title) + "</button>" +
            '<div class="app-meta"><span class="cl-chip">' + esc(map.groups[map.of[i]].label) + '</span><span class="cl-chip">' + esc(n.pattern) + '</span><span class="cl-chip">' + many(map.degree[i], "link") + "</span></div></div>";
        }).join("") + "</div>";
      box.querySelectorAll("[data-pick-list]").forEach(function (b) {
        on(b, "click", function () { var i = map.at.get(b.getAttribute("data-pick-list")); choose(map.of[i], i, { focus: true }); });
      });
    }
    function show(focusTitle) {
      var box = el("g-canvas");
      ui.setBusyAttr(box, false);
      var asMap = state.mode === "graph";
      if (asMap) {
        box.innerHTML = '<canvas class="gr-map" id="g-map" tabindex="0" role="group" aria-label="Map of your notes by topic" aria-describedby="g-map-desc"></canvas>' +
          '<p class="sr-only" id="g-map-desc">Arrow keys move, plus and minus zoom, 0 shows everything, Escape goes back. The topics are also buttons in the panel, and the List view has every note.</p>';
      }
      arrange();
      toggle(el("g-zoom"), "is-hidden", !asMap || !map.nodes.length);
      if (!map.nodes.length) {
        box.innerHTML = data.nodes.length
          ? '<div class="cl-empty"><p class="cl-empty__title">No notes match these filters</p><p class="cl-empty__text">Choose another kind, or show replaced and pruned notes.</p></div>'
          : '<div class="cl-empty"><p class="cl-empty__title">No notes in the graph yet</p><p class="cl-empty__text">Once your agents save notes over MCP, they appear here.</p></div>';
      } else if (asMap) {
        listen(el("g-map"));
        fitK = whole().k;
        goTo(note >= 0 ? near(note) : topic >= 0 ? around(topic) : whole(), true);
      } else list();
      status();
      panel(focusTitle);
    }

    async function load(opts) {
      var mine = ++loadSeq, box = el("g-canvas");
      ui.setBusyAttr(box, true);
      box.innerHTML = '<div class="gr-skel app-grid">' + ui.skelCards(3, 3) + "</div>";
      el("g-status").textContent = "Loading your notes...";
      try {
        var d = await ui.api("/me/graph?view=map" + (state.center ? "&center=" + encodeURIComponent(state.center) : ""));
        if (mine !== loadSeq) return;
        data = read(d);
        show(Boolean(opts && opts.focus));
      } catch (err) {
        if (ui.isAuthFlowErr(err) || mine !== loadSeq) return;
        data = map = null;
        ui.setBusyAttr(box, false);
        el("g-status").textContent = "Couldn't load the graph.";
        ui.renderRetryError(box, err.message, load);
        if (state.center && typeof box.querySelector === "function") {
          var acts = box.querySelector(".app-actions");
          if (acts) acts.insertAdjacentHTML("beforeend", '<a class="cl-btn cl-btn--sm" href="/graph">Open the whole map</a>');
        }
        panel(false);
      }
    }

    on(patEl, "change", function () { state.pattern = patEl.value; syncUrl(); if (data) show(); });
    on(hiddenEl, "change", function () { state.hidden = hiddenEl.checked; toggle(el("g-pruned-lbl"), "is-on", state.hidden); syncUrl(); if (data) show(); });
    [["g-mode-graph", "graph"], ["g-mode-list", "list"]].forEach(function (m) {
      on(el(m[0]), "click", function () {
        state.mode = m[1];
        el("g-mode-graph").setAttribute("aria-pressed", String(state.mode === "graph"));
        el("g-mode-list").setAttribute("aria-pressed", String(state.mode === "list"));
        syncUrl();
        if (data) show();
      });
    });
    document.querySelectorAll("[data-edge-type]").forEach(function (b) {
      on(b, "click", function () {
        var t = b.getAttribute("data-edge-type");
        shown[t] = !shown[t];
        toggle(b, "is-on", shown[t]);
        b.setAttribute("aria-pressed", String(shown[t]));
        paint();
      });
    });
    on(el("g-shell"), "keydown", function (ev) { if (ev.key === "Escape" && map && topic >= 0) { ev.preventDefault(); up(true); } });
    on(el("g-zin"), "click", function () { zoomAt(size.w / 2, size.h / 2, 1.4); });
    on(el("g-zout"), "click", function () { zoomAt(size.w / 2, size.h / 2, 0.72); });
    on(el("g-fit"), "click", function () { if (map) goTo(whole()); });
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(function () {
        if (!map || !map.nodes.length || !el("g-map")) return;
        var was = size, k = fitK;
        measure();
        if (was.w === size.w && was.h === size.h) return;
        fitK = whole().k;
        if (Math.abs(cam.k - k) < 1e-6) cam = whole(); else cam = { k: cam.k, x: cam.x + (size.w - was.w) / 2, y: cam.y + (size.h - was.h) / 2 };
        paint();
      }).observe(el("g-canvas-wrap"));
    }
    if (typeof matchMedia === "function") on(matchMedia("(prefers-color-scheme: dark)"), "change", function () { ink = null; paint(); });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { if (map) map.brief = []; paint(); });

    var timer = null;
    function openResults(yes) { searchEl.setAttribute("aria-expanded", String(yes)); toggle(resultsEl, "is-hidden", !yes); }
    function searchError(msg) { errEl.textContent = msg; toggle(errEl, "is-hidden", !msg); }
    function jump(id) {
      searchEl.value = "";
      resultsEl.innerHTML = "";
      searchError("");
      openResults(false);
      var i = map ? map.at.get(id) : undefined;
      if (i !== undefined) { choose(map.of[i], i, { focus: true }); return; }
      state.center = id;
      syncUrl();
      if (data && data.nodes.some(function (n) { return n.id === id; })) show(true); else load({ focus: true });
    }
    on(searchEl, "input", function () {
      clearTimeout(timer);
      searchError("");
      var q = searchEl.value.trim();
      if (!q) { ++searchSeq; resultsEl.innerHTML = ""; openResults(false); return; }
      timer = setTimeout(async function () {
        var mine = ++searchSeq;
        try {
          var d = await ui.api("/me/entries?q=" + encodeURIComponent(q) + "&state=all&limit=8");
          if (mine !== searchSeq) return;
          var hits = (d.entries || []).slice(0, 8);
          resultsEl.innerHTML = !hits.length ? '<div class="gr-res-btn" role="option" aria-disabled="true"><span>No matching notes</span></div>' : hits.map(function (n) {
            return '<button type="button" class="gr-res-btn" role="option" tabindex="-1" data-jump="' + esc(n.id) + '"><span>' + esc(n.title || n.id) + "</span>" +
              '<span class="gr-res-meta">' + esc(n.pattern || n.kind) + " · " + ui.confText(n.confidence) + "</span></button>";
          }).join("");
          openResults(true);
          resultsEl.querySelectorAll("[data-jump]").forEach(function (b) { on(b, "click", function () { jump(b.getAttribute("data-jump")); }); });
        } catch (err) {
          if (ui.isAuthFlowErr(err) || mine !== searchSeq) return;
          resultsEl.innerHTML = "";
          openResults(false);
          searchError("Couldn't search notes. Try typing again.");
        }
      }, 180);
    });
    on(searchEl, "keydown", function (ev) {
      if (ev.key === "Escape") { searchError(""); openResults(false); return; }
      if (ev.key !== "ArrowDown") return;
      var first = resultsEl.querySelector("[data-jump]");
      if (first) { ev.preventDefault(); openResults(true); first.focus(); }
    });
    on(resultsEl, "keydown", function (ev) {
      var all = Array.prototype.slice.call(resultsEl.querySelectorAll("[data-jump]")), i = all.indexOf(document.activeElement);
      if (ev.key === "Escape") { openResults(false); searchEl.focus(); }
      else if (!all.length) return;
      else if (ev.key === "ArrowDown") all[(i + 1) % all.length].focus();
      else if (ev.key === "ArrowUp") (i <= 0 ? searchEl : all[i - 1]).focus();
      else if (ev.key === "Home") all[0].focus();
      else if (ev.key === "End") all[all.length - 1].focus();
      else return;
      ev.preventDefault();
    });
    on(document, "click", function (ev) { if (!searchEl.contains(ev.target) && !resultsEl.contains(ev.target)) openResults(false); });

    panel(false);
    await load();
  }

  return { render: render };
}
