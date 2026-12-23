/**
 * #1400: what an erasure may trust. A file's id does not always tell its owner (the framework's own copies are named by
 * a hash); a save may end while the erasure runs; an answer may be of a proxy, of another prefix, or of a bucket that
 * keeps versions. In each the erasure finds the bytes or fails, and never takes another owner's.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ErasureKind, type ErasureTarget } from "../../../src/infrastructure/execution-erasure.js";
import type { NewFile } from "../../../src/infrastructure/file.repository.js";
import type { S3FileRepository } from "../../../src/infrastructure/s3/s3-file.repository.js";
import {
  completion,
  fileOf,
  ms,
  NINE,
  ofText,
} from "../../../src/testing/contracts/file-contract-support.js";
import { PlainBucket, Versioning } from "./s3-bucket.js";
import { at, forever, OWNER, PREFIX, RUN, SCOPES, storeOn, TENANT, urlOf } from "./s3-world.js";

const hexOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const passport = (fileId: string, ownerId = "run-1"): NewFile =>
  fileOf({ tenantId: "acme", ownerId, fileId, ...ofText("PASSPORT") });

/** How the framework names its copies: a thread's file a later turn reads, a redacted view. */
const COPIES = [`history-${hexOf("a").slice(0, 40)}`, `redacted-${hexOf("b").slice(0, 40)}`];
const LONG_OWNER = `order-${"é".repeat(90)}`;

