/** #1850 — a step run again after its instance was lost, and failed: what the records say of the first run decides on the hold. */
import { describe, expect, it, vi } from "vitest";
import { unsettledLossOf } from "../../src/app/compensation/step-loss.js";
import type { EffectUnderWay } from "../../src/app/remote/effects-under-way.js";
import { runLossKept, runLostEffectsOf } from "../../src/app/remote/child-losses.js";
import { placeOf } from "../../src/flow/runtime/compensation/step-place.js";
import { markEffectsTold } from "../../src/flow/runtime/compensation/unknown-effects.js";
import { mintedOwner } from "../../src/infrastructure/attempt-owner.js";
import { EffectUndoState } from "../../src/infrastructure/effect-undo.js";
import { noteEffectUndoTarget } from "../../src/infrastructure/effect-undo-read.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call.repository.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const ROOT = { ...TREE, executionId: "root-1", workflow: "pay-workflow" };
const PLACE = placeOf("root-1", ["pay-action", 2]);
const EFFECT = { name: "pay-action", executionId: "root-1", step: "pay-action:2" };
const STEP = {
  ...{ tree: TREE, holderId: "root-1", place: PLACE, effect: EFFECT },
  at: { nodeId: "pay-action", visitNumber: 2 },
};
const { Completed, Failed, Pending } = OutboundCallStatus;
/** The step under way when its instance was lost, before and after it had recorded a call. */
const NOT_CALLED: EffectUnderWay = { place: PLACE, effect: EFFECT };
const CALLED: EffectUnderWay = { ...NOT_CALLED, hasCalled: true };

const callOf = (status: OutboundCallStatus, visitNumber = 2, executionId = "root-1") => ({
  ...{ executionId, status },
  step: { nodeId: "pay-action", visitNumber },
});

function setup(calls?: readonly ReturnType<typeof callOf>[]) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const outboundCalls =
    calls === undefined
      ? undefined
      : { findAllByTenantIdAndRootExecutionId: () => Promise.resolve(calls as never) };
  const lost = (underWay: readonly EffectUnderWay[] = [CALLED]) =>
    runLossKept(trees, ROOT, { underWay, succeeded: new Set() });
  return {
    ...{ trees, lost },
    hold: () => unsettledLossOf({ trees, outboundCalls }, STEP),
    unknown: () =>
      runLostEffectsOf(trees, ROOT, () => Promise.resolve({ succeeded: new Set<string>() })),
  };
}

