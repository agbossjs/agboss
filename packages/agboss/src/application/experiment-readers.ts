import type { OwnBuild } from "../app/own-build.js";
import { assignmentOf } from "../app/tree-assignment.js";
import { counterOf } from "../budgets/budget-check.js";
import type { ExperimentMonitorDeps, HeldCount } from "../experiments/experiment-monitor.js";
import { variantAccount } from "../experiments/experiment-spend.js";
import { hoursOfRollups } from "../experiments/rollup-hours.js";
import { leasingOf, type Infrastructure } from "../infrastructure/contracts.js";
import {
  HoldReason,
  type FrameworkHold,
  type HeldTreePage,
} from "../infrastructure/execution-hold.js";
import { applicationDeclarationOf } from "./application.js";
import type { ReflectionSettings } from "../reflection/run-facts.js";
import { ms } from "../units/index.js";
import type { AssembledApplication } from "./assemble.js";
import { resolvedHoldPolicy, type HoldPolicy } from "./hold-policy.js";
import { holdPolicyOf } from "./hold-policy-wiring.js";

/** The held trees one page reads. */
const PAGE = 200;

/** The holds that come of what the variant itself reads and answers. */
const CAUSED_BY_VARIANT: ReadonlySet<HoldReason> = new Set([
  HoldReason.RestoredValueInvalid,
  HoldReason.ModelSnapshotMismatch,
]);

type HoldPolicies = Pick<AssembledApplication, "application" | "workflows">;

const armKey = (experimentId: string, variantId: string): string =>
  JSON.stringify([experimentId, variantId]);

/** The executions the framework holds now, by the variant they run for. */
async function holdsByVariant(
  infrastructure: Infrastructure,
): Promise<ReadonlyMap<string, readonly FrameworkHold[]>> {
  const { executionTrees, rootQueue } = infrastructure;
  const { repository } = leasingOf(infrastructure);
  const holds = new Map<string, FrameworkHold[]>();
  let after: string | undefined;
  do {
    const page: HeldTreePage = await repository.listFrameworkHolds({ limit: PAGE, after });
    for (const { tenantId, rootExecutionId, hold } of page.items) {
      const pin = await assignmentOf(executionTrees, rootQueue, { tenantId, rootExecutionId });
      if (pin?.experimentId === undefined || pin.variantId === undefined) continue;
      const key = armKey(pin.experimentId, pin.variantId);
      holds.set(key, [...(holds.get(key) ?? []), hold]);
    }
    after = page.next;
  } while (after !== undefined);
  return holds;
}

/**
 * Whether a hold counts against its variant (`maxHoldCount`). One the variant caused does at once, whatever the policy: only another
 * build lifts it, and none may take a tree pinned to the variant's. One because nobody runs the variant never does: a dead worker is no
 * fault of it. Any other does when it waits for a person: not while the hold policy still tries to lift it.
 */
function countsAgainst(
  { reason, holdEpoch }: FrameworkHold,
  policies: readonly [HoldPolicy | undefined, HoldPolicy | undefined],
): boolean {
  if (reason === HoldReason.VariantUnavailable) return false;
  if (CAUSED_BY_VARIANT.has(reason)) return true;
  const { autoLift } = resolvedHoldPolicy(reason, ...policies);
  return !autoLift.enabled || holdEpoch > autoLift.maxAttempts;
}

/** How many holds count against a variant, by the hold policies of the application and of the experiment's workflow. */
async function heldCountOf(
  infrastructure: Infrastructure,
  { application, workflows }: HoldPolicies,
): Promise<HeldCount> {
  const holds = await holdsByVariant(infrastructure);
  const own = applicationDeclarationOf(application)?.options.holdPolicy;
  return ({ experimentId, workflow }, variantId) => {
    const type = workflows.find((one) => one.config.name === workflow)?.graph.type;
    const policy = type === undefined ? undefined : holdPolicyOf(type);
    return (holds.get(armKey(experimentId, variantId)) ?? []).filter((hold) =>
      countsAgainst(hold, [own, policy]),
    ).length;
  };
}

/** Whether a worker of a build is alive. Of a deployment that scales to zero none may be, while nothing waits for it. */
const liveWorkerOf =
  (
    { rootQueue }: Pick<Infrastructure, "rootQueue">,
    ownBuild: OwnBuild | undefined,
  ): ExperimentMonitorDeps["hasLiveWorker"] =>
  async (buildId, { experimentId, variantId }) => {
    // an instance that registered no build knows of none: it takes nobody for dead
    if (ownBuild?.ref === undefined) return true;
    const live = await ownBuild.records.liveBuilds(ownBuild.application, ownBuild.aliveSince());
    if (live.some((one) => one.buildId === buildId)) return true;
    if (!ownBuild.deployment.scaleToZero) return false;
    return !(await rootQueue.queuedOfVariants()).some(
      (one) => one.experimentId === experimentId && one.variantId === variantId,
    );
  };

/** What the monitor reads: the hours of the rollups, the spend of the ledger, the holds of the lease store, the live builds. */
export function experimentReadersOf(
  infrastructure: Infrastructure,
  {
    ownBuild,
    reflection,
    now,
    assembled,
  }: {
    /** Where the hold policies are declared. */
    readonly assembled: HoldPolicies;
    readonly ownBuild: OwnBuild | undefined;
    /** How the application's rollups count; `undefined` when it records none. */
    readonly reflection:
      Pick<ReflectionSettings, "bucketWidthMs" | "stalledPauseAfterMs"> | undefined;
    readonly now: () => Date;
  },
): Pick<
  ExperimentMonitorDeps,
  "readHours" | "stalledPauseAfter" | "readSpend" | "readHolds" | "hasLiveWorker"
> {
  const { reflectionRollups: rollups, rootQueue, costLedger } = infrastructure;
  return {
    // without rollups nothing is known of how runs went: no hour, and no verdict but a counted one
    readHours:
      reflection === undefined
        ? () => Promise.resolve([])
        : hoursOfRollups({ rollups, rootQueue, widthMs: reflection.bucketWidthMs }),
    stalledPauseAfter: ms(reflection?.stalledPauseAfterMs ?? 0),
    readSpend: async (experimentId, variantId) =>
      (
        await costLedger.findUsageByCounter(
          counterOf(variantAccount(experimentId, variantId), now()),
        )
      ).spent,
    readHolds: () => heldCountOf(infrastructure, assembled),
    hasLiveWorker: liveWorkerOf(infrastructure, ownBuild),
  };
}
