import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentRun } from "@may-agent/sdk/runtime";
import { Type } from "typebox";
import { usageReply } from "../fixtures/execution-usage.js";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  ensureSessionDir,
  createManagedTranscript,
  appendSessionMessage,
  readSessionMessages,
  readSessionMessagesTail,
  sessionDir,
  sessionCompactPath,
  sessionJsonlPath,
} from "../../src/lib/persistence.js";
import { SubagentManager } from "../../src/lib/manager.js";
import { fakeModel } from "../fixtures/model.js";

function userMessage(text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as AgentMessage;
}

function assistantMessage(text: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as AgentMessage;
}

describe("Session JSONL persistence", () => {
  let persistDir: string;

  beforeEach(() => {
    persistDir = mkdtempSync(join(tmpdir(), "may-session-jsonl-"));
  });

  afterEach(() => {
    rmSync(persistDir, { recursive: true, force: true });
  });

  describe("low-level helpers", () => {
    it("ensureSessionDir creates the session directory", () => {
      const sessionId = "test-session-1";
      ensureSessionDir(persistDir, sessionId);
      const dir = sessionDir(persistDir, sessionId);
      expect(existsSync(dir)).toBe(true);
    });

    it("ensureSessionDir is idempotent", () => {
      const sessionId = "test-session-2";
      ensureSessionDir(persistDir, sessionId);
      ensureSessionDir(persistDir, sessionId); // should not throw
      expect(existsSync(sessionDir(persistDir, sessionId))).toBe(true);
    });

    it("appendSessionMessage creates the JSONL file and writes a line", () => {
      const sessionId = "test-session-3";
      ensureSessionDir(persistDir, sessionId);

      const msg = userMessage("hello");
      appendSessionMessage(persistDir, sessionId, msg);

      const filePath = sessionJsonlPath(persistDir, sessionId);
      expect(existsSync(filePath)).toBe(true);

      const raw = readFileSync(filePath, "utf-8");
      const lines = raw.trim().split("\n");
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]);
      expect(parsed.role).toBe("user");
      expect(parsed.content[0].text).toBe("hello");
    });

    it("appendSessionMessage appends multiple messages", () => {
      const sessionId = "test-session-4";
      ensureSessionDir(persistDir, sessionId);

      appendSessionMessage(persistDir, sessionId, userMessage("first"));
      appendSessionMessage(persistDir, sessionId, assistantMessage("second"));
      appendSessionMessage(persistDir, sessionId, userMessage("third"));

      const filePath = sessionJsonlPath(persistDir, sessionId);
      const raw = readFileSync(filePath, "utf-8");
      const lines = raw.trim().split("\n");
      expect(lines).toHaveLength(3);
    });

    it("readSessionMessages returns empty array for non-existent session", () => {
      const messages = readSessionMessages(persistDir, "non-existent");
      expect(messages).toEqual([]);
    });

    it("readSessionMessages reads back all appended messages", () => {
      const sessionId = "test-session-5";
      ensureSessionDir(persistDir, sessionId);

      const msg1 = userMessage("question");
      const msg2 = assistantMessage("answer");
      appendSessionMessage(persistDir, sessionId, msg1);
      appendSessionMessage(persistDir, sessionId, msg2);

      const messages = readSessionMessages(persistDir, sessionId);
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe("user");
      expect(messages[1].role).toBe("assistant");
      expect((messages[0] as any).content[0].text).toBe("question");
      expect((messages[1] as any).content[0].text).toBe("answer");
    });

    it("readSessionMessages returns empty array for empty file", () => {
      const sessionId = "test-session-6";
      ensureSessionDir(persistDir, sessionId);
      // Create an empty file
      const { writeFileSync } = require("node:fs");
      writeFileSync(sessionJsonlPath(persistDir, sessionId), "", "utf-8");

      const messages = readSessionMessages(persistDir, sessionId);
      expect(messages).toEqual([]);
    });

    it("reads only the requested transcript tail", () => {
      const sessionId = "test-session-tail";
      ensureSessionDir(persistDir, sessionId);
      for (const text of ["first", "second", "third", "fourth"]) {
        appendSessionMessage(persistDir, sessionId, userMessage(text));
      }

      const messages = readSessionMessagesTail(persistDir, sessionId, 2);

      expect(messages.map((message: any) => message.content[0].text)).toEqual(["third", "fourth"]);
    });

    it("discards a partial first line at the byte boundary", () => {
      const sessionId = "test-session-bounded-tail";
      ensureSessionDir(persistDir, sessionId);
      for (const text of ["old-".repeat(200), "recent", "latest"]) {
        appendSessionMessage(persistDir, sessionId, userMessage(text));
      }

      const lastTwoBytes = Buffer.byteLength(
        `${JSON.stringify(userMessage("recent"))}\n${JSON.stringify(userMessage("latest"))}\n`,
      );
      const messages = readSessionMessagesTail(persistDir, sessionId, 10, lastTwoBytes + 20);

      expect(messages.map((message: any) => message.content[0].text)).toEqual(["recent", "latest"]);
    });

    it("skips corrupted complete lines in the bounded tail", () => {
      const sessionId = "test-session-corrupt-tail";
      ensureSessionDir(persistDir, sessionId);
      writeFileSync(
        sessionJsonlPath(persistDir, sessionId),
        `${JSON.stringify(userMessage("first"))}\nnot-json\n${JSON.stringify(userMessage("last"))}\n`,
      );
      const warn = console.warn;
      console.warn = () => {};
      try {
        const messages = readSessionMessagesTail(persistDir, sessionId, 3, 1024 * 1024);
        expect(messages.map((message: any) => message.content[0].text)).toEqual(["first", "last"]);
      } finally {
        console.warn = warn;
      }
    });
  });

  describe("manager integration", () => {
    it("persists real SDK compaction in the native file while retaining the full execution audit", async () => {
      let calls = 0;
      const manager = new SubagentManager({
        persistDir,
        agentRunFactory: config => createAgentRun({
          ...config,
          streamFn: () => {
            const stream = createAssistantMessageEventStream();
            if (++calls === 1) {
              stream.push({ type: "done", reason: "toolUse", message: usageReply({
                stopReason: "toolUse", content: [{ type: "toolCall", name: "inspect", id: "inspect-1", arguments: {} }],
              }) });
            } else {
              stream.push({ type: "done", reason: "stop", message: usageReply({
                content: [{ type: "text", text: "checked" }],
              }) });
            }
            return stream;
          },
        }),
      });
      manager.register({
        name: "reader", description: "fixture", domain: "test", systemPrompt: "Inspect evidence",
        model: { ...fakeModel(), contextWindow: 1024 }, compaction: true,
        tools: [{
          name: "inspect", label: "inspect", description: "fixture", parameters: Type.Object({}),
          execute: async () => ({
            content: [{ type: "text", text: "detail ".repeat(1000) + "original-tail" }], details: {},
          }),
        }],
      });
      const id = manager.run("reader", "Check the evidence");
      const result = await manager.waitFor(id);
      expect(result.status).toBe("done");
      expect(calls).toBe(2);
      expect(existsSync(sessionCompactPath(persistDir, id))).toBe(false);
      const file = sessionJsonlPath(persistDir, id);
      const reopened = SessionManager.open(file);
      expect(reopened.buildSessionContext().messages[0].role).toBe("compactionSummary");
      expect(JSON.stringify(reopened.buildSessionContext().messages)).not.toContain("original-tail");
      const audit = new SubagentManager({ persistDir }).result(id).messages;
      expect(audit.map(m => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
      expect(JSON.stringify(audit)).toContain("original-tail");
    });

    it("reopens an interrupted native file without rewriting the original audit entries", async () => {
      const path = sessionJsonlPath(persistDir, "interrupted");
      await promisify(execFile)(process.execPath, ["--no-env-file", "-e", `
        import { createManagedTranscript } from "./src/lib/persistence.ts";
        const writer = createManagedTranscript(process.env.FIXTURE_ROOT, "interrupted", process.env.FIXTURE_ROOT);
        writer.append({role:"user", content:"Original assignment", timestamp:1});
        writer.append({role:"assistant", content:[], timestamp:2, stopReason:"stop"});
        writer.omitEmptyAssistant();
        writer.append({role:"user", content:"Continue", timestamp:3});
        process.exit(0);
      `], { cwd: join(import.meta.dir, "../.."), env: { ...process.env, FIXTURE_ROOT: persistDir }, timeout: 10_000 });
      const before = readFileSync(path, "utf8");
      expect(SessionManager.open(path).buildSessionContext().messages.map(m => m.role)).toEqual(["user", "user"]);
      expect(readSessionMessages(persistDir, "interrupted").map(m => m.role)).toEqual(["user", "assistant", "user"]);
      expect(readSessionMessagesTail(persistDir, "interrupted", 2).map(m => m.role)).toEqual(["assistant", "user"]);
      expect(() => createManagedTranscript(persistDir, "interrupted", persistDir)).toThrow("already exists");
      expect(readFileSync(path, "utf8")).toBe(before);
    }, 15_000);

    it("records redacted compaction and trimmed tool context without losing original tool evidence", () => {
      const writer = createManagedTranscript(persistDir, "compact", persistDir);
      const secret = "Bearer " + "X".repeat(48);
      const tool = {
        role: "toolResult" as const, toolCallId: "call-7", toolName: "lookup", timestamp: 3, isError: true,
        content: [{ type: "text" as const, text: "full output" }], details: { nested: [secret] },
      };
      writer.append(userMessage("Initial request"));
      writer.append(assistantMessage("Checking"));
      writer.append(tool);
      const projection = writer.compact({ compactionCount: 1, messagesCompacted: 1, messagesKept: 2, tokensBefore: 500, tokensAfter: 50 },
        [userMessage(`Earlier: ${secret}`), assistantMessage("Checking"),
          { ...tool, content: [{ type: "text", text: `trimmed: ${secret}` }] }]);
      expect(projection.promptRetained).toBe(false);
      const path = sessionJsonlPath(persistDir, "compact");
      const raw = readFileSync(path, "utf8");
      expect(raw).not.toContain(secret);
      expect(raw).toContain("REDACTED");
      expect(tool.details.nested).toEqual([secret]);
      expect(existsSync(sessionCompactPath(persistDir, "compact"))).toBe(false);
      const reopened = SessionManager.open(path);
      expect(reopened.buildSessionContext().messages.map(m => m.role)).toEqual(["compactionSummary", "assistant", "toolResult"]);
      expect(JSON.stringify(reopened.buildSessionContext().messages)).toContain("trimmed:");
      expect(readSessionMessagesTail(persistDir, "compact", 1)[0]).toMatchObject({
        role: "toolResult", toolCallId: "call-7", content: tool.content,
      });
    });

    it("creates session directory on run()", () => {
      const manager = new SubagentManager({ persistDir });

      manager.register({
        name: "test-agent",
        description: "A test agent",
        domain: "testing",
        systemPrompt: "You are a test agent.",
        model: fakeModel(),
        tools: [],
        apiKey: "fake-key",
      });

      const sessionId = manager.run("test-agent", "do something");

      // Session directory should exist
      const dir = sessionDir(persistDir, sessionId);
      expect(existsSync(dir)).toBe(true);
    });

    it("creates output subdirectory on run()", () => {
      const manager = new SubagentManager({ persistDir });

      manager.register({
        name: "test-agent",
        description: "A test agent",
        domain: "testing",
        systemPrompt: "You are a test agent.",
        model: fakeModel(),
        tools: [],
        apiKey: "fake-key",
      });

      const sessionId = manager.run("test-agent", "do something");

      // Output directory should exist inside the session directory
      const outputDir = join(sessionDir(persistDir, sessionId), "output");
      expect(existsSync(outputDir)).toBe(true);
    });

    it("persists messages to session.jsonl via message_end events", async () => {
      const manager = new SubagentManager({ persistDir });

      manager.register({
        name: "test-agent",
        description: "A test agent",
        domain: "testing",
        systemPrompt: "You are a test agent.",
        model: fakeModel(),
        tools: [],
        apiKey: "fake-key",
      });

      const sessionId = manager.run("test-agent", "do something");

      // Wait for the session to complete (will error or complete with fake model)
      await manager.waitFor(sessionId);

      const sessionJsonl = join(sessionDir(persistDir, sessionId), "session.jsonl");
      expect(existsSync(sessionJsonl)).toBe(true);

      const [header, first] = readFileSync(sessionJsonl, "utf-8").trim().split("\n").map(line => JSON.parse(line));
      expect(header).toMatchObject({ type: "session", cwd: persistDir });
      expect(header.id).toBe(manager.registryStore.getSession(sessionId)?.piSessionId);
      expect(first).toMatchObject({ type: "message", parentId: null, message: { role: "user" } });
      const messages = readSessionMessages(persistDir, sessionId);

      // Should have at least the user message (the task).
      expect(messages.length).toBeGreaterThanOrEqual(1);

      // The first message should be the user's task (with session context prefix)
      expect(messages[0].role).toBe("user");
      expect((messages[0] as any).content[0].text).toContain("do something");
    });

    it("session directory persists after completion", async () => {
      const manager = new SubagentManager({ persistDir });

      manager.register({
        name: "test-agent",
        description: "A test agent",
        domain: "testing",
        systemPrompt: "You are a test agent.",
        model: fakeModel(),
        tools: [],
        apiKey: "fake-key",
      });

      const sessionId = manager.run("test-agent", "do something");
      await manager.waitFor(sessionId);

      const durableDir = sessionDir(persistDir, sessionId);
      expect(existsSync(durableDir)).toBe(true);

      // Output remains under the permanent session directory.
      const outputDir = join(durableDir, "output");
      expect(existsSync(outputDir)).toBe(true);
    });
  });
});
