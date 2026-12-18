import { Injectable } from "../components/decorators.js";
import { LogLevel } from "../infrastructure/logger.js";
import { LogPipeline } from "./log-pipeline.js";

/**
 * The logger of a step (#1610): `deps: [StepLogger]` in a `@Tool`, an `@Action`, a `@Router`, a
 * `@Judge`, a `@Guardrail`, an `@Observer`, a `@Channel` or an `@Injectable` — no provider to list. Each
 * call is stamped with what the step is — its execution tree, node, visit, lease and trace — read
 * at the call, masked by the workflow chain's `@PiiPolicy` policies (the message and every string of
 * `attributes`, a file's bytes never shown), and written to the application's `Logger` and
 * `loggerProvider` in the order of the calls. A logger or a policy that throws never fails the step.
 */
export type StepLogAttributes = Readonly<Record<string, unknown>>;

/** The framework's core service for a component's log (#1610). */
// pure to the effect check: it writes a log line, which changes nothing the run reads or a repeat could double
@Injectable({ deps: [LogPipeline], effect: "pure" })
export class StepLogger {
  /**
   * @internal The container injects the application's pipeline: left out of the declarations.
   */
  constructor(private readonly pipeline: LogPipeline) {}

  /** A detail for a developer looking for a cause. */
  debug(code: string, message: string, attributes?: StepLogAttributes): void {
    this.pipeline.log({ level: LogLevel.Debug, code, message, attributes });
  }

  /** What happened, as it should be. */
  info(code: string, message: string, attributes?: StepLogAttributes): void {
    this.pipeline.log({ level: LogLevel.Info, code, message, attributes });
  }

  /** The system is at risk. */
  warn(code: string, message: string, attributes?: StepLogAttributes): void {
    this.pipeline.log({ level: LogLevel.Warn, code, message, attributes });
  }

  /** Something broke. */
  error(code: string, message: string, attributes?: StepLogAttributes): void {
    this.pipeline.log({ level: LogLevel.Error, code, message, attributes });
  }
}

const nothing = (): void => undefined;

/**
 * What a component gets for `StepLogger` outside an application's container (`agboss check` builds a
 * workflow's components and never runs them): every call is a silent no-op.
 */
export const STEP_LOGGER_OUTSIDE_APPLICATION = Object.freeze({
  debug: nothing,
  info: nothing,
  warn: nothing,
  error: nothing,
});
