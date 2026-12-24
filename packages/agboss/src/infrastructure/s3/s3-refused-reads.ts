import { StoreError } from "../../core/error-families/store-errors.js";
import type { RefusedRecord } from "../unreadable-records.js";
import { isS3RequestError } from "./s3-answers.js";
import type { S3FileRecords } from "./s3-records.js";

const isRefusedRead = (failure: unknown): boolean =>
  isS3RequestError(failure) && failure.operation === "GET" && failure.status === 403;

/**
 * Tells a bucket that refuses to read one object (archived, under a KMS key or a policy of its own) from one that
 * refuses everything (keys that ended, a role taken away): both answer 403 (#1400). An object of the erasure's own is
 * read at each refusal, written at the first one and kept until the end. It is read: the refusal is the other object's,
 * and the erasure goes on past it. It is not, for whatever reason: the erasure stops there. The other object is read once
 * more then: keys rotated in the middle of an erasure (#1619) refuse one request, and nothing is wrong with the object.
 */
export class RefusedReads {
  #control: string | undefined;

  constructor(
    private readonly records: S3FileRecords,
    /** A key of the erasure's own, below the prefix: one it leaves behind is removed with the left probes. */
    private readonly newKey: () => string,
  ) {}

  /** The record a refused read of `key` stands for; `undefined` when the failure is not of that one object. */
  readonly recordOf = async (failure: unknown, key: string): Promise<RefusedRecord> => {
    if (!isRefusedRead(failure) || !(await this.#isOwnRead())) return undefined;
    try {
      // its first byte tells: the bucket refuses the whole of an object or none of it
      await this.records.client.get(`${this.records.prefix}${key}`, 1);
      return "readable";
    } catch (error) {
      if (!isRefusedRead(error)) return undefined;
    }
    return new StoreError.UnreadableRecord({
      record: "a2a file",
      ids: `key ${key}`,
      fields: "(the bucket refuses to read it: HTTP 403)",
      cause: failure,
    });
  };

  /** Its own object removed; one an erasure stopped over goes with the left probes, a day later. */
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
      // the refusal that led here is what the erasure fails with
      return false;
    }
  }
}
