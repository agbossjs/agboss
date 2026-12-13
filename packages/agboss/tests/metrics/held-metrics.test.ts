/**
 * #1552 AC3: the held trees as gauges — `agboss.cluster.executions.held` (0.1.2's, unchanged), per reason
 * (`…held.by_reason`) and the oldest hold's age per reason (`…oldest_held.age`), read from the shared lease store at
 * each collection, paged; every reason reads 0 when none is held, so no series vanishes; a failed read reports none
 * and warns once per streak.
 */
import { describe, expect, it } from "vitest";
import { HoldReason, type HeldTree } from "../../src/infrastructure/execution-hold.js";
import {
  HELD_PAGE,
  HELD_PAGES,
  heldByReason,
  heldGaugesOf,
  type HeldMetricSources,
} from "../../src/metrics/held-metrics.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { collect, instanceMeter, valueOf } from "./support/metric-reader.js";
import { asFixture } from "../helpers/as-fixture.js";

const HELD = "agboss.cluster.executions.held";
const BY_REASON = "agboss.cluster.executions.held.by_reason";
const OLDEST = "agboss.cluster.executions.oldest_held.age";

const treeOf = (n: number, reason: HoldReason, heldAt: number): HeldTree => ({
  tenantId: "default",
  rootExecutionId: `root-${String(n)}`,
  hold: { reason, heldAt, liftAt: null, holdEpoch: 1 },
});

/** The gauges over a listing of `trees`, paged by the query's `limit`; `fail` makes every read throw. */
function metered(trees: readonly HeldTree[], clock: VirtualClock, fail = { now: false }) {
  const meter = instanceMeter();
  const warned: string[] = [];
  const queries: { limit: number; after?: string | undefined }[] = [];
  const sources: HeldMetricSources = {
    clock,
    log: {
      info: () => undefined,
      warn: (code) => {
        warned.push(code);
      },
      error: () => undefined,
    },
    holds: {
      listFrameworkHolds: (query) => {
        queries.push({ limit: query.limit, after: query.after });
        if (fail.now) return Promise.reject(new Error("the store is down"));
        const from = query.after === undefined ? 0 : Number(query.after);
        const items = trees.slice(from, from + query.limit);
        const next = from + query.limit < trees.length ? String(from + query.limit) : undefined;
        return Promise.resolve({ items, ...(next === undefined ? {} : { next }) });
      },
    },
  };
  const { callback, observables } = heldGaugesOf(meter.provider.getMeter("test"), sources);
  meter.provider.getMeter("test").addBatchObservableCallback(callback, observables);
  return { meter, warned, queries };
}

describe("#1552 AC3: the held gauges", () => {
  it("the total, the count of each reason and how long its oldest has been held, in seconds", async () => {
    const clock = new VirtualClock();
    const now = clock.now().getTime();
    const trees = [
      treeOf(1, HoldReason.NoCompatibleBuild, now - minutes(10)),
      treeOf(2, HoldReason.NoCompatibleBuild, now - minutes(30)),
      treeOf(3, HoldReason.CheckpointUnreadable, now - seconds(5)),
    ];
    const { meter } = metered(trees, clock);
    const collected = await collect(meter);

    expect(valueOf(collected, HELD)).toBe(3);
    expect(valueOf(collected, BY_REASON, { reason: HoldReason.NoCompatibleBuild })).toBe(2);
    expect(valueOf(collected, BY_REASON, { reason: HoldReason.CheckpointUnreadable })).toBe(1);
    expect(valueOf(collected, BY_REASON, { reason: HoldReason.ModelSnapshotMismatch })).toBe(0);
    expect(valueOf(collected, OLDEST, { reason: HoldReason.NoCompatibleBuild })).toBe(1800);
    expect(valueOf(collected, OLDEST, { reason: HoldReason.CheckpointUnreadable })).toBe(5);
    expect(valueOf(collected, OLDEST, { reason: HoldReason.RequiredInputMissing })).toBe(0);
    expect(collected.get(BY_REASON)?.points).toHaveLength(Object.values(HoldReason).length);
  });

  it("nothing held: every reason reads 0, and a hold stamped ahead of this clock reads age 0", async () => {
    const clock = new VirtualClock();
    const empty = await collect(metered([], clock).meter);
    const ahead = await collect(
      metered([treeOf(1, HoldReason.RestoredValueInvalid, clock.now().getTime() + 1000)], clock)
        .meter,
    );

    expect(valueOf(empty, HELD)).toBe(0);
    for (const reason of Object.values(HoldReason)) {
      expect(valueOf(empty, BY_REASON, { reason })).toBe(0);
      expect(valueOf(empty, OLDEST, { reason })).toBe(0);
    }
    expect(valueOf(ahead, OLDEST, { reason: HoldReason.RestoredValueInvalid })).toBe(0);
  });

  it(`the listing is paged by ${String(HELD_PAGE)}, at most ${String(HELD_PAGES)} pages`, async () => {
    const clock = new VirtualClock();
    const trees = Array.from({ length: HELD_PAGE * HELD_PAGES + 7 }, (_, n) =>
      treeOf(n, HoldReason.NoCompatibleBuild, clock.now().getTime()),
    );
    const { meter, queries } = metered(trees, clock);
    const collected = await collect(meter);

    expect(queries).toHaveLength(HELD_PAGES);
    expect(queries[0]).toEqual({ limit: HELD_PAGE, after: undefined });
    expect(queries[1]).toEqual({ limit: HELD_PAGE, after: String(HELD_PAGE) });
    expect(valueOf(collected, HELD)).toBe(HELD_PAGE * HELD_PAGES);
  });

  it("a failed read reports none and warns once per streak; a read that succeeds ends the streak", async () => {
    const clock = new VirtualClock();
    const fail = { now: true };
    const { meter, warned } = metered([treeOf(1, HoldReason.NoCompatibleBuild, 0)], clock, fail);
    const first = await collect(meter);
    await collect(meter);
    fail.now = false;
    const back = await collect(meter);
    fail.now = true;
    await collect(meter);

    expect(valueOf(first, HELD)).toBeUndefined();
    expect(valueOf(back, HELD)).toBe(1);
    expect(warned).toEqual(["metrics.held-unreadable", "metrics.held-unreadable"]);
  });

  it("an instance without a lease store to read reports nothing", async () => {
    const meter = instanceMeter();
    const { callback, observables } = heldGaugesOf(meter.provider.getMeter("test"), {
      clock: new VirtualClock(),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    meter.provider.getMeter("test").addBatchObservableCallback(callback, observables);

    expect(valueOf(await collect(meter), HELD)).toBeUndefined();
  });

  it("a reason this build does not know is counted in the total only", () => {
    const unknown = {
      ...treeOf(1, HoldReason.NoCompatibleBuild, 0),
      hold: { reason: "future-reason", heldAt: 0, liftAt: null, holdEpoch: 1 },
    };
    const byReason = heldByReason([
      asFixture<HeldTree>(unknown),
      treeOf(2, HoldReason.NoCompatibleBuild, 7),
    ]);

    expect([...byReason.keys()]).toEqual(Object.values(HoldReason));
    expect(byReason.get(HoldReason.NoCompatibleBuild)).toEqual({ count: 1, oldestHeldAt: 7 });
  });
});
