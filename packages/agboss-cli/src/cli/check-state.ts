import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { CommandContext } from "./context.js";
import { componentsOf, isFramework } from "../analysis/components.js";
import { reachableFiles } from "../analysis/module-graph.js";
import { openSourceProject, reachedSpecifiers } from "../analysis/source-project.js";
import {
  allowsInProcessState,
  stateOf,
  type StateFinding,
  type StateKind,
} from "../analysis/state.js";
import type { CheckProblem } from "./check-problems.js";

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

/** The folder of the nearest `package.json` above the file; undefined when there is none. */
function projectRootOf(file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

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

/** The state the application's components keep. */
export function stateProblems({
  context,
  applicationFile,
}: {
  readonly context: CommandContext;
  readonly applicationFile: string;
}): Promise<CheckProblem[]> {
  const root = projectRootOf(applicationFile);
  if (root === undefined) return Promise.resolve([]);
  const start = relative(root, applicationFile).split("\\").join("/");
  // a component's decorator is imported from the framework: when no source the application reaches
  // imports it there is no component, and no program is opened — the framework's own fixtures reach
  // its every source, ~1,400 files a program would parse, bind and check on every `agboss check`
  if (![...reachedSpecifiers({ root, files: [start] })].some(isFramework))
    return Promise.resolve([]);
  const project = openSourceProject({ root, files: [start] });
  const reached = new Set(reachableFiles(project, start));
  const all = componentsOf(project);
  const classes = new Set(all.map((one) => one.declaration));
  const shown = (file: string): string => relative(context.io.cwd, resolve(root, file));
  return Promise.resolve(
    all
      .filter((component) => reached.has(component.file) && !allowsInProcessState(component))
      .flatMap((component) =>
        stateOf(project, component, (statement) => classes.has(statement as never)),
      )
      .map((found) => problemOf(shown, found)),
  );
}
