import { endpointFiles } from "./flow-files.js";
import { fullNameOf } from "./names.js";
import { render, vars } from "./plan.js";
import type { WorkflowPlacement } from "./workflow-files.js";
import { importPath } from "./workflow-graph.js";
import type { FileToWrite } from "./write.js";

/**
 * The files of `agboss generate workflow <name> --template reflection` (#1664): a start, a read-only action that reads the
 * hotspots through the injected `ReflectionService`, a finish, and the workflow's test. No agent, no model.
 */
export function planReflectionWorkflow(
  name: string,
  at: WorkflowPlacement & { readonly srcDir: string },
): FileToWrite[] {
  const workflow = fullNameOf(name, "workflow");
  const action = `${at.srcDir}/actions/${workflow.kebab}-digest.action.ts`;
  const module = `${at.dir}/${workflow.kebab}.workflow.ts`;
  const test = `tests/workflows/${workflow.kebab}/${workflow.kebab}.workflow.test.ts`;
  const names = vars(workflow);
  return [
    ...endpointFiles(at.dir, workflow),
    { path: action, content: render("reflection/digest.action.ts.tmpl", names) },
    {
      path: module,
      content: render("reflection/workflow.ts.tmpl", {
        ...names,
        actionFrom: importPath(module, action),
      }),
    },
    {
      path: `${at.dir}/${workflow.kebab}.schedule.ts`,
      content: render("reflection/schedule.ts.tmpl", names),
    },
    {
      path: test,
      content: render("reflection/workflow.test.ts.tmpl", {
        ...names,
        actionFrom: importPath(test, action),
        finishFrom: importPath(test, `${at.dir}/text.workflow-finish.ts`),
        startFrom: importPath(test, `${at.dir}/text.workflow-start.ts`),
        application: at.application.className,
        applicationFrom: importPath(test, at.application.path),
      }),
    },
  ];
}
