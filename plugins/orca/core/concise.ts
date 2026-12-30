// Concise default output formatting, private evidence storage, and on-demand retrieval for Clyde's bot in Orca.
// Scoped to Clyde: small results pass through untouched; long results save 100% raw bytes to an owner-only (0700/0600)
// evidence folder and return a bounded, Unicode-safe summary with findings, exit status, and exact retrieval commands.
// Fail-open on storage errors: never truncates output if complete evidence cannot be safely saved.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { commands } from "../guard/shell.ts";
import { writeWhole } from "./home.ts";

export const DEFAULT_MAX_CHARS = 4_000;
export const MIN_MAX_CHARS = 400;
export const MAX_MAX_CHARS = 64_000;
export const DEFAULT_READ_LIMIT = 8_000;
export const MAX_READ_LIMIT = 200_000;
export const MAX_EVIDENCE_FILES = 250;
export const MAX_EVIDENCE_AGE_MS = 7 * 86_400_000;
export const CONCISE_MARKER = "[clyde-concise]";

const ID_RE = /^[a-z0-9][a-z0-9_-]{3,63}$/i;
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
const ERROR_LINE_RE = /\b([A-Za-z]*Error|failed|failure|fatal|exception|panic|traceback|enoent|eacces|eperm|denied|refused|timed?\s*out|segfault|killed)\b|^(?:✖|FAIL\b|ERR!|E\s+|[✗✘])/i;
const SUMMARY_LINE_RE = /^(?:ℹ\s*(?:tests|pass|fail|cancelled|skipped|duration)|Tests?:|Test Suites?:|Ran \d+ tests|ok\s*\|\s*\d+\s*passed|FAILED\b|PASSED\b|Summary:|\d+\s+(?:passed|failed|errors?)\b)/i;
const WARN_LINE_RE = /\b(warn(?:ing)?|deprecated)\b/i;

export type EvidenceMeta = {
  id: string;
  tool: string;
  command?: string;
  exitCode?: number;
  /** How it ended when there's no exit code to go by, such as "interrupted". */
  status?: string;
  isError: boolean;
  createdAt: string;
  totalChars: number;
  totalBytes: number;
  totalLines: number;
  stderrChars: number;
  stderrBytes: number;
  stderrLines: number;
  existingPath?: string;
};

export type CompactInput = {
  text: string;
  stderr?: string;
  exitCode?: number;
  isError?: boolean;
  /** Said in place of an exit code when there is none, such as "interrupted". */
  status?: string;
  toolName?: string;
  command?: string;
  maxChars?: number;
  evidenceDir: string;
  existingPath?: string;
  preserveMcpHeaders?: boolean;
  now?: () => number;
};

export type CompactResult = {
  compacted: boolean;
  text: string;
  id?: string;
  evidencePath?: string;
  stderrPath?: string;
  totalChars: number;
  totalBytes: number;
  totalLines: number;
  findings: string[];
  saveError?: string;
};

export type ReadEvidenceOptions = {
  offset?: number;
  limit?: number;
  tail?: number;
  grep?: string;
  stderr?: boolean;
  full?: boolean;
};

export type ReadEvidenceResult = {
  id: string;
  path: string;
  stream: "stdout" | "stderr";
  totalChars: number;
  totalBytes: number;
  totalLines: number;
  offset: number;
  returnedChars: number;
  hasMore: boolean;
  nextOffset: number | null;
  matchCount?: number;
  text: string;
  meta: EvidenceMeta | null;
};

export function evidenceDirFor(homeDir: string): string {
  return join(homeDir, "tool-output");
}

export function clampMaxChars(raw?: number | string | null): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_MAX_CHARS;
  return Math.max(MIN_MAX_CHARS, Math.min(MAX_MAX_CHARS, Math.floor(n)));
}

export function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  if (text.endsWith("\n")) lines--;
  return Math.max(1, lines);
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Slices a prefix without ever splitting a UTF-16 surrogate pair; prefers snapping to a nearby newline. */
export function sliceHeadSafe(text: string, maxUnits: number, snapNewline = true): string {
  if (maxUnits <= 0 || !text) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end--;
  }
  if (snapNewline && end >= 80) {
    const floor = Math.floor(end * 0.82);
    const nl = text.lastIndexOf("\n", end);
    if (nl >= floor) end = nl;
  }
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end--;
  }
  return text.slice(0, end);
}

/** Slices a suffix without ever splitting a UTF-16 surrogate pair; prefers snapping to a nearby newline. */
export function sliceTailSafe(text: string, maxUnits: number, snapNewline = true): string {
  if (maxUnits <= 0 || !text) return "";
  if (text.length <= maxUnits) return text;
  let start = text.length - maxUnits;
  if (start > 0 && start < text.length && isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    start++;
  }
  if (snapNewline && maxUnits >= 80) {
    const ceil = Math.min(text.length, start + Math.floor(maxUnits * 0.18));
    const nl = text.indexOf("\n", start);
    if (nl >= 0 && nl < ceil) start = nl + 1;
  }
  if (start > 0 && start < text.length && isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    start++;
  }
  if (start === text.length && text.length >= 2 && isHighSurrogate(text.charCodeAt(text.length - 2)) && isLowSurrogate(text.charCodeAt(text.length - 1))) {
    start = text.length - 2;
  }
  return text.slice(start);
}

