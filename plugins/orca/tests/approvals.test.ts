// Approvals inside Orca: who may give one, what one is bound to, and that the person's sign-in stays in the worker.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentNames } from "../core/names.ts";
import { ASKED_FILE } from "../core/mcp-bridge.ts";
import { askedAt, connectOpened, openedNotices, openedWatch } from "../core/opened.ts";
import { linkOf } from "../core/owner.ts";
import { serve } from "../core/relay.ts";
import { desk } from "../worker.ts";
import { fakeClyde, fakeOrca, onlyJson, tempDir, tempHome } from "./fakes.ts";
import { EMAIL, fakeSite, LINK, TOKEN } from "./site.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
function mount({ site = fakeSite(), folder, chats }: { site?: ReturnType<typeof fakeSite>; folder?: string; chats?: (on: boolean) => void } = {}) {
  const stored = new Map<string, unknown>(), posts: unknown[] = [], home = tempHome(), orca = fakeOrca(), clyde = fakeClyde([]);
  const host = {
    storage: { get: async (k: string) => stored.get(k) ?? null, set: async (k: string, v: unknown) => void stored.set(k, v), delete: async (k: string) => void stored.delete(k) },
    host: { call: async (...a: unknown[]) => void posts.push(a) }, panels: { post: (...a: unknown[]) => void posts.push(a) },
  };
  const d = desk(host as any, { clyde: clyde.clyde, orca: orca.orca, home, owner: site.owner, folder, chats });
  return { ...d, site, stored, posts, home, orca, clyde, signIn: async () => (await d["approvals.send"]({ email: EMAIL }), await d["approvals.enter"]({ words: LINK })) };
}
const state = (site: ReturnType<typeof fakeSite>) => JSON.stringify([site.groups, site.requests]);
const yes = (it: { id: string; version: string }, more: object = {}) => ({ id: it.id, version: it.version, yes: true, ...more });

test("nothing is read or answered until the person signs in, and this computer's token is never tried", async () => {
  const d = mount();
  assert.deepEqual(onlyJson(await d["approvals.read"]()), { email: null, sent: "", groups: [], requests: [], more: 0, asks: [], joins: [], notes: [], log: [], chat: null });
  await assert.rejects(d["approvals.answer"](yes({ id: "g1", version: "epoch:1" })), /Sign in again/);
  assert.deepEqual(d.site.calls, [], "signed out, heyclyde.me is asked nothing");
  assert.deepEqual(d.clyde.calls, [], "and Clyde's own tools aren't used instead");
  const source = readFileSync(join(root, "core/owner.ts"), "utf8").replace(/^\s*(\/\/|\/?\*).*$/gm, "");
  assert.doesNotMatch(source, /node:fs|storage|process\.env|console\./, "owner.ts has no way to a file, Orca's storage, the environment or the log");
});

test("signed in: what waits is listed as plain JSON, with sessions counted, and what is decided already left out", async () => {
  const d = mount();
  await d["approvals.send"]({ email: ` ${EMAIL} ` });
  assert.equal(onlyJson(await d["approvals.read"]()).sent, EMAIL);
  await d["approvals.enter"]({ words: LINK });
  const got = onlyJson(await d["approvals.read"]());
  assert.equal(got.email, EMAIL);
  assert.deepEqual(got.groups.map((g) => [g.name, g.canApprove, g.dropped]), [["study-coach", true, ""], ["graders", false, "old-one"]]);
  assert.deepEqual(got.groups[0].members, [{ text: "study-mac", note: "coach and 3 Paseo sessions" }, { text: "Everything tagged tutor", note: "1 now" }]);
  assert.deepEqual(got.requests.map((r) => [r.title, r.permanent, r.by]), [["Forget 2 notes", false, "coach on study-mac"], ["Erase words from 1 note", true, "a Paseo session on study-mac"]]);
  assert.equal(got.requests[1].warnings.length, 3);
  assert.ok(d.site.calls.every((c) => c.path.startsWith("https://heyclyde.me/")));
});

