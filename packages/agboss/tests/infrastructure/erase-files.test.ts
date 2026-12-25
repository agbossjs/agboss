/**
 * #1471 (ADR-0037) — the file stores erase: the files of an owner's or a thread's trees (a file is owned by its
 * root execution) or of a whole tenant, on the in-memory, the local-disk and the S3 store; another owner's files,
 * another tenant's and a shared corpus's stay.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { resolveReferences } from "../../src/environments/define-env.js";
import { secret } from "../../src/environments/secret.js";
import {
  ErasureKind,
  type ErasableStore,
  type ErasureScope,
} from "../../src/infrastructure/execution-erasure.js";
import type { FileRepository, NewFile } from "../../src/infrastructure/file.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { S3FileRepository } from "../../src/infrastructure/s3/s3-file.repository.js";
import type { ResolvedSettings } from "../../src/storage/settings.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { bytes as byteSize } from "../../src/units/index.js";
import { FakeS3, S3_BUCKET, S3_ENDPOINT, S3_KEYS, S3_REGION } from "./s3/fake-s3.js";

interface Backend {
  readonly store: FileRepository & ErasableStore;
  /** What the in-memory store needs to see the trees of a scope: its fence rows; the others are given the roots. */
  readonly seed: (database: InMemoryDatabase | undefined) => void;
}

const folders: string[] = [];
afterAll(() => {
  for (const each of folders) rmSync(each, { recursive: true, force: true });
});

const fileOf = (tenantId: string, ownerId: string, fileId: string): NewFile => {
  const body = new TextEncoder().encode(`secret of ${fileId}`);
  return {
    tenantId,
    ownerId,
    fileId,
    mediaType: "text/plain",
    sha256: createHash("sha256").update(body).digest("hex"),
    sizeBytes: byteSize(body.length),
    createdAt: new Date(0),
    bytes: body,
  };
};

const PROCESS_ENV = {
  ERASE_S3_KEY: S3_KEYS.accessKeyId,
  ERASE_S3_SECRET: S3_KEYS.secretAccessKey,
};

function inMemory(): { store: InMemoryFileRepository; database: InMemoryDatabase } {
  const database = new InMemoryDatabase();
  return { store: new InMemoryFileRepository(database), database };
}

function localDisk(): { store: LocalDiskFileRepository } {
  const folder = mkdtempSync(join(tmpdir(), "agboss-erase-files-"));
  folders.push(folder);
  return { store: new LocalDiskFileRepository({ kind: "local-disk", directory: folder }) };
}

function s3(): { store: S3FileRepository } {
  const bucket = new FakeS3();
  const settings = resolveReferences(
    {
      kind: "s3",
      bucket: S3_BUCKET,
      region: S3_REGION,
      endpoint: S3_ENDPOINT,
      accessKeyId: secret("ERASE_S3_KEY"),
      secretAccessKey: secret("ERASE_S3_SECRET"),
    },
    PROCESS_ENV,
    "test",
  ) as ResolvedSettings;
  return { store: new S3FileRepository(new VirtualClock(), settings, bucket.fetcher) };
}

const owner = (ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: "acme",
  ownerId,
});

