// Where ./desk run and ./desk output write. "chat" is a terminal, or the file Claude Code collects a Bash call's output in.
// Everything else is a pipe or a file the caller picked, and gets every byte.
import { fstatSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isatty } from "node:tty";

export type Sink = "chat" | "raw";

/** Claude Code gives even a plain command a regular file as its output, so only that very file counts as the chat. Any doubt is "raw":
 * then a pipe or a file never gets a shortened copy, and the PostToolUse hook still shortens what reaches the chat. */
export function sinkOf(fd: 1 | 2, env: NodeJS.ProcessEnv = process.env): Sink {
  try {
    if (isatty(fd)) return "chat";
    const mine = fstatSync(fd, { bigint: true }), session = env.CLAUDE_CODE_SESSION_ID ?? "", uid = process.getuid?.();
    if (!mine.isFile() || uid === undefined || !/^[\w-]+$/.test(session)) return "raw";
    const roots = env.CLAUDE_CODE_TMPDIR ? [env.CLAUDE_CODE_TMPDIR] : [...new Set(["/tmp", tmpdir()])];
    for (const root of roots) {
      const projects = join(root, `claude-${uid}`);
      for (const project of list(projects)) {
        const tasks = join(projects, project, session, "tasks");
        for (const name of list(tasks)) if (name.endsWith(".output") && same(join(tasks, name), mine)) return "chat";
      }
    }
  } catch { /* It can't be told, so nothing is shortened. */ }
  return "raw";
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function same(path: string, mine: { ino: bigint; dev: bigint }): boolean {
  try {
    const s = statSync(path, { bigint: true });
    return s.ino === mine.ino && s.dev === mine.dev;
  } catch {
    return false;
  }
}
