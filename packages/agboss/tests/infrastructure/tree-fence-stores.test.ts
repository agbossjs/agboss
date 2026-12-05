/**
 * #1336 (ADR-0037) — a tree's fence row (`agboss_tree_fences`) on the in-memory and the SQLite stores, each
 * rule asked of both through their public methods:
 *
 * - an erased tree (`erased_at`, irreversible) refuses every write of it: a new effect, a replay, an undo's
 *   effect, a call's intent and the ending of a call (`markCompleted`, `markFailed`) — and no other tree's;
 * - no lease operation writes the fence row (a root's renewal never meets a fence check), and the marks the
 *   fence row holds follow their model through any order of lease and mark operations: the cancel mark set
 *   once and never lifted, the stop's mode only escalating, the pause lifted by `unpause` alone.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLease,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import type { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import type { FencedEffectRepository } from "../../src/infrastructure/fenced-effect.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFencedEffectRepository } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteFencedEffectRepository } from "../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { keyOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { intentOf } from "../../src/testing/contracts/outbound-call-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const TREE = { tenantId: "default", rootExecutionId: "execution-1" };
const OTHER = { tenantId: "default", rootExecutionId: "execution-2" };

interface Backend {
  readonly name: string;
  readonly leases: ExecutionLeaseRepository;
  readonly effects: FencedEffectRepository;
  readonly calls: OutboundCallRepository;
  /** Erases the tree the way erasure's Phase 2 will: `erased_at` on its fence row. */
  readonly erase: (tree: typeof TREE) => void;
  /** Every column of the tree's fence row, as stored. */
  readonly fenceOf: (tree: typeof TREE) => unknown;
}

const contextOf = () =>
  applicationContextOf({
    name: "fence-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: new Date(0),
    profiles: ["test"],
  });

function inMemory(): Backend {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), contextOf(), database);
  return {
    name: "in memory",
    leases,
    effects: new InMemoryFencedEffectRepository(storeClockOf(clock), database, leases),
    calls: new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases),
    erase: (tree) => {
      const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
      database.treeFences.set(key, { ...database.treeFences.get(key), erasedAt: 1 });
    },
    fenceOf: (tree) => database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId)),
  };
}

function sqlite(): Backend {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  return {
    name: "SQLite",
    leases: new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), contextOf()),
    effects: new SqliteFencedEffectRepository(connection, storeClockOf(clock)),
    calls: new SqliteOutboundCallRepository(connection, storeClockOf(clock)),
    erase: (tree) => {
      connection.database
        .prepare(
          `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) VALUES (?, ?, 1)
           ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET erased_at = 1`,
        )
        .run(tree.tenantId, tree.rootExecutionId);
    },
    fenceOf: (tree) =>
      connection.database
        .prepare("SELECT * FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?")
        .get(tree.tenantId, tree.rootExecutionId),
  };
}

const BACKENDS: readonly (readonly [string, () => Backend])[] = [
  ["in memory", inMemory],
  ["SQLite", sqlite],
];

async function held(leases: ExecutionLeaseRepository, tree = TREE): Promise<ExecutionLease> {
  const lease = await leases.acquire(tree.tenantId, tree.rootExecutionId, hours(1));
  if (lease === undefined) throw new Error("the lease is held");
  return lease;
}

const undoOf = (lease: ExecutionLease, name: string) =>
  effectKeyForTesting(keyOf(lease, name), { isCompensation: true as const });

