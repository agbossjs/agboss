import type { EvalRunReport } from "@agboss/core/eval";
import { modelFamilyOf } from "@agboss/core/internal";

/**
 * `[judge.same-model-family]` per profile (#1476, #1031): a profile may give an agent or a judge another model, so the rule
 * is read against what each profile's run ran on — the models and judges its artifact records, the profile applied — and
 * never against the source alone. A model id with no known vendor has no family and is never compared.
 */
export function familyWarningsOf(profile: string, report: EvalRunReport): readonly string[] {
  const warnings = (report.judges ?? []).flatMap((judge) =>
    (report.models ?? []).flatMap((agent) => {
      const family = modelFamilyOf(judge.model);
      return family !== undefined && family === modelFamilyOf(agent.model)
        ? [
            `[judge.same-model-family] profile ${profile}, ${report.suite}: judge ${judge.component} (${judge.model}) is of the family ${family} of ${agent.component} (${agent.model}) — a judge grades its own family's answers too kindly`,
          ]
        : [];
    }),
  );
  return [...new Set(warnings)];
}
