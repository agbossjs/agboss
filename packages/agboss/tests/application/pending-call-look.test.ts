/**
 * #1843 — nothing ends a call of unknown outcome on its own, so the log says it: once when a call has waited longer
 * than `pendingCallWarningAfter`, again when there are more, and after the same time once more; the warning names the
 * oldest call and what to do. The look reads the shared store seldom and changes nothing.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PENDING_CALL_WARNING_AFTER,
  PENDING_CALLS_EVERY,
  pendingCallLookOf,
} from "../../src/application/pending-call-look.js";
import { SILENT_LOG } from "../../src/infrastructure/logger.js";
import type {
  OutboundCallRecord,
  StalePendingCalls,
} from "../../src/infrastructure/outbound-call-record.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const callAt = (at: Date, started = true): OutboundCallRecord =>
  asFixture<OutboundCallRecord>({
    idempotencyKey: "call-1",
    target: "payments",
    operation: "charge",
    tenantId: "acme",
    executionId: "execution-1",
    request: '{"card":"4242"}',
    recordedAt: at.toISOString(),
    ...(started ? { attemptStartedAt: at.toISOString() } : {}),
  });

/** The look over a store that answers `calls.now`, with what it asked and what it logged. */
function looking(after?: Milliseconds) {
  const clock = new VirtualClock();
  const calls: { now: StalePendingCalls } = { now: { count: 0 } };
  const asked: number[] = [];
  const warned: { code: string; text: string; of: unknown }[] = [];
  const look = pendingCallLookOf({
    clock,
    after,
    outboundCalls: {
      pendingSince: (before) => {
        asked.push(clock.now().getTime() - before.getTime());
        return Promise.resolve(calls.now);
      },
    },
    log: {
      ...SILENT_LOG,
      warn: (code, text, of) => {
        warned.push({ code, text, of });
      },
    },
  });
  const later = async (time: Milliseconds) => {
    await clock.advance(time);
    await look.run();
  };
  return { look, clock, calls, asked, warned, later };
}

describe("#1843: the warning about calls of unknown outcome", () => {
  it("asks for the calls older than 24 hours when nothing is set, else older than what is set", async () => {
    const standard = looking();
    const own = looking(hours(2));
    await standard.look.run();
    await own.look.run();

    expect(DEFAULT_PENDING_CALL_WARNING_AFTER).toBe(hours(24));
    expect(standard.look.name).toBe("pending-calls");
    expect(standard.asked).toEqual([hours(24)]);
    expect(own.asked).toEqual([hours(2)]);
    expect([...standard.warned, ...own.warned]).toEqual([]);
  });

  it("names how many, the oldest call, how long it waited and what to do; never its request", async () => {
    const { look, clock, calls, warned } = looking(hours(2));
    calls.now = { count: 3, oldest: callAt(new Date(clock.now().getTime() - hours(5))) };
    await look.run();

    expect(warned).toEqual([
      {
        code: "outbound-call.unsettled",
        text: "3 outbound call(s) have been of unknown outcome for more than 120 minutes, and nothing ends them on their own. The oldest, call-1 (payments charge), has waited 300 minutes: find out from the peer whether it was carried out, then say so with app.settleOutboundCall or agboss executions settle-outbound",
        of: { executionId: "execution-1", tenantId: "acme" },
      },
    ]);
  });

  it("counts from when it was recorded, for a call that says no start of its attempt", async () => {
    const { look, clock, calls, warned } = looking(hours(2));
    calls.now = { count: 1, oldest: callAt(new Date(clock.now().getTime() - hours(3)), false) };
    await look.run();

    expect(warned[0]?.text).toContain("has waited 180 minutes");
  });

  it("reads the store at most once in five minutes, more often only for a shorter time", async () => {
    const long = looking(hours(2));
    await long.look.run();
    await long.later((PENDING_CALLS_EVERY - 1) as Milliseconds);
    expect(long.asked).toHaveLength(1);
    await long.later(1 as Milliseconds);
    expect(long.asked).toHaveLength(2);

    const short = looking(minutes(1));
    await short.look.run();
    await short.later(seconds(59));
    expect(short.asked).toHaveLength(1);
    await short.later(seconds(1));
    expect(short.asked).toHaveLength(2);
  });

  it("says the same once, more calls at once, and the same again after that time", async () => {
    const { look, clock, calls, warned, later } = looking(hours(1));
    const oldest = callAt(clock.now());
    calls.now = { count: 2, oldest };
    await look.run();
    await later(minutes(10));
    expect(warned).toHaveLength(1);

    calls.now = { count: 3, oldest };
    await later(minutes(10));
    expect(warned).toHaveLength(2);

    calls.now = { count: 1, oldest };
    await later(minutes(55));
    expect(warned).toHaveLength(2);
    await later(minutes(5));
    expect(warned).toHaveLength(3);
  });

  it("does not warn when the store reports a count with no oldest call", async () => {
    const { look, calls, warned } = looking(hours(1));
    calls.now = { count: 1 };
    await look.run();

    expect(warned).toEqual([]);
  });

  it("starts afresh once none waits: the next one is told at once", async () => {
    const { look, clock, calls, warned, later } = looking(hours(1));
    calls.now = { count: 1, oldest: callAt(clock.now()) };
    await look.run();
    calls.now = { count: 0 };
    await later(minutes(10));
    calls.now = { count: 1, oldest: callAt(clock.now()) };
    await later(minutes(10));

    expect(warned).toHaveLength(2);
  });
});
