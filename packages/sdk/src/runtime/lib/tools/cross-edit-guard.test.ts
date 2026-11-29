import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCrossEditGuard, type FileWritePolicy } from "@may-agent/sdk/runtime";

const root = "/tmp/file-policy-fixture";
const config = `${root}/projects/support.app/agents/worker/agent.json`;
const policy: FileWritePolicy = {
  root,
  protectedPaths: ["projects/quality.app/criteria/**"],
  grants: [
    { paths: ["**/agents/*/agent.json"], writers: ["maintainer"] },
    { paths: ["projects/quality.app/criteria/**"], writers: ["reviewer"] },
  ],
};

describe("file-tool policy", () => {
  test("names confer no implicit privileges", () => {
    for (const name of ["may", "alex", "tech-lead", "evaluator", "worker", "maintainer"]) {
      expect(checkCrossEditGuard(config, name, root).blocked).toBe(true);
    }
    expect(checkCrossEditGuard(config, "maintainer", root, policy).blocked).toBe(false);
    expect(checkCrossEditGuard(config, "may", root, policy).blocked).toBe(true);
  });
  test("preserves ordinary own-guidance and cross-agent protection", () => {
    const path = `${root}/projects/support.app/agents/worker/AGENTS.md`;
    expect(checkCrossEditGuard(path, "worker", root).blocked).toBe(false);
    expect(checkCrossEditGuard(path, "other", root).blocked).toBe(true);
    expect(checkCrossEditGuard(`${root}/shared/common-sense.md`, "worker", root).blocked).toBe(true);
    expect(
      checkCrossEditGuard(`${root}/projects/support.app/agents/worker/workspace/note.md`, "other", root).blocked,
    ).toBe(false);
  });
  test("domain protections follow declared paths and retain denies", () => {
    const path = `${root}/projects/quality.app/criteria/rules.md`;
    expect(checkCrossEditGuard(path, "worker", root, policy).blocked).toBe(true);
    expect(checkCrossEditGuard(path, "reviewer", root, policy).blocked).toBe(false);
  });
  test("scope survives App-local cwd and execution worktree rebinding", () => {
    expect(checkCrossEditGuard(config, "maintainer", `${root}/projects/support.app`, policy).blocked).toBe(false);
    expect(checkCrossEditGuard(config, "worker", "/tmp/task-checkout", policy).blocked).toBe(true);
    expect(
      checkCrossEditGuard(
        "/tmp/task-checkout/projects/support.app/agents/worker/agent.json",
        "maintainer",
        "/tmp/task-checkout",
        { ...policy, execution: { root: "/tmp/task-checkout", sourceRoot: root } },
      ).blocked,
    ).toBe(false);
    expect(
      checkCrossEditGuard(`${root}/shared/file-write-policy.json`, "maintainer", root, {
        root,
        protectedPaths: [],
        grants: [{ paths: ["**"], writers: ["maintainer"] }],
      }).blocked,
    ).toBe(true);
  });
  test("installation-relative grants do not expand under an App-local working directory", () => {
    const scoped: FileWritePolicy = {
      root,
      protectedPaths: ["criteria/**"],
      grants: [{ paths: ["agents/*/agent.json"], writers: ["maintainer"] }],
    };
    expect(checkCrossEditGuard(`${root}/agents/worker/agent.json`, "maintainer", root, scoped).blocked).toBe(false);
    expect(checkCrossEditGuard(config, "maintainer", `${root}/projects/support.app`, scoped).blocked).toBe(true);
    expect(checkCrossEditGuard(`${root}/projects/support.app/criteria/rules.md`, "worker", `${root}/projects/support.app`, scoped).blocked).toBe(false);
    const rebound = { ...scoped, execution: { root: "/tmp/task-checkout", sourceRoot: root } };
    expect(checkCrossEditGuard("/tmp/task-checkout/agents/worker/agent.json", "maintainer", "/tmp/task-checkout", rebound).blocked).toBe(false);
    expect(checkCrossEditGuard("/tmp/task-checkout/projects/support.app/agents/worker/agent.json", "maintainer", "/tmp/task-checkout", rebound).blocked).toBe(true);
    expect(checkCrossEditGuard("/tmp/task-checkout/criteria/rules.md", "worker", "/tmp/task-checkout", rebound).blocked).toBe(true);
  });
  test("blocks symlink, dangling-symlink, and symlinked-directory overwrites of shared/models.json and file-write-policy.json", () => {
    const ws = mkdtempSync(join(tmpdir(), "cross-edit-symlink-"));
    try {
      mkdirSync(join(ws, "shared"), { recursive: true });
      mkdirSync(join(ws, "agents", "worker", "scratch"), { recursive: true });
      writeFileSync(join(ws, "shared", "file-write-policy.json"), "{}\n");
      const broadPolicy: FileWritePolicy = {
        root: ws,
        protectedPaths: [],
        grants: [{ paths: ["**"], writers: ["maintainer"] }],
      };

      // 1. Existing target via file symlink
      const policyLink = join(ws, "agents", "worker", "scratch", "policy-link.json");
      symlinkSync(join(ws, "shared", "file-write-policy.json"), policyLink);
      expect(checkCrossEditGuard(policyLink, "maintainer", ws, broadPolicy).blocked).toBe(true);

      // 2. Dangling file symlink to not-yet-created shared/models.json
      const danglingModelsLink = join(ws, "agents", "worker", "scratch", "models-link.json");
      symlinkSync("../../../shared/models.json", danglingModelsLink);
      expect(checkCrossEditGuard(danglingModelsLink, "maintainer", ws, broadPolicy).blocked).toBe(true);

      // 3. Symlinked directory pointing at shared/
      const sharedDirLink = join(ws, "agents", "worker", "scratch", "shared-dir");
      symlinkSync("../../../shared", sharedDirLink);
      expect(checkCrossEditGuard(join(sharedDirLink, "models.json"), "maintainer", ws, broadPolicy).blocked).toBe(true);

      // 4. Scoped grant on agents/worker/** cannot bypass protectedPaths or another agent's agent.json via symlink
      mkdirSync(join(ws, "agents", "other"), { recursive: true });
      mkdirSync(join(ws, "criteria"), { recursive: true });
      writeFileSync(join(ws, "agents", "other", "agent.json"), "{}\n");
      writeFileSync(join(ws, "criteria", "rules.md"), "strict\n");
      const scopedPolicy: FileWritePolicy = {
        root: ws,
        protectedPaths: ["criteria/**"],
        grants: [{ paths: ["agents/worker/**"], writers: ["worker"] }],
      };
      const otherAgentLink = join(ws, "agents", "worker", "scratch", "innocent-note.md");
      symlinkSync("../../other/agent.json", otherAgentLink);
      expect(checkCrossEditGuard(otherAgentLink, "worker", ws, scopedPolicy).blocked).toBe(true);

      const criteriaLink = join(ws, "agents", "worker", "scratch", "criteria-note.md");
      symlinkSync("../../../criteria/rules.md", criteriaLink);
      expect(checkCrossEditGuard(criteriaLink, "worker", ws, scopedPolicy).blocked).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
