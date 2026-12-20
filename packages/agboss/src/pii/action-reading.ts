import type { ExecutionContextValues } from "../flow/context/context-values.js";
import { modelReadingMaskOf, type ModelReadingMask } from "./model-boundary.js";
import type { PiiRuntime } from "./runtime.js";
import type { PiiTokenMap } from "./tokens.js";

/**
 * #1713 — what an `@Action` (or a service it calls) reads through when it asks a `DecisionModel` or
 * embeds with `Embeddings`: its workflow's policies with the application's (`workflowPolicies`, an
 * agent's own policies left out: an action belongs to no agent), the run's sensitive context values
 * and its key. An undo the recovery sweep finishes is read the same way, from the tree's checkpoint.
 */

/** What of the run an action's reading knows: its contexts, its key and the tokens it holds. */
export interface ActionRun {
  readonly contexts?: ExecutionContextValues | undefined;
  readonly piiKey?: string | null | undefined;
  readonly piiTokens?: PiiTokenMap | undefined;
}

/** The reading of an action of the workflow `pii` belongs to; none without its PII runtime or policies. */
export function actionReadingOf(
  pii: PiiRuntime | undefined,
  run: ActionRun,
): ModelReadingMask | undefined {
  if (pii === undefined) return undefined;
  const values = run.contexts === undefined ? [] : pii.contextValuesOf(run.contexts);
  const set = pii.workflowPolicies.withValues(values).withFieldKey(run.piiKey);
  return modelReadingMaskOf(set, run.piiTokens);
}
