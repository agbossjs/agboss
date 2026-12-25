/**
 * #1615 AC4: `agboss schedules list | pause | resume | trigger` on the project's own application. A change is confirmed or a dry
 * run, a dry run writes nothing, a run that is triggered is a worker's to take, and under a key it is one run.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { EnqueuedExecution, ScheduleStatusRecord } from "@agboss/core";
import { createAppWith } from "@agboss/core/internal";
import { runs } from "../../../agboss/tests/schedules/fixtures/firing.application.js";
import { OperatedSchedulesApplication } from "../fixtures/cli/schedules/operated-schedules.application.js";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL(
  "../fixtures/cli/schedules/operated-schedules.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-schedules-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "schedules-test-idempotency-secret-0123456789",
  OPERATED_SCHEDULES_PII_SECRET: "schedules-test-pii-secret-0123456789-0123456789",
};
const NAME = "june-schedule";

const call = (...argv: readonly string[]) =>
  agboss(["schedules", ...argv, "--application", APPLICATION], CWD, ENV);

async function answered(...argv: readonly string[]) {
  const outcome = await call(...argv, "--json");
  return { exit: outcome.code, ...envelope(outcome) } as {
    readonly exit: number;
    readonly result?: unknown;
    readonly error?: { readonly code: string; readonly nextCommand?: string };
  };
}

async function listed(): Promise<ScheduleStatusRecord> {
  const { result } = await answered("list");
  const { items } = result as { readonly items: readonly ScheduleStatusRecord[] };
  const june = items.find(({ name }) => name === NAME);
  if (june === undefined) throw new Error("the schedule is not listed");
  return june;
}

const worker = () =>
  createAppWith(OperatedSchedulesApplication, { registersBuild: true, processEnv: ENV });

describe("#1615 AC4: agboss schedules before a worker declared anything", () => {
  it("lists none, and knows none to change", async () => {
    expect((await answered("list")).result).toEqual({ items: [] });
    const { exit, error } = await answered("pause", NAME, "--yes");
    expect([exit, error?.code]).toEqual([2, "schedule.unknown"]);
  });
});

describe("#1615 AC4: agboss schedules", () => {
  beforeAll(async () => {
    const app = await worker();
    try {
      await vi.waitFor(
        async () => {
          expect(await app.listSchedules()).toHaveLength(2);
        },
        { timeout: 20_000, interval: 50 },
      );
    } finally {
      await app.close();
    }
  }, 30_000);

  it("list: each with its cadence, next slot and what keeps it from firing; another tenant has none", async () => {
    const { stdout, code } = await call("list");
    expect(code).toBe(0);
    expect(stdout).toContain("schedules: 2");
    expect(stdout).toMatch(/june-schedule · tenant default · cron .* · next \d{4}-06-15T03:00/u);
    expect(stdout).toContain("off-schedule [disabled]");
    expect((await answered("list", "--tenant", "acme")).result).toEqual({ items: [] });
    const { exit } = await answered("list", "--tenant", "acme", "--all-tenants");
    expect(exit).toBe(2);
  });

  it("a change that nobody confirmed is refused, and the next command is its dry run", async () => {
    for (const change of ["pause", "resume", "trigger"]) {
      const { exit, error } = await answered(change, NAME, "--tenant", "default");
      expect([exit, error?.code]).toEqual([2, "usage.confirmation-required"]);
      expect(error?.nextCommand).toContain(`agboss schedules ${change} ${NAME} --tenant default`);
      expect(error?.nextCommand).toMatch(/ --dry-run$/u);
    }
    expect((await listed()).isPaused).toBe(false);
  });

  it("needs one name, and a schedule of the tenant", async () => {
    expect((await answered("pause", "--yes")).exit).toBe(2);
    expect((await answered("pause", NAME, "another", "--yes")).exit).toBe(2);
    const elsewhere = await answered("pause", NAME, "--tenant", "acme", "--yes");
    expect([elsewhere.exit, elsewhere.error?.code]).toEqual([2, "schedule.unknown"]);
    expect((await listed()).isPaused).toBe(false);
  });

  it("pause and resume: a dry run writes nothing, a reason is masked", async () => {
    const dry = await answered("pause", NAME, "--dry-run");
    expect(dry.result).toMatchObject({ dryRun: true, wouldChange: true, schedule: { name: NAME } });
    expect((await listed()).isPaused).toBe(false);

    const paused = await answered("pause", NAME, "--reason", "ask jane.roe@example.com", "--yes");
    expect(paused.result).toEqual({
      ...{ dryRun: false, action: "pause", name: NAME, tenantId: "default" },
    });
    const kept = await listed();
    expect(kept.isPaused).toBe(true);
    expect(kept.pauseReason).toMatch(/^ask /u);
    expect(kept.pauseReason).not.toContain("jane.roe");

    expect((await call("resume", NAME, "--yes")).stdout).toContain(`${NAME}: resumed`);
    expect((await listed()).isPaused).toBe(false);
  });

  it("trigger: queued and not run here; asked again under its key it is the same run, which a worker runs", async () => {
    expect((await answered("trigger", NAME, "--dry-run")).result).toMatchObject({ dryRun: true });
    expect((await listed()).activeExecutionId).toBeUndefined();

    const key = ["--idempotency-key", "digest-of-june", "--yes"];
    const executionOf = async (...argv: readonly string[]) =>
      ((await answered("trigger", NAME, ...argv)).result as { execution: EnqueuedExecution })
        .execution;
    const first = await executionOf(...key);
    expect(first).toMatchObject({ status: "queued", deduplicated: false });
    const again = await executionOf(...key);
    expect(again).toMatchObject({
      ...{ executionId: first.executionId, status: "queued", deduplicated: true },
    });
    expect((await listed()).activeExecutionId).toBe(first.executionId);

    const app = await worker();
    try {
      await expect
        .poll(async () => (await executionOf(...key)).status, { timeout: 20_000 })
        .toBe("answered");
    } finally {
      await app.close();
    }
    // one run, however often it was asked for
    expect(runs.began.map(({ executionId }) => executionId)).toEqual([first.executionId]);
  }, 40_000);

  it("trigger: a disabled schedule is a conflict, a key that is none a usage error", async () => {
    const off = await answered("trigger", "off-schedule", "--yes");
    expect([off.exit, off.error?.code]).toEqual([4, "schedule.disabled"]);
    const key = await answered("trigger", NAME, "--idempotency-key", "two  spaces", "--yes");
    expect([key.exit, key.error?.code]).toEqual([2, "usage.option-value"]);
  });
});
