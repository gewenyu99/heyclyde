// Which checkout a quest's repo means on this computer: the projects Orca knows, then git checkouts in the usual folders.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Orca } from "./cli.ts";
import type { Quest } from "./wall.ts";

export type Checkout = { slug: string; path: string; /** Orca's id for it, once Orca knows it. */ orca?: string };

const FOLDERS = ["work-code", "code", "src", "dev", "projects", "repos", "Developer"];

/** owner/repo from the origin remote, or the folder's name without one. */
export function slugOf(path: string): string {
  let origin = "";
  try {
    const config = readFileSync(join(path, ".git/config"), "utf8");
    origin = /\[remote "origin"\][^[]*?^\s*url\s*=\s*(\S+)/ms.exec(config)?.[1] ?? "";
  } catch { /* No remote to read. */ }
  const parts = origin.replace(/\.git$/, "").split(/[/:]/).filter(Boolean);
  return (parts.length > 1 ? parts.slice(-2).join("/") : path.split("/").filter(Boolean).at(-1) ?? "").toLowerCase();
}

/** A main checkout has a .git folder. A worktree has a .git file, and starting from one would nest the new workspace oddly. */
const isCheckout = (path: string) => {
  try {
    return statSync(join(path, ".git")).isDirectory();
  } catch {
    return false;
  }
};

export async function checkouts(orca: Orca, home = homedir()): Promise<Checkout[]> {
  const known = await orca(["repo", "list"]);
  const found: Checkout[] = (known.ok ? known.result.repos ?? [] : [])
    .filter((r: any) => r.kind !== "folder" && isCheckout(r.path))
    .map((r: any) => ({ slug: slugOf(r.path), path: r.path, orca: r.id }));
  for (const folder of FOLDERS) {
    const root = join(home, folder);
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isDirectory() && isCheckout(path) && !found.some((c) => c.path === path)) found.push({ slug: slugOf(path), path });
    }
  }
  return found;
}

/** The checkout for a quest's project. owner/repo and a bare repo name both match. Of several, one Orca already knows wins, then
 * the one in a folder named after the repo. */
export function checkoutFor(list: Checkout[], project: string | null): Checkout | undefined {
  if (!project) return undefined;
  const want = project.toLowerCase(), bare = (s: string) => s.split("/").at(-1);
  const fits = list.filter((c) => (want.includes("/") && c.slug.includes("/") ? c.slug === want : bare(c.slug) === bare(want)));
  return fits.find((c) => c.orca) ?? fits.find((c) => c.path.split("/").at(-1)?.toLowerCase() === bare(want)) ?? fits[0];
}

/** Open quests an agent could take, but not on this computer: their repo has no checkout here, or they name none. */
export const homeless = (list: Checkout[], quests: Quest[]): number[] =>
  quests.filter((q) => q.state === "open" && !q.only_you && !checkoutFor(list, q.project)).map((q) => q.id);
