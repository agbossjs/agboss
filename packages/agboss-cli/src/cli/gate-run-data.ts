import type { CommandContext, CommandOutcome } from "./context.js";
import { deferredItemWarning, deferredWarning } from "./gate-check-data.js";
import { gateCheckAsData } from "./gate-check-data.js";
import { isProtected, pendingStagesOf } from "./gate-pending.js";
import { gateStop, outcomeOf, pendingWarning } from "./gate-stage.js";
import { asksGatedEval } from "./gate-eval-gated.js";
import { asksTests } from "./gate-tests-stage.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/** The stages that load or run the pull request's code, which `--pr` leaves to its own checkout (#1467). */
export function deferredStagesOf(policy: GatesPolicy, trigger: Trigger): readonly string[] {
  return [
    "language",
    ...(policy.compatibility === undefined ? [] : ["compatibility"]),
    ...(asksTests(policy, trigger) ? ["tests"] : []),
    ...(isProtected(trigger) ? ["supply-chain"] : []),
    // the eval stage runs the pull request's code with the models' keys: never in the trusted process (Decision 117/125)
    ...(asksGatedEval(policy, trigger) ? ["eval"] : []),
    ...(policy.build === undefined ? [] : ["build", "attest"]),
  ];
}

/**
 * `gate run --pr <dir>` (#1467, ADR-0038): only the stage that reads the tree as data — the trust checks of
 * `gate check` — runs here, in the trusted process, and its verdict is final. The stages that load the
 * application, run the tests or build (the pull request's code) are named in `deferred` and run in its own
 * checkout afterwards, where nothing they do can change this verdict.
 */
export async function gateRunAsData(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
): Promise<CommandOutcome> {
  const pending = pendingStagesOf(policy, trigger);
  const stages = deferredStagesOf(policy, trigger);
  const gated = await gateStop(context, trigger, policy, [], gateCheckAsData);
  const deferred = [...stages, ...(gated.deferred ?? [])];
  const items = gated.deferredItems ?? [];
  if (gated.ok !== undefined)
    context.say(`ok: gate run ${trigger} --pr — ${gated.ok} (deferred: ${deferred.join(", ")})`);
  const outcome = outcomeOf(trigger, gated.stages, pending, gated.stop);
  return {
    ...outcome,
    result: { ...(outcome.result as object), deferred, deferredItems: items },
    warnings: [
      ...pending.map(pendingWarning),
      ...deferred.map(deferredWarning),
      ...items.map(deferredItemWarning),
    ],
  };
}
