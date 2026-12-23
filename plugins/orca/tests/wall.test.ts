import assert from "node:assert/strict";
import { test } from "node:test";
import { Board, type Launch, moved, newsOf, type Quest, stampOf, waitingIds, wallOf } from "../core/wall.ts";
import { quest } from "./fakes.ts";

const NOW = Date.parse("2026-12-23T12:00:00.000Z"), ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const launch = (q: Quest, more: Partial<Launch> = {}): Launch => ({ id: `l${q.id}`, quest: q.id, title: q.title, startedAt: q.started_at!, from: "pile", phase: "started", name: "n", workspace: "/ws/n", chat: "c", ...more });

test("each state of a quest shows its own stamp", () => {
  const started = quest(1, { started_at: ago(3) }), late = quest(1, { started_at: ago(11) }), claimed = quest(1, { started_at: ago(30), state: "claimed", claimed_by: "claude" });
  const at = (q: Quest, l?: Launch, chats: Record<string, string> | null = {}) => stampOf(q, l, chats, NOW);
  assert.equal(at(quest(1)), null);
  assert.equal(at(started), "STARTED");
  assert.equal(at(late), "DIDN'T START");
  assert.equal(at(started, launch(started, { phase: "unconfirmed" })), "COULDN'T CONFIRM");
  assert.equal(at(late, launch(late, { phase: "unconfirmed" })), "COULDN'T CONFIRM");
  assert.equal(at(quest(1, { started_at: ago(300), stopped_at: ago(5) })), "STOPPED EARLY");
  assert.equal(at(claimed, launch(claimed), { c: "working" }), "WORKING");
  assert.equal(at(claimed, launch(claimed), { c: "done" }), "WAITING FOR YOU");
  assert.equal(at(claimed, launch(claimed), {}), "WAITING FOR YOU", "its chat was closed");
  assert.equal(at(claimed, launch(claimed), null), "WORKING", "Orca couldn't be asked");
  assert.equal(at(claimed), "WORKING", "another agent claimed it");
  assert.equal(at(quest(1, { state: "done" })), null);
});

test("only claimed quests whose chat ended its turn count as waiting", () => {
  const a = quest(1, { state: "claimed", started_at: ago(9) }), b = quest(2, { state: "claimed", started_at: ago(9) }), c = quest(3, { started_at: ago(2) });
  const launches = [launch(a, { chat: "a" }), launch(b, { chat: "b" }), launch(c, { chat: "c" })];
  assert.deepEqual(waitingIds([a, b, c], launches, { a: "done", b: "working", c: "done" }, NOW), [1]);
  assert.deepEqual(waitingIds([a, b, c], launches, null, NOW), []);
});

test("the wall sorts quests into bins, the pile by its order", () => {
  const wall = wallOf([
    quest(1, { priority: "high" }), quest(2, { priority: "urgent" }), quest(3), quest(4, { priority: "low" }), quest(5, { only_you: true, priority: "high" }),
    quest(6, { pile_rank: 2 }), quest(7, { pile_rank: 0, priority: "urgent" }), quest(8, { state: "claimed" }), quest(9, { state: "done" }), quest(10, { started_at: ago(1) }),
  ], [], {}, NOW);
  const ids = Object.fromEntries(Object.entries(wall.bins).map(([k, v]) => [k, v.map((n) => n.quest.id)]));
  assert.deepEqual(ids, { high: [2, 1], normal: [3], low: [4], you: [5], pile: [7, 6] });
  assert.deepEqual(wall.busy.map((n) => n.quest.id), [8, 10]);
});

// Bins were sorted by number, so a quest that just changed sat under every newer one. "Only you" mixes priorities, and a fresh low quest must not pass a high one.
test("in a bin, priority comes first and then the latest update", () => {
  const wall = wallOf([
    quest(1, { updated_at: ago(5) }), quest(2, { updated_at: ago(90) }), quest(3, { updated_at: ago(30) }),
    quest(4, { priority: "high", updated_at: ago(1) }), quest(5, { priority: "urgent", updated_at: ago(500) }), quest(6, { priority: "high", updated_at: ago(60) }),
    quest(7, { only_you: true, priority: "low", updated_at: ago(1) }), quest(8, { only_you: true, updated_at: ago(2) }), quest(9, { only_you: true, priority: "high", updated_at: ago(900) }),
    quest(10, { pile_rank: 1, updated_at: ago(800) }), quest(11, { pile_rank: 2, priority: "urgent", updated_at: ago(1) }),
  ], [], {}, NOW);
  const ids = (bin: "high" | "normal" | "you" | "pile") => wall.bins[bin].map((n) => n.quest.id);
  assert.deepEqual(ids("normal"), [1, 3, 2]);
  assert.deepEqual(ids("high"), [5, 4, 6]);
  assert.deepEqual(ids("you"), [9, 8, 7]);
  assert.deepEqual(ids("pile"), [10, 11], "the pile keeps the order it starts in");
});

// Clyde counts a move as an update. Without the same time here, a dropped note would land low in its bin and jump up at the next read.
test("a moved note goes to the top of its priority at once", () => {
  const board = [quest(1, { updated_at: ago(500) }), quest(2, { priority: "low", updated_at: ago(5) })];
  assert.deepEqual(wallOf(moved(board, 1, "low"), [], {}, NOW).bins.low.map((n) => n.quest.id), [1, 2]);
});

