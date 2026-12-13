import type { EvalRunReport } from "@agboss/core/eval";
import { baselineOf } from "../eval/baseline.js";
import { tierOf } from "../eval/run-options.js";
import type { CommandContext } from "./context.js";
import type { CliError } from "./errors.js";
import { blindNodesOf } from "./gate-eval-blind.js";
import {
  percentileBreachesOf,
  percentileFailure,
  percentileNotesOf,
} from "./gates-percentile-policy.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * What the eval stage refuses once its suites ran and passed: a node no approved case ran live (#867), then a
 * suite whose p95 latency or spend went past its gate's opt-in ratchet against its own baseline (#1550).
 * Production history never gates: only the suites' own cases are compared.
 */
export async function afterRunRefusalOf(
  context: CommandContext,
  stage: {
    readonly trigger: Trigger;
    readonly policy: GatesPolicy;
    readonly reports: readonly EvalRunReport[];
  },
): Promise<CliError | undefined> {
  const { trigger, policy, reports } = stage;
  const blind = await blindNodesOf(context, trigger, policy, reports);
  if (blind !== undefined) return blind;
  const ratchets = policy.gates?.[trigger]?.eval;
  if (ratchets === undefined) return undefined;
  const breaches = reports.flatMap((report) => {
    const baseline = baselineOf(context, report.suite, tierOf(context));
    if (baseline === undefined) return [];
    percentileNotesOf(ratchets, baseline.report, report).forEach(context.say);
    return percentileBreachesOf(ratchets, baseline.report, report);
  });
  return percentileFailure(breaches);
}
