import { holdErrorOf } from "../app/hold-reason.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { checkedTimer, MAX_TIMEOUT } from "../units/timer-limits.js";
import { handedOverOf, recordedHandOver } from "../app/handed-over.js";
import { HandOverSite } from "../infrastructure/execution-audit-log.repository.js";
import { AGBossError } from "../core/errors.js";
import type { z } from "zod";
import { pathOf } from "../dto/errors.js";
import type { Tool, ToolInvocationContext, ToolOutput, ToolPromptLink } from "./types.js";
import { isGraphInterrupt } from "../langchain-adapter/graph.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import { timeoutOn } from "../infrastructure/clock.js";
import { kilobytes, seconds, type Bytes, type Milliseconds } from "../units/index.js";
import { inCurrentStepEntry } from "../flow/runtime/step-entries.js";
import { SimulationError } from "../core/error-families/simulation-errors.js";
import { InvalidToolOutputError } from "./invalid-output.js";
import { isToolRefusal, takenGuideOf, type ToolRefusal } from "./tool-trust.js";

/** How long a tool call may run when its tool sets no `timeout`. */
export const DEFAULT_TOOL_TIMEOUT: Milliseconds = seconds(30);

/** What a model reads of one tool result when neither the tool nor `defaults.tools` bounds it (#336). */
export const DEFAULT_MAX_RESULT_SIZE: Bytes = kilobytes(128);

/**
 * The bound of a workflow's tool results (#336): its `defaults.tools.maxResultSize` (the config,
 * validated: a whole number of bytes from 1), else the built-in.
 */
export const defaultMaxResultSizeOf = (configured: number | undefined): Bytes =>
  configured === undefined ? DEFAULT_MAX_RESULT_SIZE : (configured as Bytes);

/** Function names accepted by OpenAI-compatible providers. */
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** What a tool that ran out of time takes (#906): the timeout it ran past. */
export interface ToolTimeoutErrorOptions {
  readonly timeout: Milliseconds;
  readonly cause?: unknown;
}

/** A tool ran past its `timeout` (its agent's model reads it as a tool error): `timed out after 5 s`. */
export class ToolTimeoutError extends AGBossError {
  static override readonly code = "tool.timeout" as const;
  declare readonly code: typeof ToolTimeoutError.code;
  override name = "ToolTimeoutError";
  /** The `timeout` the tool ran past. */
  readonly timeout: Milliseconds;

  constructor(options: ToolTimeoutErrorOptions) {
    const { timeout, cause } = options;
    super(`timed out after ${String(timeout / 1000)} s`, { cause });
    this.timeout = timeout;
  }
}

/** TInput / TOutput are the parsed data types; both are inferred from the schemas. */
export interface ToolDefinition<TName extends string, TInput, TOutput> {
  readonly name: TName;
  readonly description: string;
  readonly input: z.ZodType<TInput>;
  readonly output: z.ZodType<TOutput>;
  readonly approval?: string;
  readonly timeout?: Milliseconds;
  readonly maxResultSize?: Bytes;
  readonly preferInstead?: readonly ToolPromptLink[];
  readonly parameterPrompts?: Readonly<Record<string, string>>;
  /** The tool's run: its output, or its business refusal (#1527) — returned or thrown. */
  readonly run: (input: TInput, ctx: ToolInvocationContext) => Promise<TOutput | ToolRefusal>;
}

const describeIssues = (error: z.ZodError): string =>
  error.issues.map((issue) => `${pathOf(issue.path)}: ${issue.message}`).join("; ");

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What a timeout tells the model besides (#1763), as an MCP call that failed does (#1619): nobody knows how far the tool got. */
const MAY_HAVE_RUN = "it may have run, so it must not be called again before its effect is checked";

const failure = (message: string, cause?: unknown): ToolOutput<never> =>
  cause === undefined ? { kind: "error", message } : { kind: "error", message, cause };

/** Rejects when the signal aborts, even if the work ignores the signal. */
function untilAborted<TValue>(work: Promise<TValue>, signal: AbortSignal): Promise<TValue> {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => {
      reject(signal.reason as Error);
    });
    work.then(resolve, reject);
  });
}

/** The tool's timeout on the clock (the application's; none given → the system's). */
interface ToolTimeout {
  readonly timeout: Milliseconds;
  readonly clock: Clock | undefined;
}

async function runWithTimeout<TValue>(
  run: (signal: AbortSignal) => Promise<TValue>,
  outer: AbortSignal,
  { timeout: delay, clock }: ToolTimeout,
): Promise<TValue> {
  if (outer.aborted) throw outer.reason as Error; // never start work for a cancelled run
  const reason = (): Error => new ToolTimeoutError({ timeout: delay });
  const timeout = timeoutOn(clock ?? systemClock, delay, reason);
  const signal = AbortSignal.any([outer, timeout.signal]);
  try {
    return await untilAborted(
      // the body itself is the tool call's running step (#367): it may outlive this race
      Promise.resolve().then(() => inCurrentStepEntry(() => run(signal))),
      signal,
    );
  } finally {
    timeout.release();
  }
}

/** A call outside an agent (a unit test): a signal nobody aborts, a cost nobody records. */
const standaloneCall = (): ToolInvocationContext => ({
  signal: new AbortController().signal,
  reportCost: () => undefined,
});

