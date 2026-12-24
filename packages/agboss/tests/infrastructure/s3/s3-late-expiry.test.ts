/**
 * #1400: a file with a `ttl` saved as the sweep ends its owner's completion. The sweep saw no file left, the save saw
 * no completion any more: one of them must see the other, or nothing ever ages the file.
 */
import { describe, expect, it } from "vitest";
import { fileOf, ms, NINE, ofText } from "../../../src/testing/contracts/file-contract-support.js";
import { PlainBucket } from "./s3-bucket.js";
import { at, forever, gate, OWNER, PREFIX, RUN, storeOn, urlOf } from "./s3-world.js";

const old = fileOf({ ...RUN, fileId: "run-1.0", ttl: ms(1_000), ...ofText("OLD") });
const late = fileOf({ ...RUN, fileId: "run-1.1", ttl: ms(1_000), ...ofText("LATE") });
const LATER = forever(at(60));

const isMark = (url: URL): boolean => url.pathname.includes(`${PREFIX}completion/`);

/** A bucket with a completed owner whose one file is up. */
async function expired(): Promise<PlainBucket> {
  const bucket = new PlainBucket();
  const store = storeOn(bucket.fetcher);
  await store.save(old);
  await store.markOwnerCompleted({ ...RUN, workflow: "wf", completedAt: NINE });
  return bucket;
}

/** The bucket with `work` done just before the first DELETE of the completion's mark is applied. */
const beforeMarkGoes =
  (bucket: PlainBucket, work: () => Promise<unknown>): typeof fetch =>
  async (input, init) => {
    if (init?.method === "DELETE" && isMark(urlOf(input)) && !done.has(bucket)) {
      done.add(bucket);
      await work();
    }
    return bucket.fetcher(input, init);
  };
const done = new WeakSet<PlainBucket>();

describe("#1400: a late file with a ttl of its own", () => {
  it("whose save writes its expiry as the mark goes is swept by the next sweep", async () => {
    const bucket = await expired();
    const written = gate();
    const markGone = gate();
    const saving = storeOn(async (input, init) => {
      const answer = await bucket.fetcher(input, init);
      if (init?.method === "PUT" && urlOf(input).pathname.includes("/expires/")) {
        written.open();
        await markGone.opened;
      }
      return answer;
    });
    let saved: Promise<void> | undefined;
    const sweeping = beforeMarkGoes(bucket, () => {
      saved = saving.save(late);
      return written.opened;
    });

    await storeOn(sweeping).deleteExpired(LATER);
    markGone.open();
    await saved;
    expect(bucket.holding("LATE")).toBe(1);

    expect(await storeOn(bucket.fetcher).deleteExpired(LATER)).toBe(1);
    expect(bucket.keys()).toEqual([]);
  });

  it("whose save takes its expiry back while the sweep restores the completion is swept too", async () => {
    const bucket = await expired();
    const written = gate();
    const markGone = gate();
    const taking = gate();
    const restored = gate();
    let isTaking = false;
    const saving = storeOn(async (input, init) => {
      if (init?.method === "DELETE" && !isTaking) {
        // the save saw no mark, and its delete of the expiry is held until the sweep is over
        isTaking = true;
        taking.open();
        await restored.opened;
      }
      const answer = await bucket.fetcher(input, init);
      if (init?.method === "PUT" && urlOf(input).pathname.includes("/expires/")) {
        written.open();
        await markGone.opened;
      }
      return answer;
    });
    let saved: Promise<void> | undefined;
    const sweeping: typeof fetch = async (input, init) => {
      const isGoing = init?.method === "DELETE" && isMark(urlOf(input)) && saved === undefined;
      if (!isGoing) return bucket.fetcher(input, init);
      saved = saving.save(late);
      await written.opened;
      const answer = await bucket.fetcher(input, init);
      markGone.open();
      await taking.opened;
      return answer;
    };

    await storeOn(sweeping).deleteExpired(LATER);
    restored.open();
    await saved;
    expect(bucket.holding("LATE")).toBe(1);

    expect(await storeOn(bucket.fetcher).deleteExpired(LATER)).toBe(1);
    expect(bucket.keys()).toEqual([]);
  });

  it("is swept though the sweep died between the mark's end and its return", async () => {
    const bucket = await expired();
    const written = gate();
    const markGone = gate();
    const saving = storeOn(async (input, init) => {
      const answer = await bucket.fetcher(input, init);
      if (init?.method === "PUT" && urlOf(input).pathname.includes("/expires/")) {
        written.open();
        await markGone.opened;
      }
      return answer;
    });
    let saved: Promise<void> | undefined;
    let isDead = false;
    const dying: typeof fetch = async (input, init) => {
      if (isDead) throw new Error("the process was killed");
      const isGoing = init?.method === "DELETE" && isMark(urlOf(input));
      if (isGoing) {
        saved = saving.save(late);
        await written.opened;
      }
      const answer = await bucket.fetcher(input, init);
      isDead = isGoing;
      return answer;
    };
    await expect(storeOn(dying).deleteExpired(LATER)).rejects.toThrow("killed");
    markGone.open();
    await saved;
    const store = storeOn(bucket.fetcher);
    expect(bucket.holding("LATE")).toBe(1);

    await store.deleteExpired(LATER);
    await store.deleteExpired(LATER);

    expect(bucket.keys()).toEqual([]);
  });

  it("gone again by an erasure while the sweep restores the completion: no file and no completion comes back", async () => {
    const bucket = await expired();
    const saving = beforeMarkGoes(bucket, () => storeOn(bucket.fetcher).save(late));
    let isErased = false;
    const sweeping: typeof fetch = async (input, init) => {
      // the sweep found the late file, and is about to put the mark back
      if (init?.method === "PUT" && isMark(urlOf(input)) && !isErased) {
        isErased = true;
        await storeOn(bucket.fetcher).eraseData(OWNER);
      }
      return saving(input, init);
    };

    await storeOn(sweeping).deleteExpired(LATER);

    expect(isErased).toBe(true);
    // the erasure found no mark to read the file's expiry from: a key with ids and a time, which its time removes
    expect(bucket.keys().map((key) => key.slice(PREFIX.length).split("/")[0])).toEqual(["expires"]);
    await storeOn(bucket.fetcher).deleteExpired(LATER);
    expect(bucket.keys()).toEqual([]);
  });

  it("saved again after any request of the sweep that removes its first copy, the next sweeps take it", async () => {
    const kept: number[] = [];
    let requests = Infinity;
    for (let after = 1; after <= requests; after += 1) {
      const bucket = await expired();
      let asked = 0;
      const sweeping: typeof fetch = async (input, init) => {
        const answer = await bucket.fetcher(input, init);
        asked += 1;
        // a retry of the save, whole; refused as a file that went under it, it kept nothing
        if (asked === after)
          await storeOn(bucket.fetcher)
            .save(old)
            .catch(() => undefined);
        return answer;
      };
      await storeOn(sweeping).deleteExpired(LATER);
      requests = asked;

      for (let n = 0; n < 2; n += 1) await storeOn(bucket.fetcher).deleteExpired(LATER);

      // with no completion left there is nothing to age it from: the orphan sweep's
      if (bucket.holding("OLD") > 0 && bucket.keys().some((key) => key.includes("/completion/")))
        kept.push(after);
    }
    expect(requests).toBeGreaterThan(5);
    expect(kept).toEqual([]);
  });
});
