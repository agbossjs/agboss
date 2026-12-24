/**
 * #1571 (Q1), the lift an ask's epoch follows, through the real lift command and the built-in stores: an operator's lift marks
 * every pause of the tree that had closed unanswered (`@agboss/ask-lifted/<pauseId>` in the tree's keys), and the ask is spent
 * when its pause is marked. No clock is compared and no status history is read, so neither a slower clock nor a pruned
 * history hides a lift; a pause that still waited at the lift and the hold policy's own lift mark nothing.
 */
import { describe, expect, it } from "vitest";
import { HOLD_POLICY_ACTOR } from "../../../src/application/hold-policy.js";
import { askKeyFor, type AskIdentity } from "../../../src/flow/runtime/missing-input-epoch.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../../src/infrastructure/pause-notices.js";
import { PauseExpiryBound, PauseResolution } from "../../../src/infrastructure/pause-record.js";
import { pauseOf } from "../../../src/testing/contracts/paused-execution-data.js";
import { testFrame } from "../../helpers/frame.js";
import { heldAndLifted } from "../fixtures/operator-lift.js";

const frame = testFrame();
const TREE = {
  tenantId: frame.execution.tenant.tenantId,
  rootExecutionId: frame.execution.executionId,
};
const BASE = `${frame.step.idempotencyKey}:missing-input`;
const identity: AskIdentity = { workflow: "pay-workflow", node: "pay-action", fields: ["limit"] };
const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (seconds: number): Date => new Date(T0 + seconds * 1000);
const clockAt = (seconds: number) => ({ now: () => at(seconds) });

/** The tree's stores with one ask of the visit, waiting. */
async function asked() {
  const pauses = new InMemoryPausedExecutionRepository();
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const ask = (pauseId: string, stepKey: string) =>
    pauses.findOrCreateByStepKey({
      ...pauseOf(pauseId, stepKey),
      ...TREE,
      input: { ...identity },
      expiresAt: at(0),
      expiryBound: PauseExpiryBound.Pause,
    });
  await ask("ask-0", BASE);
  return {
    ask,
    trees,
    expire: async (pauseId: string, seconds: number) => {
      const { tenantId } = TREE;
      await pauses.expireByTenantIdAndPauseId(tenantId, pauseId, {}, at(seconds), NO_RECIPIENTS);
      const closed = await pauses.findByTenantIdAndPauseId(tenantId, pauseId);
      expect(closed?.resolution).toBe(PauseResolution.Expired);
      expect(closed?.resolvedAt).toEqual(at(seconds));
    },
    lift: (seconds: number, command = {}) =>
      heldAndLifted({ pauses, trees, clock: clockAt(seconds) }, TREE, command),
    marked: (pauseId: string) => trees.findByIdInTree(TREE, `@agboss/ask-lifted/${pauseId}`),
    key: () => askKeyFor(frame, { pauses, trees }, identity),
  };
}

describe("#1571 Q1: an operator's lift marks the pauses that had closed unanswered", () => {
  it("a lift on a slower clock — expired at T+2s, lifted at T+1s — opens the next epoch", async () => {
    const tree = await asked();
    await tree.expire("ask-0", 2);
    expect(await tree.key()).toBe(BASE);

    await tree.lift(1, { ownerId: "ops" });

    expect(await tree.marked("ask-0")).toEqual({ holdEpoch: 1 });
    expect(await tree.key()).toBe(`${BASE}@1`);
  });

  it("a lift that names nobody is an operator's too", async () => {
    const tree = await asked();
    await tree.expire("ask-0", 2);

    await tree.lift(3);

    expect(await tree.key()).toBe(`${BASE}@1`);
  });

  it("each ask is spent by a lift of its own: the mark of the first says nothing of the second", async () => {
    const tree = await asked();
    await tree.expire("ask-0", 2);
    await tree.lift(3);
    await tree.ask("ask-1", `${BASE}@1`);
    await tree.expire("ask-1", 4);
    expect(await tree.key()).toBe(`${BASE}@1`);

    await tree.lift(1);

    expect(await tree.key()).toBe(`${BASE}@2`);
  });

  it("an unrelated hold lifted while the ask was Pending marks nothing: once expired, the ask keeps its key", async () => {
    const tree = await asked();

    await tree.lift(9, { ownerId: "ops" });
    // the instance that expires it is seven seconds behind the one that lifted
    await tree.expire("ask-0", 2);

    expect(await tree.marked("ask-0")).toBeUndefined();
    expect(await tree.key()).toBe(BASE);
  });

  it.each([{ ownerId: HOLD_POLICY_ACTOR }, { actor: { id: HOLD_POLICY_ACTOR } }])(
    "the hold policy's automatic lift (%o) marks nothing; the operator's after it does",
    async (command) => {
      const tree = await asked();
      await tree.expire("ask-0", 2);

      await tree.lift(3, command);

      expect(await tree.marked("ask-0")).toBeUndefined();
      expect(await tree.key()).toBe(BASE);
      await tree.lift(4, { ownerId: "ops" });
      expect(await tree.key()).toBe(`${BASE}@1`);
    },
  );
});
