/**
 * #1689 (review of the fence GC): a file the released 0.1.3 wrote (stamp 108), holding a tree whose child on another instance
 * waits for a person, opened by this build and swept at once — the child had waited longer than the horizon already. Its
 * released lease is keyed by the child's id; the application's own "ended" is asked about its root, so the child is taken
 * again at its next token. No released build could have barred it before: neither 0.1.2 nor 0.1.3 keeps a lease's end.
 */
import { describe, expect, it } from "vitest";
import type { Infrastructure } from "../../../src/infrastructure/contracts.js";
import type { AssembledApplication } from "../../../src/application/assemble.js";
import { retentionSourcesOf } from "../../../src/application/retention-sources.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { openSqliteDatabase } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { stampOf } from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const TENANT = "default";
const RELEASED_013 = 108;

/** The leases of a file at `path`, as the instance `instanceId` opens it. */
const leasesAt = (path: string, clock: VirtualClock, instanceId: string) => {
  const connection = connectionTo(path);
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(clock),
    applicationOn("a", instanceId),
  );
  return { connection, leases };
};

/** Two trees, each a root and a child whose leases were released, in a file with the shape and the stamp of 0.1.3. */
async function fileOf013(clock: VirtualClock): Promise<string> {
  const path = temporarySqlitePath();
  const { connection, leases } = leasesAt(path, clock, "old");
  for (const root of ["waiting", "answered"])
    for (const executionId of [root, `${root}/child`]) {
      await leases.claimExecutionId({
        tenantId: TENANT,
        executionId,
        rootExecutionId: root,
        ownerId: "o",
        threadId: `thread-of-${root}`,
      });
      const lease = await leases.acquire(TENANT, executionId, seconds(30));
      if (lease === undefined) throw new Error("a free lease");
      await leases.release(lease);
    }
  connection.onDestroy();
  const old = openSqliteDatabase(path);
  old.exec("DROP INDEX agboss_tree_fences_lease_ended");
  old.exec("DROP INDEX execution_leases_ended");
  old.exec("DROP INDEX execution_ids_fence_marks");
  old.exec("ALTER TABLE agboss_tree_fences DROP COLUMN lease_ended_at");
  old.exec("ALTER TABLE execution_ids DROP COLUMN ended_token");
  old.exec("ALTER TABLE execution_ids DROP COLUMN fence_collected");
  old.exec("DROP TABLE root_execution_queue");
  old.prepare("UPDATE agboss_schema SET version = ? WHERE id = 1").run(RELEASED_013);
  expect(stampOf(old)).toBe(RELEASED_013);
  old.close();
  return path;
}

/** The application's own answer to "has this tree ended": only roots have a record, the one of `waiting` is paused. */
const endedTreesOver = (leases: SqliteExecutionLeaseRepository, clock: VirtualClock) => {
  const statuses: Readonly<Record<string, string>> = { waiting: "paused", answered: "answered" };
  const { endedTrees } = retentionSourcesOf(
    asFixture<Infrastructure>({
      records: {
        findByTenantIdAndRunId: (_tenant: string, id: string) =>
          Promise.resolve(
            statuses[id] === undefined ? undefined : { status: statuses[id], workflow: "w" },
          ),
      },
      executionLeases: leases,
      clock,
      // no root of these trees waits in the queue
      rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
      ...{ checkpointer: {}, a2aFiles: {}, a2aTasks: {} },
    }),
    asFixture<AssembledApplication>({
      ...{ workflows: [], schedules: [], endpoints: [], componentOptions: new Map() },
      ...{ auditLogRetention: hours(24), ledgerEntryRetention: hours(24) },
      pauseRecordRetention: hours(24),
    }),
  );
  if (endedTrees === undefined) throw new Error("the application sweeps ended trees");
  return endedTrees;
};

describe("#1689: a 0.1.3 file with a paused child, swept right after the upgrade", () => {
  it("the waiting tree's child keeps its lease and is taken at token 2; the answered tree's leases go", async () => {
    const clock = new VirtualClock();
    const path = await fileOf013(clock);
    await clock.advance(days(40));

    const { leases } = leasesAt(path, clock, "new");
    const { horizon, isEnded } = endedTreesOver(leases, clock);
    const cutoff = new Date(clock.now().getTime() - horizon);
    const gone = await leases.deleteEndedTreeMetadataBefore(cutoff, 10, isEnded);

    expect(gone.map(({ rootExecutionId }) => rootExecutionId).toSorted()).toEqual([
      "answered",
      "answered/child",
    ]);
    expect((await leases.acquire(TENANT, "waiting/child", seconds(30)))?.token).toBe(2);
    expect((await leases.acquire(TENANT, "waiting", seconds(30)))?.token).toBe(2);
    expect(await leases.acquire(TENANT, "answered/child", seconds(30))).toBeUndefined();
  });
});
