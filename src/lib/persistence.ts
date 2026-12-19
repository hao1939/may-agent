import { type TSchema } from "typebox";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  existsSync,
  linkSync,
  readSync,
  renameSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import type { CompactionInfo } from "@may-agent/sdk/runtime";

import {
  addSessionBashProcessGroup,
  ensureSessionDir,
  readSessionBashProcessGroups,
  removeSessionBashProcessGroup,
  sessionDir,
  type PersistedBashProcessGroups,
  type SessionKind,
  type TaskBinding,
} from "@may-agent/sdk/runtime";
import { currentProcessInstance, isProcessInstanceAlive, type PersistedProcessInstance } from "./process-identity.js";
// DB writes removed from RegistryStore — handled by DbWriter subscriber via EventBus.
import { log } from "@may-agent/sdk/runtime";
import type { ToolPolicy } from "./agent-execution.js";

export type { ToolPolicy } from "./agent-execution.js";

export {
  addSessionBashProcessGroup,
  ensureSessionDir,
  readSessionBashProcessGroups,
  removeSessionBashProcessGroup,
  sessionDir,
  type PersistedBashProcessGroups,
  type SessionKind,
  type TaskBinding,
};

/** Serializable session record stored as meta.json per session directory. */
export interface PersistedSession {
  agent: string;
  /** Native file header identity; absent for historical raw-message transcripts. */
  piSessionId?: string;
  piRange?: { scope: string; start: number; end?: number; digest?: string };
  /** Selected installation-relative folder; null is programmatic, absent is legacy/unknown. */
  agentRelativeDir?: string | null;
  /** Explicit programmatic installation owner; absent on legacy sessions. */
  agentHostIdentity?: string | null;
  task: string;
  status: "running" | "done" | "error" | "interrupted" | "idle";
  startedAt: number;
  endedAt?: number;
  error?: string;
  parentSessionId?: string;
  workflowRunId?: string;
  stepLabel?: string;
  /** Source tag indicating how this session was created (e.g. "callAgent", "workflow", "fork"). */
  source?: string;
  /** Request ID linking this session to the unified request tracker. */
  requestId?: string;
  /** Stable logical channel conversation captured for this session. */
  conversationId?: string;
  /** Channel message this session must answer. */
  channelMessageId?: number;
  /** Project ID linking this session to a persisted project. */
  projectId?: string;
  /** Explicit task bindings retained by older task runtimes. */
  taskId?: string | null;
  /** Exact fenced App Task attempt; never reconstructed from prompt prose. */
  taskBinding?: TaskBinding;
  /** Runtime that exclusively owns crash recovery for this session. */
  recoveryOwner?: string;
  detached?: boolean;
  pid?: number;
  instance?: string;
  /** Session kind. Defaults to "job" for backward compat with old meta.json files. */
  kind?: SessionKind;
  /** Session lifecycle policy. "never" = stays idle on completion, "immediate" = becomes terminal. */
  autoClose?: "immediate" | "never";
  /** Number of state-changing tool calls executed so far (persisted for crash recovery). */
  opCount?: number;
  /** Workflow calls require the structured finish() terminal contract. */
  requireFinish?: boolean;
  /** Historical retired option retained only for reading old session evidence. */
  operationAllowance?: number;
  /** Serializable TypeBox/JSON schema for finish().output. */
  outputSchema?: TSchema;
  /** Per-session capability restriction applied by the runtime. */
  toolPolicy?: ToolPolicy;
  /** Effective filesystem root supplied by the enclosing workflow/task runtime. */
  executionRoot?: string;
}

// ── Shared JSONL parser ─────────────────────────────────────────────────

/** Read all JSON lines from a file, skipping corrupted lines. Returns [] if not found or empty. */
function readJsonlFile<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  return parseJsonl<T>(readFileSync(filePath, "utf-8"), filePath);
}

function parseJsonl<T>(raw: string, filePath: string): T[] {
  if (!raw.trim()) return [];
  const items: T[] = [];
  for (const line of raw.trim().split("\n")) {
    try {
      items.push(JSON.parse(line) as T);
    } catch {
      log("warn", `[persistence:jsonl] Skipping corrupted JSONL line in ${filePath}`);
    }
  }
  return items;
}

// ── Session JSONL helpers ──────────────────────────────────────────────