/** Slices an arbitrary [offset, offset+limit) window without emitting lone surrogates at either edge. */
export function sliceWindowSafe(text: string, offset: number, limit: number): { slice: string; start: number; end: number } {
  const safeOffset = Number.isFinite(offset) ? offset : 0;
  const safeLimit = Number.isFinite(limit) ? limit : 0;
  const clamped = Math.min(Math.max(0, Math.floor(safeOffset)), text.length);
  if (!text || safeLimit <= 0) return { slice: "", start: clamped, end: clamped };
  let start = clamped;
  if (start > 0 && start < text.length && isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    start++;
  }
  if (start >= text.length) return { slice: "", start: text.length, end: text.length };
  let end = Math.min(text.length, start + Math.max(1, Math.floor(safeLimit)));
  if (end > start && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end--;
  }
  // Guarantee forward progress: if limit=1 lands on a UTF-16 surrogate pair, advance across that single complete code point.
  if (end === start && start + 1 < text.length && isHighSurrogate(text.charCodeAt(start)) && isLowSurrogate(text.charCodeAt(start + 1))) {
    end = start + 2;
  }
  return { slice: text.slice(start, end), start, end };
}

/** Extracts high-signal failure/summary/warning lines with 1-based line numbers, capped and deduplicated. */
export function extractFindings(text: string, isError: boolean, maxLines?: number, maxChars?: number): string[] {
  return findKeyLines(text, isError, maxLines, maxChars).lines;
}

/** The same lines, and how many different ones there are in all, so a capped list can say what it leaves out. */
export function findKeyLines(text: string, isError: boolean, maxLines = isError ? 10 : 5, maxChars = isError ? 900 : 450): { lines: string[]; total: number } {
  if (!text || maxLines <= 0 || maxChars <= 0) return { lines: [], total: 0 };
  const rawLines = text.split(/\r?\n/);
  const errors: string[] = [];
  const summaries: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  const push = (bucket: string[], idx: number, line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const norm = trimmed.replace(/\s+/g, " ");
    if (seen.has(norm)) return;
    seen.add(norm);
    // The rest are only counted.
    if (bucket.length >= maxLines) return;
    const clipped = norm.length > 180 ? `${sliceHeadSafe(norm, 179, false)}…` : norm;
    bucket.push(`L${idx + 1}: ${clipped}`);
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line) continue;
    if (line.length > 4000) {
      // Inspect bounded head/tail excerpts so single-line minified JSON/JS errors still surface.
      const probe = `${sliceHeadSafe(line, 1500, false)}\n${sliceTailSafe(line, 1500, false)}`;
      const m = ERROR_LINE_RE.exec(probe) ?? SUMMARY_LINE_RE.exec(probe);
      if (m) {
        const at = Math.max(0, m.index - 40);
        const excerpt = sliceWindowSafe(probe, at, 180).slice;
        push(ERROR_LINE_RE.test(excerpt) ? errors : summaries, i, excerpt);
      }
      continue;
    }
    if (ERROR_LINE_RE.test(line)) push(errors, i, line);
    else if (SUMMARY_LINE_RE.test(line)) push(summaries, i, line);
    else if (WARN_LINE_RE.test(line)) push(warnings, i, line);
  }

  const ordered = isError ? [...errors, ...summaries, ...warnings] : [...summaries, ...errors, ...warnings];
  const out: string[] = [];
  let used = 0;
  for (const item of ordered) {
    if (out.length >= maxLines) break;
    const add = item.length + (out.length ? 1 : 0);
    if (used + add > maxChars) break;
    out.push(item);
    used += add;
  }
  return { lines: out, total: seen.size };
}

/** "Key findings:", or "Key findings (9 of 60):" when some are left out. */
export const keyLinesTitle = (name: string, shown: number, total: number) => (total > shown ? `${name} (${shown} of ${total}):` : `${name}:`);

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best effort if dir is owned by another user or read-only.
  }
}

/** Prunes oldest evidence files beyond MAX_EVIDENCE_FILES or MAX_EVIDENCE_AGE_MS. Best effort; never throws. */
export function pruneEvidence(dir: string, nowMs = Date.now(), maxFiles = MAX_EVIDENCE_FILES, maxAgeMs = MAX_EVIDENCE_AGE_MS): void {
  try {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir);
    const ids = new Map<string, number>();
    for (const name of entries) {
      const m = /^([a-z0-9][a-z0-9_-]{3,63})(?:\.meta\.json|\.stderr\.txt|\.txt)$/i.exec(name);
      if (!m) continue;
      const id = m[1];
      try {
        const mtime = statSync(join(dir, name)).mtimeMs;
        const prev = ids.get(id) ?? 0;
        if (mtime > prev) ids.set(id, mtime);
      } catch {
        // Ignore racing deletes.
      }
    }
    const sorted = [...ids.entries()].sort((a, b) => b[1] - a[1]);
    for (let i = 0; i < sorted.length; i++) {
      const [id, mtime] = sorted[i];
      if (i < maxFiles && nowMs - mtime <= maxAgeMs) continue;
      for (const suffix of [".txt", ".stderr.txt", ".meta.json"]) {
        try {
          rmSync(join(dir, `${id}${suffix}`), { force: true });
        } catch {
          // Ignore individual unlink failures.
        }
      }
    }
  } catch {
    // Never let cleanup disrupt tool output.
  }
}