test("approve and reject go to the owner's routes with the version that was shown", async () => {
  const d = mount();
  await d.signIn();
  const { groups: [coach, graders], requests: [forget, erase] } = await d["approvals.read"]();
  assert.deepEqual(onlyJson(await d["approvals.answer"](yes(coach))), { ok: true, said: "Approved study-coach. Its members can read its notes now." });
  assert.deepEqual(d.site.sent("/me/access/groups/g1/accept").map((c) => c.body), [{ expected_epoch: 1, reason: "Answered in Orca" }]);
  assert.equal((await d["approvals.answer"](yes(forget))).ok, true);
  assert.deepEqual(d.site.sent("/me/cleanup/r1/confirm").map((c) => c.body), [{ expected_chain_hash: "a".repeat(64) }]);
  assert.equal((await d["approvals.answer"]({ id: erase.id, version: erase.version, yes: false })).ok, true, "rejecting an erase takes one press");
  assert.equal((await d["approvals.answer"]({ id: graders.id, version: graders.version, yes: false, sure: true })).ok, true);
  assert.deepEqual([d.site.groups.map((g) => g.decided_by), d.site.groups[1].deleted_at, d.site.requests.map((r) => r.state)], [["human", "proposed", "human"], "now", ["confirmed", "canceled", "confirmed"]]);
  const left = await d["approvals.read"]();
  assert.deepEqual([left.groups, left.requests], [[], []]);
});

