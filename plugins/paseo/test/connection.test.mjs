import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentCall } from "../server/connection.ts";

/** A stand-in for Clyde's MCP endpoint. It answers 404 to a session it doesn't know, as Clyde does once a session is purged. */
async function clyde(t) {
  const known = new Set(), calls = [];
  const state = { known, calls, opened: 0, purgeOnOpen: false, status: 404 };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const { method, params } = JSON.parse(raw), session = req.headers["mcp-session-id"];
      const send = (status, body, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };
      if (method === "initialize") {
        const id = `s${++state.opened}`;
        known.add(id);
        return send(200, { jsonrpc: "2.0", id: 1, result: {} }, { "mcp-session-id": id });
      }
      calls.push({ session, tool: params.name });
      if (!known.has(session)) return send(state.status, { jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Session not found." } });
      if (params.name === "register_agent" && state.purgeOnOpen) known.delete(session);
      const text = params.name === "recall" ? `retrieval ${state.retrieval}\nA note.` : `${params.name} on ${session}`;
      send(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "paseo-connection-")), old = { ...process.env };
  writeFileSync(join(dir, "token"), `tok-${randomUUID()}`);
  writeFileSync(join(dir, "url"), `http://127.0.0.1:${server.address().port}`);
  Object.assign(process.env, { CLYDE_CONFIG_DIR: dir, CLYDE_HOME: dir, PASEO_HOME: dir });
  t.after(async () => {
    for (const k of ["CLYDE_CONFIG_DIR", "CLYDE_HOME", "PASEO_HOME"]) old[k] === undefined ? delete process.env[k] : process.env[k] = old[k];
    rmSync(dir, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  return state;
}
const agent = () => ({ id: randomUUID(), project: "p", role: "tester", provider: "claude", context: "work" });

test("a call on a session Clyde no longer knows opens a new one, registers and goes through once", async (t) => {
  const c = await clyde(t), who = agent();
  assert.equal(await agentCall(who, "list_quests", {}), "list_quests on s1");
  c.known.clear();
  c.calls.length = 0;
  assert.equal(await agentCall(who, "list_quests", {}), "list_quests on s2");
  assert.deepEqual(c.calls, [{ session: "s1", tool: "list_quests" }, { session: "s2", tool: "register_agent" }, { session: "s2", tool: "list_quests" }]);
  // The new session is the one kept.
  assert.equal(await agentCall(who, "list_quests", {}), "list_quests on s2");
  assert.equal(c.opened, 2);
});

test("a second 404 is the answer: one retry, never a loop, and the next call starts with a new session", async (t) => {
  const c = await clyde(t), who = agent();
  await agentCall(who, "list_quests", {});
  c.known.clear();
  c.calls.length = 0;
  c.purgeOnOpen = true;
  await assert.rejects(agentCall(who, "list_quests", {}), /HTTP 404/);
  assert.equal(c.opened, 2);
  assert.equal(c.calls.filter((x) => x.tool === "list_quests").length, 2);
  c.purgeOnOpen = false;
  c.calls.length = 0;
  assert.equal(await agentCall(who, "list_quests", {}), "list_quests on s3");
  assert.equal(c.calls.filter((x) => x.tool === "list_quests").length, 1);
});

test("calls that find the same session gone share the new one", async (t) => {
  const c = await clyde(t), who = agent();
  await agentCall(who, "list_quests", {});
  c.known.clear();
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => agentCall(who, "list_quests", {}))), Array(3).fill("list_quests on s2"));
  assert.equal(c.opened, 2);
});

test("feedback goes to the session its recall ran on, also after that one was replaced", async (t) => {
  const c = await clyde(t), who = agent();
  await agentCall(who, "list_quests", {});
  c.known.clear();
  c.retrieval = randomUUID();
  await agentCall(who, "recall", { query: "x" });
  assert.equal(await agentCall(who, "feedback", { retrieval_id: c.retrieval }), "feedback on s2", "the recall ran on the new session");
  // Its recall's session is gone too: the feedback still arrives.
  c.known.clear();
  assert.equal(await agentCall(who, "feedback", { retrieval_id: c.retrieval }), "feedback on s3");
  assert.equal(await agentCall(who, "feedback", { retrieval_id: c.retrieval }), "feedback on s3", "a recall's old session that is gone doesn't cost the current one");
  assert.equal(c.opened, 3);
});

test("no other failure is sent twice", async (t) => {
  const c = await clyde(t), who = agent();
  await agentCall(who, "list_quests", {});
  c.known.clear();
  c.calls.length = 0;
  c.status = 500;
  await assert.rejects(agentCall(who, "remember", {}), /HTTP 500/);
  assert.equal(c.calls.length, 1);
  assert.equal(c.opened, 1);
});
