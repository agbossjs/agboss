/**
 * #1356 (cancel-stores shard) — the cancel fence of the in-memory and SQLite stores on its own: which keys a
 * mark of a tree refuses, the tree's own fence row (#1336: no seed lease row for a cancel before the first
 * acquire), the erasure that refuses every write, and the retention of the fenced effects.
 */
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { describe, expect, it } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import {
  ExecutionPauseFencedError,
  ExecutionStopFencedError,
} from "../../src/app/lease-stopped.js";
import {
  checkInMemoryCancel,
  checkInMemoryErased,
  InMemoryDatabase,
  laterExpiry,
  threadOfStatusKey,
  treeKeyOf,
  treeOfKey,
  type TreeFenceRow,
} from "../../src/infrastructure/in-memory-database.js";
import {
  prunedAuditLogAt,
  prunedCallsAt,
  prunedFencedAt,
} from "../../src/infrastructure/in-memory-effect-expiry.js";
import { EffectUndoState } from "../../src/infrastructure/effect-undo.js";
import { UndoScope, UndoState } from "../../src/infrastructure/execution-undo.js";
import { EXECUTION_LEASES_ENDED_INDEX } from "../../src/infrastructure/sqlite/sqlite-lease-schema.js";
import type { EffectKeyFields } from "../../src/infrastructure/fenced-effect.repository.js";
import {
  checkSqliteCancel,
  markedCancelRequested,
} from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { checkSqliteErased } from "../../src/infrastructure/sqlite/sqlite-tree-fence.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const FIELDS: Omit<EffectKeyFields, "expiresAt"> = {
  scopeKey: "scope",
  tenantId: "t1",
  leaseExecutionId: "child",
  rootExecutionId: "root",
  token: 1,
  idempotencyKey: "child:charge:1",
  name: "charge",
};
const key = (changes: Partial<EffectKeyFields> = {}, undo = false) =>
  effectKeyForTesting({ ...FIELDS, ...(undo ? { isCompensation: true as const } : {}) }, changes);

const fenceRow = (cancelRequestedAt?: number): TreeFenceRow =>
  cancelRequestedAt === undefined ? {} : { cancelRequestedAt };

describe("#1356: the cancel check of the in-memory stores", () => {
  const database = (tenant: string, root: string, at?: number) => {
    const found = new InMemoryDatabase();
    found.treeFences.set(treeKeyOf(tenant, root), fenceRow(at));
    return found;
  };

  it("refuses a key whose tree's fence row carries the mark — the mark at 0 as well", () => {
    expect(() => {
      checkInMemoryCancel(database("t1", "root", 5), key());
    }).toThrow(ExecutionError.CancelFenced);
    expect(() => {
      checkInMemoryCancel(database("t1", "root", 0), key());
    }).toThrow(ExecutionError.CancelFenced);
  });

  it("lets a key through when the row has no mark, when there is no row, or when the mark is of another tree or tenant", () => {
    expect(() => {
      checkInMemoryCancel(database("t1", "root"), key());
    }).not.toThrow();
    expect(() => {
      checkInMemoryCancel(new InMemoryDatabase(), key());
    }).not.toThrow();
    expect(() => {
      checkInMemoryCancel(database("t1", "other", 5), key());
    }).not.toThrow();
    expect(() => {
      checkInMemoryCancel(database("t2", "root", 5), key());
    }).not.toThrow();
  });

  it("names the tree by the key's root, or by its own lease execution when it names none", () => {
    const own = key({ rootExecutionId: undefined });
    expect(() => {
      checkInMemoryCancel(database("t1", "child", 5), own);
    }).toThrow(ExecutionError.CancelFenced);
    expect(() => {
      checkInMemoryCancel(database("t1", "root", 5), own);
    }).not.toThrow();
  });

  it("never refuses an undo's key", () => {
    expect(() => {
      checkInMemoryCancel(database("t1", "root", 5), key({}, true));
    }).not.toThrow();
  });
});

