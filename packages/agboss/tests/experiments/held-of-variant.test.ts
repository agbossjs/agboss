/** #1665 (review r2 N5): the held executions that count against their variant (`maxHoldCount`) are those it caused, and those that wait for a person. */
import { describe, expect, it } from "vitest";
import { ASSIGNMENT_KEY } from "../../src/app/tree-assignment.js";
import { Application } from "../../src/application/application.js";
import { experimentReadersOf } from "../../src/application/experiment-readers.js";
import type { ExperimentRecord } from "../../src/experiments/record.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { HoldReason, type HeldTree } from "../../src/infrastructure/execution-hold.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { asFixture } from "../helpers/as-fixture.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { VariantApplication, VariantWorkflow } from "./fixtures/variant-app/variant.application.js";

@Application({
  name: "strict-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [VariantWorkflow],
  budgets: TEST_BUDGETS,
  holdPolicy: {
    [HoldReason.NoCompatibleBuild]: { autoLift: false },
    [HoldReason.VariantUnavailable]: { autoLift: false },
  },
})
class StrictApplication {}

const held = (reason: HoldReason, holdEpoch = 1, variantId = "v1"): HeldTree => ({
  tenantId: "acme",
  rootExecutionId: variantId,
  hold: { reason, heldAt: 0, liftAt: null, holdEpoch },
});

/** How many of `trees` count against `v1` in `application`. */
async function countOf(
  trees: readonly HeldTree[],
  application: typeof VariantApplication = VariantApplication,
  pin: { readonly targetBuildId?: string } = {},
): Promise<number> {
  const infrastructure = asFixture<Infrastructure>({
    executionLeases: { listFrameworkHolds: () => Promise.resolve({ items: trees }) },
    executionTrees: {
      findByIdInTree: ({ rootExecutionId }: HeldTree, key: string) =>
        Promise.resolve(
          key === ASSIGNMENT_KEY
            ? { experimentId: "e-1", variantId: rootExecutionId, ...pin }
            : undefined,
        ),
    },
  });
  const workflows = asFixture<never>([
    { config: { name: "variant-workflow" }, graph: { type: VariantWorkflow } },
  ]);
  const { readHolds } = experimentReadersOf(infrastructure, {
    ...{ ownBuild: undefined, reflection: undefined, now: () => new Date(0) },
    assembled: { application, workflows },
  });
  const record = asFixture<ExperimentRecord>({ experimentId: "e-1", workflow: "variant-workflow" });
  return (await readHolds())(record, "v1");
}

describe("when a pause counts as stalled", () => {
  const readersOf = (reflection?: { bucketWidthMs: number; stalledPauseAfterMs: number }) =>
    experimentReadersOf(asFixture<Infrastructure>({}), {
      ...{ ownBuild: undefined, reflection, now: () => new Date(0) },
      assembled: { application: Object, workflows: [] },
    });

  it("is the application's to say, and nothing where no rollup is recorded", () => {
    const recorded = { bucketWidthMs: 3_600_000, stalledPauseAfterMs: 7_200_000 };

    expect(readersOf(recorded).stalledPauseAfter).toBe(7_200_000);
    expect(readersOf().stalledPauseAfter).toBe(0);
  });
});

describe("a held execution", () => {
  it("the framework lifts by itself is not counted", async () => {
    expect(await countOf([held(HoldReason.NoCompatibleBuild, 3)])).toBe(0);
    expect(await countOf([held(HoldReason.VariantUnavailable, 3)])).toBe(0);
  });

  // another build may lift these, but none may take a tree pinned to the variant's build, and its own is refused as the same one
  it.each([HoldReason.RestoredValueInvalid, HoldReason.ModelSnapshotMismatch])(
    "the variant caused itself (%s) is counted at once, though the policy lifts such holds",
    async (reason) => {
      expect(await countOf([held(reason)])).toBe(1);
      const pinned = { targetBuildId: "build-canary" };
      expect(await countOf([held(reason)], VariantApplication, pinned)).toBe(1);
    },
  );

  it.each([HoldReason.CheckpointUnreadable, HoldReason.RequiredInputMissing])(
    "that waits for a person (%s) is counted, for its own variant alone",
    async (reason) => {
      expect(await countOf([held(reason), held(reason), held(reason, 1, "v2")])).toBe(2);
    },
  );

  it("is counted once the framework gave up lifting it, or never lifts it", async () => {
    expect(await countOf([held(HoldReason.NoCompatibleBuild, 4)])).toBe(1);
    expect(await countOf([held(HoldReason.NoCompatibleBuild)], StrictApplication)).toBe(1);
  });

  it("because nobody runs the variant is no failure of it, whatever the policy and however often", async () => {
    const often = [held(HoldReason.VariantUnavailable, 9)];
    expect(await countOf(often)).toBe(0);
    expect(await countOf(often, StrictApplication)).toBe(0);
  });
});
