import type { z } from "zod";
import type { DtoClass } from "../dto/types.js";
import type { Clock } from "../infrastructure/clock.js";
import type { Bytes, Milliseconds } from "../units/index.js";

/**
 * What the framework hands its own tool wrapper per call (internal, #280): the call's signal (the
 * execution's, the tool's timeout) and where a paid built-in tool (a knowledge-base search) reports
 * its cost. A project's tool gets nothing besides its input — the execution comes through
 * `deps: [ExecutionContext]`.
 */
export interface ToolInvocationContext {
  readonly signal: AbortSignal;
  /** The application's clock: the tool's `timeout` runs on it (default: the system's, #262). */
  readonly clock?: Clock;
  /** What the call's result may be at most (#336): the tool's own `maxResultSize`, else its workflow's; a dry run bounds a synthesized answer by it (#1708). */
  readonly maxResultSize?: Bytes;
  /** USD of this call; it counts against the budgets as the tool's spend. */
  readonly reportCost: (usd: number) => void;
}

/**
 * Tool failures are values, not exceptions: the model sees them and can recover. A tool's business
 * refusal (#1527, `ToolRefusal`) is its own outcome, never an error; `guide` is trusted advice the
 * tool's developer wrote for the agent's model (a `<system-reminder>`), never part of the value.
 */
export type ToolOutput<TOutput> =
  | { readonly kind: "ok"; readonly value: TOutput; readonly guide?: string }
  | { readonly kind: "refused"; readonly reason: string; readonly guide?: string }
  | {
      readonly kind: "error";
      readonly message: string;
      /** What the tool threw (a timeout: `ToolTimeoutError`), or that its output does not fit its DTO; absent for a failed input check. */
      readonly cause?: unknown;
    };

/**
 * What makes a tool a question role an agent asks (#712): its call pauses on the role's channel and
 * its result is the role's answer — it runs nothing of its own.
 */
export interface QuestionToolFacts {
  /** The role's `ask`: what the call's arguments are. */
  readonly ask: DtoClass;
  /** The role's `answer`: what the call's result is, validated as it. */
  readonly answer: DtoClass;
  /** How many times one visit of the agent may ask it; none → no bound of its own. */
  readonly maxVisits?: number;
}

/** A `preferInstead` link as its model reads it (#1527): the sibling tool's name and when to prefer it. */
export interface ToolPromptLink {
  readonly tool: string;
  readonly when: string;
}

/** One shape for every tool — own functions and MCP facades alike. */
export interface Tool<TName extends string = string, TInput = unknown, TOutput = unknown> {
  readonly name: TName;
  readonly description: string;
  /** The name of the `@ToolApproval` the tool's calls wait for (#1307); none: they run without a pause. */
  readonly approval?: string;
  /** How long one call may run. */
  readonly timeout: Milliseconds;
  /** The tool's own bound on its rendered result (#336); none → its workflow's `defaults.tools`. */
  readonly maxResultSize?: Bytes;
  readonly input: z.ZodType<TInput>;
  readonly output: z.ZodType<TOutput>;
  readonly invoke: (raw: unknown, ctx?: ToolInvocationContext) => Promise<ToolOutput<TOutput>>;
  /** Set when the tool is a question role (#712): the call is asked, never run. */
  readonly question?: QuestionToolFacts;
  /** Its sibling tools to prefer, each with when (#1527): lines after its description. */
  readonly preferInstead?: readonly ToolPromptLink[];
  /** Its own words per top-level input field (#1527): after that parameter's description. */
  readonly parameterPrompts?: Readonly<Record<string, string>>;
  /** Who reported costs are billed to (default `tool:<name>`), e.g. `rag:<name>` → category retrieval. */
  readonly costCaller?: string;
}

export type AnyTool = Tool;
