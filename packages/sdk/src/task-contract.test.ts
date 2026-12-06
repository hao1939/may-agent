import { describe, expect, it } from "bun:test";
import { Type } from "typebox";
import { observationCondition } from "./observer.js";
import { Check } from "typebox/value";
import {
  admitTaskChanges,
  admitTaskReconcileResult,
  admitTaskResultForSchema,
  admitTaskVerificationResult,
  taskAgentResultSchema,
  taskReconcileResultSchema,
  taskChangesSchema,
} from "./task-contract.js";

it("keeps caller progress interest in both live and final admission", () => {
  for (const progress of [undefined, "immediate", "next-wake"] as const) {
    const conditions = [{ requestId: "review", ...(progress ? { progress } : {}) }];
    expect(admitTaskChanges({ conditions })).toMatchObject({ ok: true, changes: { conditions } });
    expect(admitTaskResultForSchema(taskAgentResultSchema, {
      state: "waiting", summary: "Await review", facts: [], conditions,
    })).toMatchObject({ ok: true, result: { conditions } });
  }
  for (const progress of [null, true, "soon"]) {
    expect(admitTaskChanges({ conditions: [{ requestId: "review", progress }] }).ok).toBe(false);
  }
  expect(admitTaskChanges({ conditions: [{ id: "build", type: "build.finished", subject: "build:one",
    expected: "done", owner: "app:builder", progress: "next-wake" }] }).ok).toBe(false);
});

it("allows open Requests without a reason in live and final Task changes while retaining the legacy contract", () => {
  const requestUpdates = [{ id: "ask", expectedRevision: 0, scope: "Test the change", disposition: "open" }];
  const changes = { communication: [{ id: "accept", inputId: "input", requestUpdates }] };
  expect(Check(taskChangesSchema, changes)).toBe(true);
  for (const schema of [taskAgentResultSchema, taskReconcileResultSchema]) {
    expect(
      admitTaskResultForSchema(schema, { state: "waiting", summary: "Accepted", facts: [], ...changes })?.ok,
    ).toBe(true);
  }
});

it("admits exact result scope consistently for agent and workflow results", () => {
  for (const state of ["converged", "waiting", "incomplete"] as const) {
    expect(admitTaskReconcileResult({ state, summary: "Progress only", facts: ["inspected"], inputKeys: [] }))
      .toMatchObject({ ok: true, result: { inputKeys: [] } });
    const output = { state, summary: "Reviewed the earlier request", facts: ["request:read"], inputKeys: ["earlier"] };
    for (const schema of [taskAgentResultSchema, taskReconcileResultSchema]) {
      const admitted = admitTaskResultForSchema(schema, output);
      expect(admitted).toMatchObject({ ok: true, result: output });
      if (admitted?.ok) expect(admitTaskResultForSchema(schema, admitted.result)).toEqual(admitted);
    }
  }
  for (const inputKeys of [null, "earlier", [""], [" "], ["earlier", "earlier"], Array.from({ length: 65 }, (_, i) => `${i}`)]) {
    expect(admitTaskReconcileResult({ state: "converged", summary: "Done", facts: [], inputKeys }).ok).toBe(false);
  }
  expect(admitTaskReconcileResult({ state: "needs-agent", summary: "Delegate", facts: [], inputKeys: ["earlier"] }).ok).toBe(false);
});

it("routes persisted Task result schemas through the same semantic admission", () => {
  const convergedReview = {
    state: "converged",
    summary: "Review later is not a converged result",
    facts: [],
    reviewAt: Date.now() + 60_000,
  };
  const noProgressContinuation = {
    state: "waiting",
    continue: true,
    summary: "Continuation needs evidence of useful work",
    facts: [],
  };

  for (const invalid of [convergedReview, noProgressContinuation]) {
    expect(Check(taskAgentResultSchema, invalid)).toBe(true);
    expect(admitTaskResultForSchema(structuredClone(taskAgentResultSchema), invalid)).toEqual(
      admitTaskReconcileResult(invalid),
    );
    expect(admitTaskResultForSchema(taskAgentResultSchema, invalid)?.ok).toBe(false);
  }
  expect(
    admitTaskResultForSchema(taskReconcileResultSchema, {
      state: "needs-agent",
      summary: "Workflow requests a worker",
      facts: [],
    })?.ok,
  ).toBe(false);
  expect(admitTaskResultForSchema(Type.Object({ value: Type.String() }), { value: "ordinary" })).toBeNull();
});

