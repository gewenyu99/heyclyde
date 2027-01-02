// The Approvals view as the person uses it: the real page in headless Chromium, the real worker behind it, and a heyclyde.me in memory.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { after, test } from "node:test";
import { openWall } from "./mouse.ts";
import { EMAIL, fakeSite, LINK } from "./site.ts";
import { canDraw } from "./widths.ts";

const POLICY = "default-src 'none'; script-src 'unsafe-inline' file:; style-src 'unsafe-inline' file:; img-src data: file:; font-src data: file:";
const wall = canDraw ? await openWall(undefined, POLICY) : null!, skip = canDraw ? false : "needs bun and Playwright's Chromium";
after(() => wall?.close());
/** Set to keep pictures of the view, to look at by eye. */
const SHOTS = process.env.CLYDE_SHOTS;
const shot = async (name: string) => SHOTS && (mkdirSync(SHOTS, { recursive: true }), await wall.shot(`${SHOTS}/${name}.png`));

const button = (name: string) => `[...document.querySelectorAll('.approvals button, .tabs button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === ${JSON.stringify(name)})`;
const press = (name: string) => wall.click(button(name));
const has = (name: string) => wall.js(`Boolean(${button(name)})`);
const words = () => wall.js("document.querySelector('.approvals').innerText") as Promise<string>;
const news = () => wall.js("document.querySelector('.news').innerText") as Promise<string>;
const wide = () => wall.js("document.documentElement.scrollWidth > document.documentElement.clientWidth || [...document.querySelectorAll('.approvals *')].some((e) => e.getBoundingClientRect().right > innerWidth + 1)");

async function open(site = fakeSite(), size = {}) {
  await wall.show([], { owner: site.owner, ...size });
  await wall.click(`document.querySelector('[data-view="approvals"]')`);
  return site;
}
async function signIn() {
  await wall.click("document.getElementById('yes-email')"), await wall.type(EMAIL), await press("Email me a link");
  await wall.click("document.getElementById('yes-link')"), await wall.type(LINK), await press("Sign in");
}

