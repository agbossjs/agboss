import type { CommandContext } from "../../cli/context.js";
import { coverageOf } from "../node-coverage/build.js";
import { evidenceOfReport } from "../node-coverage/evidence.js";
import { projectOf } from "../node-coverage/input.js";
import type { SuiteEvidence } from "../node-coverage/model.js";
import { baselineEvidenceOf } from "../node-coverage/sources.js";
import type { CoverageSummary } from "./coverage-section.js";
import { runFilesOf } from "./run-folder.js";

/**
 * The coverage `agboss eval ui` shows (#867), read once when the server starts: the project's graph, suites and
 * approvals, with what the served folder's run artifacts show (the newest run of each suite), else the suites'
 * baselines; a baseline is what the runs are compared with.
 */

/** The newest run artifact of each suite in the folder, as evidence. */
function folderEvidenceOf(folder: string): readonly SuiteEvidence[] {
  const newest = new Map<string, SuiteEvidence>();
  for (const found of runFilesOf(folder)) {
    if (found.kind !== "run" || newest.has(found.report.suite)) continue;
    newest.set(found.report.suite, {
      suite: found.report.suite,
      source: "run-artifact",
      file: found.file,
      cases: evidenceOfReport(found.report),
    });
  }
  return [...newest.values()];
}

export async function coverageSummaryOf(
  context: CommandContext,
  folder: string,
): Promise<CoverageSummary> {
  try {
    const selection = { mode: "all" } as const;
    const project = await projectOf(context, selection);
    const runs = folderEvidenceOf(folder);
    const covered = new Set(runs.map((one) => one.suite));
    const baselines = project.suites.flatMap(
      (suite) => baselineEvidenceOf(context, suite.name) ?? [],
    );
    return {
      kind: "report",
      report: coverageOf(
        {
          workflows: project.workflows,
          suites: project.suites,
          evidence: [...runs, ...baselines.filter((one) => !covered.has(one.suite))],
          previous: baselines.filter((one) => covered.has(one.suite)),
        },
        selection,
      ),
    };
  } catch (error) {
    return { kind: "problem", problem: error instanceof Error ? error.message : "unreadable" };
  }
}
