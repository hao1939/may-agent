import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, statfs } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import type { AppTaskWorkspace } from "../../core/tasks/app-task-state.js";
import { TaskWorkspaceDeferredError, UnsafeTaskWorkspaceError } from "../../core/tasks/workspace.js";
import type {
  TaskWorkspaces, PreparedTaskWorkspace, FinalizedTaskWorkspace, InspectedTaskWorkspace,
  TaskWorkspaceInput, TaskWorkspaceAdmission,
} from "../../core/tasks/workspace.js";

type GitResult = { status: number; stdout: string; stderr: string };

export const worktreeEstimateEnvironment = Object.freeze({
  GIT_NO_LAZY_FETCH: "1",
} as const);

export type GitWorkspaceOptions = { availableBytes?: (destinationPath: string) => Promise<number> };

export function createGitTaskWorkspaces(options: GitWorkspaceOptions = {}): TaskWorkspaces {
  return {
    prepare: (input) => prepareAppTaskWorkspace(input, options),
    admission: (input) => checkTaskWorkspaceAdmission(input, options),
    finalize: finalizeAppTaskWorkspace,
    inspect: inspectAppTaskWorkspace,
  };
}

export const gitTaskWorkspaces: TaskWorkspaces = createGitTaskWorkspaces();

function git(repoDir: string, args: string[], allowFailure = false, env?: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((resolveResult, reject) => {
    execFile(
      "git",
      ["-C", repoDir, ...args],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000, ...(env ? { env: { ...process.env, ...env } } : {}) },
      (error, stdout, stderr) => {
        const status = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        const output = {
          status,
          // Porcelain status uses its leading columns as data; remove only line endings.
          stdout: stdout.trimEnd(),
          stderr: (stderr || error?.message || "").trim(),
        };
        if (!allowFailure && status !== 0) {
          reject(new Error(`git ${args.join(" ")} failed in ${repoDir}: ${output.stderr || output.stdout}`));
          return;
        }
        resolveResult(output);
      },
    );
  });
}


async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function estimateCheckoutBytes(repoDir: string, commit: string): Promise<number | undefined> {
  const env = worktreeEstimateEnvironment;
  try {
    const exactCommit = (await git(repoDir, ["rev-parse", "--verify", `${commit}^{commit}`], false, env)).stdout;
    if (!/^[0-9a-f]{40,64}$/i.test(exactCommit)) return undefined;
    if ((await git(repoDir, ["config", "--bool", "--get", "--default", "false", "core.sparseCheckout"], false, env)).stdout === "true") return undefined;
    if ((await git(repoDir, ["config", "--get", "--default", "false", "core.autocrlf"], false, env)).stdout !== "false") return undefined;
    if ((await git(repoDir, ["config", "--path", "--get", "--default", "", "core.attributesFile"], false, env)).stdout) return undefined;
    const infoAttributes = (await git(repoDir, ["rev-parse", "--git-path", "info/attributes"], false, env)).stdout;
    const gitExecPath = (await git(repoDir, ["--exec-path"], false, env)).stdout;
    const systemAttributes = [
      "/etc/gitattributes",
      join(dirname(dirname(gitExecPath)), "etc", "gitattributes"),
    ];
    for (const path of [
      resolve(repoDir, infoAttributes),
      join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "attributes"),
      join(homedir(), ".gitattributes"),
      ...new Set(systemAttributes),
    ]) {
      if (await readOptional(path) !== undefined) return undefined;
    }
    const output = (await git(repoDir, ["ls-tree", "-r", "-l", "-z", exactCommit], false, env)).stdout;
    let total = 0;
    const attributePaths: string[] = [];
    for (const raw of output.split("\0")) {
      if (!raw) continue;
      const tab = raw.indexOf("\t");
      if (tab < 0) return undefined;
      const match = raw.slice(0, tab).match(/^\d+\s+(\S+)\s+[0-9a-f]+\s+(\S+)$/i);
      if (!match) return undefined;
      const path = raw.slice(tab + 1);
      if (match[1] !== "blob") continue;
      if (basename(path) === ".gitattributes") attributePaths.push(path);
      if (!/^\d+$/.test(match[2])) return undefined;
      const size = Number(match[2]);
      if (!Number.isSafeInteger(size) || size < 0 || total > Number.MAX_SAFE_INTEGER - size) return undefined;
      total += size;
    }
    for (const path of attributePaths) {
      const attributes = (await git(repoDir, ["show", `${exactCommit}:${path}`], false, env)).stdout;
      const transforms = attributes.split("\n").some((line) => {
        if (line.startsWith("#")) return false;
        const content = line.trim();
        return content.length > 0 && /(?:^|\s)(?:filter|working-tree-encoding|text|eol|ident|crlf)(?:=|\s|$)/.test(content);
      });
      if (transforms) return undefined;
    }
    return total;
  } catch {
    return undefined;
  }
}

