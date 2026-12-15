import { effectFindingsOf } from "../analysis/effects.js";
import type { CheckProblem } from "./check-problems.js";
import type { ComponentSource } from "./component-source.js";

/**
 * `agboss check` and effects, the half that reads source (#1459, a rule of the language layer,
 * #1464): a service that holds a client says what it does (`[effect.service-undeclared]`), a tool,
 * an action or a read-only kind does no I/O of its own (`[effect.ambient-io]`,
 * `[effect.read-only-kind]`), and an idempotent one writes only inside the `Idempotency` callback of
 * the write's kind (`[effect.unprotected-write]`). The source of every component the application
 * reaches is read with the source analysis of #997, so moving a `fetch` into a helper module hides
 * nothing. The rules that read the loaded declarations (`[effect.undeclared]`,
 * `[effect.read-only-reaches-write]`, …) run in the assembly.
 */

/** The effect findings of the application's components; none when it reaches no component source. */
export function effectProblems(source: ComponentSource | undefined): CheckProblem[] {
  if (source === undefined) return [];
  const { project, reached, shown } = source;
  const components = source.components.filter((one) => reached.has(one.file));
  return effectFindingsOf(project, components).map((found) => ({
    file: shown(found.file),
    line: found.line,
    code: found.code,
    message: found.message,
  }));
}
