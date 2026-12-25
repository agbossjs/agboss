/**
 * #1400: an erasure of the bucket's files never reports success while a byte may remain. Every request of a save and
 * of an erasure is a place the process may die; an upload may be in flight while the erasure runs; a listing may be
 * cut or be no listing at all; a bucket may keep versions. In each the erasure finds the bytes or fails.
 */
import { describe, expect, it } from "vitest";
import { StoreErrorKind } from "../../../src/core/error-families/store-errors.js";
import { ErasureKind } from "../../../src/infrastructure/execution-erasure.js";
import type { S3FileRepository } from "../../../src/infrastructure/s3/s3-file.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import {
  completion,
  fileOf,
  ms,
  NINE,
  ofText,
} from "../../../src/testing/contracts/file-contract-support.js";
import { FakeS3 } from "./fake-s3.js";
import {
  at,
  cutAt,
  forever,
  foldersOf,
  gate,
  keysOf,
  nth,
  OWNER,
  RUN,
  SCOPES,
  storeOn,
  TENANT,
  urlOf,
  versionedBucket,
} from "./s3-world.js";

const PASSPORT = fileOf({ ...RUN, fileId: "run-1.0", ...ofText("PASSPORT"), ttl: ms(60_000) });

/** Whether a file's bytes are anywhere in the bucket. */
const holdsPassport = (bucket: FakeS3): boolean =>
  [...bucket.objects.values()].some((one) =>
    new TextDecoder().decode(one.body).includes("PASSPORT"),
  );

const settled = (work: Promise<unknown>): Promise<"done" | "failed"> =>
  work.then(
    () => "done",
    () => "failed",
  );

/** The bucket behind a fetch that fails its `cut`-th request, before it reached the bucket or once it was applied. */
function failingAt(bucket: FakeS3, cut: number, isApplied: boolean) {
  const state = { asked: 0 };
  const fetcher: typeof fetch = async (input, init) => {
    state.asked += 1;
    if (state.asked !== cut) return await bucket.fetcher(input, init);
    if (isApplied) await bucket.fetcher(input, init);
    throw new Error("the process was killed");
  };
  return { fetcher, state };
}

describe("#1400: a save cut at any request", () => {
  for (const [scope, target] of SCOPES)
    for (const isApplied of [false, true])
      it(`leaves nothing ${scope} erasure misses (${isApplied ? "the last request applied" : "the last request lost"})`, async () => {
        let cuts = 0;
        for (let cut = 1; ; cut += 1) {
          const bucket = new FakeS3();
          await storeOn(bucket.fetcher).markOwnerCompleted(completion("run-1", NINE, "acme"));
          const { fetcher, state } = failingAt(bucket, cut, isApplied);
          await settled(storeOn(fetcher).save(PASSPORT));
          if (state.asked < cut) break;
          cuts += 1;

          await storeOn(bucket.fetcher).eraseData(target);

          expect(
            keysOf(bucket).filter((key) => !key.startsWith("expires/")),
            `cut ${String(cut)}`,
          ).toEqual([]);
        }
        expect(cuts).toBeGreaterThan(3);
      });

  it("leaves a key the orphan sweep finds, whichever of its writes was the last", async () => {
    for (const write of [2, 3]) {
      const bucket = new FakeS3();
      await settled(storeOn(cutAt(bucket, nth("PUT", write))).save(PASSPORT));

      await storeOn(bucket.fetcher).deleteOrphans({
        createdBefore: at(60),
        isLive: () => Promise.resolve(false),
      });

      expect(keysOf(bucket)).toEqual([]);
    }
  });

  it("an object with no index entry (a save cut before this order) is erased with its owner, and counted", async () => {
    for (const [, target] of SCOPES) {
      const bucket = new FakeS3();
      const store = storeOn(bucket.fetcher);
      await store.save(PASSPORT);
      await store.save(fileOf({ tenantId: "acme", ownerId: "run-10", fileId: "run-10.0" }));
      for (const key of [...bucket.objects.keys()].filter((one) => one.includes("/owners/")))
        bucket.objects.delete(key);

      const done = await store.eraseData(target);

      const isTenant = target.scope.kind === ErasureKind.Tenant;
      expect(done.erased).toEqual({ files: isTenant ? 2 : 1 });
      // an owner whose id only starts the same keeps its file
      expect(foldersOf(bucket)).toEqual(isTenant ? [] : ["files"]);
      expect(holdsPassport(bucket)).toBe(false);
    }
  });
});

