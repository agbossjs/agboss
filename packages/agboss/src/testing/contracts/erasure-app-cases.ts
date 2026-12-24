import { expect } from "vitest";
import { OUT_OF_ORDER } from "../../app/checkpoint-keys.js";
import { eraseDataIn } from "../../app/erase-data.js";
import { EraseStatus } from "../../app/erase-types.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  type ExecutionControl,
} from "../../app/execution-control.js";
import { markedInterruptOf, markedInterruptStrictOf } from "../../app/interrupt-requests.js";
import { OrderedCheckpointSaver } from "../../app/leased-checkpointer.js";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import { ms } from "../../units/index.js";
import type { ErasureCase } from "./erasure-cases.js";
import { SUBJECTS, type ErasureContractTarget, type RawRow, type Subject } from "./erasure-data.js";
import { plantAll } from "./erasure-plant.js";
import { hitsOf } from "./erasure-sweep.js";
import { expectNone, inWorld, treeCanaries, where } from "./erasure-world.js";
import { emptyCheckpoint } from "../../langchain-adapter/checkpoints.js";

/**
 * The cases of the erasure contract that need the application's layer over the stores (#1472, decisions 25 and 46): the
 * saver the loop writes through when the host's clock steps back, an undo that has not drained when a request opens its
 * block, and the cancel mark a lease take reads (#1238).
 */

/** A control that tells every tree is still `status` and cancels nothing: an undo under way, or over. */
const controlAt = (
  status: () => DurableExecutionStatus.Running | DurableExecutionStatus.Cancelled,
): ExecutionControl => ({
  claimExecutionId: () => Promise.resolve(true),
  cancelExecution: () => Promise.resolve(ExecutionCancelOutcome.Requested),
  executionStateOf: () => Promise.resolve({ status: status() }),
});

const sentinelsOf = (rows: readonly RawRow[]): number =>
  rows.filter((row) => Object.values(row.cells).some((text) => text === OUT_OF_ORDER)).length;

/** A checkpoint of `subject`'s tree whose id sorts below every id the plan wrote (the host's clock stepped back). */
const backward = (subject: Subject) => ({
  config: {
    configurable: {
      thread_id: subject.rootExecutionId,
      checkpoint_ns: "",
      tenant_id: subject.tenantId,
      root_execution_id: subject.rootExecutionId,
    },
  },
  checkpoint: { ...emptyCheckpoint(), id: "00000000-backward" },
});

const sentinelCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a backward step of the host's clock on a non-default tenant writes the out-of-order sentinel under that tenant: its erasure takes it, the other tenant's stays",
  run: () =>
    inWorld(target, async (world) => {
      const saver = world.world.stores.checkpointer;
      if (saver === undefined) {
        expect(saver).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      const ordered = new OrderedCheckpointSaver(saver);
      for (const subject of SUBJECTS.filter((one) => one.ownerId === "o-1")) {
        const { config, checkpoint } = backward(subject);
        await ordered.put(
          config,
          checkpoint,
          { source: "loop", step: 0, parents: {} },
          { messages: 1 },
        );
      }
      expect(sentinelsOf(await world.world.rawRows()), "one sentinel per stepped-back tree").toBe(
        2,
      );
      await eraseDataIn(world.surface(), { tenantId: "t-a" });
      expect(sentinelsOf(await world.world.rawRows()), "the erased tenant's sentinel is gone").toBe(
        1,
      );
      // the instance that stepped back is frozen in its next write and thaws after the erasure
      const [first] = SUBJECTS;
      if (first === undefined) throw new Error("no subject");
      const late = backward(first);
      await ordered
        .put(
          late.config,
          { ...late.checkpoint, id: "00000000-later" },
          { source: "loop", step: 0, parents: {} },
          { messages: 1 },
        )
        .catch(() => undefined);
      expect(
        sentinelsOf(await world.world.rawRows()),
        "a thawed write brings no sentinel back",
      ).toBe(1);
    }),
});

const undoCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an undo that has not drained fails the request closed — nothing erased, the block kept — and abandonUndo goes on and reports the tree",
  run: () =>
    inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      let status: DurableExecutionStatus.Running | DurableExecutionStatus.Cancelled =
        DurableExecutionStatus.Running;
      const surface = { ...world.surface(), control: controlAt(() => status) };
      const gone = treeCanaries(world.ledger, (who) => who.startsWith("t-a/"));
      const stuck = await eraseDataIn(surface, { tenantId: "t-a" }, { undoDrainTimeout: ms(0) });
      expect(stuck.status).toBe(EraseStatus.BlockedByUndo);
      expect(stuck.unfinishedUndo).toStrictEqual(["root-t-a-o-1", "root-t-a-o-2"]);
      const held = await world.world.rawRows();
      expect(hitsOf(held, gone).length, "nothing was erased").toBeGreaterThan(0);
      await expect(
        world.world.stores.leases.claimExecutionId({
          executionId: "after-block",
          tenantId: "t-a",
          ownerId: "o-1",
          threadId: "th",
        }),
        "the block is kept while the request waits",
      ).rejects.toBeInstanceOf(ErasureInProgressError);
      // the refused request's runner lease is over: another call takes the job over
      await world.clock.advance("61s");
      const abandoning = eraseDataIn(
        surface,
        { tenantId: "t-a" },
        { undoDrainTimeout: ms(0), abandonUndo: true },
      );
      // it answers one lease after the last mark: whoever still held a tree has stopped by then
      const isAnswered = { is: false };
      const settled = abandoning.finally(() => {
        isAnswered.is = true;
      });
      while (!isAnswered.is) await world.clock.advance("1s");
      const abandoned = await settled;
      expect(abandoned.status).toBe(EraseStatus.Completed);
      expect(abandoned.unfinishedUndo).toStrictEqual(["root-t-a-o-1", "root-t-a-o-2"]);
      expectNone(where(hitsOf(await world.world.rawRows(), gone)), "left after abandonUndo");
      status = DurableExecutionStatus.Cancelled;
    }),
});

const drainedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a request that was refused for an undo is asked again once the undo has drained: it completes with no abandonUndo",
  run: () =>
    inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      let status: DurableExecutionStatus.Running | DurableExecutionStatus.Cancelled =
        DurableExecutionStatus.Running;
      const surface = { ...world.surface(), control: controlAt(() => status) };
      const options = { undoDrainTimeout: ms(0) };
      expect((await eraseDataIn(surface, { tenantId: "t-a" }, options)).status).toBe(
        EraseStatus.BlockedByUndo,
      );
      status = DurableExecutionStatus.Cancelled;
      await world.clock.advance("61s");
      const done = await eraseDataIn(surface, { tenantId: "t-a" }, options);
      expect(done.status).toBe(EraseStatus.Completed);
      expect(done.unfinishedUndo).toStrictEqual([]);
      const gone = treeCanaries(world.ledger, (who) => who.startsWith("t-a/"));
      expectNone(where(hitsOf(await world.world.rawRows(), gone)), "left after the undo drained");
    }),
});

const markCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "#1238: a cancel mark that cannot be read at a lease take is an error, never no mark; a sweep's look reads it as none",
  run: () =>
    inWorld(target, async (world) => {
      const [subject] = SUBJECTS;
      if (subject === undefined) throw new Error("no subject");
      await plantAll(world.world.stores, world.ledger);
      const failing = {
        markedOf: () => Promise.reject(new Error("the store lost the answer")),
      };
      const tree = { tenantId: subject.tenantId, rootExecutionId: subject.rootExecutionId };
      await expect(markedInterruptStrictOf(failing, tree)).rejects.toThrow("lost the answer");
      expect(await markedInterruptOf(failing, tree)).toBeUndefined();
      await world.world.stores.leases.requestCancel(tree);
      const real = { markedOf: (one: typeof tree) => world.world.stores.leases.markedOf(one) };
      expect(
        (await markedInterruptStrictOf(real, tree))?.kind,
        "the mark that can be read",
      ).toBeDefined();
    }),
});

/** The cases that need the application's layer. */
export const erasureAppCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  sentinelCase(target),
  undoCase(target),
  drainedCase(target),
  markCase(target),
];
