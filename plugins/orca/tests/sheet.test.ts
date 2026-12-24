import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as sheets from "../core/sheet.ts";
import { answerKey, hides, readBlock, readFile, type Sheet, visible } from "../core/sheet.ts";

test("every example in SHEET.md is drawn as the block it shows", () => {
  const doc = readFileSync(new URL("../SHEET.md", import.meta.url), "utf8");
  const types: string[] = [];
  for (const [, json] of doc.matchAll(/```json\n([\s\S]*?)```/g)) {
    // Two examples stand on two lines in one fence.
    for (const one of json.trim().includes("\n{") ? json.trim().split("\n") : [json]) {
      const value = JSON.parse(one.replaceAll("[...]", '[{ "code": "x" }]'));
      if (value.plan && !value.kind) {
        // The plan stands alone in the document, and an agent pastes it into its sheet.
        const { plan } = readFile(JSON.stringify({ kind: "sheet", ...value })) as unknown as { plan?: { name: string; how: string; ends: string }[] };
        assert.equal(plan?.length, value.plan.length);
        for (const step of plan!) assert.ok(step.name && step.how && step.ends, `a step in the example is missing a part: ${JSON.stringify(step)}`);
        // A log entry that loses a part here would open on nothing.
        for (const [i, step] of value.plan.entries()) for (const [k, e] of (step.log ?? []).entries()) assert.deepEqual((plan as any)[i].log[k], { ok: false, ...e });
        types.push("plan");
      } else if (value.kind) {
        assert.equal(readFile(one).kind, "sheet");
        // An agent copies this example. If it loses a line, sheets open without saying how bad it is or what the person owes.
        for (const line of ["impact", "status", "needs"]) assert.ok((readFile(one) as unknown as Record<string, string>)[line], `the example has no ${line}`);
      }
      else types.push(value.type), assert.equal(readBlock(value).type, value.type, one);
    }
  }
  assert.deepEqual([...new Set(types)].sort(), ["action", "agents", "code", "decision", "findings", "plan", "progress", "review", "strips"]);
});

test("a block the page doesn't know becomes plain text", () => {
  assert.deepEqual(readBlock({ type: "hologram", text: "Hello" }), { type: "text", text: "Hello" });
  assert.match((readBlock({ type: "hologram", a: 1 }) as { text: string }).text, /"hologram"/);
  for (const odd of [null, 3, "words", [], {}, { type: "code" }, { type: "code", lines: "x" }, { type: "strips", items: [{ name: "a", size: -1 }] }, { type: "progress", steps: [[]] }, { type: "decision" }, { type: "action" }]) {
    assert.equal(readBlock(odd).type, "text", JSON.stringify(odd));
  }
});

test("a code line keeps one value for each trace, whatever the file gives", () => {
  const block = readBlock({ type: "code", traces: ["A", { name: "B" }], lines: ["x", { code: "y", values: [true], circle: "B", stops: ["", "NO"] }] });
  assert.ok(block.type === "code");
  assert.deepEqual(block.states[0].lines.map((l) => l.values), [["", ""], ["true", ""]]);
  assert.equal(block.states[0].lines[1].circle, 1);
  assert.deepEqual(block.states[0].lines[1].stops, ["", "NO"]);
});

test("an empty file is a wall, and a broken one says why", () => {
  assert.equal(readFile("").kind, "wall");
  assert.equal(readFile('{"kind":"wall"}').kind, "wall");
  assert.equal(readFile('{"kind":"sheet","blocks":[').kind, "broken");
  assert.equal((readFile('{"kind":"sheet"}') as Sheet).blocks.length, 0);
});

test("a reworded question is another question", () => {
  assert.notEqual(answerKey("decision", "Who owns it?", "A"), answerKey("decision", "Who owns this?", "A"));
  assert.notEqual(answerKey("decision", "a", "b"), answerKey("decision", "a b"));
});

test("characters that don't show are shown", () => {
  assert.equal(visible("git push\u202e x\u200b"), "git push\\u{202e} x\\u{200b}");
  assert.equal(hides("git push\n\torigin café 日本"), false);
});

