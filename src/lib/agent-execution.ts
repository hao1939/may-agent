import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { resolve } from "node:path";
import {
  prepareAgentExecution as prepareSdkAgentExecution,
  type AgentPreparationOptions as SdkAgentPreparationOptions,
  type PreparedAgentExecution,
} from "@may-agent/sdk/runtime";
import { createTaskDecisionContext } from "./task-decision-context.js";
import type { TaskExecutionContext } from "./task-execution-context.js";

export * from "@may-agent/sdk/runtime";

/** Host capability profile persisted with a session so recovery cannot broaden its tools. */
export type ToolPolicy = "full" | "readonly";

export type AgentPreparationOptions = Omit<SdkAgentPreparationOptions, "toolPolicy"> & {
  source?: string;
  taskContext?: TaskExecutionContext;
  taskDecisionContext?: () => Promise<AgentMessage>;
  toolPolicy?: ToolPolicy;
};

export function prepareAgentExecution(options: AgentPreparationOptions): PreparedAgentExecution {
  const {
    source,
    taskContext,
    taskDecisionContext: suppliedTaskDecisionContext,
    toolPolicy = "full",
    contextMessages: suppliedContextMessages,
    sourceRoot: suppliedSourceRoot,
    definition: registeredDefinition,
    createFinish,
    ...sdkOptions
  } = options;

  // Helpers inherit Task context, not the owner's assignment or input rendering.
  const owner = source === "app-task-agent";
  const ownerCanReadDetail = owner
    ? registeredDefinition.tools.some(tool => tool.name === "read" || tool.name === "bash")
    : undefined;
  const taskDecisionContext =
    suppliedTaskDecisionContext ?? (taskContext ? createTaskDecisionContext(taskContext, ownerCanReadDetail) : undefined);
  const contextMessages =
    taskDecisionContext || suppliedContextMessages
      ? async (): Promise<AgentMessage[]> => {
          const messages: AgentMessage[] = [];
          if (taskDecisionContext) messages.push(await taskDecisionContext());
          if (suppliedContextMessages) messages.push(...(await suppliedContextMessages()));
          return messages;
        }
      : undefined;

  let sourceRoot = suppliedSourceRoot;
  const paths = taskContext?.executionPaths;
  if (
    options.executionRoot &&
    paths &&
    typeof paths.workspaceDir === "string" &&
    typeof paths.appDir === "string" &&
    typeof paths.projectDir === "string" &&
    resolve(paths.workspaceDir) === resolve(options.executionRoot)
  ) {
    sourceRoot = resolve(paths.appDir) === resolve(options.executionRoot) ? null : paths.projectDir;
  }

  const originalFinish = registeredDefinition.tools.find((tool) => tool.name === "finish");
  const finishFactory = createFinish ?? (originalFinish ? () => originalFinish : undefined);
  const prepare = registeredDefinition.contextPreparation;
  const fallback = options.contextPrompt;
  // Returning the input unchanged means the preparer did not recognize it.
  // Use the managed entry instruction, not a second copy of the assignment.
  const definition = owner && taskContext && fallback && prepare
    ? {
        ...registeredDefinition,
        contextPreparation: (input: { task: string }) => {
          const text = prepare(input);
          return text === input.task ? fallback : text;
        },
      }
    : registeredDefinition;
  return prepareSdkAgentExecution({
    ...sdkOptions,
    definition,
    toolPolicy,
    sourceRoot,
    contextMessages,
    ...(finishFactory ? { createFinish: finishFactory } : {}),
  });
}