describe("#1341b, #1341c: the stop and the pause fences of the in-memory stores", () => {
  /** A tree's fence row, and (`rootToken`) the root's lease row its children's check reads. */
  const rowOf = (changes: TreeFenceRow, rootToken = 5) => ({ fence: changes, rootToken });
  const databaseOf = (row: ReturnType<typeof rowOf> | undefined) => {
    const found = new InMemoryDatabase();
    if (row === undefined) return found;
    found.treeFences.set(treeKeyOf("t1", "root"), row.fence);
    found.executionLeases.set(treeKeyOf("t1", "root"), {
      lease: { token: row.rootToken },
      released: false,
    } as never);
    return found;
  };
  const refusalOf = (row: ReturnType<typeof rowOf> | undefined, given = key()): unknown => {
    try {
      checkInMemoryCancel(databaseOf(row), given);
    } catch (error) {
      return error;
    }
    return undefined;
  };
  const rootKey = (token: number) => key({ leaseExecutionId: "root", token });

  it("a root's write at or below the fenced token is refused as the pause it is, naming the write; above it, through", () => {
    const row = rowOf({ fencedThroughToken: 3 });

    const error = refusalOf(row, rootKey(3));

    expect(error).toBeInstanceOf(ExecutionPauseFencedError);
    expect(error).toMatchObject({
      scopeKey: "scope",
      tenantId: "t1",
      leaseExecutionId: "root",
      rootExecutionId: "root",
      token: 3,
      effect: "charge",
    });
    expect(refusalOf(row, rootKey(1))).toBeInstanceOf(ExecutionPauseFencedError);
    expect(refusalOf(row, rootKey(4))).toBeUndefined();
  });

  it("a child's write is refused while the root's current token is the fenced one or lower, whatever the child's own token", () => {
    const fenced = (rootToken: number) => rowOf({ fencedThroughToken: 5 }, rootToken);

    expect(refusalOf(fenced(5), key({ token: 99 }))).toBeInstanceOf(ExecutionPauseFencedError);
    expect(refusalOf(fenced(4), key({ token: 99 }))).toBeInstanceOf(ExecutionPauseFencedError);
    expect(refusalOf(fenced(6), key({ token: 1 }))).toBeUndefined();
    expect(refusalOf(fenced(6), key({ token: 99 }))).toBeUndefined();
  });

  it("a fence on a tree with no lease row yet fences a child's write: the root's token is 0", () => {
    const database = new InMemoryDatabase();
    database.treeFences.set(treeKeyOf("t1", "root"), { fencedThroughToken: 0 });

    expect(() => {
      checkInMemoryCancel(database, key({ token: 99 }));
    }).toThrow(ExecutionPauseFencedError);
  });

  it("a row with no fence, and a tree with no row, fence nothing", () => {
    expect(refusalOf(rowOf({}), rootKey(1))).toBeUndefined();
    expect(refusalOf(rowOf({}), key({ token: 1 }))).toBeUndefined();
    expect(refusalOf(undefined, rootKey(1))).toBeUndefined();
  });

  it("an Immediate stop refuses the write as the stop it is, an undo's too; an AfterStep stop and a row with no stop do not", () => {
    const stopped = rowOf({ stopMode: InterruptMode.Immediate });

    const error = refusalOf(stopped);

    expect(error).toBeInstanceOf(ExecutionStopFencedError);
    expect(error).toMatchObject({ tenantId: "t1", leaseExecutionId: "child", effect: "charge" });
    expect(refusalOf(stopped, key({}, true))).toBeInstanceOf(ExecutionStopFencedError);
    expect(refusalOf(rowOf({ stopMode: InterruptMode.AfterStep }))).toBeUndefined();
    expect(refusalOf(rowOf({}))).toBeUndefined();
  });

  it("an Immediate stop allows an undo that began before it, and refuses any other undo", () => {
    const begun = rowOf({
      stopMode: InterruptMode.Immediate,
      undos: [{ undoId: "u-1", scope: UndoScope.Part, state: UndoState.Begun }],
    });

    expect(refusalOf(begun, key({ undoId: "u-1" }, true))).toBeUndefined();
    expect(refusalOf(begun, key({ undoId: "u-2" }, true))).toBeInstanceOf(ExecutionStopFencedError);
  });

  it("a cancel that outranks the stop is the cancel's refusal, and its undo runs", () => {
    const both = rowOf({ stopMode: InterruptMode.Immediate, cancelRequestedAt: 7 });

    expect(refusalOf(both)).toBeInstanceOf(ExecutionError.CancelFenced);
    expect(refusalOf(both, key({}, true))).toBeUndefined();
  });
});

