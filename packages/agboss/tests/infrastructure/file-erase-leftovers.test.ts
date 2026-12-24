/**
 * #1400 — an erasure leaves nothing of the erased: no file, no completion mark, no index entry (`completed/`,
 * `expires/`) of the S3 store in the bucket's raw keys, and no `fileCompletions` row of the in-memory store.
 * Each case seeds the erased owner or tenant beside another that stays, and compares the bucket with one that
 * only ever had the one that stays.
 */
import { describe, expect, it } from "vitest";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import type { FileRepository } from "../../src/infrastructure/file.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { S3FileRepository } from "../../src/infrastructure/s3/s3-file.repository.js";
import { resolveReferences } from "../../src/environments/define-env.js";
import { secret } from "../../src/environments/secret.js";
import type { ResolvedSettings } from "../../src/storage/settings.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  completion,
  fileOf,
  NINE,
  ms,
  ofText,
  sweepAt,
} from "../../src/testing/contracts/file-contract-support.js";
import { FakeS3, S3_BUCKET, S3_ENDPOINT, S3_KEYS, S3_REGION } from "./s3/fake-s3.js";

const SETTINGS = resolveReferences(
  {
    kind: "s3",
    bucket: S3_BUCKET,
    region: S3_REGION,
    endpoint: S3_ENDPOINT,
    accessKeyId: secret("LEFT_KEY"),
    secretAccessKey: secret("LEFT_SECRET"),
  },
  { LEFT_KEY: S3_KEYS.accessKeyId, LEFT_SECRET: S3_KEYS.secretAccessKey },
  "test",
) as ResolvedSettings;

const storeOver = (bucket: FakeS3): S3FileRepository =>
  new S3FileRepository(new VirtualClock(), SETTINGS, bucket.fetcher);

/** An owner's tree of files as a finished one leaves them: two files (one with a ttl), completed, one saved after. */
async function finished(
  store: FileRepository,
  tenantId: string,
  ownerId: string,
  options: { readonly isCompleted?: boolean } = {},
): Promise<void> {
  const own = { tenantId, ownerId };
  await store.save(fileOf({ ...own, fileId: `${ownerId}.0`, ttl: ms(30 * 60_000) }));
  await store.save(fileOf({ ...own, fileId: `${ownerId}.1`, ...ofText("second") }));
  if (options.isCompleted !== false)
    await store.markOwnerCompleted(completion(ownerId, NINE, tenantId));
  // the file with a ttl of its own, saved once the owner completed
  await store.save(
    fileOf({ ...own, fileId: `${ownerId}.2`, ttl: ms(60 * 60_000), ...ofText("late") }),
  );
}

const ownerScope = (ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: "acme",
  ownerId,
});

const target = (scope: ErasureScope, roots: readonly string[]) => ({
  scope,
  keys: () => Promise.resolve({ roots, threads: [] }),
});

const keysOf = (bucket: FakeS3): string[] => [...bucket.objects.keys()].sort();

describe("#1400: S3 erasure leaves no key of the erased in the bucket", () => {
  /** A bucket holding the erased tree and ones that stay, and a control that only ever had the ones that stay. */
  async function seeded() {
    const bucket = new FakeS3();
    const control = new FakeS3();
    const store = storeOver(bucket);
    await finished(store, "acme", "run-1");
    await finished(store, "acme", "run-2");
    await finished(store, "globex", "run-1");
    await finished(storeOver(control), "acme", "run-2");
    await finished(storeOver(control), "globex", "run-1");
    return { bucket, control, store };
  }

  it("an owner's eraseData after its completion removes its completed/, completion/ and expires/ keys too", async () => {
    const { bucket, control, store } = await seeded();

    const done = await store.eraseData(target(ownerScope("u-1"), ["run-1"]));

    expect(done.erased).toStrictEqual({ files: 3 });
    expect(keysOf(bucket)).toEqual(keysOf(control));
  });

  it("deleteByOwner removes them too", async () => {
    const { bucket, control, store } = await seeded();

    await store.deleteByOwner({ tenantId: "acme", ownerId: "run-1" });

    expect(keysOf(bucket)).toEqual(keysOf(control));
  });

  it("a tenant's eraseData removes every key of the tenant, an owner that only completed (no file) too", async () => {
    const { bucket, store } = await seeded();
    await store.markOwnerCompleted(completion("run-empty", NINE, "acme"));
    const control = new FakeS3();
    await finished(storeOver(control), "globex", "run-1");

    const done = await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []));

    expect(done.erased).toStrictEqual({ files: 6 });
    expect(keysOf(bucket)).toEqual(keysOf(control));
  });

  it("the sweep of a workflow's cutoff removes the expires/ keys of the files it removes", async () => {
    const bucket = new FakeS3();
    const store = storeOver(bucket);
    await finished(store, "acme", "run-1");

    // the workflow's cutoff is up for the owner; the ttls of its files (30 and 60 minutes) are not yet
    const removed = await store.deleteExpired(
      sweepAt(new Date(NINE.getTime() + 11 * 60_000), 10 * 60_000),
    );

    expect(removed).toBe(3);
    expect(keysOf(bucket)).toEqual([]);
  });

  it("an owner that never completed leaves no key either (orphans and erasure)", async () => {
    const bucket = new FakeS3();
    const store = storeOver(bucket);
    await finished(store, "acme", "run-1", { isCompleted: false });

    await store.eraseData(target(ownerScope("u-1"), ["run-1"]));

    expect(keysOf(bucket)).toEqual([]);
  });
});

describe("#1400: the in-memory store's erasure", () => {
  const seededMemory = async () => {
    const database = new InMemoryDatabase();
    const store = new InMemoryFileRepository(database);
    await finished(store, "acme", "run-1");
    await finished(store, "acme", "run-2");
    await finished(store, "globex", "run-1");
    return { database, store };
  };

  it("erases the roots the erasure names (no fence row needed) and their completion marks", async () => {
    const { database, store } = await seededMemory();

    const done = await store.eraseData(target(ownerScope("u-1"), ["run-1"]));

    expect(done.erased).toStrictEqual({ files: 3 });
    expect([...database.fileCompletions.keys()].sort()).toEqual([
      "acme\u0000run-2",
      "globex\u0000run-1",
    ]);
    expect(await store.findMetadata({ tenantId: "acme", fileId: "run-1.0" })).toBeUndefined();
    expect(await store.findMetadata({ tenantId: "acme", fileId: "run-2.0" })).toBeDefined();
  });

  it("a tenant's erasure clears the tenant's completion marks, one with no file left too, and no other's", async () => {
    const { database, store } = await seededMemory();
    await store.markOwnerCompleted(completion("run-empty", NINE, "acme"));

    await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []));

    expect([...database.fileCompletions.keys()]).toEqual(["globex\u0000run-1"]);
    expect(database.a2aFiles.size).toBe(3);
  });
});
