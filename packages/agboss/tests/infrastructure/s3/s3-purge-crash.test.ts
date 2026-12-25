/**
 * #1689: a crash inside `S3OwnerPurge` after deleting the owner's files and before deleting its completion mark leaves
 * `completed/` and `completion/` with no `owners/` entry. On `Ttl.Forever`, `deleteExpired` never visits `completed/<wf>/`.
 * Writing the empty-owner expiry before removing files lets `deleteExpired` clean up both objects a day later.
 */
import { describe, expect, it } from "vitest";
import { completion, fileOf, NINE } from "../../../src/testing/contracts/file-contract-support.js";
import { days, ms } from "../../../src/units/index.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { FakeS3 } from "./fake-s3.js";
import { cutAt, forever, keysOf, RUN, storeOn } from "./s3-world.js";

const file = () =>
  fileOf({ tenantId: "acme", fileId: "run-1.0", ownerId: "run-1", createdAt: NINE });

const isCompletedDelete = (method: string, url: URL): boolean =>
  method === "DELETE" && url.pathname.includes("/completed/");

const isCompletionDelete = (method: string, url: URL): boolean =>
  method === "DELETE" && url.pathname.includes("/completion/");

const isFileDelete = (method: string, url: URL): boolean =>
  method === "DELETE" && url.pathname.includes("/files/");

describe("#1689: S3 crash inside owner purge on Ttl.Forever", () => {
  it("cleans up leftover completion metadata a day later after dying before removing the mark", async () => {
    const bucket = new FakeS3();
    const clock = new VirtualClock(NINE);
    const store = storeOn(bucket.fetcher, {}, clock);
    await store.save(file());
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));

    await expect(
      storeOn(cutAt(bucket, isCompletedDelete), {}, clock).deleteByOwner(RUN),
    ).rejects.toThrow("the process was killed");

    const left = keysOf(bucket);
    expect(left.some((key) => key.startsWith("files/"))).toBe(false);
    expect(left.some((key) => key.startsWith("owners/"))).toBe(false);
    expect(left.some((key) => key.startsWith("completion/"))).toBe(true);
    expect(left.some((key) => key.startsWith("completed/"))).toBe(true);

    await clock.advance(ms(days(1) + 1));
    await storeOn(bucket.fetcher, {}, clock).deleteExpired(forever(clock.now()));

    expect(keysOf(bucket)).toEqual([]);
  });

  it("leaves no keys at all when deleteByOwner completes normally", async () => {
    const bucket = new FakeS3();
    const clock = new VirtualClock(NINE);
    const store = storeOn(bucket.fetcher, {}, clock);
    await store.save(file());
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));

    await store.deleteByOwner(RUN);

    expect(keysOf(bucket)).toEqual([]);
  });

  it("keeps the file and completion when purge died before deleting any file", async () => {
    const bucket = new FakeS3();
    const clock = new VirtualClock(NINE);
    const store = storeOn(bucket.fetcher, {}, clock);
    await store.save(file());
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));

    await expect(
      storeOn(cutAt(bucket, isFileDelete), {}, clock).deleteByOwner(RUN),
    ).rejects.toThrow("the process was killed");

    await clock.advance(ms(days(1) + 1));
    await storeOn(bucket.fetcher, {}, clock).deleteExpired(forever(clock.now()));

    expect(await store.findMetadata({ tenantId: "acme", fileId: "run-1.0" })).toBeDefined();
    expect(keysOf(bucket).some((key) => key.startsWith("completion/"))).toBe(true);
    expect(keysOf(bucket).some((key) => key.startsWith("expires/"))).toBe(false);
  });

  it("cleans up leftover completion metadata when deleteOrphans with isGone dies before removing the mark", async () => {
    const bucket = new FakeS3();
    const clock = new VirtualClock(NINE);
    const store = storeOn(bucket.fetcher, {}, clock);
    await store.save(file());
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));

    await expect(
      storeOn(cutAt(bucket, isCompletionDelete), {}, clock).deleteOrphans({
        createdBefore: new Date(NINE.getTime() + 1),
        isLive: () => Promise.resolve(false),
        isGone: () => Promise.resolve(true),
      }),
    ).rejects.toThrow("the process was killed");

    expect(keysOf(bucket).some((key) => key.startsWith("files/"))).toBe(false);
    expect(keysOf(bucket).some((key) => key.startsWith("completion/"))).toBe(true);

    await clock.advance(ms(days(1) + 1));
    await storeOn(bucket.fetcher, {}, clock).deleteExpired(forever(clock.now()));

    expect(keysOf(bucket)).toEqual([]);
  });
});
