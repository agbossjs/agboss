/**
 * #1616: the in-memory queues and the SQLite ones answer the same to any history of queueing, claiming, waiting, ending, giving back,
 * lost leases and holds — the pure rules of `tenant-fairness.ts` against the one SQL statement that restates them.
 */
import { describe, expect, it } from "vitest";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import type { QueueClaimFairness } from "../../src/infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { seconds } from "../../src/units/index.js";
import { inMemoryStore, sqliteStore, type QueuePair } from "./fixtures/queue-pairs.js";

const STEPS = 160;
const T0 = Date.parse("2026-01-05T08:00:00Z");

/** Whole numbers below a bound, the same for the same seed (a linear congruential generator). */
function drawsOf(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

interface Claimed {
  readonly tenantId: string;
  readonly executionId: string;
  readonly claimedAt: Date;
  readonly isRoot: boolean;
}

/** The claim by id of the isolated child at `pick` of all that are queued, whether its tenant has a place or not. */
async function isolatedOf(
  children: QueuePair["children"],
  pick: number,
  fairness: QueueClaimFairness,
): Promise<QueuedChildExecution | undefined> {
  const all = await children.findQueuedIsolatedWorkerChildren(100);
  const ids = all.map((row) => `${row.executionId} ${row.tenantId}`).sort();
  const [id, tenantId] = ids[pick % Math.max(ids.length, 1)]?.split(" ") ?? [];
  if (id === undefined || tenantId === undefined) return undefined;
  return children.claimIsolatedWorkerByTenantIdAndExecutionId(tenantId, id, undefined, fairness);
}

/** One step of the history, played on a pair: what it answered, in words. */
type Step = (pair: QueuePair) => Promise<string>;

/** The history of a seed: each step is drawn once and played on both pairs. */
class History {
  readonly #draw: (below: number) => number;
  readonly claimed: Claimed[] = [];
  #number = 0;

  constructor(seed: number) {
    this.#draw = drawsOf(seed);
  }

  next(): Step {
    const kind = this.#draw(13);
    if (kind === 12) return this.#retention;
    if (kind < 4) return this.#queued();
    if (kind < 9) return this.#claim();
    return this.#moved();
  }

  /** The retention, of all that is over by now: what it leaves of the levels decides the turns after it. */
  readonly #retention: Step = async ({ clock, roots, statesKept, levelsKept }) => {
    const count = await roots.deleteExpiredBefore(clock.now());
    return `${String(count)} deleted, ${String(statesKept())} of ${String(levelsKept())} levels kept`;
  };

  #tenant = (): string => `t-${String(this.#draw(4))}`;

  #queued(): Step {
    const tenantId = this.#tenant();
    const id = `e-${String((this.#number += 1)).padStart(4, "0")}`;
    // the times collide often: the id decides then
    const row = {
      tenantId,
      tenantWeight: 1 + this.#draw(7),
      queuedAt: new Date(T0 + this.#draw(6)),
    };
    if (this.#draw(2) === 0) {
      // #1665: some roots are mirrored work, which moves no level and no tenant
      const isShadowDryRun = this.#draw(4) === 0 ? true : undefined;
      return async ({ roots }) => {
        await roots.enqueue(queuedRoot(id, { ...row, threadId: id, isShadowDryRun }));
        return `queued ${id}`;
      };
    }
    const child = queuedChild(id, {
      ...row,
      rootExecutionId: `${id}-root`,
      parentExecutionId: `${id}-root`,
      depth: 2 + this.#draw(3),
      ...(this.#draw(3) === 0 ? { placement: ChildPlacement.IsolatedWorker } : {}),
    });
    return async ({ children }) => `queued ${id} ${String(await children.saveIfAbsent(child))}`;
  }

  #fairness(): QueueClaimFairness {
    const strategies = Object.values(QueueBalancingStrategy);
    return {
      strategy: strategies[this.#draw(strategies.length)] ?? QueueBalancingStrategy.Fifo,
      ...(this.#draw(2) === 0 ? {} : { maxConcurrentPerTenant: 1 + this.#draw(3) }),
      ...(this.#draw(4) === 0 ? { excludeTenantIds: [this.#tenant()] } : {}),
      ...(this.#draw(4) === 0 ? { areLeasesElsewhere: true } : {}),
    };
  }

  #claim(): Step {
    const fairness = this.#fairness();
    const kind = this.#draw(3);
    const isRoot = kind === 0;
    const pick = this.#draw(5);
    const isLeased = this.#draw(4) > 0;
    return async ({ roots, children, leases }) => {
      const room: unknown[] = [
        await roots.hasQueuedUnderCap?.(fairness),
        await children.hasQueuedUnderCap?.(fairness),
      ];
      const listed = await children.findQueuedIsolatedWorkerChildren(5, undefined, fairness);
      room.push(...listed.map((row) => row.executionId));
      const row = isRoot
        ? await roots.claimNextQueued(undefined, undefined, fairness)
        : kind === 1
          ? await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness)
          : await isolatedOf(children, pick, fairness);
      if (row?.claimedAt === undefined) return `none, room ${room.join()}`;
      const { tenantId, executionId, claimedAt } = row;
      if (
        !this.claimed.some(
          (other) =>
            other.executionId === executionId && other.claimedAt.getTime() === claimedAt.getTime(),
        )
      )
        this.claimed.push({ tenantId, executionId, claimedAt, isRoot });
      if (isLeased) await leases.acquire(tenantId, executionId, seconds(30));
      return `claimed ${executionId} for ${String(row.fairCharge)}, room ${room.join()}`;
    };
  }

  /** Something happens to a claimed row: it ends, pauses, waits, goes on, is given back or its tree is held. */
  #moved(): Step {
    const row = this.claimed[this.#draw(Math.max(this.claimed.length, 1))];
    const kind = this.#draw(8);
    if (row === undefined) return () => Promise.resolve("nothing claimed");
    const { tenantId, executionId, claimedAt, isRoot } = row;
    // a lease's token is 1 at its first take: 1 is the holder's, 0 a late one, 2 a later holder's
    const token = this.#draw(3);
    if (kind < 2)
      return async ({ roots, children }) => {
        const queue = isRoot ? roots : children;
        const marked = queue.markWaitingForChildren?.(tenantId, executionId, kind === 0, token);
        return `waiting ${String(await marked)}`;
      };
    if (kind === 2)
      return async ({ roots, children }) => {
        if (isRoot)
          return `back ${String(await roots.requeueIfClaimed(tenantId, executionId, claimedAt))}`;
        const stored = await children.findByTenantIdAndExecutionId(tenantId, executionId);
        return `back ${String(stored !== undefined && (await children.saveIfAbsent(stored)))}`;
      };
    if (kind === 7)
      return async ({ roots }) => {
        // a third of them queues a parked root again
        const isParked = await roots.parkByTenantIdAndExecutionId(tenantId, executionId, claimedAt);
        const isBack =
          token === 0 && (await roots.unparkByTenantIdAndExecutionId(tenantId, executionId));
        return `parked ${String(isParked)}, unparked ${String(isBack)}`;
      };
    if (kind === 3)
      return async ({ leases }) => {
        const tree = { tenantId, rootExecutionId: isRoot ? executionId : `${executionId}-root` };
        await leases.raiseFrameworkHold(tree, { reason: HoldReason.NoCompatibleBuild });
        return "held";
      };
    const status = kind === 4 ? ExecutionRecordStatus.Paused : ExecutionRecordStatus.Answered;
    return async ({ roots, children }) => {
      const ended = isRoot
        ? roots.completeByTenantIdAndExecutionId(tenantId, executionId, status)
        : children.completeByTenantIdAndExecutionId(tenantId, executionId, { status });
      return `ended ${String(await ended)}`;
    };
  }
}

describe("#1616: the in-memory and the SQLite queues claim alike", () => {
  it.each(Array.from({ length: 25 }, (_, index) => index + 1))("history %i", async (seed) => {
    const history = new History(seed);
    const clock = new VirtualClock();
    const memory = inMemoryStore()(clock);
    const file = sqliteStore()(clock);
    const told: string[] = [];
    let claims = 0;
    for (let step = 0; step < STEPS; step += 1) {
      const play = history.next();
      const answer = await play(memory);
      told.push(answer);
      expect(await play(file), `after:\n${told.join("\n")}`).toBe(answer);
      if (answer.startsWith("claimed")) claims += 1;
      if (step % 5 === 0) await clock.advance(seconds(4));
    }
    expect(claims).toBeGreaterThan(10);
  });
});
