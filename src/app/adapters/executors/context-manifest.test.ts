import { describe, expect, it } from "bun:test";
import { createLoadContextTool, renderContextManifest, type ContextSlice } from "./context-manifest.js";

describe("context-manifest (Host-prepared pull-on-demand slices)", () => {
  const slices: ContextSlice[] = [
    { id: "task_details", summary: "Full task spec & paths", content: '{"taskId":"t1","outcome":"check"}' },
    { id: "attempt_input", summary: "3 pending events", content: "x".repeat(1200) },
    { id: "installed_apps", summary: "2 installed apps", content: "- may\n- alex" },
  ];

  it("renders a compact manifest with IDs, byte sizes, and 1-line summaries", () => {
    const text = renderContextManifest(slices);
    expect(text).toContain("`task_details`");
    expect(text).toContain("`attempt_input` (1.2 KB)");
    expect(text).toContain("`installed_apps`");
    expect(Buffer.byteLength(text)).toBeLessThan(400);
  });

  it("supports single-slice pull, batch pull, truncation, and unknown IDs", async () => {
    const tool = createLoadContextTool(slices);
    const single = await tool.execute("c1", { ids: ["installed_apps"] }, undefined, undefined);
    expect(single.content[0]?.type === "text" ? single.content[0].text : "").toContain("- may\n- alex");

    const batch = await tool.execute("c2", { ids: ["task_details", "attempt_input"], maxCharsPerSlice: 300 }, undefined, undefined);
    const batchText = batch.content[0]?.type === "text" ? batch.content[0].text : "";
    expect(batchText).toContain("### task_details");
    expect(batchText).toContain("### attempt_input");
    expect(batchText).toContain("truncated 900 chars");

    const missing = await tool.execute("c3", { ids: ["nope"] }, undefined, undefined);
    expect(missing.content[0]?.type === "text" ? missing.content[0].text : "").toContain("unknown slice ID");
  });
});