describe("#1400: an erasure cut at any request", () => {
  for (const [scope, target] of SCOPES)
    for (const isApplied of [false, true])
      it(`${scope}: throws, and asked again leaves nothing (${isApplied ? "the last request applied" : "the last request lost"})`, async () => {
        let cuts = 0;
        for (let cut = 1; ; cut += 1) {
          const bucket = new FakeS3();
          const store = storeOn(bucket.fetcher);
          await store.save(PASSPORT);
          await store.markOwnerCompleted(completion("run-1", NINE, "acme"));
          await store.save(
            fileOf({ ...RUN, fileId: "run-1.1", ttl: ms(90_000), ...ofText("late") }),
          );
          await store.save(fileOf({ tenantId: "acme2", ownerId: "run-1", fileId: "run-1.0" }));
          const { fetcher, state } = failingAt(bucket, cut, isApplied);

          const first = await settled(storeOn(fetcher).eraseData(target));

          if (state.asked < cut) {
            expect(first).toBe("done");
            break;
          }
          cuts += 1;
          expect(first, `cut ${String(cut)}`).toBe("failed");
          // a day later: what the dead erasure asked the bucket with goes too
          await storeOn(bucket.fetcher, {}, new VirtualClock(at(25 * 60))).eraseData(target);
          // only the empty-owner expiry pointer (if the purge died on its last delete) may wait for the sweep
          expect(
            keysOf(bucket)
              .filter((key) => key.startsWith("expires/"))
              .every((key) => key.endsWith("/-")),
            `cut ${String(cut)}`,
          ).toBe(true);
          await storeOn(bucket.fetcher, {}, new VirtualClock(at(25 * 60))).deleteExpired(
            forever(at(25 * 60)),
          );
          // the other tenant's file and its index entry
          expect(foldersOf(bucket), `cut ${String(cut)}`).toEqual(["files", "owners"]);
        }
        expect(cuts).toBeGreaterThan(8);
      });
});

describe("#1400: an upload in flight while the erasure runs", () => {
  /** A save held just before its `held`-th request; `go` lets it run on. */
  async function heldSave(bucket: FakeS3, held: number) {
    const reached = gate();
    const allowed = gate();
    let asked = 0;
    const fetcher: typeof fetch = async (input, init) => {
      asked += 1;
      if (asked === held) {
        reached.open();
        await allowed.opened;
      }
      return await bucket.fetcher(input, init);
    };
    const saved = storeOn(fetcher).save(PASSPORT);
    await reached.opened;
    return {
      finish: async () => {
        allowed.open();
        await saved;
      },
    };
  }

  for (const [scope, target] of SCOPES)
    for (const held of [1, 2, 3])
      it(`${scope} erasure before request ${String(held)} of the save: the next one finds what landed`, async () => {
        const bucket = new FakeS3();
        const store = storeOn(bucket.fetcher);
        const upload = await heldSave(bucket, held);

        await store.eraseData(target);
        expect(holdsPassport(bucket)).toBe(false);
        await upload.finish();
        await store.eraseData(target);

        expect(keysOf(bucket)).toEqual([]);
      });

  it("a file that is gone when a save of it again looks for it fails the save: never a success with no file", async () => {
    const bucket = new FakeS3();
    const store = storeOn(bucket.fetcher);
    await store.save(PASSPORT);
    let isErased = false;
    const racing: typeof fetch = async (input, init) => {
      if (!isErased && init?.method === "GET") {
        isErased = true;
        await store.eraseData(OWNER);
      }
      return await bucket.fetcher(input, init);
    };

    await expect(storeOn(racing).save(PASSPORT)).rejects.toMatchObject({
      code: "store.object-storage",
    });

    expect(await store.findMetadata(PASSPORT)).toBeUndefined();
    expect(holdsPassport(bucket)).toBe(false);
    // asked again by its step, it is a new file
    await store.save(PASSPORT);
    expect(foldersOf(bucket)).toEqual(["files", "owners"]);
  });
});

