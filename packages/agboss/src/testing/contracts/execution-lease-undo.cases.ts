import { expect } from "vitest";
import { InterruptMode } from "../../app/interrupt-types.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { BeginUndoAnswer, UndoScope, UndoState } from "../../infrastructure/execution-undo.js";
import { seconds } from "../../units/index.js";
import {
  callerOf,
  marked,
  OTHER,
  PART,
  takenBy,
  TREE,
  WHOLE,
  type Case,
  type Instances,
} from "./execution-lease-undo-data.js";

const heldTree = (store: ExecutionLeaseRepository): Promise<unknown> =>
  store.raiseFrameworkHold(TREE, { reason: HoldReason.EffectOutcomeUnknown });

const beginsOnce: Case = {
  name: "an undo begins once: the same undoId answers Begun again and is one entry, on every instance; nothing begun, the marks name no undos",
  run: async ({ first, second }: Instances): Promise<void> => {
    await marked(first, {});
    const lease = callerOf(await takenBy(first));

    expect(await first.beginUndo(TREE, lease, PART)).toBe(BeginUndoAnswer.Begun);
    expect(await second.beginUndo(TREE, lease, PART)).toBe(BeginUndoAnswer.Begun);

    expect((await second.markedOf(TREE)).undos).toEqual([{ ...PART, state: UndoState.Begun }]);
  },
};

const stopFirst: Case = {
  name: "a stop accepted first: no undo begins, of a part or of the whole tree; a cancel beside the stop, marked before or after it, lets them begin",
  run: async ({ first, second }: Instances): Promise<void> => {
    const lease = callerOf(await takenBy(first));
    expect(await second.requestStop(TREE, InterruptMode.AfterStep)).toBe(true);

    expect(await first.beginUndo(TREE, lease, PART)).toBe(BeginUndoAnswer.Stopped);
    expect(await first.beginUndo(TREE, lease, WHOLE)).toBe(BeginUndoAnswer.Stopped);
    await marked(second, {});

    await second.requestCancel(TREE);
    expect(await first.beginUndo(TREE, lease, WHOLE)).toBe(BeginUndoAnswer.Begun);
    await marked(second, { [WHOLE.undoId]: UndoState.Begun });
  },
};

const partThenStop: Case = {
  name: "a part begun before a stop: the stop is accepted, the part goes on after a takeover too, and no other undo begins",
  run: async ({ clock, first, second }: Instances): Promise<void> => {
    const lease = callerOf(await takenBy(first));
    await first.beginUndo(TREE, lease, PART);

    expect(await second.requestStop(TREE, InterruptMode.Immediate)).toBe(true);
    expect(await first.beginUndo(TREE, lease, OTHER)).toBe(BeginUndoAnswer.Stopped);
    await clock.advance(seconds(31));
    const next = callerOf(await takenBy(second));

    expect(await second.beginUndo(TREE, next, PART)).toBe(BeginUndoAnswer.Begun);
    expect(await second.beginUndo(TREE, next, WHOLE)).toBe(BeginUndoAnswer.Stopped);
    expect(await second.finishUndo(TREE, next, PART.undoId)).toBe(true);
    await marked(first, { [PART.undoId]: UndoState.Finished });
  },
};

const treeRefusesStop: Case = {
  name: "the whole tree's undo begun or finished refuses a stop: false, and no stop is marked",
  run: async ({ first, second }: Instances): Promise<void> => {
    const lease = callerOf(await takenBy(first));
    await first.beginUndo(TREE, lease, WHOLE);

    expect(await second.requestStop(TREE, InterruptMode.Immediate)).toBe(false);
    await first.finishUndo(TREE, lease, WHOLE.undoId);
    expect(await second.requestStop(TREE, InterruptMode.AfterStep)).toBe(false);

    expect(await second.stopOf(TREE)).toBeUndefined();
    await marked(second, { [WHOLE.undoId]: UndoState.Finished });
  },
};

