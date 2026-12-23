import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";

const git = (dir, ...args) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "clyde-new-quest-"))), old = { ...process.env };
  Object.assign(process.env, { CLYDE_HOME: home, CLYDE_CONFIG_DIR: home, PASEO_HOME: home });
  git(home, "init", "-q");
  git(home, "remote", "add", "origin", "git@github.com:owner/repo.git");
  git(home, "commit", "-q", "--allow-empty", "-m", "first");
  for (const [name, value] of Object.entries({
    url: "http://127.0.0.1:12345",
    token: "fake-token-" + randomUUID(),
    "server-id": "fake-host-" + randomUUID(),
  })) writeFileSync(join(home, name), value);

  const quest = {
    id: 501, title: "Fix quest launch", brief: "Implement a fix", done_when: "Tests pass",
    priority: "normal", project: "owner/repo", state: "open", assignee: "any", tags: ["quest-routing"],
  };
  const calls = [];
  const json = (body, headers = {}) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } });
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path !== "/mcp") throw new Error("Unexpected fake request " + path);
    const body = JSON.parse(options.body);
    if (body.method === "initialize") return json({ result: {} }, { "mcp-session-id": randomUUID() });
    const { name, arguments: args } = body.params;
    calls.push({ name, args });
    if (name !== "list_quests") return json({ result: { content: [{ text: "OK" }] } });
    if (args.show === "board") {
      return json({ result: { content: [{ text: JSON.stringify({ quests: [quest], after: null }) }] } });
    }
    return json({ result: { content: [{ text: "1 open quest" }], _meta: { "clyde/card": { quests: [quest] } } } });
  });

  const agents = new Map(), created = [], archived = [], sent = [], settings = { failCreate: "" };
  const projects = [{ projectId: "project", projectDisplayName: "Repo", projectRootPath: home, projectKind: "git" }];
  const paseo = {
    projects: { list: async () => ({ projects }) },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt", isDefault: true }] },
          { provider: "claude", enabled: true, status: "ready", models: [{ id: "old" }, { id: "sonnet", isDefault: true }] },
        ],
      }),
    },
    workspaces: {
      list: async () => ({ entries: [] }),
      create: async (workspace) => {
        const workspaceId = "ws-" + randomUUID();
        return {
          id: workspaceId,
          agents: {
            create: async (options) => {
              if (settings.failCreate) throw new Error(settings.failCreate);
              const id = "agent-" + (created.length + 1);
              created.push({ id, workspace, options });
              agents.set(id, {
                id, title: options.title, cwd: home, workspaceId, provider: options.config.provider.split("/")[0],
                status: "running", labels: options.labels ?? {}, metadata: {},
              });
              return { id };
            },
          },
          archive: async () => { archived.push(workspaceId); },
        };
      },
    },
    agents: {
      list: async ({ filter } = {}) => ({
        entries: [...agents.values()].filter((a) =>
          (!filter?.statuses || filter.statuses.includes(a.status)) &&
          Object.entries(filter?.labels ?? {}).every(([k, v]) => a.labels[k] === v)
        ).map((agent) => ({ agent })),
        pageInfo: { hasMore: false },
      }),
      ref: (id) => ({
        refresh: async () => {},
        current: () => agents.get(id) ?? null,
        send: async (prompt) => { sent.push({ id, prompt }); },
        timeline: { append: async () => {} },
      }),
    },
  };
  const handlers = new Map();
  const teardown = contribute({ handle: (rpc, handler) => handlers.set(rpc.name, handler), addHook() {} });
  t.after(() => {
    teardown();
    for (const key of ["CLYDE_HOME", "CLYDE_CONFIG_DIR", "PASEO_HOME"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(home, { recursive: true, force: true });
  });
  const accept = (quest = 501) => handlers.get("clyde.new-quest")({ quest, project: "project" }, { paseo });
  const sendTo = (agent, quest = 501) => handlers.get("clyde.spawn-quest")({ agent, quest }, { paseo });
  return { home, quest, calls, agents, created, archived, sent, settings, projects, paseo, handlers, accept, sendTo };
}

/** The new agent only knows which quest it has from its prompt, so every quest call in it must name the id. */
function assertNamesQuest(prompt, id) {
  assert.match(prompt, new RegExp(`quest #${id}\\b`));
  for (const tool of ["clyde_claim_quest", "clyde_complete_quest", "clyde_abandon_quest"]) {
    assert.match(prompt, new RegExp(`${tool}, id ${id}\\b`), `${tool} must name the quest id`);
  }
}

test("Accept starts one Paseo agent in its own worktree workspace and gives it the quest id", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.accept(), { agentId: "agent-1" });
  assert.equal(f.created.length, 1);
  const [{ workspace, options }] = f.created;
  assert.deepEqual(workspace.source, { kind: "worktree", projectId: "project", cwd: f.home, action: "branch-off" });
  assertNamesQuest(options.prompt, 501);
  assert.deepEqual(options.labels, { "clyde.quest": "501" });
  assert.equal(options.title, "Quest #501: Fix quest launch");
  assert.equal(options.config.provider, "claude/sonnet");
  assert.deepEqual(
    f.calls.filter((c) => /claim|dispatch|complete|abandon/.test(c.name)), [],
    "the agent claims and closes the quest, never the plugin",
  );
});

