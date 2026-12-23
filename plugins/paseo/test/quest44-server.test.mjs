import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import contribute from "../index.server.ts";
import { agentCall, inferContext } from "../server/connection.ts";
import { projectSlug, residents } from "../server/residents.ts";

function makeEnv(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "clyde-q44-")));
  const prev = { ...process.env };
  Object.assign(process.env, { CLYDE_HOME: dir, CLYDE_CONFIG_DIR: dir, PASEO_HOME: dir });
  t.after(() => {
    for (const key of ["CLYDE_HOME", "CLYDE_CONFIG_DIR", "PASEO_HOME", "PATH"]) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("connection gives friendly error without config, falls back without server-id, and keys sessions by provider & context", async (t) => {
  const dir = makeEnv(t);
  await assert.rejects(
    agentCall({ id: "a-missing", project: "owner/repo", role: "Dev", provider: "codex" }, "check_messages", {}),
    /Clyde isn't connected on this machine/,
  );

  const registerCalls = [];
  let sessionSeq = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader("content-type", "application/json");
    if (body.method === "initialize") {
      res.setHeader("mcp-session-id", "sess-" + ++sessionSeq);
      return res.end(JSON.stringify({ result: {} }));
    }
    if (body.params?.name === "register_agent") {
      registerCalls.push(body.params.arguments);
    }
    res.end(JSON.stringify({ result: { content: [{ text: "ok" }] } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));

  const port = server.address().port;
  writeFileSync(join(dir, "url"), `http://127.0.0.1:${port}`);
  writeFileSync(join(dir, "token"), "tok-q44");
  // Intentionally omit PASEO_HOME/server-id.
  await agentCall({ id: "agent-switch", project: "owner/repo", role: "Dev", provider: "claude", context: "work" }, "check_messages", {});
  await agentCall({ id: "agent-switch", project: "owner/repo", role: "Dev", provider: "codex", context: "personal" }, "check_messages", {});
  assert.equal(registerCalls.length, 2);
  assert.deepEqual([registerCalls[0].harness, registerCalls[0].context], ["claude", "work"]);
  assert.deepEqual([registerCalls[1].harness, registerCalls[1].context], ["codex", "personal"]);
});

test("residents skip rules on background/child agents, filter turn.after by turnId, and infer slugs/contexts", async (t) => {
  const dir = makeEnv(t);
  assert.equal(projectSlug("/tmp/---"), "local");
  assert.equal(inferContext({ role: "Home pantry planner" }), "home");
  assert.equal(inferContext({ role: "Personal journal" }), "personal");
  assert.equal(inferContext({ areas: ["music", "guitar"] }), "hobby");
  assert.equal(inferContext({ role: "Backend engineer" }), "work");

  const feedbackSent = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader("content-type", "application/json");
    if (req.url === "/mcp") {
      if (body.method === "initialize") {
        res.setHeader("mcp-session-id", "s1");
        return res.end(JSON.stringify({ result: {} }));
      }
      if (body.params?.name === "feedback") feedbackSent.push(body.params.arguments);
      return res.end(JSON.stringify({ result: { content: [{ text: "Logged." }] } }));
    }
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;
  writeFileSync(join(dir, "url"), `http://127.0.0.1:${port}`);
  writeFileSync(join(dir, "token"), "tok");
  writeFileSync(join(dir, "server-id"), "srv");

  const hooks = new Map();
  const rpc = new Map();
  const timelineAppends = [];
  const plugin = residents({
    handle: (c, fn) => rpc.set(c.name, fn),
    addHook: (name, fn) => hooks.set(name, fn),
  });
  t.after(() => plugin.close());

  // 1. agent.create.before skips rules on background / child / labeled helpers.
  for (const cfg of [
    { internal: true, systemPrompt: "sys" },
    { background: true, systemPrompt: "sys" },
    { parentAgentId: "parent-1", systemPrompt: "sys" },
    { labels: { "paseo.parent-agent-id": "parent-1" }, systemPrompt: "sys" },
  ]) {
    const out = await hooks.get("agent.create.before")({ request: { config: cfg, metadata: {} } });
    assert.equal(out.config.systemPrompt, "sys", `must not inject rules into ${JSON.stringify(cfg)}`);
    assert.equal(out.metadata["clyde.internal"], true);
  }
  const mainOut = await hooks.get("agent.create.before")({ request: { config: { systemPrompt: "sys" }, metadata: {} } });
  assert.match(mainOut.config.systemPrompt, /clyde_recall/);
  assert.match(mainOut.config.systemPrompt, /Respect explicit stage choices\.$/, "clyde-hook.sh strips the rules by this ending");

  // 2. agent.turn.after ignores null turnId and only reads entries matching turnId.
  const chatAgent = {
    id: "chat-turn",
    cwd: dir,
    title: "Chat",
    provider: "codex",
    status: "idle",
    workspaceId: "w1",
  };
  await hooks.get("agent.open.before")({
    request: { agentId: chatAgent.id, cwd: dir, provider: "codex", purpose: "interactive", tools: [], env: {}, background: false, labels: {}, metadata: {} },
  }, {
    paseo: {
      agents: {
        ref: () => ({
          timeline: {
            append: async (x) => timelineAppends.push(x),
            refetch: async () => ({
              entries: [
                { turnId: "t-old", item: { type: "tool_call", status: "completed", name: "mcp__clyde__feedback", detail: { retrieval_id: "r-old", entries: [{ entry_id: "e1", verdict: "used" }] } } },
                { turnId: "t-cur", item: { type: "tool_call", status: "completed", name: "mcp__clyde__feedback", detail: { retrieval_id: "r-cur", entries: [{ entry_id: "e2", verdict: "used" }] } } },
              ],
            }),
          },
        }),
      },
    },
  });
  await hooks.get("agent.turn.after")({ agent: chatAgent, turnId: null }, { paseo: { agents: { ref: () => ({ timeline: { append: async () => {} } }) } } });
  assert.equal(feedbackSent.length, 0);
  await hooks.get("agent.turn.after")({ agent: chatAgent, turnId: "t-cur" }, {
    paseo: {
      agents: {
        ref: () => ({
          timeline: {
            append: async (x) => timelineAppends.push(x),
            refetch: async () => ({
              entries: [
                { turnId: "t-old", item: { type: "tool_call", status: "completed", name: "mcp__clyde__feedback", detail: { type: "unknown", input: { retrieval_id: "r-old", entries: [{ entry_id: "e1", verdict: "used" }] }, output: "Logged." } } },
                { turnId: "t-cur", item: { type: "tool_call", status: "completed", name: "mcp__clyde__feedback", detail: { type: "unknown", input: { retrieval_id: "r-cur", entries: [{ entry_id: "e2", verdict: "used" }] }, output: "Logged." } } },
              ],
            }),
          },
        }),
      },
    },
  });
  assert.equal(timelineAppends.some((x) => x.id === "recall-r-old"), false);
  const recallUsed = JSON.parse(readFileSync(join(dir, "recall-used.json"), "utf8"));
  const usedValues = Object.values(recallUsed).flat();
  assert.ok(usedValues.includes("e2"), "turn t-cur note usage recorded in recall-used.json");
  assert.ok(!usedValues.includes("e1"), "earlier turn t-old usage must not be recorded");
});

test("the projects RPC paginates agents and returns per-project chats", async (t) => {
  const dir = makeEnv(t);
  const rpc = new Map();
  const teardown = contribute({
    handle: (c, fn) => rpc.set(c.name, fn),
    addHook: () => {},
  });
  t.after(() => teardown());

  const page1 = [
    { agent: { id: "chat-1", title: "First chat", provider: "codex", workspaceId: "ws-1", cwd: dir, updatedAt: "2026-11-18T01:00:00Z", labels: {}, metadata: {} } },
    { agent: { id: "helper", title: "worker", background: true, provider: "codex", workspaceId: "ws-1", cwd: dir, updatedAt: "2026-11-18T03:00:00Z", labels: {}, metadata: {} } },
  ];
  const page2 = [
    { agent: { id: "chat-2", title: "Second chat", provider: "claude", workspaceId: "ws-1", cwd: dir, updatedAt: "2026-11-18T02:00:00Z", labels: {}, metadata: {} } },
  ];
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "p1", projectDisplayName: "HeyClyde", projectRootPath: dir, projectKind: "git" }] }) },
    workspaces: { list: async () => ({ entries: [{ id: "ws-1", projectId: "p1", workspaceDirectory: dir }] }) },
    agents: {
      list: async ({ page }) => ({
        entries: page?.cursor === "p2" ? page2 : page1,
        pageInfo: page?.cursor === "p2" ? { hasMore: false, nextCursor: null } : { hasMore: true, nextCursor: "p2" },
      }),
    },
  };
  const projects = await rpc.get("clyde.projects")({}, { paseo });
  assert.equal(projects.length, 1);
  assert.deepEqual(projects[0].chats.map((c) => c.id), ["chat-2", "chat-1"]);
});

