import { present } from "../analysis/present.js";
import { featuresDefinedIn } from "../analysis/feature-literals.js";
import type { CheckProblem } from "./check-problems.js";
import type { ComponentSource } from "./component-source.js";

/**
 * `agboss check` and decision feature sets (#1703): `[feature-set.not-literal]` — a `defineFeatures` call of a
 * file the application reaches whose arguments are not literal data (an environment read, IO, a computed
 * text). A set's versions, and the source digest of the components that ask it, hold only for literal data.
 */
export function featureProblems(source: ComponentSource | undefined): CheckProblem[] {
  if (source === undefined) return [];
  const { project, reached, shown } = source;
  return project.files
    .filter((file) => reached.has(file))
    .flatMap((file) =>
      featuresDefinedIn(present(project.sourceFile(file))).flatMap((defined) =>
        defined.problems.map((problem) => ({
          file: shown(file),
          line: problem.line,
          code: "feature-set.not-literal",
          message: `${problem.message} — a defineFeatures call is literal data only (no environment, IO or computed text at import)`,
        })),
      ),
    );
}
