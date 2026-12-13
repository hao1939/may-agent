import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

export type ContextSlice = {
  id: string;
  summary: string;
  content: string;
};

const DEFAULT_MAX_SLICE_CHARS = 8_000;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Renders a compact ~200-400 byte manifest of Host-prepared context slices.
 * Strong models can batch-load multiple IDs in one call; smaller local models can pull one slice at a time.
 */
export function renderContextManifest(slices: readonly ContextSlice[]): string {
  if (slices.length === 0) return "";
  const lines = [
    "## Available Context Manifest (call `load_context({ ids: [...] })` only for slices you need)",
    ...slices.map((s) => `- \`${s.id}\` (${formatBytes(Buffer.byteLength(s.content, "utf8"))}): ${s.summary}`),
  ];
  return lines.join("\n");
}

export function createLoadContextTool(slices: readonly ContextSlice[]): AgentTool {
  const byId = new Map(slices.map((s) => [s.id, s]));
  const availableIds = [...byId.keys()];
  return {
    name: "load_context",
    label: "Load Context Slices",
    description: `Load one or more pre-collected context slices by exact ID (${availableIds.join(", ")}). Call with 1 ID to stay focused or multiple IDs to batch-load.`,
    parameters: Type.Object(
      {
        ids: Type.Array(
          availableIds.length > 0
            ? Type.Union(availableIds.map((id) => Type.Literal(id)))
            : Type.String({ minLength: 1 }),
          { minItems: 1, maxItems: 10 },
        ),
        maxCharsPerSlice: Type.Optional(Type.Integer({ minimum: 256, maximum: 32_000 })),
      },
      { additionalProperties: false },
    ),
    execute: async (_toolCallId, params) => {
      const raw = (params && typeof params === "object" ? params : {}) as {
        ids?: unknown;
        maxCharsPerSlice?: unknown;
      };
      const ids = Array.isArray(raw.ids) ? raw.ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
      const limit =
        typeof raw.maxCharsPerSlice === "number" && Number.isInteger(raw.maxCharsPerSlice) && raw.maxCharsPerSlice >= 256
          ? raw.maxCharsPerSlice
          : DEFAULT_MAX_SLICE_CHARS;

      const chunks: string[] = [];
      for (const id of ids) {
        const slice = byId.get(id.trim());
        if (!slice) {
          chunks.push(`### ${id}\n(unknown slice ID; available: ${[...byId.keys()].join(", ")})`);
          continue;
        }
        const body =
          slice.content.length > limit
            ? `${slice.content.slice(0, limit)}\n... [truncated ${slice.content.length - limit} chars; pass higher maxCharsPerSlice if needed]`
            : slice.content;
        chunks.push(`### ${slice.id}\n${body}`);
      }
      return {
        content: [{ type: "text", text: chunks.join("\n\n") || "(no slice IDs provided)" }],
        details: undefined,
      };
    },
  };
}
