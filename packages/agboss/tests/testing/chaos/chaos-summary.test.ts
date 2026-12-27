import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execute } from "../../helpers/flow.js";
import { CrashRecoveryViolationError } from "../../../src/testing/chaos/chaos-errors.js";
import { verifyCrashRecovery } from "../../../src/testing/chaos/verify-crash-recovery.js";
import { TEST_SUMMARY_FILE_ENV_VARIABLE } from "../../../src/testing/test-summary.js";
import {
  ChaosShopApplication,
  LookWorkflowStart,
  OrderWorkflowStart,
  resetChaosBugs,
  resetChaosWorld,
} from "./fixtures/chaos-shop.application.js";

/** #1625: `agboss test --chaos` — what a crash-recovery run tells the CLI. */

let file: string;

beforeEach(() => {
  resetChaosBugs();
  file = join(mkdtempSync(join(tmpdir(), "agboss-chaos-summary-")), "summary.jsonl");
  vi.stubEnv(TEST_SUMMARY_FILE_ENV_VARIABLE, file);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const linesOf = (): { kind: string; summary: Record<string, unknown> }[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { kind: string; summary: Record<string, unknown> });

describe("chaos summary for agboss test --chaos", () => {
  it("a recovery that held: the seams, the scenarios and no violation", async () => {
    const report = await verifyCrashRecovery(ChaosShopApplication, {
      setup: (context) => {
        resetChaosWorld(context.recordSideEffect);
      },
      execute: ({ app }) =>
        execute(app, OrderWorkflowStart, { orderId: "o-1" }, { threadId: "t-1" }),
    });

    expect(linesOf()).toEqual([
      {
        kind: "chaos",
        summary: {
          workflows: ["chaos-order-workflow"],
          seams: report.discoveredSeams.length,
          scenarios: report.scenariosRun,
          violations: [],
        },
      },
    ]);
    expect(report.scenariosRun).toBeGreaterThan(0);
  });

  it("a violation: its code and detail, written before the error is thrown again as it is", async () => {
    const thrown: unknown = await verifyCrashRecovery(ChaosShopApplication, {
      setup: (context) => {
        resetChaosWorld(context.recordSideEffect);
      },
      execute: ({ app }) =>
        execute(app, LookWorkflowStart, { orderId: "o-1" }, { threadId: "t-1" }),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(CrashRecoveryViolationError);
    const [line] = linesOf();
    expect(line?.kind).toBe("chaos");
    expect(line?.summary).toStrictEqual({
      workflows: ["chaos-look-workflow"],
      violations: [
        {
          code: "chaos.no-idempotency-seams",
          detail: (thrown as CrashRecoveryViolationError).detail,
        },
      ],
    });
  });

  it("an error that is not a violation is not recorded as one", async () => {
    await expect(
      verifyCrashRecovery(ChaosShopApplication, {
        setup: (context) => {
          resetChaosWorld(context.recordSideEffect);
        },
        execute: () => Promise.reject(new TypeError("plain failure")),
      }),
    ).rejects.toThrow("plain failure");

    expect(existsSync(file)).toBe(false);
  });
});
