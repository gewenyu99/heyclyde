// "Waiting for you" with nothing to press sent the person into the chat, and each time it was another case nobody had tested.
// So this doesn't test one case. It draws every kind of sheet, answer and chat there is, and presses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { answerKey } from "../core/sheet.ts";
import { fakeOrca, quest, tempHome } from "./fakes.ts";
import { openWall } from "./mouse.ts";
import { canDraw } from "./widths.ts";

const page = canDraw ? await openWall() : null!, skip = canDraw ? false : "needs bun and Playwright's Chromium";
after(() => page?.close());

const STATES = { d: "done", n: "next", s: "skipped", w: "now" } as const;
const plan = (states: string, blocks: object[] = []) => [...states].map((c, i) => ({ id: `s${i}`, name: `Step ${i + 1}`, how: "Made up.", state: STATES[c as keyof typeof STATES], blocks: c === "w" ? blocks : [] }));
const ASK = { type: "decision", question: "Which color?", options: [{ label: "Blue", text: "Like the sky" }, { label: "Red", text: "" }] };
const RUN = { type: "action", command: "boil the kettle", why: "It makes tea." }, ODD = { ...RUN, command: "boil\u202e the kettle" };
const REVIEW = { type: "review", verdict: "One bug.", files: [{ name: "a.ts", lines: [{ n: 1, code: "const a = 1;" }] }], comments: [{ id: "c1", at: "a.ts:1", title: "Wrong number", says: "It should be 2.", post: "This should be 2." }] };
const sheet = (more: object) => (launch: string, id: number) => JSON.stringify({ kind: "sheet", quest: id, launch, title: "Made up.", status: "Half done.", needs: "Comment on the steps, then press Start.", ...more });

/** Every kind of sheet an agent can leave behind when it stops. */
const FILES: Record<string, ((launch: string, id: number) => string) | null> = {
  "no sheet": null,
  "an empty file": () => "",
  "a file cut short": (launch, id) => `{ "kind": "sheet", "quest": ${id}, "launch": "${launch}", "title": "Ma`,
  "a file that isn't a sheet": () => "Hello.",
  "a sheet of another start": () => sheet({ blocks: [ASK] })("an-older-one", 1),
  "a sheet with nothing on it": sheet({}),
  "a sheet with only text": sheet({ blocks: [{ type: "text", text: "All good." }] }),
  "a new plan": sheet({ plan: plan("nnn") }),
  "a plan with a step done": sheet({ plan: plan("dnn") }),
  "a plan with a step skipped": sheet({ plan: plan("snn") }),
  "a stop inside a step": sheet({ plan: plan("dwn") }),
  "a stop inside the last step": sheet({ plan: plan("ddw") }),
  "every step done": sheet({ plan: plan("ddd") }),
  "every step skipped or done": sheet({ plan: plan("dss") }),
  "a question": sheet({ blocks: [ASK] }),
  "a question while a step runs": sheet({ plan: plan("dwn"), blocks: [ASK] }),
  "a question inside the running step": sheet({ plan: plan("dwn", [ASK]) }),
  "a question in an unstarted step": sheet({ plan: [{ title: "Prepare", status: "in_progress", blocks: [RUN] }] }),
  "two questions": sheet({ blocks: [ASK, { ...ASK, question: "Which fruit?", options: [{ label: "Pear", text: "" }] }] }),
  "a plan numbered for another quest": sheet({ quest: 9001, plan: plan("nn") }),
  "two running steps": sheet({ plan: [{ title: "Check", status: "now", blocks: [ASK] }, ...plan("w", [RUN])] }),
  "two matching decisions": sheet({ plan: plan("w", [{ ...ASK, at: "fruit.ts:1" }]), blocks: [{ ...ASK, at: "fruit.ts:2" }] }),
  "two matching commands": sheet({ plan: plan("w", [RUN]), blocks: [RUN] }),
  "two matching step ids": sheet({ plan: [plan("n")[0], { id: "s0", title: "Prepare", status: "next" }] }),
  "a question with no options": sheet({ blocks: [{ type: "decision", question: "Which name?" }] }),
  "a command": sheet({ plan: plan("dwn"), blocks: [RUN] }),
  "a command that hides characters": sheet({ blocks: [ODD] }),
  "a review": sheet({ blocks: [REVIEW] }),
  "a review inside the running step": sheet({ plan: plan("w", [REVIEW]) }),
  "a question in a step that's done": sheet({ plan: [{ ...plan("d")[0], blocks: [ASK] }] }),
  "strips": sheet({ blocks: [{ type: "strips", unit: "lines", items: [{ name: "Kettle", size: 9 }] }] }),
};
const answered = (at: string) => {
  const said = (text: string) => ({ said: text, at, phase: "sent" });
  const start = (states: string, done = 0) => answerKey("step", "start", ...[...states].map((_, i) => `Step ${i + 1}`), ...(done ? [`${done} done`] : []));
  return {
    [answerKey("decision", ASK.question, "Blue", "Like the sky", "Red", "")]: said("Blue"), [answerKey("decision", "Which name?")]: said("Kettle"),
    [answerKey("action", RUN.command)]: said("approve"), [answerKey("action", ODD.command)]: said("no"), [answerKey("review", "c1", "This should be 2.")]: said("drop"),
    [start("nnn")]: said("start"), [start("dnn", 1)]: said("start"),
  };
};
const ANSWERS: Record<string, () => object> = {
  "not answered": () => ({}),
  "answered an hour ago": () => answered(new Date(Date.now() - 3_600_000).toISOString()),
  "answered just now": () => answered(new Date().toISOString()),
};
const CHATS = ["done", "blocked", "waiting", "gone"];

