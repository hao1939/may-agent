import { Type } from "typebox";
import { describe, it, expect, vi } from "bun:test";
import {
  createCompactionTransform,
  extractKeyFacts,
  extractOriginalTask,
  formatKeyFacts,
  trimAccumulatedSummary,
  type CompactionInfo,
  type KeyFacts,
} from "@may-agent/sdk/runtime";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemPrompt, getCurrentTools, type Model } from "@earendil-works/pi-ai";

// ── Helpers ────────────────────────────────────────────────────────────

function fakeModel(contextWindow: number): Model<any> {
  return {
    provider: "test",
    id: "test-model",
    api: "openai-chat" as any,
    contextWindow,
    maxTokens: 4096,
  } as Model<any>;
}

function userMsg(text: string, ts = Date.now()): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

function assistantMsg(text: string, ts = Date.now()): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-chat",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: ts,
  } as AgentMessage;
}

let _tcCounter = 0;
function toolCallMsg(name: string, args: Record<string, any>, ts = Date.now()): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id: `tc_${++_tcCounter}`, name, arguments: args }],
    api: "openai-chat",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: ts,
  } as AgentMessage;
}

function toolResultMsg(name: string, text: string, ts = Date.now()): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: `tc_${_tcCounter}`,
    toolName: name,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
  } as AgentMessage;
}

function errorToolResultMsg(name: string, text: string, ts = Date.now()): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: `tc_${_tcCounter}`,
    toolName: name,
    content: [{ type: "text", text }],
    isError: true,
    timestamp: ts,
  } as AgentMessage;
}

/** Generate a long string of approximately `tokens` estimated tokens (4 chars each). */
function longText(tokens: number): string {
  return "x".repeat(tokens * 3);
}

// ── Tests ──────────────────────────────────────────────────────────────

