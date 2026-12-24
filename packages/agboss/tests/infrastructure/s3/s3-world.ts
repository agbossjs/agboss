// #1400 — what the S3 file store's failure tests share: a store on a bucket (or on a fetch in front of it), the
// erasure scopes of one tenant, and the faults an uploader, a proxy or a bucket of another configuration makes.
import {
  ErasureKind,
  type ErasureScope,
  type ErasureTarget,
} from "../../../src/infrastructure/execution-erasure.js";
import type { FileSweep } from "../../../src/infrastructure/file.repository.js";
import { S3FileRepository } from "../../../src/infrastructure/s3/s3-file.repository.js";
import type { ResolvedSettings } from "../../../src/storage/settings.js";
import type { Clock } from "../../../src/infrastructure/clock.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { NINE } from "../../../src/testing/contracts/file-contract-support.js";
import { FakeS3, S3_BUCKET, S3_ENDPOINT, S3_KEYS, S3_REGION } from "./fake-s3.js";

export const PREFIX = "agboss-a2a-files/";

/** The store on `fetcher`, its settings the test bucket's and `more`. */
export const storeOn = (
  fetcher: typeof fetch,
  more: Readonly<Record<string, unknown>> = {},
  clock: Clock = new VirtualClock(NINE),
): S3FileRepository => {
  const settings: ResolvedSettings = {
    kind: "s3",
    bucket: S3_BUCKET,
    region: S3_REGION,
    endpoint: S3_ENDPOINT,
    awsAuth: "credentials",
    ...S3_KEYS,
    ...more,
  };
  return new S3FileRepository(clock, settings, fetcher, {});
};

export const urlOf = (input: Parameters<typeof fetch>[0]): URL =>
  new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

/** One owner of the tenant `acme`: what most cases save under. */
export const RUN = { tenantId: "acme", ownerId: "run-1" } as const;

const target = (scope: ErasureScope, roots: readonly string[]): ErasureTarget => ({
  scope,
  keys: () => Promise.resolve({ roots, threads: [] }),
});

export const TENANT = target({ kind: ErasureKind.Tenant, tenantId: "acme" }, []);
export const OWNER = target({ kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" }, [
  "run-1",
]);

/** Both ways an erasure reaches the files of `RUN`. */
export const SCOPES = [
  ["an owner's", OWNER],
  ["a tenant's", TENANT],
] as const;

export const at = (minutes: number): Date => new Date(NINE.getTime() + minutes * 60_000);

/** A sweep under `Ttl.Forever`: only the files with a ttl of their own. */
export const forever = (now: Date): FileSweep => ({
  now,
  cutoffsByWorkflow: new Map<string, Date>(),
});

/** The bucket's keys below the prefix, sorted. */
export const keysOf = (bucket: FakeS3): string[] =>
  [...bucket.objects.keys()].map((key) => key.slice(PREFIX.length)).sort();

/** The folders the bucket's keys are in (`files`, `owners`, …), sorted, one per key. */
export const foldersOf = (bucket: FakeS3): string[] =>
  keysOf(bucket).map((key) => key.split("/")[0] ?? "");

/** The bucket behind a fetch whose requests that `isCut` names never reach it: the process died there. */
export const cutAt =
  (bucket: FakeS3, isCut: (method: string, url: URL) => boolean): typeof fetch =>
  (input, init) =>
    isCut(init?.method ?? "GET", urlOf(input))
      ? Promise.reject(new Error("the process was killed"))
      : bucket.fetcher(input, init);

/** Whether a request is the `n`-th of `method`. */
export const nth = (method: string, n: number): ((asked: string) => boolean) => {
  let seen = 0;
  return (asked) => {
    if (asked === method) seen += 1;
    return asked === method && seen === n;
  };
};

/** The bucket with S3 Versioning on: a DELETE keeps the bytes as an old version and says so. */
export function versionedBucket(
  bucket: FakeS3,
  marker = "true",
): {
  readonly fetcher: typeof fetch;
  /** The bytes a delete left in the bucket. */
  readonly versions: readonly string[];
} {
  const versions: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const kept = bucket.objects.get(
      decodeURIComponent(urlOf(input).pathname.slice(`/${S3_BUCKET}/`.length)),
    );
    const answer = await bucket.fetcher(input, init);
    if (init?.method !== "DELETE") return answer;
    if (kept !== undefined) versions.push(new TextDecoder().decode(kept.body));
    return new Response(null, { status: 204, headers: { "x-amz-delete-marker": marker } });
  };
  return { fetcher, versions };
}

/** A door that one side waits at until the other opens it. */
export function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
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
