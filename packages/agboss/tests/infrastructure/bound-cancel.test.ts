/**
 * #1552: a cancel request bound to a hold's epoch (`requestCancel(tree, transition, { expectedHoldEpoch })`) on the
 * in-memory and SQLite fence rows. The mark lands only while the row holds the tree at exactly that epoch with no lift
 * latched; refused, nothing at all is written — no mark, no status-history row. Unbound, the mark lands as before.
 */
import { describe, expect, it } from "vitest";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { markedInMemoryCancel } from "../../src/infrastructure/in-memory-tree-fence.js";
import { markedCancelRequested } from "../../src/infrastructure/sqlite/sqlite-tree-fence.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const TREE = { tenantId: "t1", rootExecutionId: "root" };
const TRANSITION = {
  tenantId: "t1",
  threadId: "thread-1",
  toStatus: ThreadStatus.Cancelling,
  trigger: StatusTrigger.Cancel,
};

/** A hold row as the stores keep it: its epoch, and whether a lift is latched. */
interface HoldState {
  readonly epoch: number;
  readonly isHeld: boolean;
  readonly isLatched: boolean;
}

describe("#1552: the in-memory fence row's bound cancel", () => {
  const databaseWith = (state: HoldState): InMemoryDatabase => {
    const database = new InMemoryDatabase();
    database.treeFences.set(treeKeyOf("t1", "root"), {
      holdEpoch: state.epoch,
      ...(state.isHeld
        ? {
            hold: {
              reason: HoldReason.NoCompatibleBuild,
              heldAt: 1,
              liftAt: state.isLatched ? 2 : null,
            },
          }
        : {}),
    });
    return database;
  };
  const historyOf = (database: InMemoryDatabase) => [...database.statusTransitions.values()].flat();

  it.each([
    ["held at the epoch", { epoch: 2, isHeld: true, isLatched: false }, true],
    ["held at another epoch", { epoch: 3, isHeld: true, isLatched: false }, false],
    ["held at the epoch, a lift latched", { epoch: 2, isHeld: true, isLatched: true }, false],
    ["lifted (the epoch stays)", { epoch: 2, isHeld: false, isLatched: false }, false],
  ])("%s: marked %s", async (_, state, isMarked) => {
    const database = databaseWith(state);

    expect(
      await markedInMemoryCancel(database, TREE, 7, TRANSITION, { expectedHoldEpoch: 2 }),
    ).toBe(isMarked);
    expect(database.treeFences.get(treeKeyOf("t1", "root"))?.cancelRequestedAt).toBe(
      isMarked ? 7 : undefined,
    );
    expect(historyOf(database)).toHaveLength(isMarked ? 1 : 0);
  });

  it("a tree never held refuses a bound cancel; unbound, it is marked as before", async () => {
    const database = new InMemoryDatabase();

    expect(
      await markedInMemoryCancel(database, TREE, 7, TRANSITION, { expectedHoldEpoch: 1 }),
    ).toBe(false);
    expect(database.treeFences.has(treeKeyOf("t1", "root"))).toBe(false);
    expect(await markedInMemoryCancel(database, TREE, 8, TRANSITION)).toBe(true);
    expect(database.treeFences.get(treeKeyOf("t1", "root"))?.cancelRequestedAt).toBe(8);
  });
});

describe("#1552: the SQLite fence row's bound cancel", () => {
  const connectionWith = (state: HoldState) => {
    const connection = connectionTo(temporarySqlitePath());
    connection.database
      .prepare(
        `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, hold_epoch, hold_reason, held_at, lift_at)
         VALUES ('t1', 'root', ?, ?, ?, ?)`,
      )
      .run(
        state.epoch,
        state.isHeld ? HoldReason.NoCompatibleBuild : null,
        state.isHeld ? 1 : null,
        state.isLatched ? 2 : null,
      );
    return connection;
  };
  const markOf = (connection: ReturnType<typeof connectionTo>): unknown =>
    connection.database
      .prepare(
        "SELECT cancel_requested_at FROM agboss_tree_fences WHERE tenant_id = 't1' AND root_execution_id = 'root'",
      )
      .get()?.cancel_requested_at;
  const historyOf = (connection: ReturnType<typeof connectionTo>): readonly unknown[] =>
    connection.database.prepare("SELECT * FROM thread_status_transitions").all();

  it.each([
    ["held at the epoch", { epoch: 2, isHeld: true, isLatched: false }, true],
    ["held at another epoch", { epoch: 3, isHeld: true, isLatched: false }, false],
    ["held at the epoch, a lift latched", { epoch: 2, isHeld: true, isLatched: true }, false],
    ["lifted (the epoch stays)", { epoch: 2, isHeld: false, isLatched: false }, false],
  ])("%s: marked %s", (_, state, isMarked) => {
    const connection = connectionWith(state);

    expect(
      markedCancelRequested(connection.database, TREE, {
        now: 7,
        transition: TRANSITION,
        options: { expectedHoldEpoch: 2 },
      }),
    ).toBe(isMarked);
    expect(markOf(connection)).toBe(isMarked ? 7 : null);
    expect(historyOf(connection)).toHaveLength(isMarked ? 1 : 0);
  });

  it("a tree with no row refuses a bound cancel and writes no row; unbound, it is marked as before", () => {
    const connection = connectionTo(temporarySqlitePath());

    expect(
      markedCancelRequested(connection.database, TREE, {
        now: 7,
        options: { expectedHoldEpoch: 1 },
      }),
    ).toBe(false);
    expect(markOf(connection)).toBeUndefined();
    expect(markedCancelRequested(connection.database, TREE, { now: 8, options: {} })).toBe(true);
    expect(markOf(connection)).toBe(8);
  });
});
