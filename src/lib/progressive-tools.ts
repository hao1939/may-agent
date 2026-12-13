import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentRun } from "@may-agent/sdk/runtime";
import { Type } from "typebox";

const ALWAYS_LOADED_TOOL_NAMES = new Set(["finish", "load_context", "load_capability"]);

function classifyCapabilityPack(toolName: string): string {
  const n = toolName.toLowerCase();
  if (["read", "write", "edit", "bash", "grep", "find", "ls", "ssh_exec", "glob", "patch"].includes(n)) {
    return "coding";
  }
  if (n.includes("db") || n.includes("sql") || n.includes("metric")) {
    return "query_db";
  }
  if (n.includes("task") || n.includes("emit") || n.includes("event") || n.includes("reconcile")) {
    return "tasks";
  }
  if (n.includes("agent") || n.includes("cli") || n.includes("delegate") || n.includes("workflow")) {
    return "agents";
  }
  return "other";
}

/**
 * Splits a full toolset into Step-1 minimal tools (`finish`, `load_context`, `load_capability`)
 * plus on-demand capability packs dynamically attached to `agent.state.tools` when requested.
 */
export function buildProgressiveTools(
  allTools: readonly AgentTool[],
  getAgent: () => AgentRun | undefined,
): { initialTools: AgentTool[]; packs: Record<string, string[]> } {
  const core: AgentTool[] = [];
  const packMap = new Map<string, AgentTool[]>();

  for (const tool of allTools) {
    if (ALWAYS_LOADED_TOOL_NAMES.has(tool.name)) {
      core.push(tool);
      continue;
    }
    const pack = classifyCapabilityPack(tool.name);
    const list = packMap.get(pack) ?? [];
    list.push(tool);
    packMap.set(pack, list);
  }

  if (packMap.size === 0) {
    return { initialTools: [...allTools], packs: {} };
  }

  const packsSummary: Record<string, string[]> = {};
  const packListDesc = [...packMap.entries()]
    .map(([pack, list]) => {
      const names = list.map((t) => t.name);
      packsSummary[pack] = names;
      return `${pack} (${names.join(", ")})`;
    })
    .join("; ");

  const loadedPacks = new Set<string>();
  const loadCapabilityTool: AgentTool = {
    name: "load_capability",
    label: "Load Capability Pack",
    description: `Attach additional tool packs on demand when needed. Available packs: ${packListDesc}.`,
    parameters: Type.Object(
      {
        packs: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 6 }),
      },
      { additionalProperties: false },
    ),
    execute: async (_toolCallId, params) => {
      const raw = (params && typeof params === "object" ? params : {}) as { packs?: unknown };
      const requested = Array.isArray(raw.packs)
        ? raw.packs.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim())
        : [];
      const agent = getAgent();
      if (!agent) {
        return { content: [{ type: "text", text: "Agent session is not active." }], details: undefined };
      }

      const existingNames = new Set(agent.state.tools.map((t) => t.name));
      const addedTools: AgentTool[] = [];
      const notes: string[] = [];

      for (const pack of requested) {
        const toolsInPack = packMap.get(pack);
        if (!toolsInPack) {
          notes.push(`Unknown pack '${pack}'. Available: ${[...packMap.keys()].join(", ")}`);
          continue;
        }
        if (loadedPacks.has(pack)) {
          notes.push(`Pack '${pack}' is already loaded.`);
          continue;
        }
        loadedPacks.add(pack);
        for (const t of toolsInPack) {
          if (!existingNames.has(t.name)) {
            existingNames.add(t.name);
            addedTools.push(t);
          }
        }
        notes.push(`Loaded '${pack}': ${toolsInPack.map((t) => t.name).join(", ")}`);
      }

      if (addedTools.length > 0) {
        agent.state.tools = [...agent.state.tools, ...addedTools];
      }

      return {
        content: [{ type: "text", text: notes.join("\n") || "No capability packs specified." }],
        details: undefined,
      };
    },
  };

  return {
    initialTools: [...core, loadCapabilityTool],
    packs: packsSummary,
  };
}