describe.each([
  ["in memory", inMemory],
  ["local disk", localDisk],
  ["S3", s3],
])("#1471: the %s file store erases", (_name, make) => {
  async function seeded() {
    const made = make();
    const { store } = made;
    const { database } = made as { database?: InMemoryDatabase };
    for (const [tenant, ownerId, fileId] of [
      ["acme", "run-1", "f-1"],
      ["acme", "run-1", "f-2"],
      ["acme", "run-2", "f-3"],
      ["globex", "run-1", "f-4"],
    ] as const)
      await store.save(fileOf(tenant, ownerId, fileId));
    // the in-memory store reads the trees of a scope from its database's fence rows
    database?.treeFences.set("acme\u0000run-1", { ownerId: "u-1" });
    database?.treeFences.set("acme\u0000run-2", { ownerId: "u-2" });
    return store;
  }

  const target = (scope: ErasureScope, roots: readonly string[]) => ({
    scope,
    keys: () => Promise.resolve({ roots, threads: [] }),
  });

  const has = async (store: FileRepository, tenantId: string, fileId: string) =>
    (await store.findMetadata({ tenantId, fileId })) !== undefined;

  it("#1689: it holds a tree's data while a file is owned by one of its executions, of its own tenant only", async () => {
    const store = (await seeded()) as FileRepository & {
      holdsDataOf(tree: {
        tenantId: string;
        rootExecutionId: string;
        executionIds: readonly string[];
      }): Promise<boolean>;
    };
    const tree = (tenantId: string, rootExecutionId: string, executionIds: string[] = []) => ({
      tenantId,
      rootExecutionId,
      executionIds,
    });

    expect(await store.holdsDataOf(tree("acme", "run-1"))).toBe(true);
    expect(await store.holdsDataOf(tree("acme", "root-x", ["run-2"]))).toBe(true);
    expect(await store.holdsDataOf(tree("acme", "root-x", ["run-9"]))).toBe(false);
    expect(await store.holdsDataOf(tree("initech", "run-1"))).toBe(false);
  });

  it("an owner's trees' files go, no other owner's, no other tenant's", async () => {
    const store = await seeded();
    const done = await store.eraseData(target(owner("u-1"), ["run-1"]));
    expect(done).toStrictEqual({
      erased: { files: 2 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(await has(store, "acme", "f-1")).toBe(false);
    expect(await has(store, "acme", "f-2")).toBe(false);
    expect(await has(store, "acme", "f-3")).toBe(true);
    expect(await has(store, "globex", "f-4")).toBe(true);
  });

  it("a tenant's erasure removes every file of the tenant, and only its", async () => {
    const store = await seeded();
    const done = await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []));
    expect(done.erased).toStrictEqual({ files: 3 });
    expect(await has(store, "acme", "f-3")).toBe(false);
    expect(await has(store, "globex", "f-4")).toBe(true);
  });

  it("an erasure of nothing is zero", async () => {
    const store = await seeded();
    expect((await store.eraseData(target(owner("nobody"), []))).erased).toStrictEqual({ files: 0 });
    expect(await has(store, "acme", "f-1")).toBe(true);
  });
});

describe("the local-disk file store erases what says that an owner ended", () => {
  /** Two owners of a tenant and one of another ended; only `run-1` kept a file. */
  async function ended() {
    const { store } = localDisk();
    await store.save(fileOf("acme", "run-1", "f-1"));
    for (const [tenantId, ownerId] of [
      ["acme", "run-1"],
      ["acme", "run-2"],
      ["globex", "run-2"],
    ] as const)
      await store.markOwnerCompleted({
        tenantId,
        ownerId,
        workflow: "w",
        completedAt: new Date(0),
      });
    const marks = join(store.folder, "completed-owners");
    return { store, marks, left: () => readdirSync(marks).length };
  }
  const target = (scope: ErasureScope, roots: readonly string[]) => ({
    scope,
    keys: () => Promise.resolve({ roots, threads: [] }),
  });

  it("an owner that kept no file is forgotten as one that did; the others stay; a second erasure finds nothing", async () => {
    const { store, left } = await ended();

    await store.eraseData(target(owner("u-2"), ["run-2"]));
    const afterOne = left();
    const erased = await store.eraseData(target(owner("u-1"), ["run-1", "run-2"]));
    const again = await store.eraseData(target(owner("u-1"), ["run-1", "run-2"]));

    expect([afterOne, left()]).toEqual([2, 1]);
    expect([erased.erased, again.erased]).toEqual([{ files: 1 }, { files: 0 }]);
  });

  it("a tenant's erasure forgets all of its owners, one whose record cannot be read too, and no other tenant's", async () => {
    const { store, marks, left } = await ended();
    const acme = createHash("sha256").update("acme").digest("hex");
    const name = readdirSync(marks).find((each) => each.startsWith(`${acme}.`)) ?? "";
    // what a write that died left beside a record, and records cut short
    writeFileSync(join(marks, `${name}.0.tmp`), "{");
    for (const each of readdirSync(marks)) writeFileSync(join(marks, each), "{");

    await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []));
    const afterAcme = left();
    await store.eraseData(target({ kind: ErasureKind.Tenant, tenantId: "globex" }, []));

    expect([afterAcme, left()]).toEqual([1, 0]);
  });
});
