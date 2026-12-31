// Draws a sheet with the plugin's real page in headless Chromium and says what stands in its header.
// Needs bun and a Chromium from Playwright (npx playwright install chromium-headless-shell). Without them, `canDraw` is false.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const browsers = join(homedir(), "Library/Caches/ms-playwright");
const chrome = (existsSync(browsers) ? readdirSync(browsers) : []).filter((d) => d.startsWith("chromium_headless_shell-")).sort()
  .flatMap((d) => readdirSync(join(browsers, d)).map((x) => join(browsers, d, x, "chrome-headless-shell"))).filter(existsSync).at(-1);
const has = (cmd: string) => { try { execFileSync(cmd, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
export const canDraw = Boolean(chrome) && has("bun");

export type Drawn = {
  /** The header's buttons and stamps, as their words. */
  buttons: string[]; stamps: string[];
  /** Where Start is, or null when it isn't drawn. */
  start: { top: number; bottom: number; left: number; right: number } | null;
  width: number; height: number;
  /** The answers the page sent the worker after Start was pressed, when `press` is set. */
  asked: [string, Record<string, unknown>][];
};
type How = { stamp?: string; answers?: Record<string, unknown>; width?: number; height?: number; /** Presses Start once the page is drawn. */ press?: boolean; /** Another page folder, to draw an older page. */ page?: string };

const built = new Map<string, string>();
function build(page: string) {
  if (!built.has(page)) {
    const out = mkdtempSync(join(tmpdir(), "clyde-draw-"));
    execFileSync("bun", ["build", join(page, "desk.ts"), "--outfile", join(out, "desk.js"), "--target", "browser", "--format", "iife"], { stdio: "ignore" });
    cpSync(join(page, "desk.css"), join(out, "desk.css"));
    built.set(page, out);
  }
  return built.get(page)!;
}

let nth = 0;
export function drawSheet(sheet: object, { stamp = "WAITING FOR YOU", answers = {}, width = 1512, height = 982, press = false, page = join(here, "../page") }: How = {}): Drawn {
  const out = build(page), safe = (v: unknown) => JSON.stringify(v).replaceAll("</", "<\\/");
  const stub = `<script>
const FX = ${safe(JSON.stringify(sheet))}, asked = [];
window.orca = { document: { onDidChange: (cb) => setTimeout(() => cb({ content: { kind: 'text', text: FX } }), 0) },
  plugin: { request: async (n, i) => (n === 'sheet.read' ? { linked: true, stamp: ${safe(stamp)}, answers: ${safe(answers)} } : n === 'sheet.answer' ? (asked.push([n, i]), { said: i.said, at: '', phase: 'sent' }) : null), on: () => ({ dispose() {} }) } };
addEventListener('load', () => setTimeout(() => {
  const side = document.querySelector('.mast .side'), words = (q) => [...(side?.querySelectorAll(q) ?? [])].map((e) => e.textContent);
  const go = [...(side?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Start'), r = go?.getBoundingClientRect();
  if (${press}) go?.click();
  const m = document.createElement('pre'); m.id = 'drawn';
  m.textContent = JSON.stringify({ asked, buttons: words('button'), stamps: words('.stamp'), start: r ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right } : null, width: innerWidth, height: innerHeight });
  document.body.append(m);
}, 300));
</script>`;
  const file = join(out, `sheet-${nth++}.html`);
  writeFileSync(file, readFileSync(join(page, "index.html"), "utf8").replace('<script type="module" src="desk.ts"></script>', `${stub}<script src="desk.js"></script>`));
  const dom = execFileSync(chrome!, ["--headless", "--use-mock-keychain", "--disable-gpu", "--hide-scrollbars", `--window-size=${width},${height}`, "--virtual-time-budget=3000", "--dump-dom", `file://${file}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
  const m = /<pre id="drawn">([^<]*)/.exec(dom);
  if (!m) throw new Error("The page didn't draw.");
  return JSON.parse(m[1].replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
}