function saveEvidenceFiles(
  evidenceDir: string,
  text: string,
  stderr: string,
  metaBase: Omit<EvidenceMeta, "id" | "createdAt">,
  nowMs: number,
): { id: string; evidencePath: string; stderrPath?: string } {
  ensurePrivateDir(evidenceDir);
  const id = `${nowMs.toString(36)}-${randomBytes(4).toString("hex")}`;
  const evidencePath = join(evidenceDir, `${id}.txt`);
  const hasSeparateStderr = Boolean(text && stderr);
  const mainBody = text || stderr;
  writeWhole(evidencePath, mainBody, 0o600);
  let stderrPath: string | undefined;
  if (hasSeparateStderr) {
    stderrPath = join(evidenceDir, `${id}.stderr.txt`);
    writeWhole(stderrPath, stderr, 0o600);
  }
  const meta: EvidenceMeta = {
    id,
    createdAt: new Date(nowMs).toISOString(),
    ...metaBase,
  };
  writeWhole(join(evidenceDir, `${id}.meta.json`), JSON.stringify(meta, null, 2) + "\n", 0o600);
  pruneEvidence(evidenceDir, nowMs);
  return { id, evidencePath, ...(stderrPath ? { stderrPath } : {}) };
}

/** Extracts Clyde MCP protocol header (retrieval/Remembered/Registered) and trailing feedback/reminder lines. */
function splitMcpEnvelope(text: string): { pinnedHead: string; pinnedTail: string; body: string } {
  const lines = text.split(/\r?\n/);
  let start = 0;
  const headLines: string[] = [];
  if (lines.length && /^(?:retrieval [0-9a-f-]{36}|Remembered \S+\.|(?:Registered|Welcome back,) \w|\d+ open quests\b)/.test(lines[0])) {
    headLines.push(lines[0]);
    start = 1;
  }
  let end = lines.length;
  // Ignore trailing blank lines so a trailing "\n" or "\r\n" never prevents matching the feedback footer.
  while (end > start && !lines[end - 1].trim()) end--;
  const tailLines: string[] = [];
  while (end > start) {
    const candidate = lines[end - 1];
    if (/^(?:After using these, call feedback\(|Reminder: no feedback yet for retrieval |Call feedback\()/.test(candidate)) {
      tailLines.unshift(candidate);
      end--;
    } else if (!candidate.trim() && tailLines.length) {
      end--;
    } else {
      break;
    }
  }
  return {
    pinnedHead: headLines.join("\n"),
    pinnedTail: tailLines.join("\n"),
    body: lines.slice(start, end).join("\n"),
  };
}

/** Keeps the start of a text and says so when the rest had to go. */
function clipMarked(text: string, room: number): string {
  const note = "\n[... cut to fit ...]";
  return text.length <= room ? text : room > note.length ? sliceHeadSafe(text, room - note.length, false) + note : "";
}

/** Compacts noisy tool output into a bounded concise preview while saving 100% raw output privately on disk. */
export function compactOutput(input: CompactInput): CompactResult {
  const maxChars = clampMaxChars(input.maxChars);
  let stdout = input.text ?? "";
  const stderr = input.stderr ?? "";
  let externalOnlyPath: string | undefined;
  let externalSizeBytes: number | undefined;

  // When Claude Code already persisted huge output to existingPath, import its true complete bytes (up to 20 MiB)
  // so `<id>.txt` is never a silent preview-only copy. If unreadable, fail open (never truncate inline output into a missing file);
  // if >20 MiB, link directly to existingPath and still persist any non-empty stderr privately so stderr is never lost.
  if (input.existingPath) {
    try {
      const st = statSync(input.existingPath);
      if (st.isFile() && st.size <= MAX_IMPORT_BYTES) {
        stdout = readFileSync(input.existingPath, "utf8");
      } else if (st.isFile()) {
        externalOnlyPath = input.existingPath;
        externalSizeBytes = st.size;
      } else {
        const rawCombined = stdout && stderr ? `${stdout}\n${stderr}` : stdout || stderr;
        return {
          compacted: false,
          text: rawCombined,
          totalChars: rawCombined.length,
          totalBytes: Buffer.byteLength(rawCombined, "utf8"),
          totalLines: countLines(rawCombined),
          findings: extractFindings(rawCombined, Boolean(input.isError || (input.exitCode !== undefined && input.exitCode !== 0))),
          saveError: `existingPath is not a regular file: ${input.existingPath}`,
        };
      }
    } catch (e) {
      const rawCombined = stdout && stderr ? `${stdout}\n${stderr}` : stdout || stderr;
      return {
        compacted: false,
        text: rawCombined,
        totalChars: rawCombined.length,
        totalBytes: Buffer.byteLength(rawCombined, "utf8"),
        totalLines: countLines(rawCombined),
        findings: extractFindings(rawCombined, Boolean(input.isError || (input.exitCode !== undefined && input.exitCode !== 0))),
        saveError: e instanceof Error ? e.message : String(e),
      };
    }
  }

  const combined = stdout && stderr ? `${stdout}\n${stderr}` : stdout || stderr;
  const totalChars = combined.length;
  const totalBytes = Buffer.byteLength(combined, "utf8");
  const totalLines = countLines(combined);
  const isError = Boolean(input.isError || (input.exitCode !== undefined && input.exitCode !== 0));
  const { lines: findings, total: findingsTotal } = findKeyLines(combined, isError);

  if (totalChars <= maxChars && !externalOnlyPath) {
    return { compacted: false, text: combined, totalChars, totalBytes, totalLines, findings };
  }

  const nowMs = input.now?.() ?? Date.now();
  let id: string | undefined;
  let evidencePath: string | undefined;
  let stderrPath: string | undefined;
  if (!externalOnlyPath) {
    try {
      const saved = saveEvidenceFiles(
        input.evidenceDir,
        stdout,
        stderr,
        {
          tool: input.toolName ?? "tool",
          ...(input.command ? { command: input.command.slice(0, 500) } : {}),
          ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          isError,
          totalChars,
          totalBytes,
          totalLines,
          stderrChars: stderr.length,
          stderrBytes: Buffer.byteLength(stderr, "utf8"),
          stderrLines: countLines(stderr),
          ...(input.existingPath ? { existingPath: input.existingPath } : {}),
        },
        nowMs,
      );
      ({ id, evidencePath, stderrPath } = saved);
    } catch (e) {
      // Fail-open: never silently lose output if full evidence could not be persisted.
      return {
        compacted: false,
        text: combined,
        totalChars,
        totalBytes,
        totalLines,
        findings,
        saveError: e instanceof Error ? e.message : String(e),
      };
    }
  } else if (stderr) {
    // Huge (>20 MiB) persisted stdout file stays external, but preserve any separate stderr privately so nothing is lost.
    try {
      const savedErr = saveEvidenceFiles(
        input.evidenceDir,
        "",
        stderr,
        {
          tool: input.toolName ?? "tool",
          ...(input.command ? { command: input.command.slice(0, 500) } : {}),
          ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          isError,
          totalChars: stderr.length,
          totalBytes: Buffer.byteLength(stderr, "utf8"),
          totalLines: countLines(stderr),
          stderrChars: stderr.length,
          stderrBytes: Buffer.byteLength(stderr, "utf8"),
          stderrLines: countLines(stderr),
          existingPath: externalOnlyPath,
        },
        nowMs,
      );
      id = savedErr.id;
      stderrPath = savedErr.evidencePath;
    } catch (e) {
      return {
        compacted: false,
        text: combined,
        totalChars,
        totalBytes,
        totalLines,
        findings,
        saveError: e instanceof Error ? e.message : String(e),
      };
    }
  }

  const statusTag = input.status !== undefined ? input.status : input.exitCode !== undefined
    ? `exit ${input.exitCode}${isError ? " (FAILED)" : ""}`
    : isError ? "FAILED" : "ok";
  const toolTag = input.toolName ? ` ${input.toolName}` : "";
  const streamDetail = stdout && stderr
    ? `stdout ${stdout.length.toLocaleString("en-US")} + stderr ${stderr.length.toLocaleString("en-US")} chars`
    : `${stdout ? "" : "stderr "}${totalChars.toLocaleString("en-US")} chars`;
  const reportedBytes = externalSizeBytes ?? totalBytes;
  const sizeNote = externalSizeBytes !== undefined
    ? `${reportedBytes.toLocaleString("en-US")} bytes on disk; preview ${totalChars.toLocaleString("en-US")} chars`
    : `${streamDetail} (${totalLines} lines, ${totalBytes.toLocaleString("en-US")} bytes)`;
  const header = `${CONCISE_MARKER}${toolTag} · ${statusTag} · ${sizeNote}`;
  const footerLines = externalOnlyPath
    ? [
      `Full output: ${externalOnlyPath}`,
      ...(stderrPath ? [`Full stderr: ${stderrPath}`] : []),
      ...(stderrPath && id
        ? [`Inspect: use Read on ${externalOnlyPath} (>20 MiB); stderr: ./desk output ${id} --full`]
        : [`Inspect: use Read on ${externalOnlyPath} (complete output exceeds 20 MiB inline import limit).`]),
    ]
    : [
      `Full output: ${evidencePath}${input.existingPath ? ` (original: ${input.existingPath})` : ""}`,
      ...(stderrPath ? [`Full stderr: ${stderrPath}`] : []),
      `Inspect: ./desk output ${id} [--offset 0 --limit 8000 | --tail 80 | --grep PATTERN | --full${stderrPath ? " | --stderr" : ""}]`,
    ];
  const footer = footerLines.join("\n");

  const fixedOverhead = header.length + footer.length + 4; // "\n\n" between sections
  const avail = Math.max(0, maxChars - fixedOverhead);
  if (avail < 80) {
    // Extremely tight budget: put `./desk output <id>` before long file paths so retrieval ID is never clipped off.
    const minimal = externalOnlyPath
      ? `${header}\noutput omitted — full output: ${externalOnlyPath}`
      : `${header}\noutput omitted — Inspect: ./desk output ${id}${stderrPath ? " [--stderr]" : ""}\nFull output: ${evidencePath}`;
    return {
      compacted: true,
      text: sliceHeadSafe(minimal, maxChars, false),
      ...(id ? { id } : {}),
      ...(evidencePath ? { evidencePath } : externalOnlyPath ? { evidencePath: externalOnlyPath } : {}),
      ...(stderrPath ? { stderrPath } : {}),
      totalChars,
      totalBytes,
      totalLines,
      findings,
    };
  }

  const sections: string[] = [];
  let remaining = avail;

  // Preserve Clyde MCP protocol headers/footers verbatim when requested.
  let workBody = combined;
  let pinnedHead = "";
  let pinnedTail = "";
  if (input.preserveMcpHeaders) {
    const split = splitMcpEnvelope(combined);
    let keepHead = false;
    let keepTail = false;
    if (split.pinnedHead && split.pinnedHead.length + 2 < remaining) {
      pinnedHead = split.pinnedHead;
      remaining -= pinnedHead.length + 2;
      keepHead = true;
    }
    if (split.pinnedTail && split.pinnedTail.length + 2 < remaining) {
      pinnedTail = split.pinnedTail;
      remaining -= pinnedTail.length + 2;
      keepTail = true;
    }
    workBody = [keepHead ? "" : split.pinnedHead, split.body, keepTail ? "" : split.pinnedTail].filter(Boolean).join("\n");
  }

  // On failure with separate stderr, prioritize a concise stderr block so error details are never drowned out.
  let stderrBlock = "";
  if (isError && stdout && stderr) {
    const stdoutReserve = Math.min(stdout.length + 40, Math.floor(remaining * 0.55));
    const stderrBudget = Math.min(Math.max(Math.floor(remaining * 0.35), remaining - stdoutReserve), Math.max(900, remaining - stdoutReserve));
    const label = "Stderr:\n", cutNote = (n: number) => `[... omitted ${n.toLocaleString("en-US")} chars of stderr ...]`;
    if (stderr.length <= stderrBudget - label.length) {
      if (stderr.trim()) stderrBlock = `${label}${stderr.trimEnd()}`;
    } else {
      // The note counts toward the budget. Without room for an excerpt it stands alone.
      const room = stderrBudget - label.length - cutNote(stderr.length).length - 1;
      const excerpt = room >= 40 ? sliceTailSafe(stderr, room, true).trimEnd() : "";
      const omitted = stderr.trimEnd().length - excerpt.length;
      stderrBlock = excerpt ? `${label}${cutNote(omitted)}\n${excerpt}` : `${label}${cutNote(stderr.length)}`;
    }
    if (stderrBlock) remaining = Math.max(0, remaining - stderrBlock.length - 2);
    workBody = stdout;
  }

  // Allocate head + tail preview from remaining budget (reserve space for separator & findings).
  const findingsMax = findings.length ? Math.min(Math.floor(remaining * (isError ? 0.25 : 0.16)), isError ? 800 : 420) : 0;
  const counted = `Key findings: ${findingsTotal} matching lines in the full output.`;
  let findingsBlock = "";
  const kept: string[] = [];
  if (findingsMax >= 60) {
    let len = keyLinesTitle("Key findings", findings.length, findingsTotal + 1).length + 1;
    for (const f of findings) {
      if (len + f.length + 1 > findingsMax) break;
      kept.push(f);
      len += f.length + 1;
    }
    findingsBlock = kept.length ? `${keyLinesTitle("Key findings", kept.length, findingsTotal)}\n${kept.join("\n")}` : counted;
  }

  const sepNoteReserve = 100;
  const bodyBudget = Math.max(0, remaining - (findingsBlock ? findingsBlock.length + 2 : 0) - sepNoteReserve);
  const headShare = isError ? 0.35 : input.preserveMcpHeaders ? 0.65 : 0.55;
  const headBudget = Math.floor(bodyBudget * headShare);
  const tailBudget = Math.max(0, bodyBudget - headBudget);

  let bodySection = "";
  if (workBody.length <= bodyBudget) {
    bodySection = workBody;
  } else {
    const head = sliceHeadSafe(workBody, headBudget, true);
    const tail = sliceTailSafe(workBody, tailBudget, true);
    // Avoid overlapping head and tail if snapping/short body made them meet.
    if (head.length + tail.length >= workBody.length) {
      bodySection = sliceHeadSafe(workBody, bodyBudget, false);
    } else {
      const omitted = workBody.length - head.length - tail.length;
      // Here stderr follows stdout, so whatever the tail doesn't reach of it is cut.
      const cutErr = stderr && workBody === combined ? Math.min(omitted, Math.max(0, stderr.length - tail.length)) : 0;
      const ofErr = !cutErr ? "" : cutErr === omitted ? " of stderr" : `, ${cutErr.toLocaleString("en-US")} of them stderr`;
      const mid = `\n… [omitted ${omitted.toLocaleString("en-US")} chars${ofErr}; see full output below] …\n`;
      bodySection = `${head}${mid}${tail}`;
    }
  }

  // Drop findings block if every finding line is already visible verbatim in head/tail/stderr.
  if (kept.length) {
    const shown = `${pinnedHead}\n${stderrBlock}\n${bodySection}\n${pinnedTail}`;
    const novel = kept.filter((line) => {
      const textOnly = line.replace(/^L\d+:\s*/, "").replace(/…$/, "");
      return textOnly.length >= 8 && !shown.includes(textOnly.slice(0, Math.min(textOnly.length, 60)));
    });
    // With every listed line already in view, others may still be cut, so their number stays.
    const capped = findingsTotal > kept.length;
    findingsBlock = novel.length ? `${keyLinesTitle("Key findings", novel.length, capped ? findingsTotal : 0)}\n${novel.join("\n")}` : capped ? counted : "";
  }

  sections.push(header);
  if (pinnedHead) sections.push(pinnedHead);
  if (stderrBlock) sections.push(stderrBlock);
  if (findingsBlock) sections.push(findingsBlock);
  if (bodySection) sections.push(bodySection);
  if (pinnedTail) sections.push(pinnedTail);
  sections.push(footer);

  let preview = sections.join("\n\n");
  if (preview.length > maxChars) {
    // Hard cap guarantee: clip only non-pinned middle body so header, pinned MCP envelope, and footer stay intact.
    const headParts = [header, ...(pinnedHead ? [pinnedHead] : [])];
    const tailParts = [...(pinnedTail ? [pinnedTail] : []), footer];
    const headFixed = headParts.join("\n\n");
    const tailFixed = tailParts.join("\n\n");
    const room = maxChars - headFixed.length - tailFixed.length - 4;
    const middleParts = [stderrBlock, findingsBlock, bodySection].filter(Boolean);
    if (room >= 0) {
      const clippedMid = clipMarked(middleParts.join("\n\n"), room);
      preview = clippedMid ? `${headFixed}\n\n${clippedMid}\n\n${tailFixed}` : `${headFixed}\n\n${tailFixed}`;
    } else {
      const mustKeep = header.length + footer.length + 4;
      const fallbackRoom = Math.max(0, maxChars - mustKeep);
      const fallbackMid = clipMarked([pinnedHead, ...middleParts, pinnedTail].filter(Boolean).join("\n\n"), fallbackRoom);
      preview = fallbackMid ? `${header}\n\n${fallbackMid}\n\n${footer}` : sliceHeadSafe(`${header}\n${footer}`, maxChars, false);
    }
  }

  return {
    compacted: true,
    text: preview,
    ...(id ? { id } : {}),
    ...(evidencePath ? { evidencePath } : externalOnlyPath ? { evidencePath: externalOnlyPath } : {}),
    ...(stderrPath ? { stderrPath } : {}),
    totalChars,
    totalBytes,
    totalLines,
    findings,
  };
}

/** Validates an evidence ID strictly and resolves its file inside evidenceDir (blocks traversal & symlink escapes). */
export function resolveEvidenceFile(evidenceDir: string, id: string, stream: "stdout" | "stderr" = "stdout"): string {
  const clean = id.trim();
  if (!ID_RE.test(clean)) throw new Error(`Invalid evidence id: ${id}`);
  if (!existsSync(evidenceDir)) throw new Error(`No saved output found for ${clean}.`);
  const root = realpathSync(evidenceDir);
  const suffix = stream === "stderr" ? ".stderr.txt" : ".txt";
  const candidate = resolve(root, `${clean}${suffix}`);
  if (!candidate.startsWith(root + sep)) throw new Error(`Invalid evidence id: ${id}`);
  if (!existsSync(candidate)) throw new Error(`Saved ${stream} output not found for ${clean}.`);
  const real = realpathSync(candidate);
  if (!real.startsWith(root + sep)) throw new Error(`Refused to read path outside tool-output directory.`);
  return real;
}

export function readEvidence(evidenceDir: string, id: string, opts: ReadEvidenceOptions = {}): ReadEvidenceResult {
  const clean = id.trim();
  const stream: "stdout" | "stderr" = opts.stderr ? "stderr" : "stdout";
  const filePath = resolveEvidenceFile(evidenceDir, clean, stream);
  const raw = readFileSync(filePath, "utf8");
  const totalChars = raw.length;
  const totalBytes = Buffer.byteLength(raw, "utf8");
  const totalLines = countLines(raw);

  let meta: EvidenceMeta | null = null;
  try {
    const root = realpathSync(evidenceDir);
    const metaPath = resolve(root, `${clean}.meta.json`);
    if (metaPath.startsWith(root + sep) && existsSync(metaPath)) {
      const realMeta = realpathSync(metaPath);
      if (realMeta.startsWith(root + sep)) meta = JSON.parse(readFileSync(realMeta, "utf8")) as EvidenceMeta;
    }
  } catch {
    meta = null;
  }

  const limit = opts.full
    ? MAX_READ_LIMIT
    : Math.max(1, Math.min(MAX_READ_LIMIT, Math.floor(opts.limit ?? DEFAULT_READ_LIMIT)));

  if (opts.grep !== undefined) {
    const pat = opts.grep;
    if (!pat) throw new Error("--grep needs a non-empty pattern.");
    let matcher: (line: string) => boolean;
    const suspiciousRegex = pat.length > 200 || /([+*?]|{\d+,?\d*})\s*\)?\s*[+*?{]/.test(pat);
    if (suspiciousRegex) {
      const lower = pat.toLowerCase();
      matcher = (line) => line.toLowerCase().includes(lower);
    } else {
      try {
        const re = new RegExp(pat, "i");
        matcher = (line) => re.test(line);
      } catch {
        const lower = pat.toLowerCase();
        matcher = (line) => line.toLowerCase().includes(lower);
      }
    }
    const allLines = raw.split(/\r?\n/);
    const matched: string[] = [];
    for (let i = 0; i < allLines.length; i++) {
      if (matcher(allLines[i])) matched.push(`L${i + 1}: ${allLines[i]}`);
    }
    const joined = matched.join("\n");
    const { slice, start, end } = sliceWindowSafe(joined, opts.offset ?? 0, limit);
    return {
      id: clean,
      path: filePath,
      stream,
      totalChars,
      totalBytes,
      totalLines,
      offset: start,
      returnedChars: slice.length,
      hasMore: end < joined.length,
      nextOffset: end < joined.length ? end : null,
      matchCount: matched.length,
      text: slice,
      meta,
    };
  }

  if (opts.tail !== undefined) {
    const n = Math.max(1, Math.min(10_000, Math.floor(opts.tail)));
    // Scan backwards directly in raw so offsets are exact for both LF and CRLF files.
    let endIdx = raw.length;
    if (endIdx > 0 && raw.charCodeAt(endIdx - 1) === 10) {
      endIdx--;
      if (endIdx > 0 && raw.charCodeAt(endIdx - 1) === 13) endIdx--;
    }
    let pos = endIdx;
    let newlinesSeen = 0;
    while (pos > 0) {
      const nl = raw.lastIndexOf("\n", pos - 1);
      if (nl < 0) {
        pos = 0;
        break;
      }
      newlinesSeen++;
      if (newlinesSeen >= n) {
        pos = nl + 1;
        break;
      }
      pos = nl;
    }
    const tailSlice = raw.slice(pos, endIdx);
    const clipped = tailSlice.length > limit;
    const text = clipped ? sliceTailSafe(tailSlice, limit, true) : tailSlice;
    const returnedOffset = Math.max(0, endIdx - text.length);
    return {
      id: clean,
      path: filePath,
      stream,
      totalChars,
      totalBytes,
      totalLines,
      offset: returnedOffset,
      returnedChars: text.length,
      hasMore: clipped,
      nextOffset: clipped ? pos : null,
      text,
      meta,
    };
  }

  const { slice, start, end } = sliceWindowSafe(raw, opts.offset ?? 0, limit);
  const hasMore = end < totalChars;
  return {
    id: clean,
    path: filePath,
    stream,
    totalChars,
    totalBytes,
    totalLines,
    offset: start,
    returnedChars: slice.length,
    hasMore,
    nextOffset: hasMore ? end : null,
    text: slice,
    meta,
  };
}

export function listEvidence(evidenceDir: string, limit = 20): EvidenceMeta[] {
  if (!existsSync(evidenceDir)) return [];
  const root = realpathSync(evidenceDir);
  const items: EvidenceMeta[] = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith(".meta.json")) continue;
    try {
      const real = realpathSync(join(root, name));
      if (!real.startsWith(root + sep)) continue;
      const parsed = JSON.parse(readFileSync(real, "utf8")) as EvidenceMeta;
      if (parsed && typeof parsed.id === "string" && ID_RE.test(parsed.id)) items.push(parsed);
    } catch {
      // Ignore corrupt or escaping metadata files.
    }
  }
  items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return items.slice(0, Math.max(1, Math.min(100, limit)));
}

