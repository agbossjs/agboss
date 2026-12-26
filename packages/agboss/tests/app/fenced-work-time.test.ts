/** #1878: which timeouts of a fenced effect are of its own work, and so say nothing of the store. */
import { describe, expect, it } from "vitest";
import { isUnreached } from "../../src/app/store-outages.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { StoreCallKind } from "../../src/app/store-call-kind.js";
import { timedOut } from "../../src/app/store-call-outcome.js";
import { withTimedWork } from "../../src/app/timed-effect-work.js";
import {
  ExecutionRecordRepository,
  FencedEffectRepository,
  StoreOutcomeSource,
} from "../../src/index.js";
import { tellOfWork, timedWork } from "../../src/infrastructure/fenced-work-time.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";

const call = { store: "database", operation: "withTransaction" };
const timeoutOf = (timeout: Milliseconds): StoreError.CallTimeout =>
  new StoreError.CallTimeout({ ...call, timeout, source: StoreOutcomeSource.Command });

/** Whether `error` says that the store was not reached, once it ended a call whose work took `took`. */
async function isOutage(error: Error, took: Milliseconds): Promise<boolean> {
  const clock = new VirtualClock();
  const work = timedWork(clock, () => clock.sleep(took));
  const ran = work();
  await clock.advance(took);
  await ran;
  // what comes after the work is the store's
  await clock.advance(seconds(30));
  tellOfWork(error, work);
  return isUnreached(error);
}

