// Clyde's guard in Codex, run the way Codex runs it: one hook for every chat, in the chat's own folder, with the call on stdin.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { approve } from "../core/approvals.ts";
import { askCodex, codexNeeds, guardCodex, installHook } from "../core/codex.ts";
import { installScripts, openHome } from "../core/home.ts";
import { tempDir } from "./fakes.ts";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..");

function codex() {
  const dir = realpathSync(tempDir()), ws = join(dir, "it's a workspace"), settings = join(dir, "codex"), home = openHome(join(dir, "desk home"));
  mkdirSync(join(ws, "src"), { recursive: true }), mkdirSync(settings);
  const git = (...args: string[]) => execFileSync("git", ["-C", ws, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q"), git("commit", "-q", "--allow-empty", "-m", "a");
  installScripts(plugin, home.app);
  installHook(home, settings);
  guardCodex(home, ws, process.execPath);
  const groups = () => JSON.parse(readFileSync(join(settings, "hooks.json"), "utf8")).hooks.PreToolUse;
  /** `chat` is the chat's folder. `workdir` is the one the agent asked the command to run in. */
  const run = (command: string, chat = ws, workdir = chat) => {
    const r = spawnSync("/bin/sh", ["-c", groups().at(-1).hooks[0].command], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: workdir, tool_use_id: "t" }), encoding: "utf8", cwd: chat });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { dir, ws, settings, home, groups, run };
}

test("a push is refused in the chat's folder, and in any folder the agent names instead", () => {
  const c = codex();
  assert.equal(c.run("git status").code, 0);
  assert.equal(c.run("git push").code, 2);
  assert.match(c.run("git push").err, /action block/);
  // Codex reports the folder the agent picked. Trusting that let any push through with a workdir of /tmp.
  assert.equal(c.run("git push", c.ws, c.dir).code, 2);
  assert.equal(c.run("git push", join(c.ws, "src")).code, 2, "a chat opened further down");
});

// The hook is in the person's own settings, so a mistake here would stop them in every Codex chat they have.
test("chats Clyde didn't start are left alone, even with the desk gone", () => {
  const c = codex();
  assert.deepEqual(c.run("git push", c.dir), { code: 0, out: "", err: "" });
  mkdirSync(`${c.ws} too`);
  assert.equal(c.run("git push", `${c.ws} too`).code, 0, "a folder whose name only starts the same");
  rmSync(c.home.dir, { recursive: true });
  assert.deepEqual(c.run("git push", c.dir), { code: 0, out: "", err: "" });
});

test("a guard that breaks refuses the call, and stops the next start", () => {
  const c = codex();
  rmSync(join(c.home.app, "guard/rules.ts"));
  assert.equal(c.run("git status").code, 2);
  assert.throws(() => guardCodex(c.home, c.ws, process.execPath), /guard doesn't work/);
});

test("a second workspace is guarded along with the first", () => {
  const c = codex(), other = join(c.dir, "other");
  mkdirSync(other);
  guardCodex(c.home, other, process.execPath);
  assert.deepEqual([c.run("git push").code, c.run("git push", other).code], [2, 2]);
});

// Codex counts a hook's place in the file. One put before the person's own would undo the trust those have.
test("the hook goes in last, once, and keeps what's there", () => {
  const c = codex(), file = join(c.settings, "hooks.json"), theirs = { matcher: ".*", hooks: [{ type: "command", command: "mine" }] };
  writeFileSync(file, JSON.stringify({ note: 1, hooks: { Stop: [theirs], PreToolUse: [theirs] } }));
  installHook(c.home, c.settings), installHook(c.home, c.settings);
  const now = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([now.note, now.hooks.Stop, now.hooks.PreToolUse[0], now.hooks.PreToolUse.length], [1, [theirs], theirs, 2]);
});

// Claude's way to say yes counts as a broken hook in Codex.
test("an approved command passes once, with nothing said", () => {
  const c = codex();
  approve(c.home.approvals, c.ws, "git push -u origin HEAD");
  assert.deepEqual(c.run("git push -u origin HEAD"), { code: 0, out: "", err: "" });
  assert.equal(c.run("git push -u origin HEAD").code, 2);
});

// Codex skips a hook that isn't trusted without a word, so anything short of a yes must count as no guard.
test("Codex needs the person's trust, and any doubt counts as no", async () => {
  const c = codex(), command = c.groups()[0].hooks[0].command;
  const says = (...hooks: { command?: string; enabled: boolean; trustStatus: string }[]) => codexNeeds(c.home, async () => hooks, c.settings);
  assert.equal(await says({ command, enabled: true, trustStatus: "trusted" }), null);
  for (const trustStatus of ["untrusted", "modified"]) assert.match((await says({ command, enabled: true, trustStatus }))!, /run codex.*trust "Clyde's guard"/);
  assert.match((await says({ command, enabled: false, trustStatus: "trusted" }))!, /trust "Clyde's guard"/);
  assert.match((await says({ command: "another", enabled: true, trustStatus: "trusted" }))!, /trust "Clyde's guard"/);
  assert.match((await codexNeeds(c.home, async () => { throw new Error("no answer"); }, c.settings))!, /^Codex can't be asked.*no answer/);
  writeFileSync(join(c.settings, "hooks.json"), "{ half a file");
  assert.match((await says({ command, enabled: true, trustStatus: "trusted" }))!, /^Codex can't be asked/);
  assert.equal(readFileSync(join(c.settings, "hooks.json"), "utf8"), "{ half a file");
});

test("asking Codex reads its answer, and a computer without Codex gets a reason", async () => {
  const dir = tempDir(), shell = join(dir, "shell"), be = (body: string) => (writeFileSync(shell, `#!/bin/sh\n${body}\n`), chmodSync(shell, 0o755));
  be(`read a; echo '{"id":1,"result":{}}'; read b; read c; echo "$c" > '${dir}/asked'; echo '{"method":"noise"}'; echo '{"id":2,"result":{"data":[{"hooks":[{"command":"x","enabled":true,"trustStatus":"trusted"}]}]}}'; read d`);
  assert.deepEqual(await askCodex(dir, shell), [{ command: "x", enabled: true, trustStatus: "trusted" }]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "asked"), "utf8")).params.cwds, [dir]);
  be("exit 127");
  await assert.rejects(askCodex(dir, shell), /isn't on this computer/);
  assert.equal(existsSync(join(process.env.CODEX_HOME!, "hooks.json")), false, "no test wrote Codex settings of its own");
});
