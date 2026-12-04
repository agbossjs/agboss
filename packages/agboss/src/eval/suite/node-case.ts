import type { Class } from "../../components/injection.js";
import type { RagRetrieval } from "../../rag/types.js";

/**
 * What an `@EvalSuite({ target })` case adds (#862): a node — one `@Agent` or `@Router` — runs on
 * its own, with no workflow around it, so what its boundaries answer is the case's `given`, and what
 * it expects is its `expected` beside the `tools` every case has.
 */

/**
 * How an isolated node run meets what lies outside the process (#862): never silently real.
 * `Mock` — every boundary the node calls answers from the case's `given` (one that nothing
 * answers for fails the run, `test.script-exhausted`); `Cassette` — answers from the tool cassette
 * the suite names (`toolCassette`); `Sandbox` — the node's tools run for real over the `sandbox`
 * services the suite lists in place of the real ones; `Live` — the real tools run, and only tools
 * whose `effect` is `"read-only"` may be repeated (`runs` above 1 or variants, `[eval.live-repeats-effect]`).
 */
export enum ToolEvalMode {
  Cassette = "cassette",
  Mock = "mock",
  Sandbox = "sandbox",
  Live = "live",
}

/** A `@Tool`'s answers, in call order. */
export interface GivenTool {
  readonly tool: Class;
  readonly returns: readonly unknown[];
}

/** One tool of an `@McpServer` and its answers, in call order. */
export interface GivenMcp {
  readonly server: Class;
  readonly tool: string;
  readonly returns: readonly unknown[];
}

/** A `@Rag`'s retrievals, one per `retrieve`, in call order. */
export interface GivenRag {
  readonly rag: Class;
  readonly returns: readonly RagRetrieval[];
}

/** An `@A2AAgent`'s results, one per call, in call order. */
export interface GivenA2A {
  readonly agent: Class;
  readonly returns: readonly unknown[];
}

/**
 * The world a node case runs in (#862): what its boundaries answer, and the time on the node's
 * clock. A key the node never calls is a failed run (an answer no call took), never ignored.
 */
export interface EvalGiven {
  readonly tools?: readonly GivenTool[];
  readonly mcp?: readonly GivenMcp[];
  readonly rag?: readonly GivenRag[];
  readonly a2a?: readonly GivenA2A[];
  /** The node's clock starts at this instant (an ISO 8601 text or a `Date`); default: the virtual clock's own. */
  readonly now?: Date | string;
  /**
   * The initial world of a `ToolEvalMode.Sandbox` run (#862, decision 88): plain serializable data —
   * `{ orders: [{ id: "ORD-8841", status: "paid" }] }` — that the suite's `beforeAttempt` receives as
   * `attempt.seed` to fill the sandbox services or database with. It is part of the case's surface hash
   * and fits YAML / JSONL (`casesFrom`). Only a Sandbox suite takes it (`[eval.tool-eval-mode-options]`);
   * ids a run makes derive from `(case, attempt)`, with no seed of their own.
   */
  readonly seed?: Readonly<Record<string, unknown>>;
}

/** What a node case expects of its node (`expected` of #1453 decision 52, as far as a node has them). */
export interface EvalNodeExpected {
  /** A router: the component it must choose. */
  readonly route?: Class;
  /** An agent: key fields its answer must have (partial, every field given must equal). */
  readonly output?: Readonly<Record<string, unknown>>;
}