async function filesystemAvailableBytes(destinationPath: string): Promise<number> {
  let samplePath = dirname(destinationPath);
  while (!existsSync(samplePath)) {
    const parent = dirname(samplePath);
    if (parent === samplePath) break;
    samplePath = parent;
  }
  const sample = await statfs(await realpath(samplePath));
  const bytes = Number(sample.bavail) * Number(sample.bsize);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`Invalid filesystem capacity sample for ${destinationPath}`);
  }
  return bytes;
}

const repoOperations = new Map<string, Promise<void>>();

async function withRepoOperation<T>(repoDir: string, operation: () => Promise<T>): Promise<T> {
  const previous = repoOperations.get(repoDir) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveCurrent) => {
    release = resolveCurrent;
  });
  repoOperations.set(repoDir, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (repoOperations.get(repoDir) === current) repoOperations.delete(repoDir);
  }
}

function safePart(value: string): string {
  return (
    value
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 72) || "task"
  );
}

function identity(taskId: string, generation: number, workspaceId?: string): { leaf: string; branch: string } {
  const hash = createHash("sha256")
    .update(`${taskId}@${generation}${workspaceId ? `@${workspaceId}` : ""}`)
    .digest("hex").slice(0, 10);
  const leaf = `${safePart(taskId)}-${hash}`;
  return { leaf, branch: `task/${leaf}` };
}

/** Both observation and preparation select the same retained/fresh lineage. */
function workspaceIdentity(input: TaskWorkspaceInput) {
  const retained = input.previous && !input.previous.released ? input.previous : undefined;
  const fresh = identity(input.taskId, input.generation, retained ? undefined : input.previous?.branch);
  const branch = retained?.branch ?? fresh.branch;
  const leaf = branch.slice("task/".length);
  return { branch, leaf, path: retained?.path ?? resolve(join(input.workspaceRoot, leaf)) };
}

async function checkoutAdmission(
  input: TaskWorkspaceInput, repoDir: string, path: string, commit: string, options: GitWorkspaceOptions,
): Promise<TaskWorkspaceAdmission> {
  const requiredBytes = await estimateCheckoutBytes(repoDir, commit);
  if (requiredBytes === undefined) return { kind: "unchecked" };
  const availableBytes = await (options.availableBytes ?? filesystemAvailableBytes)(path);
  if (!Number.isSafeInteger(availableBytes) || availableBytes < 0) throw new Error("Invalid workspace capacity observation");
  if (availableBytes >= requiredBytes) return { kind: "ready" };
  const observedAt = Date.now();
  return { kind: "deferred", constraint: { resource: "workspace", reason: "workspace-capacity",
    generation: input.generation, repoDir, destinationPath: path, commit,
    requiredBytes, availableBytes, observedAt, retryAt: observedAt + 60_000 } };
}

/** Resolve the checkout without fetching, writing refs, pruning, or creating
 * directories. Missing advertised objects stay unchecked until actual preparation.
 * Local branches and retained lineages use the same precedence as prepare. */
