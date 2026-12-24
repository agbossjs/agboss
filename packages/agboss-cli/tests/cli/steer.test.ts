/**
 * #1529 — `agboss steer <threadId> "<instruction>" --actor <id>`: the application's `app.steer` on its stores —
 * the directive recorded on the thread's live execution and attributed in its status history, the result
 * as JSON; a missing actor or argument is a usage error, a thread that takes no directive (ended, held,
 * another owner's) a conflict with nothing written.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { usd } from "@agboss/core/units";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  HoldReason,
  StatusTrigger,
} from "@agboss/core";
import { createAppWith } from "@agboss/core/internal";
import { SqliteCheckoutApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.js";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-steer-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "steer-test-idempotency-secret-0123456789",
};
const BASE = ["--application", APPLICATION] as const;

/** A thread with a paused execution `runId` on the file, as a parked tree leaves it. */
async function pausedThread(runId: string, threadId: string, ownerId?: string): Promise<void> {
  const app = await createAppWith(SqliteCheckoutApplication, {
    registersBuild: true,
    processEnv: ENV,
  });
  try {
    const records = app.resolve(ExecutionRecordRepository);
    await records.createThread({
      workflow: "checkout-workflow",
      tenantId: "default",
      threadId,
      ...(ownerId === undefined ? {} : { ownerId }),
    });
    await records.append({
      runId,
      threadId,
      tenantId: "default",
      workflow: "checkout-workflow",
      task: "check out",
      replyWith: "",
      status: "paused",
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
      promptVersion: "v1",
      modelVersion: "m",
      replayOf: null,
      configVersion: null,
      configHash: null,
    });
  } finally {
    await app.close();
  }
}

/** What the file says of a tree's pending directive, and of the thread's steer rows. */
async function storedOf(runId: string, threadId: string) {
  const app = await createAppWith(SqliteCheckoutApplication, {
    registersBuild: true,
    processEnv: ENV,
  });
  try {
    const pending = await app
      .resolve(ExecutionLeaseRepository)
      .pendingSteerOf({ tenantId: "default", rootExecutionId: runId });
    const rows = (await app.getStatusHistory(threadId)).filter(
      (row) => row.trigger === StatusTrigger.Steer,
    );
    return { pending, rows };
  } finally {
    await app.close();
  }
}

describe("#1529: agboss steer", () => {
  it("records the directive on the thread's live execution, attributed to --actor, and answers its ids as JSON", async () => {
    await pausedThread("run-a", "thread-a");

    const outcome = await agboss(
      [
        "steer",
        "thread-a",
        "Answer in bullet points",
        "--actor",
        "ops-lead",
        "--org",
        "ops",
        "--agent",
        "clerk-agent",
        ...BASE,
        "--json",
      ],
      CWD,
      ENV,
    );

    const result = envelope(outcome);
    expect(result).toMatchObject({
      ok: true,
      command: "steer",
      result: { executionId: "run-a", unpaused: false },
    });
    const stored = await storedOf("run-a", "thread-a");
    expect(stored.pending).toMatchObject({
      maskedInstruction: "Answer in bullet points",
      targetAgent: "clerk-agent",
    });
    expect(stored.rows).toEqual([
      expect.objectContaining({ actor: "ops-lead", toStatus: "paused" }),
    ]);
  });

  it("a missing --actor or instruction is a usage error (exit 2), an unknown agent too; nothing written", async () => {
    await pausedThread("run-b", "thread-b");

    const noActor = await agboss(["steer", "thread-b", "x", ...BASE, "--json"], CWD, ENV);
    const noInstruction = await agboss(
      ["steer", "thread-b", "--actor", "ops", ...BASE, "--json"],
      CWD,
      ENV,
    );
    const unknownAgent = await agboss(
      ["steer", "thread-b", "x", "--actor", "ops", "--agent", "nobody-agent", ...BASE, "--json"],
      CWD,
      ENV,
    );

    for (const refused of [noActor, noInstruction, unknownAgent]) expect(refused.code).toBe(2);
    expect(envelope(unknownAgent)).toMatchObject({
      ok: false,
      error: { code: "usage.option-value" },
    });
    expect(await storedOf("run-b", "thread-b")).toEqual({ pending: undefined, rows: [] });
  });

  it("a held thread and another owner's are a conflict (exit 4, steer.refused): nothing written", async () => {
    await pausedThread("run-c", "thread-c", "alice");
    const app = await createAppWith(SqliteCheckoutApplication, {
      registersBuild: true,
      processEnv: ENV,
    });
    try {
      await app
        .resolve(ExecutionLeaseRepository)
        .raiseFrameworkHold(
          { tenantId: "default", rootExecutionId: "run-c" },
          { reason: HoldReason.CheckpointUnreadable },
        );
    } finally {
      await app.close();
    }

    const held = await agboss(
      ["steer", "thread-c", "x", "--actor", "ops", "--owner", "alice", ...BASE, "--json"],
      CWD,
      ENV,
    );
    const others = await agboss(
      ["steer", "thread-c", "x", "--actor", "ops", "--owner", "mallory", ...BASE, "--json"],
      CWD,
      ENV,
    );

    expect(held.code).toBe(4);
    expect(envelope(held)).toMatchObject({
      error: { code: "steer.refused", details: { cause: "execution.held" } },
    });
    expect(others.code).toBe(4);
    expect(envelope(others)).toMatchObject({
      error: { code: "steer.refused", details: { cause: "execution.thread-owner-mismatch" } },
    });
    expect(await storedOf("run-c", "thread-c")).toEqual({ pending: undefined, rows: [] });
  });
});