const erasureOf = (...roots: readonly string[]): ErasureTarget => ({
  scope: { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" },
  keys: () => Promise.resolve({ roots, threads: [] }),
});

/** The file in the bucket with no index entry: what a save that died between its two writes left. */
async function stranded(bucket: PlainBucket, file: NewFile): Promise<void> {
  await storeOn(bucket.fetcher).save(file);
  for (const key of bucket.keys()) if (key.includes("/owners/")) bucket.objects.delete(key);
}

/** A door that one side waits at until the other opens it. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    opened,
    open: () => {
      open();
    },
  };
}

/** A save that ends well while `purge` runs: its object lands after the purge looked for it, before the entry goes. */
async function savedDuring(
  bucket: PlainBucket,
  file: NewFile,
  purge: (store: S3FileRepository) => Promise<unknown>,
): Promise<void> {
  const looked = gate();
  const waiting = gate();
  let puts = 0;
  const saving = storeOn(async (input, init) => {
    if (init?.method === "PUT") puts += 1;
    if (init?.method === "PUT" && puts === 2) {
      waiting.open();
      await looked.opened;
    }
    return await bucket.fetcher(input, init);
  }).save(file);
  await waiting.opened;
  await purge(
    storeOn(async (input, init) => {
      if (init?.method === "DELETE" && urlOf(input).pathname.includes("/owners/")) {
        looked.open();
        await saving;
      }
      return await bucket.fetcher(input, init);
    }),
  );
  await saving;
}

describe("#1400: a file whose id does not start with its owner's", () => {
  it.each([...COPIES, "my-own-name", "report.pdf"])(
    "%s, left with no index entry, goes with its owner",
    async (fileId) => {
      const bucket = new PlainBucket();
      await stranded(bucket, passport(fileId));
      await stranded(bucket, passport(`${fileId}-2`, "run-2"));

      expect((await storeOn(bucket.fetcher).eraseData(OWNER)).erased).toEqual({ files: 1 });

      expect(bucket.holding('"ownerId":"run-1"')).toBe(0);
      expect(bucket.holding('"ownerId":"run-2"')).toBe(1);
    },
  );

  it("an id kept as a digest, of an owner with a very long id, goes with its owner", async () => {
    const bucket = new PlainBucket();
    await stranded(bucket, passport(`${LONG_OWNER}.${hexOf("x")}`, LONG_OWNER));

    const report = await storeOn(bucket.fetcher).eraseData(erasureOf(LONG_OWNER));

    expect(report.erased).toEqual({ files: 1 });
    expect(bucket.keys()).toEqual([]);
  });

  it("one listing of the tenant's files serves every root, and a file named by another owner is not read", async () => {
    const bucket = new PlainBucket();
    const store = storeOn(bucket.fetcher);
    await store.save(passport("run-9.0", "run-9"));
    for (const [n, fileId] of COPIES.entries())
      await stranded(bucket, passport(fileId, `run-${String(n)}`));
    bucket.log.length = 0;

    const report = await store.eraseData(erasureOf("run-0", "run-1", "run-2"));

    expect(report.erased).toEqual({ files: 2 });
    const listings = bucket.log.filter((line) => line.startsWith(`LIST ${PREFIX}files/`));
    expect(listings).toHaveLength(1);
    const segment = Buffer.from("run-9.0").toString("base64url");
    expect(bucket.log.filter((line) => line.endsWith(segment))).toEqual([]);
  });

  it("an indexed file costs its erasure four requests, however many files the bucket holds", async () => {
    const asked = async (files: number): Promise<number> => {
      const bucket = new PlainBucket();
      const store = storeOn(bucket.fetcher);
      for (let n = 0; n < files; n += 1) await store.save(passport(`run-1.${String(n)}`));
      bucket.log.length = 0;
      await store.eraseData(OWNER);
      return bucket.log.length;
    };

    // the metadata read, the object and its entry deleted, the object looked for again
    expect((await asked(9)) - (await asked(4))).toBe(5 * 4);
  });

  it("a file whose metadata cannot be read fails the erasure, by its key", async () => {
    const bucket = new PlainBucket();
    await stranded(bucket, passport(COPIES[0] ?? ""));
    const [key = ""] = bucket.keys();
    bucket.objects.set(key, { body: new TextEncoder().encode("no metadata"), landedAt: 0 });

    await expect(storeOn(bucket.fetcher).eraseData(OWNER)).rejects.toMatchObject({
      code: "store.unreadable-record",
    });
    expect(bucket.keys()).toEqual([key]);
  });
});

describe("#1400: a save that ends well while its file is purged", () => {
  it.each(["run-1.0", ...COPIES])("%s does not outlive its owner's erasure", async (fileId) => {
    const bucket = new PlainBucket();

    await savedDuring(bucket, passport(fileId), (store) => store.eraseData(OWNER));

    expect(bucket.holding("PASSPORT")).toBe(0);
  });

  it("nor a sweep of its workflow, nor one of files with a ttl of their own, nor one of orphans", async () => {
    const sweep = { now: at(9_999), cutoffsByWorkflow: new Map([["wf", at(9_999)]]) };
    const orphans = { createdBefore: at(9_999), isLive: () => Promise.resolve(false) };
    const purges: readonly ((store: S3FileRepository) => Promise<unknown>)[] = [
      (store) => store.deleteExpired(sweep),
      (store) => store.deleteByOwner(RUN),
      (store) => store.deleteOrphans(orphans),
    ];
    for (const [n, purge] of purges.entries()) {
      const bucket = new PlainBucket();
      if (n === 0)
        await storeOn(bucket.fetcher).markOwnerCompleted({
          ...RUN,
          workflow: "wf",
          completedAt: NINE,
        });
      await savedDuring(bucket, passport(COPIES[0] ?? ""), purge);
      expect(bucket.holding("PASSPORT")).toBe(0);
    }
  });

  it("an expiry written for a file whose completion was purged meanwhile is taken back", async () => {
    const bucket = new PlainBucket();
    const store = storeOn(bucket.fetcher);
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));
    const racing: typeof fetch = async (input, init) => {
      if (init?.method === "PUT" && urlOf(input).pathname.includes("/expires/"))
        await store.eraseData(OWNER);
      return await bucket.fetcher(input, init);
    };

    await storeOn(racing).save({ ...passport("run-1.0"), ttl: ms(60_000) });

    expect(bucket.keys().filter((key) => key.includes("/expires/"))).toEqual([]);
  });
});

