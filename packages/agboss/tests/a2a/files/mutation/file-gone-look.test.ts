/**
 * Tests for `FileGoneLook` and `fileExpiryOf`: interval hashing, salt rotation, limits, failure stop,
 * clock rollback, warning deduplication, unreadable records, and option forwarding.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { fileExpiryOf } from "../../../../src/application/file-expiry.js";
import {
  FileGoneLook,
  GONE_DOUBLE_BELOW,
  GONE_HASH_SPACE,
  GONE_OWNERS_EVERY,
  GONE_PASS_TIME_LIMIT,
  MAX_GONE_ASKS_PER_PASS,
  MAX_GONE_FAILURES_IN_A_ROW,
  ownerPositionOf,
} from "../../../../src/application/file-gone-look.js";
import { ComponentOptions } from "../../../../src/components/component-options.js";
import { StoreError } from "../../../../src/core/error-families/store-errors.js";
import type { FileOwner, FileRepository } from "../../../../src/infrastructure/file.repository.js";
import type { FrameworkLog } from "../../../../src/infrastructure/logger.js";
import { VirtualClock } from "../../../../src/testing/clock.js";
import { seconds, type Milliseconds } from "../../../../src/units/index.js";
import { asFixture } from "../../../helpers/as-fixture.js";

const T0 = new Date("2026-01-05T09:00:00.000Z");
const owner = (ownerId: string, tenantId = "t1"): FileOwner => ({ tenantId, ownerId });

const makeLog = () => {
  const warn = vi.fn();
  const log = asFixture<FrameworkLog>({ warn });
  return { log, warn };
};

describe("ownerPositionOf", () => {
  it("computes the exact 48-bit SHA-256 prefix with NUL delimiters and defaults salt to empty string", () => {
    const o = owner("o1", "t1");
    const expected = (salt: string) =>
      createHash("sha256")
        .update(salt)
        .update("\u0000")
        .update("t1")
        .update("\u0000")
        .update("o1")
        .digest()
        .readUIntBE(0, 6);

    expect(ownerPositionOf(o)).toBe(expected(""));
    expect(ownerPositionOf(o, "abc")).toBe(expected("abc"));
    expect(ownerPositionOf(owner("b", "a"), "s")).not.toBe(ownerPositionOf(owner("ab", ""), "s"));
    expect(ownerPositionOf(o, "s1")).not.toBe(ownerPositionOf(o, "s2"));
  });
});

describe("FileGoneLook", () => {
  it("returns undefined when check is undefined, and respects default random hex salt when options omitted", () => {
    const clock = new VirtualClock(T0);
    expect(new FileGoneLook(undefined, clock).begin(T0)).toBeUndefined();

    const look = new FileGoneLook(() => Promise.resolve(true), clock);
    const pass = look.begin(T0);
    expect(pass).toBeDefined();
    pass?.end(true, T0);
    // Next round is GONE_OWNERS_EVERY later
    expect(look.begin(new Date(T0.getTime() + GONE_OWNERS_EVERY - 1))).toBeUndefined();
    expect(look.begin(new Date(T0.getTime() + GONE_OWNERS_EVERY))).toBeDefined();
  });

  it("rotates salt per round using defaultSalt so successive rounds partition owners differently", async () => {
    const clock = new VirtualClock(T0);
    const half = Math.floor(GONE_HASH_SPACE / 2);
    const owners = Array.from({ length: 64 }, (_, i) => owner(`rot-${String(i)}`));
    const ask = async (salt: string | undefined) => {
      const seen: string[] = [];
      const look = new FileGoneLook(
        (o) => {
          seen.push(o.ownerId);
          return Promise.resolve(false);
        },
        clock,
        undefined,
        { from: 0, width: half, ...(salt === undefined ? {} : { salt: () => salt }) },
      );
      const p = look.begin(T0);
      for (const o of owners) await p?.isGone(o);
      p?.end(true, T0);
      return { seen, look };
    };
    const r1 = await ask(undefined);
    const r2 = await ask(undefined);
    // Random default salts produce distinct partitions (probability of match < 2^-60)
    expect(r1.seen).not.toEqual(r2.seen);
    expect(r1.seen.length).toBeGreaterThan(0);
    expect(r1.seen.length).toBeLessThan(owners.length);
  });

  it("filters strictly to [from, to) using half-open bounds", async () => {
    const clock = new VirtualClock(T0);
    const target = owner("target");
    const pos = ownerPositionOf(target, "s");
    const check = vi.fn(() => Promise.resolve(true));

    // Exact match at from -> included
    const atFrom = new FileGoneLook(check, clock, undefined, {
      salt: () => "s",
      from: pos,
      width: 1,
    });
    const p1 = atFrom.begin(T0);
    expect(await p1?.isGone(target)).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);

    // Exact match at to (from + width === pos) -> excluded
    check.mockClear();
    const atTo = new FileGoneLook(check, clock, undefined, {
      salt: () => "s",
      from: pos - 1,
      width: 1,
    });
    const p2 = atTo.begin(T0);
    expect(await p2?.isGone(target)).toBe(false);
    expect(check).not.toHaveBeenCalled();

    // Below from -> excluded
    check.mockClear();
    const belowFrom = new FileGoneLook(check, clock, undefined, {
      salt: () => "s",
      from: pos + 1,
      width: 10,
    });
    const p3 = belowFrom.begin(T0);
    expect(await p3?.isGone(target)).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });

  it("enforces MAX_GONE_ASKS_PER_PASS, halves width on limit hit, and doubles below GONE_DOUBLE_BELOW", async () => {
    const clock = new VirtualClock(T0);
    const asked: string[] = [];
    const look = new FileGoneLook(
      (o) => {
        asked.push(o.ownerId);
        return Promise.resolve(false);
      },
      clock,
      undefined,
      { salt: () => "fixed", from: 0, width: GONE_HASH_SPACE },
    );

    const p1 = look.begin(T0);
    for (let i = 0; i < MAX_GONE_ASKS_PER_PASS + 5; i += 1) {
      await p1?.isGone(owner(`o-${String(i)}`));
    }
    expect(asked).toHaveLength(MAX_GONE_ASKS_PER_PASS);
    // Unsuccessful end changes nothing
    p1?.end(false, T0);
    // Successful end with hitLimit halves width and keeps from at 0 (does not schedule next round)
    p1?.end(true, T0);

    // Next pass runs immediately with half the hash space
    asked.length = 0;
    const p2 = look.begin(T0);
    expect(p2).toBeDefined();
    const countLowHigh = async (pass: NonNullable<ReturnType<typeof look.begin>>) => {
      let lowCount = 0;
      let highCount = 0;
      for (let i = 0; i < 40; i += 1) {
        const o = owner(`half-${String(i)}`);
        if (ownerPositionOf(o, "fixed") < Math.floor(GONE_HASH_SPACE / 2)) lowCount += 1;
        else highCount += 1;
        await pass.isGone(o);
      }
      return { lowCount, highCount };
    };
    if (p2 === undefined) throw new Error("expected pass p2");
    const { lowCount: inFirstHalf, highCount: inSecondHalf } = await countLowHigh(p2);
    expect(inFirstHalf).toBeGreaterThan(0);
    expect(inSecondHalf).toBeGreaterThan(0);
    expect(asked).toHaveLength(inFirstHalf);
    p2.end(true, T0);

    const p3 = look.begin(T0);
    if (p3 === undefined) throw new Error("expected pass p3");
    asked.length = 0;
    const half = Math.floor(GONE_HASH_SPACE / 2);
    const picked = Array.from({ length: 200 }, (_, i) => owner(`s-${String(i)}`));
    const low = picked.find((o) => ownerPositionOf(o, "fixed") < half);
    const high = picked.find((o) => ownerPositionOf(o, "fixed") >= half);
    if (low === undefined || high === undefined) throw new Error("expected both halves");
    await p3.isGone(low);
    await p3.isGone(high);
    expect(asked).toEqual([high.ownerId]);
    p3.end(true, T0);

    // Full round complete: waits GONE_OWNERS_EVERY
    expect(look.begin(new Date(T0.getTime() + GONE_OWNERS_EVERY - 1))).toBeUndefined();
    expect(look.begin(new Date(T0.getTime() + GONE_OWNERS_EVERY))).toBeDefined();
  });

  it("doubles width below GONE_DOUBLE_BELOW (capped at GONE_HASH_SPACE) without doubling on failure stop or limit hit", async () => {
    const clock = new VirtualClock(T0);
    const quarter = Math.floor(GONE_HASH_SPACE / 4);
    const half = quarter * 2;
    const threeQuarters = quarter * 3;
    const asked: string[] = [];
    const pickIn = (prefix: string, lo: number, hi: number): FileOwner => {
      for (let i = 0; i < 10_000; i += 1) {
        const o = owner(`${prefix}-${String(i)}`);
        const pos = ownerPositionOf(o, "dbl");
        if (pos >= lo && pos < hi) return o;
      }
      throw new Error(`no owner found in [${String(lo)}, ${String(hi)})`);
    };

    // Pass 1 starts at width = 1/4 and asks 1 owner (< GONE_DOUBLE_BELOW) -> width doubles to 1/2, from advances to 1/4
    const dbl = new FileGoneLook(
      (o) => {
        asked.push(o.ownerId);
        return Promise.resolve(false);
      },
      clock,
      undefined,
      { salt: () => "dbl", from: 0, width: quarter },
    );
    const p1 = dbl.begin(T0);
    await p1?.isGone(pickIn("d1", 0, quarter));
    p1?.end(true, T0);

    // Pass 2 covers [1/4, 3/4): includes [1/2, 3/4) (proves doubled) and excludes [3/4, 1) (proves Math.min cap, not full space)
    asked.length = 0;
    const p2 = dbl.begin(T0);
    const inQ2 = pickIn("d2", quarter, half);
    const inQ3 = pickIn("d2", half, threeQuarters);
    const inQ4 = pickIn("d2", threeQuarters, GONE_HASH_SPACE);
    await p2?.isGone(inQ2);
    await p2?.isGone(inQ3);
    await p2?.isGone(inQ4);
    expect(asked).toEqual([inQ2.ownerId, inQ3.ownerId]);
    p2?.end(true, T0);
  });

  it("does not double width on failure stop when fewer than GONE_DOUBLE_BELOW owners were asked", async () => {
    const clock = new VirtualClock(T0);
    const quarter = Math.floor(GONE_HASH_SPACE / 4);
    const half = quarter * 2;
    const threeQuarters = quarter * 3;
    const asked: string[] = [];
    const pickIn = (prefix: string, lo: number, hi: number): FileOwner => {
      for (let i = 0; i < 10_000; i += 1) {
        const o = owner(`${prefix}-${String(i)}`);
        const pos = ownerPositionOf(o, "dbl");
        if (pos >= lo && pos < hi) return o;
      }
      throw new Error(`no owner found in [${String(lo)}, ${String(hi)})`);
    };

    const failing = new FileGoneLook(
      (o) => {
        asked.push(o.ownerId);
        if (asked.length <= MAX_GONE_FAILURES_IN_A_ROW)
          return Promise.reject(new Error("store down"));
        return Promise.resolve(false);
      },
      clock,
      undefined,
      { salt: () => "dbl", from: 0, width: quarter },
    );
    const fp1 = failing.begin(T0);
    for (let i = 0; i < MAX_GONE_FAILURES_IN_A_ROW; i += 1) {
      await fp1?.isGone(pickIn(`fs-${String(i)}`, 0, quarter));
    }
    fp1?.end(true, T0);
    asked.length = 0;
    const fp2 = failing.begin(T0);
    const fQ2 = pickIn("f2", quarter, half);
    const fQ3 = pickIn("f2", half, threeQuarters);
    await fp2?.isGone(fQ2);
    await fp2?.isGone(fQ3);
    expect(asked).toEqual([fQ2.ownerId]);
    fp2?.end(true, T0);
  });

  it("stops asking at GONE_PASS_TIME_LIMIT (always asking the first owner) and caps width at 1", async () => {
    const clock = new VirtualClock(T0);
    const check = vi.fn(() => Promise.resolve(false));
    const look = new FileGoneLook(check, clock, undefined, {
      salt: () => "t",
      from: 0,
      width: GONE_HASH_SPACE,
    });

    const p = look.begin(T0);
    expect(await p?.isGone(owner("first"))).toBe(false);
    expect(check).toHaveBeenCalledTimes(1);

    await clock.advance((GONE_PASS_TIME_LIMIT - 1) as Milliseconds);
    expect(await p?.isGone(owner("second"))).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);

    await clock.advance(1 as Milliseconds);
    expect(await p?.isGone(owner("third"))).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
    // Already hit limit, subsequent owners are skipped even without re-checking clock
    expect(await p?.isGone(owner("fourth"))).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);

    // Test width = 1 hitting limit advances from instead of halving
    const tinyCheck = vi.fn(() => Promise.resolve(false));
    const target = owner("exact");
    const pos = ownerPositionOf(target, "z");
    const tiny = new FileGoneLook(tinyCheck, clock, undefined, {
      salt: () => "z",
      from: pos,
      width: 1,
    });
    const tp = tiny.begin(clock.now());
    await tp?.isGone(target);
    await clock.advance(GONE_PASS_TIME_LIMIT);
    await tp?.isGone(target); // not asked (same pos? hits time limit)
    tp?.end(true, clock.now());
    const tp2 = tiny.begin(clock.now());
    tinyCheck.mockClear();
    expect(await tp2?.isGone(target)).toBe(false);
    expect(tinyCheck).not.toHaveBeenCalled();
  });

  it("warns once per pass on failures, resets streak on success, stops after MAX_GONE_FAILURES_IN_A_ROW, and advances from", async () => {
    const clock = new VirtualClock(T0);
    const { log, warn } = makeLog();
    let calls = 0;
    const check = vi.fn(() => {
      calls += 1;
      if (calls === 3) return Promise.resolve(true); // resets failuresInARow
      if (calls <= 2 || calls <= 6) return Promise.reject(new Error(`err-${String(calls)}`));
      return Promise.resolve(false);
    });

    const look = new FileGoneLook(check, clock, log, {
      salt: () => "f",
      from: 0,
      width: GONE_HASH_SPACE,
    });
    const p = look.begin(T0);
    expect(await p?.isGone(owner("1"))).toBe(false); // fail 1 (warns)
    expect(await p?.isGone(owner("2"))).toBe(false); // fail 2
    expect(await p?.isGone(owner("3"))).toBe(true); // ok -> reset
    expect(await p?.isGone(owner("4"))).toBe(false); // fail 1
    expect(await p?.isGone(owner("5"))).toBe(false); // fail 2
    expect(await p?.isGone(owner("6"))).toBe(false); // fail 3 -> stop
    expect(await p?.isGone(owner("7"))).toBe(false); // skipped
    expect(check).toHaveBeenCalledTimes(6);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "retention.file-gone-check-failed",
      expect.stringContaining(
        `could not check whether completed file owner t1/1 is gone (stopping the pass after ${String(MAX_GONE_FAILURES_IN_A_ROW)} failures in a row): Error: err-1`,
      ),
      { tenantId: "t1", executionId: "1" },
    );
    p?.end(true, T0);
    expect(look.begin(T0)).toBeUndefined();
    expect(look.begin(new Date(T0.getTime() + GONE_OWNERS_EVERY))).toBeDefined();

    // Also works without a logger
    const noLog = new FileGoneLook(() => Promise.reject(new Error("boom")), clock, undefined, {
      salt: () => "nl",
      from: 0,
      width: GONE_HASH_SPACE,
    });
    const np = noLog.begin(clock.now());
    await expect(np?.isGone(owner("x"))).resolves.toBe(false);
  });

  it("handles clock rollback without pushing next round beyond GONE_OWNERS_EVERY from now, and keeps exact GONE_DOUBLE_BELOW boundary", async () => {
    const clock = new VirtualClock(T0);
    const look = new FileGoneLook(() => Promise.resolve(false), clock, undefined, {
      salt: () => "s",
      from: 0,
      width: GONE_HASH_SPACE,
    });
    const p1 = look.begin(T0);
    p1?.end(true, T0);
    // Roll clock back 2 hours: nextRoundAt was T0 + 1h, nowMs + 1h is T0 - 1h < nextRoundAt -> clamped to nowMs + 1h
    const earlier = new Date(T0.getTime() - 2 * GONE_OWNERS_EVERY);
    expect(look.begin(earlier)).toBeUndefined();
    expect(look.begin(new Date(earlier.getTime() + GONE_OWNERS_EVERY - 1))).toBeUndefined();
    expect(look.begin(new Date(earlier.getTime() + GONE_OWNERS_EVERY))).toBeDefined();

    // Exact boundary: finishing with askedCount === GONE_DOUBLE_BELOW does NOT double width
    const width = Math.floor(GONE_HASH_SPACE / 4);
    const askedOnNext = vi.fn(() => Promise.resolve(false));
    const exactLook = new FileGoneLook(askedOnNext, clock, undefined, {
      salt: () => "ex",
      from: 0,
      width,
    });
    const ep1 = exactLook.begin(T0);
    let found = 0;
    for (let i = 0; found < GONE_DOUBLE_BELOW; i += 1) {
      const o = owner(`ex-${String(i)}`);
      if (ownerPositionOf(o, "ex") < width) {
        await ep1?.isGone(o);
        found += 1;
      }
    }
    ep1?.end(true, T0);
    askedOnNext.mockClear();
    const ep2 = exactLook.begin(T0);
    let inNextDouble = 0;
    for (let i = 0; i < 400; i += 1) {
      const o = owner(`ex2-${String(i)}`);
      const pos = ownerPositionOf(o, "ex");
      if (pos >= width * 2 && pos < width * 3) {
        inNextDouble += 1;
        await ep2?.isGone(o);
      }
    }
    expect(inNextDouble).toBeGreaterThan(0);
    expect(askedOnNext).not.toHaveBeenCalled();
  });

  it("sets nextRoundAt relative to round start when a round finishes later, capped at now + GONE_OWNERS_EVERY", () => {
    const clock = new VirtualClock(T0);
    const half = Math.floor(GONE_HASH_SPACE / 2);
    const look = new FileGoneLook(() => Promise.resolve(false), clock, undefined, {
      salt: () => "rs",
      from: 0,
      width: half,
    });
    const p1 = look.begin(T0);
    p1?.end(true, T0);
    const later = new Date(T0.getTime() + 10_000);
    const p2 = look.begin(later);
    p2?.end(true, later);
    // roundStart is T0, so next round is at T0 + GONE_OWNERS_EVERY (before later + GONE_OWNERS_EVERY)
    expect(look.begin(new Date(T0.getTime() + GONE_OWNERS_EVERY - 1))).toBeUndefined();
    expect(look.begin(new Date(T0.getTime() + GONE_OWNERS_EVERY))).toBeDefined();

    // If nowMs < roundStart (clock moved backwards mid-round), nextRoundAt uses nowMs + GONE_OWNERS_EVERY
    const look2 = new FileGoneLook(() => Promise.resolve(false), clock, undefined, {
      salt: () => "rs2",
      from: 0,
      width: GONE_HASH_SPACE,
    });
    const q1 = look2.begin(T0);
    const back = new Date(T0.getTime() - 20_000);
    q1?.end(true, back);
    expect(look2.begin(new Date(back.getTime() + GONE_OWNERS_EVERY - 1))).toBeUndefined();
    expect(look2.begin(new Date(back.getTime() + GONE_OWNERS_EVERY))).toBeDefined();
  });
});

describe("fileExpiryOf", () => {
  it("forwards maxRetryPause, salt, and isGone; advances round only when deleteOrphans succeeds; checks unreadable errors", async () => {
    const clock = new VirtualClock(T0);
    const seenExpired: unknown[] = [];
    const seenOrphans: unknown[] = [];
    let failOrphans: Error | undefined;
    const failExpired: { value: Error | undefined } = { value: undefined };
    const files = asFixture<FileRepository>({
      deleteExpired: (args: unknown) => {
        seenExpired.push(args);
        if (failExpired.value !== undefined) return Promise.reject(failExpired.value);
        return Promise.resolve(2);
      },
      deleteOrphans: (args: unknown) => {
        seenOrphans.push(args);
        if (failOrphans !== undefined) return Promise.reject(failOrphans);
        return Promise.resolve(3);
      },
    });

    const isGone = vi.fn(() => Promise.resolve(true));
    const salt = vi.fn(() => "custom-salt");
    const expiry = fileExpiryOf({
      files,
      clock,
      workflows: [],
      options: ComponentOptions.none,
      isLive: () => Promise.resolve(false),
      isGone,
      maxRetryPause: seconds(30),
      salt,
    });

    // Failing deleteOrphans leaves orphanSucceeded = false so next pass still asks isGone
    failOrphans = new StoreError.UnreadableRecord({ record: "file", ids: "1", fields: "f" });
    await expect(expiry.remove?.(T0)).rejects.toBeInstanceOf(StoreError.UnreadableRecord);
    expect(seenExpired[0]).toMatchObject({ maxRetryPause: seconds(30) });
    expect(seenOrphans[0]).toMatchObject({ maxRetryPause: seconds(30) });
    expect((seenOrphans[0] as { isGone?: unknown }).isGone).toBeTypeOf("function");
    expect(salt).toHaveBeenCalledTimes(1);

    // Succeeding deleteOrphans returns sum and finishes the round
    failOrphans = undefined;
    expect(await expiry.remove?.(T0)).toBe(5);
    expect((seenOrphans[1] as { isGone?: unknown }).isGone).toBeTypeOf("function");

    // Next pass inside GONE_OWNERS_EVERY omits isGone
    expect(await expiry.remove?.(T0)).toBe(5);
    expect("isGone" in (seenOrphans[2] as object)).toBe(false);

    // Unreadable error from deleteExpired still triggers unreadable.check() after deleteOrphans runs
    failExpired.value = new StoreError.UnreadableRecord({ record: "file", ids: "2", fields: "f" });
    await expect(expiry.remove?.(T0)).rejects.toBeInstanceOf(StoreError.UnreadableRecord);
  });

  it("omits maxRetryPause when undefined", async () => {
    const clock = new VirtualClock(T0);
    const seenExpired: object[] = [];
    const seenOrphans: object[] = [];
    const files = asFixture<FileRepository>({
      deleteExpired: (args: object) => {
        seenExpired.push(args);
        return Promise.resolve(0);
      },
      deleteOrphans: (args: object) => {
        seenOrphans.push(args);
        return Promise.resolve(0);
      },
    });

    const expiry = fileExpiryOf({
      files,
      clock,
      workflows: [],
      options: ComponentOptions.none,
      isLive: () => Promise.resolve(false),
    });

    expect(await expiry.remove?.(T0)).toBe(0);
    expect("maxRetryPause" in (seenExpired[0] ?? {})).toBe(false);
    expect("maxRetryPause" in (seenOrphans[0] ?? {})).toBe(false);
  });
});