test("signing in, approving a group and a forget, and rejecting an erase, without leaving Orca", { skip }, async () => {
  const site = await open();
  assert.match(await words(), /Sign in to answer here/);
  await shot("orca-approval-signin");
  await signIn();
  assert.match(await news(), /7 things wait on you\.\s*Signed in as sam@example\.com\./);
  assert.equal(await wall.js(`document.querySelector('[data-view="approvals"]').textContent`), "Approvals (7)");
  assert.match(await words(), /study-coach[\s\S]*Paused until you approve\. Its agents can't read these notes yet\.[\s\S]*coach and 3 Paseo sessions/);
  assert.equal(await has("Approve group graders"), false, "a group whose members no longer work can't be approved");
  await shot("orca-approval-card");
  assert.match(await words(), /Coach asks to read a locked note[\s\S]*Exam timetable[\s\S]*Lets agents on study-mac read this\. Coach asked\./);
  assert.equal(await has("Yes: Coach"), true);
  assert.doesNotMatch(await words(), /oauth:|principal:|abcdef|[0-9a-f]{8}-[0-9a-f]{4}/);
  await press("Yes: Coach");
  assert.equal(site.asks[0].state, "yes");
  await press("No: Coach");
  await press("Reject: add to approved");
  assert.deepEqual([site.asks[1].state, site.joins[0].state, site.groups[2].deleted_at], ["no", "rejected", null]);
  await press("Approve group study-coach");
  assert.equal(site.groups[0].decided_by, "human");
  assert.match(await words(), /Approved study-coach\./);
  await press("Confirm: Forget 2 notes");
  assert.equal(site.requests[0].state, "confirmed");
  await press("Reject: Erase words from 1 note");
  assert.equal(site.requests[1].state, "canceled");
  await press("Reject group graders");
  assert.equal(site.groups[1].deleted_at, null, "the first press only asks");
  await press("Reject it");
  assert.equal(site.groups[1].deleted_at, "now");
  assert.match(await news(), /Nothing waits on you\./);
  await press("Sign out");
  assert.match(await words(), /Sign in to answer here/);
  assert.deepEqual(await wall.broke(), []);
  assert.equal(await wall.js("performance.getEntriesByType('navigation').length"), 1, "it is still the same page");
});

test("what was opened is listed with one press to take it back, and the switch for chats starts off", { skip }, async () => {
  const site = await open();
  await signIn();
  assert.match(await words(), /Opened access[\s\S]*Reading list[\s\S]*Open to agents on study-mac\. Tutor-bot asked, answered in a chat/);
  await press("Take back: Reading list");
  assert.equal(site.asks[2].state, "taken_back");
  assert.match(await words(), /Taken back\. The notes are locked again\./);
  await press("Open after all: Diary");
  assert.equal(site.asks[3].state, "yes");
  assert.match(await words(), /Private plans\s*Title shown in chat · Never answered[\s\S]*Exam timetable\s*Title shown in chat · Waiting\. The note stayed locked to study-mac/);
  assert.match(await words(), /Yes in the chat\s*OFF[\s\S]*your agents hear nothing about locked notes[\s\S]*isn't proof that it was you[\s\S]*Turn on/);
  await press("Turn on yes in the chat");
  assert.equal(site.inChat, true, "one press, under what it means");
  assert.equal(await has("Turn it on"), false);
  assert.match(await words(), /Yes in the chat\s*ON/);
  await press("Turn off yes in the chat");
  assert.equal(site.inChat, false);
  assert.equal(await wide(), false);
  assert.deepEqual(await wall.broke(), []);
});

test("an erase takes a second press, and a change in between takes the question away", { skip }, async () => {
  const site = await open();
  await signIn();
  await press("Confirm: Erase words from 1 note");
  assert.equal(site.requests[1].state, "pending_confirmation");
  assert.match(await words(), /This can't be undone\./);
  assert.equal(await wall.js("document.activeElement.textContent"), "Go back", "a stray Enter goes back");
  await shot("orca-approval-erase");
  await press("Go back");
  assert.equal(await has("Confirm permanent erase"), false);
  await press("Confirm: Erase words from 1 note");
  await wall.look();
  assert.equal(await has("Confirm permanent erase"), true, "a read with nothing new leaves the question");
  site.requests[1].chain_hash = "d".repeat(64);
  await wall.look();
  assert.equal(await has("Confirm permanent erase"), false, "what they'd confirm isn't what they read any more");
  await press("Confirm: Erase words from 1 note");
  // It changes under the open question, and nothing is erased.
  site.requests[1].chain_hash = "e".repeat(64);
  await press("Confirm permanent erase");
  assert.equal(site.requests[1].state, "pending_confirmation");
  assert.match(await wall.says(), /Nothing was changed, because this was updated/);
  await press("Confirm: Erase words from 1 note"), await press("Confirm permanent erase");
  assert.equal(site.requests[1].state, "running");
  assert.equal(site.sent("/me/cleanup/r2/confirm").length, 2);
  assert.deepEqual(await wall.broke(), []);
});

test("words from agents are words, and what doesn't show is spelled out", { skip }, async () => {
  const site = fakeSite(), bad = `<img src=x onerror="window.top.owned=1"><b class="hurt">x</b>`;
  Object.assign(site.groups[0], { name: `coach${bad}`, reason: bad, topic_tags: [bad], created_by: bad });
  site.principals[0].name = `mac\u202e${bad}`, site.principals[0].agents = [bad];
  Object.assign(site.requests[1], { reason_code: bad, spans: [`pin\u200b${bad}`] }), site.requests[1].entries[0].title = bad;
  await open(site), await signIn();
  assert.equal(await wall.js("document.querySelectorAll('.hurt, .approvals img').length + (window.owned ?? 0)"), 0);
  assert.match(await words(), /pin\\u\{200b\}/);
  assert.match(await words(), /mac\\u\{202e\}/);
});

test("what is being typed stays while the page looks again, and one that can't be opened can still be rejected", { skip }, async () => {
  const site = await open();
  await wall.click("document.getElementById('yes-email')"), await wall.type("sam@exa");
  await wall.look();
  assert.deepEqual(await wall.js("[document.activeElement.id, document.activeElement.value]"), ["yes-email", "sam@exa"]);
  await wall.type("mple.com"), await press("Email me a link");
  await wall.click("document.getElementById('yes-link')"), await wall.type("https://example.com/no"), await press("Sign in");
  assert.match(await wall.says(), /isn't Clyde's sign-in link/);
  await wall.js("document.getElementById('yes-link').select()"), await wall.type(LINK);
  site.next = (method, path) => (method === "GET" && path === "/me/cleanup/r2" ? [409, { error: "1 archived batch can't be read." }] : null);
  await press("Sign in");
  assert.equal(await has("Confirm: Erase words from 1 note"), false);
  await press("Reject: Erase words from 1 note");
  assert.equal(site.requests[1].state, "canceled");
});

test("every member of a group shows, and one with more than can be shown has no way to approve it", { skip }, async () => {
  const site = fakeSite(), members = (n: number) => Array.from({ length: n }, (_, i) => `principal:box-${i + 1}`), pills = () => wall.js("[...document.querySelectorAll('[data-group=g1] .yes-pill')].map((e) => e.firstChild.textContent)");
  site.groups[0].members = members(31);
  await open(site), await signIn();
  assert.deepEqual(await pills(), Array.from({ length: 31 }, (_, i) => `box-${i + 1}`));
  assert.equal(await has("Approve group study-coach"), true);
  site.groups[0].members = members(50), await wall.look();
  assert.equal((await pills()).length, 50);
  assert.equal(await has("Approve group study-coach"), true);
  assert.equal(await wide(), false);
  site.groups[0].members = members(53), await wall.look();
  assert.equal((await pills()).length, 50);
  assert.match(await words(), /3 more members aren't shown\. You can't approve a group here without seeing everyone in it\./);
  assert.deepEqual([await has("Approve group study-coach"), await has("Reject group study-coach")], [false, true]);
});

test("words of 500 letters show whole", { skip }, async () => {
  const site = fakeSite(), long = `${"harbor ".repeat(71)}end`;
  assert.equal(long.length, 500);
  site.requests[1].spans = [long];
  await open(site), await signIn();
  assert.equal(await wall.js("document.querySelector('[data-request=r2] .yes-pill').textContent"), long);
  assert.equal(await wide(), false);
});

for (const width of [1440, 520]) for (const theme of ["light", "dark"]) {
  test(`the view fits at ${width}px, ${theme}`, { skip }, async () => {
    const site = fakeSite();
    site.groups[0].name = "a-very-long-group-name-that-goes-on-without-a-single-space-in-it-anywhere";
    site.requests[1].spans = ["x".repeat(90)];
    await open(site, { width });
    await wall.js(`document.documentElement.className = ${JSON.stringify(theme)}`);
    assert.equal(await wide(), false, "signing in");
    await signIn(), await press("Confirm: Erase words from 1 note");
    assert.equal(await wide(), false);
    const small = await wall.js("[...document.querySelectorAll('.approvals *:not(.stamp)')].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 14).map((e) => e.outerHTML.slice(0, 80))");
    assert.deepEqual(small, []);
    await shot(`orca-approval-${width}-${theme}`);
  });
}

test("nothing above left an error in the browser, under a policy that lets the page reach nothing", { skip }, async () => {
  assert.match(await wall.js("document.querySelector('meta[http-equiv]').content"), /default-src 'none'/);
  assert.deepEqual(wall.errors, []);
  // The list isn't empty for want of looking.
  await wall.js("void fetch('https://example.com/').catch(() => {})"), await wall.look();
  for (let i = 0; i < 100 && !wall.errors.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(wall.errors.join(), /Content Security Policy/);
});

test("choosing who reads a saved note, on a wide and a narrow page", { skip }, async () => {
  const site = fakeSite();
  site.noteAsks = ["n1", "n2"].map((id, i) => ({ id, state: "waiting", version: 1, kind: "note", title: i ? "Ferry prices" : "Ferry times", audience: "ferries", group_id: null, group: null, group_epoch: null, group_confirmed: false, agent: "coach", principal: "study-mac", connected: true, created_at: "2026-12-21T14:00:00.000Z" }));
  await open(site), await signIn();
  assert.match(await words(), /Who should read this note\?[\s\S]*Ferry times[\s\S]*Only the agent that wrote it reads it now/);
  assert.equal(await wide(), false);
  await press("Let the group read: Ferry times");
  assert.equal(site.noteAsks[0].state, "waiting", "nothing is sent until a group is chosen");
  await wall.js(`(() => { const s = document.getElementById('yes-who-n1'); s.value = 'approved'; s.dispatchEvent(new Event('change')); })()`);
  await press("Let the group read: Ferry times");
  assert.deepEqual(site.sent("/me/access/note-asks/n1/approve").map((c) => c.body.group), ["approved"]);
  await press("Keep locked: Ferry prices");
  assert.equal(site.noteAsks[1].state, "kept");
});
