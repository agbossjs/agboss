import { expect } from "vitest";
import { InterruptMode } from "../../app/interrupt-types.js";
import { ExecutionPauseFencedError } from "../../app/lease-stopped.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { ClusterFenceRows } from "../../infrastructure/cluster-fence-rows.js";
import { BeginUndoAnswer, UndoState, type UndoLease } from "../../infrastructure/execution-undo.js";
import { seconds } from "../../units/index.js";
import {
  callerOf,
  CHILD,
  marked,
  OTHER,
  PART,
  takenBy,
  TREE,
  WHOLE,
  type Case,
  type Instances,
} from "./execution-lease-undo-data.js";

const leaseOver: Case = {
  name: "a lease that is over answers LeaseLost and false, for a new undo and a begun one, and writes nothing: released, expired, another token, another holder, another tree's, none",
  run: async ({ clock, first, second }: Instances): Promise<void> => {
    const held = await takenBy(first);
    const lease = callerOf(held);
    await first.beginUndo(TREE, lease, PART);
    const foreign = await takenBy(second, "root-2");
    const over = async (caller: UndoLease): Promise<void> => {
      for (const undo of [PART, OTHER])
        expect(await first.beginUndo(TREE, caller, undo)).toBe(BeginUndoAnswer.LeaseLost);
      expect(await first.finishUndo(TREE, caller, PART.undoId)).toBe(false);
      await marked(second, { [PART.undoId]: UndoState.Begun });
    };

    await over({ ...lease, token: lease.token + 1 });
    await over({ ...lease, holderInstanceId: foreign.holderInstanceId });
    await over(callerOf(foreign));
    await over({ ...lease, leaseExecutionId: "never-leased" });
    await clock.advance(seconds(31));
    // A cluster store mirrors its lease with CLUSTER_LEASE_EXPIRY, like every other fenced write:
    // expiry is seen once a takeover mirrors a higher token (checked immediately below).
    if (!(first instanceof ClusterFenceRows)) await over(lease);
    const next = await takenBy(second);
    await over(lease);
    await second.release(next);
    await over(callerOf(next));
    const last = await takenBy(first);
    await first.retire(last);
    await over(callerOf(last));
  },
};

const childsLease: Case = {
  name: "a child a worker runs undoes a part under its own lease, whoever holds the root's or nobody; the whole tree's undo under it is refused as the caller's mistake",
  run: async ({ first, second }: Instances): Promise<void> => {
    await first.claimExecutionId({ executionId: TREE.rootExecutionId, tenantId: TREE.tenantId });
    await first.claimExecutionId({
      executionId: CHILD,
      tenantId: TREE.tenantId,
      rootExecutionId: TREE.rootExecutionId,
    });
    const root = await takenBy(first);
    const child = callerOf(await takenBy(second, CHILD));

    expect(await second.beginUndo(TREE, child, PART)).toBe(BeginUndoAnswer.Begun);
    await first.release(root);
    expect(await second.finishUndo(TREE, child, PART.undoId)).toBe(true);
    expect(await second.beginUndo(TREE, child, OTHER)).toBe(BeginUndoAnswer.Begun);

    await expect(second.beginUndo(TREE, child, WHOLE)).rejects.toBeInstanceOf(TypeError);
    await marked(first, { [OTHER.undoId]: UndoState.Begun });
  },
};

const pauseFences: Case = {
  name: "an Immediate pause refuses the fenced holder's undo and a child's by the root's token, not the child's; the next token above the fence begins it",
  run: async ({ first, second }: Instances): Promise<void> => {
    await first.claimExecutionId({
      executionId: CHILD,
      tenantId: TREE.tenantId,
      rootExecutionId: TREE.rootExecutionId,
    });
    // the child's token above the root's: it must not be what is compared
    await second.release(await takenBy(second, CHILD));
    const child = callerOf(await takenBy(second, CHILD));
    const root = await takenBy(first);
    await second.requestPause(TREE, { mode: InterruptMode.Immediate });

    for (const caller of [callerOf(root), child]) {
      await expect(first.beginUndo(TREE, caller, PART)).rejects.toBeInstanceOf(
        ExecutionPauseFencedError,
      );
      await expect(first.finishUndo(TREE, caller, PART.undoId)).rejects.toBeInstanceOf(
        ExecutionPauseFencedError,
      );
    }
    await marked(second, {});

    await second.unpause(TREE);
    await first.release(root);
    const next = callerOf(await takenBy(first));
    expect(await first.beginUndo(TREE, next, PART)).toBe(BeginUndoAnswer.Begun);
    expect(await second.beginUndo(TREE, child, OTHER)).toBe(BeginUndoAnswer.Begun);
  },
};

const erasedRefuses: Case = {
  name: "an erased tree refuses both with ExecutionError.Erased, whatever the lease, and its marks stay",
  run: async ({ first, second }: Instances): Promise<void> => {
    const lease = callerOf(await takenBy(first));
    await first.beginUndo(TREE, lease, PART);
    await second.markErased(TREE);

    for (const caller of [lease, { ...lease, token: lease.token + 1 }]) {
      await expect(first.beginUndo(TREE, caller, OTHER)).rejects.toBeInstanceOf(
        ExecutionError.Erased,
      );
      await expect(first.finishUndo(TREE, caller, PART.undoId)).rejects.toBeInstanceOf(
        ExecutionError.Erased,
      );
    }
    await marked(second, { [PART.undoId]: UndoState.Begun });
  },
};

const otherTenant: Case = {
  name: "another tenant's tree with the same root id keeps its own undos and its own stop",
  run: async ({ first, second }: Instances): Promise<void> => {
    const theirs = { ...TREE, tenantId: "acme" };
    const lease = callerOf(await takenBy(first));
    await first.beginUndo(TREE, lease, WHOLE);

    expect(await second.requestStop(theirs, InterruptMode.AfterStep)).toBe(true);
    expect((await second.markedOf(theirs)).undos).toBeUndefined();
    expect(await second.beginUndo(theirs, lease, PART)).toBe(BeginUndoAnswer.LeaseLost);
  },
};

/**
 * Who may begin and finish an undo: checked before what the row answers — the erasure, the caller's own lease of this very
 * tree, the fence of a pause.
 */
export const LEASE_UNDO_CALLER_CASES: readonly Case[] = [
  ...[leaseOver, childsLease, pauseFences, erasedRefuses, otherTenant],
];