async function checkTaskWorkspaceAdmission(input: TaskWorkspaceInput, options: GitWorkspaceOptions): Promise<TaskWorkspaceAdmission> {
  try {
    const repoDir = await realpath(input.repoDir);
    return await withRepoOperation(repoDir, async () => {
      const { branch, path } = workspaceIdentity(input);
      const registered = (await worktreeEntries(repoDir)).find(entry => entry.path === path);
      if (registered && existsSync(path)) return { kind: "ready" };
      if (existsSync(path)) return { kind: "unchecked" }; // Prepare owns lineage diagnostics.
      const branchRef = `refs/heads/${branch}`;
      let checkout: string;
      if (await refExists(repoDir, branchRef)) checkout = branchRef;
      else if (await remoteExists(repoDir, "origin") && input.refreshRemote !== false) {
        const published = await git(repoDir, ["ls-remote", "--heads", "origin",
          `refs/heads/${input.baseBranch}`, branchRef]);
        const heads = new Map(published.stdout.split("\n").map(line => {
          const [commit, ref] = line.split("\t");
          return [ref, commit];
        }));
        const base = heads.get(`refs/heads/${input.baseBranch}`);
        if (!base) return { kind: "unavailable" };
        checkout = heads.get(branchRef) ?? base;
      } else {
        const remoteTask = `refs/remotes/origin/${branch}`;
        const remoteBase = `refs/remotes/origin/${input.baseBranch}`;
        checkout = await remoteExists(repoDir, "origin") && await refExists(repoDir, remoteTask) ? remoteTask
          : await refExists(repoDir, remoteBase) ? remoteBase
          : await refExists(repoDir, `refs/heads/${input.baseBranch}`) ? `refs/heads/${input.baseBranch}` : "HEAD";
      }
      const commit = (await git(repoDir, ["rev-parse", "--verify", checkout], false, worktreeEstimateEnvironment)).stdout;
      return checkoutAdmission(input, repoDir, path, commit, options);
    });
  } catch {
    return { kind: "unavailable" };
  }
}

async function worktreeEntries(repoDir: string): Promise<Array<{ path: string; bare: boolean; branch?: string; head?: string }>> {
  const output = (await git(repoDir, ["worktree", "list", "--porcelain"])).stdout;
  if (!output) return [];
  return output.split(/\n\n+/).flatMap((block) => {
    const lines = block.split("\n");
    const fields = Object.fromEntries(
      lines.flatMap((line) => {
        const offset = line.indexOf(" ");
        return offset > 0 ? [[line.slice(0, offset), line.slice(offset + 1)]] : [];
      }),
    );
    if (!fields.worktree) return [];
    return [{ path: resolve(fields.worktree), bare: lines.includes("bare"), branch: fields.branch, head: fields.HEAD }];
  });
}