/** Return the path to a session's JSONL file. */
export function sessionJsonlPath(persistDir: string, sessionId: string): string {
  return join(sessionDir(persistDir, sessionId), "session.jsonl");
}

/** Return the path to a session's output directory. */
export function sessionOutputDir(persistDir: string, sessionId: string): string {
  return join(sessionDir(persistDir, sessionId), "output");
}

// ── Transcript secret redaction ─────────────────────────────────────────
// These patterns match secrets that leak into session transcripts via tool
// output (e.g. `az account get-access-token`). They are applied at the
// persistence boundary so raw secrets never reach disk.

const TRANSCRIPT_SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // Azure / OAuth JWT tokens (base64-encoded JSON starting with {"typ":"JWT"…})
  { pattern: /eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g, replacement: "[REDACTED-JWT]" },
  // GitHub Personal Access Tokens (classic: ghp_, fine-grained: github_pat_)
  // and GitHub App tokens (gho_, ghu_, ghs_, ghr_)
  // These appear standalone in CLI output, env vars, and resolveGitHubClient() results.
  { pattern: /ghp_[A-Za-z0-9]{36,}/g, replacement: "[REDACTED-GITHUB-PAT]" },
  { pattern: /github_pat_[A-Za-z0-9_]{20,}/g, replacement: "[REDACTED-GITHUB-PAT]" },
  { pattern: /gho_[A-Za-z0-9]{36,}/g, replacement: "[REDACTED-GITHUB-TOKEN]" },
  { pattern: /ghu_[A-Za-z0-9]{36,}/g, replacement: "[REDACTED-GITHUB-TOKEN]" },
  { pattern: /ghs_[A-Za-z0-9]{36,}/g, replacement: "[REDACTED-GITHUB-TOKEN]" },
  { pattern: /ghr_[A-Za-z0-9]{36,}/g, replacement: "[REDACTED-GITHUB-TOKEN]" },
  // Generic bearer tokens in Authorization headers
  { pattern: /(Bearer\s+)[A-Za-z0-9_\-.~+/]{40,}/gi, replacement: "$1[REDACTED-BEARER-TOKEN]" },
  // Azure access tokens as standalone base64 blobs (accessToken: "…")
  {
    pattern: /(accessToken["']?\s*[:=]\s*["']?)([A-Za-z0-9_\-.~+/]{40,})(["']?)/g,
    replacement: "$1[REDACTED-ACCESS-TOKEN]$3",
  },
  // Authenticated Git/GitHub URLs with embedded tokens (https://<token>@github.com/...)
  {
    pattern: /https:\/\/[A-Za-z0-9_\-.~+/]{8,}@github\.com\/[^\s"'\\]*/g,
    replacement: "https://[REDACTED-GIT-TOKEN]@github.com/[REDACTED-REPO]",
  },
  // Generic long secrets in key=value contexts (password, secret, token, key assignments)
  {
    pattern: /((?:password|secret|token|api[_-]?key)\s*[=:]\s*["']?)([^\s"']{20,})(["']?)/gi,
    replacement: "$1[REDACTED]$3",
  },
];

/**
 * Redact known secret patterns from a string.
 * Used on transcript message content before persistence.
 */
export function redactTranscriptSecrets(text: string): string {
  let result = text;
  for (const { pattern, replacement } of TRANSCRIPT_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, replacement);
  }
  return result;
}

/**
 * Recursively walk every string value in an object/array and apply a
 * transform function. Mutates in place for efficiency (caller provides clone).
 */
function deepRedactStrings(obj: unknown): unknown {
  if (typeof obj === "string") {
    return redactTranscriptSecrets(obj);
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      obj[i] = deepRedactStrings(obj[i]);
    }
    return obj;
  }
  if (obj !== null && typeof obj === "object") {
    for (const key of Object.keys(obj)) {
      (obj as any)[key] = deepRedactStrings((obj as any)[key]);
    }
    return obj;
  }
  return obj;
}

/**
 * Deep-clone an AgentMessage and redact secrets from ALL nested string values
 * including tool-call arguments, nested payloads, and any other string field.
 * The original message is never mutated.
 */
