import {
  replayPreviewOf,
  replayRunAskOf,
  type EvalReplay,
  type FoundEvalSuite,
  type JudgeGateTrigger,
} from "@agboss/core/internal";
import type { CliApplication } from "../cli/cli-application.js";
import type { CommandContext } from "../cli/context.js";
import type { PlannedSuite, SuiteReplayPlan } from "./plan-cli.js";
import { attestedOfRun, replayAskedOf, replaySessionOf, runReplayTtlOf } from "./replay-cli.js";
import { isNodeSuite } from "./run-shared.js";
import { rootOf } from "./surfaces-cli.js";

/** `eval plan --replay-unchanged` (#863): what each suite of one node would take from the cache — read at $0, nothing is written. */

const judgesOf = (planned: PlannedSuite): SuiteReplayPlan["judges"] =>
  planned.plan.judgeCalls > 0 ? "known-after-the-run" : "none";

/** What a run of the suite's cases would replay: one preview per planned run of each case. */
function previewOfSuite(
  session: EvalReplay,
  found: FoundEvalSuite,
  planned: PlannedSuite,
): SuiteReplayPlan {
  const runs = { replayed: 0, live: 0 };
  let savedUsd = 0;
  const reasons: string[] = [];
  for (const written of planned.plan.cases)
    for (let run = 1; run <= written.runs; run += 1) {
      const seen = replayPreviewOf(
        session,
        replayRunAskOf({ replay: session, suite: found.name, caseName: written.name, run }),
      );
      if (seen.outcome === "replayed") {
        runs.replayed += 1;
        savedUsd += seen.savedUsd ?? 0;
        continue;
      }
      runs.live += 1;
      const why =
        seen.invalidations?.map((entry) => entry.message).join("; ") ?? seen.reason ?? "live";
      reasons.push(`${written.name}#${String(run)}: ${why}`);
    }
  return {
    runs,
    savedUsd: Number(savedUsd.toFixed(6)),
    reasons,
    judges: judgesOf(planned),
  };
}

/** The plan with each suite's replay forecast; a plan without `--replay-unchanged` is as it was. */
export async function replayPlansOf(
  context: CommandContext,
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
  planned: readonly PlannedSuite[],
  trigger: JudgeGateTrigger,
): Promise<readonly PlannedSuite[]> {
  if (!replayAskedOf(context)) return planned;
  const root = rootOf(context, loaded.path.file);
  const attested = attestedOfRun(context, root, trigger);
  const ttlMs = runReplayTtlOf(context, root, trigger, attested);
  const session = await replaySessionOf(context, loaded, suites, { ttlMs, attested });
  return planned.map((one, at) => {
    const found = suites[at];
    // a suite of a workflow has no run to replay as a whole: its judges' verdicts are known after the run
    const forecast =
      found !== undefined && isNodeSuite(found)
        ? previewOfSuite(session, found, one)
        : { runs: { replayed: 0, live: 0 }, savedUsd: 0, reasons: [], judges: judgesOf(one) };
    return { ...one, replay: forecast };
  });
}
