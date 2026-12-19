import { DecisionError } from "../../core/error-families/decision-errors.js";
import type { ModelGateway } from "../gateway.js";
import type { FeatureSet } from "./feature-set.js";

/**
 * A workflow's gateway that refuses a decision over a feature set the workflow did not declare (#1703): every
 * workflow, a child too, lists its own sets in `@Workflow({ features })` — a parent's list is not inherited. A set
 * picked from a declared one is declared. Ad hoc `questions` are not affected. The run would not be reproducible
 * (the set's version is not in its prompt version) otherwise, so the call fails before any request.
 */
export function declaredFeaturesGateway(
  gateway: ModelGateway,
  declared: readonly FeatureSet[] | undefined,
): ModelGateway {
  const { decide } = gateway;
  if (decide === undefined) return gateway;
  const known = new Set((declared ?? []).map((set) => set.hash));
  return {
    ...gateway,
    decide: (spec) => {
      const { featureSet } = spec.request;
      if (featureSet !== undefined && !known.has(featureSet.origin)) {
        return Promise.reject(
          new DecisionError.InvalidRequest({
            message: `[feature-set.not-declared] ${spec.caller} asked the feature set ${featureSet.name ?? featureSet.origin.slice(0, 12)}, which its workflow does not declare — list it in @Workflow({ features }) (every workflow, a child too, declares its own)`,
          }),
        );
      }
      return decide(spec);
    },
  };
}
