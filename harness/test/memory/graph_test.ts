import assert from 'node:assert/strict'
import { graphLayout } from '../../../memory/proxy/graph-layout.js'
import { GRAPH_CSS, graphClient } from '../../../memory/proxy/graph-app.js'

type Note = { id: string; title: string; pattern: string; project: string; confidence: number; subject: string }
type Link = { a: number; b: number; type: string; w: number }
type Group = { key: string; label: string; title: string; members: number[]; hub: number; loose?: boolean; whole: boolean; x: number; y: number; r: number; pen: number; words: string[]; outline: [number, number][] }
type Map2 = { groups: Group[]; of: Int32Array; x: Float64Array; y: Float64Array; r: Float64Array; degree: Int32Array; ties: number[][] }
const layout = graphLayout() as unknown as { build(n: Note[], l: Link[], o?: Record<string, unknown>): Map2; louvain(n: number, e: number[][]): Int32Array; words(t: string): { key: string; shown: string; noise: boolean }[]; room(pad: number[]): { put(b: number[], must?: boolean): boolean } }

const SUBJECTS: Record<string, string[]> = {
  Baking: ['sourdough', 'levain', 'crumb', 'oven', 'proofing', 'flour'], Cycling: ['derailleur', 'cassette', 'spoke', 'pedal', 'brake', 'saddle'],
  Astronomy: ['telescope', 'nebula', 'eyepiece', 'saturn', 'comet', 'aurora'], Gardening: ['tomato', 'compost', 'seedling', 'trellis', 'mulch', 'basil'],
  Chess: ['gambit', 'endgame', 'bishop', 'pawn', 'castling', 'zugzwang'], Pottery: ['kiln', 'glaze', 'bisque', 'porcelain', 'celadon', 'wheel'],
  Sailing: ['mainsail', 'jib', 'harbor', 'winch', 'buoy', 'regatta'], Knitting: ['yarn', 'needle', 'sleeve', 'stitch', 'merino', 'cable'],
  Climbing: ['belay', 'chalk', 'boulder', 'crimp', 'harness', 'anchor'], Birds: ['warbler', 'plumage', 'hawk', 'feeder', 'wetland', 'nest'],
}
const NAMES = Object.keys(SUBJECTS)

