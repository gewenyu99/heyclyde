// The whole worker in Orca's own test host, with a small Clyde over HTTP and a stand-in for the orca command. Only `orca plugin test` has that
// host, so plain Node skips this.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fakeClyde, onlyJson, quest, tempDir } from "./fakes.ts";

const kit = await import("orca/testing").catch(() => null);

test("the worker answers the page inside Orca's test host", { skip: kit ? false : "needs orca plugin test" }, async () => {
  const dir = tempDir(), { clyde } = fakeClyde([quest(1), quest(2, { pile_rank: 1 })]);
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { method, params } = JSON.parse(body);
    const text = method === "tools/call" ? JSON.stringify(await clyde(params.name, params.arguments)) : "";
    res.setHeader("mcp-session-id", "s1").end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  mkdirSync(join(dir, "config"));
  writeFileSync(join(dir, "config/url"), `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  writeFileSync(join(dir, "config/token"), "test");
  writeFileSync(join(dir, "orca"), `#!/bin/sh\necho '{"ok":true,"result":{"agents":[],"repos":[],"automations":[],"plugins":[{"pluginKey":"local.clyde"}],"truncated":false}}'\n`);
  chmodSync(join(dir, "orca"), 0o755);
  Object.assign(process.env, { CLYDE_CONFIG_DIR: join(dir, "config"), CLYDE_HOME: join(dir, "home"), CLYDE_ORCA_CLI: join(dir, "orca") });
  try {
    const worker = await kit!.mountWorker(await import("../worker.ts"));
    const wall = onlyJson(await worker.request("wall.read", {})) as any;
    assert.deepEqual([wall.quests.length, wall.pickup], [2, { on: false }]);
    await worker.request("quest.move", { id: 1, to: "pile" });
    assert.equal(((await worker.request("wall.read", {})) as any).quests.filter((q: any) => q.pile_rank !== null).length, 2);
    // What the status bar item, the palette and the shortcut run. A command the manifest doesn't name is refused here.
    await worker.command("wall");
    assert.ok(existsSync(join(dir, "home/orca/Clyde/wall.clyde")));
    await assert.rejects(worker.command("chat"), /isn't a bot here yet/);
    assert.deepEqual(worker.refusals, []);
  } finally {
    server.close();
  }
});
