import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { EffectUndoState } from "../../src/infrastructure/effect-undo.js";
import { readFencedUndoState } from "../../src/infrastructure/effect-undo-read.js";
import { isOfSlowWork, timedWork } from "../../src/infrastructure/fenced-work-time.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { onEffectCommit } from "../../src/infrastructure/in-memory-effect-writes.js";
/**
 * #500 — what the in-memory fenced-effect store and the contract's base class do beyond the
 * published contract: the high-water mark refuses a lower token even when the lease's epoch matches
 * it (a wiped lease store), a lease taken over while an asynchronous write ran refuses its commit,
 * the sweep removes the marks too, a key made by hand is checked, and the store refuses to run
 * beside another lease store (`IdempotencyError.StoreMismatch`).
 */
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { describe, expect, it } from "vitest";
import {} from "../../src/app/lease-lost.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  ExecutionLeaseRepository,
  InMemoryExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import {
  IdempotencyRunStatus,
  type EffectKey,
  type FencedEffectWork,
  type IdempotencyRunOutcome,
} from "../../src/infrastructure/fenced-effect.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFencedEffectRepository } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { keyOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, seconds, type Milliseconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** One instance's stores over a database of the test. */
function storesOn(database = new InMemoryDatabase(), clock = new VirtualClock()) {
  const application = applicationContextOf({
    name: "fenced-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: clock.now(),
    profiles: ["test"],
  });
  const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
  const effects = new InMemoryFencedEffectRepository(storeClockOf(clock), database, leases);
  return { clock, database, leases, effects };
}

async function held(leases: ExecutionLeaseRepository, executionId = "execution-1") {
  const lease = await leases.acquire("default", executionId, hours(1));
  if (lease === undefined) throw new Error("the lease is held");
  return lease;
}

const receipt = (text: string) => () => ({ receipt: text });

