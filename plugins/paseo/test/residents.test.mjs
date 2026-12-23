import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isProjectChat, residents } from "../server/residents.ts";

test("project chats get Clyde tools and a saved profile, and only generated responsibilities are migrated", async t => {
  const dir = mkdtempSync(join(tmpdir(), "clyde-residents-"));
  const oldHome = process.env.CLYDE_HOME;
  const oldConfig = process.env.CLYDE_CONFIG_DIR;
  process.env.CLYDE_HOME = process.env.CLYDE_CONFIG_DIR = dir;
  t.after(() => {
    if (oldHome === undefined) delete process.env.CLYDE_HOME;
    else process.env.CLYDE_HOME = oldHome;
    if (oldConfig === undefined) delete process.env.CLYDE_CONFIG_DIR;
    else process.env.CLYDE_CONFIG_DIR = oldConfig;
    rmSync(dir, { recursive: true, force: true });
  });
  const prompt = "Hey so look at Clyde's project and design the next part of C";
  const old = {
    title: prompt, role: prompt, areas: ["hey", "look", "clyde", "project", "and", "design", "the", "next"],
    cwd: dir, provider: "codex", project: "owner/repo", confirmed: false, paused: true, passed: [7], memory: "Best effort",
  };
  const original = [
    { ...old, id: "main-001" },
    { ...old, id: "confirmed", confirmed: true },
    { ...old, id: "proposed", role: "Accessibility reviews", areas: ["ui", "accessibility"] },
    { ...old, id: "custom-tags", areas: ["design"] },
    { ...old, id: "restored", archived: true },
    { ...old, id: "stale", title: "Branch name generator" },
  ];
  const file = join(dir, "residents.json");
  writeFileSync(file, JSON.stringify(Object.fromEntries(original.map(row => [row.id, row]))));

  const hooks = new Map();
  const plugin = residents({
    handle: () => {}, addHook: (name, fn) => hooks.set(name, fn),
  });
  t.after(() => plugin.close());
  const saved = () => JSON.parse(readFileSync(file, "utf8"));
  function chat(id, extra = {}) {
    return { id, cwd: dir, title: prompt, provider: "codex", model: "gpt-6.2-astra", status: "idle", workspaceId: "w1", ...extra };
  }
  const rows = saved();
  assert.deepEqual([rows["main-001"].title, rows["main-001"].role, rows["main-001"].areas], ["Codex chat", "Project chat", []]);
  assert.deepEqual([rows.confirmed.role, rows.confirmed.areas, rows.confirmed.confirmed], [old.role, old.areas, true]);
  assert.deepEqual([rows.proposed.role, rows.proposed.areas], ["Accessibility reviews", ["ui", "accessibility"]]);
  assert.deepEqual([rows["custom-tags"].role, rows["custom-tags"].areas], [prompt, ["design"]]);
  for (const other of [
    { internal: true }, { title: "Branch name generator" }, { archivedAt: "now" }, { background: true },
    { parentAgentId: "main-001" }, { labels: { "paseo.parent-agent-id": "main-001" } },
    { labels: { "clyde.run": "r-test" } }, { labels: { "clyde-thread": "t-123" } },
  ]) assert.equal(isProjectChat(chat("other", other)), false, JSON.stringify(other));
  assert.equal(isProjectChat(chat("point-man", { labels: { clyde: "point-man" } })), true);
  assert.equal(isProjectChat(chat("quest", { labels: { "clyde.quest": "501" } })), true, "an accepted quest runs in a project chat");
  // Clyde only saves what it knows about chats and appends cards, so it needs no more of Paseo here.
  const paseo = { agents: { ref: () => ({ timeline: { append: async () => {} } }) } };

  const helper = chat("transient", { title: "Branch name generator" });
  const open = await hooks.get("agent.open.before")({ request: { ...helper, agentId: helper.id, purpose: "interactive" } }, { paseo });
  assert.equal(open, undefined);
  await hooks.get("agent.turn.before")({ agent: helper }, { paseo });
  assert.equal(saved()[helper.id], undefined);
  const create = await hooks.get("agent.create.before")({ request: { config: { internal: true }, metadata: { kept: true } } });
  assert.equal(create.metadata.kept, true);
  const openChat = agent => hooks.get("agent.open.before")({
    request: { tools: [], env: {}, ...agent, agentId: agent.id, purpose: "interactive" },
  }, { paseo });
  assert.equal(await openChat(chat("another-helper", { metadata: create.metadata })), undefined);
  const bg = await openChat(chat("background", { background: true }));
  assert.ok(bg.tools.some(t => t.name === "clyde_recall"), "background workers receive Paseo built-in Clyde memory tools");
  assert.ok(bg.tools.some(t => t.name === "clyde_get_entry"));
  assert.ok(bg.tools.some(t => t.name === "clyde_list_quests"));
  assert.equal(bg.tools.some(t => t.name === "clyde_suggest_role"), false, "background workers have no profile to describe");
  assert.equal(saved()["background"], undefined, "background workers are not saved as project chats");
  const pointMan = chat("point-man", { labels: { clyde: "point-man" } });
  const lead = await hooks.get("agent.open.before")({
    request: { tools: [], env: {}, mcpServers: { memory: { type: "http", url: "https://memory.heyclyde.me/mcp" }, other: { type: "http", url: "https://example.com/mcp" } }, ...pointMan, agentId: pointMan.id, purpose: "interactive" },
  }, { paseo });
  assert.ok(lead.tools.some(t => t.name === "clyde_recall"));
  for (const name of ["clyde_claim_quest", "clyde_update_quest", "clyde_complete_quest", "clyde_abandon_quest"]) {
    assert.ok("id" in lead.tools.find(t => t.name === name).input.shape, name + " takes the quest id");
  }
  assert.ok(lead.tools.some(t => t.name === "clyde_blame"));
  assert.ok(lead.tools.some(t => t.name === "clyde_search_archive"));
  assert.equal("memory" in lead.mcpServers, false, "raw memory MCP server is stripped when Paseo clyde_* tools are attached");
  assert.equal("other" in lead.mcpServers, true, "unrelated MCP servers are preserved");
  const recallTool = lead.tools.find(t => t.name === "clyde_recall");
  assert.ok("query" in recallTool.input.shape, "clyde_recall exposes explicit query property for strict schema providers");
  const feedbackTool = lead.tools.find(t => t.name === "clyde_feedback");
  assert.ok("retrieval_id" in feedbackTool.input.shape, "clyde_feedback exposes explicit retrieval_id property");
  const rememberTool = lead.tools.find(t => t.name === "clyde_remember");
  assert.ok("pattern" in rememberTool.input.shape && "title" in rememberTool.input.shape && "body" in rememberTool.input.shape && "evidence" in rememberTool.input.shape);
  const tool = lead.tools.find(t => t.name === "clyde_suggest_role");
  await tool.execute({ role: "Coordinate release", areas: ["release"] }, { agent: pointMan });
  assert.deepEqual(saved()[pointMan.id].areas, ["release"]);
});
