// What a step made, for the page: pictures, documents and commits from the quest's own workspace.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { stepAt, type Trail } from "./record.ts";

export type Commit = { hash: string; at: string; says: string; files: number; added: number; removed: number; step: string };
/** A picture comes in parts. `next` is where the next one starts, or 0 after the last. */
export type Piece = { kind: "picture"; type: string; data: string; next: number } | { kind: "text"; text: string; cut: boolean } | { kind: "other" };

const PICTURES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
/** Orca takes 65 KB in one answer. A part's size divides by 3, so the parts join up as base64. */
const PART = 45_000, TEXT = 50_000;
/** A picture past this only opens in Orca. */
const MOST = 8 * 1024 * 1024;

const run = (command: string, args: string[]) =>
  new Promise<string>((done, fail) => execFile(command, args, { timeout: 20_000, maxBuffer: 64 << 20, encoding: "utf8" }, (error, out) => (error ? fail(error) : done(out))));

/** A sheet is written by an agent, so a name on it only ever reaches a file that's really in the workspace. */
export function fileIn(workspace: string, file: string): string {
  const root = realpathSync(workspace), at = resolve(root, file);
  if (!existsSync(at)) throw new Error("This file is gone.");
  const real = realpathSync(at);
  if (!real.startsWith(root + sep)) throw new Error("This file is outside the workspace.");
  if (!statSync(real).isFile()) throw new Error("This isn't a file.");
  return real;
}

const kept = new Map<string, { type: string; bytes: Buffer }>();
/** A preview, made small with macOS's own tool. Anywhere else the page gets the picture as it is. */
async function preview(file: string, type: string, time: number) {
  const key = `${file} ${time}`, had = kept.get(key);
  if (had) return had;
  let made = { type, bytes: readFileSync(file) };
  if (made.bytes.length > PART * 2 && type !== "image/gif" && existsSync("/usr/bin/sips")) {
    const dir = mkdtempSync(join(tmpdir(), "clyde-"));
    try {
      await run("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "70", "-Z", "1400", file, "--out", join(dir, "p.jpg")]);
      const bytes = readFileSync(join(dir, "p.jpg"));
      if (bytes.length < made.bytes.length) made = { type: "image/jpeg", bytes };
    } catch { /* The picture itself still works. */ } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (kept.size >= 20) kept.delete(kept.keys().next().value!);
  kept.set(key, made);
  return made;
}

export async function readMade(workspace: string, file: string, from = 0): Promise<Piece> {
  const real = fileIn(workspace, file), { size, mtimeMs } = statSync(real), type = PICTURES[extname(real).toLowerCase()];
  if (type) {
    if (size > MOST) return { kind: "other" };
    const { bytes, type: as } = await preview(real, type, mtimeMs), end = from + PART;
    return { kind: "picture", type: as, data: bytes.subarray(from, end).toString("base64"), next: end < bytes.length ? end : 0 };
  }
  if (size > MOST) return { kind: "other" };
  const bytes = readFileSync(real);
  return bytes.subarray(0, 8_000).includes(0) ? { kind: "other" } : start(bytes);
}
const start = (bytes: Buffer) => ({ kind: "text" as const, text: bytes.subarray(0, TEXT).toString(), cut: bytes.length > TEXT });

const HASH = /^[0-9a-f]{7,40}$/;
/** The commits since the quest began, each with the step that was running, and the ones the sheet names. */
export async function commits(workspace: string, since: string, trail: Trail, named: string[]): Promise<Commit[]> {
  const log = (...args: string[]) => run("git", ["-C", workspace, "log", "--format=%x1e%H%x1f%cI%x1f%s%x1f", "--shortstat", ...args]).catch(() => "");
  const wanted = named.filter((h) => HASH.test(h));
  const [mine, others] = await Promise.all([log("--first-parent", "--no-merges", "-n", "200", `--since=${since}`), wanted.length ? log("--no-walk=unsorted", "--ignore-missing", ...wanted) : ""]);
  const found = new Map<string, Commit>();
  for (const [text, auto] of [[others, false], [mine, true]] as const) for (const row of text.split("\x1e").slice(1)) {
    const [hash, at, says, stat = ""] = row.split("\x1f"), n = (word: RegExp) => Number(word.exec(stat)?.[1] ?? 0);
    found.set(hash, { hash, at, says, files: n(/(\d+) files? changed/), added: n(/(\d+) insertion/), removed: n(/(\d+) deletion/), step: auto ? stepAt(trail, at) : "" });
  }
  return [...found.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export async function diff(workspace: string, hash: string): Promise<{ text: string; cut: boolean }> {
  if (!HASH.test(hash)) throw new Error("This isn't a commit.");
  const { text, cut } = start(Buffer.from(await run("git", ["-C", workspace, "show", "--format=", "--patch", "--no-color", "--no-ext-diff", hash]).catch(() => {
    throw new Error("This commit isn't in the workspace.");
  })));
  return { text, cut };
}
