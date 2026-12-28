// One approval lets one exact action through, once, while the work is as it was at the click.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeWhole } from "./home.ts";

export type Approval = { workspace: string; text: string; work: string; at: string; /** The quest's workspaces in other repos. Their work counts too. */ more?: string[]; /** The tool call it was used for. */ call?: string };

const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const file = (dir: string, workspace: string, text: string) => join(dir, `${hash(workspace, text)}.json`);

/** Names the work: the current commit, plus whatever isn't committed, since a publish or a deploy sends files as they are. */
export function workOf(workspace: string, more: string[] = []): { commit: string; work: string } {
  if (more.length) {
    const all = [workspace, ...more].map((w) => workOf(w));
    return { commit: all[0].commit, work: hash(...all.map((w) => w.work)) };
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8", timeout: 4_000, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] });
  const commit = git("rev-parse", "HEAD").trim();
  return { commit, work: hash(commit, git("diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv"), git("status", "--porcelain")) };
}

export function approve(dir: string, workspace: string, text: string, now = new Date(), more: string[] = [], expected?: string): string {
  const { commit, work } = workOf(workspace, more);
  if (expected !== undefined && work !== expected) throw new Error("The work changed after your click. Review it before approving again.");
  rmSync(`${file(dir, workspace, text)}.used`, { force: true });
  writeWhole(file(dir, workspace, text), JSON.stringify({ workspace, text, work, at: now.toISOString(), ...(more.length ? { more } : {}) } satisfies Approval));
  return commit;
}

/** Whether an approval of this action still waits to be used. */
export const isApproved = (dir: string, workspace: string, text: string) => existsSync(file(dir, workspace, text));

export const withdraw = (dir: string, workspace: string, text: string) => rmSync(file(dir, workspace, text), { force: true });

/** Uses the approval up for one call. Renaming it is one step, so of two calls at once only one gets through.
 * Another hook may still refuse a call the guard let through. `refused` says whether that happened to an earlier call, and then
 * the approval passes to this one, because the action never ran. */
export function useApproval(dir: string, workspace: string, text: string, call: string, refused: (call: string) => boolean): "used" | "none" | "changed" {
  const fresh = file(dir, workspace, text), used = `${fresh}.used`;
  for (const path of [fresh, used]) {
    if (!existsSync(path)) continue;
    const approval = JSON.parse(readFileSync(path, "utf8")) as Approval;
    if (approval.text !== text || approval.workspace !== workspace) return "none";
    if (path === used && !(approval.call && refused(approval.call))) return "none";
    if (approval.work !== workOf(workspace, approval.more).work) {
      rmSync(path, { force: true });
      return "changed";
    }
    const mine = `${fresh}.${createHash("sha256").update(call).digest("hex").slice(0, 16)}`;
    try {
      renameSync(path, mine);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return "none";
      throw e;
    }
    writeWhole(used, JSON.stringify({ ...approval, call } satisfies Approval));
    rmSync(mine, { force: true });
    return "used";
  }
  return "none";
}
