/**
 * #1400: a bucket that refuses to read one object (archived, under a key or a policy of its own) says 403, and so does
 * one that refuses everything (keys that ended). An erasure tells the two apart by an object of its own: past the first
 * it goes on and fails at its end, at the second it stops.
 */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { segmentOf } from "../../../src/infrastructure/s3/s3-file-layout.js";
import { fileOf, NINE, ofText } from "../../../src/testing/contracts/file-contract-support.js";
import { PlainBucket } from "./s3-bucket.js";
import { forever, at, OWNER, PREFIX, RUN, storeOn, TENANT, urlOf } from "./s3-world.js";

const keyOf = (fileId: string): string => `files/${segmentOf("acme")}/${segmentOf(fileId)}`;
const passport = (fileId: string) => fileOf({ ...RUN, fileId, ...ofText(`PASSPORT ${fileId}`) });

interface Asked {
  readonly method: string;
  /** The object's key, below the prefix; empty for a listing. */
  readonly key: string;
}

/** The bucket, with the status `refusal` gives instead of its answer. */
const refusing =
  (bucket: PlainBucket, refusal: (asked: Asked) => number | undefined): typeof fetch =>
  (input, init) => {
    const { pathname, searchParams } = urlOf(input);
    const key = searchParams.has("list-type")
      ? ""
      : decodeURIComponent(pathname).slice(`/files/${PREFIX}`.length);
    const status = refusal({ method: init?.method ?? "GET", key });
    return status === undefined
      ? bucket.fetcher(input, init)
      : Promise.resolve(new Response("<Error><Code>AccessDenied</Code></Error>", { status }));
  };

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

/** Three files of the erased, whose ids do not tell their owner, with no entry in the index: each one is read. */
async function stranded(): Promise<PlainBucket> {
  const bucket = new PlainBucket();
  for (const id of ["a-1", "b-2", "c-3"]) await storeOn(bucket.fetcher).save(passport(id));
  for (const key of bucket.keys())
    if (key.startsWith(`${PREFIX}owners/`)) bucket.objects.delete(key);
  return bucket;
}

const isControl = (key: string): boolean => key.startsWith("agboss-delete-probe/");