// The top of a sheet used to be the title alone, so the person couldn't tell how bad it was or whether they were needed.
// Check the three lines reach the page, and that a sheet written before them still opens with none.
test("a sheet says how bad it is, where it stands and what the person owes", () => {
  const sheet = readFile('{"kind":"sheet","title":"T","impact":"Jobs lose rows.","status":"Not finished.","needs":"Nothing yet.","blocks":[]}') as unknown as Record<string, unknown>;
  assert.deepEqual([sheet.impact, sheet.status, sheet.needs], ["Jobs lose rows.", "Not finished.", "Nothing yet."]);
  const old = readFile('{"kind":"sheet","title":"T","blocks":[{"type":"code","lines":["x"]}]}') as unknown as Record<string, unknown>;
  assert.deepEqual([old.kind, old.impact, old.status, old.needs], ["sheet", "", "", ""]);
});

// A check that passed used to get the same panel as the bug. Check only an explicit true folds one, so no older sheet loses a panel.
test("only a code block marked passed is folded", () => {
  const passed = (more: object) => (readBlock({ type: "code", lines: ["x"], ...more }) as unknown as { passed: boolean }).passed;
  assert.deepEqual([passed({ passed: true }), passed({}), passed({ passed: "yes" })], [true, false, false]);
});

// "110/222" sat in a green stamp as the smallest text on the page. Check a count is read as numbers for the words and the bar,
// and that a stamp that isn't a count, or counts past its total, stays a stamp.
test("a stamp that counts is read as done of total", () => {
  const tally = (sheets as unknown as { tally?: (stamp: string) => unknown }).tally;
  assert.equal(typeof tally, "function", "core/sheet.ts has no tally");
  assert.deepEqual(["7/10", " 110 / 222 ", "0 of 222", "1,397/2,000"].map((s) => tally!(s)), [{ done: 7, of: 10 }, { done: 110, of: 222 }, { done: 0, of: 222 }, { done: 1397, of: 2000 }]);
  assert.deepEqual(["65 PASS", "bf1a5654", "12/5", "3/0", "", "4/10 lanes"].map((s) => tally!(s)), [null, null, null, null, null, null]);
});

// The old map had room for four points, so a step with ten review lanes showed four. Check a list keeps them, up to twelve.
test("a step keeps up to twelve points", () => {
  const points = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `lane ${i}` }));
  const count = (n: number) => (readBlock({ type: "progress", steps: [{ name: "Review", points: points(n) }] }) as unknown as { steps: { points: unknown[] }[][] }).steps[0][0].points.length;
  assert.deepEqual([count(10), count(20)], [10, 12]);
});

const planOf = (plan: unknown) => (readFile(JSON.stringify({ kind: "sheet", plan })) as unknown as { plan?: Record<string, unknown>[] }).plan;

// The person comments on steps before they run. Check a step keeps what the page needs, that a hand-written one with parts missing
// still shows, and that a sheet from before plans has none, so it opens as it did.
test("a plan's steps are read, and an older sheet has none", () => {
  assert.deepEqual(planOf([{ id: "probe", skill: "debug", why: "Something is broken", name: "Test each cause", how: "One agent per cause.", ends: "One cause explains it", agents: 4, agents_done: 2, state: "now", note: "2 of 4 done", changed: "Added a 4th agent" }]), [
    { id: "probe", skill: "debug", why: "Something is broken", name: "Test each cause", how: "One agent per cause.", ends: "One cause explains it", agents: 4, ready: 2, state: "now", note: "2 of 4 done", changed: "Added a 4th agent", optional: false, blocks: [], made: [], log: [] },
  ]);
  const [bare, odd] = planOf([{ name: "Fix it" }, { name: "Push", agents: 0, state: "later", optional: true }, { how: "no name" }, 7])!;
  assert.deepEqual([bare.id, bare.agents, bare.ready, bare.state, bare.optional], ["Fix it", 1, 0, "next", false]);
  assert.deepEqual([odd.agents, odd.state, odd.optional], [0, "next", true]);
  assert.equal(planOf([{ name: "a" }, { how: "no name" }, 7])!.length, 1);
  assert.deepEqual([planOf(undefined), planOf("x")], [[], []]);
});

