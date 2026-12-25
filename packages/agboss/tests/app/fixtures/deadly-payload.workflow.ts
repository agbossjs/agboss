import { Application } from "../../../src/application/application.js";
import type { PayloadCompressor } from "../../../src/storage/compression.js";
import { InMemoryCheckpointSaver } from "../../../src/infrastructure/contracts.js";
import { Injectable } from "../../../src/index.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { defineStorageDriver, StorageRole } from "../../../src/stores/index.js";
import { Compression } from "../../../src/storage/zlib-codecs.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { bytes, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  MortalExecutionLeaseRepository,
  RecoveryLog,
  StampedExecutionRecordRepository,
} from "../../infrastructure/fixtures/recovery.workflow.js";
import { deadly, parts, StepsWorkflow } from "./takeover-limit.workflow.js";

const gzip = Compression.gzip();

/** A codec that never answers while `deadly.steps` has "open", told by `deadly.starts`: what a worker that dies as it opens a payload or a checkpoint looks like to the stores. */
const deadlyCodec: PayloadCompressor = {
  codecId: "deadly",
  minBytes: bytes(1),
  compress: (plain) => gzip.compress(plain),
  decompress: async (packed) => {
    if (deadly.steps.has("open")) {
      deadly.starts.push("open");
      await new Promise<void>((resolve) => {
        deadly.letGo.push(resolve);
      });
    }
    return gzip.decompress(packed);
  },
};

@DatabaseStorage({
  driver: defineStorageDriver({
    role: StorageRole.Database,
    backend: "in-memory",
    describes: "in memory",
    settings: { kind: "in-memory" },
    providers: [MortalExecutionLeaseRepository, StampedExecutionRecordRepository],
  }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  compression: deadlyCodec,
})
class DeadlyPayloadStorage {}

@Application({
  name: "deadly-payload-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [StepsWorkflow],
  observers: [RecoveryLog],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(5) },
  storage: DeadlyPayloadStorage,
})
export class DeadlyPayloadApplication {}

/** A worker that dies as it decodes a queued child's payload, while `deadly.steps` has "open child"; every checkpoint opens. */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
class DeadlyChildSaver extends InMemoryCheckpointSaver {
  constructor(database: InMemoryDatabase) {
    super(database);
    const plain = this.serde;
    this.serde = {
      dumpsTyped: (value: unknown) => plain.dumpsTyped(value),
      loadsTyped: async (type: string, data: Uint8Array | string): Promise<unknown> => {
        // a key of the payload alone
        const stored = Buffer.from(data);
        const text = stored.toString();
        const isPayload = text.includes('"piiPolicies"');
        if (isPayload && deadly.steps.has("open child")) {
          deadly.starts.push("open child");
          await new Promise<void>((resolve) => {
            deadly.letGo.push(resolve);
          });
        }
        return plain.loadsTyped(type, data) as unknown;
      },
    };
  }
}

@Application({
  ...parts,
  name: "deadly-child-application",
  providers: [...parts.providers, DeadlyChildSaver],
})
export class DeadlyChildApplication {}