describe("createCompactionTransform", () => {
  it("preserves replayed instructions and tool changes through repeated compaction", async () => {
    const transform = createCompactionTransform(fakeModel(1000), { threshold: 0.5, keepRatio: 0.3 });
    const read = { name: "read", description: "Read evidence", parameters: Type.Object({}) };
    const finish = { name: "finish", description: "Submit result", parameters: Type.Object({}) };
    const messages: AgentMessage[] = [
      { role: "system", content: "Standing instructions", sections: { scope: "Old scope" }, toolsAdded: [read], timestamp: 1 },
      userMsg("Original requirement"),
      assistantMsg(longText(500)),
      { role: "system", content: "Additional instruction", sections: { scope: "Current scope" }, toolsRemoved: [{ name: "read" }], toolsAdded: [finish], timestamp: 2 },
      userMsg(longText(300)),
      assistantMsg(longText(300)),
    ];
    const prompt = getCurrentSystemPrompt(messages);
    const first = await transform(messages);
    const second = await transform([...first, userMsg(longText(500)), assistantMsg(longText(500))]);
    for (const result of [first, second]) {
      expect(result).not.toBe(messages);
      expect(result[0].role).toBe("system");
      expect(result.filter((message) => message.role === "system")).toHaveLength(1);
      expect(getCurrentSystemPrompt(result)).toBe(prompt);
      expect(getCurrentTools(result)).toEqual([finish]);
      expect(JSON.stringify(result[1])).toContain("COMPACTED CONTEXT");
      expect(JSON.stringify(result[1])).toContain("Original requirement");
      expect(JSON.stringify(result[1])).not.toContain("Standing instructions");
    }
    expect(messages).toHaveLength(6);
    expect(messages[0]).toMatchObject({ toolsAdded: [read], sections: { scope: "Old scope" } });
  });

  it("counts custom output after the latest provider usage when deciding to compact", async () => {
    const assistant = assistantMsg("Ready", 2);
    if (assistant.role !== "assistant") throw new Error("Expected assistant fixture");
    assistant.usage.input = 1_000;
    assistant.usage.totalTokens = 1_000;
    const messages: AgentMessage[] = [
      userMsg("Inspect the output", 1),
      assistant,
      { role: "bashExecution", command: "read-output", output: "x".repeat(4_000), exitCode: 0,
        cancelled: false, truncated: false, timestamp: 3 },
      userMsg("Continue", 4),
      assistantMsg("Continuing", 5),
    ];
    const onCompact = vi.fn();
    const transform = createCompactionTransform(fakeModel(2_500), { threshold: 0.6, keepRatio: 0.2, onCompact });
    await transform(messages);
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect((onCompact.mock.calls[0][0] as CompactionInfo).tokensBefore).toBeGreaterThanOrEqual(2_000);
  });

  it("returns messages unchanged when under threshold", async () => {
    const model = fakeModel(10000);
    const transform = createCompactionTransform(model, { threshold: 0.7 });

    // Short conversation — well under 7000 token threshold
    const messages = [userMsg("Hello"), assistantMsg("Hi there")];

    const result = await transform(messages);
    expect(result).toBe(messages); // same reference, not modified
  });

  it("compacts messages when over threshold", async () => {
    // 1000 token context window, threshold 0.5 = triggers at 500 tokens
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.5, keepRatio: 0.3 });

    const messages = [
      userMsg(longText(200)), // old
      assistantMsg(longText(100)), // old
      userMsg(longText(100)), // recent
      assistantMsg(longText(150)), // recent
    ];

    const result = await transform(messages);
    expect(result.length).toBeLessThan(messages.length);
    // First message should be the compacted summary
    expect(result[0].role).toBe("user");
    const text = (result[0].content as any[])[0].text;
    expect(text).toContain("COMPACTED CONTEXT");
  });

  it("calls onCompact callback with info", async () => {
    // Use a larger context window so compaction savings exceed the summary +
    // original task overhead. 5000 tokens, threshold 0.5 = trigger at 2500.
    const model = fakeModel(5000);
    const onCompact = vi.fn();
    const transform = createCompactionTransform(model, {
      threshold: 0.5,
      keepRatio: 0.3,
      onCompact,
    });

    const messages = [
      userMsg(longText(800)), // old — large enough that summary is much smaller
      assistantMsg(longText(800)), // old
      userMsg(longText(400)), // recent
      assistantMsg(longText(500)), // recent
    ];

    await transform(messages);
    expect(onCompact).toHaveBeenCalledTimes(1);
    const info: CompactionInfo = onCompact.mock.calls[0][0];
    expect(info.compactionCount).toBe(1);
    expect(info.messagesCompacted).toBeGreaterThan(0);
    expect(info.messagesKept).toBeGreaterThan(0);
    expect(info.tokensAfter).toBeLessThan(info.tokensBefore);
  });

  it("preserves the most recent messages intact", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.5, keepRatio: 0.3 });

    const recentUser = userMsg("What is the status?");
    const recentAssistant = assistantMsg("Here is the status report.");

    const messages = [userMsg(longText(200)), assistantMsg(longText(200)), recentUser, recentAssistant];

    const result = await transform(messages);
    // Recent messages should be preserved at the end
    expect(result[result.length - 1]).toBe(recentAssistant);
    expect(result[result.length - 2]).toBe(recentUser);
  });

  it("accumulates summaries across multiple compactions", async () => {
    const model = fakeModel(1000);
    const onCompact = vi.fn();
    const transform = createCompactionTransform(model, {
      threshold: 0.3,
      keepRatio: 0.15,
      onCompact,
    });

    // First round
    const messages1 = [
      userMsg(longText(100)),
      assistantMsg(longText(100)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result1 = await transform(messages1);
    expect(onCompact).toHaveBeenCalledTimes(1);

    // Simulate more conversation: take result1 and add more messages
    const messages2 = [...result1, userMsg(longText(100)), assistantMsg(longText(100))];

    const result2 = await transform(messages2);
    expect(onCompact).toHaveBeenCalledTimes(2);

    // The summary should contain "(compacted)" marker from accumulation
    const summaryText = (result2[0].content as any[])[0].text;
    expect(summaryText).toContain("compacted");
  });

  it("does not split in the middle of tool call / tool result pair", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.4, keepRatio: 0.2 });

    const messages = [
      userMsg(longText(100)),
      assistantMsg(longText(50)),
      toolCallMsg("exec", { command: "ls" }),
      toolResultMsg("exec", longText(50)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    // The result should not start with a toolResult (orphaned)
    for (let i = 1; i < result.length; i++) {
      const msg = result[i];
      if (msg.role === "toolResult") {
        // There must be a preceding assistant message with a tool call
        const prev = result[i - 1];
        expect(prev.role).toBe("assistant");
      }
    }
  });

  it("handles empty messages array", async () => {
    const model = fakeModel(10000);
    const transform = createCompactionTransform(model);
    const result = await transform([]);
    expect(result).toEqual([]);
  });

  it("handles single message", async () => {
    const model = fakeModel(100); // tiny window
    const transform = createCompactionTransform(model, { threshold: 0.01 });

    // Even if this exceeds the threshold, splitAt must be > 1 to compact
    const messages = [userMsg(longText(200))];
    const result = await transform(messages);
    // Should return unchanged — can't compact just 1 message
    expect(result).toEqual(messages);
  });

  it("includes tool call names in summary", async () => {
    const model = fakeModel(500);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const messages = [
      userMsg("Run the tests " + longText(30)),
      toolCallMsg("exec", { command: "npm test" }),
      toolResultMsg("exec", "All tests passed " + longText(30)),
      assistantMsg("Tests passed! " + longText(30)),
      userMsg(longText(50)),
      assistantMsg(longText(50)),
    ];

    const result = await transform(messages);
    expect(result.length).toBeLessThan(messages.length);
    const summaryText = (result[0].content as any[])[0].text;
    expect(summaryText).toContain("COMPACTED CONTEXT");
    expect(summaryText).toContain("exec");
  });

  it("includes tool error status in summary", async () => {
    const model = fakeModel(500);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const messages = [
      userMsg("Read the file " + longText(30)),
      toolCallMsg("read", { path: "/foo.ts" }),
      errorToolResultMsg("read", "ENOENT: no such file " + longText(30)),
      assistantMsg("File not found " + longText(30)),
      userMsg(longText(50)),
      assistantMsg(longText(50)),
    ];

    const result = await transform(messages);
    expect(result.length).toBeLessThan(messages.length);
    const summaryText = (result[0].content as any[])[0].text;
    expect(summaryText).toContain("COMPACTED CONTEXT");
    expect(summaryText).toContain("ERROR");
  });

  it("default threshold is 0.6", async () => {
    const model = fakeModel(10000);
    const onCompact = vi.fn();
    const transform = createCompactionTransform(model, { onCompact });

    // 5000 tokens in 4 messages — under 60% of 10000
    const messages = [
      userMsg(longText(1250)),
      assistantMsg(longText(1250)),
      userMsg(longText(1250)),
      assistantMsg(longText(1250)),
    ];

    await transform(messages);
    expect(onCompact).not.toHaveBeenCalled();

    // 8000 tokens in 4 messages — over 60% of 10000
    const messages2 = [
      userMsg(longText(2000)),
      assistantMsg(longText(2000)),
      userMsg(longText(2000)),
      assistantMsg(longText(2000)),
    ];

    await transform(messages2);
    expect(onCompact).toHaveBeenCalledTimes(1);
  });

  it("bounds compaction threshold to a smaller fallback model context window (200k-240k transcript)", async () => {
    const primary400kWith200kFallback = {
      ...fakeModel(400_000),
      fallbackModel: fakeModel(200_000),
    };
    const onCompact = vi.fn();
    const transform = createCompactionTransform(primary400kWith200kFallback, { onCompact });

    // ~210k estimated tokens (4 x 52,500): below 60% of 400k (240k), above 60% of 200k fallback (120k)
    const messages = [
      userMsg(longText(52_500)),
      assistantMsg(longText(52_500)),
      userMsg(longText(52_500)),
      assistantMsg(longText(52_500)),
    ];

    const result = await transform(messages);
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(result.length).toBeLessThan(messages.length);
  });

  it("does not modify the original messages array", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const messages = [
      userMsg(longText(200)),
      assistantMsg(longText(200)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];
    const originalLength = messages.length;

    await transform(messages);
    expect(messages.length).toBe(originalLength);
  });

  it("compaction count increments across calls", async () => {
    const model = fakeModel(500);
    const onCompact = vi.fn();
    const transform = createCompactionTransform(model, {
      threshold: 0.3,
      keepRatio: 0.1,
      onCompact,
    });

    const makeMessages = () => [
      userMsg(longText(100)),
      assistantMsg(longText(100)),
      userMsg(longText(50)),
      assistantMsg(longText(50)),
    ];

    await transform(makeMessages());
    await transform(makeMessages());
    await transform(makeMessages());

    expect(onCompact).toHaveBeenCalledTimes(3);
    expect(onCompact.mock.calls[0][0].compactionCount).toBe(1);
    expect(onCompact.mock.calls[1][0].compactionCount).toBe(2);
    expect(onCompact.mock.calls[2][0].compactionCount).toBe(3);
  });

  it("works with string content in user messages", async () => {
    const model = fakeModel(500);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    // pi-ai allows string content for user messages
    const messages: AgentMessage[] = [
      { role: "user", content: longText(100), timestamp: Date.now() } as any,
      assistantMsg(longText(100)),
      userMsg(longText(50)),
      assistantMsg(longText(50)),
    ];

    const result = await transform(messages);
    expect(result.length).toBeLessThan(messages.length);
    expect((result[0].content as any[])[0].text).toContain("COMPACTED CONTEXT");
  });

  it("counts Pi-native thinking content when deciding to compact", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.5, keepRatio: 0.2 });
    const messages = [
      userMsg("Investigate the failure"),
      {
        ...assistantMsg("short answer"),
        content: [{ type: "thinking", thinking: "x".repeat(2400) }, { type: "text", text: "short answer" }],
      } as AgentMessage,
      userMsg("Continue"),
    ];

    const result = await transform(messages);
    expect(result).not.toBe(messages);
    expect((result[0].content as any[])[0].text).toContain("COMPACTED CONTEXT");
  });

  it("retains recent context by token budget rather than message count", async () => {
    const model = fakeModel(2000);
    const transform = createCompactionTransform(model, { threshold: 0.4, keepRatio: 0.25 });
    const largeRecentMessage = assistantMsg(longText(900));
    const messages = [
      userMsg(longText(300)),
      assistantMsg("old response"),
      userMsg("recent request"),
      largeRecentMessage,
    ];

    const result = await transform(messages);
    expect(result).toHaveLength(2);
    expect(result[1]).toBe(largeRecentMessage);
  });

  // ── Last reasoning preservation tests ────────────────────────────────

  it("preserves last substantial assistant reasoning in summary", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const reasoning =
      "The test failure is caused by using toBe for object comparison. " +
      "The assertion should use toEqual instead, because toBe checks reference equality " +
      "while toEqual performs deep structural comparison. I will update the test file.";

    const messages = [
      userMsg("Fix the failing test " + longText(50)),
      assistantMsg(reasoning + " " + longText(50)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;
    expect(summaryText).toContain("[Last reasoning before compaction]");
    // The full reasoning should be preserved, not truncated to 200 chars
    expect(summaryText).toContain("deep structural comparison");
    expect(summaryText).toContain("toBe for object comparison");
  });

  it("picks the LAST substantial reasoning when multiple exist", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const earlyReasoning =
      "First I need to read the config file to understand the setup. " +
      "This will help me determine the correct approach for fixing the integration issue.";
    const laterReasoning =
      "After reading the config, I see the problem is in the database " +
      "connection string. The host is wrong — it should be localhost not 127.0.0.1 for IPv6.";

    const messages = [
      userMsg("Fix the DB connection " + longText(30)),
      assistantMsg(earlyReasoning + " " + longText(30)),
      userMsg("Here is more context " + longText(30)),
      assistantMsg(laterReasoning + " " + longText(30)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;
    // Should have the LATER reasoning, not the early one
    expect(summaryText).toContain("database connection string");
    expect(summaryText).toContain("localhost not 127.0.0.1");
  });

  it("does not include reasoning section when no substantial text exists", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const messages = [
      userMsg(longText(200)),
      assistantMsg("OK"), // too short to be substantial (< 100 chars)
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;
    expect(summaryText).not.toContain("[Last reasoning before compaction]");
  });

  it("truncates very long reasoning blocks with a marker", async () => {
    const model = fakeModel(2000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    // Reasoning block that exceeds the 2000-char cap
    const longReasoning = "A".repeat(3000);

    const messages = [
      userMsg(longText(200)),
      assistantMsg(longReasoning + " " + longText(50)),
      userMsg(longText(200)),
      assistantMsg(longText(200)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;
    expect(summaryText).toContain("[Last reasoning before compaction]");
    expect(summaryText).toContain("_(reasoning truncated)_");
    // Should not contain the full 3000-char string
    expect(summaryText).not.toContain("A".repeat(3000));
  });

  it("reasoning is preserved alongside structural tool call log", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const reasoning =
      "The ENOENT error on config.json means the file was moved. " +
      "Based on the find output, it's now at src/config/config.json. I'll update the import path.";

    const messages = [
      userMsg("Fix the missing config " + longText(20)),
      toolCallMsg("read", { path: "config.json" }),
      toolResultMsg("read", "ENOENT: no such file"),
      assistantMsg(reasoning + " " + longText(20)),
      toolCallMsg("read", { path: "src/config/config.json" }),
      toolResultMsg("read", "{ port: 3000 }" + longText(20)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;
    // Should have BOTH the structural log AND the reasoning
    expect(summaryText).toContain("[read]"); // structural tool result
    expect(summaryText).toContain("[Last reasoning before compaction]");
    expect(summaryText).toContain("file was moved");
    expect(summaryText).toContain("src/config/config.json");
  });

  // ── Error tool results get longer previews ─────────────────────────

  it("gives error tool results longer previews than success results", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    // Create an error message that's 250 chars long — longer than old 150 limit but under 300
    const errorText = "E".repeat(250);
    // Create a success message that's 250 chars long — should be truncated at 200
    const successText = "S".repeat(250);

    const messages = [
      userMsg("test " + longText(20)),
      toolCallMsg("exec", { command: "test" }),
      errorToolResultMsg("exec", errorText),
      assistantMsg("error " + longText(20)),
      toolCallMsg("exec", { command: "test2" }),
      toolResultMsg("exec", successText),
      assistantMsg("success " + longText(20)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;

    // Error result: 250 chars < 300 limit → full text preserved
    expect(summaryText).toContain("E".repeat(250));
    // Success result: 250 chars > 200 limit → truncated
    expect(summaryText).not.toContain("S".repeat(250));
    expect(summaryText).toContain("S".repeat(200));
  });

  // ── Key facts extraction ─────────────────────────────────────────────

  it("extracts key facts about files read and written", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const messages = [
      userMsg("Fix the bug " + longText(20)),
      toolCallMsg("read", { path: "src/tools.ts" }),
      toolResultMsg("read", "file content " + longText(30)),
      assistantMsg("I see the issue " + longText(20)),
      toolCallMsg("write", { path: "src/tools.ts", content: "fixed" }),
      toolResultMsg("write", "Wrote 5 bytes"),
      assistantMsg("Fixed! " + longText(20)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;
    expect(summaryText).toContain("Key facts");
    expect(summaryText).toContain("Files read: src/tools.ts");
    expect(summaryText).toContain("Files written: src/tools.ts");
  });

  it("extracts exec commands with outcomes in key facts", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const messages = [
      userMsg("Run the tests " + longText(20)),
      toolCallMsg("exec", { command: "bun test" }),
      toolResultMsg("exec", "All tests passed " + longText(30)),
      assistantMsg("Tests passed! " + longText(20)),
      toolCallMsg("exec", { command: "npx tsc --noEmit" }),
      errorToolResultMsg("exec", "Error: type mismatch " + longText(10)),
      assistantMsg("Compile error " + longText(20)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;
    expect(summaryText).toContain("Key facts");
    expect(summaryText).toContain("Exec commands run:");
    expect(summaryText).toContain("[ok] bun test");
    expect(summaryText).toContain("[FAILED] npx tsc --noEmit");
  });

  it("merges exec commands across compaction rounds", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    // Round 1: run bun test
    const messages1 = [
      userMsg("Run tests " + longText(20)),
      toolCallMsg("exec", { command: "bun test" }),
      toolResultMsg("exec", "passed " + longText(30)),
      assistantMsg("ok " + longText(20)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result1 = await transform(messages1);

    // Round 2: run tsc (add to result1)
    const messages2 = [
      ...result1,
      toolCallMsg("exec", { command: "npx tsc --noEmit" }),
      toolResultMsg("exec", "no errors " + longText(30)),
      assistantMsg("compiled " + longText(20)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result2 = await transform(messages2);
    const summaryText = (result2[0].content as any[])[0].text;

    // Both commands should appear in key facts
    expect(summaryText).toContain("bun test");
    expect(summaryText).toContain("npx tsc --noEmit");
  });

  // ── Original task preservation ───────────────────────────────────────

  it("preserves full original task in compacted context", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const task =
      "Implement the FrobnicatorService class with methods for encoding, " +
      "decoding, and validating frobnicated data streams. The service should handle " +
      "both synchronous and asynchronous pipelines. Include proper error handling " +
      "and unit tests for all edge cases.";

    const messages = [
      userMsg(task + " " + longText(50)),
      assistantMsg("I'll start by reading the codebase. " + longText(50)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;

    // The full task should be preserved, not just truncated to 200 chars
    expect(summaryText).toContain("[Original task]");
    expect(summaryText).toContain("FrobnicatorService");
    expect(summaryText).toContain("synchronous and asynchronous pipelines");
    expect(summaryText).toContain("unit tests for all edge cases");
  });

  it("truncates very long original tasks with ellipsis", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    // Task longer than ORIGINAL_TASK_MAX_LENGTH (500 chars)
    const longTask = "Implement feature: " + "A".repeat(600);

    const messages = [
      userMsg(longTask),
      assistantMsg(longText(100)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;

    expect(summaryText).toContain("[Original task]");
    // Should be truncated at 500 chars
    expect(summaryText).not.toContain("A".repeat(600));
    expect(summaryText).toContain("A".repeat(481)); // 500 - "Implement feature: ".length
    expect(summaryText).toContain("…");
  });

  it("preserves original task across multiple compaction rounds", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.15 });

    const task = "Fix the authentication middleware to properly validate JWT tokens";

    // Round 1
    const messages1 = [
      userMsg(task + " " + longText(50)),
      assistantMsg(longText(100)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result1 = await transform(messages1);
    const text1 = (result1[0].content as any[])[0].text;
    expect(text1).toContain("[Original task]");
    expect(text1).toContain("JWT tokens");

    // Round 2: original first message is gone, but task should persist
    const messages2 = [
      ...result1,
      userMsg(longText(100)),
      assistantMsg(longText(100)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result2 = await transform(messages2);
    const text2 = (result2[0].content as any[])[0].text;
    expect(text2).toContain("[Original task]");
    expect(text2).toContain("JWT tokens");
  });

  it("does not include original task block when first message is empty", async () => {
    const model = fakeModel(1000);
    const transform = createCompactionTransform(model, { threshold: 0.3, keepRatio: 0.1 });

    const messages = [
      userMsg(""), // empty task
      assistantMsg(longText(200)),
      userMsg(longText(100)),
      assistantMsg(longText(100)),
    ];

    const result = await transform(messages);
    const summaryText = (result[0].content as any[])[0].text;
    expect(summaryText).not.toContain("[Original task]");
  });

  // ── Summary trimming via createCompactionTransform ───────────────────

  it("caps accumulated summary to prevent unbounded growth", async () => {
    // In production, the min budget is 8000 chars.
    // We test that after many compaction rounds, the summary doesn't grow forever
    // by checking it stays under a reasonable bound.
    const model = fakeModel(1000);
    const onCompact = vi.fn();
    const transform = createCompactionTransform(model, {
      threshold: 0.3,
      keepRatio: 0.15,
      onCompact,
    });

    // Run many compaction rounds
    let lastResult: AgentMessage[] = [];
    for (let round = 0; round < 10; round++) {
      const messages = [
        ...(lastResult.length > 0 ? lastResult : []),
        userMsg(longText(100)),
        assistantMsg(longText(100)),
        userMsg(longText(100)),
        assistantMsg(longText(100)),
      ];
      lastResult = await transform(messages);
    }

    // Should have compacted multiple times
    expect(onCompact.mock.calls.length).toBeGreaterThan(3);

    // The summary message should exist and not be unbounded
    // With 10 rounds of compaction, without trimming the summary
    // would grow linearly. The MIN_SUMMARY_BUDGET_CHARS cap (8000)
    // ensures it stays bounded.
    const summaryText = (lastResult[0].content as any[])[0].text;
    expect(summaryText).toContain("COMPACTED CONTEXT");
    // Summary should be bounded — 8000 chars min budget + original task block + overhead
    expect(summaryText.length).toBeLessThan(12000);
  });
});

// ── extractOriginalTask unit tests ─────────────────────────────────────

describe("extractOriginalTask", () => {
  it("extracts text from first user message with array content", () => {
    const messages: AgentMessage[] = [userMsg("Implement the new feature"), assistantMsg("Sure thing")];
    expect(extractOriginalTask(messages)).toBe("Implement the new feature");
  });

  it("extracts text from first user message with string content", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "Fix the bug", timestamp: Date.now() } as any,
      assistantMsg("OK"),
    ];
    expect(extractOriginalTask(messages)).toBe("Fix the bug");
  });

  it("returns null when first user message is empty", () => {
    const messages: AgentMessage[] = [userMsg(""), assistantMsg("OK")];
    expect(extractOriginalTask(messages)).toBeNull();
  });

  it("returns null when no user messages exist", () => {
    const messages: AgentMessage[] = [assistantMsg("Hello")];
    expect(extractOriginalTask(messages)).toBeNull();
  });

  it("returns null for empty messages array", () => {
    expect(extractOriginalTask([])).toBeNull();
  });

  it("returns first user message even if there are later user messages", () => {
    const messages: AgentMessage[] = [
      userMsg("First task"),
      assistantMsg("Working on it"),
      userMsg("Actually do something else"),
      assistantMsg("OK"),
    ];
    expect(extractOriginalTask(messages)).toBe("First task");
  });

  it("joins multiple text blocks in a single user message", () => {
    const messages: AgentMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "Part 1." },
          { type: "text", text: "Part 2." },
        ],
        timestamp: Date.now(),
      },
      assistantMsg("OK"),
    ];
    expect(extractOriginalTask(messages as any)).toBe("Part 1. Part 2.");
  });
});

// ── extractKeyFacts unit tests ─────────────────────────────────────────

describe("extractKeyFacts", () => {
  it("extracts files read and written", () => {
    const messages: AgentMessage[] = [
      toolCallMsg("read", { path: "src/a.ts" }),
      toolResultMsg("read", "contents"),
      toolCallMsg("write", { path: "src/b.ts", content: "new" }),
      toolResultMsg("write", "Wrote 3 bytes"),
    ];

    const facts = extractKeyFacts(messages);
    expect(facts.filesRead.has("src/a.ts")).toBe(true);
    expect(facts.filesWritten.has("src/b.ts")).toBe(true);
  });

  it("extracts exec commands with success status", () => {
    const messages: AgentMessage[] = [
      toolCallMsg("exec", { command: "npm test" }),
      toolResultMsg("exec", "All tests passed"),
    ];

    const facts = extractKeyFacts(messages);
    expect(facts.execCommands).toHaveLength(1);
    expect(facts.execCommands[0].command).toBe("npm test");
    expect(facts.execCommands[0].failed).toBe(false);
  });

  it("extracts exec commands with failure status", () => {
    const messages: AgentMessage[] = [
      toolCallMsg("exec", { command: "npx tsc --noEmit" }),
      errorToolResultMsg("exec", "Error: type mismatch"),
    ];

    const facts = extractKeyFacts(messages);
    expect(facts.execCommands).toHaveLength(1);
    expect(facts.execCommands[0].command).toBe("npx tsc --noEmit");
    expect(facts.execCommands[0].failed).toBe(true);
  });

  it("handles multiple exec commands", () => {
    const messages: AgentMessage[] = [
      toolCallMsg("exec", { command: "ls" }),
      toolResultMsg("exec", "file1 file2"),
      toolCallMsg("exec", { command: "cat file1" }),
      toolResultMsg("exec", "contents"),
      toolCallMsg("exec", { command: "npm test" }),
      errorToolResultMsg("exec", "FAIL"),
    ];

    const facts = extractKeyFacts(messages);
    expect(facts.execCommands).toHaveLength(3);
    expect(facts.execCommands[0]).toEqual({ command: "ls", failed: false });
    expect(facts.execCommands[1]).toEqual({ command: "cat file1", failed: false });
    expect(facts.execCommands[2]).toEqual({ command: "npm test", failed: true });
  });

  it("returns empty facts for messages with no tool calls", () => {
    const messages: AgentMessage[] = [userMsg("hello"), assistantMsg("hi")];

    const facts = extractKeyFacts(messages);
    expect(facts.filesRead.size).toBe(0);
    expect(facts.filesWritten.size).toBe(0);
    expect(facts.filesEdited.size).toBe(0);
    expect(facts.agentCalls).toHaveLength(0);
    expect(facts.execCommands).toHaveLength(0);
  });

  it("extracts files edited via edit() calls", () => {
    const messages: AgentMessage[] = [
      toolCallMsg("edit", { path: "src/a.ts", oldText: "foo", newText: "bar" }),
      toolResultMsg("edit", "Edit applied"),
    ];

    const facts = extractKeyFacts(messages);
    expect(facts.filesEdited.has("src/a.ts")).toBe(true);
    expect(facts.filesWritten.has("src/a.ts")).toBe(false);
  });

  it("extracts agent calls", () => {
    const messages: AgentMessage[] = [
      toolCallMsg("agents", { action: "call", agent: "coder", task: "Fix the bug in parser.ts" }),
      toolResultMsg("agents", "Task completed"),
    ];

    const facts = extractKeyFacts(messages);
    expect(facts.agentCalls).toHaveLength(1);
    expect(facts.agentCalls[0].agent).toBe("coder");
    expect(facts.agentCalls[0].task).toBe("Fix the bug in parser.ts");
  });

  it("ignores non-call agent actions", () => {
    const messages: AgentMessage[] = [
      toolCallMsg("agents", { action: "list" }),
      toolResultMsg("agents", "agents list"),
      toolCallMsg("agents", { action: "fork", agent: "bob", task: "research" }),
      toolResultMsg("agents", "forked"),
    ];

    const facts = extractKeyFacts(messages);
    expect(facts.agentCalls).toHaveLength(0);
  });
});

// ── formatKeyFacts unit tests ──────────────────────────────────────────

describe("formatKeyFacts", () => {
  it("formats files and exec commands", () => {
    const facts: Partial<KeyFacts> = {
      filesRead: new Set(["a.ts", "b.ts"]),
      filesWritten: new Set(["c.ts"]),
      execCommands: [
        { command: "npm test", failed: false },
        { command: "npx tsc", failed: true },
      ],
    };

    const lines = formatKeyFacts(facts);
    expect(lines).toContain("Files read: a.ts, b.ts");
    expect(lines).toContain("Files written: c.ts");
    expect(lines).toContain("Exec commands run:");
    expect(lines).toContain("  [ok] npm test");
    expect(lines).toContain("  [FAILED] npx tsc");
  });

  it("truncates long commands", () => {
    const longCmd = "A".repeat(200);
    const facts: Partial<KeyFacts> = {
      filesRead: new Set(),
      filesWritten: new Set(),
      execCommands: [{ command: longCmd, failed: false }],
    };

    const lines = formatKeyFacts(facts);
    const cmdLine = lines.find((l) => l.includes("[ok]"))!;
    expect(cmdLine.length).toBeLessThan(200);
    expect(cmdLine).toContain("…");
  });

  it("returns empty array for empty facts", () => {
    const facts: Partial<KeyFacts> = {
      filesRead: new Set(),
      filesWritten: new Set(),
      execCommands: [],
    };
    expect(formatKeyFacts(facts)).toEqual([]);
  });
});

// ── trimAccumulatedSummary unit tests ──────────────────────────────────

describe("trimAccumulatedSummary", () => {
  it("returns summary unchanged when under budget", () => {
    const summary = "short summary";
    expect(trimAccumulatedSummary(summary, 1000)).toBe(summary);
  });

  it("trims oldest sections first when over budget", () => {
    const section1 = "Section 1: " + "A".repeat(100);
    const section2 = "Section 2: " + "B".repeat(100);
    const section3 = "Section 3: " + "C".repeat(100);
    const summary = [section1, section2, section3].join("\n\n--- (compacted) ---\n\n");

    // Budget that fits 2 sections but not 3
    const budget = section2.length + section3.length + 100; // separator + trim notice
    const result = trimAccumulatedSummary(summary, budget);

    // Should NOT contain section 1 (oldest)
    expect(result).not.toContain("Section 1");
    // Should contain section 3 (newest)
    expect(result).toContain("Section 3");
    // Should contain trim notice
    expect(result).toContain("earlier compaction rounds trimmed");
  });

  it("handles single section that exceeds budget", () => {
    const summary = "A".repeat(500);
    const result = trimAccumulatedSummary(summary, 200);
    expect(result.length).toBeLessThanOrEqual(250); // 200 + trim marker
    expect(result).toContain("_(earlier context trimmed)_");
  });

  it("preserves newest section when only one fits", () => {
    const section1 = "Old: " + "A".repeat(200);
    const section2 = "New: " + "B".repeat(200);
    const summary = [section1, section2].join("\n\n--- (compacted) ---\n\n");

    // Budget that fits only 1 section
    const budget = 300;
    const result = trimAccumulatedSummary(summary, budget);

    // Should contain the NEWER section
    expect(result).toContain("New:");
    expect(result).toContain("earlier compaction rounds trimmed");
  });
});

// ── Slice 1: usage-calibrated compaction, offloadContent, mockModel ────

describe("usage-calibrated compaction & offloadContent & mockModel", () => {
  it("calibrates trailing unmeasured CJK/JSON messages from prior assistant usage.input and trims kept tool results <= 50%", async () => {
    const model = fakeModel(2000);
    const onCompact = vi.fn();
    const transform = createCompactionTransform(model, { threshold: 0.6, keepRatio: 0.4, onCompact });

    // Prefix has 200 heuristic tokens, but provider actually billed 500 input tokens (2.5x CJK/JSON density).
    const billedAssistant: AgentMessage = {
      ...assistantMsg("分析完成"),
      usage: {
        input: 500,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 520,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as AgentMessage;

    // Appended trailing message has ~900 chars (~300 heuristic tokens, ~750 calibrated tokens -> crosses 1200 threshold!).
    const hugeToolText = "中".repeat(2600);
    const messages: AgentMessage[] = [
      userMsg("请检查所有卡片 " + "甲".repeat(300), billedAssistant.timestamp - 1),
      billedAssistant,
      toolCallMsg("query_db", { sql: "SELECT *" }),
      toolResultMsg("query_db", hugeToolText),
    ];

    const compacted = await transform(messages);
    expect(onCompact).toHaveBeenCalledTimes(1);
    const keptTool = compacted.find((m) => m.role === "toolResult") as any;
    expect(keptTool.content[0].text).toContain("[compacted tool output]");
    expect(keptTool.content[0].text.length).toBeLessThan(2100);
  });

  it("offloads >20KB structured tool results to tmpdir and runs mockModel without stream boilerplate", async () => {
    const { mkdtempSync, rmSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createFinishTool, createReadTool, executePreparedAgent, prepareAgentExecution } = await import(
      "@may-agent/sdk/runtime"
    );
    const { mockModel } = await import("@may-agent/sdk/testing");

    const root = mkdtempSync(join(tmpdir(), "slice1-harness-"));
    try {
      const bigRows = Array.from({ length: 600 }, (_, i) => ({ id: i, title: `Item ${i}`, state: "open" }));
      const queryTool = {
        name: "custom_list",
        label: "Custom List",
        description: "Returns many rows",
        parameters: Type.Object({}),
        execute: async () => ({
          content: [{ type: "text" as const, text: JSON.stringify(bigRows) }],
          details: { count: bigRows.length },
        }),
      };

      let observedToolText = "";
      const model = mockModel(({ callIndex, toolResults }) => {
        if (callIndex === 0) {
          return { toolCalls: [{ name: "custom_list", input: {} }] };
        }
        observedToolText = toolResults[0]?.text ?? "";
        return {
          finish: {
            summary: "Inspected offloaded summary",
            output: { ok: true },
          },
        };
      });

      const prepared = prepareAgentExecution({
        definition: {
          name: "tester",
          description: "Test agent",
          domain: "test",
          systemPrompt: "Test",
          model: model as any,
          tools: [createReadTool(root) as any, queryTool as any, createFinishTool({ projectRoot: root })],
        },
        projectRoot: root,
        sessionId: "slice1-session",
        task: "List items",
        requireFinish: true,
        outputSchema: Type.Object({ ok: Type.Boolean() }),
      });

      const run = await executePreparedAgent(prepared);
      expect(run.status).toBe("done");
      expect(run.structuredResult).toEqual({ ok: true });
      expect(observedToolText).toContain("was saved to ");
      expect(observedToolText).toContain("JSON array of 600 objects with keys: id, title, state.");
      const savedPath = observedToolText.match(/was saved to ([^\n]+)\./)?.[1];
      expect(savedPath).toBeTruthy();
      expect(JSON.parse(readFileSync(savedPath!, "utf8"))).toHaveLength(600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds offloaded files across multiple session IDs while preserving the active session's outputs", async () => {
    const { mkdtempSync, rmSync, existsSync, readdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { wrapToolsWithOffload } = await import("./offload-content.js");

    const baseDir = mkdtempSync(join(tmpdir(), "offload-cross-session-"));
    try {
      const dummyRead = {
        name: "read",
        label: "Read",
        description: "Read",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
      };
      const bigTool = {
        name: "dump",
        label: "Dump",
        description: "Dump",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text" as const, text: "x".repeat(1500) }] }),
      };

      const s1Tools = wrapToolsWithOffload([dummyRead as any, bigTool as any], "session-old-1", {
        baseDir,
        maxBytes: 500,
        maxDirectoryFiles: 3,
      });
      const s2Tools = wrapToolsWithOffload([dummyRead as any, bigTool as any], "session-old-2", {
        baseDir,
        maxBytes: 500,
        maxDirectoryFiles: 3,
      });
      const s3Tools = wrapToolsWithOffload([dummyRead as any, bigTool as any], "session-active-3", {
        baseDir,
        maxBytes: 500,
        maxDirectoryFiles: 3,
      });

      await s1Tools[1]!.execute("c1", {}, new AbortController().signal, () => {});
      await new Promise((r) => setTimeout(r, 15));
      await s2Tools[1]!.execute("c2", {}, new AbortController().signal, () => {});
      await new Promise((r) => setTimeout(r, 15));
      await s3Tools[1]!.execute("c3a", {}, new AbortController().signal, () => {});
      await s3Tools[1]!.execute("c3b", {}, new AbortController().signal, () => {});

      const rootResults = join(baseDir, "may-agent-tool-results");
      // Global maxDirectoryFiles=3 evicted session-old-1 and removed its empty directory while preserving session-active-3's 2 files!
      expect(existsSync(join(rootResults, "session-old-1"))).toBe(false);
      const activeFiles = readdirSync(join(rootResults, "session-active-3")).sort();
      expect(activeFiles).toEqual(["dump-c3a.txt", "dump-c3b.txt"]);

      // Verify owner-only permissions (0700 dirs, 0600 files) and symlink refusal
      const { statSync, symlinkSync } = await import("node:fs");
      expect(statSync(rootResults).mode & 0o777).toBe(0o700);
      expect(statSync(join(rootResults, "session-active-3")).mode & 0o777).toBe(0o700);
      expect(statSync(join(rootResults, "session-active-3", "dump-c3a.txt")).mode & 0o777).toBe(0o600);

      const victim = join(baseDir, "victim.txt");
      const { writeFileSync, readFileSync } = await import("node:fs");
      writeFileSync(victim, "preserve-me");
      symlinkSync(victim, join(rootResults, "session-active-3", "dump-symlink_call.txt"));
      const symRes = await s3Tools[1]!.execute("symlink_call", {}, new AbortController().signal, () => {});
      // Refuses to overwrite symlink and falls back to inline result cleanly
      expect((symRes.content[0] as { text: string }).text).toBe("x".repeat(1500));
      expect(readFileSync(victim, "utf8")).toBe("preserve-me");

      // >50KB minified JSON is pretty-printed so read-only agents can inspect lines <=50KB, while >50KB single-line text without bash stays inline
      const bigMinifiedJson = JSON.stringify(Array.from({ length: 1200 }, (_, i) => ({ id: i, pad: "z".repeat(40) })));
      expect(Buffer.byteLength(bigMinifiedJson, "utf8")).toBeGreaterThan(55_000);
      const jsonTool = {
        name: "big_json",
        label: "Big JSON",
        description: "Big JSON",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text" as const, text: bigMinifiedJson }] }),
      };
      const hugeLineTool = {
        name: "huge_line",
        label: "Huge Line",
        description: "Huge single line",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text" as const, text: "L".repeat(60_000) }] }),
      };
      const roTools = wrapToolsWithOffload([dummyRead as any, jsonTool as any, hugeLineTool as any], "ro-session", {
        baseDir,
      });
      const jsonRes = await roTools[1]!.execute("j1", {}, new AbortController().signal, () => {});
      expect((jsonRes.content[0] as { text: string }).text).toContain("was saved to ");
      const lineRes = await roTools[2]!.execute("l1", {}, new AbortController().signal, () => {});
      expect((lineRes.content[0] as { text: string }).text).toBe("L".repeat(60_000));
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