// The page says "12 agents", so a real count has to come through whole.
test("a step keeps its count of agents up to 99, and never has more done than it has", () => {
  assert.deepEqual(planOf([{ name: "a", agents: 5000, agents_done: 9 }, { name: "d", agents: 12, agents_done: 9 }, { name: "b", agents: -2 }, { name: "c", agents: 2, agents_done: 3 }])!.map((s) => [s.agents, s.ready]), [[99, 9], [12, 9], [1, 0], [2, 2]]);
});

test("what a step made is a file, a commit or a link, and anything else is left out", () => {
  const none = { name: "", says: "", file: "", commit: "", url: "" };
  const [step] = planOf([{ name: "a", made: [{ name: "The list", file: "a.png", says: "Your pick." }, "b.md", "https://example.com/1", { commit: "4f1c2ab" }, { name: "Nothing" }, 7] }])!;
  assert.deepEqual(step.made, [{ ...none, name: "The list", file: "a.png", says: "Your pick." }, { ...none, file: "b.md" }, { ...none, url: "https://example.com/1" }, { ...none, commit: "4f1c2ab" }]);
});

test("a finished step keeps its work and its log", () => {
  const [step] = planOf([{ name: "a", state: "done", blocks: [{ type: "text", text: "Found it." }], log: [{ at: "09:02", by: "Name check", says: "Ran it.", cmd: "npm test", file: "a.txt", stamp: "6 PASS", ok: true }, "Read the code.", { cmd: "ls" }, { at: "09:03" }, 7] }])!;
  assert.deepEqual(step.blocks, [{ type: "text", text: "Found it." }]);
  const none = { at: "", by: "", cmd: "", file: "", stamp: "", ok: false };
  assert.deepEqual(step.log, [{ at: "09:02", by: "Name check", says: "Ran it.", cmd: "npm test", file: "a.txt", stamp: "6 PASS", ok: true }, { ...none, says: "Read the code." }, { ...none, says: "ls", cmd: "ls" }]);
  assert.deepEqual([planOf([{ name: "b" }])![0].blocks, planOf([{ name: "b" }])![0].log], [[], []]);
});

test("what each agent found, and what a review found, are read as lists", () => {
  assert.deepEqual(readBlock({ type: "agents", items: [{ name: "Name check", state: "done", says: "Chat B is refused.", stamp: "CONFIRMED", ok: true, line: 2 }, { name: "Stale read", state: "now", stamp: "6/10" }, { says: "no name" }] }), {
    type: "agents", items: [{ name: "Name check", state: "done", says: "Chat B is refused.", stamp: "CONFIRMED", ok: true, line: "2" }, { name: "Stale read", state: "now", says: "", stamp: "6/10", ok: false, line: "" }],
  });
  assert.deepEqual(readBlock({ type: "findings", items: [{ says: "No index.", at: "schema.sql:12", by: ["Data"], stamp: "NO ACTION" }, { at: "x" }] }), {
    type: "findings", items: [{ says: "No index.", at: "schema.sql:12", by: ["Data"], stamp: "NO ACTION", ok: false }],
  });
  for (const type of ["agents", "findings"]) assert.equal(readBlock({ type, items: [] }).type, "text");
});

// A question about one line stands beside that line. Pointing at the wrong line is worse than pointing at none.
test("a place is found by file and line number, and only in its own file", () => {
  const { placeOf } = sheets as unknown as { placeOf?: (block: unknown, at: string) => number };
  assert.equal(typeof placeOf, "function", "core/sheet.ts has no placeOf");
  const diff = readBlock({ type: "code", file: "src/claims.ts", lines: [{ n: 40, code: "old", old: true }, { n: 41, code: "new", new: true }] });
  assert.deepEqual(["claims.ts:41", "src/claims.ts:40", "41", "claims.ts:12", "other.ts:41", "", "claims.ts"].map((at) => placeOf!(diff, at)), [1, 0, 1, -1, -1, -1, -1]);
  // Lines without numbers are counted from 1.
  assert.equal(placeOf!(readBlock({ type: "code", lines: ["a", "b"] }), "2"), 1);
  assert.equal(placeOf!(readBlock({ type: "code", lines: ["a", "b"] }), "3"), -1);
});

