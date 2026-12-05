import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { coverageOf } from "./node-coverage/build.js";
import { coverageLinesOf } from "./node-coverage/lines.js";
import { projectOf, selectionOf } from "./node-coverage/input.js";
import { evidenceOf } from "./node-coverage/sources.js";
import type { EvalCoverageReport } from "./node-coverage/model.js";
import { writeOutputFile } from "./output-file.js";

/**
 * `agboss eval coverage [--suite <name> | --workflow <name> | --all] [--baseline-dir <dir> | --reports <glob>]
 * [--no-blind-nodes] [--html <file>] [--json]` (#867): which nodes of the workflow graph an approved case
 * ran live and checked, by the union of the end-to-end suites and the suites of one node. Nothing runs, no model is
 * called and no key is needed: it reads the project, the approval ledger and what the suites already showed (their
 * baselines, or the run artifacts `--reports` names). `--no-blind-nodes` is the gate: exit 7 while a node of the
 * selection is not verified.
 */

/** What `--no-blind-nodes` says when it refuses. */
function blindFailure(report: EvalCoverageReport): CliError {
  const blind = report.nodes.filter((one) => one.isBlind);
  const shown = blind
    .slice(0, 10)
    .map((one) => `${one.node} (${one.state})`)
    .join(", ");
  return new CliError(
    "gate",
    "eval.blind-nodes",
    `${String(blind.length)} of ${String(report.nodes.length)} nodes have no approved live semantic coverage: ${shown}${blind.length > 10 ? ", …" : ""}`,
    {
      hint: "approve a case that runs the node live with a check on it (agboss eval review), or run the suites again so their baselines carry the node's figures",
      details: { nodes: blind.map((one) => ({ node: one.node, state: one.state })) },
    },
  );
}

/** Writes the page and says where. */
async function writeHtml(
  context: CommandContext,
  path: string,
  report: EvalCoverageReport,
): Promise<void> {
  const { coveragePageOf } = await import("./node-coverage/html.js");
  const page = coveragePageOf(report);
  writeOutputFile(context, path, page);
  context.say(`html → ${path} (${String(Buffer.byteLength(page))} bytes, self-contained)`);
}

export async function evalCoverageCommand(context: CommandContext): Promise<CommandOutcome> {
  const selection = selectionOf(context);
  const project = await projectOf(context, selection);
  const { evidence, previous } = evidenceOf(
    context,
    project.suites.map((one) => one.name),
  );
  const report = coverageOf(
    {
      workflows: project.workflows,
      suites: project.suites,
      evidence,
      ...(previous === undefined ? {} : { previous }),
    },
    selection,
  );
  for (const line of coverageLinesOf(report)) context.say(line);
  const html = textOption(context.values, "html");
  if (html !== undefined) await writeHtml(context, html, report);
  const failing = flagOption(context.values, "no-blind-nodes") && report.summary.blind > 0;
  return {
    result: report,
    ...(html === undefined ? {} : { created: [html] }),
    ...(failing ? { failure: blindFailure(report) } : {}),
  };
}