describe("#1356, #1317: the expiry of the fenced effects", () => {
  it("prunes the results and the marks whose expiry has come, counts them, and keeps those expiring later or never", () => {
    const database = new InMemoryDatabase();
    const result = (expiresAt: number | null) => ({ expiresAt }) as never;
    const mark = (expiresAt: number | null) => ({ highestToken: 1, storedAt: 0, expiresAt });
    database.fencedEffectResults.set("old", result(9));
    database.fencedEffectResults.set("edge", result(10));
    database.fencedEffectResults.set("later", result(11));
    database.fencedEffectResults.set("forever", result(null));
    database.fencedEffectMarks.set("old", mark(9));
    database.fencedEffectMarks.set("edge", mark(10));
    database.fencedEffectMarks.set("later", mark(11));
    database.fencedEffectMarks.set("forever", mark(null));

    expect(prunedFencedAt(database, 10)).toBe(4);

    expect([...database.fencedEffectResults.keys()]).toEqual(["later", "forever"]);
    expect([...database.fencedEffectMarks.keys()]).toEqual(["later", "forever"]);
  });

  it("empties an expired result marked for undo instead of deleting it, and deletes an erased one", () => {
    const database = new InMemoryDatabase();
    database.fencedEffectResults.set("kept-undo", {
      result: '{"ok":true}',
      expiresAt: 10,
      undoState: EffectUndoState.Begun,
      isErased: false,
    } as never);
    database.fencedEffectResults.set("erased-undo", {
      result: "",
      expiresAt: 10,
      undoState: EffectUndoState.Begun,
      isErased: true,
    } as never);

    expect(prunedFencedAt(database, 10)).toBe(2);
    expect(database.fencedEffectResults.get("kept-undo")).toEqual({
      result: "",
      expiresAt: null,
      undoState: EffectUndoState.Begun,
      isErased: false,
    });
    expect(database.fencedEffectResults.has("erased-undo")).toBe(false);
  });

  it("a scope's mark keeps the latest expiry: never over any date, a later date over an earlier one", () => {
    expect(laterExpiry(undefined, 5)).toBe(5);
    expect(laterExpiry(undefined, null)).toBeNull();
    expect(laterExpiry(null, 5)).toBeNull();
    expect(laterExpiry(5, null)).toBeNull();
    expect(laterExpiry(5, 9)).toBe(9);
    expect(laterExpiry(9, 5)).toBe(9);
  });
});

