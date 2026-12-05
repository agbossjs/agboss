import type { FoundEvalSuite } from "@agboss/core/internal";
import type { EvalRunReport } from "@agboss/core/eval";
import { join } from "node:path";
import { textOption, type CommandContext } from "../cli/context.js";
import { baselineOf } from "./baseline.js";
import { tierOf } from "./run-options.js";
import { settledOf, type Settled, type Targets } from "./run-settle.js";
import { correlationsOf, regressedAmong } from "./drift-cli.js";

/** What `eval run --all` does with every suite's run once they all ran (#864, #866). */

/** The folder `--report` / `--html` name under `--all`: one file per suite in it. */
function allTargetsOf(context: CommandContext, found: FoundEvalSuite): Targets {
  const dir = (option: string, tail: string): string | undefined => {
    const given = textOption(context.values, option);
    return given === undefined ? undefined : join(given, `${found.name}${tail}`);
  };
  return { report: dir("report", ".run.json"), html: dir("html", ".html") };
}

/** The run under the gate's `driftMinSamples`: a suite's own minimum stands when it is higher (a gate never accepts less than its policy). */
export function flooredOf(report: EvalRunReport, floor: number | undefined): EvalRunReport {
  if (floor === undefined || report.policy === undefined) return report;
  const own = report.policy.driftMinSamples ?? 0;
  return { ...report, policy: { ...report.policy, driftMinSamples: Math.max(own, floor) } };
}

/** What is done with every suite's run: its table and baseline's verdicts, the files; one line of totals after them. */
export async function settledAllOf(
  context: CommandContext,
  suites: readonly FoundEvalSuite[],
  ran: readonly EvalRunReport[],
  driftFloor?: number,
): Promise<readonly Settled[]> {
  const settled: Settled[] = [];
  // the suites that regressed on one model together are the evidence that its provider moved (#866)
  const regressed = regressedAmong(
    suites,
    ran,
    (name) => baselineOf(context, name, tierOf(context))?.report,
  );
  for (const [at, report] of ran.entries()) {
    const found = suites[at];
    if (found === undefined) continue;
    if (at > 0) context.say("");
    settled.push(
      await settledOf(
        context,
        found,
        flooredOf(report, driftFloor),
        allTargetsOf(context, found),
        tierOf(context),
        correlationsOf(regressed, found.name),
      ),
    );
  }
  const spent = settled.reduce((sum, one) => sum + one.report.spend.totalUsd, 0);
  context.say(`\n${String(settled.length)} suites · spent $${spent.toFixed(4)}`);
  return settled;
}
