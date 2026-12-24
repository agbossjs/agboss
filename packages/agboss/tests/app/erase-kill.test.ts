/**
 * #1471 (ADR-0037, AC4): an instance is killed in the middle of an erasure — after its block is set, its trees
 * are marked erased and the first stores have saved their progress — and the recovery sweep of another instance
 * finishes the job from that progress: one report, the block released, the other owner's data untouched.
 * `erase-process.ts` is the process (real processes over one SQLite file).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAppWith } from "../../src/application/create-app.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { runNodeReporting } from "../helpers/process.js";
import { SqliteCheckoutApplication } from "../infrastructure/sqlite/fixtures/checkout.application.js";

const SCRIPT = fileURLToPath(new URL("./erase-process.ts", import.meta.url));
const ENV = { AGBOSS_SQLITE_TEST_IDEMPOTENCY: "erase-kill-idempotency-secret-0123456789" };
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "erase-kill-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const file = (): string => join(dir, "app.sqlite");

/** The job rows, read on a connection of its own. */
function jobs(): readonly { job_id: string; status: string; state: string }[] {
  const database = new DatabaseSync(file());
  try {
    return database
      .prepare("SELECT job_id, status, state FROM agboss_erasure_jobs")
      .all()
      .map((row) => ({
        job_id: String(row.job_id),
        status: String(row.status),
        state: String(row.state),
      }));
  } finally {
    database.close();
  }
}

/** Polls `condition`; the test's own timeout bounds it. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await sleep(50);
}

describe("#1471 AC4: an erasure killed in the middle is finished by the recovery sweep of another instance", () => {
  it("one report, the block released, the other owner untouched", async () => {
    const seed = await runNodeReporting(["--import", "tsx", SCRIPT, dir, "seed"], {
      env: { ...process.env, ...ENV },
    });
    expect(seed.status).toBe(0);

    const first = spawn(process.execPath, ["--import", "tsx", SCRIPT, dir, "erase"], {
      env: { ...process.env, ...ENV },
      stdio: "ignore",
    });
    await until(() => existsSync(join(dir, "hung")));
    first.kill("SIGKILL");
    await new Promise((resolve) => first.once("close", resolve));

    const [killed] = jobs();
    expect(killed?.status).toBe("erasing");
    const saved = JSON.parse(killed?.state ?? "{}") as { stores: Record<string, unknown> };
    // the stores before the hung one had saved their progress
    expect(Object.keys(saved.stores)).toStrictEqual(["pausedExecutions", "records"]);
    // what a minute does: the dead runner's lease is over, and the marks of its trees are a minute old
    const database = new DatabaseSync(file());
    database.exec(
      "UPDATE agboss_erasure_jobs SET lease_until = 0, state = json_set(state, '$.markedAt', json_extract(state, '$.markedAt') - 60000)",
    );
    database.close();

    process.env.AGBOSS_SQLITE_TEST_PATH = file();
    const second = await createAppWith(SqliteCheckoutApplication, {
      registersBuild: true,
      processEnv: { ...process.env, ...ENV, AGBOSS_SQLITE_TEST_PATH: file() },
    });
    try {
      await until(() => jobs()[0]?.status === "completed");
      const [done] = jobs();
      expect(done?.job_id).toBe(killed?.job_id);
      const report = JSON.parse(done?.state ?? "{}") as {
        jobId: string;
        status: string;
        trees: { total: number };
        stores: Record<string, unknown>;
      };
      expect(report).toMatchObject({
        jobId: killed?.job_id,
        status: "completed",
        trees: { total: 1 },
      });
      expect(Object.keys(report.stores)).toContain("executionTrees");
      // what the first instance saved was not done again
      expect(report.stores.records).toStrictEqual(saved.stores.records);

      const trees = second.resolve(ExecutionTreeRepository);
      expect(
        await trees.findByIdInTree({ tenantId: "default", rootExecutionId: "run-a" }, "key"),
      ).toBeUndefined();
      expect(
        await trees.findByIdInTree({ tenantId: "default", rootExecutionId: "run-b" }, "key"),
      ).toBe("run-b");
      const check = new DatabaseSync(file());
      expect(check.prepare("SELECT COUNT(*) AS n FROM agboss_erasure_blocks").get()).toEqual({
        n: 0,
      });
      expect(
        check
          .prepare(
            "SELECT erased_at IS NOT NULL AS erased FROM agboss_tree_fences WHERE root_execution_id = 'run-a'",
          )
          .get(),
      ).toEqual({ erased: 1 });
      check.close();
    } finally {
      await second.close();
    }
  }, 120_000);
});
