import { rawConsoleFindingsOf, rawConsoleMessageOf } from "../analysis/console-check.js";
import type { CheckProblem } from "./check-problems.js";
import type { ComponentSource } from "./component-source.js";

/**
 * `agboss check` and the global `console` (#1610): the warnings `[log.raw-console]` of the
 * application's components, from the source every check of the language reads (#1651). A warning
 * (exit 0); `agboss gate` with `language: { warnings: error }` makes it a failure.
 */

/** The raw console warnings of the components the application reaches; none when it reaches no component source. */
export function rawConsoleWarnings(source: ComponentSource | undefined): CheckProblem[] {
  if (source === undefined) return [];
  const { project, reached, shown } = source;
  return source.components
    .filter((one) => reached.has(one.file))
    .flatMap((component) => rawConsoleFindingsOf(project, component))
    .map((found) => ({
      file: shown(found.file),
      line: found.line,
      code: "log.raw-console",
      message: rawConsoleMessageOf(found),
    }));
}
