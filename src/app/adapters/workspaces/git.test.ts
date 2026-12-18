import { afterEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { UnsafeTaskWorkspaceError } from "../../core/tasks/workspace.js";
import { createGitTaskWorkspaces, finalizeAppTaskWorkspace, inspectAppTaskWorkspace, prepareAppTaskWorkspace } from "./git.js";

const roots: string[] = [];
const execGit = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  // Fixture commands are local and small. Keep them bounded and leave the
  // event loop available so a stuck Git process cannot defeat Bun's timeout.
  const { stdout } = await execGit("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  return stdout.trim();
}

async function fixture(): Promise<{ root: string; repo: string; worktrees: string }> {
  const root = mkdtempSync(join(tmpdir(), "may-task-workspace-"));
  roots.push(root);
  const repo = join(root, "repo");
  await git(root, "init", "-b", "dev", repo);
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "README.md"), "base\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-m", "base");
  return { root, repo, worktrees: join(root, "worktrees") };
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("project task workspace", () => {
  it("prepares a Task from an App checkout linked to a bare repository", async () => {
    const f = await fixture();
    const bare = join(f.root, "bare.git");
    const app = join(f.root, "app");
    await git(f.root, "clone", "--bare", f.repo, bare);
    await git(f.root, `--git-dir=${bare}`, "worktree", "add", app, "dev");
    expect(await git(app, "worktree", "list", "--porcelain")).toContain("\nbare\n");

    const { metadata } = await createGitTaskWorkspaces().prepare({
      repoDir: app, workspaceRoot: f.worktrees, taskId: "bare-linked", generation: 1, baseBranch: "dev",
    });
    expect(await git(metadata.path, "branch", "--show-current")).toBe(metadata.branch);
    expect(await git(metadata.path, "rev-parse", "HEAD")).toBe(await git(app, "rev-parse", "HEAD"));
  });

  it("refuses a new worktree before mutation and admits it after capacity recovers", async () => {
    const f = await fixture();
    writeFileSync(join(f.repo, "payload.bin"), Buffer.alloc(4096, 1));
    await git(f.repo, "add", "payload.bin");
    await git(f.repo, "commit", "-m", "add checkout payload");
    let availableBytes = 1;
    let sampledDestination = "";
    const workspaces = createGitTaskWorkspaces({ availableBytes: async (destination) => {
      sampledDestination = destination;
      return availableBytes;
    } });
    const input = {
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "capacity-recovery", generation: 1, baseBranch: "dev",
    };

    const refs = await git(f.repo, "show-ref");
    expect(await workspaces.admission!(input)).toMatchObject({ kind: "deferred",
      constraint: { generation: 1, availableBytes: 1, requiredBytes: expect.any(Number), commit: await git(f.repo, "rev-parse", "HEAD") } });
    expect(await git(f.repo, "show-ref")).toBe(refs);
    expect(existsSync(join(f.repo, ".git", "FETCH_HEAD"))).toBe(false);
    expect(existsSync(f.worktrees)).toBe(false);
    await expect(workspaces.prepare(input)).rejects.toThrow(/Insufficient worktree capacity.*1 bytes available/);
    expect(sampledDestination).toContain(join(f.worktrees, "capacity-recovery-"));
    expect(existsSync(f.worktrees)).toBe(false);
    expect(await git(f.repo, "show-ref", "--verify", "--quiet", "refs/heads/task/capacity-recovery-2f3989cd55").catch(() => "missing")).toBe("missing");

    availableBytes = 1024 * 1024;
    const prepared = await workspaces.prepare(input);
    expect(existsSync(prepared.metadata.path)).toBe(true);
    expect(readFileSync(join(prepared.metadata.path, "payload.bin")).byteLength).toBe(4096);
  });

  it("observes advertised remote work without fetching unknown objects or rewriting refs", async () => {
    const f = await fixture();
    const remote = join(f.root, "remote.git");
    await git(f.root, "init", "--bare", remote);
    await git(f.repo, "remote", "add", "origin", remote);
    await git(f.repo, "push", "-u", "origin", "dev");
    const writer = join(f.root, "writer");
    await git(f.root, "clone", "--branch", "dev", remote, writer);
    await git(writer, "config", "user.email", "test@example.com");
    await git(writer, "config", "user.name", "Test");
    writeFileSync(join(writer, "new.bin"), Buffer.alloc(8192));
    await git(writer, "add", "new.bin");
    await git(writer, "commit", "-m", "new checkout");
    await git(writer, "push", "origin", "dev");
    const commit = await git(writer, "rev-parse", "HEAD");
    const refs = await git(f.repo, "show-ref");
    const workspaces = createGitTaskWorkspaces({ availableBytes: async () => 0 });
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "remote", generation: 1, baseBranch: "dev" };
    expect(await workspaces.admission!(input)).toEqual({ kind: "unchecked" });
    expect(await git(f.repo, "cat-file", "-e", commit).then(() => "present", () => "missing")).toBe("missing");
    expect(await git(f.repo, "show-ref")).toBe(refs);
    expect(existsSync(join(f.repo, ".git", "FETCH_HEAD"))).toBe(false);
    expect(existsSync(f.worktrees)).toBe(false);
    // Preparation can now fetch the exact source, but must still reject before checkout.
    await expect(workspaces.prepare(input)).rejects.toThrow("Insufficient worktree capacity");
    expect(await git(f.repo, "show-ref")).toBe(refs);
    expect(await workspaces.admission!(input)).toMatchObject({ kind: "deferred", constraint: { commit } });
    expect(existsSync(f.worktrees)).toBe(false);
  });

  it("declines capacity estimation for explicit text transformations and preserves ordinary checkout", async () => {
    const f = await fixture();
    writeFileSync(join(f.repo, ".gitattributes"), "*.txt text eol=crlf\n");
    writeFileSync(join(f.repo, "expanded.txt"), "one\ntwo\n");
    await git(f.repo, "add", ".gitattributes", "expanded.txt");
    await git(f.repo, "commit", "-m", "add explicit checkout transform");
    let sampled = false;
    const workspaces = createGitTaskWorkspaces({ availableBytes: async () => { sampled = true; return 1; } });
    const prepared = await workspaces.prepare({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "attribute-fallback", generation: 1, baseBranch: "dev",
    });
    expect(sampled).toBe(false);
    expect(readFileSync(join(prepared.metadata.path, "expanded.txt"), "utf8")).toBe("one\r\ntwo\r\n");
  });

  it("declines capacity estimation for legacy crlf transformations", async () => {
    const f = await fixture();
    writeFileSync(join(f.repo, ".gitattributes"), "*.txt crlf\n");
    writeFileSync(join(f.repo, "expanded.txt"), "one\ntwo\n");
    await git(f.repo, "add", ".gitattributes", "expanded.txt");
    await git(f.repo, "commit", "-m", "add legacy checkout transform");
    let sampled = false;
    const workspaces = createGitTaskWorkspaces({ availableBytes: async () => { sampled = true; return 1; } });
    const prepared = await workspaces.prepare({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "legacy-attribute-fallback", generation: 1, baseBranch: "dev",
    });
    expect(sampled).toBe(false);
    expect(existsSync(join(prepared.metadata.path, "expanded.txt"))).toBe(true);
  });

  it("samples a fresh nested destination through its nearest existing ancestor", async () => {
    const f = await fixture();
    const nested = join(f.root, "missing", "nested", "worktrees");
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo, workspaceRoot: nested, taskId: "nested-capacity", generation: 1, baseBranch: "dev",
    });
    expect(existsSync(prepared.metadata.path)).toBe(true);
  });

  it("fetches an exact base without competing with worker remote-tracking refs or FETCH_HEAD", async () => {
    const f = await fixture();
    const remote = join(f.root, "remote.git");
    await git(f.root, "init", "--bare", remote);
    await git(f.repo, "remote", "add", "origin", remote);
    await git(f.repo, "push", "-u", "origin", "dev");
    const original = await git(f.repo, "rev-parse", "origin/dev");
    const writer = join(f.root, "writer");
    await git(f.root, "clone", "--branch", "dev", remote, writer);
    await git(writer, "config", "user.email", "test@example.com");
    await git(writer, "config", "user.name", "Test");
    writeFileSync(join(writer, "advanced.txt"), "new remote base\n");
    await git(writer, "add", "advanced.txt");
    await git(writer, "commit", "-m", "advance remote independently");
    await git(writer, "push", "origin", "dev");
    const current = await git(writer, "rev-parse", "HEAD");

    // A separate worker owns these shared Git files. Host preparation must
    // neither wait for them nor delete/rewrite them to recover from contention.
    const trackingLock = join(f.repo, ".git/refs/remotes/origin/dev.lock");
    const fetchHead = join(f.repo, ".git/FETCH_HEAD");
    writeFileSync(trackingLock, "owned by worker\n");
    writeFileSync(fetchHead, "worker fetch result\n");
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "independent-fetch", generation: 1, baseBranch: "dev",
    });
    expect(prepared.metadata.baseCommit).toBe(current);
    expect(prepared.metadata.headCommit).toBe(current);
    expect(await git(f.repo, "rev-parse", prepared.metadata.baseRef)).toBe(current);
    expect(await git(f.repo, "rev-parse", "origin/dev")).toBe(original);
    expect(await git(f.repo, "rev-parse", "HEAD")).toBe(original);
    expect(readFileSync(trackingLock, "utf8")).toBe("owned by worker\n");
    expect(readFileSync(fetchHead, "utf8")).toBe("worker fetch result\n");
    expect((await finalizeAppTaskWorkspace(prepared, "accepted")).ok).toBe(true);
    expect(await git(f.repo, "for-each-ref", "--format=%(refname)", "refs/may/workspaces/")).toBe("");
    expect(readFileSync(trackingLock, "utf8")).toBe("owned by worker\n");
    expect(readFileSync(fetchHead, "utf8")).toBe("worker fetch result\n");
  });

  it("does not restore stale fetch refs when origin confirms the Task branch is absent", async () => {
    const f = await fixture();
    const remote = join(f.root, "remote.git");
    await git(f.root, "init", "--bare", remote);
    await git(f.repo, "remote", "add", "origin", remote);
    await git(f.repo, "push", "-u", "origin", "dev");
    const input = {
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "deleted-remote", generation: 1, baseBranch: "dev",
    };
    const prepared = await prepareAppTaskWorkspace(input);
    const oldHead = prepared.metadata.headCommit;
    await git(prepared.metadata.path, "push", "-u", "origin", prepared.metadata.branch);
    expect((await finalizeAppTaskWorkspace(prepared, "accepted")).ok).toBe(true);

    // Remote deletion need not prune the worker's tracking ref or an old
    // private fetch snapshot. Neither proves that the branch still exists.
    await git(remote, "--git-dir=.", "update-ref", "-d", `refs/heads/${prepared.metadata.branch}`);
    const privateHead = prepared.metadata.baseRef.replace(/\/base$/, "/head");
    await git(f.repo, "update-ref", privateHead, oldHead);
    writeFileSync(join(f.repo, "advanced.txt"), "new base\n");
    await git(f.repo, "add", "advanced.txt");
    await git(f.repo, "commit", "-m", "advance dev");
    await git(f.repo, "push", "origin", "dev");
    const current = await git(f.repo, "rev-parse", "HEAD");

    const restored = await prepareAppTaskWorkspace(input);
    expect(restored.metadata.headCommit).toBe(current);
    expect(restored.metadata.headCommit).not.toBe(oldHead);
    expect(await git(f.repo, "rev-parse", `origin/${prepared.metadata.branch}`)).toBe(oldHead);
    expect(await git(f.repo, "rev-parse", privateHead)).toBe(oldHead);
  });

  for (const retained of [false, true]) {
    for (const failure of ["probe", "fetch", "checkout"] as const) {
      it(`rolls back failed preparation without losing recovery refs (${failure}, retained: ${retained})`, async () => {
        const f = await fixture();
        const remote = join(f.root, "remote.git");
        await git(f.root, "init", "--bare", remote);
        await git(f.repo, "remote", "add", "origin", remote);
        await git(f.repo, "push", "-u", "origin", "dev");
        const input = {
          repoDir: f.repo,
          workspaceRoot: f.worktrees,
          taskId: "failed-prepare",
          generation: 1,
          baseBranch: "dev",
        };
        const prepared = await prepareAppTaskWorkspace(input);
        await git(prepared.metadata.path, "push", "-u", "origin", prepared.metadata.branch);
        await prepareAppTaskWorkspace(input); // Retain both private refs before refreshing.
        if (!retained) expect((await finalizeAppTaskWorkspace(prepared, "accepted")).ok).toBe(true);
        else writeFileSync(join(prepared.metadata.path, "unfinished.txt"), "keep this work\n");
        await prepareAppTaskWorkspace({ ...input, generation: 2 });
        const privateRefs = () =>
          git(f.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/may/workspaces/");
        const before = await privateRefs();

        writeFileSync(join(f.repo, "advanced.txt"), "new base\n");
        await git(f.repo, "add", "advanced.txt");
        await git(f.repo, "commit", "-m", "advance dev");
        await git(f.repo, "push", "origin", "dev");
        if (retained) {
          // Both refs would advance, but the unfinished checkout must stay put.
          await git(
            remote,
            "--git-dir=.",
            "update-ref",
            `refs/heads/${prepared.metadata.branch}`,
            await git(f.repo, "rev-parse", "HEAD"),
          );
        }
        const lock = join(f.repo, `.git/${prepared.metadata.baseRef.replace(/\/base$/, "/head")}.lock`);
        if (failure === "probe") await git(f.repo, "config", "remote.origin.uploadpack", "false");
        else if (failure === "fetch") {
          mkdirSync(dirname(lock), { recursive: true });
          writeFileSync(lock, "another fetch\n");
        } else if (retained) await git(prepared.metadata.path, "switch", "-c", "unexpected");
        else mkdirSync(prepared.metadata.path);

        await expect(prepareAppTaskWorkspace({ ...input, previous: prepared.metadata })).rejects.toThrow();
        expect(await privateRefs()).toBe(before);
        if (retained) {
          expect(await git(prepared.metadata.path, "rev-parse", "HEAD")).toBe(prepared.metadata.headCommit);
          expect(readFileSync(join(prepared.metadata.path, "unfinished.txt"), "utf8")).toBe("keep this work\n");
        } else expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toBe("");

        // Release only fixture-owned failures and prove the same generation retries.
        if (failure === "probe") await git(f.repo, "config", "--unset", "remote.origin.uploadpack");
        else if (failure === "fetch") {
          expect(readFileSync(lock, "utf8")).toBe("another fetch\n");
          rmSync(lock);
        } else if (retained) await git(prepared.metadata.path, "checkout", prepared.metadata.branch);
        else rmSync(prepared.metadata.path, { recursive: true });
        const retry = await prepareAppTaskWorkspace({ ...input, previous: prepared.metadata });
        expect(retry.metadata.headCommit).toBe(prepared.metadata.headCommit);
        expect(retry.metadata.baseCommit).toBe(prepared.metadata.baseCommit);
      });
    }
  }

  it("keeps the event loop available while Git prepares the worktree", async () => {
    const f = await fixture();
    let controlTurnObserved = false;
    setTimeout(() => {
      controlTurnObserved = true;
    }, 0);

    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "nonblocking-prepare",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    });

    expect(controlTurnObserved).toBe(true);
    await finalizeAppTaskWorkspace(prepared, "failed");
  });

  it("isolates fetched base snapshots across Tasks and preserves unfinished work when refreshing", async () => {
    const f = await fixture();
    const remote = join(f.root, "remote.git");
    await git(f.root, "init", "--bare", remote);
    await git(f.repo, "remote", "add", "origin", remote);
    await git(f.repo, "push", "-u", "origin", "dev");
    const first = await prepareAppTaskWorkspace({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "first-fetch", generation: 1, baseBranch: "dev",
    });
    writeFileSync(join(first.metadata.path, "unfinished.txt"), "retain this repair\n");
    writeFileSync(join(f.repo, "advanced.txt"), "new target\n");
    await git(f.repo, "add", "advanced.txt");
    await git(f.repo, "commit", "-m", "advance remote");
    await git(f.repo, "push", "origin", "dev");
    const current = await git(f.repo, "rev-parse", "HEAD");
    const second = await prepareAppTaskWorkspace({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "second-fetch", generation: 1, baseBranch: "dev",
    });
    expect(second.metadata.baseRef).not.toBe(first.metadata.baseRef);
    expect(await git(f.repo, "rev-parse", first.metadata.baseRef)).toBe(first.metadata.baseCommit);
    expect(second.metadata.headCommit).toBe(current);
    const resumed = await prepareAppTaskWorkspace({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "first-fetch", generation: 1, baseBranch: "dev",
      previous: first.metadata,
    });
    expect(resumed.metadata.path).toBe(first.metadata.path);
    expect(resumed.metadata.headCommit).toBe(first.metadata.headCommit);
    expect(resumed.metadata.baseCommit).toBe(first.metadata.baseCommit);
    expect(await git(f.repo, "rev-parse", resumed.metadata.baseRef)).toBe(current);
    expect(readFileSync(join(resumed.metadata.path, "unfinished.txt"), "utf8")).toBe("retain this repair\n");
  });

  it("reuses one deterministic worktree for retries of the same task generation", async () => {
    const f = await fixture();
    const first = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "domain/example",
      generation: 2,
      baseBranch: "dev",
      refreshRemote: false,
    });
    writeFileSync(join(first.metadata.path, "unfinished.txt"), "recover me\n");

    const retry = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "domain/example",
      generation: 2,
      baseBranch: "dev",
      refreshRemote: false,
      previous: first.metadata,
    });

    expect(retry.metadata.path).toBe(first.metadata.path);
    expect(retry.metadata.branch).toBe(first.metadata.branch);
    expect((await finalizeAppTaskWorkspace(retry, "failed")).metadata.disposition).toBe("retained-for-recovery");
  });

  it("publishes HEAD without changing the Host-supplied Task branch", async () => {
    const f = await fixture();
    const remote = join(f.root, "remote.git");
    await git(f.root, "init", "--bare", remote);
    await git(f.repo, "remote", "add", "origin", remote);
    await git(f.repo, "push", "-u", "origin", "dev");
    const input = {
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "published-without-local-rename",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    };
    const prepared = await prepareAppTaskWorkspace(input);
    writeFileSync(join(prepared.metadata.path, "fix.txt"), "published work\n");
    await git(prepared.metadata.path, "add", "fix.txt");
    await git(prepared.metadata.path, "commit", "-m", "publish fix");
    const head = await git(prepared.metadata.path, "rev-parse", "HEAD");

    await git(prepared.metadata.path, "push", "origin", "HEAD:refs/heads/fix/published-handoff");
    expect(await git(prepared.metadata.path, "symbolic-ref", "HEAD")).toBe(
      `refs/heads/${prepared.metadata.branch}`,
    );
    expect(await git(f.root, "--git-dir", remote, "rev-parse", "refs/heads/fix/published-handoff")).toBe(head);

    const finalized = await finalizeAppTaskWorkspace(prepared, "waiting");
    const resumed = await prepareAppTaskWorkspace({ ...input, previous: finalized.metadata });
    expect(resumed.metadata.headCommit).toBe(head);
    expect(await git(resumed.metadata.path, "symbolic-ref", "HEAD")).toBe(
      `refs/heads/${prepared.metadata.branch}`,
    );
  });

  it("does not adopt a descendant review commit recorded by waiting finalization", async () => {
    const f = await fixture();
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "review", generation: 1, baseBranch: "dev" };
    const prepared = await prepareAppTaskWorkspace(input);
    const { path, branch, headCommit: a } = prepared.metadata;
    await git(f.repo, "switch", "-c", "review", a);
    writeFileSync(join(f.repo, "README.md"), "review\n");
    await git(f.repo, "commit", "-am", "review only");
    const b = await git(f.repo, "rev-parse", "review");
    await git(path, "switch", "--detach", b);
    const waiting = await finalizeAppTaskWorkspace(prepared, "waiting");
    expect(waiting.ok).toBe(true);
    expect(waiting.metadata.headCommit).toBe(b);
    await expect(prepareAppTaskWorkspace({ ...input, previous: waiting.metadata })).rejects.toBeInstanceOf(UnsafeTaskWorkspaceError);
    expect(await git(path, "rev-parse", branch)).toBe(a);
    expect(await git(path, "rev-parse", "review")).toBe(b);
    expect(await git(path, "branch", "--show-current")).toBe("");
    expect(await git(path, "rev-parse", "HEAD")).toBe(b);
    expect(await git(path, "show", ":README.md")).toBe("review");
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("review\n");
  });

  it("rejects a named review checkout and ignores its recorded tip after Task branch restoration", async () => {
    const f = await fixture();
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "named-review", generation: 1, baseBranch: "dev" };
    const prepared = await prepareAppTaskWorkspace(input);
    const { path, branch, headCommit: a } = prepared.metadata;
    await git(path, "switch", "-c", "review");
    writeFileSync(join(path, "README.md"), "review\n");
    await git(path, "commit", "-am", "review only");
    const b = await git(path, "rev-parse", "HEAD");
    const waiting = await finalizeAppTaskWorkspace(prepared, "waiting");
    expect(waiting.ok).toBe(true);
    expect(waiting.metadata.headCommit).toBe(b);

    const resume = () => prepareAppTaskWorkspace({ ...input, previous: waiting.metadata });
    await expect(resume()).rejects.toThrow(`registered to refs/heads/review; expected ${branch}`);
    expect(await git(path, "rev-parse", branch)).toBe(a);
    expect(await git(path, "rev-parse", "review")).toBe(b);
    expect(await git(path, "branch", "--show-current")).toBe("review");
    expect(await git(path, "show", ":README.md")).toBe("review");
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("review\n");

    await git(path, "switch", branch);
    expect(waiting.metadata.headCommit).toBe(b);
    const resumed = await resume();
    expect(resumed.metadata.headCommit).toBe(a);
    expect(await git(path, "branch", "--show-current")).toBe(branch);
    expect(await git(path, "rev-parse", branch)).toBe(a);
    expect(await git(path, "rev-parse", "review")).toBe(b);
  });

  it.each(["same", "ahead", "diverged", "occupied"])("preserves detached work (%s)", async (state) => {
    const f = await fixture();
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "lineage", generation: 1, baseBranch: "dev" };
    const { metadata } = await prepareAppTaskWorkspace(input);
    const { path, branch } = metadata;
    await git(path, "switch", "--detach");
    if (state !== "same") await git(path, "commit", "--allow-empty", "-m", "detached progress");
    if (state === "diverged") {
      await git(f.repo, "commit", "--allow-empty", "-m", "independent progress");
      await git(f.repo, "branch", "-f", branch, "HEAD");
    }
    const other = join(f.root, "other");
    if (state === "occupied") await git(f.repo, "worktree", "add", other, branch);
    const tip = await git(path, "rev-parse", branch);
    const head = await git(path, "rev-parse", "HEAD");
    writeFileSync(join(path, "README.md"), "staged");
    await git(path, "add", "README.md");
    writeFileSync(join(path, "README.md"), "unstaged");
    writeFileSync(join(path, "new"), "untracked");
    const prepare = () => prepareAppTaskWorkspace({ ...input, previous: metadata });
    await expect(prepare()).rejects.toBeInstanceOf(UnsafeTaskWorkspaceError);
    expect(await git(path, "branch", "--show-current")).toBe("");
    expect(await git(path, "rev-parse", branch)).toBe(tip);
    expect(await git(path, "rev-parse", "HEAD")).toBe(head);
    expect(await git(path, "show", ":README.md")).toBe("staged");
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("unstaged");
    expect(readFileSync(join(path, "new"), "utf8")).toBe("untracked");
  });

  for (const marker of ["rebase-merge", "rebase-apply"]) {
    it.each(["missing", "blank"])(`rejects a detached sibling with ${marker} and %s head-name`, async state => {
      const f = await fixture();
      const other = join(f.root, "other");
      await git(f.repo, "worktree", "add", "--detach", other);
      const operation = join(await git(other, "rev-parse", "--absolute-git-dir"), marker);
      mkdirSync(operation);
      if (state === "blank") writeFileSync(join(operation, "head-name"), "  \n");
      const before = await git(f.repo, "worktree", "list", "--porcelain");
      const preparation = prepareAppTaskWorkspace({
        repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "unknown", generation: 1, baseBranch: "dev",
      });
      await expect(preparation).rejects.toBeInstanceOf(UnsafeTaskWorkspaceError);
      await expect(preparation).rejects.toThrow(`unknown ${marker} ownership at ${other}`);
      expect(await git(f.repo, "worktree", "list", "--porcelain")).toBe(before);
    });
  }

  it("allows unrelated preparation with a locked offline detached sibling", async () => {
    const f = await fixture();
    const other = join(f.root, "other");
    await git(f.repo, "worktree", "add", "--detach", other);
    const dir = await git(other, "rev-parse", "--absolute-git-dir");
    await git(f.repo, "worktree", "lock", other);
    renameSync(other, join(f.root, "offline"));
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "independent", generation: 1, baseBranch: "dev" };
    const { metadata } = await prepareAppTaskWorkspace(input);
    expect(await git(metadata.path, "branch", "--show-current")).toBe(metadata.branch);
    expect(existsSync(join(dir, "locked"))).toBe(true);
    // A marker that cannot be read is not evidence of an idle worktree.
    mkdirSync(join(dir, "BISECT_START"));
    await expect(prepareAppTaskWorkspace({ ...input, previous: metadata })).rejects.toBeInstanceOf(UnsafeTaskWorkspaceError);
  });

  it.each(["attached", "detached"])("preserves an offline locked target (%s)", async state => {
    const f = await fixture();
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "offline", generation: 1, baseBranch: "dev" };
    const { metadata } = await prepareAppTaskWorkspace(input);
    if (state === "detached") await git(metadata.path, "switch", "--detach");
    await git(f.repo, "worktree", "lock", metadata.path);
    renameSync(metadata.path, join(f.root, "offline"));
    const before = await git(f.repo, "worktree", "list", "--porcelain");
    await expect(prepareAppTaskWorkspace({ ...input, previous: metadata })).rejects.toBeInstanceOf(UnsafeTaskWorkspaceError);
    expect(await git(f.repo, "worktree", "list", "--porcelain")).toBe(before);
    expect(existsSync(metadata.path)).toBe(false);
  });

  it.each(["unavailable", "update-refs"])("blocks a sibling reservation (%s)", async operation => {
    const f = await fixture();
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "reserved", generation: 1, baseBranch: "dev" };
    const { metadata } = await prepareAppTaskWorkspace(input);
    const { path, branch } = metadata;
    writeFileSync(join(path, "README.md"), "task\n");
    await git(path, "commit", "-am", "task");
    await git(path, "switch", "--detach");
    const other = join(f.root, "other");
    await git(f.repo, "worktree", "add", other, branch);
    if (operation === "unavailable") {
      await git(other, "bisect", "start");
      await git(other, "switch", "--detach", "HEAD~1");
      await git(f.repo, "worktree", "lock", other);
      renameSync(other, join(f.root, "offline"));
    } else {
      await git(other, "switch", "-c", "stack");
      await git(other, "commit", "--allow-empty", "-m", "stack tip");
      writeFileSync(join(f.repo, "README.md"), "conflict\n");
      await git(f.repo, "commit", "-am", "base");
      await expect(git(other, "rebase", "--update-refs", "dev")).rejects.toThrow();
      const updates = await git(other, "rev-parse", "--git-path", "rebase-merge/update-refs");
      expect(readFileSync(updates, "utf8")).toContain(`refs/heads/${branch}\n`);
    }
    const before = await git(f.repo, "show-ref");
    const preparation = prepareAppTaskWorkspace({ ...input, previous: metadata });
    await expect(preparation).rejects.toBeInstanceOf(UnsafeTaskWorkspaceError);
    await expect(preparation).rejects.toThrow(other);
    await expect(preparation).rejects.toThrow(operation === "unavailable" ? "reserved by bisect" : "reserved by rebase --update-refs");
    expect(await git(f.repo, "show-ref")).toBe(before);
    expect(await git(path, "branch", "--show-current")).toBe("");
  });

  it.each(["rebase", "bisect"])("respects another detached worktree's %s ownership", async (operation) => {
    const f = await fixture();
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "owner", generation: 1, baseBranch: "dev" };
    const { metadata } = await prepareAppTaskWorkspace(input);
    const { path, branch } = metadata;
    writeFileSync(join(path, "README.md"), "task\n");
    await git(path, "commit", "-am", "task");
    await git(path, "switch", "--detach");
    await git(path, "commit", "--allow-empty", "-m", "detached progress");
    const other = join(f.root, "other");
    await git(f.repo, "worktree", "add", other, branch);
    if (operation === "rebase") {
      writeFileSync(join(f.repo, "README.md"), "base changed\n");
      await git(f.repo, "commit", "-am", "conflicting change");
      await expect(git(other, "rebase", "dev")).rejects.toThrow();
      expect(await git(other, "ls-files", "-u")).toContain("README.md");
    } else {
      await git(other, "bisect", "start");
      await git(other, "switch", "--detach", "HEAD~1");
    }
    expect(await git(other, "branch", "--show-current")).toBe("");
    const snapshot = async () => [
      await git(f.repo, "show-ref"),
      await git(f.repo, "worktree", "list", "--porcelain"),
      ...await Promise.all([path, other].map(async cwd => [
        await git(cwd, "ls-files", "--stage"), readFileSync(join(cwd, "README.md"), "utf8"),
      ])),
    ];
    const before = await snapshot();
    const prepare = prepareAppTaskWorkspace({ ...input, previous: metadata });
    await expect(prepare).rejects.toBeInstanceOf(UnsafeTaskWorkspaceError);
    await expect(prepare).rejects.toThrow(other);
    expect(await snapshot()).toEqual(before);
  });

  it("returns an interrupted rebase on the exact task branch to the same task", async () => {
    const f = await fixture();
    const input = { repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "interrupted-rebase", generation: 1, baseBranch: "dev" };
    const prepared = await prepareAppTaskWorkspace(input);
    await git(prepared.metadata.path, "checkout", "--detach");
    const rebaseDir = await git(prepared.metadata.path, "rev-parse", "--git-path", "rebase-merge");
    mkdirSync(rebaseDir, { recursive: true });
    writeFileSync(join(rebaseDir, "head-name"), "refs/heads/other\n");
    await expect(prepareAppTaskWorkspace(input)).rejects.toThrow("refs/heads/other");
    writeFileSync(join(rebaseDir, "head-name"), `refs/heads/${prepared.metadata.branch}\n`);
    const recovered = await prepareAppTaskWorkspace({ ...input, previous: prepared.metadata });
    expect(await git(prepared.metadata.path, "branch", "--show-current")).toBe("");
    expect(recovered.metadata).toMatchObject({
      path: prepared.metadata.path,
      branch: prepared.metadata.branch,
      disposition: "active",
    });
  });

  it.each([false, true])(
    "inspection and retained finalization preserve artifacts (branch only: %s)",
    async (branchOnly) => {
      const f = await fixture();
      const remote = join(f.root, "remote.git");
      await git(f.root, "init", "--bare", remote);
      await git(f.repo, "remote", "add", "origin", remote);
      await git(f.repo, "push", "-u", "origin", "dev");
      const prepared = await prepareAppTaskWorkspace({
        repoDir: f.repo,
        workspaceRoot: f.worktrees,
        taskId: "inspection",
        generation: 1,
        baseBranch: "dev",
      });
      if (branchOnly) await git(f.repo, "worktree", "remove", prepared.metadata.path);
      expect(await inspectAppTaskWorkspace(prepared)).toMatchObject({ ok: true, removable: true });
      for (const outcome of ["waiting", "failed"] as const) {
        expect((await finalizeAppTaskWorkspace(prepared, outcome)).ok).toBe(true);
        expect(existsSync(prepared.metadata.path)).toBe(!branchOnly);
        expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).not.toBe("");
        expect(await git(f.repo, "rev-parse", prepared.metadata.baseRef)).toBe(prepared.metadata.baseCommit);
      }
    },
  );

  it("a separate worker preserves retained work and uses a fresh lineage after release", async () => {
    const f = await fixture();
    const input = {
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "released",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    };
    const old = await prepareAppTaskWorkspace(input);
    const released = { ...old.metadata, released: true as const };
    const script = `import { prepareAppTaskWorkspace } from ${JSON.stringify(new URL("./git.ts", import.meta.url).href)};
      console.log(JSON.stringify(await prepareAppTaskWorkspace(${JSON.stringify({ ...input, previous: released })})));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], { timeout: 10_000 });
    const current = JSON.parse(stdout) as Awaited<ReturnType<typeof prepareAppTaskWorkspace>>;
    expect(current.metadata.path).not.toBe(old.metadata.path);
    expect(current.metadata.branch).not.toBe(old.metadata.branch);
    writeFileSync(join(current.metadata.path, "proof.txt"), "newer work");
    // A process may stop after preparation but before it records the new lineage.
    expect((await prepareAppTaskWorkspace({ ...input, previous: released })).metadata.path).toBe(current.metadata.path);
    expect((await prepareAppTaskWorkspace({ ...input, previous: current.metadata })).metadata.path).toBe(
      current.metadata.path,
    );
    expect((await finalizeAppTaskWorkspace({ ...old, metadata: released }, "accepted")).metadata.disposition).toBe(
      "removed",
    );
    expect(readFileSync(join(current.metadata.path, "proof.txt"), "utf8")).toBe("newer work");
    expect(await git(f.repo, "branch", "--list", current.metadata.branch)).not.toBe("");
  });

  it("retains unmerged Task work on acceptance when detached at the integrated base", async () => {
    const f = await fixture();
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "detached-cleanup",
      generation: 1, baseBranch: "dev", refreshRemote: false,
    });
    const { path, branch } = prepared.metadata;
    const base = await git(path, "rev-parse", "HEAD");
    writeFileSync(join(path, "work.txt"), "unmerged");
    await git(path, "add", "work.txt");
    await git(path, "commit", "-m", "Task work");
    const tip = await git(path, "rev-parse", "HEAD");
    await git(path, "switch", "--detach", base);

    const inspected = await inspectAppTaskWorkspace(prepared);
    const finalized = await finalizeAppTaskWorkspace(prepared, "accepted");
    expect(inspected).toMatchObject({ removable: false, metadata: { disposition: "retained-for-recovery" } });
    expect(finalized).toMatchObject({ ok: true, metadata: { disposition: "retained-for-recovery" } });
    expect(await git(path, "branch", "--show-current")).toBe("");
    expect(await git(path, "rev-parse", "HEAD")).toBe(base);
    expect(await git(f.repo, "rev-parse", `refs/heads/${branch}`)).toBe(tip);
  });

  it("removes a clean no-change worktree and its empty task branch", async () => {
    const f = await fixture();
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "no-change",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    });

    const finalized = await finalizeAppTaskWorkspace(prepared, "accepted");

    expect(finalized).toMatchObject({ ok: true, metadata: { disposition: "removed" } });
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toBe("");
  });

  it("accepts a clean local deliverable and retains its checkout before integration", async () => {
    const f = await fixture();
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "publishable-change",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    });
    writeFileSync(join(prepared.metadata.path, "change.txt"), "done\n");
    await git(prepared.metadata.path, "add", "change.txt");
    await git(prepared.metadata.path, "commit", "-m", "change");

    const finalized = await finalizeAppTaskWorkspace(prepared, "accepted");

    expect(finalized).toMatchObject({
      ok: true,
      metadata: { disposition: "active" },
    });
    expect(readFileSync(join(prepared.metadata.path, "change.txt"), "utf8")).toBe("done\n");
    expect(existsSync(join(f.repo, "change.txt"))).toBe(false);
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toContain(prepared.metadata.branch);
    // An operator may remove a checkout while retaining the reviewed branch.
    await git(f.repo, "worktree", "remove", prepared.metadata.path);
    expect(await finalizeAppTaskWorkspace(prepared, "accepted")).toMatchObject({
      ok: true, metadata: { disposition: "branch-retained" },
    });
  });

  it("retains the checkout and ignored dependencies across repeated waits on the same generation", async () => {
    const f = await fixture();
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "waiting-change",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    });
    writeFileSync(join(prepared.metadata.path, "change.txt"), "done\n");
    writeFileSync(join(prepared.metadata.path, ".gitignore"), "node_modules/\n");
    await git(prepared.metadata.path, "add", "change.txt", ".gitignore");
    await git(prepared.metadata.path, "commit", "-m", "change");
    const dependencies = join(prepared.metadata.path, "node_modules");
    mkdirSync(dependencies);
    writeFileSync(join(dependencies, "installed"), "keep the verified toolchain\n");

    const finalized = await finalizeAppTaskWorkspace(prepared, "waiting");

    expect(finalized).toMatchObject({ ok: true, metadata: { disposition: "active" } });
    expect(existsSync(prepared.metadata.path)).toBe(true);
    const resumed = await prepareAppTaskWorkspace({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "waiting-change", generation: 1,
      baseBranch: "dev", refreshRemote: false, previous: finalized.metadata,
    });
    expect(resumed.metadata.headCommit).toBe(finalized.metadata.headCommit);
    expect(readFileSync(join(dependencies, "installed"), "utf8")).toBe("keep the verified toolchain\n");
    expect((await finalizeAppTaskWorkspace(resumed, "waiting")).ok).toBe(true);
    expect(existsSync(dependencies)).toBe(true);
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toContain(prepared.metadata.branch);
    await git(f.repo, "merge", "--ff-only", prepared.metadata.branch);
    expect((await finalizeAppTaskWorkspace(resumed, "accepted")).metadata.disposition).toBe("removed");
    expect(existsSync(prepared.metadata.path)).toBe(false);
  });

  it("restores a legacy cleaned waiting branch from origin instead of a newer base head", async () => {
    const f = await fixture();
    const remote = join(f.root, "remote.git");
    await git(f.root, "init", "--bare", remote);
    await git(f.repo, "remote", "add", "origin", remote);
    await git(f.repo, "push", "-u", "origin", "dev");

    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "waiting-live-proof",
      generation: 1,
      baseBranch: "dev",
    });
    const testedCommit = prepared.metadata.headCommit;
    await git(prepared.metadata.path, "push", "-u", "origin", prepared.metadata.branch);

    // Older Hosts cleaned even a waiting checkout. Preserve recovery from that
    // shape without making today's waiting finalizer delete unfinished work.
    const finalized = await finalizeAppTaskWorkspace(prepared, "accepted");
    expect(finalized).toMatchObject({ ok: true, metadata: { disposition: "removed" } });
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toBe("");

    writeFileSync(join(f.repo, "advanced.txt"), "new base\n");
    await git(f.repo, "add", "advanced.txt");
    await git(f.repo, "commit", "-m", "advance dev");
    await git(f.repo, "push", "origin", "dev");
    const advancedBase = await git(f.repo, "rev-parse", "HEAD");
    const remoteTaskRef = `refs/remotes/origin/${prepared.metadata.branch}`;
    await git(f.repo, "update-ref", "-d", remoteTaskRef);
    const remoteTaskLock = join(f.repo, `.git/refs/remotes/origin/${prepared.metadata.branch}.lock`);
    mkdirSync(dirname(remoteTaskLock), { recursive: true });
    writeFileSync(remoteTaskLock, "worker task-branch fetch\n");

    // A failed private fetch must not masquerade as an absent published branch
    // and recreate the checkout at the newer base. Only the fixture owns this lock.
    const privateHeadLock = join(f.repo, `.git/${prepared.metadata.baseRef.replace(/\/base$/, "/head")}.lock`);
    mkdirSync(dirname(privateHeadLock), { recursive: true });
    writeFileSync(privateHeadLock, "another Host fetch\n");
    await expect(
      prepareAppTaskWorkspace({
        repoDir: f.repo,
        workspaceRoot: f.worktrees,
        taskId: "waiting-live-proof",
        generation: 1,
        baseBranch: "dev",
        previous: finalized.metadata,
      }),
    ).rejects.toThrow("cannot lock ref");
    expect(existsSync(prepared.metadata.path)).toBe(false);
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toBe("");
    expect(await git(f.repo, "for-each-ref", "--format=%(refname)", "refs/may/workspaces/")).toBe("");
    expect(readFileSync(privateHeadLock, "utf8")).toBe("another Host fetch\n");
    rmSync(privateHeadLock);

    const configLock = join(f.repo, ".git/config.lock");
    writeFileSync(configLock, "another worker configuring Git\n");
    await expect(
      prepareAppTaskWorkspace({
        repoDir: f.repo,
        workspaceRoot: f.worktrees,
        taskId: "waiting-live-proof",
        generation: 1,
        baseBranch: "dev",
        previous: finalized.metadata,
      }),
    ).rejects.toThrow("could not lock config file");
    expect(existsSync(prepared.metadata.path)).toBe(false);
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toBe("");
    expect(await git(f.repo, "for-each-ref", "--format=%(refname)", "refs/may/workspaces/")).toBe("");
    rmSync(configLock);

    const retry = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "waiting-live-proof",
      generation: 1,
      baseBranch: "dev",
      previous: finalized.metadata,
    });

    expect(retry.metadata.headCommit).toBe(testedCommit);
    expect(retry.metadata.headCommit).not.toBe(advancedBase);
    expect(readFileSync(remoteTaskLock, "utf8")).toBe("worker task-branch fetch\n");
    expect(await git(f.repo, "for-each-ref", "--format=%(refname)", remoteTaskRef)).toBe("");
    expect(await git(retry.metadata.path, "config", `branch.${retry.metadata.branch}.remote`)).toBe("origin");
    expect(await git(retry.metadata.path, "config", `branch.${retry.metadata.branch}.merge`)).toBe(
      `refs/heads/${retry.metadata.branch}`,
    );
    // Only the fixture releases its own lock. Ordinary recovery commands
    // must then work without another manual upstream setup step.
    rmSync(remoteTaskLock);
    await git(retry.metadata.path, "pull", "--ff-only");
    await git(retry.metadata.path, "push", "--dry-run");
  });

  for (const retainedState of ["worktree", "branch-only", "removed"] as const) {
    it(`cleans only the finalized generation's private refs (${retainedState})`, async () => {
      const f = await fixture();
      const remote = join(f.root, "remote.git");
      await git(f.root, "init", "--bare", remote);
      await git(f.repo, "remote", "add", "origin", remote);
      await git(f.repo, "push", "-u", "origin", "dev");
      const input = {
        repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "generation-cleanup", generation: 1, baseBranch: "dev",
      };
      const first = await prepareAppTaskWorkspace(input);
      await git(first.metadata.path, "push", "-u", "origin", first.metadata.branch);
      const previous = await prepareAppTaskWorkspace({ ...input, previous: first.metadata });
      const headRef = previous.metadata.baseRef.replace(/\/base$/, "/head");
      expect(await git(f.repo, "rev-parse", headRef)).toBe(previous.metadata.headCommit);
      const current = await prepareAppTaskWorkspace({ ...input, generation: 2 });
      if (retainedState !== "worktree") await git(f.repo, "worktree", "remove", previous.metadata.path);
      if (retainedState === "removed") await git(f.repo, "branch", "-D", previous.metadata.branch);

      expect(await finalizeAppTaskWorkspace(previous, "accepted")).toMatchObject({
        ok: true, metadata: { disposition: "removed" },
      });
      expect(await git(f.repo, "for-each-ref", "--format=%(refname)", "refs/may/workspaces/")).toBe(
        current.metadata.baseRef,
      );
      expect(await git(f.repo, "rev-parse", current.metadata.baseRef)).toBe(current.metadata.baseCommit);
      expect(existsSync(current.metadata.path)).toBe(true);
      expect(await git(f.repo, "rev-parse", `origin/${previous.metadata.branch}`)).toBe(previous.metadata.headCommit);
      // Cleanup can be repeated after a crash between Git cleanup and state persistence.
      expect((await finalizeAppTaskWorkspace(previous, "accepted")).ok).toBe(true);
    });
  }

  it("retains private refs for waiting, failed and unintegrated work until explicitly removed", async () => {
    const f = await fixture();
    const remote = join(f.root, "remote.git");
    await git(f.root, "init", "--bare", remote);
    await git(f.repo, "remote", "add", "origin", remote);
    await git(f.repo, "push", "-u", "origin", "dev");
    const input = {
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "retained-refs", generation: 1, baseBranch: "dev",
    };
    const first = await prepareAppTaskWorkspace(input);
    writeFileSync(join(first.metadata.path, "change.txt"), "unfinished change\n");
    await git(first.metadata.path, "add", "change.txt");
    await git(first.metadata.path, "commit", "-m", "unintegrated work");
    await git(first.metadata.path, "push", "-u", "origin", first.metadata.branch);
    const prepared = await prepareAppTaskWorkspace({ ...input, previous: first.metadata });
    const refs = await git(f.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/may/workspaces/");
    expect(refs.split("\n")).toHaveLength(2);
    const dirtyFile = join(prepared.metadata.path, "dirty.txt");
    writeFileSync(dirtyFile, "preserve recovery facts\n");
    expect(await finalizeAppTaskWorkspace(prepared, "failed")).toMatchObject({
      ok: true, metadata: { disposition: "retained-for-recovery" },
    });
    expect(await git(f.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/may/workspaces/")).toBe(refs);
    rmSync(dirtyFile);
    for (const outcome of ["waiting", "failed", "accepted"] as const) {
      const finalized = await finalizeAppTaskWorkspace(prepared, outcome);
      expect(finalized.ok).toBe(true);
      expect(await git(f.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/may/workspaces/")).toBe(refs);
    }
    // The retained branch is intentionally removed by its owner, not inferred
    // to be disposable merely because a newer generation or a failure exists.
    await git(f.repo, "worktree", "remove", prepared.metadata.path);
    await git(f.repo, "branch", "-D", prepared.metadata.branch);
    expect((await finalizeAppTaskWorkspace(prepared, "accepted")).ok).toBe(true);
    expect(await git(f.repo, "for-each-ref", "--format=%(refname)", "refs/may/workspaces/")).toBe("");
  });

  it("retries interrupted cleanup after only a private head ref remains", async () => {
    const f = await fixture();
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo, workspaceRoot: f.worktrees, taskId: "partial-cleanup", generation: 1,
      baseBranch: "dev", refreshRemote: false,
    });
    const leaf = prepared.metadata.branch.slice("task/".length);
    const baseRef = `refs/may/workspaces/${leaf}/base`;
    const headRef = `refs/may/workspaces/${leaf}/head`;
    await git(f.repo, "update-ref", baseRef, prepared.metadata.baseCommit);
    await git(f.repo, "update-ref", headRef, prepared.metadata.headCommit);
    const lock = join(f.repo, ".git", `${headRef}.lock`);
    writeFileSync(lock, "fixture-owned lock");
    await expect(finalizeAppTaskWorkspace(prepared, "accepted")).rejects.toThrow();
    expect(existsSync(prepared.metadata.path)).toBe(false);
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toBe("");
    expect(await git(f.repo, "for-each-ref", "--format=%(refname)", `refs/may/workspaces/${leaf}/`)).toBe(headRef);
    rmSync(lock);
    expect(await finalizeAppTaskWorkspace(prepared, "accepted")).toMatchObject({ ok: true, metadata: { disposition: "removed" } });
    expect(await git(f.repo, "for-each-ref", "--format=%(refname)", `refs/may/workspaces/${leaf}/`)).toBe("");
  });

  it("removes the task branch after its commit reaches the base branch", async () => {
    const f = await fixture();
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "integrated-change",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    });
    writeFileSync(join(prepared.metadata.path, "change.txt"), "done\n");
    await git(prepared.metadata.path, "add", "change.txt");
    await git(prepared.metadata.path, "commit", "-m", "change");
    await git(f.repo, "merge", "--ff-only", prepared.metadata.branch);

    const finalized = await finalizeAppTaskWorkspace(prepared, "accepted");

    expect(finalized).toMatchObject({ ok: true, metadata: { disposition: "removed" } });
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toBe("");
  });

  it("observes dirty accepted work as retained and non-removable", async () => {
    const f = await fixture();
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "dirty-change",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    });
    writeFileSync(join(prepared.metadata.path, "staged.txt"), "staged\n");
    await git(prepared.metadata.path, "add", "staged.txt");
    writeFileSync(join(prepared.metadata.path, "README.md"), "unstaged\n");
    writeFileSync(join(prepared.metadata.path, "untracked.txt"), "untracked\n");

    const finalized = await finalizeAppTaskWorkspace(prepared, "accepted");

    expect(finalized).toMatchObject({
      ok: true,
      removable: false,
      metadata: {
        disposition: "retained-for-recovery",
        dirtyObservation: {
          observedAt: expect.any(String),
          status: " M README.md\nA  staged.txt\n?? untracked.txt",
          truncated: false,
        },
      },
    });
    expect(finalized.reason).toContain("Bounded git status:\n M README.md\nA  staged.txt\n?? untracked.txt");
    expect(existsSync(prepared.metadata.path)).toBe(true);
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toContain(prepared.metadata.branch);
  });

  for (const retained of [false, true]) {
    it(`recognizes a squash-integrated branch after unrelated target changes (retained=${retained})`, async () => {
      const f = await fixture();
      const prepared = await prepareAppTaskWorkspace({
        repoDir: f.repo,
        workspaceRoot: f.worktrees,
        taskId: "squash-integrated",
        generation: 1,
        baseBranch: "dev",
        refreshRemote: false,
      });
      for (const value of ["first", "final"]) {
        writeFileSync(join(prepared.metadata.path, "change.txt"), `${value}\n`);
        await git(prepared.metadata.path, "add", "change.txt");
        await git(prepared.metadata.path, "commit", "-m", value);
      }
      if (retained) await finalizeAppTaskWorkspace(prepared, "waiting");
      await git(f.repo, "merge", "--squash", prepared.metadata.branch);
      await git(f.repo, "commit", "-m", "human squash merge");
      writeFileSync(join(f.repo, "unrelated.txt"), "later work\n");
      await git(f.repo, "add", "unrelated.txt");
      await git(f.repo, "commit", "-m", "later unrelated change");
      const target = await git(f.repo, "rev-parse", "HEAD");

      const finalized = await finalizeAppTaskWorkspace(prepared, "accepted");

      expect(finalized).toMatchObject({ ok: true, metadata: { disposition: "removed" } });
      expect(await git(f.repo, "rev-parse", "HEAD")).toBe(target);
      expect(await git(f.repo, "status", "--porcelain")).toBe("");
      expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toBe("");
    });
  }

  it("retains conflicting branches instead of inferring squash integration", async () => {
    const f = await fixture();
    const prepared = await prepareAppTaskWorkspace({
      repoDir: f.repo,
      workspaceRoot: f.worktrees,
      taskId: "conflicting-change",
      generation: 1,
      baseBranch: "dev",
      refreshRemote: false,
    });
    for (const [cwd, content] of [
      [prepared.metadata.path, "task"],
      [f.repo, "target"],
    ]) {
      writeFileSync(join(cwd!, "README.md"), `${content}\n`);
      await git(cwd!, "add", "README.md");
      await git(cwd!, "commit", "-m", content!);
    }
    const target = await git(f.repo, "rev-parse", "HEAD");
    const finalized = await finalizeAppTaskWorkspace(prepared, "accepted");
    expect(finalized).toMatchObject({ ok: true, metadata: { disposition: "active" } });
    expect(await git(f.repo, "rev-parse", "HEAD")).toBe(target);
    expect(await git(f.repo, "status", "--porcelain")).toBe("");
    expect(await git(f.repo, "branch", "--list", prepared.metadata.branch)).toContain(prepared.metadata.branch);
  });
});
