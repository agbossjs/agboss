import { importsOf } from "../analysis/module-graph.js";
import type { SourceProject } from "../analysis/source-project.js";
import { closestName } from "../cli/did-you-mean.js";
import { CliError } from "../cli/errors.js";
import type { ComponentTarget } from "./component-targets.js";

/**
 * The targets belonging to one `@Workflow` (#1625): resolved from the source by walking non-type imports from the
 * workflow's file without crossing into another `@Workflow` file, so `--workflow` disambiguates components that
 * share a name across workflows before `singleTarget` runs.
 */
export function targetsInWorkflow(
  project: SourceProject,
  all: readonly ComponentTarget[],
  workflowName: string,
  code: string,
): readonly ComponentTarget[] {
  const workflows = all.filter((one) => one.decorator === "Workflow");
  const workflow = workflows.find(
    (one) => one.name === workflowName || one.className === workflowName,
  );
  if (workflow === undefined) {
    const closest = closestName(
      workflowName,
      workflows.flatMap((one) => [one.name, one.className]),
    );
    throw new CliError("usage", code, `no workflow of the project is named ${workflowName}`, {
      ...(closest === undefined
        ? {}
        : { hint: `Did you mean "${closest}"?`, details: { closest } }),
    });
  }
  const otherWorkflowFiles = new Set(
    workflows.filter((one) => one.file !== workflow.file).map((one) => one.file),
  );
  const visited = new Set([workflow.file]);
  const queue = [workflow.file];
  for (const current of queue) {
    for (const edge of importsOf(project, current)) {
      if (edge.target.kind !== "project" || edge.form === "type") continue;
      const next = edge.target.path;
      if (visited.has(next) || otherWorkflowFiles.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return all.filter((one) => visited.has(one.file));
}