describe("#1400: a save whose file is erased under it", () => {
  it.each(SCOPES)("by %s erasure fails and writes nothing again", async (_scope, target) => {
    const bucket = new PlainBucket();
    const store = storeOn(bucket.fetcher);
    await store.save(passport("run-1.0"));
    let isErased = false;
    const racing: typeof fetch = async (input, init) => {
      if (!isErased && init?.method === "GET") {
        isErased = true;
        await store.eraseData(target);
      }
      return await bucket.fetcher(input, init);
    };

    await expect(storeOn(racing).save(passport("run-1.0"))).rejects.toMatchObject({
      code: "store.object-storage",
    });

    expect(bucket.holding("PASSPORT")).toBe(0);
  });

  it("a key the bucket refuses to write and does not show is asked for once, not for ever", async () => {
    let asked = 0;
    const odd: typeof fetch = (_input, init) => {
      asked += 1;
      if (asked > 50) return Promise.reject(new Error("asked without end"));
      return Promise.resolve(new Response("", { status: init?.method === "PUT" ? 412 : 404 }));
    };

    await expect(storeOn(odd).save(passport("run-1.0"))).rejects.toMatchObject({
      code: "store.object-storage",
    });
    expect(asked).toBe(3);
  });
});

describe("#1400: what the bucket answers", () => {
  it.each(["bob's-app/", 'the "files"/', "a&b<c>/"])(
    "keys under %s, their XML entities written as numbers, are found",
    async (prefix) => {
      for (const [, target] of SCOPES) {
        const bucket = new PlainBucket({ pageSize: 1 });
        const store = storeOn(bucket.fetcher, { prefix });
        await store.save(passport("run-1.0"));
        await store.save(passport("run-1.1"));
        expect((await store.eraseData(target)).erased).toEqual({ files: 2 });
        expect(bucket.keys()).toEqual([]);
      }
    },
  );

  const listing = (key: string): string =>
    `<ListBucketResult><IsTruncated>false</IsTruncated><Contents>${key}</Contents></ListBucketResult>`;

  it.each([
    ["a key of another prefix", listing("<Key>other/files/x</Key>")],
    ["an entity that names no character", listing(`<Key>${PREFIX}files/&nope;</Key>`)],
    ["an entity past the last character", listing(`<Key>${PREFIX}files/&#x110000;</Key>`)],
    ["an object with no key", listing("<Size>1</Size>")],
  ])("a listing with %s fails the erasure, nothing deleted", async (_what, body) => {
    const bucket = new PlainBucket();
    await storeOn(bucket.fetcher).save(passport("run-1.0"));
    const odd: typeof fetch = (input, init) =>
      urlOf(input).searchParams.has("list-type")
        ? Promise.resolve(new Response(body, { status: 200 }))
        : bucket.fetcher(input, init);

    for (const [, target] of SCOPES)
      await expect(storeOn(odd).eraseData(target)).rejects.toMatchObject({
        name: "S3RequestError",
      });
    expect(bucket.holding("PASSPORT")).toBe(1);
  });

  it("a listing that names its own page as the next fails, not asked for without end", async () => {
    let asked = 0;
    const circling: typeof fetch = (input, init) => {
      if (!urlOf(input).searchParams.has("list-type"))
        return Promise.resolve(new Response(null, { status: init?.method === "GET" ? 404 : 204 }));
      asked += 1;
      if (asked > 50) return Promise.reject(new Error("asked without end"));
      return Promise.resolve(
        new Response(
          "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>",
          { status: 200 },
        ),
      );
    };

    await expect(storeOn(circling).eraseData(TENANT)).rejects.toMatchObject({
      name: "S3RequestError",
    });
    expect(asked).toBe(2);
  });

  it.each([
    ["a page of a proxy", () => new Response("<html>busy</html>", { status: 200 })],
    ["an empty answer", () => new Response("", { status: 200 })],
    ["none, though the bucket lists it", () => new Response("", { status: 404 })],
    [
      "another file's metadata",
      () =>
        new Response(
          `${JSON.stringify({ tenantId: "acme", ownerId: "a", fileId: "a.9", createdAt: "x" })}\n`,
        ),
    ],
  ])("a file read as %s is never deleted for it, and fails the erasure", async (_what, answer) => {
    const bucket = new PlainBucket();
    await stranded(bucket, passport("custom", "ab"));
    const proxy: typeof fetch = (input, init) =>
      init?.method === "GET" && urlOf(input).pathname.includes(`${PREFIX}files/`)
        ? Promise.resolve(answer())
        : bucket.fetcher(input, init);

    await expect(storeOn(proxy).eraseData(erasureOf("a"))).rejects.toMatchObject({
      code: "store.unreadable-record",
    });
    expect(bucket.holding("PASSPORT")).toBe(1);
  });

  it("a sweep's entry that names another owner deletes nothing", async () => {
    const bucket = new PlainBucket();
    const store = storeOn(bucket.fetcher);
    await store.save(passport("run-2.0", "run-2"));
    await store.markOwnerCompleted(completion("run-1", NINE, "acme"));
    const other = JSON.stringify({
      ...completion("run-2", NINE, "acme"),
      completedAt: NINE.toISOString(),
      fileId: "run-2.0",
    });
    for (const key of bucket.keys())
      if (key.includes("/completed/"))
        bucket.objects.set(key, { body: new TextEncoder().encode(other), landedAt: 0 });
    const { workflow } = completion("run-1", NINE, "acme");

    await expect(
      store.deleteExpired({
        ...forever(at(9_999)),
        cutoffsByWorkflow: new Map([[workflow, at(9_999)]]),
      }),
    ).rejects.toMatchObject({ code: "store.unreadable-record" });
    expect(bucket.holding("PASSPORT")).toBe(1);
  });
});

