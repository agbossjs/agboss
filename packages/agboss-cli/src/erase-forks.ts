import { EraseStatus, type EraseReport } from "@agboss/core";
import type { CommandOutcome } from "./cli/context.js";
import { CliError } from "./cli/errors.js";

/** How one fork thread of the erased selector stands (#1621). */
const forkText = (
  { status }: EraseReport,
  { jobId, isErased }: EraseReport["forks"][number],
): string => {
  if (status === EraseStatus.DryRun) return "would be erased with its source";
  const request = jobId === undefined ? "" : ` (job ${jobId})`;
  return `${isErased ? "erased with its source" : "not erased yet"}${request}`;
};

/** The forks of the erased selector as the text output lists them. */
export const forkLines = (report: EraseReport): readonly string[] =>
  report.forks.map((fork) => `  fork thread ${fork.threadId}: ${forkText(report, fork)}`);

/** The data is erased, its forks not all yet (#1621): no success, the request goes on. */
export function waitingForForks(report: EraseReport, statusCommand: string): CommandOutcome {
  const left = report.forks.filter((fork) => !fork.isErased).map((fork) => fork.threadId);
  return {
    result: report,
    failure: new CliError(
      "conflict",
      "erase.waiting-for-forks",
      `the data is erased, and ${String(left.length)} fork thread(s) made of it are not yet (${left.join(", ")}): the request goes on (job ${report.jobId}) and its block stays — check with ${statusCommand}`,
      { nextCommand: statusCommand },
    ),
  };
}
