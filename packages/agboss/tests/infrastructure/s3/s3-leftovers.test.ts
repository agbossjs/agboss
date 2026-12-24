/**
 * #1400: the sweeps of the bucket under `Ttl.Forever`, where nothing else ever removes a key: a file saved twice, an
 * expiry cut in the middle and a file saved again with another ttl leave no key behind and take no file that is kept.
 */
import { describe, expect, it } from "vitest";
import {
  completion,
  fileOf,
  ms,
  NINE,
} from "../../../src/testing/contracts/file-contract-support.js";
import { FakeS3 } from "./fake-s3.js";
import { at, cutAt, forever, foldersOf, keysOf, nth, OWNER, RUN, storeOn } from "./s3-world.js";

const FILE = fileOf({ ...RUN, fileId: "run-1.0", ttl: ms(60_000) });

describe("#1400: the expiry of a file under Ttl.Forever", () => {
  it("of a file a step run again saved at a later time removes every index entry of it, and the owner's marks", async () => {
    const bucket = new FakeS3();
    const store = storeOn(bucket.fetcher);
    await store.save(FILE);
    await store.save({ ...FILE, createdAt: at(1) });
    await store.markOwnerCompleted(completion("run-1", at(2), "acme"));

    expect(await store.deleteExpired(forever(at(60)))).toBe(1);

    expect(keysOf(bucket)).toEqual([]);
  });

  it("cut at any of its deletes ends with nothing on the next sweep", async () => {
    for (const cut of [1, 2, 3, 4, 5]) {
      const bucket = new FakeS3();
      const store = storeOn(bucket.fetcher);
      await store.save(FILE);
      await store.markOwnerCompleted(completion("run-1", NINE, "acme"));
      await expect(
        storeOn(cutAt(bucket, nth("DELETE", cut))).deleteExpired(forever(at(60))),
      ).rejects.toThrow("killed");

      await store.deleteExpired(forever(at(60)));

      expect(keysOf(bucket), `cut at delete ${String(cut)}`).toEqual([]);
    }
  });

  it("leaves the owner's other file, its index entry and its marks", async () => {
    const bucket = new FakeS3();
    const store = storeOn(bucket.fetcher);
    await store.save(FILE);
    await store.save(fileOf({ ...RUN, fileId: "run-1.1" }));
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));

    expect(await store.deleteExpired(forever(at(60)))).toBe(1);

    expect(foldersOf(bucket)).toEqual(["completed", "completion", "files", "owners"]);
  });
});

describe("#1400: a file saved again with a ttl once its owner completed", () => {
  it("ages by the ttl of the file that is kept: one kept with none is indexed by no time, and an erasure leaves nothing", async () => {
    const bucket = new FakeS3();
    const store = storeOn(bucket.fetcher);
    await store.save({ ...FILE, ttl: undefined });
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));

    await store.save(FILE);

    expect(foldersOf(bucket)).not.toContain("expires");
    expect(await store.deleteExpired(forever(at(60)))).toBe(0);
    await store.eraseData(OWNER);
    expect(keysOf(bucket)).toEqual([]);
  });
});
