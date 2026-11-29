import { describe, expect, it, mock } from "bun:test";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createModelRegistry, invalidateRuntimeModuleCache } from "@may-agent/sdk/runtime";
import { DefinitionSourceReleaseStore } from "../app-source-release.js";
import {
  loadAgents,
  prepareAgents,
  publishAgentGeneration,
  type AgentLoaderOptions,
  type AgentRegistryRuntime,
} from "./agent-registry-loader.ts";

function tempRoot(): string {
  const root = join(tmpdir(), `agent-registry-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
  return root;
}

function makeAgentJson(name: string, model = "test-model") {
  return JSON.stringify({ name, description: `${name} agent`, domain: "test", model, tools: [] });
}

function makeOpts(root: string, agentsRoot: string, projectsRoot: string): AgentLoaderOptions {
  const registered = new Map<string, any>();
  return {
    agentsRoot,
    sharedRoot: join(root, "shared"),
    projectsRoot,
    projectRoot: root,
    persistDir: join(root, ".state"),
    models: {
      "test-model": { model: "test-model", apiKey: "test-key" } as any,
    },
    manager: {
      register: mock((def: any) => registered.set(def.appLocal && def.projectId ? `${def.projectId}/${def.name}` : `global/${def.name}`, def)),
      unregister: mock((name: string) => registered.delete(name)),
      hasAgent: (name: string) => registered.has(name) || registered.has(`global/${name}`),
      agentNames: () => [...registered.keys()],
      getAgentDefinition: (name: string) => registered.get(name) ?? registered.get(`global/${name}`),
      createAgentsTool: () => ({ name: "agents", label: "Agents", description: "fixture", parameters: {}, execute: async () => ({ content: [] }) }),
    } as any,
    bus: {
      emit: mock(() => {}),
      on: mock(() => {}),
    } as any,
  };
}

function makeRuntime(): AgentRegistryRuntime {
  return {
    getAgentSessionId: () => undefined,
  };
}

describe("agent registry loader", () => {
  it.each([false, true])("loads configured manual skills from the captured definition release (git: %s)", async (withGit) => {
    const root = tempRoot();
    try {
      const agentsRoot = join(root, "agents");
      const agentDir = join(agentsRoot, "worker");
      const sharedSkills = join(root, "shared", "skills");
      const manualPath = join("projects", "example.app", "docs", "manual");
      const skillPath = join(manualPath, "task-guide", "SKILL.md");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(sharedSkills, { recursive: true });
      mkdirSync(join(root, manualPath, "task-guide"), { recursive: true });
      writeFileSync(join(agentDir, "agent.json"), makeAgentJson("worker"));
      writeFileSync(join(sharedSkills, "paths.json"), JSON.stringify(["../../projects/example.app/docs/manual"]));
      writeFileSync(join(root, skillPath), "---\nname: task-guide\ndescription: Work on a task\n---\nRead [contract](../contract.md).");
      writeFileSync(join(root, manualPath, "contract.md"), "Captured contract");
      writeFileSync(join(root, "shared", "common-sense.md"), "Shared guidance");
      if (withGit) {
        const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: root, timeout: 10_000 });
        await git("init", "-q");
        await git("config", "user.email", "test@example.com");
        await git("config", "user.name", "Test");
        await git("add", "agents", "projects", "shared");
        await git("commit", "-qm", "capture manual source");
      }
      const opts = makeOpts(root, agentsRoot, join(root, "projects"));
      const release = new DefinitionSourceReleaseStore(root, opts.persistDir).stage();
      expect(Boolean(release.sourceCommit)).toBe(withGit);
      writeFileSync(join(root, skillPath), "Changed live source");
      writeFileSync(join(root, manualPath, "contract.md"), "Changed live contract");
      const prepared = await prepareAgents({
        ...opts,
        agentsRoot: release.agentsRoot,
        projectsRoot: release.projectsRoot,
        sharedRoot: release.sharedRoot,
      }, makeRuntime());
      const skill = prepared.definitions[0].skillCatalog?.skills.get("task-guide");
      expect(skill?.filePath).toBe(join(release.root, skillPath));
      expect(skill?.scope).toBe("shared");
      expect(skill?.content).toContain("Read [contract](../contract.md).");
      expect(readFileSync(join(release.root, manualPath, "contract.md"), "utf8")).toBe("Captured contract");
      expect(opts.manager.agentNames()).toEqual([]);

      // A bad discovery path uses the normal rejected-generation diagnostic.
      writeFileSync(join(sharedSkills, "paths.json"), JSON.stringify(["missing"]));
      await expect(prepareAgents(opts, makeRuntime())).rejects.toThrow("worker.skills:");
      expect(opts.manager.agentNames()).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads the configured context adapter through ordinary definition preparation", async () => {
    const root = tempRoot();
    try {
      const agentsRoot = join(root, "agents");
      const agentDir = join(agentsRoot, "worker");
      mkdirSync(join(agentDir, "context"), { recursive: true });
      const config = JSON.parse(makeAgentJson("worker"));
      const modulePath = join(agentDir, "context", "prepare.ts");
      writeFileSync(
        join(agentDir, "agent.json"),
        JSON.stringify({ ...config, contextPreparation: "./context/prepare.ts" }),
      );
      writeFileSync(modulePath, "export default ({ task }) => `Current: ${task}`;");
      const opts = makeOpts(root, agentsRoot, join(root, "projects"));
      const release = new DefinitionSourceReleaseStore(root, opts.persistDir).stage();
      const releasedOpts = {
        ...opts,
        agentsRoot: release.agentsRoot,
        projectsRoot: release.projectsRoot,
        sharedRoot: release.sharedRoot,
      };
      const prepared = await prepareAgents(releasedOpts, makeRuntime());
      expect(prepared.definitions[0].contextPreparation?.({ task: "revision two" })).toBe("Current: revision two");
      expect(prepared.definitions[0].contextPreparationSource).toMatchObject({ path: "context/prepare.ts" });
      expect(prepared.definitions[0].contextPreparationSource?.entryHash).toMatch(/^[a-f0-9]{64}$/);
      expect(opts.manager.agentNames()).toEqual([]);
      // Reimport the same captured release after the editable source changes.
      writeFileSync(modulePath, "export default ({ task }) => `Changed: ${task}`;");
      invalidateRuntimeModuleCache();
      const rebuilt = await prepareAgents(releasedOpts, makeRuntime());
      expect(rebuilt.definitions[0].contextPreparation?.({ task: "retry" })).toBe("Current: retry");
      expect(rebuilt.definitions[0].contextPreparationSource).toEqual(prepared.definitions[0].contextPreparationSource);
      const changed = await prepareAgents(opts, makeRuntime());
      expect(changed.definitions[0].contextPreparation?.({ task: "retry" })).toBe("Changed: retry");
      expect(changed.definitions[0].contextPreparationSource?.entryHash).not.toBe(prepared.definitions[0].contextPreparationSource?.entryHash);
      // Removing the option selects the existing full brief for the next generation.
      writeFileSync(join(agentDir, "agent.json"), JSON.stringify(config));
      expect((await prepareAgents(opts, makeRuntime())).definitions[0].contextPreparation).toBeUndefined();
      // Earlier definitions keep their captured implementation.
      expect(prepared.definitions[0].contextPreparation?.({ task: "retry" })).toBe("Current: retry");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, "", "./missing.ts", "./invalid.ts"])(
    "rejects an invalid context adapter without publishing: %s",
    async (contextPreparation) => {
      const root = tempRoot();
      try {
        const agentsRoot = join(root, "agents");
        const agentDir = join(agentsRoot, "worker");
        mkdirSync(agentDir, { recursive: true });
        writeFileSync(
          join(agentDir, "agent.json"),
          JSON.stringify({ ...JSON.parse(makeAgentJson("worker")), contextPreparation }),
        );
        writeFileSync(join(agentDir, "invalid.ts"), "export default {}; ");
        const opts = makeOpts(root, agentsRoot, join(root, "projects"));
        await expect(prepareAgents(opts, makeRuntime())).rejects.toThrow();
        expect(opts.manager.agentNames()).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["absolute", "parent", "symlink", "directory symlink"])(
    "rejects a context entrypoint outside the agent directory: %s",
    async (kind) => {
      const root = tempRoot();
      try {
        const agentsRoot = join(root, "agents");
        const agentDir = join(agentsRoot, "worker");
        const outsideDir = join(agentsRoot, "worker-other");
        mkdirSync(agentDir, { recursive: true });
        mkdirSync(outsideDir);
        const outside = join(outsideDir, "context.ts");
        writeFileSync(outside, "export default ({ task }) => task;");
        symlinkSync(outside, join(agentDir, "context.ts"));
        symlinkSync(outsideDir, join(agentDir, "context"), "dir");
        const contextPreparation =
          kind === "absolute"
            ? outside
            : kind === "parent"
              ? "../worker-other/context.ts"
              : kind === "symlink"
                ? "./context.ts"
                : "./context/context.ts";
        writeFileSync(
          join(agentDir, "agent.json"),
          JSON.stringify({ ...JSON.parse(makeAgentJson("worker")), contextPreparation }),
        );
        const opts = makeOpts(root, agentsRoot, join(root, "projects"));
        await expect(prepareAgents(opts, makeRuntime())).rejects.toThrow(
          "contextPreparation must stay inside the agent directory",
        );
        expect(opts.manager.agentNames()).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("does not read invalid local agents of a disabled App from a source release", async () => {
    const root = tempRoot();
    try {
      const projectsRoot = join(root, "release", "projects");
      const appDir = join(projectsRoot, "example.app");
      mkdirSync(join(appDir, "agents", "worker"), { recursive: true });
      writeFileSync(join(appDir, "app.ts"), "export default {};\n");
      writeFileSync(join(appDir, "agents", "worker", "agent.json"), "invalid JSON");
      const canonicalProjectsRoot = join(root, "projects");
      mkdirSync(join(canonicalProjectsRoot, "example.app"), { recursive: true });
      const marker = join(canonicalProjectsRoot, "example.app", ".disabled");
      writeFileSync(marker, "");
      const opts = { ...makeOpts(root, join(root, "agents"), projectsRoot), canonicalProjectsRoot };
      expect((await loadAgents(opts, makeRuntime())).added).toEqual([]);
      rmSync(marker);
      await expect(loadAgents(opts, makeRuntime())).rejects.toThrow("agent.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves equal declared names in global and App namespaces", async () => {
    const root = tempRoot();
    try {
      // Create global agents/evaluator with agent.json
      const globalAgentsRoot = join(root, "agents");
      const globalEvalDir = join(globalAgentsRoot, "evaluator");
      mkdirSync(globalEvalDir, { recursive: true });
      writeFileSync(join(globalEvalDir, "agent.json"), makeAgentJson("evaluator"));

      // Create App-local agents: projects/evaluation.app/agents/evaluator
      const projectsRoot = join(root, "projects");
      const appDir = join(projectsRoot, "evaluation.app");
      const appLocalEvalDir = join(appDir, "agents", "evaluator");
      mkdirSync(appLocalEvalDir, { recursive: true });
      writeFileSync(join(appDir, "app.ts"), "export default {};");
      writeFileSync(join(appLocalEvalDir, "agent.json"), makeAgentJson("evaluator"));

      const opts = makeOpts(root, globalAgentsRoot, projectsRoot);
      const runtime = makeRuntime();
      const result = await loadAgents(opts, runtime);

      // Both exact canonical definitions coexist.
      expect(result.added).toEqual(["global/evaluator", "evaluation/evaluator"]);

      // Should NOT emit agent.config_invalid event
      const emitCalls = (opts.bus.emit as any).mock.calls;
      const configInvalidEvents = emitCalls.filter((c: any) => c[0]?.type === "agent.config_invalid");
      expect(configInvalidEvents).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves equal declared names across different Apps", async () => {
    const root = tempRoot();
    try {
      // Create two App-local agents with the same name
      const globalAgentsRoot = join(root, "agents");
      mkdirSync(globalAgentsRoot, { recursive: true });

      const projectsRoot = join(root, "projects");

      // First App-local definition
      const appDir1 = join(projectsRoot, "alpha.app");
      const agentDir1 = join(appDir1, "agents", "shared-agent");
      mkdirSync(agentDir1, { recursive: true });
      writeFileSync(join(appDir1, "app.ts"), "export default {};");
      writeFileSync(join(agentDir1, "agent.json"), makeAgentJson("shared-agent"));

      // Second App-local definition with same agent name
      const appDir2 = join(projectsRoot, "beta.app");
      const agentDir2 = join(appDir2, "agents", "shared-agent");
      mkdirSync(agentDir2, { recursive: true });
      writeFileSync(join(appDir2, "app.ts"), "export default {};");
      writeFileSync(join(agentDir2, "agent.json"), makeAgentJson("shared-agent"));

      const opts = makeOpts(root, globalAgentsRoot, projectsRoot);
      const runtime = makeRuntime();
      // Registration follows filesystem discovery; both exact namespaces must survive.
      expect((await loadAgents(opts, runtime)).added.sort()).toEqual(["alpha/shared-agent", "beta/shared-agent"]);
      expect(opts.manager.agentNames().sort()).toEqual(["alpha/shared-agent", "beta/shared-agent"]);

      // Different App namespaces are not a collision.
      const emitCalls = (opts.bus.emit as any).mock.calls;
      const configInvalidEvents = emitCalls.filter((c: any) => c[0]?.type === "agent.config_invalid");
      expect(configInvalidEvents).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("global-only agents load without issues", async () => {
    const root = tempRoot();
    try {
      const globalAgentsRoot = join(root, "agents");
      const agentDir = join(globalAgentsRoot, "solo");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "agent.json"), makeAgentJson("solo"));

      const projectsRoot = join(root, "projects");
      mkdirSync(projectsRoot, { recursive: true });

      const opts = makeOpts(root, globalAgentsRoot, projectsRoot);
      const runtime = makeRuntime();
      const result = await loadAgents(opts, runtime);

      expect(result.added).toContain("global/solo");

      const emitCalls = (opts.bus.emit as any).mock.calls;
      const configInvalidEvents = emitCalls.filter((c: any) => c[0]?.type === "agent.config_invalid");
      expect(configInvalidEvents).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads only the agents requested by a short-lived worker", async () => {
    const root = tempRoot();
    try {
      const agentsRoot = join(root, "agents");
      for (const name of ["owner", "unrelated"]) {
        const agentDir = join(agentsRoot, name);
        mkdirSync(agentDir, { recursive: true });
        writeFileSync(join(agentDir, "agent.json"), makeAgentJson(name));
      }
      const projectsRoot = join(root, "projects");
      mkdirSync(projectsRoot, { recursive: true });
      const opts = { ...makeOpts(root, agentsRoot, projectsRoot), agentNames: ["owner"] };

      const result = await loadAgents(opts, makeRuntime());

      expect(result.added).toEqual(["global/owner"]);
      expect(opts.manager.agentNames()).toEqual(["global/owner"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("restores the exact previous manager definitions when publication is rolled back", async () => {
    const root = tempRoot();
    try {
      const agentsRoot = join(root, "agents");
      const agentDir = join(agentsRoot, "solo");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "agent.json"), makeAgentJson("solo"));
      const projectsRoot = join(root, "projects");
      mkdirSync(projectsRoot, { recursive: true });
      const opts = makeOpts(root, agentsRoot, projectsRoot);
      const previous = { name: "old", description: "previous" } as any;
      opts.manager.register(previous);

      const runtime = makeRuntime();
      const generation = await prepareAgents(opts, runtime);
      const publication = publishAgentGeneration(opts, runtime, generation);
      expect(opts.manager.agentNames()).toEqual(["global/solo"]);

      publication.rollback();
      expect(opts.manager.agentNames()).toEqual(["global/old"]);
      expect(opts.manager.getAgentDefinition("global/old")).toBe(previous);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("hot-reloads brand-new models from captured shared/models.json and restores on rollback", async () => {
    const root = tempRoot();
    try {
      const agentsRoot = join(root, "agents");
      const agentDir = join(agentsRoot, "solo");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(join(root, "shared"), { recursive: true });
      mkdirSync(join(root, "projects"), { recursive: true });
      writeFileSync(join(agentDir, "agent.json"), makeAgentJson("solo", "gemini-4-custom"));
      writeFileSync(
        join(root, "shared", "models.json"),
        JSON.stringify({
          providers: {
            "github-copilot": {
              baseUrl: "http://gateway:4000",
              apiKey: "gw-key",
              api: "openai-responses",
              models: [{ id: "gemini-4-custom", contextWindow: 1_000_000, maxTokens: 65_536 }],
            },
          },
        }),
      );
      const opts = makeOpts(root, agentsRoot, join(root, "projects"));
      expect(opts.models["gemini-4-custom"]).toBeUndefined();

      const release = new DefinitionSourceReleaseStore(root, opts.persistDir).stage();
      const generation = await prepareAgents(
        {
          ...opts,
          agentsRoot: release.agentsRoot,
          projectsRoot: release.projectsRoot,
          sharedRoot: release.sharedRoot,
          definitionSharedRoot: release.sharedRoot,
        },
        makeRuntime(),
      );
      const publication = publishAgentGeneration(opts, makeRuntime(), generation);
      expect(opts.models["gemini-4-custom"]?.id).toBe("gemini-4-custom");
      expect(opts.manager.agentNames()).toEqual(["global/solo"]);

      publication.rollback();
      expect(opts.models["gemini-4-custom"]).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("evicts removed models on entry deletion and file deletion, and preserves pre-v7 releases despite dirty working-tree models.json", async () => {
    const root = tempRoot();
    try {
      const agentsRoot = join(root, "agents");
      const agentDir = join(agentsRoot, "solo");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(join(root, "shared"), { recursive: true });
      mkdirSync(join(root, "projects"), { recursive: true });
      writeFileSync(join(agentDir, "agent.json"), makeAgentJson("solo", "model-keep"));
      writeFileSync(
        join(root, "shared", "models.json"),
        JSON.stringify({
          providers: {
            "github-copilot": {
              models: [{ id: "model-keep" }, { id: "model-temp" }],
            },
          },
        }),
      );

      // Start with a populated initial model map (including gpt-5.4) to verify enabled:false also removes initial entries
      const opts = {
        ...makeOpts(root, agentsRoot, join(root, "projects")),
        models: createModelRegistry({ MODEL_BASE_URL: "http://local-gw:4000", MODEL_API_KEY: "gw-key" }),
      };
      const store = new DefinitionSourceReleaseStore(root, opts.persistDir);

      // 1. Publish generation with model-keep + model-temp
      const rel1 = store.stage();
      const gen1 = await prepareAgents(
        { ...opts, agentsRoot: rel1.agentsRoot, projectsRoot: rel1.projectsRoot, sharedRoot: rel1.sharedRoot, definitionSharedRoot: rel1.sharedRoot },
        makeRuntime(),
      );
      publishAgentGeneration(opts, makeRuntime(), gen1).finalize();
      expect(opts.models["model-keep"]?.id).toBe("model-keep");
      expect(opts.models["model-temp"]?.id).toBe("model-temp");

      // 2. Delete model-temp and disable built-in gpt-5.4 via enabled:false -> both must be absent
      writeFileSync(
        join(root, "shared", "models.json"),
        JSON.stringify({
          providers: {
            "github-copilot": {
              models: [{ id: "model-keep" }, { id: "gpt-5.4", enabled: false }],
            },
          },
        }),
      );
      const rel2 = store.stage();
      const gen2 = await prepareAgents(
        { ...opts, agentsRoot: rel2.agentsRoot, projectsRoot: rel2.projectsRoot, sharedRoot: rel2.sharedRoot, definitionSharedRoot: rel2.sharedRoot },
        makeRuntime(),
      );
      publishAgentGeneration(opts, makeRuntime(), gen2).finalize();
      expect(opts.models["model-keep"]?.id).toBe("model-keep");
      expect(opts.models["model-temp"]).toBeUndefined();
      expect(opts.models["gpt-5.4"]).toBeUndefined();

      // 3. Delete models.json completely -> custom model-keep is evicted while built-in defaults (including gpt-5.4) return
      rmSync(join(root, "shared", "models.json"));
      rmSync(agentDir, { recursive: true, force: true });
      const rel3 = store.stage();
      const gen3 = await prepareAgents(
        { ...opts, agentsRoot: rel3.agentsRoot, projectsRoot: rel3.projectsRoot, sharedRoot: rel3.sharedRoot, definitionSharedRoot: rel3.sharedRoot },
        makeRuntime(),
      );
      publishAgentGeneration(opts, makeRuntime(), gen3).finalize();
      expect(opts.models["model-keep"]).toBeUndefined();
      expect(opts.models["gpt-5.4"]?.id).toBe("gpt-5.4");
      expect(opts.models["claude-opus-5"]?.id).toBe("claude-opus-5");

      // 4. Pre-v7 accepted release compatibility even when working-tree shared/models.json is malformed/dirty!
      const preV7Root = join(opts.persistDir, "releases", "app-definitions", "legacy-definitions-v6");
      mkdirSync(join(preV7Root, "agents", "legacy-worker"), { recursive: true });
      mkdirSync(join(preV7Root, "shared", "skills"), { recursive: true });
      mkdirSync(join(preV7Root, "projects"), { recursive: true });
      writeFileSync(join(preV7Root, "shared", "common-sense.md"), "");
      writeFileSync(
        join(preV7Root, "release.json"),
        JSON.stringify({ version: 3, id: "legacy-definitions-v6" }),
      );
      writeFileSync(
        join(preV7Root, "agents", "legacy-worker", "agent.json"),
        makeAgentJson("legacy-worker", "claude-opus-4-6"),
      );
      // Corrupt mutable working-tree shared/models.json AND set conflicting MAY_MODELS_FILE!
      writeFileSync(join(root, "shared", "models.json"), "{ broken-unaccepted-json");
      const prevEnvModelsFile = process.env.MAY_MODELS_FILE;
      process.env.MAY_MODELS_FILE = join(root, "shared", "models.json");
      try {
        const preV7Gen = await prepareAgents(
          {
            ...opts,
            agentsRoot: join(preV7Root, "agents"),
            projectsRoot: join(preV7Root, "projects"),
            sharedRoot: join(root, "shared"),
            definitionSharedRoot: join(preV7Root, "shared"),
          },
          makeRuntime(),
        );
        publishAgentGeneration(opts, makeRuntime(), preV7Gen).finalize();
        expect(opts.manager.agentNames()).toEqual(["global/legacy-worker"]);
        expect(opts.models["claude-opus-4-6"]?.id).toBe("claude-opus-4-6");
      } finally {
        if (prevEnvModelsFile === undefined) delete process.env.MAY_MODELS_FILE;
        else process.env.MAY_MODELS_FILE = prevEnvModelsFile;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