// Git lists the main checkout first. Linked worktree IDs need not match
// directory names; use Git's retained backlink even when a volume is offline.
async function administrationDirs(repoDir: string, main: string): Promise<Map<string, string>> {
  const common = (await git(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout;
  const dirs = new Map([[main, common]]);
  const root = join(common, "worktrees");
  const ids = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const id of ids) {
    const dir = join(root, id);
    const backlink = (await readFile(join(dir, "gitdir"), "utf8")).trimEnd();
    const path = dirname(resolve(dir, backlink));
    if (basename(backlink) !== ".git" || dirs.has(path)) throw new Error(`Invalid or duplicate registration: ${dir}`);
    dirs.set(path, dir);
  }
  return dirs;
}

async function refExists(repoDir: string, ref: string): Promise<boolean> {
  return (await git(repoDir, ["show-ref", "--verify", "--quiet", ref], true)).status === 0;
}

async function removeWorkspaceRefs(repoDir: string, metadata: AppTaskWorkspace): Promise<void> {
  const leaf = /^task\/([^/]+)$/.exec(metadata.branch)?.[1];
  if (!leaf) return;
  // These refs follow the workspace, not the attempt. Delete only this
  // removed generation's refs; waiting/failed/unintegrated work keeps them.
  for (const name of ["base", "head"]) {
    await git(repoDir, ["update-ref", "--no-deref", "-d", `refs/may/workspaces/${leaf}/${name}`]);
  }
}

async function remoteExists(repoDir: string, remote: string): Promise<boolean> {
  return (await git(repoDir, ["remote", "get-url", remote], true)).status === 0;
}

async function headAt(path: string): Promise<string> {
  return (await git(path, ["rev-parse", "HEAD"])).stdout;
}

const rebaseMarkers = ["rebase-merge", "rebase-apply"];

async function checkDetached(path: string, branch: string, head: string,
  unsafe: (state: string) => never): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const dir = (await git(path, ["rev-parse", "--absolute-git-dir"])).stdout;
  for (const marker of rebaseMarkers) {
    if (!existsSync(join(dir, marker))) continue;
    const owner = (await readOptional(join(dir, marker, "head-name")))?.trim();
    if (owner === ref) return; // The executor owns continuation of its interrupted rebase.
    unsafe(`detached HEAD ${head} during ${marker} for ${owner || "unknown branch"}`);
  }
  // Neither ancestry nor a finalized HEAD proves Task authorship. Even at an
  // equal tip Git cannot atomically attach HEAD and fence sibling ownership.
  unsafe(`detached HEAD ${head}; restore the Task checkout manually`);
}

async function isIntegrated(repoDir: string, metadata: AppTaskWorkspace): Promise<boolean> {
  if (
    metadata.headCommit === metadata.baseCommit ||
    (await git(repoDir, ["diff", "--quiet", metadata.baseCommit, metadata.headCommit], true)).status === 0 ||
    (await git(repoDir, ["merge-base", "--is-ancestor", metadata.headCommit, metadata.baseRef], true)).status === 0
  ) return true;
  // Squash/rebase integration need not preserve commit ancestry. Prove that
  // merging the retained change adds nothing to one pinned target snapshot.
  // merge-tree changes no refs, index, or worktree. Conflict/unsupported Git is
  // unknown integration, so the branch remains available for recovery.
  const target = (await git(repoDir, ["rev-parse", metadata.baseRef])).stdout;
  const merged = await git(repoDir, ["merge-tree", "--write-tree", target, metadata.headCommit], true);
  if (merged.status !== 0) return false;
  return merged.stdout.split("\n")[0] === (await git(repoDir, ["rev-parse", `${target}^{tree}`])).stdout;
}

