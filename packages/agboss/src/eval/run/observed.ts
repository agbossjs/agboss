import type { ExecutionOutput } from "../../app/types.js";
import type { EvalObserved } from "../suite/variant-relation.js";
import { ranToolNames } from "./trajectory.js";

/**
 * What a workflow run shows of itself (#862): how its last turn ended, the nodes it went through,
 * the finish it reached and the tools it ran. Non-gating — a variant's relation reads it, an
 * expectation does not.
 */
export function observedOf(last: ExecutionOutput): EvalObserved {
  return {
    status: last.status,
    ...(last.finish === undefined ? {} : { finish: last.finish.name }),
    route: last.record?.path ?? [],
    ...(last.finish === undefined ? {} : { decision: `finish:${last.finish.name}` }),
    tools: ranToolNames(last.toolCalls),
  };
}
