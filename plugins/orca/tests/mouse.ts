// Opens the wall, or a sheet, as the person sees it: the real page in headless Chromium, the real worker behind it, and a mouse that really moves.
// Clyde and Orca are the fakes. Needs what widths.ts needs, so ask its `canDraw` first.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Owner } from "../core/owner.ts";
import type { Quest } from "../core/wall.ts";
import { desk } from "../worker.ts";
import { fakeClyde, fakeOrca, onlyJson, tempDir, tempHome } from "./fakes.ts";
import { build, chrome } from "./widths.ts";

/** Has the page ask this process, and keeps whatever breaks in it. */
const BRIDGE = `
const waiting = new Map(); let nth = 0; window.broke = [];
window.onerror = (m) => void broke.push(String(m)); window.onunhandledrejection = (e) => void broke.push(String(e.reason));
window.answer = (n, value, error) => { const w = waiting.get(n); waiting.delete(n); error ? w[1](new Error(error)) : w[0](value); };
window.orca = { document: { onDidChange: (cb) => setTimeout(() => cb({ content: { kind: 'text', text: window.FILE ?? '{"kind":"wall"}' } })) },
  plugin: { on: () => ({ dispose() {} }), request: (name, input) => new Promise((ok, no) => (waiting.set(++nth, [ok, no]), toWorker(JSON.stringify([nth, name, input])))) } };`;

/** A computer with these repos and no others. The person's own folders never show up in a test. */
function computer(repos: string[]) {
  process.env.HOME = tempDir();
  repos.forEach(checkout);
}

function checkout(slug: string) {
  const git = join(process.env.HOME!, "code", slug.replace("/", "-"), ".git");
  mkdirSync(git, { recursive: true });
  writeFileSync(join(git, "config"), `[remote "origin"]\n\turl = https://github.com/${slug}.git\n`);
}

