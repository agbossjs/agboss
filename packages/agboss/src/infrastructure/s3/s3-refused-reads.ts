import { randomUUID } from "node:crypto";
import { StoreError } from "../../core/error-families/store-errors.js";
import type { Clock } from "../clock.js";
import { isS3RequestError } from "./s3-answers.js";
import { deleteProbeKeyOf } from "./s3-file-layout.js";
import { S3OwnerPurge } from "./s3-owner-purge.js";
import { S3FileRecords, type ReadAgain } from "./s3-records.js";

const isRefusedRead = (failure: unknown): boolean =>
  isS3RequestError(failure) && failure.operation === "GET" && failure.status === 403;

/**
 * Tells a bucket that refuses to read one object (archived, under a KMS key or a policy of its own) from one that
 * refuses everything (keys that ended, a role taken away): both answer 403 (#1400). An object of the store's own is read
 * at each refusal, written at the first one. It is not read, for whatever reason: the refusal stays what it is, and ends
 * the work. It is: the refused object is read once more, since keys rotated in the middle (#1619) refuse one request and
 * nothing is wrong with the object; the work goes on with what that gives. Refused again, that one object cannot be read.
 */
class RefusedReads {
  #control: string | undefined;

  constructor(
    private readonly records: S3FileRecords,
    /** A key of its own, below the prefix: one it leaves behind is removed with the left probes. */
    private readonly newKey: () => string,
  ) {}

  readonly again: ReadAgain = async (failure, key, read) => {
    if (!isRefusedRead(failure) || !(await this.#isOwnRead())) throw failure;
    try {
      return await read();
    } catch (error) {
      if (!isRefusedRead(error)) throw error;
      throw new StoreError.UnreadableRecord({
        record: "a2a file",
        ids: `key ${key}`,
        fields: "(the bucket refuses to read it: HTTP 403)",
        cause: error,
      });
    }
  };

  /** Its own object removed. */
  async end(): Promise<void> {
    if (this.#control !== undefined) await this.records.client.delete(this.#control);
  }

  async #isOwnRead(): Promise<boolean> {
    const { client, prefix } = this.records;
    try {
      if (this.#control === undefined) {
        const key = `${prefix}${this.newKey()}`;
        await client.putIfAbsent(key, new Uint8Array(), {});
        this.#control = key;
      }
      return (await client.get(this.#control)) !== undefined;
    } catch {
      // the refusal that led here is what the work fails with
      return false;
    }
  }
}

/**
 * `work` with records and a purge whose reads tell an object the bucket refuses from keys that ended: an erasure or a
 * sweep, which goes on past the first and stops at the second. The object written for that goes at the end; one that
 * stays, empty, goes with the left probes of the erasures.
 */
export async function pastRefused<T>(
  records: S3FileRecords,
  clock: Clock,
  work: (records: S3FileRecords, purge: S3OwnerPurge) => Promise<T>,
): Promise<T> {
  const refused = new RefusedReads(records, () => deleteProbeKeyOf(clock.now(), randomUUID()));
  const own = new S3FileRecords(records.client, records.prefix, refused.again);
  try {
    return await work(own, new S3OwnerPurge(own));
  } finally {
    // its failure to go hides no failure of the work
    await refused.end().catch(() => undefined);
  }
}
