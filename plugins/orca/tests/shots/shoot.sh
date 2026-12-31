#!/bin/bash
# Draws a .clyde file with the plugin's page in headless Chromium, light and dark, at 2200, 1512, 1440 and 520px, at 1220px (a sheet
# alone on a 14-inch laptop) and at 600px (beside the chat). Those two have about 760px of height.
# It prints one line for each picture: text that's cut off, that runs off the page, that's under 14px, or that lies on other text.
#   tests/shots/shoot.sh [file.clyde] [folder for the pictures] [page folder, to draw an older page]
# Needs bun and a Chromium from Playwright (npx playwright install chromium-headless-shell).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
fx="${1:-$here/made-up.clyde}"; out="${2:-${TMPDIR:-/tmp}/clyde-shots}"; src="${3:-$here/../../page}"
name="$(basename "$fx" .clyde)"; mkdir -p "$out"; out="$(cd "$out" && pwd)"
bun build "$src/desk.ts" --outfile "$out/desk.js" --target browser --format iife >/dev/null
cp "$src/desk.css" "$out/desk.css"; rm -rf "$out/fonts"; cp -R "$src/fonts" "$out/fonts"
python3 - "$src/index.html" "$fx" "$out/$name.html" <<'PY'
import sys, json, os
html = open(sys.argv[1]).read(); fx = open(sys.argv[2]).read()
folder = os.path.join(os.path.dirname(os.path.abspath(sys.argv[2])), "logs")
logs = {f: open(os.path.join(folder, f), errors="replace").read()[-200000:] for f in os.listdir(folder)} if os.path.isdir(folder) else {}
stub = """<script>
const q = new URLSearchParams(location.search);
document.documentElement.className = q.get('theme') || 'light';
const FX = %s, LOGS = %s, kept = JSON.parse(q.get('kept') || '{}');
window.orca = { document: { onDidChange: (cb) => setTimeout(() => cb({ content: { kind: 'text', text: FX } }), 0) },
  plugin: { request: async (n, i) => {
    (window.asked ??= []).push([n, i]);
    if (n === 'sheet.read') return { linked: true, stamp: q.get('stamp') || 'WORKING', answers: structuredClone(kept) };
    if (n === 'sheet.open') return {};
    if (n === 'sheet.log') { if (!(i.file in LOGS)) throw new Error('This log is missing.'); return { text: LOGS[i.file], cut: false }; }
    const a = { said: i.said ?? 'approve', at: '', phase: n === 'sheet.hold' ? 'held' : 'sent' };
    for (const [k, words] of Object.entries(i.comments ?? {})) if (kept[k]?.phase === 'held' && kept[k].said === words) kept[k].phase = 'sent';
    return kept[i.key] = a;
  }, on: () => ({ dispose() {} }) } };
addEventListener('load', () => setTimeout(async () => {
  await document.fonts.ready;
  if (q.get('open')) document.querySelectorAll('details').forEach((d) => d.open = true);
  // open=1 opens every step and every log.
  if (q.get('open')) for (let k = 0, b; k < 99 && (b = document.querySelector('.nm[aria-expanded=false], .peek[aria-expanded=false]')); k++) b.click(), await new Promise((r) => setTimeout(r, 5));
  if (q.get('note')) document.querySelectorAll('.l')[+q.get('note')]?.querySelector('button, code')?.click?.() ?? document.querySelectorAll('button.l')[+q.get('note')]?.click();
  await new Promise((r) => setTimeout(r, 900));
  const vw = document.documentElement.clientWidth, small = new Set(), cut = [], over = [];
  const walk = document.createTreeWalker(document.getElementById('desk'), NodeFilter.SHOW_TEXT);
  for (let n; (n = walk.nextNode());) {
    const el = n.parentElement, t = n.textContent.trim(); if (!t || !el.getClientRects().length) continue;
    const cs = getComputedStyle(el), px = parseFloat(cs.fontSize);
    if (px < 14 && !el.closest('.stamp')) small.add(px + 'px ' + (el.className?.baseVal ?? el.className ?? el.tagName) + ': ' + t.slice(0, 24));
    for (let a = el; a && a.id !== 'desk'; a = a.parentElement) { const s = getComputedStyle(a); if (s.overflowX !== 'visible' && a.scrollWidth > a.clientWidth + 1 && !/auto|scroll/.test(s.overflowX)) { cut.push(t.slice(0, 30)); break; } }
    const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect();
    if (b.right > vw + 1) over.push(t.slice(0, 30));
  }
  // Two pieces of text on top of each other can't be read, and none of the checks above sees it.
  const boxes = [], clash = []; walk.currentNode = document.getElementById('desk');
  for (let n; (n = walk.nextNode());) { const el = n.parentElement, t = n.textContent.trim(); if (!t || !el.getClientRects().length || el.closest('.stamp, .out .text')) continue;
    const r = document.createRange(); r.selectNodeContents(n); for (const b of r.getClientRects()) boxes.push([b, t]); }
  boxes.forEach(([a, s], i) => boxes.slice(i + 1).forEach(([b, t]) => { if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 3 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 7) clash.push(s.slice(0, 20) + ' / ' + t.slice(0, 20)); }));
  const m = document.createElement('pre'); m.id = 'metrics';
  m.textContent = JSON.stringify({ vw, pageWidth: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, smallCount: small.size, smallest: Math.min(99, ...[...small].map(parseFloat)), small: [...small].slice(0, 4), cut, over, clash: clash.slice(0, 5) });
  document.body.append(m);
}, 300));
</script>""" % tuple(json.dumps(x).replace("</", "<\\/") for x in (fx, logs))
html = html.replace('<script type="module" src="desk.ts"></script>', stub + '<script src="desk.js"></script>')
open(sys.argv[3], 'w').write(html)
PY
chrome="$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell | tail -1)"
for theme in light dark; do for w in 2200 1512 1440 1220 600 520; do
  url="file://$out/$name.html?theme=$theme${EXTRA:-}"
  h=$("$chrome" --headless --use-mock-keychain --disable-gpu --hide-scrollbars --window-size=$w,400 --virtual-time-budget=4000 --dump-dom "$url" 2>/dev/null | grep -o '<pre id="metrics">[^<]*' | sed 's/<pre id="metrics">//; s/&quot;/"/g')
  height=$(echo "$h" | python3 -c 'import sys,json; print(max(760, json.load(sys.stdin)["height"]))')
  "$chrome" --headless --use-mock-keychain --disable-gpu --hide-scrollbars --window-size=$w,$height --virtual-time-budget=4000 --screenshot="$out/$name-$theme-$w${TAG:-}.png" "$url" >/dev/null 2>&1
  echo "$name $theme $w $h"
done; done
