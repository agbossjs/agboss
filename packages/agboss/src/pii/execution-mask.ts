import type { PiiPolicySet } from "./policy-set.js";
import type { PiiRuntime, PiiRuntimeParts } from "./runtime.js";
import { observabilityMaskOf, type ObservabilityMask } from "./observability-mask.js";
import { contextPiiOf, type ContextPii } from "./sensitive-values.js";

/** A workflow's observability mask, and the same for one execution: with the values its contexts hold under `sensitive` fields. */
export function observabilityMasksOf(
  observed: PiiPolicySet,
  { contexts, clock, summaryKey, onMaskFailed, shapes }: PiiRuntimeParts,
): Pick<PiiRuntime, "observability" | "observabilityOf"> & ContextPii {
  const own = contextPiiOf(contexts);
  const maskOf = (set: PiiPolicySet): ObservabilityMask =>
    observabilityMaskOf(set, contexts, clock, summaryKey, onMaskFailed, shapes);
  const observability = maskOf(observed);
  return {
    ...own,
    observability,
    observabilityOf: (values) => {
      const sensitive = own.contextValuesOf(values);
      return sensitive.length === 0 ? observability : maskOf(observed.withValues(sensitive));
    },
  };
}