/** A lease store of another database (what a listed SQLite one is to the in-memory store). */
class ElsewhereExecutionLeaseRepository extends ExecutionLeaseRepository {
  requestStop(): Promise<boolean> {
    return Promise.resolve(true);
  }
  beginUndo(): Promise<never> {
    return Promise.reject(new Error("no undo here"));
  }
  finishUndo(): Promise<never> {
    return Promise.reject(new Error("no undo here"));
  }
  markedOf(): Promise<{ readonly isCancelRequested: boolean }> {
    return Promise.resolve({ isCancelRequested: false });
  }
  stopOf(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  requestPause(): Promise<void> {
    return Promise.resolve();
  }
  unpause(): Promise<void> {
    return Promise.resolve();
  }
  pauseOf(): Promise<Record<string, never>> {
    return Promise.resolve({});
  }
  raiseFrameworkHold(): Promise<never> {
    return Promise.reject(new Error("no hold here"));
  }
  latchHoldLift(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  clearFrameworkHold(): Promise<void> {
    return Promise.resolve();
  }
  cancelErasure(): Promise<never> {
    return Promise.reject(new Error("no erasure here"));
  }
  openErasure(): Promise<never> {
    return Promise.reject(new Error("no erasure here"));
  }
  actorRewriteOf(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  erasureJobOf(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  unfinishedErasures(): Promise<readonly []> {
    return Promise.resolve([]);
  }
  claimErasure(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  saveErasureState(): Promise<boolean> {
    return Promise.resolve(false);
  }
  finishErasure(): Promise<boolean> {
    return Promise.resolve(false);
  }
  treesOfScope(): Promise<{ readonly items: readonly [] }> {
    return Promise.resolve({ items: [] });
  }
  forksOf(): Promise<{ readonly items: readonly [] }> {
    return Promise.resolve({ items: [] });
  }
  markErased(): Promise<boolean> {
    return Promise.resolve(false);
  }
  treeGoneOf(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  listFrameworkHolds(): Promise<{ readonly items: readonly [] }> {
    return Promise.resolve({ items: [] });
  }
  recordSteer(): Promise<never> {
    return Promise.reject(new Error("no steer here"));
  }
  pendingSteerOf(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  claimSteer(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  clearSteer(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  ping(): Promise<void> {
    return Promise.resolve();
  }
  claimExecutionId(): Promise<boolean> {
    return Promise.resolve(true);
  }
  acquire(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  renew(): Promise<Milliseconds | undefined> {
    return Promise.resolve(undefined);
  }
  release(): Promise<void> {
    return Promise.resolve();
  }
  retire(): Promise<void> {
    return Promise.resolve();
  }
  yield(): Promise<Milliseconds | undefined> {
    return Promise.resolve(undefined);
  }
  reclaim(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  requestCancel(): Promise<boolean> {
    return Promise.resolve(true);
  }
  isCancelRequested(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

describe("#500: the in-memory fenced-effect store", () => {
  it("AC2: a token below the scope's mark is refused even when the lease's epoch is that token", async () => {
    const { database, leases, effects } = storesOn();
    await held(leases);
    // the lease store wiped (its epochs count from 1 again), the scope's mark kept at 2
    database.executionLeases.delete(treeKeyOf("default", "execution-1"));
    database.fencedEffectMarks.set("default:execution-1", {
      highestToken: 2,
      storedAt: 0,
      expiresAt: null,
    });
    const again = await held(leases);

    const refused = await effects
      .runOnce(keyOf(again), receipt("r1"))
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ExecutionError.Fenced);
    expect(refused).toMatchObject({ token: 1, observedToken: 2 });
    expect(database.fencedEffectResults.size).toBe(0);
  });

  it("AC2: a lease taken over while an asynchronous write ran refuses its commit: nothing applied", async () => {
    const { clock, database, leases, effects } = storesOn();
    const lease = await leases.acquire("default", "execution-1", seconds(30));
    if (lease === undefined) throw new Error("the lease is held");
    const other = storesOn(database, clock);
    let isApplied = false;

    const call = effects.runOnce(keyOf(lease), async () => {
      onEffectCommit(() => {
        isApplied = true;
      });
      await clock.advance(seconds(31));
      await held(other.leases);
      return { receipt: "late" };
    });

    await expect(call).rejects.toMatchObject({ token: 1, observedToken: 2 });
    expect(isApplied).toBe(false);
    expect(database.fencedEffectResults.size).toBe(0);
    expect(database.fencedEffectMarks.size).toBe(0);
  });

  it("the sweep's deletion removes a scope's mark whose expiry has come, and keeps a later one", async () => {
    const { clock, database, leases, effects } = storesOn();
    const soon = new Date(clock.now().getTime() + seconds(30));
    const later = new Date(clock.now().getTime() + seconds(300));
    await effects.runOnce(
      effectKeyForTesting(keyOf(await held(leases)), { expiresAt: soon }),
      receipt("a"),
    );
    await effects.runOnce(
      effectKeyForTesting(keyOf(await held(leases, "execution-2")), { expiresAt: later }),
      receipt("b"),
    );
    await clock.advance(seconds(60));

    await effects.deleteExpired(clock.now());

    expect([...database.fencedEffectMarks.keys()]).toEqual(["default:execution-2"]);
  });

  it("calls on two keys of one scope wait for each other and both run", async () => {
    const { leases, effects } = storesOn();
    const lease = await held(leases);

    const outcomes = await Promise.all([
      effects.runOnce(keyOf(lease, "charge"), receipt("a")),
      effects.runOnce(keyOf(lease, "notify"), receipt("b")),
    ]);

    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      IdempotencyRunStatus.Ran,
      IdempotencyRunStatus.Ran,
    ]);
  });

  it("refuses to run beside another lease store: IdempotencyError.StoreMismatch names both", async () => {
    const { clock, database, leases } = storesOn();
    const effects = new InMemoryFencedEffectRepository(
      storeClockOf(clock),
      database,
      new ElsewhereExecutionLeaseRepository(),
    );

    const refused = effects.runOnce(keyOf(await held(leases)), receipt("a"));

    await expect(refused).rejects.toBeInstanceOf(IdempotencyError.StoreMismatch);
    await expect(refused).rejects.toMatchObject({
      fencedEffectRepository: "InMemoryFencedEffectRepository",
      leaseRepository: "ElsewhereExecutionLeaseRepository",
    });
    expect(database.fencedEffectResults.size).toBe(0);
  });

  it("#1878: a timeout caused by a slow leader work is marked before a joined follower sees it", async () => {
    const { clock, database, leases } = storesOn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timeout = new StoreError.CallTimeout({
      store: "in-memory",
      operation: "runInTransaction",
      timeout: seconds(10),
      source: StoreOutcomeSource.Framework,
    });
    class TimeoutAfterSlowWork extends InMemoryFencedEffectRepository {
      protected override async runInTransaction<TResult>(
        _key: EffectKey,
        work: FencedEffectWork<TResult>,
      ): Promise<IdempotencyRunOutcome<TResult>> {
        void work();
        await gate;
        await clock.advance(seconds(6));
        throw timeout;
      }
    }
    const effects = new TimeoutAfterSlowWork(storeClockOf(clock), database, leases);
    const key = keyOf(await held(leases));
    const leaderWork = timedWork(clock, () => new Promise(() => undefined)) as FencedEffectWork<{
      receipt: string;
    }>;

    const leader = effects.runOnce(key, leaderWork).catch((error: unknown) => error);
    const follower = effects.runOnce(key, receipt("follower")).catch((error: unknown) => error);
    release();
    const [leaderError, followerError] = await Promise.all([leader, follower]);

    expect(leaderError).toBe(timeout);
    expect(followerError).toBe(timeout);
    expect(isOfSlowWork(leaderError)).toBe(true);
    expect(isOfSlowWork(followerError)).toBe(true);
  });

  it("#1621: markUndoBegun and relyOn refuse to run beside another lease store", async () => {
    const { clock, database, leases } = storesOn();
    const effects = new InMemoryFencedEffectRepository(
      storeClockOf(clock),
      database,
      new ElsewhereExecutionLeaseRepository(),
    );
    const key = effectKeyForTesting(keyOf(await held(leases)), {
      businessKey: "biz-1",
      withoutFingerprint: true,
    });

    const markRefused = effects.markUndoBegun(key, { by: "a".repeat(64) });
    const relyRefused = effects.relyOn(key, {});

    await expect(markRefused).rejects.toBeInstanceOf(IdempotencyError.StoreMismatch);
    await expect(relyRefused).rejects.toBeInstanceOf(IdempotencyError.StoreMismatch);
    await expect(markRefused).rejects.toMatchObject({
      fencedEffectRepository: "InMemoryFencedEffectRepository",
      leaseRepository: "ElsewhereExecutionLeaseRepository",
    });
    expect(database.fencedEffectMarks.size).toBe(0);
  });

  it("#1621: markUndoBegun raises the scope's high-water mark so a lower token is fenced", async () => {
    const { database, leases, effects } = storesOn();
    const first = await held(leases);
    await leases.release(first);
    const second = await held(leases);
    const key = effectKeyForTesting(keyOf(second), {
      businessKey: "biz-1",
      withoutFingerprint: true,
    });

    await effects.markUndoBegun(key, { by: "a".repeat(64) });

    expect(database.fencedEffectMarks.get(key.scopeKey)?.highestToken).toBe(second.token);
    // Lease store wiped so epoch starts from 1 again; the raised mark at 2 still fences token 1.
    database.executionLeases.delete(treeKeyOf("default", "execution-1"));
    const again = await held(leases);
    const refused = await effects
      .runOnce(keyOf(again), receipt("r1"))
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExecutionError.Fenced);
    expect(refused).toMatchObject({ token: 1, observedToken: second.token });
  });

  it("#1621: readFencedUndoState reports absent, unmarked, and begun states from the in-memory store", async () => {
    const { leases, effects } = storesOn();
    const key = effectKeyForTesting(keyOf(await held(leases)), {
      businessKey: "biz-1",
      withoutFingerprint: true,
    });

    expect(await readFencedUndoState(effects, key)).toBeUndefined();

    await effects.runOnce(key, receipt("ok"));
    expect(await readFencedUndoState(effects, key)).toEqual({
      undoState: undefined,
      makerId: undefined,
      reliedBy: undefined,
    });

    await effects.markUndoBegun(key, { by: "a".repeat(64) });
    expect(await readFencedUndoState(effects, key)).toEqual({
      undoState: EffectUndoState.Begun,
      makerId: undefined,
      reliedBy: undefined,
    });
  });
});

describe("#500: a fenced-effect key made by hand is checked", () => {
  it("#526 AC7: an empty name is IdempotencyError.InvalidName, as every invalid name, before anything runs", async () => {
    const { leases, effects } = storesOn();
    let runs = 0;

    const call = effects.runOnce(
      effectKeyForTesting(keyOf(await held(leases)), { name: "" }),
      () => {
        runs += 1;
        return null;
      },
    );

    await expect(call).rejects.toBeInstanceOf(IdempotencyError.InvalidName);
    expect(runs).toBe(0);
  });

  for (const [problem, change, message] of [
    ["a scope key of other parts", { scopeKey: "default:execution-2" }, /is not the scope of/],
    ["a token below 1", { token: 0 }, /not a lease epoch/],
    ["a fractional token", { token: 1.5 }, /not a lease epoch/],
    ["an empty idempotency key", { idempotencyKey: "" }, /must not be empty/],
  ] as const) {
    it(`${problem} is refused before anything runs`, async () => {
      const { leases, effects } = storesOn();
      let runs = 0;

      const call = effects.runOnce(
        effectKeyForTesting(keyOf(await held(leases)), { ...change }),
        () => {
          runs += 1;
          return null;
        },
      );

      await expect(call).rejects.toThrow(message);
      await expect(call).rejects.toBeInstanceOf(IdempotencyError.InvalidKey);
      expect(runs).toBe(0);
    });
  }
});
