import {
  allowsInProcessState,
  stateOf,
  type StateFinding,
  type StateKind,
} from "../analysis/state.js";
import type { CheckProblem } from "./check-problems.js";
import type { ComponentSource } from "./component-source.js";

/**
 * `agboss check` and statelessness (#1460, a rule of the language layer, #1464): another instance
 * may continue an execution after a pause or a takeover, so a component keeps no state — and the
 * guarantees of resumability and recovery assume it. The source of every component the application
 * reaches is read (the source analysis of #997, so state moved into a helper module is still seen)
 * and each instance field, mutable static field or module-level binding a component writes is a
 * problem naming it. A component marked `@AllowInProcessState({ reason })` is the one exception: its allowance
 * stands for the problems (`describe` prints it). The ESLint rule `agboss/no-component-state` stays for the editor.
 */

/** The code of each kind of state. */
const CODES: Readonly<Record<StateKind, string>> = {
  "instance-field": "state.instance-field",
  "static-field": "state.static-field",
  "module-binding": "state.module-binding",
};

const WHAT: Readonly<Record<StateKind, string>> = {
  "instance-field": "the field `this.{name}`",
  "static-field": "the static field `{name}`",
  "module-binding": "the module-level `{name}`",
};

const WHY =
  "another instance — or this one after a restart — would not have it: keep data that outlive a step in the graph state, and caches or deduplication in a service over external storage";

function problemOf(shown: (file: string) => string, found: StateFinding): CheckProblem {
  const writer = found.writer === undefined ? "" : `, written by \`${found.writer}\``;
  const what = WHAT[found.kind].replace("{name}", found.name);
  return {
    file: shown(found.file),
    line: found.line,
    code: CODES[found.kind],
    message: `${found.component.className} keeps state in ${what}${writer}: ${WHY}`,
  };
}

/** The state the application's components keep; none when it reaches no component source. */
export function stateProblems(source: ComponentSource | undefined): CheckProblem[] {
  if (source === undefined) return [];
  const { project, reached, components, shown } = source;
  const classes = new Set(components.map((one) => one.declaration));
  return components
    .filter((component) => reached.has(component.file) && !allowsInProcessState(component))
    .flatMap((component) =>
      stateOf(project, component, (statement) => classes.has(statement as never)),
    )
    .map((found) => problemOf(shown, found));
}
