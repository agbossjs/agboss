import { describedDataOf } from "@agboss/core/internal";
import { relative } from "node:path";
import { jsonText } from "../cli/printable.js";
import { coverageOf } from "../analysis/test-coverage.js";
import { testFilesOf } from "../analysis/test-files.js";
import { applicationPathOf } from "../cli/application-path.js";
import { assembleApplication, loadCliApplication } from "../cli/cli-application.js";
import { textOption, type CommandHandler } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { openProjectSource } from "../cli/project-source.js";
import { projectRootOf } from "../test/targets.js";
import { singleTarget, targetsOf } from "../targets/component-targets.js";
import { targetsInWorkflow } from "../targets/workflow-scope.js";
import { componentSliceOf, workflowSliceOf, type SliceInputs } from "./slice.js";

/**
 * `agboss inspect <target> [--workflow <name>] [--profile <list>] [--application <path>] [--json]` (#1625): one
 * workflow or component of the application as a compact slice, what `describe --json` would make the agent read
 * a whole application for. The target is a kebab-case name, a class name or a source file; an unknown one is
 * exit 2 (`inspect.not-found`) with the closest name.
 */
export const handle: CommandHandler = async (context) => {
  const [typed] = context.positionals;
  const profile = textOption(context.values, "profile");
  const only = textOption(context.values, "workflow");
  const app = applicationPathOf(context);
  const root = projectRootOf(context.io.cwd);
  const start = relative(root, app.file).split("\\").join("/");
  const tests = testFilesOf(root);
  const project = openProjectSource({ root, files: [start, ...tests] });
  const allTargets = targetsOf(project);
  const scoped =
    only === undefined
      ? allTargets
      : targetsInWorkflow(project, allTargets, only, "inspect.not-found");
  const target = singleTarget(scoped, typed ?? "", "inspect.not-found");
  const loaded = await loadCliApplication(context);
  const assembled = await assembleApplication(context, loaded, profile, { withoutSecrets: true });
  const inputs: SliceInputs = {
    root,
    data: describedDataOf(assembled, profile ?? "base"),
    assembled: assembled.workflows,
    coverage: coverageOf(project, start, tests),
  };
  const slice =
    target.decorator === "Workflow"
      ? workflowSliceOf(inputs, target)
      : componentSliceOf(inputs, target, only);
  if (slice === undefined)
    throw new CliError(
      "usage",
      "inspect.not-found",
      `${typed ?? ""} is in the source but the application does not use it`,
      { hint: "agboss describe --json lists what the application has" },
    );
  if (!context.json) context.say(jsonText(slice, 2));
  return { result: slice };
};
