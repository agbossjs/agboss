import { usd } from "../../../../src/units/index.js";
/**
 * #1366: the SQLite execution-record repository answers every read method with the Turn store's rows
 * (cost, status, version, summaries), pings its connection, and is marked a SQLite
 * implementation (a test never reuses it across apps).
 */
import { describe, expect, it } from "vitest";
import { randomIdGenerator } from "../../../../src/infrastructure/clock.js";
import { isSqliteImplementation } from "../../../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionRecordRepository } from "../../../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { VirtualClock } from "../../../../src/testing/clock.js";
import {
  applicationOn,
  connectionTo,
  temporarySqlitePath,
} from "../../../infrastructure/contracts/store-kinds.js";

function repo() {
  const path = temporarySqlitePath();
  return new SqliteExecutionRecordRepository(
    connectionTo(path),
    new VirtualClock(),
    applicationOn(path),
    randomIdGenerator,
  );
}

const turnOf = (threadId: string, over: Record<string, unknown> = {}) => ({
  runId: null,
  threadId,
  tenantId: "t",
  workflow: "wf",
  task: "do",
  replyWith: "r",
  status: "answered" as const,
  stopReason: "done",
  route: [],
  steps: [],
  costUsd: usd(0.25),
  promptVersion: "v1",
  modelVersion: "m",
  replayOf: null,
  configVersion: null,
  configHash: null,
  ...over,
});

describe("#1366: SqliteExecutionRecordRepository", () => {
  it("is a SQLite implementation and pings", async () => {
    const r = repo();
    expect(isSqliteImplementation(r)).toBe(true);
    await expect(r.ping()).resolves.toBeUndefined();
  });

  it("reads history and summaries from the Turn store", async () => {
    const r = repo();
    const thread = await r.createThread({ workflow: "wf", tenantId: "t" });
    const a = await r.append(turnOf(thread, { costUsd: usd(0.25) }));
    const b = await r.append(turnOf(thread, { costUsd: usd(0.5), promptVersion: "v2" }));
    const c = await r.append(turnOf(thread, { costUsd: usd(1), promptVersion: "v1" }));

    expect((await r.uncovered("t", thread, "k")).map((t) => t.id)).toEqual([a.id, b.id, c.id]);
    expect((await r.before("t", thread, c.id, 10)).map((t) => t.id)).toEqual([a.id, b.id]);
    expect(await r.turnNumber("t", thread, c.id)).toBe(3);
    expect(await r.summaryCount("t", thread, "k")).toBe(0);
    await r.addSummary({
      tenantId: "t",
      threadId: thread,
      workflow: "wf",
      memory: "k",
      fromTurnId: a.id,
      toTurnId: b.id,
      turns: 2,
      text: "s",
      costUsd: usd(0.1),
    });
    expect(await r.summaryCount("t", thread, "k")).toBe(1);
    expect((await r.uncovered("t", thread, "k")).map((t) => t.id)).toEqual([c.id]);

    expect(
      (
        await r.builds.registerBuild({
          application: "app",
          buildId: "b",
          snapshotHash: "h1",
          snapshotFormatVersion: 2,
          payload: "{}",
          workflowConfigs: { wf: { version: "1", configHash: "h1" } },
        })
      ).drift,
    ).toEqual([]);
  });
});