// The agent gets every comment in one message. If one is dropped, the step runs the way the person said not to.
test("comments go out in one message, each with its step", () => {
  const { stepsMessage } = sheets as unknown as { stepsMessage?: (plan: unknown, said: Record<string, string>, go: boolean) => string };
  assert.equal(typeof stepsMessage, "function", "core/sheet.ts has no stepsMessage");
  const plan = planOf([{ id: "a", name: "Reproduce the bug" }, { id: "b", name: "Review the fix" }]);
  assert.equal(stepsMessage!(plan, { b: "Skip style nits.", a: "Use two computers." }, false), "my comments on the plan. Change the plan on the sheet, and don't start yet.\n\nStep 1, Reproduce the bug: Use two computers.\nStep 2, Review the fix: Skip style nits.");
  assert.equal(stepsMessage!(plan, {}, true), "start.");
  assert.equal(stepsMessage!(plan, { b: "Skip style nits." }, true), "start, with these comments.\n\nStep 2, Review the fix: Skip style nits.");
});

test("a line can mark the trace that went wrong, and lines a change removed", () => {
  const block = readBlock({ type: "code", traces: ["A", "B"], lines: [{ n: 41, code: "x", values: ["false", "true"], wrong: "B" }, { code: "y", old: true }] });
  assert.ok(block.type === "code");
  const [x, y] = block.states[0].lines as unknown as Record<string, unknown>[];
  assert.deepEqual([x.n, x.wrong, x.isOld, y.n, y.wrong, y.isOld], ["41", 1, false, "", -1, true]);
});

// An agent that starts at once leaves the person nothing to comment on, and one that works alone leaves the agents block empty.
test("a started chat is told to show a plan, wait for Start, and split work between agents", async () => {
  const { questPrompt } = await import("../core/prompt.ts");
  const prompt = questPrompt({ id: "abc", quest: 7, title: "Quest 7" }, "/app");
  assert.match(prompt, /"plan"/);
  assert.match(prompt, /press(es)? Start/);
  assert.match(prompt, /one agent for each/);
});

// ---- The review block

const review = (sheets as unknown as Record<string, any>);
const has = (name: string) => assert.equal(typeof review[name], "function", `core/sheet.ts has no ${name}`);
const made = {
  type: "review", verdict: "Approve, with 3 comments",
  files: [{ name: "src/connect.ts", lines: [
    { n: 105, code: "beforeShow?: () => void;" }, { n: 106, code: "mayReport?: () => boolean;", new: true },
    { n: 126, code: "let timedOut = false;", new: true, gap: true }, { n: 127, code: "const timer = setTimeout(() => {", new: true },
    { n: 324, code: "source_count: sources.length,", new: true, gap: true }, { n: 325, code: "opened_count: opened.length,", new: true },
  ] }, { name: "src/connect.test.ts", lines: [{ n: 131, code: "connect: () => {", new: true }] }],
  comments: [
    { id: "timeout", at: "connect.ts:325", title: "A timeout always reports 0 opened sources", stamp: "REPRODUCED", says: "The screen times out.", post: "I think a timeout always reports 0.",
      table: { cols: ["What happened", "What the event says"], rows: [{ name: "Sources opened", values: ["1", "0"], wrong: 1 }, { name: "Timed out", values: ["yes", "yes"] }] } },
    { id: "consent", at: "src/connect.ts:106", title: "No test fails if a runner drops the consent check", stamp: "NOT CAUGHT", post: "No test covers this." },
    { id: "older", at: "src/report.ts:40", title: "The count is sent after the user declined", stamp: "OLDER CODE", post: "This was here before.", lines: [{ n: 40, code: "send(count)" }] },
  ],
};
const sent = (said: string, phase = "sent") => ({ said, at: "", phase });