function chance(seed: number) {
  return () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

function hairball(n: number, seed = 11) {
  const r = chance(seed), pick = <T>(a: T[]) => a[Math.floor(r() * a.length)], notes: Note[] = [], links: Link[] = [], home: number[] = []
  const add = (project: string, subject: string) => {
    const w = new Set<string>(); while (w.size < 3) w.add(pick(SUBJECTS[subject]))
    notes.push({ id: `n${notes.length}`, title: `Notes about ${[...w].join(' ')}`, pattern: pick(['observations', 'decisions', 'preferences']), project, confidence: 0.6, subject })
    home.push(notes.length - 1)
    return notes.length - 1
  }
  const heads = ['everything', ...NAMES.slice(4)].map((name) => {
    notes.push({ id: `p-${name}`, title: name === 'everything' ? 'Everything else: a drawer' : `${name}: the club`, pattern: 'projects', project: `p-${name}`, confidence: 0.6, subject: name })
    return notes.length - 1
  })
  while (notes.length < n) {
    const inDrawer = r() < 0.25, subject = inDrawer ? NAMES[Math.floor(r() * 4)] : NAMES[4 + Math.floor(r() * 6)]
    const head = inDrawer ? 0 : 1 + NAMES.indexOf(subject) - 4, i = add(notes[heads[head]].id, subject)
    links.push({ a: i, b: heads[head], type: 'part_of', w: 1 })
  }
  const bySubject = new Map<string, number[]>(); home.forEach((i) => bySubject.set(notes[i].subject, [...bySubject.get(notes[i].subject) ?? [], i]))
  home.forEach((i) => { if (r() < 0.4) links.push({ a: i, b: pick(bySubject.get(notes[i].subject)!), type: pick(['relates', 'supports', 'supersedes']), w: 1 }) })
  for (let k = links.length; k > 0; k--) {
    const a = pick(home), b = r() < 0.25 ? pick(bySubject.get(notes[a].subject)!) : pick(home)
    links.push({ a, b, type: 'co_used', w: pick([0.1, 0.1, 0.2, 0.3, 1]) })
  }
  return { notes, links, heads }
}

function purity(notes: Note[], x: ArrayLike<number>, y: ArrayLike<number>) {
  let same = 0, all = 0
  for (let i = 0; i < notes.length; i += 3) {
    if (notes[i].pattern === 'projects') continue
    const near = notes.map((_, j) => [j === i ? Infinity : Math.hypot(x[i] - x[j], y[i] - y[j]), j]).sort((p, q) => p[0] - q[0]).slice(0, 10)
    near.forEach(([, j]) => { all++; if (notes[j].subject === notes[i].subject) same++ })
  }
  return same / all
}

function modularity(links: Link[], of: ArrayLike<number>, types: string[]) {
  const inside = new Map<number, number>(), ends = new Map<number, number>(); let m = 0
  for (const l of links) {
    if (!types.includes(l.type) || l.a === l.b) continue
    m++; ends.set(of[l.a], (ends.get(of[l.a]) ?? 0) + 1); ends.set(of[l.b], (ends.get(of[l.b]) ?? 0) + 1)
    if (of[l.a] === of[l.b]) inside.set(of[l.a], (inside.get(of[l.a]) ?? 0) + 1)
  }
  return [...ends].reduce((q, [g, d]) => q + (inside.get(g) ?? 0) / m - (d / (2 * m)) ** 2, 0)
}

function ball(n: number, links: Link[]) {
  const x = new Float64Array(n), y = new Float64Array(n), vx = new Float64Array(n), vy = new Float64Array(n)
  for (let i = 0; i < n; i++) { const d = 65 + Math.sqrt(i + 1) * 42; x[i] = Math.cos(i * 2.3999632) * d * 1.25; y[i] = Math.sin(i * 2.3999632) * d }
  for (let t = 0; t < 55; t++) {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const dx = x[i] - x[j], dy = y[i] - y[j], d2 = dx * dx + dy * dy + 25, f = 2200 / d2 / Math.sqrt(d2)
      vx[i] += dx * f; vy[i] += dy * f; vx[j] -= dx * f; vy[j] -= dy * f
    }
    for (const l of links) { const dx = x[l.b] - x[l.a], dy = y[l.b] - y[l.a], d = Math.hypot(dx, dy) || 1, f = (d - 95) * 0.045 / d; vx[l.a] += dx * f; vy[l.a] += dy * f; vx[l.b] -= dx * f; vy[l.b] -= dy * f }
    for (let i = 0; i < n; i++) {
      vx[i] = (vx[i] - x[i] * 0.012) * 0.78; vy[i] = (vy[i] - y[i] * 0.012) * 0.78
      const s = Math.min(1, 28 / (Math.hypot(vx[i], vy[i]) || 1)); vx[i] *= s; vy[i] *= s
      x[i] += vx[i] * (1 - t / 55 * 0.72); y[i] += vy[i] * (1 - t / 55 * 0.72)
    }
  }
  return { x, y }
}

function sound(notes: Note[], m: Map2) {
  assert.equal(m.groups.reduce((s, g) => s + g.members.length, 0), notes.length, 'every note is in one topic')
  m.groups.forEach((g, i) => {
    g.members.forEach((n) => {
      assert.equal(m.of[n], i)
      assert.ok(Math.hypot(m.x[n] - g.x, m.y[n] - g.y) + m.r[n] <= g.r + 1e-6, `${notes[n].id} sits inside its topic's circle`)
    })
    m.groups.slice(i + 1).forEach((h) => assert.ok(Math.hypot(g.x - h.x, g.y - h.y) >= g.r + h.r, `${g.label} and ${h.label} never touch`))
  })
  for (const v of [...m.x, ...m.y]) assert.ok(Number.isFinite(v))
}

