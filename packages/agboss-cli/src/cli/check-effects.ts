import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { CommandContext } from "./context.js";
import { componentsOf } from "../analysis/components.js";
import { effectFindingsOf } from "../analysis/effects.js";
import { reachableFiles } from "../analysis/module-graph.js";
import { openSourceProject } from "../analysis/source-project.js";
import type { CheckProblem } from "./check-problems.js";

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

/** The folder of the nearest `package.json` above the file; undefined when there is none. */
function projectRootOf(file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** The effect findings of the application's components. */
export function effectProblems({
  context,
  applicationFile,
}: {
  readonly context: CommandContext;
  readonly applicationFile: string;
}): Promise<CheckProblem[]> {
  const root = projectRootOf(applicationFile);
  if (root === undefined) return Promise.resolve([]);
  const start = relative(root, applicationFile).split("\\").join("/");
  const project = openSourceProject({ root, files: [start] });
  const reached = new Set(reachableFiles(project, start));
  const components = componentsOf(project).filter((one) => reached.has(one.file));
  const shown = (file: string): string => relative(context.io.cwd, resolve(root, file));
  return Promise.resolve(
    effectFindingsOf(project, components).map((found) => ({
      file: shown(found.file),
      line: found.line,
      code: found.code,
      message: found.message,
    })),
  );
}
