import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { openHome } from "../core/home.ts";
import { setupEngineerBot } from "../core/bots.ts";
import {
  connectBotClyde,
  createBridge,
  detectBotSlot,
  hasLocalClydeConfig,
  installBridge,
  normalizeMcpUrl,
  normalizeSlot,
  readClydeConfig,
  resolveSlotFromArgs,
} from "../core/mcp-bridge.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function readJsonLines(stream: PassThrough): any[] {
  const chunks: Buffer[] = [];
  let c: Buffer | null;
  while ((c = stream.read() as Buffer | null) !== null) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? raw.split("\n").map((l) => JSON.parse(l)) : [];
}

test("detectBotSlot derives deterministic orca-bot-<sha16> strictly inside ~/.orca/bots and ignores outside repos", () => {
  const dir = tempDir("clyde-slot-");
  try {
    const botsRoot = join(dir, "bots");
    const alphaDir = join(botsRoot, "alpha");
    const alphaSub = join(alphaDir, "nested/work");
    const fallbackDir = join(botsRoot, "no-id");
    const outsideRepo = join(dir, "repo");
    mkdirSync(alphaSub, { recursive: true });
    mkdirSync(fallbackDir, { recursive: true });
    mkdirSync(outsideRepo, { recursive: true });

    writeFileSync(join(alphaDir, "bot.json"), JSON.stringify({ id: "uuid-alpha-1", name: "Alpha" }));
    writeFileSync(join(fallbackDir, "bot.json"), JSON.stringify({ name: "NoId" }));
    writeFileSync(join(outsideRepo, "bot.json"), JSON.stringify({ id: "spoofed-outside", name: "Repo" }));

    const wantAlpha = `orca-bot-${sha("uuid-alpha-1").slice(0, 16)}`;
    assert.equal(detectBotSlot(alphaDir, botsRoot), wantAlpha);
    assert.equal(detectBotSlot(alphaSub, botsRoot), wantAlpha);
    assert.equal(detectBotSlot(fallbackDir, botsRoot), `orca-bot-${sha(realpathSync(fallbackDir)).slice(0, 16)}`);
    assert.equal(detectBotSlot(botsRoot, botsRoot), "", "bots root itself is not a bot folder");
    assert.equal(detectBotSlot(outsideRepo, botsRoot), "", "bot.json outside ~/.orca/bots must be ignored");
    assert.equal(normalizeSlot("  ORCA-BOT-abc123  "), "orca-bot-abc123");
    assert.equal(normalizeSlot("../bad slot!"), "");

    // CLI precedence: --slot > --bot-dir > ORCA_BOT_DIR > cwd
    assert.equal(resolveSlotFromArgs(["--slot", "orca-bot-explicit"], { ORCA_BOT_DIR: alphaDir }, outsideRepo, botsRoot), "orca-bot-explicit");
    assert.equal(resolveSlotFromArgs(["--bot-dir", alphaDir], {}, outsideRepo, botsRoot), wantAlpha);
    assert.equal(resolveSlotFromArgs([], { ORCA_BOT_DIR: alphaDir }, outsideRepo, botsRoot), wantAlpha);
    assert.equal(resolveSlotFromArgs([], {}, alphaSub, botsRoot), wantAlpha);
    assert.equal(resolveSlotFromArgs([], {}, outsideRepo, botsRoot), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeMcpUrl normalizes raw Supabase URL, avoids double /mcp, and rejects non-https remote URLs", () => {
  assert.equal(normalizeMcpUrl("https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory").href, "https://memory.heyclyde.me/mcp");
  assert.equal(normalizeMcpUrl("https://memory.heyclyde.me/mcp/").href, "https://memory.heyclyde.me/mcp");
  assert.equal(normalizeMcpUrl("http://127.0.0.1:8787").href, "http://127.0.0.1:8787/mcp");
  assert.throws(() => normalizeMcpUrl("http://example.com"), /https address/);
});

test("createBridge serializes pipelined initialize, handles HTTP 202, clears stale session on re-init, forwards X-Clyde-Slot, and drains EOF", async () => {
  const dir = tempDir("clyde-bridge-");
  const seen: { method: string; session: string | null; slot: string | null; auth: string | null }[] = [];
  let sessionCount = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({
        method: msg.method,
        session: (req.headers["mcp-session-id"] as string | undefined) ?? null,
        slot: (req.headers["x-clyde-slot"] as string | undefined) ?? null,
        auth: (req.headers.authorization as string | undefined) ?? null,
      });
      if (msg.method === "initialize") {
        // Delay initialize slightly so pipelined lines MUST wait for it.
        await new Promise((r) => setTimeout(r, 40));
        sessionCount++;
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `sess-${sessionCount}` });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }));
        return;
      }
      if (msg.method?.startsWith("notifications/")) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, echoedSession: req.headers["mcp-session-id"] ?? null } }));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };
  try {
    writeFileSync(join(dir, "url"), `http://127.0.0.1:${port}\n`);
    writeFileSync(join(dir, "token"), "secret-device-token-123\n");

    const input = new PassThrough();
    const output = new PassThrough();
    const { done } = createBridge({ input, output, slot: "orca-bot-1122334455667788", configDir: dir });

    // Pipeline initialize + notification (HTTP 202) + tools/list in one write!
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "claude-code" } } })}\n` +
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n` +
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    );
    // Give first batch time to complete before re-initializing (simulating reconnect).
    await new Promise((r) => setTimeout(r, 120));
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: { clientInfo: { name: "claude-code" } } })}\n` +
      `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "recall" } })}\n`,
    );
    input.end();
    await done;

    const replies = readJsonLines(output);
    // Exactly 4 replies (notification produced 0 stdout output!).
    assert.equal(replies.length, 4, JSON.stringify(replies));
    assert.deepEqual(replies.map((r) => r.id), [1, 2, 3, 4]);
    assert.equal(replies[1].result.echoedSession, "sess-1", "pipelined call waited for initialize's Mcp-Session-Id");
    assert.equal(replies[3].result.echoedSession, "sess-2", "re-initialize cleared stale session and minted sess-2");

    // Verify headers sent on every call.
    assert.equal(seen[0].session, null, "first initialize sends no session");
    assert.equal(seen[1].session, "sess-1", "notification carries sess-1");
    assert.equal(seen[2].session, "sess-1", "tools/list carries sess-1");
    assert.equal(seen[3].session, null, "second initialize cleared stale sess-1");
    assert.equal(seen[4].session, "sess-2", "post-reconnect call carries sess-2");
    for (const req of seen) {
      assert.equal(req.slot, "orca-bot-1122334455667788");
      assert.equal(req.auth, "Bearer secret-device-token-123");
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createBridge synthesizes JSON-RPC errors on missing token, invalid JSON, HTTP 500, and network failure without leaking tokens", async () => {
  const dir = tempDir("clyde-bridge-err-");
  try {
    // 1. Missing token file -> clean JSON-RPC -32603 error.
    assert.throws(() => readClydeConfig(dir), /isn't connected/);
    const in1 = new PassThrough();
    const out1 = new PassThrough();
    const b1 = createBridge({ input: in1, output: out1, configDir: dir });
    in1.write("not-json\n");
    in1.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "recall" } })}\n`);
    in1.end();
    await b1.done;
    const r1 = readJsonLines(out1);
    assert.equal(r1[0].error.code, -32700);
    assert.equal(r1[1].id, 9);
    assert.equal(r1[1].error.code, -32603);
    assert.match(r1[1].error.message, /isn't connected/);

    // 2. HTTP 500 & network failure never hang and never leak token.
    const secret = "tok-never-leak-xyz987";
    writeFileSync(join(dir, "url"), "https://memory.heyclyde.me\n");
    writeFileSync(join(dir, "token"), `${secret}\n`);
    const in2 = new PassThrough();
    const out2 = new PassThrough();
    let callIdx = 0;
    const b2 = createBridge({
      input: in2,
      output: out2,
      configDir: dir,
      fetchImpl: (async () => {
        callIdx++;
        if (callIdx === 1) return new Response("internal fail", { status: 500 });
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    in2.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" })}\n`);
    in2.write(`${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" })}\n`);
    in2.end();
    await b2.done;
    const r2 = readJsonLines(out2);
    assert.equal(r2.length, 2);
    for (const item of r2) {
      assert.equal(item.error.code, -32603);
      assert.ok(!JSON.stringify(item).includes(secret), "token must never appear in bridge error output");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installBridge and connectBotClyde wire a bot with pinned --slot, no --json duplication, no copied token, and idempotent re-run", async () => {
  const dir = tempDir("clyde-connect-");
  try {
    const home = openHome(join(dir, "clyde-home/orca"));
    const botsRoot = join(dir, "orca-bots");
    const botFolder = join(botsRoot, "99c Engineer"); // space in folder path!
    mkdirSync(botFolder, { recursive: true });
    writeFileSync(join(botFolder, "bot.json"), JSON.stringify({ id: "bot-uuid-99c", name: "99c Engineer", hostMcpServers: false }));
    const wantSlot = `orca-bot-${sha("bot-uuid-99c").slice(0, 16)}`;

    const calls: string[][] = [];
    let attached = false;
    const fakeOrca = async (args: string[]) => {
      calls.push(args);
      assert.ok(!args.includes("--json"), `orcaCli appends --json automatically; caller must not pass it: ${JSON.stringify(args)}`);
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return { ok: true as const, result: { hostMcpServers: false, servers: attached ? [{ name: "clyde", command: `${home.dir}/clyde-mcp --slot ${wantSlot}` }] : [] } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        attached = true;
        return { ok: true as const, result: { added: true } };
      }
      return { ok: false as const, sure: true, error: `unexpected call: ${args.join(" ")}` };
    };

    const first = await connectBotClyde(fakeOrca, home, "99c Engineer", "/fake/Orca", botsRoot);
    assert.equal(first.attached, true);
    assert.equal(first.alreadyConnected, false);
    assert.equal(first.slot, wantSlot);
    assert.equal(first.wrapper, join(home.dir, "clyde-mcp"));
    assert.equal(statSync(first.wrapper).mode & 0o777, 0o700);
    assert.ok(readFileSync(first.wrapper, "utf8").includes("mcp-bridge.ts"));
    assert.ok(readFileSync(join(home.app, "core/mcp-bridge.ts"), "utf8").includes("createBridge"), "installBridge copied core/mcp-bridge.ts into home.app");

    // Verify exact orca bot tools add invocation uses space-free --slot and never mutates bot folder secrets.
    assert.deepEqual(calls[1], ["bot", "tools", "add", `${first.wrapper} --slot ${wantSlot}`, "--name", "clyde", "--bot", "99c Engineer"]);
    assert.deepEqual(JSON.parse(readFileSync(join(botFolder, "bot.json"), "utf8")).hostMcpServers, false);

    // Re-running connectBotClyde is idempotent and does not call `bot tools add` a second time.
    const second = await connectBotClyde(fakeOrca, home, "99c Engineer", "/fake/Orca", botsRoot);
    assert.equal(second.attached, false);
    assert.equal(second.alreadyConnected, true);
    assert.equal(calls.length, 3);

    // installBridge alone also works cleanly.
    const w2 = installBridge(home, "/fake/Orca");
    assert.equal(w2, first.wrapper);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connectBotClyde quotes wrapper paths with spaces, inspects Orca 1.4 own schema, ignores inherited/needs-signin, and wires setupEngineerBot", async () => {
  const dir = tempDir("clyde-space-home-");
  const prevCfg = process.env.CLYDE_CONFIG_DIR;
  try {
    const spacedHomeDir = join(dir, "User With Space", "clyde-home", "orca");
    const home = openHome(spacedHomeDir);
    const botsRoot = join(dir, "orca-bots");
    const bgyyFolder = join(botsRoot, "bgyy-engineer");
    mkdirSync(bgyyFolder, { recursive: true });
    writeFileSync(join(bgyyFolder, "bot.json"), JSON.stringify({ id: "f3bb0a4c-test", name: "bgyy Engineer", agent: "codex" }));
    writeFileSync(join(bgyyFolder, "SOUL.md"), "");
    const wantSlot = `orca-bot-${sha("f3bb0a4c-test").slice(0, 16)}`;

    // Local Clyde config exists on this computer (no extra sign-in required for bots).
    const cfgDir = join(dir, "clyde-cfg");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "token"), "local-device-token\n");
    process.env.CLYDE_CONFIG_DIR = cfgDir;
    assert.equal(hasLocalClydeConfig(), true);

    // Simulate Orca 1.4 bot with ONLY host-inherited clyde (no bot-owned slotted bridge) + a needs-signin broken own entry.
    let addedCommand: string | null = null;
    const fakeOrca = async (args: string[]) => {
      if (args[0] === "bot" && args[1] === "list") {
        return { ok: true as const, result: { bots: [{ id: "f3bb0a4c-test", name: "bgyy Engineer", agent: "codex" }] } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return {
          ok: true as const,
          result: {
            agent: "codex",
            own: addedCommand
              ? [{ name: "clyde", detail: addedCommand, remote: false }]
              : [{ name: "clyde_broken", detail: "https://heyclyde.me/mcp", signIn: { state: "needs-signin" } }],
            inherited: [{ name: "clyde" }],
            hostMcpServers: false,
            problems: {},
          },
        };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        addedCommand = args[3];
        return { ok: true as const, result: { added: true } };
      }
      return { ok: false as const, sure: true, error: `unexpected: ${args.join(" ")}` };
    };

    // setupEngineerBot detects inherited-only/non-ready Clyde and automatically attaches slotted clyde-mcp with quoted path!
    const res = await setupEngineerBot({ orca: fakeOrca, home }, "bgyy Engineer", { repo: "gewenyu99/bgyy" }, botsRoot);
    assert.equal(res.clydeReady, true);
    assert.equal(res.clydeAccess.via, "own");
    assert.ok(addedCommand, "expected connectBotClyde to attach bridge");
    assert.equal(addedCommand, `"${join(home.dir, "clyde-mcp")}" --slot ${wantSlot}`);

    // Re-running connectBotClyde now sees the active own clyde-mcp --slot entry and is a no-op!
    const again = await connectBotClyde(fakeOrca, home, "bgyy Engineer", "/fake/Orca", botsRoot);
    assert.equal(again.attached, false);
    assert.equal(again.alreadyConnected, true);
  } finally {
    if (prevCfg === undefined) delete process.env.CLYDE_CONFIG_DIR;
    else process.env.CLYDE_CONFIG_DIR = prevCfg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createBridge serializes overlapping initialize calls so an earlier slow initialize cannot clobber a newer session", async () => {
  const dir = tempDir("clyde-init-race-");
  try {
    writeFileSync(join(dir, "url"), "https://memory.heyclyde.me\n");
    writeFileSync(join(dir, "token"), "tok-race\n");
    let initNum = 0;
    const seenSessions: (string | null)[] = [];
    const input = new PassThrough();
    const output = new PassThrough();
    const { done } = createBridge({
      input,
      output,
      configDir: dir,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const headers = init?.headers as Record<string, string>;
        if (body.method === "initialize") {
          const n = ++initNum;
          if (n === 1) await new Promise((r) => setTimeout(r, 60));
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: n } }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": `sess-${n}` },
          });
        }
        seenSessions.push(headers["mcp-session-id"] ?? null);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n` +
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize" })}\n` +
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`,
    );
    input.end();
    await done;
    assert.deepEqual(seenSessions, ["sess-2"], "tools/list must use the newest initialize session");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
