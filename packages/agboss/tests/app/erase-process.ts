/**
 * #1471: one real application process over a SQLite file, driven by `erase-kill.test.ts`:
 * `node --import tsx erase-process.ts <dir> <mode>`.
 *   seed   — two owners' trees with a tree key and a thread of records each; exits.
 *   erase  — erases owner `u-1` and hangs inside the third store's erasure, after the first two stores' progress
 *            was saved and every tree was marked erased: the test kills it there.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAppWith } from "../../src/application/create-app.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { usd, type Milliseconds } from "../../src/units/index.js";
import { SqliteCheckoutApplication } from "../infrastructure/sqlite/fixtures/checkout.application.js";

const [dir = "", mode = ""] = process.argv.slice(2);
process.env.AGBOSS_SQLITE_TEST_PATH = join(dir, "app.sqlite");
process.env.AGBOSS_SQLITE_TEST_IDEMPOTENCY = "erase-kill-idempotency-secret-0123456789";

const app = await createAppWith(SqliteCheckoutApplication, {
  registersBuild: true,
  processEnv: process.env,
});

if (mode === "seed") {
  const leases = app.resolve(ExecutionLeaseRepository);
  const trees = app.resolve(ExecutionTreeRepository);
  const records = app.resolve(ExecutionRecordRepository);
  for (const [id, ownerId, threadId] of [
    ["run-a", "u-1", "t-1"],
    ["run-b", "u-2", "t-2"],
  ] as const) {
    await leases.claimExecutionId({ executionId: id, tenantId: "default", ownerId, threadId });
    await trees.saveIfAbsentInTree({ tenantId: "default", rootExecutionId: id }, "key", id);
    await records.createThread({
      workflow: "checkout-workflow",
      tenantId: "default",
      threadId,
      ownerId,
    });
    await records.append({
      runId: id,
      threadId,
      tenantId: "default",
      workflow: "checkout-workflow",
      task: "task",
      replyWith: "reply",
      status: "answered",
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0.01),
      promptVersion: "p1",
      modelVersion: "m1",
      replayOf: null,
      configVersion: null,
      configHash: null,
    });
  }
  await app.close();
} else {
  const trees = app.resolve(ExecutionTreeRepository);
  // the third store never answers: the process is killed inside its erasure
  Reflect.set(trees, "eraseData", () => {
    writeFileSync(join(dir, "hung"), "");
    setInterval(() => undefined, 1000);
    return new Promise<never>(() => undefined);
  });
  await app.eraseData(
    { ownerId: "u-1" },
    { abandonUndo: true, undoDrainTimeout: 0 as Milliseconds },
  );
}
