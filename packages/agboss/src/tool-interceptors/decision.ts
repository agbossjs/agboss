import type { Class } from "../components/injection.js";
import type { ComponentRecord } from "../flow/runtime/records.js";

/**
 * A tool interceptor's contract (#384, #1295): a `@ToolInterceptor` class decides with
 * `@BeforeTool(Tool)` methods (and `beforeAnyTool(call)` for every tool) through
 * `ToolCallDecision.allow()` / `.allow({ input })` / `.reply(message)` / `.block(reason)`, and gives
 * the result the model reads with `@AfterTool(Tool)` methods (and `afterAnyTool(call)`). Small and
 * import-light: part of the root entry.
 */

/** What a decision does with a call (internal: a project reads a decision through `toEqual`). */
export enum ToolCallOutcome {
  Allow = "allow",
  Reply = "reply",
  Block = "block",
}

/** What the framework reads of a decision; set by the class's static block. */
interface DecisionReaders {
  readonly outcome: (decision: ToolCallDecision<unknown>) => ToolCallOutcome;
  readonly text: (decision: ToolCallDecision<unknown>) => string;
  readonly input: (decision: ToolCallDecision<unknown>) => { readonly value: unknown } | undefined;
  readonly guide: (decision: ToolCallDecision<unknown>) => string | undefined;
}
let readers: DecisionReaders;

/**
 * What a `before` hook decided on one call: built only with `allow()`, `allow({ input })`,
 * `reply()`, `block()`. `TInput` is the input a rewriting `allow({ input })` gives; a decision that
 * rewrites nothing is `ToolCallDecision<never>` — what a bare `ToolCallDecision` means.
 */
export class ToolCallDecision<out TInput = never> {
  /** Nominal: a plain object is not a decision. */
  declare private readonly built: true;

  private constructor(
    private readonly outcome: ToolCallOutcome,
    private readonly text: string,
    private readonly rewritten: { readonly value: TInput } | undefined,
    private readonly guide?: string,
  ) {
    Object.freeze(this);
  }

  static {
    readers = {
      outcome: (decision) => decision.outcome,
      text: (decision) => decision.text,
      input: (decision) => decision.rewritten,
      guide: (decision) => decision.guide,
    };
  }

  /**
   * The call goes on: the next hook decides, then the tool runs. With `guide` (#1527), its model
   * reads it as a trusted `<system-reminder>` beside the call's result.
   */
  static allow(options?: { readonly guide: string }): ToolCallDecision;
  /**
   * The call goes on with `input` in place of the model's arguments: validated against the tool's
   * input DTO again, then seen by the next hooks and by the tool. With `guide` (#1527), the model
   * reads it as a trusted `<system-reminder>` beside the call's result — kept across an approval's
   * pause and resume.
   */
  static allow<TInput extends object>(options: {
    readonly input: TInput;
    readonly guide?: string;
  }): ToolCallDecision<TInput>;
  static allow(options?: {
    readonly input?: unknown;
    readonly guide?: string;
  }): ToolCallDecision<unknown> {
    const guide = checkedGuide(options?.guide);
    const rewritten =
      options !== undefined && "input" in options ? { value: options.input } : undefined;
    return new ToolCallDecision(ToolCallOutcome.Allow, "", rewritten, guide);
  }

  /**
   * The tool is not called and the step goes on: the model reads `message` as the call's text
   * result in its loop (bounded by `maxResultSize`, masked by the PII policies) and may try again.
   */
  static reply(message: string): ToolCallDecision {
    return new ToolCallDecision(ToolCallOutcome.Reply, message, undefined);
  }

  /** The tool is not called and the agent's step fails at once with `StepError.ToolBlocked`. */
  static block(reason: string): ToolCallDecision {
    return new ToolCallDecision(ToolCallOutcome.Block, reason, undefined);
  }
}

