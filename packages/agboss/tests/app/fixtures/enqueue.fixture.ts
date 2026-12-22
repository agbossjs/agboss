import { DatabaseStorage } from "../../../src/storage/index.js";
import { SqliteDriver, secret, Injectable } from "../../../src/index.js";
import { defineStorageDriver, StorageRole } from "../../../src/stores/index.js";
import { IN_MEMORY_DATABASE } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";
import type { FileOwner, NewFile } from "../../../src/infrastructure/file.repository.js";
import { hours } from "../../../src/units/index.js";
import { readerApplication, type ReaderApp } from "../../files/reader.factory.js";

/**
 * #1614: an application that takes roots into the queue (`app.enqueue`): a start with a file bundle, a file store the test reads
 * back, and — per variant — the stores it runs on and the secrets that seal the queued payload and key the business keys.
 */

/** The variables the sealed variants read: set by the test, so it can open what the store holds. */
export const ENQUEUE_PII_VARIABLE = "ENQUEUE_PII_SECRET";
export const ENQUEUE_IDEMPOTENCY_VARIABLE = "ENQUEUE_IDEMPOTENCY_SECRET";

/** The file store of the applications, the last one built kept for the test to read. */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class EnqueueFiles extends InMemoryFileRepository {
  /** The owners (executions) a file was saved for, in order, and the owners whose files were deleted. */
  static saved: string[] = [];
  static deleted: string[] = [];

  static reset(): void {
    EnqueueFiles.saved = [];
    EnqueueFiles.deleted = [];
  }

  override save(file: NewFile): Promise<void> {
    EnqueueFiles.saved.push(file.ownerId);
    return super.save(file);
  }

  override deleteByOwner(owner: FileOwner): Promise<void> {
    EnqueueFiles.deleted.push(owner.ownerId);
    return super.deleteByOwner(owner);
  }
}

/** In-memory stores with both secrets named. */
@DatabaseStorage({
  driver: defineStorageDriver({
    role: StorageRole.Database,
    backend: "in-memory",
    describes: "in memory",
    settings: { kind: "in-memory" },
    providers: [],
  }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  piiSecret: secret(ENQUEUE_PII_VARIABLE),
  idempotencySecret: secret(ENQUEUE_IDEMPOTENCY_VARIABLE),
})
export class SealedMemoryStorage {}

/** SQLite stores (in memory, one connection) with both secrets named. */
@DatabaseStorage({
  driver: SqliteDriver({ path: ":memory:" }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  piiSecret: secret(ENQUEUE_PII_VARIABLE),
  idempotencySecret: secret(ENQUEUE_IDEMPOTENCY_VARIABLE),
})
export class SealedSqliteStorage {}

/** The enqueue application of a variant: no `storage` is the built-in in-memory stores, nothing sealed. */
export const enqueueApplication = (storage?: ReaderApp["Application"]): ReaderApp =>
  readerApplication({
    providers: [EnqueueFiles],
    ...(storage === undefined ? {} : { storage }),
  });