test("a folder project starts its agent in the folder itself", async (t) => {
  const f = fixture(t);
  rmSync(join(f.home, ".git"), { recursive: true, force: true });
  f.projects[0].projectKind = "non_git";
  f.quest.project = basename(f.home).toLowerCase();
  await f.accept();
  assert.deepEqual(f.created[0].workspace.source, { kind: "directory", projectId: "project", path: f.home });
});

test("Accept refuses cross-project, assigned, closed, unknown and ineligible quests before creating anything", async (t) => {
  const f = fixture(t);
  f.quest.project = "other/repo";
  await assert.rejects(f.accept(), /another project/);
  f.quest.project = "owner/repo";
  f.quest.assignee = "assigned-agent";
  await assert.rejects(f.accept(), /assigned to an existing agent/);
  f.quest.assignee = "any";
  f.quest.state = "done";
  await assert.rejects(f.accept(), /no longer open/);
  f.quest.state = "open";
  await assert.rejects(f.accept(502), /no longer available/);
  f.projects[0].projectRootPath = join(f.home, "missing");
  await assert.rejects(f.accept(), /unavailable/);
  f.projects.length = 0;
  await assert.rejects(f.accept(), /available project/);
  assert.equal(f.created.length, 0);
});

test("accepting a quest twice opens the agent already working on it, and a reopened quest gets a new one", async (t) => {
  const f = fixture(t);
  const [first, second] = await Promise.all([f.accept(), f.accept()]);
  assert.deepEqual(first, second);
  assert.deepEqual(await f.accept(), first);
  assert.equal(f.created.length, 1);
  f.agents.get(first.agentId).status = "idle";
  assert.notDeepEqual(await f.accept(), first);
  assert.equal(f.created.length, 2);
});

test("a failed agent start removes its workspace and can be retried", async (t) => {
  const f = fixture(t);
  f.settings.failCreate = "provider crashed";
  await assert.rejects(f.accept(), /provider crashed/);
  assert.equal(f.archived.length, 1);
  f.settings.failCreate = "";
  assert.deepEqual(await f.accept(), { agentId: "agent-1" });
  assert.equal(f.archived.length, 1);
});

test("Accept waits for loading providers, falls back to listModels, and refuses when no model is selectable", async (t) => {
  const f = fixture(t);
  let waited = 0;
  const off = [{ id: "off", isSelectable: false }];
  f.paseo.providers = {
    snapshot: async () => ({ entries: [{ provider: "claude", enabled: true, status: "loading" }] }),
    waitForReady: async () => {
      waited++;
      return { entries: [{ provider: "claude", enabled: true, status: "ready", models: off }] };
    },
    listModels: async () => ({ models: off }),
  };
  await assert.rejects(f.accept(), /No provider is ready/);
  assert.equal(f.created.length, 0);
  f.paseo.providers.listModels = async () => ({ models: [...off, { id: "claude-opus", isSelectable: true }] });
  await f.accept();
  assert.equal(waited, 2);
  assert.equal(f.created[0].options.config.provider, "claude/claude-opus");
});

test("an open chat can take a quest between turns, and is refused during one", async (t) => {
  const f = fixture(t);
  const chat = { id: "chat", title: "Chat", cwd: f.home, provider: "claude", status: "running", labels: {}, metadata: {} };
  f.agents.set("chat", chat);
  // The board of a chat is read with the identity Clyde saved for it.
  await f.handlers.get("clyde.recall")({ agent: "chat", query: "hello" }, { paseo: f.paseo }).catch(() => {});
  await assert.rejects(f.sendTo("chat"), /busy/);
  assert.equal(f.sent.length, 0);
  chat.status = "idle";
  assert.deepEqual(await f.sendTo("chat"), { agentId: "chat" });
  assert.equal(f.sent.length, 1);
  assertNamesQuest(f.sent[0].prompt, 501);
  await assert.rejects(f.sendTo("chat", 502), /no longer open/);
  chat.archivedAt = "now";
  await assert.rejects(f.sendTo("chat"), /available project chat/);
  assert.equal(f.created.length, 0);
});

test("projects are listed under the slug quests use", async (t) => {
  const f = fixture(t);
  const [project] = await f.handlers.get("clyde.projects")({}, { paseo: f.paseo });
  assert.equal(project.slug, "owner/repo");
  assert.equal(project.eligible, true);
});