it("admits independent reporting and useful continuation without inventing a wait", () => {
  const result = {
    state: "waiting",
    continue: true,
    report: true,
    summary: "Review requested; prepare independent notes next",
    facts: ["review:requested"],
  };
  expect(Check(taskAgentResultSchema, result)).toBe(true);
  const admitted = admitTaskReconcileResult(result);
  expect(admitted.ok).toBe(true);
  if (!admitted.ok) throw new Error(admitted.error);
  expect(admitTaskReconcileResult(admitted.result)).toEqual(admitted);
  expect(admitted.result).toMatchObject({ state: "waiting", report: true, continue: true });
  for (const invalid of [{ continue: false }, { state: "converged" }, { facts: [] }]) {
    expect(admitTaskReconcileResult({ ...result, ...invalid }).ok).toBe(false);
  }
});

describe("App stop contract", () => {
  const incomplete = {
    state: "incomplete",
    summary: "Optional export is not feasible",
    response: "The requested export needs owner help.",
    facts: ["analysis:export"],
    result: { partial: "Feasibility findings" },
  };
  it("admits a non-success decision and keeps normalization replayable", () => {
    expect(Check(taskAgentResultSchema, incomplete)).toBe(true);
    const admitted = admitTaskReconcileResult(incomplete);
    expect(admitted).toEqual({ ok: true, result: incomplete });
    if (!admitted.ok) throw new Error("expected admitted stop");
    expect(admitTaskReconcileResult(admitted.result)).toEqual(admitted);
  });
  it.each([{ facts: [] }, { actions: [] }, { conditions: [] }, { dependencies: [] }])(
    "rejects incomplete or mixed stop decisions: %j",
    (extra) => {
      expect(admitTaskReconcileResult({ ...incomplete, ...extra }).ok).toBe(false);
      expect(admitTaskResultForSchema(taskAgentResultSchema, { ...incomplete, ...extra })?.ok).toBe(false);
    },
  );
});