// Findings used to be a list beside a table of values. Check a review keeps each comment's own title, place, table and the text
// to post, that a comment nobody could name is left out, and that a review with no comment is plain text like any block that can't be drawn.
test("a review block keeps each comment's place, table and the text to post", () => {
  const block = readBlock({ ...made, comments: [...made.comments, { says: "no title" }, 7] }) as any;
  assert.equal(block.type, "review");
  assert.deepEqual([block.verdict, block.tour, block.files.length, block.comments.length], ["Approve, with 3 comments", null, 2, 3]);
  const [first, second] = block.comments;
  assert.deepEqual([first.id, first.at, first.title, first.stamp, first.says, first.post], ["timeout", "connect.ts:325", "A timeout always reports 0 opened sources", "REPRODUCED", "The screen times out.", "I think a timeout always reports 0."]);
  assert.deepEqual(first.table, { cols: ["What happened", "What the event says"], rows: [{ name: "Sources opened", values: ["1", "0"], wrong: 1 }, { name: "Timed out", values: ["yes", "yes"], wrong: -1 }] });
  assert.equal(second.table, null);
  // The wrong column can be named by its heading too.
  assert.equal((readBlock({ type: "review", comments: [{ title: "T", table: { cols: ["Was", "Says"], rows: [{ name: "r", values: ["1", "0"], wrong: "Says" }] } }] }) as any).comments[0].table.rows[0].wrong, 1);
  assert.equal(readBlock({ type: "review", comments: [{ title: "Only a title" }] }).type, "review");
  for (const odd of [{ type: "review" }, { type: "review", comments: [] }, { type: "review", comments: [{ says: "x" }] }]) assert.equal(readBlock(odd).type, "text", JSON.stringify(odd));
});

// The whole diff on a sheet buries the 3 lines that matter. Check a part with no comment isn't drawn, that each comment stands
// under its own line, and that one about code outside the diff goes to the review body.
test("only the parts of the diff with a comment are drawn, and the rest goes to the review body", () => {
  has("reviewParts");
  const parts = review.reviewParts(readBlock(made));
  assert.deepEqual(parts.body, [2]);
  assert.deepEqual(parts.files.map((f: any) => [f.name, f.hunks.map((k: any) => k.lines.map((l: any) => l.n))]), [["src/connect.ts", [["105", "106"], ["324", "325"]]]]);
  assert.deepEqual(parts.files[0].hunks.map((k: any) => k.under), [[[], [1]], [[], [0]]]);
  // Two comments on one line both stand under it, in the review's order.
  const two = review.reviewParts(readBlock({ ...made, comments: [made.comments[0], { ...made.comments[1], at: "connect.ts:325" }] }));
  assert.deepEqual(two.files[0].hunks.map((k: any) => k.under), [[[], [0, 1]]]);
});

// One answer for the whole review made the person take or leave all of it. Check each comment has its own state, that an edited
// text is kept, that a message Orca refused doesn't count, and that a comment the agent rewrote is undecided again.
test("each comment is undecided, to post or dropped by its own answer", () => {
  for (const name of ["reviewKey", "decisionOf", "reviewCount", "postSaid"]) has(name);
  const block = readBlock(made) as any, [a, b, c] = block.comments.map(review.reviewKey);
  assert.equal(new Set([a, b, c]).size, 3);
  assert.deepEqual(review.decisionOf(undefined), { state: "undecided", text: "" });
  assert.deepEqual(review.decisionOf(sent(review.postSaid("My own words.\nTwo lines."))), { state: "post", text: "My own words.\nTwo lines." });
  assert.deepEqual(review.decisionOf(sent("drop")), { state: "dropped", text: "" });
  assert.equal(review.decisionOf(sent("drop", "refused")).state, "undecided");
  assert.equal(review.decisionOf(sent("drop", "unsure")).state, "dropped");
  assert.equal(review.decisionOf(sent("drop", "held")).state, "undecided");
  const answers = { [a]: sent(review.postSaid("x")), [b]: sent("drop"), other: sent("drop") };
  assert.deepEqual(review.reviewCount(block, answers), { post: 1, dropped: 1, undecided: 1 });
  assert.deepEqual(review.reviewCount(block, { ...answers, [c]: sent("drop", "refused") }), { post: 1, dropped: 1, undecided: 1 });
  const reworded = readBlock({ ...made, comments: [{ ...made.comments[0], post: "New words." }, ...made.comments.slice(1)] });
  assert.deepEqual(review.reviewCount(reworded, answers), { post: 0, dropped: 1, undecided: 2 });
});

