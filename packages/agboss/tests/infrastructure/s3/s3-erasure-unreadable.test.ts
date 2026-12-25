/**
 * #1400: one object in the bucket that is no file of the framework's (a console's folder, a copy made by hand, an empty
 * upload) must not keep the erased's other files: an erasure goes on past it, and fails at its end with every key it
 * could not read. And the object an erasure asks the bucket with is its own, removed even when an erasure died over it.
 */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import type { ErasureTarget } from "../../../src/infrastructure/execution-erasure.js";
import { segmentOf } from "../../../src/infrastructure/s3/s3-file-layout.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { fileOf, NINE, ofText } from "../../../src/testing/contracts/file-contract-support.js";
import { hours } from "../../../src/units/index.js";
import { PlainBucket, Versioning } from "./s3-bucket.js";
import { OWNER, PREFIX, RUN, storeOn, TENANT, urlOf } from "./s3-world.js";

const FOLDER = `files/${segmentOf("acme")}/`;
const keyOf = (fileId: string): string => `${FOLDER}${segmentOf(fileId)}`;

const put = (bucket: PlainBucket, key: string, text: string): void => {
  bucket.objects.set(`${PREFIX}${key}`, { body: Buffer.from(text), landedAt: 0 });
};

const passport = (fileId: string) => fileOf({ ...RUN, fileId, ...ofText(`PASSPORT ${fileId}`) });

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

/** The index entries of `RUN` gone, as a save that died before them left it. */
const loseEntries = (bucket: PlainBucket): void => {
  for (const key of bucket.keys())
    if (key.startsWith(`${PREFIX}owners/`)) bucket.objects.delete(key);
};

const BAD: readonly (readonly [string, string])[] = [
  ["a first line that is no JSON", "hello\nworld"],
  ["JSON that names no owner", '{"tenantId":"acme","fileId":"a-note"}\nx'],
  ["no line at all", "hello"],
  [
    "another file's metadata",
    '{"tenantId":"acme","fileId":"else","ownerId":"o","createdAt":"2026-01-01T00:00:00.000Z"}\nx',
  ],
  ["nothing: an empty object", ""],
];

