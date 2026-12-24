// #1400 — what the tests of the S3 file store's sweeps share: four owners whose files are up, each way a sweep finds them,
// and a bucket that refuses to read some objects.
import { segmentOf } from "../../../src/infrastructure/s3/s3-file-layout.js";
import type { S3FileRepository } from "../../../src/infrastructure/s3/s3-file.repository.js";
import { fileOf, ms, ofText } from "../../../src/testing/contracts/file-contract-support.js";
import type { Milliseconds } from "../../../src/units/index.js";
import { PlainBucket } from "./s3-bucket.js";
import { at, forever, PREFIX, storeOn, urlOf } from "./s3-world.js";

export const OWNERS = ["a", "b", "c", "d"];
export const keyOf = (ownerId: string): string =>
  `files/${segmentOf("acme")}/${segmentOf(`${ownerId}.0`)}`;

/** Four owners that completed one after the other, each with a file; the ones of `spoiltOwners` are spoilt. */
export async function spoilt(
  ttl?: number,
  spoiltOwners: readonly string[] = ["a", "c"],
): Promise<{ bucket: PlainBucket; store: S3FileRepository }> {
  const bucket = new PlainBucket();
  const store = storeOn(bucket.fetcher);
  for (const [n, ownerId] of OWNERS.entries()) {
    const owner = { tenantId: "acme", ownerId };
    await store.save(
      fileOf({
        ...owner,
        fileId: `${ownerId}.0`,
        ...ofText(`FILE ${ownerId}`),
        ...(ttl === undefined ? {} : { ttl: ms(ttl) }),
      }),
    );
    await store.markOwnerCompleted({ ...owner, workflow: "wf", completedAt: at(n) });
  }
  for (const ownerId of spoiltOwners)
    bucket.objects.set(`${PREFIX}${keyOf(ownerId)}`, { body: Buffer.from("spoilt"), landedAt: 0 });
  return { bucket, store };
}

const pausesOf = (maxRetryPause: Milliseconds | undefined) =>
  maxRetryPause === undefined ? {} : { maxRetryPause };

type Sweep = (store: S3FileRepository, maxRetryPause?: Milliseconds) => Promise<number>;

const byWorkflow: Sweep = (store, maxRetryPause) =>
  store.deleteExpired({
    now: at(60),
    cutoffsByWorkflow: new Map([["wf", at(30)]]),
    ...pausesOf(maxRetryPause),
  });

const byOwnTtl: Sweep = (store, maxRetryPause) =>
  store.deleteExpired({ ...forever(at(60)), ...pausesOf(maxRetryPause) });

const ofOrphans: Sweep = (store, maxRetryPause) =>
  store.deleteOrphans({
    createdBefore: at(60),
    isLive: () => Promise.resolve(false),
    ...pausesOf(maxRetryPause),
  });

/** Each way a sweep finds the four owners: its name, the ttl their files carry, the sweep. */
export const SWEEPS: readonly (readonly [string, number | undefined, Sweep])[] = [
  ["a workflow's ttl", undefined, byWorkflow],
  ["the files' own ttl", 1_000, byOwnTtl],
  ["the orphans", undefined, ofOrphans],
];

/** The orphans have no completion: what names one goes. */
export function withoutCompletions(what: string, bucket: PlainBucket): void {
  if (what !== "the orphans") return;
  for (const key of bucket.keys())
    if (/\/(?:completed|completion)\//.test(key)) bucket.objects.delete(key);
}

/** The bucket, which answers 403 to a read of every object `isRefused` names, by its key below the prefix. */
export const refusing =
  (bucket: PlainBucket, isRefused: (key: string) => boolean): typeof fetch =>
  (input, init) => {
    const { pathname, searchParams } = urlOf(input);
    const key = decodeURIComponent(pathname).slice(`/files/${PREFIX}`.length);
    const isRead = (init?.method ?? "GET") === "GET" && !searchParams.has("list-type");
    return isRead && isRefused(key)
      ? Promise.resolve(
          new Response("<Error><Code>InvalidObjectState</Code></Error>", { status: 403 }),
        )
      : bucket.fetcher(input, init);
  };