describe("#1366, #1317: the expiry of the in-memory outbound calls", () => {
  it("removes the intents whose expiry has come with their place in the order and counts them, keeps the later, the never-expiring and the pending", () => {
    const database = new InMemoryDatabase();
    for (const [row, expiresAt] of [
      ["old", 9],
      ["edge", 10],
      ["later", 11],
      ["forever", null],
    ] as const) {
      database.outboundCalls.set(row, {} as never);
      database.outboundCallOrder.set(row, 1);
      database.outboundCallExpiries.set(row, expiresAt);
    }
    // a pending intent has no expiry entry
    database.outboundCalls.set("pending", {} as never);
    database.outboundCallOrder.set("pending", 1);

    expect(prunedCallsAt(database, 10)).toBe(2);

    expect([...database.outboundCalls.keys()]).toEqual(["later", "forever", "pending"]);
    expect([...database.outboundCallOrder.keys()]).toEqual(["later", "forever", "pending"]);
    expect([...database.outboundCallExpiries.keys()]).toEqual(["later", "forever"]);
  });

  it("empties an expired call marked for undo instead of deleting it, deletes an erased one, and handles a missing record", () => {
    const database = new InMemoryDatabase();
    database.outboundCalls.set("marked", {
      request: "secret",
      result: "res",
      undoState: EffectUndoState.Begun,
    } as never);
    database.outboundCallScopes.set("marked", { isErased: false } as never);
    database.outboundCallExpiries.set("marked", 10);

    database.outboundCalls.set("erased", {
      request: "",
      undoState: EffectUndoState.Begun,
    } as never);
    database.outboundCallScopes.set("erased", { isErased: true } as never);
    database.outboundCallExpiries.set("erased", 10);

    database.outboundCallExpiries.set("missing", 10);

    expect(prunedCallsAt(database, 10)).toBe(3);
    expect(database.outboundCalls.get("marked")).toMatchObject({
      request: "",
      undoState: EffectUndoState.Begun,
    });
    expect("result" in (database.outboundCalls.get("marked") ?? {})).toBe(false);
    expect(database.outboundCalls.has("erased")).toBe(false);
  });

  it("prunes expired audit log rows only for ended trees, caches isEnded per tree, and respects the exact cutoff", async () => {
    const database = new InMemoryDatabase();
    const cutoff = new Date("2026-01-05T12:00:00.000Z");
    const row = (tenantId: string, rootExecutionId: string, occurredAt: string) =>
      ({ tenantId, rootExecutionId, occurredAt }) as never;
    database.executionAuditLog.push(
      row("t1", "ended", "2026-01-05T11:59:59.999Z"),
      row("t1", "ended", "2026-01-05T11:59:59.000Z"),
      row("t1", "live", "2026-01-05T11:59:59.000Z"),
      row("t1", "edge", cutoff.toISOString()),
      row("t1", "newer", "2026-01-05T12:00:01.000Z"),
    );

    const asked: string[] = [];
    const removed = await prunedAuditLogAt(database, cutoff, async (tree) => {
      asked.push(`${tree.tenantId}:${tree.rootExecutionId}`);
      return tree.rootExecutionId === "ended";
    });

    expect(removed).toBe(2);
    expect(asked).toEqual(["t1:ended", "t1:live"]);
    expect(database.executionAuditLog.map((entry) => entry.rootExecutionId)).toEqual([
      "live",
      "edge",
      "newer",
    ]);
  });
});

/** A connection to a new file with the lease and tree-fence tables made. */
function sqlite() {
  return connectionTo(temporarySqlitePath());
}

const rowOf = (connection: ReturnType<typeof sqlite>, root: string, table = "agboss_tree_fences") =>
  connection.database
    .prepare(`SELECT * FROM ${table} WHERE tenant_id = 't1' AND root_execution_id = ?`)
    .get(root);