describe("#1400: a completion that lands while its owner is erased", () => {
  /** The owner's completion run whole after the erasure's `n`-th request. */
  async function completedAfter(n: number): Promise<{ bucket: FakeS3; asked: number }> {
    const bucket = new FakeS3();
    const store = storeOn(bucket.fetcher);
    await store.save(PASSPORT);
    let asked = 0;
    const racing: typeof fetch = async (input, init) => {
      const answer = await bucket.fetcher(input, init);
      asked += 1;
      if (asked === n) await store.markOwnerCompleted(completion("run-1", NINE, "acme"));
      return answer;
    };
    await storeOn(racing).eraseData(OWNER);
    return { bucket, asked };
  }

  it("leaves no key the next erasure misses, after whichever request it lands", async () => {
    for (let n = 1; ; n += 1) {
      const { bucket, asked } = await completedAfter(n);
      if (asked < n) break;

      await storeOn(bucket.fetcher).eraseData(OWNER);

      expect(keysOf(bucket), `after request ${String(n)}`).toEqual([]);
    }
  });

  it("whose mark is gone when it has written its keys takes them back", async () => {
    const bucket = new FakeS3();
    const store = storeOn(bucket.fetcher);
    await store.save(PASSPORT);
    let isErased = false;
    const racing: typeof fetch = async (input, init) => {
      const isIndex = init?.method === "PUT" && urlOf(input).pathname.includes("/completed/");
      if (isIndex && !isErased) {
        isErased = true;
        await store.eraseData(OWNER);
      }
      return await bucket.fetcher(input, init);
    };

    await storeOn(racing).markOwnerCompleted(completion("run-1", NINE, "acme"));

    expect(isErased).toBe(true);
    expect(keysOf(bucket)).toEqual([]);
  });
});

describe("#1400: an answer that is not the whole listing", () => {
  const listingAs =
    (bucket: FakeS3, change: (xml: string) => string): typeof fetch =>
    async (input, init) => {
      const answer = await bucket.fetcher(input, init);
      if (!urlOf(input).searchParams.has("list-type")) return answer;
      return new Response(change(await answer.text()), { status: 200 });
    };

  const ANSWERS: readonly (readonly [string, (xml: string) => string])[] = [
    [
      "a truncated one with no continuation token",
      (xml) => xml.replace(/<NextContinuationToken>.*<\/NextContinuationToken>/, ""),
    ],
    [
      "one that does not say whether it is whole",
      (xml) => xml.replace(/<IsTruncated>.*<\/IsTruncated>/, ""),
    ],
    ["one cut before its end", (xml) => xml.replace("</ListBucketResult>", "")],
    ["a page of a proxy", () => "<html>SIGN-IN</html>"],
    ["an empty body", () => ""],
  ];

  for (const [what, change] of ANSWERS)
    for (const [scope, target] of SCOPES)
      it(`${what} fails ${scope} erasure, its text in no message`, async () => {
        const bucket = new FakeS3();
        for (const n of [0, 1, 2, 3, 4])
          await storeOn(bucket.fetcher).save(fileOf({ ...RUN, fileId: `run-1.${String(n)}` }));

        const failure: unknown = await storeOn(listingAs(bucket, change))
          .eraseData(target)
          .catch((error: unknown) => error);

        expect(failure).toMatchObject({ name: "S3RequestError", operation: "LIST", status: 200 });
        expect(String(failure)).toMatch(/not a whole listing/);
        expect(String(failure)).not.toContain("SIGN-IN");
      });

  it("a proxy's page is no healthy bucket either: ping fails", async () => {
    const bucket = new FakeS3();

    await expect(storeOn(listingAs(bucket, () => "<html></html>")).ping()).rejects.toMatchObject({
      operation: "LIST",
    });
    await expect(storeOn(bucket.fetcher).ping()).resolves.toBeUndefined();
  });
});