// A thrown-away quest vanished with every other closed one, so nothing on the wall could bring it back.
test("a quest thrown away is in the trash, last one first, and goes back to its own bin", () => {
  const board = [quest(1, { priority: "low", pile_rank: 1, started_at: ago(60) }), quest(2, { state: "abandoned", updated_at: ago(9) }), quest(3, { state: "done" })];
  const thrown = moved(board, 1, "trash"), wall = wallOf(thrown, [], {}, NOW);
  assert.deepEqual([wall.trash.map((q) => q.id), wall.bins.pile, wall.bins.low], [[1, 2], [], []]);
  const back = wallOf(moved(thrown, 1, "wall"), [], {}, NOW);
  assert.deepEqual([back.trash.map((q) => q.id), back.bins.low.map((n) => [n.quest.id, n.stamp])], [[2], [[1, null]]]);
});

test("a finished quest offers its workspace for clearing until it's cleared", () => {
  const q = quest(1, { state: "done", started_at: ago(60) });
  assert.equal(wallOf([q], [launch(q)], {}, NOW).finished.length, 1);
  assert.equal(wallOf([q], [launch(q, { cleared: true })], {}, NOW).finished.length, 0);
});

test("a move lands where the note was dropped", () => {
  const board = [quest(1, { pile_rank: 1 }), quest(2, { pile_rank: 2 }), quest(3, { stopped_at: ago(5), project: null })];
  const pile = (qs: Quest[]) => qs.filter((q) => q.pile_rank !== null).sort((a, b) => a.pile_rank! - b.pile_rank!).map((q) => q.id);
  const next = moved(board, 3, "pile", 2, "a/b");
  assert.deepEqual(pile(next), [1, 3, 2]);
  assert.equal(next[2].stopped_at, null);
  assert.equal(next[2].project, "a/b");
  assert.deepEqual(pile(moved(board, 1, "pile")), [2, 1]);
  assert.equal(moved(board, 1, "low")[0].priority, "low");
  assert.deepEqual(pile(moved(board, 1, "low")), [2]);
});

/** A board whose reads and moves finish when the test says so. */
function slow(first: Quest[]) {
  const reads: ((q: Quest[] | Error) => void)[] = [];
  const board = new Board<{ quests: Quest[] }>(() => new Promise((ok, no) => reads.push((q) => (q instanceof Error ? no(q) : ok({ quests: q })))), () => {});
  board.value = { quests: first };
  return { board, reads, bin: () => (board.value!.quests[0].pile_rank === null ? "wall" : "pile") };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test("an old read that finishes after a newer drag is dropped", async () => {
  const before = [quest(1)], after = [quest(1, { pile_rank: 1 })];
  const { board, reads, bin } = slow(before);
  void board.refresh();
  let sent = () => {};
  const move = board.move((q) => moved(q, 1, "pile"), () => new Promise<void>((ok) => (sent = ok)));
  assert.equal(bin(), "pile");
  reads[0](before);
  await settle();
  assert.equal(bin(), "pile", "the read from before the drag changed nothing");
  void board.refresh();
  reads[1](before);
  await settle();
  assert.equal(bin(), "pile", "nor did one that ran while the move was on its way");
  sent();
  await settle();
  reads[2](after);
  await move;
  assert.equal(bin(), "pile");
});

test("a refused move goes back, and a failed read keeps the last board", async () => {
  const { board, reads, bin } = slow([quest(1)]);
  const move = board.move((q) => moved(q, 1, "pile"), () => Promise.reject(new Error("Only the person can do it.")));
  await settle();
  reads[0]([quest(1)]);
  await assert.rejects(move, /Only the person/);
  assert.equal(bin(), "wall");
  const at = board.at, read = board.refresh();
  reads[1](new Error("no network"));
  await read;
  assert.equal(board.value!.quests.length, 1);
  assert.equal(board.at, at);
  assert.equal(board.error, "no network");
});

// The status bar has room for one thing. If an urgent count came first, a chat could wait on the person all day behind it.
test("Clyde says what needs the person first, and the status bar says the same", () => {
  const waiting = quest(1, { state: "claimed", started_at: ago(30) }), stopped = quest(2, { stopped_at: ago(5) }), urgent = quest(3, { priority: "urgent", pile_rank: 1 }), busy = quest(4, { state: "claimed" });
  const said = (...quests: Quest[]) => newsOf(wallOf(quests, [launch(waiting)], { c: "done" }, NOW));
  assert.deepEqual(said(waiting, stopped, urgent, busy), {
    short: "Clyde: 1 waits for you", lead: "1 quest waits for you.", rest: "1 quest stopped or didn't start. 1 is urgent. 1 is being worked on. 2 quests are on the wall.", tone: "accent",
  });
  assert.deepEqual([said(stopped, urgent).short, said(urgent, busy).short, said(busy).short], ["Clyde: 1 stopped", "Clyde: 1 urgent", "Clyde: 1 working"]);
  assert.deepEqual([said(quest(5)).short, said(quest(5)).lead, said().lead], ["Clyde", "Nothing needs you.", "No quests. Enjoy it."]);
});
