import type { Subject } from "./erasure-data.js";
import {
  REFUSED_RECORD_WRITERS,
  type RefusedWriter,
  type ThawedWriter,
} from "./erasure-late-records.js";
import { REFUSED_RUN_WRITERS } from "./erasure-late-runs.js";
import { LATE_WRITES, type PlantedRow, type RowKeys } from "./tree-data-probe-writers.js";
import { CanaryLedger } from "./erasure-data.js";

/**
 * One list of the writes a tree that is gone refuses by name (#1471, #1689), read by two contracts: the erasure contract writes
 * each after the tree was erased, the tree data probe contract writes each while the tree's fence row is being collected.
 */

const keysOf = ({ tenantId, ownerId, threadId, rootExecutionId }: Subject): RowKeys => ({
  ...{ tenantId, ownerId, threadId, root: rootExecutionId },
  child: `${rootExecutionId}/late-child`,
});

/** The payload writers of a tree the probe contract plants, as writes of an erased tree. */
export const REFUSED_TREE_WRITERS: readonly RefusedWriter[] = LATE_WRITES.map((row) => ({
  name: `a write of ${row.store} (${row.collection})`,
  storeOf: (stores) => stores[row.store],
  writeOf: ({ stores, subject }: ThawedWriter) =>
    Promise.resolve(() => row.plant(stores, keysOf(subject))),
}));

const markedOf =
  (store: PlantedRow["store"]) =>
  (writer: RefusedWriter): PlantedRow => ({
    ...{ store, collection: writer.name, foundBy: [] },
    plant: async (stores, { tenantId, ownerId, threadId, root }) => {
      if (writer.storeOf(stores) === undefined) return;
      const subject = { tenantId, ownerId, threadId, rootExecutionId: root };
      const write = await writer.writeOf({ stores, subject, ledger: new CanaryLedger("late~") });
      await write();
    },
  });

/** Every write the probe contract makes under the mark: the payload writers of a tree, and those the erasure contract races. */
export const WRITES_UNDER_THE_MARK: readonly PlantedRow[] = [
  ...LATE_WRITES,
  ...REFUSED_RECORD_WRITERS.map(markedOf("records")),
  ...REFUSED_RUN_WRITERS.map((writer, at) =>
    markedOf(at === 0 ? "pausedExecutions" : "a2aTasks")(writer),
  ),
];