Deno.test('a graph full of cross-project co_used links still separates into its subjects, where one force layout makes a ball', () => {
  for (const seed of [11, 1, 2, 3]) {
    const { notes, links } = hairball(700, seed), m = layout.build(notes, links, { aspect: 1.5 })
    sound(notes, m)
    assert.equal(links.filter((l) => l.type === 'co_used').length * 2, links.length, 'half of all links are co_used')
    const before = ball(notes.length, links), was = purity(notes, before.x, before.y), now = purity(notes, m.x, m.y)
    assert.ok(now >= 0.95 && was <= 0.3, `neighbors on the same subject: ${was} in one force layout, ${now} in topics`)
    const q = modularity(links, m.of, ['relates', 'supports', 'supersedes'])
    assert.ok(q >= 0.7, `the links people write stay inside topics: modularity ${q}`)
  }
})

Deno.test('co_used links never move a note between projects that stand on their own, and one-time co-use counts for nothing', () => {
  const withThem = hairball(700), n = withThem.notes.length, plain = withThem.links.filter((l) => l.type !== 'co_used')
  const topicOf = (links: Link[]) => { const m = layout.build(withThem.notes, links); return withThem.notes.map((_, i) => m.groups[m.of[i]].key) }
  const a = topicOf(withThem.links), b = topicOf(plain)
  withThem.notes.forEach((x, i) => { if (x.project !== 'p-everything') { assert.equal(a[i], x.project); assert.equal(b[i], x.project) } })
  const once = plain.concat(Array.from({ length: 3 * n }, (_, k) => ({ a: k % n, b: (k * 37 + 5) % n, type: 'co_used', w: 0.1 })))
  assert.deepEqual(topicOf(once), b)
})

Deno.test('a project that outgrew one topic splits into its subjects, named by their words, and its own note is no spring', () => {
  const { notes, links } = hairball(900), m = layout.build(notes, links), parts = m.groups.filter((g) => g.key.startsWith('p-everything~'))
  assert.ok(parts.length >= 4 && parts.length <= 6, `${parts.length} parts`)
  assert.equal(new Set(parts.flatMap((g) => g.members.map((i) => notes[i].subject))).size, 4)
  for (const g of parts) {
    const subjects = new Set(g.members.map((i) => notes[i].subject))
    assert.equal(subjects.size, 1, `${g.label} is about one subject`)
    assert.ok(g.words.every((w) => SUBJECTS[[...subjects][0]].includes(w)), g.words.join())
    assert.ok(g.label.includes(' · ') && g.title.startsWith('Everything else: '), g.title)
  }
  assert.ok(m.groups.some((g) => g.label === 'Chess'), 'a whole project keeps its name, up to the colon')
  const biggest = Math.max(...m.groups.map((g) => g.members.length))
  assert.ok(biggest < notes.length * 0.2, 'nothing swallows the map')
})

Deno.test('small projects join the topic they link to, then each other, and what is left is loose', () => {
  const { notes, links } = hairball(700), chess = notes.findIndex((x) => x.project === 'p-Chess' && x.pattern !== 'projects')
  const put = (id: string, title: string, project: string) => notes.push({ id, title, project, pattern: 'observations', confidence: 0.6, subject: 'x' }) - 1
  const tied = put('tied', 'Rook lift', 'p-small'), pair = put('tied-2', 'Queen trade', 'p-small'), odd = put('odd', 'Umbrella', 'p-odd')
  put('p-small', 'Small', 'p-small')
  links.push({ a: tied, b: chess, type: 'relates', w: 1 }, { a: odd, b: chess, type: 'co_used', w: 1 })
  const m = layout.build(notes, links)
  sound(notes, m)
  assert.equal(m.groups[m.of[tied]].key, 'p-Chess')
  assert.equal(m.of[pair], m.of[tied], 'a small project stays in one piece')
  assert.ok(m.groups[m.of[odd]].loose && m.of[odd] === m.groups.length - 1 && m.groups[m.of[odd]].pen === -1, 'co_used alone adopts nobody')
})