describe("#1400: a bucket that keeps versions", () => {
  const refusal = {
    kind: StoreErrorKind.ObjectStorage,
    code: "store.object-storage",
    message: expect.stringMatching(/keeps versions/) as string,
  };

  for (const [scope, target] of SCOPES)
    it(`${scope} erasure fails naming the versioning, however often it is asked, and hides no file first`, async () => {
      const bucket = new FakeS3();
      const { fetcher, versions } = versionedBucket(bucket);
      const store = storeOn(fetcher);
      await store.save(PASSPORT);

      for (const _again of [1, 2, 3])
        await expect(store.eraseData(target)).rejects.toMatchObject(refusal);

      expect(versions.join("")).toBe("");
      expect(await store.findBytes(PASSPORT)).toBeDefined();
    });

  it("says so in any case of its letters; an answer that says no is a delete", async () => {
    const said = storeOn(versionedBucket(new FakeS3(), "True").fetcher);
    const not = storeOn(versionedBucket(new FakeS3(), "false").fetcher);

    await expect(said.eraseData(OWNER)).rejects.toMatchObject(refusal);
    await expect(not.eraseData(OWNER)).resolves.toMatchObject({ erased: { files: 0 } });
  });

  it("a tenant whose files a delete had only hidden is not reported erased: nothing is listed, and it still fails", async () => {
    const bucket = new FakeS3();
    const { fetcher } = versionedBucket(bucket);

    await expect(storeOn(fetcher).eraseData(TENANT)).rejects.toMatchObject(refusal);
  });

  for (const [sweep, run] of [
    [
      "orphan",
      (store: S3FileRepository) =>
        store.deleteOrphans({ createdBefore: at(60), isLive: () => Promise.resolve(false) }),
    ],
    ["ttl", (store: S3FileRepository) => store.deleteExpired(forever(at(60)))],
  ] as const)
    it(`the ${sweep} sweep fails with the same error and forgets no file: its owner is still in the index, its erasure still fails`, async () => {
      const bucket = new FakeS3();
      const store = storeOn(versionedBucket(bucket).fetcher);
      await store.save(PASSPORT);
      if (sweep === "ttl") await store.markOwnerCompleted(completion("run-1", NINE, "acme"));

      await expect(run(store)).rejects.toMatchObject(refusal);

      expect(foldersOf(bucket)).toContain("owners");
      await expect(store.eraseData(OWNER)).rejects.toMatchObject(refusal);
    });
});

describe("#1400: ids made to look like another tenant's folder", () => {
  it("erase nothing of it", async () => {
    const bucket = new FakeS3();
    const store = storeOn(bucket.fetcher);
    const ids = [
      "acme",
      "acme/",
      "acme/run-1",
      "../acme",
      "acm",
      "acme\u0000",
      "a".repeat(190),
      "a".repeat(191),
      "a".repeat(380),
      `h.${"A".repeat(43)}`,
      "%2e%2e",
    ];
    for (const tenantId of ids)
      await store.save(fileOf({ tenantId, ownerId: "run-1", fileId: "f" }));

    for (const [index, tenantId] of ids.entries()) {
      const done = await store.eraseData({
        scope: { kind: ErasureKind.Tenant, tenantId },
        keys: () => Promise.resolve({ roots: [], threads: [] }),
      });

      expect(done.erased).toEqual({ files: 1 });
      expect(bucket.objects.size).toBe(2 * (ids.length - index - 1));
    }
  });

  it("a file of another owner that a save was refused for (a conflict) stays when the refused owner is erased", async () => {
    const bucket = new FakeS3();
    const store = storeOn(bucket.fetcher);
    const kept = fileOf({
      tenantId: "acme",
      ownerId: "run-2",
      fileId: "shared",
      ...ofText("kept"),
    });
    await store.save(kept);
    await expect(
      store.save(fileOf({ ...RUN, fileId: "shared", ttl: ms(1), ...ofText("other") })),
    ).rejects.toMatchObject({ code: "files.conflict" });
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));

    const done = await store.eraseData(OWNER);

    expect(done.erased).toEqual({ files: 0 });
    expect(await store.findMetadata(kept)).toBeDefined();
    expect(foldersOf(bucket)).toEqual(["files", "owners"]);
  });
});