describe("project task handler contract", () => {
  it.each([
    ["external-review", false],
    ["review.completed", true],
    ["custom.fact", true],
  ] as const)("requires publishable namespaced Condition types: %s", (type, valid) => {
    const output = {
      state: "waiting",
      summary: "Await exact review",
      facts: [],
      conditions: [
        {
          id: "review",
          type,
          subject: "review:candidate",
          expected: true,
          owner: "human",
        },
      ],
    };
    expect(Check(taskAgentResultSchema, output)).toBe(valid);
    expect(admitTaskReconcileResult(output).ok).toBe(valid);
  });
  it("agrees with the finish admission boundary on quiet waits and explicit facts-backed reports", () => {
    for (const state of ["waiting", "incomplete", "converged", "needs-agent"] as const) {
      for (const facts of [[], ["source:access-denied"]]) {
        for (const report of [undefined, true, false]) {
          const output = { state, summary: "Access is missing", facts, ...(report === undefined ? {} : { report }) };
          const valid =
            state !== "needs-agent" &&
            report !== false &&
            (report !== true || (state !== "converged" && facts.length > 0)) &&
            (state !== "incomplete" || facts.length > 0);
          expect({ output, valid: admitTaskResultForSchema(taskAgentResultSchema, output)?.ok ?? false }).toEqual({
            output,
            valid,
          });
          const admitted = admitTaskReconcileResult(output);
          expect({ output, valid: admitted.ok }).toEqual({ output, valid });
          if (admitted.ok) {
            expect(admitted.result).toMatchObject(output);
            expect(Check(taskAgentResultSchema, admitted.result)).toBe(true);
            expect(admitTaskReconcileResult(admitted.result)).toEqual(admitted);
          }
        }
      }
    }
  });

  it("exposes the admitted Condition owner syntax to the agent before finish", () => {
    const owners = [
      ["human", true],
      ["human:requester", true],
      ["app:measurement", true],
      ["source-owner:sample/Read.v2", true],
      ["  human  ", true],
      ["\tapp:measurement\n", true],
      ["", false],
      ["   ", false],
      ["human requester", false],
      ["Human:requester", false],
      ["app:", false],
      ["app:two words", false],
      ["app:sample:owner", false],
    ] as const;
    for (const [owner, valid] of owners) {
      const output = {
        state: "waiting",
        summary: "Waiting for source access",
        facts: ["source:sample"],
        conditions: [
          {
            id: "source-access",
            type: "source.access",
            subject: "source:sample",
            expected: true,
            owner,
          },
        ],
      };
      expect({ owner, valid: Check(taskAgentResultSchema, output) }).toEqual({ owner, valid });
      const admitted = admitTaskReconcileResult(output);
      expect({ owner, valid: admitted.ok }).toEqual({ owner, valid });
      if (admitted.ok) {
        expect((admitted.result.conditions?.[0] as { owner?: string })?.owner).toBe(owner.trim());
        expect(Check(taskAgentResultSchema, admitted.result)).toBe(true);
      }
    }
  });

  it("rejects legacy close actions instead of manufacturing a successful outcome", () => {
    const result = {
      state: "converged",
      summary: "Withdraw the child scope",
      facts: ["owner:withdrawal"],
      actions: [{ kind: "close-task", taskId: "child", expectedGeneration: 1, summary: "No longer needed" }],
    };
    expect(Check(taskAgentResultSchema, result)).toBe(false);
    expect(admitTaskReconcileResult(result)).toMatchObject({
      ok: false,
      error:
        "actions[0].kind must be unblock-task or retire-condition; revise requirements through tasks update and delegate new work through requests",
    });
  });

  it("normalizes exact Condition retirement and an absolute waiting review", () => {
    expect(
      admitTaskReconcileResult(
        {
          state: "waiting",
          summary: "Reconsider this exact request later",
          reviewAt: 1_800_000_000_000,
          facts: ["budget:deferred"],
          actions: [
            {
              kind: "retire-condition",
              conditionId: "obsolete-review",
              expectedConditionGeneration: 2,
              reason: "This exact link is obsolete",
            },
          ],
        },
      ),
    ).toEqual({
      ok: true,
      result: {
        state: "waiting",
        summary: "Reconsider this exact request later",
        reviewAt: 1_800_000_000_000,
        facts: ["budget:deferred"],
        actions: [
          {
            kind: "retire-condition",
            conditionId: "obsolete-review",
            expectedConditionGeneration: 2,
            reason: "This exact link is obsolete",
          },
        ],
      },
    });
    expect(
      admitTaskReconcileResult(
        {
          state: "converged",
          summary: "done",
          reviewAt: 1_800_000_000_000,
          facts: [],
        },
      ),
    ).toEqual({ ok: false, error: "reviewAt is valid only for waiting" });
  });

  it("preserves a caller response separately from task summary", () => {
    expect(
      admitTaskReconcileResult(
        {
          state: "converged",
          summary: "Conversation request answered",
          response: "Here is the answer the caller asked for.",
          facts: ["request:conversation-1"],
        },
      ),
    ).toEqual({
      ok: true,
      result: {
        state: "converged",
        summary: "Conversation request answered",
        response: "Here is the answer the caller asked for.",
        facts: ["request:conversation-1"],
        actions: [],
      },
    });
    expect(
      admitTaskReconcileResult(
        { state: "converged", summary: "Answered", response: "   ", facts: [] },
      ),
    ).toEqual({ ok: false, error: "response must be a non-empty string" });
  });

  it("carries a bounded App-defined structured result across task states", () => {
    const output = {
      state: "converged" as const,
      summary: "Classified the terminal run",
      result: { productVerdict: "none", cause: "pipeline-artifact" },
      facts: ["pipeline-run:42"],
    };
    expect(admitTaskReconcileResult(output)).toEqual({
      ok: true,
      result: { ...output, actions: [] },
    });
    expect(Check(taskAgentResultSchema, output)).toBeTrue();
    expect(admitTaskReconcileResult({ ...output, state: "waiting" })).toEqual({
      ok: true,
      result: { ...output, state: "waiting", actions: [] },
    });
    expect(admitTaskReconcileResult({ ...output, result: { value: "x".repeat(17 * 1024) } })).toEqual({
      ok: false,
      error: "result exceeds the 16384-byte limit",
    });
  });

  it("separates submitted work from the caller's decision to wait", () => {
    const request = { id: "review", appId: "evaluation", input: { kind: "message", data: { text: "Review" } } };
    const submitted = {
      state: "converged",
      summary: "Submitted for independent handling",
      facts: [],
      requests: [request],
    };
    expect(Check(taskAgentResultSchema, submitted)).toBe(true);
    expect(admitTaskReconcileResult(submitted)).toMatchObject({
      ok: true,
      result: { requests: [request] },
    });
    const waiting = {
      ...submitted,
      state: "waiting",
      conditions: [{ requestId: "review" }],
      continue: true,
      facts: ["Other useful work remains"],
    };
    expect(Check(taskAgentResultSchema, waiting)).toBe(true);
    expect(admitTaskReconcileResult(waiting)).toMatchObject({
      ok: true,
      result: { requests: [request], conditions: [{ requestId: "review" }], continue: true },
    });
    // Runtime admission resolves references to requests saved earlier in this Task generation.
    expect(admitTaskReconcileResult({ ...waiting, conditions: [{ requestId: "saved" }] }).ok).toBe(
      true,
    );
    expect(admitTaskReconcileResult({ ...waiting, state: "converged" })).toEqual({
      ok: false,
      error: "Conditions are valid only for waiting",
    });
    expect(Check(taskAgentResultSchema, { ...submitted, requests: [{ ...request, waitForResult: true }] })).toBe(false);
    expect(admitTaskReconcileResult({ ...waiting, dependencies: [request] })).toEqual({
      ok: false,
      error: "dependencies is retired; use requests and request Conditions",
    });
    expect(Check(taskAgentResultSchema, { ...waiting, requests: undefined, dependencies: [request] })).toBe(false);
  });

  it("uses explicit requests and caller Conditions for App work", () => {
    const request = {
      id: "review", appId: "evaluation", taskId: "review/current",
      input: { kind: "deep-scan", data: { reason: "caller-review" } },
    };
    const waiting = {
      state: "waiting", summary: "Waiting for independent review", facts: ["review:requested"],
      requests: [request], conditions: [{ requestId: request.id, progress: "immediate" }],
    };
    expect(Check(taskAgentResultSchema, waiting)).toBe(true);
    expect(admitTaskReconcileResult(waiting)).toMatchObject({ ok: true,
      result: { requests: [request], conditions: waiting.conditions } });
    expect(admitTaskReconcileResult({ ...waiting, response: "I will tell you when it finishes." }))
      .toEqual({ ok: false, error: "waiting cannot include response; put operational progress in summary" });
    expect(admitTaskReconcileResult({ ...waiting, requests: [{ ...request, taskId: " " }] }))
      .toEqual({ ok: false, error: "requests[0].taskId must be a non-empty string when present" });
  });

  it("rejects raw child specifications in both schema and admission", () => {
    const output = {
      state: "waiting",
      summary: "Delegate work",
      facts: ["needed"],
      actions: [{ kind: "create-task", id: "child", outcome: "Measure", acceptance: ["Measured"] }],
    };
    expect(Check(taskAgentResultSchema, output)).toBeFalse();
    expect(admitTaskReconcileResult(output)).toEqual({
      ok: false,
      error:
        "actions[0].kind must be unblock-task or retire-condition; revise requirements through tasks update and delegate new work through requests",
    });
  });

  it("accepts the established human identity for an accountable timed wait", () => {
    const result = {
      state: "waiting",
      summary: "Waiting for the operator",
      facts: [],
      conditions: [
        {
          id: "auth-restored",
          type: "external.fact",
          subject: "credential:provider",
          expected: { status: "valid" },
          owner: "human",
        },
      ],
    };
    expect(Check(taskAgentResultSchema, result)).toBeTrue();
    expect(admitTaskReconcileResult(result).ok).toBeTrue();
  });

  it.each([
    { outcome: "Corrected work", input: { source: "beta" } },
    { agent: "other" },
    { owner: "other", workflow: null },
    { executor: "worker" },
    { priority: "P1" },
  ])("rejects raw assignment updates at both result boundaries: %j", (change) => {
    const output = {
      state: "converged",
      summary: "Proposed correction",
      facts: ["scope:corrected"],
      actions: [{ kind: "update-task", taskId: "child", expectedGeneration: 1, ...change }],
    };
    expect(Check(taskAgentResultSchema, output)).toBe(false);
    expect(admitTaskReconcileResult(output)).toEqual({
      ok: false,
      error: "actions[0].update-task is retired; use tasks update or TaskAttempt.reviseTask before returning a result",
    });
  });

  it("rejects the removed expectedRevision action field", () => {
    expect(
      admitTaskReconcileResult(
        {
          state: "converged",
          summary: "Attempted a legacy update",
          facts: ["task:work/stale"],
          actions: [
            {
              kind: "unblock-task",
              taskId: "work/stale",
              expectedRevision: 3,
              reason: "This legacy action must not be admitted.",
            },
          ],
        },
      ),
    ).toEqual({
      ok: false,
      error: "actions[0].expectedGeneration must be a positive integer",
    });
  });

  it("keeps failure outside the public handler states", () => {
    expect(
      admitTaskReconcileResult({ state: "failed", summary: "attempt failed", facts: [] }),
    ).toEqual({ ok: false, error: "state must be converged, waiting, or incomplete" });
  });

  it.each(["needs-agent", "needs-owner"])("rejects obsolete %s execution decisions at every result boundary", (state) => {
    const output = { state, summary: "Novel judgment", facts: ["scope:novel"] };
    expect(admitTaskReconcileResult(output)).toEqual({
      ok: false, error: "state must be converged, waiting, or incomplete",
    });
    for (const schema of [taskAgentResultSchema, taskReconcileResultSchema]) {
      expect(Check(schema, output)).toBe(false);
      expect(admitTaskResultForSchema(structuredClone(schema), output)?.ok).toBe(false);
    }
  });

  it("uses the model schema as the exact runtime admission boundary", () => {
    const withUnknownResultField = admitTaskReconcileResult(
      { state: "converged", summary: "done", facts: [], unexpected: true },
    );
    expect(withUnknownResultField.ok).toBe(false);

    const withUnknownActionField = admitTaskReconcileResult(
      {
        state: "converged",
        summary: "created",
        facts: ["proof"],
        actions: [
          {
            kind: "unblock-task",
            taskId: "work/exact",
            expectedGeneration: 1,
            reason: "Reconsider the wait",
            unexpected: true,
          },
        ],
      },
    );
    expect(withUnknownActionField.ok).toBe(false);

    expect(
      admitTaskVerificationResult({
        accepted: true,
        summary: "verified",
        facts: [],
        unexpected: true,
      }).ok,
    ).toBe(false);
  });

  it("admits observer watch shorthand and afterSeconds fallback only when waiting", () => {
    const waiting = {
      state: "waiting",
      summary: "Watch PR and schedule fallback check",
      facts: ["pr:660"],
      afterSeconds: 60,
      conditions: [{ watch: "github-pull-request", resource: "github:hao1939/may-agent#660" }],
    };
    expect(Check(taskAgentResultSchema, waiting)).toBe(true);
    expect(admitTaskReconcileResult(waiting)).toMatchObject({
      ok: true,
      result: {
        state: "waiting",
        afterSeconds: 60,
        conditions: [{ watch: "github-pull-request", resource: "github:hao1939/may-agent#660" }],
      },
    });
    expect(admitTaskChanges({ conditions: [{ watch: "github-pull-request", resource: "github:hao1939/may-agent#660" }] }))
      .toMatchObject({ ok: true });
    expect(admitTaskReconcileResult({ state: "converged", summary: "Done", facts: [], afterSeconds: 10 }))
      .toEqual({ ok: false, error: "afterSeconds is valid only for waiting" });
    expect(admitTaskReconcileResult({ ...waiting, afterSeconds: 0 }))
      .toEqual({ ok: false, error: "afterSeconds must be a positive integer number of seconds" });
  });

  it("admits waiting for runtime validation against newly declared or saved waits", () => {
    expect(
      admitTaskReconcileResult({ state: "waiting", summary: "Waiting", facts: [], conditions: [] }).ok,
    ).toBe(true);

    expect(
      admitTaskReconcileResult(
        {
          state: "waiting",
          summary: "Waiting for credential observation",
          facts: ["credential is absent"],
          conditions: [
            {
              id: "credential-ready:xhs",
              type: "credential.ready",
              subject: "credential:xhs",
              expected: { field: "state", equals: "ready" },
              owner: "app:credential-provider",
              requestedAction: "Restore the xhs credential or confirm that it should remain disabled.",
            },
          ],
        },
      ).ok,
    ).toBe(true);

    const untypedConditionResult = {
      state: "waiting",
      summary: "Waiting for approval",
      facts: [],
      conditions: [
        {
          id: "approval",
          type: "approval.granted",
          subject: "approval",
          expected: true,
        },
      ],
    };
    expect(Check(taskAgentResultSchema, untypedConditionResult)).toBe(false);
    expect(admitTaskReconcileResult(untypedConditionResult)).toEqual({
      ok: false,
      error: "conditions[0].subject must be a typed subject",
    });

    expect(
      admitTaskReconcileResult(
        {
          state: "waiting",
          summary: "Waiting with a retired Condition interval",
          facts: [],
          conditions: [
            {
              id: "credential-ready:xhs",
              type: "credential.ready",
              subject: "credential:xhs",
              expected: "ready",
              owner: "app:credential-provider",
              reviewAfterMs: 1000,
            },
          ],
        },
      ).ok,
    ).toBe(false);

    const incompleteCondition = {
      state: "waiting",
      summary: "Waiting without accountable recovery",
      facts: [],
      conditions: [
        {
          id: "credential-ready:xhs",
          type: "credential.ready",
          subject: "credential:xhs",
          expected: "ready",
        },
      ],
    };
    expect(admitTaskReconcileResult(incompleteCondition)).toEqual({
      ok: false,
      error: "conditions[0].owner must be a canonical non-empty identity",
    });
    expect(
      admitTaskReconcileResult(
        {
          ...incompleteCondition,
          conditions: [{ ...incompleteCondition.conditions[0], owner: "Hao" }],
        },
      ),
    ).toEqual({ ok: false, error: "conditions[0].owner must be a canonical kind:identity" });
    expect(
      admitTaskReconcileResult(
        {
          ...incompleteCondition,
          conditions: [{ ...incompleteCondition.conditions[0], owner: "app:credential-provider" }],
        },
      ),
    ).toMatchObject({
      ok: true,
      result: {
        state: "waiting",
        conditions: [{ id: "credential-ready:xhs", owner: "app:credential-provider" }],
      },
    });
  });

  it("rejects Conditions that turn task state into a second scheduler", () => {
    for (const type of ["project.state", "project.task.tick", "task-field", "task-phase", "task.phase"]) {
      expect(
        admitTaskReconcileResult(
          {
            state: "waiting",
            summary: "Waiting on internal task state",
            facts: [],
            conditions: [
              {
                id: `internal-${type}`,
                type,
                subject: "task:child",
                expected: { field: "phase", equals: "converged" },
              },
            ],
          },
        ),
      ).toEqual({
        ok: false,
        error: `conditions[0].type ${type} is internal task scheduling; use a direct child, dependsOn, or an external observable Condition`,
      });
    }
  });

  it("admits only explicit verifier verdicts", () => {
    expect(
      admitTaskVerificationResult({
        accepted: true,
        summary: "Postcondition holds.",
        facts: ["artifact:present"],
      }),
    ).toEqual({
      ok: true,
      result: {
        accepted: true,
        summary: "Postcondition holds.",
        facts: ["artifact:present"],
      },
    });
    expect(
      admitTaskVerificationResult({
        accepted: "yes",
        summary: "Ambiguous verdict",
        facts: [],
      }),
    ).toEqual({ ok: false, error: "verifier accepted must be boolean" });
  });

  it("keeps serialized Task result and change schemas within ratcheted model-surface budgets without duplicating fields", () => {
    const resultJson = JSON.stringify(taskAgentResultSchema);
    const changesJson = JSON.stringify(taskChangesSchema);
    expect(resultJson.length).toBeLessThanOrEqual(8_400);
    expect(changesJson.length).toBeLessThanOrEqual(6_500);
    expect(resultJson).not.toContain('"not":');
    expect(resultJson.match(/"expectedConditionGeneration":\{/g)?.length).toBe(1);
    expect(resultJson.match(/"requestUpdates":\{/g)?.length).toBe(1);

    for (const disallowed of [
      { state: "converged", summary: "Done", facts: [], continue: true },
      { state: "converged", summary: "Done", facts: ["ok"], report: true },
      { state: "incomplete", summary: "Blocked", facts: ["err"], continue: true },
      { state: "incomplete", summary: "Blocked", facts: ["err"], requests: [] },
      { state: "incomplete", summary: "Blocked", facts: ["err"], communication: [] },
    ]) {
      expect(admitTaskReconcileResult(disallowed).ok).toBe(false);
      expect(admitTaskResultForSchema(taskAgentResultSchema, disallowed)?.ok).toBe(false);
    }
  });
});


it("rejects retired result and Condition fields at both authoring entry points", () => {
  const condition = { id: "approval", type: "approval.submitted", subject: "approval:draft",
    expected: true, owner: "human:reviewer", reviewAfterMs: 60_000 };
  const result = { state: "waiting", summary: "Await approval", facts: [], conditions: [condition] };
  expect(Check(taskAgentResultSchema, result)).toBe(false);
  expect(admitTaskReconcileResult(result)).toEqual({ ok: false,
    error: "conditions[0].reviewAfterMs is retired; use Task reviewAt" });
  expect(Check(taskChangesSchema, { conditions: [condition] })).toBe(false);
  expect(admitTaskChanges({ conditions: [condition] }).ok).toBe(false);
  for (const dependencies of [[], undefined]) {
    const retired = { state: "waiting", summary: "Await review", facts: [], dependencies };
    expect(Check(taskAgentResultSchema, retired)).toBe(false);
    expect(admitTaskReconcileResult(retired)).toEqual({ ok: false,
      error: "dependencies is retired; use requests and request Conditions" });
  }
  expect(() => observationCondition({ id: "approval", appId: "reviews", type: "approval.submitted", description: "Read approval", intervalMs: 60_000, timeoutMs: 100 },
    { observerId: "approval", id: "approval", resource: "draft", expected: { approved: true }, reviewAfterMs: 60_000 } as never))
    .toThrow("reviewAfterMs is retired; use Task reviewAt");
});
