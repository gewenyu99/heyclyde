import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkoutFor, checkouts, cloneRepo, homeless, projectsDir, reposOf } from "../core/repos.ts";
import { missingFor, repoIn } from "../core/wall.ts";
import { quest, tempDir } from "./fakes.ts";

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

test("a quest works in its own repo and the ones its title points at, unless the person picked others", () => {
  const list = ["acme/kettle", "acme/toaster", "other/toaster", "acme/tea-pot"].map((slug) => ({ slug, path: `/code/${slug}` }));
  const of = (title: string, project: string | null = null, picked = {}) => reposOf(list, quest(1, { title, project }), picked).map((c) => c.slug);
  assert.deepEqual(of("Finish the report: kettle#1, tea-pot#2, tea-pot#3"), ["acme/kettle", "acme/tea-pot"]);
  assert.deepEqual(of("See https://github.com/acme/tea-pot/pull/4 and other/toaster#1"), ["acme/tea-pot", "other/toaster"]);
  assert.deepEqual(of("Fix toaster#9", "acme/kettle"), ["acme/kettle", "acme/toaster"], "its own repo comes first");
  assert.deepEqual(of("Descale the kettle"), [], "a word isn't enough to go by");
  assert.deepEqual(of("Close #12, PR#4 and nowhere#5"), []);
  assert.deepEqual(of("Fix kettle#1", "acme/elsewhere"), [], "its own repo isn't here");
  assert.deepEqual(of("Fix kettle#1", "acme/elsewhere", { 1: ["acme/tea-pot", "acme/toaster"] }), ["acme/tea-pot", "acme/toaster"]);
  assert.deepEqual(homeless(list, [quest(1, { project: null, title: "kettle#1" }), quest(2, { project: null })]), [2]);
});

test("a clone lands whole in Clyde's projects folder and is found there, and a failed one leaves nothing", async () => {
  const home = tempDir(), from = join(home, "from.git"), dir = projectsDir(home);
  execFileSync("/usr/bin/git", ["init", "--quiet", "--bare", from]);
  assert.equal(await cloneRepo("acme/site", dir, from), join(dir, "site"));
  assert.equal(await cloneRepo("other/site", dir, from), join(dir, "other-site"), "another owner's repo of the same name stands beside it");
  const list = await checkouts(async () => ({ ok: true, result: { repos: [] } }), home);
  assert.deepEqual(list.map((c) => c.path).sort(), [join(dir, "other-site"), join(dir, "site")]);
  await assert.rejects(cloneRepo("acme/gone", dir, join(home, "gone.git")), /acme\/gone/);
  await assert.rejects(cloneRepo("../up", dir, from), /isn't a GitHub repo/);
  assert.deepEqual([existsSync(join(dir, "gone")), readdirSync(join(dir, ".cloning"))], [false, []]);
});

test("a repo's name is read from what was typed", () => {
  for (const text of ["Acme/Site", " https://github.com/acme/site.git ", "git@github.com:acme/site.git", "https://github.com/acme/site/pull/4?x=1"]) assert.equal(repoIn(text), "acme/site");
  for (const text of ["", "site", "--upload-pack=x/y", "acme/..", "https://evil.example/acme/site", "a b/c"]) assert.equal(repoIn(text), null, text);
});

test("the clones a quest is offered start with its own repo, then its title's, and leave out what's here", () => {
  const board = [quest(1, { project: "acme/kettle" }), quest(2, { project: "acme/toaster" }), quest(3, { project: "acme/zebra" })];
  assert.deepEqual(missingFor(quest(4, { project: "acme/urn", title: "Fix zebra#4" }), board, ["acme/toaster"]), ["acme/urn", "acme/zebra", "acme/kettle"]);
  assert.deepEqual(missingFor(quest(4, { project: null }), board, ["acme/kettle", "acme/toaster", "acme/zebra"]), []);
});
