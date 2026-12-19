import { undeclaredFeaturesIn } from "../analysis/feature-declarations.js";
import type { CheckProblem } from "./check-problems.js";
import type { ComponentSource } from "./component-source.js";

/**
 * `agboss check` and the sets a workflow asks (#1703): `[feature-set.not-declared]` where the source shows a
 * `decide({ features })` over a set that the workflow reaching it does not list in `@Workflow({ features })`. The
 * run refuses it anyway; this says it before.
 */
export function featureDeclarationProblems(source: ComponentSource | undefined): CheckProblem[] {
  if (source === undefined) return [];
  return undeclaredFeaturesIn(source.project, source.reached).map((found) => ({
    file: source.shown(found.file),
    line: found.line,
    code: "feature-set.not-declared",
    message: `${found.workflow} does not declare the feature set ${found.set} that this decide asks — list it in @Workflow({ features }) (every workflow, a child too, declares its own)`,
  }));
}
