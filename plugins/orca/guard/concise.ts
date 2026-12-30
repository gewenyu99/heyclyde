// Claude Code PostToolUse / PostToolUseFailure hook for Clyde's bot in Orca.
// Wired into ~/.orca/bots/clyde/.claude/settings.local.json by core/workspace.ts:guardFolder (bot=true only).
// Compacts oversized Bash and Clyde MCP tool results before they enter Clyde's context while persisting 100% raw
// output to ~/.clyde/orca/tool-output/<id>.txt (0700/0600) for on-demand retrieval via `./desk output <id>` or Read.
// Always exits 0 and fails open (never breaks a tool call or silently drops output).
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CLYDE_MCP_TOOL_RE,
  clampMaxChars,
  compactOutput,
  CONCISE_MARKER,
  evidenceDirFor,
  findKeyLines,
  keyLinesTitle,
  shouldBypassBashCompaction,
} from "../core/concise.ts";

type HookPayload = {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  error?: string;
};

/** What Claude Code leaves where it cut a long error, before any hook sees it. */
const ALREADY_CUT_RE = /\[[\d,]+ (?:characters|chars|lines) truncated\]/;

type TextBlock = { type: "text"; text: string; [key: string]: unknown };

export function processConciseHook(
  payload: HookPayload,
  event: string,
  homeDir: string,
  maxChars = clampMaxChars(process.env.CLYDE_CONCISE_MAX_CHARS),
): Record<string, unknown> | null {
  if (process.env.CLYDE_RAW_OUTPUT === "1") return null;
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
  if (!toolName) return null;
  const evidenceDir = evidenceDirFor(homeDir);
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  const command = typeof input.command === "string" ? input.command : "";

  if (event === "PostToolUseFailure") {
    const isBash = toolName === "Bash";
    if (!isBash && !CLYDE_MCP_TOOL_RE.test(toolName)) return null;
    const rawError = typeof payload.error === "string" ? payload.error : "";
    if (!rawError || rawError.length <= maxChars) return null;
    if (isBash && shouldBypassBashCompaction(command, rawError, evidenceDir)) return null;
    if (!isBash && (process.env.CLYDE_RAW_OUTPUT === "1" || /^\[clyde-concise\](?: \S+)? · /.test(rawError))) return null;
    const exitMatch = isBash ? /^Exit code (\d+)\b/i.exec(rawError) : null;
    const exitCode = isBash ? (exitMatch ? Number(exitMatch[1]) : 1) : undefined;
    const res = compactOutput({
      text: rawError,
      ...(exitCode !== undefined ? { exitCode } : {}),
      isError: true,
      toolName,
      ...(command ? { command } : {}),
      maxChars,
      evidenceDir,
    });
    if (!res.compacted || !res.id || !res.evidencePath) return null;
    const { lines: keyLines, total: keyTotal } = findKeyLines(rawError, true, 5, 450), cut = ALREADY_CUT_RE.test(rawError);
    const inspect = cut ? "Inspect the snippet" : "Inspect full error";
    const statusLabel = exitCode !== undefined
      ? `exit ${exitCode}, ${res.totalChars.toLocaleString("en-US")} chars`
      : `${res.totalChars.toLocaleString("en-US")} chars`;
    const parts = [
      `${CONCISE_MARKER} ${toolName} failed (${statusLabel}${cut ? " left" : ""}). ${cut
        ? "Error snippet saved (Claude Code already truncated output before the hook saw it; the end may be missing)"
        : "Full error saved"}: ${res.evidencePath}`,
      ...(keyLines.length ? [`${keyLinesTitle("Key failures", keyLines.length, keyTotal)}\n${keyLines.join("\n")}`] : []),
      isBash
        ? `${inspect}: ./desk output ${res.id} --tail 80 (or --grep PATTERN / --full). For noisy failing commands, prefer: ./desk run -- <command>`
        : `${inspect}: ./desk output ${res.id} --tail 80 (or --grep PATTERN / --full).`,
    ];
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUseFailure",
        additionalContext: parts.join("\n"),
      },
    };
  }

  if (event !== "PostToolUse") return null;

  // 1. Bash tool output compaction (preserves exact Claude Code Bash tool_response object shape).
  if (toolName === "Bash") {
    const resp = payload.tool_response;
    if (!resp || typeof resp !== "object" || Array.isArray(resp)) return null;
    const rec = resp as Record<string, unknown>;
    if (rec.isImage === true || rec.backgroundTaskId) return null;
    const stdout = typeof rec.stdout === "string" ? rec.stdout : "";
    const stderr = typeof rec.stderr === "string" ? rec.stderr : "";
    const existingPath = typeof rec.persistedOutputPath === "string" && rec.persistedOutputPath ? rec.persistedOutputPath : undefined;
    if (shouldBypassBashCompaction(command, stdout || stderr, evidenceDir)) return null;
    if (stdout.length + stderr.length <= maxChars && !existingPath) return null;

    const res = compactOutput({
      text: stdout,
      stderr,
      // An interrupted command never got to its exit code.
      ...(rec.interrupted === true ? { status: "interrupted", isError: true } : { exitCode: 0, isError: false }),
      toolName: "Bash",
      command,
      maxChars,
      evidenceDir,
      ...(existingPath ? { existingPath } : {}),
    });
    if (!res.compacted) return null;
    const updated: Record<string, unknown> = { ...rec };
    // Clear Claude Code's persisted-output pointers when returning our bounded inline preview so Claude Code
    // delivers the entire preview (including tail & `./desk output <id>`) instead of re-wrapping it in a 2KB `<persisted-output>` cut.
    delete updated.persistedOutputPath;
    delete updated.persistedOutputSize;
    if (stdout || existingPath || !stderr) {
      updated.stdout = res.text;
      // Full stderr (when present) is already summarized inside res.text and persisted to res.stderrPath.
      if (stderr) updated.stderr = "";
    } else {
      updated.stderr = res.text;
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedToolOutput: updated,
      },
    };
  }

  // 2. Clyde MCP tool output compaction (preserves content block array shape & protocol headers/footers).
  if (CLYDE_MCP_TOOL_RE.test(toolName)) {
    const resp = payload.tool_response;
    if (typeof resp === "string") {
      if (resp.length <= maxChars || resp.startsWith(CONCISE_MARKER)) return null;
      const res = compactOutput({
        text: resp,
        isError: false,
        toolName,
        maxChars,
        evidenceDir,
        preserveMcpHeaders: true,
      });
      if (!res.compacted) return null;
      return {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: res.text,
        },
      };
    }
    if (Array.isArray(resp)) {
      const textIndices: number[] = [];
      let totalText = 0;
      for (let i = 0; i < resp.length; i++) {
        const block = resp[i] as Record<string, unknown> | null;
        if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
          textIndices.push(i);
          totalText += block.text.length;
        }
      }
      if (!textIndices.length || totalText <= maxChars) return null;
      const firstText = (resp[textIndices[0]] as TextBlock).text;
      if (firstText.startsWith(CONCISE_MARKER)) return null;
      const joined = textIndices.map((idx) => (resp[idx] as TextBlock).text).join("\n\n");
      const res = compactOutput({
        text: joined,
        isError: false,
        toolName,
        maxChars,
        evidenceDir,
        preserveMcpHeaders: true,
      });
      if (!res.compacted) return null;
      const updatedBlocks: unknown[] = [];
      let replaced = false;
      for (let i = 0; i < resp.length; i++) {
        if (textIndices.includes(i)) {
          if (!replaced) {
            updatedBlocks.push({ ...(resp[i] as TextBlock), text: res.text });
            replaced = true;
          }
        } else {
          // Preserve non-text blocks (images, resources, etc.) untouched.
          updatedBlocks.push(resp[i]);
        }
      }
      return {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: updatedBlocks,
        },
      };
    }
  }

  return null;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const ignoreEpipe = (e: NodeJS.ErrnoException) => {
    if (e?.code === "EPIPE") process.exit(0);
    throw e;
  };
  process.stdout.on("error", ignoreEpipe);
  process.stderr.on("error", ignoreEpipe);
  const timer = setTimeout(() => process.exit(0), 5_000);
  timer.unref();
  try {
    const homeDir = process.argv[3];
    const event = process.argv[4] || "PostToolUse";
    if (homeDir) {
      const raw = readFileSync(0, "utf8");
      if (raw.trim()) {
        const payload = JSON.parse(raw) as HookPayload;
        const out = processConciseHook(payload, event, homeDir);
        if (out) process.stdout.write(JSON.stringify(out) + "\n");
      }
    }
  } catch {
    // Fail open: never block or corrupt a tool call if hook input is malformed.
  }
  // Never call process.exit(0) here so Node drains piped stdout cleanly for large outputs.
  process.exitCode = 0;
}