function sanitizeMessageForTranscript(message: AgentMessage): AgentMessage {
  // Fast path: if JSON serialization has no secret indicators, skip deep scan.
  // Must check for ALL indicators that any TRANSCRIPT_SECRET_PATTERNS entry
  // could match, including JSON-escaped forms (e.g. `token":"` where `"` sits
  // between keyword and `:`).
  const serialized = JSON.stringify(message);
  if (
    !serialized.includes("eyJ") &&
    !/bearer/i.test(serialized) &&
    !serialized.includes("accessToken") &&
    !serialized.includes("@github.com/") &&
    !serialized.includes("ghp_") &&
    !serialized.includes("github_pat_") &&
    !serialized.includes("gho_") &&
    !serialized.includes("ghu_") &&
    !serialized.includes("ghs_") &&
    !serialized.includes("ghr_") &&
    !/(?:password|secret|token|api[_-]?key)["']?\s*[=:]/i.test(serialized)
  ) {
    return message;
  }

  // Deep clone then recursively redact every string value
  const clone = JSON.parse(serialized) as AgentMessage;
  deepRedactStrings(clone);
  return clone;
}

/** Legacy raw-message writer for historical fixtures. Never mix formats in a managed execution. */
export function appendSessionMessage(persistDir: string, sessionId: string, message: AgentMessage): void {
  const sanitized = sanitizeMessageForTranscript(message);
  const line = JSON.stringify(sanitized) + "\n";
  appendFileSync(sessionJsonlPath(persistDir, sessionId), line, "utf-8");
}

export type PiSessionStart = { scope: string; resumeFrom?: string };

function piFile(dir: string, id: string) {
  return join(sessionDir(dir, id), "pi.jsonl");
}

function rangeDigest(data: Buffer, id: string, start: number, scope: string) {
  return createHash("sha256").update(JSON.stringify([id, start, scope])).update(data).digest("hex");
}

/** A shared file is never a fallback for a missing per-execution transcript. */
export function executionTranscript(dir: string, id: string) {
  const path = piFile(dir, id);
  if (!existsSync(path)) return;
  const meta = readSessionMeta(dir, id);
  const range = meta?.piRange;
  if (!range || !Number.isSafeInteger(range.start) || range.start < 0) {
    log("warn", "Missing Pi execution boundary");
    return;
  }
  const data = readFileSync(path);
  const end = range.end ?? (meta.status === "running" ? data.length : -1);
  if (!Number.isSafeInteger(end) || end < range.start || end > data.length ||
      (range.end !== undefined && range.digest !== rangeDigest(data.subarray(0, end), id, range.start, range.scope))) {
    log("warn", "Invalid Pi execution boundary");
    return;
  }
  const header = data.subarray(0, data.indexOf(10)).toString("utf8");
  if (!header || !data.includes(10)) return;
  let info: unknown;
  try {
    info = JSON.parse(header);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    log("warn", "Unreadable Pi transcript header");
    return;
  }
  if (!isRecord(info) || info.type !== "session" || info.version !== CURRENT_SESSION_VERSION || info.id !== meta.piSessionId) {
    log("warn", "Invalid Pi transcript header");
    return;
  }
  return { path, data: data.subarray(range.start, end), start: range.start, end, size: data.length,
    cwd: info.cwd, scope: range.scope, sealed: range.end !== undefined,
    firstLine: data.subarray(0, range.start).toString("utf8").split("\n").length };
}

export function createManagedTranscript(persistDir: string, sessionId: string, cwd: string, start?: PiSessionStart) {
  const path = start ? piFile(persistDir, sessionId) : sessionJsonlPath(persistDir, sessionId);
  if (existsSync(path)) throw new Error("Managed transcript already exists");
  const root = resolve(cwd);
  if (redactTranscriptSecrets(root) !== root) throw new Error("Unsafe transcript working directory");
  let offset = 0;
  if (start?.resumeFrom) {
    if (!/^[\w-][\w.-]*$/.test(start.resumeFrom)) throw Error("Invalid Pi execution reference");
    const previous = executionTranscript(persistDir, start.resumeFrom);
    if (!previous?.sealed || previous.scope !== start.scope || previous.end !== previous.size || !previous.size || previous.cwd !== root) {
      throw Error("Pi session tip changed");
    }
    offset = previous.end;
    ensureSessionDir(persistDir, sessionId);
    // One inode, independently retained execution directories. No copied transcript.
    linkSync(previous.path, path);
  }
  // For a missing path Pi creates a fresh header and exclusively creates the file on first append.
  const pi = SessionManager.open(path, undefined, root);
  let promptEntryId: string | undefined;
  const history: AgentMessage[] | undefined = offset ? pi.buildSessionContext().messages.map(message =>
    message.role === "compactionSummary" ? { role: "user", content: message.summary, timestamp: message.timestamp } : message,
  ) : undefined;
  return {
    piSessionId: pi.getSessionId(),
    piRange: start ? { scope: start.scope, start: offset } : undefined,
    history,
    append(message: AgentMessage) {
      const safe = sanitizeMessageForTranscript(message);
      if (safe.role !== "user" && safe.role !== "assistant" && safe.role !== "system" && safe.role !== "toolResult") {
        throw new Error(`Unsupported managed transcript role: ${safe.role}`);
      }
      const id = pi.appendMessage(safe);
      if (safe.role === "user") promptEntryId ??= id;
    },
    omitEmptyAssistant() {
      const last = pi.getLeafEntry();
      if (last?.type !== "message" || last.message.role !== "assistant") {
        throw new Error("Missing terminal assistant entry for retry");
      }
      pi.appendContextEdit(last.id, null);
    },
    compact(info: CompactionInfo, messages: AgentMessage[]) {
      const summary = messages.at(-info.messagesKept - 1);
      if (summary?.role !== "user") throw new Error("Missing managed compaction summary");
      const text = typeof summary.content === "string"
        ? summary.content
        : summary.content.filter(block => block.type === "text").map(block => block.text).join("\n");
      // Inherited workflow messages belong to the caller's execution, not this audit log.
      const tail = pi.buildSessionProjection().entries
        .filter(entry => entry.sourceEntry.type === "message" && entry.messages.some(m => m.role !== "system"))
        .slice(-info.messagesKept);
      pi.appendCompaction(redactTranscriptSecrets(text), tail[0]?.sourceEntry.id ?? null, info.tokensBefore);
      // The deterministic SDK compactor can shorten retained tool output.
      for (const [index, entry] of tail.entries()) {
        const kept = messages.at(index - tail.length);
        if (kept?.role !== "toolResult") continue;
        const original = entry.messages[0];
        if (original?.role !== "toolResult" || original.toolCallId !== kept.toolCallId) {
          throw new Error("Compacted tool result does not match its transcript entry");
        }
        const safe = sanitizeMessageForTranscript(kept);
        if (safe.role === "toolResult" && JSON.stringify(safe.content) !== JSON.stringify(original.content)) {
          pi.appendContextEdit(entry.sourceEntry.id, { content: safe.content });
        }
      }
      return { promptRetained: tail.some(entry => entry.sourceEntry.id === promptEntryId) };
    },
  };
}

/** Audit reads expose original messages, not Pi's compacted model projection. */
export function transcriptMessage(entry: unknown): (AgentMessage & Record<string, unknown>) | undefined {
  if (!isRecord(entry)) return;
  const message = typeof entry.role === "string" ? entry : entry.type === "message" ? entry.message : undefined;
  if (isRecord(message) && typeof message.role === "string") return message as AgentMessage & Record<string, unknown>;
}

/** Read all messages from a session's JSONL file. Returns [] if the file doesn't exist or is empty.
 *  Corrupted lines are skipped with a warning. */
export function readSessionMessages(persistDir: string, sessionId: string): AgentMessage[] {
  const range = executionTranscript(persistDir, sessionId);
  const entries = range
    ? parseJsonl<unknown>(range.data.toString("utf8"), range.path)
    : readJsonlFile<unknown>(sessionJsonlPath(persistDir, sessionId));
  return entries.flatMap(entry => transcriptMessage(entry) ?? []);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Ordinary files need only a bounded tail. Shared files require prefix
 * verification first. A partial first line is discarded; corrupted lines are
 * skipped with the same warning behavior as readSessionMessages().
 */
export type SessionMessagesTail = {
  messages: AgentMessage[];
  omitted?: { messages?: true; bytes?: true };
};

/**
 * Verify a shared Pi transcript without materializing its history.
 * The digest covers the prefix through this execution's sealed end,
 * exactly as rangeDigest does. Later executions are never read.
 */
function verifiedTailRange(dir: string, id: string, maxBytes: number): {
  path: string;
  start: number;
  end: number;
  raw: Buffer;
} | undefined {
  const path = piFile(dir, id);
  if (!existsSync(path)) return;

  const meta = readSessionMeta(dir, id);
  const range = meta?.piRange;
  if (!range || !Number.isSafeInteger(range.start) || range.start < 0) {
    log("warn", "Missing Pi execution boundary");
    return;
  }

  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const end = range.end ?? (meta.status === "running" ? size : -1);
    if (!Number.isSafeInteger(end) || end < range.start || end > size) {
      log("warn", "Invalid Pi execution boundary");
      return;
    }

    // Retain only bytes belonging to this execution, including one
    // preceding byte to detect a partial first JSONL line.
    const boundedStart = Math.max(range.start, end - maxBytes);
    const readStart = boundedStart > range.start ? boundedStart - 1 : boundedStart;
    const raw = Buffer.allocUnsafe(end - readStart);
    let captured = 0;

    const chunk = Buffer.allocUnsafe(256 * 1024);
    const hash = createHash("sha256");
    hash.update(JSON.stringify([id, range.start, range.scope]));
    let pos = 0;
    let headerBytes: Buffer | undefined;
    const headerParts: Buffer[] = [];
    let headerLength = 0;

    while (pos < end) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos);
      if (count <= 0) {
        log("warn", "Invalid Pi execution boundary");
        return;
      }

      const slice = chunk.subarray(0, count);
      if (!headerBytes) {
        const newline = slice.indexOf(10);
        const part = slice.subarray(0, newline < 0 ? count : newline);
        headerLength += part.length;
        if (headerLength > 256 * 1024) {
          log("warn", "Unreadable Pi transcript header");
          return;
        }
        headerParts.push(Buffer.from(part));
        if (newline >= 0) headerBytes = Buffer.concat(headerParts, headerLength);
      }
      // Capture exactly the bytes being authenticated, not a later read.
      const overlapStart = Math.max(pos, readStart);
      const overlapEnd = Math.min(pos + count, end);
      if (overlapEnd > overlapStart) {
        const offset = overlapStart - pos;
        slice.copy(raw, captured, offset, offset + overlapEnd - overlapStart);
        captured += overlapEnd - overlapStart;
      }
      hash.update(slice);
      pos += count;
    }

    if (range.end !== undefined && range.digest !== hash.digest("hex")) {
      log("warn", "Invalid Pi execution boundary");
      return;
    }

    if (!headerBytes) {
      log("warn", "Unreadable Pi transcript header");
      return;
    }

    let info: unknown;
    try {
      info = JSON.parse(headerBytes.toString("utf8"));
    } catch {
      log("warn", "Unreadable Pi transcript header");
      return;
    }
    if (!isRecord(info) || info.type !== "session" ||
        info.version !== CURRENT_SESSION_VERSION || info.id !== meta.piSessionId) {
      log("warn", "Invalid Pi transcript header");
      return;
    }

    if (captured !== raw.length) {
      log("warn", "Invalid Pi execution boundary");
      return;
    }
    return { path, start: range.start, end, raw };
  } finally {
    closeSync(fd);
  }
}

