import { expect, test } from "bun:test";
import { selectPiSession } from "./managed-agent.js";

// These tests deliberately use a minimal manager and no persisted session.
// Every mode must inspect predecessor cleanup before selecting history.

function fixture(mode: "resume" | "reset" | undefined) {
  let previousReads = 0;
  const input = {
    descriptor: { id: "alex" },
    attempt: {
      task: {
        id: "input/pilot",
        generation: 1,
        agent: "alex",
      },
      role: { agent: "alex" },
      events: {},
    },
    priorExecution: () => {
      previousReads++;
      return undefined;
    },
    executionPaths: {},
  };
  const manager = {
    registryStore: { persistDir: "/nonexistent-pi-policy-test" },
  };
  const request = {
    scope: "alex-pilot-v1",
    retention: "session",
    choose: () => mode,
  };
  return { input, manager, request, reads: () => previousReads };
}

test("non-opted-in Task retains ordinary fresh B1", () => {
  const f = fixture(undefined);
  expect(selectPiSession(
    f.input as never,
    f.manager as never,
    undefined,
    f.request as never,
  )).toBeUndefined();
  expect(f.reads()).toBe(1);
});

test("fresh B1 rejects a running predecessor", () => {
  const f = fixture(undefined);
  f.input.priorExecution = () => {
    return {
      sessions: [],
      assignedKeys: [],
      attemptId: "prior",
      running: true,
    };
  };
  expect(() => selectPiSession(
    f.input as never,
    f.manager as never,
    undefined,
    f.request as never,
  )).toThrow("Previous Task execution is still running");
});

test("fresh B1 accepts a completed sessionless predecessor", () => {
  const f = fixture(undefined);
  f.input.priorExecution = () => ({
    sessions: [],
    assignedKeys: [],
    attemptId: "failed-before-session",
    running: false,
  });
  expect(selectPiSession(
    f.input as never,
    f.manager as never,
    undefined,
    f.request as never,
  )).toBeUndefined();
});

test.each(["resume", "reset"] as const)(
  "%s never overrides Host compatibility requirements",
  (mode) => {
    const f = fixture(mode);
    expect(selectPiSession(
      f.input as never,
      f.manager as never,
      undefined,
      f.request as never,
    )).toBeUndefined();
    expect(f.reads()).toBe(1);
  },
);

test("invalid chooser output fails closed", () => {
  const f = fixture(undefined);
  expect(() => selectPiSession(
    f.input as never,
    f.manager as never,
    undefined,
    { ...f.request, choose: () => "invalid" } as never,
  )).toThrow("must return resume, reset or undefined");
  expect(f.reads()).toBe(0);
});
