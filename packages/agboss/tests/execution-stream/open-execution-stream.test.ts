/** #1613: an application's execution streams opened for reading — its stores only, nothing run (what `agboss executions watch` reads). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openExecutionStream } from "../../src/application/execution-stream-open.js";
import { SqliteHistoryApplication } from "../infrastructure/sqlite/fixtures/history.application.js";
import { SqliteStreamApplication } from "../infrastructure/sqlite/fixtures/stream.application.js";
import { capped, delta, TREE } from "../../src/testing/contracts/execution-stream-data.js";

const DIR = mkdtempSync(join(tmpdir(), "agboss-open-stream-"));
const ENV = { AGBOSS_SQLITE_TEST_PATH: join(DIR, "app.db") };

afterAll(() => {
  rmSync(DIR, { recursive: true, force: true });
});

describe("openExecutionStream (#1613)", () => {
  it("an application that records is opened: its stream store reads what another connection wrote, with no run", async () => {
    const writer = await openExecutionStream(SqliteStreamApplication, { processEnv: ENV });
    const reader = await openExecutionStream(SqliteStreamApplication, { processEnv: ENV });
    try {
      await writer.streams.appendBatch(
        { ...TREE, tenantId: "acme" },
        [{ ...delta(TREE, "hello"), tenantId: "acme" }],
        capped(100, { isTerminal: true }),
      );

      const seen: number[] = [];
      for await (const event of reader.watchExecution(TREE.rootExecutionId, {
        tenantId: "acme",
        follow: false,
      }))
        seen.push(event.sequence);

      expect(writer.application).toBe("sqlite-stream-application");
      expect(writer.isRecorded).toBe(true);
      expect(writer.hasTenantContext).toBe(true);
      expect(seen).toEqual([1]);
    } finally {
      await writer.close();
      await reader.close();
    }
  });

  it("an application that does not record says so", async () => {
    const opened = await openExecutionStream(SqliteHistoryApplication, { processEnv: ENV });
    try {
      expect(opened.isRecorded).toBe(false);
    } finally {
      await opened.close();
    }
  });
});
