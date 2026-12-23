/**
 * Review 0.1.4 (pii-storage I-6): durable stores beside the built-in in-memory root queue (a database driver that does
 * not provide `RootExecutionQueueRepository`) is warned about at assembly — `app.enqueue` would answer 202 for roots
 * only this process holds. The execution stream is the same when `retention.executionStream` records streams.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { assemblyWarningsOf } from "../../src/application/start-log.js";
import { SqlitePausedExecutionRepository } from "../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SqliteExecutionStreamRepository } from "../../src/infrastructure/sqlite/sqlite-execution-stream.repository.js";
import { LoggedApplication } from "./fixtures/logged.application.js";

const codesOf = (
  assembled: Awaited<ReturnType<typeof applicationOf>>,
  more: readonly (typeof SqlitePausedExecutionRepository)[] = [],
  retention = false,
): string[] =>
  assemblyWarningsOf({
    ...assembled,
    providers: [...assembled.providers, ...more],
    executionStreamRetention: retention ? ({ ttl: 1 } as never) : undefined,
  })
    .map((warning) => warning.code)
    .filter((code) => code.includes("in-memory-root") || code.includes("in-memory-execution"));

describe("an in-memory root queue and stream under durable stores", () => {
  it("warns when another store is durable and the root queue is the default", async () => {
    const assembled = await applicationOf(LoggedApplication);

    expect(codesOf(assembled, [SqlitePausedExecutionRepository])).toEqual([
      "application.in-memory-root-queue",
    ]);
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

    expect(codesOf(assembled, durable, true)).toEqual(["application.in-memory-execution-stream"]);
    expect(codesOf(assembled, [...durable, SqliteExecutionStreamRepository], true)).toEqual([]);
  });
});
