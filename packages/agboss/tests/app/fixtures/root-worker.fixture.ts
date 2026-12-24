import type { Class } from "../../../src/components/injection.js";
import { Application } from "../../../src/application/application.js";
import { SqliteDriver, secret } from "../../../src/index.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { defineStorageDriver, StorageRole } from "../../../src/stores/index.js";
import type { PayloadCompressor } from "../../../src/storage/compression.js";
import { hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { Ttl, days } from "../../../src/units/index.js";
import { Workflow, WorkflowStart } from "../../../src/index.js";
import { onStart } from "../../helpers/flow.js";
import { Window1Memory } from "../../helpers/window-memory.js";
import { Done, JobSearch, RunIds, SearchInDto, Searcher } from "./run-input.workflow.js";

/**
 * The job search application on SQLite — a new one per call, with a temporary file of its own that every instance of the test
 * shares: no row, id or lease of an earlier test is in it.
 */
export function jobSearchSqliteApplication(): Class {
  @DatabaseStorage({
    driver: SqliteDriver.inMemory(),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
  })
  class RootWorkerSqliteStorage {}

  @Application({
    name: "job-search-sqlite-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [JobSearch],
    observers: [RunIds],
    budgets: TEST_BUDGETS,
    storage: RootWorkerSqliteStorage,
  })
  class JobSearchSqliteApplication {}
  return JobSearchSqliteApplication;
}

/** The variable the sealed job search application reads its `piiSecret` from: set by the test. */
export const SEALED_ROOT_PII_VARIABLE = "ROOT_WORKER_PII_SECRET";
export const SEALED_ROOT_IDEMPOTENCY_VARIABLE = "ROOT_WORKER_IDEMPOTENCY_SECRET";

/** The job search application with `piiSecret` named (its queued payloads are sealed), on SQLite or on the in-memory stores. */
export function sealedJobSearchApplication(
  on: "sqlite" | "memory",
  workflows: readonly Class[] = [JobSearch],
  budgets: readonly Class[] = TEST_BUDGETS,
): Class {
  @DatabaseStorage({
    driver:
      on === "sqlite"
        ? SqliteDriver.inMemory()
        : defineStorageDriver({
            role: StorageRole.Database,
            backend: "in-memory",
            describes: "in memory",
            settings: { kind: "in-memory" },
            providers: [],
          }),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
    piiSecret: secret(SEALED_ROOT_PII_VARIABLE),
    idempotencySecret: secret(SEALED_ROOT_IDEMPOTENCY_VARIABLE),
  })
  class SealedRootStorage {}

  @Application({
    name: "job-search-sealed-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [...workflows],
    observers: [RunIds],
    budgets: [...budgets],
    storage: SealedRootStorage,
  })
  class SealedJobSearchApplication {}
  return SealedJobSearchApplication;
}

@WorkflowStart({
  name: "other-search-workflow-start",
  description: "Another search",
  input: SearchInDto,
})
export class OtherSearchStart {}

/** A second workflow of one application: its roots and threads are not the job search's. */
@Workflow({
  name: "other-search-workflow",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 3 } },
  memory: Window1Memory,
  flow: [onStart(OtherSearchStart).toAgent(Searcher).toFinish(Done)],
})
export class OtherSearch {}

/** `sealedJobSearchApplication` with a second workflow beside the job search. */
export const twoSearchesApplication = (on: "sqlite" | "memory"): Class =>
  sealedJobSearchApplication(on, [JobSearch, OtherSearch]);

/** The variables the compressing job search application reads: set by the test. */
export const COMPRESSED_ROOT_PII_VARIABLE = "ROOT_COMPRESSED_PII_SECRET";
export const COMPRESSED_ROOT_IDEMPOTENCY_VARIABLE = "ROOT_COMPRESSED_IDEMPOTENCY_SECRET";

/**
 * The job search application whose queued payloads are compressed (#1689): `compression` set, sealed with `piiSecret` or not,
 * on SQLite or the in-memory stores; `additionalDecoders` for a rotated-out codec.
 */
export function compressingJobSearchApplication(options: {
  readonly on: "sqlite" | "memory";
  readonly isSealed: boolean;
  readonly compression?: PayloadCompressor | undefined;
  readonly additionalDecoders?: readonly PayloadCompressor[] | undefined;
}): Class {
  @DatabaseStorage({
    driver:
      options.on === "sqlite"
        ? SqliteDriver.inMemory()
        : defineStorageDriver({
            role: StorageRole.Database,
            backend: "in-memory",
            describes: "in memory",
            settings: { kind: "in-memory" },
            providers: [],
          }),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
    ...(options.isSealed
      ? {
          piiSecret: secret(COMPRESSED_ROOT_PII_VARIABLE),
          idempotencySecret: secret(COMPRESSED_ROOT_IDEMPOTENCY_VARIABLE),
        }
      : {}),
    compression: options.compression,
    additionalDecoders: options.additionalDecoders,
  })
  class CompressedRootStorage {}

  @Application({
    name: "job-search-compressed-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [JobSearch],
    observers: [RunIds],
    budgets: TEST_BUDGETS,
    storage: CompressedRootStorage,
  })
  class CompressedJobSearchApplication {}
  return CompressedJobSearchApplication;
}