/**
 * A LangGraph interrupt (a pause) — by its name, so across module copies too. Safe on anything a
 * run may throw: `isGraphInterrupt(null)` reads `null.name` and throws.
 */
const isPause = (error: unknown): boolean =>
  typeof error === "object" && error !== null && isGraphInterrupt(error);

/**
 * What a run that threw gives besides a pause: a hand-over rises as it is — a lost lease or a fenced
 * write (#471) stops the loop, nothing goes back to the model —, any other failure is an error result.
 */
function failedRun(error: unknown, signal: AbortSignal | undefined): ToolOutput<never> {
  if (isToolRefusal(error)) return refusedOf(error);
  // a dry run (#1620) that cannot answer or refuses ends the run: nothing goes back to the model
  if (error instanceof SimulationError) throw error;
  // a hold (#1763): the execution is held, the model never reads it as a tool error to work around
  if (holdErrorOf(error) !== undefined) throw error;
  const handedOver = handedOverOf(error, signal);
  if (handedOver !== undefined) throw recordedHandOver(handedOver, HandOverSite.Tool);
  const message = errorMessage(error);
  return failure(
    error instanceof ToolTimeoutError ? `${message}: ${MAY_HAVE_RUN}` : message,
    error,
  );
}

/** A refusal as the tool's outcome (#1527): its reason, and its guide when it has one. */
const refusedOf = (refusal: ToolRefusal): ToolOutput<never> =>
  refusal.guide === undefined
    ? { kind: "refused", reason: refusal.reason }
    : { kind: "refused", reason: refusal.reason, guide: refusal.guide };

/** The output against its schema; none when it throws while it is read (a getter): the tool has run, so that is no failure of its run. */
function readOutput<TOutput>(schema: z.ZodType<TOutput>, value: unknown) {
  try {
    return schema.safeParse(value);
  } catch {
    return undefined;
  }
}

/**
 * What a run produced, as the tool's outcome: a refusal as it is, an output validated against the
 * output schema with its guide (`withToolGuide`) taken off it first — the value is the pure DTO.
 */
function producedOutput<TOutput>(
  produced: unknown,
  schema: z.ZodType<TOutput>,
): ToolOutput<TOutput> {
  if (isToolRefusal(produced)) return refusedOf(produced);
  const { value, guide } = takenGuideOf(produced);
  const output = readOutput(schema, value);
  if (output === undefined)
    return failure(
      "invalid output: it cannot be read",
      new InvalidToolOutputError({ issues: [{ path: [], code: "unreadable" }] }),
    );
  if (!output.success)
    return failure(
      `invalid output: ${describeIssues(output.error)}`,
      new InvalidToolOutputError(output.error),
    );
  return guide === undefined
    ? { kind: "ok", value: output.data }
    : { kind: "ok", value: output.data, guide };
}

/** A definition's `preferInstead` and `parameterPrompts` (#1527), only those it declares. */
const promptPartsOf = (
  definition: Pick<ToolDefinition<string, unknown, unknown>, "preferInstead" | "parameterPrompts">,
): Pick<Tool, "preferInstead" | "parameterPrompts"> => ({
  ...(definition.preferInstead === undefined || definition.preferInstead.length === 0
    ? {}
    : { preferInstead: definition.preferInstead }),
  ...(definition.parameterPrompts === undefined ||
  Object.keys(definition.parameterPrompts).length === 0
    ? {}
    : { parameterPrompts: definition.parameterPrompts }),
});

/** Declares a tool once: zod input/output, typed `run`, failures turned into error results. */
export function defineTool<TName extends string, TInput, TOutput>(
  definition: ToolDefinition<TName, TInput, TOutput>,
): Tool<TName, TInput, TOutput> {
  if (!TOOL_NAME.test(definition.name)) {
    throw new ConfigError.Component({
      message: `Tool name "${definition.name}" must match ${String(TOOL_NAME)}`,
    });
  }
  const timeout = checkedTimer(
    `tool ${definition.name}: timeout`,
    definition.timeout ?? DEFAULT_TOOL_TIMEOUT,
    MAX_TIMEOUT,
  );
  const invoke = async (
    raw: unknown,
    ctx: ToolInvocationContext = standaloneCall(),
  ): Promise<ToolOutput<TOutput>> => {
    const input = definition.input.safeParse(raw);
    if (!input.success) return failure(`invalid input: ${describeIssues(input.error)}`);
    let produced: unknown;
    try {
      produced = await runWithTimeout(
        (signal) => definition.run(input.data, { ...ctx, signal }),
        ctx.signal,
        { timeout, clock: ctx.clock },
      );
    } catch (error) {
      if (isPause(error)) throw error;
      return failedRun(error, ctx.signal);
    }
    return producedOutput(produced, definition.output);
  };
  return {
    name: definition.name,
    description: definition.description,
    ...(definition.approval === undefined ? {} : { approval: definition.approval }),
    timeout,
    ...(definition.maxResultSize === undefined ? {} : { maxResultSize: definition.maxResultSize }),
    ...promptPartsOf(definition),
    input: definition.input,
    output: definition.output,
    invoke,
  };
}
