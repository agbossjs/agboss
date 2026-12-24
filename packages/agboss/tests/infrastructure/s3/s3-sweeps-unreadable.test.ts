/**
 * #1400: the sweeps read their index from its start each time, so one record that cannot be read, met first, would keep
 * every owner behind it for ever. A sweep goes on past it, removes the rest, and fails at its end with each one named.
 */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { keyOf, OWNERS, refusing, spoilt, SWEEPS, withoutCompletions } from "./s3-sweep-world.js";
import { at, PREFIX, storeOn } from "./s3-world.js";

describe("#1400: a sweep past a file that cannot be read", () => {
  for (const [what, ttl, sweep] of SWEEPS)
    it(`by ${what}: the owners behind it are swept, and the failure names every one`, async () => {
      const { bucket, store } = await spoilt(ttl);
      withoutCompletions(what, bucket);

      const failure: unknown = await sweep(store).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
      for (const ownerId of ["a", "c"]) expect(String(failure)).toContain(`key ${keyOf(ownerId)}`);
      expect(bucket.holding("FILE")).toBe(0);
      // what finds the two again stayed: looked at and removed by the operator, the next sweep ends them
      for (const ownerId of ["a", "c"]) bucket.objects.delete(`${PREFIX}${keyOf(ownerId)}`);
      await sweep(store);
      expect(bucket.keys()).toEqual([]);
    });

  for (const [what, ttl, sweep] of SWEEPS) {
    it(`by ${what}: an object the bucket refuses to read, first in the listing, keeps no owner behind it, and is tried again`, async () => {
      const { bucket } = await spoilt(ttl, []);
      withoutCompletions(what, bucket);
      const refused = ["a", "c"].map(keyOf);
      const store = storeOn(refusing(bucket, (key) => refused.includes(key)));
      bucket.log.length = 0;

      for (const look of [1, 2]) {
        const failure: unknown = await sweep(store).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
        // each one once
        for (const key of refused) expect(String(failure).split(`key ${key}`)).toHaveLength(2);
        for (const ownerId of OWNERS)
          expect(bucket.holding(`FILE ${ownerId}`)).toBe(["a", "c"].includes(ownerId) ? 1 : 0);
        // one object of its own per sweep, and none stays
        expect(
          bucket.log.filter((line) => line.startsWith(`PUT ${PREFIX}agboss-delete-probe/`)),
        ).toHaveLength(look);
        expect(bucket.keys().some((key) => key.includes("agboss-delete-probe"))).toBe(false);
      }

      // restored from the archive: the next sweep ends them
      await expect(sweep(storeOn(bucket.fetcher))).resolves.toBe(2);
      expect(bucket.keys()).toEqual([]);
    });

    it(`by ${what}: an object refused once, as the keys were rotated, is read again and swept with the rest`, async () => {
      const { bucket } = await spoilt(ttl, []);
      withoutCompletions(what, bucket);
      let refused = 0;
      const store = storeOn(
        refusing(bucket, (key) => {
          if (key !== keyOf("a") || refused > 0) return false;
          refused += 1;
          return true;
        }),
      );

      await expect(sweep(store)).resolves.toBe(4);

      expect(refused).toBe(1);
      expect(bucket.keys()).toEqual([]);
    });

    it(`by ${what}: keys that ended, which refuse every read, stop it at once with the refusal itself`, async () => {
      const { bucket } = await spoilt(ttl, []);
      withoutCompletions(what, bucket);

      await expect(sweep(storeOn(refusing(bucket, () => true)))).rejects.toMatchObject({
        operation: "GET",
        status: 403,
      });

      expect(bucket.holding("FILE")).toBe(4);
      expect(bucket.keys().some((key) => key.includes("agboss-delete-probe"))).toBe(false);
    });
  }

  it("an entry of the index that cannot be read is passed over too, and the files' own ttl is looked at after it", async () => {
    const { bucket, store } = await spoilt(1_000);
    const [entry = ""] = bucket.keys().filter((key) => key.startsWith(`${PREFIX}completed/`));
    bucket.objects.set(entry, { body: Buffer.from("spoilt"), landedAt: 0 });

    const failure: unknown = await store
      .deleteExpired({ now: at(60), cutoffsByWorkflow: new Map([["wf", at(30)]]) })
      .catch((error: unknown) => error);

    expect(String(failure)).toContain(`key ${entry.slice(PREFIX.length)}`);
    expect(bucket.holding("FILE")).toBe(0);
  });

  it("any other failure still ends the sweep there", async () => {
    const { bucket } = await spoilt();
    let refused = 0;
    const down: typeof fetch = (input, init) => {
      if (init?.method !== "DELETE") return bucket.fetcher(input, init);
      refused += 1;
      return Promise.resolve(new Response("", { status: 503 }));
    };

    await expect(
      storeOn(down).deleteExpired({ now: at(60), cutoffsByWorkflow: new Map([["wf", at(30)]]) }),
    ).rejects.toMatchObject({ operation: "DELETE", status: 503 });
    expect(refused).toBe(1);
  });
});
