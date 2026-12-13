/**
 * #1529: the rules every core store applies to a pending directive (`steer-rows.ts`) — what refuses a steer and
 * with which facts, in #1336 Decision 46's order; the status row a steer writes; a claim's and a supersession's
 * decision; a stored directive read back, or unreadable — and the SQLite row a store did not write.
 */
import { describe, expect, it } from "vitest";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import {
  assertSteerable,
  pendingSteerOfJson,
  steerStatusRowOf,
  supersededOf,
  type SteerFenceFacts,
} from "../../src/infrastructure/steer-rows.js";
import { StatusTrigger, ThreadStatus, memoryStatusLog } from "../../src/turns/index.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" };
const RECORDING = {
  ownerId: "owner-given",
  transition: { tenantId: "default", threadId: "thread-given", actor: "ops", reason: "steer s-1" },
};
const MOVING: SteerFenceFacts = {
  isErased: false,
  isCancelRequested: false,
  isStopRequested: false,
  isHeld: false,
  ownerId: "owner-kept",
  threadId: "thread-kept",
};

const never = (): boolean => false;

describe("#1529: what refuses a steer", () => {
  it("a tree with no fence row, or a moving one no erasure blocks, takes it", () => {
    expect(() => {
      assertSteerable(TREE, RECORDING, undefined, never);
      assertSteerable(TREE, RECORDING, MOVING, never);
    }).not.toThrow();
  });

  it("an erased tree first, for good: the steer's own scope and name, token 0, the root's ids", () => {
    let caught: unknown;
    try {
      assertSteerable(TREE, RECORDING, { ...MOVING, isErased: true, isHeld: true }, () => true);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ExecutionError.Erased);
    expect(caught).toMatchObject({
      scopeKey: "steer",
      tenantId: "default",
      leaseExecutionId: "root-1",
      rootExecutionId: "root-1",
      token: 0,
      effect: "recordSteer",
    });
  });

  it("an erasure blocking the keys the call names or the keys the row keeps — each alone is enough — before a cancel or a hold", () => {
    const asked: unknown[] = [];
    const blocking = (owner: string) => (keys: { readonly ownerId?: string | undefined }) => {
      asked.push(keys);
      return keys.ownerId === owner;
    };
    const facts = { ...MOVING, isCancelRequested: true };
    expect(() => {
      assertSteerable(TREE, RECORDING, facts, blocking("owner-given"));
    }).toThrow(ErasureInProgressError);
    expect(() => {
      assertSteerable(TREE, RECORDING, facts, blocking("owner-kept"));
    }).toThrow(ErasureInProgressError);
    expect(asked).toStrictEqual([
      { tenantId: "default", ownerId: "owner-given", threadId: "thread-given" },
      { tenantId: "default", ownerId: "owner-given", threadId: "thread-given" },
      { tenantId: "default", ownerId: "owner-kept", threadId: "thread-kept" },
    ]);
    expect(() => {
      assertSteerable(TREE, RECORDING, undefined, blocking("owner-given"));
    }).toThrow(ErasureInProgressError);
  });

  it("a cancel or a stop under way, then the framework's hold — each saying why", () => {
    expect(() => {
      assertSteerable(
        TREE,
        RECORDING,
        { ...MOVING, isCancelRequested: true, isStopRequested: true },
        never,
      );
    }).toThrow(
      new ExecutionError.AlreadyTerminal({
        message: "the execution is being cancelled: it takes no directive",
      }),
    );
    expect(() => {
      assertSteerable(TREE, RECORDING, { ...MOVING, isStopRequested: true, isHeld: true }, never);
    }).toThrow(
      new ExecutionError.AlreadyTerminal({
        message: "the execution is being stopped: it takes no directive",
      }),
    );
    expect(() => {
      assertSteerable(TREE, RECORDING, { ...MOVING, isHeld: true }, never);
    }).toThrow(
      new ExecutionError.Held({
        message: "the execution is held by the framework: lift the hold before steering it",
      }),
    );
  });
});

describe("#1529: the rows a steer decides", () => {
  it("its status row keeps the thread's last status — `running` for a thread with none — with the trigger, actor and reason", () => {
    const log = memoryStatusLog(new Map());
    const transition = { tenantId: "default", threadId: "t-1", actor: "ops", reason: "steer s-1" };
    expect(steerStatusRowOf(log, transition)).toStrictEqual({
      tenantId: "default",
      threadId: "t-1",
      toStatus: ThreadStatus.Running,
      trigger: StatusTrigger.Steer,
      actor: "ops",
      reason: "steer s-1",
    });
    log.appended(
      {
        tenantId: "default",
        threadId: "t-1",
        toStatus: ThreadStatus.ExternallyPaused,
        trigger: StatusTrigger.Pause,
      },
      new Date(0),
    );
    expect(steerStatusRowOf(log, transition).toStatus).toBe(ThreadStatus.ExternallyPaused);
  });

  it("a replaced directive is superseded only when nobody claimed it", () => {
    const steer = { steerId: "s-1", maskedInstruction: "x", createdAt: "t" };
    expect(supersededOf(steer)).toBe(steer);
    expect(supersededOf({ ...steer, claimKey: "k" })).toBeUndefined();
    expect(supersededOf(undefined)).toBeUndefined();
  });

  it("a stored directive reads back as written; a row this version did not write is unreadable, naming the tree and never the text", () => {
    const steer = {
      steerId: "s-1",
      maskedInstruction: "x",
      createdAt: "t",
      targetAgent: "a",
      claimKey: "k",
    };
    expect(pendingSteerOfJson(JSON.stringify(steer), TREE)).toStrictEqual(steer);
    expect(pendingSteerOfJson(null, TREE)).toBeUndefined();
    let caught: unknown;
    try {
      pendingSteerOfJson(JSON.stringify({ steerId: "s-1", secret: "the instruction" }), TREE);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StoreError.UnreadableRecord);
    expect(caught).toMatchObject({ record: "pending steer" });
    expect((caught as Error).message).toContain("root-1");
    expect((caught as Error).message).not.toContain("the instruction");
  });

  it("on SQLite, a pending_steer column no store wrote is refused as unreadable when read", async () => {
    const connection = connectionTo(temporarySqlitePath());
    connection.database
      .prepare(
        "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, pending_steer) VALUES (?, ?, ?)",
      )
      .run("default", "root-1", "{not json");
    const leases = new SqliteExecutionLeaseRepository(
      connection,
      { now: () => new Date(0) } as never,
      { instanceId: "i-1" } as never,
    );

    await expect(leases.pendingSteerOf(TREE)).rejects.toBeInstanceOf(StoreError.UnreadableRecord);
    connection.onDestroy();
  });
});
