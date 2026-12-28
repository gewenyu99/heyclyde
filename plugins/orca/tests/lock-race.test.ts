// Two waiters could both see a dead lock, and the slower one then cleared the lock the faster one had just taken.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempHome } from "./fakes.ts";

test("many processes that meet one dead lock never hold it together", { timeout: 30_000 }, async () => {
  const core = new URL("../core/home.ts", import.meta.url).href, home = tempHome(), ROUNDS = 8, RACERS = 8;
  const code = `import { appendFileSync } from "node:fs"; const { openHome } = await import(${JSON.stringify(core)}); const home = openHome(${JSON.stringify(home.dir)});
    const say = (x) => appendFileSync(${JSON.stringify(join(home.dir, "log"))}, x);
    for await (const line of (await import("node:readline")).createInterface({ input: process.stdin })) { await home.locked(async () => { say("("); await new Promise((r) => setTimeout(r, 4)); say(")"); }, 20_000); console.log("ok"); }`;
  const racers = Array.from({ length: RACERS }, () => spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["pipe", "pipe", "inherit"] }));
  try {
    for (let i = 0; i < ROUNDS; i++) {
      mkdirSync(join(home.dir, "lock")), writeFileSync(join(home.dir, "lock/pid"), "999999");
      await Promise.all(racers.map((r) => new Promise<void>((done, failed) => (r.stdout!.once("data", () => done()), r.once("exit", () => failed(new Error("A racer died."))), r.stdin!.write("\n")))));
    }
  } finally {
    racers.forEach((r) => r.kill());
  }
  assert.equal(readFileSync(join(home.dir, "log"), "utf8"), "()".repeat(RACERS * ROUNDS));
});
