import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import { FileRedactor } from "../../files/file-redactor.js";
import { FileTranscriber } from "../../files/file-transcriber.js";
import { isModelProviderClass } from "../../models/model-provider.decorator.js";
import { TestSetupError } from "../errors.js";
import type { ExecutionContext } from "../../flow/context/execution-context.js";
import type { TenantContext } from "../../flow/context/tenant-context.js";
import { testService, type ServiceRunner } from "./test-service.js";
import type { UnitOptions } from "./unit-types.js";

/**
 * A single-purpose behavioural component on its own (#996): the runner `testUnit` gives for a
 * `@Channel`, `@ChannelSelector`, `@WorkingCalendar`, `@HttpAuthenticator`, a code `@RagReranker`, a
 * `@Budget`, a `@HealthCheck`, a custom `@ModelProvider` and a project's `FileRedactor` /
 * `FileTranscriber`. It is a service runner: the component created by its own container (its `deps`,
 * `services` in place of the real ones, `mockService(Dependency)`), a call in the frame of a step
 * (`await runner.run((channel) => channel.send(ask), { tenant, execution })`), and its lifecycle by
 * `start()` / `stop()`.
 */
export type ComponentRunner<TInstance> = ServiceRunner<TInstance>;

/** The kinds of `@…` component a `ComponentRunner` runs, by what their decorator recorded. */
const RECORDED_KINDS: ReadonlySet<string> = new Set([
  "channel",
  "channel-selector",
  "working-calendar",
  "http-authenticator",
  "reranker",
  "budget",
  "health-check",
]);

/** Whether `testUnit` runs the class as a single-purpose component, whatever its decorator is. */
export function isComponentUnit(component: Class): boolean {
  const kind = componentOf(component)?.kind;
  if (kind !== undefined && RECORDED_KINDS.has(kind)) return true;
  const prototype: unknown = component.prototype;
  return (
    isModelProviderClass(component) ||
    prototype instanceof FileRedactor ||
    prototype instanceof FileTranscriber
  );
}

/**
 * The runner of a single-purpose component: `testService` over it. A code `@RagReranker` has
 * `rerank`; a model reranker — an empty class the core runs on a model — has nothing of its own to run.
 */
export function componentUnit<
  TExecution extends ExecutionContext = ExecutionContext,
  TTenant extends TenantContext = TenantContext,
>(component: Class, options: UnitOptions<TExecution, TTenant> = {}): ComponentRunner<unknown> {
  if (componentOf(component)?.kind === "reranker" && !("rerank" in component.prototype))
    throw new TestSetupError({
      message: `testUnit(${component.name}): a model @RagReranker has no code of its own — script its model through the @Rag that uses it (testUnit(Rag, { model }))`,
    });
  return testService(component, options);
}
