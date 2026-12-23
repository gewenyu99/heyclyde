import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkoutFor, checkouts } from "../core/repos.ts";
import { tempDir } from "./fakes.ts";

test("checkouts come from Orca and the usual folders, and a repo finds the best one", async () => {
  const home = tempDir();
  const clone = (name: string, url?: string) => {
    mkdirSync(join(home, "code", name, ".git"), { recursive: true });
    writeFileSync(join(home, "code", name, ".git/config"), url ? `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = x\n` : "[core]\n");
  };
  clone("a-copy", "git@github.com:Acme/site.git"), clone("site", "https://github.com/acme/site"), clone("tool", "https://github.com/acme/tool.git"), clone("loose");
  mkdirSync(join(home, "code/worktree")), writeFileSync(join(home, "code/worktree/.git"), "gitdir: x");
  const list = await checkouts(async () => ({ ok: true, result: { repos: [{ id: "r1", path: join(home, "code/tool"), kind: "git" }, { id: "r2", path: home, kind: "folder" }] } }), home);
  assert.deepEqual(list.map((c) => c.slug), ["acme/tool", "acme/site", "loose", "acme/site"]);
  const name = (project: string | null) => checkoutFor(list, project)?.path.split("/").at(-1);
  assert.equal(name("acme/site"), "site");
  assert.equal(name("site"), "site");
  assert.equal(checkoutFor(list, "acme/tool")?.orca, "r1");
  assert.equal(name("other/site"), undefined);
  assert.equal(name(null), undefined);
});