describe.each(BACKENDS)("#1336, #1471: an erased tree is refused every write — %s", (_, make) => {
  it("a new effect, an undo's effect and the replay of a stored one are refused as erased, and the work is not run", async () => {
    const { leases, effects, erase } = make();
    const lease = await held(leases);
    await effects.runOnce(keyOf(lease, "stored"), () => ({ receipt: "r1" }));
    erase(TREE);
    let ran = 0;
    const work = () => {
      ran += 1;
      return { receipt: "late" };
    };

    await expect(effects.runOnce(keyOf(lease, "new"), work)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    await expect(effects.runOnce(undoOf(lease, "undo"), work)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    await expect(effects.runOnce(keyOf(lease, "stored"), work)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    expect(ran).toBe(0);
  });

  it("an intent, its lookup and the ending of a call (completed or failed) are refused: the erased tree's record never changes", async () => {
    const { leases, calls, erase } = make();
    const lease = await held(leases);
    const pending = keyOf(lease, "pending");
    const ended = keyOf(lease, "ended");
    expect(await calls.saveIfAbsent(pending, intentOf(pending))).toBe(true);
    expect(await calls.saveIfAbsent(ended, intentOf(ended))).toBe(true);
    erase(TREE);

    await expect(
      calls.saveIfAbsent(keyOf(lease, "new"), intentOf(keyOf(lease, "new"))),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(
      calls.saveIfAbsent(undoOf(lease, "undo"), intentOf(undoOf(lease, "undo"))),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(calls.findByKey(pending)).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(calls.markCompleted(pending, "owner-1", "{}", null)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    await expect(
      calls.markFailed(ended, "owner-1", { name: "Error", code: "Error", message: "down" }, null),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(
      calls.markCompleted(undoOf(lease, "pending"), "owner-1", "{}", null),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    const [first, second] = await calls.findAllByTenantIdAndRootExecutionId(
      TREE.tenantId,
      TREE.rootExecutionId,
    );
    expect([first?.status, second?.status]).toEqual(["pending", "pending"]);
  });

  it("another tree of the tenant, another tenant's tree of the same id and a tree that is only cancelled write on", async () => {
    const { leases, effects, calls, erase } = make();
    const erased = await held(leases);
    const sibling = await held(leases, OTHER);
    const foreign = await leases.acquire("other-tenant", TREE.rootExecutionId, hours(1));
    const cancelled = await held(leases, { tenantId: "default", rootExecutionId: "execution-3" });
    await leases.requestCancel({ tenantId: "default", rootExecutionId: "execution-3" });
    erase(TREE);
    if (foreign === undefined) throw new Error("the foreign lease is held");

    await expect(effects.runOnce(keyOf(erased, "x"), () => ({}))).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    await expect(effects.runOnce(keyOf(sibling, "x"), () => ({ ok: 1 }))).resolves.toMatchObject({
      result: { ok: 1 },
    });
    await expect(effects.runOnce(keyOf(foreign, "x"), () => ({ ok: 2 }))).resolves.toMatchObject({
      result: { ok: 2 },
    });
    // a cancelled tree refuses a new effect as a cancel and still runs its undo; erasure refuses both
    await expect(effects.runOnce(keyOf(cancelled, "x"), () => ({}))).rejects.toBeInstanceOf(
      ExecutionError.CancelFenced,
    );
    await expect(
      effects.runOnce(undoOf(cancelled, "undo"), () => ({ undone: 1 })),
    ).resolves.toMatchObject({ result: { undone: 1 } });
    const key = keyOf(sibling, "call");
    expect(await calls.saveIfAbsent(key, intentOf(key))).toBe(true);
  });

  it("an erasure that lands while the work runs refuses its write: nothing is stored, nothing of it can be replayed", async () => {
    const { name, leases, effects, erase } = make();
    // SQLite's work is one synchronous transaction (async work is refused): nothing lands in the middle
    if (name === "SQLite") {
      expect(name).toBe("SQLite");
      return;
    }
    const lease = await held(leases);
    const key = keyOf(lease, "slow");

    const call = effects.runOnce(key, async () => {
      await Promise.resolve();
      erase(TREE);
      return { receipt: "late" };
    });

    const outcome = await call.then(
      () => "ran",
      (error: unknown) => (error instanceof ExecutionError.Erased ? "fenced" : "other"),
    );
    await expect(effects.runOnce(key, () => ({}))).rejects.toBeInstanceOf(ExecutionError.Erased);
    expect(outcome).toBe("fenced");
  });

  it("the erasure is irreversible: no lease operation lifts it, and a later take of the lease is refused the same", async () => {
    const { leases, effects, erase } = make();
    const first = await held(leases);
    erase(TREE);

    await leases.renew(first, hours(1));
    await leases.release(first);
    const again = await held(leases);

    expect(again.token).toBe(2);
    await expect(effects.runOnce(keyOf(again, "x"), () => ({}))).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
  });
});

type LeaseMove = "acquire" | "renew" | "yield" | "reclaim" | "release" | "retire";
type MarkMove =
  | "cancel"
  | "stop-after-step"
  | "stop-immediate"
  | "pause-after-step"
  | "pause-immediate"
  | "unpause";
const LEASE_MOVES: readonly LeaseMove[] = [
  "acquire",
  "renew",
  "yield",
  "reclaim",
  "release",
  "retire",
];
const MARK_MOVES: readonly MarkMove[] = [
  "cancel",
  "stop-after-step",
  "stop-immediate",
  "pause-after-step",
  "pause-immediate",
  "unpause",
];

describe.each(BACKENDS)(
  "#1336: the fence row and the lease row are written apart — %s",
  (_, make) => {
    it("property: no lease operation writes the fence row — except the reclaim of a tree under an Immediate pause, which only raises the fence — and the marks follow their model", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom<LeaseMove | MarkMove>(...LEASE_MOVES, ...MARK_MOVES), {
            maxLength: 30,
          }),
          async (moves) => {
            const { leases, fenceOf } = make();
            let lease: ExecutionLease | undefined;
            const model: {
              cancelled: boolean;
              stop?: InterruptMode;
              pause?: InterruptMode;
              isImmediate: boolean;
            } = { cancelled: false, isImmediate: false };
            for (const move of moves) {
              const before = JSON.stringify(fenceOf(TREE) ?? null);
              if ((LEASE_MOVES as readonly string[]).includes(move)) {
                const isReclaimUnderImmediate =
                  move === "reclaim" && model.pause === InterruptMode.Immediate;
                lease = await leaseMove(leases, move as LeaseMove, lease);
                // the fence row is the same after a lease operation, bar the fence's own raise on a reclaim
                if (!isReclaimUnderImmediate)
                  expect(JSON.stringify(fenceOf(TREE) ?? null)).toBe(before);
              } else {
                applyToModel(model, move as MarkMove);
                await markMove(leases, move as MarkMove);
              }
              expect(await leases.isCancelRequested(TREE)).toBe(model.cancelled);
              expect((await leases.stopOf(TREE))?.mode).toBe(model.stop);
              expect((await leases.pauseOf(TREE)).pause?.mode).toBe(model.pause);
            }
          },
        ),
        { numRuns: 40 },
      );
    });

    it("a reclaim that is refused (the lease is released) raises no fence: only the reclaim that took the next token does", async () => {
      const { leases } = make();
      const lease = await held(leases);
      await leases.requestPause(TREE, { mode: InterruptMode.Immediate });
      await leases.release(lease);

      expect(await leases.reclaim(lease, seconds(30))).toBeUndefined();

      expect((await leases.pauseOf(TREE)).fencedThroughToken).toBe(1);
    });

    it("a root's renewal and takes go on while the tree is cancelled, stopped and paused: the lease is a lease only", async () => {
      const { leases } = make();
      const lease = await held(leases);
      await leases.requestCancel(TREE);
      await leases.requestStop(TREE, InterruptMode.Immediate);
      await leases.requestPause(TREE, { mode: InterruptMode.Immediate });

      expect(await leases.renew(lease, seconds(30))).toBe(seconds(30));
      const next = await leases.reclaim(lease, seconds(30));

      expect(next?.token).toBe(2);
      expect((await leases.pauseOf(TREE)).fencedThroughToken).toBe(2);
    });
  },
);

/** One lease operation on the current lease; the lease after it. */
async function leaseMove(
  leases: ExecutionLeaseRepository,
  move: LeaseMove,
  lease: ExecutionLease | undefined,
): Promise<ExecutionLease | undefined> {
  if (move === "acquire")
    return (await leases.acquire(TREE.tenantId, TREE.rootExecutionId, hours(1))) ?? lease;
  if (lease === undefined) return lease;
  if (move === "renew") await leases.renew(lease, hours(1));
  else if (move === "yield") await leases.yield(lease);
  else if (move === "reclaim") return (await leases.reclaim(lease, hours(1))) ?? lease;
  else if (move === "release") await leases.release(lease);
  else await leases.retire(lease);
  return lease;
}

async function markMove(leases: ExecutionLeaseRepository, move: MarkMove): Promise<void> {
  if (move === "cancel") await leases.requestCancel(TREE);
  else if (move === "stop-after-step") await leases.requestStop(TREE, InterruptMode.AfterStep);
  else if (move === "stop-immediate") await leases.requestStop(TREE, InterruptMode.Immediate);
  else if (move === "pause-after-step")
    await leases.requestPause(TREE, { mode: InterruptMode.AfterStep });
  else if (move === "pause-immediate")
    await leases.requestPause(TREE, { mode: InterruptMode.Immediate });
  else await leases.unpause(TREE);
}

/** The marks as they must be: the cancel sticky, the stop and the pause escalating, the pause lifted by `unpause`. */
function applyToModel(
  model: { cancelled: boolean; stop?: InterruptMode; pause?: InterruptMode; isImmediate: boolean },
  move: MarkMove,
): void {
  if (move === "cancel") model.cancelled = true;
  else if (move === "stop-after-step") model.stop ??= InterruptMode.AfterStep;
  else if (move === "stop-immediate") model.stop = InterruptMode.Immediate;
  else if (move === "pause-after-step") model.pause ??= InterruptMode.AfterStep;
  else if (move === "pause-immediate") model.pause = InterruptMode.Immediate;
  else model.pause = undefined;
}
