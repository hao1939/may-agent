import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentRun } from "@may-agent/sdk/runtime";
import { Type } from "typebox";
import { buildProgressiveTools } from "./progressive-tools.js";

function fakeTool(name: string): AgentTool {
  return {
    name,
    label: name,
    description: `Tool ${name}`,
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  };
}

describe("progressive-tools (dynamic load_capability)", () => {
  it("starts with only core tools + load_capability and dynamically attaches packs on demand", async () => {
    const all = [
      fakeTool("finish"),
      fakeTool("load_context"),
      fakeTool("read"),
      fakeTool("bash"),
      fakeTool("query_db"),
      fakeTool("call_agent"),
      fakeTool("task_inspect"),
    ];

    const state = { tools: [] as AgentTool[] };
    const fakeAgent = { state } as unknown as AgentRun;
    const { initialTools, packs } = buildProgressiveTools(all, () => fakeAgent);
    state.tools = [...initialTools];

    expect(initialTools.map((t) => t.name)).toEqual(["finish", "load_context", "load_capability"]);
    expect(packs).toEqual({
      coding: ["read", "bash"],
      query_db: ["query_db"],
      agents: ["call_agent"],
      tasks: ["task_inspect"],
    });

    const loader = initialTools.find((t) => t.name === "load_capability")!;
    const res = await loader.execute("c1", { packs: ["query_db", "coding"] }, undefined, undefined);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("Loaded 'query_db': query_db");
    expect(text).toContain("Loaded 'coding': read, bash");
    expect(state.tools.map((t) => t.name)).toEqual([
      "finish",
      "load_context",
      "load_capability",
      "query_db",
      "read",
      "bash",
    ]);
  });
});
