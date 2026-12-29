/**
 * #1689: the save of a root whose execution is over, by queues broken on purpose, on both built-in stores. Each wrong queue fails
 * the case that is about it, and the real stores pass every case.
 */
import { describe, expect, it } from "vitest";
import { InMemoryDatabase, treeKeyOf } from "../../../src/infrastructure/in-memory-database.js";
import type { EndedTree } from "../../../src/infrastructure/execution-audit-log.repository.js";
import { isErasable, type ErasureTarget } from "../../../src/infrastructure/execution-erasure.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../../../src/infrastructure/root-execution-queue.repository.js";
import type { EnqueueRootOutcome } from "../../../src/infrastructure/root-queue-results.js";
import type { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { outsideSqliteOperation } from "../../../src/infrastructure/sqlite/sqlite-served.js";
import type { HoldsDataOfEach } from "../../../src/infrastructure/tree-data-probe.js";
import { ROW_SWEPT } from "../../../src/infrastructure/tree-gone.js";
import { erasureEndedRootCases } from "../../../src/testing/contracts/erasure-collected-root.js";
import type {
  ErasureContractTarget,
  ErasureStores,
} from "../../../src/testing/contracts/erasure-data.js";
import { erasureErasedSlotCases } from "../../../src/testing/contracts/erasure-erased-slot.js";
import { erasureLiveRootCases } from "../../../src/testing/contracts/erasure-live-root.js";
import { erasureSweptRootCases } from "../../../src/testing/contracts/erasure-swept-root.js";
import { erasureWithdrawnRootCases } from "../../../src/testing/contracts/erasure-withdrawn-root.js";
import { TENANT } from "../../../src/testing/contracts/tree-data-probe-world.js";
import { sqliteErasureTarget } from "../../infrastructure/contracts/erasure-world.js";
import { inMemoryProbeTarget } from "../../infrastructure/contracts/in-memory-probe-world.js";
import { broken, overriding } from "./broken-stores.js";

type Save = (root: QueuedRootExecution) => Promise<EnqueueRootOutcome>;

type Saved = Pick<QueuedRootExecution, "tenantId" | "executionId">;

/** What the backend's own rows say of a root, and what a wrong queue does to them. */
interface Rows {
  /** Its lease was removed after its end. */
  readonly hasToken: (root: QueuedRootExecution) => boolean;
  /** Its tree is being, or was, collected. */
  readonly isMarked: (root: QueuedRootExecution) => boolean;
  /** Its id was claimed, by whomever. */
  readonly isClaimed: (root: QueuedRootExecution) => boolean;
  /** Takes the token, or both marks, away; gives back what puts them there again. */
  readonly without: (root: QueuedRootExecution, what: "token" | "both") => () => void;
  readonly seedFence: (root: QueuedRootExecution) => void;
  /** Its lease row is there and given back. */
  readonly isReleased: (root: QueuedRootExecution) => boolean;
  /** Its lease removed, whatever the queue holds. */
  readonly dropLease: (root: Saved) => void;
  /** Every paused root's row removed, its id told that the root is over. */
  readonly dropPaused: () => void;
  /** The root's row removed. */
  readonly dropRow: (root: Saved) => void;
  /** The payload of the root's row as it was. */
  readonly keepPayload: (root: QueuedRootExecution) => void;
}

const inMemoryRows = ({ leases }: ErasureStores): Rows => {
  const database: unknown = Reflect.get(leases, "database");
  if (!(database instanceof InMemoryDatabase)) throw new Error("not the in-memory lease store");
  const keyOf = (root: Saved) => treeKeyOf(root.tenantId, root.executionId);
  return {
    hasToken: (root) => database.treeEnds.get(keyOf(root))?.endedToken !== undefined,
    isMarked: (root) => (database.treeEnds.get(keyOf(root))?.collectedBy ?? -1) >= 0,
    isClaimed: (root) => database.executionIds.has(root.executionId),
    without: (root, what) => {
      const end = database.treeEnds.get(keyOf(root));
      if (end === undefined) return () => undefined;
      const { collectedBy } = end;
      const isKept = what === "token" && collectedBy !== undefined;
      if (isKept) database.treeEnds.set(keyOf(root), { collectedBy });
      else database.treeEnds.delete(keyOf(root));
      return () => database.treeEnds.set(keyOf(root), end);
    },
    seedFence: (root) => {
      if (!database.treeFences.has(keyOf(root))) database.treeFences.set(keyOf(root), {});
    },
    isReleased: (root) => database.executionLeases.get(keyOf(root))?.released === true,
    dropLease: (root) => {
      database.executionLeases.delete(keyOf(root));
      database.treeEnds.set(keyOf(root), { endedToken: 1 });
    },
    dropPaused: () => {
      for (const [key, { status }] of [...database.rootQueue])
        if (status === ExecutionRecordStatus.Paused) {
          database.rootQueue.delete(key);
          database.treeEnds.set(key, { endedToken: ROW_SWEPT });
        }
    },
    dropRow: (root) => {
      database.rootQueue.delete(keyOf(root));
    },
    keepPayload: (root) => {
      const row = database.rootQueue.get(keyOf(root));
      if (row !== undefined) database.rootQueue.set(keyOf(root), { ...row, payload: root.payload });
    },
  };
};

const sqliteRows = ({ leases }: ErasureStores): Rows => {
  const { database } = Reflect.get(leases, "connection") as SqliteConnection;
  const rowOf = ({ executionId }: QueuedRootExecution) =>
    database
      .prepare("SELECT ended_token, fence_collected FROM execution_ids WHERE execution_id = ?")
      .get(executionId);
  const write = database.prepare(
    "UPDATE execution_ids SET ended_token = ?, fence_collected = ? WHERE execution_id = ?",
  );
  return {
    hasToken: (root) => typeof rowOf(root)?.ended_token === "number",
    isMarked: (root) => Number(rowOf(root)?.fence_collected ?? -1) >= 0,
    isClaimed: (root) => rowOf(root) !== undefined,
    without: (root, what) => {
      const row = rowOf(root);
      if (row === undefined) return () => undefined;
      const { ended_token: token = null, fence_collected: mark = null } = row;
      write.run(null, what === "token" ? mark : null, root.executionId);
      return () => write.run(token, mark, root.executionId);
    },
    seedFence: ({ tenantId, executionId }) => {
      database
        .prepare(
          `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES (?, ?)
           ON CONFLICT (tenant_id, root_execution_id) DO NOTHING`,
        )
        .run(tenantId, executionId);
    },
    isReleased: ({ tenantId, executionId }) =>
      database
        .prepare(
          "SELECT released FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?",
        )
        .get(tenantId, executionId)?.released === 1,
    dropLease: ({ tenantId, executionId }) => {
      write.run(1, null, executionId);
      database
        .prepare("DELETE FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?")
        .run(tenantId, executionId);
    },
    dropPaused: () => {
      const { Paused } = ExecutionRecordStatus;
      const rows = database
        .prepare("DELETE FROM root_execution_queue WHERE status = ? RETURNING execution_id")
        .all(Paused);
      for (const row of rows) write.run(ROW_SWEPT, null, String(row.execution_id));
    },
    dropRow: ({ executionId }) => {
      database.prepare("DELETE FROM root_execution_queue WHERE execution_id = ?").run(executionId);
    },
    keepPayload: ({ executionId, payload }) => {
      database
        .prepare("UPDATE root_execution_queue SET payload = ? WHERE execution_id = ?")
        .run(payload, executionId);
    },
  };
};

type Broken = (rows: Rows, save: Save) => Save;

/** Both queues save in the call's own turn, so what is taken away is back before anything else runs. */
const savedWithout =
  (what: "token" | "both"): Broken =>
  (rows, save) =>
  (root) => {
    const back = rows.without(root, what);
    const outcome = save(root);
    back();
    return outcome;
  };

const seeding: Broken = (rows, save) => async (root) => {
  const outcome = await save(root);
  if (outcome.kind === "ended") rows.seedFence(root);
  return outcome;
};

/** The marks are read, and the row written some turns later without another look at them. */
const unlocked: Broken = (rows, save) => async (root) => {
  if (rows.isMarked(root)) return save(root);
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  return savedWithout("both")(rows, save)(root);
};

const answeredWhen =
  (isOver: (rows: Rows, root: QueuedRootExecution) => boolean): Broken =>
  (rows, save) =>
  (root) =>
    isOver(rows, root) ? Promise.resolve({ kind: "ended" }) : save(root);

const COLLECTED = "or of one being collected";
const LEASELESS = "whose lease was removed";
const ERASED = "that was erased";
const RACED = "while its tree is collected";

const marksFirst = answeredWhen((rows, root) => rows.isMarked(root));
const endFirst = answeredWhen((rows, root) => rows.hasToken(root));

const WRONG: readonly (readonly [string, Broken, string])[] = [
  ["does not look whether the root ended", savedWithout("both"), COLLECTED],
  ["knows only the trees that are collected", savedWithout("token"), LEASELESS],
  ["leaves a fence row behind its refusal", seeding, COLLECTED],
  ["reads the marks before the write's own transaction", unlocked, RACED],
  ["looks at the marks before the root's own row", marksFirst, COLLECTED],
  ["looks at the end before the erasure", endFirst, ERASED],
];

const LIVE = ["not begun", "running", "parked", "held", "waiting between two claims"];

describe.each([
  { target: inMemoryProbeTarget(), rowsOf: inMemoryRows },
  { target: sqliteErasureTarget(), rowsOf: sqliteRows },
])("#1689: a root saved after its execution ended ($target.name)", ({ target, rowsOf }) => {
  const casesOf = (of: ErasureContractTarget) => [
    ...erasureEndedRootCases(of),
    ...erasureLiveRootCases(of),
    ...erasureSweptRootCases(of),
    ...erasureWithdrawnRootCases(of),
    ...erasureErasedSlotCases(of),
  ];
  const expectCaught = async (wrong: ErasureContractTarget, about: string) => {
    const found = casesOf(wrong).filter(({ name }) => name.includes(about));
    expect(found).toHaveLength(1);
    await expect(found[0]?.run()).rejects.toThrow("expected");
  };
  const caught = (change: Broken, about: string) => {
    const wrong = broken(target, (stores) => {
      const { rootQueue } = stores;
      if (rootQueue === undefined) throw new Error("the set has no root queue");
      const wrongly = change(rowsOf(stores), (root) => rootQueue.enqueue(root));
      // a case saves from inside a sweep too: the wrong queue's own statements are none of the sweep's
      const enqueue: Save = (root) => outsideSqliteOperation(() => wrongly(root));
      return { ...stores, rootQueue: overriding(rootQueue, "enqueue", enqueue) };
    });
    return expectCaught(wrong, about);
  };

  for (const { name, run } of casesOf(target)) it(name, run);

  it.each(WRONG)("a queue that %s is caught", (_, change, about) => caught(change, about));

  const claimedIsEnded = answeredWhen((rows, root) => rows.isClaimed(root));
  it.each(LIVE)("a queue that takes a root that is %s for ended is caught", (state) =>
    caught(claimedIsEnded, `a root that is ${state} is never`),
  );

  const releasedIsEnded = answeredWhen((rows, root) => rows.isReleased(root));
  it.each(["parked", "held", "waiting between two claims"])(
    "a queue that takes a lease given back for the end is caught by a root that is %s",
    (state) => caught(releasedIsEnded, `a root that is ${state} is never`),
  );

  it("a sweep of the rows that leaves no word of the end is caught", () =>
    caught(savedWithout("token"), "whose ended row was swept"));

  /** The set whose sweep of the rows does `also` after its own work, told the paused rows it met. */
  const sweeping = (also: (rows: Rows, paused: readonly QueuedRootExecution[]) => void) =>
    broken(target, (stores) => {
      const { rootQueue } = stores;
      if (rootQueue === undefined) throw new Error("the set has no root queue");
      const swept = async (cutoff: Date) => {
        const met = await Promise.all(
          ["paused", "resting"].map((id) => rootQueue.findByTenantIdAndExecutionId(TENANT, id)),
        );
        const count = await rootQueue.deleteExpiredBefore(cutoff);
        also(
          rowsOf(stores),
          met.flatMap((row) => (row?.status === ExecutionRecordStatus.Paused ? [row] : [])),
        );
        return count;
      };
      return { ...stores, rootQueue: overriding(rootQueue, "deleteExpiredBefore", swept) };
    });

  it.each([
    ...["its row removed", "its row kept for its business key", "dropped with its experiment"],
    ...["while it was parked, is over", "while it was parked, by the end of its experiment"],
  ])("a root withdrawn, %s, that leaves no word of the end is caught", (what) =>
    caught(savedWithout("token"), what),
  );

  it("a sweep of the rows that takes a paused root's is caught", () =>
    expectCaught(
      sweeping((rows) => {
        rows.dropPaused();
      }),
      "is not swept before its lease was removed",
    ));

  it("a sweep of the rows that leaves a paused root its input is caught", () =>
    expectCaught(
      sweeping((rows, paused) => {
        for (const root of paused) rows.keepPayload(root);
      }),
      "is not swept before its lease was removed",
    ));

  const collecting = (answered: (holdsData: HoldsDataOfEach) => HoldsDataOfEach) =>
    broken(target, (stores) => {
      const { leases } = stores;
      const collect = (cutoff: Date, limit: number, holdsData: HoldsDataOfEach) =>
        leases.deleteCollectableFencesBefore?.(cutoff, limit, answered(holdsData));
      return { ...stores, leases: overriding(leases, "deleteCollectableFencesBefore", collect) };
    });

  it("#1609: a store that skips rows a save has locked, and collects them at a later sweep, passes", async () => {
    const met = new Set<string>();
    const skipping = collecting((holdsData) => async (trees) => {
      const answers = await holdsData(trees);
      return answers.map((isHeld, at) => {
        const id = trees[at]?.rootExecutionId ?? "";
        const isSkipped = at % 2 === 0 && !met.has(id);
        met.add(id);
        return isHeld || isSkipped;
      });
    });
    const found = casesOf(skipping).filter(({ name }) => name.includes(RACED));
    expect(found).toHaveLength(1);
    await found[0]?.run();
    expect(met.size).toBeGreaterThan(1);
  });

  it("#1609: a store that never collects some of them is caught", () =>
    expectCaught(
      collecting((holdsData) => async (trees) => {
        const answers = await holdsData(trees);
        return answers.map((isHeld, at) => isHeld || trees[at]?.rootExecutionId === "raced-1");
      }),
      RACED,
    ));

  it("#1609: a store that collects a tree whose data is still held is caught", () =>
    expectCaught(
      collecting((holdsData) => async (trees) => (await holdsData(trees)).map(() => false)),
      RACED,
    ));

  const HOLDER = { tenantId: TENANT, executionId: "holder" };
  it("an erasure that forgets the slot is caught", () => {
    const wrong = broken(target, (stores) => {
      const { rootQueue } = stores;
      if (!isErasable(rootQueue)) throw new Error("the set has no root queue");
      const forgetting = async (scope: ErasureTarget) => {
        const done = await rootQueue.eraseData(scope);
        rowsOf(stores).dropRow(HOLDER);
        return done;
      };
      return { ...stores, rootQueue: overriding(rootQueue, "eraseData", forgetting) };
    });
    return expectCaught(wrong, "whose root is answered when its owner is erased");
  });

  it("a sweep that finishes an erasure and forgets the slot is caught", () =>
    expectCaught(
      sweeping((rows) => {
        rows.dropRow(HOLDER);
      }),
      "whose root is queued when a sweep finishes its erasure",
    ));

  it.each([
    ["the queue again", "while the sweep removes its lease"],
    ["the queue", "keeps its lease, though"],
    ["a parked root", "a root parked before it began (#1890)"],
  ])("a sweep of the leases that does not look at %s is caught", (_, about) => {
    const wrong = broken(target, (stores) => {
      const { leases } = stores;
      const swept = async (cutoff: Date, limit: number, isEnded: EndedTree) => {
        const over: Saved[] = [];
        const gone = await leases.deleteEndedTreeMetadataBefore(cutoff, limit, async (tree) => {
          const isOver = await isEnded(tree);
          if (isOver) over.push({ tenantId: tree.tenantId, executionId: tree.rootExecutionId });
          return isOver;
        });
        for (const root of over) rowsOf(stores).dropLease(root);
        return gone;
      };
      return { ...stores, leases: overriding(leases, "deleteEndedTreeMetadataBefore", swept) };
    });
    return expectCaught(wrong, about);
  });
});