// Two comments with the same title and no id shared one answer, so dropping one dropped both.
test("two comments with the same name keep their own answers", () => {
  for (const name of ["reviewKey", "reviewCount"]) has(name);
  const block = readBlock({ type: "review", comments: [{ title: "Same" }, { title: "Same" }, { id: "x", title: "A" }, { id: "x", title: "B" }] }) as any;
  assert.equal(new Set(block.comments.map((c: any) => c.id)).size, 4);
  assert.deepEqual(review.reviewCount(block, { [review.reviewKey(block.comments[0])]: sent("drop") }), { post: 0, dropped: 1, undecided: 3 });
});

// After Post or Drop the person had to find the next comment. Check the next undecided one down the page is named, past the end too.
test("after an answer the next undecided comment opens", () => {
  has("nextUndecided");
  const block = readBlock(made) as any, [a, b, c] = block.comments.map(review.reviewKey);
  // The page shows the review body first, then the files from the top: older, consent, timeout.
  assert.equal(review.nextUndecided(block, {}, ""), "older");
  assert.equal(review.nextUndecided(block, { [c]: sent("drop") }, "older"), "consent");
  assert.equal(review.nextUndecided(block, { [b]: sent("drop"), [c]: sent("drop") }, "consent"), "timeout");
  assert.equal(review.nextUndecided(block, { [a]: sent("drop"), [b]: sent("drop") }, "timeout"), "older");
  assert.equal(review.nextUndecided(block, { [a]: sent("drop"), [b]: sent("drop"), [c]: sent("drop") }, "older"), "");
});

// The agent posts what the person approved. Check the message names the comment by number, title and place and carries the
// edited text whole, so the agent can't post the old words.
test("an answer to a comment tells the chat which comment, and the exact text", () => {
  has("reviewMessage");
  const block = readBlock(made);
  assert.equal(review.reviewMessage(block, 0, review.postSaid("My own words.")), "review comment 1, \"A timeout always reports 0 opened sources\" (connect.ts:325): post it with exactly this text:\n\nMy own words.");
  assert.equal(review.reviewMessage(block, 2, "drop"), "review comment 3, \"The count is sent after the user declined\" (src/report.ts:40): drop it. Don't post it.");
});

// A tour takes minutes to make, so none is made until the person asks. Check each state of the table: nothing asked, asked,
// the three the agent writes, and that an ask Orca refused or lost can be made again.
test("a tour is not asked for until a click, then follows what the agent writes", () => {
  has("tourOf");
  const state = (tour: unknown, answers = {}) => review.tourOf(readBlock({ ...made, tour }), answers);
  const none = state(undefined);
  assert.deepEqual([none.state, none.url, none.ask], ["none", "", 1]);
  const once = { [none.key]: sent("tour") };
  assert.equal(state(undefined, once).state, "asked");
  for (const phase of ["refused", "unsure", "held"]) assert.deepEqual((({ state, key }) => [state, key])(state(undefined, { [none.key]: sent("tour", phase) })), ["none", none.key], phase);
  assert.equal(state({ state: "making", ask: 1 }, once).state, "making");
  assert.deepEqual((({ state, url }) => [state, url])(state({ state: "ready", url: "http://127.0.0.1:4801/", ask: 1 }, once)), ["ready", "http://127.0.0.1:4801/"]);
  // A state the page doesn't know, or a ready tour with no address, is no tour.
  assert.deepEqual([state({ state: "soon" }).state, state({ state: "ready" }).state, state("yes").state], ["none", "none", "none"]);
});

