import type { ExecutionContextValues } from "../flow/context/context-values.js";
import { modelReadingMaskOf, type ModelReadingMask } from "./model-boundary.js";
import type { PiiRuntime } from "./runtime.js";
import type { PiiTokenMap } from "./tokens.js";
import type { KeySearch } from "./object-keys.js";
import { PiiPolicySet, type MaskedSearch } from "./policy-set.js";
import { PiiError } from "../core/error-families/guardrail-errors.js";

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

/**
 * The reading of an action of the workflow `pii` belongs to; none without its PII runtime or policies.
 * A run whose context values are not known (a child's undo with no state of it at hand) reads nothing
 * when the contexts declare a `sensitive` field: every model call of it refuses, never reads without them.
 */
export function actionReadingOf(
  pii:
    Pick<PiiRuntime, "workflowPolicies" | "contextValuesOf" | "hasSensitiveContexts"> | undefined,
  run: ActionRun,
): ModelReadingMask | undefined {
  if (pii === undefined) return undefined;
  if (run.contexts === undefined && pii.hasSensitiveContexts === true)
    return modelReadingMaskOf(new UnknownRunPolicies(pii.workflowPolicies));
  const values = run.contexts === undefined ? [] : pii.contextValuesOf(run.contexts);
  const set = pii.workflowPolicies.withValues(values).withFieldKey(run.piiKey);
  return modelReadingMaskOf(set, run.piiTokens);
}

/** The policies of a run whose sensitive context values are unknown: every text refused (fail closed). */
class UnknownRunPolicies extends PiiPolicySet {
  constructor(base: PiiPolicySet) {
    super(base.policies, base.fieldKey);
  }

  override get isEmpty(): boolean {
    return false;
  }

  override mask(): Promise<MaskedSearch> {
    return Promise.reject(unknownValues());
  }

  override findInKey(): Promise<KeySearch> {
    return Promise.reject(unknownValues());
  }
}

/** The refusal of a call whose run's sensitive context values are unknown. */
const unknownValues = (): PiiError.Refused =>
  new PiiError.Refused({
    piiKind: "sensitive-context",
    refusal:
      "the run's sensitive context values are not known here: the call would read without them, so it is refused",
    usage: [],
  });
