import { describe, expect, it } from "bun:test";
import { routeTaskWithDecisionModel } from "./decision-router.js";

describe("decision-router (System One / Kev)", () => {
  it("returns null when KEV_BASE_URL is not configured", async () => {
    const res = await routeTaskWithDecisionModel("check status", {});
    expect(res).toBeNull();
  });

  it("extracts high-confidence modelTier and playbookHint from /v1/systemone response", async () => {
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          answers: {
            model_tier: { choice: "fast", confidence: 0.88 },
            playbook: { choice: "may_playbook", confidence: 0.82 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const res = await routeTaskWithDecisionModel(
      "Review stale /todo cards and send Telegram approval",
      { KEV_BASE_URL: "http://127.0.0.1:9931/v1/systemone" },
      mockFetch,
    );
    expect(res).toEqual({
      modelTier: "fast",
      playbookHint: "projects/may.app/agents/may/knowledge/operating-playbook.md",
      confidence: 0.88,
    });
  });

  it("ignores low-confidence answers and gracefully handles network errors", async () => {
    const lowConfFetch = (async () =>
      new Response(
        JSON.stringify({
          answers: {
            model_tier: { choice: "fast", confidence: 0.42 },
            playbook: { choice: "task_execution", confidence: 0.51 },
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const low = await routeTaskWithDecisionModel(
      "ambiguous request",
      { KEV_BASE_URL: "http://127.0.0.1:9931/v1/systemone" },
      lowConfFetch,
    );
    expect(low).toEqual({ modelTier: null, playbookHint: null, confidence: 0.51 });

    const failFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const failed = await routeTaskWithDecisionModel(
      "test",
      { KEV_BASE_URL: "http://127.0.0.1:9931/v1/systemone" },
      failFetch,
    );
    expect(failed).toBeNull();
  });
});
