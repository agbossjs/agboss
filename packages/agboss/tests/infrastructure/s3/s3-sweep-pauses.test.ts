/**
 * #1400: a sweep looks every 30 seconds, and no look reads a record that waits for an operator. What a sweep could not
 * work off is left alone for a growing while, without a request, and the sweep fails all the same.
 */
import { describe, expect, it } from "vitest";
import { fileExpiryOf, ORPHAN_AFTER } from "../../../src/application/file-expiry.js";
import { ComponentOptions } from "../../../src/components/component-options.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { RecordPauses } from "../../../src/infrastructure/record-pauses.js";
import { isUntried } from "../../../src/infrastructure/unreadable-records.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { fileOf, ms, NINE, ofText } from "../../../src/testing/contracts/file-contract-support.js";
import { hours, minutes } from "../../../src/units/index.js";
import { PlainBucket } from "./s3-bucket.js";
import { keyOf, refusing, spoilt, SWEEPS, withoutCompletions } from "./s3-sweep-world.js";
import { PREFIX, storeOn } from "./s3-world.js";

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

const UNREADABLE = new StoreError.UnreadableRecord({
  record: "a2a file",
  ids: "key files/a",
  fields: "(the text)",
});

const refused = () => Promise.reject(UNREADABLE);
const swept = () => Promise.resolve("swept");

for (const [what, ttl, sweep] of SWEEPS)
  describe(`#1400: what a sweep by ${what} could not work off`, () => {
    /** The four owners, of which the bucket refuses the file of `a` while `isRefused`, on a clock of the test's. */
    async function world() {
      const { bucket } = await spoilt(ttl, []);
      withoutCompletions(what, bucket);
      const clock = new VirtualClock(NINE);
      const state = { isRefused: true };
      const store = storeOn(
        refusing(bucket, (key) => state.isRefused && key === keyOf("a")),
        {},
        clock,
      );
      const look = () => failureOf(sweep(store, minutes(12)));
      return { bucket, clock, state, store, look };
    }

    it("is tried 5 minutes later, then after twice as long each time, up to the longest pause; each look fails", async () => {
      const { bucket, clock, look } = await world();
      const tried: number[] = [];
      for (let minute = 0; minute <= 40; minute += 1) {
        bucket.log.length = 0;
        expect(await look()).toBeInstanceOf(StoreError.UnreadableRecord);
        // the object written to tell the refusal from ended keys: one per look that tried
        if (bucket.log.some((line) => line.includes("agboss-delete-probe"))) tried.push(minute);
        await clock.advance(minutes(1));
      }

      expect(tried).toEqual([0, 5, 15, 27, 39]);
      expect(bucket.holding("FILE")).toBe(1);
    });

    it("costs a look that leaves it alone no request but the listings, and is named again when it is tried", async () => {
      const { bucket, clock, look } = await world();
      const first = await look();
      expect(String(first)).toContain(
        `key ${keyOf("a")}; the next try after 2026-01-05T09:05:00.000Z`,
      );
      expect(isUntried(first)).toBe(false);
      bucket.log.length = 0;

      const second = await look();
      await clock.advance(minutes(4));
      const third = await look();

      expect(String(second)).toContain(
        "1 met before and left alone, the next try after 2026-01-05T09:05:00.000Z",
      );
      expect(String(second)).not.toContain("key ");
      expect(isUntried(second)).toBe(true);
      // the same text until the next try: it is logged once
      expect(String(third)).toBe(String(second));
      expect(bucket.log.filter((line) => !line.startsWith("LIST"))).toEqual([]);

      await clock.advance(minutes(1));
      expect(String(await look())).toContain(
        `key ${keyOf("a")}; the next try after 2026-01-05T09:15:00.000Z`,
      );
    });

    it("is swept at the next try once it can be read, and is forgotten", async () => {
      const { bucket, clock, state, store, look } = await world();
      await look();
      state.isRefused = false;
      expect(await look()).toBeInstanceOf(StoreError.UnreadableRecord);

      await clock.advance(minutes(5));

      await expect(sweep(store, minutes(12))).resolves.toBe(1);
      expect(bucket.keys()).toEqual([]);
      await expect(sweep(store, minutes(12))).resolves.toBe(0);
    });
  });