describe("#1356: the cancel mark and check of the SQLite stores", () => {
  it("marks a tree with no lease on its fence row alone: no seed lease row, every other column empty", () => {
    const connection = sqlite();

    markedCancelRequested(
      connection.database,
      { tenantId: "t1", rootExecutionId: "root" },
      { now: 7 },
    );

    expect({ ...rowOf(connection, "root") }).toEqual({
      tenant_id: "t1",
      root_execution_id: "root",
      cancel_requested_at: 7,
      stop_requested_at: null,
      stop_mode: null,
      is_externally_paused: 0,
      external_pause_reason: null,
      external_pause_mode: null,
      fenced_through_token: null,
      erased_at: null,
      held_at: null,
      hold_action_at: null,
      lift_at: null,
      hold_epoch: 0,
      hold_reason: null,
      hold_build: null,
      owner_id: null,
      thread_id: null,
      pending_steer: null,
      lease_ended_at: null,
      forked_from: null,
      undos: null,
      is_held_stop: 0,
    });
    expect(rowOf(connection, "root", "execution_leases")).toBeUndefined();
  });

  it("marks the tree once: a repeat keeps the first time, and the lease row the tree has is not touched", () => {
    const connection = sqlite();
    connection.database.exec(
      "INSERT INTO execution_leases VALUES ('t1', 'root', 'holder', 4, 99, 0, 1)",
    );
    const tree = { tenantId: "t1", rootExecutionId: "root" };

    markedCancelRequested(connection.database, tree, { now: 7 });
    markedCancelRequested(connection.database, tree, { now: 9 });

    expect({ ...rowOf(connection, "root") }).toMatchObject({ cancel_requested_at: 7 });
    expect({ ...rowOf(connection, "root", "execution_leases") }).toEqual({
      tenant_id: "t1",
      root_execution_id: "root",
      holder_instance_id: "holder",
      lease_epoch: 4,
      expires_at: 99,
      released: 0,
      yielded: 1,
    });
  });

  it("marks only its own tenant's tree", () => {
    const connection = sqlite();

    markedCancelRequested(
      connection.database,
      { tenantId: "t2", rootExecutionId: "root" },
      { now: 7 },
    );

    expect(rowOf(connection, "root")).toBeUndefined();
    expect(rowOf(connection, "root", "execution_leases")).toBeUndefined();
  });

  it("refuses the key of a marked tree, the mark at 0 as well, and lets through the rest", () => {
    const connection = sqlite();
    connection.database.exec(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, cancel_requested_at)
         VALUES ('t1', 'root', 0), ('t1', 'free', NULL), ('t2', 'other', 5)`,
    );
    const database = connection.database;

    expect(() => {
      checkSqliteCancel(database, key());
    }).toThrow(ExecutionError.CancelFenced);
    expect(() => {
      checkSqliteCancel(database, key({ rootExecutionId: "free" }));
    }).not.toThrow();
    expect(() => {
      checkSqliteCancel(database, key({ rootExecutionId: "none" }));
    }).not.toThrow();
    expect(() => {
      checkSqliteCancel(database, key({ rootExecutionId: "other" }));
    }).not.toThrow();
    expect(() => {
      checkSqliteCancel(database, key({ rootExecutionId: undefined, leaseExecutionId: "root" }));
    }).toThrow(ExecutionError.CancelFenced);
    expect(() => {
      checkSqliteCancel(database, key({}, true));
    }).not.toThrow();
  });
});

describe("#1336: the erasure check of the stores refuses every write of an erased tree", () => {
  /** A key whose scope is a real scope key: the refusal is built from it. */
  const erasedKey = (changes: Partial<EffectKeyFields> = {}, undo = false) =>
    key({ scopeKey: "t1:child", ...changes }, undo);
  const erased = (changes: TreeFenceRow = {}) => {
    const found = new InMemoryDatabase();
    found.treeFences.set(treeKeyOf("t1", "root"), { erasedAt: 3, ...changes });
    return found;
  };

  it("in memory: refuses a key of the tree as a hand-over, an undo's too, and none of another tree or tenant", () => {
    expect(() => {
      checkInMemoryErased(erased(), erasedKey());
    }).toThrow(ExecutionError.Erased);
    expect(() => {
      checkInMemoryErased(erased(), erasedKey({}, true));
    }).toThrow(ExecutionError.Erased);
    expect(() => {
      checkInMemoryErased(
        erased(),
        erasedKey({ rootExecutionId: undefined, leaseExecutionId: "root" }),
      );
    }).toThrow(ExecutionError.Erased);
    expect(() => {
      checkInMemoryErased(erased(), erasedKey({ rootExecutionId: "other" }));
    }).not.toThrow();
    expect(() => {
      checkInMemoryErased(erased(), erasedKey({ tenantId: "t2" }));
    }).not.toThrow();
    expect(() => {
      checkInMemoryErased(new InMemoryDatabase(), erasedKey());
    }).not.toThrow();
  });

  it("in memory: a cancelled or fenced tree that is not erased is not refused by it, and erased_at at 0 still refuses", () => {
    const found = new InMemoryDatabase();
    found.treeFences.set(treeKeyOf("t1", "root"), { cancelRequestedAt: 1, fencedThroughToken: 9 });

    expect(() => {
      checkInMemoryErased(found, erasedKey());
    }).not.toThrow();
    expect(() => {
      checkInMemoryErased(erased({ erasedAt: 0 }), erasedKey());
    }).toThrow(ExecutionError.Erased);
  });

  it("on SQLite: the same, read from erased_at of the fence row", () => {
    const connection = sqlite();
    connection.database.exec(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, cancel_requested_at, erased_at)
         VALUES ('t1', 'root', NULL, 0), ('t1', 'live', 1, NULL), ('t2', 'other', NULL, 5)`,
    );
    const { database } = connection;

    expect(() => {
      checkSqliteErased(database, erasedKey());
    }).toThrow(ExecutionError.Erased);
    expect(() => {
      checkSqliteErased(database, erasedKey({}, true));
    }).toThrow(ExecutionError.Erased);
    expect(() => {
      checkSqliteErased(
        database,
        erasedKey({ rootExecutionId: undefined, leaseExecutionId: "root" }),
      );
    }).toThrow(ExecutionError.Erased);
    expect(() => {
      checkSqliteErased(database, erasedKey({ rootExecutionId: "live" }));
    }).not.toThrow();
    expect(() => {
      checkSqliteErased(database, erasedKey({ rootExecutionId: "other" }));
    }).not.toThrow();
    expect(() => {
      checkSqliteErased(database, erasedKey({ rootExecutionId: "none" }));
    }).not.toThrow();
  });
});