const READ_TOOLS = new Set(["cat", "head", "tail", "sed", "awk", "gawk", "grep", "egrep", "fgrep", "rg", "jq", "wc", "less", "more", "bat", "nl", "cut"]);
const PIPE_FILTERS = new Set(["head", "tail", "sed", "awk", "gawk", "grep", "egrep", "fgrep", "rg", "jq", "wc", "cut", "sort", "uniq", "tr", "cat", "nl"]);
const RUNTIME_BINS = new Set(["node", "nodejs", "orca", "electron", "tsx", "bun", "deno"]);
const CONCISE_HEADER_RE = /^(?:Exit code \d+\r?\n)?\[clyde-concise\](?: \S+)? · /;

function unwrapEnvPrefix(words: { text: string }[]): { text: string }[] {
  let i = 0;
  if (words[0] && basename(words[0].text).toLowerCase() === "env") {
    i = 1;
    while (i < words.length) {
      const t = words[i].text;
      if (t === "--") { i++; break; }
      if (t === "-u" || t === "-C" || t === "-P" || t === "-a" || t === "--unset" || t === "--chdir" || t === "--argv0") { i += 2; continue; }
      if (t.startsWith("-") || /^[A-Za-z_]\w*=/.test(t)) { i++; continue; }
      break;
    }
  }
  return words.slice(i);
}