// A second failure with the same reason used to look like the first ask still running, so the page said "being made" for ever.
// Check every ask has its own number, that the page waits only for a tour with that number, and that the chat is told the number.
test("a tour can be asked for again, however the last one ended", () => {
  for (const name of ["tourOf", "tourAsk"]) has(name);
  const state = (tour: unknown, answers = {}) => review.tourOf(readBlock({ ...made, tour }), answers);
  const first = state(undefined), failed = { state: "failed", note: "Port busy.", ask: 1 }, once = { [first.key]: sent("tour") };
  const again = state(failed, once);
  assert.deepEqual([again.state, again.note, again.ask], ["failed", "Port busy.", 2]);
  assert.notEqual(again.key, first.key);
  const twice = { ...once, [again.key]: sent("tour") };
  assert.equal(state(failed, twice).state, "asked");
  assert.equal(state({ ...failed, ask: 2 }, twice).state, "failed");
  assert.equal(state({ state: "ready", url: "http://127.0.0.1:4801/", ask: 2 }, twice).state, "ready");
  // An agent that leaves the number out of its first tour still gets it shown.
  assert.equal(state({ state: "ready", url: "http://127.0.0.1:4801/" }, once).state, "ready");
  assert.match(review.tourAsk(2), /"ask": 2/);
});

// The same note after the agent rewrote the comment used to count as already sent, so it never reached the chat.
test("a note belongs to the comment's words, and its message says not to post yet", () => {
  for (const name of ["noteKey", "reviewNote"]) has(name);
  const block = readBlock(made) as any, reworded = readBlock({ ...made, comments: [{ ...made.comments[0], post: "New words." }] }) as any;
  assert.notEqual(review.noteKey(block.comments[0]), review.noteKey(reworded.comments[0]));
  assert.notEqual(review.noteKey(block.comments[0]), review.noteKey(block.comments[1]));
  assert.notEqual(review.noteKey(block.comments[0]), review.reviewKey(block.comments[0]));
  assert.equal(review.reviewNote(block, 1, "Shorter."), "my note on review comment 2, \"No test fails if a runner drops the consent check\" (src/connect.ts:106). Change the comment on the sheet, and don't post it yet:\n\nShorter.");
});

// A diff shows the removed line 41 above the added line 41. Check a comment stands under the line the change adds, and that
// a full path picks its own file when two files share a name.
test("a comment stands under the added line, in the file its place names", () => {
  has("reviewParts");
  const lines = [{ n: 40, code: "a", old: true }, { n: 41, code: "b", old: true }, { n: 40, code: "c", new: true }, { n: 41, code: "d", new: true }];
  const one = review.reviewParts(readBlock({ type: "review", files: [{ name: "src/a.ts", lines }], comments: [{ title: "T", at: "src/a.ts:41" }] }));
  assert.deepEqual(one.files[0].hunks[0].under, [[], [], [], [0]]);
  // A line the change only removes can still be commented on.
  const gone = review.reviewParts(readBlock({ type: "review", files: [{ name: "src/a.ts", lines: lines.slice(0, 2) }], comments: [{ title: "T", at: "a.ts:41" }] }));
  assert.deepEqual(gone.files[0].hunks[0].under, [[], [0]]);
  const two = review.reviewParts(readBlock({ type: "review", files: [{ name: "src/a.ts", lines: [{ n: 41, code: "x" }] }, { name: "a.ts", lines: [{ n: 41, code: "y" }] }], comments: [{ title: "T", at: "a.ts:41" }] }));
  assert.deepEqual(two.files.map((f: any) => f.name), ["a.ts"]);
});

// A control: sheets written before the review block must open as they did. It would catch a change that drops the old findings block.
test("a sheet from before the review block still opens with its findings", () => {
  const old = readFile(readFileSync(new URL("./shots/review.clyde", import.meta.url), "utf8")) as Sheet;
  assert.deepEqual(old.blocks.map((b) => b.type), ["decision", "code", "findings"]);
});