describe("#1321c, #1336: the lease and tree-fence tables of the baseline", () => {
  it("are made when the connection opens: the lease row holds the lease alone, the fence row every mark, and no table of marks of its own", () => {
    const connection = sqlite();

    expect(connection.columnsOf("execution_leases")).toEqual([
      "tenant_id",
      "root_execution_id",
      "holder_instance_id",
      "lease_epoch",
      "expires_at",
      "released",
      "yielded",
    ]);
    expect(connection.columnsOf("agboss_tree_fences")).toEqual(
      expect.arrayContaining([
        "cancel_requested_at",
        "stop_mode",
        "is_externally_paused",
        "fenced_through_token",
        "erased_at",
      ]),
    );
    expect(connection.columnsOf("execution_cancel_requests")).toEqual([]);
    expect(EXECUTION_LEASES_ENDED_INDEX).toContain(
      "CREATE INDEX IF NOT EXISTS execution_leases_ended",
    );
    expect(
      connection.database
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get("execution_leases_ended"),
    ).toBeDefined();
  });
});

describe("#1458: the held index of the tree-fence table", () => {
  it("lists the held trees only: a partial index on the tenant and the root, made when the connection opens", () => {
    const database = sqlite().database;

    const indexes = database.prepare("PRAGMA index_list(agboss_tree_fences)").all();
    const held = indexes.find((index) => index.name === "agboss_tree_fences_held");

    expect(held).toMatchObject({ unique: 0, origin: "c", partial: 1 });
    expect(
      database
        .prepare("PRAGMA index_info(agboss_tree_fences_held)")
        .all()
        .map((column) => column.name),
    ).toEqual(["tenant_id", "root_execution_id"]);
    expect(
      database
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get("agboss_tree_fences_held"),
    ).toEqual({
      sql: expect.stringContaining("WHERE hold_reason IS NOT NULL") as string,
    });
  });
});

describe("#1471: the key of a tree and of a thread's status log, and what they name", () => {
  it.each([
    ["acme", "root-1"],
    ["t", "a:b/c d"],
    ["tenant with spaces", "root\u0001x"],
  ])("a tree's key names its tenant and its root back: %s / %s", (tenantId, rootExecutionId) => {
    expect(treeOfKey(treeKeyOf(tenantId, rootExecutionId))).toEqual({ tenantId, rootExecutionId });
  });

  it("splits at the first separator: the tenant before it, everything after it the root", () => {
    expect(treeOfKey("acme\u0000root-1")).toEqual({ tenantId: "acme", rootExecutionId: "root-1" });
    expect(treeOfKey("acme\u0000root\u0000more")).toEqual({
      tenantId: "acme",
      rootExecutionId: "root\u0000more",
    });
  });

  it("a thread's status log keys the tenant and the root as the thread's id", () => {
    expect(threadOfStatusKey(treeKeyOf("acme", "thread-7"))).toEqual({
      tenantId: "acme",
      threadId: "thread-7",
    });
  });
});
