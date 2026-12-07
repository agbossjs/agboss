import type { DeferredItem } from "./check-approvals-source.js";
import type { CheckProblem } from "./check-problems.js";
import type { CommandContext } from "./context.js";
import {
  dataTargetOf,
  GATE_CHECKS,
  isSelected,
  type GateCheckOutcome,
  type GateStage,
} from "./gate-check.js";
import { gatesOf, runnerBoundaryWarningOf } from "../eval/project-policy.js";
import { rootOf } from "../eval/surfaces-cli.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/** What `--pr` did not run here: it needs the pull request's code, so it runs in its own checkout after the trust checks. */
export const deferredWarning = (name: string): string =>
  `[gate.stage-deferred] ${name} needs the pull request's code or the network and is not run under --pr: it runs in the pull request's own checkout, after the trust checks`;

/** What `--pr` did not check of an item: the code is outside the declarative subset, so the protected gate holds it after a person's review. */
export const deferredItemWarning = (item: DeferredItem): string =>
  `[${item.code}] ${item.itemId}: ${item.reason}: not vouched for under --pr (outside the declarative subset); the protected gate verifies it after human review`;

/**
 * `gate check --pr` (#1467): the checks that read the pull request's tree as data, with no module of it
 * loaded; the checks that need the application are named in `deferred`, not passed.
 */
export async function gateCheckAsData(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy | undefined,
): Promise<GateCheckOutcome> {
  const target = dataTargetOf(context, trigger, policy);
  const root = rootOf(context, target.applicationFile);
  const boundary = runnerBoundaryWarningOf(root, gatesOf(root));
  if (boundary !== undefined) context.say(`warning: ${boundary}`);
  const selected = GATE_CHECKS.filter(
    (check) => isSelected(check, context, policy, trigger) && (check.isActive?.(target) ?? true),
  );
  const ran = selected.flatMap((check) =>
    check.runAsData === undefined ? [] : [{ check, run: check.runAsData }],
  );
  const results: { readonly stage: GateStage; readonly found: readonly CheckProblem[] }[] = [];
  for (const one of ran) results.push({ stage: one.check.stage, found: await one.run(target) });
  const failedStage = results.find((one) => one.found.length > 0)?.stage;
  return {
    kind: "checked",
    file: target.file,
    checks: ran.map((one) => one.check.name),
    deferred: selected.flatMap((check) =>
      check.runAsData === undefined
        ? [check.name]
        : check.leaves === undefined
          ? []
          : [check.leaves],
    ),
    deferredItems: target.deferrals,
    problems: results.flatMap((one) => one.found),
    ...(failedStage === undefined ? {} : { failedStage }),
  };
}