describe("#1400: an erasure the bucket refuses to read an object to", () => {
  it("goes on past the one object, removes the rest, and fails with it named", async () => {
    const bucket = await stranded();
    const store = storeOn(
      refusing(bucket, ({ method, key }) =>
        method === "GET" && key === keyOf("a-1") ? 403 : undefined,
      ),
    );

    const failure = await failureOf(store.eraseData(OWNER));

    expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
    expect(String(failure)).toContain(`key ${keyOf("a-1")}`);
    expect(String(failure)).toContain("HTTP 403");
    // neither the other files nor the erasure's own object stayed
    expect(bucket.keys()).toEqual([`${PREFIX}${keyOf("a-1")}`]);
    // readable again (restored from the archive), the erasure ends
    await expect(storeOn(bucket.fetcher).eraseData(OWNER)).resolves.toMatchObject({
      erased: { files: 1 },
    });
    expect(bucket.keys()).toEqual([]);
  });

  it("names each of several, asks one object of its own about all of them, and keeps the entry of an indexed one", async () => {
    const bucket = await stranded();
    await storeOn(bucket.fetcher).save(passport("run-1.0"));
    const refused = ["a-1", "c-3", "run-1.0"].map(keyOf);
    const store = storeOn(
      refusing(bucket, ({ method, key }) =>
        method === "GET" && refused.includes(key) ? 403 : undefined,
      ),
    );
    bucket.log.length = 0;

    const failure = await failureOf(store.eraseData(OWNER));

    for (const key of refused) expect(String(failure)).toContain(`key ${key}`);
    // the probe, then the one that tells the refusals apart
    const own = bucket.log.filter((line) => line.startsWith(`PUT ${PREFIX}agboss-delete-probe/`));
    expect(own).toHaveLength(2);
    expect(bucket.keys().map((key) => key.slice(PREFIX.length).split("/")[0])).toEqual([
      "files",
      "files",
      "files",
      "owners",
    ]);
    expect(bucket.holding("PASSPORT b-2")).toBe(0);
  });

  it("reads the object once more: one refused as the keys were rotated, and readable since, is erased with the rest", async () => {
    const bucket = await stranded();
    let refused = 0;
    const store = storeOn(
      refusing(bucket, ({ method, key }) => {
        if (method !== "GET" || key !== keyOf("a-1") || refused > 0) return undefined;
        refused += 1;
        return 403;
      }),
    );

    await expect(store.eraseData(OWNER)).resolves.toMatchObject({ erased: { files: 3 } });

    expect(refused).toBe(1);
    expect(bucket.keys()).toEqual([]);
  });

  it("an object refused at every other read is tried again once, then the refusal ends the erasure", async () => {
    const bucket = await stranded();
    let reads = 0;
    const store = storeOn(
      refusing(bucket, ({ method, key }) => {
        if (method !== "GET" || key !== keyOf("a-1")) return undefined;
        reads += 1;
        return reads % 2 === 1 ? 403 : undefined;
      }),
    );

    await expect(store.eraseData(OWNER)).rejects.toMatchObject({ operation: "GET", status: 403 });

    // refused, looked at, refused again, looked at
    expect(reads).toBe(4);
    expect(bucket.holding("PASSPORT")).toBe(3);
  });

  it("stops at once where its own object is refused too: nothing after it is touched", async () => {
    const bucket = await stranded();
    const store = storeOn(
      refusing(bucket, ({ method, key }) => (method === "GET" && key !== "" ? 403 : undefined)),
    );

    await expect(store.eraseData(OWNER)).rejects.toMatchObject({ operation: "GET", status: 403 });

    expect(bucket.holding("PASSPORT")).toBe(3);
  });

  it("stops where the keys end on the way, though an object was refused alone before", async () => {
    const bucket = await stranded();
    let hasEnded = false;
    const store = storeOn(
      refusing(bucket, ({ method, key }) => {
        if (method !== "GET" || key === "") return undefined;
        if (key === keyOf("b-2")) hasEnded = true;
        return hasEnded || key === keyOf("a-1") ? 403 : undefined;
      }),
    );

    await expect(store.eraseData(OWNER)).rejects.toMatchObject({ operation: "GET", status: 403 });

    expect(bucket.holding("PASSPORT")).toBe(3);
  });

  it("stops with the refusal itself where its own object cannot be written or is gone", async () => {
    for (const spoilt of ["PUT", "gone"]) {
      const bucket = await stranded();
      let written = 0;
      const store = storeOn(
        refusing(bucket, ({ method, key }) => {
          if (method === "PUT" && isControl(key)) written += 1;
          if (isControl(key) && written === 2)
            return spoilt === "PUT" ? 503 : method === "GET" ? 404 : undefined;
          return method === "GET" && key === keyOf("a-1") ? 403 : undefined;
        }),
      );

      await expect(store.eraseData(OWNER)).rejects.toMatchObject({ operation: "GET", status: 403 });
    }
  });

  it.each([
    ["another status of a read", "GET", 500],
    ["a refused delete", "DELETE", 403],
  ])("stops at %s", async (_what, refusedMethod, status) => {
    const bucket = await stranded();
    const store = storeOn(
      refusing(bucket, ({ method, key }) =>
        method === refusedMethod && key === keyOf("a-1") ? status : undefined,
      ),
    );

    await expect(store.eraseData(OWNER)).rejects.toMatchObject({
      operation: refusedMethod,
      status,
    });
    expect(bucket.holding("PASSPORT")).toBe(3);
  });

  it("stops at a refused listing", async () => {
    const bucket = await stranded();
    const store = storeOn(refusing(bucket, ({ key }) => (key === "" ? 403 : undefined)));

    await expect(store.eraseData(OWNER)).rejects.toMatchObject({ operation: "LIST", status: 403 });
  });

  it("writes no second object when nothing is refused, and a tenant's erasure, which reads no file, needs none", async () => {
    for (const target of [OWNER, TENANT]) {
      const bucket = await stranded();
      bucket.log.length = 0;
      const store = storeOn(
        refusing(bucket, ({ method, key }) =>
          target === TENANT && method === "GET" && key.startsWith("files/") ? 403 : undefined,
        ),
      );

      await expect(store.eraseData(target)).resolves.toMatchObject({ erased: { files: 3 } });

      expect(bucket.log.filter((line) => line.startsWith("PUT "))).toHaveLength(1);
      expect(bucket.keys()).toEqual([]);
    }
  });

  it("a sweep asks nothing of the kind: a refusal ends it as before", async () => {
    const bucket = new PlainBucket();
    const plain = storeOn(bucket.fetcher);
    await plain.save(passport("run-1.0"));
    await plain.markOwnerCompleted({ ...RUN, workflow: "wf", completedAt: NINE });
    const store = storeOn(
      refusing(bucket, ({ method, key }) =>
        method === "GET" && key === keyOf("run-1.0") ? 403 : undefined,
      ),
    );

    await expect(
      store.deleteExpired({ ...forever(at(60)), cutoffsByWorkflow: new Map([["wf", at(30)]]) }),
    ).rejects.toMatchObject({ status: 403 });
    expect(bucket.log.some((line) => line.includes("agboss-delete-probe"))).toBe(false);
  });
});