const heldStopIsFinal: Case = {
  name: "a stop of a held tree is accepted whatever undo has begun, and is final: every undo answers Stopped, with a cancel too, and none is finished",
  run: async ({ first, second }: Instances): Promise<void> => {
    const held = await takenBy(first);
    await first.beginUndo(TREE, callerOf(held), PART);
    await first.beginUndo(TREE, callerOf(held), WHOLE);
    await heldTree(first);

    expect(await second.requestStop(TREE, InterruptMode.AfterStep)).toBe(true);
    await second.requestCancel(TREE);

    const undos = { [PART.undoId]: UndoState.Begun, [WHOLE.undoId]: UndoState.Begun };
    await marked(first, undos, true);
    // the hold fenced the token of before: the next holder asks under a new one
    await first.release(held);
    const next = callerOf(await takenBy(second));
    for (const undo of [PART, WHOLE, OTHER])
      expect(await second.beginUndo(TREE, next, undo)).toBe(BeginUndoAnswer.Stopped);
    expect(await second.finishUndo(TREE, next, PART.undoId)).toBe(true);
    await marked(first, undos, true);
  },
};

const stoppedThenHeld: Case = {
  name: "a stop accepted before the hold and asked again while the tree is held becomes final; one asked once a lift is latched does not, and the whole tree's undo refuses it",
  run: async ({ first, second }: Instances): Promise<void> => {
    await second.requestStop(TREE, InterruptMode.Immediate);
    await heldTree(first);
    await marked(first, {});
    expect(await second.requestStop(TREE, InterruptMode.AfterStep)).toBe(true);
    await marked(first, {}, true);

    const other = { ...TREE, rootExecutionId: "root-2" };
    const lease = callerOf(await takenBy(first, other.rootExecutionId));
    await first.beginUndo(other, lease, WHOLE);
    await first.raiseFrameworkHold(other, { reason: HoldReason.EffectOutcomeUnknown });
    await first.latchHoldLift(other);
    expect(await second.requestStop(other, InterruptMode.AfterStep)).toBe(false);
    expect((await second.markedOf(other)).isHeldStop).toBeUndefined();
  },
};

const finishes: Case = {
  name: "a finished part with no stop leaves the row empty, with a cancel too; one never begun or finished before changes nothing",
  run: async ({ first, second }: Instances): Promise<void> => {
    const lease = callerOf(await takenBy(first));
    await second.requestCancel(TREE);
    for (const undo of [PART, OTHER]) {
      await first.beginUndo(TREE, lease, undo);
      expect(await first.finishUndo(TREE, lease, undo.undoId)).toBe(true);
      expect(await first.finishUndo(TREE, lease, undo.undoId)).toBe(true);
    }
    expect(await first.finishUndo(TREE, lease, WHOLE.undoId)).toBe(true);
    await marked(second, {});

    await second.requestStop(TREE, InterruptMode.AfterStep);
    await first.beginUndo(TREE, lease, WHOLE);
    await first.finishUndo(TREE, lease, WHOLE.undoId);
    expect(await first.beginUndo(TREE, lease, WHOLE)).toBe(BeginUndoAnswer.Begun);
    await marked(second, { [WHOLE.undoId]: UndoState.Finished });
  },
};

const ROUNDS = 25;

const raced: Case = {
  name: "an undo and a stop at once, round after round: one of the two came first — begun and stopped after it, or stopped; the whole tree's undo and a stop never both hold",
  run: async ({ first, second }: Instances): Promise<void> => {
    for (const undo of [PART, WHOLE])
      for (let round = 0; round < ROUNDS; round += 1) {
        const tree = { ...TREE, rootExecutionId: `${undo.scope}-${String(round)}` };
        const lease = callerOf(await takenBy(first, tree.rootExecutionId));

        const [answer, isStopped] = await Promise.all([
          first.beginUndo(tree, lease, undo),
          second.requestStop(tree, InterruptMode.AfterStep),
        ]);

        const isBegun = answer === BeginUndoAnswer.Begun;
        const { undos, stop } = await second.markedOf(tree);
        expect(undos).toEqual(isBegun ? [{ ...undo, state: UndoState.Begun }] : undefined);
        expect(stop !== undefined).toBe(isStopped);
        expect(isStopped).toBe(undo.scope === UndoScope.Part || !isBegun);
      }
  },
};

/**
 * The undos on a tree's fence row (`beginUndo`, `finishUndo`), against its stop: one transaction on one row gives the beginning
 * of an undo and an accepted stop an order. The answers of `execution-undo.ts`, and what `markedOf` names.
 */
export const LEASE_UNDO_CASES: readonly Case[] = [
  ...[beginsOnce, stopFirst, partThenStop, treeRefusesStop, heldStopIsFinal, stoppedThenHeld],
  ...[finishes, raced],
];
