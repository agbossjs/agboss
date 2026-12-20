import { beforeEach, describe, expect, it } from "vitest";
import type { Class } from "../../../src/components/injection.js";
import { execute } from "../../helpers/flow.js";
import { CrashRecoveryViolationError } from "../../../src/testing/chaos/chaos-errors.js";
import type {
  CrashRecoveryContext,
  VerifyCrashRecoveryOptions,
} from "../../../src/testing/chaos/chaos-types.js";
import { verifyCrashRecovery } from "../../../src/testing/chaos/verify-crash-recovery.js";
import {
  ChaosShopApplication,
  chaosWorld,
  DeclineWorkflowStart,
  LookWorkflowStart,
  OrderWorkflowStart,
  resetChaosBugs,
  resetChaosWorld,
} from "./fixtures/chaos-shop.application.js";

/** #1623 AC4, AC5 — a takeover at every Idempotency seam, at $0, in process. */

beforeEach(resetChaosBugs);

const setup = (context: CrashRecoveryContext): void => {
  resetChaosWorld(context.recordSideEffect);
};

/** The options of a run of `start` for the order `o-1`. */
const optionsOf = (start: Class): VerifyCrashRecoveryOptions => ({
  setup,
  execute: ({ app }) => execute(app, start, { orderId: "o-1" }, { threadId: "t-1" }),
});
const ORDER = optionsOf(OrderWorkflowStart);
const DECLINE = optionsOf(DeclineWorkflowStart);
const LOOK = optionsOf(LookWorkflowStart);

/** The violation `work` rejects with. */
async function violationOf(work: Promise<unknown>): Promise<CrashRecoveryViolationError> {
  const error: unknown = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof CrashRecoveryViolationError))
    throw new Error(`expected a CrashRecoveryViolationError, got ${String(error)}`);
  return error;
}

describe("verifyCrashRecovery", () => {
  it("proves once-only execution across runOnce and sendOnce seams", async () => {
    const recovered: string[] = [];
    const report = await verifyCrashRecovery(ChaosShopApplication, {
      ...ORDER,
      assertRecovered: (output) => {
        recovered.push(output.finish);
        expect(chaosWorld.charges.size).toBeLessThanOrEqual(1);
      },
    });
    expect(report.discoveredSeams).toEqual([
      { kind: "runOnce", name: "reserve", occurrence: 1 },
      { kind: "sendOnce", name: "charge", occurrence: 1 },
    ]);
    expect(report.scenariosRun).toBe(3);
    expect(report.scenarios.map((one) => one.faultPhase)).toEqual([
      "after-fenced-write-zombie-takeover",
      "after-intent-before-send-takeover",
      "after-send-before-complete-takeover",
    ]);
    for (const scenario of report.scenarios) {
      expect(scenario.zombieFenced).toBe(true);
      expect(scenario.takeoverToken).toBeGreaterThan(scenario.primaryToken);
      expect(scenario.executeCallCount).toBe(1);
      expect(scenario.outputMatchesBaseline).toBe(true);
      expect(scenario.sideEffectCounts).toEqual({ "reserve:o-1": 1, "charge:o-1": 1 });
    }
    const [, intent, sent] = report.scenarios;
    expect(intent?.reconcileCallCount).toBe(1);
    expect(sent?.reconcileCallCount).toBe(1);
    expect(recovered).toEqual(Array(3).fill("chaos-order-paid-workflow-finish"));
    expect(report.baselineFinish).toBe("chaos-order-paid-workflow-finish");
  });

  it("proves a side path's undo fenced across a takeover", async () => {
    const report = await verifyCrashRecovery(ChaosShopApplication, DECLINE);
    expect(report.discoveredSeams.map((seam) => seam.name)).toEqual(["hold", "release"]);
    expect(report.scenarios.every((one) => one.zombieFenced)).toBe(true);
  });
});

describe("verifyCrashRecovery sabotage", () => {
  it("catches a side effect outside any fence", async () => {
    chaosWorld.bugs.unfencedReceipt = true;
    const error = await violationOf(verifyCrashRecovery(ChaosShopApplication, ORDER));
    expect(error.code).toBe("chaos.duplicate-side-effect");
    expect(error.message).toMatch(/side effect "receipt:o-1" happened 2 times, 1 in the clean run/);
    expect(error.site.seam?.name).toBe("charge");
  });

  it("catches a reconcile that sends twice", async () => {
    chaosWorld.bugs.brokenReconcile = true;
    const error = await violationOf(
      verifyCrashRecovery(ChaosShopApplication, {
        ...ORDER,
        seams: ["charge"],
      }),
    );
    expect(error.code).toBe("chaos.duplicate-side-effect");
    expect(error.site.faultPhase).toBe("after-send-before-complete-takeover");
    expect(error.message).toMatch(/sendOnce "charge" sent 2 times, 1 in the clean run/);
  });

  it("catches an undo run twice", async () => {
    chaosWorld.bugs.unfencedRefund = true;
    const error = await violationOf(verifyCrashRecovery(ChaosShopApplication, DECLINE));
    expect(error.code).toBe("chaos.duplicate-side-effect");
    expect(error.message).toMatch(/refund-mail:h-o-1/);
    expect(error.site.seam?.name).toBe("release");
  });

  it("fails closed when no seam is reached", async () => {
    const error = await violationOf(verifyCrashRecovery(ChaosShopApplication, LOOK));
    expect(error.code).toBe("chaos.no-idempotency-seams");
    const allowed = await verifyCrashRecovery(ChaosShopApplication, {
      ...LOOK,
      allowZeroSeams: true,
    });
    expect(allowed.scenariosRun).toBe(0);
  });
});