/** The options of a `./desk run`, up to the command it runs. */
function runOptions(args: { text: string }[]): { json: boolean; maxChars?: number } {
  let json = false, maxChars: number | undefined;
  for (let i = 0; i < args.length && args[i].text !== "--" && args[i].text !== "--sh"; i++) {
    if (args[i].text === "--json") json = true;
    else if (args[i].text === "--max-chars") maxChars = clampMaxChars(args[++i]?.text);
    else if (args[i].text === "--cwd") i++;
  }
  return { json, ...(maxChars === undefined ? {} : { maxChars }) };
}

/** True when a Bash command's output should reach the chat as it is: saved evidence read on purpose, what `./desk run` already
 * shortened, or an explicit opt-out. What a later command in a pipeline prints is shortened like any other output. */
export function shouldBypassBashCompaction(command: string, output: string, evidenceDir: string): boolean {
  if (process.env.CLYDE_RAW_OUTPUT === "1") return true;
  if (/^\s*(?:(?:export\s+)?CLYDE_RAW_OUTPUT=1(?:\s|$|[;&|])|(?:env\s+)?(?:[A-Za-z_]\w*=\S+\s+)*CLYDE_RAW_OUTPUT=1\s)/.test(command)) return true;
  const shortened = CONCISE_HEADER_RE.test(output);
  if (!command.trim()) return shortened;
  try {
    const parsed = commands(command).filter((c) => c.words.length > 0 && c.words[0].text !== "cd");
    if (!parsed.length) return shortened;
    /** The words after `./desk`, or after the script it stands for. */
    const deskArgs = (rawWords: { text: string }[]): { text: string }[] => {
      const words = unwrapEnvPrefix(rawWords);
      if (!words.length) return [];
      const bin = basename(words[0].text).toLowerCase();
      if (bin === "desk") return words.slice(1);
      const botIdx = RUNTIME_BINS.has(bin) ? words.findIndex((w, idx) => idx > 0 && /(?:^|\/)core\/bot\.ts$/i.test(w.text)) : -1;
      return botIdx > 0 ? words.slice(botIdx + 1) : [];
    };
    const isEvidenceReadCall = (rawWords: { text: string }[]) => {
      const words = unwrapEnvPrefix(rawWords);
      if (!words.length) return false;
      const bin = basename(words[0].text).toLowerCase();
      if (!READ_TOOLS.has(bin)) return false;
      const normDir = evidenceDir ? evidenceDir.replace(/\/+$/, "") : "";
      return words.slice(1).some((w) => {
        if (w.text.startsWith("-")) return false;
        if (normDir && (w.text === normDir || w.text.startsWith(`${normDir}/`))) return true;
        return /(?:^|~\/|\/)\.clyde\/orca\/tool-output(?:\/|$)/.test(w.text);
      });
    };
    const first = parsed[0], [sub, ...args] = deskArgs(first.words);
    if (sub?.text === "run") {
      if (parsed.length > 1) return false;
      const { json, maxChars } = runOptions(args);
      return shortened || json || /^Exit code \d/.test(output) || (maxChars !== undefined && output.length <= maxChars);
    }
    if (shortened) return true;
    if (sub?.text === "output" || isEvidenceReadCall(first.words)) {
      return parsed.length === 1 || (output.length <= DEFAULT_MAX_CHARS
        && parsed.slice(1).every((c) => c.stdin && "pipe" in c.stdin && PIPE_FILTERS.has(basename(c.words[0].text).toLowerCase())));
    }
  } catch {
    // Unparseable command falls back safely to non-bypass (do not accidentally disable compaction).
  }
  return shortened;
}

/** Recognizes Clyde's own MCP tool names across direct, plugin, and slotted Orca bridge registrations. */
export const CLYDE_MCP_TOOL_RE = /^mcp__(clyde|memory|plugin_[a-z0-9-]*_?clyde|claude_ai_clyde|orca_clyde(?:_[0-9a-f]{4,16})?)__/i;
