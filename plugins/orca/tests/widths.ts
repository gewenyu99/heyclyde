// Draws sheets with the plugin's real page at many widths in one run of headless Chromium, and says what can't be read.
// Each width is a frame of its own, so media and container queries answer to it.
// Needs bun and a Chromium from Playwright (npx playwright install chromium-headless-shell). Without them, `canDraw` is false.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const browsers = join(homedir(), "Library/Caches/ms-playwright");
export const chrome = (existsSync(browsers) ? readdirSync(browsers) : []).filter((d) => d.startsWith("chromium_headless_shell-")).sort()
  .flatMap((d) => readdirSync(join(browsers, d)).map((x) => join(browsers, d, x, "chrome-headless-shell"))).filter(existsSync).at(-1);
const has = (cmd: string) => { try { execFileSync(cmd, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
export const canDraw = Boolean(chrome) && has("bun");

/** What's wrong at one width. Every list is empty when the sheet can be read. */
export type Seen = {
  width: number;
  /** Words broken in the middle, which is what a column with no room does to its text. */
  broken: string[];
  /** Text that runs off the page, text that's cut off, and text that lies on other text. */
  over: string[]; cut: string[]; clash: string[];
  /** A case's description that doesn't start where its values do, once they stand under each other. */
  crooked: string[];
  /** The most lines a note beside code takes. */
  noteLines: number;
};

const built = new Map<string, string>();
export function build(page: string) {
  if (!built.has(page)) {
    const out = mkdtempSync(join(tmpdir(), "clyde-widths-"));
    execFileSync("bun", ["build", join(page, "desk.ts"), "--outfile", join(out, "desk.js"), "--target", "browser", "--format", "iife"], { stdio: "ignore" });
    cpSync(join(page, "desk.css"), join(out, "desk.css"));
    if (existsSync(join(page, "fonts"))) cpSync(join(page, "fonts"), join(out, "fonts"), { recursive: true });
    built.set(page, out);
  }
  return built.get(page)!;
}

/** Runs inside each frame. */
const LOOK = `
const FX = parent.FX[+new URLSearchParams(location.search).get('i')];
window.orca = { document: { onDidChange: (cb) => setTimeout(() => cb({ content: { kind: 'text', text: FX } }), 0) },
  plugin: { request: async (n) => (n === 'sheet.read' ? { linked: true, stamp: 'WAITING FOR YOU', answers: {}, lost: true, said: 'The lid closes now and every check passes. It is in plugins/kettle/a-rather-long-name-for-a-file.ts.' } : n === 'sheet.log' ? { text: '', cut: false } : {}), on: () => ({ dispose() {} }) } };
addEventListener('load', () => setTimeout(async () => {
  await document.fonts.ready;
  document.querySelectorAll('details').forEach((d) => d.open = true);
  for (let k = 0, b; k < 99 && (b = document.querySelector('.nm[aria-expanded=false], .peek[aria-expanded=false]')); k++) b.click(), await new Promise((r) => setTimeout(r, 1));
  await document.fonts.ready;
  const desk = document.getElementById('desk'), vw = document.documentElement.clientWidth, broken = [], over = [], cut = [], clash = [], boxes = [];
  const walk = document.createTreeWalker(desk, NodeFilter.SHOW_TEXT), r = document.createRange();
  for (let n; (n = walk.nextNode());) {
    const el = n.parentElement, t = n.textContent;
    if (!t.trim() || !el.getClientRects().length) continue;
    r.selectNodeContents(n);
    if (r.getBoundingClientRect().right > vw + 1) over.push(t.trim().slice(0, 40));
    for (let a = el; a && a !== desk; a = a.parentElement) { const s = getComputedStyle(a); if (s.overflowX !== 'visible' && !/auto|scroll/.test(s.overflowX) && a.scrollWidth > a.clientWidth + 1) { cut.push(t.trim().slice(0, 40)); break; } }
    if (!el.closest('.stamp, .out .text')) for (const b of r.getClientRects()) boxes.push([b, t.trim()]);
    // A path or a long name from the code may wrap anywhere. A word of up to 14 letters may not.
    for (const m of t.matchAll(/[\\p{L}\\p{N}']{2,}/gu)) {
      if (m[0].length > 14) continue;
      const before = t.slice(0, m.index).split(/[\\s-]/).at(-1), after = t.slice(m.index + m[0].length).split(/[\\s-]/)[0];
      if (before.length + m[0].length + after.length > 24 || /[/_]/.test(before + after)) continue;
      r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
      const tops = [...r.getClientRects()].filter((b) => b.width).map((b) => b.top);
      if (Math.max(...tops) - Math.min(...tops) > 4) broken.push(m[0]);
    }
  }
  boxes.forEach(([a, s], i) => boxes.slice(i + 1).forEach(([b, t]) => { if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 3 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 7) clash.push(s.slice(0, 20) + ' / ' + t.slice(0, 20)); }));
  const crooked = [...desk.querySelectorAll('.sheet')].flatMap((s) => { const v = [...s.querySelectorAll('.l .v > span')], d = [...s.querySelectorAll('.tr small')].filter((e) => e.textContent);
    return v.length && getComputedStyle(v[0].parentElement).display === 'flex' ? d.filter((e) => v.some((x) => Math.abs(x.getBoundingClientRect().left - e.getBoundingClientRect().left) > 2)).map((e) => e.textContent) : []; });
  const noteLines = Math.max(0, ...[...desk.querySelectorAll('.say > span')].map((e) => { r.selectNodeContents(e); return new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size; }));
  if (!desk.querySelector('.paper')) broken.push('NOTHING WAS DRAWN');
  parent.postMessage({ i: +new URLSearchParams(location.search).get('i'), width: vw, broken, over, cut, clash: clash.slice(0, 9), crooked, noteLines }, '*');
}, 60));`;

/** Draws every sheet at every width. The result has one list for each sheet, in the order of the widths. */
export function lookAt(sheets: object[], widths: number[], page = join(here, "../page")): Seen[][] {
  const out = build(page), safe = (v: unknown) => JSON.stringify(v).replaceAll("</", "<\\/");
  writeFileSync(join(out, "frame.html"), readFileSync(join(page, "index.html"), "utf8").replace('<script type="module" src="desk.ts"></script>', `<script>${LOOK}</script><script src="desk.js"></script>`));
  writeFileSync(join(out, "all.html"), `<!doctype html><meta charset="utf-8"><body><script>
const FX = ${safe(sheets.map((s) => JSON.stringify(s)))}, widths = ${safe(widths)}, seen = [], jobs = FX.flatMap((_, i) => widths.map((w) => [i, w]));
window.FX = FX;
const next = () => { const job = jobs.shift(); if (!job) return; const f = document.createElement('iframe'); f.style.cssText = 'border:0;position:absolute;left:0;top:0;height:900px;width:' + job[1] + 'px'; f.src = 'frame.html?i=' + job[0]; f.dataset.job = job; document.body.append(f); };
addEventListener('message', (e) => { seen.push(e.data); [...document.querySelectorAll('iframe')].find((f) => f.contentWindow === e.source)?.remove(); next();
  if (seen.length === FX.length * widths.length) { const m = document.createElement('pre'); m.id = 'seen'; m.textContent = JSON.stringify(seen); document.body.append(m); } });
for (let k = 0; k < 8; k++) next();
</script></body>`);
  const dom = execFileSync(chrome!, ["--headless", "--use-mock-keychain", "--disable-gpu", "--hide-scrollbars", "--allow-file-access-from-files", "--window-size=2600,1000", "--virtual-time-budget=600000", "--dump-dom", `file://${join(out, "all.html")}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 << 20, timeout: 120_000 });
  const m = /<pre id="seen">([^<]*)/.exec(dom);
  if (!m) throw new Error("The page didn't draw at every width.");
  const seen = JSON.parse(m[1].replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")) as (Seen & { i: number })[];
  return sheets.map((_, i) => widths.map((w) => seen.find((s) => s.i === i && s.width === w)!));
}