describe("#1400: an erasure past an object that cannot be read", () => {
  for (const [what, text] of BAD)
    it(`with ${what}: every file of the erased goes, indexed or not, and the failure names the object`, async () => {
      const bucket = new PlainBucket();
      const store = storeOn(bucket.fetcher);
      // one before the bad object in the listing, one after it: neither has an entry
      await store.save(passport("Z-first"));
      await store.save(passport("zz-last"));
      loseEntries(bucket);
      await store.save(passport("run-1.0"));
      put(bucket, keyOf("a-note"), text);

      const failure = await failureOf(store.eraseData(OWNER));

      expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
      expect(String(failure)).toContain(`key ${keyOf("a-note")}`);
      expect(bucket.holding("PASSPORT")).toBe(0);
      // looked at and removed by the operator, the erasure ends
      bucket.objects.delete(`${PREFIX}${keyOf("a-note")}`);
      await expect(store.eraseData(OWNER)).resolves.toMatchObject({ erased: { files: 0 } });
      expect(bucket.keys()).toEqual([]);
    });

  it("names every one of them, once each", async () => {
    const bucket = new PlainBucket({ pageSize: 1 });
    const store = storeOn(bucket.fetcher);
    const bad = ["a-note", "b-note", "c-note"];
    for (const id of bad) put(bucket, keyOf(id), "hello");

    const failure = await failureOf(store.eraseData(OWNER));

    for (const id of bad) expect(String(failure).split(`key ${keyOf(id)}`)).toHaveLength(2);
  });

  it.each([
    [100, ""],
    [103, " and 3 more"],
  ])("of %d it names a hundred, and says how many more there are", async (count, rest) => {
    const bucket = new PlainBucket();
    for (let n = 0; n < count; n += 1) put(bucket, keyOf(`note-${String(n)}`), "hello");

    const failure = await failureOf(storeOn(bucket.fetcher).eraseData(OWNER));

    expect(String(failure).split("key files/")).toHaveLength(101);
    expect(String(failure).includes(" more")).toBe(rest !== "");
    expect(String(failure)).toContain(rest);
  });

  it("an indexed file that cannot be read keeps its entry and its owner's completion; the other roots' files go", async () => {
    const bucket = new PlainBucket();
    const store = storeOn(bucket.fetcher);
    for (const id of ["run-1.0", "run-1.1"]) await store.save(passport(id));
    await store.save(
      fileOf({ ...RUN, ownerId: "run-2", fileId: "run-2.0", ...ofText("PASSPORT") }),
    );
    await store.markOwnerCompleted({ ...RUN, workflow: "wf", completedAt: NINE });
    put(bucket, keyOf("run-1.0"), "spoilt");
    const both: ErasureTarget = {
      scope: OWNER.scope,
      keys: () => Promise.resolve({ roots: ["run-1", "run-2"], threads: [] }),
    };

    const failure = await failureOf(store.eraseData(both));

    expect(String(failure)).toContain(`key ${keyOf("run-1.0")}`);
    expect(bucket.holding("PASSPORT")).toBe(0);
    const keys = bucket.keys().map((key) => key.slice(PREFIX.length));
    const folders = keys.map((key) => key.split("/")[0]);
    expect(folders.filter((folder) => folder !== "expires")).toEqual([
      "completed",
      "completion",
      "files",
      "owners",
    ]);
    expect(
      keys.filter((key) => key.startsWith("expires/")).every((key) => key.endsWith("/-")),
    ).toBe(true);
    bucket.objects.delete(`${PREFIX}${keyOf("run-1.0")}`);
    await store.eraseData(both);
    expect(bucket.keys()).toEqual([]);
  });

  it("a completion mark that cannot be read is named, and the owner's files go", async () => {
    const bucket = new PlainBucket();
    const store = storeOn(bucket.fetcher);
    await store.save(passport("run-1.0"));
    const mark = `completion/${segmentOf("acme")}/${segmentOf("run-1")}`;
    put(bucket, mark, "spoilt");

    const failure = await failureOf(store.eraseData(OWNER));

    expect(String(failure)).toContain(`key ${mark}`);
    expect(bucket.keys()).toEqual([`${PREFIX}${mark}`]);
  });

  it("a sweep that meets one still fails, and leaves what finds the owner again", async () => {
    const bucket = new PlainBucket();
    const store = storeOn(bucket.fetcher);
    await store.save(passport("run-1.0"));
    put(bucket, keyOf("run-1.0"), "spoilt");

    await expect(store.deleteByOwner(RUN)).rejects.toBeInstanceOf(StoreError.UnreadableRecord);

    expect(bucket.keys().some((key) => key.startsWith(`${PREFIX}owners/`))).toBe(true);
  });

  it("the folder of a tenant that a console made is no file: it fails nothing", async () => {
    const bucket = new PlainBucket();
    const store = storeOn(bucket.fetcher);
    put(bucket, FOLDER, "");
    await store.save(passport("run-1.0"));

    await expect(store.eraseData(OWNER)).resolves.toMatchObject({ erased: { files: 1 } });
  });
});

describe("#1400: the object an erasure asks the bucket with", () => {
  const isProbe = (key: string): boolean => key.includes("agboss-delete-probe");

  it("is each erasure's own: of two at once neither takes the other's, and both are told of the versions", async () => {
    const bucket = new PlainBucket({ versioning: Versioning.SaidOnHidden });
    const other = storeOn(bucket.fetcher);
    let isRaced = false;
    const racing: typeof fetch = async (input, init) => {
      if (init?.method === "DELETE" && isProbe(urlOf(input).pathname) && !isRaced) {
        isRaced = true;
        expect(await failureOf(other.eraseData(TENANT))).toBeInstanceOf(StoreError.ObjectStorage);
      }
      return bucket.fetcher(input, init);
    };

    const failure = await failureOf(storeOn(racing).eraseData(OWNER));

    expect(isRaced).toBe(true);
    expect(failure).toBeInstanceOf(StoreError.ObjectStorage);
  });

  it("left by an erasure that died is removed by one a day later, not by one beside it", async () => {
    const bucket = new PlainBucket();
    const clock = new VirtualClock(NINE);
    const dying: typeof fetch = (input, init) =>
      init?.method === "DELETE"
        ? Promise.reject(new Error("the process was killed"))
        : bucket.fetcher(input, init);
    await failureOf(storeOn(dying, {}, clock).eraseData(OWNER));
    const left = bucket.keys();
    expect(left.map(isProbe)).toEqual([true]);
    const store = storeOn(bucket.fetcher, {}, clock);

    await clock.advance(hours(1));
    await store.eraseData(OWNER);
    expect(bucket.keys()).toEqual(left);

    await clock.advance(hours(24));
    await store.eraseData(OWNER);
    expect(bucket.keys()).toEqual([]);
  });
});