describe("#1850: a failed step whose earlier run was lost", () => {
  it("no instance was lost in it: its failure is a failure", async () => {
    const { hold, lost } = setup();
    expect(await hold()).toBeUndefined();
    await lost([{ place: placeOf("root-1", ["pay-action", 1]), effect: EFFECT }]);
    expect(await hold()).toBeUndefined();
  });

  it("no call recorded: nobody knows, so the tree is held, by action and step", async () => {
    const { hold, lost } = setup([]);
    await lost();
    expect((await hold())?.message).toContain("pay-action of root-1 (step pay-action:2)");
  });

  it("a loss nobody could read may be of this step: held", async () => {
    const { hold, trees } = setup();
    await runLossKept(trees, ROOT, undefined);
    expect(await hold()).toBeDefined();
  });

  it.each([
    ["one that is pending", [callOf(Pending)]],
    ["one that completed", [callOf(Completed)]],
    ["one that failed and one that is pending", [callOf(Failed), callOf(Pending)]],
    ["a failed one of another visit", [callOf(Failed, 1)]],
    ["a failed one of another execution", [callOf(Failed, 2, "child-1")]],
  ])("its calls: %s: held", async (_what, calls) => {
    const { hold, lost } = setup(calls);
    await lost();
    expect(await hold()).toBeDefined();
  });

  it("every call of it is recorded as not carried out: no hold, and nothing is unknown when the tree ends", async () => {
    const { hold, lost, unknown } = setup([callOf(Failed), callOf(Failed), callOf(Pending, 1)]);
    await lost();
    expect(await unknown()).toEqual([{ ...EFFECT, run: 1 }]);
    expect(await hold()).toBeUndefined();
    expect(await unknown()).toEqual([]);
  });

  it.each([
    { what: "a run lost before it had recorded a call", losses: [NOT_CALLED] },
    { what: "one lost so after one that had", losses: [CALLED, NOT_CALLED] },
    { what: "one that had after one lost so", losses: [NOT_CALLED, CALLED] },
    { what: "two that had: the call may be of one of them only", losses: [CALLED, CALLED] },
  ])("every call failed, but $what: held", async ({ losses }) => {
    const { hold, lost } = setup([callOf(Failed)]);
    for (const loss of losses) await lost([loss]);
    expect(await hold()).toBeDefined();
  });

  it("every call failed, but another loss nobody could read may be of this step: held", async () => {
    const { hold, lost, trees } = setup([callOf(Failed)]);
    await lost();
    await runLossKept(trees, ROOT, undefined);
    expect(await hold()).toBeDefined();
  });

  it("the hold was raised and lifted: the next failure goes its way", async () => {
    const { hold, lost, trees } = setup();
    await lost();
    expect(await hold()).toBeDefined();
    await markEffectsTold({ trees, tree: TREE });
    expect(await hold()).toBeUndefined();
  });

  it("lost once more after the lift: held again, and named once", async () => {
    const { hold, lost, trees } = setup();
    await lost();
    await hold();
    await markEffectsTold({ trees, tree: TREE });
    await lost();
    expect((await hold())?.message.match(/step pay-action:2/g)).toHaveLength(1);
    await markEffectsTold({ trees, tree: TREE });
    expect(await hold()).toBeUndefined();
  });

  it("known not to have taken effect, then lost once more: unknown when the tree ends", async () => {
    const { hold, lost, unknown } = setup([callOf(Failed)]);
    await lost();
    expect(await hold()).toBeUndefined();
    await lost();
    expect(await unknown()).toMatchObject([EFFECT]);
  });

  it("another hold is raised while this one is found: its mark tells nothing of a step not held yet", async () => {
    const { hold, lost, trees } = setup();
    await lost();
    const save = trees.saveIfAbsentInTree.bind(trees);
    vi.spyOn(trees, "saveIfAbsentInTree").mockImplementationOnce(async (...entry) => {
      const isKept = await save(...entry);
      await markEffectsTold({ trees, tree: TREE });
      return isKept;
    });
    expect(await hold()).toBeDefined();
  });
});

describe("money-join #2: EffectUndone ownership uses the winning attempt's maker", () => {
  const undoneError = () => {
    const error = new Error("undone");
    noteEffectUndoTarget(error, { kind: "outbound", key: { name: "pay" } as never });
    return error;
  };

  const setupUndone = async (record: {
    executionId: string;
    attempt: number;
    attemptOwner: string;
    undoState: EffectUndoState;
  }) => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await runLossKept(trees, ROOT, { underWay: [NOT_CALLED], succeeded: new Set() });
    const outboundCalls = {
      findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]),
      findByKey: () =>
        Promise.resolve({
          ...record,
          step: { nodeId: "pay-action", visitNumber: 2 },
          reliedBy: undefined,
        } as never),
    };
    return unsettledLossOf({ trees, outboundCalls }, { ...STEP, error: undoneError() });
  };

  it("B won attempt 2 (record.executionId is A) and undid it -> not held, loss settled", async () => {
    const ownerB = mintedOwner({ executionId: "other-b", nodeId: "pay-action", visitNumber: 1 });
    expect(
      await setupUndone({
        executionId: "root-1",
        attempt: 2,
        attemptOwner: ownerB,
        undoState: EffectUndoState.Begun,
      }),
    ).toBeUndefined();
  });

  it.each([EffectUndoState.Begun, EffectUndoState.Refused])(
    "A won attempt 2 (record.executionId is B) and undoState=%s -> held, never settled silently",
    async (undoState) => {
      const ownerA = mintedOwner({ executionId: "root-1", nodeId: "pay-action", visitNumber: 2 });
      expect(
        await setupUndone({
          executionId: "other-b",
          attempt: 2,
          attemptOwner: ownerA,
          undoState,
        }),
      ).toBeDefined();
    },
  );
});
