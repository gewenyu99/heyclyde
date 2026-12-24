import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commits, diff, fileIn, readMade } from "../core/made.ts";
import { onlyJson, tempDir } from "./fakes.ts";

const START = "2026-12-23T10:00:00Z", at = (minute: number) => new Date(Date.parse(START) + minute * 60_000).toISOString();
function mount() {
  const dir = realpathSync(tempDir()), ws = join(dir, "ws");
  mkdirSync(ws);
  const git = (minute: number, ...args: string[]) => execFileSync("git", ["-C", ws, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: at(minute), GIT_AUTHOR_DATE: at(minute) } }).trim();
  const commit = (minute: number, says: string, text: string) => (writeFileSync(join(ws, "a.txt"), text), git(minute, "add", "."), git(minute, "commit", "-qm", says), git(minute, "rev-parse", "HEAD"));
  return { dir, ws, git, commit };
}

// A sheet is written by an agent, so a name on it must never reach another file on the computer.
test("only files that are really in the workspace are shown", async () => {
  const { dir, ws } = mount();
  writeFileSync(join(dir, "secret.txt"), "secret"), writeFileSync(join(ws, "in.md"), "# Hi"), mkdirSync(join(ws, "folder"));
  symlinkSync(join(dir, "secret.txt"), join(ws, "link.txt")), mkdirSync(join(dir, "ws-other")), writeFileSync(join(dir, "ws-other/x.txt"), "x");
  assert.deepEqual(onlyJson(await readMade(ws, "in.md")), { kind: "text", text: "# Hi", cut: false });
  assert.equal(fileIn(ws, join(ws, "in.md")), join(ws, "in.md"));
  for (const file of ["../secret.txt", join(dir, "secret.txt"), "link.txt", "../ws-other/x.txt"]) await assert.rejects(readMade(ws, file), /outside the workspace/);
  await assert.rejects(readMade(ws, "none.md"), /gone/);
  for (const file of ["folder", ""]) await assert.rejects(readMade(ws, file));
});

test("a picture comes in parts that fit in one answer and join up again", async () => {
  const { ws } = mount(), bytes = Buffer.from(Array.from({ length: 100_001 }, (_, i) => i % 251));
  // A gif is never made smaller, so its bytes can be compared.
  writeFileSync(join(ws, "a.gif"), bytes);
  let data = "", from = 0, parts = 0;
  do {
    const part = onlyJson(await readMade(ws, "a.gif", from));
    assert.ok(part.kind === "picture" && part.type === "image/gif" && JSON.stringify(part).length < 65_000);
    data += part.data, from = part.next, parts++;
  } while (from);
  assert.equal(parts, 3);
  assert.ok(Buffer.from(data, "base64").equals(bytes));
  // A picture that can't be made smaller is shown as it is.
  writeFileSync(join(ws, "broken.png"), bytes);
  assert.equal((await readMade(ws, "broken.png") as any).type, "image/png");
});

test("a long document is cut at the end, and a file that isn't text says so", async () => {
  const { ws } = mount();
  writeFileSync(join(ws, "long.md"), `first${"x".repeat(60_000)}`), writeFileSync(join(ws, "app.bin"), Buffer.from([1, 0, 2]));
  const long = await readMade(ws, "long.md") as any;
  assert.deepEqual([long.cut, long.text.length, long.text.startsWith("first")], [true, 50_000, true]);
  assert.deepEqual(await readMade(ws, "app.bin"), { kind: "other" });
});

test("a commit goes to the step that ran, and an older one is there only when the sheet names it", async () => {
  const { ws, git, commit } = mount();
  git(-20, "init", "-q");
  const old = commit(-10, "Before the quest", "0\n"), one = commit(5, "First", "1\n2\n"), two = commit(15, "Second", "1\n3\n4\n");
  const trail = [{ at: at(1), step: "a" }, { at: at(10), step: "b" }];
  const found = onlyJson(await commits(ws, START, trail, []));
  assert.deepEqual(found.map((c) => [c.hash, c.says, c.step, c.files, c.added, c.removed]), [[one, "First", "a", 1, 2, 1], [two, "Second", "b", 1, 2, 1]]);
  const named = await commits(ws, START, trail, [old.slice(0, 8), one.slice(0, 7), "fffffff", "--output=x", "HEAD"]);
  assert.deepEqual(named.map((c) => [c.says, c.step]), [["Before the quest", ""], ["First", "a"], ["Second", "b"]]);
  const shown = await diff(ws, two.slice(0, 7));
  assert.match(shown.text, /^diff --git[\s\S]*-2\n\+3\n\+4/);
  await assert.rejects(diff(ws, "--output=x"), /isn't a commit/);
  await assert.rejects(diff(ws, "fffffff"), /isn't in the workspace/);
  assert.deepEqual(await commits(tempDir(), START, trail, []), [], "a workspace without git has none");
});
