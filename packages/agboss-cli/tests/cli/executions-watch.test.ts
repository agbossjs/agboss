/**
 * #1613 AC4 — `agboss executions watch <executionId>`: the stream of an execution read from the application's own stream
 * store, from any cursor, in human format or as one JSON event per line; it ends with the execution, or with what is
 * buffered under `--no-follow`; an erased or unknown execution is refused by its code.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecutionTimelineEvent } from "@agboss/core";
import { openExecutionStream } from "@agboss/core/internal";
import { SqliteStreamApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/stream.application.js";
import { agboss } from "./agboss.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/stream.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-watch-"));
const ENV = { AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db") };
const TREE = { tenantId: "acme", rootExecutionId: "e1", threadId: "thread-1" };
const WATCH = [
  "executions",
  "watch",
  "e1",
  "--tenant",
  "acme",
  "--application",
  APPLICATION,
] as const;

const eventOf = (kind: ExecutionTimelineEvent, at: number) => ({
  at: new Date(Date.UTC(2026, 11, 1, 9, 0, at)).toISOString(),
  tenantId: "acme",
  rootExecutionId: "e1",
  executionId: "e1",
  workflow: "eval-desk-workflow",
  event: kind,
});

beforeAll(async () => {
  const opened = await openExecutionStream(SqliteStreamApplication, { processEnv: ENV });
  const step = { agent: "desk-agent", visit: 1, branch: "e1", attempt: 1 };
  await opened.streams.appendBatch(
    TREE,
    [
      eventOf({ kind: "execution-started", start: "eval-desk-workflow", threadId: "thread-1" }, 0),
      eventOf({ kind: "text-delta", step, delta: "Refund " }, 1),
      eventOf({ kind: "text-delta", step, delta: "done." }, 2),
      eventOf({ kind: "execution-ended", status: "finished", finish: "desk-workflow-finish" }, 3),
    ],
    { maxEventsPerTree: 1000, isTerminal: true },
  );
  await opened.close();
});

afterAll(() => {
  rmSync(CWD, { recursive: true, force: true });
});

describe("agboss executions watch (#1613 AC4)", () => {
  it("AC4: --json writes one event per line, gapless from 1, and ends with the execution", async () => {
    const call = await agboss([...WATCH, "--json"], CWD, ENV);

    const lines = call.stdout.trimEnd().split("\n");
    const events = lines
      .slice(0, 4)
      .map((line) => JSON.parse(line) as { sequence: number; event: { kind: string } });
    expect(call.code).toBe(0);
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
    expect(events.at(-1)?.event.kind).toBe("execution-ended");
  });

  it("AC4: --after resumes after a sequence, with no gap and no repeat", async () => {
    const call = await agboss([...WATCH, "--after", "2", "--json"], CWD, ENV);

    const sequences = call.stdout
      .trimEnd()
      .split("\n")
      .slice(0, 2)
      .map((line) => (JSON.parse(line) as { sequence: number }).sequence);
    expect(sequences).toEqual([3, 4]);
  });

  it("AC4: text mode renders the timeline and the streamed text", async () => {
    const call = await agboss([...WATCH, "--no-follow"], CWD, ENV);

    expect(call.code).toBe(0);
    expect(call.stdout).toContain("Refund done.");
    expect(call.stdout).toContain("started eval-desk-workflow");
    expect(call.stdout).toContain("ended: finished");
  });

  it("AC4: an unknown execution is execution.unknown-execution", async () => {
    const call = await agboss(
      [
        "executions",
        "watch",
        "nope",
        "--tenant",
        "acme",
        "--application",
        APPLICATION,
        "--no-follow",
        "--json",
      ],
      CWD,
      ENV,
    );

    expect(call.code).not.toBe(0);
    expect(call.stdout).toContain("execution.unknown-execution");
  });

  it("AC4: a missing execution id is a usage error", async () => {
    const call = await agboss(["executions", "watch", "--application", APPLICATION], CWD, ENV);

    expect(call.code).toBe(2);
  });
});