describe("#1400: the pauses of a sweep's entries", () => {
  const rig = (most?: number) => {
    const clock = new VirtualClock(NINE);
    return { clock, pauses: new RecordPauses(clock, "a2a file", most) };
  };

  it("an entry the index names no more is forgotten: under the same name it is tried at once", async () => {
    const { pauses } = rig();
    const first = pauses.look(hours(6));
    await first.past("a", refused);
    expect(() => {
      first.end();
    }).toThrow(StoreError.UnreadableRecord);
    const without = pauses.look(hours(6));
    without.end();

    expect(await pauses.look(hours(6)).past("a", swept)).toEqual({ value: "swept" });
  });

  it("a look cut short forgets nothing", async () => {
    const { pauses } = rig();
    await pauses.look(hours(6)).past("a", refused);
    await expect(
      pauses.look(hours(6)).past("b", () => Promise.reject(new Error("the store is down"))),
    ).rejects.toThrow("the store is down");

    expect(await pauses.look(hours(6)).past("a", swept)).toBeUndefined();
  });

  it("one that was worked off starts over", async () => {
    const { clock, pauses } = rig();
    const triedAfter = async (work: () => Promise<string>) => {
      await pauses.look(hours(6)).past("a", work);
      await clock.advance(minutes(5));
      return (await pauses.look(hours(6)).past("a", swept)) !== undefined;
    };
    expect(await triedAfter(refused)).toBe(true);
    // not 10 minutes: the entry was forgotten
    expect(await triedAfter(refused)).toBe(true);
  });

  it("remembers so many; one more is tried at every look", async () => {
    const { pauses } = rig(1);
    const first = pauses.look(hours(6));
    await first.past("a", refused);
    await first.past("b", refused);
    const second = pauses.look(hours(6));

    expect(await second.past("a", swept)).toBeUndefined();
    expect(await second.past("b", swept)).toEqual({ value: "swept" });
  });

  it("with no longest pause every entry is tried at every look", async () => {
    const { pauses } = rig();
    await pauses.look(undefined).past("a", refused);

    expect(await pauses.look(undefined).past("a", swept)).toEqual({ value: "swept" });
  });
});

describe("#1400: the files' two sweeps, as the application runs them", () => {
  const LATER = new Date(NINE.getTime() + ORPHAN_AFTER + minutes(1));

  /** A completed owner whose file's own ttl is up, and an owner that never came to be; the bucket refuses `names`. */
  async function world(isRefused: (key: string) => boolean) {
    const bucket = new PlainBucket();
    const plain = storeOn(bucket.fetcher);
    const ended = { tenantId: "acme", ownerId: "ended" };
    await plain.save(fileOf({ ...ended, fileId: "ended.0", ...ofText("FILE ended"), ttl: ms(1) }));
    await plain.markOwnerCompleted({ ...ended, workflow: "wf", completedAt: NINE });
    await plain.save(
      fileOf({ tenantId: "acme", ownerId: "orphan", fileId: "orphan.0", ...ofText("FILE orphan") }),
    );
    bucket.log.length = 0;
    const clock = new VirtualClock(LATER);
    const expiry = fileExpiryOf({
      files: storeOn(refusing(bucket, isRefused), {}, clock),
      clock,
      workflows: [],
      options: ComponentOptions.none,
      isLive: () => Promise.resolve(false),
      maxRetryPause: hours(6),
    });
    return { bucket, sweep: async () => expiry.remove?.(LATER) };
  }

  it("the orphans go though the ttl sweep failed over a file it cannot read", async () => {
    const { bucket, sweep } = await world((key) => key === keyOf("ended"));

    expect(String(await failureOf(sweep()))).toContain(`key ${keyOf("ended")}`);

    expect(bucket.holding("FILE orphan")).toBe(0);
    expect(bucket.holding("FILE ended")).toBe(1);
  });

  it("the failure names the files of both, and the next look names none", async () => {
    const { sweep } = await world((key) => [keyOf("ended"), keyOf("orphan")].includes(key));

    const failure = await failureOf(sweep());

    for (const ownerId of ["ended", "orphan"])
      expect(String(failure)).toContain(`key ${keyOf(ownerId)}`);
    expect(isUntried(failure)).toBe(false);
    expect(isUntried(await failureOf(sweep()))).toBe(true);
  });

  it("keys that ended stop it at once: the orphans are not looked for", async () => {
    const { bucket, sweep } = await world(() => true);

    await expect(sweep()).rejects.toMatchObject({ operation: "GET", status: 403 });

    expect(bucket.log.some((line) => line.includes(`${PREFIX}owners/`))).toBe(false);
    expect(bucket.holding("FILE")).toBe(2);
  });

  it("counts what both removed", async () => {
    const { sweep } = await world(() => false);

    await expect(sweep()).resolves.toBe(2);
  });
});