/** With a `policy`, the page is held to that Content-Security-Policy. */
export async function openWall(page = join(dirname(fileURLToPath(import.meta.url)), "../page"), policy = "") {
  const out = build(page), proc = spawn(chrome!, ["--headless", "--use-mock-keychain", "--remote-debugging-port=0", "--hide-scrollbars", "--allow-file-access-from-files", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  writeFileSync(join(out, "wall.html"), readFileSync(join(page, "index.html"), "utf8").replace('<script type="module" src="desk.ts"></script>', `<script>${BRIDGE}</script><script src="desk.js"></script>`)
    .replace(/<head>/i, (m) => (policy ? `${m}<meta http-equiv="Content-Security-Policy" content="${policy}">` : m)));
  const url = await new Promise<string>((ok, no) => {
    let said = "";
    proc.stderr!.on("data", (d) => (said += d, /ws:\/\/\S+/.test(said) && ok(/ws:\/\/\S+/.exec(said)![0])));
    proc.on("exit", () => no(new Error(`Chromium didn't open. ${said.slice(0, 200)}`)));
  });
  const socket = new WebSocket(url), answers = new Map<number, (m: any) => void>();
  await new Promise((ok) => (socket.onopen = ok));
  let nth = 0, sessionId: string | undefined, worker: Record<string, (input: any) => Promise<unknown>> = {};
  const send = (method: string, params: object = {}) => new Promise<any>((ok, no) => {
    answers.set(++nth, (m) => (m.error ? no(new Error(`${method}: ${m.error.message}`)) : ok(m.result)));
    socket.send(JSON.stringify({ id: nth, method, params, sessionId }));
  });
  const js = async (code: string): Promise<any> => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: code, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  let busy = 0;
  const errors: string[] = [];
  socket.onmessage = async ({ data }) => {
    const m = JSON.parse(String(data));
    if (m.id) return answers.get(m.id)?.(m), void answers.delete(m.id);
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((x: any) => x.value ?? x.description).join(" "));
    if (m.method === "Log.entryAdded" && m.params.entry.level === "error") errors.push(m.params.entry.text);
    if (m.method !== "Runtime.bindingCalled") return;
    const [n, name, input] = JSON.parse(m.params.payload);
    busy++;
    const said = await worker[name](input).then((v) => [onlyJson(v), ""], (e: Error) => [null, e.message]);
    await js(`answer(${n}, ${JSON.stringify(said[0])}, ${JSON.stringify(said[1])})`);
    busy--;
  };
  /** The clones the page asked for that haven't ended. */
  const clones = new Map<string, (error?: string) => void>();
  const clone = (slug: string) => new Promise<void>((ok, no) => void clones.set(slug, (error) => (error ? no(new Error(error)) : (checkout(slug), ok()))));
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  sessionId = (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  await send("Page.enable"), await send("Runtime.enable"), await send("Log.enable"), await send("Runtime.addBinding", { name: "toWorker" });

  /** Waits until the page and the worker have nothing left to say to each other. */
  const settle = async () => {
    for (let quiet = 0, i = 0; quiet < 3 && i < 500; i++) quiet = busy || await js("waiting.size") ? 0 : quiet + 1, await new Promise((r) => setTimeout(r, 8));
  };
  const mouse = (type: string, [x, y]: number[], held = 1) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: held, clickCount: 1 });
  /** Where something can really be pressed. Throws when it isn't there, is off the screen, or lies under something else. */
  const spot = async (find: string, what: string): Promise<number[]> => {
    const at = await js(`(() => { const e = ${find}; if (!e) return "isn't there"; e.scrollIntoView({ block: "nearest" }); const b = e.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + Math.min(b.height / 2, 24);
      const top = document.elementFromPoint(x, y); return !top ? "is off the screen" : e.contains(top) || top.contains(e) ? [x, y] : "lies under " + top.className; })()`);
    if (typeof at === "string") throw new Error(`${what} ${at}.`);
    return at;
  };
  const note = (id: number) => `document.querySelector('[data-id="${id}"]')`;
  const go = async (file: string, ready: string) => {
    const drawn = `file://${join(out, file)}`;
    await send("Page.navigate", { url: "about:blank" }), await send("Page.navigate", { url: drawn });
    while (!await js(`location.href === ${JSON.stringify(drawn)} && Boolean(document.querySelector(${JSON.stringify(ready)}))`).catch(() => false)) await new Promise((r) => setTimeout(r, 8));
    await settle();
  };
  const press = async (find: string, what: string) => {
    const at = await spot(find, what);
    await mouse("mousePressed", at), await mouse("mouseReleased", at, 0), await settle();
  };
  return {
    /** A new board, drawn at this size. */
    async show(quests: Quest[], { repos = ["acme/kettle", "acme/toaster"], width = 1512, height = 982, orca = fakeOrca(), home = tempHome(), stored = {} as Record<string, any>, owner = undefined as Owner | undefined } = {}) {
      computer(repos);
      const clyde = fakeClyde(quests), host = { storage: { get: async (k: string) => structuredClone(stored[k] ?? null), set: async (k: string, v: unknown) => void (stored[k] = structuredClone(v)), delete: async (k: string) => void delete stored[k] }, host: { call: async () => {} }, panels: { post: () => {} } };
      worker = desk(host as any, { clyde: clyde.clyde, orca: orca.orca, home, clone, ...(owner ? { owner } : {}) }) as typeof worker;
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await go("wall.html", ".wall [data-bin]");
      return clyde;
    },
    /** Opens a sheet's text, with the worker of the last board behind it. */
    async sheet(text: string, { width = 1512, height = 982 } = {}) {
      const file = `<script>window.FILE = ${JSON.stringify(text).replaceAll("</", "<\\/")}</script>`;
      writeFileSync(join(out, "one-sheet.html"), readFileSync(join(out, "wall.html"), "utf8").replace("<script>", () => `${file}<script>`));
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await go("one-sheet.html", ".paper");
    },
    /** Presses whatever this finds with the real mouse, types where the cursor stands, and has the page look again. */
    click: (find: string) => press(find, find),
    type: async (text: string) => (await send("Input.insertText", { text }), await settle()),
    /** Ends a clone, and has the page look again. */
    cloned: async (slug: string, error?: string) => (clones.get(slug)!(error), clones.delete(slug), await js("void document.dispatchEvent(new Event('visibilitychange'))"), await settle()),
    look: async () => (await js("void document.dispatchEvent(new Event('visibilitychange'))"), await settle()),
    js,
    /** Saves what the page looks like now, to look at by eye. */
    shot: async (file: string) => writeFileSync(file, Buffer.from((await send("Page.captureScreenshot")).data, "base64")),
    /** Opens a note, or presses one of its buttons. */
    press: (id: number, button?: string) => press(button ? `[...(${note(id)}?.querySelectorAll('button') ?? [])].find((b) => b.textContent === ${JSON.stringify(button)})` : note(id), button ? `"${button}" on #${id}` : `#${id}`),
    async drag(id: number, to: string) {
      const from = await spot(note(id), `#${id}`), end = await spot(`document.querySelector(${JSON.stringify(to)})`, to);
      await mouse("mousePressed", from);
      for (let i = 1; i <= 10; i++) await mouse("mouseMoved", from.map((v, k) => v + (end[k] - v) * i / 10));
      await mouse("mouseReleased", end, 0), await settle();
    },
    async key(id: number, key: string) {
      await js(`${note(id)}.focus()`), await send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key }), await settle();
    },
    /** What stands on the screen: each bin's notes, a note's words, its buttons, and what the wall says went wrong. */
    bin: (name: string): Promise<number[]> => js(`[...document.querySelectorAll('[data-bin="${name}"] [data-id]')].map((e) => Number(e.dataset.id))`),
    words: (id: number): Promise<string> => js(`${note(id)}.innerText`),
    buttons: (id: number): Promise<string[]> => js(`[...${note(id)}.querySelectorAll('button')].map((b) => b.textContent)`),
    inView: (id: number): Promise<boolean> => js(`(() => { const b = ${note(id)}.getBoundingClientRect(); return b.bottom > 0 && b.top < innerHeight; })()`),
    scroll: (y: number) => js(`scrollTo(0, ${y})`),
    /** What went wrong, only when the person can see it. */
    says: (): Promise<string> => js(`(() => { const e = document.querySelector('[role=status]'), b = e.getBoundingClientRect(); return b.height && b.top >= 0 && b.bottom <= innerHeight ? e.innerText : ""; })()`),
    broke: (): Promise<string[]> => js("broke"),
    /** Every error the browser itself wrote down since the wall opened: exceptions, console.error and what a policy refused. */
    errors,
    picture: async (file: string) => writeFileSync(file, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64")),
    close: () => (proc.removeAllListeners("exit"), socket.close(), proc.kill()),
  };
}