Deno.test('a topic is named after its project even when the project note is not on the map', () => {
  const { notes, links, heads } = hairball(700), gone = heads[1], keep = notes.filter((_, i) => i !== gone)
  const at = (i: number) => i > gone ? i - 1 : i
  const left = links.filter((l) => l.a !== gone && l.b !== gone).map((l) => ({ ...l, a: at(l.a), b: at(l.b) }))
  assert.ok(layout.build(keep, left, { titles: { [notes[gone].id]: 'Chess (club nights)' } }).groups.some((g) => g.label === 'Chess'))
})

Deno.test('a name never uses words that fit any topic, nor years, hashes, numbers or file endings, though notes can still group by them', () => {
  const shown = (t: string) => layout.words(t).filter((w) => !w.noise).map((w) => w.shown)
  assert.deepEqual(shown('PR 12: fix done, 2026 quest note 3f9ab12 checked, tests on main commit, file update session agent chat'), [])
  assert.deepEqual(shown('Reviewed and merged the Kiln draft in glaze.ts and firing_plan.md, v2 shipped'), ['Kiln', 'glaze', 'firing_plan'])
  assert.ok(layout.words('merged review').every((w) => w.noise), 'they still count when notes are grouped')
  const { notes, links } = hairball(900), busy = ['Fixed', 'PR 41 merged:', 'Quest done, 2026-03-01:', 'Session update, commit a1b2c3d:', 'Agent review passed:']
  notes.forEach((n, i) => { if (n.pattern !== 'projects') n.title = `${busy[i % busy.length]} ${n.title}, tests checked` })
  const m = layout.build(notes, links), named = m.groups.filter((g) => !g.whole && !g.loose), vocabulary = Object.values(SUBJECTS).flat()
  assert.ok(named.length >= 4)
  for (const g of named) for (const w of [...g.label.split(' · '), ...g.words]) assert.ok(vocabulary.includes(w.toLowerCase()), `${w} in ${g.label}`)
})

Deno.test('notes filed under no project go to their subjects, not under the name of the agent that wrote them', () => {
  const { notes, links } = hairball(900), ids = new Set(notes.map((n) => n.project))
  notes.forEach((n, i) => { if (n.pattern !== 'projects') n.project = `notes-agent-${i % 3}` })
  for (let k = 0; k < 3; k++) assert.ok(!ids.has(`notes-agent-${k}`))
  const m = layout.build(notes, links, { titles: { 'notes-agent-0': 'Notes by agent-0' } })
  sound(notes, m)
  assert.ok(m.groups.every((g) => !/agent/i.test(g.label + g.title) && !g.key.startsWith('notes-')))
  let same = 0, all = 0
  for (const g of m.groups) {
    const by = new Map<string, number>(); g.members.forEach((i) => by.set(notes[i].subject, (by.get(notes[i].subject) ?? 0) + 1))
    same += Math.max(...by.values()); all += g.members.length
  }
  assert.ok(same / all >= 0.9, `${same} of ${all} notes sit with their subject`)
  assert.ok(Math.max(...m.groups.map((g) => g.members.length)) < notes.length * 0.25)
})

