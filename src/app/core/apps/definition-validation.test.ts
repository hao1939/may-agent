import { Type, defineApp } from "@may-agent/sdk/app";
import { describe, expect, it } from "bun:test";
import { assertValidAppInput, validateAppDefinition } from "./definition-validation.js";

const inputSchema = Type.Object({ kind: Type.String(), data: Type.Unknown() });

describe("App input validation", () => {
  it("validates resource detectors at the installed App boundary", () => {
    const detector = {
      id: "build",
      type: "build.state",
      description: "Read builds",
      intervalMs: 60_000,
      timeoutMs: 1000,
      inspect: async () => ({ state: "running" }),
    };
    const app = defineApp({ id: "builds", version: 1, agent: "worker", inputSchema, observers: [detector] });
    expect(validateAppDefinition(app)).toEqual([]);
    for (const change of [
      { timeoutMs: Infinity },
      { timeoutMs: 0 },
      { type: "" },
      { description: "" },
      { run: async () => [] },
    ]) {
      expect(validateAppDefinition({ ...app, observers: [{ ...detector, ...change }] }).length).toBeGreaterThan(0);
    }
  });
  const definition = defineApp({
    id: "research",
    version: 1,
    agent: "researcher",
    inputSchema: Type.Union([
      Type.Object({ kind: Type.Literal("scan"), data: Type.Object({ source: Type.String() }) }),
      Type.Object({
        kind: Type.Literal("inspect"),
        data: Type.Object({ url: Type.String() }, { additionalProperties: false }),
      }),
      Type.Object({ kind: Type.Literal("status"), data: Type.Object({}, { additionalProperties: false }) }),
    ]),
  });

  it("requires an installed chooser and explicit shared retention for Pi reuse", () => {
    const piSession = { scope: "review", retention: "session", choose: () => "resume" };
    expect(validateAppDefinition({ ...definition, tasks: { piSession } })).toEqual([]);
    for (const change of [{ scope: " " }, { retention: undefined }, { choose: "resume" }]) {
      expect(validateAppDefinition({ ...definition, tasks: { piSession: { ...piSession, ...change } } }).join())
        .toContain("piSession");
    }
  });

  it("reports the selected input's field, not another variant's discriminator", () => {
    expect(() => assertValidAppInput(definition, { kind: "inspect", data: {} })).toThrow(
      "Invalid input for App research at /data: must have required properties url",
    );
    expect(() =>
      assertValidAppInput(definition, {
        kind: "inspect",
        data: { url: "https://example.org/paper", ignoredRequirement: "archive" },
      }),
    ).toThrow("Invalid input for App research at /data/ignoredRequirement");
    expect(() => assertValidAppInput(definition, { kind: "unknown", data: {} })).toThrow(
      "Invalid input for App research",
    );
  });

  it("allows fixed operations and enforces the whole schema before selecting diagnostics", () => {
    const input = { kind: "status", data: {} };
    expect(() => assertValidAppInput(definition, input)).not.toThrow();
    expect(() =>
      assertValidAppInput(
        {
          ...definition,
          inputSchema: { ...definition.inputSchema, not: Type.Object({ kind: Type.Literal("status") }) },
        },
        input,
      ),
    ).toThrow("Invalid input for App research");
  });

  it("reports expected alternatives and nested constraints without echoing rejected values", () => {
    const app = {
      ...definition,
      inputSchema: Type.Object({
        kind: Type.Literal("inspect"),
        data: Type.Object({
          purpose: Type.Union([Type.Literal("outcome"), Type.Literal("ongoing")]),
          acceptance: Type.Array(Type.String(), { minItems: 1 }),
          assignment: Type.Optional(Type.Object({ agent: Type.String() })),
        }),
      }),
    };
    const data = { purpose: "outcome", acceptance: ["Reviewed"] };
    let message = "";
    try {
      assertValidAppInput(app, { kind: "inspect", data: { ...data, purpose: "private-invalid-value" } });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("/data/purpose");
    expect(message).toContain('"allowedValue":"outcome"');
    expect(message).toContain('"allowedValue":"ongoing"');
    expect(message).not.toContain("private-invalid-value");
    expect(() => assertValidAppInput(app, { kind: "inspect", data: { ...data, acceptance: [] } })).toThrow(
      "/data/acceptance: must not have fewer than 1 items",
    );
    expect(() => assertValidAppInput(app, { kind: "inspect", data: { ...data, assignment: {} } })).toThrow(
      "/data/assignment: must have required properties agent",
    );
    expect(() => assertValidAppInput(app, { kind: "inspect", data })).not.toThrow();
  });

  it("bounds schema diagnostics and marks omitted details", () => {
    const app = { ...definition, inputSchema: Type.Literal("x".repeat(5000)) };
    let message = "";
    try {
      assertValidAppInput(app, { kind: "inspect", data: {} });
    } catch (error) {
      message = String(error);
    }
    expect(message.length).toBeLessThan(1800);
    expect(message).toContain("diagnostics truncated");
  });

  it("keeps root references available when selecting the matching input kind's errors", () => {
    const app = {
      ...definition,
      inputSchema: {
        ...Type.Union([
          ...Array.from({ length: 10 }, (_, index) => Type.Object({
            kind: Type.Literal(`irrelevant-${index}`), data: Type.Object({ required: Type.String() }),
          })),
          Type.Object({ kind: Type.Literal("other"), data: Type.String() }),
          Type.Object({ kind: Type.Literal("inspect"), data: Type.Unsafe({ $ref: "#/$defs/choice" }) }),
        ]),
        $defs: { choice: Type.Union([Type.Literal("outcome"), Type.Literal("ongoing")]) },
      },
    };
    expect(() => assertValidAppInput(app, { kind: "inspect", data: "wrong" })).toThrow(
      'Invalid input for App research at /data: must be equal to constant {"allowedValue":"outcome"}',
    );
    expect(() => assertValidAppInput(app, { kind: "inspect", data: "ongoing" })).not.toThrow();
  });


});

describe("canonical App definition validation", () => {
  it("accepts one complete canonical declaration", () => {
    const definition = defineApp({
      id: "evaluation",
      version: 1,
      agent: "evaluator",
      inputSchema,
      task: ({ id, input }) => ({
        kind: "desired",
        intent: {
          id: `input/${id}`,
          parentId: "evaluation",
          outcome: `Handle ${input.kind}`,
          acceptance: ["Input handled"],
        },
      }),
      subscriptions: [
        {
          id: "evaluation-request",
          event: "evaluation.requested",
          toInput: (event) => ({ kind: "request", data: event.data }),
        },
      ],
      observations: ["evaluation.reviewed"],
      schedules: [
        {
          id: "review",
          intervalMs: 60_000,
          input: { kind: "review", data: {} },
        },
        {
          id: "task-wake",
          intervalMs: 60_000,
          event: {
            type: "evaluation.review.due",
            data: { project: "evaluation" },
          },
        },
      ],
      observers: [{ id: "health", intervalMs: 60_000, run: async () => [] }],
      metrics: [
        {
          id: "evaluation.coverage",
          sourceQuery: "SELECT 1 AS value",
          measureInterval: 60_000,
          config: { calculation: { method: "mean", windowMs: 300_000, minSamples: 3 } },
        },
      ],
      actions: {
        evaluate: {
          description: "Evaluate one request",
          inputSchema: Type.Object({ id: Type.String() }),
          toInput: (data) => ({ kind: "evaluate", data }),
        },
      },
      workspace: { kind: "local", localPath: "." },
      tasks: {
        maxConcurrent: 2,
      },
    });

    expect(validateAppDefinition(definition)).toEqual([]);
  });

  it("requires the current agent field and rejects retired aliases", () => {
    expect(validateAppDefinition({ id: "legacy", version: 1, agent: "worker", inputSchema })).toEqual([]);
    expect(validateAppDefinition({ id: "ambiguous", version: 1, agent: "one", owner: "two", inputSchema })).toContain(
      "App ambiguous owner is retired; use agent",
    );
    expect(validateAppDefinition({ id: "missing", version: 1, inputSchema })).toContain(
      "App missing agent must be a non-empty string",
    );
  });

  it("rejects malformed canonical declarations", () => {
    expect(
      validateAppDefinition({
        id: "broken",
        version: 1,
        agent: "owner",
        inputSchema: {},
        inbox: { batch: "single", maxConcurrent: 0 },
        subscriptions: [
          { id: "same", event: "one" },
          { id: "same", event: {}, toInput() {} },
        ],
        observations: ["", {}],
        actions: {
          missing: { description: "Missing translation", inputSchema: {} },
          legacy: {
            description: "Retired event translation",
            inputSchema: {},
            toEvent() {
              return { type: "legacy.event", data: {} };
            },
          },
        },
        schedules: [
          { id: "tick", intervalMs: 0, input: { kind: "" } },
          { id: "missing-target", intervalMs: 1 },
          {
            id: "ambiguous-target",
            intervalMs: 1,
            input: { kind: "request", data: {} },
            event: { type: "request.due", data: {} },
          },
          {
            id: "invalid-event",
            intervalMs: 1,
            event: { type: "", data: {} },
            catchUp: "latest",
          },
        ],
        metrics: [
          { id: "same", sourceQuery: "", measureInterval: 0, config: { calculation: { method: "mean" } } },
          { id: "same", sourceQuery: "SELECT 1", sourceCommand: "echo 1" },
        ],
        tasks: { subscriptions: ["task.requested"] },
      }),
    ).toEqual(
      expect.arrayContaining([
        "App broken subscription id is duplicated: same",
        "App broken subscription same requires toInput",
        "App broken subscription same requires a valid event selector",
        "App broken observations must contain valid event selectors",
        "App broken inbox is retired; the Host owns request scheduling",
        "App broken action missing requires toInput",
        "App broken action legacy requires toInput",
        "App broken action legacy cannot use retired toEvent",
        "App broken schedule tick intervalMs must be positive",
        "App broken schedule tick requires a valid App input",
        "App broken schedule missing-target requires exactly one App input or event",
        "App broken schedule ambiguous-target requires exactly one App input or event",
        "App broken schedule invalid-event requires a valid event",
        "App broken event schedule invalid-event cannot configure inbox catch-up",
        "App broken metric id is duplicated: same",
        "App broken metric same sourceQuery must be non-empty",
        "App broken metric same measureInterval must be positive",
        "App broken metric same: mean calculation requires windowMs",
        "App broken metric same cannot declare both sourceQuery and sourceCommand",
        "App broken tasks.subscriptions/resolve are retired; use subscriptions.toInput and task",
      ]),
    );
  });

  it("requires Task policy whenever input resolves to a Task", () => {
    expect(
      validateAppDefinition({
        id: "missing-task-policy",
        version: 1,
        agent: "owner",
        inputSchema,
        task: () => ({ kind: "existing", taskId: "work/current" }),
      }),
    ).toContain("App missing-task-policy task requires a tasks policy");
  });

  it("requires executable Task result boundary policies", () => {
    const app = { id: "sample", version: 1, agent: "worker", inputSchema };
    expect(validateAppDefinition({ ...app, tasks: { closeOnResult: () => null } })).toEqual([]);
    expect(validateAppDefinition({ ...app, tasks: { closeOnResult: true } })).toContain(
      "App sample task closeOnResult must be a function",
    );
    expect(validateAppDefinition({ ...app, tasks: { translateBlockedResult: () => null } })).toEqual([]);
    expect(validateAppDefinition({ ...app, tasks: { translateBlockedResult: true } })).toContain(
      "App sample task translateBlockedResult must be a function",
    );
  });

  it("validates AppTaskPolicy.maxAttemptMs static values and allows Task-scoped policy functions", () => {
    const app = { id: "sample", version: 1, agent: "worker", inputSchema };
    expect(validateAppDefinition({ ...app, tasks: { maxAttemptMs: 60_000 } })).toEqual([]);
    expect(validateAppDefinition({ ...app, tasks: { maxAttemptMs: 2_147_483_647 } })).toEqual([]);
    expect(validateAppDefinition({ ...app, tasks: { maxAttemptMs: "unlimited" } })).toEqual([]);
    expect(validateAppDefinition({ ...app, tasks: { maxAttemptMs: () => undefined } })).toEqual([]);
    for (const invalid of [0, -1, 1.5, 2_147_483_648, Number.NaN, Number.POSITIVE_INFINITY, "30m"]) {
      expect(validateAppDefinition({ ...app, tasks: { maxAttemptMs: invalid } })).toContain(
        "App sample task maxAttemptMs must be an integer from 1 to 2147483647, unlimited, or a function",
      );
    }
  });

  it("accepts direct conversational requests and requires explicit kinds beside a Task path", () => {
    expect(
      validateAppDefinition({
        id: "may",
        version: 1,
        agent: "may",
        inputSchema,
        conversation: { mode: "task", conversationId: "may:primary" },
      }),
    ).toEqual([]);
    expect(
      validateAppDefinition({
        id: "invalid-may",
        version: 1,
        agent: "may",
        inputSchema,
        conversation: { mode: "task", conversationId: "  " },
      }),
    ).toContain("App invalid-may conversation conversationId must be a non-empty string");
    expect(
      validateAppDefinition({
        id: "ambiguous-may",
        version: 1,
        agent: "may",
        inputSchema,
        conversation: { mode: "task" },
        task: () => ({ kind: "existing", taskId: "conversation/duplicate" }),
        tasks: {},
      }),
    ).toContain("App ambiguous-may with both conversation and task must declare conversation.inputKinds");
    expect(
      validateAppDefinition({
        id: "split-may",
        version: 1,
        agent: "may",
        inputSchema,
        conversation: { mode: "task", inputKinds: ["probe"] },
        task: () => ({ kind: "existing", taskId: "goal/current" }),
        tasks: {},
      }),
    ).toEqual([]);
  });
});

it("validates the optional automatic attempt allowance at the App boundary", () => {
  const app = defineApp({ id: "sample", version: 1, agent: "owner", inputSchema, tasks: { maxConsecutiveFailures: 3 } });
  expect(validateAppDefinition(app)).toEqual([]);
  expect(validateAppDefinition({ ...app, tasks: undefined })).toEqual([]);
  expect(validateAppDefinition({ ...app, tasks: { maxConsecutiveFailures: "unlimited" } })).toEqual([]);
  for (const invalid of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "3", null, false]) {
    expect(validateAppDefinition({ ...app, tasks: { maxConsecutiveFailures: invalid } }))
      .toContain("App sample task maxConsecutiveFailures must be a positive safe integer or unlimited");
  }
});
