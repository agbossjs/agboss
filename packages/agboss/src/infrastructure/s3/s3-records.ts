import { StoreError } from "../../core/error-families/store-errors.js";
import type { FileOwner, FileOwnerCompletion } from "../file.repository.js";
import type { S3Client } from "./s3-client.js";
import {
  completedKeyOf,
  completionMarkKeyOf,
  completionOfBody,
  expiresKeyOf,
  expiryOfBody,
  fileKeyOf,
  isoOfKey,
  ownerOfEntryBody,
  segmentOf,
  storedMetadataOf,
  textOf,
  type IndexEntry,
  type StoredMetadata,
} from "./s3-file-layout.js";

/** How much of a file's object is read for its metadata: past it, the whole object. */
const METADATA_READ = 16 * 1024;

/** A second look after a failed read (`RefusedReads`). */
export type ReadAgain = <T>(failure: unknown, key: string, read: () => Promise<T>) => Promise<T>;

/**
 * What the objects of the bucket hold, read closed (#1400): what an answer names must be what its key names, else it is
 * `StoreError.UnreadableRecord`. A delete follows from what is read here — a proxy's page, an answer to another request
 * or a half-written record never leads to one, and never passes for "there is none".
 */
export class S3FileRecords {
  constructor(
    readonly client: S3Client,
    /** The driver's prefix: every key below is without it. */
    readonly prefix: string,
    /** Asked after a failure to read `key`: what `read` gives now, or the failure to end with; none given, the first one. */
    private readonly again?: ReadAgain,
  ) {}

  /** An object's bytes, from its key without the prefix; none when there is no object. */
  async #read(key: string, limit?: number): Promise<Uint8Array | undefined> {
    const read = () => this.client.get(`${this.prefix}${key}`, limit);
    try {
      return await read();
    } catch (error) {
      if (this.again === undefined) throw error;
      return await this.again(error, key, read);
    }
  }

  /** A file's stored metadata, from the key of its object; none when there is no object. */
  async storedAt(key: string): Promise<StoredMetadata | undefined> {
    const head = await this.#read(key, METADATA_READ);
    if (head === undefined) return undefined;
    let stored = storedMetadataOf(head, key);
    if (stored === undefined) {
      // a metadata longer than the read (a very long filename): the whole object
      const whole = await this.#read(key);
      if (whole === undefined) return undefined;
      stored = storedMetadataOf(whole, key);
    }
    return checked("a2a file metadata", key, stored, ({ tenantId, fileId }) =>
      fileKeyOf(segmentOf(tenantId), segmentOf(fileId)),
    );
  }

  /**
   * `storedAt` for a purge, which takes "none" for "gone": an object that a listing still names is unreadable, not gone.
   */
  async storedOrGone(key: string): Promise<StoredMetadata | undefined> {
    const stored = await this.storedAt(key);
    if (stored !== undefined) return stored;
    // the first key of the listing: an object's own key sorts before every longer one
    for await (const listed of this.client.keys(`${this.prefix}${key}`)) {
      if (listed !== `${this.prefix}${key}`) return undefined;
      // it may have landed between the two
      return (await this.storedAt(key)) ?? unreadable("a2a file metadata", key);
    }
    return undefined;
  }

  /** An owner's completion, from its mark; none before it completed. */
  async markOf(owner: FileOwner): Promise<FileOwnerCompletion | undefined> {
    return await this.markAt(completionMarkKeyOf(owner));
  }

  /** The completion a mark's key holds. */
  async markAt(key: string): Promise<FileOwnerCompletion | undefined> {
    const body = await this.#read(key);
    if (body === undefined) return undefined;
    return checked("file completion", key, readCompletion(key, body), completionMarkKeyOf);
  }

  /** The completion a `completed/` entry holds. */
  async completedAt(key: string): Promise<FileOwnerCompletion | undefined> {
    const body = await this.#read(key);
    if (body === undefined) return undefined;
    return checked("file completion", key, readCompletion(key, body), completedKeyOf);
  }

  /** The file an `expires/` entry holds, and the completion it ages from. */
  async expiryAt(key: string): Promise<ReturnType<typeof expiryOfBody> | undefined> {
    const body = await this.#read(key);
    if (body === undefined) return undefined;
    readCompletion(key, body);
    const at = new Date(isoOfKey(key) ?? 0);
    return checked("file expiry", key, expiryOfBody(body, key), ({ completion, fileId }) =>
      expiresKeyOf(at, completion, fileId),
    );
  }

  /** The owner of an index entry: from its key, else (a digest) from its body. */
  async ownerOf(key: string, entry: IndexEntry): Promise<FileOwner | undefined> {
    const tenantId = textOf(entry.tenant);
    const ownerId = textOf(entry.owner);
    if (tenantId !== undefined && ownerId !== undefined) return { tenantId, ownerId };
    const body = await this.#read(key);
    if (body === undefined) return undefined;
    const owner = ownerOfEntryBody(body, key);
    if (segmentOf(owner.tenantId) !== entry.tenant || segmentOf(owner.ownerId) !== entry.owner)
      return unreadable("a2a file index entry", key);
    return owner;
  }
}

/** Refuses a record by its key, never by what was answered. */
function unreadable(record: string, key: string): never {
  throw new StoreError.UnreadableRecord({ record, ids: `key ${key}`, fields: "(the text)" });
}

/** A completion's body; one whose time is no time is unreadable, no key could be made of it. */
function readCompletion(key: string, body: Uint8Array): FileOwnerCompletion {
  const completion = completionOfBody(body, key);
  return Number.isNaN(completion.completedAt.getTime())
    ? unreadable("file completion", key)
    : completion;
}

/** `value` when the key it would be kept under is the one it was read from. */
function checked<T>(
  record: string,
  key: string,
  value: T | undefined,
  keyOf: (value: T) => string,
): T {
  return value !== undefined && keyOf(value) === key ? value : unreadable(record, key);
}
