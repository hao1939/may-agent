import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function runBoundary(runtimeRoot: string, appsRoot: string) {
  const repoRoot = resolve(import.meta.dir, "..");
  return promisify(execFile)(process.execPath, ["scripts/check-canonical-app-boundary.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      MAY_AGENT_VERIFY_RUNTIME_ROOT: runtimeRoot,
      MAY_AGENT_VERIFY_APPS_ROOT: appsRoot,
    },
    timeout: 10_000,
  });
}

test("canonical boundary recognizes import-type expressions and preserves allowed controls", async () => {
  const root = mkdtempSync(join(tmpdir(), "canonical-boundary-test-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const appsRoot = join(root, "projects");
  const appDir = join(appsRoot, "sample.app");
  const workflowDir = join(appDir, "agents", "worker", "workflows");
  const nestedWorkflowDir = join(appDir, "agents", "group", "worker", "workflows");
  const sdk = join(runtimeRoot, "packages", "sdk", "src");
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, "workflow.ts"), 'import type { TaskReconcileResult } from "./task.js";');
  writeFileSync(join(sdk, "workflow-kernel.ts"), `
    import type { ExecutionResult } from "./workflow.js";
    type Request = import("./task.js").TaskAppRequest;
    export type { TaskStatus as Status } from "@may-agent/sdk/app";
  `);
  mkdirSync(join(runtimeRoot, "src"), { recursive: true });
  mkdirSync(join(runtimeRoot, "test"), { recursive: true });
  mkdirSync(workflowDir, { recursive: true });
  mkdirSync(nestedWorkflowDir, { recursive: true });
  writeFileSync(join(runtimeRoot, "packages", "sdk", "package.json"), JSON.stringify({ exports: {} }));
  writeFileSync(join(appDir, "app.ts"), 'import { defineApp } from "@may-agent/sdk/app";\nexport default defineApp;\n');
  for (const dir of [workflowDir, nestedWorkflowDir]) {
    writeFileSync(
      join(dir, "allowed.test.ts"),
      'type Runner = import("@may-agent/sdk/standalone").DirectRunOptions;\n',
    );
  }

  const nestedCheckout = join(appDir, "agents", "worker", ".worktrees", "sample-host", "packages", "sdk", "src");
  mkdirSync(nestedCheckout, { recursive: true });
  writeFileSync(join(nestedCheckout, "runtime-import.ts"), 'import "@may-agent/sdk/runtime";\n');

  const allowed = await runBoundary(runtimeRoot, appsRoot);
  expect(allowed.stdout).toContain("Canonical App boundary: 0 error(s); Runtime + Apps");

  const deepImport = join(runtimeRoot, "test", "deep-import.ts");
  writeFileSync(deepImport, 'type Trace = import("../packages/sdk/src/event.js").EventTrace;\n');
  await expect(runBoundary(runtimeRoot, appsRoot)).rejects.toMatchObject({
    stderr: expect.stringContaining("deep-imports SDK source"),
  });
  unlinkSync(deepImport);

  const runtimeImport = join(appDir, "runtime-import.test.ts");
  writeFileSync(runtimeImport, 'type Bindings = import("@may-agent/sdk/runtime").WorkflowKernelBindings;\n');
  await expect(runBoundary(runtimeRoot, appsRoot)).rejects.toMatchObject({
    stderr: expect.stringContaining("Apps cannot import Host-internal @may-agent/sdk/runtime"),
  });
  unlinkSync(runtimeImport);

  const hiddenDir = join(appDir, ".hidden");
  mkdirSync(hiddenDir);
  const hiddenImport = join(hiddenDir, "runtime-import.ts");
  writeFileSync(hiddenImport, 'import "@may-agent/sdk/runtime";\n');
  await expect(runBoundary(runtimeRoot, appsRoot)).rejects.toMatchObject({
    stdout: expect.stringContaining("Canonical App boundary: 1 error(s); Runtime + Apps"),
    stderr: expect.stringContaining("sample.app/.hidden/runtime-import.ts: Apps cannot import Host-internal"),
  });
  unlinkSync(hiddenImport);

  const shallowBlocked = join(workflowDir, "blocked.ts");
  writeFileSync(shallowBlocked, 'type Runner = import("@may-agent/sdk/standalone").DirectRunOptions;\n');
  await expect(runBoundary(runtimeRoot, appsRoot)).rejects.toMatchObject({
    stderr: expect.stringContaining("App runtime declarations cannot import @may-agent/sdk/standalone"),
  });
  unlinkSync(shallowBlocked);

  writeFileSync(
    join(nestedWorkflowDir, "blocked.ts"),
    'type Runner = import("@may-agent/sdk/standalone").DirectRunOptions;\n',
  );
  await expect(runBoundary(runtimeRoot, appsRoot)).rejects.toMatchObject({
    stderr: expect.stringContaining("App runtime declarations cannot import @may-agent/sdk/standalone"),
  });
});

test("SDK execution rejects Host reconciliation dependencies and renamed contracts", async () => {
  const root = mkdtempSync(join(tmpdir(), "execution-boundary-"));
  roots.push(root);
  const sdk = join(root, "packages", "sdk", "src");
  mkdirSync(join(sdk, "runtime", "lib"), { recursive: true });
  writeFileSync(join(sdk, "..", "package.json"), "{}");
  writeFileSync(join(sdk, "workflow-kernel.ts"), `
    import type { TaskReconcileResult as Output } from "./task.js";
    type Admission = import("@may-agent/sdk/app").TaskReconcileAdmission;
    export { taskReconcileResultSchema as schema } from "./app.js";
    export type { TaskReconcileState as State } from "./task.js";
    export * from "./task-contract.js";
    export { taskAgentResultSchema as result } from "./task.js";
    import { admitTaskReconcileResult as admit } from "./app.js";
    import { admitTaskChanges as changes } from "@may-agent/sdk/app";
    import { taskChangesSchema as changesSchema } from "./app.js";
    import type { TaskChanges as Changes } from "./task.js";
  `);
  writeFileSync(join(sdk, "command.ts"), `import { admitTaskReconcileResult } from "./app.js";`);
  writeFileSync(join(sdk, "runtime/lib/agent-execution.ts"), `
    import type { Handler } from "../../../../../src/app/core/tasks/result.js";
    import { admitTaskResultForSchema as check } from "@may-agent/sdk/app";
    import * as contracts from "../../task.js";
  `);
  await expect(runBoundary(root, root)).rejects.toMatchObject({
    stdout: expect.stringContaining("Canonical App boundary: 14 error(s)"),
    stderr: expect.stringContaining("SDK execution cannot depend on Task reconciliation"),
  });
});
