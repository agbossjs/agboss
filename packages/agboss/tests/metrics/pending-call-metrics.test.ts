/**
 * #1843 — the calls of unknown outcome as gauges over the shared store: how many, and how long the oldest has waited;
 * both read 0 when none waits, and a failed read reports neither and warns once per streak.
 */
import { describe, expect, it } from "vitest";
import { SILENT_LOG } from "../../src/infrastructure/logger.js";
import type {
  OutboundCallRecord,
  StalePendingCalls,
} from "../../src/infrastructure/outbound-call-record.js";
import { pendingCallGaugesOf } from "../../src/metrics/pending-call-metrics.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { collect, instanceMeter, valueOf } from "./support/metric-reader.js";

const PENDING = "agboss.cluster.outbound_calls.pending";
const OLDEST = "agboss.cluster.outbound_calls.oldest_pending.age";

function metered(read?: (before: Date) => Promise<StalePendingCalls>) {
  const clock = new VirtualClock();
  const meter = instanceMeter();
  const warned: string[] = [];
  const { callback, observables } = pendingCallGaugesOf(meter.provider.getMeter("test"), {
    clock,
    log: {
      ...SILENT_LOG,
      warn: (code, text) => {
        warned.push(`${code}: ${text}`);
      },
    },
    ...(read === undefined ? {} : { outboundCalls: { pendingSince: read } }),
  });
  meter.provider.getMeter("test").addBatchObservableCallback(callback, observables);
  return { clock, meter, warned };
}

const callOf = (times: Partial<OutboundCallRecord>) => asFixture<OutboundCallRecord>(times);

describe("#1843: the gauges of the calls of unknown outcome", () => {
  it("how many wait now, and the age of the oldest since its last attempt, in seconds", async () => {
    const asked: Date[] = [];
    const found: { calls: StalePendingCalls } = { calls: { count: 0 } };
    const { clock, meter } = metered((before) => {
      asked.push(before);
      return Promise.resolve(found.calls);
    });
    const at = (ago: number) => new Date(clock.now().getTime() - ago).toISOString();
    found.calls = {
      count: 4,
      oldest: callOf({ attemptStartedAt: at(hours(2)), recordedAt: at(hours(9)) }),
    };
    const collected = await collect(meter);

    expect(asked).toEqual([clock.now()]);
    expect(valueOf(collected, PENDING)).toBe(4);
    expect(valueOf(collected, OLDEST)).toBe(7200);

    found.calls = { count: 1, oldest: callOf({ recordedAt: at(hours(1)) }) };
    expect(valueOf(await collect(meter), OLDEST)).toBe(3600);
    // the store's clock is ahead of this instance's
    found.calls = { count: 1, oldest: callOf({ attemptStartedAt: at(0 - hours(1)) }) };
    expect(valueOf(await collect(meter), OLDEST)).toBe(0);
  });

  it("none waits: both read 0; no store to read: neither is reported", async () => {
    const none = await collect(metered(() => Promise.resolve({ count: 0 })).meter);
    const unread = await collect(metered().meter);

    expect([valueOf(none, PENDING), valueOf(none, OLDEST)]).toEqual([0, 0]);
    expect([valueOf(unread, PENDING), valueOf(unread, OLDEST)]).toEqual([undefined, undefined]);
  });

  it("a failed read reports neither and warns once, until a read succeeds again", async () => {
    const fail = { now: true };
    const { meter, warned } = metered(() =>
      fail.now ? Promise.reject(new Error("the store is down")) : Promise.resolve({ count: 0 }),
    );
    const first = await collect(meter);
    await collect(meter);
    expect(valueOf(first, PENDING)).toBeUndefined();
    expect(warned).toEqual([
      "metrics.pending-calls-unreadable: the pending outbound calls could not be counted for the metrics: Error: the store is down",
    ]);

    fail.now = false;
    expect(valueOf(await collect(meter), PENDING)).toBe(0);
    fail.now = true;
    await collect(meter);
    expect(warned).toHaveLength(2);
  });
});