describe("#1400: a bucket that keeps versions", () => {
  it.each([Versioning.SaidAlways, Versioning.SaidOnHidden])(
    "%s: every erasure fails, however often it is asked, and hides no file",
    async (versioning) => {
      const bucket = new PlainBucket({ versioning });
      const store = storeOn(bucket.fetcher);
      await store.save(passport("run-1.0"));

      for (const [, target] of [...SCOPES, ...SCOPES])
        await expect(store.eraseData(target)).rejects.toThrow(/keeps versions/);

      expect(bucket.holding("PASSPORT")).toBe(1);
      expect(bucket.versions.join("")).toBe("");
    },
  );
});

describe("#1400: what an erasure of an older version left", () => {
  it("`completed/` and `expires/` entries that no mark names go with the tenant, another tenant's stay", async () => {
    const bucket = new PlainBucket({ pageSize: 2 });
    const store = storeOn(bucket.fetcher);
    const long = "é".repeat(200);
    for (const tenantId of ["acme", "acme-2", long]) {
      await store.save({ ...passport("run-1.0"), tenantId, ttl: ms(60_000) });
      await store.markOwnerCompleted(completion("run-1", NINE, tenantId));
    }
    for (const key of bucket.keys())
      if (/\/(?:files|owners|completion)\//.test(key)) bucket.objects.delete(key);

    await store.eraseData(TENANT);
    expect(bucket.holding('"tenantId":"acme"')).toBe(0);
    expect(bucket.keys()).toHaveLength(4);

    await store.eraseData({ ...TENANT, scope: { kind: ErasureKind.Tenant, tenantId: long } });
    expect(bucket.holding('"tenantId":"acme-2"')).toBe(2);
    expect(bucket.keys()).toHaveLength(2);
  });
});

describe("#1400: the endpoint", () => {
  it.each([
    "http://root:HUNTER2@s3.test",
    "http://HUNTER2@s3.test",
    "http://s3.test/?key=HUNTER2",
    "http://s3.test/#HUNTER2",
    "ftp://s3.test/HUNTER2",
    "HUNTER2",
  ])("%s is refused at the start, and is not shown", (endpoint) => {
    const start = (): unknown => storeOn(new PlainBucket().fetcher, { endpoint });

    expect(start).toThrow(/the S3 endpoint must be an http or https URL/);
    expect(start).not.toThrow(/HUNTER2/);
  });
});