test("notes an agent asks to read: titles, whose agents a yes lets in, and one route each for yes, no and taking it back", async () => {
  const d = mount();
  await d.signIn();
  const got = onlyJson(await d["approvals.read"]()), [ask, dead] = got.asks, [open, refused] = got.log;
  assert.deepEqual([ask.agent, ask.place, ask.notes, ask.canApprove], ["Coach", "study-mac", ["Exam timetable"], true]);
  assert.deepEqual([dead.notes, dead.canApprove], [["Old marks", "A note that is gone"], false]);
  assert.equal(got.more, 0);
  assert.doesNotMatch(JSON.stringify([got.asks, got.joins, got.log]).replace(/"(id|version)":"[^"]*"/g, ""), /oauth:|principal:|abcdef/, "nothing in it is an id");
  assert.equal((await d["approvals.answer"](yes(ask))).said, "Opened. Coach can go on, and you can take it back below.");
  assert.deepEqual(d.site.sent("/me/access/requests/a1/approve").map((c) => c.body), [{ expected_version: 1, reason: "Answered in Orca" }]);
  await assert.rejects(d["approvals.answer"](yes(dead)), /can't be approved as it is/);
  assert.match((await d["approvals.answer"]({ ...dead, yes: false })).said, /^Said no to Coach\./);
  assert.equal(d.site.asks[1].state, "no");
  await assert.rejects(d["approvals.answer"](yes(open)), /open already/);
  assert.equal((await d["approvals.answer"]({ id: open.id, version: open.version, yes: false })).said, "Taken back. The notes are locked again.");
  assert.equal(d.site.sent("/me/access/requests/a3/revoke").length, 1);
  await assert.rejects(d["approvals.answer"]({ id: refused.id, version: refused.version, yes: false }), /isn't open/);
  assert.equal((await d["approvals.answer"](yes(refused))).ok, true);
  assert.deepEqual(d.site.asks.map((a) => a.state), ["yes", "no", "taken_back", "yes", "expired"]);
  assert.equal(d.site.calls.some((c) => /\/apply$/.test(c.path)), false);
});

test("taking a yes back says when the notes can still be read another way", async () => {
  const d = mount();
  await d.signIn();
  const { log: [open] } = await d["approvals.read"]();
  d.site.next = (method, path) => method === "POST" && path.endsWith("/revoke") ? [200, { request: { id: "a3", state: "taken_back", version: 3 }, notes: 1, still_open: 1 }] : null;
  assert.deepEqual(await d["approvals.answer"]({ id: open.id, version: open.version, yes: false }), { ok: true, said: "Taken back this Yes. Agents on study-mac can still read it through another grant or group." });
});

test("a request to join has its own yes and no, and no never touches the group", async () => {
  const d = mount();
  await d.signIn();
  const { joins: [join] } = await d["approvals.read"](), was = JSON.stringify(d.site.groups);
  assert.deepEqual([join.group, join.members], ["approved", [{ text: "study-mac", note: "already in" }, { text: "Claude", note: "app" }]]);
  assert.equal((await d["approvals.answer"]({ id: join.id, version: join.version, yes: false })).said, "Said no. approved stays as it is.");
  assert.deepEqual(d.site.sent("/me/access/join-requests/j1/reject").map((c) => c.body), [{ expected_version: 1, reason: "Answered in Orca" }]);
  assert.equal(d.site.calls.some((c) => /groups\/.*\/delete/.test(c.path)), false);
  assert.equal(JSON.stringify(d.site.groups), was);
  Object.assign(d.site.joins[0], { state: "pending", version: 1 });
  const { joins: [again] } = await d["approvals.read"]();
  assert.equal((await d["approvals.answer"](yes(again))).ok, true);
  assert.deepEqual(d.site.sent("/me/access/join-requests/j1/approve").map((c) => c.body), [{ expected_version: 1, expected_epoch: 1, reason: "Answered in Orca" }]);
});

test("answering in the chat is off until the person turns it on here, signed in, with one press", async () => {
  const d = mount();
  await d.signIn();
  const off = await d["approvals.read"]();
  assert.equal(off.chat, false);
  assert.equal((await d["approvals.answer"]({ id: "in-chat-yes", version: "chat:false", yes: true })).ok, true);
  assert.equal(d.site.inChat, true);
  assert.equal((await d["approvals.read"]()).chat, true);
  assert.equal((await d["approvals.answer"]({ id: "in-chat-yes", version: "chat:true", yes: false })).ok, true, "off takes one");
  assert.deepEqual(d.site.sent("/me/access/in-chat-yes").map((c) => c.body), [{ enabled: true }, { enabled: false }]);
});

test("a server from before agents could ask still works", async () => {
  const site = fakeSite(), d = mount({ site });
  site.old = true;
  await d.signIn();
  const got = await d["approvals.read"]();
  assert.deepEqual([got.asks, got.joins, got.log, got.chat, got.groups.length], [[], [], [], null, 2]);
});

/** A computer's connection to a stand-in Clyde, and what the desk showed because of it. */
function notices() {
  const kept = new Map<string, unknown>(), shown: string[][] = [], sent: string[][] = [], dir = tempDir();
  writeFileSync(join(dir, "url"), "https://memory.heyclyde.me"), writeFileSync(join(dir, "token"), "t");
  const now: { result: any; fail: boolean; down: boolean } = { result: { enabled: true, opened: [], shown: [] }, fail: false, down: false };
  const read = connectOpened(dir, (async (url: URL, init: RequestInit) => {
    sent.push([String(url), JSON.parse(String(init.body)).method]);
    if (now.down) throw new Error("away");
    return new Response(JSON.stringify({ result: now.result }));
  }) as unknown as typeof fetch);
  const look = openedNotices({ read, storage: { get: async (k) => kept.get(k) ?? null, set: async (k, v) => void kept.set(k, v) }, show: async (...a) => { if (now.fail) throw new Error("no"); shown.push(a); } });
  return { now, kept, shown, sent, look };
}

test("a yes given in a chat is told on the desktop once, without saying which note, before anyone signs in", async () => {
  const { now, kept, shown, sent, look } = notices();
  now.result = { enabled: true, opened: [{ id: "a3", at: "2026-12-20T10:05:00.000Z" }] };
  await look(), await look();
  assert.deepEqual(sent[0], ["https://memory.heyclyde.me/mcp", "clyde/opened"]);
  assert.equal(shown.length, 1);
  assert.match(shown[0][1], /^A locked note was opened by a yes in a chat\. If that wasn't you, take it back/);
  now.result.opened = [{ id: "b1", at: "x", title: "Diary" }, { id: "b2", at: "x" }, { id: "a3", at: "x" }, { nonsense: 1 }], now.fail = true;
  await look();
  now.fail = false;
  await look();
  assert.equal(shown.length, 2, "one that couldn't be shown is shown next time");
  assert.match(shown[1][1], /^2 locked notes were/);
  assert.doesNotMatch(JSON.stringify([shown, [...kept]]), /Diary/);
  now.result = { opened: null };
  await look();
  assert.equal(shown.length, 2);
});

test("a title that went out to a chat is told too, even when nobody answered, and once with the yes it led to", async () => {
  const { now, shown, look } = notices();
  now.result = { enabled: true, opened: [], shown: [{ id: "r1", at: "x" }] };
  await look(), await look();
  assert.equal(shown.length, 1);
  assert.match(shown[0][1], /^The title of a locked note was shown to a chat to ask you\. If you saw no question/);
  now.result = { enabled: true, opened: [{ id: "r1", at: "x" }, { id: "r2", at: "x" }], shown: [{ id: "r1", at: "x" }, { id: "r2", at: "x" }] };
  await look(), await look();
  assert.equal(shown.length, 2);
  assert.match(shown[1][1], /^2 locked notes were opened/);
});

test("Clyde is asked for notices only while chats may ask the person: once at the start, and not again while that is off", async () => {
  const { now, sent, look } = notices(), timers = new Set<() => void>();
  const watch = openedWatch({ look, set: (go) => (timers.add(go), go as never), clear: (t) => void timers.delete(t as never) });
  const pass = async (n: number) => { for (let i = 0; i < n; i++) { for (const go of [...timers]) go(); await new Promise((r) => setTimeout(r, 1)); } };
  now.result = { enabled: false, opened: [], shown: [] };
  await watch.start();
  await pass(2880);
  assert.deepEqual([sent.length, timers.size, watch.running()], [1, 0, false], "a day of nothing");
  await watch.say(false);
  assert.equal(sent.length, 1, "hearing that it is off asks nothing");

  now.result = { enabled: true, opened: [], shown: [] };
  await watch.say(true);
  assert.deepEqual([sent.length, watch.running()], [2, true]);
  await pass(3);
  assert.equal(sent.length, 5);
  await watch.say(true);
  assert.deepEqual([sent.length, timers.size], [5, 1], "one round at a time");
  now.down = true;
  await pass(1);
  assert.equal(watch.running(), true, "no answer doesn't end it");
  now.down = false, now.result = { enabled: false, opened: [{ id: "late", at: "x" }], shown: [] };
  await watch.say(false);
  assert.equal(watch.running(), false);
  const was = sent.length;
  await pass(100);
  assert.equal(sent.length, was);
});

test("the switch on this page, and a question in a chat, tell the desk to look", async () => {
  const heard: boolean[] = [], d = mount({ chats: (on: boolean) => void heard.push(on) });
  await d.signIn();
  await d["approvals.read"]();
  await d["approvals.answer"]({ id: "in-chat-yes", version: "chat:false", yes: true });
  await d["approvals.read"]();
  await d["approvals.answer"]({ id: "in-chat-yes", version: "chat:true", yes: false });
  assert.deepEqual(heard, [false, true, true, false]);
  const home = tempDir();
  assert.equal(askedAt(home), 0);
  writeFileSync(join(home, ASKED_FILE), "");
  assert.ok(askedAt(home) > 0);
});

test("what can't be undone takes the second press, in the worker too", async () => {
  const d = mount();
  await d.signIn();
  const { groups: [coach], requests: [, erase] } = await d["approvals.read"](), was = state(d.site);
  for (const sure of [undefined, false, "yes", 1]) {
    await assert.rejects(d["approvals.answer"](yes(erase, { sure }) as any), /second press/);
    await assert.rejects(d["approvals.answer"]({ id: coach.id, version: coach.version, yes: false, sure } as any), /second press/);
  }
  assert.equal(state(d.site), was);
  assert.equal((await d["approvals.answer"](yes(erase, { sure: true }))).ok, true);
  assert.equal(d.site.requests[1].state, "running");
});

test("an answer counts only for something the page was shown, as it was shown, once", async () => {
  const d = mount();
  await d.signIn();
  const { groups: [coach, graders], requests: [forget] } = await d["approvals.read"](), was = state(d.site), before = d.site.calls.length;
  for (const bad of [{ ...coach, version: "epoch:2" }, { ...coach, id: "g3" }, { ...forget, version: "f".repeat(64) }, { id: "../principals", version: "epoch:1" }]) {
    const r = await d["approvals.answer"](yes(bad));
    assert.equal(r.ok, false);
    assert.match(r.said, /changed since it was drawn/);
  }
  await assert.rejects(d["approvals.answer"](yes(graders)), /can't be approved as it is/);
  assert.equal(d.site.calls.length, before, "none of it was sent");
  // It changed on the server after it was drawn.
  d.site.groups[0].revocation_epoch = 5, d.site.requests[0].chain_hash = "9".repeat(64);
  const now = state(d.site);
  for (const it of [coach, forget]) {
    const r = await d["approvals.answer"](yes(it));
    assert.deepEqual([r.ok, /Nothing was changed, because this was updated/.test(r.said)], [false, true], r.said);
    assert.match((await d["approvals.answer"](yes(it))).said, /changed since it was drawn/, "and the same press again isn't sent");
  }
  assert.equal(state(d.site), now);
  assert.notEqual(was, now);
});

test("a lost answer is never sent again by itself, and the person is told it may have gone through", async () => {
  const d = mount();
  await d.signIn();
  const { groups: [coach] } = await d["approvals.read"]();
  d.site.next = (_, path) => (path.endsWith("/accept") ? "lost" : null);
  const r = await d["approvals.answer"](yes(coach));
  assert.deepEqual([r.ok, /may have gone through or not/.test(r.said), d.site.sent("/me/access/groups/g1/accept").length], [false, true, 1]);
});

test("an old access token is renewed once for everything in flight, and a sign-in that ended asks for a new one", async () => {
  const d = mount();
  await d.signIn();
  d.site.access.clear();
  assert.equal((await d["approvals.read"]()).groups.length, 2);
  assert.equal(d.site.sent("/auth/v1/token").length, 1, "the refresh token works once, so three requests share one renewal");
  d.site.access.clear(), d.site.refresh.clear();
  await assert.rejects(d["approvals.read"](), /Sign in again/);
  assert.equal((await d["approvals.read"]()).email, null);
});

test("signing out forgets the session, also when a renewal is on its way", async () => {
  const d = mount();
  await d.signIn();
  const { groups: [coach] } = await d["approvals.read"]();
  d.site.access.clear();
  const late = d["approvals.read"]().catch(() => null);
  await d["approvals.out"]();
  await late;
  assert.equal((await d["approvals.read"]()).email, null);
  await assert.rejects(d["approvals.answer"](yes(coach)), /Sign in again/);
});

test("the sign-in link is Clyde's own, and a used one says so", async () => {
  const d = mount();
  assert.deepEqual(linkOf(LINK), { type: "magiclink", token_hash: TOKEN });
  assert.deepEqual(linkOf(`https://www.google.com/url?q=${encodeURIComponent(LINK)}&sa=D`), { type: "magiclink", token_hash: TOKEN });
  assert.deepEqual(linkOf(LINK.replace("token=", "to\n ken=").replaceAll("&", "&amp;")), { type: "magiclink", token_hash: TOKEN });
  for (const bad of ["", "hello", LINK.replace("memory.heyclyde.me", "heyclyde.me.example.com"), LINK.replace("https:", "http:"), LINK.replace("magiclink", "recovery"), LINK.replace("/verify", "/otp"), "https://heyclyde.me/access"]) {
    assert.equal(linkOf(bad), null, bad);
    await assert.rejects(d["approvals.enter"]({ words: bad }), /isn't Clyde's sign-in link/);
  }
  await assert.rejects(d["approvals.enter"]({ words: "123456" }), /isn't Clyde's sign-in link/, "a code needs an email it was sent to");
  assert.deepEqual(d.site.calls, []);
  await d.signIn();
  await d["approvals.out"]();
  await assert.rejects(d["approvals.enter"]({ words: LINK }), /used already or is too old/);
  await d["approvals.send"]({ email: EMAIL }), await d["approvals.enter"]({ words: "123 456" });
  assert.equal((await d["approvals.read"]()).email, EMAIL, "a code from the email works too");
  for (const email of [undefined, "", "sam", "a b@example.com", 7]) await assert.rejects(d["approvals.send"]({ email }), /Write the email/);
});

test("the sign-in is in no file, no Orca storage, no post and no answer to the page", async () => {
  const d = mount();
  await d.signIn();
  const answers: unknown[] = [await d["approvals.read"]()];
  answers.push(await d["approvals.answer"](yes((answers[0] as any).groups[0])), await d["approvals.read"](), await d["wall.read"]());
  const files = (dir: string): string => readdirSync(dir).map((f) => join(dir, f)).map((f) => (statSync(f).isDirectory() ? files(f) : readFileSync(f, "utf8"))).join("\n");
  for (const place of [JSON.stringify(answers), JSON.stringify([...d.stored]), JSON.stringify(d.posts), files(d.home.dir), JSON.stringify(d.orca.calls), JSON.stringify(d.clyde.calls)])
    assert.doesNotMatch(place, /access-\d|refresh-\d|tokenhash/);
});

test("a bot's way into the desk can't approve: whatever it asks for goes to bot.answer", async () => {
  const d = mount();
  await d.signIn();
  const { groups: [coach], requests: [forget, erase] } = await d["approvals.read"](), was = state(d.site), dir = join(d.home.dir, "relay");
  mkdirSync(dir, { recursive: true });
  [yes(coach), yes(forget), yes(erase, { sure: true })].forEach((it, i) => writeFileSync(join(dir, `${i}.json`), JSON.stringify({ quest: 1, ...it, name: "approvals.answer", handler: "approvals.answer" })));
  await serve(d.home, d["bot.answer"]);
  assert.equal(state(d.site), was);
  // Nothing but the worker's own page handlers names them.
  for (const file of ["core/relay.ts", "core/bot.ts", "core/mcp-bridge.ts", "core/pickup.ts", "bot/SOUL.md", "bot/ENGINEER-SOUL.md"]) assert.doesNotMatch(readFileSync(join(root, file), "utf8"), /approvals\.(answer|enter|read|send)|owner\.ts/, file);
});

test("Orca lets it keep its own storage and show a notice, and nothing more", () => {
  assert.deepEqual(JSON.parse(readFileSync(join(root, "orca-plugin.json"), "utf8")).capabilities, [{ kind: "storage:own" }, { kind: "notifications:show" }]);
});

test("agent names fold as on the website", () => {
  // The website and the chat cards are held to the same file by harness/test/memory/card_receipt_test.ts. Orca's own test run can't load
  // anything outside the plugin, so what they say is written down here.
  const cases = JSON.parse(readFileSync(join(root, "tests/names.json"), "utf8")) as { names: string[]; max?: number; text: string }[];
  assert.ok(cases.length > 15);
  for (const { names, max, text } of cases) assert.equal(agentNames(names).text(max), text, JSON.stringify([names, max]));
});

test("every member shows, up to the 50 a group may have, and one with more can't be approved", async () => {
  const d = mount(), members = (n: number) => Array.from({ length: n }, (_, i) => `principal:box-${i + 1}`);
  await d.signIn();
  for (const n of [30, 31, 50]) {
    d.site.groups[0].members = members(n);
    const { groups: [g] } = onlyJson(await d["approvals.read"]());
    assert.deepEqual([g.members.length, g.members.at(-1)!.text, g.hidden, g.canApprove], [n, `box-${n}`, 0, true]);
  }
  for (const n of [51, 60]) {
    d.site.groups[0].members = members(n);
    const { groups: [g] } = onlyJson(await d["approvals.read"]()), was = state(d.site);
    assert.deepEqual([g.members.length, g.hidden, g.canApprove], [50, n - 50, false]);
    await assert.rejects(d["approvals.answer"](yes(g)), /can't be approved as it is/);
    assert.equal(state(d.site), was);
  }
});

test("words to erase show whole, up to the 500 letters Clyde takes", async () => {
  const d = mount(), words = `${"y".repeat(499)}!`;
  await d.signIn();
  d.site.requests[1].spans = [words];
  assert.deepEqual((await d["approvals.read"]()).requests[1].words, [words]);
});

test("a plugin loaded from a development folder takes no sign-in and no answer", async () => {
  for (const listed of [{ isDev: true }, { isDev: undefined }, { pluginKey: "someone.else" }]) {
    const d = mount(), was = state(d.site);
    Object.assign(d.orca.plugins[1], listed);
    const it = { id: "g1", version: "epoch:1" };
    for (const go of [() => d["approvals.read"](), () => d["approvals.send"]({ email: EMAIL }), () => d["approvals.enter"]({ words: LINK }), () => d["approvals.answer"](yes(it))])
      await assert.rejects(go(), /off while Clyde runs from a development folder/);
    assert.deepEqual([d.site.calls, state(d.site)], [[], was]);
  }
  // One that is installed and one that isn't, under two publishers, and nothing says which of them this is.
  const d = mount();
  d.orca.plugins.push({ pluginKey: "local.clyde", name: "Clyde", version: "1.0.0", status: "running", isDev: true });
  await assert.rejects(d["approvals.read"](), /development folder/);
});

test("another plugin with Clyde's id in a development folder leaves an installed Clyde's approvals on, and any doubt turns them off", async () => {
  const hash = "a".repeat(64), folder = `/orca/plugins/someone.clyde/${hash}`;
  const unrelated = { pluginKey: "acme.clyde", name: "Clyde the horse", version: "1.0.0", status: "running", isDev: true };
  const open = async (o: { folder?: string; own?: object; other?: object }) => {
    const d = mount({ folder: o.folder ?? folder });
    Object.assign(d.orca.plugins[1], { name: "Clyde", source: { contentHash: hash } }, o.own);
    d.orca.plugins.push({ ...unrelated, ...o.other });
    await d["approvals.read"]();
    return d;
  };
  await open({});
  const no: [string, Parameters<typeof open>[0]][] = [
    ["Clyde itself is the development copy", { own: { isDev: true } }],
    ["Orca doesn't say whether Clyde is installed", { own: { isDev: undefined } }],
    ["this runs from the other plugin's folder", { folder: "/src/acme.clyde" }],
    ["this runs from a folder of its own", { folder: "/src/heyclyde/plugins/orca" }],
    ["this isn't the copy Orca lists", { folder: `/orca/plugins/someone.clyde/${"b".repeat(64)}` }],
    ["the installed copy is under another key", { folder: `/orca/plugins/local.clyde/${hash}` }],
    ["Orca lists no hash", { own: { source: undefined } }],
    ["the other is Clyde too", { other: { name: "Clyde" } }],
    ["the other has no name", { other: { name: undefined } }],
    ["Orca doesn't say what the other is", { other: { isDev: undefined } }],
  ];
  for (const [why, how] of no) await assert.rejects(open(how), /off while Clyde runs from a development folder/, why);
  // A list Orca can't give is no answer either.
  const d = mount({ folder });
  d.orca.plugins.length = 0;
  await assert.rejects(d["approvals.read"](), /development folder/);
});

const noteAsk = (id: string, more: object = {}) => ({ id, state: "waiting", version: 1, kind: "note", title: "Ferry times", audience: "ferries", group_id: null, group: null, group_epoch: null, group_confirmed: false, agent: "coach", principal: "study-mac", connected: true, created_at: "2026-12-21T14:00:00.000Z", ...more });

test("who should read a saved note: a group, everyone or nobody, and a group that waits says what it opens", async () => {
  const d = mount();
  d.site.noteAsks = [noteAsk("n1"), noteAsk("n2", { title: "Ferry prices" }), noteAsk("n3", { kind: "quest", title: "Quest #4: Paint the pier" }), noteAsk("n4", { title: "Answer key", group_id: "g1", group: "study-coach", group_epoch: 1 })];
  await d.signIn();
  const got = onlyJson(await d["approvals.read"]()), [one, two, three] = got.notes;
  assert.deepEqual(got.notes.map((n) => [n.title, n.about, n.agent, n.place, n.quest, n.groups]), [["Ferry times", "ferries", "Coach", "study-mac", false, ["approved"]], ["Ferry prices", "ferries", "Coach", "study-mac", false, ["approved"]], ["Quest #4: Paint the pier", "ferries", "Coach", "study-mac", true, ["approved"]]]);
  assert.deepEqual(got.groups.map((g) => g.opens), [["Answer key"], []]);
  assert.equal(got.more, 0);
  await assert.rejects(d["approvals.answer"](yes(one)), /Choose who may read this first/);
  await assert.rejects(d["approvals.answer"](yes(one, { group: "study-coach" })), /Choose who may read this first/, "only a group the person approved");
  assert.equal((await d["approvals.answer"](yes(one, { group: "approved" }))).said, "Opened to approved. Later notes on this topic go there too.");
  assert.equal((await d["approvals.answer"](yes(two, { group: "*" }))).said, "Opened to all your agents.");
  assert.match((await d["approvals.answer"]({ id: three.id, version: three.version, yes: false })).said, /^Kept locked/);
  assert.deepEqual(d.site.calls.filter((c) => c.path.includes("note-asks")).map((c) => [c.path.split("/").slice(-2).join("/"), c.body]), [
    ["n1/approve", { expected_version: 1, group: "approved", reason: "Answered in Orca" }], ["n2/approve", { expected_version: 1, readers: "open", reason: "Answered in Orca" }], ["n3/reject", { expected_version: 1, reason: "Answered in Orca" }]]);
});
