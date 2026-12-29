import { dirname } from "node:path/posix";
import { applicationGraph, decisionsProviderOf } from "./application-graph.js";
import { ScaffoldConflictError } from "./errors.js";
import { defaultAgentOf } from "./flags.js";
import type { GenerateOptions } from "./generate.js";
import { withScripts } from "./generate-parts.js";
import { planReflectionWorkflow } from "./reflection-files.js";
import { fullNameOf } from "./names.js";
import { workflowScripts } from "./project.js";
import { wire } from "./wire.js";
import { planWorkflow } from "./workflow-files.js";
import { importPath } from "./workflow-graph.js";
import type { Changes } from "./write.js";

/**
 * `agboss generate workflow <name>-workflow` (#268 AC8): a new workflow of the application — its
 * files in `<application folder>/<name>/`, its class listed in `@Application({ workflows })`, its
 * `chat:<name>` / `run:<name>` scripts by its start's full name. A workflow of that name already
 * in the application is a conflict; nothing is written. `--template reflection` (#1664) writes the workflow that reads the
 * application's own hotspots instead of the one with an agent.
 */
export function planNewWorkflow(root: string, name: string, o: GenerateOptions): Changes {
  const workflow = fullNameOf(name, "workflow");
  const application = applicationGraph(root, o.application);
  if (application.workflows.some((known) => known.name === workflow.full))
    throw new ScaffoldConflictError(
      `${application.module.path}: the application already has ${workflow.full}`,
    );
  const srcDir = dirname(application.module.path);
  const dir = `${srcDir}/workflows/${workflow.kebab}`;
  const routerName = application.workflows.length === 0 ? "main" : `${workflow.kebab} main`;
  const spec = {
    name: workflow.full,
    agents: [defaultAgentOf(workflow)],
    mcp: { kind: "none" },
  } as const;
  const listedIn = { className: application.className, path: application.module.path };
  const className = `${workflow.pascal}Workflow`;
  const isReflection = o.template === "reflection";
  const workflowWired = wire(
    application.module,
    "Application",
    "workflows",
    className,
    className,
    importPath(application.module.path, `${dir}/${workflow.kebab}.workflow.ts`),
  );
  const scheduleClass = `${workflow.pascal}Schedule`;
  const scheduleModule = `${dir}/${workflow.kebab}.schedule.ts`;
  const appWired = isReflection
    ? wire(
        workflowWired,
        "Application",
        "schedules",
        scheduleClass,
        scheduleClass,
        importPath(application.module.path, scheduleModule),
      )
    : workflowWired;
  const decisionsProvider = decisionsProviderOf(root, application);
  return {
    create: isReflection
      ? planReflectionWorkflow(workflow.full, { dir, srcDir, application: listedIn })
      : planWorkflow(spec, { dir, srcDir, routerName, application: listedIn, decisionsProvider }),
    modify: [appWired, withScripts(root, workflowScripts(workflow, `:${workflow.kebab}`))],
  };
}
