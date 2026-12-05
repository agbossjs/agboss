import { evalSuiteOf, type FoundEvalSuite } from "@agboss/core/internal";
import type { CliApplication } from "../cli/cli-application.js";
import { flagOption, textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { MIGRATE_COMMAND } from "./migrate-cases-types.js";
import { graphOf } from "./node-coverage/input.js";

/** The suites `--suite`, `--workflow` or `--all` choose: exactly one of the three (#1031). */

function ofSuite(found: readonly FoundEvalSuite[], name: string): readonly FoundEvalSuite[] {
  const one = found.find((entry) => entry.name === name);
  if (one === undefined)
    throw new CliError(
      "usage",
      "eval.unknown-suite",
      `no eval suite named "${name}" — its suites: ${found.map((entry) => entry.name).join(", ") || "none"}`,
    );
  return [one];
}

async function ofWorkflow(
  context: CommandContext,
  loaded: CliApplication,
  found: readonly FoundEvalSuite[],
  workflow: string,
): Promise<readonly FoundEvalSuite[]> {
  const graph = await graphOf(context, loaded);
  const flow = graph.workflows.find((one) => one.name === workflow);
  if (flow === undefined)
    throw usageError(
      MIGRATE_COMMAND,
      "usage.option-value",
      `no workflow named "${workflow}": the application's are ${graph.workflows.map((one) => one.name).join(", ") || "none"}`,
    );
  const starts = new Map(loaded.starts.map((one) => [one.component, one.workflow]));
  return found.filter((entry) => {
    const meta = evalSuiteOf(entry.suite);
    if (meta?.start !== undefined) return starts.get(meta.start) === workflow;
    const target = meta?.target === undefined ? undefined : graph.nameOf.get(meta.target);
    return target !== undefined && flow.nodes.some((node) => node.name === target);
  });
}

export async function selectedSuites(
  context: CommandContext,
  loaded: CliApplication,
  found: readonly FoundEvalSuite[],
): Promise<readonly FoundEvalSuite[]> {
  const suite = textOption(context.values, "suite");
  const workflow = textOption(context.values, "workflow");
  const all = flagOption(context.values, "all");
  if ([suite !== undefined, workflow !== undefined, all].filter(Boolean).length !== 1)
    throw usageError(
      MIGRATE_COMMAND,
      "usage.missing-argument",
      "name what to migrate: exactly one of --suite <name>, --workflow <name> or --all",
    );
  if (suite !== undefined) return ofSuite(found, suite);
  return workflow === undefined ? found : ofWorkflow(context, loaded, found, workflow);
}
