/**
 * Review 0.1.4 (pii-storage I-6): durable stores beside the built-in in-memory root queue (a database driver that does
 * not provide `RootExecutionQueueRepository`) is warned about at assembly — `app.enqueue` would answer 202 for roots
 * only this process holds. The execution stream is the same when `retention.executionStream` records streams.
 */
import { describe, expect, it } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { applicationOf } from "../../src/application/assemble.js";
import { assemblyWarningsOf } from "../../src/application/start-log.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { SqliteCostLedgerRepository } from "../../src/infrastructure/sqlite/sqlite-cost-ledger.repository.js";
import { SqlitePausedExecutionRepository } from "../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SqliteExecutionStreamRepository } from "../../src/infrastructure/sqlite/sqlite-execution-stream.repository.js";
import { LoggedApplication } from "./fixtures/logged.application.js";

const warningsOf = (
  assembled: Awaited<ReturnType<typeof applicationOf>>,
  more: readonly Class[] = [],
  retention = false,
) =>
  assemblyWarningsOf({
    ...assembled,
    providers: [...assembled.providers, ...more],
    executionStreamRetention: retention ? ({ ttl: 1 } as never) : undefined,
  }).filter(({ code }) => code.includes("in-memory-root") || code.includes("in-memory-execution"));

const codesOf = (
  assembled: Awaited<ReturnType<typeof applicationOf>>,
  more: readonly Class[] = [],
  retention = false,
): string[] => warningsOf(assembled, more, retention).map((warning) => warning.code);

describe("an in-memory root queue and stream under durable stores", () => {
  it("warns when another store is durable and the root queue is the default", async () => {
    const assembled = await applicationOf(LoggedApplication);

    const found = warningsOf(assembled, [SqlitePausedExecutionRepository]);
    expect(found.map((w) => w.code)).toEqual(["application.in-memory-root-queue"]);
    expect(found[0]?.message).toContain("RootExecutionQueueRepository");
    expect(found[0]?.message).toContain("in-memory root queue");
  });

  it("is silent when every store is the in-memory default (a dev application)", async () => {
    expect(codesOf(await applicationOf(LoggedApplication))).toEqual([]);
  });

  it("is silent once a root queue is listed", async () => {
    const assembled = await applicationOf(LoggedApplication);

    expect(
      codesOf(assembled, [SqlitePausedExecutionRepository, SqliteRootExecutionQueueRepository]),
    ).toEqual([]);
  });

  it("warns of the stream only when streams are recorded", async () => {
    const assembled = await applicationOf(LoggedApplication);
    const durable = [SqlitePausedExecutionRepository, SqliteRootExecutionQueueRepository];

    const found = warningsOf(assembled, durable, true);
    expect(found.map((w) => w.code)).toEqual(["application.in-memory-execution-stream"]);
    expect(found[0]?.message).toContain("ExecutionStreamRepository");
    expect(found[0]?.message).toContain("in-memory execution stream");
    expect(codesOf(assembled, [...durable, SqliteExecutionStreamRepository], true)).toEqual([]);
  });

  it.each([
    InMemoryCostLedgerRepository,
    InMemoryPausedExecutionRepository,
    InMemoryExecutionRecordRepository,
    InMemoryExecutionLeaseRepository,
  ])("is silent when the only listed store is a built-in in-memory one: %o", async (store) => {
    expect(codesOf(await applicationOf(LoggedApplication), [store], true)).toEqual([]);
  });

  it("is silent when only the ledger is durable: every execution is in memory, its root is no exception", async () => {
    expect(
      codesOf(await applicationOf(LoggedApplication), [SqliteCostLedgerRepository], true),
    ).toEqual([]);
  });

  it("warns when the in-memory root queue and stream are listed by name beside a durable store", async () => {
    const listed = [
      SqlitePausedExecutionRepository,
      InMemoryRootExecutionQueueRepository,
      InMemoryExecutionStreamRepository,
    ];

    expect(codesOf(await applicationOf(LoggedApplication), listed, true)).toEqual([
      "application.in-memory-root-queue",
      "application.in-memory-execution-stream",
    ]);
  });
});