type Case = { id: number; what: string; file: string | null; chat: string; fresh: boolean };
/** One board with a quest for every combination. */
async function everything(files = Object.keys(FILES), chats = CHATS, answers = Object.keys(ANSWERS)) {
  const home = tempHome(), stored: Record<string, any> = {}, cases: Case[] = [], started_at = "2026-12-01T10:00:00.000Z";
  // Orca refuses a message to a chat that's gone.
  const orca: ReturnType<typeof fakeOrca> = fakeOrca({ send: (args) => (orca.agents.some((a) => a.orcaSessionId === args[2]) ? { ok: true, result: { status: "accepted" } } : { ok: false, sure: true, error: "This chat is closed." }) });
  let id = 0;
  for (const name of files) for (const chat of chats) for (const when of answers) {
    id++;
    const launch = `launch-${id}`, workspace = mkdtempSync(join(home.dir, "ws-")), file = FILES[name]?.(launch, id) ?? null;
    if (file !== null) mkdirSync(join(workspace, ".clyde")), writeFileSync(join(workspace, `.clyde/quest-${id}.clyde`), file);
    // An approval holds for the work as it is, so a command needs a commit to stand on.
    if (file?.includes('"action"')) execFileSync("sh", ["-c", "git init -q && git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -q --allow-empty -m t"], { cwd: workspace });
    home.change((s) => void (s.launches[launch] = { id: launch, quest: id, title: `Quest ${id}`, startedAt: started_at, from: "desk", phase: "started", name: launch, workspace, chat: `chat-${id}` }));
    if (chat !== "gone") orca.agents.push({ orcaSessionId: `chat-${id}`, kind: "chat", state: chat, worktreeId: `r::${workspace}`, lastAssistantMessage: `I stopped at ${id}.` });
    stored[`answers:${launch}`] = ANSWERS[when]();
    cases.push({ id, what: `${name}, ${when}, chat ${chat}`, file, chat, fresh: when === "answered just now" });
  }
  const clyde = await page.show(cases.map((c) => quest(c.id, { state: "claimed", claimed_by: "claude", claim_revision: "41", started_at, started_from: "desk", project: "acme/kettle" })), { orca, home, stored });
  return { cases, orca, stored, clyde, home };
}