/** Read a bounded transcript tail and report which bound omitted older evidence. */
export function readSessionMessagesTailWithCoverage(
  persistDir: string,
  sessionId: string,
  limit: number,
  maxBytes = 8 * 1024 * 1024,
): SessionMessagesTail {
  const normalizedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  // Bound allocations even when callers supply an excessive byte budget.
  const normalizedMaxBytes = Number.isFinite(maxBytes)
    ? Math.min(8 * 1024 * 1024, Math.max(0, Math.floor(maxBytes)))
    : 0;
  if (normalizedLimit === 0 || normalizedMaxBytes === 0) return { messages: [] };

  const sharedPath = piFile(persistDir, sessionId);
  const shared = existsSync(sharedPath);
  const range = shared
    ? verifiedTailRange(persistDir, sessionId, normalizedMaxBytes)
    : undefined;
  // Never reinterpret an invalid shared Pi transcript as ordinary JSONL.
  if (shared && !range) return { messages: [] };
  const filePath = range?.path ?? sessionJsonlPath(persistDir, sessionId);
  if (!existsSync(filePath)) return { messages: [] };

  // Shared Pi bytes were captured during digest verification. Never reopen.
  const descriptor = range ? undefined : openSync(filePath, "r");
  try {
    const size = range
      ? range.end - range.start
      : fstatSync(descriptor!).size;
    if (size === 0) return { messages: [] };

    const boundedStart = Math.max(0, size - normalizedMaxBytes);
    const readStart = boundedStart > 0 ? boundedStart - 1 : 0;
    let raw: Buffer;
    if (range) {
      raw = range.raw;
    } else {
      raw = Buffer.allocUnsafe(size - readStart);
      let bytesRead = 0;
      while (bytesRead < raw.length) {
        const count = readSync(
          descriptor!, raw, bytesRead, raw.length - bytesRead,
          readStart + bytesRead,
        );
        if (count === 0) break;
        bytesRead += count;
      }
      raw = raw.subarray(0, bytesRead);
    }
    if (boundedStart > 0) {
      const startedAtLineBoundary = raw[0] === 0x0a;
      raw = raw.subarray(1);
      if (!startedAtLineBoundary) {
        const firstCompleteLine = raw.indexOf(0x0a) + 1;
        if (firstCompleteLine === 0) return { messages: [], omitted: { bytes: true } };
        raw = raw.subarray(firstCompleteLine);
      }
    }

    const messages: AgentMessage[] = [];
    let completeMessages = 0;
    const lines = raw.toString("utf8").split("\n");
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]?.trim();
      if (!line) continue;
      try {
        const message = transcriptMessage(JSON.parse(line));
        if (!message) continue;
        completeMessages += 1;
        if (messages.length < normalizedLimit) messages.push(message);
      } catch {
        log("warn", `[persistence:jsonl] Skipping corrupted JSONL line in ${filePath}`);
      }
    }
    messages.reverse();
    const omitted = {
      ...(completeMessages > normalizedLimit ? { messages: true as const } : {}),
      ...(boundedStart > 0 ? { bytes: true as const } : {}),
    };
    return { messages, ...(Object.keys(omitted).length > 0 ? { omitted } : {}) };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function readSessionMessagesTail(
  persistDir: string,
  sessionId: string,
  limit: number,
  maxBytes = 8 * 1024 * 1024,
): AgentMessage[] {
  return readSessionMessagesTailWithCoverage(persistDir, sessionId, limit, maxBytes).messages;
}