Deno.test('a topic keeps its key and its color on every screen, in any order of notes, and when notes are added', () => {
  const { notes, links } = hairball(900), pens = (m: Map2) => new Map(m.groups.map((g) => [g.key, g.pen]))
  const wide = pens(layout.build(notes, links, { aspect: 2.2 })), tall = pens(layout.build(notes, links, { aspect: 0.55 }))
  assert.deepEqual([...wide], [...tall])
  assert.equal(wide.size, layout.build(notes, links).groups.length, 'keys are unique')
  assert.ok(new Set(wide.values()).size >= 3 && [...wide.values()].every((p) => p >= -1 && p < 6))
  const few = notes.length - 40, less = pens(layout.build(notes.slice(0, few), links.filter((l) => l.a < few && l.b < few)))
  const kept = [...less].filter(([k]) => wide.has(k))
  assert.ok(kept.length >= less.size - 1, `${kept.length} of ${less.size} topics keep their key`)
  kept.forEach(([k, p]) => assert.equal(p, wide.get(k), k))
})

Deno.test('labels: a box within the padding of an earlier one is refused, one that must show is not, and later ones avoid it', () => {
  const r = layout.room([5, 3])
  assert.equal(r.put([0, 0, 100, 14]), true)
  assert.equal(r.put([20, 16, 90, 30]), false, 'two pixels below is too close')
  assert.equal(r.put([104, 0, 160, 14]), false, 'four pixels beside is too close')
  assert.equal(r.put([0, 18, 100, 32]), true)
  assert.equal(r.put([50, 10, 90, 24], true), true)
  assert.equal(r.put([0, 50, 100, 64]), true, 'a refused box takes no room')
})

Deno.test('louvain finds cliques joined by a thread, and every community is connected', () => {
  const edges: number[][] = []
  for (const from of [0, 6, 12]) for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) edges.push([from + i, from + j, 1])
  edges.push([0, 6, 1], [6, 12, 1])
  const of = layout.louvain(19, edges)
  assert.equal(new Set(of).size, 4, 'three cliques and one point without edges')
  for (let i = 0; i < 18; i++) assert.equal(of[i], of[Math.floor(i / 6) * 6])
  const { notes, links } = hairball(500), es = links.map((l) => [l.a, l.b, l.w]), com = layout.louvain(notes.length, es)
  for (const c of new Set(com)) {
    const all = notes.map((_, i) => i).filter((i) => com[i] === c), seen = new Set([all[0]]), todo = [all[0]]
    while (todo.length) { const at = todo.pop()!; for (const [a, b] of es) for (const [p, q] of [[a, b], [b, a]]) if (p === at && com[q] === c && !seen.has(q)) { seen.add(q); todo.push(q) } }
    assert.equal(seen.size, all.length)
  }
})

Deno.test('the same notes always give the same map, and odd input gives a map too', () => {
  const { notes, links } = hairball(400), a = layout.build(notes, links), b = layout.build(notes, links)
  assert.deepEqual([...a.x, ...a.y], [...b.x, ...b.y])
  assert.deepEqual(layout.build([], []).groups, [])
  const one = { id: 'a', title: '', pattern: 'other', project: '', confidence: 0.5, subject: '' }
  sound([one], layout.build([one], [{ a: 0, b: 0, type: 'relates', w: 1 }]))
  const lost = [one, { ...one, id: '__proto__', title: 'constructor toString' }, { ...one, id: 'c', project: 'nowhere', title: '喜欢乌龙茶' }]
  sound(lost, layout.build(lost, [{ a: 0, b: 1, type: 'new_type', w: 1 }]))
  assert.deepEqual(layout.words('The 3 Kilns, and a kiln: v2').map((w) => w.key), ['kiln'])
})

Deno.test('2,000 notes and thousands of links lay out while a person waits', () => {
  const { notes, links } = hairball(2000), t = performance.now(), m = layout.build(notes, links), ms = performance.now() - t
  sound(notes, m)
  assert.ok(ms < 1500, `${Math.round(ms)} ms`)
})

const escape = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