/** What stands on every row: its stamp, and the buttons and lines that can be used. "Put back" gives up, so it doesn't count. */
const ROWS = `Object.fromEntries([...document.querySelectorAll('.row')].map((r) => [/#(\\d+)/.exec(r.innerText)[1], { stamp: r.querySelector('small').textContent,
  can: [...r.querySelectorAll('.do button:not([disabled])')].map((b) => b.textContent).filter((t) => t !== 'Put back'), line: Boolean(r.querySelector('.field input:not([disabled])')), says: r.innerText }]))`;

test("every quest that waits on the wall has something to press, whatever its chat left behind", { skip }, async () => {
  const { cases } = await everything(), rows = await page.js(ROWS), bare: string[] = [], shy: string[] = [];
  for (const c of cases) {
    const row = rows[c.id];
    if (row.stamp === "WAITING FOR YOU" ? !row.can.length : !c.fresh) bare.push(c.what);
    // A quest that takes a reply shows what its chat said, and a line to write on.
    if (row.can.includes("Carry on") && !(row.line && (c.chat === "gone" || row.says.includes(`I stopped at ${c.id}.`)))) shy.push(c.what);
  }
  assert.deepEqual(bare, [], `${bare.length} of ${cases.length} quests wait with nothing to press`);
  assert.deepEqual(shy, []);
  assert.deepEqual(await page.broke(), []);
});

/** The first unanswered request. Clicking an option already marked SENT correctly sends nothing. */
const FIRST = `[...document.querySelectorAll('.side .go:not([disabled]), .ask .opt:not([disabled]), .rv button:not([disabled]), .ask .field .lift:not([disabled])')].find((b) => b.getClientRects().length && !b.closest('.ask')?.querySelector('.opt[aria-pressed=true]'))`;

test("every sheet of a quest that waits has something to press, and pressing it reaches the chat", { skip }, async () => {
  const { cases, orca } = await everything(Object.keys(FILES), ["done", "gone"]), bare: string[] = [], deaf: string[] = [];
  for (const c of cases) {
    // A sheet that doesn't name its start can't be tied to a chat. Its row on the wall is the way to answer it.
    if (c.file === null || !c.file.includes(`"launch-${c.id}"`)) continue;
    await page.sheet(c.file);
    const stamps: string[] = await page.js("[...document.querySelectorAll('.side .stamp')].map((e) => e.textContent)"), first: string = await page.js(`(${FIRST})?.textContent ?? ''`);
    if (stamps.includes("WAITING FOR YOU") ? !first : !first && !c.fresh) bare.push(c.what);
    if (!first || c.fresh || c.what.startsWith("a review")) continue;
    // A question with no options is answered by writing.
    if (await page.js(`(${FIRST}).matches('.field .lift')`)) await page.click("document.querySelector('.ask .field input')"), await page.type("Blue");
    const before = orca.calls.length;
    await page.click(FIRST);
    if (!orca.calls.slice(before).some((a) => a[1] === "send" && a[2] === `chat-${c.id}`)) deaf.push(`${c.what}: ${first}`);
  }
  assert.deepEqual(bare, [], `${bare.length} of ${cases.length} sheets wait with nothing to press`);
  assert.deepEqual(deaf, [], "a press that reached nobody");
});

const sent = (orca: ReturnType<typeof fakeOrca>) => orca.calls.filter((a) => a[1] === "send").map((a) => a.slice(2)), row = (find: string) => `document.querySelector('.row ${find}')`;
const button = (text: string, inside = ".row") => `[...document.querySelectorAll('${inside} button')].find((b) => b.innerText.startsWith(${JSON.stringify(text)}))`;