// ── Session meta.json helpers ─────────────────────────────────────────

/** Path to a session's meta.json. Session paths never change with lifecycle state. */
export function sessionMetaPath(persistDir: string, sessionId: string): string {
  return join(sessionDir(persistDir, sessionId), "meta.json");
}

function isTaskBinding(value: unknown): value is TaskBinding {
  if (!isRecord(value)) return false;
  return (
    typeof value.appId === "string" &&
    typeof value.taskId === "string" &&
    Number.isSafeInteger(value.generation) &&
    typeof value.attemptId === "string"
  );
}

function isPersistedSession(value: unknown): value is PersistedSession {
  if (!isRecord(value)) return false;
  return (
    typeof value.agent === "string" &&
    typeof value.task === "string" &&
    typeof value.status === "string" &&
    ["running", "done", "error", "interrupted", "idle"].includes(value.status) &&
    typeof value.startedAt === "number" &&
    Number.isFinite(value.startedAt) &&
    (value.endedAt === undefined || (typeof value.endedAt === "number" && Number.isFinite(value.endedAt))) &&
    (value.error === undefined || typeof value.error === "string") &&
    (value.taskBinding === undefined || isTaskBinding(value.taskBinding))
  );
}

export type SessionMetaRecoveryEvidence =
  | { state: "absent" }
  | { state: "valid"; meta: PersistedSession }
  | { state: "corrupt"; meta?: Record<string, unknown> };

