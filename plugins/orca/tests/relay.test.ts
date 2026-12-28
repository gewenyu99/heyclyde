// The bot's answers must act exactly like the person's clicks: once, on the question they were meant for.
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { askWorker, codeOf, serve } from "../core/relay.ts";
import { tempHome } from "./fakes.ts";

test("a request is carried out once, and its result comes back", async () => {
  const home = tempHome(), got: unknown[] = [], ask = askWorker(home, { quest: 7, code: codeOf("k"), pick: "1" }, 5_000, 5);
  const answer = async (a: unknown) => (got.push(a), "Sent");
  await Promise.all([serve(home, answer), serve(home, answer)]);
  assert.equal(await ask, "Sent");
  await serve(home, answer);
  assert.deepEqual(got, [{ quest: 7, code: codeOf("k"), pick: "1" }]);
});
test("a refusal comes back as one", async () => {
  const home = tempHome(), ask = askWorker(home, { quest: 7 }, 5_000, 5);
  await Promise.all([assert.rejects(ask, /not open/), serve(home, async () => { throw new Error("not open"); })]);
});
test("a request nobody took, or one left from long ago, never acts later", async () => {
  const home = tempHome(), got: unknown[] = [], answer = async (a: unknown) => (got.push(a), "");
  await assert.rejects(askWorker(home, { quest: 7 }, 20, 5), /Nothing was sent/);
  mkdirSync(join(home.dir, "relay"), { recursive: true });
  const old = join(home.dir, "relay/old.json");
  writeFileSync(old, '{"quest":7}'), utimesSync(old, 1, 1);
  await serve(home, answer);
  assert.deepEqual(got, []);
});