export async function prepareAppTaskWorkspace(
  input: Parameters<TaskWorkspaces["prepare"]>[0],
  options: GitWorkspaceOptions = {},
): Promise<PreparedTaskWorkspace> {
  const repoDir = await realpath(input.repoDir);
  return withRepoOperation(repoDir, async () => {
    if ((await git(repoDir, ["rev-parse", "--is-inside-work-tree"])).stdout !== "true") {
      throw new Error(`Task workspace requires a Git worktree: ${repoDir}`);
    }

    // Derive the next lineage from the released one, not the attempt. A retry
    // after preparation failed before recording metadata still finds the same path.
    const { branch, leaf, path } = workspaceIdentity(input);
    const remote = "origin";
    const hasRemote = await remoteExists(repoDir, remote);
    const refUpdates: Array<{ ref: string; before: string; fetched: string }> = [];
    let fetchedRefs = false;
    try {
      let fetchedBaseRef: string | undefined;
      let fetchedTaskRef: string | undefined;
      if (hasRemote && input.refreshRemote !== false) {
        // Probe before writing refs and fetch the advertised commits exactly.
        // A missing Task branch is normal; a failed query or missing base is not.
        const published = await git(repoDir, [
          "ls-remote",
          "--heads",
          remote,
          `refs/heads/${input.baseBranch}`,
          `refs/heads/${branch}`,
        ]);
        const heads = new Map(
          published.stdout.split("\n").map((line) => {
            const [commit, ref] = line.split("\t");
            return [ref, commit];
          }),
        );
        const base = heads.get(`refs/heads/${input.baseBranch}`);
        if (!base) throw new Error(`Remote ${remote} has no base branch ${input.baseBranch}`);
        const taskHead = heads.get(`refs/heads/${branch}`);
        fetchedBaseRef = `refs/may/workspaces/${leaf}/base`;
        fetchedTaskRef = taskHead ? `refs/may/workspaces/${leaf}/head` : undefined;
        const fetchRefs: Array<[string, string]> = [[fetchedBaseRef, base]];
        if (fetchedTaskRef && taskHead) fetchRefs.push([fetchedTaskRef, taskHead]);
        for (const [ref, fetched] of fetchRefs) {
          const before = await git(repoDir, ["rev-parse", "--verify", "--quiet", ref], true);
          if (before.status !== 0 && before.status !== 1) {
            throw new Error(`Cannot read private workspace ref ${ref}: ${before.stderr}`);
          }
          refUpdates.push({ ref, before: before.stdout, fetched });
        }
        // Worker subprocesses share remote-tracking refs and FETCH_HEAD with
        // the Host, but not its in-process lock. Fetch into this generation's
        // private refs atomically, without implicit remote/tag/FETCH_HEAD writes.
        await git(repoDir, [
          "fetch",
          "--atomic",
          "--no-tags",
          "--no-write-fetch-head",
          "--refmap=",
          remote,
          ...refUpdates.map(({ ref, fetched }) => `+${fetched}:${ref}`),
        ]);
        fetchedRefs = true;
      }
      const remoteRef = `refs/remotes/${remote}/${input.baseBranch}`;
      const remoteTaskRef =
        hasRemote && input.refreshRemote !== false ? fetchedTaskRef : `refs/remotes/${remote}/${branch}`;
      const localRef = `refs/heads/${input.baseBranch}`;
      const baseRef =
        fetchedBaseRef ??
        ((await refExists(repoDir, remoteRef))
          ? `${remote}/${input.baseBranch}`
          : (await refExists(repoDir, localRef))
            ? input.baseBranch
            : "HEAD");
      const currentBaseCommit = (await git(repoDir, ["rev-parse", baseRef])).stdout;

      const entries = await worktreeEntries(repoDir);
      const registered = entries.find((entry) => entry.path === path);

      const branchRef = `refs/heads/${branch}`;
      const branchExists = await refExists(repoDir, branchRef);
      const remoteTaskBranchExists = remoteTaskRef !== undefined && (await refExists(repoDir, remoteTaskRef));
      const unsafe = (state: string): never => {
        throw new UnsafeTaskWorkspaceError(
          `Task workspace ${path}: ${state}; expected ${branch}. Preserve local work, resolve any operation or history conflict and restore exclusive branch ownership here before retrying.`,
        );
      };
      let dirs: Map<string, string> | undefined;
      for (const entry of entries) {
        if (entry.path === path || entry.bare) continue;
        if (entry.branch === branchRef) unsafe(`branch already checked out at ${entry.path}`);
        // Porcelain reports a detached HEAD while Git still reserves the operation's branch.
        if (entry.branch) continue;
        try {
          dirs ??= await administrationDirs(repoDir, entries[0]!.path);
          const dir = dirs.get(entry.path) ?? unsafe(`missing administration directory for ${entry.path}`);
          if (!entry.head || (await readFile(join(dir, "HEAD"), "utf8")).trim() !== entry.head)
            unsafe(`cannot verify detached worktree at ${entry.path}`);
          for (const marker of rebaseMarkers) {
            const owner = (await readOptional(join(dir, marker, "head-name")))?.trim();
            if (!owner && existsSync(join(dir, marker))) unsafe(`unknown ${marker} ownership at ${entry.path}`);
            if (owner === branchRef)
              unsafe(`branch reserved by ${marker} at ${entry.path}`);
          }
          const updates = await readOptional(join(dir, "rebase-merge", "update-refs"));
          if (updates?.split("\n").includes(branchRef)) unsafe(`branch reserved by rebase --update-refs at ${entry.path}`);
          const bisect = (await readOptional(join(dir, "BISECT_START")))?.trim();
          if (bisect === branch || bisect === branchRef) unsafe(`branch reserved by bisect at ${entry.path}`);
        } catch (error) {
          if (error instanceof UnsafeTaskWorkspaceError) throw error;
          unsafe(`cannot inspect detached worktree at ${entry.path}: ${String(error)}`);
        }
      }
      if (registered) {
        if (entries.filter(entry => entry.path === path).length !== 1) unsafe("duplicate worktree registrations");
        if (registered.branch && registered.branch !== branchRef) unsafe(`registered to ${registered.branch}`);
        // Never prune a missing target: its retained registration may be the
        // only evidence of an offline checkout or an interrupted operation.
        const probe = await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], true);
        const common = (await git(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout;
        if (probe.status !== 0 || probe.stdout !== `${common}\n${path}`)
          unsafe("registered checkout unavailable or mismatched");
        if (!registered.branch) {
          if ((await git(path, ["symbolic-ref", "-q", "HEAD"], true)).status !== 1 ||
              registered.head !== await headAt(path)) unsafe("detached registration does not match checkout");
          await checkDetached(path, branch, registered.head!, unsafe);
        }
      } else {
        if (existsSync(path)) unsafe("path exists but is not a registered Git worktree");
        const checkoutCommit = branchExists
          ? (await git(repoDir, ["rev-parse", branchRef])).stdout
          : remoteTaskBranchExists ? (await git(repoDir, ["rev-parse", remoteTaskRef!])).stdout : currentBaseCommit;
        const admission = await checkoutAdmission(input, repoDir, path, checkoutCommit, options);
        if (admission.kind === "deferred") throw new TaskWorkspaceDeferredError(admission.constraint);
        await mkdir(dirname(path), { recursive: true });
        if (branchExists) await git(repoDir, ["worktree", "add", path, branch]);
        else {
          if (remoteTaskBranchExists) {
            // A private fetch ref cannot establish Git's ordinary upstream.
            // Configure it before branch creation so a config-lock failure
            // remains retryable, without updating the shared tracking ref.
            await git(repoDir, ["config", `branch.${branch}.remote`, remote]);
            await git(repoDir, ["config", `branch.${branch}.merge`, `refs/heads/${branch}`]);
          }
          await git(repoDir, [
            "worktree",
            "add",
            "--no-track",
            "-b",
            branch,
            path,
            remoteTaskBranchExists ? remoteTaskRef : currentBaseCommit,
          ]);
        }
      }

      const headCommit = await headAt(path);
      const baseCommit =
        input.previous?.branch === branch && input.previous.baseCommit
          ? input.previous.baseCommit
          : branchExists || remoteTaskBranchExists
            ? (await git(repoDir, ["merge-base", headCommit, currentBaseCommit])).stdout || currentBaseCommit
            : currentBaseCommit;
      return {
        repoDir,
        metadata: {
          kind: "task-worktree",
          path,
          baseRef,
          baseCommit,
          branch,
          headCommit,
          disposition: "active",
        },
      };
    } catch (error) {
      // Preparation returned no metadata to finalize. Undo only our exact ref
      // writes, restoring old recovery snapshots and leaving other writers alone.
      const failures: unknown[] = [error];
      for (const { ref, before, fetched } of fetchedRefs ? refUpdates : []) {
        if (before === fetched) continue;
        try {
          const current = await git(repoDir, ["rev-parse", "--verify", "--quiet", ref], true);
          if (current.status === 1) continue;
          if (current.status !== 0) throw new Error(`Cannot read private workspace ref ${ref}: ${current.stderr}`);
          if (current.stdout !== fetched) continue;
          await git(
            repoDir,
            before
              ? ["update-ref", "--no-deref", ref, before, fetched]
              : ["update-ref", "--no-deref", "-d", ref, fetched],
          );
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          `Workspace preparation and private-ref rollback failed: ${failures.map(String).join("; ")}`,
        );
      }
      throw error;
    }
  });
}