/** Validate lifecycle evidence while retaining readable ownership/process facts. */
export function readSessionMetaRecoveryEvidence(
  persistDir: string,
  sessionId: string,
): SessionMetaRecoveryEvidence {
  const filePath = sessionMetaPath(persistDir, sessionId);
  if (!existsSync(filePath)) return { state: "absent" };
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
    if (isPersistedSession(parsed)) return { state: "valid", meta: parsed };
    return { state: "corrupt", ...(isRecord(parsed) ? { meta: parsed } : {}) };
  } catch {
    return { state: "corrupt" };
  }
}

/** Read a session's meta.json. Returns null if not found or corrupted. */
export function readSessionMeta(persistDir: string, sessionId: string): PersistedSession | null {
  try {
    return JSON.parse(readFileSync(sessionMetaPath(persistDir, sessionId), "utf-8")) as PersistedSession;
  } catch {
    return null;
  }
}

/** Write a session's meta.json atomically. Creates the session dir if needed. */
export function writeSessionMeta(persistDir: string, sessionId: string, meta: PersistedSession): void {
  ensureSessionDir(persistDir, sessionId);
  const range = meta.piRange;
  if (range && range.end === undefined && meta.status !== "running" && meta.status !== "idle") {
    const file = piFile(persistDir, sessionId);
    if (existsSync(file)) {
      const data = readFileSync(file);
      meta = { ...meta, piRange: {
        ...range, end: data.length, digest: rangeDigest(data, sessionId, range.start, range.scope),
      } };
    }
  }
  const filePath = sessionMetaPath(persistDir, sessionId);
  const tmpPath = filePath + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(meta, null, 2), "utf-8");
  renameSync(tmpPath, filePath);
}