async function page(reply: unknown, search = '', canvas?: { w: number; h: number }) {
  const els: Record<string, any> = {}, asked: string[] = [], urls: string[] = []
  const el = (id: string) => els[id] ??= {
    innerHTML: '', textContent: '', value: '', on: {} as Record<string, () => void>, attrs: {} as Record<string, string>,
    addEventListener(k: string, f: () => void) { this.on[k] = f }, setAttribute(k: string, v: string) { this.attrs[k] = v }, getAttribute() { return null },
    querySelectorAll: () => [], querySelector: () => null, classList: { toggle() {} }, focus() { els.active = this }, contains: () => false,
  }
  const g = globalThis as any, drawn: { text: string; x0: number; x1: number; y: number; px: number; color: string }[] = []
  if (canvas) {
    const c: any = new Proxy({ font: '', textAlign: 'left' } as any, { get: (t, k) => k in t ? t[k] : () => {}, set: (t, k, v) => { t[k] = v; return true } })
    const px = () => Number(/([\d.]+)px/.exec(c.font)![1])
    c.measureText = (t: string) => ({ width: t.length * px() * 0.55 })
    c.fillText = (text: string, x: number, y: number) => { const w = c.measureText(text).width, x0 = c.textAlign === 'center' ? x - w / 2 : x; drawn.push({ text, x0, x1: x0 + w, y, px: px(), color: c.fillStyle }) }
    c.clearRect = () => { drawn.length = 0 }
    Object.assign(el('g-map'), { getContext: () => c, getBoundingClientRect: () => ({ left: 0, top: 0, width: canvas.w, height: canvas.h }), style: {} })
    g.window = { devicePixelRatio: 1, addEventListener() {} }
    g.getComputedStyle = () => ({ getPropertyValue: (n: string) => n })
    g.requestAnimationFrame = (f: (t: number) => void) => { setTimeout(() => f(1e9), 0); return 1 }
    g.cancelAnimationFrame = () => {}
    g.matchMedia = () => ({ matches: true, addEventListener() {} })
  }
  g.document = { getElementById: el, querySelectorAll: () => [], addEventListener() {} }
  g.location = { search }
  await graphClient({
    api: (p: string) => { asked.push(p); return Promise.resolve(p.startsWith('/me/graph') ? reply : { entry: { body: '<b>body</b>' } }) },
    esc: escape, confText: (c: number) => `${c * 100}%`, setBusyAttr() {}, skelCards: () => '', renderRetryError() {}, isAuthFlowErr: () => false,
    replaceUrl: (u: string) => urls.push(u), layout,
  }).render(el('app-root'))
  await new Promise((r) => setTimeout(r, 5))
  if (canvas) { await new Promise((r) => setTimeout(r, 30)); for (const k of ['window', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia']) delete g[k] }
  return { els, asked, urls, drawn }
}
const reply = {
  view: 'map', center: null, total_notes: 4, edge_types: ['co_used', 'relates', 'supersedes'],
  nodes: [
    { id: 'a', title: '<img src=x onerror=alert(1)>', pattern: 'decisions', project: 'p', confidence: 0.9 }, { id: 'b', title: 'Second', pattern: 'observations', project: 'p', confidence: 0.9 },
    { id: 'old', title: 'Replaced note', pattern: 'observations', project: 'p', confidence: 0.9 }, { id: 'p', title: 'Tea: notes', pattern: 'projects', project: 'p', confidence: 0.1 },
  ],
  links: [[0, 1, 0, 0.3], [0, 1, 1, 1], [1, 2, 2, 1]],
}

Deno.test('the page asks for the whole map, hides replaced and pruned notes, and leaves co_used and part_of off until a note is picked', async () => {
  const { els, asked } = await page(reply), html = els['app-root'].innerHTML
  assert.deepEqual(asked, ['/me/graph?view=map'])
  assert.ok(els['g-status'].textContent.startsWith('2 notes in 1 topic, 2 links.'), els['g-status'].textContent)
  assert.match(html, /data-edge-type="co_used" aria-pressed="false"/)
  assert.match(html, /data-edge-type="part_of" aria-pressed="false"/)
  assert.match(html, /data-edge-type="relates" aria-pressed="true"/)
  assert.ok(els['g-canvas'].innerHTML.includes('aria-label="Map of your notes by topic"'))
  assert.ok(els['g-inspector'].innerHTML.includes('data-topic="0"'), 'every topic is a button beside the map')
  assert.ok(!/ style=| on[a-z]+=/.test(html + els['g-canvas'].innerHTML + els['g-inspector'].innerHTML), 'nothing the page policy blocks')
  assert.ok((await page(reply, '?pruned=1')).els['g-status'].textContent.startsWith('4 notes'))
})

Deno.test('/graph?center= opens on that note with all of its links, its text read then, and nothing unescaped', async () => {
  const { els, asked, urls } = await page(reply, '?center=a'), panel = els['g-inspector'].innerHTML
  assert.deepEqual(asked, ['/me/graph?view=map&center=a', '/me/entries/a'])
  assert.ok(panel.includes('Connected notes (2)') && panel.includes('<code>co_used</code>') && panel.includes('<code>relates</code>'), panel)
  assert.ok(panel.includes('&lt;img src=x') && !panel.includes('<img'))
  assert.equal(els['g-ins-body'].textContent, '<b>body</b>', 'the body goes in as text')
  els['g-back'].on.click()
  assert.ok(els['g-inspector'].innerHTML.includes('Most linked notes') && !els['g-inspector'].innerHTML.includes('<img'))
  assert.ok(urls.at(-1)!.startsWith('/graph?topic='))
  assert.ok((await page(reply, '?center=old')).els['g-inspector'].innerHTML.includes('replaced or pruned'), 'a link to a replaced note still opens it')
})

Deno.test('inside a topic no two titles touch, the most linked note has one, and a picked note shows its whole title', async () => {
  const { notes, links } = hairball(700), types = ['relates', 'supports', 'supersedes', 'part_of', 'co_used'], kept = links.filter((l) => l.type !== 'supersedes')
  const long = 'A title that goes on about the opening, the middle game and the endgame of one long evening at the club'
  const hub = notes.findIndex((n) => n.project === 'p-Chess' && n.pattern !== 'projects'); notes[hub].title = long
  for (let k = 0, i = 0; k < 12; i++) if (i !== hub && notes[i].project === 'p-Chess' && notes[i].pattern !== 'projects') { kept.push({ a: hub, b: i, type: 'relates', w: 1 }); k++ }
  const sent = { view: 'map', center: null, total_notes: notes.length, edge_types: types, nodes: notes, links: kept.map((l) => [l.a, l.b, types.indexOf(l.type), l.w]) }
  for (const size of [{ w: 740, h: 528 }, { w: 350, h: 456 }]) {
    const { drawn } = await page(sent, '?topic=p-Chess', size), titles = drawn.filter((d) => d.px === 11 && d.color === '--cl-ink-2')
    assert.ok(titles.length >= 4, `${titles.length} titles at ${size.w}`)
    assert.ok(titles.some((d) => d.text.startsWith('A title that goes on')), 'the most linked note comes first')
    drawn.forEach((a, i) => drawn.slice(i + 1).forEach((b) => assert.ok(a.x1 <= b.x0 || b.x1 <= a.x0 || Math.abs(a.y - b.y) >= (a.px + b.px) * 0.6, `${a.text} / ${b.text}`)))
    drawn.forEach((d) => assert.ok(d.x0 >= 0 && d.x1 <= size.w && d.y > 0 && d.y < size.h, `${d.text} stays on the map`))
    const one = (await page(sent, `?center=${notes[hub].id}`, size)).drawn.filter((d) => d.px === 13 && d.color === '--cl-ink')
    assert.equal(one.map((d) => d.text).join(' '), long)
  }
})

Deno.test('a "Notes by" container is not a note on the map, unless a link opens it', async () => {
  const more = { ...reply, nodes: [...reply.nodes, { id: 'notes-agent', title: 'Notes by agent', pattern: 'projects', project: 'notes-agent', confidence: 0.9 }] }
  assert.ok((await page(more)).els['g-status'].textContent.startsWith('2 notes in 1 topic'))
  assert.ok((await page(more, '?center=notes-agent')).els['g-status'].textContent.startsWith('3 notes'))
})

Deno.test('a server without the map view still gets a map of what it sends', async () => {
  const { els } = await page({ center: 'a', nodes: reply.nodes.slice(0, 2), edges: [{ src: 'a', dst: 'b', type: 'relates', weight: 1 }, { src: 'a', dst: 'gone', type: 'relates' }] })
  assert.ok(els['g-status'].textContent.startsWith('2 notes in 1 topic, 1 link.'))
  assert.ok((await page({ center: null, nodes: [], edges: [] })).els['g-canvas'].innerHTML.includes('No notes in the graph yet'))
})

const BUILT_IN = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']

Deno.test('a project, a topic or a title named like a built-in property of an object is a name like any other', () => {
  const under = (project: string, title: (i: number) => string) =>
    Array.from({ length: 12 }, (_, i) => ({ id: `${project}-${i}`, title: title(i), pattern: 'observations', project, confidence: 0.9, subject: '' }))
  for (const name of BUILT_IN) {
    const members = under(name, (i) => `Kettle ${i}`)
    const [unnamed, ...others] = layout.build(members, [], { titles: {} }).groups
    assert.deepEqual([unnamed.key, unnamed.label, unnamed.title, unnamed.members.length, others.length], [name, name, name, 12, 0])

    const own = { id: name, title: 'Tea club', pattern: 'projects', project: name, confidence: 0.9, subject: '' }
    const [titled] = layout.build([own, ...members], []).groups
    assert.deepEqual([titled.key, titled.label, titled.members.length], [name, 'Tea club', 13])

    const [elsewhere] = layout.build(members, [], { titles: Object.fromEntries([[name, 'Tea club']]) }).groups
    assert.equal(elsewhere.label, 'Tea club')
  }
  const together = BUILT_IN.flatMap((name) => under(name, () => `${name} ${name} kettle`)), all = layout.build(together, [])
  assert.deepEqual(all.groups.map((g) => g.label).sort(), [...BUILT_IN].sort())
  assert.ok([...all.x, ...all.y, ...all.r].every(Number.isFinite))
  assert.deepEqual(layout.words('constructor constructor __proto__ __proto__').map((w) => w.key), ['constructor', '__proto__'])
})

Deno.test('the page draws and opens notes, topics and kinds named like a built-in property', async () => {
  for (const name of BUILT_IN) {
    const nodes = Array.from({ length: 6 }, (_, i) => ({ id: i ? `n${i}` : name, title: `${name} ${i}`, pattern: name, project: name, confidence: 0.9 }))
    const sent = { view: 'map', center: null, total_notes: 6, edge_types: [], nodes, links: [] }
    const whole = await page(sent)
    assert.ok(whole.els['g-status'].textContent.startsWith('6 notes in 1 topic'), whole.els['g-status'].textContent)
    const topic = (await page(sent, `?topic=${name}`)).els['g-inspector'].innerHTML
    assert.ok(topic.includes(`>${name} 0</h2>`) && topic.includes(`<span class="cl-chip">6 ${name}</span>`), topic)
    const note = await page(sent, `?center=${name}`)
    assert.ok(note.asked.includes(`/me/entries/${name}`), 'its text is asked for')
    assert.equal(note.els['g-ins-body'].textContent, '<b>body</b>')
    assert.ok(!note.els['g-inspector'].innerHTML.includes('native code'))
  }
})

Deno.test('the graph styles only use the design tokens', () => {
  assert.equal(/#[0-9a-f]{3,8}\b|rgb\(|url\(/i.exec(GRAPH_CSS), null)
  assert.ok(!/\bmemory\b/i.test(graphClient.toString() + graphLayout.toString()), 'the site never says it to a person')
})
