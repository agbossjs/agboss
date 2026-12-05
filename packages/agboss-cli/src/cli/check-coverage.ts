import { coverageOf } from "../eval/node-coverage/build.js";
import { projectOf } from "../eval/node-coverage/input.js";
import type { EvalCoverageReport, SuiteEvidence } from "../eval/node-coverage/model.js";
import { baselineEvidenceOf } from "../eval/node-coverage/sources.js";
import type { CheckProblem } from "./check-problems.js";
import type { CommandContext } from "./context.js";
import type { GateCheckTarget } from "./gate-check.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * The gate's blind-node check (#867, decision 130, #1464): `eval.noBlindNodes` of `gates.yaml` — the project's, or
 * the trigger's, which wins — makes `gate check` fail (exit 7, `[eval.blind-nodes]`) while a node of the application is not
 * verified by an approved case that ran it live with a check on it. Offline and `$0`: the graph, the ledger and the
 * committed baselines. Under `--pr` the check loads the application, so it is deferred like every such check.
 */

/** Whether the policy asks for it at this trigger; off unless set, so a Day-0 project is not stopped before its first baseline. */
export const noBlindNodesRequired = (policy: GatesPolicy, trigger: Trigger): boolean =>
  policy.gates?.[trigger]?.eval?.noBlindNodes ?? policy.eval?.noBlindNodes ?? false;

/** The coverage of the whole application over the evidence given, else over the suites' committed baselines (the seam `gate run`'s eval stage fills with its fresh reports). */
export async function projectCoverageOf(
  context: CommandContext,
  evidence?: (suites: readonly string[]) => {
    readonly evidence: readonly SuiteEvidence[];
    readonly previous?: readonly SuiteEvidence[];
  },
): Promise<EvalCoverageReport> {
  const selection = { mode: "all" } as const;
  const project = await projectOf(context, selection);
  const names = project.suites.map((one) => one.name);
  const read = evidence?.(names) ?? {
    evidence: names.flatMap((suite) => baselineEvidenceOf(context, suite) ?? []),
  };
  return coverageOf({ workflows: project.workflows, suites: project.suites, ...read }, selection);
}

/** The problems of a report: one `[eval.blind-nodes]` listing the nodes that are not verified. */
export function blindNodeProblems(
  file: string,
  report: EvalCoverageReport,
): readonly CheckProblem[] {
  const blind = report.nodes.filter((one) => one.isBlind);
  if (blind.length === 0) return [];
  const shown = blind
    .slice(0, 10)
    .map((one) => `${one.node} (${one.state})`)
    .join(", ");
  return [
    {
      file,
      code: "eval.blind-nodes",
      message: `${String(blind.length)} of ${String(report.nodes.length)} nodes have no approved live semantic coverage: ${shown}${blind.length > 10 ? ", …" : ""} (agboss eval coverage lists each node's state)`,
    },
  ];
}

/** The `coverage` check of `gate check`. */
export async function coverageProblems(target: GateCheckTarget): Promise<readonly CheckProblem[]> {
  return blindNodeProblems(target.file, await projectCoverageOf(target.context));
}
