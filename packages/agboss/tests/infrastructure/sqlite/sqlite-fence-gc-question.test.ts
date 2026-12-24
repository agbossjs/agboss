/**
 * #1689 (review of the fence GC): the question the stores are asked is read in the transaction that marks the tree. An
 * execution claimed between the two — its history and files are found by its own id alone — would be missing from it: the
 * stores would answer "nothing" and the row that locates its data would go.
 */
import { expect, it, vi } from "vitest";
import { deleteCollectableFences } from "../../../src/infrastructure/sqlite/sqlite-fence-gc.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import type { ProbedTree } from "../../../src/infrastructure/tree-data-probe.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { days, seconds } from "../../../src/units/index.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const TENANT = "default";

it("#1689: every execution claimed before the tree is marked is in the question, whichever step of the sweep it lands between", async () => {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(clock),
    applicationOn("a", "instance-1"),
  );
  await leases.claimExecutionId({
    ...{ tenantId: TENANT, executionId: "root", rootExecutionId: "root" },
    ...{ ownerId: "o", threadId: "t" },
  });
  const lease = await leases.acquire(TENANT, "root", seconds(30));
  if (lease === undefined) throw new Error("a free lease");
  await leases.release(lease);
  await clock.advance(days(1));
  await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () => Promise.resolve(true));

  const { database } = connection;
  const isMarked = (): boolean =>
    database
      .prepare("SELECT 1 FROM execution_ids WHERE execution_id = 'root' AND fence_collected > 0")
      .get() !== undefined;
  const claimed = ["root"];
  let wasMarked = false;
  const serve = connection.serve.bind(connection);
  // another instance claims a child of the tree before each step the sweep makes, until the tree is marked
  vi.spyOn(connection, "serve").mockImplementation(async (work) => {
    if (!wasMarked) {
      const id = `root/late-${String(claimed.length)}`;
      database
        .prepare(
          "INSERT INTO execution_ids (execution_id, tenant_id, root_execution_id) VALUES (?, ?, 'root')",
        )
        .run(id, TENANT);
      claimed.push(id);
    }
    const result = await serve(work);
    wasMarked ||= isMarked();
    return result;
  });
  const asked: ProbedTree[] = [];

  await deleteCollectableFences(connection, {
    cutoff: clock.now(),
    now: () => clock.now(),
    limit: 10,
    cursor: {},
    holdsData: (trees) => {
      asked.push(...trees);
      return Promise.resolve(trees.map(() => true));
    },
  });

  // every claim above was made before the mark: none of them is missing
  expect(claimed.length).toBeGreaterThan(1);
  expect(asked.map((tree) => tree.executionIds.toSorted())).toEqual([claimed.toSorted()]);
});
