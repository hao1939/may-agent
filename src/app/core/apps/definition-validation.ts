import type { AppDefinition, AppInput, EventSelector, TSchema } from "@may-agent/sdk/app";
import { Check, Errors } from "typebox/value";
import { metricCalculationOptions } from "../../../lib/metric-calculation.js";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim());
}

function positiveInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function positiveFinite(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validSelector(value: unknown): value is EventSelector {
  if (nonEmpty(value)) return true;
  const selector = record(value);
  return Boolean(selector && nonEmpty(selector.type));
}

function validInput(value: unknown): value is AppInput {
  const input = record(value);
  return Boolean(input && nonEmpty(input.kind) && Object.prototype.hasOwnProperty.call(input, "data"));
}

function validEvent(value: unknown): boolean {
  const event = record(value);
  return Boolean(event && nonEmpty(event.type) && record(event.data));
}

function duplicateIds(values: unknown[], label: string, errors: string[]): void {
  const ids = new Set<string>();
  for (const [index, value] of values.entries()) {
    const item = record(value);
    const id = item?.id;
    if (!nonEmpty(id)) {
      errors.push(`${label} at index ${index} requires a non-empty id`);
      continue;
    }
    if (ids.has(id)) errors.push(`${label} id is duplicated: ${id}`);
    ids.add(id);
  }
}

/** Validate the complete canonical declaration without executing App code. */
export function validateAppDefinition(definition: unknown): string[] {
  const errors: string[] = [];
  const app = record(definition);
  if (!app) return ["App definition must be an object"];
  const appId = nonEmpty(app.id) ? app.id : "<unknown>";

  if (!nonEmpty(app.id)) errors.push("App id must be a non-empty string");
  if (app.version !== 1) errors.push(`App ${appId} must declare version 1`);
  const agent = nonEmpty(app.agent) ? app.agent.trim() : undefined;
  if (!agent) errors.push(`App ${appId} agent must be a non-empty string`);
  if (app.owner !== undefined) errors.push(`App ${appId} owner is retired; use agent`);
  if (!record(app.inputSchema)) errors.push(`App ${appId} inputSchema must be an object schema`);
  if (app.task !== undefined && typeof app.task !== "function") {
    errors.push(`App ${appId} task must be a function`);
  }
  if (typeof app.task === "function" && !record(app.tasks)) {
    errors.push(`App ${appId} task requires a tasks policy`);
  }

  if (app.inbox !== undefined) {
    errors.push(`App ${appId} inbox is retired; the Host owns request scheduling`);
  }

  if (app.subscriptions !== undefined) {
    if (!Array.isArray(app.subscriptions)) errors.push(`App ${appId} subscriptions must be an array`);
    else {
      duplicateIds(app.subscriptions, `App ${appId} subscription`, errors);
      for (const value of app.subscriptions) {
        const subscription = record(value);
        if (!subscription) continue;
        if (!validSelector(subscription.event)) {
          errors.push(`App ${appId} subscription ${String(subscription.id)} requires a valid event selector`);
        }
        if (typeof subscription.toInput !== "function") {
          errors.push(`App ${appId} subscription ${String(subscription.id)} requires toInput`);
        }
      }
    }
  }

  if (app.observations !== undefined) {
    if (!Array.isArray(app.observations) || app.observations.some((entry) => !validSelector(entry))) {
      errors.push(`App ${appId} observations must contain valid event selectors`);
    }
  }

  if (app.schedules !== undefined) {
    if (!Array.isArray(app.schedules)) errors.push(`App ${appId} schedules must be an array`);
    else {
      duplicateIds(app.schedules, `App ${appId} schedule`, errors);
      for (const value of app.schedules) {
        const schedule = record(value);
        if (!schedule) continue;
        if (!positiveFinite(schedule.intervalMs)) {
          errors.push(`App ${appId} schedule ${String(schedule.id)} intervalMs must be positive`);
        }
        const hasInput = Object.prototype.hasOwnProperty.call(schedule, "input");
        const hasEvent = Object.prototype.hasOwnProperty.call(schedule, "event");
        if (hasInput === hasEvent) {
          errors.push(`App ${appId} schedule ${String(schedule.id)} requires exactly one App input or event`);
        } else if (hasInput && !validInput(schedule.input)) {
          errors.push(`App ${appId} schedule ${String(schedule.id)} requires a valid App input`);
        } else if (hasInput && record(app.inputSchema)) {
          try {
            if (!Check(app.inputSchema as TSchema, schedule.input)) {
              errors.push(`App ${appId} schedule ${String(schedule.id)} input does not match inputSchema`);
            }
          } catch {
            errors.push(`App ${appId} schedule ${String(schedule.id)} inputSchema could not be evaluated`);
          }
        } else if (hasEvent && !validEvent(schedule.event)) {
          errors.push(`App ${appId} schedule ${String(schedule.id)} requires a valid event`);
        }
        if (schedule.catchUp !== undefined && schedule.catchUp !== "none" && schedule.catchUp !== "latest") {
          errors.push(`App ${appId} schedule ${String(schedule.id)} catchUp must be none or latest`);
        }
        if (hasEvent && schedule.catchUp !== undefined) {
          errors.push(`App ${appId} event schedule ${String(schedule.id)} cannot configure inbox catch-up`);
        }
      }
    }
  }

  if (app.observers !== undefined) {
    if (!Array.isArray(app.observers)) errors.push(`App ${appId} observers must be an array`);
    else {
      duplicateIds(app.observers, `App ${appId} observer`, errors);
      for (const value of app.observers) {
        const observer = record(value);
        if (!observer) continue;
        if (!positiveFinite(observer.intervalMs)) {
          errors.push(`App ${appId} observer ${String(observer.id)} intervalMs must be positive`);
        }
        if ("inspect" in observer) {
          if (typeof observer.inspect !== "function" || observer.run !== undefined)
            errors.push(`App ${appId} observer ${String(observer.id)} requires inspect instead of run`);
          if (!nonEmpty(observer.type) || !String(observer.type).includes(".") || !nonEmpty(observer.description))
            errors.push(`App ${appId} observer ${String(observer.id)} requires a fact type and description`);
          if (!positiveInteger(observer.timeoutMs) || Number(observer.timeoutMs) > 300_000)
            errors.push(`App ${appId} observer ${String(observer.id)} timeoutMs must be an integer from 1 to 300000`);
        } else if (typeof observer.run !== "function") {
          errors.push(`App ${appId} observer ${String(observer.id)} requires run`);
        }
      }
    }
  }

  if (app.metrics !== undefined) {
    if (!Array.isArray(app.metrics)) errors.push(`App ${appId} metrics must be an array`);
    else {
      duplicateIds(app.metrics, `App ${appId} metric`, errors);
      for (const value of app.metrics) {
        const metric = record(value);
        if (!metric) continue;
        const hasQuery = metric.sourceQuery !== undefined;
        const hasCommand = metric.sourceCommand !== undefined;
        if (hasQuery && !nonEmpty(metric.sourceQuery)) {
          errors.push(`App ${appId} metric ${String(metric.id)} sourceQuery must be non-empty`);
        }
        if (hasCommand && !nonEmpty(metric.sourceCommand)) {
          errors.push(`App ${appId} metric ${String(metric.id)} sourceCommand must be non-empty`);
        }
        if (hasQuery && hasCommand) {
          errors.push(`App ${appId} metric ${String(metric.id)} cannot declare both sourceQuery and sourceCommand`);
        }
        if (metric.measureInterval !== undefined && !positiveFinite(metric.measureInterval)) {
          errors.push(`App ${appId} metric ${String(metric.id)} measureInterval must be positive`);
        }
        try { metricCalculationOptions(metric.config); }
        catch (error) { errors.push(`App ${appId} metric ${String(metric.id)}: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
  }

  if (app.actions !== undefined) {
    const actions = record(app.actions);
    if (!actions) errors.push(`App ${appId} actions must be an object`);
    else {
      for (const [id, value] of Object.entries(actions)) {
        const action = record(value);
        if (!nonEmpty(id)) errors.push(`App ${appId} action id must be non-empty`);
        if (!action) {
          errors.push(`App ${appId} action ${id} must be an object`);
          continue;
        }
        if (!nonEmpty(action.description)) errors.push(`App ${appId} action ${id} requires a description`);
        if (!record(action.inputSchema)) errors.push(`App ${appId} action ${id} requires an input schema`);
        if (typeof action.toInput !== "function") {
          errors.push(`App ${appId} action ${id} requires toInput`);
        }
        if (typeof action.toEvent === "function") {
          errors.push(`App ${appId} action ${id} cannot use retired toEvent`);
        }
      }
    }
  }

  if (app.workspace !== undefined) {
    const workspace = record(app.workspace);
    if (!workspace) errors.push(`App ${appId} workspace must be an object`);
    else {
      if (workspace.kind !== "git" && workspace.kind !== "local") {
        errors.push(`App ${appId} workspace kind must be git or local`);
      }
      if (!nonEmpty(workspace.localPath)) errors.push(`App ${appId} workspace localPath must be non-empty`);
    }
  }

  if (app.tasks !== undefined) {
    const tasks = record(app.tasks);
    if (!tasks) errors.push(`App ${appId} tasks must be an object`);
    else {
      if (tasks.ownerRetry !== undefined && typeof tasks.ownerRetry !== "boolean") {
        errors.push(`App ${appId} task ownerRetry must be a boolean`);
      }
      if (tasks.maxConcurrent !== undefined && !positiveInteger(tasks.maxConcurrent)) {
        errors.push(`App ${appId} task maxConcurrent must be a positive safe integer`);
      }
      if (tasks.maxConsecutiveFailures !== undefined && tasks.maxConsecutiveFailures !== "unlimited" && !positiveInteger(tasks.maxConsecutiveFailures)) {
        errors.push(`App ${appId} task maxConsecutiveFailures must be a positive safe integer or unlimited`);
      }
      if (
        tasks.maxAttemptMs !== undefined &&
        typeof tasks.maxAttemptMs !== "function" &&
        tasks.maxAttemptMs !== "unlimited" &&
        (!positiveInteger(tasks.maxAttemptMs) || Number(tasks.maxAttemptMs) > 2_147_483_647)
      ) {
        errors.push(`App ${appId} task maxAttemptMs must be an integer from 1 to 2147483647, unlimited, or a function`);
      }
      if (tasks.subscriptions !== undefined || tasks.resolve !== undefined) {
        errors.push(`App ${appId} tasks.subscriptions/resolve are retired; use subscriptions.toInput and task`);
      }
      const pi = record(tasks.piSession);
      if (tasks.piSession !== undefined && (!pi || !nonEmpty(pi.scope) ||
          pi.retention !== "session" || (pi.choose !== undefined && typeof pi.choose !== "function"))) {
        errors.push(`App ${appId} task piSession requires a non-empty scope, session retention and a function if choose is provided`);
      }
      if (tasks.validateAction !== undefined && typeof tasks.validateAction !== "function") {
        errors.push(`App ${appId} task validateAction must be a function`);
      }
      if (tasks.translateBlockedResult !== undefined && typeof tasks.translateBlockedResult !== "function") {
        errors.push(`App ${appId} task translateBlockedResult must be a function`);
      }
      if (tasks.closeOnResult !== undefined && typeof tasks.closeOnResult !== "function") {
        errors.push(`App ${appId} task closeOnResult must be a function`);
      }
    }
  }

  if (app.requests !== undefined) errors.push(`App ${appId} requests is retired; use conversation`);
  if (app.conversation !== undefined) {
    const conversation = record(app.conversation);
    if (!conversation) errors.push(`App ${appId} conversation must be an object`);
    else {
      if (conversation.mode !== "task")
        errors.push(`App ${appId} conversation mode must be task`);
      if (
        conversation.inputKinds !== undefined &&
        (!Array.isArray(conversation.inputKinds) ||
          conversation.inputKinds.length === 0 ||
          conversation.inputKinds.some((kind) => !nonEmpty(kind)) ||
          new Set(conversation.inputKinds).size !== conversation.inputKinds.length)
      ) {
        errors.push(`App ${appId} conversation inputKinds must contain unique non-empty strings`);
      }
      if (conversation.conversationId !== undefined && !nonEmpty(conversation.conversationId)) {
        errors.push(`App ${appId} conversation conversationId must be a non-empty string`);
      }
    }
  }

  if (app.conversation !== undefined && app.task !== undefined && record(app.conversation)?.inputKinds === undefined) {
    errors.push(`App ${appId} with both conversation and task must declare conversation.inputKinds`);
  }

  return errors;
}

export function assertValidAppDefinition(definition: unknown): asserts definition is AppDefinition {
  const errors = validateAppDefinition(definition);
  if (errors.length > 0) throw new Error(errors.join("; "));
}

/** Use the schema library's diagnostics, including expected values, without echoing input. */
export function assertValidSchemaInput(
  schema: TSchema,
  input: unknown,
  subject: string,
  diagnosticPath?: string,
): void {
  if (Check(schema, input)) return;
  // Spend TypeBox's bounded error budget on the selected kind. Its public
  // reference context keeps the complete root/$defs available to that branch.
  const selectedErrors = diagnosticPath
    ? Errors({ "urn:may:app-input": schema }, { $ref: `urn:may:app-input${diagnosticPath}` } as TSchema, input)
    : [];
  const errors = selectedErrors.length ? selectedErrors : Errors(schema, input);
  const first = errors[0];
  const related = errors.filter((error) => error.instancePath === first?.instancePath);
  const reasons = related
    .slice(0, 8)
    .map((error) => `${error.message}${Object.keys(error.params).length ? ` ${JSON.stringify(error.params)}` : ""}`);
  const detail = [...new Set(reasons)].join("; ") || "schema mismatch";
  const truncated = errors.length >= 8 || detail.length > 1600;
  throw new Error(
    `Invalid input for ${subject} at ${first?.instancePath || "/"}: ${detail.slice(0, 1600)}${truncated ? " [diagnostics truncated; inspect the input contract]" : ""}`,
  );
}

/** One shape check for App input on every route; Apps own meaning. */
export function assertValidAppInput(app: Readonly<AppDefinition>, input: AppInput): void {
  const inputKind = input.kind;
  // Narrow diagnostics only, after checking the complete schema. Another input
  // kind's first error cannot explain how to repair this assignment.
  const schema = record(app.inputSchema);
  const union = Array.isArray(schema?.anyOf) ? "anyOf" : "oneOf";
  const variants = schema?.[union];
  const matching = Array.isArray(variants)
    ? variants.flatMap((variant, index) => {
        const kind = record(record(record(variant)?.properties)?.kind);
        return kind?.const === inputKind ? [index] : [];
      })
    : [];
  const diagnosticPath = matching.length === 1 ? `#/${union}/${matching[0]}` : undefined;
  assertValidSchemaInput(app.inputSchema, input, `App ${app.id}`, diagnosticPath);
}
