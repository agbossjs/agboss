/**
 * #1471 — the writes an erased tree refuses by name, on the stores of one application, in memory and on SQLite: after the
 * mark each rejects with `ExecutionError.Erased`; for a tree that is not erased each is kept, beside an erased one too. The
 * erasure contract runs the same writers, and their races, on every store that reads its raw rows.
 */
import { describe, expect } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { A2ATaskRepository } from "../../src/infrastructure/a2a-task.repository.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import {
  CanaryLedger,
  type ErasureStores,
  type Subject,
} from "../../src/testing/contracts/erasure-data.js";
import { REFUSED_RECORD_WRITERS } from "../../src/testing/contracts/erasure-late-records.js";
import { REFUSED_RUN_WRITERS } from "../../src/testing/contracts/erasure-late-runs.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { CheckoutApplication } from "../app/fixtures/run-context.workflow.js";
import { SqliteCheckoutApplication } from "./sqlite/fixtures/checkout.application.js";
import { sqliteFilePerTest } from "./sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

const subjectOf = (name: string): Subject => ({
  tenantId: "acme",
  ownerId: "ann",
  rootExecutionId: `root-${name}`,
  threadId: `thread-${name}`,
});

const storesOf = (app: TestApp): ErasureStores => ({
  leases: app.resolve(ExecutionLeaseRepository),
  records: app.resolve(ExecutionRecordRepository),
  pausedExecutions: app.resolve(PausedExecutionRepository),
  a2aTasks: app.resolve(A2ATaskRepository),
});

const applications = [
  ["in memory", testWith(CheckoutApplication)],
  ["on SQLite", testWith(SqliteCheckoutApplication, { storage: "listed" })],
] as const;

describe.each(applications)("#1471: the late writes of an erased tree (%s)", (_name, test) => {
  for (const writer of [...REFUSED_RECORD_WRITERS, ...REFUSED_RUN_WRITERS])
    test(`${writer.name}: refused once the tree is erased, kept for another`, async ({ app }) => {
      await app.ready();
      const stores = storesOf(app);
      const ledger = new CanaryLedger("late~");
      const [erased, live] = [subjectOf("erased"), subjectOf("live")];
      const refused = await writer.writeOf({ stores, subject: erased, ledger });
      const kept = await writer.writeOf({ stores, subject: live, ledger });

      await stores.leases.markErased(erased);

      await expect(refused()).rejects.toBeInstanceOf(ExecutionError.Erased);
      await expect(refused()).rejects.toBeInstanceOf(ExecutionError.Erased);
      await expect(kept()).resolves.not.toThrow();
    });

  test("a refused record, summary, paused run and message are nowhere to be read", async ({
    app,
  }) => {
    await app.ready();
    const stores = storesOf(app);
    const ledger = new CanaryLedger("late~");
    const subject = subjectOf("erased");
    const { tenantId, threadId, rootExecutionId, ownerId } = subject;
    for (const writer of [...REFUSED_RECORD_WRITERS, ...REFUSED_RUN_WRITERS]) {
      const write = await writer.writeOf({ stores, subject, ledger });
      await stores.leases.markErased(subject);
      await expect(write()).rejects.toBeInstanceOf(ExecutionError.Erased);
    }

    const { records, pausedExecutions, a2aTasks } = stores;
    expect(await records?.findByTenantIdAndRunId(tenantId, rootExecutionId)).toBeUndefined();
    expect(await records?.summaryCount(tenantId, threadId, "desk-memory")).toBe(0);
    expect(await pausedExecutions?.findByTenantIdAndThreadId(tenantId, threadId)).toBeUndefined();
    const messageId = ledger.of(subject, "a2aTasks.lateMessage");
    expect(await a2aTasks?.findByMessage({ tenantId, ownerId, messageId })).toBeUndefined();
  });
});