const ACTIVE_MARKER = "[ACTIVE]";
const STARTED_MARKER = "[STARTED]";

function isPermissionError(err: unknown): err is NodeJS.ErrnoException {
  return (
    err instanceof Error &&
    ((err as NodeJS.ErrnoException).code === "EACCES" || (err as NodeJS.ErrnoException).code === "EPERM")
  );
}

/** Mark a session as runtime-active without changing its permanent directory. */
export function markSessionActive(persistDir: string, sessionId: string): void {
  ensureSessionDir(persistDir, sessionId);
  const markerPath = join(sessionDir(persistDir, sessionId), ACTIVE_MARKER);
  const content = JSON.stringify({ ...currentProcessInstance(), activatedAt: new Date().toISOString() });
  try {
    writeFileSync(markerPath, content, "utf-8");
  } catch (err) {
    if (!isPermissionError(err)) throw err;
    // Crash recovery can inherit a stale marker file whose ownership or mode
    // drifted away from the runtime user. Because the session directory itself
    // remains ours, unlink the old marker and recreate it instead of failing
    // the whole resume path on an in-place truncate/open.
    try {
      rmSync(markerPath, { force: true });
    } catch {
      // rmSync may also fail if there's a transient lock or permission issue;
      // fall through to the atomic-rename strategy below.
    }
    try {
      writeFileSync(markerPath, content, "utf-8");
    } catch (err2) {
      if (!isPermissionError(err2)) throw err2;
      // Last resort: write via temp file + rename (works even if original
      // inode is locked, as rename replaces the directory entry).
      const tmpPath = markerPath + ".tmp." + process.pid;
      writeFileSync(tmpPath, content, "utf-8");
      renameSync(tmpPath, markerPath);
    }
  }
}

/** Read process evidence without collapsing an exited owner into missing history. */
export function readSessionProcessOwner(persistDir: string, sessionId: string): PersistedProcessInstance | null {
  try {
    const raw = readFileSync(join(sessionDir(persistDir, sessionId), ACTIVE_MARKER), "utf-8");
    const parsed = JSON.parse(raw) as {
      pid?: unknown;
      processIdentity?: unknown;
      processStartedAt?: unknown;
      activatedAt?: unknown;
    };
    if (typeof parsed?.pid !== "number" || !Number.isSafeInteger(parsed.pid) || parsed.pid < 1) return null;
    return { ...parsed, recordedAt: parsed.activatedAt };
  } catch {
    // Legacy timestamp-only markers remain discoverable for startup recovery,
    // but do not identify a process instance.
    return null;
  }
}

/** Return the live process instance that owns a session lease. */
export function readActiveSessionProcessId(persistDir: string, sessionId: string): number | null {
  const owner = readSessionProcessOwner(persistDir, sessionId);
  return owner && isProcessInstanceAlive(owner) ? Number(owner.pid) : null;
}

/** Mark a session terminal. Artifacts remain in their original directory. */
export function markSessionInactive(persistDir: string, sessionId: string): void {
  for (const marker of [ACTIVE_MARKER, STARTED_MARKER]) {
    try {
      rmSync(join(sessionDir(persistDir, sessionId), marker), { force: true });
    } catch {
      /* best effort */
    }
  }
}

