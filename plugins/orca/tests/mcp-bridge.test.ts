import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { openHome } from "../core/home.ts";
import { setup as setupClydeBot } from "../core/bot.ts";
import { checkClydeAccess, setupEngineerBot } from "../core/bots.ts";
import { judge } from "../guard/rules.ts";
import {
  activeClydeTool,
  clydeToolCandidates,
  connectBotClyde,
  createBridge,
  detectBotSlot,
  hasInheritedClydeTool,
  hasLocalClydeConfig,
  installBridge,
  normalizeMcpUrl,
  normalizeSlot,
  readClydeConfig,
  resolveSlotFromArgs,
  withAccessCard,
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
    // The first batch must arrive before re-initializing (simulating reconnect), however busy the computer is.
    const deadline = Date.now() + 5_000;
    while (seen.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    if (seen.length < 3) throw new Error(`only ${seen.length} of the first 3 calls arrived in 5 seconds`);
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
    const studioFolder = join(botsRoot, "studio-engineer");
    mkdirSync(studioFolder, { recursive: true });
    writeFileSync(join(studioFolder, "bot.json"), JSON.stringify({ id: "f3bb0a4c-test", name: "studio Engineer", agent: "codex" }));
    writeFileSync(join(studioFolder, "SOUL.md"), "");
    const wantSlot = `orca-bot-${sha("f3bb0a4c-test").slice(0, 16)}`;

    // Local Clyde config exists on this computer (no extra sign-in required for bots).
    const cfgDir = join(dir, "clyde-cfg");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "token"), "local-device-token\n");
    process.env.CLYDE_CONFIG_DIR = cfgDir;
    assert.equal(hasLocalClydeConfig(), true);

    // Simulate real Orca 1.4 Codex bot: host already inherits `clyde` (so Orca REJECTS `--name clyde`!).
    let addedCommand: string | null = null;
    let addedName: string | null = null;
    const fakeOrca = async (args: string[]) => {
      if (args[0] === "bot" && args[1] === "list") {
        return { ok: true as const, result: { bots: [{ id: "f3bb0a4c-test", name: "studio Engineer", agent: "codex" }] } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return {
          ok: true as const,
          result: {
            agent: "codex",
            own: addedCommand
              ? [{ name: addedName ?? "orca_clyde", detail: addedCommand, remote: false }]
              : [{ name: "clyde_broken", detail: "https://heyclyde.me/mcp", signIn: { state: "needs-signin" } }],
            inherited: [{ name: "node_repl" }, { name: "clyde" }],
            hostMcpServers: false,
            problems: {},
          },
        };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        const nameIdx = args.indexOf("--name");
        const requestedName = nameIdx >= 0 ? args[nameIdx + 1] : "";
        if (requestedName.toLowerCase() === "clyde") {
          return {
            ok: false as const,
            sure: true,
            error: "Your Codex already has a tool named clyde, which this bot gets too. Pick another name with --name.",
          };
        }
        addedCommand = args[3];
        addedName = requestedName;
        return { ok: true as const, result: { added: true } };
      }
      return { ok: false as const, sure: true, error: `unexpected: ${args.join(" ")}` };
    };

    // setupEngineerBot detects inherited-only/non-ready Clyde and automatically attaches slotted clyde-mcp as `orca_clyde`!
    const res = await setupEngineerBot({ orca: fakeOrca, home }, "studio Engineer", { repo: "example-owner/studio-app" }, botsRoot);
    assert.equal(res.clydeReady, true);
    assert.equal(res.clydeAccess.via, "own");
    assert.equal(addedName, "orca_clyde", "must pick orca_clyde when host inherits clyde");
    assert.ok(addedCommand, "expected connectBotClyde to attach bridge");
    assert.equal(addedCommand, `"${join(home.dir, "clyde-mcp")}" --slot ${wantSlot}`);
    assert.match(res.text, /orca_clyde/, "setup summary must name orca_clyde when inherited clyde is also present");
    assert.match(readFileSync(join(studioFolder, "SOUL.md"), "utf8"), /orca_clyde/, "generated SOUL.md must instruct bot to use orca_clyde over inherited host clyde");

    // Re-running connectBotClyde now sees the active own clyde-mcp --slot entry under orca_clyde and is a no-op!
    const again = await connectBotClyde(fakeOrca, home, "studio Engineer", "/fake/Orca", botsRoot);
    assert.equal(again.attached, false);
    assert.equal(again.alreadyConnected, true);

    // When Orca refuses `bot tools add`, setupEngineerBot must surface the error instead of silently reporting ready (inherited)!
    const failBotDir = join(botsRoot, "work-engineer");
    mkdirSync(failBotDir, { recursive: true });
    writeFileSync(join(failBotDir, "bot.json"), JSON.stringify({ id: "a289f9f9-test", name: "Work Engineer", agent: "codex" }));
    const failingOrca = async (args: string[]) => {
      if (args[0] === "bot" && args[1] === "list") {
        return { ok: true as const, result: { bots: [{ id: "a289f9f9-test", name: "Work Engineer", agent: "codex" }] } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return { ok: true as const, result: { agent: "codex", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        return { ok: false as const, sure: true, error: "Orca tools storage read-only" };
      }
      return { ok: false as const, sure: true, error: `unexpected: ${args.join(" ")}` };
    };
    const failRes = await setupEngineerBot({ orca: failingOrca, home }, "Work Engineer", { repo: "example-owner/work-app" }, botsRoot);
    assert.equal(failRes.clydeReady, false, "clydeReady must be false when dedicated slot bridge failed");
    assert.match(failRes.connectError ?? "", /read-only/i);
    assert.match(failRes.text, /dedicated slot bridge failed:.*read-only/i, "must surface bridge attach failure instead of silently claiming ready");
    assert.doesNotMatch(failRes.text, /Clyde connection: ready \(inherited\)/);

    // Broken / needs-signin inherited tool + connectError must report NOT READY (not "shared inherited tool only")!
    const brokenInheritedOrca = async (args: string[]) => {
      if (args[0] === "bot" && args[1] === "list") {
        return { ok: true as const, result: { bots: [{ id: "a289f9f9-test", name: "Work Engineer", agent: "codex" }] } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return { ok: true as const, result: { agent: "codex", own: [], inherited: [{ name: "clyde", signIn: { state: "signed-out" } }], hostMcpServers: false, problems: {} } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        return { ok: false as const, sure: true, error: "Orca tools storage read-only" };
      }
      return { ok: false as const, sure: true, error: `unexpected: ${args.join(" ")}` };
    };
    const brokenInheritedRes = await setupEngineerBot({ orca: brokenInheritedOrca, home }, "Work Engineer", { repo: "example-owner/work-app" }, botsRoot);
    assert.equal(brokenInheritedRes.clydeReady, false);
    assert.match(brokenInheritedRes.text, /Clyde connection: NOT READY/);
    assert.doesNotMatch(brokenInheritedRes.text, /shared inherited tool only/);

    // Own needs-signin tool with NO inherited tool must still auto-wire slotted bridge!
    const agyBotDir = join(botsRoot, "agy-bot");
    mkdirSync(agyBotDir, { recursive: true });
    writeFileSync(join(agyBotDir, "bot.json"), JSON.stringify({ id: "agy-own-broken-id", name: "Agy Bot", agent: "antigravity" }));
    let agyAddedName = "";
    let agyAddedCmd = "";
    const agyOrca = async (args: string[]) => {
      if (args[0] === "bot" && args[1] === "list") {
        return { ok: true as const, result: { bots: [{ id: "agy-own-broken-id", name: "Agy Bot", agent: "antigravity" }] } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return {
          ok: true as const,
          result: {
            agent: "antigravity",
            own: [
              { name: "orca_clyde", detail: "https://heyclyde.me/mcp", signIn: { state: "needs-signin" } },
              ...(agyAddedCmd ? [{ name: agyAddedName, detail: agyAddedCmd }] : []),
            ],
            inherited: [{ name: "clyde" }],
            hostMcpServers: false,
            problems: {},
          },
        };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        agyAddedCmd = args[3];
        agyAddedName = args[args.indexOf("--name") + 1];
        return { ok: true as const, result: { added: true } };
      }
      return { ok: false as const, sure: true, error: `unexpected: ${args.join(" ")}` };
    };
    const agyRes = await setupEngineerBot({ orca: agyOrca, home }, "Agy Bot", { repo: "gewenyu99/heyclyde" }, botsRoot);
    assert.equal(agyRes.clydeReady, true);
    assert.equal(agyRes.clydeAccess.via, "own");
    assert.equal(agyAddedName, "memory", "both clyde (inherited list) and orca_clyde (broken own) are taken, so picks memory");
    assert.doesNotMatch(agyRes.text, /rather than inherited host clyde/, "Antigravity with hostMcpServers:false does not inherit host clyde");

    // If bot tools add succeeds but re-read still returns via:inherited, never print "own tool clyde ... rather than inherited host clyde"!
    const staleRereadOrca = async (args: string[]) => {
      if (args[0] === "bot" && args[1] === "list") {
        return { ok: true as const, result: { bots: [{ id: "a289f9f9-test", name: "Work Engineer", agent: "codex" }] } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return { ok: true as const, result: { agent: "codex", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        return { ok: true as const, result: { added: true } };
      }
      return { ok: false as const, sure: true, error: `unexpected: ${args.join(" ")}` };
    };
    const staleRes = await setupEngineerBot({ orca: staleRereadOrca, home }, "Work Engineer", { repo: "example-owner/work-app" }, botsRoot);
    assert.doesNotMatch(staleRes.text, /own tool clyde/i);
    assert.equal(staleRes.clydeTool, undefined);
    assert.equal(staleRes.clydeSlot, undefined);
  } finally {
    if (prevCfg === undefined) delete process.env.CLYDE_CONFIG_DIR;
    else process.env.CLYDE_CONFIG_DIR = prevCfg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connectBotClyde retries with orca_clyde if Orca reports a name collision on clyde even without inherited list", async () => {
  const dir = tempDir("clyde-retry-name-");
  try {
    const botsRoot = join(dir, ".orca", "bots");
    const botDir = join(botsRoot, "coach");
    mkdirSync(botDir, { recursive: true });
    writeFileSync(join(botDir, "bot.json"), JSON.stringify({ id: "coach-retry-id", name: "Interview Coach", agent: "codex" }));
    const home = openHome(join(dir, "clyde-home"));
    const triedNames: string[] = [];
    const fakeOrca = async (args: string[]) => {
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return { ok: true as const, result: { agent: "codex", own: [], inherited: [], hostMcpServers: false, problems: {} } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        const idx = args.indexOf("--name");
        const n = idx >= 0 ? args[idx + 1] : "";
        triedNames.push(n);
        if (n === "clyde") {
          return { ok: false as const, sure: true, error: "Your Codex already has a tool named clyde, which this bot gets too. Pick another name with --name." };
        }
        return { ok: true as const, result: { added: true } };
      }
      return { ok: false as const, sure: true, error: `unexpected: ${args.join(" ")}` };
    };
    const res = await connectBotClyde(fakeOrca, home, "Interview Coach", "/fake/Orca", botsRoot);
    assert.equal(res.attached, true);
    assert.equal(res.toolName, "orca_clyde");
    assert.equal(res.hasInheritedClyde, true, "inherited collision message must set hasInheritedClyde so caller prints tool guidance");
    assert.deepEqual(triedNames, ["clyde", "orca_clyde"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every fallback candidate matches guard/rules.ts, bots.ts, and hook regexes; activeClydeTool handles edge cases; bot.ts setup installs bridge from scratch", async () => {
  const mainHookRegex = /(?:^|[_:.])(?:memory|clyde|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[_:.]+register_agent$/i;
  const foldedHookRegex = /^(?:mcp[_:.]+)?(?:(?:claude_ai_|orca[_-])?(?:clyde(?:[_-][0-9a-f]{4,16})?|memory)|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[_:.]+register_agent$/i;
  const guardCtx = { cwd: "/w", workspace: "/w", desk: "/home/me/.clyde/orca", read: () => null, bot: true };

  const all = clydeToolCandidates({ own: [], inherited: [] }, "orca-bot-79aa552b78d04dfc");
  assert.deepEqual(all, ["clyde", "orca_clyde", "memory", "orca_clyde_78d04dfc"]);
  for (const candidate of all) {
    assert.match(`mcp__${candidate}__register_agent`, foldedHookRegex, `candidate ${candidate} must satisfy #129 folded hook.js is_clyde_tool`);
    if (["clyde", "orca_clyde", "memory"].includes(candidate)) {
      assert.match(`mcp__${candidate}__register_agent`, mainHookRegex, `primary candidate ${candidate} must satisfy live main hook.js is_clyde_tool`);
    }
    for (const tool of ["register_agent", "remember", "post_quest", "ack_messages"]) {
      assert.equal(judge(`mcp__${candidate}__${tool}`, {}, guardCtx), null, `guard must allow mcp__${candidate}__${tool}`);
    }
    const access = checkClydeAccess(
      { ok: true, result: { agent: "codex", own: [{ name: candidate, detail: "/tmp/clyde-mcp --slot orca-bot-79aa552b78d04dfc" }], inherited: [], hostMcpServers: false, problems: {} } },
      "Test Bot",
      "codex",
    );
    assert.equal(access.state, "ready", `candidate ${candidate} must satisfy bots.ts checkClydeAccess`);
  }
  // Guard must still reject spoofed Clyde-like MCP server names!
  assert.ok(judge("mcp__evil_clyde__send", {}, guardCtx) !== null);
  assert.ok(judge("mcp__evil__clyde__send", {}, guardCtx) !== null);
  assert.ok(judge("mcp__orca_clyde_evil__send", {}, guardCtx) !== null);

  // Exhausting all 4 base candidates generates a fresh untaken hex-suffixed name that still passes all 3 checks.
  const exhausted = clydeToolCandidates(
    { own: all.map((name) => ({ name })), inherited: [] },
    "orca-bot-79aa552b78d04dfc",
  );
  assert.equal(exhausted.length, 1);
  assert.ok(!all.includes(exhausted[0]), "exhausted fallback must never repeat a taken name");
  assert.match(`mcp__${exhausted[0]}__register_agent`, foldedHookRegex);
  assert.equal(judge(`mcp__${exhausted[0]}__register_agent`, {}, guardCtx), null);

  // activeClydeTool edge cases: problems[id], slot prefix boundary, --slot=, command+detail without args, unrecognized name.
  assert.equal(activeClydeTool({ own: [{ id: "srv-1", name: "orca_clyde", detail: "/x/clyde-mcp --slot orca-bot-abc" }], problems: { "srv-1": "crashed" } }, "orca-bot-abc"), null);
  assert.equal(activeClydeTool({ own: [{ name: "orca_clyde", detail: "/x/clyde-mcp --slot orca-bot-abcdef" }] }, "orca-bot-abc"), null, "slot prefix must not falsely match");
  assert.equal(activeClydeTool({ own: [{ name: "orca_clyde", detail: "/x/clyde-mcp --slot=orca-bot-abc" }] }, "orca-bot-abc")?.name, "orca_clyde");
  assert.equal(activeClydeTool({ own: [{ name: "orca_clyde", command: "/x/clyde-mcp", detail: "/x/clyde-mcp --slot orca-bot-abc" }] }, "orca-bot-abc")?.name, "orca_clyde");
  assert.equal(activeClydeTool({ own: [{ name: "notes_bridge", detail: "/x/clyde-mcp --slot orca-bot-abc" }] }, "orca-bot-abc"), null, "unrecognized tool name must not count as active");
  assert.equal(hasInheritedClydeTool({ agent: "antigravity", inherited: [{ name: "clyde" }], hostMcpServers: false }), false);
  assert.equal(hasInheritedClydeTool({ agent: "codex", inherited: [{ name: "clyde", enabled: false }], hostMcpServers: false }), false);
  assert.equal(hasInheritedClydeTool({ agent: "codex", inherited: [{ name: "clyde" }], hostMcpServers: false }), true);

  // Verify bot.ts setup() copies mcp-bridge.ts into a fresh home.app (NO pre-called installBridge!) and wires Clyde bot with orca_clyde.
  const dir = tempDir("clyde-coord-setup-");
  const prevCfg = process.env.CLYDE_CONFIG_DIR;
  try {
    const botsRoot = join(dir, ".orca", "bots");
    const clydeDir = join(botsRoot, "clyde");
    mkdirSync(clydeDir, { recursive: true });
    writeFileSync(join(clydeDir, "bot.json"), JSON.stringify({ id: "clyde-coord-uuid", name: "Clyde", agent: "claude" }));
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "token"), "tok-coord\n");
    process.env.CLYDE_CONFIG_DIR = cfgDir;
    const home = openHome(join(dir, "clyde-home"));
    // Deliberately copy only bot/SOUL.md and guard scripts, NOT core/mcp-bridge.ts, simulating an older home.app before #129.
    const { installScripts } = await import("../core/home.ts");
    const { dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    installScripts(join(dirname(fileURLToPath(import.meta.url)), ".."), home.app);
    rmSync(join(home.app, "core/mcp-bridge.ts"));
    let wiredName = "";
    let wiredCmd = "";
    const fakeOrca = async (args: string[]) => {
      if (args[0] === "bot" && args[1] === "set") return { ok: true as const, result: {} };
      if (args[0] === "automations" && args[1] === "list") return { ok: true as const, result: { automations: [] } };
      if (args[0] === "automations" && args[1] === "create") return { ok: true as const, result: { automation: { id: "a1" } } };
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
        return { ok: true as const, result: { agent: "claude", own: [], inherited: [{ name: "clyde" }], hostMcpServers: false, problems: {} } };
      }
      if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
        wiredCmd = args[3];
        wiredName = args[args.indexOf("--name") + 1];
        return { ok: true as const, result: { added: true } };
      }
      return { ok: true as const, result: {} };
    };
    const msg = await setupClydeBot({ orca: fakeOrca, home }, "Clyde", botsRoot, process.execPath);
    assert.equal(wiredName, "orca_clyde");
    assert.match(wiredCmd, /clyde-mcp --slot orca-bot-/);
    assert.match(msg, /Connected its own Clyde tool orca_clyde/);
    assert.match(readFileSync(join(clydeDir, "SOUL.md"), "utf8"), /orca_clyde/);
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

/** A bridge between a stand-in chat app and a stand-in Clyde whose access_group reply carries a question. */
async function asking(opts: { capabilities?: object; answerMs?: number; refuse?: boolean } = {}) {
  const dir = tempDir("clyde-ask-"), seen: { method: string; params: any; asks: string | undefined }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c)).on("end", () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")), asks = req.headers["x-clyde-asks"] as string | undefined;
      seen.push({ method: msg.method, params: msg.params, asks });
      const say = (result: unknown, status = 200) => (res.writeHead(status, { "content-type": "application/json", "mcp-session-id": "s1" }), res.end(JSON.stringify(status === 200 ? { jsonrpc: "2.0", id: msg.id, result } : { jsonrpc: "2.0", id: msg.id, error: { code: -32003, message: "Answering in the chat is off." } })));
      if (msg.id === undefined) return (res.writeHead(202), res.end());
      if (msg.method === "clyde/answer") return opts.refuse ? say(null, 403) : say({ content: msg.params.decision === "yes" ? [{ type: "text", text: "Opened." }, { type: "text", text: "The ferry leaves at seven." }] : [{ type: "text", text: "The person said no." }] });
      if (msg.params?.name === "access_group") return say({ content: [{ type: "text", text: "Asked the person." }], _meta: { "clyde/ask": { id: "r-1", version: 1, message: 'Coach asked to read "Timetable".' } } });
      say(msg.method === "tools/call" ? { content: [{ type: "text", text: "quick" }] } : { protocolVersion: "2025-06-18" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  writeFileSync(join(dir, "url"), `http://127.0.0.1:${(server.address() as any).port}`), writeFileSync(join(dir, "token"), "t");
  const input = new PassThrough(), output = new PassThrough(), lines: any[] = [];
  const { done } = createBridge({ input, output, configDir: dir, answerMs: opts.answerMs });
  const write = (msg: object) => void input.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  /** Waits for a line that fits, and fails rather than hang when the bridge is stuck. */
  const line = async (fits: (l: any) => boolean) => {
    for (const until = Date.now() + 3_000; Date.now() < until; await new Promise((r) => setTimeout(r, 5))) {
      lines.push(...readJsonLines(output));
      const at = lines.findIndex(fits);
      if (at >= 0) return lines.splice(at, 1)[0];
    }
    throw new Error(`no such line came: ${JSON.stringify(lines)}`);
  };
  write({ id: 1, method: "initialize", params: { capabilities: opts.capabilities ?? { elicitation: {} } } });
  await line((l) => l.id === 1);
  const ask = () => write({ id: 2, method: "tools/call", params: { name: "access_group", arguments: { action: "request_access" } } });
  const close = async () => {
    input.end();
    await done;
    server.close(), server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  };
  return { seen, lines, write, line, ask, close, texts: (l: any) => l.result.content.map((c: any) => c.text) };
}
const question = (l: any) => l.method === "elicitation/create";
const answers = (seen: { method: string; params: any }[]) => seen.filter((s) => s.method === "clyde/answer").map((s) => s.params);

test("a question goes to the person while the tool call waits, and a yes answers that call with the note", async () => {
  const b = await asking();
  b.ask();
  const q = await b.line(question);
  assert.deepEqual(q.params, { message: 'Coach asked to read "Timetable".', requestedSchema: { type: "object", properties: { answer: { type: "string", title: "Allow this computer to read this note?", enum: ["Yes", "No"] } }, required: ["answer"] } });
  assert.ok(!JSON.stringify(q.params).includes("default"), "neither is picked beforehand");
  // The app is still being read: other calls come and go before the person answers.
  b.write({ id: 3, method: "tools/call", params: { name: "recall", arguments: {} } });
  assert.deepEqual(b.texts(await b.line((l) => l.id === 3)), ["quick"]);
  assert.equal(b.lines.some((l) => l.id === 2), false, "the call that asked hasn't been answered yet");
  b.write({ id: q.id, result: { action: "accept", content: { answer: "Yes" } } });
  const r = await b.line((l) => l.id === 2);
  assert.deepEqual(b.texts(r), ["Opened.", "The ferry leaves at seven."]);
  assert.deepEqual(answers(b.seen), [{ id: "r-1", expected_version: 1, decision: "yes" }]);
  assert.ok(!b.seen.some((s) => s.method === undefined), "the app's answer itself isn't sent on");
  b.write({ id: q.id, result: { action: "accept", content: { answer: "Yes" } } });
  b.write({ id: 4, method: "ping" });
  await b.line((l) => l.id === 4);
  assert.equal(answers(b.seen).length, 1, "a second yes to the same question is nobody's");
  await b.close();
});

test("only a chosen No is a no: an app that declines, accepts an empty form or fails by itself leaves the request waiting", async () => {
  const no = await asking();
  no.ask();
  no.write({ id: (await no.line(question)).id, result: { action: "accept", content: { answer: "No" } } });
  assert.deepEqual(no.texts(await no.line((l) => l.id === 2)), ["The person said no."]);
  assert.equal(answers(no.seen)[0].decision, "no");
  await no.close();
  for (const reply of [{ result: { action: "decline" } }, { result: { action: "decline", content: { answer: "No" } } }, { result: { action: "accept" } }, { result: { action: "accept", content: {} } }, { result: { action: "accept", content: null } },
    { result: { action: "accept", content: { answer: "yes" } } }, { result: { action: "accept", content: { answer: true } } }, { result: { action: "accept", content: { answer: ["Yes"] } } }, { result: { action: "cancel", content: { answer: "Yes" } } }, { result: { action: "cancel" } }, { error: { code: -32601, message: "Method not found" } }, { result: {} }, { result: { action: "ACCEPT" } }, { result: { action: true } }, null]) {
    const b = await asking({ answerMs: reply ? undefined : 60 });
    b.ask();
    const { id } = await b.line(question);
    if (reply) b.write({ id, ...reply });
    const r = await b.line((l) => l.id === 2);
    assert.deepEqual(b.texts(r), ["Asked the person.", "The person didn't answer here. The request still waits on the Approvals tab."], JSON.stringify(reply));
    assert.deepEqual(answers(b.seen), []);
    assert.equal(r.result._meta, undefined);
    if (!reply) assert.equal((await b.line((l) => l.method === "notifications/cancelled")).params.requestId, id);
    await b.close();
  }
});

test("an app that can't ask is never asked, and never sees the question", async () => {
  for (const capabilities of [{}, { elicitation: { url: {} } }, { elicitation: true }]) {
    const b = await asking({ capabilities });
    b.ask();
    const r = await b.line((l) => l.id === 2);
    assert.deepEqual(r.result, { content: [{ type: "text", text: "Asked the person." }] });
    assert.ok(b.seen.every((s) => s.asks === undefined));
    assert.ok(!b.lines.some(question));
    await b.close();
  }
  const can = await asking({ capabilities: { elicitation: { form: {}, url: {} } } });
  can.ask();
  can.write({ id: (await can.line(question)).id, result: { action: "decline" } });
  await can.line((l) => l.id === 2);
  assert.equal(can.seen.find((s) => s.method === "tools/call")!.asks, "1");
  await can.close();
});

test("a question ends with the call it belongs to, with a new session, and with the app", async () => {
  const b = await asking();
  b.ask();
  const q = await b.line(question);
  b.write({ method: "notifications/cancelled", params: { requestId: 2 } });
  await b.line((l) => l.id === 2);
  b.write({ id: q.id, result: { action: "accept", content: { answer: "Yes" } } });
  b.ask();
  await b.line(question);
  b.write({ id: 9, method: "initialize", params: { capabilities: { elicitation: {} } } });
  await b.line((l) => l.id === 9);
  b.ask();
  await b.line(question);
  await b.close();
  assert.deepEqual(answers(b.seen), []);
});

test("the tool list names Clyde's own card for access, so a chat app that shows cards draws what a yes opened", () => {
  const list = { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "recall" }, { name: "access_group", description: "x" }], nextCursor: "n" } }, card = { ui: { resourceUri: "ui://clyde/access.html", visibility: ["model", "app"] }, "ui/resourceUri": "ui://clyde/access.html" };
  assert.deepEqual(withAccessCard(list), { ...list, result: { tools: [{ name: "recall" }, { name: "access_group", description: "x", _meta: card }], nextCursor: "n" } });
  const named = { result: { tools: [{ name: "access_group", _meta: { ui: { resourceUri: "ui://clyde/other.html" } } }] } };
  assert.deepEqual(withAccessCard(named), named, "one the server names itself stays");
  for (const other of [null, { error: {} }, { result: {} }]) assert.deepEqual(withAccessCard(other), other);
});

test("a yes Clyde doesn't take is said as it is", async () => {
  const b = await asking({ refuse: true });
  b.ask();
  b.write({ id: (await b.line(question)).id, result: { action: "accept", content: { answer: "Yes" } } });
  assert.deepEqual(b.texts(await b.line((l) => l.id === 2)), ["Asked the person.", "The answer couldn't be saved: Answering in the chat is off."]);
  await b.close();
});