/** Non-destructive Git checks; callers must settle before requesting removal. */
export async function inspectAppTaskWorkspace(prepared: PreparedTaskWorkspace): Promise<InspectedTaskWorkspace> {
  return withRepoOperation(prepared.repoDir, () => inspectWorkspace(prepared));
}

async function inspectWorkspace(
  prepared: PreparedTaskWorkspace,
  checkIntegration = true,
): Promise<InspectedTaskWorkspace> {
  const { repoDir } = prepared;
  const metadata = { ...prepared.metadata };
  delete metadata.dirtyObservation;
  if (!existsSync(metadata.path)) {
    if (!(await refExists(repoDir, `refs/heads/${metadata.branch}`))) {
      metadata.disposition = "removed";
      return { ok: true, metadata, removable: true };
    }
    metadata.headCommit = (await git(repoDir, ["rev-parse", `refs/heads/${metadata.branch}`])).stdout;
    metadata.disposition = "branch-retained";
    return { ok: true, metadata, removable: checkIntegration && await isIntegrated(repoDir, metadata) };
  }
  metadata.headCommit = await headAt(metadata.path);
  const dirty = (await git(metadata.path, ["status", "--porcelain=v1", "--untracked-files=all"])).stdout;
  if (dirty) {
    metadata.disposition = "retained-for-recovery";
    const lines = dirty.split("\n");
    const lineBounded = lines.slice(0, 20).join("\n");
    const status = lineBounded.slice(0, 2_048);
    metadata.dirtyObservation = {
      observedAt: new Date().toISOString(),
      status,
      truncated: lines.length > 20 || lineBounded.length > status.length,
    };
    return {
      ok: true, metadata, removable: false,
      reason: `Task worktree is dirty and was retained for recovery: ${metadata.path}\nBounded git status:\n${status}`,
    };
  }
  // Integration of a detached or unrelated HEAD says nothing about the branch cleanup deletes.
  const head = await git(metadata.path, ["symbolic-ref", "-q", "HEAD"], true);
  if (head.status !== 0 || head.stdout !== `refs/heads/${metadata.branch}`) {
    metadata.disposition = "retained-for-recovery";
    return {
      ok: true, metadata, removable: false,
      reason: `Task worktree is not attached to ${metadata.branch} and was retained for recovery: ${metadata.path}`,
    };
  }
  metadata.disposition = "active";
  return { ok: true, metadata, removable: checkIntegration && await isIntegrated(repoDir, metadata) };
}

export async function finalizeAppTaskWorkspace(
  prepared: PreparedTaskWorkspace,
  outcome: "accepted" | "waiting" | "failed",
): Promise<FinalizedTaskWorkspace> {
  const { repoDir } = prepared;
  return withRepoOperation(repoDir, async () => {
    const inspected = await inspectWorkspace(prepared, outcome === "accepted");
    const { metadata } = inspected;
    if (outcome === "failed") {
      if (existsSync(metadata.path)) metadata.disposition = "retained-for-recovery";
      return { ...inspected, ok: true };
    }
    if (!inspected.ok || outcome === "waiting" || !inspected.removable) return inspected;
    if (existsSync(metadata.path)) await git(repoDir, ["worktree", "remove", metadata.path]);
    if (await refExists(repoDir, `refs/heads/${metadata.branch}`))
      await git(repoDir, ["branch", "-D", metadata.branch]);
    await removeWorkspaceRefs(repoDir, metadata);
    metadata.disposition = "removed";
    return { ok: true, metadata };
  });
}
