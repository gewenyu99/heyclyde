// The orca CLI, always by its full path. An automation's check runs with an almost empty PATH, and a plugin's worker may too.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const ORCA = process.env.CLYDE_ORCA_CLI || "/Applications/Orca.app/Contents/Resources/bin/orca";
/** Orca's own binary runs scripts as Node, so the desk needs no other Node on this computer. */
export const RUNTIME = join(dirname(ORCA), "../../MacOS/Orca");

/** `sure` is false when no one knows whether Orca did it: the reply was lost, late or unreadable. */
export type Reply = { ok: true; result: any } | { ok: false; sure: boolean; error: string; code?: string; data?: any };
export type Orca = (args: string[], timeoutMs?: number) => Promise<Reply>;

const LOST = /timeout|timed_out|unknown|lost|unavailable|disconnect|closed|aborted/i;

/** Reads the CLI's one JSON answer. */
export function readReply(text: string, failed: string | null): Reply {
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, sure: false, error: failed || "Orca's answer couldn't be read." };
  }
  if (body?.ok === true) return { ok: true, result: body.result };
  if (body?.ok !== false) return { ok: false, sure: false, error: "Orca's answer couldn't be read." };
  const { code = "", message = "Orca refused.", data } = body.error ?? {};
  const outcome = data?.launchOutcome;
  const sure = outcome ? outcome !== "unknown" : data?.effectsApplied === false || (data?.effectsApplied === undefined && !LOST.test(code));
  return { ok: false, sure, error: message, ...(code ? { code: String(code) } : {}), ...(data !== undefined ? { data } : {}) };
}

/** A caller's own Orca variables make the CLI act as that chat, so only the profile is passed on. */
export function cleanEnv(env = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("ORCA_") || k === "ORCA_USER_DATA_PATH"));
}

function runOrca(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<Reply> {
  return new Promise((resolve) => {
    execFile(ORCA, [...args, "--json"], { env, cwd: homedir(), timeout: timeoutMs, maxBuffer: 32 << 20 }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return resolve({ ok: false, sure: true, code: "ENOENT", error: `Orca's command isn't at ${ORCA}.` });
      const late = error?.killed ? `Orca didn't answer in ${timeoutMs / 1000} seconds.` : null;
      resolve(readReply(stdout.trim() || stderr.trim(), late ?? (error ? stderr.trim().slice(0, 200) || error.message : null)));
    });
  });
}

export const orcaCli: Orca = (args, timeoutMs = 30_000) => runOrca(args, cleanEnv(), timeoutMs);

/** Runs the CLI preserving the calling bot chat's Orca session variables (for `bot item add --for` and `reassign`). */
export const orcaCallerCli: Orca = (args, timeoutMs = 30_000) => runOrca(args, process.env, timeoutMs);