/** List every durable session record. */
export function listSessionIds(persistDir: string): string[] {
  const sessionsRoot = join(persistDir, "sessions");
  if (!existsSync(sessionsRoot)) return [];
  try {
    return readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** List runtime-active sessions using tiny marker files, without reading all historical metadata. */
export function listActiveSessionIds(persistDir: string): string[] {
  return listSessionIds(persistDir).filter((sessionId) => {
    const dir = sessionDir(persistDir, sessionId);
    return existsSync(join(dir, ACTIVE_MARKER)) || existsSync(join(dir, STARTED_MARKER));
  });
}

/** Scan all session meta.json files and return a map.
 *  Reads session metadata from per-session meta.json files in the persist directory.
 *  @returns Record mapping session IDs to their persisted metadata. */
export function loadAllSessionMetas(persistDir: string): Record<string, PersistedSession> {
  const result: Record<string, PersistedSession> = {};
  for (const sid of listSessionIds(persistDir)) {
    const meta = readSessionMeta(persistDir, sid);
    if (meta) result[sid] = meta;
  }
  return result;
}

// ── SessionStore interface ─────────────────────────────────────────────

/** Abstraction over session metadata persistence.
 *  RegistryStore is the default (meta.json + SQLite).
 *  Tests/gym can provide alternatives (in-memory, spy, etc.). */
export interface SessionStore {
  readonly persistDir: string;
  saveSession(sessionId: string, entry: PersistedSession): void;
  updateSessionStatus(
    sessionId: string,
    status: "running" | "done" | "error" | "interrupted" | "idle",
    error?: string,
  ): void;
  getSession(sessionId: string): PersistedSession | null;
}

// ── RegistryStore ──────────────────────────────────────────────────────
//
// Default SessionStore: meta.json (source of truth) + SQLite (queryable index).
// Agent configs: in-memory only (re-registered on every startup).

export class RegistryStore implements SessionStore {
  readonly persistDir: string;

  constructor(persistDir: string) {
    this.persistDir = persistDir;
    mkdirSync(persistDir, { recursive: true });
  }

  /** Record a new session (writes meta.json). DB persistence handled by DbWriter subscriber. */
  saveSession(sessionId: string, entry: PersistedSession): void {
    writeSessionMeta(this.persistDir, sessionId, entry);
  }

  /** Update session status (writes meta.json). DB persistence handled by DbWriter subscriber. */
  updateSessionStatus(
    sessionId: string,
    status: "running" | "done" | "error" | "interrupted" | "idle",
    error?: string,
  ): void {
    const session = readSessionMeta(this.persistDir, sessionId);
    if (!session) return;
    session.status = status;
    if (status === "running" || status === "idle") {
      delete session.endedAt;
      delete session.error;
    } else {
      session.endedAt = Date.now();
      if (error) session.error = error;
    }
    writeSessionMeta(this.persistDir, sessionId, session);
  }

  /** Get a single session's metadata without scanning all sessions. */
  getSession(sessionId: string): PersistedSession | null {
    return readSessionMeta(this.persistDir, sessionId);
  }
}

// ── Workflow Run persistence ───────────────────────────────────────────

// ── Rolling Compaction: compacted state snapshot ─────────────────────────

/** Path to the compacted message snapshot for a session. */
export function sessionCompactPath(persistDir: string, sessionId: string): string {
  return join(sessionDir(persistDir, sessionId), "session-compact.jsonl");
}

/**
 * Save compacted messages to session-compact.jsonl (overwrites previous snapshot).
 * The full session.jsonl is never modified — it remains the append-only source of truth.
 * Write is atomic: data goes to a .tmp file first, then renamed into place.
 */
export function saveCompactedMessages(persistDir: string, sessionId: string, messages: AgentMessage[]): void {
  const filePath = sessionCompactPath(persistDir, sessionId);
  const tmpPath = filePath + ".tmp";
  writeFileSync(tmpPath, messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
  renameSync(tmpPath, filePath);
}

/**
 * Read compacted messages from session-compact.jsonl.
 * Returns null if no compacted snapshot exists or the file is corrupt (fall back to full JSONL).
 */
export function readCompactedMessages(persistDir: string, sessionId: string): AgentMessage[] | null {
  const filePath = sessionCompactPath(persistDir, sessionId);
  if (!existsSync(filePath)) return null;
  try {
    const messages = readJsonlFile<AgentMessage>(filePath);
    return messages.length > 0 ? messages : null;
  } catch {
    return null;
  }
}