test("Carry on and a reply work right on the wall, and the row says it's working after", { skip }, async () => {
  const ways: [string, () => Promise<void>][] = [
    ["carry on from where you stopped.", () => page.click(button("Carry on"))],
    ["Use blue.", async () => (await page.click(row(".field input")), await page.type("Use blue."), await page.click(button("Send")))],
  ];
  for (const [words, press] of ways) {
    const { orca } = await everything(["a stop inside a step"], ["done"], ["not answered"]);
    await press();
    const [[chat, message, ...more], ...others] = sent(orca);
    assert.deepEqual([chat, more, others], ["chat-1", [], []]);
    assert.ok(message.startsWith(`From the desk for quest #1: ${words}`), message);
    assert.match(message, /put a decision or an action block on your sheet/);
    assert.equal((await page.js(ROWS))[1].stamp, "WORKING");
    assert.equal(orca.count("worktree activate"), 0, "nobody was sent to the chat");
  }
});

test("the chat is told what's wrong with its sheet", { skip }, async () => {
  for (const [file, told] of [["no sheet", /You have no sheet yet/], ["a file cut short", /can't be read/], ["a sheet of another start", /wrong "launch".*"launch-1"/]] as const) {
    const { orca } = await everything([file], ["done"], ["not answered"]);
    await page.click(button("Carry on"));
    assert.match(sent(orca)[0][1], told);
  }
});

test("a chat that sat on the reply waits again, and one stuck on its own prompt is steered", { skip }, async () => {
  const { orca, stored } = await everything(["a stop inside a step"], ["blocked"], ["not answered"]);
  await page.click(button("Carry on"));
  assert.equal(sent(orca)[0].at(-1), "--now");
  for (const a of Object.values(stored["answers:launch-1"]) as { at: string }[]) a.at = new Date(Date.now() - 61_000).toISOString();
  await page.look();
  assert.deepEqual((await page.js(ROWS))[1].can, ["Carry on"]);
  await page.click(button("Carry on"));
  assert.equal(sent(orca).length, 2, "the same words go out again");
});

/** The board gave the quest back and started it once more, in a workspace of its own. start.test.ts has the rest of a start. */
function startedAgain(clyde: Awaited<ReturnType<typeof everything>>["clyde"], orca: ReturnType<typeof fakeOrca>) {
  assert.deepEqual(clyde.calls.filter(([tool]) => tool === "move_quest" || tool === "restart_quest").map(([tool, a]) =>
    [tool, a.id, a.revision, a.started_at]), [["restart_quest", 1, "41", "2026-12-01T10:00:00.000Z"]]);
  assert.equal(orca.count("worktree create"), 1);
}
test("a quest whose chat is gone gets a new one from its row, and from its sheet", { skip }, async () => {
  for (const at of [".row", ".stuck"]) {
    const { orca, cases, clyde, home } = await everything(["a stop inside a step"], ["gone"], ["not answered"]);
    if (at === ".stuck") await page.sheet(cases[0].file!);
    // Carrying on may still work, so it's offered first. When it doesn't, the page says so and the new chat is still there to press.
    await page.click(button("Carry on", at));
    assert.match(await page.says(), /This chat is closed/);
    await page.click(button("Start it again", at));
    startedAgain(clyde, orca);
    assert.ok(!orca.calls.some((a) => a[1] === "rm" && a.includes(`path:${home.read().launches["launch-1"].workspace}`)), "the old workspace stays");
  }
});

test("a question whose chat is gone still has a way on, on its row and on its sheet", { skip }, async () => {
  const { cases, clyde, orca } = await everything(["a question"], ["gone"], ["not answered"]);
  assert.deepEqual((await page.js(ROWS))[1].can, ["Answer 1 question", "Start it again"]);
  await page.sheet(cases[0].file!);
  await page.click(button("Start it again", ".paper"));
  startedAgain(clyde, orca);
});

test("what's being written on the wall stays when the board is read again", { skip }, async () => {
  await everything(["no sheet"], ["done"], ["not answered"]);
  await page.click(row(".field input")), await page.type("Use bl"), await page.look(), await page.type("ue");
  assert.equal(await page.js(`${row(".field input")}.value`), "Use blue");
});

/** Hold the next real reply until the test says to apply it, without delaying other requests. */
function delay(name: "sheet.read" | "sheet.answer", trigger: string) {
  return page.js(`new Promise((ready) => {
    const request = orca.plugin.request;
    orca.plugin.request = async (...args) => {
      const value = await request(...args);
      if (args[0] !== "${name}") return value;
      orca.plugin.request = request;
      return new Promise((finish) => { window.releaseReply = () => finish(value); ready(); });
    };
    ${trigger}
  })`);
}

test("a sheet read delayed across a click cannot erase its receipt", { skip }, async () => {
  const { cases, orca } = await everything(["a question"], ["done"], ["not answered"]);
  await page.sheet(cases[0].file!);
  await delay("sheet.read", 'document.dispatchEvent(new Event("visibilitychange"))');
  await page.click(button("Blue", ".paper"));
  const choice = () => page.js("document.querySelector('.opt[aria-pressed=true]')?.innerText ?? ''");
  assert.match(await choice(), /SENT/);
  await page.js("releaseReply()");
  assert.match(await choice(), /SENT/);
  assert.equal(orca.count("agent send"), 1);
});

test("answers to different questions stay sent when their receipts arrive in reverse order", { skip }, async () => {
  const { orca, cases } = await everything(["two questions"], ["done"], ["not answered"]);
  await page.sheet(cases[0].file!);
  await delay("sheet.answer", 'document.querySelector(".opt").click()');
  await page.click(button("Pear", ".paper"));
  await page.js("releaseReply()");
  assert.equal(await page.js("document.querySelectorAll('.opt[aria-pressed=true] .stamp').length"), 2);
  assert.equal(orca.count("agent send"), 2);
  await page.look();
  assert.equal(await page.js("document.querySelectorAll('.opt[aria-pressed=true] .stamp').length"), 2);
});

test("a worker restart changes a stale SENDING receipt to unconfirmed", { skip }, async () => {
  const { cases, stored, orca } = await everything(["a question"], ["done"], ["not answered"]);
  await page.sheet(cases[0].file!);
  const key = answerKey("decision", ASK.question, "Blue", "Like the sky", "Red", "");
  stored["answers:launch-1"] = { [key]: { said: "Blue", at: new Date().toISOString(), phase: "sending" } };
  // The old worker was still sending when it returned this snapshot. The next read sees persisted state only.
  await page.js(`{
    const request = orca.plugin.request;
    orca.plugin.request = async (...args) => {
      const value = await request(...args);
      if (args[0] === "sheet.read") {
        orca.plugin.request = request;
        Object.values(value.answers)[0].phase = "sending";
      }
      return value;
    };
  }`);
  await page.look();
  assert.match(await page.js("document.body.innerText"), /SENDING/);
  await page.look();
  assert.match(await page.js("document.body.innerText"), /COULDN'T CONFIRM/);
  assert.equal(orca.count("agent send"), 0);
});

test("a conflicting reply keeps the words that were not sent", { skip }, async () => {
  const { cases, orca } = await everything(["a stop inside a step"], ["done"], ["not answered"]);
  await page.sheet(cases[0].file!);
  await page.js(`{
    const request = orca.plugin.request;
    orca.plugin.request = async (...args) => {
      if (args[0] === "quest.reply") throw new Error("Another answer is on its way. Yours was not sent.");
      return request(...args);
    };
  }`);
  await page.click("document.querySelector('.stuck input')");
  await page.type("Use red");
  await page.click(button("Send", ".stuck"));
  await page.look();
  assert.equal(await page.js("document.querySelector('.stuck input').value"), "Use red");
  assert.match(await page.says(), /not sent/);
  assert.equal(orca.count("agent send"), 0);
});

test("ambiguous controls ask the right chat to repair the sheet instead of guessing", { skip }, async () => {
  for (const [file, fix] of [
    ["a plan numbered for another quest", /Set "quest" to 1\./],
    ["a question in an unstarted step", /unstarted step/],
    ["two running steps", /one step.*"now"/], ["two matching decisions", /distinct question/],
    ["two matching commands", /each command once/], ["two matching step ids", /distinct id/],
  ] as const) {
    const { cases, orca } = await everything([file], ["done"], ["not answered"]);
    await page.sheet(cases[0].file!, { width: 520, height: 800 });
    assert.match(await page.js("document.querySelector('.mast').innerText"), fix);
    assert.equal(await page.js("document.querySelectorAll('.plan, .ask:not(.stuck), .go').length"), 0);
    await page.click(button("Carry on", ".paper"));
    const messages = sent(orca);
    assert.deepEqual(messages.map(([chat]) => chat), ["chat-1"]);
    assert.match(messages[0][1], fix);
    assert.deepEqual(await page.broke(), []);
  }
});

test("a question without options accepts a typed answer on its own sheet", { skip }, async () => {
  const { cases, orca } = await everything(["a question with no options"], ["done"], ["not answered"]);
  await page.sheet(cases[0].file!, { width: 520, height: 800 });
  assert.equal(await page.js("document.querySelector('.ask h2')?.textContent"), "Which name?");
  await page.click("document.querySelector('.ask .field input')");
  await page.type("Juniper");
  await page.click(button("Send", ".ask"));
  const messages = sent(orca);
  assert.deepEqual(messages.map(([chat]) => chat), ["chat-1"]);
  assert.match(messages[0][1], /"Which name\?" My answer: Juniper$/);
  assert.deepEqual(await page.broke(), []);
});

test("a stale Start cannot send changed instructions under the same step name", { skip }, async () => {
  const { cases, home, orca } = await everything(["a new plan"], ["done"], ["not answered"]);
  await page.sheet(cases[0].file!);
  const revised = plan("nnn");
  revised[0].how = "Use the other file.";
  const update = sheet({ plan: revised })("launch-1", 1);
  writeFileSync(join(home.read().launches["launch-1"].workspace!, ".clyde/quest-1.clyde"), update);
  await page.click(button("Start", ".paper"));
  assert.equal(orca.count("agent send"), 0);
  assert.match(await page.js("document.querySelector('.says')?.textContent"), /sheet changed/);
  await page.sheet(update);
  await page.click(button("Start", ".paper"));
  assert.equal(orca.count("agent send"), 1);
  assert.deepEqual(await page.broke(), []);
});

test("a stray copy stays unlinked even when it has conflicting controls", { skip }, async () => {
  const { orca } = await everything(["a sheet with nothing on it"], ["done"], ["not answered"]);
  for (const steps of [plan("nn"), plan("ww")]) {
    await page.sheet(sheet({ plan: steps })("launch-1", 9001));
    assert.equal(await page.js("document.querySelectorAll('.stuck, .go').length"), 0);
    assert.match(await page.js("document.querySelector('.paper').innerText"), /Open the wall/);
  }
  assert.equal(orca.count("agent send"), 0);
});

test("the person can retry a Start left unconfirmed by a worker restart", { skip }, async () => {
  const { cases, stored, orca } = await everything(["a new plan"], ["done"], ["not answered"]);
  const key = answerKey("step", "start", "Step 1", "Step 2", "Step 3");
  stored["answers:launch-1"] = { [key]: { said: "start", at: new Date().toISOString(), phase: "sending" } };
  await page.sheet(cases[0].file!);
  assert.match(await page.js("document.querySelector('.side .stamp')?.textContent"), /CONFIRM/);
  assert.equal(orca.count("agent send"), 0);
  await page.click(button("Start", ".paper"));
  assert.equal(orca.count("agent send"), 1);
  assert.equal(stored["answers:launch-1"][key].phase, "sent");
  await page.look();
  assert.equal(await page.js("document.querySelectorAll('button.go').length"), 0);
});
