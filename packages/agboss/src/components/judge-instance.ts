import type { Milliseconds } from "../units/index.js";
import type { JudgeOutputShape, RunnableJudge } from "./judge-decorators.js";

/**
 * A judge as an agent's loop runs it (internal): its instance, created by the container, and what
 * it judges (`@Judge({ output })`) — the shape of the input it is given (#262 S125).
 */
export interface JudgeInstance {
  readonly handler: RunnableJudge;
  readonly output: JudgeOutputShape;
  /** Whether it has its own model (`JudgeChatModel` or `JudgeDecisionModel` in its `deps`): a code judge has none (`$0`). */
  readonly hasModel: boolean;
  /** How many calls of its own model one `judge()` may make (#1462); a code judge with no model has none. */
  readonly maxModelCalls?: number;
  /** A code judge's own `timeout`, over the cascade's (#1462). */
  readonly timeout?: Milliseconds;
  /** A declarative judge's criterion (#1290): read at assembly; its model decides it. */
  readonly declared?: { readonly prompt: string; readonly threshold?: number };
}