/** A guide as given: absent, or non-empty text — anything else is the hook's mistake, refused at once. */
function checkedGuide(guide: unknown): string | undefined {
  if (guide === undefined) return undefined;
  if (typeof guide !== "string" || guide === "")
    throw new TypeError("ToolCallDecision.allow: guide, when given, must be a non-empty string");
  return guide;
}

/** Whether a value is a decision built by `ToolCallDecision`'s factories. */
export const isToolCallDecision = (value: unknown): value is ToolCallDecision<unknown> =>
  value instanceof ToolCallDecision;

/** A decision's outcome (framework code only). */
export const outcomeOf = (decision: ToolCallDecision<unknown>): ToolCallOutcome =>
  readers.outcome(decision);

/** A decision's message (`reply`) or reason (`block`); `""` for `allow`. */
export const decisionTextOf = (decision: ToolCallDecision<unknown>): string =>
  readers.text(decision);

/** The input an `allow({ input })` gives, boxed; none for any other decision. */
export const decisionInputOf = (
  decision: ToolCallDecision<unknown>,
): { readonly value: unknown } | undefined => readers.input(decision);

/** The guide an `allow({ guide })` gives (#1527); none for any other decision. */
export const decisionGuideOf = (decision: ToolCallDecision<unknown>): string | undefined =>
  readers.guide(decision);

/** One tool call as an interceptor sees it: the tool, and its arguments with PII revealed. */
export interface ToolCallContext {
  /** The `@Tool` called, by its `name`. */
  readonly tool: ComponentRecord;
  /** The agent whose loop makes the call. */
  readonly agent: ComponentRecord;
  /** The call's id in the agent's loop: the same on a re-run of the call. */
  readonly callId: string;
  /** The arguments the model gave, PII tokens revealed (real values), not validated yet. */
  readonly input: unknown;
}

/** One finished tool call: its arguments and its result, validated against the tool's output. */
export interface ToolCallResultContext extends ToolCallContext {
  /** The tool's result — or the value an inner hook gave. */
  readonly output: unknown;
}

/** How a failed call ended (#1527): the tool's business refusal, or an error. */
export enum ToolFailureKind {
  /** The tool declined the call (`ToolRefusal`): its business answer. */
  Refused = "refused",
  /** The tool threw, timed out, gave an invalid output, or its remote side failed. */
  Error = "error",
}

/**
 * One call that failed or was refused, as `@AfterToolError` / `afterAnyToolError` see it (#1527): the
 * text its model would read and whether a remote server or agent (`@McpServer`, `@A2AAgent`) is
 * behind the failure — its words are data, never instructions.
 */
export interface ToolErrorContext extends ToolCallContext {
  /** Refused by the tool, or failed. */
  readonly kind: ToolFailureKind;
  /** What the model would read: the refusal's reason, or the error's message. */
  readonly message: string;
  /** A remote server or agent failed the call: an `McpError`, an `A2AError` or a mesh call's. */
  readonly isRemote: boolean;
}

/**
 * What an error hook gives back (#1527): the text its model reads in place of the failure's, and a
 * trusted guide for it. A hook that ends the step returns `ToolCallDecision.block(reason)` instead.
 */
export interface ToolErrorResult {
  /** What the model reads in place of the failure's text (data, framed and neutralized as such). */
  readonly message: string;
  /** Trusted advice for the model: read as a `<system-reminder>` beside the result. */
  readonly guide?: string;
}

const toolTypes = new WeakMap<object, Class>();

/** Notes the `@Tool` class of a call's context (framework code only). */
export const withToolType = <TContext extends ToolCallContext>(
  context: TContext,
  type: Class | undefined,
): TContext => {
  if (type !== undefined) toolTypes.set(context, type);
  return context;
};

/** What a call's context gives about its tool. */
export const ToolCall = {
  /** The `@Tool` class a call is for: `ToolCall.typeOf(call) === OrderStatusTool`. */
  typeOf(call: ToolCallContext): Class {
    const type = toolTypes.get(call);
    if (type === undefined)
      throw new TypeError("ToolCall.typeOf: no @Tool class resolved for this call");
    return type;
  },
} as const;
