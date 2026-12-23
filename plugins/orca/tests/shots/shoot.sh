#!/bin/bash
# Draws a .clyde file with the plugin's page in headless Chromium, at 2200, 1440 and 520px, light and dark.
# It prints one line for each picture: text that's cut off, text that runs off the page, and text under 14px.
#   tests/shots/shoot.sh [file.clyde] [folder for the pictures] [page folder, to draw an older page]
# Needs bun and a Chromium from Playwright (npx playwright install chromium-headless-shell).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
fx="${1:-$here/made-up.clyde}"; out="${2:-${TMPDIR:-/tmp}/clyde-shots}"; src="${3:-$here/../../page}"
name="$(basename "$fx" .clyde)"; mkdir -p "$out"; out="$(cd "$out" && pwd)"
bun build "$src/desk.ts" --outfile "$out/desk.js" --target browser --format iife >/dev/null
cp "$src/desk.css" "$out/desk.css"; rm -rf "$out/fonts"; cp -R "$src/fonts" "$out/fonts"
python3 - "$src/index.html" "$fx" "$out/$name.html" <<'PY'
import sys, json
html = open(sys.argv[1]).read(); fx = open(sys.argv[2]).read()
stub = """<script>
const q = new URLSearchParams(location.search);
document.documentElement.className = q.get('theme') || 'light';
const FX = %s;
window.orca = { document: { onDidChange: (cb) => setTimeout(() => cb({ content: { kind: 'text', text: FX } }), 0) },
  plugin: { request: async (n) => n === 'sheet.read' ? { linked: true, stamp: q.get('stamp') || 'WORKING', answers: {} } : {}, on: () => ({ dispose() {} }) } };
addEventListener('load', () => setTimeout(async () => {
  await document.fonts.ready;
  if (q.get('open')) document.querySelectorAll('details').forEach((d) => d.open = true);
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
  const m = document.createElement('pre'); m.id = 'metrics';
  m.textContent = JSON.stringify({ vw, pageWidth: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, smallCount: small.size, smallest: Math.min(99, ...[...small].map(parseFloat)), small: [...small].slice(0, 4), cut, over });
  document.body.append(m);
}, 300));
</script>""" % json.dumps(fx)
html = html.replace('<script type="module" src="desk.ts"></script>', stub + '<script src="desk.js"></script>')
open(sys.argv[3], 'w').write(html)
PY
chrome="$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell | tail -1)"
for theme in light dark; do for w in 2200 1440 520; do
  url="file://$out/$name.html?theme=$theme${EXTRA:-}"
  h=$("$chrome" --headless --disable-gpu --hide-scrollbars --window-size=$w,900 --virtual-time-budget=4000 --dump-dom "$url" 2>/dev/null | grep -o '<pre id="metrics">[^<]*' | sed 's/<pre id="metrics">//; s/&quot;/"/g')
  height=$(echo "$h" | python3 -c 'import sys,json; print(max(600, json.load(sys.stdin)["height"]))')
  "$chrome" --headless --disable-gpu --hide-scrollbars --window-size=$w,$height --virtual-time-budget=4000 --screenshot="$out/$name-$theme-$w${TAG:-}.png" "$url" >/dev/null 2>&1
  echo "$name $theme $w $h"
done; done