test("plugin sources contain zero @getpaseo/client imports", () => {
  const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const walk = (target) => {
    const out = [];
    for (const entry of readdirSync(target)) {
      const full = join(target, entry);
      if (statSync(full).isDirectory()) out.push(...walk(full));
      else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry)) out.push(full);
    }
    return out;
  };
  const checkedFiles = [
    join(pluginRoot, "index.server.ts"),
    join(pluginRoot, "index.client.tsx"),
    ...walk(join(pluginRoot, "server")),
    ...walk(join(pluginRoot, "client")),
    ...walk(join(pluginRoot, "shared")),
  ];
  for (const file of checkedFiles) {
    assert.equal(readFileSync(file, "utf8").includes("@getpaseo/client"), false, `unexpected @getpaseo/client in ${file}`);
  }
});

test("connection infers personal context when caller omits explicit context", async (t) => {
  const dir = makeEnv(t);
  const registerCalls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader("content-type", "application/json");
    if (body.method === "initialize") {
      res.setHeader("mcp-session-id", "sess-personal");
      return res.end(JSON.stringify({ result: {} }));
    }
    if (body.params?.name === "register_agent") registerCalls.push(body.params.arguments);
    res.end(JSON.stringify({ result: { content: [{ text: "ok" }] } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  writeFileSync(join(dir, "url"), `http://127.0.0.1:${server.address().port}`);
  writeFileSync(join(dir, "token"), "tok-personal");

  await agentCall({ id: "agent-personal", project: "notes", role: "Personal journal", cwd: dir, provider: "claude" }, "check_messages", {});
  assert.equal(registerCalls.length, 1);
  assert.equal(registerCalls[0].context, "personal");
});