describe("a fenced effect's call that ran out of time", () => {
  it("is no outage from half of the limit on that its work took", async () => {
    expect(await isOutage(timeoutOf(seconds(10)), seconds(4))).toBe(true);
    expect(await isOutage(timeoutOf(seconds(10)), seconds(5))).toBe(false);
    expect(await isOutage(timeoutOf(seconds(10)), seconds(12))).toBe(false);
  });

  it("is an outage by any other error, however long its work took", async () => {
    const lost = new StoreError.OutcomeUnknown({ ...call, source: StoreOutcomeSource.Transport });
    const gone = new StoreError.Unavailable({ ...call, source: StoreOutcomeSource.Transport });
    expect(await isOutage(lost, seconds(12))).toBe(true);
    expect(await isOutage(gone, seconds(12))).toBe(true);
  });

  it("is an outage when a statement ran out of its own time: the error has a cause", async () => {
    const error = new StoreError.CallTimeout({
      ...call,
      timeout: seconds(10),
      source: StoreOutcomeSource.Command,
      cause: new Error("operation exceeded time limit"),
    });
    expect(await isOutage(error, seconds(12))).toBe(true);
  });

  it("is an outage when the work itself threw the timeout: it is of another store's call", async () => {
    const clock = new VirtualClock();
    const other = timeoutOf(seconds(1));
    const work = timedWork(clock, async () => {
      await clock.sleep(seconds(8));
      throw other;
    });
    const ran = expect(work()).rejects.toBe(other);
    await clock.advance(seconds(8));
    await ran;
    tellOfWork(other, work);
    const own = timeoutOf(seconds(10));
    tellOfWork(own, work);

    expect([isUnreached(other), isUnreached(own)]).toEqual([true, false]);
  });

  it("counts a work that still runs up to now, and adds up the runs of one that a store ran again", async () => {
    const clock = new VirtualClock();
    const work = timedWork(clock, () => new Promise(() => undefined));
    void work();
    await clock.advance(seconds(3));
    const early = timeoutOf(seconds(10));
    tellOfWork(early, work);
    void work();
    await clock.advance(seconds(3));
    const late = timeoutOf(seconds(10));
    tellOfWork(late, work);

    expect([isUnreached(early), isUnreached(late)]).toEqual([true, false]);
  });

  it("keeps the time of the next run when one the store gave up on ends, by an error too", async () => {
    const clock = new VirtualClock();
    const other = timeoutOf(seconds(1));
    const ends: ((error: Error) => void)[] = [];
    const work = timedWork(clock, () => new Promise((_, reject) => ends.push(reject)));
    const first = expect(work()).rejects.toBe(other);
    void work();
    ends[0]?.(other);
    await first;
    await clock.advance(seconds(6));
    const own = timeoutOf(seconds(10));
    tellOfWork(own, work);

    expect(isUnreached(own)).toBe(false);
  });

  it("is an outage when the lease had little time left: its work is measured by what a call has otherwise", async () => {
    const unreachedAfter = async (took: Milliseconds, bound: Milliseconds): Promise<boolean> => {
      const clock = new VirtualClock();
      const work = timedWork(clock, () => new Promise(() => undefined));
      void work();
      await clock.advance(took);
      const facts = {
        ...call,
        contract: "FencedEffectRepository",
        call: { contract: FencedEffectRepository, args: ["key", work] },
        kind: StoreCallKind.Leased,
        bound,
        lease: undefined,
      };
      return isUnreached(timedOut({ clock }, facts));
    };

    // the renewals went unanswered, and 4 s of the lease were left when the step began
    expect(await unreachedAfter(seconds(2), seconds(4))).toBe(true);
    expect(await unreachedAfter(seconds(8), seconds(8))).toBe(false);
    expect(await unreachedAfter(seconds(14), seconds(30))).toBe(true);
    expect(await unreachedAfter(seconds(15), seconds(30))).toBe(false);
  });

  it("is an outage when its work never began, or nobody timed it", () => {
    const [unbegun, untimed] = [timeoutOf(seconds(10)), timeoutOf(seconds(10))];
    tellOfWork(
      unbegun,
      timedWork(new VirtualClock(), () => undefined),
    );
    tellOfWork(untimed, () => undefined);
    tellOfWork(untimed, undefined);

    expect([isUnreached(unbegun), isUnreached(untimed)]).toEqual([true, true]);
  });

  it("changes nothing of the work: its result, its promise's, or its error", async () => {
    const clock = new VirtualClock();
    const failed = new Error("declined");
    const throwing = timedWork(clock, () => {
      throw failed;
    });
    const plain = { plain: true };

    expect(timedWork(clock, () => 7)()).toBe(7);
    expect(timedWork(clock, () => null)()).toBeNull();
    expect(timedWork(clock, () => plain)()).toBe(plain);
    await expect(timedWork(clock, () => Promise.resolve(8))()).resolves.toBe(8);
    await expect(timedWork(clock, () => Promise.reject(failed))()).rejects.toBe(failed);
    expect(throwing).toThrow(failed);
  });

  it("stops timing a synchronous work when it returns", async () => {
    const clock = new VirtualClock();
    let work: () => unknown = () => undefined;
    work = timedWork(clock, () => {
      return 1;
    });
    expect(work()).toBe(1);
    await clock.advance(seconds(30));
    const timeout = timeoutOf(seconds(10));
    tellOfWork(timeout, work);
    expect(isUnreached(timeout)).toBe(true);
  });

  it("keeps an earlier thrown error when a later run succeeds", async () => {
    const clock = new VirtualClock();
    const other = timeoutOf(seconds(1));
    let calls = 0;
    const work = timedWork(clock, async () => {
      calls += 1;
      await clock.sleep(seconds(1));
      if (calls === 1) throw other;
      return "ok";
    });
    const first = expect(work()).rejects.toBe(other);
    await clock.advance(seconds(1));
    await first;
    const second = work();
    await clock.advance(seconds(1));
    await expect(second).resolves.toBe("ok");
    tellOfWork(other, work, seconds(1));
    expect(isUnreached(other)).toBe(true);
  });

  it("ignores non-timeout errors even when a shorter limit is passed", async () => {
    const clock = new VirtualClock();
    const work = timedWork(clock, () => clock.sleep(seconds(8)));
    const ran = work();
    await clock.advance(seconds(8));
    await ran;
    const lost = new StoreError.OutcomeUnknown({ ...call, source: StoreOutcomeSource.Transport });
    tellOfWork(lost, work, seconds(1));
    expect(isUnreached(lost)).toBe(true);
  });
});

describe("withTimedWork", () => {
  abstract class SubFenced extends FencedEffectRepository {}

  it("wraps only runOnce on FencedEffectRepository (or a subclass) when work is a function", async () => {
    const clock = new VirtualClock();
    const fn = () => clock.sleep(seconds(8));
    const same = (
      contract: typeof FencedEffectRepository | typeof ExecutionRecordRepository,
      op: string,
      args: readonly unknown[],
    ) => withTimedWork(contract, op, args, { clock });

    expect(same(ExecutionRecordRepository, "runOnce", ["k", fn])[1]).toBe(fn);
    expect(same(FencedEffectRepository, "read", ["k", fn])[1]).toBe(fn);
    expect(same(FencedEffectRepository, "runOnce", ["k", "not-a-fn"])[1]).toBe("not-a-fn");

    for (const contract of [FencedEffectRepository, SubFenced]) {
      const wrapped = withTimedWork(contract, "runOnce", ["k", fn, "extra"], { clock });
      expect(wrapped[0]).toBe("k");
      expect(wrapped[1]).not.toBe(fn);
      expect(wrapped[2]).toBe("extra");
      const ran = (wrapped[1] as () => Promise<unknown>)();
      await clock.advance(seconds(8));
      await ran;
      const err = timeoutOf(seconds(10));
      tellOfWork(err, wrapped[1]);
      expect(isUnreached(err)).toBe(false);
    }
  });
});
